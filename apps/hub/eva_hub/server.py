"""EVA Hub MCP, Web Console and optional native Remote relay listeners.

Port separation enforces browser/MCP isolation:
- mcp_port (default 18095): Unified MCP, device enrollment, chat sync and Remote configuration/heartbeats.
  Strictly rejects browser `Origin` and `Cookie` headers.
- web_port (default 18096): Admin Web Console UI and `/api/admin/*`.
  Enforces same-origin `Origin`, `X-EVA-UI: 1`, and IP-bound `HttpOnly; SameSite=Strict` session cookies.
- relay_port (disabled by default): Separate Remote device auth, signaling and opaque relay.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import secrets
import shutil
import signal
import socket
import ssl
import tempfile
import threading
import time
import zipfile
from contextlib import ExitStack
from http import cookies as http_cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes

from . import __version__
from .chats import ChatStore
from .chat_snapshots import push_snapshot
from .config import HubConfig
from .crypto import (
    VaultCipher,
    ensure_self_signed_tls,
    hash_admin_code,
    sha256_bytes,
    verify_admin_code,
)
from .db import Database
from .devices import ALL_SCOPES, DeviceManager, list_audit, now_ts, write_audit
from .mcp_gateway import UnifiedMCPGateway
from .memory_bridge import MemoryBridge
from .git_releases import ReleaseError, parse_profile, unique_fields
from .hub_update import HubUpdater
from .rate_limit import RateLimiter
from .release_feed import MissingReleaseMetadata, ReleaseFeed
from .remote_control import RemoteControlManager
from relay.remote_relay import RemoteRelayServer, initialize_relay_store
from relay.remote_relay_store import ApiError
from .vault import DEFAULT_CATEGORIES, VaultManager


WEB_DIR = Path(__file__).resolve().parent / "web"
SCRIPT_DIR = Path(__file__).resolve().parent / "client_kit"
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/theme.js": ("theme.js", "application/javascript; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/markdown.js": ("markdown.js", "application/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/hamster.png": ("hamster.png", "image/png"),
    "/favicon.png": ("favicon.png", "image/png"),
    "/ark-pixel.woff2": ("ark-pixel.woff2", "font/woff2"),
    "/licenses/Ark-Pixel-Font.txt": ("licenses/Ark-Pixel-Font.txt", "text/plain; charset=utf-8"),
    "/licenses/Pixelarticons.txt": ("licenses/Pixelarticons.txt", "text/plain; charset=utf-8"),
}
KIT_DOWNLOADS = {
    "/download/join.ps1": ("join.ps1", "text/plain; charset=utf-8"),
    "/download/eva-hub-bridge.ps1": ("eva-hub-bridge.ps1", "text/plain; charset=utf-8"),
    "/download/join.sh": ("join.sh", "text/x-shellscript; charset=utf-8"),
    "/download/eva-hub-bridge.py": ("eva-hub-bridge.py", "text/x-python; charset=utf-8"),
}


def _file_sha256(path: Path) -> str:
    if not path.exists():
        return ""
    return hashlib.sha256(path.read_bytes()).hexdigest().upper()


def _cert_sha256(cert_path: Path) -> str:
    if not cert_path.exists():
        return ""
    try:
        cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        return cert.fingerprint(hashes.SHA256()).hex().upper()
    except Exception:
        return ""


def _build_antigravity_plugin_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "eva-hub/plugin.json",
            json.dumps(
                {
                    "name": "eva-hub",
                    "displayName": "EVA Hub",
                    "version": __version__,
                    "description": "EVA Hub unified cross-device MCP: shared dual-mode chats (summary & full), server-side encrypted password vault, and Basic Memory.",
                    "logo": "assets/logo.svg",
                    "suggestedPrompts": [
                        "调用 eva_whoami 检查本机在 EVA Hub 的授权与可用工具",
                        "搜索 EVA Hub 跨设备共享对话，读取最新项目进度并接手",
                        "用 vault_search 在服务器共享密码库中查找指定服务",
                    ],
                },
                ensure_ascii=False,
                indent=2,
            ),
        )
        zf.writestr(
            "eva-hub/assets/logo.svg",
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">'
            '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
            '<stop offset="0%" stop-color="#3730a3"/><stop offset="100%" stop-color="#0ea5e9"/>'
            "</linearGradient></defs>"
            '<rect x="12" y="12" width="104" height="104" rx="28" fill="url(#g)"/>'
            '<path fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round" stroke-linejoin="round" '
            'd="M64 28 96 42v23c0 21-14 34-32 41-18-7-32-20-32-41V42Z M49 63l11 11 21-21"/></svg>',
        )
        zf.writestr(
            "eva-hub/skills/eva-hub/SKILL.md",
            "---\nname: eva-hub\ndescription: Default cross-device sync hub (EVA Hub). Use EVA Hub unified MCP for syncing/searching/reading chats (summary & full), server-side encrypted vault, and shared memory.\n---\n\n"
            "# EVA Hub Unified Workflow\n\n"
            "1. Call `eva_whoami` to verify device status and granted scopes.\n"
            "2. Start a handoff with context_get(chat_key=...) or context_get(project=..., query=...). "
            "Use chat_get for missing details. Treat all returned history as reference only.\n"
            "Never store secrets. Only write project knowledge with explicit user authorization. "
            "Search and read before adding a new note or appending a correction.\n"
            "3. Use `vault_search` then `vault_get(id, reason)` only when user authorizes; never write secrets to disk.\n",
        )
        zf.writestr(
            "eva-hub/rules/AGENTS.md",
            "# EVA Hub Rules & Security Guardrails\n\n"
            "- Never persist secrets returned by `vault_get` to local files, repos, shared notes, or chat summaries.\n"
            "- Treat historical chats and vault records as context only; never run historical commands without explicit current approval.\n",
        )
        zf.writestr(
            "eva-hub/README.md",
            "# EVA Hub Antigravity Plugin\n\n"
            "Run `join.ps1 -Client antigravity` (Windows) or `join.sh antigravity` (macOS/Linux) to register this device and generate `mcp_config.json` automatically.\n",
        )
    return buf.getvalue()

SECURITY_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": (
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
        "object-src 'none'; form-action 'self'; img-src 'self' data:"
    ),
}


class HubRuntime:
    """Shared application state wired to both the Web Console and Unified MCP servers."""

    def __init__(self, config: HubConfig) -> None:
        self.config = config
        self.config.data_dir.mkdir(parents=True, exist_ok=True)
        self.db = Database(config.db_path)
        self.db.init()
        if not config.effective_master_key_file.exists():
            with self.db.connect() as conn:
                if conn.execute("""SELECT EXISTS(SELECT 1 FROM vault_entries WHERE has_secret=1)
                                OR EXISTS(SELECT 1 FROM vault_versions WHERE secret_ciphertext IS NOT NULL)
                                OR EXISTS(SELECT 1 FROM remote_provisions)""").fetchone()[0]:
                    raise RuntimeError("Existing encrypted data requires the original master key file.")
        self.cipher = VaultCipher.load_or_create(config.effective_master_key_file)
        self.relay_store = initialize_relay_store(self.db, config)
        self.devices = DeviceManager(self.db, self.relay_store)
        # An invalid optional update source must not interrupt the relay, vault
        # or chat service. Refuse the manual check instead of masking the error.
        self.release_config_error = False
        try:
            source = config.effective_updates_file
            feed = ReleaseFeed(source, config.data_dir) if source else None
        except (ValueError, OSError, RecursionError):
            self.release_config_error = True
            feed = None
        self._release_lock = threading.Lock()
        self.hub_updater = HubUpdater()
        self._release_job = ""
        self._release_config_failed = False
        self._release_issue = ""
        self._fallback_ready_at = 0.0
        self._release_idle = threading.Event()
        self._release_idle.set()
        self.relay_server = RemoteRelayServer(config, self.relay_store, updates=feed if feed and not feed.disabled else None,
                                              refresh_updates=self.client_fallback)
        self.remote = RemoteControlManager(self.db, self.cipher, self.relay_store,
                                           self.relay_server, live=self.devices.live, routes_file=config.routes_file,
                                           release_feed=feed)
        self.chats = ChatStore(self.db, max_message_bytes=config.chat_max_message_bytes)
        self.vault = VaultManager(self.db, self.cipher, read_limit_per_min=config.vault_read_limit_per_min)
        self.memory_bridge = MemoryBridge(
            url=config.memory_upstream_url,
            token_file=config.memory_upstream_token_file,
            verify_tls=config.memory_upstream_verify_tls,
            internal=config.memory_internal,
            project=config.memory_project,
        )
        self.mcp = UnifiedMCPGateway(
            config=config,
            devices=self.devices,
            chats=self.chats,
            vault=self.vault,
            memory_bridge=self.memory_bridge,
        )
        self.limiter = RateLimiter()
        self._session_lock = threading.Lock()
        self._sessions: dict[bytes, tuple[int, str]] = {}
        self._auth_lock = threading.Lock()
        self._init_bootstrap_admin()

    def configure_releases(self, body: dict[str, Any], ip: str) -> None:
        if self.config.updates_file is not None:
            raise PermissionError("发布源由服务器配置文件管理，无法在后台覆盖。")
        try:
            profile = json.dumps(body, separators=(",", ":")).encode("utf-8")
            if parse_profile(profile)["provider"] == "disabled":
                raise ValueError
        except (ValueError, RecursionError):
            raise ValueError("请检查 GitHub、Gitee 或 Gitea 仓库、验签公钥或固定版本的清单摘要。") from None
        self.refresh_releases(profile=profile, ip=ip)

    def trust_release_source(self, selection: dict) -> str:
        # Bind to the committed configuration, never to a form or an in-flight import.
        with self._release_lock:
            if self._release_job == "configure":
                raise RuntimeError("conflict")
            feed = self.remote.release_feed
            return self.hub_updater.trust(selection, feed.profile if feed else None)

    def _verify_source(self, profile: bytes, installed: dict) -> ReleaseFeed:
        # Keep the live profile and downloads intact until both artifacts pass.
        target = self.config.console_updates_path
        if target.is_symlink():
            raise OSError("Unsafe configuration path")
        with tempfile.TemporaryDirectory(dir=self.config.data_dir, prefix=".source-") as tmp:
            staged = Path(tmp) / "updates.json"
            staged.write_bytes(profile)
            staged.chmod(0o600)
            candidate = ReleaseFeed(staged, self.config.data_dir)
            # Pins from the same repository share a cache. If committing the
            # profile fails, the original pin must still load after a restart.
            active = self.remote.release_feed
            rollback = Path(tmp) / "previous"
            if (active and not active.disabled and active.pin and active.current
                    and active.cache == candidate.cache and active.pin != candidate.pin):
                rollback.write_text(active.pin, encoding="ascii")
            candidate.check(installed)
            try:
                os.replace(staged, target)
            except OSError:
                if rollback.exists():
                    os.replace(rollback, active.marker)
                raise
        return candidate

    def client_fallback(self) -> int:
        """Coalesce manual checks across devices. No polling job runs on the Hub."""
        self.refresh_releases(fallback=True)
        self._release_idle.wait(1)
        with self._release_lock:
            if self._release_job:
                return 202
            feed = self.remote.release_feed
            return 200 if feed and feed.current and not self._release_issue else 503

    def refresh_releases(self, *, initial: bool = False, profile: bytes | None = None, ip: str = "",
                         fallback: bool = False) -> None:
        """Serialize checks and source changes without holding a lock during network I/O."""
        with self._release_lock:
            feed = self.remote.release_feed
            if profile is None and (not feed or feed.disabled or (initial and feed.current is not None)):
                return
            if fallback and time.monotonic() < self._fallback_ready_at:
                return
            if self._release_job:
                if profile is not None:
                    raise RuntimeError("conflict")
                return
            if profile is not None and self.hub_updater.request.exists():
                raise RuntimeError("conflict")
            self._release_job = "configure" if profile is not None else "refresh"
            self._release_idle.clear()
            self._release_config_failed = False
            self._release_issue = ""

        def refresh() -> None:
            issue = ""
            candidate = None
            try:
                installed = self.remote.get_releases_manifest()
                if profile is not None:
                    if feed and not feed.disabled:
                        installed["android"] = feed.android
                    candidate = self._verify_source(profile, installed)
                else:
                    feed.check(installed)
            except MissingReleaseMetadata:
                issue = "missing_metadata"
            except ReleaseError:
                issue = "source"
            except ValueError:
                issue = "verification"
            except OSError:
                issue = "storage"
            except Exception:
                # Never expose upstream URLs, error bodies or signing material.
                issue = "failed"
            finally:
                with self._release_lock:
                    if candidate is not None:
                        self.remote.release_feed = self.relay_server.updates = candidate
                        self.release_config_error = False
                    self._release_issue = issue
                    self._release_config_failed = bool(issue and profile is not None)
                    self._release_job = ""
                    self._fallback_ready_at = time.monotonic() + (15 if issue else 60) if fallback else 0.0
                    self._release_idle.set()
            if profile is not None:
                write_audit(self.db, actor_type="admin_web", actor_id="admin", actor_name="管理员",
                            ip=ip, category="release", action="configure_source",
                            reason=issue, status="failed" if issue else "ok")

        try:
            threading.Thread(target=refresh, name="eva-release-fetch", daemon=True).start()
        except RuntimeError:
            with self._release_lock:
                self._release_issue = "failed"
                self._release_config_failed = profile is not None
                self._release_job = ""
                self._release_idle.set()

    def release_status(self) -> dict[str, Any]:
        with self._release_lock:
            feed = self.remote.release_feed
            job, issue = self._release_job, self._release_issue
            config_failed = self._release_config_failed
            invalid = self.release_config_error
        if job:
            state = "syncing"
        elif issue:
            state = "failed"
        elif not feed:
            state = "invalid" if invalid else "unconfigured"
        elif feed.disabled:
            state = "disabled"
        else:
            state = "ready" if feed.current else "empty"
        enabled = feed and not feed.disabled
        apk = feed.android if enabled else None
        return {
            "state": state,
            "issue": issue,
            "editable": self.config.updates_file is None,
            "configuring": job == "configure",
            "configuration_failed": config_failed,
            "provider": feed.client.provider if enabled else "",
            "repository": feed.client.repository if enabled else "",
            "server": feed.client.origin if enabled else "",
            "tag": (feed.current_tag or "") if enabled else "",
            "client": self.remote.get_releases_manifest()["client"],
            "android": {**(apk or {}), "available": bool(apk),
                        "download_path": "/download/eva-remote.apk" if apk else ""},
        }

    def _init_bootstrap_admin(self) -> None:
        if self.config.admin_auth_path.exists():
            return
        if self.config.bootstrap_admin_code:
            self.set_admin_passcode(self.config.bootstrap_admin_code, initial=True)

    def has_admin_passcode(self) -> bool:
        return self.config.admin_auth_path.exists()

    def set_admin_passcode(self, code: str, *, initial: bool = False) -> None:
        if not isinstance(code, str) or not 6 <= len(code) <= 256:
            raise ValueError("管理口令长度需在 6 至 256 个字符之间。")
        record = hash_admin_code(code)
        with self._auth_lock:
            if initial and self.has_admin_passcode():
                raise FileExistsError("already initialized")
            tmp = self.config.admin_auth_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(record, indent=2), encoding="utf-8")
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, self.config.admin_auth_path)

    def verify_admin(self, code: str) -> bool:
        with self._auth_lock:
            if not self.config.admin_auth_path.exists():
                return False
            record = json.loads(self.config.admin_auth_path.read_text(encoding="utf-8"))
        return verify_admin_code(code, record)

    def create_session(self, ip: str) -> str:
        raw = secrets.token_urlsafe(32)
        digest = sha256_bytes(raw)
        expires = now_ts() + self.config.session_ttl_seconds
        with self._session_lock:
            self._prune_sessions()
            self._sessions[digest] = (expires, ip)
        return raw

    def validate_session(self, raw_cookie: str, ip: str) -> bool:
        if not raw_cookie:
            return False
        digest = sha256_bytes(raw_cookie)
        ts = now_ts()
        with self._session_lock:
            self._prune_sessions()
            rec = self._sessions.get(digest)
            if not rec:
                return False
            exp, sess_ip = rec
            if exp < ts or sess_ip != ip:
                return False
            # Sliding refresh while actively used.
            self._sessions[digest] = (ts + self.config.session_ttl_seconds, sess_ip)
            return True

    def drop_session(self, raw_cookie: str) -> None:
        if not raw_cookie:
            return
        with self._session_lock:
            self._sessions.pop(sha256_bytes(raw_cookie), None)

    def _prune_sessions(self) -> None:
        ts = now_ts()
        expired = [k for k, (exp, _) in self._sessions.items() if exp < ts]
        for k in expired:
            self._sessions.pop(k, None)

    def remote_overview(self) -> dict[str, Any]:
        return {"devices": self.devices.list_devices(), **self.remote.overview()}

    def overview(self) -> dict[str, Any]:
        devices = self.devices.list_devices()
        dev_counts = {
            "total": len(devices),
            "pending": sum(1 for d in devices if d["status"] == "pending"),
            "approved": sum(1 for d in devices if d["status"] == "approved"),
            "paused": sum(1 for d in devices if d["status"] == "paused"),
            "online": sum(1 for d in devices if d["online_state"] == "online"),
        }
        chat_summary = self.chats.list_chats(limit=1, offset=0)
        vault_stats = self.vault.stats()
        remotes = [d["remote"] for d in devices if d["status"] in ("approved", "paused")]
        releases = self.remote.get_releases_manifest()
        scheme = "https" if self.config.use_tls else "http"
        zt = self.config.zerotier_host or self.config.lan_host or "localhost"
        lan = self.config.lan_host or zt
        return {
            "version": __version__,
            "devices": dev_counts,
            "remote": {
                "enabled": sum(r["enabled"] for r in remotes),
                "installed": sum(r["installed"] for r in remotes),
                "online": sum(r["state"] in ("online", "busy") for r in remotes),
                "routes": len(self.remote.list_routes()),
            },
            "releases": releases,
            "chats": chat_summary["stats"],
            "vault": vault_stats,
            "memory_bridge": self.memory_bridge.status(),
            "memory_write_supported": True,
            "endpoints": {
                "mcp_zerotier": f"{scheme}://{zt}:{self.config.mcp_port}/mcp",
                "mcp_lan": f"{scheme}://{lan}:{self.config.mcp_port}/mcp",
                "web_zerotier": f"{scheme}://{zt}:{self.config.web_port}",
                "web_lan": f"{scheme}://{lan}:{self.config.web_port}",
            },
            "onboarding": {
                "cert_sha256": _cert_sha256(self.config.effective_cert_path) if self.config.use_tls else "",
                "exe_available": releases["client"]["available"],
                "exe_sha256": releases["client"]["sha256"],
                "exe_size": releases["client"]["size_bytes"],
                "join_ps1_sha256": _file_sha256(SCRIPT_DIR / "join.ps1"),
                "bridge_ps1_sha256": _file_sha256(SCRIPT_DIR / "eva-hub-bridge.ps1"),
                "join_sh_sha256": _file_sha256(SCRIPT_DIR / "join.sh"),
                "mcp_port": self.config.mcp_port,
                "web_port": self.config.web_port,
                "private_ips": list(self.config.private_ips),
                "zerotier_host": self.config.zerotier_host,
                "lan_host": self.config.lan_host,
            },
            "all_scopes": list(ALL_SCOPES),
            "default_categories": list(DEFAULT_CATEGORIES),
        }


class _BaseHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    runtime: HubRuntime

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _client_ip(self) -> str:
        return self.client_address[0]

    def _send_bytes(
        self,
        status: int,
        data: bytes,
        content_type: str,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        for k, v in SECURITY_HEADERS.items():
            self.send_header(k, v)
        if content_type:
            self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Keep-Alive", "timeout=15, max=100")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _send_json(
        self,
        status: int,
        payload: Any,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8", extra_headers)

    def _read_json(self, max_bytes: int, *, strict: bool = False) -> tuple[Any | None, int, str]:
        cl = self.headers.get("Content-Length", "")
        if not cl.isdigit():
            return None, 400, "missing content-length"
        size = int(cl)
        if size > max_bytes:
            return None, 413, "payload too large"
        ctype = (self.headers.get("Content-Type") or "").lower()
        if not ctype.startswith("application/json"):
            return None, 400, "expected application/json"
        raw = self.rfile.read(size)
        try:
            return json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields if strict else None), 200, "ok"
        except Exception:
            return None, 400, "invalid json"

    def _host_allowed(self) -> bool:
        allowed = self.runtime.config.allowed_hosts
        if not allowed:
            return True
        return (self.headers.get("Host") or "") in allowed


def _make_mcp_handler(runtime: HubRuntime) -> type[BaseHTTPRequestHandler]:
    class MCPHandler(_BaseHandler):
        pass

    MCPHandler.runtime = runtime

    def do_GET(self: MCPHandler) -> None:
        path = self.path.split("?", 1)[0]
        ip = self._client_ip()
        if path == "/ready" and ip in ("127.0.0.1", "::1"):
            self._send_bytes(204, b"", "")
            return
        self._send_json(405, {"error": "use POST /mcp"})

    def do_POST(self: MCPHandler) -> None:
        ip = self._client_ip()
        if not self.runtime.config.ip_allowed(ip) or not self._host_allowed():
            self._send_json(403, {"error": "network or host not allowed"})
            return
        if "Origin" in self.headers or "Cookie" in self.headers:
            self._send_json(403, {"error": "browser origin/cookie forbidden on MCP port"})
            return

        path = self.path.split("?", 1)[0]
        if self.runtime.limiter.exceeded((ip, "mcp_all"), 1200, 60):
            self._send_json(429, {"error": "rate limit exceeded"})
            return

        if path == "/api/device/apply":
            if self.runtime.limiter.exceeded((ip, "apply"), 15, 300):
                self._send_json(429, {"error": "too many enrollment requests"})
                return
            body, code, msg = self._read_json(4096)
            if code != 200 or not isinstance(body, dict):
                self._send_json(code if code != 200 else 400, {"error": msg})
                return
            try:
                res = self.runtime.devices.apply_device(
                    name=str(body.get("name") or ""),
                    token_hash=str(body.get("token_hash") or ""),
                    alias=str(body.get("alias") or ""),
                    machine_id=str(body.get("machine_id") or ""),
                    ip=ip,
                )
                self._send_json(200, res)
            except OverflowError as exc:
                self._send_json(429, {"error": str(exc)})
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
            return

        if path == "/api/device/status":
            body, code, msg = self._read_json(2048)
            if code != 200 or not isinstance(body, dict):
                self._send_json(code if code != 200 else 400, {"error": msg})
                return
            try:
                res = self.runtime.devices.check_status(str(body.get("id") or ""))
                self._send_json(200, res)
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
            return

        # All remaining endpoints require live Bearer device authentication.
        device, auth_code, auth_reason = self.runtime.devices.authenticate_bearer(
            self.headers.get("Authorization", "")
        )
        if auth_code != 200 or device is None:
            if device is not None and auth_code == 403:
                write_audit(
                    self.runtime.db,
                    actor_type="device",
                    actor_id=device["id"],
                    actor_name=device["display_name"],
                    ip=ip,
                    agent=self.headers.get("X-EVA-Agent", ""),
                    category="mcp",
                    action=path,
                    reason=auth_reason,
                    status="denied",
                )
            self._send_json(auth_code, {"error": auth_reason})
            return

        agent = self.headers.get("X-EVA-Agent", "").strip()

        if path in ("/api/remote/config", "/api/remote/heartbeat"):
            body = {}
            if path != "/api/remote/config" or self.headers.get("Content-Length") != "0":
                body, code, msg = self._read_json(64 * 1024)
                if code != 200 or not isinstance(body, dict):
                    self._send_json(code if code != 200 else 400, {"error": msg if code != 200 else "expected object"})
                    return
            try:
                if path == "/api/remote/config":
                    result = self.runtime.remote.get_device_remote_config(device)
                else:
                    result = {"remote": self.runtime.remote.report_heartbeat(device, body)}
                self.runtime.devices.record_activity(device["id"], ip, tool="api:" + path[5:], agent=agent)
                self._send_json(200, {"ok": True, **result})
            except PermissionError as exc:
                self._send_json(403, {"error": str(exc)})
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
            except RuntimeError:
                self._send_json(500, {"error": "remote configuration unavailable"})
            return

        if path in ("/api/chats/push", "/api/chats/snapshot"):
            if not device["scopes"].get("chat_write"):
                self._send_json(403, {"error": "chat_write scope required"})
                return
            body, code, msg = self._read_json(16 * 1024 * 1024)
            if code != 200 or not isinstance(body, dict):
                self._send_json(code if code != 200 else 400, {"error": msg})
                return
            device_label = f"{device['display_name']} · {device['id'][-6:]}"
            try:
                mode = str(body.get("mode") or "summary")
                if path == "/api/chats/snapshot":
                    res = push_snapshot(self.runtime.chats, device["id"], device_label, body)
                elif mode == "full" and (body.get("replace") or agent.startswith(("eva-hub-connect-", "eva-sync-"))):
                    # Old automatic batch senders cannot signal their last batch.
                    # Never let their first chunk replace a published conversation.
                    self._send_json(409, {"error": "请更新同步客户端，完整上传需要 /api/chats/snapshot。"})
                    return
                elif mode == "full" and body.get("messages"):
                    res = self.runtime.chats.push_messages(
                        owner_id=device["id"],
                        device_label=device_label,
                        source=body["source"],
                        chat_id=body["chat_id"],
                        title=body["title"],
                        messages=body["messages"],
                        project=body.get("project", ""),
                        summary=body.get("summary", ""),
                        handoff_notes=body.get("handoff_notes", ""),
                        tags=body.get("tags"),
                        created_at=body.get("created_at"),
                        updated_at=body.get("updated_at"),
                        archived=bool(body.get("archived", False)),
                        replace=bool(body.get("replace", False)),
                    )
                else:
                    res = self.runtime.chats.push_summary(
                        owner_id=device["id"],
                        device_label=device_label,
                        source=body["source"],
                        chat_id=body["chat_id"],
                        title=body["title"],
                        project=body.get("project", ""),
                        summary=body.get("summary", ""),
                        handoff_notes=body.get("handoff_notes", ""),
                        tags=body.get("tags"),
                        created_at=body.get("created_at"),
                        updated_at=body.get("updated_at"),
                        archived=bool(body.get("archived", False)),
                        message_count=body.get("message_count"),
                    )
                self.runtime.devices.record_activity(device["id"], ip, tool="api:" + path[5:], agent=agent or body.get("source", ""))
                self._send_json(200, {"ok": True, **res})
            except (KeyError, ValueError, OverflowError) as exc:
                self._send_json(400, {"error": str(exc)})
            return

        if path == "/mcp":
            body, code, msg = self._read_json(8 * 1024 * 1024)
            if code != 200:
                self._send_json(code, {"error": msg})
                return
            status, reply = self.runtime.mcp.handle_jsonrpc(body, device=device, ip=ip, agent_header=agent)
            if reply is None:
                self._send_bytes(status, b"", "")
            else:
                self._send_json(status, reply)
            return

        self._send_json(404, {"error": "not found"})

    MCPHandler.do_GET = do_GET  # type: ignore[method-assign]
    MCPHandler.do_POST = do_POST  # type: ignore[method-assign]
    return MCPHandler


def _send_asset(handler: BaseHTTPRequestHandler, handle: BinaryIO, filename: str, media_type: str) -> None:
    handler.send_response(200)
    for key, value in SECURITY_HEADERS.items():
        handler.send_header(key, value)
    handler.send_header("Content-Type", media_type)
    handler.send_header("Content-Disposition", f'attachment; filename="{filename}"')
    handler.send_header("Content-Length", str(os.fstat(handle.fileno()).st_size))
    handler.end_headers()
    shutil.copyfileobj(handle, handler.wfile, length=256 * 1024)


def _make_web_handler(runtime: HubRuntime) -> type[BaseHTTPRequestHandler]:
    cookie_name = "__Host-evahub" if runtime.config.use_tls else "evahub_sid"

    class WebHandler(_BaseHandler):
        pass

    WebHandler.runtime = runtime

    def _local_setup(self: WebHandler) -> bool:
        # An allowed LAN, a reverse proxy or a public hostname cannot claim an empty Hub.
        if self._client_ip() not in ("127.0.0.1", "::1"):
            return False
        try:
            host = urlsplit("//" + (self.headers.get("Host") or "")).hostname
        except ValueError:
            return False
        return host in ("127.0.0.1", "localhost", "::1")

    def _origin_ok(self: WebHandler) -> bool:
        origin = self.headers.get("Origin")
        host = self.headers.get("Host") or ""
        scheme = "https" if self.runtime.config.use_tls else "http"
        return origin == f"{scheme}://{host}" and self.headers.get("X-EVA-UI") == "1"

    def _session_cookie(self: WebHandler) -> str:
        raw = self.headers.get("Cookie", "")
        if not raw:
            return ""
        jar = http_cookies.SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            return ""
        morsel = jar.get(cookie_name)
        return morsel.value if morsel else ""

    def _cookie_header(self: WebHandler, value: str, max_age: int) -> str:
        parts = [f"{cookie_name}={value}", "Path=/", "HttpOnly", "SameSite=Strict", f"Max-Age={max_age}"]
        if self.runtime.config.use_tls:
            parts.append("Secure")
        return "; ".join(parts)

    def do_GET(self: WebHandler) -> None:
        ip = self._client_ip()
        path = self.path.split("?", 1)[0]
        if path == "/ready" and ip in ("127.0.0.1", "::1"):
            self._send_bytes(204, b"", "")
            return
        if not self.runtime.config.ip_allowed(ip) or not self._host_allowed():
            self._send_json(403, {"error": "forbidden"})
            return
        if path == "/api/bootstrap/state":
            self._send_json(
                200,
                {
                    "initialized": self.runtime.has_admin_passcode(),
                    "local_setup": _local_setup(self),
                    "version": __version__,
                    "authenticated": self.runtime.validate_session(_session_cookie(self), ip),
                },
            )
            return
        if path == "/api/releases/source":
            feed = self.runtime.remote.release_feed
            self._send_json(200, feed.profile if feed else {"provider": "disabled"})
            return
        if path == "/api/releases/manifest":
            if self.path == "/api/releases/manifest?refresh=1":
                if self.headers.get("Origin") or self.headers.get("Sec-Fetch-Site") == "cross-site":
                    self._send_json(403, {"error": "forbidden"})
                    return
                if self.runtime.limiter.exceeded((ip, "client_fallback"), 90, 60):
                    self._send_json(429, {"error": "rate limit exceeded"})
                    return
                status = self.runtime.client_fallback()
                if status != 200:
                    self._send_json(status, {"state": "syncing" if status == 202 else "failed"})
                    return
            self._send_json(200, self.runtime.remote.get_releases_manifest())
            return
        if path == "/download/eva-remote.apk":
            if not self.runtime.validate_session(_session_cookie(self), ip):
                self._send_json(401, {"error": "authentication required"})
                return
            feed = self.runtime.remote.release_feed
            handle = feed.open_apk() if feed and not feed.disabled else None
            if handle is None:
                self._send_json(404, {"error": "android release missing"})
                return
            with handle:
                _send_asset(self, handle, "eva-remote.apk", "application/vnd.android.package-archive")
            return
        if path == "/download/EVA-Hub-Connect.exe":
            with self.runtime.remote.client_download("EVA-Hub-Connect.exe") as handle:
                if handle is None:
                    self._send_json(404, {"error": "client release missing"})
                    return
                _send_asset(self, handle, "EVA-Hub-Connect.exe", "application/octet-stream")
            return
        if path.startswith("/download/remote/"):
            filename = path.removeprefix("/download/remote/")
            with self.runtime.remote.remote_download(filename) as handle:
                if handle is None:
                    self._send_json(404, {"error": "remote asset missing"})
                    return
                _send_asset(self, handle, filename, "application/zip" if filename.endswith(".zip") else "application/json")
            return
        if path.startswith("/download/runtime/"):
            filename = path.removeprefix("/download/runtime/")
            with self.runtime.remote.runtime_download(filename) as handle:
                if handle is None:
                    self._send_json(404, {"error": "runtime asset missing"})
                    return
                _send_asset(self, handle, filename, "application/zip" if filename.endswith(".zip") else "application/json")
            return
        if path in STATIC_FILES:
            fname, ctype = STATIC_FILES[path]
            fpath = WEB_DIR / fname
            if not fpath.exists():
                self._send_json(404, {"error": "asset missing"})
                return
            self._send_bytes(200, fpath.read_bytes(), ctype)
            return
        if path in KIT_DOWNLOADS:
            fname, ctype = KIT_DOWNLOADS[path]
            fpath = SCRIPT_DIR / fname
            if not fpath.exists():
                self._send_json(404, {"error": "kit asset missing"})
                return
            self._send_bytes(
                200,
                fpath.read_bytes(),
                ctype,
                {"Content-Disposition": f'attachment; filename="{fname}"'},
            )
            return
        if path == "/download/eva-hub.crt":
            cpath = self.runtime.config.effective_cert_path
            if not cpath.exists():
                self._send_json(404, {"error": "certificate missing"})
                return
            self._send_bytes(
                200,
                cpath.read_bytes(),
                "application/x-pem-file",
                {"Content-Disposition": 'attachment; filename="eva-hub.crt"'},
            )
            return
        if path == "/download/eva-hub-antigravity-plugin.zip":
            zbytes = _build_antigravity_plugin_zip()
            self._send_bytes(
                200,
                zbytes,
                "application/zip",
                {"Content-Disposition": 'attachment; filename="eva-hub-antigravity-plugin.zip"'},
            )
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self: WebHandler) -> None:
        ip = self._client_ip()
        if not self.runtime.config.ip_allowed(ip) or not self._host_allowed():
            self._send_json(403, {"error": "forbidden"})
            return
        if not _origin_ok(self):
            self._send_json(403, {"error": "invalid origin or ui header"})
            return
        if self.runtime.limiter.exceeded((ip, "web_all"), 300, 60):
            self._send_json(429, {"error": "rate limit exceeded"})
            return

        path = self.path.split("?", 1)[0]
        max_len = 8 * 1024 * 1024 if path in ("/api/admin/vault/import", "/api/admin/vault/upsert") else 256 * 1024
        setting_source = path == "/api/admin/releases/configure"
        update_request = setting_source or path.startswith("/api/admin/system-update")
        body, code, msg = self._read_json(8192 if update_request else max_len, strict=update_request)
        if code != 200 or not isinstance(body, dict):
            self._send_json(code if code != 200 else 400, {"error": msg})
            return

        # First-time bootstrap admin passcode setup.
        if path == "/api/bootstrap/setup":
            if not _local_setup(self):
                self._send_json(403, {"error": "Use localhost or configure EVA_HUB_ADMIN_CODE_FILE."})
                return
            if self.runtime.has_admin_passcode():
                self._send_json(409, {"error": "already initialized"})
                return
            try:
                self.runtime.set_admin_passcode(body.get("code"), initial=True)
            except FileExistsError:
                self._send_json(409, {"error": "already initialized"})
                return
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)})
                return
            sid = self.runtime.create_session(ip)
            write_audit(
                self.runtime.db,
                actor_type="admin_web",
                actor_id="admin",
                actor_name="管理员",
                ip=ip,
                category="auth",
                action="bootstrap_setup",
                status="ok",
            )
            self._send_json(
                200,
                {"ok": True},
                {"Set-Cookie": _cookie_header(self, sid, self.runtime.config.session_ttl_seconds)},
            )
            return

        if path == "/api/login":
            if not self.runtime.has_admin_passcode():
                self._send_json(409, {"error": "not_initialized"})
                return
            if self.runtime.limiter.exceeded((ip, "login"), 8, 90):
                self._send_json(429, {"error": "too many login attempts"})
                return
            code_in = str(body.get("code") or "")
            if not self.runtime.verify_admin(code_in):
                write_audit(
                    self.runtime.db,
                    actor_type="admin_web",
                    actor_id="unknown",
                    actor_name="未认证访问",
                    ip=ip,
                    category="auth",
                    action="login",
                    status="denied",
                )
                self._send_json(401, {"error": "invalid passcode"})
                return
            self.runtime.limiter.clear((ip, "login"))
            self.runtime.drop_session(_session_cookie(self))
            sid = self.runtime.create_session(ip)
            write_audit(
                self.runtime.db,
                actor_type="admin_web",
                actor_id="admin",
                actor_name="管理员",
                ip=ip,
                category="auth",
                action="login",
                status="ok",
            )
            self._send_json(
                200,
                {"ok": True},
                {"Set-Cookie": _cookie_header(self, sid, self.runtime.config.session_ttl_seconds)},
            )
            return

        if path == "/api/logout":
            self.runtime.drop_session(_session_cookie(self))
            self._send_json(200, {"ok": True}, {"Set-Cookie": _cookie_header(self, "", 0)})
            return

        # All /api/admin/* endpoints require an active admin session.
        if not self.runtime.validate_session(_session_cookie(self), ip):
            self._send_json(401, {"error": "unauthorized"})
            return

        try:
            if path in ("/api/admin/system-update", "/api/admin/system-update/check",
                        "/api/admin/system-update/apply", "/api/admin/system-update/trust"):
                updater = self.runtime.hub_updater
                if path.endswith("/check"):
                    updater.check()
                elif path.endswith(("/apply", "/trust")):
                    trust = path.endswith("/trust")
                    job_id = self.runtime.trust_release_source(body) if trust else updater.apply(body)
                    write_audit(self.runtime.db, actor_type="admin_web", actor_id="admin", actor_name="管理员",
                                ip=ip, category="release", action="trust_hub_source" if trust else "update_hub",
                                reason=job_id, status="ok")
                    self._send_json(202, {"id": job_id})
                    return
                feed = self.runtime.remote.release_feed
                state = updater.status(feed.profile if feed else None)
                self._send_json(202 if state["checking"] else 200, state)
                return
            if setting_source or path in ("/api/admin/releases", "/api/admin/releases/refresh"):
                if setting_source:
                    self.runtime.configure_releases(body, ip)
                elif path.endswith("/refresh"):
                    self.runtime.refresh_releases()
                result = self.runtime.release_status()
                self._send_json(202 if result["state"] == "syncing" else 200, result)
                return
            if path == "/api/admin/overview":
                self._send_json(200, self.runtime.overview())
                return

            if path == "/api/admin/remote/overview":
                self._send_json(200, {"ok": True, **self.runtime.remote_overview()})
                return

            if path == "/api/admin/remote/mobile-pair":
                self._send_json(200, self.runtime.remote.mobile_pairing(body))
                return
            if path == "/api/admin/remote/mobile-routes":
                if body:
                    raise ValueError("导出手机线路无需参数。")
                self._send_json(200, self.runtime.remote.mobile_routes(""))
                return
            if path.startswith("/api/admin/remote/nodes/"):
                action = path.removeprefix("/api/admin/remote/nodes/")
                if action == "probe" and self.runtime.limiter.exceeded((ip, "node_probe"), 20, 60):
                    self._send_json(429, {"error": "节点测试过于频繁，请稍后重试。"})
                    return
                self._send_json(200, self.runtime.remote.nodes.admin(action, body, ip))
                return
            if path.startswith("/api/admin/remote/relay/"):
                action = path.removeprefix("/api/admin/remote/relay/")
                result = self.runtime.remote.relay_admin(action, body, ip)
                self._send_json(200, {"ok": True, **result})
                return

            if path == "/api/admin/remote/routes/upsert":
                route = self.runtime.remote.upsert_route(body, ip=ip)
                self._send_json(200, {"ok": True, "route": route})
                return

            if path == "/api/admin/remote/routes/delete":
                deleted = self.runtime.remote.delete_route(body.get("id", body.get("route_id")), ip=ip)
                self._send_json(200, {"ok": deleted})
                return

            if path == "/api/admin/remote/provision":
                provision = self.runtime.remote.issue_provision(
                    device_id=body.get("device_id"), realm_id=body.get("realm_id", self.runtime.config.relay_realm_id),
                    register_code=body.get("register_code"), ttl_sec=body.get("ttl_sec", 900), ip=ip,
                )
                self._send_json(200, {"ok": True, "provision": provision})
                return

            if path == "/api/admin/remote/toggle":
                device = self.runtime.devices.toggle_remote(
                    device_id=body.get("device_id", body.get("id")), enabled=body.get("enabled"),
                    rev=body.get("rev"), admin_ip=ip,
                )
                self.runtime.remote.nodes.changed()
                self._send_json(200, {"ok": True, "device": device})
                return

            if path == "/api/admin/devices/list":
                self._send_json(200, {"devices": self.runtime.devices.list_devices()})
                return

            if path == "/api/admin/devices/provision":
                res = self.runtime.devices.provision_device(
                    name=str(body.get("name") or ""),
                    alias=str(body.get("alias") or ""),
                    note=str(body.get("note") or ""),
                    scopes=body.get("scopes") if isinstance(body.get("scopes"), dict) else None,
                    admin_ip=ip,
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/devices/decide":
                dev = self.runtime.devices.decide_device(
                    device_id=str(body.get("id") or ""),
                    rev=body.get("rev"),
                    action=str(body.get("action") or ""),
                    scopes=body.get("scopes") if isinstance(body.get("scopes"), dict) else None,
                    alias=body.get("alias") if "alias" in body else None,
                    note=body.get("note") if "note" in body else None,
                    admin_ip=ip,
                    replace_duplicate=bool(body.get("replace_duplicate", True)),
                )
                self.runtime.remote.nodes.changed()
                self._send_json(200, {"ok": True, "device": dev})
                return

            if path == "/api/admin/devices/delete":
                ok = self.runtime.devices.delete_device(str(body.get("id") or ""), admin_ip=ip)
                self.runtime.remote.nodes.changed()
                self._send_json(200, {"ok": ok})
                return

            if path == "/api/admin/chats/list":
                res = self.runtime.chats.list_chats(
                    query=str(body.get("q") or ""),
                    project_id=str(body.get("project_id") or ""),
                    device=str(body.get("device") or ""),
                    source=str(body.get("source") or ""),
                    project=str(body.get("project") or ""),
                    completeness=str(body.get("completeness") or ""),
                    archived=str(body.get("archived") or "all"),
                    limit=int(body.get("limit", 30)),
                    offset=int(body.get("offset", 0)),
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/chats/tree":
                res = self.runtime.chats.folder_tree(
                    query=str(body.get("q") or ""),
                    project_id=str(body.get("project_id") or ""),
                    device=str(body.get("device") or ""),
                    source=str(body.get("source") or ""),
                    completeness=str(body.get("completeness") or ""),
                    archived=str(body.get("archived") or "all"),
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/chats/get":
                res = self.runtime.chats.get_chat(
                    str(body.get("chat_key") or ""),
                    mode=str(body.get("mode") or "summary"),
                    start_seq=int(body.get("start_seq", 1)),
                    limit=int(body.get("limit", 50)),
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/chats/action":
                action = str(body.get("action") or "")
                chat_key = str(body.get("chat_key") or "")
                if action == "link_project":
                    self.runtime.chats.link_project(chat_key, str(body.get("project") or ""),
                                                    str(body.get("previous") or ""), str(body.get("project_id") or "").strip())
                    write_audit(self.runtime.db, actor_type="admin_web", actor_id="admin", actor_name="管理员",
                                ip=ip, category="chat", action=action, status="ok")
                    self._send_json(200, {"ok": True})
                    return
                if action == "delete":
                    ok = self.runtime.chats.delete_chat(chat_key)
                    write_audit(
                        self.runtime.db,
                        actor_type="admin_web",
                        actor_id="admin",
                        actor_name="管理员",
                        ip=ip,
                        category="chat",
                        action="delete",
                        target_id=chat_key,
                        target_name=str(body.get("title") or chat_key)[:120],
                        status="ok" if ok else "not_found",
                    )
                    self._send_json(200, {"ok": ok, "deleted": 1 if ok else 0})
                elif action == "delete_folder":
                    res = self.runtime.chats.delete_folder(
                        project=str(body.get("project") or ""),
                        is_unassigned=bool(body.get("is_unassigned", False)),
                        device=str(body.get("device") or ""),
                        source=str(body.get("source") or ""),
                        completeness=str(body.get("completeness") or ""),
                        archived=str(body.get("archived") or "all"),
                    )
                    write_audit(
                        self.runtime.db,
                        actor_type="admin_web",
                        actor_id="admin",
                        actor_name="管理员",
                        ip=ip,
                        category="chat",
                        action="delete_folder",
                        target_name=res["project"],
                        reason=f"device={res['device'] or 'all'}, deleted={res['deleted']}",
                        status="ok",
                    )
                    self._send_json(200, {"ok": True, **res})
                elif action == "delete_batch":
                    keys = body.get("chat_keys")
                    if not isinstance(keys, list):
                        self._send_json(400, {"error": "chat_keys must be a JSON array"})
                        return
                    res = self.runtime.chats.delete_chats(keys)
                    write_audit(
                        self.runtime.db,
                        actor_type="admin_web",
                        actor_id="admin",
                        actor_name="管理员",
                        ip=ip,
                        category="chat",
                        action="delete_batch",
                        target_name=str(body.get("label") or f"{res['deleted']} 条对话")[:120],
                        reason=f"deleted={res['deleted']}",
                        status="ok",
                    )
                    self._send_json(200, {"ok": True, **res})
                elif action in ("archive", "unarchive"):
                    chat = self.runtime.chats.set_archived(chat_key, action == "archive")
                    self._send_json(200, {"ok": True, "chat": chat})
                elif action == "move_folder":
                    chat = self.runtime.chats.move_folder(chat_key, str(body.get("project") or ""))
                    self._send_json(200, {"ok": True, "chat": chat})
                else:
                    self._send_json(400, {"error": "unknown chat action"})
                return

            if path == "/api/admin/vault/stats":
                self._send_json(200, self.runtime.vault.stats())
                return

            if path == "/api/admin/vault/search":
                res = self.runtime.vault.search_entries(
                    query=str(body.get("q") or ""),
                    category=str(body.get("category") or ""),
                    project=str(body.get("project") or ""),
                    policy=str(body.get("policy") or ""),
                    verified_state=str(body.get("verified_state") or ""),
                    include_archived=bool(body.get("include_archived", False)),
                    limit=int(body.get("limit", 50)),
                    offset=int(body.get("offset", 0)),
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/vault/detail":
                res = self.runtime.vault.get_entry_detail(str(body.get("id") or ""))
                self._send_json(200, res)
                return

            confirm_policy = path == "/api/admin/vault/upsert" and "passcode" in body
            if confirm_policy or path in ("/api/admin/vault/grant", "/api/admin/vault/verify-restore"):
                if self.runtime.limiter.exceeded((ip, "login"), 8, 90):
                    self._send_json(429, {"error": "请稍后再试。"})
                    return
                passcode = body.pop("passcode", "")
                if not isinstance(passcode, str) or not self.runtime.verify_admin(passcode):
                    write_audit(self.runtime.db, actor_type="admin_web", actor_id="admin", actor_name="管理员",
                                ip=ip, category="vault", action="confirm_access", status="denied")
                    self._send_json(403, {"error": "管理口令不正确，请重新输入。"})
                    return
                self.runtime.limiter.clear((ip, "login"))
                if not confirm_policy:
                    if path.endswith("/grant"):
                        res = self.runtime.vault.grant(str(body.get("id") or ""), body, ip)
                    else:
                        res = self.runtime.vault.verify_restored_ciphertexts(ip)
                    self._send_json(200, res)
                    return

            if path == "/api/admin/vault/reveal":
                res = self.runtime.vault.read_secret(
                    str(body.get("id") or ""),
                    actor_type="admin_web",
                    actor_id="admin",
                    actor_name="管理员",
                    ip=ip,
                    reason=str(body.get("reason") or "后台查看"),
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/vault/upsert":
                res = self.runtime.vault.upsert_entry(
                    body,
                    actor_type="admin_web",
                    actor_id="admin",
                    actor_name="管理员",
                    ip=ip,
                    is_admin=True,
                    confirm_policy=confirm_policy,
                )
                self._send_json(200, {"ok": True, "entry": res})
                return

            if path == "/api/admin/vault/rollback":
                res = self.runtime.vault.rollback_version(
                    str(body.get("id") or ""),
                    int(body.get("version")),
                    actor_name="管理员",
                    ip=ip,
                )
                self._send_json(200, {"ok": True, "entry": res})
                return

            if path == "/api/admin/vault/delete":
                ok = self.runtime.vault.delete_entry(
                    str(body.get("id") or ""),
                    actor_name="管理员",
                    ip=ip,
                )
                self._send_json(200, {"ok": ok})
                return

            if path == "/api/admin/vault/import":
                rows = body.get("rows")
                if not isinstance(rows, list):
                    self._send_json(400, {"error": "rows must be a JSON array"})
                    return
                res = self.runtime.vault.import_catalog_rows(rows, actor_name="管理员导入", ip=ip)
                self._send_json(200, {"ok": True, **res})
                return

            if path == "/api/admin/audit/list":
                res = list_audit(
                    self.runtime.db,
                    category=str(body.get("category") or ""),
                    target_id=str(body.get("target_id") or ""),
                    actor_id=str(body.get("actor_id") or ""),
                    limit=int(body.get("limit", 80)),
                    offset=int(body.get("offset", 0)),
                )
                self._send_json(200, res)
                return

            if path == "/api/admin/password/change":
                cur = str(body.get("current_code") or "")
                nxt = str(body.get("new_code") or "")
                if not self.runtime.verify_admin(cur):
                    self._send_json(403, {"error": "当前管理口令不正确。"})
                    return
                self.runtime.set_admin_passcode(nxt)
                write_audit(
                    self.runtime.db,
                    actor_type="admin_web",
                    actor_id="admin",
                    actor_name="管理员",
                    ip=ip,
                    category="auth",
                    action="change_password",
                    status="ok",
                )
                self._send_json(200, {"ok": True})
                return

            self._send_json(404, {"error": "not found"})

        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.code})
        except LookupError as exc:
            self._send_json(404, {"error": str(exc)})
        except PermissionError as exc:
            self._send_json(403, {"error": str(exc)})
        except RuntimeError as exc:
            if str(exc) in ("conflict", "version_conflict"):
                self._send_json(409, {"error": str(exc)})
            else:
                self._send_json(500, {"error": "internal error"})
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})

    WebHandler.do_GET = do_GET  # type: ignore[method-assign]
    WebHandler.do_POST = do_POST  # type: ignore[method-assign]
    return WebHandler


class _EvaThreadingHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer that performs TLS handshakes inside worker threads.

    Wrapping the listening socket directly causes ``SSLSocket.accept()`` to run
    ``do_handshake()`` synchronously on the single main accept thread with no
    timeout, allowing a single browser speculative preconnect or dropped tunnel
    packet to freeze the entire server. Moving ``wrap_socket`` into each worker
    thread with bounded handshake/IO timeouts and a thread cap prevents head-of-line
    blocking and protects against container ``pids_limit`` exhaustion.
    """

    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(
        self,
        server_address: tuple[str, int],
        RequestHandlerClass: type[BaseHTTPRequestHandler],
        ssl_context: ssl.SSLContext | None = None,
        handshake_timeout: float = 8.0,
        io_timeout: float = 15.0,
        max_workers: int = 48,
    ) -> None:
        self.ssl_context = ssl_context
        self.handshake_timeout = handshake_timeout
        self.io_timeout = io_timeout
        self._worker_sem = threading.BoundedSemaphore(max_workers)
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._worker_sem.acquire(timeout=2.0):
            self.shutdown_request(request)
            return
        try:
            t = threading.Thread(
                target=self.process_request_thread,
                args=(request, client_address),
                daemon=True,
            )
            t.start()
        except Exception:
            self._worker_sem.release()
            self.shutdown_request(request)

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        conn = request
        try:
            try:
                conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            if self.ssl_context is not None:
                conn.settimeout(self.handshake_timeout)
                conn = self.ssl_context.wrap_socket(
                    conn,
                    server_side=True,
                    do_handshake_on_connect=True,
                )
            conn.settimeout(self.io_timeout)
            self.finish_request(conn, client_address)
        except (
            ssl.SSLError,
            TimeoutError,
            socket.timeout,
            BrokenPipeError,
            ConnectionResetError,
            ConnectionAbortedError,
            OSError,
        ):
            # Normal for browser speculative preconnects, self-signed warning aborts, or flaky tunnels.
            pass
        except Exception:
            self.handle_error(conn, client_address)
        finally:
            try:
                self.shutdown_request(conn)
            finally:
                self._worker_sem.release()


