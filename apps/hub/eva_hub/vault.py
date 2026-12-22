"""Server-side Shared Encrypted Password Vault.

Design invariants:
1. All secret payloads are stored strictly on the server, encrypted per-record
   with AES-256-GCM + AAD(entry_id, version). No client-side vault file exists.
2. MCP never exposes a bulk secret export. Every read requires a live approved device
   with `vault_read`, a non-empty reason, per-entry `access_policy == 'device_read'`,
   sliding-window rate limiting, and writes an immutable audit log.
3. Non-admin MCP clients cannot downgrade a `proxy_only` entry to `device_read`.
4. Every update snapshots the prior encrypted version into `vault_versions` for 1-click rollback.
"""
from __future__ import annotations

import json
import secrets
import threading
import time
from collections import deque
from typing import Any

from .crypto import VaultCipher
from .db import Database
from .devices import now_ts, write_audit


VALID_POLICIES = ("device_read", "proxy_only", "catalog_only")
VALID_STATES = ("active", "unverified", "historical")
DEFAULT_CATEGORIES = (
    "服务器与 SSH",
    "API 密钥",
    "代码与 Git",
    "订阅与代理",
    "Web 与应用账号",
    "数据库",
    "内部运行密钥",
    "其他",
)

SECURITY_NOTICE = (
    "凭据仅从服务器实时下发。请仅在当前进程/内存中使用，禁止写入本机文件、代码库、共享笔记或对话正文。"
)


