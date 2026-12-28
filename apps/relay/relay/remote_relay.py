"""Native Remote HTTP API and lifecycle for the isolated relay listener."""
from __future__ import annotations

import asyncio
import base64
import hmac
import ipaddress
import json
import os
import re
import secrets
import ssl
import threading
import time
import uuid
from concurrent.futures import Future
from typing import Any, BinaryIO, Callable, Protocol
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import node
from .config import RelayConfig
from .crypto import sha256_hex
from .db import Database
from .remote_relay_gateway import Gateway
from .remote_relay_protocol import MAX_RELAY_FRAME_BYTES, parse_wire_json
from .remote_relay_store import (
    MAX_DEVICE_NAME_LENGTH,
    ApiError,
    RemoteRelayStore,
    validate_descriptor,
    validate_device_id,
    validate_token,
)
from .ws_transport import HttpServer, Request, WsConnection, respond, response_head

_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                               "img-src 'self' data:; connect-src 'self'; base-uri 'none'; "
                               "frame-ancestors 'none'; form-action 'self'",
    "Content-Type": "application/json; charset=utf-8",
}
_SESSION_SECONDS = 8 * 3600


def initialize_relay_store(db: Database, config: RelayConfig) -> RemoteRelayStore:
    store = RemoteRelayStore(db)
    if not isinstance(config, RelayConfig):
        if config.relay_import_state and Path(config.relay_import_state).is_file():
            store.import_legacy_state_json(Path(config.relay_import_state))
        if config.relay_account and config.relay_password and not store.account:
            store.set_account(config.relay_account, config.relay_password)
    return store


def _host(host: str) -> str:
    return f"[{host}]" if ":" in host else host


def _origin(config: RelayConfig, port: int) -> str:
    scheme = "https" if config.relay_tls else "http"
    host = config.relay_bind_host if isinstance(config, RelayConfig) else config.zerotier_host or config.bind_host
    value = config.relay_public_url or f"{scheme}://{_host(host)}:{port}"
    return _normalize_origin(value)


def _normalize_origin(value: str) -> str:
    try:
        url = urlsplit(value)
        if (url.scheme in ("http", "https") and url.hostname and url.username is None
                and url.path in ("", "/") and not re.search(r"[\\?#\s\x00-\x1f\x7f]", value)
                and url.port != 0 and not url.netloc.endswith(":")):
            default = 443 if url.scheme == "https" else 80
            suffix = f":{url.port}" if url.port and url.port != default else ""
            return f"{url.scheme}://{_host(url.hostname.encode('idna').decode())}{suffix}"
    except ValueError:
        pass
    raise ValueError("EVA_PUBLIC_URL must be an HTTP(S) origin")


def _private_ip(value: str) -> bool:
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        return False
    if ip.is_loopback:
        return True
    if ip.version == 6:
        return ip in ipaddress.ip_network("fc00::/7")
    # Use the same private/VPN ranges as the Hub installer.
    first, second, _, _ = ip.packed
    return (first == 10 or (first == 172 and 16 <= second <= 31)
            or (first == 192 and second == 168) or (first == 100 and 64 <= second <= 127))


def relay_origins(config: RelayConfig, port: int) -> tuple[str, ...]:
    """Keep aliases explicitly bound to their requested Host, including WebSocket upgrades."""
    primary = _origin(config, port)
    if isinstance(config, RelayConfig) and config.relay_origins:
        origins = tuple(dict.fromkeys([primary, *map(_normalize_origin, config.relay_origins)]))
        if (len(origins) > 16 or len({urlsplit(v).netloc for v in origins}) != len(origins)
                or any(v.startswith("http:") and not _private_ip(urlsplit(v).hostname) for v in origins)):
            raise ValueError("Use up to 16 unique HTTPS or private IP relay origins.")
        return origins
    addresses = getattr(config, "private_ips", ())
    if len(addresses) < 2 or config.relay_tls:
        return (primary,)
    url = urlsplit(primary)
    if url.scheme != "http" or url.hostname != addresses[0] or (url.port or 80) != port:
        return (primary,)
    suffix = f":{port}" if port != 80 else ""
    return tuple(f"http://{address}{suffix}" for address in addresses)


