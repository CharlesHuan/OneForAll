"""End-to-end secondary relay test. No real user profiles or installed services."""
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

from test_remote_e2e import ROOT, isolated_env, ipc_request
from relay.config import RelayConfig
from relay.db import Database
from relay.node import create_pair_code
from relay.remote_relay import RemoteRelayServer, initialize_relay_store

sys.path.insert(0, str(ROOT / "apps/hub"))
from eva_hub.config import HubConfig
from eva_hub.server import EvaHubServer


def until(check, label, timeout=25):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(.1)
    raise AssertionError("Timed out waiting for " + label)


class TestPairedNode(unittest.TestCase):
    def test_pair_and_failover(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = RelayConfig(data_dir=Path(tmp), relay_bind_host="127.0.0.1", relay_port=0)
            db = Database(cfg.data_dir)
            db.initialize()
            store = initialize_relay_store(db, cfg)
            account, password = secrets.token_hex(8), secrets.token_urlsafe(32)
            store.set_account(account, password)
            relay = RemoteRelayServer(cfg, store)
            try:
                self.exercise(relay.start(0), account, password, create_pair_code(store))
                self.assertFalse(any(d["descriptor"]["role"] == "host" for d in store.list_active()))
            finally:
                relay.stop()

    def exercise(self, port, account, password, code):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hub = EvaHubServer(HubConfig(data_dir=root / "hub", use_tls=False, mcp_port=0, web_port=0))
            hub.start()
            try:
                self.run_host(hub, root, port, account, password, code)
            finally:
                hub.stop()

    def run_host(self, hub, root, port, account, password, code):
        node = shutil.which("node")
        env = isolated_env(root, node)
        data = root / "host"
        data.mkdir()
        cfg = data / "remote-config.json"
        primary = secrets.token_urlsafe(32)
        runtime = hub.runtime
        runtime.relay_store.set_account(account, primary)
        main = hub.start_relay(0)
        remote = runtime.remote
        remote.upsert_route(name="Primary", endpoint=f"http://127.0.0.1:{main}")
        device = runtime.devices.provision_device(name="Test-PC", scopes={"remote_control": True})["device"]
        edge = f"http://127.0.0.1:{port}"
        realm = remote.nodes.admin("pair", {"endpoint": edge, "name": "Branch", "code": code}, "")["realm_id"]
        self.assertTrue(code not in json.dumps(remote.overview()))
        remote.report_heartbeat(device, {"installed": True, "remote_version": "2.0.12"})
        first = remote.get_device_remote_config(device)
        self.assertEqual([r["realm_id"] for r in first["routes"]], ["remote"])
        self.assertEqual(len(first["provisions"]), 1)
        cfg.write_text(json.dumps(first), encoding="utf-8")
        host = subprocess.Popen([node, "--no-global-search-paths", ROOT / "apps/host/dist/eva-remote-host.mjs",
                                 "--data-dir", data, "--no-backends"], cwd=root, env=env,
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ipc = None
        try:
            path = data / "remote-host.ipc.json"
            until(lambda: path.is_file() or host.poll() is not None, "Host IPC")
            self.assertIsNone(host.poll(), "Host rejected configuration")
            ipc = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(ipc["pid"], host.pid)

            def online(count):
                status = ipc_request(ipc, "/status")
                return status if sum(bool(r["online"]) for r in status["routes"]) == count else None
            status = until(lambda: online(1), "primary registration")
            remote.report_heartbeat(device, {"installed": True, "remote_version": "2.0.13",
                                            "host_device_id": status["host_device_id"]})

            def grant():
                config = remote.get_device_remote_config(device)
                return config if any(p["realm_id"] == realm for p in config["provisions"]) else None
            second = until(grant, "secondary authorization")
            self.assertEqual(next(r["identity_realm"] for r in second["routes"] if r["realm_id"] == realm), "remote")
            self.assertFalse(remote.get_device_remote_config(device)["provisions"])
            cfg.write_text(json.dumps(second), encoding="utf-8")
            ipc_request(ipc, "/reload-config")
            connected = until(lambda: online(2), "dual registration")
            self.assertTrue(connected["host_device_id"] == status["host_device_id"])
            # Expiry of the one-time code must not drop an established relay,
            # even for the first configuration fetch after expiration.
            with runtime.db.transaction() as db:
                db.execute("UPDATE remote_node_hosts SET retry_at=0, confirmed=0 WHERE realm_id=?", (realm,))
            after_expiry = remote.get_device_remote_config(device)
            self.assertEqual({r["realm_id"] for r in after_expiry["routes"]}, {"remote", realm})
            self.assertFalse(after_expiry["provisions"])
            remote.nodes.admin("sync", {"realm_id": realm}, "")
            with runtime.db.connect() as db:
                self.assertEqual(db.execute("SELECT confirmed FROM remote_node_hosts WHERE realm_id=?",
                                            (realm,)).fetchone()[0], 1)

            def returns(label):
                for _ in range(8):
                    # The pause between two automatic codes is over. Fetch like the Windows service does.
                    with runtime.db.transaction() as db:
                        db.execute("UPDATE remote_provisions SET created_at=created_at-60")
                    config = remote.get_device_remote_config(device)
                    if config["provisions"]:
                        cfg.write_text(json.dumps(config), encoding="utf-8")
                        ipc_request(ipc, "/reload-config")
                    try:
                        back = until(lambda: online(2), label, 4)
                        self.assertTrue(back["host_device_id"] == status["host_device_id"])
                        return
                    except AssertionError:
                        self.assertIsNone(host.poll())
                self.fail("The computer did not return after " + label)
            # A new password for the phones must not cut off a managed computer, and never its other relays.
            primary = secrets.token_urlsafe(32)
            remote.relay_admin("account", {"account": account, "password": primary}, "")
            left = until(lambda: online(1), "the end of the primary connection")
            self.assertEqual([r["realm_id"] for r in left["routes"] if r["online"]], [realm])
            returns("a password change")
            # Revoked and enrolled again, the same computer has a new Hub identity.
            runtime.devices.decide_device(device_id=device["id"], rev=device["rev"], action="revoke")
            remote.nodes.changed()
            until(lambda: online(0), "revocation")
            device = runtime.devices.provision_device(name="Test-PC", scopes={"remote_control": True})["device"]
            remote.report_heartbeat(device, {"installed": True, "remote_version": "2.0.13",
                                            "host_device_id": status["host_device_id"]})
            returns("a new enrollment")
            mark = root / "primary"
            env.update(EVA_E2E_PORT=str(main), EVA_E2E_ACCOUNT=account, EVA_E2E_PASSWORD=primary,
                       EVA_E2E_NODE=edge, EVA_E2E_NODE_PASSWORD=password, EVA_E2E_SIGNAL=str(mark),
                       EVA_E2E_HOST=status["host_device_id"], EVA_E2E_NAME="EVA Remote",
                       EVA_E2E_FINGERPRINT=status["host_fingerprint"].replace(" ", ""))
            client = subprocess.Popen([node, ROOT / "node_modules/vitest/vitest.mjs", "run",
                                       "tests/mobile.test.ts", "--no-cache", "--silent", "--pool=threads",
                                       "--poolOptions.threads.singleThread"], env=env, cwd=ROOT)
            try:
                until(lambda: mark.exists() or client.poll() is not None, "Android primary", 45)
                self.assertTrue(mark.exists(), "Primary connection failed")
                hub.relay_server.stop()
                Path(str(mark) + ".offline").touch()
                self.assertEqual(client.wait(timeout=50), 0)
            finally:
                if client.poll() is None:
                    client.kill()
                    client.wait()
            runtime.devices.toggle_remote(device_id=device["id"], enabled=False, rev=device["rev"], admin_ip="")
            remote.nodes.admin("sync", {"realm_id": realm}, "")
            until(lambda: online(0), "remote revocation")
            remote.nodes.admin("remove", {"realm_id": realm}, "")
            self.assertFalse(remote.nodes.list())
        finally:
            try:
                if host.poll() is None and ipc is not None:
                    ipc_request(ipc, "/shutdown")
                    host.wait(timeout=10)
            finally:
                if host.poll() is None:
                    host.kill()
                    host.wait()


if __name__ == "__main__":
    unittest.main()
