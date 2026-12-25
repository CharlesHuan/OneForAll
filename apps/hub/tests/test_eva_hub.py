"""Comprehensive security, functional, and end-to-end tests for EVA Hub."""
from __future__ import annotations

import json
import re
import secrets
import socket
import ssl
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from cryptography.exceptions import InvalidTag

from eva_hub.chats import ChatStore
from eva_hub.config import HubConfig
from eva_hub.crypto import VaultCipher, hash_admin_code, sha256_hex, verify_admin_code
from eva_hub.db import Database
from eva_hub.devices import DeviceManager, list_audit
from eva_hub.server import STATIC_FILES, WEB_DIR, EvaHubServer
from eva_hub.vault import VaultManager


def _http_call(
    url: str,
    *,
    method: str = "POST",
    body: dict | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict, dict[str, str]]:
    hdrs = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ctx),
    )
    try:
        with opener.open(req, timeout=10) as resp:
            raw_bytes = resp.read()
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if "json" in ctype and raw_bytes:
                parsed = json.loads(raw_bytes.decode("utf-8", errors="replace"))
            else:
                parsed = {"size": len(raw_bytes)}
            return resp.status, parsed, dict(resp.headers.items())
    except urllib.error.HTTPError as exc:
        with exc:
            raw = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"raw": raw}
        return exc.code, parsed, dict(exc.headers.items())


