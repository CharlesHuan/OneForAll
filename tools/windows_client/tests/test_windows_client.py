"""Exercise the real tray sync engine with an isolated loopback Hub."""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(REPO / path) for path in ("", "apps/hub", "apps/relay", "apps/hub/tests")]

from eva_hub.chat_snapshots import push_snapshot
from eva_hub.config import HubConfig
from test_release_kit import kit
from eva_hub.server import EvaHubServer, _cert_sha256


def build_windows_tests(output, main):
    client = REPO / "tools/windows_client"
    service = REPO / "tools/windows_service"
    csc = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    references = ("System", "System.Core", "System.Drawing", "System.Windows.Forms", "System.Web.Extensions",
                  "System.ServiceProcess", "System.IO.Compression", "System.IO.Compression.FileSystem",
                  "System.Runtime.Serialization", "System.Xml")
    helpers = ("RuntimeSettings.cs", "VersionStore.cs", "NodeRuntime.cs", "ServiceIpc.cs", "HubSyncClient.cs", "GitRelease.cs")
    # The windows of the client load this resource. An empty 16 x 16 image is enough here.
    icon = output.with_suffix(".ico")
    icon.write_bytes(struct.pack("<3H4B2H2I", 0, 1, 1, 16, 16, 0, 0, 1, 32, 1128, 22)
                     + struct.pack("<3I2H6I", 40, 16, 32, 1, 32, *[0] * 6) + bytes(1088))
    resources = ["/resource:" + str(icon) + ",EvaHubConnect.OFA.ico"]
    if os.environ.get("EVA_TEST_BOUNCY_PACKAGE"):
        package = Path(os.environ["EVA_TEST_BOUNCY_PACKAGE"])
        if hashlib.sha256(package.read_bytes()).hexdigest() != "623936fb1fd171579c706390390711282898cf2c759a5167852e5ab82208f8cb":
            raise ValueError("Unexpected test dependency")
        with zipfile.ZipFile(package) as archive:
            dll = output.parent / "BouncyCastle.Cryptography.dll"
            dll.write_bytes(archive.read("lib/net461/BouncyCastle.Cryptography.dll"))
            resources.append("/resource:" + str(dll) + "," + dll.name)
    subprocess.run([csc, "/nologo", "/target:exe", "/platform:anycpu", "/codepage:65001", "/utf8output",
                    "/main:" + main, "/out:" + str(output), *resources,
                    *("/reference:" + name + ".dll" for name in references),
                    *sorted(client.glob("*.cs")), *(service / name for name in helpers),
                    Path(__file__).with_name("ChatSnapshotTests.cs")], cwd=REPO, check=True)


