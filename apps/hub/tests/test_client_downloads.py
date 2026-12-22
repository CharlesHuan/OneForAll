"""First boot -> local Git release -> Hub console and authenticated Android."""
from __future__ import annotations

import base64
import hashlib
import http.client
import json
import runpy
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid
import zipfile
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from eva_hub.config import HubConfig
from eva_hub.git_releases import GitReleases
from eva_hub.hub_update import HubUpdater
from eva_hub.server import EvaHubServer
from test_release_kit import kit


class ClientDownloadTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        files, requests = {}, []
        self.pending = threading.Event()
        self.allow = threading.Event()
        owner = self

        class Repository(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                requests.append(self.path)
                owner.pending.set()
                owner.allow.wait(6)
                content = files.get(self.path)
                self.send_response(200 if content else 404)
                self.send_header("Content-Length", str(len(content or b"")))
                self.end_headers()
                if content:
                    self.wfile.write(content)

        git = self.enterContext(HTTPServer(("127.0.0.1", 0), Repository))
        thread = threading.Thread(target=git.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(git.shutdown)
        self.addCleanup(self.allow.set)
        provider = GitReleases("gitea", "demo/releases", f"http://127.0.0.1:{git.server_port}")
        stage = root / "publish"
        apk = root / "EVA-arm64.apk"
        self.payload = b"fixture" * 65536
        apk.write_bytes(self.payload)
        archive = root / "EVA-Windows-client-kit-1.2.3-x64.zip"
        with zipfile.ZipFile(archive, "w") as bundle:
            for name, body in kit().items():
                bundle.writestr(name, body)
        script = Path(__file__).resolve().parents[3] / "scripts/prepare-release.py"
        prepare = runpy.run_path(str(script))["prepare"]
        android = dict(packageId="app.eva.remote.clean", versionCode=123, versionName="1.2.3",
                       sizeBytes=len(self.payload), sha256=hashlib.sha256(self.payload).hexdigest())
        with patch.dict(prepare.__globals__, inspect_apk=lambda *_: android):
            prepare(provider, "v1.2.3", apk, archive, root, stage, Ed25519PrivateKey.generate(),
                    hub_commit="a" * 40)
        assets = []
        for asset in (stage / "release").iterdir():
            files["/demo/releases/releases/download/v1.2.3/" + asset.name] = asset.read_bytes()
            assets.append(dict(name=asset.name, size=asset.stat().st_size))
        self.latest = "/api/v1/repos/demo/releases/releases/latest"
        files[self.latest] = json.dumps(dict(
            tag_name="v1.2.3", assets=assets, prerelease=False, draft=False,
            url=provider.origin + "/api/v1/repos/demo/releases/releases/1",
        )).encode()
        self.files, self.requests = files, requests
        # Existing Hub admins import the release attachment without a Linux installer.
        updates = stage / "release/updates.json"
        self.profile = json.loads(updates.read_bytes())
        self.config = HubConfig(data_dir=root / "data", updates_file=updates,
                                mcp_port=0, web_port=0, use_tls=False)

    def start(self):
        self.hub = EvaHubServer(self.config)
        _, self.web = self.hub.start()
        self.relay = self.hub.start_relay(0)
        self.admin = {"Cookie": "evahub_sid=" + self.hub.runtime.create_session("127.0.0.1")}
        self.ui = {"Origin": f"http://127.0.0.1:{self.web}", "X-EVA-UI": "1"}

    def call(self, path, headers=None, *, port=None, post=False, data=None, status=(200,)):
        conn = http.client.HTTPConnection("127.0.0.1", port or self.web, timeout=6)
        try:
            if post:
                payload = data if isinstance(data, bytes) else json.dumps(data if data is not None else {}).encode()
                conn.request("POST", path, payload, {"Content-Type": "application/json", **(headers or {})})
            else:
                conn.request("GET", path, headers=headers or {})
            response = conn.getresponse()
            body = response.read()
            self.assertIn(response.status, status, path)
            return json.loads(body) if "json" in response.getheader("Content-Type", "") else body
        finally:
            conn.close()

    def state(self, refresh=False):
        return self.call("/api/admin/releases" + ("/refresh" if refresh else ""),
                         {**self.ui, **self.admin}, post=True, status=(200, 202))

    def configure(self, profile, *, headers=None, status=(200, 202)):
        result = self.call("/api/admin/releases/configure",
                           {**self.ui, **self.admin} if headers is None else headers,
                           post=True, data=profile, status=status)
        reply = json.dumps(result)
        self.assertFalse("publicKey" in reply or self.profile["publicKey"] in reply)
        return result

    def finish(self):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            status = self.state()
            if status["state"] != "syncing":
                return status
            time.sleep(.02)
        self.fail("Release check did not finish")

    def paired(self, role):
        pair = self.hub.runtime.relay_store.register(dict(
            deviceId=str(uuid.uuid4()), name="Fixture", role=role, platform="android" if role == "client" else "windows",
            clientVersion="1.2.3", identityKey=secrets.token_urlsafe(32)))
        return {"Authorization": "Bearer " + pair["accessToken"]}

    def test_console_configuration_requires_admin_and_valid_trust(self):
        self.config = replace(self.config, updates_file=None)
        self.start()
        self.addCleanup(self.hub.stop)
        self.configure(self.profile, headers=self.ui, status=(401,))
        self.configure(self.profile, headers=self.admin, status=(403,))
        self.configure(self.profile, headers={**self.admin, **self.ui, "Origin": "https://other.invalid"},
                       status=(403,))
        self.configure(b'{"provider":"github",' + json.dumps(self.profile).encode()[1:], status=(400,))
        self.configure(b' ' * 8192 + b'{}', status=(413,))
        for bad in ({"provider": "disabled"}, {**self.profile, "publicKey": ""},
                    {**self.profile, "unexpected": "field"}, {**self.profile, "server": "http://example.org"},
                    {**self.profile, "repository": "bad/path/releases"},
                    {k: v for k, v in self.profile.items() if k != "publicKey"}):
            self.configure(bad, status=(400,))
        self.assertEqual(self.state()["state"], "unconfigured")
        self.assertFalse(self.requests)

    def test_external_configuration_remains_read_only(self):
        self.allow.set()
        self.start()
        self.addCleanup(self.hub.stop)
        self.assertFalse(self.finish()["editable"])
        count = len(self.requests)
        self.configure({**self.profile, "repository": "other/releases"}, status=(403,))
        self.assertTrue(json.loads(self.config.updates_file.read_bytes()) == self.profile)
        self.assertEqual(len(self.requests), count)

    def test_console_setup_activates_both_clients_and_survives_failed_switch_and_restart(self):
        self.config = replace(self.config, updates_file=None)
        self.start()
        try:
            initial = self.state()
            self.assertEqual(initial["state"], "unconfigured")
            self.assertTrue(initial["editable"])
            self.assertFalse(self.requests)
            pending = self.configure(self.profile)
            self.assertTrue(self.pending.wait(3))
            self.assertTrue(pending["configuring"])
            self.assertEqual((pending["state"], pending["provider"]), ("syncing", ""))
            self.assertFalse(self.config.console_updates_path.exists())
            self.configure(self.profile, status=(409,))
            self.assertFalse(self.state()["client"]["available"])
            self.allow.set()
            ready = self.finish()
            self.assertEqual((ready["state"], ready["repository"], ready["server"]),
                             ("ready", self.profile["repository"], self.profile["server"]))
            self.assertTrue(ready["editable"])
            self.assertFalse(ready["configuring"] or ready["configuration_failed"])
            self.assertFalse(self.profile["publicKey"] in json.dumps(ready))
            self.assertTrue(json.loads(self.config.console_updates_path.read_bytes()) == self.profile)
            self.assertEqual(self.requests.count(self.latest), 1)
            client, apk = ready["client"]["download_path"], ready["android"]["download_path"]
            self.assertEqual(self.call(client), b"tray")
            self.assertTrue(self.call(apk, self.admin) == self.payload)
            phone = self.paired("client")
            self.assertTrue(self.call("/updates/eva-remote.apk", phone, port=self.relay) == self.payload)

            self.configure({**self.profile, "repository": "missing/releases"})
            failed = self.finish()
            self.assertEqual((failed["state"], failed["issue"]), ("failed", "source"))
            self.assertTrue(failed["configuration_failed"])
            self.assertEqual(failed["repository"], self.profile["repository"])
            self.assertTrue(json.loads(self.config.console_updates_path.read_bytes()) == self.profile)
            self.assertEqual(self.call(client), b"tray")
            self.assertTrue(self.call("/updates/eva-remote.apk", phone, port=self.relay) == self.payload)
        finally:
            self.allow.set()
            self.hub.stop()
        self.files.clear()
        count = len(self.requests)
        self.start()
        self.addCleanup(self.hub.stop)
        self.assertEqual(self.state()["state"], "ready")
        self.assertEqual(self.call(client), b"tray")
        self.assertTrue(self.call(apk, self.admin) == self.payload)
        self.assertEqual(len(self.requests), count)

    def test_unverified_source_stays_unconfigured_and_a_trusted_pin_can_retry(self):
        self.config = replace(self.config, updates_file=None)
        self.allow.set()
        self.start()
        self.addCleanup(self.hub.stop)
        self.configure({**self.profile, "publicKey": base64.b64encode(secrets.token_bytes(32)).decode()})
        state = self.finish()
        self.assertEqual((state["state"], state["issue"], state["provider"]), ("failed", "verification", ""))
        self.assertTrue(state["configuration_failed"] and state["editable"])
        self.assertFalse(self.config.console_updates_path.exists())
        self.assertFalse(state["client"]["available"] or state["android"]["available"])
        self.assertFalse(any(path.endswith((".apk", ".zip")) for path in self.requests))
        manifest = self.files["/demo/releases/releases/download/v1.2.3/clients.json"]
        pinned = self.latest.removesuffix("latest") + "tags/v1.2.3"
        self.files[pinned] = self.files[self.latest]
        profile = {k: v for k, v in self.profile.items() if k != "publicKey"}
        self.configure({**profile, "releaseTag": "v1.2.3", "manifestSha256": hashlib.sha256(manifest).hexdigest()})
        self.assertEqual(self.finish()["state"], "ready")
        self.assertEqual(self.requests.count(pinned), 1)

    def test_legacy_release_is_explained_and_can_be_retried(self):
        complete = self.files[self.latest]
        old = json.loads(complete)
        old["assets"] = [asset for asset in old["assets"] if not asset["name"].startswith("clients.json")]
        self.files[self.latest] = json.dumps(old).encode()
        self.allow.set()
        self.start()
        self.addCleanup(self.hub.stop)
        state = self.finish()
        self.assertEqual((state["state"], state["issue"]), ("failed", "missing_metadata"))
        self.assertFalse(state["client"]["available"] or state["android"]["available"])
        self.assertEqual(self.requests, [self.latest])
        self.files[self.latest] = complete
        self.state(refresh=True)
        self.assertEqual(self.finish()["state"], "ready")

    def test_authenticated_source_and_coalesced_client_fallback(self):
        self.allow.set()
        self.start()
        self.addCleanup(self.hub.stop)
        self.assertEqual(self.finish()["state"], "ready")
        phone = self.paired("client")
        for path in ("/updates/source.json", "/updates/android.json?refresh=1"):
            self.call(path, port=self.relay, status=(401,))
            self.call(path, self.paired("host"), port=self.relay, status=(403,))
        self.assertTrue(self.call("/api/releases/source") == self.profile)
        self.assertTrue(self.call("/updates/source.json", phone, port=self.relay) == self.profile)
        self.assertEqual(self.requests.count(self.latest), 1)
        url = "/api/releases/manifest?refresh=1"
        self.call(url, {"Sec-Fetch-Site": "cross-site"}, status=(403,))
        self.allow.clear()
        self.assertEqual(self.call(url, status=(202,)), {"state": "syncing"})
        self.assertEqual(self.call("/updates/android.json?refresh=1", phone, port=self.relay,
                                   status=(202,)), {"state": "syncing"})
        self.allow.set()
        self.assertEqual(self.finish()["state"], "ready")
        self.call(url)
        self.assertEqual(self.call("/updates/android.json?refresh=1", phone, port=self.relay)["versionCode"], 123)
        self.assertEqual(self.requests.count(self.latest), 2)

    def test_hub_updater_admin_and_origin(self):
        self.allow.set()
        self.start()
        self.addCleanup(self.hub.stop)
        for action in ("", "/check", "/apply", "/trust"):
            path = "/api/admin/system-update" + action
            self.call(path, self.ui, post=True, status=(401,))
            self.call(path, self.admin, post=True, status=(403,))
        headers = {**self.admin, **self.ui}
        self.assertFalse(self.call("/api/admin/system-update", headers, post=True)["enabled"])
        self.call("/api/admin/system-update/check", headers, post=True, status=(400,))
        self.call("/api/admin/system-update/apply", headers, post=True, status=(400,))
        self.call("/api/admin/system-update/trust", headers, post=True, status=(400,))

    def test_first_trust_from_dashboard_survives_restart_without_deploying(self):
        from scripts import hub_updater as host

        self.config = replace(self.config, updates_file=None)
        mail = self.config.data_dir.parent / "updater"
        updater = HubUpdater(mail)
        updater.outbox.mkdir(parents=True)
        updater.request.parent.mkdir()
        self.enterContext(patch.object(host, "ROOT", mail))
        origin = "https://example.org/operator/source.git"
        host.save("settings.json", {"profile": {}, "origin": origin, "verifier": "image",
                                    "spec": {"services": {"hub": {}}}})
        host.save("outbox/ready.json", {"enabled": True, "profile": {}})
        self.start()
        self.hub.runtime.hub_updater = updater
        self.addCleanup(self.hub.stop)

        def admin(action="", data=None, status=(200,)):
            return self.call("/api/admin/system-update" + action, {**self.ui, **self.admin},
                             post=True, data=data, status=status)

        info = admin()
        self.assertEqual((info["installed"], info["enabled"], info["setup"]), (True, False, "missing"))
        admin("/trust", {"digest": "a" * 64}, (400,))
        admin("/check", status=(400,))
        self.assertFalse(self.requests or updater.request.exists())
        self.configure(self.profile)
        self.assertTrue(self.pending.wait(3))
        admin("/trust", {"digest": "a" * 64}, (409,))
        self.allow.set()
        self.assertEqual(self.finish()["state"], "ready")
        info = admin()
        self.assertEqual(info["setup"], "confirm")
        self.assertFalse(info["enabled"] or updater.request.exists())
        self.assertNotIn("publicKey", json.dumps(info))
        source = info["source"]
        self.assertEqual(source["fingerprint"], hashlib.sha256(base64.b64decode(self.profile["publicKey"])).hexdigest())
        selection = {"digest": source["digest"]}
        for bad in ({"digest": "f" * 64}, {**selection, "origin": origin}, self.profile):
            admin("/trust", bad, (400,))
        self.assertFalse(updater.request.exists())

        # Exercise both isolated Python entry points with the actual signed
        # fixture and HTTP repository. No Docker or systemd process is invoked.
        def docker(*args, **kwargs):
            self.assertEqual(args[:2], ("docker", "run"))
            code = args[args.index("-c") + 1]
            command = [sys.executable, "-I", "-B", "-c",
                       code.replace("'/opt/eva'", repr(str(Path(__file__).resolve().parents[1])))]
            if code == host.CANDIDATE_PROFILE:
                self.assertIn("--network=none", args)
                self.assertIn("hub:ro", args)
                self.assertEqual(args[-2], "/data/console-updates.json")
                command.extend([str(self.config.console_updates_path), args[-1]])
            else:
                self.assertEqual(code, host.VERIFY)
                self.assertNotIn("--volumes-from", args)
            return subprocess.check_output(command, timeout=8, input=kwargs.get("input"), stderr=subprocess.DEVNULL)

        self.enterContext(patch.object(host, "command", side_effect=docker))
        self.enterContext(patch.object(host, "running", return_value=("hub", "image")))
        sig = "/demo/releases/releases/download/v1.2.3/hub.json.sig"
        valid = self.files[sig]
        self.files[sig] = bytes(64)
        admin("/trust", selection, (202,))
        host.worker()
        self.assertEqual(admin()["job"]["stage"], "trust_verify")
        self.assertFalse(admin()["enabled"])
        self.assertEqual(json.loads((mail / "settings.json").read_bytes())["profile"], {})
        self.files[sig] = valid
        job = admin("/trust", selection, (202,))
        self.assertEqual(json.loads(updater.request.read_bytes()), {**job, **selection, "action": "trust"})
        admin("/trust", selection, (409,))
        self.configure(self.profile, status=(409,))
        host.worker()
        self.hub.runtime.hub_updater = HubUpdater(mail)
        ready = admin()
        self.assertTrue(ready["enabled"])
        self.assertEqual((ready["setup"], ready["job"]["stage"]), ("ready", "trusted"))
        pinned = json.loads((mail / "settings.json").read_bytes())
        self.assertTrue(pinned["profile"] == self.profile and pinned["origin"] == origin)
        admin("/trust", selection, (400,))
        self.assertFalse(updater.request.exists())
        self.assertEqual(self.requests.count(sig), 2)

    def test_first_boot_manual_refresh_and_offline_restart(self):
        self.start()
        try:
            self.assertTrue(self.pending.wait(3))
            self.assertEqual(self.state()["state"], "syncing")
            self.assertEqual(self.state(refresh=True)["state"], "syncing")
            self.call("/api/admin/releases/refresh", self.ui, post=True, status=(401,))
            self.call("/api/admin/releases/refresh", self.admin, post=True, status=(403,))
            self.call("/download/eva-remote.apk", self.admin, status=(404,))
            self.allow.set()
            state = self.finish()
            self.assertEqual((state["state"], state["provider"], state["tag"]), ("ready", "gitea", "v1.2.3"))
            self.assertEqual(self.requests.count(self.latest), 1)
            count = len(self.requests)
            self.assertEqual(self.call(state["client"]["download_path"]), b"tray")
            apk = state["android"]["download_path"]
            self.call(apk, status=(401,))
            self.assertEqual(self.call(apk, self.admin), self.payload)
            self.call("/api/releases/manifest", {"X-EVA-Update-Check": "1"})
            phone, host = self.paired("client"), self.paired("host")
            for path in ("/updates/android.json", "/updates/eva-remote.apk"):
                self.call(path, port=self.relay, status=(401,))
                self.call(path, host, port=self.relay, status=(403,))
            manifest = self.call("/updates/android.json", phone, port=self.relay)
            self.assertEqual(manifest["apkUrl"], "/updates/eva-remote.apk")
            self.assertEqual(manifest["versionCode"], 123)
            data = self.call(manifest["apkUrl"], phone, port=self.relay)
            self.assertEqual(data, self.payload)
            self.assertEqual(hashlib.sha256(data).hexdigest(), manifest["sha256"])
            self.assertEqual(len(self.requests), count)
            self.files.clear()
            self.state(refresh=True)
            self.assertEqual(self.finish()["state"], "failed")
            self.assertEqual(self.call(apk, self.admin), data)
            self.assertEqual(self.call(state["client"]["download_path"]), b"tray")
        finally:
            self.allow.set()
            self.hub.stop()
        count = len(self.requests)
        self.start()
        self.addCleanup(self.hub.stop)
        self.assertEqual(self.state()["state"], "ready")
        self.assertEqual(self.call(apk, self.admin), self.payload)
        self.assertEqual(len(self.requests), count)
