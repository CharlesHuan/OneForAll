"""ZeroTier-style device access control, capability matrix, and unified audit log."""
from __future__ import annotations

import json
import re
import threading
import time
from typing import Any

from .chats import migrate_owner_chats_in_conn
from .crypto import generate_device_id, generate_device_token, sha256_hex
from .db import Database
from relay.remote_relay_store import RemoteRelayStore


ALL_SCOPES: tuple[str, ...] = (
    "memory",         # Read shared notes in the configured knowledge base.
    "memory_write",   # Separately granted note creation / additions.
    "chat_read",      # Search & read shared chats across all devices (summary + full)
    "chat_write",     # Push/sync local chat summaries and full transcripts
    "vault_catalog",  # Search vault metadata (names, aliases, accounts, targets; no secrets)
    "vault_read",     # On-demand read of device_read vault secrets from server (rate-limited + audited)
    "vault_write",    # Add/update vault entries on server (versioned + audited)
    "remote_control", # EVA Remote config, enrollment and heartbeats
)

DEFAULT_SCOPES: dict[str, bool] = {
    "memory": False,
    "memory_write": False,
    "chat_read": True,
    "chat_write": True,
    "vault_catalog": True,
    "vault_read": False,
    "vault_write": False,
    "remote_control": False,
}

DEVICE_ID_RE = re.compile(r"^[a-f0-9]{16}$")
HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
NAME_RE = re.compile(r"^[\w .\-\u4e00-\u9fff]{1,64}$")
PENDING_TTL_SECONDS = 86400
HEARTBEAT_TTL_SECONDS = 300
REMOTE_POLLS = ("api:remote/config", "api:remote/heartbeat")


class LiveDeviceState:
    """One Hub process serves both listeners. Keep only telemetry here, never grants."""

    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.activity: dict[str, dict] = {}
        self.heartbeats: dict[str, dict] = {}

    def forget(self, device_id: str) -> None:
        self.activity.pop(device_id, None)
        self.heartbeats.pop(device_id, None)


def now_ts() -> int:
    return int(time.time())


def normalize_scopes(raw: dict[str, Any] | None, fallback: dict[str, bool] | None = None) -> dict[str, bool]:
    # Stored rows can contain retired grants. Only advertise and persist active ones.
    # Explicit requests with no supported grant must not acquire the default scopes.
    if fallback is not None and raw and not any(k in raw for k in ALL_SCOPES):
        raise ValueError("No supported device permissions were supplied.")
    base = {k: (fallback or {}).get(k, False) for k in ALL_SCOPES}
    if raw:
        for k in ALL_SCOPES:
            if k in raw:
                if not isinstance(raw[k], bool):
                    raise ValueError(f"Scope '{k}' must be boolean.")
                base[k] = raw[k]
    if not base["memory"]:
        base["memory_write"] = False
    if base["vault_read"] or base["vault_write"]:
        base["vault_catalog"] = True
    return base


def public_remote(row: Any, enabled: bool) -> dict[str, Any]:
    """Show the current grant alongside the last reported Remote status."""
    if row is None:
        return {
            "enabled": enabled,
            "installed": False,
            "service_mode": "none",
            "state": "not_installed" if enabled else "disabled",
            "client_version": "",
            "remote_version": "",
            "active_route_id": "",
            "active_route_label": "",
            "routes": [],
            "host_device_id": "",
            "host_fingerprint": "",
            "connected_clients": 0,
            "active_tasks": 0,
            "can_update": True,
            "update_state": "idle",
            "last_error": "",
            "last_heartbeat": None,
            "updated_at": None,
        }
    remote = dict(row)
    try:
        routes = json.loads(remote.pop("routes_json") or "[]")
    except ValueError:
        routes = []
    remote["routes"] = routes if isinstance(routes, list) else []
    remote["installed"] = bool(remote["installed"])
    remote["can_update"] = bool(remote["can_update"])
    remote["enabled"] = enabled
    if not enabled or not remote["last_heartbeat"] or now_ts() - remote["last_heartbeat"] > HEARTBEAT_TTL_SECONDS:
        inactive = "offline" if remote["installed"] else "not_installed"
        remote.update(state=inactive if enabled else "disabled", connected_clients=0, active_tasks=0,
                      routes=[], active_route_id="", active_route_label="",
                      update_state="idle", can_update=True)
    return remote


