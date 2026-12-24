"""Run with python -B tests/test_remote_e2e.py after building the shared packages and Host."""
from __future__ import annotations

import http.client
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps" / "relay"))

from relay.config import RelayConfig
from relay.db import Database
from relay.remote_relay import RemoteRelayServer, initialize_relay_store


def isolated_env(home: Path, node: str) -> dict[str, str]:
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "ComSpec") if k in os.environ}
    for key in ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMP", "TEMP", "TMPDIR"):
        env[key] = str(home)
    env.update(PATH=str(Path(node).parent), DSH_HOME=str(home / "dsh"), CODEX_HOME=str(home / "codex"))
    return env


def ipc_request(ipc: dict, path: str) -> dict:
    conn = http.client.HTTPConnection("127.0.0.1", ipc["port"], timeout=8)
    try:
        headers = {"Authorization": "Bearer " + ipc["token"], "Content-Type": "application/json"}
        if path == "/status":
            conn.request("GET", path, headers=headers)
        else:
            conn.request("POST", path, "{}", headers)
        response = conn.getresponse()
        if response.status != 200:
            raise AssertionError(f"Host {path} returned HTTP {response.status}")
        return json.loads(response.read())
    finally:
        conn.close()


class TestRemoteEndToEnd(unittest.TestCase):
    phones = 2

    def test_android_relay_host(self) -> None:
        self.exercise(managed=False)

    def test_android_hub_host(self) -> None:
        self.exercise(managed=True)

    def exercise(self, *, managed: bool) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "Install Node.js 24 first")
        bundle = ROOT / "apps" / "host" / "dist" / "eva-remote-host.mjs"
        vitest = ROOT / "node_modules" / "vitest" / "vitest.mjs"
        self.assertTrue(bundle.is_file(), "Run npm ci and npm run build in apps/host")
        self.assertTrue(vitest.is_file(), "Install the pnpm workspace dependencies first")
        for package in ("crypto", "protocol", "webrtc", "client-core"):
            self.assertTrue((ROOT / "packages" / package / "dist" / "index.js").is_file(),
                            f"Build the shared package {package} first")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hub = None
            if managed:
                sys.path.insert(0, str(ROOT / "apps" / "hub"))
                from eva_hub.config import HubConfig
                from eva_hub.server import EvaHubServer
                hub = EvaHubServer(HubConfig(data_dir=root / "hub", web_port=0, mcp_port=0))
                store = hub.runtime.relay_store
                relay = hub.relay_server
            else:
                cfg = RelayConfig(data_dir=root / "relay", relay_bind_host="127.0.0.1", relay_port=0)
                db = Database(cfg.data_dir)
                db.initialize()
                store = initialize_relay_store(db, cfg)
                relay = RemoteRelayServer(cfg, store)
            email = secrets.token_hex(10) + "@example.invalid"
            password = secrets.token_urlsafe(32)
            store.set_account(email, password)
            if hub is not None:
                hub.start()
            try:
                port = relay.start(0)
                self.run_clients(root, node, bundle, vitest, port, email, password)
                self.assertCountEqual([d["descriptor"]["role"] for d in store.list_active()], ["client"] * self.phones + ["host"])
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    snapshot = relay.snapshot()
                    self.assertTrue(snapshot["running"], "Relay stopped responding during disconnect")
                    if not any(snapshot[key] for key in ("online_hosts", "online_clients", "active_tunnels")):
                        break
                    time.sleep(0.05)
                else:
                    self.fail("The relay kept a peer or tunnel after both clients stopped")
            finally:
                if hub is not None:
                    hub.stop()
                else:
                    relay.stop()

    def run_clients(self, root: Path, node: str, bundle: Path, vitest: Path,
                    port: int, email: str, password: str) -> None:
        home, data = root / "home", root / "host"
        home.mkdir()
        env = isolated_env(home, node)
        command = [node, "--no-global-search-paths", bundle, "--data-dir", data]
        subprocess.run([*command, "--setup", "--server", f"http://127.0.0.1:{port}",
                        "--email", email, "--name", "Test-PC"],
                       input=(password + "\n").encode(), cwd=home, env=env, check=True, timeout=60,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ipc_path = data / "remote-host.ipc.json"
        ipc = None
        host = subprocess.Popen([*command, "--no-backends"], cwd=home, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 45
            state = "starting"
            while time.monotonic() < deadline:
                self.assertIsNone(host.poll(), "Host exited before going online")
                if ipc_path.exists():
                    info = json.loads(ipc_path.read_text(encoding="utf-8"))
                    self.assertEqual(info["pid"], host.pid)
                    ipc = info
                    status = ipc_request(ipc, "/status")
                    state = status["state"]
                    if state == "online":
                        break
                time.sleep(0.1)
            else:
                self.fail(f"Host did not go online, last state was {state}")

            env.update(EVA_E2E_PORT=str(port), EVA_E2E_ACCOUNT=email, EVA_E2E_PASSWORD=password,
                       EVA_E2E_HOST=status["host_device_id"],
                       EVA_E2E_HOST_CLI=json.dumps([str(bundle), "--data-dir", str(data)]),
                       EVA_E2E_FINGERPRINT=status["host_fingerprint"].replace(" ", ""))
            subprocess.run([node, vitest, "run", "tests/mobile.test.ts", "--no-cache", "--silent",
                            "--pool=threads", "--poolOptions.threads.singleThread"],
                           cwd=ROOT, env=env, check=True, timeout=70)
        finally:
            try:
                if host.poll() is None and ipc is not None:
                    ipc_request(ipc, "/shutdown")
                    host.wait(timeout=10)
            finally:
                if host.poll() is None:
                    host.kill()
                    host.wait(timeout=5)
        self.assertEqual(host.returncode, 0)


if __name__ == "__main__":
    unittest.main()