class TestCryptoAndStorage(unittest.TestCase):
    def test_aes_gcm_roundtrip_and_tamper_detection(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            key_file = Path(td) / "master.key"
            c1 = VaultCipher.load_or_create(key_file)
            c2 = VaultCipher.load_or_create(key_file)
            ct, nonce = c1.encrypt_secret("v_001", 1, {"password": "S3cr3t!Password", "token": "tok_xyz"})
            self.assertNotIn(b"S3cr3t!Password", ct)
            self.assertEqual(c2.decrypt_secret("v_001", 1, ct, nonce)["password"], "S3cr3t!Password")
            # Wrong AAD (entry_id or version) must fail authentication.
            with self.assertRaises(InvalidTag):
                c2.decrypt_secret("v_002", 1, ct, nonce)
            with self.assertRaises(InvalidTag):
                c2.decrypt_secret("v_001", 2, ct, nonce)
            # Tampered ciphertext must fail authentication.
            tampered = bytes([ct[0] ^ 0xFF]) + ct[1:]
            with self.assertRaises(InvalidTag):
                c2.decrypt_secret("v_001", 1, tampered, nonce)

    def test_scrypt_admin_verifier(self) -> None:
        rec = hash_admin_code("MyStrongPass123!")
        self.assertTrue(verify_admin_code("MyStrongPass123!", rec))
        self.assertFalse(verify_admin_code("wrong-pass", rec))


class TestVaultAndChatsCore(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        root = Path(self._td.name)
        self.db = Database(root / "hub.db")
        self.db.init()
        self.cipher = VaultCipher.load_or_create(root / "master.key")
        self.devices = DeviceManager(self.db)
        self.chats = ChatStore(self.db)
        self.vault = VaultManager(self.db, self.cipher, read_limit_per_min=3)

    def tearDown(self) -> None:
        self._td.cleanup()

    def test_shared_rate_window_and_vault_limit(self):
        from eva_hub.rate_limit import RateLimiter
        limiter = RateLimiter()
        actor = ("admin", "login")
        vault = VaultManager(self.db, self.cipher, read_limit_per_min=1)
        with patch("eva_hub.rate_limit.time.monotonic", return_value=100.0) as clock:
            self.assertFalse(limiter.exceeded(actor, 1, 60))
            self.assertTrue(vault._allow_read("admin"))
            self.assertFalse(vault._allow_read("admin"))
            self.assertTrue(vault._allow_read("other"))
            clock.return_value += 60
            self.assertTrue(limiter.exceeded(actor, 1, 60))
            self.assertFalse(vault._allow_read("admin"))
            limiter.clear(actor)
            self.assertFalse(limiter.exceeded(actor, 1, 60))
            self.assertFalse(vault._allow_read("admin"))
            clock.return_value += 0.01
            self.assertTrue(vault._allow_read("admin"))

    def test_scoped_vault_snapshot_expiry_and_restore(self):
        dev = self.devices.provision_device(name="Test", scopes={"vault_read": True})["device"]
        secret = secrets.token_urlsafe(32)
        data = dict(name="Example", project="example/repo", target="https://api.github.com:443",
                    access_policy="scoped", secret={"token": secret})
        admin = dict(actor_type="admin_web", actor_id="admin", actor_name="admin", is_admin=True)
        entry = self.vault.upsert_entry(data, **admin)
        ident = entry["id"]
        grant = dict(project=data["project"], target=data["target"], version=1, device_id=dev["id"],
                     permission="read", minutes=1)
        actor = dict(actor_type="device", actor_id=dev["id"], actor_name="test", reason="CI",
                     project=data["project"], target=data["target"])
        for bad in ({"version": True}, {"minutes": True}, {"minutes": "1"}, {"minutes": 61},
                    {"permission": "manage"}, {secret: True}, {"id": "other"},
                    {"permission": "revoke", "device_id": dev["id"] + "\n"}):
            with self.assertRaises(ValueError) as error:
                self.vault.grant(ident, {**grant, **bad}, "")
            self.assertFalse(secret in str(error.exception))
        self.assertEqual(self.vault.stats(device_id=dev["id"])["total"], 0)
        self.vault.grant(ident, grant, "")
        with patch("eva_hub.vault_access.now_ts", return_value=int(time.time()) + 61):
            self.assertEqual(self.vault.stats(device_id=dev["id"])["total"], 0)
            with self.assertRaises(PermissionError):
                self.vault.read_secret(ident, **actor)
        self.vault.grant(ident, grant, "")
        self.assertTrue(self.vault.read_secret(ident, **actor)["secret"]["token"] == secret)
        with self.assertRaises(PermissionError):
            self.vault.read_secret(ident, **actor)
        self.assertEqual(self.vault.import_catalog_rows([{"name": "Example"}])["skipped"], 1)
        self.vault.grant(ident, {**grant, "permission": "query"}, "")
        self.assertEqual(self.vault.stats(device_id=dev["id"])["total"], 1)
        self.devices.decide_device(device_id=dev["id"], rev=dev["rev"], action="pause")
        self.devices.decide_device(device_id=dev["id"], rev=dev["rev"] + 1, action="resume")
        self.assertEqual(self.vault.stats(device_id=dev["id"])["total"], 0)
        self.vault.grant(ident, grant, "")
        self.vault.upsert_entry({**data, "id": ident, "secret": {"token": secrets.token_urlsafe(32)}}, **admin)
        self.assertEqual(self.vault.stats(device_id=dev["id"])["total"], 0)
        with self.assertRaises(ValueError):
            self.vault.grant(ident, grant, "")
        # Restore a consistent SQLite backup into an isolated destination and authenticate every envelope.
        copy = Database(Path(self._td.name) / "restored.db")
        with self.db.connect() as src, copy.connect() as dest:
            src.backup(dest)
        restored = VaultManager(copy, self.cipher)
        self.assertEqual(restored.verify_restored_ciphertexts("")["checked"], 2)
        with self.assertRaises(ValueError):
            VaultManager(copy, VaultCipher(secrets.token_bytes(32))).verify_restored_ciphertexts("")
        with copy.transaction() as conn:
            conn.execute("UPDATE vault_versions SET secret_nonce=randomblob(12)")
        with self.assertRaises(ValueError):
            restored.verify_restored_ciphertexts("")

    def test_scoped_github_operation_is_bounded(self):
        from eva_hub.vault_access import github_status, supports_action, validate_scope
        project, target = "demo/repo", "https://api.github.com:443"
        secret = {"token": secrets.token_urlsafe(32)}
        for allowed in (target, "https://api.github.com", "https://xn--bcher-kva.example:8443"):
            validate_scope(project, allowed)
        for other in ("http://api.github.com", "https://api.github.com:443/other",
                      "https://api.github.com@localhost", "https://*.example.com",
                      "https://api.github.com:0443", "https://api.github.com:0", "https://api.github.com:",
                      "https://api.github.com.", "https://API.github.com", "https://api.github.com\n",
                      "https://api.github.com/", "https://api.github.com#", "https://api.github.com?",
                      "https://.github.com", "https://api..github.com", "https://api%2egithub.com",
                      "https://api.github.com?x", "https://api.github.com:65536"):
            with self.assertRaises(ValueError):
                validate_scope(project, other)
        for other in ("org/..", "org/repo/actions", "org/repo%2f", "org/repo?query"):
            self.assertFalse(supports_action(other, target))
        with patch("eva_hub.vault_access.HTTPSConnectionPool") as pool, patch("eva_hub.vault_access.socket.getaddrinfo") as dns:
            dns.return_value = [(None, None, None, "", ("127.0.0.1", 443))]
            with self.assertRaises(ValueError):
                github_status(project, target, secret)
            self.assertFalse(pool.called)
            dns.return_value = [(None, None, None, "", ("1.1.1.1", 443))]
            request = pool.return_value.__enter__.return_value.urlopen
            response = request.return_value.__enter__.return_value
            response.status = 302
            with self.assertRaises(ValueError):
                github_status(project, target, secret)
            self.assertFalse(request.call_args.kwargs["redirect"])
            response.status, response.headers = 200, {}
            response.read.return_value = json.dumps({"workflow_runs": [
                {"status": "completed", "conclusion": "success", "title": secret["token"]}]}).encode()
            self.assertEqual(github_status(project, target, secret), {"status": "completed", "conclusion": "success"})
            self.assertEqual(request.call_args.args, ("GET", "/repos/demo/repo/actions/runs?per_page=1"))
            self.assertEqual(pool.call_args.args, ("1.1.1.1", 443))
            self.assertEqual(pool.call_args.kwargs["server_hostname"], "api.github.com")
            self.assertEqual(pool.call_args.kwargs["assert_hostname"], "api.github.com")
            response.read.return_value = b'{"workflow_runs":[]}'
            self.assertEqual(github_status(project, target, secret), {"status": "empty", "conclusion": None})
            for invalid in (b'{"workflow_runs":[],"workflow_runs":[]}', b'{"workflow_runs":[{},{}]}',
                            json.dumps({"workflow_runs": [{"status": "completed",
                                                           "conclusion": secret["token"]}]}).encode()):
                response.read.return_value = invalid
                with self.assertRaises(ValueError) as error:
                    github_status(project, target, secret)
                self.assertFalse(secret["token"] in str(error.exception))

    def test_vault_encryption_policies_ratelimit_and_rollback(self) -> None:
        # 1. Create device_read, proxy_only, and catalog_only entries
        e_read = self.vault.upsert_entry(
            {
                "name": "测试服务 API 密钥",
                "category": "API 密钥",
                "project": "EVA",
                "aliases": ["测试API", "开发密钥"],
                "username": "dev-bot",
                "access_policy": "device_read",
                "secret": {"password": "init-password-v1", "token": "sk-test-v1"},
                "reason": "initial",
            },
            actor_type="admin_web",
            actor_id="admin",
            actor_name="管理员",
            is_admin=True,
        )
        e_proxy = self.vault.upsert_entry(
            {
                "name": "测试中转订阅访问码",
                "category": "订阅与代理",
                "aliases": ["测试中转", "Hub中转"],
                "access_policy": "proxy_only",
                "secret": {"password": "never-expose-me"},
            },
            actor_type="admin_web",
            actor_id="admin",
            actor_name="管理员",
            is_admin=True,
        )

        # Plaintext must NOT exist anywhere in raw SQLite DB file
        raw_db_bytes = self.db.path.read_bytes()
        self.assertNotIn(b"init-password-v1", raw_db_bytes)
        self.assertNotIn(b"never-expose-me", raw_db_bytes)

        # Search by Chinese alias works (metadata only)
        found = self.vault.search_entries(query="测试中转")
        self.assertEqual(found["total"], 1)
        self.assertEqual(found["items"][0]["id"], e_proxy["id"])
        self.assertNotIn("secret", found["items"][0])

        # Device cannot read proxy_only entry
        with self.assertRaises(PermissionError):
            self.vault.read_secret(
                e_proxy["id"],
                actor_type="device",
                actor_id="dev1",
                actor_name="Laptop",
                reason="try proxy_only",
            )

        # Device cannot downgrade proxy_only entry
        with self.assertRaises(PermissionError):
            self.vault.upsert_entry(
                {"id": e_proxy["id"], "name": e_proxy["name"], "access_policy": "device_read"},
                actor_type="device",
                actor_id="dev1",
                actor_name="Laptop",
                is_admin=False,
            )

        # Device can read device_read entry up to rate limit (3/min)
        for i in range(3):
            out = self.vault.read_secret(
                e_read["id"],
                actor_type="device",
                actor_id="dev1",
                actor_name="Laptop",
                reason=f"deploy step {i}",
            )
            self.assertEqual(out["secret"]["password"], "init-password-v1")
        with self.assertRaises(OverflowError):
            self.vault.read_secret(
                e_read["id"],
                actor_type="device",
                actor_id="dev1",
                actor_name="Laptop",
                reason="4th call exceeds limit",
            )

        # Device updates entry -> version 2 -> admin rolls back to v1
        e_v2 = self.vault.upsert_entry(
            {
                "id": e_read["id"],
                "expected_version": 1,
                "name": e_read["name"],
                "access_policy": "device_read",
                "secret": {"password": "rotated-password-v2"},
                "reason": "rotate",
            },
            actor_type="device",
            actor_id="dev1",
            actor_name="Laptop",
            is_admin=False,
        )
        self.assertEqual(e_v2["version"], 2)
        rb = self.vault.rollback_version(e_read["id"], 1, actor_name="管理员")
        self.assertEqual(rb["version"], 3)
        revealed = self.vault.read_secret(e_read["id"], actor_type="admin_web", actor_id="admin", actor_name="管理员")
        self.assertEqual(revealed["secret"]["password"], "init-password-v1")

        # Audit log recorded denied, ok, rate_limited, rollback
        audits = list_audit(self.db, category="vault", limit=50)["items"]
        statuses = {a["status"] for a in audits}
        self.assertIn("ok", statuses)
        self.assertIn("denied", statuses)
        self.assertIn("rate_limited", statuses)

        # Legacy catalog import idempotency
        rows = [
            {"name": "测试中转订阅访问码", "category": "订阅与代理", "account": "", "aliases": ["测试中转"], "action": "home_subscription"},
            {"name": "音频服务", "category": "媒体", "account": "demo-user", "aliases": ["navidrome"], "state": "已验证"},
        ]
        r1 = self.vault.import_catalog_rows(rows)
        r2 = self.vault.import_catalog_rows(rows)
        self.assertEqual(r1["created"], 1)
        self.assertEqual(r1["updated"], 1)
        self.assertEqual(r2["created"], 0)
        self.assertEqual(r2["updated"], 2)

    def test_only_the_console_reads_a_list_in_one_piece(self) -> None:
        for n in range(210):
            self.vault.upsert_entry({"name": f"entry {n}", "access_policy": "catalog_only"},
                                    actor_type="admin_web", actor_id="admin", actor_name="admin", is_admin=True)
        self.assertEqual(len(self.vault.search_entries(limit=310)["items"]), 210)
        self.assertEqual(len(self.vault.search_entries(limit=310, device_id="dev1")["items"]), 100)
        log = list_audit(self.db, limit=310)
        self.assertEqual((len(log["items"]), log["total"]), (210, 210))

    def _vault_entry(self, **changes):
        admin = dict(actor_type="admin_web", actor_id="admin", actor_name="admin", is_admin=True)
        full = {"name": "生产数据库", "category": "数据库", "project": "shop", "aliases": ["主库"], "username": "root",
                "target": "db.example:5432", "verified_state": "unverified", "notes_public": "只读副本在 db2",
                "secret": {"password": "pw-1", "token": "tok-1", "totp_secret": "totp-1", "private_note": "note-1",
                           "extra_fields": {"port": "5432", "region": "eu"}}}
        return self.vault.upsert_entry({**full, **changes}, **admin), admin

    def _vault_secret(self, ident):
        return self.vault.read_secret(ident, actor_type="admin_web", actor_id="admin", actor_name="admin")["secret"]

    def test_partial_vault_update_keeps_everything_it_does_not_mention(self) -> None:
        entry, admin = self._vault_entry()
        device = dict(actor_type="device", actor_id="dev1", actor_name="Laptop", is_admin=False)
        public = ("category", "project", "aliases", "username", "target", "verified_state", "notes_public", "access_policy")
        secret = self._vault_secret(entry["id"])

        # A device that rotates one password cannot know which other fields exist, so none may be lost.
        changed = self.vault.upsert_entry(
            {"id": entry["id"], "name": entry["name"], "username": None, "secret": {"password": "pw-2", "token": None}}, **device)
        self.assertEqual({k: changed[k] for k in public}, {k: entry[k] for k in public})
        self.assertEqual(self._vault_secret(entry["id"]), {**secret, "password": "pw-2"})

        # Editing public fields alone leaves the secret as it was.
        changed = self.vault.upsert_entry({"id": entry["id"], "notes_public": "", "verified_state": "active"}, **admin)
        self.assertEqual((changed["name"], changed["notes_public"], changed["verified_state"]), (entry["name"], "", "active"))
        self.assertEqual(self._vault_secret(entry["id"]), {**secret, "password": "pw-2"})

        # An empty string removes one field, also inside extra_fields.
        self.vault.upsert_entry({"id": entry["id"], "secret": {"token": "", "extra_fields": {"port": "6432", "region": ""}}}, **admin)
        kept = {"password": "pw-2", "totp_secret": "totp-1", "private_note": "note-1", "extra_fields": {"port": "6432"}}
        self.assertEqual(self._vault_secret(entry["id"]), kept)
        with self.assertRaises(ValueError):
            self.vault.upsert_entry({"id": entry["id"], "secret": {"extra_fields": {str(i): "x" for i in range(30)}}}, **admin)
        self.assertEqual(self._vault_secret(entry["id"]), kept)

        # Starting over stays possible, but only when asked for.
        self.vault.upsert_entry({"id": entry["id"], "secret": {"token": "tok-2"}, "replace_secret": True}, **admin)
        self.assertEqual(self._vault_secret(entry["id"]), {"token": "tok-2"})
        self.assertFalse(self.vault.upsert_entry({"id": entry["id"], "secret": {}}, **admin)["has_secret"])

    def test_vault_refuses_a_secret_it_cannot_store_completely(self) -> None:
        # Part of a key is useless, and the answer that it was saved would hide the loss.
        entry, admin = self._vault_entry()
        secret = self._vault_secret(entry["id"])
        for named, given in {
            "private_note": {"private_note": "n" * 16001},
            "extra_fields.kubeconfig": {"password": "pw", "extra_fields": {"kubeconfig": "v" * 4001}},
            "名称「kkk": {"extra_fields": {"k" * 81: "v"}},
            "31 项": {"extra_fields": {str(i): "v" for i in range(31)}},
            "api_key": {"password": "pw", "api_key": "v"},
        }.items():
            with self.subTest(named=named):
                self._refuses_vault_secret(entry, given, named)
        self.assertEqual(self._vault_secret(entry["id"]), secret)
        self.assertEqual([item["id"] for item in self.vault.search_entries()["items"]], [entry["id"]])
        # Everything up to the limits comes back as it was sent. Fields to be removed do not count.
        largest = {**{k: k[0] * 16000 for k in ("password", "token", "totp_secret", "private_note")},
                   "extra_fields": {str(i).rjust(80, "k"): "v" * 4000 for i in range(30)}}
        self.vault.upsert_entry({"id": entry["id"], "secret": {
            **largest, "extra_fields": {**largest["extra_fields"], "port": "", "region": ""}}}, **admin)
        self.assertEqual(self._vault_secret(entry["id"]), largest)

    def _refuses_vault_secret(self, entry, given, named) -> None:
        admin = {"actor_type": "admin_web", "actor_id": "admin", "actor_name": "admin", "is_admin": True}
        for change in ({"secret": given}, {"secret": given, "replace_secret": True}):
            for target in ({"name": "新条目"}, {"id": entry["id"]}):
                with self.assertRaisesRegex(ValueError, f"{target.get('name', entry['name'])}.*{named}"):
                    self.vault.upsert_entry({**target, **change}, **admin)
            for row in ({"name": "新条目"}, {"name": entry["name"], "username": entry["username"]}):
                with self.assertRaisesRegex(ValueError, f"{row['name']}.*{named}"):
                    self.vault.import_catalog_rows([{**row, **change}])
        self.assertEqual(self.vault.get_entry_detail(entry["id"])["version"], entry["version"])

    def test_vault_does_not_take_a_malformed_secret_for_an_empty_one(self) -> None:
        # Replacing the secret with nothing would delete it, although nobody asked for that.
        entry, admin = self._vault_entry()
        secret = self._vault_secret(entry["id"])
        for wrong in ([], False, 0, "", ["a"], True, 1, "a"):
            with self.subTest(extra_fields=wrong):
                self._refuses_vault_secret(entry, {"extra_fields": wrong}, "extra_fields 需要写成对象")
        for wrong in ([], {}, False, True, ["a"], {"a": "b"}):
            with self.subTest(password=wrong):
                self._refuses_vault_secret(entry, {"password": wrong}, "password 需要写成文字")
        for wrong in ([], False, 0, "pw"):
            with self.subTest(secret=wrong), self.assertRaisesRegex(ValueError, "secret"):
                self.vault.import_catalog_rows([{"name": entry["name"], "username": entry["username"], "secret": wrong}])
        for nothing in ({"password": None}, {"extra_fields": None}, {"extra_fields": {"port": None}}, {"password": ""}):
            with self.subTest(nothing=nothing), self.assertRaisesRegex(ValueError, "没有填写新内容"):
                self.vault.upsert_entry({"id": entry["id"], "secret": nothing, "replace_secret": True}, **admin)
        self.assertEqual(self.vault.get_entry_detail(entry["id"])["version"], entry["version"])
        # A client that sends null for everything it does not change only opens the entry again here.
        for change in ({"access_policy": "proxy_only"},
                       {"access_policy": "device_read", "secret": {"password": None, "extra_fields": {"port": None}}}):
            self.vault.upsert_entry({"id": entry["id"], **change}, **admin)
            self.assertEqual(self._vault_secret(entry["id"]), secret)
        # A number is text without quotation marks, and an entry without a value was not given.
        self.vault.upsert_entry({"id": entry["id"], "replace_secret": True, "secret": {
            "password": 123456, "token": None, "extra_fields": {"port": 22, "region": None}}}, **admin)
        self.assertEqual(self._vault_secret(entry["id"]), {"password": "123456", "extra_fields": {"port": "22"}})
        # Clearing it takes an empty object.
        self.assertFalse(self.vault.upsert_entry({"id": entry["id"], "secret": {}, "replace_secret": True}, **admin)["has_secret"])

    def test_vault_entry_without_any_secret_text_has_no_secret(self) -> None:
        admin = {"actor_type": "admin_web", "actor_id": "admin", "actor_name": "admin", "is_admin": True}
        for empty in ({}, {"password": ""}, {"password": "", "extra_fields": {"port": ""}}, {"extra_fields": {}}, {"token": None}):
            with self.subTest(empty=empty):
                self.assertFalse(self.vault.upsert_entry({"name": "空条目", "secret": empty}, **admin)["has_secret"])
        entry = self.vault.upsert_entry(
            {"name": "只有端口", "secret": {"password": "", "extra_fields": {"port": "22", "region": ""}}}, **admin)
        self.assertEqual(self._vault_secret(entry["id"]), {"extra_fields": {"port": "22"}})

    def test_partial_vault_update_reports_a_concurrent_change(self) -> None:
        entry, admin = self._vault_entry()
        other = VaultManager(Database(self.db.path), self.cipher)
        begin = self.db.transaction

        def after_another_writer():
            other.upsert_entry({"id": entry["id"], "notes_public": "changed meanwhile"}, **admin)
            return begin()

        with patch.object(self.db, "transaction", side_effect=after_another_writer):
            with self.assertRaisesRegex(RuntimeError, "version_conflict"):
                self.vault.upsert_entry({"id": entry["id"], "username": "app"}, **admin)
        detail = self.vault.get_entry_detail(entry["id"])
        self.assertEqual((detail["username"], detail["notes_public"]), ("root", "changed meanwhile"))

    def test_vault_update_does_not_bring_back_a_deleted_entry(self) -> None:
        other = VaultManager(Database(self.db.path), self.cipher)
        begin = self.db.transaction
        for complete in (False, True):
            entry, admin = self._vault_entry()

            def after_deletion():
                other.delete_entry(entry["id"], actor_name="admin")
                return begin()

            with patch.object(self.db, "transaction", side_effect=after_deletion):
                with self.assertRaisesRegex(RuntimeError, "version_conflict"):
                    self.vault.upsert_entry({**(entry if complete else {}), "id": entry["id"], "username": "app"}, **admin)
            with self.assertRaises(LookupError):
                self.vault.get_entry_detail(entry["id"])
            # A form that was opened before the deletion is refused as well.
            with self.assertRaisesRegex(RuntimeError, "version_conflict"):
                self.vault.upsert_entry({**entry, "expected_version": entry["version"]}, **admin)
        self.assertEqual(self.vault.stats()["total"], 0)

    def test_vault_rollback_restores_details_without_widening_access(self) -> None:
        entry, admin = self._vault_entry()
        secret = self._vault_secret(entry["id"])
        self.vault.upsert_entry({"id": entry["id"], "name": "旧库", "project": "old", "aliases": [], "username": "app",
                                 "target": "old.example", "notes_public": "", "verified_state": "historical",
                                 "access_policy": "proxy_only", "archived": True, "replace_secret": True,
                                 "secret": {"password": "pw-2"}}, **admin)
        back = self.vault.rollback_version(entry["id"], 1, actor_name="admin")
        restored = ("name", "category", "project", "aliases", "username", "target", "verified_state", "notes_public")
        self.assertEqual({k: back[k] for k in restored}, {k: entry[k] for k in restored})
        self.assertEqual(self._vault_secret(entry["id"]), secret)
        self.assertEqual((back["access_policy"], back["archived"], back["version"]), ("proxy_only", True, 3))

        # What was stored as scoped is scoped again, even if the restriction was lifted since.
        entry, _ = self._vault_entry(target="https://one.example", access_policy="scoped")
        self.vault.upsert_entry({"id": entry["id"], "access_policy": "device_read",
                                 "secret": {"password": "pw-2"}}, **admin, confirm_policy=True)
        back = self.vault.rollback_version(entry["id"], 1, actor_name="admin")
        self.assertEqual((back["access_policy"], self._vault_secret(entry["id"])), ("scoped", secret))

    def test_scoped_vault_secret_never_follows_a_new_target(self) -> None:
        one, two = "https://one.example", "https://two.example"
        entry, admin = self._vault_entry(target=one, access_policy="scoped")
        ident = entry["id"]
        with self.assertRaises(ValueError):
            self.vault.upsert_entry({"id": ident, "target": two}, **admin)
        moved = self.vault.upsert_entry({"id": ident, "target": two, "secret": {"password": "pw-two"}}, **admin)
        self.assertEqual((moved["target"], moved["access_policy"]), (two, "scoped"))
        self.assertEqual(self._vault_secret(ident), {"password": "pw-two"})
        # The old secret only comes back together with the target it was stored for.
        self.assertEqual(self.vault.rollback_version(ident, 1, actor_name="admin")["target"], one)
        self.assertEqual(self._vault_secret(ident)["password"], "pw-1")

        plain, _ = self._vault_entry(name="普通条目")
        self.vault.upsert_entry({"id": plain["id"], "target": one, "access_policy": "scoped",
                                 "secret": {"password": "pw-one"}}, **admin)
        with self.assertRaisesRegex(ValueError, "按需授权"):
            self.vault.rollback_version(plain["id"], 1, actor_name="admin")
        self.assertEqual(self.vault.get_entry_detail(plain["id"])["version"], 2)

        # Lifting the restriction in the same step makes no difference.
        for change in ({"target": two}, {"project": "blog"}):
            entry, _ = self._vault_entry(target=one, access_policy="scoped")
            lifted = {"id": entry["id"], "access_policy": "device_read"}
            with self.assertRaisesRegex(ValueError, "重新填写凭据"):
                self.vault.upsert_entry({**lifted, **change}, **admin, confirm_policy=True)
            self.vault.upsert_entry({**lifted, **change, "secret": {"password": "pw-two"}}, **admin, confirm_policy=True)
            self.assertEqual(self._vault_secret(entry["id"]), {"password": "pw-two"})
        # On its own it keeps the secret, because project and target stay the same.
        entry, _ = self._vault_entry(target=one, access_policy="scoped")
        secret = self._vault_secret(entry["id"])
        self.vault.upsert_entry({"id": entry["id"], "access_policy": "device_read"}, **admin, confirm_policy=True)
        self.assertEqual(self._vault_secret(entry["id"]), secret)

    def test_vault_reimport_only_changes_what_a_row_mentions(self) -> None:
        for policy in ("proxy_only", "catalog_only", "device_read"):
            entry, _ = self._vault_entry(name=policy, access_policy=policy)
            before = self.vault.get_entry_detail(entry["id"])
            result = self.vault.import_catalog_rows([{"name": policy, "account": "root", "project": "", "category": "其他"}])
            self.assertEqual(result, {"created": 0, "updated": 1, "skipped": 0})
            after = self.vault.get_entry_detail(entry["id"])
            same = ("project", "aliases", "target", "verified_state", "notes_public", "access_policy", "has_secret")
            self.assertEqual({k: after[k] for k in same}, {k: before[k] for k in same})
            self.assertEqual(after["category"], "其他")
        # A restriction the row implies, or a policy it states, still applies.
        row = {"name": "device_read", "account": "root"}
        for extra, expected in (({"state": "历史"}, "catalog_only"), ({"access_policy": "device_read"}, "device_read"),
                                ({"action": "legacy"}, "proxy_only")):
            self.vault.import_catalog_rows([{**row, **extra}])
            self.assertEqual(self.vault.get_entry_detail(entry["id"])["access_policy"], expected)
        # Rows may repeat within one import.
        for name, expected in (("device_read", (0, 2)), ("new", (1, 1))):
            result = self.vault.import_catalog_rows([{"name": name, "account": "root", "category": c} for c in ("一", "二")])
            self.assertEqual((result["created"], result["updated"], result["skipped"]), (*expected, 0))

    def _device_reads(self, ident):
        """What a device gets to see that has not read anything yet, or None."""
        try:
            return self.vault.read_secret(ident, actor_type="device", actor_id=secrets.token_hex(8), actor_name="Laptop",
                                          reason="CI")["secret"]
        except PermissionError:
            return None

    def test_vault_fields_left_out_never_reach_more_devices(self) -> None:
        one, policies = "https://one.example", ("device_read", "scoped", "catalog_only", "proxy_only")
        opens = {("proxy_only", "scoped"), ("proxy_only", "device_read"), ("catalog_only", "scoped"),
                 ("catalog_only", "device_read"), ("scoped", "device_read")}
        for old in policies:
            for new in policies:
                with self.subTest(old=old, new=new):
                    entry, admin = self._vault_entry(target=one, access_policy=old)
                    secret = self._vault_secret(entry["id"])
                    self.vault.upsert_entry({"id": entry["id"], "access_policy": new, "secret": {"password": "pw-2"}},
                                            **admin, confirm_policy=True)
                    kept = {} if (old, new) in opens else secret
                    self.assertEqual(self._vault_secret(entry["id"]), {**kept, "password": "pw-2"})
                    # The policy alone is a decision about everything that is stored.
                    entry, _ = self._vault_entry(target=one, access_policy=old)
                    self.vault.upsert_entry({"id": entry["id"], "access_policy": new}, **admin, confirm_policy=True)
                    self.assertEqual(self._vault_secret(entry["id"]), secret)
        # Taking an entry out of the archive opens it too, if its policy lets devices read it.
        for policy in policies:
            with self.subTest(archived=policy):
                entry, admin = self._vault_entry(target=one, access_policy=policy)
                secret = self._vault_secret(entry["id"])
                for change in ({"archived": True}, {"archived": False}, {"archived": True}):
                    self.vault.upsert_entry({"id": entry["id"], **change}, **admin)
                    self.assertEqual(self._vault_secret(entry["id"]), secret)
                self.vault.upsert_entry({"id": entry["id"], "archived": False, "secret": {"password": "pw-2"}}, **admin)
                kept = {} if policy in ("device_read", "scoped") else secret
                self.assertEqual(self._vault_secret(entry["id"]), {**kept, "password": "pw-2"})

    def test_vault_import_replaces_the_whole_secret_on_request(self) -> None:
        # Only the administrator could read the entry. A row opens it and brings a new password.
        for policy in ("proxy_only", "catalog_only"):
            for extra in ({}, {"replace_secret": False}, {"replace_secret": True}):
                with self.subTest(policy=policy, extra=extra):
                    entry, _ = self._vault_entry(name=f"{policy} {extra}", access_policy=policy)
                    self.assertIsNone(self._device_reads(entry["id"]))
                    self.vault.import_catalog_rows([{"name": entry["name"], "account": "root", "access_policy": "device_read",
                                                     "secret": {"password": "pw-2"}, **extra}])
                    self.assertEqual(self._device_reads(entry["id"]), {"password": "pw-2"})
        # With the policy left as it is, the row decides whether the other fields stay.
        entry, _ = self._vault_entry(access_policy="proxy_only")
        row = {"name": entry["name"], "account": "root", "secret": {"password": "pw-2"}}
        secret = self._vault_secret(entry["id"])
        self.vault.import_catalog_rows([row])
        self.assertEqual(self._vault_secret(entry["id"]), {**secret, "password": "pw-2"})
        self.vault.import_catalog_rows([{**row, "replace_secret": True}])
        self.assertEqual(self._vault_secret(entry["id"]), {"password": "pw-2"})
        # A request that cannot be carried out is reported with the entry it belongs to, not ignored.
        for unclear in ({"replace_secret": True, "secret": None}, {"replace_secret": "true"}, {"replace_secret": 1},
                        {"secret": "pw-3"}):
            with self.assertRaisesRegex(ValueError, entry["name"]):
                self.vault.import_catalog_rows([{**row, "access_policy": "device_read", **unclear}])
        after = self.vault.get_entry_detail(entry["id"])
        self.assertEqual((after["version"], after["access_policy"]), (3, "proxy_only"))

    def test_vault_rollback_keeps_the_stricter_restriction(self) -> None:
        strictness = ("device_read", "catalog_only", "proxy_only", "scoped")
        for stored in strictness:
            for now in strictness:
                with self.subTest(stored=stored, now=now):
                    entry, admin = self._vault_entry(target="https://one.example", access_policy=stored)
                    secret = self._vault_secret(entry["id"])
                    self.vault.upsert_entry({"id": entry["id"], "access_policy": now, "secret": {"password": "pw-2"}},
                                            **admin, confirm_policy=True)
                    back = self.vault.rollback_version(entry["id"], 1, actor_name="admin")
                    self.assertEqual(back["access_policy"], max(stored, now, key=strictness.index))
                    self.assertEqual(self._vault_secret(entry["id"]), secret)
                    self.assertEqual(self._device_reads(entry["id"]), secret if stored == now == "device_read" else None)
        # Version 2 was archived, so devices could not read it.
        entry, admin = self._vault_entry()
        for archived in (True, False):
            self.vault.upsert_entry({"id": entry["id"], "archived": archived}, **admin)
        self.assertFalse(self.vault.rollback_version(entry["id"], 1, actor_name="admin")["archived"])
        self.assertTrue(self.vault.rollback_version(entry["id"], 2, actor_name="admin")["archived"])
        self.assertIsNone(self._device_reads(entry["id"]))

    def test_devices_cannot_change_the_archive_state_of_a_vault_entry(self) -> None:
        entry, admin = self._vault_entry()
        device = dict(actor_type="device", actor_id="dev1", actor_name="Laptop", is_admin=False)
        change = {"id": entry["id"], "name": entry["name"]}
        # Sending back what the entry says already is not a change.
        self.vault.upsert_entry({**change, "archived": False, "notes_public": "x"}, **device)
        with self.assertRaises(PermissionError):
            self.vault.upsert_entry({**change, "archived": True}, **device)
        self.vault.upsert_entry({**change, "archived": True}, **admin)
        with self.assertRaises(PermissionError):
            self.vault.upsert_entry({**change, "archived": False}, **device)
        self.assertTrue(self.vault.get_entry_detail(entry["id"])["archived"])
        self.assertIsNone(self._device_reads(entry["id"]))

    def test_vault_import_leaves_an_entry_alone_that_changed_meanwhile(self) -> None:
        for extra in ({}, {"secret": {"password": "from the import"}}, {"access_policy": "device_read"}):
            entry, admin = self._vault_entry(target="https://one.example")
            secret = self._vault_secret(entry["id"])

            def rows():
                # The import has already looked up the entry when the administrator restricts it.
                self.vault.upsert_entry({"id": entry["id"], "access_policy": "scoped"}, **admin)
                yield {"name": entry["name"], "account": "root", "category": "其他", **extra}
                yield {"name": "下一条", "account": "root"}

            self.assertEqual(self.vault.import_catalog_rows(rows())["skipped"], 1)
            after = self.vault.get_entry_detail(entry["id"])
            self.assertEqual((after["access_policy"], after["category"], after["version"]), ("scoped", "数据库", 2))
            self.assertEqual(self._vault_secret(entry["id"]), secret)
            self.vault.delete_entry(entry["id"], actor_name="admin")
        self.assertEqual(self.vault.stats()["total"], 1)

    def test_dual_mode_chats_and_cjk_fulltext_search(self) -> None:
        # Mode 1: Summary only
        c1 = self.chats.push_summary(
            owner_id="devA",
            device_label="WORKSTATION",
            source="codex",
            chat_id="thread-summary-001",
            title="架构选型讨论",
            project="EVA",
            summary="讨论了 ZeroTier 设备审批与统一 MCP 网关方案。",
            handoff_notes="下一步开始编码。",
        )
        self.assertEqual(c1["completeness"], "summary")

        # Mode 2: Full intact conversation
        c2 = self.chats.push_messages(
            owner_id="devB",
            device_label="WORKSTATION-B",
            source="antigravity",
            chat_id="thread-full-002",
            title="密码库设计完整记录",
            project="EVA-Hub",
            messages=[
                {"seq": 1, "role": "user", "content": "数据库中加密保存共享密码库，按需访问。"},
                {"seq": 2, "role": "assistant", "content": "采用 AES-256-GCM 逐条加密 + 限流 + 全审计方案。"},
                {"seq": 3, "role": "user", "content": "顺便加入独一无二关键词：量子香蕉校验码。"},
            ],
        )
        self.assertEqual(c2["chat"]["completeness"], "full")
        self.assertEqual(c2["stored_messages"], 3)

        # Updating summary on a full chat must preserve completeness='full' and stored messages!
        c2_upd = self.chats.push_summary(
            owner_id="devB",
            device_label="WORKSTATION-B",
            source="antigravity",
            chat_id="thread-full-002",
            title="密码库设计完整记录（已补充摘要）",
            project="EVA-Hub",
            summary="共享密码库功能示例。",
        )
        self.assertEqual(c2_upd["completeness"], "full")
        self.assertEqual(c2_upd["message_count"], 3)

        # Full-text search matches CJK text inside message #3!
        search_hit = self.chats.list_chats(query="量子香蕉校验码")
        self.assertEqual(search_hit["total"], 1)
        self.assertEqual(search_hit["items"][0]["chat_id"], "thread-full-002")

        # Pagination in full mode
        p1 = self.chats.get_chat(c2_upd["chat_key"], mode="full", start_seq=1, limit=2)
        self.assertEqual(len(p1["messages"]), 2)
        self.assertTrue(p1["pagination"]["has_more"])
        self.assertEqual(p1["pagination"]["next_seq"], 3)
        p2 = self.chats.get_chat(c2_upd["chat_key"], mode="full", start_seq=3, limit=2)
        self.assertEqual(len(p2["messages"]), 1)
        self.assertFalse(p2["pagination"]["has_more"])

        # Codex-style folder_tree: top-level devices + project folders + move_folder
        tree_all = self.chats.folder_tree()
        self.assertEqual(len(tree_all["devices"]), 2)
        self.assertEqual(tree_all["total"], 2)
        tree_laptop = self.chats.folder_tree(device="WORKSTATION-B")
        self.assertEqual(tree_laptop["total"], 1)
        self.assertEqual(tree_laptop["folders"][0]["name"], "EVA-Hub")
        self.assertEqual(tree_laptop["folders"][0]["full_count"], 1)

        # Move conversation into another folder and verify FTS5 + tree reflect it
        moved = self.chats.move_folder(c1["chat_key"], "核心架构文件夹")
        self.assertEqual(moved["project"], "核心架构文件夹")
        tree_search = self.chats.folder_tree(query="核心架构文件夹")
        self.assertEqual(tree_search["total"], 1)
        self.assertEqual(tree_search["folders"][0]["name"], "核心架构文件夹")

    def test_delete_chat_folder_and_batch_cleanup(self) -> None:
        a1 = self.chats.push_messages(
            owner_id="devA",
            device_label="PC-A",
            source="codex",
            chat_id="f-a1",
            title="A组对话1",
            project="tmp",
            messages=[{"seq": 1, "role": "user", "content": "唯一令牌ALPHA"}],
        )["chat"]
        a2 = self.chats.push_messages(
            owner_id="devA",
            device_label="PC-A",
            source="codex",
            chat_id="f-a2",
            title="A组对话2",
            project="tmp",
            messages=[{"seq": 1, "role": "user", "content": "唯一令牌BETA"}],
        )["chat"]
        b1 = self.chats.push_messages(
            owner_id="devB",
            device_label="PC-B",
            source="codex",
            chat_id="f-b1",
            title="B组同名文件夹对话",
            project="tmp",
            messages=[{"seq": 1, "role": "user", "content": "保留这条"}],
        )["chat"]
        u1 = self.chats.push_summary(
            owner_id="devA",
            device_label="PC-A",
            source="antigravity",
            chat_id="u-1",
            title="未归类对话",
            project="",
            summary="无文件夹",
        )

        # 1. Single chat delete cleans chats, chat_messages, chats_fts, messages_fts
        self.assertTrue(self.chats.delete_chat(a1["chat_key"]))
        self.assertFalse(self.chats.delete_chat(a1["chat_key"]))
        with self.assertRaises(LookupError):
            self.chats.get_chat(a1["chat_key"])
        self.assertEqual(self.chats.folder_tree(query="唯一令牌ALPHA")["total"], 0)

        # 2. Device-scoped folder delete removes PC-A's tmp chats without touching PC-B's tmp!
        res_del = self.chats.delete_folder(project="tmp", device="PC-A")
        self.assertEqual(res_del["deleted"], 1)
        self.assertEqual(res_del["chat_keys"], [a2["chat_key"]])
        tree_after = self.chats.folder_tree()
        remaining_keys = {it["chat_key"] for f in tree_after["folders"] for it in f["items"]}
        self.assertEqual(remaining_keys, {b1["chat_key"], u1["chat_key"]})

        # 3. Unassigned folder ("未归类") delete works cleanly
        res_un = self.chats.delete_folder(project="未归类", is_unassigned=True)
        self.assertEqual(res_un["deleted"], 1)
        self.assertEqual(res_un["project"], "未归类")

        # 4. Batch delete cleans remaining chat and leaves zero orphan FTS/message rows
        res_batch = self.chats.delete_chats([b1["chat_key"]])
        self.assertEqual(res_batch["deleted"], 1)
        self.assertEqual(self.chats.folder_tree()["total"], 0)
        with self.db.connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chats").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_messages").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chats_fts").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM messages_fts").fetchone()[0], 0)

    def test_codex_project_grouping_rename_and_folder_delete(self) -> None:
        import sqlite3
        from tools.eva_sync_chats import CODEX_UNGROUPED, _CodexGroups

        with tempfile.TemporaryDirectory() as td:
            codex_root = Path(td)
            gs = sqlite3.connect(codex_root / ".codex-global-state.sqlite")
            gs.execute("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT)")
            gs.execute(
                "INSERT INTO settings VALUES ('global', 'local-projects', ?)",
                (
                    json.dumps(
                        {
                            "p_test": {"name": "test", "rootPaths": ["C:\\ws\\tmp"]},
                            "p_watch": {"name": "watch", "rootPaths": ["C:\\ws\\watch", "C:\\ws\\tmp"]},
                            "p_other": {"name": "Other", "rootPaths": ["C:\\ws\\codex"]},
                        }
                    ),
                ),
            )
            gs.execute(
                "INSERT INTO settings VALUES ('global', 'thread-project-assignments', ?)",
                (json.dumps({"t_manual": {"projectKind": "local", "projectId": "p_other"}}),),
            )
            gs.execute(
                "INSERT INTO settings VALUES ('global', 'projectless-thread-ids', ?)",
                (json.dumps(["t_none"]),),
            )
            gs.commit()
            gs.close()

            groups = _CodexGroups(codex_root)
            self.assertEqual(groups.resolve("t_manual", "C:\\ws\\tmp"), "Other")
            self.assertEqual(groups.resolve("t_none", "C:\\ws\\codex"), CODEX_UNGROUPED)
            # Ambiguous root C:\ws\tmp resolves to p_test because it is p_test's primary root.
            self.assertEqual(groups.resolve("t_primary", "C:\\ws\\tmp"), "test")
            self.assertEqual(groups.resolve("t_unknown", "C:\\other\\dir"), CODEX_UNGROUPED)

        # Verify pushing a Codex chat moved to 未分组 updates project and can be deleted via delete_folder("未分组").
        c1 = self.chats.push_summary(
            owner_id="devA",
            device_label="WORKSTATION",
            source="codex",
            chat_id="codex-move-1",
            title="分组变更验证",
            project="旧目录名",
            summary="初始分组",
        )
        self.assertEqual(c1["project"], "旧目录名")
        c2 = self.chats.push_summary(
            owner_id="devA",
            device_label="WORKSTATION",
            source="codex",
            chat_id="codex-move-1",
            title="分组变更验证",
            project=CODEX_UNGROUPED,
            summary="初始分组",
        )
        self.assertEqual(c2["project"], "未分组")
        del_res = self.chats.delete_folder(project="未分组", device="WORKSTATION")
        self.assertEqual(del_res["deleted"], 1)
        self.assertEqual(self.chats.folder_tree()["total"], 0)


