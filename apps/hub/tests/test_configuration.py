"""Deployment, upgrade and enrollment checks using only temporary loopback instances."""
import contextlib
from dataclasses import replace
import http.client
import io
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from apps.hub.run import check_setup, guide
from eva_hub.config import HubConfig, parse_private_ips
from eva_hub.server import EvaHubServer, SCRIPT_DIR, _cert_sha256


class ConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.routes = self.root / "routes.json"
        self.admin = self.root / "bootstrap"
        self.settings = {
            "EVA_HUB_DATA_DIR": str(self.root / "data"),
            "EVA_HUB_WEB_PORT": "0",
            "EVA_HUB_MCP_PORT": "0",
            "EVA_HUB_UPDATES_FILE": str(self.root / "updates.json"),
        }

    def config(self):
        with patch.dict(os.environ, self.settings, clear=True):
            return HubConfig.from_env()

    def write_routes(self, *routes):
        self.routes.write_text(json.dumps(routes), encoding="utf-8")
        self.settings["EVA_HUB_ROUTES_FILE"] = str(self.routes)

    def test_preflight_checks_dashboard_profile_unless_operator_config_takes_precedence(self):
        self.settings.update(EVA_HUB_LAN_HOST="10.0.1.7", EVA_HUB_RELAY_PUBLIC_URL="https://relay.example")
        config = self.config()
        config.data_dir.mkdir(exist_ok=True)
        config.console_updates_path.write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(SystemExit, "无法验证发布配置"):
            check_setup(replace(config, updates_file=None))
        config.updates_file.write_text('{"provider":"disabled"}', encoding="utf-8")
        check_setup(config)

    def test_private_ips_reject_invalid_entries(self):
        self.assertEqual(parse_private_ips(""), ())
        self.assertEqual(parse_private_ips("10.0.1.2, 100.64.1.2,10.0.1.2"), ("10.0.1.2", "100.64.1.2"))
        for raw in ("10.1.1.2,", "10.1.1.2, ,10.1.1.3", "127.0.0.1", "0.0.0.0", "172.32.1.2",
                    "100.128.1.1", "::1", "192.0.2.10", "10.0.0.1/24", "hub.example",
                    ",".join(f"10.0.0.{i}" for i in range(1, 66))):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                parse_private_ips(raw)

    def test_private_ips_verify_tls_web_mcp_and_guide(self):
        self.settings.pop("EVA_HUB_UPDATES_FILE")
        hosts = ("10.0.1.7", "100.64.3.9", "172.18.2.4")
        self.settings.update(EVA_HUB_LAN_HOST=hosts[0], EVA_HUB_ZEROTIER_HOST=hosts[1],
                             EVA_HUB_PRIVATE_IPS=",".join(hosts),
                             EVA_HUB_RELAY_PUBLIC_URL="https://relay.example")
        config = self.config()
        self.assertEqual(config.private_ips, hosts)
        check_setup(config)
        hub = EvaHubServer(config)
        self.addCleanup(hub.stop)
        mcp, web = hub.start()
        check_setup(config)
        ctx = ssl.create_default_context(cafile=str(config.effective_cert_path))
        for host in hosts:
            for port, method, path, status in ((web, "GET", "/api/bootstrap/state", 200),
                                               (mcp, "POST", "/mcp", 401)):
                # Route locally while checking the real TLS identity and HTTP Host for each address.
                with self.subTest(host=host, port=port), socket.create_connection(("127.0.0.1", port), 5) as sock:
                    conn = http.client.HTTPConnection(host, port, timeout=5)
                    try:
                        conn.sock = ctx.wrap_socket(sock, server_hostname=host)
                        conn.request(method, path)
                        with conn.getresponse() as response:
                            self.assertEqual(response.status, status)
                    finally:
                        conn.close()
        with contextlib.redirect_stdout(io.StringIO()) as output:
            guide(replace(config, web_port=web, mcp_port=mcp))
        for host in hosts:
            self.assertIn(f"https://{host}:{web}", output.getvalue())
            self.assertIn(f"https://{host}:{mcp}/mcp", output.getvalue())
        self.assertIn("Windows 首选主机    " + hosts[0], output.getvalue())
        self.assertIn("Windows ZeroTier 备用主机    " + hosts[1], output.getvalue())
        self.assertNotIn("Android Remote 备用地址", output.getvalue())
        with patch("apps.hub.run.health"), contextlib.redirect_stdout(io.StringIO()) as private_output:
            guide(replace(config, relay_port=18090, relay_public_url=f"http://{hosts[0]}:18090"))
        for host in hosts[1:]:
            self.assertIn(f"Android Remote 备用地址    http://{host}:18090", private_output.getvalue())

    def test_private_ips_keep_explicit_host_allowlist(self):
        self.settings.update(EVA_HUB_PRIVATE_IPS="10.0.1.7,100.64.3.9",
                             EVA_HUB_ALLOWED_HOSTS="10.0.1.7:18096")
        hub = EvaHubServer(self.config())
        self.addCleanup(hub.stop)
        _, web = hub.start()
        ctx = ssl.create_default_context(cafile=str(hub.config.effective_cert_path))
        for host, status in (("10.0.1.7:18096", 200), ("100.64.3.9:18096", 403)):
            conn = http.client.HTTPSConnection("127.0.0.1", web, context=ctx, timeout=5)
            try:
                conn.request("GET", "/api/bootstrap/state", headers={"Host": host})
                with conn.getresponse() as response:
                    self.assertEqual(response.status, status)
            finally:
                conn.close()

    def test_existing_single_address_certificate_is_preserved(self):
        self.settings.pop("EVA_HUB_UPDATES_FILE")
        self.settings.update(EVA_HUB_LAN_HOST="10.0.1.7", EVA_HUB_RELAY_PUBLIC_URL="https://relay.example")
        config = self.config()
        hub = EvaHubServer(config)
        self.addCleanup(hub.stop)
        hub.start()
        original = _cert_sha256(config.effective_cert_path)
        self.assertTrue(original)
        check_setup(config)
        with self.assertRaisesRegex(SystemExit, "100[.]64[.]3[.]9"):
            check_setup(replace(config, private_ips=(config.lan_host, "100.64.3.9")))
        self.assertEqual(_cert_sha256(config.effective_cert_path), original)

    def test_upgrade_reads_routes_without_overwriting_state(self):
        first = secrets.token_urlsafe(20)
        self.admin.write_text(first + "\n", encoding="utf-8")
        self.settings["EVA_HUB_ADMIN_CODE_FILE"] = str(self.admin)
        self.settings["EVA_HUB_RELAY_REALM_ID"] = "team"
        self.settings["EVA_HUB_LAN_HOST"] = "hub.example"
        record = {"id": "main", "name": "Office", "endpoint": "https://relay.example", "notes": "admin only"}
        hub = EvaHubServer(self.config())
        state = hub.runtime
        self.assertTrue(state.verify_admin(first))
        self.assertNotIn(first, repr(state.config))
        self.assertEqual(state.config.updates_file, (self.root / "updates.json").resolve())
        self.assertEqual(state.release_status()["state"], "invalid")
        self.assertEqual(state.overview()["onboarding"]["lan_host"], "hub.example")
        state.remote.upsert_route(dict(record, id="manual"))
        device = state.devices.provision_device(name="PC", scopes={"remote_control": True})["device"]
        actor = {"actor_type": "admin_web", "actor_id": "admin", "actor_name": "Admin"}
        secret = secrets.token_hex(20)
        entry = state.vault.upsert_entry({"name": "Demo", "secret": {"password": secret}}, **actor, is_admin=True)
        hub.stop()

        self.admin.unlink()
        self.write_routes(record, dict(record, id="first", priority=1), dict(record, id="off", enabled=False))
        hub = EvaHubServer(self.config())
        state = hub.runtime
        self.assertTrue(state.verify_admin(first))
        self.assertTrue(secret == state.vault.read_secret(entry["id"], **actor)["secret"]["password"])
        self.assertTrue(state.remote.overview()["routes_managed"])
        with self.assertRaises(PermissionError):
            state.remote.delete_route("main")
        with self.assertRaises(PermissionError):
            state.remote.upsert_route(record)
        config = state.remote.get_device_remote_config(device)
        self.assertEqual([r["id"] for r in config["routes"]], ["first", "main"])
        self.assertEqual(config["routes"][0]["realm_id"], "team")
        self.assertNotIn("notes", config["routes"][0])
        hub.stop()

        self.write_routes(dict(record, endpoint="https://new.example"))
        hub = EvaHubServer(self.config())
        new = hub.runtime.remote.get_device_remote_config(device)
        self.assertNotEqual(new["revision"], config["revision"])
        self.assertEqual(new["routes"][0]["endpoint"], "https://new.example")
        hub.stop()
        del self.settings["EVA_HUB_ROUTES_FILE"]
        hub = EvaHubServer(self.config())
        self.assertEqual([r["id"] for r in hub.runtime.remote.list_routes()], ["manual"])
        hub.stop()

        key = self.config().effective_master_key_file
        key.rename(self.root / "original")
        with self.assertRaisesRegex(RuntimeError, "original master key"):
            EvaHubServer(self.config())
        self.assertFalse(key.exists())

    def test_unclaimed_codes_cannot_cross_route_changes(self):
        route = {"id": "one", "name": "Demo", "realm_id": "team", "endpoint": "https://relay.example"}
        self.write_routes(route)
        hub = EvaHubServer(self.config())
        device = hub.runtime.devices.provision_device(name="Demo", scopes={"remote_control": True})["device"]
        manager = hub.runtime.remote
        with self.assertRaises(ValueError):
            manager.issue_provision(device["id"], "unknown", secrets.token_hex(24))
        manager.issue_provision(device["id"], "team", secrets.token_hex(24))
        hub.stop()

        self.write_routes(dict(route, priority=8, name="Same relay"))
        hub = EvaHubServer(self.config())
        manager = hub.runtime.remote
        self.assertEqual(len(manager.get_device_remote_config(device)["provisions"]), 1)
        hub.stop()
        for change in ({"endpoint": "https://new.example"}, {"realm_id": "other"}):
            self.write_routes(route)
            hub = EvaHubServer(self.config())
            hub.runtime.remote.issue_provision(device["id"], "team", secrets.token_hex(24))
            hub.stop()
            self.write_routes(dict(route, **change))
            hub = EvaHubServer(self.config())
            self.assertFalse(hub.runtime.remote.get_device_remote_config(device)["provisions"])
            hub.stop()
            self.write_routes(route)
            hub = EvaHubServer(self.config())
            self.assertFalse(hub.runtime.remote.get_device_remote_config(device)["provisions"])
            hub.stop()

    def test_malformed_external_configuration_is_rejected(self):
        route = {"id": "main", "name": "Demo", "endpoint": "https://example.org"}
        for values in ([route, route], [dict(route, priority="ten")], [dict(route, unexpected=True)],
                       [dict(route, endpoint="https://user@example.org")], [dict(route, id="")]):
            self.write_routes(*values)
            with self.assertRaises(ValueError):
                EvaHubServer(self.config())
        self.settings["EVA_HUB_ADMIN_CODE_FILE"] = str(self.admin)
        with self.assertRaises(FileNotFoundError):
            self.config()

    def test_builtin_relay_provision_uses_current_config(self):
        self.write_routes({"id": "local", "name": "Local", "endpoint": "https://relay.example"})
        self.settings["EVA_HUB_RELAY_ACCOUNT"] = "admin@example.org"
        password = self.root / "relay-login"
        password.write_text(secrets.token_urlsafe(20), encoding="utf-8")
        self.settings["EVA_HUB_RELAY_PASSWORD_FILE"] = str(password)
        hub = EvaHubServer(self.config())
        self.addCleanup(hub.stop)
        hub.start_relay(0)
        state = hub.runtime
        device = state.devices.provision_device(name="PC", scopes={"remote_control": True})["device"]
        config = state.remote.get_device_remote_config(device)
        self.assertEqual(len(config["provisions"]), 1)
        self.assertEqual(config["provisions"][0]["realm_id"], "remote")
        self.assertFalse(state.remote.get_device_remote_config(device)["provisions"])

    def test_bootstrap_requires_local_interface_and_host(self):
        hub = EvaHubServer(self.config())
        self.addCleanup(hub.stop)
        _, web = hub.start()
        ctx = ssl.create_default_context(cafile=str(hub.runtime.config.effective_cert_path))
        for hostname, status in (("other.example", 403), ("localhost", 200), ("localhost", 409)):
            conn = http.client.HTTPSConnection("127.0.0.1", web, context=ctx, timeout=5)
            try:
                body = json.dumps({"code": secrets.token_hex(16)})
                headers = {"Host": hostname, "Origin": "https://" + hostname, "X-EVA-UI": "1",
                           "Content-Type": "application/json"}
                conn.request("POST", "/api/bootstrap/setup", body, headers)
                with conn.getresponse() as response:
                    self.assertEqual(response.status, status)
            finally:
                conn.close()

    def test_bridge_trust_and_enrollment(self):
        hub = EvaHubServer(self.config())
        self.addCleanup(hub.stop)
        mcp, _ = hub.start()
        path = self.root / "device.json"
        cfg = {"endpoints": [f"https://127.0.0.1:{mcp}/mcp"],
               "token": hub.runtime.devices.provision_device(name="Demo")["token"],
               "cert_sha256": _cert_sha256(hub.runtime.config.effective_cert_path)}
        body = json.dumps({"id": 7, "jsonrpc": "2.0", "method": "tools/call",
                           "params": {"name": "eva_whoami", "arguments": {}}}).encode() + b"\n"
        commands = [[sys.executable, "-B", str(SCRIPT_DIR / "eva-hub-bridge.py"), "--config", str(path)]]
        if os.name == "nt" and shutil.which("powershell.exe"):
            commands.append(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                             "-File", str(SCRIPT_DIR / "eva-hub-bridge.ps1"), "-ConfigPath", str(path)])
        for command in commands:
            for valid in (True, False):
                with self.subTest(bridge=Path(command[0]).name, valid=valid):
                    entry = cfg if valid else dict(cfg, cert_sha256="0" * 64)
                    path.write_text(json.dumps(entry), encoding="utf-8")
                    result = subprocess.run(command, input=body, capture_output=True, timeout=20)
                    self.assertEqual(result.returncode, 0)
                    self.assertFalse(cfg["token"].encode() in result.stdout + result.stderr)
                    response = json.loads(result.stdout)
                    self.assertIn("result" if valid else "error", response)
                    self.assertEqual(response["id"], 7)