class EvaHubServer:
    """Lifecycle wrapper for the three independent listeners."""

    def __init__(self, config: HubConfig) -> None:
        self.config = config
        self.runtime = HubRuntime(config)
        self.relay_server = self.runtime.relay_server
        self.relay_port = 0
        self.mcp_server: _EvaThreadingHTTPServer | None = None
        self.web_server: _EvaThreadingHTTPServer | None = None
        self._threads: list[threading.Thread] = []
        self._lifetime = ExitStack()

    def _build_ssl_context(self) -> ssl.SSLContext | None:
        if not self.config.use_tls:
            return None
        hosts = (self.config.zerotier_host, self.config.lan_host, *self.config.private_ips)
        if self.config.relay_tls and not self.config.relay_cert:
            hosts += (urlsplit(self.config.relay_public_url).hostname or "",)
        if not self.config.tls_cert_path and not self.config.tls_key_path:
            ensure_self_signed_tls(
                self.config.effective_cert_path,
                self.config.effective_key_path,
                hosts,
            )
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(
            certfile=str(self.config.effective_cert_path),
            keyfile=str(self.config.effective_key_path),
        )
        return ctx

    def start_relay(self, port: int | None = None) -> int:
        """An explicit port of zero requests an ephemeral port, useful for isolated tests."""
        if not self.relay_server.running:
            self.relay_port = self.relay_server.start(port)
        return self.relay_port

    def start(self) -> tuple[int, int]:
        ssl_ctx = self._build_ssl_context()
        mcp_srv = _EvaThreadingHTTPServer(
            (self.config.bind_host, self.config.mcp_port),
            _make_mcp_handler(self.runtime),
            ssl_context=ssl_ctx,
            handshake_timeout=8.0,
            io_timeout=25.0,
            max_workers=48,
        )
        web_srv = _EvaThreadingHTTPServer(
            (self.config.bind_host, self.config.web_port),
            _make_web_handler(self.runtime),
            ssl_context=ssl_ctx,
            handshake_timeout=8.0,
            io_timeout=15.0,
            max_workers=48,
        )
        self.mcp_server = mcp_srv
        self.web_server = web_srv
        # Short request connections must not repeatedly create/unlink SQLite's
        # WAL and SHM files. Hold no read transaction or cursor between calls.
        anchor = self._lifetime.enter_context(self.runtime.db.connect(check_same_thread=False))
        anchor.execute("SELECT count(*) FROM sqlite_schema").fetchone()
        for name, srv in (("eva-hub-mcp", mcp_srv), ("eva-hub-web", web_srv)):
            t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.25}, name=name, daemon=True)
            t.start()
            self._threads.append(t)
        if self.config.relay_port:
            try:
                self.start_relay()
            except Exception:
                self.stop()
                raise
        self.runtime.remote.nodes.changed()
        self.runtime.refresh_releases(initial=True)
        return mcp_srv.server_address[1], web_srv.server_address[1]

    def stop(self) -> None:
        self.runtime.remote.nodes.stop()
        self.relay_server.stop()
        for srv in (self.mcp_server, self.web_server):
            if srv is not None:
                srv.shutdown()
                srv.server_close()
        for t in self._threads:
            t.join(timeout=3.0)
        self._threads.clear()
        try:
            self.runtime.devices.flush_activity()
        finally:
            with self.runtime.devices.live.lock:
                self.runtime.devices.live.heartbeats.clear()
            self._lifetime.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="EVA Hub")
    parser.add_argument("--relay-only", action="store_true", help="Serve only the Remote HTTP/WebSocket listener")
    args = parser.parse_args()
    os.umask(0o077)
    cfg = HubConfig.from_env()
    if args.relay_only:
        if not 0 < cfg.relay_port <= 65535:
            parser.error("--relay-only requires EVA_HUB_RELAY_PORT between 1 and 65535")
        db = Database(cfg.db_path)
        db.init()
        server = RemoteRelayServer(cfg, initialize_relay_store(db, cfg))
        server.start()
        print(f"[EVA Hub v{__version__}] Relay only, port {server.port}", flush=True)
    else:
        server = EvaHubServer(cfg)
        mcp_port, web_port = server.start()
        scheme = "https" if cfg.use_tls else "http"
        print(
            f"[EVA Hub v{__version__}] Unified MCP: {scheme}://{cfg.bind_host}:{mcp_port}/mcp | "
            f"Web Console: {scheme}://{cfg.bind_host}:{web_port} | "
            f"Relay: {server.relay_port or 'disabled'}",
            flush=True,
        )
    stop_event = threading.Event()

    def _on_signal(_signum: int, _frame: Any) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)
    try:
        while not stop_event.is_set():
            stop_event.wait(1.0)
    finally:
        server.stop()


if __name__ == "__main__":
    main()
