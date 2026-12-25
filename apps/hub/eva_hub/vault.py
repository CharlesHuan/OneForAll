"""Server-side Shared Encrypted Password Vault.

Design invariants:
1. All secret payloads are stored strictly on the server, encrypted per-record
   with AES-256-GCM + AAD(entry_id, version). No client-side vault file exists.
2. MCP never exposes a bulk secret export. Every read requires a live approved device
   with `vault_read`, a non-empty reason, direct access or a one-time scoped read,
   sliding-window rate limiting, and writes an immutable audit log.
3. Non-admin MCP clients cannot downgrade a `proxy_only` entry to `device_read`.
4. Every update snapshots the prior encrypted version into `vault_versions` for 1-click rollback.
5. A change that fills in secret fields never opens the stored ones it leaves out to more devices.
   Scoped entries do not take them along to another project or target either.
"""
from __future__ import annotations

import json
import secrets
from typing import Any

from . import vault_access
from .crypto import VaultCipher
from .db import Database
from .devices import now_ts, write_audit
from .rate_limit import RateLimiter


VALID_POLICIES = ("device_read", "proxy_only", "catalog_only", "scoped")
# From open to hidden. A rollback keeps the stricter of the stored and the current policy.
_STRICTNESS = ("device_read", "catalog_only", "proxy_only", "scoped")
VALID_STATES = ("active", "unverified", "historical")
_SECRET_FIELDS = ("password", "token", "totp_secret", "private_note")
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


def _readers(policy: str) -> int:
    """How far a policy lets devices read a secret: not at all, with a grant, or always."""
    return {"scoped": 1, "device_read": 2}.get(policy, 0)


def _checked_secret(name: str, given: dict[str, Any]) -> dict[str, Any]:
    """Take a secret as a whole or refuse it. Nobody would notice that a part is missing."""

    def whole(label: str, value: Any, limit: int) -> str:
        text = str(value)
        if len(text) > limit:
            raise ValueError(f"「{name}」的 {label} 有 {len(text)} 个字符，最多可以保存 {limit} 个。")
        return text

    given = {k: v for k, v in given.items() if v is not None}
    extra = given.pop("extra_fields", {})
    if not isinstance(extra, dict):
        raise ValueError(f'「{name}」的 extra_fields 需要写成对象，例如 {{"名称": "内容"}}。')
    for key, value in given.items():
        if key not in _SECRET_FIELDS:
            raise ValueError(f"「{name}」的 secret 不支持 {str(key)[:80]}，请写到 extra_fields 里。")
        if isinstance(value, (bool, list, dict)):
            raise ValueError(f"「{name}」的 {key} 需要写成文字。")
    secret: dict[str, Any] = {k: whole(k, given[k], 16000) for k in _SECRET_FIELDS if k in given}
    extra = {
        whole(f"extra_fields 名称「{str(k)[:20]}…」", k, 80): whole(f"extra_fields.{k}", v, 4000)
        for k, v in extra.items() if v is not None
    }
    count = sum(v != "" for v in extra.values())
    if count > 30:
        raise ValueError(f"「{name}」的 extra_fields 有 {count} 项，最多可以保存 30 项。")
    return {**secret, "extra_fields": extra} if extra else secret


