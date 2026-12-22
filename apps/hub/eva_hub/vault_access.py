"""Device-scoped vault grants and a single non-interactive, read-only GitHub operation."""
from __future__ import annotations

import ipaddress
import json
import re
import socket
import ssl
from typing import Annotated, Literal
from urllib.parse import urlsplit

import idna
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from urllib3 import HTTPSConnectionPool

from .devices import DEVICE_ID_RE, normalize_scopes, now_ts
from .git_releases import unique_fields


ACTION = "github_actions_status"
_HOST = "api.github.com"
_REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}")
_Text = Annotated[str, Field(pattern=r"\S", max_length=300)]


class UseRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)
    id: _Text
    project: _Text
    target: _Text
    operation: Literal[ACTION]
    reason: _Text


class _Grant(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)
    id: str | None = None
    device_id: str = Field(pattern=DEVICE_ID_RE, max_length=16)
    permission: Literal["query", "use", "read", "revoke"]
    version: int | None = None
    project: str | None = None
    target: str | None = None
    minutes: int | None = Field(default=None, ge=1, le=60)


# Project only the read-only GitHub Actions fields. Never echo upstream text.
class _Run(BaseModel):
    model_config = ConfigDict(strict=True, extra="ignore", hide_input_in_errors=True)
    status: Literal["queued", "in_progress", "completed", "waiting", "requested", "pending"]
    conclusion: Literal["action_required", "cancelled", "failure", "neutral", "skipped", "stale",
                        "success", "timed_out"] | None


class _Runs(BaseModel):
    model_config = _Run.model_config
    workflow_runs: list[_Run] = Field(max_length=1)


def validate_scope(project: str, target: str) -> None:
    # Exact HTTPS origin, no username, path, percent escapes, aliases or wildcard domains.
    error = "按需授权需要项目名和完整 HTTPS 来源，请使用小写主机名，可指定端口，不含路径。"
    if (not isinstance(project, str) or not project or len(project) > 120 or not project.isprintable()
            or not isinstance(target, str) or len(target) > 267 or not target.isascii()):
        raise ValueError(error)
    try:
        parts = urlsplit(target)
        host = idna.encode(parts.hostname or "", strict=True, std3_rules=True).decode("ascii")
        port = parts.port
    except ValueError:
        raise ValueError(error) from None
    # Round-trip the exact origin so parser normalization cannot broaden a grant.
    if host.endswith(".") or target != "https://" + host + (f":{port}" if port else ""):
        raise ValueError(error)


def supports_action(project: str, target: str) -> bool:
    return (target in ("https://api.github.com", "https://api.github.com:443")
            and bool(_REPO.fullmatch(project)) and project.split("/")[1] not in (".", ".."))


def catalog(device_id):
    if device_id is None:
        return "vault_entries", ()
    # Visibility is part of the SQL source, before any totals, search, scoring or pagination.
    return """(SELECT e.*, g.permission, g.expires_at AS grant_until
               FROM vault_entries e LEFT JOIN (
                   SELECT p.* FROM vault_grants p JOIN devices d ON d.id=p.device_id
                   WHERE d.id=? AND d.status='approved' AND d.rev=p.device_rev AND p.expires_at>?
               ) g ON g.entry_id=e.id AND g.entry_version=e.version AND g.target=e.target AND g.project=e.project
               WHERE e.access_policy<>'scoped' OR
               (g.entry_id IS NOT NULL AND e.archived=0 AND e.verified_state='active'))""", (device_id, now_ts())