@unittest.skipUnless(os.name == "nt", "requires Windows .NET Framework")
class WindowsClientTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_snapshot_state_and_endpoints(self):
        exe = self.root / "ChatSnapshotTests.exe"
        build_windows_tests(exe, main="ChatSnapshotTests")
        # Include a compressed frame that spans multiple input buffers when the
        # local Node runtime supports Zstd, without adding any test dependency.
        if shutil.which("node"):
            subprocess.run(["node", "-e", """
                const z = require('zlib');
                if (!z.zstdCompressSync) process.exit(0);
                const line = JSON.stringify({type:'response_item',
                    payload:{type:'message',role:'user',content:'test'}}) + '\\n';
                const frame = z.zstdCompressSync(Buffer.from(line.repeat(8000)));
                require('fs').writeFileSync('frame.zst', frame);
            """], check=True, cwd=self.root, timeout=15)
        result = subprocess.run([exe], capture_output=True, cwd=self.root, timeout=45)
        self.assertEqual(result.returncode, 0, "Snapshot or settings round trip failed")

    def test_logon_keeps_the_daemon_console_hidden(self):
        exe = self.root / "WindowsDaemonLogin.exe"
        build_windows_tests(exe, main="WindowsDaemonLogin")
        result = subprocess.run([exe], capture_output=True, cwd=self.root, timeout=25,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(result.returncode, 0, "Daemon login must start without a console or a start command")

    def test_phone_approval_runs_the_installed_engine(self):
        if not shutil.which("node"):
            self.skipTest("requires Node.js 20 or later")
        exe = self.root / "WindowsPhoneApproval.exe"
        build_windows_tests(exe, main="WindowsPhoneApproval")
        home, runtime = self.root / "home", self.root / "state/remote"
        engine = runtime / "versions/1.2.3/eva-remote-host.mjs"
        engine.parent.mkdir(parents=True)
        home.mkdir()
        (runtime / "current.json").write_text(json.dumps({"version": "1.2.3", "sha256": "A" * 64}), encoding="utf-8")
        # The first phone waits in two realms behind the same address. Only the ID and the realm differ.
        phones = [dict(id=str(n) * 16, name=name, platform="android", publicKey=key * 21 + "-", realm=realm,
                       relay="https://relay.example", requestedAt=1700000000000 - n) for n, (name, key, realm) in enumerate(
                           (("小米 15", "-a", "one"), ("小米 15", "-a", "two"), ("Other", "bb", "two")))]
        (home / "phones.json").write_text(json.dumps(phones), encoding="utf-8")
        engine.write_text("""import { appendFileSync, existsSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync('calls.jsonl', JSON.stringify(args) + '\\n')
if (existsSync('outdated') || args.at(-1) === '--request=1111111111111111') process.exitCode = 1
else if (args.includes('--json')) console.log(%s)
""" % json.dumps(json.dumps(phones, ensure_ascii=False)), encoding="utf-8")
        result = subprocess.run([exe], capture_output=True, cwd=self.root, timeout=60)
        self.assertEqual(result.returncode, 0, "Phone approval failed at the indicated stage")
        calls = [json.loads(line) for line in (home / "calls.jsonl").read_text(encoding="utf-8").splitlines()]
        listing = ["--trust-phone=list", "--json"]
        self.assertEqual(calls, [["--data-dir", str(home / ".eva-hub/remote-host"), *args] for args in (
            listing, *(["--trust-phone=" + phone["publicKey"], "--request=" + phone["id"]] for phone in phones[:2]), listing)])

    def test_updates_over_pinned_https(self):
        exe = self.root / "WindowsReleaseHttps.exe"
        build_windows_tests(exe, main="WindowsReleaseHttps")
        cache = self.root / "cached"
        for name, payload in kit().items():
            path = cache / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(payload)
        config = HubConfig(data_dir=self.root / "hub", bind_host="127.0.0.1", web_port=0, mcp_port=0, use_tls=True)
        hub = EvaHubServer(config)
        _, web_port = hub.start()
        self.addCleanup(hub.stop)
        # Only a local, pre-verified kit is visible. No Git source is configured.
        hub.runtime.remote.release_feed = SimpleNamespace(current=cache, disabled=False, android=None,
                                                         current_tag=None, apk_path=None)
        cfg = dict(web=f"https://127.0.0.1:{web_port}", cert_sha256=_cert_sha256(config.effective_cert_path))
        handler = hub.web_server.RequestHandlerClass
        serve = handler.do_GET
        manifest = "/api/releases/manifest"

        def record(request):
            paths.append(request.path)
            headers.extend(k.lower() for k in request.headers if k.lower().startswith("x-eva-"))
            if request.path == "/api/releases/source":
                return request._send_json(404, {"error": "legacy"})
            if mode == "disabled":
                return request._send_json(200, {"schema_version": 2, "updates_disabled": True})
            if mode == "missing-manifest":
                return request._send_json(404, {"error": "missing"})
            if mode == "not-ready":
                return request._send_json(200, {"schema_version": 2, "remote": {"available": False}})
            return serve(request)

        for mode in ("disabled", "missing-manifest", "not-ready", "cached"):
            paths, headers = [], []
            with self.subTest(mode=mode), patch.object(handler, "do_GET", record):
                result = subprocess.run([exe, mode], input=json.dumps(cfg).encode(), capture_output=True,
                                        cwd=self.root, timeout=30)
                self.assertEqual(result.returncode, 0, mode)
                self.assertEqual(headers, [])
                source = "/api/releases/source"
                self.assertEqual(paths, [source, manifest] if mode != "cached" else [
                    source, manifest, "/download/remote/eva-remote-bundle.zip", source, manifest,
                    source, manifest, "/download/runtime/node-win-x64.zip",
                ])

    def test_connection_failures_name_the_cause(self):
        exe = self.root / "WindowsHubConnection.exe"
        build_windows_tests(exe, main="WindowsHubConnection")
        config = HubConfig(data_dir=self.root / "hub", bind_host="127.0.0.1", web_port=0, mcp_port=0, use_tls=True)
        hub = EvaHubServer(config)
        port, web_port = hub.start()
        self.addCleanup(hub.stop)
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            closed_port = unused.getsockname()[1]
        page = hub.web_server.RequestHandlerClass.do_GET

        def get(request):  # An accepted certificate and then no answer is not a certificate problem.
            return request.connection.shutdown(socket.SHUT_RDWR) if mode == "broken" else page(request)

        for mode in ("open", "forbidden", "closed", "device", "broken"):
            cfg = dict(web=f"https://127.0.0.1:{closed_port if mode == 'closed' else web_port}",
                       endpoints=[f"https://127.0.0.1:{closed_port if mode == 'device' else port}/mcp"],
                       cert_sha256=_cert_sha256(config.effective_cert_path))
            with self.subTest(mode=mode), patch.object(HubConfig, "ip_allowed", lambda *_: mode != "forbidden"), \
                    patch.object(hub.web_server.RequestHandlerClass, "do_GET", get):
                result = subprocess.run([exe, mode], input=json.dumps(cfg).encode(), capture_output=True,
                                        cwd=self.root, timeout=30)
                self.assertEqual(result.returncode, 0, "Connection check failed at the indicated stage")
        other = HubConfig(data_dir=self.root / "other", bind_host="127.0.0.1", web_port=0, mcp_port=0, use_tls=True)
        second = EvaHubServer(other)
        _, other_port = second.start()
        self.addCleanup(second.stop)
        cfg.update(web=f"https://127.0.0.1:{web_port}")
        result = subprocess.run([exe, "other", f"https://127.0.0.1:{other_port}", _cert_sha256(other.effective_cert_path)],
                                input=json.dumps(cfg).encode(), capture_output=True, cwd=self.root, timeout=30)
        self.assertEqual(result.returncode, 0, "A failed address was given the certificate of another one")

    def test_outdated_status_answers_change_nothing(self):
        exe = self.root / "WindowsStatusPoll.exe"
        build_windows_tests(exe, main="WindowsStatusPoll")
        config = HubConfig(data_dir=self.root / "hub", bind_host="127.0.0.1", web_port=0, mcp_port=0, use_tls=True)
        hub = EvaHubServer(config)
        port, web_port = hub.start()
        self.addCleanup(hub.stop)
        cfg = dict(id="0123456789abcdef", web=f"https://127.0.0.1:{web_port}", endpoints=[f"https://127.0.0.1:{port}/mcp"],
                   cert_sha256=_cert_sha256(config.effective_cert_path))
        page = hub.web_server.RequestHandlerClass.do_GET

        def get(request):
            if request.path == "/api/releases/source":  # Nothing for the window to save.
                return request._send_json(503, {})
            if request.path == "/api/bootstrap/state?answer":
                connected_again.set()
            return page(request)

        def status(request):
            request._read_json(2048)
            asked.append(request.path)
            if len(asked) != 3:
                return request._send_json(200, {"id": cfg["id"], "status": "pending"})
            connected_again.wait(20)
            return request._send_json(500 if mode == "lost" else 200, {"id": cfg["id"], "status": "denied"})

        # The window connects, asks twice and connects again before the answer to the third request arrives.
        for mode, count in (("certificate", 3), ("denied", 4), ("lost", 4)):
            asked, connected_again = [], threading.Event()
            with self.subTest(mode=mode), patch.object(hub.web_server.RequestHandlerClass, "do_GET", get), \
                    patch.object(hub.mcp_server.RequestHandlerClass, "do_POST", status):
                result = subprocess.run([exe, mode], input=json.dumps(cfg).encode(), capture_output=True,
                                        cwd=self.root, timeout=30)
                self.assertEqual(result.returncode, 0, "An outdated answer was used at the indicated stage")
                self.assertEqual(asked, ["/api/device/status"] * count)

    def test_git_releases(self):
        exe = self.root / "WindowsReleaseHttps.exe"
        build_windows_tests(exe, main="WindowsReleaseHttps")
        assets = {Path(name).name: data for name, data in kit().items()}
        tag = "v1.2.3"
        repo = "owner/releases"
        signed = json.dumps(dict(schemaVersion=1, provider="gitea", repository=repo, tag=tag,
                                 windows=dict(sha256="a" * 64, files={
                                     k: hashlib.sha256(v).hexdigest() for k, v in kit().items() if k.endswith(".json")
                                 }))).encode()
        key = Ed25519PrivateKey.generate()
        assets.update({"clients.json": signed, "clients.json.sig": key.sign(signed)})
        hub_paths, git_paths, forbidden = [], [], []

        class Git(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                git_paths.append(self.path)
                forbidden.extend(k for k in self.headers if k.lower().startswith(("authorization", "cookie", "x-eva-")))
                if mode == "fallback":
                    return self.send_error(404)
                if self.path in (f"/api/v1/repos/{repo}/releases/latest", f"/api/v1/repos/{repo}/releases/tags/{tag}"):
                    payload = json.dumps(dict(tag_name=tag, draft=False, prerelease=False, assets=[
                        dict(name=k, size=len(v)) for k, v in assets.items()
                    ])).encode()
                else:
                    payload = assets.get(self.path.removeprefix(f"/{repo}/releases/download/{tag}/"))
                    if payload is None:
                        return self.send_error(404)
                if mode == "bad-signature" and self.path.endswith(".sig") or (
                    mode == "bad-hash" and self.path.endswith("/remote_manifest.json")
                ):
                    payload = bytes([payload[0] ^ 1]) + payload[1:]
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        git = ThreadingHTTPServer(("127.0.0.1", 0), Git)
        self.addCleanup(git.server_close)
        threading.Thread(target=git.serve_forever, daemon=True).start()
        self.addCleanup(git.shutdown)
        config = HubConfig(data_dir=self.root / "hub", bind_host="127.0.0.1", web_port=0, mcp_port=0, use_tls=True)
        hub = EvaHubServer(config)
        _, port = hub.start()
        self.addCleanup(hub.stop)
        cfg = dict(web=f"https://127.0.0.1:{port}", cert_sha256=_cert_sha256(config.effective_cert_path),
                   endpoints=[f"https://127.0.0.1:{port}/mcp"], token="synthetic")
        cache = self.root / "cached"
        for name, payload in kit().items():
            path = cache / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(payload)
        hub.runtime.remote.release_feed = SimpleNamespace(current=cache, disabled=False, android=None,
                                                         current_tag=None, apk_path=None)

        def serve(request):
            hub_paths.append(request.path)
            if request.path == "/api/releases/source":
                if mode in ("offline", "service-no-hub", "install-no-hub"):
                    return request._send_json(503, {})
                source = dict(provider="gitea", repository=repo, server=f"http://127.0.0.1:{git.server_port}")
                if mode in ("signed", "bad-signature"):
                    source.update(publicKey=base64.b64encode(key.public_key().public_bytes_raw()).decode())
                else:
                    source.update(releaseTag=tag, manifestSha256=hashlib.sha256(signed).hexdigest())
                return request._send_json(200, source)
            if request.path == "/api/releases/manifest?refresh=1" and mode == "fallback":
                if hub_paths.count(request.path) == 1:
                    return request._send_json(202, {"state": "syncing"})
                return request._send_json(200, hub.runtime.remote.get_releases_manifest())
            return request._send_json(404, {})

        modes = ["prime", "offline", "direct", "service-no-hub", "install-no-hub", "service", "cached", "fallback", "bad-hash"]
        if os.environ.get("EVA_TEST_BOUNCY_PACKAGE"):
            modes += ["signed", "bad-signature"]
        for mode in modes:
            hub_paths.clear()
            git_paths.clear()
            arg = {"signed": "direct", "offline": "direct", "bad-hash": "reject", "bad-signature": "reject"}.get(mode, mode)
            with self.subTest(mode=mode), patch.object(hub.web_server.RequestHandlerClass, "do_GET", serve):
                result = subprocess.run([exe, arg], input=json.dumps(cfg).encode(), capture_output=True,
                                        cwd=self.root, timeout=30)
                self.assertEqual(result.returncode, 0, mode)
                self.assertEqual(forbidden, [])
                if mode == "prime":
                    self.assertEqual(hub_paths, ["/api/releases/source"])
                self.assertEqual(bool(git_paths), mode not in ("prime", "service-no-hub", "install-no-hub"))
                self.assertEqual(hub_paths.count("/api/releases/manifest?refresh=1"), 2 if mode == "fallback" else 0)
                if mode in ("bad-hash", "bad-signature"):
                    self.assertFalse(any(path.endswith(".exe") for path in git_paths))

    def test_windows_https_round_trip(self):
        exe = self.root / "WindowsSnapshotHttps.exe"
        build_windows_tests(exe, main="WindowsSnapshotHttps")
        config = HubConfig(data_dir=self.root / "hub", bind_host="127.0.0.1",
                           web_port=0, mcp_port=0, use_tls=True)
        hub = EvaHubServer(config)
        port, _ = hub.start()
        self.addCleanup(hub.stop)
        device = hub.runtime.devices.provision_device(name="windows-test", scopes={"chat_write": True, "chat_read": True})
        cfg = dict(web=f"https://127.0.0.1:{port}", cert_sha256=_cert_sha256(config.effective_cert_path),
                   token=device["token"])
        rows = [{"seq": i, "role": "assistant", "content": f"item:{i}"} for i in range(1, 242)]
        rows[0].update(role="user", content="汉字：🌊\nline")
        with (self.root / "demo.jsonl").open("w", encoding="utf-8") as stream:
            # A large repeated image in a compaction must not appear in the snapshot.
            stream.write('{"type":"compacted","replacement_history":[{"image_url":"')
            block = "a" * 65536
            for _ in range(260):
                stream.write(block)
            stream.write('"}]}\n')
            for row in rows:
                event = dict(type="response_item", timestamp="2023-11-14T22:13:20Z",
                             payload=dict(type="message", role=row["role"], content=[{"text": row["content"]}]))
                print(json.dumps(event, ensure_ascii=False), file=stream)
        sent = []

        def interrupted(store, owner, label, body):
            sent.append(body["messages"][0]["seq"] if body["action"] == "batch" else "begin")
            if len(sent) == 3:
                raise ValueError("test interruption")
            return push_snapshot(store, owner, label, body)

        with patch("eva_hub.server.push_snapshot", interrupted):
            result = subprocess.run([exe], input=json.dumps(cfg).encode(), capture_output=True,
                                    cwd=self.root, timeout=60)
        self.assertEqual(result.returncode, 0, "Windows HTTPS fixture failed at the indicated stage")
        self.assertEqual(sent, ["begin", 1, 81, "begin", 81, 161, 241, "begin"])
        exported, = self.root.glob("*/*/同步测试_demo.json")
        doc = json.loads(exported.read_text(encoding="utf-8"))
        self.assertTrue(doc["snapshot_verified"])
        self.assertEqual(doc["snapshot_revision"], hub.runtime.chats.get_chat("demo")["snapshot_revision"])
        self.assertEqual([m["content"] for m in doc["messages"]], [m["content"] for m in rows])
        self.assertEqual([m["seq"] for m in doc["messages"]], list(range(1, 242)))


if __name__ == "__main__":
    unittest.main()