def _merge_secret(stored: dict[str, Any], supplied: dict[str, Any]) -> dict[str, Any]:
    """Change only the supplied secret fields. An empty string removes a field."""
    merged = {**stored, **supplied}
    if "extra_fields" in supplied:
        extra = {**(stored.get("extra_fields") or {}), **supplied["extra_fields"]}
        merged["extra_fields"] = {k: v for k, v in extra.items() if v != ""}
        if len(merged["extra_fields"]) > 30:
            raise ValueError("extra_fields supports at most 30 entries.")
    return {k: v for k, v in merged.items() if v not in ("", {})}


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
        self._reads = RateLimiter()

    def _allow_read(self, actor_id: str) -> bool:
        return not self._reads.exceeded((actor_id, "vault_read"), self.read_limit_per_min, 60.0)

    def stats(self, *, device_id: str | None = None) -> dict[str, Any]:
        source, params = vault_access.catalog(device_id)
        with self.db.connect() as conn:
            row = conn.execute(
                """SELECT COUNT(*) AS total,
                          SUM(CASE WHEN archived=0 THEN 1 ELSE 0 END) AS active_entries,
                          SUM(CASE WHEN archived=0 AND has_secret=1 THEN 1 ELSE 0 END) AS with_secret,
                          SUM(CASE WHEN archived=0 AND access_policy='device_read' THEN 1 ELSE 0 END) AS device_read,
                          SUM(CASE WHEN archived=0 AND access_policy='proxy_only' THEN 1 ELSE 0 END) AS proxy_only,
                          SUM(CASE WHEN archived=0 AND access_policy='catalog_only' THEN 1 ELSE 0 END) AS catalog_only,
                          SUM(CASE WHEN archived=0 AND access_policy='scoped' THEN 1 ELSE 0 END) AS scoped,
                          MAX(updated_at) AS latest_update
                   FROM """ + source, params
            ).fetchone()
            cats = [
                {"category": r[0], "count": r[1]}
                for r in conn.execute(
                    "SELECT category, COUNT(*) FROM " + source +
                    " WHERE archived=0 GROUP BY category ORDER BY COUNT(*) DESC, category", params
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
                "scoped": row["scoped"] or 0,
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
        device_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        # The console reads its list from the start, however long it has become. Devices get pages.
        limit = max(1, int(limit))
        if device_id is not None:
            limit = min(limit, 100)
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

        source, auth_params = vault_access.catalog(device_id)
        with self.db.connect() as conn:
            where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
            rows = conn.execute(
                "SELECT * FROM " + source + where + " ORDER BY updated_at DESC, name COLLATE NOCASE",
                (*auth_params, *params),
            ).fetchall()

        terms = [t.casefold() for t in query.split()[:10] if t.strip()]
        items = []
        for row in rows:
            item = _meta_from_row(row)
            if device_id is not None and row["access_policy"] == "scoped":
                # Exclude account names, notes and aliases before matching any search terms.
                item = {k: item[k] for k in ("id", "name", "project", "category", "target", "access_policy", "updated_at")}
                item.update(permission=row["permission"], expires_at=row["grant_until"])
                if row["permission"] == "use":
                    item["operation"] = vault_access.ACTION
            items.append(item)
        if terms:
            scored: list[tuple[int, dict[str, Any]]] = []
            for item in items:
                haystack = " ".join(
                    [
                        item["name"],
                        " ".join(item.get("aliases", [])),
                        item["category"],
                        item["project"],
                        item.get("username", ""),
                        item["target"],
                        item.get("notes_public", ""),
                        item["id"],
                    ]
                ).casefold()
                if all(t in haystack for t in terms):
                    # Rank exact name / alias prefix matches higher.
                    score = 0
                    name_low = item["name"].casefold()
                    alias_lows = [a.casefold() for a in item.get("aliases", [])]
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
        if row["access_policy"] == "scoped":
            with self.db.connect() as conn:
                detail["grants"] = [dict(g) for g in conn.execute(
                    """SELECT g.device_id, g.permission, g.expires_at, COALESCE(NULLIF(d.alias,''),d.name) AS name
                       FROM vault_grants g JOIN devices d ON g.device_id=d.id
                       WHERE entry_id=? AND entry_version=? AND g.expires_at>? AND d.status='approved' AND device_rev=d.rev
                       ORDER BY g.expires_at""", (entry_id, row["version"], now_ts()))]
            detail["supports_action"] = vault_access.supports_action(row["project"], row["target"])
        detail["versions"] = versions
        detail["recent_audit"] = audits
        return detail

    def grant(self, entry_id: str, data: dict, ip: str) -> dict:
        with self.db.transaction() as conn:
            expires = vault_access.set_grant(conn, entry_id, data)
        write_audit(self.db, actor_type="admin_web", actor_id="admin", actor_name="管理员", ip=ip,
                    category="vault", action="grant_" + data["permission"], target_id=entry_id,
                    reason=f"device={data['device_id']} expires={expires}")
        return {"ok": True, "expires_at": expires}

    def verify_restored_ciphertexts(self, ip: str) -> dict:
        """Post-restore, verify current and historical envelopes without returning decrypted fields."""
        checked = 0
        try:
            with self.db.connect() as conn:
                for row in conn.execute("""
                    SELECT id, version, secret_ciphertext, secret_nonce FROM vault_entries
                    WHERE has_secret=1 OR secret_ciphertext IS NOT NULL OR secret_nonce IS NOT NULL UNION ALL
                    SELECT entry_id, version, secret_ciphertext, secret_nonce FROM vault_versions
                    WHERE secret_ciphertext IS NOT NULL OR secret_nonce IS NOT NULL
                    OR json_extract(meta_snapshot,'$.has_secret')=1"""):
                    self.cipher.decrypt_secret(*row)
                    checked += 1
        except Exception:
            write_audit(self.db, actor_type="admin_web", actor_id="admin", actor_name="管理员", ip=ip,
                        category="vault", action="verify_restore", status="error")
            raise ValueError("密文校验失败，请检查恢复的数据库与主密钥是否匹配。") from None
        write_audit(self.db, actor_type="admin_web", actor_id="admin", actor_name="管理员", ip=ip,
                    category="vault", action="verify_restore", reason=f"checked={checked}")
        return {"ok": True, "checked": checked}

    def use(self, data: dict, *, actor_id: str, actor_name: str, ip: str = "", agent: str = "") -> dict:
        try:
            request = vault_access.UseRequest.model_validate(data)
        except ValueError:
            raise ValueError("仅支持指定项目和目标的 GitHub Actions 状态查询。") from None
        return self._scoped(request.id, actor_id, actor_name, ip, agent,
                            request.project, request.target, "use", request.reason)

    def _scoped(self, entry_id, actor_id, actor_name, ip, agent, project, target, permission, reason):
        if not isinstance(entry_id, str) or not isinstance(reason, str) or not reason.strip():
            raise ValueError("需要条目编号和用途。")
        # The audit records the exact operation rather than user-provided text or remote responses.
        audit = dict(actor_type="device", actor_id=actor_id, actor_name=actor_name, ip=ip, agent=agent,
                     category="vault", action="scoped_" + permission, target_id=entry_id,
                     reason=vault_access.ACTION if permission == "use" else "one_time_read")
        if not self._allow_read(actor_id):
            write_audit(self.db, **audit, status="rate_limited")
            raise OverflowError("访问过于频繁。")
        try:
            with self.db.transaction() as conn:
                row = vault_access.authorized_entry(conn, device_id=actor_id, entry_id=entry_id, project=project,
                                                    target=target, permission=permission)
                secret = self.cipher.decrypt_secret(row["id"], row["version"], row["secret_ciphertext"], row["secret_nonce"])
            if permission == "use":
                result = vault_access.github_status(project, target, secret)
            else:
                result = {"entry": _meta_from_row(row), "secret": secret, "security_notice": SECURITY_NOTICE}
        except PermissionError:
            write_audit(self.db, **audit, status="denied")
            raise PermissionError("未获对应设备、项目、地址和操作的有效授权。") from None
        except Exception:
            write_audit(self.db, **audit, status="error")
            raise ValueError("受控操作失败，请管理员核对凭据、仓库权限及网络。") from None
        write_audit(self.db, **audit, status="ok")
        return result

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
        project: str = "",
        target: str = "",
    ) -> dict[str, Any]:
        is_admin = actor_type == "admin_web"
        if not isinstance(entry_id, str) or not isinstance(reason, str):
            raise ValueError("需要条目编号和用途。")
        clean_reason = (reason or "").strip()[:300]
        if not is_admin and not clean_reason:
            raise ValueError("A non-empty reason is required for audited secret access.")

        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
        if not is_admin and row and row["access_policy"] == "scoped":
            return self._scoped(entry_id, actor_id, actor_name, ip, agent, project, target, "read", clean_reason)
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
        confirm_policy: bool = False,
    ) -> dict[str, Any]:
        entry_id = str(data.get("id") or "").strip()
        if entry_id:
            with self.db.connect() as conn:
                row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
            if row:
                # Fields left out of an update keep their stored value. An empty string clears a text field.
                # Pin the version just read, so a concurrent change is reported instead of overwritten.
                current = _meta_from_row(row)
                data = {**current, "expected_version": current["version"],
                        **{k: v for k, v in data.items() if v is not None}}
                for field in ("category", "verified_state", "access_policy"):
                    data[field] = data[field] or current[field]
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
        if policy == "scoped":
            if not is_admin:
                raise PermissionError("只有管理员可以设置按需授权。")
            if project != str(data.get("project") or "").strip() or target != str(data.get("target") or "").strip():
                raise ValueError("请检查项目和目标长度。")
            vault_access.validate_scope(project, target)
        change_reason = str(data.get("reason") or "").strip()[:300]

        secret_supplied = "secret" in data and data["secret"] is not None
        secret_obj: dict[str, Any] = {}
        if secret_supplied:
            if not isinstance(data["secret"], dict):
                raise ValueError("secret must be an object (e.g. {password, token, extra_fields, private_note}).")
            secret_obj = _checked_secret(name, data["secret"])
            # Nothing but nulls says nothing about the secret. Only an empty object clears it.
            secret_supplied = bool(secret_obj) or not data["secret"]
        # Never guess here: a request to replace that is ignored would leave the old secret in place.
        replace_secret = data.get("replace_secret")
        if replace_secret is not None and not isinstance(replace_secret, bool):
            raise ValueError(f"「{name}」的 replace_secret 只能是 true 或 false。")
        if replace_secret and (not secret_supplied or (data["secret"] and not _merge_secret({}, secret_obj))):
            raise ValueError(f"「{name}」要求整体替换凭据，但没有填写新内容。")

        ts = now_ts()
        with self.db.transaction() as conn:
            existing = (
                conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone() if entry_id else None
            )
            if existing and existing["access_policy"] == "scoped" and not is_admin:
                raise PermissionError("只有管理员可以修改按需授权的凭据。")
            # Somebody changed or deleted the entry after the caller, or the merge above, has read it.
            expected_version = data.get("expected_version")
            if expected_version is not None and (not existing or int(expected_version) != existing["version"]):
                raise RuntimeError("version_conflict")
            if existing:
                if existing["access_policy"] == "scoped" and policy != "scoped" and not confirm_policy:
                    raise PermissionError("取消按需授权前请再次输入管理口令。")
                # Nothing stored for the old project or target may follow an entry that is scoped
                # before or after this change to the new one.
                moved = "scoped" in (existing["access_policy"], policy) and (
                    (existing["project"], existing["target"]) != (project, target))
                if moved and existing["has_secret"] and not secret_supplied:
                    raise ValueError("更换项目或目标时请重新填写凭据，避免把旧凭据转给其他服务。")
                # Nor may it reach devices that could not read it before, unless the administrator
                # changes just the policy or the archive state, which is a decision about all of it.
                archived = int(bool(data.get("archived", existing["archived"])))
                opened = _readers(policy) > _readers(existing["access_policy"]) or (
                    existing["archived"] and not archived and _readers(policy) > 0)
                # Security invariant: devices cannot modify proxy_only entries or change policy to device_read.
                if not is_admin:
                    if existing["access_policy"] == "proxy_only":
                        raise PermissionError("Only administrator can modify proxy_only entries.")
                    if policy == "device_read" and existing["access_policy"] != "device_read":
                        raise PermissionError("Only administrator can upgrade access_policy to device_read.")
                    if archived != existing["archived"]:
                        raise PermissionError("Only administrator can archive or restore vault entries.")
                new_version = existing["version"] + 1
                conn.execute("DELETE FROM vault_grants WHERE entry_id=?", (entry_id,))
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
                plain: dict[str, Any] = {}
                if existing["has_secret"] and existing["secret_ciphertext"] is not None:
                    plain = self.cipher.decrypt_secret(
                        existing["id"], existing["version"], existing["secret_ciphertext"], existing["secret_nonce"]
                    )
                if secret_supplied:
                    # An empty object or replace_secret starts over. So does a change that would hand
                    # the fields left out here to another service or to more devices.
                    if moved or opened or replace_secret or data["secret"] == {}:
                        plain = {}
                    plain = _merge_secret(plain, secret_obj)
                # Always encrypt under the new version's AAD.
                has_secret = int(bool(plain))
                ct, nonce = (
                    self.cipher.encrypt_secret(existing["id"], new_version, plain) if has_secret else (None, None)
                )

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
                plain = _merge_secret({}, secret_obj)
                has_secret = int(bool(plain))
                ct, nonce = self.cipher.encrypt_secret(target_id, 1, plain) if has_secret else (None, None)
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
            # Restore what the entry said, not who may read it. The current restrictions stay, and so
            # do those the version was stored with, even if they were lifted since. Devices that could
            # not read its secret then, or cannot now, need a new decision by the administrator.
            meta = {**_meta_from_row(cur), **json.loads(ver["meta_snapshot"])}
            policy = max(meta["access_policy"], cur["access_policy"], key=_STRICTNESS.index)
            archived = int(bool(meta["archived"] or cur["archived"]))
            if policy == "scoped":
                try:
                    vault_access.validate_scope(meta["project"], meta["target"])
                except ValueError:
                    raise ValueError("该版本的项目或目标不符合按需授权的要求。请先改用其他访问策略，再回滚。") from None

            new_version = cur["version"] + 1
            conn.execute("DELETE FROM vault_grants WHERE entry_id=?", (entry_id,))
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
                   SET name=?, category=?, project=?, aliases_json=?, username=?, target=?,
                       access_policy=?, verified_state=?, notes_public=?,
                       has_secret=?, secret_ciphertext=?, secret_nonce=?, version=?, archived=?, updated_at=?, updated_by=?
                   WHERE id=?""",
                (
                    meta["name"],
                    meta["category"],
                    meta["project"],
                    json.dumps(meta["aliases"], ensure_ascii=False),
                    meta["username"],
                    meta["target"],
                    policy,
                    meta["verified_state"],
                    meta["notes_public"],
                    has_secret,
                    ct,
                    nonce,
                    new_version,
                    archived,
                    ts,
                    actor_name,
                    entry_id,
                ),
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
        """Import legacy entries idempotently. Never replace scoped records through a bulk import."""
        created = 0
        updated = 0
        skipped = 0
        with self.db.connect() as conn:
            existing_map = {}
            protected = set()
            for r in conn.execute("SELECT id,name,username,access_policy,version FROM vault_entries"):
                key = (r["name"], r["username"])
                existing_map[key] = (r["id"], r["version"])
                if r["access_policy"] == "scoped":
                    protected.add(key)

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
            if key in protected or row.get("access_policy") == "scoped":
                skipped += 1
                continue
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
            secret = row.get("secret")
            if isinstance(secret, dict):
                payload["secret"] = secret
            elif secret not in (None, ""):
                # Leaving it out would open the old secret instead, if the row also changes the policy.
                raise ValueError(f'「{name}」的 secret 需要写成对象，例如 {{"password": "…"}}。')
            if row.get("replace_secret"):
                payload["replace_secret"] = row["replace_secret"]

            if key in existing_map:
                # Only change what this row mentions. A row without a policy must not
                # fall back to device_read, but a restriction it implies still applies.
                given = {
                    **row,
                    "target": payload["target"],
                    "verified_state": state_str,
                    "access_policy": row.get("access_policy") or policy != "device_read",
                }
                always = ("name", "username", "reason", "secret")
                payload = {k: v for k, v in payload.items() if k in always or given.get(k)}
                payload["id"], payload["expected_version"] = existing_map[key]
                try:
                    res = self.upsert_entry(
                        payload,
                        actor_type="admin_web",
                        actor_id="admin",
                        actor_name=actor_name,
                        ip=ip,
                        is_admin=True,
                    )
                except RuntimeError as error:
                    if str(error) != "version_conflict":
                        raise
                    # Changed since the lookup above, for example to scoped. The newer change wins.
                    skipped += 1
                    continue
                existing_map[key] = (res["id"], res["version"])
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
                existing_map[key] = (res["id"], res["version"])
                created += 1
        return {"created": created, "updated": updated, "skipped": skipped}
