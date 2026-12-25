"""Persistent account, device identities and bearer digests for the Remote relay."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import time
from collections.abc import Callable
from contextlib import nullcontext
from pathlib import Path
from typing import Any

from .crypto import sha256_hex
from .db import Database
from .remote_relay_protocol import ApiError, parse_wire_json

MAX_DEVICE_NAME_LENGTH = 128
MAX_DEVICE_VERSION_LENGTH = 64
MAX_AUTH_TOKEN_LENGTH = 8192
REFRESH_PERIOD_MS = 30 * 86_400_000
# A Host says hello as soon as it has received its credentials.
ARRIVAL_GRACE_MS = 120_000
_DEVICE_ID = re.compile(
    r"[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
    re.IGNORECASE | re.ASCII,
)
_DESCRIPTOR_KEYS = {"deviceId", "role", "name", "platform", "identityKey", "clientVersion"}
_HEX_DIGEST = re.compile(r"[0-9a-f]{64}")


def valid_device_id(value: Any) -> bool:
    return isinstance(value, str) and _DEVICE_ID.fullmatch(value) is not None


def valid_account_name(value: str) -> bool:
    try:
        return isinstance(value, str) and 0 < len(value.strip().encode("utf-16-le")) <= 508
    except UnicodeEncodeError:
        return False


def valid_account_password(value: str) -> bool:
    try:
        return isinstance(value, str) and len(value) >= 12 and len(value.encode("utf-16-le")) <= 2048
    except UnicodeEncodeError:
        return False


def validate_device_id(value: Any) -> str:
    if not valid_device_id(value):
        raise ApiError("INVALID_MESSAGE")
    return value


def _bounded(value: Any, low: int, high: int) -> bool:
    try:
        return isinstance(value, str) and low <= len(value.encode("utf-8")) <= high
    except UnicodeEncodeError:
        return False


def validate_token(value: Any) -> str:
    if not _bounded(value, 16, MAX_AUTH_TOKEN_LENGTH):
        raise ApiError("INVALID_MESSAGE")
    return value


def validate_descriptor(device: Any) -> dict:
    """Validate the protocol's strict host/client union, including UTF-8 byte limits."""
    if not isinstance(device, dict) or device.get("role") not in ("host", "client"):
        raise ApiError("INVALID_MESSAGE")
    keys = _DESCRIPTOR_KEYS
    if device["role"] == "host" and "harnessVersion" in device:
        keys = keys | {"harnessVersion"}
        if not _bounded(device["harnessVersion"], 1, MAX_DEVICE_VERSION_LENGTH):
            raise ApiError("INVALID_MESSAGE")
    if (device.keys() != keys or not valid_device_id(device["deviceId"])
            or not _bounded(device["name"], 1, MAX_DEVICE_NAME_LENGTH) or not device["name"].strip()
            or not _bounded(device["clientVersion"], 1, MAX_DEVICE_VERSION_LENGTH)
            or not isinstance(device["platform"], str)
            or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", device["platform"])
            or not isinstance(device["identityKey"], str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", device["identityKey"])):
        raise ApiError("INVALID_MESSAGE")
    return device


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _verifier(password: str, salt: str) -> str:
    return hashlib.scrypt(password.encode("utf-8"), salt=salt.encode("utf-8"),
                          n=16384, r=8, p=1, dklen=32).hex()


def successor(token: str, nonce: str, device_id: str) -> dict[str, str]:
    """Recover both successors from the presented bearer. Its stored digest cannot do this."""
    def derive(kind: str) -> str:
        data = json.dumps(["ds-harness-remote/refresh/v1", device_id, nonce, kind],
                          separators=(",", ":"), ensure_ascii=False)
        mac = hmac.digest(token.encode("utf-8"), data.encode("utf-8"), "sha256")
        return base64.urlsafe_b64encode(mac).decode("ascii").rstrip("=")

    return {"accessToken": derive("access"), "refreshToken": derive("refresh")}


class RemoteRelayStore:
    def __init__(self, db: Database) -> None:
        self.db = db
        self.on_invalidate: Callable[[str], None] = lambda device_id: None
        self.on_host_revoke: Callable[[], None] = lambda: None
        # Which enrollments belong to the same computer? Only the Hub knows. It answers for its own relay
        # and tells its nodes (node.sync).
        self.may_continue: Callable[[sqlite3.Connection, str, str], bool] = lambda conn, former_id, hub_device_id: False

    def get_account(self, conn: sqlite3.Connection | None = None) -> str:
        with nullcontext(conn) if conn is not None else self.db.connect() as db:
            row = db.execute("SELECT value FROM relay_settings WHERE key='account'").fetchone()
            return row[0] if row else ""

    @property
    def account(self) -> str:
        return self.get_account()

    @property
    def account_revision(self) -> str:
        with self.db.connect() as db:
            row = db.execute("SELECT value FROM relay_settings WHERE key='account_revision'").fetchone()
            return row[0] if row else ""

    @staticmethod
    def clear_node_binding(db: sqlite3.Connection) -> None:
        """Offline unpair and account rotations invalidate all managed host authorizations."""
        db.execute("DELETE FROM relay_settings WHERE key IN ('node_pair_hash','node_pair_until','node_manager_hash')")
        db.execute("DELETE FROM relay_register_codes WHERE consumed_at_ms=0")
        db.execute("""DELETE FROM relay_tokens WHERE device_id IN
                      (SELECT device_id FROM relay_devices WHERE role='host' AND hub_device_id<>'')""")
        db.execute("UPDATE relay_devices SET revoked=2 WHERE role='host' AND hub_device_id<>'' AND revoked=0")

    @staticmethod
    def _save_account(db: sqlite3.Connection, account: str, salt: str, verifier: str) -> None:
        if db.execute("SELECT 1 FROM relay_settings WHERE key IN ('node_manager_hash','node_pair_hash')").fetchone():
            RemoteRelayStore.clear_node_binding(db)
        # Pending built-in provisions belong to the previous account, even
        # when a legacy snapshot is imported before the first registration.
        db.execute("DELETE FROM relay_tokens")
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_provisions'").fetchone():
            db.execute("""DELETE FROM remote_provisions WHERE consumed_at IS NULL AND
                          register_code_hash IN (SELECT code_hash FROM relay_register_codes)""")
        db.execute("DELETE FROM relay_register_codes")
        db.executemany("INSERT OR REPLACE INTO relay_settings(key,value) VALUES (?,?)", (
            ("account", account), ("salt", salt), ("verifier", verifier),
            ("account_revision", secrets.token_hex(16)),
        ))

    def set_account(self, account: str, password: str) -> None:
        if not valid_account_name(account) or not valid_account_password(password):
            raise ValueError("请输入有效的登录账号和 12 至 1024 个字符的密码。")
        account = account.strip()
        with self.db.transaction() as db:
            old = dict(db.execute("SELECT key,value FROM relay_settings"))
            if (old.get("account") == account
                    and hmac.compare_digest(_verifier(password, old["salt"]), old["verifier"])):
                return
            devices = [row[0] for row in db.execute("SELECT device_id FROM relay_devices WHERE revoked=0")]
            if old.get("account") != account:
                db.execute("DELETE FROM relay_devices")
            salt = secrets.token_urlsafe(32)
            self._save_account(db, account, salt, _verifier(password, salt))
        for device_id in devices:
            self.on_invalidate(device_id)

    def verify_account(self, email: str, password: str) -> bool:
        with self.db.connect() as db:
            settings = dict(db.execute("SELECT key,value FROM relay_settings"))
        if not settings.get("account") or not isinstance(email, str) or not isinstance(password, str):
            return False
        account_ok = hmac.compare_digest(sha256_hex(email.strip()), sha256_hex(settings["account"]))
        secret_ok = hmac.compare_digest(_verifier(password, settings["salt"]), settings["verifier"])
        return account_ok and secret_ok

    @staticmethod
    def _device(row: sqlite3.Row | None) -> dict:
        if row is None:
            raise ApiError("DEVICE_NOT_FOUND", 404)
        if row["revoked"]:
            raise ApiError("DEVICE_REVOKED", 403)
        return {"descriptor": json.loads(row["descriptor_json"]), "revoked": False, "lastSeenAt": row["last_seen_at"]}

    def _get(self, db: sqlite3.Connection, device_id: str) -> dict:
        return self._device(db.execute("SELECT * FROM relay_devices WHERE device_id=?", (device_id,)).fetchone())

    def get(self, device_id: str) -> dict:
        with self.db.connect() as db:
            return self._get(db, device_id)

    def list_active(self) -> list[dict]:
        with self.db.connect() as db:
            return [self._device(row) for row in db.execute("SELECT * FROM relay_devices WHERE revoked=0")]

    @staticmethod
    def _save_device(db: sqlite3.Connection, descriptor: dict, last_seen: int,
                     hub_id: str = "", revoked: bool = False) -> None:
        db.execute("""INSERT OR REPLACE INTO relay_devices
                      (device_id,descriptor_json,role,name,identity_key,revoked,last_seen_at,hub_device_id)
                      VALUES (?,?,?,?,?,?,?,?)""",
                   (descriptor["deviceId"], json.dumps(descriptor, separators=(",", ":")), descriptor["role"],
                    descriptor["name"], descriptor["identityKey"], revoked, last_seen, hub_id))

    def _register(self, db: sqlite3.Connection, descriptor: dict, hub_id: str) -> dict:
        device_id = descriptor["deviceId"]
        old = db.execute("SELECT * FROM relay_devices WHERE device_id=?", (device_id,)).fetchone()
        if old:
            # A computer that enrolls again gets a new Hub ID but keeps its relay identity. Its grant takes over
            # the suspended registration of its former enrollment, never a registration in use.
            moved = bool(hub_id) and old["hub_device_id"] not in ("", hub_id)
            # A new Hub grant can undo a suspension, never an explicit relay revocation.
            if old["revoked"] and (old["revoked"] != 2 or not hub_id
                                   or (moved and not self.may_continue(db, old["hub_device_id"], hub_id))):
                raise ApiError("DEVICE_REVOKED", 403)
            if (old["identity_key"] != descriptor["identityKey"] or old["role"] != descriptor["role"]
                    or (moved and not old["revoked"])):
                raise ApiError("PEER_IDENTITY_MISMATCH", 409)
            hub_id = hub_id or old["hub_device_id"]
        if ((not old or old["revoked"])
                and db.execute("SELECT count(*) FROM relay_devices WHERE revoked=0").fetchone()[0] >= 256):
            raise ApiError("RATE_LIMITED", 429)
        self._save_device(db, descriptor, old["last_seen_at"] if old else 0, hub_id)
        db.execute("DELETE FROM relay_tokens WHERE device_id=?", (device_id,))
        return self._issue(db, device_id)

    def _authorize_write(self, db: sqlite3.Connection, account_revision: str | None,
                         source_token: str | None) -> dict | None:
        # Another thread may rotate credentials between HTTP authentication
        # and BEGIN IMMEDIATE. Recheck the original grant under the write lock.
        if account_revision is not None and not db.execute(
            "SELECT 1 FROM relay_settings WHERE key='account_revision' AND value=?", (account_revision,),
        ).fetchone():
            raise ApiError("ACCOUNT_AUTH_REQUIRED", 401)
        if source_token is not None:
            return self._authenticate(db, source_token)["descriptor"]
        return None

    def register(self, descriptor: dict, hub_device_id: str = "", *, account_revision: str | None = None,
                 source_token: str | None = None) -> dict:
        validate_descriptor(descriptor)
        with self.db.transaction() as db:
            if descriptor["role"] == "host" and self.is_managed_node(db):
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            source = self._authorize_write(db, account_revision, source_token)
            if source and (source["deviceId"] == descriptor["deviceId"] or source["role"] == descriptor["role"]):
                raise ApiError("INVALID_MESSAGE", 409)
            pair = self._register(db, descriptor, hub_device_id)
        self.on_invalidate(descriptor["deviceId"])
        return pair

    @staticmethod
    def _issue(db: sqlite3.Connection, device_id: str, refresh_expires_ms: int | None = None,
               previous: dict | None = None) -> dict:
        now = _now_ms()
        db.execute("DELETE FROM relay_tokens WHERE expires_ms<=?", (now,))
        if db.execute("SELECT count(*) FROM relay_tokens").fetchone()[0] + 2 > 16384:
            raise ApiError("RATE_LIMITED", 429)
        access_expires = now + 3_600_000
        if refresh_expires_ms is None:
            refresh_expires_ms = now + REFRESH_PERIOD_MS
        if previous:
            nonce = secrets.token_urlsafe(32)
            pair = successor(previous["token"], nonce, device_id)
            # Its predecessor was only kept to repeat a lost reply. This bearer proves that the reply arrived.
            db.execute("DELETE FROM relay_tokens WHERE device_id=? AND kind='refresh' AND used=1", (device_id,))
            changed = db.execute(
                """UPDATE relay_tokens SET used=1,recovery_nonce=?,recovery_access_expires_ms=?
                   WHERE token_hash=? AND device_id=? AND kind='refresh' AND used=0""",
                (nonce, access_expires, sha256_hex(previous["token"]), device_id),
            )
            if not changed.rowcount:
                raise ApiError("AUTH_INVALID", 401)
        else:
            pair = {"accessToken": secrets.token_urlsafe(32), "refreshToken": secrets.token_urlsafe(32)}
        db.executemany("INSERT INTO relay_tokens(token_hash,kind,device_id,expires_ms) VALUES (?,?,?,?)", (
            (sha256_hex(pair["accessToken"]), "access", device_id, access_expires),
            (sha256_hex(pair["refreshToken"]), "refresh", device_id, refresh_expires_ms),
        ))
        return {**pair, "accessTokenExpiresAt": access_expires, "refreshTokenExpiresAt": refresh_expires_ms}

    def issue(self, device_id: str, refresh_expires_ms: int | None = None, previous: dict | None = None) -> dict:
        with self.db.transaction() as db:
            return self._issue(db, device_id, refresh_expires_ms, previous)

    @staticmethod
    def _token(db: sqlite3.Connection, token: str) -> sqlite3.Row | None:
        return db.execute("SELECT * FROM relay_tokens WHERE token_hash=?", (sha256_hex(token),)).fetchone()

    def _authenticate(self, db: sqlite3.Connection, token: str) -> dict:
        record = self._token(db, token)
        if not record or record["kind"] != "access":
            raise ApiError("AUTH_INVALID", 401)
        if record["expires_ms"] <= _now_ms():
            raise ApiError("TOKEN_EXPIRED", 401)
        return self._get(db, record["device_id"])

    def authenticate(self, token: str) -> dict:
        with self.db.connect() as db:
            db.execute("BEGIN")
            return self._authenticate(db, token)

    def refresh(self, device_id: str, token: str) -> dict:
        with self.db.transaction() as db:
            is_host = self._get(db, device_id)["descriptor"]["role"] == "host"
            record = self._token(db, token)
            if not record or record["kind"] != "refresh" or record["device_id"] != device_id:
                raise ApiError("AUTH_INVALID", 401)
            expires = record["expires_ms"]
            if expires <= _now_ms():
                raise ApiError("TOKEN_EXPIRED", 401)
            if not record["used"]:
                # A Host has nobody at the keyboard to sign in again, so its period restarts with every
                # refresh and ends only after a long absence. A phone keeps the end date of its sign-in.
                # Never move the end backwards: the clock of the relay may have been corrected.
                if is_host:
                    expires = max(expires, _now_ms() + REFRESH_PERIOD_MS)
                # Commit consumption, recovery and both successors in the same transaction.
                return self._issue(db, device_id, expires, {"token": token})
            if not record["recovery_nonce"]:
                raise ApiError("AUTH_INVALID", 401)
            pair = successor(token, record["recovery_nonce"], device_id)
            following = self._token(db, pair["refreshToken"])
            if (not following or following["kind"] != "refresh" or following["device_id"] != device_id
                    or following["expires_ms"] < expires or (not is_host and following["expires_ms"] != expires)):
                raise ApiError("INTERNAL_ERROR", 503)
            if following["used"]:
                raise ApiError("AUTH_INVALID", 401)
            # An expired access bearer may already have been pruned. Preserve the
            # original expiry so the client can rotate the recovered refresh token.
            access = self._token(db, pair["accessToken"])
            access_expires = record["recovery_access_expires_ms"]
            if ((not access and access_expires > _now_ms()) or
                    (access and (access["kind"] != "access" or access["device_id"] != device_id
                                 or access["expires_ms"] != access_expires))):
                raise ApiError("INTERNAL_ERROR", 503)
            return {**pair, "accessTokenExpiresAt": access_expires, "refreshTokenExpiresAt": following["expires_ms"]}

    def invalidate(self, device_id: str) -> None:
        with self.db.transaction() as db:
            db.execute("DELETE FROM relay_tokens WHERE device_id=?", (device_id,))
        self.on_invalidate(device_id)

    def revoke(self, device_id: str, *, account_revision: str | None = None, source_token: str | None = None) -> None:
        with self.db.transaction() as db:
            source = self._authorize_write(db, account_revision, source_token)
            if source and source["deviceId"] != device_id:
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            host = self._get(db, device_id)["descriptor"]["role"] == "host"
            db.execute("UPDATE relay_devices SET revoked=1 WHERE device_id=?", (device_id,))
            db.execute("DELETE FROM relay_tokens WHERE device_id=?", (device_id,))
        self.on_invalidate(device_id)
        if host:
            self.on_host_revoke()

    def rename(self, device_id: str, name: str, *, account_revision: str | None = None,
               source_token: str | None = None) -> None:
        with self.db.transaction() as db:
            source = self._authorize_write(db, account_revision, source_token)
            descriptor = self._get(db, device_id)["descriptor"]
            if source and (source["role"] != "client" or descriptor["role"] != "host"):
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            descriptor["name"] = name
            db.execute("UPDATE relay_devices SET name=?, descriptor_json=? WHERE device_id=?",
                       (name, json.dumps(descriptor, separators=(",", ":")), device_id))

    def touch(self, device_id: str, client_version: str = "", harness_version: str = "") -> None:
        with self.db.transaction() as db:
            descriptor = self._get(db, device_id)["descriptor"]
            if client_version:
                descriptor["clientVersion"] = client_version[:MAX_DEVICE_VERSION_LENGTH]
            if descriptor["role"] == "host" and harness_version:
                descriptor["harnessVersion"] = harness_version[:MAX_DEVICE_VERSION_LENGTH]
            db.execute("UPDATE relay_devices SET last_seen_at=?, descriptor_json=? WHERE device_id=?",
                       (_now_ms(), json.dumps(descriptor, separators=(",", ":")), device_id))

    def issue_register_code(self, hub_device_id: str = "", ttl_seconds: int = 600,
                            *, conn: sqlite3.Connection | None = None) -> dict:
        """Optionally join the Hub's transaction that queues the encrypted provision."""
        code = "EVA-" + secrets.token_hex(16).upper()
        ident = secrets.token_hex(16)
        with nullcontext(conn) if conn is not None else self.db.transaction() as db:
            now = _now_ms()
            expires = now + ttl_seconds * 1000
            db.execute("DELETE FROM relay_register_codes WHERE expires_ms<=?", (now,))
            db.execute("""INSERT INTO relay_register_codes(code_hash,id,hub_device_id,expires_ms)
                          VALUES (?,?,?,?)""", (sha256_hex(code), ident, hub_device_id, expires))
        return {"id": ident, "code": code, "expires_at": expires // 1000}

    @staticmethod
    def is_managed_node(db: sqlite3.Connection) -> bool:
        return db.execute("SELECT 1 FROM relay_settings WHERE key='node_manager_hash'").fetchone() is not None

    def register_with_code(self, code: str, descriptor: dict, *, require_node: bool = False) -> dict:
        if validate_descriptor(descriptor)["role"] != "host":
            raise ApiError("INVALID_MESSAGE")
        if not isinstance(code, str) or not code.strip():
            raise ApiError("AUTH_INVALID", 401)
        code_hash = sha256_hex(code.strip().upper())
        with self.db.transaction() as db:
            if require_node and not self.is_managed_node(db):
                raise ApiError("METHOD_NOT_FOUND", 404)
            row = db.execute("""SELECT hub_device_id FROM relay_register_codes
                                WHERE code_hash=? AND consumed_at_ms=0 AND expires_ms>?""",
                             (code_hash, _now_ms())).fetchone()
            if not row or (require_node and not row["hub_device_id"]):
                raise ApiError("AUTH_INVALID", 401)
            replaced = []
            if require_node:
                # One computer per enrollment. A former identity makes way once nobody can return with it.
                replaced = [r[0] for r in db.execute(
                    """SELECT device_id FROM relay_devices WHERE hub_device_id=? AND role='host'
                       AND revoked=0 AND device_id<>?""", (row["hub_device_id"], descriptor["deviceId"]))]
                if not set(replaced).isdisjoint(self.usable_hosts(db, row["hub_device_id"])):
                    raise ApiError("PEER_IDENTITY_MISMATCH", 409)
                db.executemany("UPDATE relay_devices SET revoked=2 WHERE device_id=?", [(h,) for h in replaced])
            pair = self._register(db, descriptor, row["hub_device_id"])
            db.execute("""UPDATE relay_register_codes SET consumed_at_ms=?,consumed_by_device_id=?
                          WHERE code_hash=?""", (_now_ms(), descriptor["deviceId"], code_hash))
        for device_id in (descriptor["deviceId"], *replaced):
            self.on_invalidate(device_id)
        return pair

    @staticmethod
    def usable_hosts(db: sqlite3.Connection, hub_device_id: str, host_device_id: str = "") -> dict[str, bool]:
        """The Hosts that can return by themselves. A Host needs a new grant if its refresh token ran out, was
        dropped by a password change, or got lost on the way. A token has arrived if the Host presented it (it
        can be repeated until its successor is used) or said hello after it was issued. False: it is too new
        to tell. Such a Host is not replaced yet, but it still has to show that it can return."""
        now = _now_ms()
        issued = f"t.expires_ms-{REFRESH_PERIOD_MS}"
        arrived = f"(t.recovery_nonce<>'' OR (t.used=0 AND {issued}<=d.last_seen_at))"
        return {row[0]: bool(row[1]) for row in db.execute(
            f"""SELECT d.device_id, MAX({arrived}) FROM relay_devices d JOIN relay_tokens t ON t.device_id=d.device_id
                WHERE d.role='host' AND d.revoked=0 AND t.kind='refresh' AND t.expires_ms>? AND
                ((d.hub_device_id<>'' AND d.hub_device_id=?) OR (d.hub_device_id='' AND d.device_id=?))
                AND ({arrived} OR (t.used=0 AND {issued}>?)) GROUP BY d.device_id""",
            (now, hub_device_id, host_device_id, now - ARRIVAL_GRACE_MS))}

    def has_active_host_for_hub_device(self, hub_device_id: str, host_device_id: str = "",
                                       *, conn: sqlite3.Connection | None = None) -> bool:
        with nullcontext(conn) if conn is not None else self.db.connect() as db:
            return bool(self.usable_hosts(db, hub_device_id, host_device_id))

    @staticmethod
    def suspend_hub_hosts(conn: sqlite3.Connection, hub_device_id: str, host_device_id: str = "") -> list[str]:
        """Revoke Hub grants atomically. Disconnect returned device IDs only after commit."""
        if not hub_device_id:
            return []
        conn.execute("DELETE FROM relay_register_codes WHERE hub_device_id=? AND consumed_at_ms=0", (hub_device_id,))
        linked = [r[0] for r in conn.execute(
            "SELECT device_id FROM relay_devices WHERE role='host' AND revoked=0 AND hub_device_id=?",
            (hub_device_id,),
        )]
        for device_id in linked:
            conn.execute("DELETE FROM relay_tokens WHERE device_id=?", (device_id,))
            conn.execute("UPDATE relay_devices SET revoked=2 WHERE device_id=?", (device_id,))
        # Heartbeats are self-reported. They may identify an imported legacy
        # host to disconnect, but may never revoke or reassign its credentials.
        if not host_device_id:
            remote = conn.execute("SELECT host_device_id FROM remote_devices WHERE device_id=?",
                                  (hub_device_id,)).fetchone()
            host_device_id = remote[0] if remote else ""
        if host_device_id and conn.execute(
            "SELECT 1 FROM relay_devices WHERE device_id=? AND role='host' AND hub_device_id='' AND revoked=0",
            (host_device_id,),
        ).fetchone():
            linked.append(host_device_id)
        return linked

    def revoke_or_disconnect_hub_device(self, hub_device_id: str, host_device_id: str = "") -> None:
        with self.db.transaction() as db:
            linked = self.suspend_hub_hosts(db, hub_device_id, host_device_id)
        for device_id in linked:
            self.on_invalidate(device_id)

    def import_legacy_state_json(self, path: Path) -> dict:
        """Import one v1 snapshot into an empty registry. Never overwrite local changes."""
        with self.db.transaction() as db:
            if (db.execute("SELECT 1 FROM relay_settings WHERE key='imported_legacy'").fetchone()
                    or db.execute("SELECT 1 FROM relay_devices LIMIT 1").fetchone()):
                return {"imported": False, "devices": 0, "tokens": 0}
            try:
                state = parse_wire_json(path.read_bytes())
                if (type(state["version"]) is not int or state["version"] != 1
                        or not isinstance(state["account"], str) or not isinstance(state["salt"], str)
                        or not _HEX_DIGEST.fullmatch(state["verifier"])):
                    raise ValueError
                self._save_account(db, state["account"], state["salt"], state["verifier"])
                for device_id, device in state["devices"].items():
                    descriptor = validate_descriptor(device["descriptor"])
                    if (device_id != descriptor["deviceId"] or type(device["revoked"]) is not bool
                            or type(device["lastSeenAt"]) is not int):
                        raise ValueError
                    self._save_device(db, descriptor, device["lastSeenAt"], revoked=device["revoked"])
                now = _now_ms()
                tokens = 0
                for digest, token in state["tokens"].items():
                    if (not _HEX_DIGEST.fullmatch(digest) or token["kind"] not in ("access", "refresh")
                            or not isinstance(token["deviceId"], str) or type(token["expires"]) is not int
                            or type(token["used"]) is not bool):
                        raise ValueError
                    if token["expires"] <= now:
                        continue
                    nonce, access_expires = "", 0
                    if "recovery" in token:
                        recovery = token["recovery"]
                        nonce, access_expires = recovery["nonce"], recovery["accessExpires"]
                        if (not re.fullmatch(r"[A-Za-z0-9_-]{43}", nonce)
                                or type(access_expires) is not int or access_expires <= 0):
                            raise ValueError
                    db.execute("""INSERT INTO relay_tokens
                                  (token_hash,kind,device_id,expires_ms,used,recovery_nonce,recovery_access_expires_ms)
                                  VALUES (?,?,?,?,?,?,?)""",
                               (digest, token["kind"], token["deviceId"], token["expires"], token["used"],
                                nonce, access_expires))
                    tokens += 1
            except (ValueError, KeyError, AttributeError, TypeError, OverflowError, ApiError):
                raise ValueError("Invalid legacy Remote relay state") from None
            db.execute("INSERT INTO relay_settings(key,value) VALUES ('imported_legacy','1')")
            return {"imported": True, "devices": len(state["devices"]), "tokens": tokens}