def _clean_aliases(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        raw = [p.strip() for p in raw.replace("，", ",").split(",")]
    if not isinstance(raw, list):
        raise ValueError("aliases must be a list of strings.")
    out: list[str] = []
    for item in raw[:30]:
        s = str(item).strip()[:64]
        if s and s not in out:
            out.append(s)
    return out


def _meta_from_row(row: Any) -> dict[str, Any]:
    try:
        aliases = json.loads(row["aliases_json"] or "[]")
    except ValueError:
        aliases = []
    return {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "project": row["project"],
        "aliases": aliases,
        "username": row["username"],
        "target": row["target"],
        "access_policy": row["access_policy"],
        "verified_state": row["verified_state"],
        "notes_public": row["notes_public"],
        "has_secret": bool(row["has_secret"]),
        "version": row["version"],
        "archived": bool(row["archived"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "updated_by": row["updated_by"],
    }


class VaultManager:
    def __init__(self, db: Database, cipher: VaultCipher, read_limit_per_min: int = 10) -> None:
        self.db = db
        self.cipher = cipher
        self.read_limit_per_min = max(1, int(read_limit_per_min))
        self._rate_lock = threading.Lock()
        self._read_windows: dict[str, deque[float]] = {}

    def _allow_read(self, actor_id: str) -> bool:
        now = time.monotonic()
        with self._rate_lock:
            q = self._read_windows.setdefault(actor_id, deque())
            while q and now - q[0] > 60.0:
                q.popleft()
            if len(q) >= self.read_limit_per_min:
                return False
            q.append(now)
            return True

    def stats(self) -> dict[str, Any]:
        with self.db.connect() as conn:
            row = conn.execute(
                """SELECT COUNT(*) AS total,
                          SUM(CASE WHEN archived=0 THEN 1 ELSE 0 END) AS active_entries,
                          SUM(CASE WHEN archived=0 AND has_secret=1 THEN 1 ELSE 0 END) AS with_secret,
                          SUM(CASE WHEN archived=0 AND access_policy='device_read' THEN 1 ELSE 0 END) AS device_read,
                          SUM(CASE WHEN archived=0 AND access_policy='proxy_only' THEN 1 ELSE 0 END) AS proxy_only,
                          SUM(CASE WHEN archived=0 AND access_policy='catalog_only' THEN 1 ELSE 0 END) AS catalog_only,
                          MAX(updated_at) AS latest_update
                   FROM vault_entries"""
            ).fetchone()
            cats = [
                {"category": r[0], "count": r[1]}
                for r in conn.execute(
                    "SELECT category, COUNT(*) FROM vault_entries WHERE archived=0 GROUP BY category ORDER BY COUNT(*) DESC, category"
                )
            ]
        return {
            "total": row["total"] or 0,
            "active_entries": row["active_entries"] or 0,
            "with_secret": row["with_secret"] or 0,
            "policies": {
                "device_read": row["device_read"] or 0,
                "proxy_only": row["proxy_only"] or 0,
                "catalog_only": row["catalog_only"] or 0,
            },
            "latest_update": row["latest_update"],
            "categories": cats,
            "read_limit_per_min": self.read_limit_per_min,
            "storage": "server-side AES-256-GCM encrypted vault (no client local copies)",
        }

    def search_entries(
        self,
        *,
        query: str = "",
        category: str = "",
        project: str = "",
        policy: str = "",
        verified_state: str = "",
        include_archived: bool = False,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit), 100))
        offset = max(0, int(offset))
        query = (query or "").strip()[:120]
        clauses: list[str] = []
        params: list[Any] = []
        if not include_archived:
            clauses.append("archived = 0")
        if category:
            clauses.append("category = ?")
            params.append(category)
        if project:
            clauses.append("project = ?")
            params.append(project)
        if policy in VALID_POLICIES:
            clauses.append("access_policy = ?")
            params.append(policy)
        if verified_state in VALID_STATES:
            clauses.append("verified_state = ?")
            params.append(verified_state)

        with self.db.connect() as conn:
            where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
            rows = conn.execute(
                "SELECT * FROM vault_entries" + where + " ORDER BY updated_at DESC, name COLLATE NOCASE",
                params,
            ).fetchall()

        terms = [t.casefold() for t in query.split()[:10] if t.strip()]
        items = [_meta_from_row(r) for r in rows]
        if terms:
            scored: list[tuple[int, dict[str, Any]]] = []
            for item in items:
                haystack = " ".join(
                    [
                        item["name"],
                        " ".join(item["aliases"]),
                        item["category"],
                        item["project"],
                        item["username"],
                        item["target"],
                        item["notes_public"],
                        item["id"],
                    ]
                ).casefold()
                if all(t in haystack for t in terms):
                    # Rank exact name / alias prefix matches higher.
                    score = 0
                    name_low = item["name"].casefold()
                    alias_lows = [a.casefold() for a in item["aliases"]]
                    for t in terms:
                        if name_low == t or t in alias_lows:
                            score += 10
                        elif name_low.startswith(t) or any(a.startswith(t) for a in alias_lows):
                            score += 5
                        elif t in name_low:
                            score += 3
                        else:
                            score += 1
                    scored.append((score, item))
            scored.sort(key=lambda pair: (-pair[0], -pair[1]["updated_at"]))
            items = [pair[1] for pair in scored]

        total = len(items)
        page = items[offset : offset + limit]
        return {
            "total": total,
            "items": page,
            "next_offset": (offset + limit) if (offset + limit) < total else None,
        }

    def get_entry_detail(self, entry_id: str) -> dict[str, Any]:
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
            if not row:
                raise LookupError("Vault entry not found.")
            versions = [
                {
                    "version": v["version"],
                    "changed_at": v["changed_at"],
                    "changed_by": v["changed_by"],
                    "change_reason": v["change_reason"],
                    "has_secret": v["secret_ciphertext"] is not None,
                }
                for v in conn.execute(
                    "SELECT version, changed_at, changed_by, change_reason, secret_ciphertext FROM vault_versions WHERE entry_id=? ORDER BY version DESC LIMIT 20",
                    (entry_id,),
                )
            ]
            audits = [
                dict(a)
                for a in conn.execute(
                    "SELECT at, actor_type, actor_name, ip, agent, action, reason, status FROM audit_events WHERE category='vault' AND target_id=? ORDER BY at DESC, id DESC LIMIT 30",
                    (entry_id,),
                )
            ]
        detail = _meta_from_row(row)
        detail["versions"] = versions
        detail["recent_audit"] = audits
        return detail

    def read_secret(
        self,
        entry_id: str,
        *,
        actor_type: str,
        actor_id: str,
        actor_name: str,
        ip: str = "",
        agent: str = "",
        reason: str = "",
    ) -> dict[str, Any]:
        is_admin = actor_type == "admin_web"
        clean_reason = (reason or "").strip()[:300]
        if not is_admin and not clean_reason:
            raise ValueError("A non-empty reason is required for audited secret access.")

        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
        if not row:
            raise LookupError("Vault entry not found.")

        meta = _meta_from_row(row)
        if not is_admin:
            if row["archived"]:
                write_audit(
                    self.db,
                    actor_type=actor_type,
                    actor_id=actor_id,
                    actor_name=actor_name,
                    ip=ip,
                    agent=agent,
                    category="vault",
                    action="read_secret",
                    target_id=entry_id,
                    target_name=meta["name"],
                    reason=clean_reason,
                    status="denied",
                )
                raise PermissionError("Archived vault entries cannot be read by devices.")
            if row["access_policy"] != "device_read":
                write_audit(
                    self.db,
                    actor_type=actor_type,
                    actor_id=actor_id,
                    actor_name=actor_name,
                    ip=ip,
                    agent=agent,
                    category="vault",
                    action="read_secret",
                    target_id=entry_id,
                    target_name=meta["name"],
                    reason=f"{clean_reason} [policy={row['access_policy']}]",
                    status="denied",
                )
                raise PermissionError(
                    f"Entry '{meta['name']}' has policy '{row['access_policy']}' and does not allow direct device read."
                )
            if not self._allow_read(actor_id):
                write_audit(
                    self.db,
                    actor_type=actor_type,
                    actor_id=actor_id,
                    actor_name=actor_name,
                    ip=ip,
                    agent=agent,
                    category="vault",
                    action="read_secret",
                    target_id=entry_id,
                    target_name=meta["name"],
                    reason=clean_reason,
                    status="rate_limited",
                )
                raise OverflowError(
                    f"Vault read rate limit exceeded ({self.read_limit_per_min}/min). Slow down or check audit log."
                )

        if not row["has_secret"] or row["secret_ciphertext"] is None or row["secret_nonce"] is None:
            secret_payload: dict[str, Any] = {}
        else:
            secret_payload = self.cipher.decrypt_secret(
                row["id"], row["version"], row["secret_ciphertext"], row["secret_nonce"]
            )

        write_audit(
            self.db,
            actor_type=actor_type,
            actor_id=actor_id,
            actor_name=actor_name,
            ip=ip,
            agent=agent,
            category="vault",
            action="web_reveal" if is_admin else "read_secret",
            target_id=entry_id,
            target_name=meta["name"],
            reason=clean_reason or ("管理后台查看" if is_admin else ""),
            status="ok",
        )
        return {
            "entry": meta,
            "secret": secret_payload,
            "security_notice": SECURITY_NOTICE,
        }

    def upsert_entry(
        self,
        data: dict[str, Any],
        *,
        actor_type: str,
        actor_id: str,
        actor_name: str,
        ip: str = "",
        agent: str = "",
        is_admin: bool = False,
    ) -> dict[str, Any]:
        entry_id = str(data.get("id") or "").strip()
        name = str(data.get("name") or "").strip()[:140]
        if not name:
            raise ValueError("Entry name is required.")
        category = str(data.get("category") or "其他").strip()[:64] or "其他"
        project = str(data.get("project") or "").strip()[:120]
        aliases = _clean_aliases(data.get("aliases"))
        username = str(data.get("username") or "").strip()[:140]
        target = str(data.get("target") or "").strip()[:240]
        notes_public = str(data.get("notes_public") or "").strip()[:1000]
        verified_state = str(data.get("verified_state") or "active").strip()
        if verified_state not in VALID_STATES:
            raise ValueError(f"verified_state must be one of {VALID_STATES}.")
        policy = str(data.get("access_policy") or "device_read").strip()
        if policy not in VALID_POLICIES:
            raise ValueError(f"access_policy must be one of {VALID_POLICIES}.")
        change_reason = str(data.get("reason") or "").strip()[:300]

        secret_supplied = "secret" in data and data["secret"] is not None
        secret_obj: dict[str, Any] | None = None
        if secret_supplied:
            if not isinstance(data["secret"], dict):
                raise ValueError("secret must be an object (e.g. {password, token, extra_fields, private_note}).")
            secret_obj = {}
            for k in ("password", "token", "totp_secret", "private_note"):
                if k in data["secret"] and data["secret"][k] is not None:
                    secret_obj[k] = str(data["secret"][k])[:16000]
            if "extra_fields" in data["secret"] and isinstance(data["secret"]["extra_fields"], dict):
                secret_obj["extra_fields"] = {
                    str(ek)[:80]: str(ev)[:4000] for ek, ev in list(data["secret"]["extra_fields"].items())[:30]
                }

        ts = now_ts()
        with self.db.transaction() as conn:
            existing = (
                conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone() if entry_id else None
            )
            if existing:
                expected_version = data.get("expected_version")
                if expected_version is not None and int(expected_version) != existing["version"]:
                    raise RuntimeError("version_conflict")
                # Security invariant: devices cannot modify proxy_only entries or change policy to device_read.
                if not is_admin:
                    if existing["access_policy"] == "proxy_only":
                        raise PermissionError("Only administrator can modify proxy_only entries.")
                    if policy == "device_read" and existing["access_policy"] != "device_read":
                        raise PermissionError("Only administrator can upgrade access_policy to device_read.")
                new_version = existing["version"] + 1
                # Snapshot old version before mutating.
                conn.execute(
                    """INSERT INTO vault_versions
                       (entry_id, version, secret_ciphertext, secret_nonce, meta_snapshot, changed_at, changed_by, change_reason)
                       VALUES (?,?,?,?,?,?,?,?)""",
                    (
                        existing["id"],
                        existing["version"],
                        existing["secret_ciphertext"],
                        existing["secret_nonce"],
                        json.dumps(_meta_from_row(existing), ensure_ascii=False),
                        ts,
                        actor_name,
                        change_reason,
                    ),
                )
                if secret_supplied:
                    has_secret = int(bool(secret_obj))
                    if has_secret:
                        ct, nonce = self.cipher.encrypt_secret(existing["id"], new_version, secret_obj or {})
                    else:
                        ct = nonce = None
                else:
                    # Re-encrypt existing secret under the new version's AAD if present.
                    has_secret = existing["has_secret"]
                    if has_secret and existing["secret_ciphertext"] is not None:
                        plain = self.cipher.decrypt_secret(
                            existing["id"], existing["version"], existing["secret_ciphertext"], existing["secret_nonce"]
                        )
                        ct, nonce = self.cipher.encrypt_secret(existing["id"], new_version, plain)
                    else:
                        ct = nonce = None

                archived = int(bool(data.get("archived", existing["archived"])))
                conn.execute(
                    """UPDATE vault_entries
                       SET name=?, category=?, project=?, aliases_json=?, username=?, target=?,
                           access_policy=?, verified_state=?, notes_public=?,
                           has_secret=?, secret_ciphertext=?, secret_nonce=?,
                           version=?, archived=?, updated_at=?, updated_by=?
                       WHERE id=?""",
                    (
                        name,
                        category,
                        project,
                        json.dumps(aliases, ensure_ascii=False),
                        username,
                        target,
                        policy,
                        verified_state,
                        notes_public,
                        has_secret,
                        ct,
                        nonce,
                        new_version,
                        archived,
                        ts,
                        actor_name,
                        existing["id"],
                    ),
                )
                action_name = "update"
                target_id = existing["id"]
            else:
                target_id = entry_id if (entry_id and len(entry_id) <= 48) else "v_" + secrets.token_hex(8)
                has_secret = int(bool(secret_obj))
                ct, nonce = (
                    self.cipher.encrypt_secret(target_id, 1, secret_obj or {}) if has_secret else (None, None)
                )
                conn.execute(
                    """INSERT INTO vault_entries
                       (id, name, category, project, aliases_json, username, target,
                        access_policy, verified_state, notes_public,
                        has_secret, secret_ciphertext, secret_nonce, version, archived,
                        created_at, updated_at, updated_by)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,?,?,?)""",
                    (
                        target_id,
                        name,
                        category,
                        project,
                        json.dumps(aliases, ensure_ascii=False),
                        username,
                        target,
                        policy,
                        verified_state,
                        notes_public,
                        has_secret,
                        ct,
                        nonce,
                        ts,
                        ts,
                        actor_name,
                    ),
                )
                action_name = "create"
            row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (target_id,)).fetchone()

        write_audit(
            self.db,
            actor_type=actor_type,
            actor_id=actor_id,
            actor_name=actor_name,
            ip=ip,
            agent=agent,
            category="vault",
            action=action_name,
            target_id=target_id,
            target_name=name,
            reason=change_reason,
            status="ok",
        )
        return _meta_from_row(row)

    def rollback_version(self, entry_id: str, target_version: int, *, actor_name: str, ip: str = "") -> dict[str, Any]:
        ts = now_ts()
        with self.db.transaction() as conn:
            cur = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
            if not cur:
                raise LookupError("Vault entry not found.")
            ver = conn.execute(
                "SELECT * FROM vault_versions WHERE entry_id=? AND version=?",
                (entry_id, int(target_version)),
            ).fetchone()
            if not ver:
                raise LookupError("Target version not found.")

            new_version = cur["version"] + 1
            conn.execute(
                """INSERT INTO vault_versions
                   (entry_id, version, secret_ciphertext, secret_nonce, meta_snapshot, changed_at, changed_by, change_reason)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (
                    cur["id"],
                    cur["version"],
                    cur["secret_ciphertext"],
                    cur["secret_nonce"],
                    json.dumps(_meta_from_row(cur), ensure_ascii=False),
                    ts,
                    actor_name,
                    f"rollback_to_v{target_version}",
                ),
            )
            if ver["secret_ciphertext"] is not None and ver["secret_nonce"] is not None:
                plain = self.cipher.decrypt_secret(
                    entry_id, ver["version"], ver["secret_ciphertext"], ver["secret_nonce"]
                )
                ct, nonce = self.cipher.encrypt_secret(entry_id, new_version, plain)
                has_secret = 1
            else:
                ct = nonce = None
                has_secret = 0

            conn.execute(
                """UPDATE vault_entries
                   SET has_secret=?, secret_ciphertext=?, secret_nonce=?, version=?, updated_at=?, updated_by=?
                   WHERE id=?""",
                (has_secret, ct, nonce, new_version, ts, actor_name, entry_id),
            )
            row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()

        write_audit(
            self.db,
            actor_type="admin_web",
            actor_id="admin",
            actor_name=actor_name,
            ip=ip,
            category="vault",
            action="rollback",
            target_id=entry_id,
            target_name=row["name"],
            reason=f"restored v{target_version} -> v{new_version}",
            status="ok",
        )
        return _meta_from_row(row)

    def delete_entry(self, entry_id: str, *, actor_name: str, ip: str = "") -> bool:
        with self.db.transaction() as conn:
            row = conn.execute("SELECT name FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
            if not row:
                return False
            conn.execute("DELETE FROM vault_entries WHERE id=?", (entry_id,))
        write_audit(
            self.db,
            actor_type="admin_web",
            actor_id="admin",
            actor_name=actor_name,
            ip=ip,
            category="vault",
            action="delete",
            target_id=entry_id,
            target_name=row["name"],
            status="ok",
        )
        return True

    def import_catalog_rows(self, rows: list[dict[str, Any]], *, actor_name: str = "import", ip: str = "") -> dict[str, Any]:
        """Idempotently import existing catalog.json entries (78 legacy entries) into EVA Hub vault."""
        created = 0
        updated = 0
        skipped = 0
        with self.db.connect() as conn:
            existing_map = {
                (r["name"], r["username"]): r["id"]
                for r in conn.execute("SELECT id, name, username FROM vault_entries")
            }

        for row in rows:
            if not isinstance(row, dict):
                skipped += 1
                continue
            name = str(row.get("name") or "").strip()
            if not name:
                skipped += 1
                continue
            username = str(row.get("account") or row.get("username") or "").strip()
            key = (name, username)
            state_str = str(row.get("state") or "")
            if "历史" in state_str:
                verified = "historical"
                policy = "catalog_only"
            elif "未" in state_str:
                verified = "unverified"
                policy = "device_read"
            else:
                verified = "active"
                policy = "device_read"
            # Legacy catalogs may tag restricted entries with an action. Preserve
            # the no-device-read restriction without retaining an executable action.
            if row.get("action"):
                policy = "proxy_only"

            payload: dict[str, Any] = {
                "name": name,
                "category": row.get("category") or "其他",
                "project": row.get("project") or "",
                "aliases": row.get("aliases") or [],
                "username": username,
                "target": row.get("target") or row.get("url") or "",
                "access_policy": row.get("access_policy") or policy,
                "verified_state": verified,
                "notes_public": row.get("notes_public") or state_str,
                "reason": "legacy catalog import",
            }
            if "secret" in row and isinstance(row["secret"], dict):
                payload["secret"] = row["secret"]

            if key in existing_map:
                payload["id"] = existing_map[key]
                self.upsert_entry(
                    payload,
                    actor_type="admin_web",
                    actor_id="admin",
                    actor_name=actor_name,
                    ip=ip,
                    is_admin=True,
                )
                updated += 1
            else:
                res = self.upsert_entry(
                    payload,
                    actor_type="admin_web",
                    actor_id="admin",
                    actor_name=actor_name,
                    ip=ip,
                    is_admin=True,
                )
                existing_map[key] = res["id"]
                created += 1
        return {"created": created, "updated": updated, "skipped": skipped}