class TestEndToEndHTTPSServer(unittest.TestCase):
    def setUp(self) -> None:
        self._td = tempfile.TemporaryDirectory()
        self.cfg = HubConfig(
            data_dir=Path(self._td.name),
            bind_host="127.0.0.1",
            mcp_port=0,
            web_port=0,
            use_tls=True,
            vault_read_limit_per_min=5,
        )
        kit = self.cfg.data_dir / "cache"
        kit.mkdir()
        (kit / "EVA-Hub-Connect.exe").write_bytes(b"temporary test executable")
        (kit / "client_manifest.json").write_text('{"version":"1.0.0"}', encoding="utf-8")
        self.server = EvaHubServer(self.cfg)
        self.mcp_port, self.web_port = self.server.start()
        self.server.runtime.remote.release_feed = SimpleNamespace(current=kit, disabled=False)
        self.mcp_base = f"https://127.0.0.1:{self.mcp_port}"
        self.web_base = f"https://127.0.0.1:{self.web_port}"

    def tearDown(self) -> None:
        self.server.stop()
        self._td.cleanup()

    def _web_headers(self, cookie: str = "") -> dict[str, str]:
        h = {"Origin": self.web_base, "X-EVA-UI": "1"}
        if cookie:
            h["Cookie"] = cookie
        return h

    def test_legacy_auth_flags_are_inert_and_hidden(self) -> None:
        runtime = self.server.runtime
        retired = {"nas_ops": True, "git_ops": True, "ssh_login": True, "git_write": True}
        with self.assertRaises(ValueError):
            runtime.devices.provision_device(name="unsupported", scopes=retired)
        provisioned = runtime.devices.provision_device(name="old-install")
        device = provisioned["device"]
        with runtime.db.transaction() as conn:
            # A new database omits the obsolete columns. Recreate the old
            # layout to verify that upgrades ignore them without wiping data.
            fields = {row[1] for row in conn.execute("PRAGMA table_info(devices)")}
            self.assertTrue(fields.isdisjoint({"ssh_fingerprint", "ssh_public_key", "key_status"}))
            conn.execute("ALTER TABLE devices ADD COLUMN ssh_fingerprint TEXT")
            conn.execute("ALTER TABLE devices ADD COLUMN ssh_public_key TEXT")
            conn.execute("ALTER TABLE devices ADD COLUMN key_status TEXT NOT NULL DEFAULT 'none'")
            conn.execute("UPDATE devices SET scopes_json=?, key_status='active', ssh_fingerprint='legacy'",
                         (json.dumps({**retired, "chat_read": True}),))
        runtime.db.init()
        scopes = runtime.devices.check_status(device["id"])["scopes"]
        self.assertTrue(retired.keys().isdisjoint(runtime.overview()["all_scopes"]))
        self.assertTrue(retired.keys().isdisjoint(scopes))
        self.assertEqual({k for k in scopes if scopes[k]}, {"chat_read"})
        public = runtime.devices.list_devices()[0]
        self.assertEqual(public["scopes"], scopes)
        self.assertNotIn("key_status", public)
        self.assertNotIn("ssh_fingerprint", public)

        headers = {"Authorization": "Bearer " + provisioned["token"]}
        code, listing, _ = _http_call(f"{self.mcp_base}/mcp", headers=headers,
                                      body={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        self.assertEqual(code, 200)
        names = {tool["name"] for tool in listing["result"]["tools"]}
        self.assertIn("chat_get", names)
        self.assertTrue(names.isdisjoint({"nas_status", "gitea_read", "vault_search"}))
        code, reply, _ = _http_call(
            f"{self.mcp_base}/mcp", headers=headers,
            body={"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "eva_whoami"}},
        )
        self.assertEqual(code, 200)
        self.assertEqual(reply["result"]["structuredContent"]["device"]["scopes"], scopes)
        runtime.devices.decide_device(device_id=device["id"], rev=device["rev"], action="approve",
                                      scopes={**retired, "vault_read": True})
        with runtime.db.connect() as conn:
            row = conn.execute("SELECT scopes_json, ssh_fingerprint FROM devices").fetchone()
            updated = json.loads(row["scopes_json"])
            self.assertTrue(updated["vault_catalog"])
            self.assertTrue(retired.keys().isdisjoint(updated))
            self.assertEqual(row["ssh_fingerprint"], "legacy")

    def test_scoped_vault_management_and_mcp(self):
        password, value = secrets.token_urlsafe(28), secrets.token_urlsafe(32)
        code, _, headers = _http_call(self.web_base + "/api/bootstrap/setup", body={"code": password},
                                      headers=self._web_headers())
        self.assertEqual(code, 200)
        web = self._web_headers(headers["Set-Cookie"].split(";", 1)[0])

        def admin(path, body, expected=200):
            status, response, _ = _http_call(self.web_base + "/api/admin/vault/" + path, body=body, headers=web)
            self.assertEqual(status, expected)
            return response

        devices = self.server.runtime.devices
        first = devices.provision_device(name="First", scopes={"vault_catalog": True, "vault_write": True})
        second = devices.provision_device(name="Second", scopes={"vault_read": True})

        def mcp(name, arguments, actor=first, denied=False):
            status, response, _ = _http_call(self.mcp_base + "/mcp",
                headers={"Authorization": "Bearer " + actor["token"]},
                body={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                      "params": {"name": name, "arguments": arguments}})
            self.assertEqual(status, 200)
            self.assertFalse(value in json.dumps(response))
            self.assertEqual(response["result"]["isError"], denied)
            return response["result"]["structuredContent"]

        scope = {"project": "demo/repo", "target": "https://api.github.com:443"}
        entry = admin("upsert", {**scope, "name": "CI", "access_policy": "scoped", "username": "private",
                                 "secret": {"token": value}})["entry"]
        ident = entry["id"]
        grant = {**scope, "id": ident, "device_id": first["device"]["id"], "version": 1,
                 "permission": "use", "minutes": 5, "passcode": password}
        use = {**scope, "id": ident, "operation": "github_actions_status", "reason": "CI"}
        admin("grant", {**grant, "passcode": ""}, 403)
        admin("grant", {**grant, "permission": "read"}, 400)
        self.assertEqual(mcp("vault_stats", {})["total"], 0)
        admin("grant", grant)
        self.assertEqual(mcp("vault_stats", {})["total"], 1)
        self.assertEqual(mcp("vault_search", {}, second)["total"], 0)
        self.assertFalse("private" in json.dumps(mcp("vault_search", {"project": scope["project"]})))
        with patch("eva_hub.vault_access.github_status", return_value={"status": "queued"}) as upstream:
            for change in ({"project": "other/repo"}, {"target": "https://api.github.com:444"},
                           {"target": "https://api.github.com.evil.example"}, {"url": "https://example.invalid"},
                           {"reason": True}, {"reason": " "}, {"operation": value}, {value: True}):
                mcp("vault_use", {**use, **change}, denied=True)
            mcp("vault_use", use, second, denied=True)
            mcp("vault_upsert", {"id": ident, "name": "other", "access_policy": "device_read"}, denied=True)
            mcp("vault_get", {"id": ident, "reason": "test"}, second, denied=True)
            self.assertFalse(upstream.called)
            self.assertEqual(mcp("vault_use", use)["status"], "queued")
            self.assertEqual(upstream.call_count, 1)
            admin("grant", {**grant, "permission": "revoke"})
            self.assertEqual(mcp("vault_stats", {})["total"], 0)
            mcp("vault_use", use, denied=True)
            self.assertEqual(upstream.call_count, 1)
        self.assertEqual(admin("verify-restore", {"passcode": password})["checked"], 1)
        events = admin("detail", {"id": ident})["recent_audit"]
        self.assertTrue(any(a["action"] == "scoped_use" and a["status"] == "ok" for a in events))
        self.assertFalse(value in json.dumps(events) or password in json.dumps(events))
        change = {"id": ident, "name": "CI", "access_policy": "proxy_only"}
        admin("upsert", change, 403)
        admin("upsert", {**change, "passcode": password})

    def test_console_files_and_wrong_current_passcode(self) -> None:
        page = (WEB_DIR / "index.html").read_text("utf-8")
        files = re.findall(r'<(?:script|link)\b[^>]* (?:src|href)="([^"]+)"', page)
        self.assertIn("/app.js", files)
        files += re.findall(r'url\("(/[^"]+)"\)', (WEB_DIR / "style.css").read_text("utf-8"))
        self.assertIn("/hamster.png", files)
        for path in [*files, *STATIC_FILES]:
            self.assertEqual(_http_call(self.web_base + path, method="GET")[0], 200, path)

        code, _, headers = _http_call(self.web_base + "/api/bootstrap/setup", body={"code": "AdminPass#2026"},
                                      headers=self._web_headers())
        self.assertEqual(code, 200)
        web = self._web_headers(headers["Set-Cookie"].split(";", 1)[0])
        change = {"current_code": "typing-error", "new_code": "NextPass#2026"}
        # 401 means that the session is over, and the console signs out.
        self.assertEqual(_http_call(self.web_base + "/api/admin/password/change", body=change, headers=web)[0], 403)
        self.assertEqual(_http_call(self.web_base + "/api/admin/overview", body={}, headers=web)[0], 200)
        change["current_code"] = "AdminPass#2026"
        self.assertEqual(_http_call(self.web_base + "/api/admin/password/change", body=change, headers=web)[0], 200)

    def test_full_zerotier_pause_resume_chat_and_vault_flow(self) -> None:
        # 1. Bootstrap admin passcode via Web Console API
        code, st, _ = _http_call(f"{self.web_base}/api/bootstrap/state", method="GET")
        self.assertEqual(code, 200)
        self.assertFalse(st["initialized"])

        code, res, hdrs = _http_call(
            f"{self.web_base}/api/bootstrap/setup",
            body={"code": "AdminPass#2026"},
            headers=self._web_headers(),
        )
        self.assertEqual(code, 200)
        set_cookie = hdrs.get("Set-Cookie", "")
        self.assertIn("__Host-evahub=", set_cookie)
        cookie = set_cookie.split(";", 1)[0]

        # 2. Browser Origin forbidden on MCP port
        code, _, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 1, "method": "ping"},
            headers={"Origin": self.web_base},
        )
        self.assertEqual(code, 403)

        # 3. Provision two devices (Device A: Codex on PC1; Device B: Antigravity on Laptop)
        code, prov_a, _ = _http_call(
            f"{self.web_base}/api/admin/devices/provision",
            body={
                "name": "WORKSTATION",
                "alias": "测试机",
                "scopes": {"chat_read": True, "chat_write": True, "vault_catalog": True, "vault_read": True, "vault_write": True},
            },
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        tok_a = prov_a["token"]

        code, prov_b, _ = _http_call(
            f"{self.web_base}/api/admin/devices/provision",
            body={
                "name": "WORKSTATION-B",
                "alias": "移动笔记本",
                "scopes": {"chat_read": True, "chat_write": True, "vault_catalog": True, "vault_read": True},
            },
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        dev_b = prov_b["device"]
        tok_b = prov_b["token"]

        # 4. Device A pushes a full conversation via unified MCP and stores a secret in Hub vault
        mcp_a = {"Authorization": f"Bearer {tok_a}", "X-EVA-Agent": "codex"}
        code, r_init, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "clientInfo": {"name": "codex"}}},
            headers=mcp_a,
        )
        self.assertEqual(code, 200)
        self.assertEqual(r_init["result"]["serverInfo"]["name"], "EVA Hub Unified MCP")

        code, r_push, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "chat_push_messages",
                    "arguments": {
                        "source": "codex",
                        "chat_id": "cross-pc-100",
                        "title": "跨电脑接手验证对话",
                        "project": "EVA-Hub",
                        "summary": "PC1 完成了核心模块，交给笔记本继续验收。",
                        "messages": [
                            {"seq": 1, "role": "user", "content": "把完整上下文同步给反重力"},
                            {"seq": 2, "role": "assistant", "content": "已通过统一 EVA MCP 同步完整消息。"},
                        ],
                    },
                },
            },
            headers=mcp_a,
        )
        self.assertEqual(code, 200)
        self.assertFalse(r_push["result"]["isError"])
        chat_key = r_push["result"]["structuredContent"]["chat"]["chat_key"]

        code, r_vup, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "vault_upsert",
                    "arguments": {
                        "name": "跨端测试密钥",
                        "category": "API 密钥",
                        "project": "EVA-Hub",
                        "aliases": ["测试秘钥"],
                        "username": "eva-agent",
                        "access_policy": "device_read",
                        "reason": "由 PC1 录入供笔记本共享",
                        "secret": {"token": "eva-shared-secret-999"},
                    },
                },
            },
            headers=mcp_a,
        )
        self.assertEqual(code, 200)
        entry_id = r_vup["result"]["structuredContent"]["entry"]["id"]

        # 5. Device B (Antigravity on Laptop) reads Device A's full chat AND reads secret live from Hub!
        mcp_b = {"Authorization": f"Bearer {tok_b}", "X-EVA-Agent": "antigravity"}
        code, r_tools, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 10, "method": "tools/list"},
            headers=mcp_b,
        )
        tool_names = {t["name"] for t in r_tools["result"]["tools"]}
        self.assertIn("chat_get", tool_names)
        self.assertIn("vault_get", tool_names)
        self.assertNotIn("vault_upsert", tool_names)  # Device B does not have vault_write

        code, r_chat, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": {"name": "chat_get", "arguments": {"chat_key": chat_key, "mode": "full"}}},
            headers=mcp_b,
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(r_chat["result"]["structuredContent"]["messages"]), 2)

        code, r_sec, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 12, "method": "tools/call", "params": {"name": "vault_get", "arguments": {"id": entry_id, "reason": "笔记本联调测试"}}},
            headers=mcp_b,
        )
        self.assertEqual(code, 200)
        self.assertEqual(r_sec["result"]["structuredContent"]["secret"]["token"], "eva-shared-secret-999")

        # 6. ZeroTier Pause -> Device B immediately blocked with 403 -> Resume -> works again!
        code, dec, _ = _http_call(
            f"{self.web_base}/api/admin/devices/decide",
            body={"id": dev_b["id"], "rev": dev_b["rev"], "action": "pause"},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        rev_paused = dec["device"]["rev"]

        code, blocked, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 13, "method": "tools/call", "params": {"name": "vault_get", "arguments": {"id": entry_id, "reason": "should fail"}}},
            headers=mcp_b,
        )
        self.assertEqual(code, 403)
        self.assertIn("paused", blocked["error"])

        code, resumed, _ = _http_call(
            f"{self.web_base}/api/admin/devices/decide",
            body={"id": dev_b["id"], "rev": rev_paused, "action": "resume"},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)

        code, r_ok, _ = _http_call(
            f"{self.mcp_base}/mcp",
            body={"jsonrpc": "2.0", "id": 14, "method": "tools/call", "params": {"name": "eva_whoami", "arguments": {}}},
            headers=mcp_b,
        )
        self.assertEqual(code, 200)
        self.assertEqual(r_ok["result"]["structuredContent"]["device"]["status"], "approved")

        # 7. Onboarding downloads and live SHA-256 overview metadata
        code, ov, _ = _http_call(
            f"{self.web_base}/api/admin/overview",
            body={},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(ov["onboarding"]["cert_sha256"]), 64)
        self.assertEqual(len(ov["onboarding"]["join_ps1_sha256"]), 64)
        self.assertEqual(len(ov["onboarding"]["bridge_ps1_sha256"]), 64)
        self.assertTrue(ov["onboarding"]["exe_available"])
        self.assertEqual(len(ov["onboarding"]["exe_sha256"]), 64)
        for dl in ("/download/EVA-Hub-Connect.exe", "/download/join.ps1", "/download/eva-hub-bridge.ps1", "/download/join.sh", "/download/eva-hub.crt", "/download/eva-hub-antigravity-plugin.zip"):
            c_dl, _, _ = _http_call(f"{self.web_base}{dl}", method="GET")
            self.assertEqual(c_dl, 200, f"Download failed for {dl}")

        # 7b. The shared manifest describes the same cached installer.
        c_ver, manifest, _ = _http_call(f"{self.web_base}/api/releases/manifest", method="GET")
        self.assertEqual(c_ver, 200)
        ver_body = manifest["client"]
        self.assertTrue(ver_body["available"])
        self.assertEqual(ver_body["sha256"], ov["onboarding"]["exe_sha256"])
        self.assertEqual(ver_body["size_bytes"], ov["onboarding"]["exe_size"])
        self.assertEqual(ver_body["download_path"], "/download/EVA-Hub-Connect.exe")

        # 8. Same-machine deduplication: re-enrolling WORKSTATION must replace old WORKSTATION upon approval (never duplicate!)
        th1 = sha256_hex("eva_re_enroll_workstation_attempt_1_token")
        th2 = sha256_hex("eva_re_enroll_workstation_attempt_2_token")
        code, ap1, _ = _http_call(
            f"{self.mcp_base}/api/device/apply",
            body={"name": "WORKSTATION", "token_hash": th1, "machine_id": "a" * 64},
        )
        self.assertEqual(code, 200)
        self.assertEqual(ap1["replaces_id"], prov_a["device"]["id"])
        # Re-applying while still pending deduplicates pending entry in place
        code, ap2, _ = _http_call(
            f"{self.mcp_base}/api/device/apply",
            body={"name": "WORKSTATION", "token_hash": th2, "machine_id": "a" * 64},
        )
        self.assertEqual(code, 200)
        self.assertEqual(ap2["replaces_id"], prov_a["device"]["id"])
        code, dev_list_before, _ = _http_call(
            f"{self.web_base}/api/admin/devices/list", body={}, headers=self._web_headers(cookie)
        )
        pending_workstation = [d for d in dev_list_before["devices"] if d["name"] == "WORKSTATION" and d["status"] == "pending"]
        self.assertEqual(len(pending_workstation), 1)

        # Approving the re-enrolled WORKSTATION atomically merges alias and removes the old duplicate WORKSTATION!
        code, merged, _ = _http_call(
            f"{self.web_base}/api/admin/devices/decide",
            body={"id": ap2["id"], "rev": pending_workstation[0]["rev"], "action": "approve", "scopes": {"chat_read": True}},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertEqual(merged["device"]["alias"], "测试机")  # Inherited from old WORKSTATION!
        code, dev_list_after, _ = _http_call(
            f"{self.web_base}/api/admin/devices/list", body={}, headers=self._web_headers(cookie)
        )
        all_workstation = [d for d in dev_list_after["devices"] if d["name"] == "WORKSTATION"]
        self.assertEqual(len(all_workstation), 1)
        self.assertEqual(all_workstation[0]["id"], ap2["id"])

        # Verify WORKSTATION's existing chat was automatically migrated to the new owner_id with ZERO duplicates!
        code, chat_after, _ = _http_call(
            f"{self.web_base}/api/admin/chats/list",
            body={"q": "跨电脑接手验证对话"},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertEqual(chat_after["total"], 1)
        migrated_chat = chat_after["items"][0]
        self.assertEqual(migrated_chat["owner_id"], ap2["id"])
        self.assertEqual(migrated_chat["completeness"], "full")
        code, full_after, _ = _http_call(
            f"{self.web_base}/api/admin/chats/get",
            body={"chat_key": migrated_chat["chat_key"], "mode": "full"},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertEqual(len(full_after["messages"]), 2)

        # 9. Admin Web Console: delete folder & delete single chat endpoints + audit trail
        self.server.runtime.chats.push_summary(
            owner_id=dev_b["id"],
            device_label=f"移动笔记本 · {dev_b['id'][-6:]}",
            source="antigravity",
            chat_id="temp-del-1",
            title="临时测试1",
            project="待清理分组",
            summary="会被分组删除",
        )
        self.server.runtime.chats.push_summary(
            owner_id=dev_b["id"],
            device_label=f"移动笔记本 · {dev_b['id'][-6:]}",
            source="antigravity",
            chat_id="temp-del-2",
            title="临时测试2",
            project="待清理分组",
            summary="也会被分组删除",
        )
        code, del_f, _ = _http_call(
            f"{self.web_base}/api/admin/chats/action",
            body={"action": "delete_folder", "project": "待清理分组"},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertEqual(del_f["deleted"], 2)

        code, del_one, _ = _http_call(
            f"{self.web_base}/api/admin/chats/action",
            body={"action": "delete", "chat_key": migrated_chat["chat_key"], "title": migrated_chat["title"]},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertTrue(del_one["ok"])
        code, gone, _ = _http_call(
            f"{self.web_base}/api/admin/chats/get",
            body={"chat_key": migrated_chat["chat_key"]},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 404)
        code, tree_final, _ = _http_call(
            f"{self.web_base}/api/admin/chats/tree",
            body={},
            headers=self._web_headers(cookie),
        )
        self.assertEqual(code, 200)
        self.assertEqual(tree_final["total"], 0)

    def test_idle_tcp_preconnect_does_not_block_https(self) -> None:
        """Regression test: idle raw TCP sockets (browser preconnects) must never block TLS accept."""
        idle_socks: list[socket.socket] = []
        try:
            for _ in range(4):
                idle_socks.append(socket.create_connection(("127.0.0.1", self.web_port), timeout=2))
            for _ in range(2):
                idle_socks.append(socket.create_connection(("127.0.0.1", self.mcp_port), timeout=2))

            t0 = time.monotonic()
            code, st, _ = _http_call(f"{self.web_base}/api/bootstrap/state", method="GET")
            elapsed = time.monotonic() - t0
            self.assertEqual(code, 200)
            self.assertIn("initialized", st)
            self.assertLess(elapsed, 2.0)

            t1 = time.monotonic()
            code_m, body_m, _ = _http_call(f"{self.mcp_base}/mcp", method="GET")
            elapsed_m = time.monotonic() - t1
            self.assertEqual(code_m, 405)
            self.assertIn("error", body_m)
            self.assertLess(elapsed_m, 2.0)
        finally:
            for s in idle_socks:
                try:
                    s.close()
                except OSError:
                    pass


if __name__ == "__main__":
    unittest.main(verbosity=2)
