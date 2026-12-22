"""Exercise a real user-mode supervisor, Hub and relay with an isolated profile.

Run on a Windows test account with Node installed. No administrator rights,
SCM registration, personal profile, autostart or service pipes are used.
"""
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from zipfile import ZipFile

REPO = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(REPO / path) for path in ("", "apps/hub", "apps/relay")]

from eva_hub.config import HubConfig
from eva_hub.server import EvaHubServer, _cert_sha256


@unittest.skipUnless(os.name == "nt", "Windows user-mode supervisor required")
class ManagedHostTest(unittest.TestCase):
    def test_build_install_restart(self):
        with tempfile.TemporaryDirectory(prefix="eva-") as work:
            root = Path(work)
            kit = root / "kit"
            subprocess.run([
                "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
                REPO / "tools/build_windows.ps1", "-OutputDirectory", kit, "-IncludeNode",
                *(["-BouncyCastlePackage", os.environ["EVA_TEST_BOUNCY_PACKAGE"]]
                  if os.environ.get("EVA_TEST_BOUNCY_PACKAGE") else []),
            ], cwd=REPO, check=True, timeout=300)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            routes = root / "routes.json"
            routes.write_text(json.dumps([{
                "id": "loopback", "name": "Loopback", "kind": "lan", "endpoint": f"http://127.0.0.1:{port}",
            }]), encoding="utf-8")
            config = HubConfig(
                data_dir=root / "server", routes_file=routes,
                bind_host="127.0.0.1", web_port=0, mcp_port=0, use_tls=True,
                relay_port=port, relay_bind_host="127.0.0.1",
                relay_account="test@example.invalid", relay_password=secrets.token_urlsafe(24),
            )
            hub = EvaHubServer(config)
            mcp, web = hub.start()
            try:
                remote = hub.runtime.remote
                remote.release_feed = SimpleNamespace(current=kit, disabled=False)
                metadata = remote.get_releases_manifest()
                self.assertEqual(metadata["schema_version"], 2)
                for name in ("client", "remote", "runtime"):
                    item = metadata[name]
                    self.assertTrue(item["available"], name)
                    with getattr(remote, name + "_download")(item["artifact_name"]) as stream:
                        self.assertIsNotNone(stream)
                        self.assertEqual(hashlib.file_digest(stream, "sha256").hexdigest().upper(), item["sha256"])
                device = hub.runtime.devices.provision_device(name="test-pc", scopes={"remote_control": True})
                profile = root / "home" / ".eva-hub"
                profile.mkdir(parents=True)
                data = {"web": f"https://127.0.0.1:{web}", "endpoints": [f"https://127.0.0.1:{mcp}/mcp"],
                        "cert_sha256": _cert_sha256(config.effective_cert_path), "token": device["token"]}
                (profile / "device.json").write_text(json.dumps(data), encoding="utf-8")
                # Simulate a pre-direct Hub with a cached Windows kit.
                handler = hub.web_server.RequestHandlerClass
                get = handler.do_GET

                def legacy(request):
                    if request.path == "/api/releases/source":
                        return request._send_json(404, {"error": "legacy"})
                    return get(request)

                with patch.object(handler, "do_GET", legacy):
                    self.check_supervisor(root, kit, profile, data)
            finally:
                hub.stop()

    def check_supervisor(self, root, kit, profile, device):
        exe = root / "EvaHubRemoteService.exe"
        with ZipFile(kit / "remote/eva-remote-bundle.zip") as archive:
            self.assertEqual(set(archive.namelist()), {exe.name, "eva-remote-host.mjs", "bundle.json"})
            exe.write_bytes(archive.read(exe.name))
        pipe = "EVA.Test." + uuid.uuid4().hex
        node = Path(shutil.which("node.exe"))
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "COMSPEC", "OS", "PATHEXT", "SYSTEMDRIVE",
            "PROGRAMFILES", "PROGRAMFILES(X86)", "PROCESSOR_ARCHITECTURE",
        }}
        env["PATH"] = os.pathsep.join([str(node.parent), str(Path(os.environ["SystemRoot"]) / "System32")])
        options = dict(cwd=root, env=env, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
        child = subprocess.Popen([
            exe, "--run-user-daemon", "--node-path", node, "--user-home", profile.parent,
            "--state-dir", root / "state", "--pipe-name", pipe,
        ], stdout=subprocess.DEVNULL, **options)

        def command(op):
            result = subprocess.run([exe, "--" + op, "--pipe-name", pipe],
                                    stdout=subprocess.PIPE, timeout=10, **options)
            return json.loads(result.stdout or b"{}")

        def online(previous_pid=None):
            for _ in range(45):
                time.sleep(1)
                self.assertIsNone(child.poll(), "Isolated supervisor terminated unexpectedly")
                status = command("status")
                if (status.get("state") == "online" and status.get("worker_pid") != previous_pid
                        and status.get("update_state") == "idle"):
                    return status
            self.fail("Isolated Host failed to become healthy")

        try:
            first = online()
            self.assertTrue(first["manual_update"] and first["git_updates"] and first["host_device_id"])
            self.assertFalse(json.loads((profile / "remote-config.json").read_bytes()).get("provisions"))
            self.assertTrue(command("restart")["ok"])
            second = online(first["worker_pid"])
            self.assertTrue(first["host_device_id"] == second["host_device_id"])
            self.assertTrue(json.loads((profile / "device.json").read_bytes()) == device)
        finally:
            if child.poll() is None:
                try:
                    command("stop")
                    with open("\\\\.\\pipe\\" + pipe, "r+b", buffering=0) as channel:
                        channel.write(b'{"command":"exit"}\n')
                        channel.readline()
                    child.wait(8)
                finally:
                    if child.poll() is None:
                        child.terminate()
                        child.wait(8)


if __name__ == "__main__":
    unittest.main()