def set_grant(conn, entry_id, body):
    try:
        grant = _Grant.model_validate(body)
    except ValidationError:
        raise ValueError("请检查设备、权限及 1 至 60 分钟的有效期。") from None
    row = conn.execute("SELECT * FROM vault_entries WHERE id=?", (entry_id,)).fetchone()
    device_id, permission = grant.device_id, grant.permission
    if not row or row["access_policy"] != "scoped" or grant.id not in (None, entry_id):
        raise ValueError("请选择按需授权的凭据和设备。")
    if permission == "revoke":
        conn.execute("DELETE FROM vault_grants WHERE entry_id=? AND device_id=?", (entry_id, device_id))
        return 0
    if row["version"] != grant.version or row["project"] != grant.project or row["target"] != grant.target:
        raise ValueError("凭据或项目已变更，请刷新后确认。")
    validate_scope(row["project"], row["target"])
    if row["archived"] or row["verified_state"] != "active":
        raise ValueError("仅可授权有效且未归档的条目。")
    if grant.minutes is None:
        raise ValueError("授权需要指定权限和 1 至 60 分钟的有效期。")
    device = conn.execute("SELECT rev,scopes_json FROM devices WHERE id=? AND status='approved'", (device_id,)).fetchone()
    scopes = normalize_scopes(json.loads(device["scopes_json"])) if device else {}
    if not scopes.get("vault_catalog") or (permission == "read" and not scopes.get("vault_read")):
        raise ValueError("设备未获相应的目录或明文读取权限。")
    if permission != "query" and not row["has_secret"]:
        raise ValueError("该条目尚无密文。")
    if permission == "use" and not supports_action(row["project"], row["target"]):
        raise ValueError("当前受控操作仅支持 GitHub 仓库 owner/repo 的 Actions 状态，请指定 https://api.github.com:443。")
    expires = now_ts() + grant.minutes * 60
    conn.execute("""INSERT OR REPLACE INTO vault_grants
                   (entry_id, device_id, entry_version, device_rev, project, target, permission, expires_at)
                   VALUES (?,?,?,?,?,?,?,?)""",
                 (entry_id, device_id, row["version"], device["rev"], row["project"], row["target"], permission, expires))
    return expires


def authorized_entry(conn, *, device_id, entry_id, project, target, permission):
    source, params = catalog(device_id)
    row = conn.execute("SELECT * FROM " + source + " WHERE id=? AND access_policy='scoped'",
                       (*params, entry_id)).fetchone()
    if (not row or row["project"] != project or row["target"] != target or row["permission"] != permission
            or not row["has_secret"]):
        raise PermissionError("未获对应设备、项目、地址和操作的有效授权。")
    validate_scope(project, target)
    if permission == "read":
        # Consumption and permission checks are serialized with revocation and competing reads.
        conn.execute("DELETE FROM vault_grants WHERE entry_id=? AND device_id=?", (entry_id, device_id))
    return row


def github_status(project, target, secret):
    """Fixed URL shape. No caller headers, arbitrary URL, redirects, proxy or upstream text."""
    if not supports_action(project, target):
        raise PermissionError("目标不支持此操作。")
    token = secret.get("token")
    if not isinstance(token, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{10,512}", token):
        raise ValueError("需要有效的 GitHub API 凭据。")
    # Resolve once and pin the numeric destination. SNI and certificate checks stay bound to GitHub.
    addresses = [ipaddress.IPv4Address(a[4][0]) for a in socket.getaddrinfo(_HOST, 443, socket.AF_INET,
                                                                           socket.SOCK_STREAM)]
    if not addresses or any(not a.is_global or a.is_multicast or a.is_reserved for a in addresses):
        raise ValueError("不允许连接该目标。")
    with HTTPSConnectionPool(str(addresses[0]), 443, server_hostname=_HOST, assert_hostname=_HOST,
                             ssl_context=ssl.create_default_context(), retries=False, timeout=5) as pool:
        with pool.urlopen("GET", f"/repos/{project}/actions/runs?per_page=1", redirect=False, retries=False,
                          headers={"Host": _HOST, "Accept": "application/vnd.github+json",
                                   "User-Agent": "OneForAll", "Authorization": "Bearer " + token},
                          preload_content=False, decode_content=False) as response:
            if response.status != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                raise ValueError("上游请求失败。")
            raw = response.read(262145)
            if len(raw) > 262144:
                raise ValueError("上游响应过大。")
    try:
        runs = _Runs.model_validate(json.loads(raw, object_pairs_hook=unique_fields)).workflow_runs
    except (ValueError, RecursionError):
        raise ValueError("上游响应无效。") from None
    return runs[0].model_dump() if runs else {"status": "empty", "conclusion": None}
