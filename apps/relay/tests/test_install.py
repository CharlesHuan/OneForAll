"""Cold-start and recovery checks using only the public commands and HTTP API."""
from __future__ import annotations

import base64
import http.client
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import sqlite3
from contextlib import closing
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[1]


class FreshInstall(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.home = self.directory / "data with spaces"
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("EVA_", "PYTHONPATH"))}
        self.env.update(EVA_PORT=str(self.port), EVA_DATA_DIR=str(self.home), PYTHONDONTWRITEBYTECODE="1")
        # Match CPython's multiprocessing.popen_spawn_win32. Terminating the venv
        # redirector alone leaves the actual server holding relay.lock and its port.
        executable = sys.executable
        if os.name == "nt" and sys.executable != sys._base_executable:
            self.env["__PYVENV_LAUNCHER__"] = sys.executable
            executable = sys._base_executable
        self.command = [executable, "-B", "-m", "relay"]
        self.account = "remote-test"
        self.password = secrets.token_urlsafe(28)
        self.proc = None
        self.addCleanup(self.stop)

    def run_cli(self, *args, text=None, ok=True):
        proc = subprocess.run(self.command + list(args), env=self.env, cwd=ROOT,
                              input=text, capture_output=True, text=True, timeout=12)
        self.assertEqual(proc.returncode == 0, ok, f"Unexpected exit status for {args[0]}")
        self.assertFalse(text and text.strip() and text.strip() in proc.stdout + proc.stderr)
        return proc.stdout

    def init(self):
        self.run_cli("init", "--account", self.account, "--password-stdin", text=self.password)

    def start(self):
        self.proc = subprocess.Popen(self.command + ["serve"], env=self.env, cwd=ROOT,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        end = time.monotonic() + 8
        while self.proc.poll() is None and time.monotonic() < end:
            try:
                self.assertEqual(self.request("GET", "/health"), {"status": "ok"})
                return
            except OSError:
                time.sleep(0.05)
        self.fail("Relay did not become healthy")

    def stop(self):
        if self.proc:
            self.proc.terminate()
            self.proc.wait(timeout=10)
            self.proc = None

    def request(self, method, path, body=None, auth="", expected=200):
        headers = {"Content-Type": "application/json"}
        if auth:
            headers["Authorization"] = "Bearer " + auth
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            conn.request(method, path, json.dumps(body) if body is not None else None, headers)
            response = conn.getresponse()
            self.assertEqual(response.status, expected, path)
            return json.loads(response.read())
        finally:
            conn.close()

    def login(self, password, expected=200):
        result = self.request("POST", "/api/v1/auth/login", {"email": self.account, "password": password},
                              expected=expected)
        return result.get("token")

    def enroll(self, session, status=200):
        self.client_id = str(uuid.uuid4())
        device = dict(deviceId=self.client_id, name="Demo phone", platform="android", role="client",
                      identityKey=secrets.token_urlsafe(32), clientVersion="1.0")
        return self.request("POST", "/api/v1/devices/register", {"v": 1, "device": device},
                            session, expected=status)

    def test_no_defaults_no_implicit_reset_no_concurrent_writer(self):
        self.run_cli("serve", ok=False)
        self.run_cli("init", "--account", self.account, "--password-stdin", text=" ", ok=False)
        self.init()
        self.run_cli("init", "--account", "other", "--password-stdin", text=self.password, ok=False)
        self.start()
        self.run_cli("passwd", "--password-stdin", text=secrets.token_urlsafe(), ok=False)
        self.run_cli("serve", ok=False)
        self.assertEqual(self.request("GET", "/api/v1/auth/oauth/providers"), {"items": []})
        self.enroll("", 401)
        account = self.login(self.password)
        self.request("POST", "/api/v1/auth/logout", auth=account)
        self.enroll(account, 401)
        self.login(secrets.token_urlsafe(), 401)

    def test_durable_registration_rotation_and_revocation(self):
        self.init()
        self.start()
        account = self.login(self.password)
        creds = self.enroll(account)
        device_id = self.client_id
        self.request("GET", "/api/v1/account/devices", auth=creds["accessToken"], expected=401)
        self.stop()
        self.start()
        self.request("GET", "/api/v1/auth/me", auth=account, expected=401)
        self.assertEqual(self.request("GET", "/api/v1/me", auth=creds["accessToken"])["deviceId"], device_id)
        self.assertIn(device_id, self.run_cli("devices"))
        self.stop()
        self.run_cli("revoke", device_id)
        self.start()
        self.request("GET", "/api/v1/me", auth=creds["accessToken"], expected=401)
        creds = self.enroll(self.login(self.password))
        self.stop()
        replacement = secrets.token_urlsafe(30)
        self.run_cli("passwd", "--password-stdin", text=replacement)
        self.start()
        self.login(self.password, 401)
        self.assertTrue(self.login(replacement))
        self.request("GET", "/api/v1/me", auth=creds["accessToken"], expected=401)
        self.stop()
        db = self.home / "relay.sqlite3"
        with closing(sqlite3.connect(db)) as conn:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertEqual(tables, {"relay_tokens", "relay_devices", "relay_settings", "relay_register_codes"})
        raw = db.read_bytes()
        for sensitive in (self.password, replacement, creds["accessToken"], creds["refreshToken"]):
            self.assertFalse(sensitive.encode() in raw)


    def test_upgrade_keeps_existing_standalone_devices(self):
        self.home.mkdir(parents=True, exist_ok=True)
        db = self.home / "relay.sqlite3"
        with closing(sqlite3.connect(db)) as conn:
            conn.execute("""CREATE TABLE relay_devices (
                device_id TEXT PRIMARY KEY, descriptor_json TEXT, role TEXT, name TEXT,
                identity_key TEXT, revoked INTEGER, last_seen_at INTEGER
            )""")
            conn.execute("INSERT INTO relay_devices (device_id, role) VALUES ('retained', 'host')")
            conn.commit()
        from relay.db import Database
        Database(self.home).initialize()
        Database(self.home).initialize()
        with closing(sqlite3.connect(db)) as conn:
            self.assertEqual(conn.execute("SELECT device_id, hub_device_id FROM relay_devices").fetchall(),
                             [("retained", "")])

    def test_node_enrollment_lifecycle(self):
        self.assertEqual(self.run_cli("initialized").strip(), "no")
        self.assertFalse(self.home.exists())
        self.init()
        self.start()
        self.assertEqual(self.run_cli("initialized").strip(), "yes")
        self.assertEqual(self.run_cli("paired").strip(), "no")
        self.run_cli("pair", text="", ok=False)  # no secret to redirected stdout
        codefile = self.directory / "pairing"
        self.assertFalse(self.run_cli("pair", "--output", str(codefile)))
        if os.name != "nt":
            self.assertEqual(codefile.stat().st_mode & 0o777, 0o600)
        self.run_cli("pair", "--output", str(codefile), ok=False)
        code = codefile.read_text().strip()
        codefile.unlink()
        self.request("POST", "/api/v1/devices/register-with-code", {}, expected=404)
        self.request("POST", "/api/v1/node/pair", {"code": code, "account": "wrong"}, expected=409)
        binding = self.request("POST", "/api/v1/node/pair", {"code": code, "account": self.account})
        self.assertEqual(binding["account"], self.account)
        self.assertEqual(self.run_cli("paired").strip(), "yes")
        self.run_cli("pair", "--output", str(codefile), ok=False)
        self.assertFalse(codefile.exists())
        self.request("POST", "/api/v1/node/pair", {"code": code}, expected=401)
        self.run_cli("unpair", ok=False)
        manager = binding["management_token"]
        session = self.login(self.password)
        phone = self.enroll(session)
        host = dict(deviceId=str(uuid.uuid4()), name="Test host", platform="win32", role="host",
                    identityKey=secrets.token_urlsafe(32), clientVersion="1.0")
        register = {"v": 1, "device": host}
        self.request("POST", "/api/v1/devices/register", register, session, expected=403)
        sync = "/api/v1/node/sync"
        body = {"allowed_device_ids": ["hub-1"], "request_device_id": "hub-1"}
        for other in ("", session, code, phone["accessToken"]):
            self.request("POST", sync, body, other, expected=401)
        for bad in ({"force": 1}, {"allowed_device_ids": []}, {"extra": True},
                    {"allowed_device_ids": ["hub-1", "hub-1"]}, {"request_device_id": []}):
            self.request("POST", sync, {**body, **bad}, manager, expected=400)
        grant = self.request("POST", sync, body, manager)
        self.assertEqual(grant["registered_device_ids"], [])
        self.assertEqual(binding["node_id"], grant["node_id"])
        update = "/api/v1/node/update"
        for other in ("", session, code, phone["accessToken"]):
            self.request("POST", update, {"action": "status"}, other, expected=401)
        status = self.request("POST", update, {"action": "status"}, manager)
        self.assertEqual(status.pop("node_id"), binding["node_id"])
        for result in (grant, binding):
            self.assertEqual(result["node_version"], status["version"])
            self.assertEqual(result["node_update"], status)
        self.assertEqual(status["state"], "disabled")
        self.request("POST", update, {"action": "check"}, manager, expected=409)
        self.assertGreater(grant["expires_at"], time.time())
        register["code"] = grant["register_code"]
        endpoint = "/api/v1/devices/register-with-code"
        self.request("POST", endpoint, {**register, "device": {**host, "role": "client"}}, expected=400)
        host_token = self.request("POST", endpoint, register)["accessToken"]
        self.request("POST", endpoint, register, expected=401)
        self.stop()
        with closing(sqlite3.connect(self.home / "relay.sqlite3")) as conn:
            saved = str(conn.execute("SELECT value FROM relay_settings").fetchall())
            for sensitive in (code, manager, host_token, register["code"]):
                self.assertFalse(sensitive in saved)
        self.start()
        result = self.request("POST", sync, body, manager)
        self.assertTrue(result["registered"])
        self.assertEqual(result["registered_device_ids"], ["hub-1"])
        self.assertFalse(result["register_code"])
        pending = self.request("POST", sync, {"allowed_device_ids": ["hub-1", "hub-2"],
                                             "request_device_id": "hub-2"}, manager)
        self.assertFalse(pending["registered"])
        self.assertEqual(pending["registered_device_ids"], ["hub-1"])
        snapshot = self.request("POST", sync, {**body, "request_device_id": ""}, manager)
        self.assertEqual(snapshot["registered_device_ids"], ["hub-1"])
        self.request("GET", "/api/v1/me", auth=host_token)
        forced = self.request("POST", sync, {**body, "force": True}, manager)
        self.assertTrue(forced["register_code"])
        removed = self.request("POST", sync, {"allowed_device_ids": [], "request_device_id": ""}, manager)
        self.assertEqual(removed["registered_device_ids"], [])
        self.request("POST", endpoint, {**register, "code": forced["register_code"]}, expected=401)
        self.request("GET", "/api/v1/me", auth=host_token, expected=401)
        self.request("GET", "/api/v1/me", auth=phone["accessToken"])
        resume = self.request("POST", sync, body, manager)
        self.assertEqual(resume["registered_device_ids"], [])
        host_token = self.request("POST", endpoint, {**register, "code": resume["register_code"]})["accessToken"]
        self.stop()
        self.run_cli("unpair")
        self.assertEqual(self.run_cli("paired").strip(), "no")
        self.start()
        self.request("POST", sync, body, manager, expected=401)
        self.request("GET", "/api/v1/me", auth=host_token, expected=401)

    @unittest.skipUnless(shutil.which("openssl"), "OpenSSL command required for the CA fixture")
    def test_node_pairing_with_local_ca(self):
        from relay.__main__ import main

        self.init()
        endpoint = "https://relay.example.org:18090"
        conf = self.directory / "openssl.cnf"
        conf.write_text("[req]\ndistinguished_name=dn\n[dn]\n", encoding="ascii")

        def certificate(ca):
            return subprocess.run([
                "openssl", "req", "-config", str(conf), "-x509", "-newkey", "ec",
                "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", os.devnull, "-days", "1",
                "-subj", "/CN=Relay test", "-addext", "basicConstraints=critical,CA:" + ca,
            ], check=True, capture_output=True).stdout.replace(b"\r\n", b"\n")

        pem = certificate("TRUE")
        encoded = base64.b64encode(pem).decode()
        self.env["EVA_PUBLIC_URL"] = endpoint
        target = self.directory / "pairing"
        self.assertFalse(self.run_cli("pair", "--with-ca", encoded, ok=False))
        self.assertFalse(self.run_cli("pair", "--with-ca", encoded, "--output", str(target), ok=False))
        self.assertFalse(target.exists())

        def issue(value, origin=endpoint, tty_in=True, tty_out=True):
            output = io.StringIO()
            with (patch.dict(os.environ, {**self.env, "EVA_PUBLIC_URL": origin}, clear=True),
                  patch.object(sys, "argv", ["relay", "pair", "--with-ca", value]),
                  patch.object(sys, "stdin", io.StringIO()), patch.object(sys, "stdout", output),
                  patch.object(sys.stdin, "isatty", return_value=tty_in),
                  patch.object(output, "isatty", return_value=tty_out), patch.object(os, "umask")):
                try:
                    main()
                except ValueError:
                    self.assertFalse(output.getvalue())
                    raise
            return output.getvalue()

        line = issue(encoded)
        self.assertTrue(bool(re.fullmatch(r"OFA1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}\n", line)))
        _, metadata, code = line.strip().split(".")
        payload = base64.urlsafe_b64decode(metadata + "=" * (-len(metadata) % 4))
        self.assertTrue(payload == json.dumps({"endpoint": endpoint, "ca_pem": pem.decode()},
                                              separators=(",", ":")).encode())
        for bad in ("", "http://relay.example.org", "https://localhost", "https://192.0.2.1",
                    "https://user@relay.example.org", endpoint + "/other", endpoint + "?query"):
            with self.assertRaises(ValueError):
                issue(encoded, bad)
        for bad in (pem + pem, pem + b"extra", b"not a certificate", certificate("FALSE")):
            with self.assertRaises(ValueError):
                issue(base64.b64encode(bad).decode())
        with self.assertRaises(ValueError):
            issue(encoded + "!")
        with self.assertRaises(ValueError):
            issue(encoded, tty_in=False)
        with self.assertRaises(ValueError):
            issue(encoded, tty_out=False)

        # Failed validation must leave the original ten-minute, single-use code intact.
        self.start()
        self.request("POST", "/api/v1/node/pair", {"code": code})
        self.request("POST", "/api/v1/node/pair", {"code": code}, expected=401)

    def test_node_pairing_rotation_and_account_change(self):
        self.init()
        path = self.directory / "pairing"

        def issue():
            self.run_cli("pair", "--output", str(path))
            code = path.read_text().strip()
            path.unlink()
            return {"code": code}

        stale, valid = issue(), issue()
        self.start()
        self.request("POST", "/api/v1/node/pair", stale, expected=401)
        manager = self.request("POST", "/api/v1/node/pair", valid)["management_token"]
        self.stop()
        self.run_cli("passwd", "--password-stdin", text=secrets.token_urlsafe(24))
        self.assertEqual(self.run_cli("paired").strip(), "no")
        self.start()
        self.request("POST", "/api/v1/node/sync", {"allowed_device_ids": [], "request_device_id": ""},
                     manager, expected=401)


if __name__ == "__main__":
    unittest.main()
