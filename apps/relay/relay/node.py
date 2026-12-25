"""One-time pairing and scoped Host grants for a standalone relay."""
from __future__ import annotations

import hmac
import re
import secrets
import sqlite3
import time
import uuid

from . import __version__, node_update
from .crypto import sha256_hex
from .remote_relay_store import ApiError, RemoteRelayStore, valid_account_name, valid_device_id

PAIR_SECONDS = 600
_SECRET = re.compile(r"[A-Za-z0-9_-]{43}")
_HUB_ID = re.compile(r"[A-Za-z0-9_.-]{1,128}")


def _pairable(db: sqlite3.Connection) -> bool:
    # Never silently replace a manager or take over an existing unmanaged Host.
    return not RemoteRelayStore.is_managed_node(db) and not db.execute(
        "SELECT 1 FROM relay_devices WHERE role='host' AND revoked=0 LIMIT 1"
    ).fetchone()


def create_pair_code(store: RemoteRelayStore) -> str:
    """Called only by the local CLI. A newly requested code replaces any previous code."""
    with store.db.transaction() as db:
        if not store.get_account(db):
            raise ValueError("Run init before pairing.")
        if not _pairable(db):
            raise ValueError("Already paired or active standalone hosts exist. Unpair or revoke them first.")
        code = secrets.token_urlsafe(32)
        db.executemany("INSERT OR REPLACE INTO relay_settings(key,value) VALUES(?,?)", (
            ("node_pair_hash", sha256_hex(code)), ("node_pair_until", str(int(time.time()) + PAIR_SECONDS)),
        ))
    return code


def pair(store: RemoteRelayStore, body: dict) -> dict:
    if (body.keys() not in ({"code"}, {"code", "account"}) or not isinstance(body["code"], str)
            or ("account" in body and not valid_account_name(body["account"]))):
        raise ApiError("INVALID_MESSAGE")
    with store.db.transaction() as db:
        # Consume under the same write lock that establishes the binding.
        data = dict(db.execute("SELECT key,value FROM relay_settings WHERE key IN "
                               "('node_id','node_pair_hash','node_pair_until','account')"))
        if (not _SECRET.fullmatch(body["code"])
                or not hmac.compare_digest(sha256_hex(body["code"]), data.get("node_pair_hash", ""))
                or int(data.get("node_pair_until", "0")) <= time.time() or not _pairable(db)):
            raise ApiError("AUTH_INVALID", 401)
        if "account" in body and body["account"] != data["account"]:
            raise ApiError("ACCOUNT_MISMATCH", 409)
        token = secrets.token_urlsafe(32)
        node_id = data.get("node_id") or str(uuid.uuid4())
        db.execute("DELETE FROM relay_settings WHERE key IN ('node_pair_hash','node_pair_until')")
        db.execute("DELETE FROM relay_register_codes WHERE consumed_at_ms=0")
        db.executemany("INSERT OR REPLACE INTO relay_settings(key,value) VALUES(?,?)", (
            ("node_id", node_id), ("node_manager_hash", sha256_hex(token)),
        ))
    return {"node_id": node_id, "management_token": token, "account": data["account"],
            "node_version": __version__, "node_update": node_update.status()}


def _manager_id(db: sqlite3.Connection, auth: str) -> str:
    if not auth.startswith("Bearer ") or not _SECRET.fullmatch(auth[7:]):
        raise ApiError("AUTH_REQUIRED", 401)
    settings = dict(db.execute("SELECT key,value FROM relay_settings WHERE key IN ('node_id','node_manager_hash')"))
    if not settings.get("node_id") or not hmac.compare_digest(sha256_hex(auth[7:]), settings.get("node_manager_hash", "")):
        raise ApiError("AUTH_INVALID", 401)
    return settings["node_id"]


def update(store: RemoteRelayStore, auth: str, body: dict) -> dict:
    # Serialize enqueueing with unpair/rekey. Polls should not take a write lock.
    with (store.db.connect() if body.get("action") == "status" else store.db.transaction()) as db:
        node_id = _manager_id(db, auth)
        return {"node_id": node_id, **node_update.request(body)}


def sync(store: RemoteRelayStore, auth: str, body: dict) -> dict:
    """Apply the Hub's complete Host allowlist, optionally granting one Host enrollment."""
    allowed = body.get("allowed_device_ids")
    request = body.get("request_device_id")
    hosts = body.get("request_host_ids", [])
    force = body.get("force", False)
    if (body.keys() - {"allowed_device_ids", "request_device_id", "request_host_ids", "force"}
            or not isinstance(allowed, list) or len(allowed) > 256
            or any(not isinstance(v, str) or not _HUB_ID.fullmatch(v) for v in allowed)
            or len(set(allowed)) != len(allowed) or not isinstance(request, str)
            or (request and request not in allowed) or type(force) is not bool
            or not isinstance(hosts, list) or len(hosts) > 256 or (hosts and not request)
            or not all(valid_device_id(v) for v in hosts)):
        raise ApiError("INVALID_MESSAGE")
    disconnected = []
    with store.db.transaction() as db:
        node_id = _manager_id(db, auth)
        # Include undelivered codes in the reconciliation, even if the Host
        # has never reached the relay. A revoked grant cannot be redeemed later.
        linked = db.execute("""SELECT hub_device_id,device_id FROM relay_devices
                               WHERE role='host' AND hub_device_id<>'' AND revoked=0
                               UNION ALL SELECT hub_device_id,'' FROM relay_register_codes
                               WHERE consumed_at_ms=0""").fetchall()
        registered_ids, unconfirmed_ids = set(), set()
        for hub_id, device_id in linked:
            if hub_id in allowed:
                # Only real, active hosts have a device_id in this transaction.
                # Neither a pending registration code nor a registration without
                # usable credentials is evidence of enrollment.
                usable = store.usable_hosts(db, hub_id) if device_id else {}
                if usable:
                    registered_ids.add(hub_id)
                    # The Host may still be waiting for the reply that carries its credentials.
                    if not any(usable.values()):
                        unconfirmed_ids.add(hub_id)
                continue
            if device_id:
                disconnected.extend(store.suspend_hub_hosts(db, hub_id, device_id))
            else:
                db.execute("DELETE FROM relay_register_codes WHERE hub_device_id=? AND consumed_at_ms=0", (hub_id,))
        # The Hub already registered these identities for this enrollment, so it can continue them here as well.
        db.executemany("UPDATE relay_devices SET hub_device_id=? WHERE device_id=? AND role='host' AND revoked=2",
                       [(request, host) for host in hosts])
        registered = request in registered_ids
        grant = {}
        if request and (force or not registered):
            db.execute("DELETE FROM relay_register_codes WHERE hub_device_id=? AND consumed_at_ms=0", (request,))
            grant = store.issue_register_code(request, conn=db)
    for device_id in disconnected:
        store.on_invalidate(device_id)
    return {"node_id": node_id, "node_version": __version__, "node_update": node_update.status(),
            "register_code": grant.get("code", ""),
            "expires_at": grant.get("expires_at", 0), "registered": registered,
            "registered_device_ids": sorted(registered_ids), "unconfirmed_device_ids": sorted(unconfirmed_ids)}