def _row_to_public(row: Any) -> dict[str, Any]:
    scopes = normalize_scopes(json.loads(row["scopes_json"] or "{}"))
    try:
        agents = json.loads(row["agents_json"] or "[]")
        if not isinstance(agents, list):
            agents = []
    except ValueError:
        agents = []
    last_seen = row["last_seen"]
    age = (now_ts() - last_seen) if isinstance(last_seen, int) else None
    if row["status"] != "approved":
        online_state = row["status"]
    elif age is not None and age <= HEARTBEAT_TTL_SECONDS:
        online_state = "online"
    elif age is not None and age <= 1800:
        online_state = "recent"
    else:
        online_state = "offline"

    display_name = row["alias"].strip() or row["name"]
    keys = row.keys()
    return {
        "id": row["id"],
        "name": row["name"],
        "alias": row["alias"],
        "display_name": display_name,
        "note": row["note"],
        "status": row["status"],
        "online_state": online_state,
        "apply_ip": row["apply_ip"],
        "last_ip": row["last_ip"],
        "last_seen": last_seen,
        "last_tool": row["last_tool"],
        "last_agent": row["last_agent"],
        "agents": agents,
        "request_count": row["request_count"],
        "scopes": scopes,
        "machine_id": row["machine_id"] if "machine_id" in keys else "",
        "replaces_id": row["replaces_id"] if "replaces_id" in keys else "",
        "rev": row["rev"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "expires_at": row["expires_at"],
    }


def write_audit(
    db: Database,
    *,
    actor_type: str,
    actor_id: str,
    actor_name: str,
    ip: str = "",
    agent: str = "",
    category: str,
    action: str,
    target_id: str = "",
    target_name: str = "",
    reason: str = "",
    status: str = "ok",
) -> None:
    with db.transaction() as conn:
        conn.execute(
            """INSERT INTO audit_events
               (at, actor_type, actor_id, actor_name, ip, agent, category, action, target_id, target_name, reason, status)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                now_ts(),
                actor_type[:24],
                actor_id[:64],
                actor_name[:96],
                ip[:64],
                agent[:64],
                category[:24],
                action[:48],
                target_id[:128],
                target_name[:140],
                reason[:300],
                status[:24],
            ),
        )
        # Retain latest 5000 audit events to keep SQLite compact.
        conn.execute("DELETE FROM audit_events WHERE id <= (SELECT MAX(id) - 5000 FROM audit_events)")


def list_audit(
    db: Database,
    *,
    category: str = "",
    target_id: str = "",
    actor_id: str = "",
    limit: int = 80,
    offset: int = 0,
) -> dict[str, Any]:
    # write_audit keeps 5000 events, so this is the whole log.
    limit = max(1, min(int(limit), 5000))
    offset = max(0, int(offset))
    clauses = []
    params: list[Any] = []
    if category:
        clauses.append("category = ?")
        params.append(category)
    if target_id:
        clauses.append("target_id = ?")
        params.append(target_id)
    if actor_id:
        clauses.append("actor_id = ?")
        params.append(actor_id)
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    with db.connect() as conn:
        total = conn.execute("SELECT COUNT(*) FROM audit_events" + where, params).fetchone()[0]
        rows = conn.execute(
            "SELECT * FROM audit_events" + where + " ORDER BY at DESC, id DESC LIMIT ? OFFSET ?",
            (*params, limit, offset),
        ).fetchall()
    return {"total": total, "items": [dict(r) for r in rows]}


class DeviceManager:
    def __init__(self, db: Database, relay_store: RemoteRelayStore | None = None) -> None:
        self.db = db
        self.relay_store = relay_store
        self.live = LiveDeviceState()

    def _public_device(self, row: Any) -> dict[str, Any]:
        with self.live.lock:
            activity = self.live.activity.get(row["id"])
            if activity:
                row = {**row, **activity}
        return _row_to_public(row)

    def expire_stale_pending(self, conn: Any, ts: int) -> None:
        conn.execute(
            "UPDATE devices SET status='expired', updated_at=?, rev=rev+1 WHERE status='pending' AND expires_at<=?",
            (ts, ts),
        )

    def _find_existing_same_machine(
        self, conn: Any, *, name: str, machine_id: str, exclude_id: str, states: tuple[str, ...]
    ) -> Any:
        placeholders = ",".join("?" for _ in states)
        if machine_id:
            row = conn.execute(
                f"SELECT * FROM devices WHERE machine_id=? AND id!=? AND status IN ({placeholders}) ORDER BY updated_at DESC LIMIT 1",
                (machine_id, exclude_id, *states),
            ).fetchone()
            if row:
                return row
        return conn.execute(
            f"SELECT * FROM devices WHERE LOWER(name)=LOWER(?) AND id!=? AND status IN ({placeholders}) ORDER BY updated_at DESC LIMIT 1",
            (name, exclude_id, *states),
        ).fetchone()

    def apply_device(
        self, *, name: str, token_hash: str, ip: str, alias: str = "", machine_id: str = ""
    ) -> dict[str, Any]:
        name = (name or "").strip()
        alias = (alias or "").strip()[:64]
        machine_id = re.sub(r"[^a-f0-9]", "", (machine_id or "").strip().lower())[:64]
        if not NAME_RE.fullmatch(name):
            raise ValueError("Invalid device name.")
        if not isinstance(token_hash, str) or not HEX64_RE.fullmatch(token_hash):
            raise ValueError("token_hash must be a 64-char lowercase SHA-256 hex digest.")

        device_id = generate_device_id(token_hash)
        ts = now_ts()
        with self.db.transaction() as conn:
            self.expire_stale_pending(conn, ts)
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
            if row:
                if machine_id and not row["machine_id"]:
                    conn.execute("UPDATE devices SET machine_id=? WHERE id=?", (machine_id, device_id))
                return {
                    "id": row["id"],
                    "name": row["name"],
                    "status": row["status"],
                    "replaces_id": row["replaces_id"],
                    "scopes": normalize_scopes(json.loads(row["scopes_json"] or "{}")),
                }

            # Deduplicate any stale pending request from the same physical machine (or same hostname+IP).
            dup_pending = None
            if machine_id:
                dup_pending = conn.execute(
                    "SELECT * FROM devices WHERE status='pending' AND machine_id=? ORDER BY updated_at DESC LIMIT 1",
                    (machine_id,),
                ).fetchone()
            if dup_pending is None:
                dup_pending = conn.execute(
                    "SELECT * FROM devices WHERE status='pending' AND LOWER(name)=LOWER(?) AND apply_ip=? ORDER BY updated_at DESC LIMIT 1",
                    (name, ip),
                ).fetchone()
            if dup_pending is not None:
                conn.execute("DELETE FROM devices WHERE id=?", (dup_pending["id"],))

            # Check whether an already approved/paused record exists for this same machine;
            # never hijack its token before admin approves — record replaces_id so approval merges cleanly.
            existing_active = self._find_existing_same_machine(
                conn, name=name, machine_id=machine_id, exclude_id=device_id, states=("approved", "paused")
            )
            replaces_id = existing_active["id"] if existing_active else ""
            if existing_active and not alias:
                alias = existing_active["alias"]
            init_scopes = (
                json.loads(existing_active["scopes_json"] or "{}") if existing_active else DEFAULT_SCOPES
            )

            pending_count = conn.execute("SELECT COUNT(*) FROM devices WHERE status='pending'").fetchone()[0]
            if pending_count >= 100:
                raise OverflowError("Too many pending device applications.")
            conn.execute(
                """INSERT INTO devices
                   (id, name, alias, note, status, apply_ip, scopes_json, token_hash, machine_id, replaces_id,
                    rev, created_at, updated_at, expires_at)
                   VALUES (?,?,?,'','pending',?,?,?,?,?,1,?,?,?)""",
                (
                    device_id,
                    name,
                    alias,
                    ip,
                    json.dumps(normalize_scopes(init_scopes), separators=(",", ":")),
                    token_hash,
                    machine_id,
                    replaces_id,
                    ts,
                    ts,
                    ts + PENDING_TTL_SECONDS,
                ),
            )
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()

        write_audit(
            self.db,
            actor_type="device",
            actor_id=device_id,
            actor_name=name,
            ip=ip,
            category="device",
            action="apply",
            target_id=device_id,
            target_name=name,
            reason=f"replaces={replaces_id}" if replaces_id else "",
            status="ok",
        )
        return {
            "id": row["id"],
            "name": row["name"],
            "status": row["status"],
            "replaces_id": row["replaces_id"],
            "scopes": normalize_scopes(json.loads(row["scopes_json"] or "{}")),
        }

    def provision_device(
        self,
        *,
        name: str,
        alias: str = "",
        note: str = "",
        scopes: dict[str, Any] | None = None,
        admin_ip: str = "",
    ) -> dict[str, Any]:
        """Admin-created device: immediately approved, returns one-time unified Bearer token."""
        name = (name or "").strip()
        if not NAME_RE.fullmatch(name):
            raise ValueError("Invalid device name.")
        alias = (alias or "").strip()[:64]
        note = (note or "").strip()[:240]
        clean_scopes = normalize_scopes(scopes, fallback=DEFAULT_SCOPES)
        if not any(clean_scopes.values()):
            raise ValueError("Select at least one permission scope.")

        raw_token = generate_device_token()
        token_hash = sha256_hex(raw_token)
        device_id = generate_device_id(token_hash)
        ts = now_ts()
        with self.db.transaction() as conn:
            conn.execute(
                """INSERT INTO devices
                   (id, name, alias, note, status, apply_ip, scopes_json, token_hash, rev, created_at, updated_at, expires_at)
                   VALUES (?,?,?,?,'approved',?,?,?,1,?,?,?)""",
                (
                    device_id,
                    name,
                    alias,
                    note,
                    admin_ip or "127.0.0.1",
                    json.dumps(clean_scopes, separators=(",", ":")),
                    token_hash,
                    ts,
                    ts,
                    ts + PENDING_TTL_SECONDS,
                ),
            )
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()

        write_audit(
            self.db,
            actor_type="admin_web",
            actor_id="admin",
            actor_name="管理员",
            ip=admin_ip,
            category="device",
            action="provision",
            target_id=device_id,
            target_name=alias or name,
            status="ok",
        )
        return {"device": _row_to_public(row), "token": raw_token}

    def check_status(self, device_id: str) -> dict[str, Any]:
        if not DEVICE_ID_RE.fullmatch(device_id):
            raise ValueError("Invalid device id.")
        ts = now_ts()
        with self.db.transaction() as conn:
            self.expire_stale_pending(conn, ts)
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
        if not row:
            return {"id": device_id, "status": "unregistered", "scopes": {k: False for k in ALL_SCOPES}}
        return {
            "id": row["id"],
            "name": row["name"],
            "status": row["status"],
            "scopes": normalize_scopes(json.loads(row["scopes_json"] or "{}")),
        }

    def list_devices(self) -> list[dict[str, Any]]:
        ts = now_ts()
        with self.live.lock, self.db.transaction() as conn:
            self.expire_stale_pending(conn, ts)
            rows = conn.execute(
                """SELECT * FROM devices
                   ORDER BY CASE status
                     WHEN 'pending' THEN 0
                     WHEN 'approved' THEN 1
                     WHEN 'paused' THEN 2
                     ELSE 3
                   END, updated_at DESC, id"""
            ).fetchall()
            # A pre-upgrade row can still contain a recent heartbeat. Only this
            # process's validated reports can establish a live Remote session.
            remotes = {r["device_id"]: {**r, "last_heartbeat": None}
                       for r in conn.execute("SELECT * FROM remote_devices")}
            remotes.update(self.live.heartbeats)
            devices = [self._public_device(r) for r in rows]
        for device in devices:
            enabled = device["status"] == "approved" and device["scopes"]["remote_control"]
            device["remote"] = public_remote(remotes.get(device["id"]), enabled)
            device["remote"]["device_id"] = device["id"]
        return devices

    def _merge_superseded_locked(self, conn: Any, keep_id: str, old_row: Any) -> dict[str, Any]:
        """Inherit useful metadata (alias/note/agents) from a superseded duplicate and delete it."""
        keep = conn.execute("SELECT * FROM devices WHERE id=?", (keep_id,)).fetchone()
        if not keep or not old_row or old_row["id"] == keep_id:
            return {}
        merged_alias = keep["alias"].strip() or old_row["alias"].strip()
        merged_note = keep["note"].strip() or old_row["note"].strip()
        try:
            a1 = json.loads(keep["agents_json"] or "[]")
            a2 = json.loads(old_row["agents_json"] or "[]")
            merged_agents = list(dict.fromkeys([*(a1 if isinstance(a1, list) else []), *(a2 if isinstance(a2, list) else [])]))[-12:]
        except ValueError:
            merged_agents = []
        conn.execute(
            """UPDATE devices
               SET alias=?, note=?, agents_json=?, replaces_id=''
               WHERE id=?""",
            (merged_alias, merged_note, json.dumps(merged_agents, ensure_ascii=False), keep_id),
        )
        new_label = f"{merged_alias or keep['name']} · {keep_id[-6:]}"
        chat_stats = migrate_owner_chats_in_conn(conn, old_row["id"], keep_id, new_label)
        # Keep the replacement's heartbeat if present. Old enrollment codes expire with the old identity.
        conn.execute("UPDATE OR IGNORE remote_devices SET device_id=? WHERE device_id=?", (keep_id, old_row["id"]))
        # Preserve identity pins for an approved replacement. A suspended Host
        # still needs a fresh grant issued to the new enrollment.
        conn.execute("UPDATE relay_devices SET hub_device_id=? WHERE hub_device_id=? AND revoked=2",
                     (keep_id, old_row["id"]))
        conn.execute("DELETE FROM devices WHERE id=?", (old_row["id"],))
        return {
            "replaced_id": old_row["id"],
            "replaced_name": old_row["alias"] or old_row["name"],
            "chats_moved": chat_stats["moved"],
            "chats_merged": chat_stats["merged"],
        }

    def delete_device(self, device_id: str, *, admin_ip: str = "") -> bool:
        if not DEVICE_ID_RE.fullmatch(device_id):
            raise ValueError("Invalid device id.")
        with self.live.lock, self.db.transaction() as conn:
            row = conn.execute("SELECT name, alias, status FROM devices WHERE id=?", (device_id,)).fetchone()
            if not row:
                return False
            if row["status"] in ("approved", "paused"):
                raise PermissionError("请先撤销该设备授权，再删除历史记录。")
            conn.execute("DELETE FROM devices WHERE id=?", (device_id,))
            self.live.forget(device_id)
        write_audit(
            self.db,
            actor_type="admin_web",
            actor_id="admin",
            actor_name="管理员",
            ip=admin_ip,
            category="device",
            action="delete_history",
            target_id=device_id,
            target_name=row["alias"] or row["name"],
            status="ok",
        )
        return True

    def toggle_remote(
        self, *, device_id: str, enabled: bool, rev: int | None = None, admin_ip: str = ""
    ) -> dict[str, Any]:
        """Change just the Remote grant without approving a pending device or resuming a paused one."""
        if not isinstance(device_id, str) or not DEVICE_ID_RE.fullmatch(device_id) or type(enabled) is not bool:
            raise ValueError("Invalid device_id or enabled flag.")
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
        if not row:
            raise LookupError("Device not found.")
        if row["status"] != "approved" or (rev is not None and (type(rev) is not int or row["rev"] != rev)):
            raise RuntimeError("conflict")
        current = self._public_device(row)
        if current["scopes"]["remote_control"] == enabled:
            return current
        # decide_device rechecks the observed revision inside its write transaction.
        return self.decide_device(device_id=device_id, rev=row["rev"], action="approve",
                                  scopes={"remote_control": enabled}, admin_ip=admin_ip)

    def decide_device(
        self,
        *,
        device_id: str,
        rev: int,
        action: str,
        scopes: dict[str, Any] | None = None,
        alias: str | None = None,
        note: str | None = None,
        admin_ip: str = "",
        replace_duplicate: bool = True,
    ) -> dict[str, Any]:
        if not DEVICE_ID_RE.fullmatch(device_id) or type(rev) is not int:
            raise ValueError("Invalid device_id or rev.")
        ts = now_ts()
        merged_info: dict[str, Any] = {}
        disconnect: list[str] = []
        with self.live.lock, self.db.transaction() as conn:
            self.expire_stale_pending(conn, ts)
            row = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
            if not row:
                raise LookupError("Device not found.")
            if row["rev"] != rev:
                raise RuntimeError("conflict")

            cur_status = row["status"]
            cur_scopes = normalize_scopes(json.loads(row["scopes_json"] or "{}"))
            new_alias = row["alias"] if alias is None else str(alias).strip()[:64]
            new_note = row["note"] if note is None else str(note).strip()[:240]
            new_scopes = cur_scopes
            new_status = cur_status

            if action == "approve":
                if cur_status not in ("pending", "approved", "paused"):
                    raise RuntimeError("conflict")
                new_scopes = normalize_scopes(scopes, fallback=cur_scopes)
                # An existing Remote-only device must be able to fetch the disabled config.
                remote_only = cur_scopes["remote_control"] and sum(cur_scopes.values()) == 1
                if not any(new_scopes.values()) and not (cur_status == "approved" and remote_only):
                    raise ValueError("At least one scope must be enabled.")
                new_status = "approved"
            elif action == "pause":
                if cur_status != "approved":
                    raise RuntimeError("conflict")
                new_status = "paused"
            elif action == "resume":
                if cur_status != "paused":
                    raise RuntimeError("conflict")
                new_status = "approved"
            elif action == "update_meta":
                if cur_status in ("denied", "expired"):
                    raise RuntimeError("conflict")
            elif action == "deny":
                if cur_status != "pending":
                    raise RuntimeError("conflict")
                new_status = "denied"
                new_scopes = {k: False for k in ALL_SCOPES}
            elif action == "revoke":
                if cur_status not in ("approved", "paused"):
                    raise RuntimeError("conflict")
                new_status = "revoked"
                new_scopes = {k: False for k in ALL_SCOPES}
            else:
                raise ValueError("Unsupported action.")

            conn.execute(
                """UPDATE devices
                   SET status=?, alias=?, note=?, scopes_json=?, updated_at=?, rev=rev+1
                   WHERE id=? AND rev=?""",
                (
                    new_status,
                    new_alias,
                    new_note,
                    json.dumps(new_scopes, separators=(",", ":")),
                    ts,
                    device_id,
                    rev,
                ),
            )
            if new_status != "approved" or not new_scopes["remote_control"]:
                self.live.heartbeats.pop(device_id, None)
                conn.execute("DELETE FROM remote_provisions WHERE device_id=? AND consumed_at IS NULL", (device_id,))
                if self.relay_store and cur_status == "approved" and cur_scopes["remote_control"]:
                    disconnect.extend(self.relay_store.suspend_hub_hosts(conn, device_id))
            # When approving a pending device that supersedes an older entry of the same computer, merge automatically.
            if action == "approve" and cur_status == "pending" and replace_duplicate:
                old_row = None
                if row["replaces_id"]:
                    old_row = conn.execute("SELECT * FROM devices WHERE id=?", (row["replaces_id"],)).fetchone()
                if old_row is None:
                    old_row = self._find_existing_same_machine(
                        conn,
                        name=row["name"],
                        machine_id=row["machine_id"],
                        exclude_id=device_id,
                        states=("approved", "paused"),
                    )
                if old_row is not None:
                    if self.relay_store:
                        disconnect.extend(self.relay_store.suspend_hub_hosts(conn, old_row["id"]))
                    merged_info = self._merge_superseded_locked(conn, device_id, old_row)
                    self.live.forget(old_row["id"])
            updated = conn.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()

        if self.relay_store:
            for host in disconnect:
                self.relay_store.on_invalidate(host)
        reason_str = f"status={new_status}"
        for grant in ("memory", "memory_write"):
            if cur_scopes[grant] != new_scopes[grant]:
                reason_str += f"; {grant}={new_scopes[grant]}"
        if cur_scopes["remote_control"] != new_scopes["remote_control"]:
            reason_str += f"; remote_control={new_scopes['remote_control']}"
        if merged_info.get("replaced_id"):
            reason_str += f"; merged_replaced={merged_info['replaced_id']}"
        write_audit(
            self.db,
            actor_type="admin_web",
            actor_id="admin",
            actor_name="管理员",
            ip=admin_ip,
            category="device",
            action=action,
            target_id=device_id,
            target_name=updated["alias"] or updated["name"],
            reason=reason_str,
            status="ok",
        )
        return self._public_device(updated)

    def authenticate_bearer(self, auth_header: str) -> tuple[dict[str, Any] | None, int, str]:
        if not auth_header or not auth_header.startswith("Bearer "):
            return None, 401, "missing bearer token"
        raw = auth_header[7:].strip()
        if not 12 <= len(raw) <= 256:
            return None, 401, "invalid token format"
        token_hash = sha256_hex(raw)
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM devices WHERE token_hash=?", (token_hash,)).fetchone()
        if not row:
            return None, 401, "unknown device token"
        device = self._public_device(row)
        if device["status"] == "paused":
            return device, 403, "device is paused by administrator"
        if device["status"] != "approved":
            return None, 401, f"device status is {device['status']}"
        return device, 200, "ok"

    def record_activity(self, device_id: str, ip: str, tool: str = "", agent: str = "") -> None:
        clean_agent = (agent or "").strip()[:48]
        clean_tool = (tool or "").strip()[:64]
        try:
            with self.live.lock:
                ts = now_ts()
                pending = self.live.activity.get(device_id, {})
                # The API already authenticated this call against the database.
                # A repeated poll needs no additional activity query.
                if (clean_tool in REMOTE_POLLS and pending.get("last_ip") == ip
                        and (not clean_agent or pending.get("last_agent") == clean_agent)):
                    pending.update(last_seen=ts, last_tool=clean_tool, request_count=pending["request_count"] + 1)
                    return
                self._record_activity_locked(device_id, ip, clean_tool, clean_agent, ts, pending)
        except Exception:
            # Activity tracking must never block MCP calls.
            pass

    def _record_activity_locked(self, device_id: str, ip: str, clean_tool: str, clean_agent: str,
                                ts: int, pending: dict) -> None:
        with self.db.transaction(timeout=2.0) as conn:
            row = conn.execute(
                "SELECT agents_json,last_ip,last_agent,request_count FROM devices WHERE id=?", (device_id,)
            ).fetchone()
            if not row:
                return
            try:
                agents = json.loads(row["agents_json"] or "[]")
                if not isinstance(agents, list):
                    agents = []
            except ValueError:
                agents = []
            new_agent = clean_agent and clean_agent not in agents
            if new_agent:
                agents = (agents + [clean_agent])[-12:]
            count = pending.get("request_count", row["request_count"]) + 1
            last_agent = clean_agent or pending.get("last_agent") or row["last_agent"]
            if clean_tool in REMOTE_POLLS and row["last_ip"] == ip and not new_agent:
                self.live.activity[device_id] = dict(last_seen=ts, last_ip=ip, last_tool=clean_tool,
                                                     last_agent=last_agent, request_count=count)
                return
            conn.execute(
                """UPDATE devices
                   SET last_ip=?, last_seen=?, last_tool=COALESCE(NULLIF(?,''), last_tool),
                       last_agent=COALESCE(NULLIF(?,''), last_agent),
                       agents_json=?, request_count=?
                   WHERE id=?""",
                (ip, ts, clean_tool or pending.get("last_tool", ""), last_agent,
                 json.dumps(agents, ensure_ascii=False), count, device_id),
            )
        self.live.activity.pop(device_id, None)

    def flush_activity(self) -> None:
        """Checkpoint pending counters on graceful shutdown, without a periodic writer."""
        with self.live.lock:
            if not self.live.activity:
                return
            with self.db.transaction() as conn:
                conn.executemany(
                    """UPDATE devices SET last_seen=:last_seen, last_tool=:last_tool,
                       last_agent=:last_agent, request_count=:request_count WHERE id=:id""",
                    ({"id": ident, **stats} for ident, stats in self.live.activity.items()),
                )
            self.live.activity.clear()