def _ip(value: str) -> str:
    try:
        if "%" not in value:
            addr = ipaddress.ip_address(value)
            return str(getattr(addr, "ipv4_mapped", None) or addr)
    except ValueError:
        pass
    raise ApiError("INVALID_MESSAGE")


def _tls(config: RelayConfig) -> ssl.SSLContext | None:
    if not isinstance(config, RelayConfig):
        if not config.relay_tls:
            return None
        if bool(config.relay_cert) != bool(config.relay_key):
            raise ValueError("Set both relay certificate and key")
        cert = config.relay_cert or config.effective_cert_path
        key = config.relay_key or config.effective_key_path
        if not config.relay_cert and not config.tls_cert_path and not config.tls_key_path:
            from eva_hub.crypto import ensure_self_signed_tls
            ensure_self_signed_tls(cert, key, (config.zerotier_host, config.lan_host, *config.private_ips,
                                              urlsplit(config.relay_public_url).hostname or ""))
    elif not config.relay_cert and not config.relay_key:
        return None
    elif not config.relay_cert or not config.relay_key:
        raise ValueError("Set both EVA_CERT and EVA_KEY")
    else:
        cert, key = config.relay_cert, config.relay_key
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert, key)
    return context


def _validate_ice(config: RelayConfig) -> None:
    for scheme, urls in (("stun", config.relay_stun_urls), ("turn", config.relay_turn_urls)):
        if any(not re.fullmatch(scheme + r"s?:\S+", url, re.IGNORECASE) for url in urls):
            raise ValueError(f"Invalid relay {scheme.upper()} URL")
    secret = bool(config.relay_turn_secret)
    user, password = bool(config.relay_turn_username), bool(config.relay_turn_password)
    if user != password or (secret and user) or bool(config.relay_turn_urls) != (secret or user):
        raise ValueError("TURN requires URLs and either a secret or a static username/password pair")
    if not 60 <= config.relay_turn_ttl_seconds <= 3600:
        raise ValueError("TURN TTL must be between 60 and 3600 seconds")


def build_ice_servers(config: RelayConfig, device_id: str) -> list[dict]:
    result = []
    for turn, urls in ((False, config.relay_stun_urls), (True, config.relay_turn_urls)):
        if not urls:
            continue
        item = {"urls": urls[0] if len(urls) == 1 else list(urls)}
        if turn:
            username, credential = config.relay_turn_username, config.relay_turn_password
            if config.relay_turn_secret:
                username = f"{int(time.time()) + config.relay_turn_ttl_seconds}:{device_id}"
                mac = hmac.digest(config.relay_turn_secret.encode(), username.encode(), "sha1")
                credential = base64.b64encode(mac).decode("ascii")
            item.update(username=username, credential=credential)
        result.append(item)
    return result


def _body(request: Request, *keys: str) -> dict:
    if not request.headers.get("content-type", "").lower().startswith("application/json"):
        raise ApiError("INVALID_MESSAGE", 415)
    value = parse_wire_json(request.body)
    if not isinstance(value, dict) or (keys and value.keys() != set(keys)):
        raise ApiError("INVALID_MESSAGE")
    return value


def _string(value: Any, maximum: int) -> str:
    # JS string limits count UTF-16 code units unless a schema specifies UTF-8 bytes.
    if not isinstance(value, str) or not 1 <= len(value.encode("utf-16-le")) // 2 <= maximum:
        raise ApiError("INVALID_MESSAGE")
    return value


def _session_key(request: Request) -> str:
    auth = request.headers.get("authorization")
    if auth:
        return sha256_hex(auth[7:] if auth.startswith("Bearer ") else "")
    match = re.search(r"(?:^|;\s*)dsh_session=([A-Za-z0-9_-]+)", request.headers.get("cookie", ""))
    return sha256_hex(match[1] if match else "")


