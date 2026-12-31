"""Remote enrollment, device isolation and OTA on an isolated loopback hub."""
from __future__ import annotations

import base64
import datetime as dt
import errno
import hashlib
import http.client
import json
import secrets
import socket
import ssl
import tempfile
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from eva_hub.config import HubConfig
from eva_hub import relay_nodes
from eva_hub.crypto import sha256_hex
from eva_hub.devices import DeviceManager, HEARTBEAT_TTL_SECONDS, list_audit
from eva_hub.server import EvaHubServer


def _ca_pem() -> str:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "Test CA")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name)
        .public_key(key.public_key()).serial_number(x509.random_serial_number())
        .not_valid_before(now).not_valid_after(now + dt.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    return cert.public_bytes(serialization.Encoding.PEM).decode("ascii")


class TestPairTransport(unittest.TestCase):
    def test_probe_distinguishes_transport_failures_without_disclosing_data(self):
        endpoint = "https://relay.example.org:18090"
        for exc, tcp, message in [
            (socket.gaierror(), False, "DNS"),
            (ConnectionRefusedError(), False, "拒绝连接"),
            (TimeoutError(), False, "连接超时"),
            (TimeoutError(), True, "TLS 握手超时"),
            (ssl.SSLError(), True, "TLS 握手失败"),
            (ssl.SSLCertVerificationError(), True, "证书验证失败"),
        ]:
            with self.subTest(message=message), patch.object(http.client, "HTTPSConnection") as secure, \
                    patch.object(http.client, "HTTPConnection") as plain:
                conn = secure.return_value
                conn.sock = object() if tcp else None
                conn.connect.side_effect = exc
                result = relay_nodes._probe(endpoint, "")
                self.assertFalse(result["ok"])
                self.assertIn(message, result["message"])
                conn.request.assert_not_called()
                conn.close.assert_called_once()
                plain.assert_not_called()

    def test_probe_only_accepts_expected_health_without_redirects_or_body_echo(self):
        with patch.object(http.client, "HTTPSConnection") as secure:
            conn = secure.return_value
            for status, body, message in [
                (302, b"", "HTTP 302"),
                (503, b"", "HTTP 503"),
                (200, b"upstream-error", "响应与中继服务不符"),
                (200, b'{"status":"ok","extra":"upstream-error"}', "响应与中继服务不符"),
                (200, b'{"status":"ok"}'.ljust(1025), "响应与中继服务不符"),
            ]:
                conn.reset_mock()
                conn.getresponse.return_value.status = status
                conn.getresponse.return_value.read.return_value = body
                result = relay_nodes._probe("https://relay.example.org", "")
                self.assertFalse(result["ok"])
                self.assertIn(message, result["message"])
                self.assertNotIn("upstream-error", result["message"])
                conn.request.assert_called_once_with("GET", "/health")
            conn.getresponse.side_effect = TimeoutError()
            self.assertIn("响应超时", relay_nodes._probe("https://relay.example.org", "")["message"])

    def test_probe_names_the_cause_at_the_address_that_the_hub_can_reach(self):
        # In a Docker network without IPv6, the AAAA record of a node is tried last and always fails.
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.0.2.10", 8443)),
                     (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2001:db8::10", 8443, 0, 0))]
        no_ipv6 = OSError(errno.EADDRNOTAVAIL, "Cannot assign requested address")
        for cause, message in [(ConnectionRefusedError(), "拒绝连接"), (TimeoutError(), "连接超时"),
                               (OSError(errno.EHOSTUNREACH, "No route to host"), "连接异常")]:
            for causes in ([cause, no_ipv6], [no_ipv6, cause]):
                with self.subTest(message=message, first=causes[0]), \
                        patch.object(socket, "getaddrinfo", return_value=addresses), \
                        patch.object(socket, "socket") as tcp:
                    tcp.return_value.connect.side_effect = causes
                    result = relay_nodes._probe("https://relay.example.org:8443", "")
                    self.assertFalse(result["ok"])
                    self.assertIn(message, result["message"])

    def test_probe_connects_to_an_ipv6_address_without_a_port(self):
        for endpoint, address in [
            ("https://[2001:db8::10]", ("2001:db8::10", 443)), ("http://[fd00::10]", ("fd00::10", 80)),
            ("https://[2001:db8::10]:8443", ("2001:db8::10", 8443)),
            ("https://relay.example.org", ("relay.example.org", 443)),
        ]:
            with self.subTest(endpoint=endpoint), \
                    patch.object(socket, "create_connection", side_effect=ConnectionRefusedError()) as connect:
                self.assertIn("拒绝连接", relay_nodes._probe(endpoint, "")["message"])
                self.assertEqual(connect.call_args.args[0], address)

    def test_https_pair_checks_before_disclosing_code(self):
        endpoint = "https://relay.example.org:18090"
        with patch.object(http.client, "HTTPSConnection") as secure, patch.object(http.client, "HTTPConnection") as plain:
            conn = secure.return_value
            conn.request.side_effect = ssl.SSLCertVerificationError()
            with self.assertRaisesRegex(ValueError, "证书验证失败"):
                relay_nodes._post(endpoint, _ca_pem(), "pair", {})
            conn.request.assert_called_once_with("GET", "/health")
            conn.request.side_effect = None
            conn.request.reset_mock()
            conn.getresponse.return_value.status = 302
            with self.assertRaisesRegex(ValueError, "自检未通过"):
                relay_nodes._post(endpoint, "", "pair", {})
            conn.request.assert_called_once_with("GET", "/health")
            plain.assert_not_called()

    def test_https_pair_validates_health_and_checks_credentials(self):
        with patch.object(http.client, "HTTPSConnection") as secure:
            conn = secure.return_value
            conn.getresponse.side_effect = [
                SimpleNamespace(status=200, read=lambda limit: b'{"status":"ok"}'),
                SimpleNamespace(status=401),
            ]
            with self.assertRaisesRegex(ValueError, "配对码无效"):
                relay_nodes._post("https://relay.example.org:18090", "", "pair", {})
            self.assertEqual([call.args[:2] for call in conn.request.call_args_list],
                             [("GET", "/health"), ("POST", "/api/v1/node/pair")])


class TestRemoteControl(unittest.TestCase):
    def setUp(self) -> None:
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.kit = root / "client_kit"
        (self.kit / "remote").mkdir(parents=True)
        server = EvaHubServer(HubConfig(
            data_dir=root, bind_host="127.0.0.1", mcp_port=0, web_port=0, use_tls=False,
        ))
        self.mcp, self.web = server.start()
        self.addCleanup(server.stop)
        self.server = server
        self.hub = server.runtime
        sid = self.hub.create_session("127.0.0.1")
        self.ui = {"Origin": f"http://127.0.0.1:{self.web}", "X-EVA-UI": "1"}
        self.admin = {**self.ui, "Cookie": f"evahub_sid={sid}"}
        provision = self.hub.devices.provision_device(name="Remote-PC")
        self.device = provision["device"]
        self.bearer = {"Authorization": "Bearer " + provision["token"]}

    def request(
        self, port: int, path: str, body: dict | None = None,
        headers: dict | None = None, status: int = 200,
    ) -> dict | bytes:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            if body is None:
                conn.request("GET", path)
            else:
                conn.request("POST", path, json.dumps(body), {
                    "Content-Type": "application/json", **(headers or {}),
                })
            response = conn.getresponse()
            data = response.read()
            self.assertEqual(response.status, status, path)
            return json.loads(data) if "json" in response.getheader("Content-Type", "") else data
        finally:
            conn.close()

    def web_post(self, path: str, body: dict | None = None, status: int = 200) -> dict:
        return self.request(self.web, "/api/admin/remote/" + path, body or {}, self.admin, status)

    def config(self) -> dict:
        return self.request(self.mcp, "/api/remote/config", {}, self.bearer)

    def toggle(self, enabled: bool) -> None:
        self.web_post("toggle", {
            "device_id": self.device["id"], "enabled": enabled, "rev": self.device["rev"],
        })
        self.device = self.hub.devices.list_devices()[0]

    def test_guided_private_routes_are_ordered_editable_and_not_restored(self):
        addresses = ("10.0.0.10", "10.10.0.10")
        cfg = replace(self.hub.config, private_ips=addresses, lan_host=addresses[0],
                      zerotier_host=addresses[1], relay_port=18090, relay_realm_id="demo",
                      relay_public_url=f"http://{addresses[0]}:18090")
        manager = self.hub.remote
        manager.seed_guided_routes(cfg)
        self.toggle(True)
        routes = self.config()["routes"]
        self.assertEqual([r["endpoint"] for r in routes], [f"http://{ip}:18090" for ip in addresses])
        self.assertEqual([r["kind"] for r in routes], ["lan", "zerotier"])
        self.assertLess(routes[0]["priority"], routes[1]["priority"])
        self.assertTrue(all(r["allow_http"] and r["force_relay"] and r["realm_id"] == "demo" for r in routes))
        manager.upsert_route(id="primary", name="Edited")
        manager.delete_route(routes[1]["id"])
        manager.seed_guided_routes(cfg)
        self.assertEqual([r["name"] for r in manager.list_routes()], ["Edited"])
        manager.delete_route("primary")
        manager.seed_guided_routes(cfg)
        self.assertEqual(manager.list_routes(), [])

    def test_scan_requires_a_single_authorized_host_and_never_embeds_grants(self):
        remote = self.hub.remote
        route = remote.upsert_route(name="Main", endpoint="https://relay.example.org")
        body = {"device_id": self.device["id"], "route_id": route["id"]}
        self.web_post("mobile-pair", body, 403)
        self.toggle(True)
        self.web_post("mobile-pair", body, 400)
        descriptor = {"deviceId": "ad85c872-95d5-4b80-84cf-916fe63bd722", "role": "host",
                      "identityKey": "a" * 42 + "A", "platform": "win32", "name": "Office"}
        with self.hub.db.transaction() as db:
            self.hub.relay_store._save_device(db, descriptor, 0, self.device["id"])
        import segno
        from urllib.parse import parse_qs, urlsplit
        with patch("segno.make_qr", wraps=segno.make_qr) as qr:
            data = self.web_post("mobile-pair", body)
            self.assertTrue(data["image"].startswith("data:image/png;base64,"))
            link = urlsplit(qr.call_args.args[0])
            fields = parse_qs(link.query)
            self.assertEqual((link.scheme, link.netloc), ("evaclean", "pair"))
            self.assertEqual(set(fields), {"v", "server", "until", "host", "key"})
            self.assertEqual(fields["server"], [route["endpoint"]])
            remote.upsert_route(name="Office", endpoint="https://alt.example.org", kind="public",
                                priority=3, notes="internal-only")
            remote.upsert_route(name="Unmanaged", endpoint="https://other.example.org", realm_id="other")
            self.web_post("mobile-pair", {**body, "include_routes": True})
            fields = parse_qs(urlsplit(qr.call_args.args[0]).query)
            self.assertEqual(json.loads(fields["paths"][0]), [[0, "public", "https://alt.example.org"],
                                                            [0, "lan", "https://relay.example.org"]])
        self.toggle(False)
        self.web_post("mobile-pair", body, 403)

    def verify_mobile_routes(self, response: dict, nonce: str) -> list[dict]:
        self.assertEqual(set(response), {"schemaVersion", "publicKey", "payload", "signature"})
        self.assertEqual(response["schemaVersion"], 3)
        self.assertRegex(response["publicKey"], r"^[A-Za-z0-9_-]{43}$")
        self.assertRegex(response["signature"], r"^[A-Za-z0-9_-]{86}$")
        key = Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(response["publicKey"] + "="))
        key.verify(base64.urlsafe_b64decode(response["signature"] + "=="), response["payload"].encode())
        data = json.loads(response["payload"])
        self.assertEqual(set(data), {"type", "nonce", "routes"})
        self.assertEqual(data["type"], "oneforall.mobile-routes.v1")
        self.assertEqual(data["nonce"], nonce)
        for route in data["routes"]:
            self.assertEqual(set(route), {"id", "name", "realm_id", "kind", "endpoint", "priority", "allow_http"})
        return data["routes"]

    def test_signed_mobile_routes_follow_pairing_without_host_and_only_accept_clients(self):
        port = self.start_relay()
        api = "/api/v1/mobile-routes"
        manager = self.hub.remote
        manager.upsert_route(id="vpn", name="Private label", endpoint="http://10.1.2.3:18090",
                             kind="zerotier", allow_http=True, notes="internal-only", priority=3)
        manager.upsert_route(name="Disabled", endpoint="https://off.example.org", enabled=False)
        manager.upsert_route(name="Unpaired", endpoint="https://other.example.org", realm_id="node-" + "a" * 16)
        export = self.web_post("mobile-routes")
        original = self.verify_mobile_routes(export, "")
        self.assertEqual(len(original), 2)
        self.assertEqual(original[0], {"id": "vpn", "name": "vpn", "realm_id": "main", "kind": "zerotier",
                                       "priority": 3, "endpoint": "http://10.1.2.3:18090", "allow_http": True})
        self.assertEqual(original[1]["realm_id"], "main")
        self.assertNotIn("Private label", export["payload"])
        self.assertNotIn("internal-only", export["payload"])
        nonce = secrets.token_urlsafe(16)
        body = {"nonce": nonce}
        self.request(port, api, body, {"Cookie": self.admin["Cookie"]}, 401)

        def register(role):
            pair = self.hub.relay_store.register({
                "deviceId": str(uuid.uuid4()), "role": role, "identityKey": secrets.token_urlsafe(32),
                "platform": "android" if role == "client" else "win32", "name": "fixture", "clientVersion": "1.0",
            })
            return {"Authorization": "Bearer " + pair["accessToken"]}

        client = register("client")
        for bad in ({}, {"nonce": ""}, {"nonce": nonce + "=="}, {"nonce": nonce[:-1] + "B"},
                    {"nonce": 1}, {**body, "routes": []}):
            self.request(port, api, bad, client, 400)
        _, child_port, realm = self.start_node()
        self.request(child_port, api, body, status=404)
        refreshed = self.request(port, api, body, client)
        self.assertEqual(refreshed["publicKey"], export["publicKey"])
        routes = self.verify_mobile_routes(refreshed, nonce)
        self.assertEqual([r for r in routes if r["realm_id"] == "main"], original)
        self.assertEqual([r["endpoint"] for r in routes if r["realm_id"] == realm], [f"http://127.0.0.1:{child_port}"])
        self.assertEqual(len(routes), 3)
        with self.hub.db.transaction() as db:
            db.execute("UPDATE remote_nodes SET account='stale' WHERE realm_id=?", (realm,))
        self.assertEqual(self.verify_mobile_routes(self.web_post("mobile-routes"), ""), original)
        with self.hub.db.transaction() as db:
            db.execute("UPDATE remote_nodes SET account='mobile' WHERE realm_id=?", (realm,))
        self.web_post("nodes/remove", {"realm_id": realm})
        fresh = secrets.token_urlsafe(16)
        self.assertEqual(self.verify_mobile_routes(self.request(port, api, {"nonce": fresh}, client), fresh), original)
        self.request(port, api, body, register("host"), 403)

    def test_mobile_export_requires_admin_and_complete_valid_snapshot(self):
        self.request(self.web, "/api/admin/remote/mobile-routes", {}, self.ui, 401)
        self.web_post("mobile-routes", {"nonce": secrets.token_urlsafe(16)}, 400)
        self.web_post("mobile-routes", status=400)
        manager = self.hub.remote
        manager.upsert_route(id="first", name="Main", endpoint="https://relay.example.org", ca_pem=_ca_pem())
        manager.upsert_route(id="second", name="Duplicate", endpoint="https://RELAY.example.org:443")
        self.web_post("mobile-routes", status=400)
        manager.upsert_route(id="second", endpoint="https://other.example.org/subpath")
        self.web_post("mobile-routes", status=400)
        manager.upsert_route(id="second", endpoint="http://10.1.2.3:18090", allow_http=True, kind="public")
        self.web_post("mobile-routes", status=400)
        manager.delete_route("second")
        for index in range(15):
            manager.upsert_route(name="Alt", endpoint=f"https://alt{index}.example.org")
        export = self.web_post("mobile-routes")
        self.assertEqual(len(self.verify_mobile_routes(export, "")), 16)
        self.assertNotIn("CERTIFICATE", export["payload"])
        manager.upsert_route(name="Extra", endpoint="https://extra.example.org")
        self.web_post("mobile-routes", status=400)

    def test_mobile_routes_name_the_zerotier_address_of_a_hub_with_one_address(self):
        manager = self.hub.remote
        endpoint = "http://10.147.17.5:18090"
        cfg = replace(self.hub.config, lan_host="10.147.17.5", zerotier_host="10.147.17.5", relay_port=18090,
                      relay_public_url=endpoint)
        manager.seed_guided_routes(cfg)

        def exported(config):
            with patch.object(manager.relay_server, "config", config):
                return [(r["kind"], r["endpoint"]) for r in self.verify_mobile_routes(manager.mobile_routes(""), "")]

        self.assertEqual(exported(cfg), [("zerotier", endpoint)])
        self.assertEqual(exported(replace(cfg, zerotier_host="")), [("relay", endpoint)])
        # A type that was chosen in the console is never replaced.
        manager.upsert_route(id="primary", kind="lan")
        self.assertEqual(exported(cfg), [("lan", endpoint)])

    def test_mobile_routes_keep_one_sealed_signing_key_across_concurrent_exports(self):
        self.hub.remote.upsert_route(name="Main", endpoint="https://relay.example.org")
        with ThreadPoolExecutor(4) as pool:
            exports = list(pool.map(self.hub.remote.mobile_routes, [""] * 4))
        self.assertTrue(all(item == exports[0] for item in exports))
        self.assertEqual(self.web_post("mobile-routes"), exports[0])
        with self.hub.db.transaction() as db:
            db.execute("UPDATE relay_settings SET value='00' WHERE key='mobile-routes-ed25519-v1'")
        self.web_post("mobile-routes", status=500)

    def test_node_recovery_and_local_forget_never_claim_remote_revocation(self):
        manager = self.hub.remote
        self.toggle(True)
        self.hub.relay_store.set_account("mobile", secrets.token_urlsafe(25))
        manager.upsert_route(name="main", endpoint="https://primary.example.org")
        endpoint = "https://branch.example.org:8443"
        host_id = "ad85c872-95d5-4b80-84cf-916fe63bd722"
        descriptor = {"deviceId": host_id, "role": "host", "identityKey": "a" * 42 + "A",
                      "platform": "win32", "name": "Office"}
        with self.hub.db.transaction() as db:
            self.hub.relay_store._save_device(db, descriptor, 0, self.device["id"])
        manager.report_heartbeat(self.device, {"installed": True, "remote_version": "2.0.13"})
        reply = {"node_id": "733ed599-4922-4344-a2e0-6962ffb4a581", "account": "mobile",
                 "management_token": secrets.token_urlsafe(32)}
        with patch.object(manager.nodes, "_schedule") as schedule, patch("eva_hub.relay_nodes._post", return_value=reply) as post:
            for bad in ("branch.example.org:0", "branch.example.org:65536", "user@branch.example.org:8443",
                        "branch.example.org:8443/api", "branch.example.org:8443#fragment"):
                with self.assertRaises(ValueError):
                    manager.nodes.pair({"endpoint": bad, "name": "branch", "code": secrets.token_urlsafe(32)})
            post.assert_not_called()
            realm = manager.nodes.pair({"endpoint": "Branch.example.org:8443/", "name": "branch",
                                        "code": secrets.token_urlsafe(32)})
            self.assertEqual(post.call_args.args[0], endpoint)
            self.assertEqual(manager.nodes.list()[0]["endpoint"], endpoint)
            args = {"realm_id": realm}
            with patch.object(manager.nodes, "_send", return_value={"registered_device_ids": [self.device["id"]],
                                                                   "registered": True}):
                manager.nodes.admin("sync", args, "")
            # Simulate a missing reply: the node revoked, but the Hub still
            # holds its former confirmation. Re-enabling must request enrollment.
            import time
            with patch.object(manager.nodes, "_send", side_effect=[{"registered_device_ids": []},
                      {"register_code": secrets.token_urlsafe(32), "expires_at": int(time.time()) + 60}]) as sent:
                manager.nodes.admin("sync", args, "")
                self.assertEqual(sent.call_args.args[2], self.device["id"])
            schedule.reset_mock()
            self.hub.relay_store.revoke(host_id)
            schedule.assert_called_once()
            with patch.object(manager.nodes, "_send", side_effect=ValueError("offline")):
                self.web_post("nodes/remove", args, 400)
                self.web_post("nodes/forget", {**args, "local_only": True}, 400)
                self.assertTrue(manager.nodes.list())
                self.web_post("nodes/forget", {**args, "local_only": True, "confirm_endpoint": endpoint})
            self.assertFalse(manager.nodes.list())
            self.assertEqual(len(manager.list_routes()), 1)

    def test_node_updates_require_admin_and_match_checked_identity_and_version(self):
        manager = self.hub.remote
        self.hub.relay_store.set_account("mobile", secrets.token_urlsafe(25))
        manager.upsert_route(name="primary", endpoint="https://relay.example.org")
        endpoint = "https://branch.example.org:8443"
        node_id = "733ed599-4922-4344-a2e0-6962ffb4a581"
        token = secrets.token_urlsafe(32)
        status = dict(version="1.0.0", state="idle", latest="", enabled=True, stage="")
        pair = dict(node_id=node_id, management_token=token, account="mobile",
                    node_version="1.0.0", node_update=status)
        with patch.object(manager.nodes, "_schedule"), patch("eva_hub.relay_nodes._post", return_value=pair) as post:
            realm = manager.nodes.pair({"endpoint": endpoint, "name": "branch", "code": secrets.token_urlsafe(32)})
            post.reset_mock()
            args = {"realm_id": realm}
            listed = self.web_post("overview")["nodes"]
            self.assertEqual(listed[0]["update"]["version"], "1.0.0")
            self.assertNotIn("management_token", json.dumps(listed))
            self.request(self.web, "/api/admin/remote/nodes/check", args, self.ui, 401)
            self.web_post("nodes/check", {**args, "endpoint": "https://other.example.org"}, 400)
            self.web_post("nodes/upgrade", {**args, "version": "1.0.1", "confirm": True}, 400)
            post.assert_not_called()
            post.return_value = dict(status, node_id=node_id, state="checking", stage="queued")
            self.assertEqual(self.web_post("nodes/check", args)["update"]["state"], "checking")
            self.assertEqual(post.call_args.args[:4], (endpoint, "", "update", {"action": "check"}))
            self.assertTrue(secrets.compare_digest(post.call_args.args[4], token))
            available = dict(status, node_id=node_id, state="available", stage="ready", latest="1.0.1")
            for bad in (dict(available, node_id="other"), dict(available, latest="bad"), dict(available, stage="<x>")):
                post.return_value = bad
                self.web_post("nodes/status", args, 400)
            post.return_value = dict(available, debug=token)
            info = self.web_post("nodes/status", args)["update"]
            self.assertTrue(info["can_upgrade"])
            self.assertNotIn("debug", info)
            self.assertEqual(self.web_post("overview")["nodes"][0]["update"], info)
            post.reset_mock()
            approved = dict(args, version="1.0.1", confirm=True)
            for extra in ({"confirm": 1}, {"version": "1.0.2"}, {"tag": "n/a"}, {"url": "other"}):
                self.web_post("nodes/upgrade", {**approved, **extra}, 400)
            post.assert_not_called()
            post.return_value = dict(available, state="updating", stage="backup")
            self.assertFalse(self.web_post("nodes/upgrade", approved)["update"]["can_upgrade"])
            self.assertEqual(post.call_args.args[:4],
                             (endpoint, "", "update", {"action": "upgrade", "version": "1.0.1"}))
            self.web_post("nodes/upgrade", approved, 400)
            self.assertEqual(post.call_count, 1)
            post.return_value = dict(available, state="succeeded", stage="done", version="1.0.1")
            self.assertEqual(self.web_post("nodes/status", args)["update"]["version"], "1.0.1")
            post.side_effect = [relay_nodes._UpdateConflict, dict(available, state="disabled", enabled=False)]
            self.assertEqual(self.web_post("nodes/check", args)["update"]["state"], "disabled")
            self.assertEqual(post.call_args.args[3], {"action": "status"})
            post.side_effect = relay_nodes._LegacyNode
            self.assertEqual(self.web_post("nodes/check", args)["update"], {"state": "legacy"})

    def test_guided_https_proxy_keeps_single_route(self):
        url = "https://relay.example.org"
        cfg = replace(self.hub.config, private_ips=("10.1.1.2", "10.10.1.2"),
                      relay_port=18090, relay_public_url=url)
        self.hub.remote.seed_guided_routes(cfg)
        route, = self.hub.remote.list_routes()
        self.assertEqual((route["id"], route["endpoint"], route["allow_http"]), ("primary", url, False))

    def test_node_probe_is_admin_only_and_uses_pairing_transport_policy(self):
        args = {"endpoint": "relay.example.org:18090", "ca_pem": _ca_pem(), "allow_http": False}
        path = "/api/admin/remote/nodes/probe"
        with patch.object(http.client, "HTTPSConnection") as secure:
            self.request(self.web, path, args, self.ui, 401)
            self.request(self.web, path, args, {"Cookie": self.admin["Cookie"]}, 403)
            for invalid in (
                {}, {"realm_id": "unknown"}, {"endpoint": "http://relay.example.org", "allow_http": True},
                {"endpoint": "http://10.0.0.10"}, {"endpoint": "https://relay.example.org/other"},
                {"endpoint": "https://relay.example.org?query=1"}, {**args, "ca_pem": "invalid"},
                {**args, "realm_id": "other"}, {**args, "code": "unnecessary"}, {**args, "allow_http": "true"},
            ):
                self.web_post("nodes/probe", invalid, 400)
            secure.assert_not_called()
            conn = secure.return_value
            conn.getresponse.return_value.status = 200
            conn.getresponse.return_value.read.return_value = b'{"status":"ok"}'
            result = self.web_post("nodes/probe", args)
            self.assertEqual(set(result), {"ok", "latency_ms", "message"})
            self.assertTrue(result["ok"])
            self.assertGreaterEqual(result["latency_ms"], 0)
            self.assertEqual(secure.call_args.args, ("relay.example.org", 18090))
            context = secure.call_args.kwargs["context"]
            self.assertTrue(context.check_hostname)
            self.assertIn(ssl.PEM_cert_to_DER_cert(args["ca_pem"]), context.get_ca_certs(binary_form=True))
            conn.request.assert_called_once_with("GET", "/health")
            self.assertEqual(self.hub.remote.nodes.list(), [])
            self.assertEqual(self.hub.remote.list_routes(), [])

    def start_node(self, *, probe_first=False) -> tuple[Path, int, str]:
        """Pair a second relay with this Hub. It has its own directory and database."""
        from relay import node_update
        from relay.config import RelayConfig
        from relay.db import Database
        from relay.node import create_pair_code
        from relay.remote_relay import RemoteRelayServer, initialize_relay_store

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        cfg = RelayConfig(data_dir=root / "node", relay_bind_host="127.0.0.1", relay_port=0)
        db = Database(cfg.data_dir)
        db.initialize()
        store = initialize_relay_store(db, cfg)
        store.set_account("mobile", secrets.token_urlsafe(25))
        self.enterContext(patch.object(node_update, "ROOT", root))
        relay = RemoteRelayServer(cfg, store)
        self.addCleanup(relay.stop)
        port = relay.start(0)
        endpoint = f"http://127.0.0.1:{port}"
        code = create_pair_code(store)
        if probe_first:
            self.assertTrue(self.web_post("nodes/probe", {"endpoint": endpoint, "allow_http": True})["ok"])
        pair = self.web_post("nodes/pair", {"endpoint": endpoint, "name": "Branch", "code": code})
        return root, port, pair["realm_id"]

    def test_probe_does_not_consume_code_or_change_node_state(self):
        self.hub.relay_store.set_account("mobile", secrets.token_urlsafe(25))
        self.hub.remote.upsert_route(name="Main", endpoint="https://main.example.org")
        nodes = self.hub.remote.nodes
        # Keep the asynchronous grant sync triggered by pairing out of this state comparison.
        with patch.object(nodes, "changed"):
            _, _, realm = self.start_node(probe_first=True)
        before = nodes.list()
        with patch.object(nodes, "_request", side_effect=AssertionError("Unexpected authenticated request")):
            self.web_post("nodes/probe", {"realm_id": realm, "endpoint": "https://other.example.org"}, 400)
            result = self.web_post("nodes/probe", {"realm_id": realm})
        self.assertTrue(result["ok"])
        self.assertEqual(before, nodes.list())

    def test_node_admin_to_loopback_relay_and_worker_mailbox(self):
        from relay import node_update

        self.hub.relay_store.set_account("mobile", secrets.token_urlsafe(25))
        self.hub.remote.upsert_route(name="Main", endpoint="https://main.example.org")
        root, _, realm = self.start_node()
        args = {"realm_id": realm}
        info = self.web_post("nodes/check", args)["update"]
        self.assertEqual((info["version"], info["state"]), (node_update.__version__, "disabled"))
        (root / "inbox").mkdir()
        (root / "outbox").mkdir()
        (root / "outbox/ready.json").write_text('{"enabled":true}')
        request = root / "inbox/request.json"
        status = root / "outbox/status.json"
        self.assertEqual(self.web_post("nodes/check", args)["update"]["state"], "checking")
        job = json.loads(request.read_bytes())
        self.assertEqual(job["action"], "check")
        request.unlink()
        latest = "999.1.2"
        status.write_text(json.dumps(dict(id=job["id"], state="available", stage="ready", latest=latest)))
        self.assertTrue(self.web_post("nodes/status", args)["update"]["can_upgrade"])
        self.assertEqual(self.web_post("nodes/upgrade", {**args, "version": latest, "confirm": True})
                         ["update"]["state"], "updating")
        queued = json.loads(request.read_bytes())
        self.assertEqual((queued["action"], queued["version"]), ("upgrade", latest))
        status.write_text(json.dumps(dict(id=queued["id"], state="rolled_back", stage="health", latest=latest)))
        request.unlink()
        self.assertEqual(self.web_post("nodes/status", args)["update"]["state"], "rolled_back")

    def test_route_domain_supports_optional_https_port(self):
        self.hub.remote.upsert_route(name="A", endpoint="relay.example.org:7443")
        self.hub.remote.upsert_route(name="B", endpoint="branch.example.org")
        self.hub.remote.upsert_route(name="C", endpoint="https://relay.example.org:9443")
        self.assertEqual({r["name"]: r["endpoint"] for r in self.hub.remote.list_routes()},
                         {"A": "https://relay.example.org:7443", "B": "https://branch.example.org",
                          "C": "https://relay.example.org:9443"})

    def test_default_disabled_and_auth_boundaries(self) -> None:
        self.assertIs(self.device["scopes"]["remote_control"], False)
        # Pre-Remote device rows have no remote_control key.
        old_scopes = self.device["scopes"].copy()
        legacy = {k: v for k, v in old_scopes.items() if k != "remote_control"}
        with self.hub.db.transaction() as conn:
            conn.execute("UPDATE devices SET scopes_json=?", (json.dumps(legacy),))
        self.assertEqual(self.hub.devices.list_devices()[0]["remote"]["state"], "disabled")
        self.hub.remote.upsert_route(name="LAN", endpoint="https://lan.example")
        config = self.config()
        self.assertTrue(config["ok"])
        self.assertIs(config["remote_enabled"], False)
        self.assertFalse(config.get("routes"))
        self.assertFalse(config.get("provisions"))
        self.web_post("provision", {
            "device_id": self.device["id"], "realm_id": "remote", "register_code": secrets.token_urlsafe(24),
        }, 403)
        self.request(self.mcp, "/api/remote/heartbeat", {"state": "online"}, self.bearer, 403)
        for path in ("config", "heartbeat"):
            self.request(self.mcp, "/api/remote/" + path, {}, status=401)
            self.request(self.mcp, "/api/remote/" + path, {}, {**self.bearer, **self.ui}, 403)
        for action in ("overview", "routes/upsert", "routes/delete", "provision", "toggle"):
            self.request(self.web, "/api/admin/remote/" + action, {}, self.ui, 401)

        self.toggle(True)
        self.assertEqual(self.device["scopes"], {**old_scopes, "remote_control": True})
        self.assertEqual(self.device["remote"]["state"], "not_installed")
        self.web_post("toggle", {"device_id": self.device["id"], "enabled": False, "rev": 1}, 409)
        self.web_post("toggle", {"device_id": self.device["id"], "enabled": "false"}, 400)
        self.assertTrue(self.config()["remote_enabled"])
        self.toggle(False)
        self.assertEqual(self.device["scopes"], old_scopes)
        self.assertFalse(self.config()["remote_enabled"])
        self.hub.devices.decide_device(device_id=self.device["id"], rev=self.device["rev"], action="pause")
        self.web_post("toggle", {"device_id": self.device["id"], "enabled": True}, 409)
        self.request(self.mcp, "/api/remote/config", {}, self.bearer, 403)

    def test_http_routes_require_explicit_private_network_opt_in(self) -> None:
        self.toggle(True)
        route = {"name": "TCP", "id": "local", "endpoint": "http://localhost"}
        self.web_post("routes/upsert", route)
        self.assertFalse(self.config()["routes"][0]["allow_http"])
        for addr in ("10.0.0.1", "100.64.0.1", "172.16.0.1", "169.254.0.2", "[fc00::1]", "[fe80::1]"):
            row = {**route, "endpoint": "http://" + addr, "allow_http": False}
            self.web_post("routes/upsert", row, 400)
            self.web_post("routes/upsert", {**row, "allow_http": True})
            self.assertTrue(self.config()["routes"][0]["allow_http"])
        for addr in ("relay.example", "100.128.0.1", "172.32.0.1", "[2001:db8::1]", "203.0.113.1"):
            self.web_post("routes/upsert", {**route, "endpoint": "http://" + addr, "allow_http": True}, 400)
        self.web_post("routes/upsert", {**route, "ca_pem": _ca_pem()}, 400)

    def test_routes_priority_ca_validation_and_revision(self) -> None:
        self.toggle(True)
        route = {"name": "LAN", "endpoint": "https://lan.example", "priority": 30}
        for bad in (
            {"endpoint": "file:///tmp/x"}, {"endpoint": "https://"}, {"endpoint": "http://host:99999"},
            {"kind": "unknown"}, {"realm_id": "../"}, {"priority": "high"}, {"priority": -1},
            {"endpoint": "http://user@lan.example"}, {"endpoint": "https://lan.example/?query"},
            {"ca_pem": "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----"},
        ):
            with self.subTest(bad=bad):
                self.web_post("routes/upsert", {**route, **bad}, 400)
        self.assertFalse(self.hub.remote.list_routes())
        pem = _ca_pem()
        self.web_post("routes/upsert", {**route, "ca_pem": pem + "-----BEGIN " + "PRIVATE KEY-----"}, 400)
        route.update(ca_pem=pem)
        route["id"] = self.web_post("routes/upsert", route)["route"]["id"]
        self.web_post("routes/upsert", {
            "name": "ZeroTier", "kind": "zerotier", "endpoint": "https://zt.example", "priority": 10,
        })
        before = self.config()
        self.assertEqual(before["selection"], "auto")
        self.assertEqual([r["name"] for r in before["routes"]], ["ZeroTier", "LAN"])
        self.assertEqual(before["routes"][1]["ca_pem"].strip(), pem.strip())
        self.web_post("routes/upsert", {**route, "enabled": False})
        after = self.config()
        self.assertNotEqual(before["revision"], after["revision"])
        self.assertEqual([r["name"] for r in after["routes"]], ["ZeroTier"])
        self.assertEqual(len(self.web_post("overview")["routes"]), 2)
        self.web_post("routes/upsert", {"id": route["id"], "enabled": True})
        self.assertEqual(self.config()["revision"], before["revision"])
        self.web_post("routes/delete", {"id": route["id"]})
        self.assertEqual([r["name"] for r in self.hub.remote.list_routes()], ["ZeroTier"])

    def test_encrypted_device_bound_single_consumer(self) -> None:
        self.toggle(True)
        self.hub.remote.upsert_route(name="LAN", endpoint="https://lan.example")
        code = secrets.token_urlsafe(24)
        result = self.web_post("provision", {
            "device_id": self.device["id"], "realm_id": "remote", "register_code": code,
        })
        self.assertFalse("register_code" in result["provision"])
        with self.hub.db.connect() as conn:
            row = conn.execute("SELECT * FROM remote_provisions").fetchone()
            self.assertTrue(row["register_code_hash"] == sha256_hex(code))
            self.assertTrue(row["register_code_ciphertext"])
            self.assertEqual(len(row["register_code_nonce"]), 12)
            self.assertIsNone(row["consumed_at"])
        other = self.hub.devices.provision_device(name="Second-PC", scopes={"remote_control": True})
        other_config = self.request(
            self.mcp, "/api/remote/config", {"device_id": self.device["id"]},
            {"Authorization": "Bearer " + other["token"]},
        )
        self.assertFalse(other_config["provisions"])
        with ThreadPoolExecutor(max_workers=4) as pool:
            replies = [pool.submit(self.config) for _ in range(4)]
            claims = [item for reply in replies for item in reply.result()["provisions"]]
        self.assertEqual(len(claims), 1)
        self.assertEqual(claims[0]["realm_id"], "remote")
        self.assertTrue(claims[0]["register_code"] == code)
        self.assertFalse(self.config()["provisions"])
        with self.hub.db.connect() as conn:
            consumed = conn.execute("SELECT * FROM remote_provisions").fetchone()
            self.assertIsNotNone(consumed["consumed_at"])
            self.assertIsNone(consumed["register_code_ciphertext"])
            self.assertIsNone(consumed["register_code_nonce"])
        for payload in (result, self.web_post("overview"), list_audit(self.hub.db)):
            self.assertFalse(code in json.dumps(payload))
        for file in self.hub.db.path.parent.glob("eva_hub.db*"):
            self.assertFalse(code.encode() in file.read_bytes())

    def start_relay(self) -> int:
        self.hub.relay_store.set_account("mobile", secrets.token_urlsafe(25))
        port = self.server.start_relay(0)
        self.hub.remote.upsert_route(name="Main", endpoint=f"http://127.0.0.1:{port}")
        return port

    def decide(self, ident: str, action: str, **options) -> dict:
        rev = next(device["rev"] for device in self.hub.devices.list_devices() if device["id"] == ident)
        return self.hub.devices.decide_device(device_id=ident, rev=rev, action=action, **options)

    def enroll(self, name: str, machine_id: str) -> tuple[dict, dict]:
        """Ask for access like the Windows client, with a new token, and get approved."""
        token = secrets.token_urlsafe(32)
        ident = self.hub.devices.apply_device(name=name, token_hash=sha256_hex(token), ip="127.0.0.1",
                                              machine_id=machine_id)["id"]
        return self.decide(ident, "approve", scopes={"remote_control": True}), {"Authorization": "Bearer " + token}

    def next_code(self, headers: dict | None = None) -> str:
        """The code of the next poll, once the pause between two automatic codes is over."""
        with self.hub.db.transaction() as conn:
            conn.execute("UPDATE remote_provisions SET created_at=created_at-60")
        provisions = self.request(self.mcp, "/api/remote/config", {}, headers or self.bearer)["provisions"]
        return provisions[0]["register_code"] if provisions else ""

    def test_password_change_authorizes_managed_computers_again(self) -> None:
        self.toggle(True)
        port = self.start_relay()
        host = {"deviceId": "ad85c872-95d5-4b80-84cf-916fe63bd722", "role": "host", "identityKey": "a" * 42 + "A",
                "platform": "win32", "name": "Office", "clientVersion": "1.0"}
        path = "/api/v1/devices/register-with-code"
        pair = self.request(port, path, {"v": 1, "code": self.next_code(), "device": host})
        self.assertFalse(self.next_code())
        for account in ("mobile", "renamed"):
            with self.subTest(account=account):
                self.web_post("relay/account", {"account": account, "password": secrets.token_urlsafe(25)})
                refresh = {"deviceId": host["deviceId"], "refreshToken": pair["refreshToken"]}
                self.request(port, "/api/v1/auth/refresh", refresh, status=401 if account == "mobile" else 404)
                pair = self.request(port, path, {"v": 1, "code": self.next_code(), "device": host})
                self.assertFalse(self.next_code())

    def test_computer_returns_after_revocation_but_never_as_another_one(self) -> None:
        self.toggle(True)
        port = self.start_relay()
        host = {"deviceId": "ad85c872-95d5-4b80-84cf-916fe63bd722", "role": "host", "identityKey": "a" * 42 + "A",
                "platform": "win32", "name": "Office", "clientVersion": "1.0"}
        path = "/api/v1/devices/register-with-code"

        def register(bearer, status=200):
            self.request(port, path, {"v": 1, "code": self.next_code(bearer), "device": host}, status=status)
        office, bearer = self.enroll("Office", "a" * 64)
        _, other = self.enroll("Other-PC", "b" * 64)
        register(bearer)
        # The computer is only paused. Another approved one must not continue its registration.
        self.decide(office["id"], "pause")
        register(other, status=403)
        self.decide(office["id"], "resume")
        register(bearer)
        # Revoked and enrolled again: a new Hub identity, but still the same computer.
        self.decide(office["id"], "revoke")
        register(other, status=403)
        office, bearer = self.enroll("Renamed", "a" * 64)
        register(bearer)
        # A token that the administrator created does not say which computer uses it.
        self.decide(office["id"], "revoke")
        fresh = self.hub.devices.provision_device(name="Any-PC", scopes={"remote_control": True})
        register({"Authorization": "Bearer " + fresh["token"]})
        with self.hub.db.connect() as conn:
            self.assertEqual([tuple(row) for row in conn.execute("SELECT hub_device_id,revoked FROM relay_devices")],
                             [(fresh["device"]["id"], 0)])

    def test_node_continues_the_registration_of_the_same_computer(self) -> None:
        from relay.db import Database

        port = self.start_relay()
        root, node_port, realm = self.start_node()
        host = {"deviceId": "ad85c872-95d5-4b80-84cf-916fe63bd722", "role": "host", "identityKey": "a" * 42 + "A",
                "platform": "win32", "name": "Office", "clientVersion": "1.0"}
        path = "/api/v1/devices/register-with-code"

        def register(name, machine_id, device, on_node, status=200):
            enrolled, bearer = self.enroll(name, machine_id)
            self.hub.remote.report_heartbeat(enrolled, {"installed": True, "remote_version": "2.0.13"})
            self.request(port, path, {"v": 1, "code": self.next_code(bearer), "device": device})
            self.web_post("nodes/sync", {"realm_id": realm})
            self.request(node_port, path, {"v": 1, "code": self.next_code(bearer), "device": on_node}, status=status)
            return enrolled["id"]
        register("Office", "a" * 64, host, host)
        # Enrolled again, once instead of the former enrollment and once after its revocation.
        self.decide(register("Office", "a" * 64, host, host), "revoke")
        office = register("Office", "a" * 64, host, host)
        # Another computer has its own registration and cannot continue the one of a paused computer.
        self.decide(office, "pause")
        stranger = {**host, "deviceId": "0e2c2f0c-7a45-4a7c-9a3a-0a4a5b1f4f6e", "identityKey": "b" * 42 + "A"}
        register("Other-PC", "b" * 64, stranger, host, status=403)
        # It also returns if hundreds of other computers were suspended after it.
        self.decide(office, "revoke")
        self.web_post("nodes/sync", {"realm_id": realm})
        with Database(root / "node").transaction() as conn:
            row = dict(conn.execute("SELECT * FROM relay_devices WHERE device_id=?", (host["deviceId"],)).fetchone())
            self.assertEqual(row["revoked"], 2)
            row["last_seen_at"] += 60_000
            for _ in range(300):
                row["device_id"] = str(uuid.uuid4())
                conn.execute(f"INSERT INTO relay_devices VALUES ({','.join('?' * len(row))})", tuple(row.values()))
        register("Office", "a" * 64, host, host)

    def test_node_registration_with_a_lost_reply_is_repeated_within_minutes(self) -> None:
        port = self.start_relay()
        _, node_port, realm = self.start_node()
        path = "/api/v1/devices/register-with-code"
        start = time.time()
        clock = self.enterContext(patch("time.time", return_value=start))
        clock_ns = self.enterContext(patch("time.time_ns", return_value=round(start * 1e9)))

        def after(seconds):
            clock.return_value, clock_ns.return_value = start + seconds, round((start + seconds) * 1e9)

        def offered(bearer):
            # The Hub asks the node in the background, so the code comes with one of the next polls.
            deadline = time.monotonic() + 5
            while not (code := self.next_code(bearer)):
                self.assertLess(time.monotonic(), deadline, "The computer did not get a code")
                time.sleep(0.02)
            return code

        def join(name, machine_id):
            enrolled, bearer = self.enroll(name, machine_id)
            self.hub.remote.report_heartbeat(enrolled, {"installed": True, "remote_version": "2.0.13"})
            host = {"deviceId": str(uuid.uuid4()), "role": "host", "identityKey": secrets.token_urlsafe(32),
                    "platform": "win32", "name": name, "clientVersion": "1.0"}
            pair = self.request(port, path, {"v": 1, "code": self.next_code(bearer), "device": host})
            self.request(port, "/api/v1/auth/refresh", {k: {**host, **pair}[k] for k in ("deviceId", "refreshToken")})
            return enrolled["id"], bearer, host

        def register(bearer, host):
            return self.request(node_port, path, {"v": 1, "code": offered(bearer), "device": host})

        def state(ident):
            with self.hub.db.connect() as conn:
                confirmed, retry_at = conn.execute("SELECT confirmed,retry_at FROM remote_node_hosts WHERE device_id=?",
                                                   (ident,)).fetchone()
            return confirmed, retry_at and retry_at - int(start)

        # The node registers the first computer, but its reply gets lost. Then a second one joins without trouble.
        first, first_bearer, first_host = join("First", "a" * 64)
        register(first_bearer, first_host)
        after(45)
        second, second_bearer, second_host = join("Second", "b" * 64)
        pair = register(second_bearer, second_host)
        self.request(node_port, "/api/v1/auth/refresh",
                     {"deviceId": second_host["deviceId"], "refreshToken": pair["refreshToken"]})
        self.assertEqual(state(first), (0, 165))
        # Asking again and again does not put it off, and the code that nobody needs any more changes nothing.
        after(119)
        self.web_post("nodes/sync", {"realm_id": realm})
        self.assertEqual((state(first), state(second)), ((0, 165), (1, 0)))
        after(166)
        register(first_bearer, first_host)
        self.assertFalse(self.next_code(second_bearer))

        # This reply gets lost just before the code runs out, so the Hub asks for this computer by name.
        third, third_bearer, third_host = join("Third", "c" * 64)
        code = offered(third_bearer)
        after(765)
        self.request(node_port, path, {"v": 1, "code": code, "device": third_host})
        after(767)
        self.web_post("nodes/sync", {"realm_id": realm})
        self.assertEqual(state(third), (0, 887))
        after(888)
        register(third_bearer, third_host)

    def test_delivered_codes_are_forgotten_after_a_day(self) -> None:
        self.toggle(True)
        self.hub.remote.upsert_route(name="LAN", endpoint="https://lan.example")
        for age in (86401, 3600):
            self.hub.remote.issue_provision(self.device["id"], "remote", secrets.token_urlsafe(24))
            self.assertTrue(self.config()["provisions"])
            with self.hub.db.transaction() as conn:
                conn.execute("UPDATE remote_provisions SET consumed_at=consumed_at-? WHERE consumed_at>?",
                             (age, int(dt.datetime.now().timestamp()) - 60))
        self.hub.remote.issue_provision(self.device["id"], "remote", secrets.token_urlsafe(24))
        with self.hub.db.connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*),COUNT(consumed_at) FROM remote_provisions").fetchone()[:], (2, 1))

    def test_node_registrations_are_checked_again_every_day(self) -> None:
        manager = self.hub.remote
        self.toggle(True)
        self.hub.relay_store.set_account("mobile", secrets.token_urlsafe(25))
        manager.upsert_route(name="main", endpoint="https://primary.example.org")
        host = {"deviceId": "ad85c872-95d5-4b80-84cf-916fe63bd722", "role": "host", "identityKey": "a" * 42 + "A",
                "platform": "win32", "name": "Office"}
        with self.hub.db.transaction() as db:
            self.hub.relay_store._save_device(db, host, 0, self.device["id"])
        manager.report_heartbeat(self.device, {"installed": True, "remote_version": "2.0.13"})
        reply = {"node_id": "733ed599-4922-4344-a2e0-6962ffb4a581", "account": "mobile",
                 "management_token": secrets.token_urlsafe(32)}
        with patch.object(manager.nodes, "_schedule") as schedule:
            with patch("eva_hub.relay_nodes._post", return_value=reply):
                realm = manager.nodes.pair({"endpoint": "https://branch.example.org", "name": "branch",
                                            "code": secrets.token_urlsafe(32)})
            with patch.object(manager.nodes, "_send", return_value={"registered_device_ids": [self.device["id"]],
                                                                   "registered": True}):
                manager.nodes.admin("sync", {"realm_id": realm}, "")
            schedule.reset_mock()
            self.config()
            schedule.assert_not_called()
            for change, calls in (("synced_at=synced_at-86400", 1), ("status='retry'", 0)):
                with self.hub.db.transaction() as db:
                    db.execute("UPDATE remote_nodes SET " + change)
                schedule.reset_mock()
                self.config()
                self.assertEqual(schedule.call_count, calls, change)

    def test_expired_or_disabled_provisions_never_reappear(self) -> None:
        self.toggle(True)
        self.hub.remote.upsert_route(name="LAN", endpoint="https://lan.example")
        self.hub.remote.issue_provision(self.device["id"], "remote", secrets.token_urlsafe(24))
        with self.hub.db.transaction() as conn:
            conn.execute("UPDATE remote_provisions SET expires_at=0")
        self.assertFalse(self.config()["provisions"])
        self.hub.remote.issue_provision(self.device["id"], "remote", secrets.token_urlsafe(24))
        previous = self.device
        self.toggle(False)
        self.assertFalse(self.hub.remote.get_device_remote_config(previous)["remote_enabled"])
        self.toggle(True)
        self.assertFalse(self.config()["provisions"])

    def test_provision_tampering_rolls_back_the_whole_delivery(self) -> None:
        self.toggle(True)
        for realm in ("first", "second"):
            self.hub.remote.upsert_route(name=realm, realm_id=realm, endpoint=f"https://{realm}.example")
            self.hub.remote.issue_provision(self.device["id"], realm, secrets.token_urlsafe(24))
        with self.hub.db.transaction() as conn:
            conn.execute("UPDATE remote_provisions SET register_code_ciphertext=randomblob(32) WHERE realm_id='second'")
        self.request(self.mcp, "/api/remote/config", {}, self.bearer, 500)
        with self.hub.db.connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(consumed_at) FROM remote_provisions").fetchone()[0], 0)
        self.hub.remote.issue_provision(self.device["id"], "second", secrets.token_urlsafe(24))
        self.assertEqual([p["realm_id"] for p in self.config()["provisions"]], ["first", "second"])
        self.assertFalse(self.config()["provisions"])

    def test_heartbeat_identity_bounds_and_sensitive_diagnostics(self) -> None:
        self.toggle(True)
        other = self.hub.devices.provision_device(name="Other-PC", scopes={"remote_control": True})["device"]
        for invalid in ({"state": "unknown"}, {"service_mode": "invalid"}, {"connected_clients": -1},
                        {"active_tasks": True}, {"routes": [{"latency_ms": -1}]}):
            with self.subTest(invalid=invalid):
                self.request(self.mcp, "/api/remote/heartbeat", invalid, self.bearer, 400)
        code = secrets.token_urlsafe(24)
        payload = {
            "device_id": other["id"], "last_heartbeat": 1, "state": "online", "installed": True,
            "last_error": "register_code=" + code,
            "routes": [
                {"id": "lan", "latency_ms": 10, "register_code": code, "last_error": "Bearer " + code},
                {"id": "zt", "last_error": "failed --register-code " + code},
            ],
        }
        result = self.request(self.mcp, "/api/remote/heartbeat", payload, self.bearer)
        self.assertFalse(code in json.dumps(result))
        self.assertEqual(result["remote"]["device_id"], self.device["id"])
        self.assertGreater(result["remote"]["last_heartbeat"], 1)
        self.assertEqual(result["remote"]["routes"][0]["latency_ms"], 10)
        with self.hub.db.connect() as conn:
            rows = conn.execute("SELECT device_id, routes_json, last_error FROM remote_devices").fetchall()
            self.assertEqual([row["device_id"] for row in rows], [self.device["id"]])
            self.assertFalse(code in rows[0]["routes_json"] or code in rows[0]["last_error"])

    def test_heartbeat_overview_and_device_replacement(self) -> None:
        self.toggle(True)
        payload = {
            "installed": True, "service_mode": "windows_service", "state": "busy",
            "client_version": "2.5.0", "remote_version": "1.1.0",
            "active_route_id": "lan", "active_route_label": "LAN",
            "host_device_id": "host-test", "host_fingerprint": "ab" * 32,
            "connected_clients": 2, "active_tasks": 1, "can_update": False,
            "update_state": "waiting", "last_error": "test message",
        }
        self.request(self.mcp, "/api/remote/heartbeat", payload, self.bearer)
        remote = self.web_post("overview")["devices"][0]["remote"]
        for key, value in payload.items():
            self.assertEqual(remote[key], value, key)
        self.assertGreater(remote["last_heartbeat"], 0)
        overview = self.request(self.web, "/api/admin/overview", {}, self.admin)
        self.assertEqual(overview["remote"]["enabled"], 1)
        self.assertEqual(overview["remote"]["online"], 1)
        with patch("eva_hub.devices.now_ts", return_value=remote["last_heartbeat"] + HEARTBEAT_TTL_SECONDS + 1):
            stale = self.hub.devices.list_devices()[0]["remote"]
            self.assertEqual(stale["state"], "offline")
            self.assertEqual((stale["connected_clients"], stale["active_tasks"]), (0, 0))
        self.assertEqual(overview["releases"]["schema_version"], 2)

        self.hub.remote.upsert_route(name="LAN", endpoint="https://lan.example")
        self.hub.remote.issue_provision(self.device["id"], "remote", secrets.token_urlsafe(24))
        pending = self.hub.devices.apply_device(
            name=self.device["name"], token_hash=sha256_hex(secrets.token_hex(24)), ip="127.0.0.1",
        )
        new = self.hub.devices.decide_device(
            device_id=pending["id"], rev=1, action="approve", scopes={"remote_control": True},
        )
        self.hub.db.init()
        self.assertFalse(self.hub.remote.get_device_remote_config(new)["provisions"])
        with self.hub.db.connect() as conn:
            rows = conn.execute("SELECT device_id, host_fingerprint FROM remote_devices").fetchall()
            self.assertEqual([tuple(row) for row in rows], [(new["id"], payload["host_fingerprint"])])
        self.request(self.mcp, "/api/remote/config", {}, self.bearer, 401)

    def test_idle_polling_updates_live_status_without_database_writes(self) -> None:
        self.toggle(True)
        self.config()
        path = "/api/remote/heartbeat"
        payload = {"installed": True, "state": "online", "service_mode": "windows_service",
                   "host_device_id": "worker", "host_fingerprint": "abc", "remote_version": "2.0.6"}
        self.request(self.mcp, path, payload, self.bearer)
        before = self.hub.devices.list_devices()[0]
        # data_version changes on commits by other connections, even if the final
        # values are the same. Exercise the HTTP handlers, including authentication.
        with self.hub.db.connect() as observer:
            version = observer.execute("PRAGMA data_version").fetchone()[0]
            for i in range(1, 11):
                self.config()
                self.request(self.mcp, path, {
                    **payload, "state": "busy", "routes": [{"id": "lan", "rtt_ms": i}],
                    "active_route_id": str(i), "active_tasks": i, "connected_clients": i, "can_update": False,
                }, self.bearer)
            current = self.web_post("overview")["devices"][0]
            self.assertEqual(observer.execute("PRAGMA data_version").fetchone()[0], version)
            self.assertEqual(current["request_count"], before["request_count"] + 20)
            self.assertEqual(current["last_tool"], "api:remote/heartbeat")
            self.assertEqual(current["online_state"], "online")
            remote = current["remote"]
            self.assertEqual((remote["state"], remote["routes"][0]["rtt_ms"]), ("busy", 10))
            self.assertEqual((remote["active_tasks"], remote["connected_clients"]), (10, 10))
            self.assertFalse(remote["can_update"])
            self.assertEqual(self.hub.devices.authenticate_bearer(self.bearer["Authorization"])[0]["request_count"],
                             current["request_count"])
            self.request(self.mcp, path, {**payload, "remote_version": "2.0.7", "last_error": "retry"}, self.bearer)
            row = observer.execute("SELECT * FROM remote_devices").fetchone()
            self.assertEqual((row["remote_version"], row["last_error"]), ("2.0.7", "retry"))
            self.assertIsNone(row["last_heartbeat"])
            self.assertEqual((row["routes_json"], row["connected_clients"], row["active_tasks"]), ("[]", 0, 0))
            self.assertNotEqual(observer.execute("PRAGMA data_version").fetchone()[0], version)

    def test_poll_activity_concurrency_and_checkpoint(self) -> None:
        self.toggle(True)
        self.config()
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _: self.config(), range(12)))
        devices = self.hub.devices
        self.assertEqual(devices.list_devices()[0]["request_count"], 13)
        devices.record_activity(self.device["id"], "127.0.0.2", "api:remote/config", "new-agent")
        saved = DeviceManager(self.hub.db).list_devices()[0]
        self.assertEqual((saved["last_ip"], saved["request_count"]), ("127.0.0.2", 14))
        self.assertIn("new-agent", saved["agents"])
        devices.record_activity(self.device["id"], "127.0.0.2", "api:remote/heartbeat")
        devices.record_activity(self.device["id"], "127.0.0.2", "initialize")
        self.assertEqual(DeviceManager(self.hub.db).list_devices()[0]["request_count"], 16)
        devices.record_activity(self.device["id"], "127.0.0.2", "api:remote/config")
        devices.flush_activity()
        devices.flush_activity()
        self.assertEqual(DeviceManager(self.hub.db).list_devices()[0]["request_count"], 17)

    def test_wal_lifetime_and_graceful_shutdown(self) -> None:
        self.toggle(True)
        self.config()
        self.request(self.mcp, "/api/remote/heartbeat", {"installed": True, "state": "online"}, self.bearer)
        wal = Path(str(self.hub.db.path) + "-wal")
        initial = wal.stat()
        self.config()
        current = wal.stat()
        self.assertEqual((current.st_ino, current.st_size), (initial.st_ino, initial.st_size))
        with ThreadPoolExecutor(max_workers=1) as pool:
            pool.submit(self.server.stop).result()
        self.assertFalse(wal.exists())
        device = self.hub.devices.list_devices()[0]
        self.assertEqual(device["remote"]["state"], "offline")
        self.assertEqual(device["request_count"], 3)
        self.assertEqual(DeviceManager(self.hub.db).list_devices()[0]["request_count"], 3)

    def test_previous_version_snapshot_is_not_a_live_connection(self) -> None:
        self.toggle(True)
        with self.hub.db.transaction() as conn:
            conn.execute("""INSERT INTO remote_devices
                            (device_id, installed, state, last_heartbeat, connected_clients, active_tasks, updated_at)
                            VALUES (?, 1, 'busy', 4102444800, 2, 1, 1)""", (self.device["id"],))
        old = self.hub.devices.list_devices()[0]["remote"]
        self.assertEqual((old["state"], old["connected_clients"], old["active_tasks"]), ("offline", 0, 0))
        self.hub.remote.report_heartbeat(self.device, {"installed": True, "state": "online"})
        with self.hub.db.connect() as conn:
            row = conn.execute("SELECT last_heartbeat,connected_clients,active_tasks FROM remote_devices").fetchone()
            self.assertEqual(tuple(row), (None, 0, 0))
        self.assertEqual(self.hub.devices.list_devices()[0]["remote"]["state"], "online")

    def test_heartbeat_does_not_outlive_grant_or_process(self) -> None:
        self.toggle(True)
        remote = self.hub.remote
        original = self.device
        remote.report_heartbeat(original, {"installed": True, "host_device_id": "worker",
                                           "host_fingerprint": "abc", "state": "busy", "active_tasks": 1})
        remote.report_heartbeat(original, {"installed": True, "state": "connecting"})
        restart = DeviceManager(self.hub.db).list_devices()[0]["remote"]
        self.assertEqual((restart["host_device_id"], restart["host_fingerprint"]), ("worker", "abc"))
        self.assertEqual(restart["state"], "offline")
        self.assertIsNone(restart["last_heartbeat"])
        self.toggle(False)
        with self.assertRaises(PermissionError):
            remote.report_heartbeat(original, {"state": "online", "host_device_id": "different"})
        self.toggle(True)
        self.assertEqual(self.device["remote"]["state"], "offline")
        self.assertEqual(self.device["remote"]["host_device_id"], "worker")
        self.assertIsNone(self.device["remote"]["last_heartbeat"])

    def test_cached_component_downloads(self) -> None:
        self.hub.remote.release_feed = SimpleNamespace(current=self.kit, disabled=False)
        self.assertFalse(self.request(self.web, "/api/releases/manifest")["remote"]["available"])
        kit = self.kit / "remote"
        (self.kit / "client_manifest.json").write_text('{"version":"2.5.0"}', encoding="utf-8")
        (self.kit / "EVA-Hub-Connect.exe").write_bytes(b"client fixture")
        (kit / "remote_manifest.json").write_text(
            '{"version":"1.2.3","min_client_version":"2.5.0","requires_idle":true}', encoding="utf-8",
        )
        (kit / "eva-remote-bundle.zip").write_bytes(b"remote fixture")
        manifest = self.request(self.web, "/api/releases/manifest")
        self.assertEqual(manifest["schema_version"], 2)
        for component, version, data in (("client", "2.5.0", b"client fixture"), ("remote", "1.2.3", b"remote fixture")):
            release = manifest[component]
            self.assertTrue(release["available"])
            self.assertEqual(release["version"], version)
            self.assertEqual(release["size_bytes"], len(data))
            self.assertEqual(release["sha256"], hashlib.sha256(data).hexdigest().upper())
            self.assertEqual(self.request(self.web, release["download_path"]), data)
        self.assertEqual(manifest["remote"]["min_client_version"], "2.5.0")
        self.request(self.web, "/api/client/version", status=404)
        self.toggle(True)
        self.assertEqual(self.config()["desired_remote_version"], "1.2.3")
        (kit / "private.key").write_bytes(b"private fixture")
        (kit / "old.zip").write_bytes(b"old fixture")
        for filename in ("private.key", "old.zip", "../client_manifest.json", "%2e%2e%2fclient_manifest.json",
                         "..\\client_manifest.json", "missing.zip"):
            self.request(self.web, "/download/remote/" + filename, status=404)
        (kit / "remote_manifest.json").write_text(
            json.dumps({"version": "1.2.3", "sha256": "0" * 64}), encoding="utf-8",
        )
        self.assertFalse(self.config()["desired_remote_version"])
        self.request(self.web, "/download/remote/eva-remote-bundle.zip", status=404)

    def test_client_release_must_match_cached_manifest(self) -> None:
        self.hub.remote.release_feed = SimpleNamespace(current=self.kit, disabled=False)
        self.assertFalse(self.request(self.web, "/api/releases/manifest")["client"]["available"])
        path = self.kit / "EVA-Hub-Connect.exe"
        path.write_bytes(b"client fixture")
        self.request(self.web, "/download/EVA-Hub-Connect.exe", status=404)
        manifest = {"version": "1.0", "exe_sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
        (self.kit / "client_manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        self.assertEqual(self.request(self.web, "/download/EVA-Hub-Connect.exe"), path.read_bytes())
        path.write_bytes(b"unpublished client")
        self.assertFalse(self.request(self.web, "/api/releases/manifest")["client"]["available"])
        self.request(self.web, "/download/EVA-Hub-Connect.exe", status=404)

    def test_no_local_or_database_fallback(self) -> None:
        self.toggle(True)
        legacy = self.hub.config.data_dir / "client-kit" / "remote"
        legacy.mkdir(parents=True)
        (legacy / "eva-remote-bundle.zip").write_bytes(b"ignored")
        (legacy / "remote_manifest.json").write_text('{"version":"1.1"}')
        self.assertFalse(self.config()["desired_remote_version"])
        self.request(self.web, "/download/remote/eva-remote-bundle.zip", status=404)
        self.assertTrue(self.request(self.web, "/api/releases/manifest")["updates_disabled"])
        status = self.request(self.web, "/api/admin/releases", {}, self.admin)
        self.assertEqual(status["state"], "unconfigured")
        self.assertFalse(status["android"]["available"])
        self.assertFalse(status["client"]["available"])

    def test_runtime_manifest_download_and_integrity(self) -> None:
        self.hub.remote.release_feed = SimpleNamespace(current=self.kit, disabled=False)
        self.assertFalse(self.request(self.web, "/api/releases/manifest")["runtime"]["available"])
        self.request(self.web, "/download/runtime/node-win-x64.zip", status=404)
        rt = self.kit / "runtime"
        rt.mkdir(parents=True, exist_ok=True)
        payload = b"portable-node-zip-fixture"
        digest = hashlib.sha256(payload).hexdigest().upper()
        (rt / "node-win-x64.zip").write_bytes(payload)
        (rt / "runtime_manifest.json").write_text(json.dumps({
            "version": "24.18.0", "arch": "x64", "artifact_name": "node-win-x64.zip",
            "sha256": digest, "size_bytes": len(payload),
            "download_path": "/download/runtime/node-win-x64.zip",
        }), encoding="utf-8")
        manifest = self.request(self.web, "/api/releases/manifest")
        release = manifest["runtime"]
        self.assertIs(release["available"], True)
        self.assertEqual(release["version"], "24.18.0")
        self.assertEqual(release["arch"], "x64")
        self.assertEqual(release["sha256"], digest)
        self.assertEqual(release["size_bytes"], len(payload))
        self.assertEqual(release["download_path"], "/download/runtime/node-win-x64.zip")
        self.assertEqual(self.request(self.web, release["download_path"]), payload)
        self.assertEqual(self.request(self.web, "/download/runtime/runtime_manifest.json")["version"], "24.18.0")
        for bad in ("../client_manifest.json", "..\\client_manifest.json", "other.zip", "node.exe"):
            self.request(self.web, "/download/runtime/" + bad, status=404)
        (rt / "node-win-x64.zip").write_bytes(b"tampered")
        self.assertFalse(self.request(self.web, "/api/releases/manifest")["runtime"]["available"])
        self.request(self.web, "/download/runtime/node-win-x64.zip", status=404)


if __name__ == "__main__":
    unittest.main()