def _json(writer: asyncio.StreamWriter, status: int, data: dict, headers: dict) -> None:
    respond(writer, status, json.dumps(data, separators=(",", ":")).encode(), {**_HEADERS, **headers})


class MobileUpdates(Protocol):
    profile: dict[str, str]

    @property
    def android(self) -> dict | None: ...

    def open_apk(self) -> BinaryIO | None: ...


class RemoteRelayServer:
    """One asyncio loop owns sockets, sessions, rate limits and the signaling graph."""

    def __init__(self, config: RelayConfig, store: RemoteRelayStore, *, updates: MobileUpdates | None = None,
                 refresh_updates: Callable[[], int] | None = None) -> None:
        self.config, self.store = config, store
        self.updates = updates
        self.refresh_updates = refresh_updates
        # Only the Hub's embedded relay can publish the account's network map.
        self.mobile_routes: Callable[[str], dict] | None = None
        self.bind_host = config.relay_bind_host or getattr(config, "bind_host", "127.0.0.1")
        self.port = 0
        self.public_url = ""
        self.running = False
        self.sessions: dict[str, tuple[float, str]] = {}
        self.limits: dict[str, tuple[float, int]] = {}
        self._ready: Future[int] = Future()
        self._thread = threading.Thread(target=self._run, name="eva-remote-relay", daemon=True)

    def start(self, port: int | None = None) -> int:
        self.port = self.config.relay_port if port is None else port
        self._thread.start()
        return self._ready.result()

    def _run(self) -> None:
        try:
            asyncio.run(self._serve())
        except Exception as exc:
            if not self._ready.done():
                self._ready.set_exception(exc)
            else:
                raise

    async def _serve(self) -> None:
        cfg = self.config
        _validate_ice(cfg)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", cfg.relay_realm_id):
            raise ValueError("Invalid EVA_REALM_ID")
        try:
            self.trusted = {_ip(ip.strip()) for ip in cfg.relay_trusted_proxy_ips}
        except ApiError:
            raise ValueError("Expected bare IP addresses in EVA_TRUSTED_PROXY_IPS") from None
        self._loop = asyncio.get_running_loop()
        self._stop = asyncio.Event()
        self._login_slots = asyncio.Semaphore(2)
        self._download_slots = asyncio.Semaphore(4)
        self.gateway = Gateway(self.store, cfg)
        server = HttpServer(self._handle, self._error)
        self.port = await server.start(self.bind_host, self.port, _tls(cfg))
        try:
            origins = relay_origins(cfg, self.port)
            self.public_url = origins[0]
            self._origins = {urlsplit(value).netloc: value for value in origins}
            self.store.on_invalidate = self.disconnect_device
            self.running = True
            self._ready.set_result(self.port)
            await self._stop.wait()
        finally:
            self.running = False
            self.store.on_invalidate = lambda device_id: None
            self.gateway.shutdown()
            await server.close_all()

    def stop(self) -> None:
        if self.running:
            self._loop.call_soon_threadsafe(self._stop.set)
        if self._thread.ident is not None:
            self._thread.join()

    def disconnect_device(self, device_id: str, code: str = "AUTH_INVALID") -> None:
        if self.running:
            if threading.current_thread() is self._thread:
                self.gateway.disconnect_device(device_id, code)
            else:
                self._loop.call_soon_threadsafe(self.gateway.disconnect_device, device_id, code)

    def snapshot(self) -> dict:
        result = {"running": self.running, "bind_host": self.bind_host, "port": self.port,
                  "public_url": self.public_url, "realm_id": self.config.relay_realm_id,
                  "online_hosts": 0, "online_clients": 0, "active_tunnels": 0, "online_device_ids": []}
        if not self.running:
            return result
        if len(self._origins) > 1:
            result["private_urls"] = list(self._origins.values())
        if threading.current_thread() is self._thread:
            return {**result, **self.gateway.snapshot()}
        future: Future[dict] = Future()
        try:
            self._loop.call_soon_threadsafe(lambda: future.set_result(self.gateway.snapshot()))
            result.update(future.result(timeout=3))
        except (RuntimeError, TimeoutError):
            result["running"] = False
        return result

    def _rate(self, key: str, maximum: int) -> None:
        now = time.monotonic()
        while self.limits:
            first = next(iter(self.limits))
            if self.limits[first][0] >= now:
                break
            del self.limits[first]
        if key not in self.limits and len(self.limits) >= 4096:
            raise ApiError("RATE_LIMITED", 429)
        until, count = self.limits.get(key, (now + 60, 0))
        if count >= maximum:
            raise ApiError("RATE_LIMITED", 429)
        self.limits[key] = (until, count + 1)

    def _client_address(self, request: Request) -> str:
        peer = _ip(request.remote_address)
        if peer not in self.trusted:
            return peer
        forwarded = [v for k, v in request.raw_headers if k.lower() == "x-forwarded-for"]
        if len(forwarded) != 1:
            raise ApiError("INVALID_MESSAGE")
        return _ip(forwarded[0])

    def _error(self, writer: asyncio.StreamWriter, status: int, code: str = "") -> None:
        code = code or ("FRAME_TOO_LARGE" if status == 413 else "INVALID_MESSAGE")
        self.gateway.trace_stage("http.error", code=code, status=status)
        _json(writer, status, {"error": {"code": code, "message": code, "requestId": str(uuid.uuid4()),
                                         "retryable": status == 429 or status >= 500}},
              {"Retry-After": "60"} if status == 429 else {})

    def _request_origin(self, req: Request) -> str | None:
        # For multiple direct listeners, an Origin on one IP cannot act as another.
        # A single public URL retains the existing reverse-proxy behavior.
        if len(self._origins) == 1:
            return self.public_url
        return self._origins.get(req.headers["host"])

    async def _handle(self, req: Request, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        origin = req.headers.get("origin")
        expected = self._request_origin(req)
        if "upgrade" in req.headers:
            url = urlsplit(expected) if expected else None
            native = (url and url.port and origin == f"{url.scheme}://{_host(url.hostname)}"
                      and req.headers.get("x-dsh-native-origin") == expected)
            if (req.target != "/ws/v1/connect" or len(self.gateway.sockets) >= 256
                    or (origin and origin != expected and not native)):
                self.gateway.trace_stage("http.error", status=403)
                respond(writer, 403, b"", {})
                return
            ws = WsConnection.upgrade(req, reader, writer, MAX_RELAY_FRAME_BYTES)
            await self.gateway.handle(ws, req.remote_address)
            return

        headers: dict[str, str] = {}
        try:
            if (origin and origin != expected) or req.headers.get("sec-fetch-site") == "cross-site":
                raise ApiError("AUTH_INVALID", 403)
            if req.method == "GET" and req.target == "/":
                respond(writer, 200, b'<!doctype html><meta charset="utf-8"><title>EVA Remote</title>'
                        b'<h1>EVA Remote</h1><p>Private relay. Enter this server address on the computer and phone.</p>',
                        {**_HEADERS, "Content-Type": "text/html; charset=utf-8"})
                return
            if req.method == "GET" and req.target in (
                "/updates/source.json", "/updates/android.json", "/updates/android.json?refresh=1",
                "/updates/eva-remote.apk",
            ):
                await self._android_update(req, writer)
                return
            data = await self._route(req, headers)
            _json(writer, 200, data, headers)
        except ApiError as exc:
            self._error(writer, exc.status, exc.code)
        except UnicodeError:
            self._error(writer, 400)
        except Exception:  # noqa: BLE001
            # Neither parser exceptions nor request data may reach the event loop's logger.
            self._error(writer, 500, "INTERNAL_ERROR")

    async def _android_update(self, req: Request, writer: asyncio.StreamWriter) -> None:
        # Authenticate before sharing a profile or starting any fallback downloads.
        updates = self.updates
        if updates is None and req.target != "/updates/source.json":
            raise ApiError("NOT_FOUND", 404)
        self._rate("update:" + self._client_address(req), 60)
        device = self._device_auth(req)["descriptor"]
        if device["role"] != "client":
            raise ApiError("AUTH_INVALID", 403)
        if req.target == "/updates/source.json":
            _json(writer, 200, updates.profile if updates else {"provider": "disabled"}, {})
            return
        if req.target.endswith("?refresh=1") and self.refresh_updates:
            status = await asyncio.to_thread(self.refresh_updates)
            if status == 202:
                _json(writer, 202, {"state": "syncing"}, {})
                return
            if status != 200:
                raise ApiError("UPDATE_UNAVAILABLE", 503)
            updates = self.updates
        if updates is None:
            raise ApiError("NOT_FOUND", 404)
        info = updates.android
        if not info:
            raise ApiError("NOT_FOUND", 404)
        if req.target != "/updates/eva-remote.apk":
            _json(writer, 200, {
                "schemaVersion": 1, "packageId": "app.eva.remote.clean",
                "versionName": info["version"], "versionCode": info["version_code"],
                "sizeBytes": info["size_bytes"], "sha256": info["sha256"].lower(),
                "apkUrl": "/updates/eva-remote.apk", "releaseNotes": "",
            }, {})
            return
        self._rate("apk:" + device["deviceId"], 6)
        if self._download_slots.locked():
            raise ApiError("RATE_LIMITED", 429)
        async with self._download_slots:
            handle = await asyncio.to_thread(updates.open_apk)
            if handle is None:
                raise ApiError("NOT_FOUND", 404)
            with handle:
                size = os.fstat(handle.fileno()).st_size
                writer.write(response_head(200, size, {
                    **_HEADERS, "Content-Type": "application/vnd.android.package-archive",
                    "Content-Disposition": 'attachment; filename="eva-remote.apk"',
                }))
                try:
                    async with asyncio.timeout(300):
                        await writer.drain()
                        await asyncio.get_running_loop().sendfile(writer.transport, handle, count=size)
                except (OSError, RuntimeError):
                    # A partially sent binary response must never have JSON appended.
                    writer.transport.abort()

    def _session(self, req: Request) -> str | None:
        expires, revision = self.sessions.get(_session_key(req), (0, ""))
        return revision if expires > time.time() and revision == self.store.account_revision else None

    def _account_auth(self, req: Request) -> str:
        revision = self._session(req)
        if not revision:
            raise ApiError("ACCOUNT_AUTH_REQUIRED", 401)
        return revision

    def _device_auth(self, req: Request) -> dict:
        auth = req.headers.get("authorization", "")
        if not auth.startswith("Bearer "):
            raise ApiError("AUTH_REQUIRED", 401)
        return self.store.authenticate(auth[7:])

    def _cookie(self, value: str, age: int) -> str:
        secure = "; Secure" if self.public_url.startswith("https:") else ""
        return f"dsh_session={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={age}{secure}"

    def _profile(self) -> dict:
        account = self.store.account
        return {"account": account, "profile": {"displayName": account}, "isAdmin": False}

    async def _login(self, req: Request, headers: dict) -> dict:
        credentials = _body(req, "email", "password")
        email = _string(credentials["email"], 254)
        password = _string(credentials["password"], 1024)
        # Keep memory-hard verification bounded and off the heartbeat loop.
        async with self._login_slots:
            revision = self.store.account_revision
            if (not await asyncio.to_thread(self.store.verify_account, email, password)
                    or revision != self.store.account_revision):
                raise ApiError("AUTH_INVALID", 401)
        now = time.time()
        self.sessions = {k: v for k, v in self.sessions.items() if v[0] > now and v[1] == revision}
        if len(self.sessions) >= 256:
            raise ApiError("RATE_LIMITED", 429)
        token = secrets.token_urlsafe(32)
        expires = now + _SESSION_SECONDS
        self.sessions[sha256_hex(token)] = (expires, revision)
        headers["Set-Cookie"] = self._cookie(token, _SESSION_SECONDS)
        return {**self._profile(), "token": token, "expiresAt": int(expires * 1000)}

    def _descriptor(self, record: dict, membership: str = "") -> dict:
        device = record["descriptor"]
        device_id = device["deviceId"]
        digest = self.gateway.attention_digest(device_id)
        return {**device, "membershipId": membership or "account:" + sha256_hex(self.store.account)[:16],
                "online": device_id in self.gateway.peers, "lastSeenAt": record["lastSeenAt"],
                **({"attentionDigest": digest} if digest is not None else {})}

    def _register(self, req: Request, method: str) -> dict:
        source = revision = None
        if method == "register":
            revision = self._account_auth(req)
        elif method == "register-owned-role":
            source = self._device_auth(req)["descriptor"]
        coded = method == "register-with-code"
        body = _body(req, "v", "device", "code") if coded else _body(req, "v", "device")
        if type(body["v"]) is not int or body["v"] != 1:
            raise ApiError("INVALID_MESSAGE")
        device = validate_descriptor(body["device"])
        if coded:
            return self.store.register_with_code(_string(body["code"], 4096), device,
                                                 require_node=isinstance(self.config, RelayConfig))
        if source and (source["deviceId"] == device["deviceId"] or source["role"] == device["role"]):
            raise ApiError("INVALID_MESSAGE", 409)
        return self.store.register(device, account_revision=revision,
                                   source_token=req.headers["authorization"][7:] if source else None)

    async def _route(self, req: Request, headers: dict) -> dict:
        path, _, query = req.target.partition("?")
        method = req.method
        if method == "GET" and path in ("/health", "/healthz", "/ready"):
            return {"status": "ok"}
        client = self._client_address(req)
        self._rate("api:" + client, 240)
        if (isinstance(self.config, RelayConfig) and method == "POST"
                and path in ("/api/v1/node/pair", "/api/v1/node/sync", "/api/v1/node/update",
                             "/api/v1/devices/register-with-code")):
            # Never accept an account cookie for management. Public TLS can
            # terminate at a reverse proxy on a trusted private network.
            if not self.config.relay_tls and not _private_ip(_ip(req.remote_address)):
                raise ApiError("AUTH_INVALID", 403)
            if req.target != path:
                raise ApiError("INVALID_MESSAGE")
            if path == "/api/v1/node/pair":
                self._rate("pair:" + client, 12)
                return node.pair(self.store, _body(req))
            if path == "/api/v1/node/sync":
                return node.sync(self.store, req.headers.get("authorization", ""), _body(req))
            if path == "/api/v1/node/update":
                return node.update(self.store, req.headers.get("authorization", ""), _body(req))
            with self.store.db.connect() as db:
                if not self.store.is_managed_node(db):
                    raise ApiError("METHOD_NOT_FOUND", 404)
            return self._register(req, "register-with-code")
        if method == "POST" and path == "/api/v1/auth/login":
            self._rate("login:" + client, 20)
            return await self._login(req, headers)
        if method == "GET" and path == "/api/v1/auth/me":
            self._account_auth(req)
            return self._profile()
        if method == "POST" and path == "/api/v1/auth/logout":
            self.sessions.pop(_session_key(req), None)
            headers["Set-Cookie"] = self._cookie("", 0)
            return {"status": "ok"}
        if method == "POST" and req.target == "/api/v1/mobile-routes" and self.mobile_routes is not None:
            if self._device_auth(req)["descriptor"]["role"] != "client":
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            nonce = _string(_body(req, "nonce")["nonce"], 22)
            # Canonical unpadded base64url of 16 bytes, including zero trailing pad bits.
            if not re.fullmatch(r"[A-Za-z0-9_-]{21}[AQgw]", nonce):
                raise ApiError("INVALID_MESSAGE")
            try:
                return await asyncio.to_thread(self.mobile_routes, nonce)
            except ValueError:
                raise ApiError("ROUTES_UNAVAILABLE", 503) from None
        if method == "GET" and path in ("/api/v1/account/devices", "/api/v1/devices"):
            account = path == "/api/v1/account/devices"
            if account:
                self._account_auth(req)
            elif self._device_auth(req)["descriptor"]["role"] != "client":
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            membership = "account:" + sha256_hex(self.store.account)[:16]
            items = [self._descriptor(d, membership) for d in self.store.list_active()
                     if account or d["descriptor"]["role"] == "host"]
            if account:
                return {"items": items, "serverUrl": self._request_origin(req) or self.public_url, "transport": "relay"}
            for item in items:
                item.pop("identityKey")
            return {"items": items, "nextCursor": None}

        target = re.fullmatch(r"/api/v1/account/devices/([^/]+)", path)
        if target and method == "PATCH":
            revision = self._session(req)
            if not revision and self._device_auth(req)["descriptor"]["role"] != "client":
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            if self.store.get(target[1])["descriptor"]["role"] != "host":
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            name = _string(_body(req).get("name"), 16384).strip()
            if not name or len(name.encode()) > MAX_DEVICE_NAME_LENGTH:
                raise ApiError("INVALID_MESSAGE")
            self.store.rename(target[1], name, account_revision=revision,
                              source_token=None if revision else req.headers["authorization"][7:])
            return {"name": name}
        if target and method == "DELETE":
            self.store.revoke(target[1], account_revision=self._account_auth(req))
            return {"status": "revoked"}

        if method == "POST" and path == "/api/v1/devices/register":
            return self._register(req, "register")
        if method == "POST" and not isinstance(self.config, RelayConfig):
            grant = re.fullmatch(r"/api/v1/devices/(register-owned-role|register-with-code)", path)
            if grant:
                return self._register(req, grant[1])
        if method == "GET" and path == "/api/v1/auth/oauth/providers":
            return {"items": []}
        if method == "POST" and path == "/api/v1/auth/refresh":
            data = _body(req, "deviceId", "refreshToken")
            return self.store.refresh(validate_device_id(data["deviceId"]), validate_token(data["refreshToken"]))
        if method == "DELETE" and path == "/api/v1/devices/self":
            self.store.revoke(self._device_auth(req)["descriptor"]["deviceId"],
                              source_token=req.headers["authorization"][7:])
            return {"status": "revoked"}
        if method == "GET" and re.fullmatch(r"/api/v1/routing/hosts/[^/]+", path):
            self._device_auth(req)
            return {"lane": "standard"}
        if method == "GET" and path == "/api/v1/me":
            return self._descriptor(self._device_auth(req))
        if method == "GET" and path == "/api/v1/turn/credentials":
            device_id = self._device_auth(req)["descriptor"]["deviceId"]
            link = _string(parse_qs(query, keep_blank_values=True).get("connection_id", [""])[0], 128)
            if not self.gateway.authorize_ice(device_id, link):
                raise ApiError("CONNECTION_NOT_FOUND", 404)
            servers = build_ice_servers(self.config, device_id)
            self.gateway.trace_stage("turn.credentials", self.gateway.peers.get(device_id), status=200)
            return {"iceServers": servers}

        rename = re.fullmatch(r"/api/v1/devices/([^/]+)/name", path)
        if method == "POST" and rename:
            revision = self._account_auth(req)
            name = _string(_body(req).get("name"), 16384).strip()
            self.store.rename(rename[1], _string(name, 80), account_revision=revision)
            return self._descriptor(self.store.get(rename[1]))
        get = re.fullmatch(r"/api/v1/devices/([^/]+)(/presence)?", path)
        if method == "GET" and get:
            source = self._device_auth(req)
            record = self.store.get(get[1])
            if source["descriptor"]["role"] == record["descriptor"]["role"]:
                raise ApiError("MEMBERSHIP_REQUIRED", 403)
            item = self._descriptor(record)
            if get[2]:
                return {k: item[k] for k in ("deviceId", "online", "lastSeenAt", "attentionDigest") if k in item}
            peer = self.gateway.peers.get(source["descriptor"]["deviceId"])
            self.gateway.trace_stage("device.get", peer, status=200)
            return item
        raise ApiError("METHOD_NOT_FOUND", 404)
