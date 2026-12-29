"""EVA Remote control plane. The Hub distributes configuration, never runs the host."""
from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import os
import re
import secrets
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, BinaryIO, Iterator
from urllib.parse import urlencode, urlsplit

from cryptography import x509
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from .config import HubConfig, node_address
from .crypto import VaultCipher, sha256_hex
from .db import Database
from .release_feed import ReleaseFeed
from .relay_nodes import RelayNodes
from .devices import LiveDeviceState, now_ts, public_remote, write_audit
from relay.remote_relay import RemoteRelayServer, _normalize_origin, relay_origins
from relay.remote_relay_store import MAX_DEVICE_NAME_LENGTH, RemoteRelayStore, validate_device_id


ROUTE_KINDS = ("lan", "zerotier", "public", "relay")
SERVICE_MODES = ("windows_service", "user_daemon", "legacy_harness", "none")
STATES = ("disabled", "not_installed", "connecting", "online", "degraded", "offline", "busy", "updating", "error")
PERSISTED_HEARTBEAT_FIELDS = ("installed", "service_mode", "client_version", "remote_version",
                              "host_device_id", "host_fingerprint", "last_error")
REMOTE_BUNDLE = "eva-remote-bundle.zip"
RUNTIME_BUNDLE = "node-win-x64.zip"
CLIENT_EXE = "EVA-Hub-Connect.exe"
BUNDLE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.zip")


def _text(value: Any, field: str, limit: int, *, required: bool = False) -> str:
    if not isinstance(value, str) or len(value) > limit or "\x00" in value:
        raise ValueError(f"{field} 必须是长度不超过 {limit} 的文本。")
    value = value.strip()
    if required and not value:
        raise ValueError(f"{field} 不能为空。")
    return value


def _identifier(value: Any, field: str) -> str:
    value = _text(value, field, 64)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}", value):
        raise ValueError(f"{field} 格式不正确。")
    return value


def _integer(value: Any, field: str, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{field} 必须是 {low} 到 {high} 之间的整数。")
    return value


def _flag(value: Any, field: str) -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"{field} 必须是布尔值。")
    return value


def _endpoint(value: Any) -> str:
    endpoint = _text(value, "endpoint", 2048, required=True)
    if "://" not in endpoint:
        host, port = node_address(endpoint)
        return "https://" + host + (f":{port}" if port and port != 443 else "")
    try:
        url = urlsplit(endpoint)
        if (url.scheme in ("http", "https") and url.hostname and url.username is None
                and url.port != 0 and not url.netloc.endswith(":")
                and not re.search(r"[\s\x00-\x1f\x7f\\?#]", endpoint)
                and re.fullmatch(r"(?:[\w-]+(?:\.[\w-]+)*\.?|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?", url.netloc)):
            return endpoint.rstrip("/")
    except ValueError:
        pass
    raise ValueError("请输入有效的 HTTP 或 HTTPS 线路地址，不能包含凭据、查询参数或片段。")


def _ca_pem(value: Any) -> str:
    pem = _text(value, "ca_pem", 65536)
    if not pem:
        return ""
    # The PEM parser tolerates unrelated blocks. Never store or redistribute private keys.
    blocks = re.findall(r"-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----", pem)
    if not blocks or "".join("".join(blocks).split()) != "".join(pem.split()):
        raise ValueError("CA PEM 只能包含证书。")
    try:
        for block in blocks:
            cert = x509.load_pem_x509_certificate(block.encode("ascii"))
            if not cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca:
                raise ValueError
    except (ValueError, x509.ExtensionNotFound, x509.DuplicateExtension):
        raise ValueError("CA PEM 不是有效的 CA 证书。") from None
    return "\n".join(blocks) + "\n"


def _transport_ok(route: dict) -> bool:
    # Same literal-address policy as the Windows Host. DNS is never resolved here.
    endpoint = urlsplit(route["endpoint"])
    if endpoint.scheme == "https":
        return True
    if endpoint.scheme != "http" or route["ca_pem"]:
        return False
    if endpoint.hostname in ("localhost", "127.0.0.1", "::1"):
        return True
    if not route["allow_http"]:
        return False
    try:
        address = ipaddress.ip_address(endpoint.hostname)
    except ValueError:
        return False
    if address.version == 6:
        return address in ipaddress.ip_network("fc00::/7") or address.is_link_local
    first, second, _, _ = address.packed
    return (first == 10 or (first == 172 and 16 <= second <= 31) or (first, second) == (192, 168)
            or (first == 100 and 64 <= second <= 127) or address.is_link_local)


def _route_transport(values: dict, *, enabled: bool = True) -> dict:
    transport = {
        "endpoint": _endpoint(values.get("endpoint", "")),
        "allow_http": _flag(values.get("allow_http", False), "allow_http"),
        "ca_pem": _ca_pem(values.get("ca_pem", "")),
    }
    if enabled and not _transport_ok(transport):
        raise ValueError("请使用 HTTPS。仅可信私网 IP 可显式允许 HTTP，且不可设置 CA 证书。")
    return transport


def _route_binding(routes: list[dict], realm: str) -> str:
    # A realm can have multiple trusted paths. Priority/name changes are harmless,
    # but changing any destination or trust anchor invalidates a pending code.
    destinations = sorted((r["endpoint"], r["ca_pem"]) for r in routes if r["realm_id"] == realm)
    return sha256_hex(json.dumps([realm, destinations])) if destinations else ""


def _route(row: sqlite3.Row) -> dict:
    return {**dict(row), "force_relay": bool(row["force_relay"]), "allow_http": bool(row["allow_http"]),
            "enabled": bool(row["enabled"])}


def _has_access(conn: sqlite3.Connection, device_id: str) -> bool:
    row = conn.execute("SELECT status, scopes_json FROM devices WHERE id=?", (device_id,)).fetchone()
    return bool(row and row["status"] == "approved" and json.loads(row["scopes_json"]).get("remote_control") is True)


def _may_continue(conn: sqlite3.Connection, former_id: str, device_id: str) -> bool:
    """A computer that enrolled again continues its relay registration, unless the former enrollment
    is still valid or is known to belong to another computer."""
    return conn.execute("""SELECT 1 FROM devices f LEFT JOIN devices d ON d.id=? WHERE f.id=? AND
                           (f.status IN ('approved','paused') OR
                            (f.machine_id<>'' AND d.machine_id<>'' AND f.machine_id<>d.machine_id))""",
                        (device_id, former_id)).fetchone() is None


def _diagnostic(value: Any, field: str, limit: int = 512) -> str:
    text = _text(value, field, limit)
    if re.search(r"(?i)\bbearer\s|(?:token|password|secret|register[ _-]?code|api[_-]?key|注册码)[\"']?[\s:=：]"
                 r"|https?://[^\s]*[?@]|-----BEGIN .*PRIVATE KEY-----|\beva_[\w-]{20,}", text):
        return "[敏感内容已隐藏]"
    return text


def _heartbeat_routes(routes: Any) -> str:
    # Clients may have credentials in local route objects. Store diagnostic fields only.
    if not isinstance(routes, list) or len(routes) > 64:
        raise ValueError("routes 必须是最多 64 条记录的数组。")
    result = []
    for route in routes:
        if not isinstance(route, dict):
            raise ValueError("线路状态必须是对象。")
        item = {k: _diagnostic(route[k], k, 256)
                for k in ("id", "route_id", "name", "label", "kind", "realm_id", "state", "status", "last_error")
                if k in route}
        for key in ("latency_ms", "rtt_ms"):
            if key in route:
                item[key] = _integer(route[key], key, 0, 3600000)
        for key in ("active", "online", "reachable"):
            if key in route:
                item[key] = _flag(route[key], key)
        result.append(item)
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))


class RemoteControlManager:
    def __init__(self, db: Database, cipher: VaultCipher,
                 relay_store: RemoteRelayStore | None = None, relay_server: RemoteRelayServer | None = None,
                 *, live: LiveDeviceState, routes_file: Path | None = None,
                 release_feed: ReleaseFeed | None = None) -> None:
        self.db = db
        self.live = live
        self.cipher = cipher
        self.relay_store = relay_store
        self.relay_server = relay_server
        self.release_feed = release_feed
        self.default_realm = relay_server.config.relay_realm_id if relay_server else "remote"
        self._external_routes = self._read_routes(routes_file) if routes_file else None
        self._digests: dict[str, tuple[tuple[int, ...], str]] = {}
        self.nodes = RelayNodes(self)
        if self.relay_server:
            self.relay_server.mobile_routes = self.mobile_routes
        if self.relay_store:
            # Both the mobile account API and the console can revoke a Host.
            self.relay_store.on_host_revoke = self.nodes.changed
            self.relay_store.may_continue = _may_continue

    def _audit(self, action: str, target_id: str, actor_name: str, ip: str) -> None:
        write_audit(self.db, actor_type="admin_web", actor_id="admin", actor_name=actor_name,
                    category="remote", action=action, target_id=target_id, ip=ip)

    def overview(self) -> dict:
        return {"relay": self.relay_overview(), "routes": self.list_routes(), "nodes": self.nodes.list(),
                "routes_managed": self._external_routes is not None, "releases": self.get_releases_manifest()}

    def relay_overview(self) -> dict:
        relay = self.relay_server
        store = self.relay_store
        if not relay or not store:
            return {"running": False, "devices": []}
        status = relay.snapshot()
        online = set(status.pop("online_device_ids"))
        devices = []
        for record in store.list_active():
            descriptor = record["descriptor"]
            devices.append({"device_id": descriptor["deviceId"], "name": descriptor["name"],
                            "role": descriptor["role"], "platform": descriptor["platform"],
                            "online": descriptor["deviceId"] in online, "last_seen_at": record["lastSeenAt"]})
        return {**status, "account": store.account, "devices": devices}

    def _mobile_route_key(self, db: sqlite3.Connection) -> Ed25519PrivateKey:
        """Independent of TLS and release signing. Keep only the sealed seed in Hub storage."""
        key_id = "mobile-routes-ed25519-v1"
        row = db.execute("SELECT value FROM relay_settings WHERE key=?", (key_id,)).fetchone()
        if row is None:
            key = Ed25519PrivateKey.generate()
            ciphertext, iv = self.cipher.encrypt_secret(key_id, 1, {"seed": key.private_bytes_raw().hex()})
            db.execute("INSERT INTO relay_settings(key,value) VALUES (?,?)", (key_id, (iv + ciphertext).hex()))
            return key
        try:
            sealed = bytes.fromhex(row[0])
            data = self.cipher.decrypt_secret(key_id, 1, sealed[12:], sealed[:12])
            return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(data["seed"]))
        except (InvalidTag, ValueError, KeyError, TypeError):
            # Never silently replace a key already pinned by phones.
            raise RuntimeError("Invalid mobile route signing key") from None

    def mobile_routes(self, nonce: str) -> dict:
        """Sign one complete, account-scoped snapshot. An offline export has an empty nonce."""
        zerotier = getattr(self.relay_server.config, "zerotier_host", "") if self.relay_server else ""
        with self.db.transaction() as db:
            realms = {self.default_realm: "main"}
            # A paired node can be used by a phone before its first Host is enrolled.
            # External route files are authoritative and cannot enroll managed nodes.
            if self.relay_store and self._external_routes is None:
                account = self.relay_store.get_account(db)
                for (realm,) in db.execute("SELECT realm_id FROM remote_nodes WHERE account=?", (account,)):
                    if realm != self.default_realm and re.fullmatch(r"node-[0-9a-f]{16}", realm):
                        realms[realm] = realm
            routes = []
            origins = set()
            for route in self._enabled_routes(db):
                realm = realms.get(route["realm_id"])
                if realm is None:
                    continue
                try:
                    endpoint = _normalize_origin(_endpoint(route["endpoint"]))
                except ValueError:
                    raise ValueError("手机线路仅支持中继根地址，请检查已启用的线路。") from None
                if route["kind"] == "public" and not endpoint.startswith("https://"):
                    raise ValueError("手机的公网线路必须使用 HTTPS。")
                if endpoint in origins:
                    raise ValueError("手机线路仅支持互不重复的中继根地址，请检查已启用的线路。")
                origins.add(endpoint)
                # The only address of a new Hub is saved as "relay". Phones with the built-in
                # ZeroTier need to know if that is the ZeroTier address of this server.
                kind = "zerotier" if route["kind"] == "relay" and urlsplit(endpoint).hostname == zerotier else route["kind"]
                routes.append({"id": route["id"], "name": route["id"], "realm_id": realm,
                               "kind": kind, "endpoint": endpoint, "priority": route["priority"],
                               "allow_http": route["allow_http"]})
            if not any(r["realm_id"] == "main" for r in routes):
                raise ValueError("请先启用至少一条主中继线路。")
            if len(routes) > 16:
                raise ValueError("手机最多支持 16 条线路，请先停用不需要的线路。")
            key = self._mobile_route_key(db)

        def encode(raw: bytes) -> str:
            return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")

        payload = json.dumps({"type": "oneforall.mobile-routes.v1", "nonce": nonce, "routes": routes},
                             ensure_ascii=False, separators=(",", ":"))
        return {"schemaVersion": 3, "publicKey": encode(key.public_key().public_bytes_raw()),
                "payload": payload, "signature": encode(key.sign(payload.encode("utf-8")))}

    def mobile_pairing(self, body: dict) -> dict:
        """Render offline. No login grant, server secrets, trust anchors or device tokens."""
        import segno
        device = _identifier(body.get("device_id"), "device_id")
        route_id = _identifier(body.get("route_id"), "route_id")
        with self.db.connect() as db:
            if not _has_access(db, device):
                raise PermissionError("请先启用电脑远控。")
            routes = self._enabled_routes(db)
            route = next((r for r in routes if r["realm_id"] == self.default_realm
                          and r["id"] == route_id), None)
            # Include only this computer's managed registrations. Keep aliases in the
            # same group and preserve Hub priority, without exporting names or CAs.
            groups = {self.default_realm: 0}
            if body.get("include_routes") is True:
                for node in db.execute("""SELECT realm_id,binding FROM remote_node_hosts
                                          WHERE device_id=? ORDER BY realm_id""", (device,)):
                    if node["binding"] == _route_binding(routes, node["realm_id"]):
                        groups[node["realm_id"]] = len(groups)
            hosts = db.execute("""SELECT device_id, identity_key FROM relay_devices WHERE hub_device_id=?
                                AND role='host' AND revoked=0""", (device,)).fetchall()
        if route is None or len(hosts) != 1:
            raise ValueError("请确认电脑已在主中继登记，且只有一个有效身份。")
        if urlsplit(route["endpoint"]).path:
            raise ValueError("扫码时请选用主中继根地址。")
        expiry = now_ts() + 300
        params = {"v": 1, "server": route["endpoint"], "host": hosts[0][0],
                  "key": hosts[0][1], "until": expiry}
        paths = [[groups[r["realm_id"]], r["kind"], r["endpoint"]] for r in routes if r["realm_id"] in groups]
        if body.get("include_routes") is True and len(paths) > 1:
            if any(urlsplit(row[2]).path for row in paths):
                raise ValueError("多线路扫码仅支持根地址，请核对线路或取消勾选多线路。")
            if len({urlsplit(row[2]).netloc.lower() for row in paths}) != len(paths):
                raise ValueError("线路包含重复地址，请先核对，或仅扫码主地址。")
            params["paths"] = json.dumps(paths, separators=(",", ":"))
        link = "evaclean://pair?" + urlencode(params)
        if len(link) > 1500 or ("paths" in params and len(paths) > 16):
            raise ValueError("配对内容过长，请缩短地址或取消勾选多线路。")
        return {"image": segno.make_qr(link, error="m").png_data_uri(scale=5), "expires_at": expiry}

    def relay_admin(self, action: str, body: dict, ip: str) -> dict:
        store = self.relay_store
        if not store or action not in ("account", "device/rename", "device/revoke", "auto-provision"):
            raise LookupError("Unknown relay action")
        target, status = "", "denied"
        result = {}
        try:
            if action == "account":
                store.set_account(body.get("account"), body.get("password"))
            elif action == "auto-provision":
                target = _identifier(body.get("device_id"), "device_id")
                relay = self.relay_server
                if not relay or not relay.running:
                    raise ValueError("内置中继尚未启动。")
                realm = relay.config.relay_realm_id
                if body.get("realm_id", realm) != realm:
                    raise ValueError("注册域与内置中继不匹配。")
                with self.db.transaction() as conn:
                    if not _has_access(conn, target):
                        raise PermissionError("请先为已批准的设备开启远程控制。")
                    if not store.get_account(conn):
                        raise ValueError("请先设置中继登录账号。")
                    if not any(r["realm_id"] == realm for r in self._enabled_routes(conn)):
                        raise ValueError("请先启用内置中继注册域的线路。")
                    result["provision"] = self._mint(conn, target, realm)
            else:
                target = validate_device_id(body.get("device_id"))
                if action == "device/rename":
                    name = _text(body.get("name"), "name", MAX_DEVICE_NAME_LENGTH, required=True)
                    if len(name.encode()) > MAX_DEVICE_NAME_LENGTH:
                        raise ValueError("设备名称不能超过 128 个 UTF-8 字节。")
                    store.rename(target, name)
                else:
                    store.revoke(target)
            if action == "account":
                self.nodes.changed()
            status = "ok"
            return result
        finally:
            write_audit(self.db, actor_type="admin_web", actor_id="admin", actor_name="管理员", ip=ip,
                        category="remote", action="relay_" + action.replace("/", "_").replace("-", "_"),
                        target_id=target, status=status)

    def _validate_route(self, values: dict) -> dict:
        kind = values.get("kind", "lan")
        if kind not in ROUTE_KINDS:
            raise ValueError("未知线路类型。")
        enabled = _flag(values.get("enabled", True), "enabled")
        return {
            "id": _identifier(values.get("id"), "id"),
            "name": _text(values.get("name", ""), "name", 96, required=True),
            "realm_id": _identifier(values.get("realm_id", self.default_realm), "realm_id"),
            "kind": kind,
            **_route_transport(values, enabled=enabled),
            "priority": _integer(values.get("priority", 10), "priority", 0, 10000),
            "force_relay": _flag(values.get("force_relay", True), "force_relay"),
            "enabled": enabled,
            "notes": _text(values.get("notes", ""), "notes", 1024),
        }

    def _read_routes(self, path: Path) -> list[dict]:
        # External routes are authoritative. Never copy or merge them into the user-managed database.
        items = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(items, list) or not all(isinstance(row, dict) for row in items):
            raise ValueError("EVA_HUB_ROUTES_FILE must contain a JSON array of route objects")
        routes = [self._validate_route(item) for item in items]
        if sum(r["enabled"] for r in routes) > 64:
            raise ValueError("EVA_HUB_ROUTES_FILE can enable up to 64 routes")
        if len(routes) != len({r["id"] for r in routes}):
            raise ValueError("Duplicate route ID in EVA_HUB_ROUTES_FILE")
        if any(set(item) - route.keys() for item, route in zip(items, routes)):
            raise ValueError("Unknown route field in EVA_HUB_ROUTES_FILE")
        return sorted(routes, key=lambda r: (r["priority"], r["id"]))

    def _enabled_routes(self, conn: sqlite3.Connection) -> list[dict]:
        if self._external_routes is not None:
            return [{k: v for k, v in row.items() if k != "notes"} for row in self._external_routes if row["enabled"]]
        rows = conn.execute(
            """SELECT id,name,realm_id,kind,endpoint,priority,force_relay,allow_http,ca_pem,enabled
               FROM remote_routes WHERE enabled=1 ORDER BY priority, id"""
        )
        return [r for r in map(_route, rows) if _transport_ok(r)]

    def list_routes(self) -> list[dict[str, Any]]:
        if self._external_routes is not None:
            return [row.copy() for row in self._external_routes]
        with self.db.connect() as conn:
            rows = [_route(row) for row in conn.execute("SELECT * FROM remote_routes ORDER BY priority, id")]
            for row in rows:
                # Legacy HTTP rows need explicit approval. Keep their stored values for editing.
                if row["enabled"] and not _transport_ok(row):
                    row.update(enabled=False, needs_review=True)
            return rows

    def seed_guided_routes(self, config: HubConfig) -> None:
        """Seed one editable route per listener once, even if the user later removes them."""
        if self._external_routes is not None or not config.relay_public_url:
            return
        with self.db.transaction() as conn:
            first = conn.execute(
                "INSERT OR IGNORE INTO relay_settings(key,value) VALUES ('guided_routes_seeded','1')"
            ).rowcount
            if not first or conn.execute("SELECT 1 FROM remote_routes LIMIT 1").fetchone():
                return
            # Older deployments without the marker may have intentionally emptied the list.
            if conn.execute("SELECT 1 FROM audit_events WHERE category='remote' AND action='route_delete' LIMIT 1").fetchone():
                return
            origins = relay_origins(config, config.relay_port)
            if len(origins) > 64:
                raise ValueError("最多同时启用 64 条线路。")
            seeded = []
            for index, endpoint in enumerate(origins):
                name, kind = "内置中继", "relay"
                if len(origins) > 1:
                    host = urlsplit(endpoint).hostname
                    kind = "zerotier" if host == config.zerotier_host else "lan"
                    name = ("ZeroTier" if kind == "zerotier" else "局域网") + f" · {host}"
                values = self._validate_route({
                    "id": "primary" if not index else f"private-{index + 1}", "name": name, "kind": kind,
                    "endpoint": endpoint, "realm_id": config.relay_realm_id, "priority": 10 * (index + 1),
                    "allow_http": endpoint.startswith("http://"),
                })
                self._save_route(conn, values)
                seeded.append(values["id"])
        for route_id in seeded:
            self._audit("route_upsert", route_id, "管理员", "")

    def upsert_route(
        self, data: dict[str, Any] | None = None, *, actor_name: str = "管理员", ip: str = "", **fields: Any
    ) -> dict[str, Any]:
        if self._external_routes is not None:
            raise PermissionError("已启用外部线路配置，请修改配置文件后重启。")
        if data is not None and not isinstance(data, dict):
            raise ValueError("线路参数必须是对象。")
        values = {**(data or {}), **fields}
        ident = values.get("id", values.get("route_id", ""))
        route_id = _identifier(ident, "id") if ident != "" else secrets.token_hex(8)
        with self.db.transaction() as conn:
            current = conn.execute("SELECT * FROM remote_routes WHERE id=?", (route_id,)).fetchone()
            if current:
                values = {**_route(current), **values}
            values = self._validate_route({**values, "id": route_id})
            if values["enabled"] and (not current or not current["enabled"]) and len(self._enabled_routes(conn)) >= 64:
                raise ValueError("最多同时启用 64 条线路。")
            self._save_route(conn, values)
            route = _route(conn.execute("SELECT * FROM remote_routes WHERE id=?", (route_id,)).fetchone())
        self._audit("route_upsert", route_id, actor_name, ip)
        self.nodes.changed()
        return route

    @staticmethod
    def _save_route(conn: sqlite3.Connection, values: dict) -> None:
        conn.execute(
            """INSERT INTO remote_routes
               (id,name,realm_id,kind,endpoint,priority,force_relay,allow_http,ca_pem,enabled,notes,created_at,updated_at)
               VALUES (:id,:name,:realm_id,:kind,:endpoint,:priority,:force_relay,:allow_http,:ca_pem,:enabled,:notes,:ts,:ts)
               ON CONFLICT(id) DO UPDATE SET
               name=excluded.name,realm_id=excluded.realm_id,kind=excluded.kind,endpoint=excluded.endpoint,
               priority=excluded.priority,force_relay=excluded.force_relay,
               allow_http=excluded.allow_http,ca_pem=excluded.ca_pem,
               enabled=excluded.enabled,notes=excluded.notes,updated_at=excluded.updated_at""",
            {**values, "ts": now_ts()},
        )

    def delete_route(self, route_id: str, *, actor_name: str = "管理员", ip: str = "") -> bool:
        if self._external_routes is not None:
            raise PermissionError("已启用外部线路配置，请修改配置文件后重启。")
        route_id = _identifier(route_id, "id")
        with self.db.transaction() as conn:
            deleted = conn.execute("DELETE FROM remote_routes WHERE id=?", (route_id,)).rowcount
        if deleted:
            self._audit("route_delete", route_id, actor_name, ip)
            self.nodes.changed()
        return bool(deleted)

    def issue_provision(
        self, device_id: str, realm_id: str, register_code: str, ttl_sec: int = 900,
        actor_name: str = "管理员", ip: str = "",
    ) -> dict[str, Any]:
        device_id = _identifier(device_id, "device_id")
        realm_id = _identifier(realm_id, "realm_id")
        code = _text(register_code, "register_code", 4096, required=True)
        ttl = _integer(ttl_sec, "ttl_sec", 1, 86400)
        with self.db.transaction() as conn:
            if not _has_access(conn, device_id):
                raise PermissionError("请先为已批准的设备开启远程控制。")
            result = self._queue(conn, device_id, realm_id, code, now_ts() + ttl)
        self._audit("provision", device_id, actor_name, ip)
        return result

    def _queue(self, conn: sqlite3.Connection, device_id: str, realm_id: str, code: str, expires: int) -> dict:
        binding = _route_binding(self._enabled_routes(conn), realm_id)
        if not binding:
            raise ValueError("请先启用该注册域的线路。")
        provision_id = secrets.token_hex(16)
        ts = now_ts()
        ciphertext, nonce = self.cipher.encrypt_secret(
            f"remote:{device_id}:{realm_id}:{provision_id}", expires, {"register_code": code, "route_binding": binding}
        )
        conn.execute(
            """DELETE FROM remote_provisions WHERE consumed_at<? OR (consumed_at IS NULL
               AND (expires_at<=? OR (device_id=? AND realm_id=?)))""", (ts - 86400, ts, device_id, realm_id)
        )
        conn.execute(
            """INSERT INTO remote_provisions
               (id,device_id,realm_id,register_code_hash,register_code_ciphertext,register_code_nonce,expires_at,created_at)
               VALUES (?,?,?,?,?,?,?,?)""",
            (provision_id, device_id, realm_id, sha256_hex(code), ciphertext, nonce, expires, ts),
        )
        return {"id": provision_id, "device_id": device_id, "realm_id": realm_id, "expires_at": expires}

    def _mint(self, conn: sqlite3.Connection, device_id: str, realm: str) -> dict:
        # Supersede even a delivered code if the Host never redeemed it.
        conn.execute("DELETE FROM relay_register_codes WHERE hub_device_id=? AND consumed_at_ms=0", (device_id,))
        grant = self.relay_store.issue_register_code(hub_device_id=device_id, conn=conn)
        return self._queue(conn, device_id, realm, grant["code"], grant["expires_at"])

    def _auto_provision(self, conn: sqlite3.Connection, device_id: str, routes: list[dict]) -> None:
        store, relay = self.relay_store, self.relay_server
        if not store or not relay or not relay.running:
            return
        realm = relay.config.relay_realm_id
        if not any(r["realm_id"] == realm for r in routes) or not store.get_account(conn):
            return
        remote = conn.execute("SELECT host_device_id FROM remote_devices WHERE device_id=?", (device_id,)).fetchone()
        if store.has_active_host_for_hub_device(device_id, remote[0] if remote else "", conn=conn):
            return
        # Consumed queue rows survive restarts, so competing polls and retries share a cooldown.
        now = now_ts()
        if conn.execute("""SELECT 1 FROM remote_provisions WHERE device_id=? AND realm_id=?
                           AND ((consumed_at IS NULL AND expires_at>?) OR created_at>?) LIMIT 1""",
                        (device_id, realm, now, now - 60)).fetchone():
            return
        self._mint(conn, device_id, realm)

    def _take_provisions(self, conn: sqlite3.Connection, device_id: str, routes: list[dict]) -> list[dict[str, Any]]:
        ts = now_ts()
        rows = conn.execute(
            """SELECT * FROM remote_provisions WHERE device_id=? AND consumed_at IS NULL
               ORDER BY realm_id""", (device_id,)
        ).fetchall()
        result = []
        for row in rows:
            realm, ident, expires = row["realm_id"], row["id"], row["expires_at"]
            if (not any(r["realm_id"] == realm for r in routes) and
                    conn.execute("SELECT 1 FROM remote_nodes WHERE realm_id=?", (realm,)).fetchone()):
                continue
            if expires <= ts:
                conn.execute("DELETE FROM remote_provisions WHERE id=?", (ident,))
                continue
            try:
                secret = self.cipher.decrypt_secret(
                    f"remote:{device_id}:{realm}:{ident}", expires,
                    row["register_code_ciphertext"], row["register_code_nonce"],
                )
            except (InvalidTag, ValueError, TypeError):
                raise RuntimeError("Invalid Remote provision") from None
            binding = _route_binding(routes, realm)
            if not binding or secret.get("route_binding") != binding:
                # Also retire grants created before route binding was introduced.
                conn.execute("""DELETE FROM relay_register_codes WHERE code_hash=?
                                AND hub_device_id=? AND consumed_at_ms=0""", (row["register_code_hash"], device_id))
                conn.execute("DELETE FROM remote_provisions WHERE id=?", (ident,))
                continue
            result.append({"id": ident, "realm_id": realm, "expires_at": expires, "register_code": secret["register_code"]})
            conn.execute(
                """UPDATE remote_provisions SET consumed_at=?, register_code_ciphertext=NULL,
                   register_code_nonce=NULL WHERE id=?""", (ts, ident)
            )
        return result

    def get_device_remote_config(self, device: dict[str, Any]) -> dict[str, Any]:
        config = {"remote_enabled": False, "selection": "auto", "routes": [], "desired_remote_version": ""}
        provisions = []
        if device["scopes"].get("remote_control"):
            release = self._release("remote", root=self._release_root())
            # Serialize grant checks with revocation, code issuance and competing polls.
            with self.db.transaction() as conn:
                if _has_access(conn, device["id"]):
                    config["remote_enabled"] = True
                    config["routes"] = self.nodes.for_host(conn, device["id"], self._enabled_routes(conn))
                    config["desired_remote_version"] = release["version"] if release["available"] else ""
                    self._auto_provision(conn, device["id"], config["routes"])
                    provisions = self._take_provisions(conn, device["id"], config["routes"])
        revision = sha256_hex(json.dumps([config, [p["id"] for p in provisions]], sort_keys=True))[:16]
        return {**config, "revision": revision, "provisions": provisions}

    def report_heartbeat(self, device: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
        if not device["scopes"].get("remote_control"):
            raise PermissionError("remote_control scope required")
        if not isinstance(payload, dict):
            raise ValueError("心跳必须是对象。")
        mode = payload.get("service_mode", "none")
        installed = _flag(payload.get("installed", mode != "none"), "installed")
        state = payload.get("state", "offline" if installed else "not_installed")
        if mode not in SERVICE_MODES or state not in STATES:
            raise ValueError("未知的远程服务模式或状态。")
        # Never trust a device ID or heartbeat timestamp provided in the body.
        fields = {
            "installed": installed, "service_mode": mode, "state": state,
            "routes_json": _heartbeat_routes(payload.get("routes", [])),
            "connected_clients": _integer(payload.get("connected_clients", 0), "connected_clients", 0, 1000000),
            "active_tasks": _integer(payload.get("active_tasks", 0), "active_tasks", 0, 1000000),
            "can_update": _flag(payload.get("can_update", True), "can_update"),
            "update_state": _diagnostic(payload.get("update_state", "idle"), "update_state", 64),
            "last_error": _diagnostic(payload.get("last_error", ""), "last_error"),
        }
        for key in ("client_version", "remote_version", "active_route_id", "active_route_label",
                    "host_device_id", "host_fingerprint"):
            fields[key] = _diagnostic(payload.get(key, ""), key, 256)
        ident = device["id"]
        with self.live.lock:
            with self.db.transaction() as conn:
                if not _has_access(conn, ident):
                    raise PermissionError("remote_control scope required")
                old = conn.execute("SELECT * FROM remote_devices WHERE device_id=?", (ident,)).fetchone()
                # A worker that is still starting can omit its identity. Keep the
                # durable binding used by auto-provisioning and revocation.
                if old and installed:
                    if "host_device_id" not in payload:
                        fields["host_device_id"] = old["host_device_id"]
                    if "host_fingerprint" not in payload and fields["host_device_id"] == old["host_device_id"]:
                        fields["host_fingerprint"] = old["host_fingerprint"]
                fields["last_heartbeat"] = fields["updated_at"] = now_ts()
                stable = {key: fields[key] for key in PERSISTED_HEARTBEAT_FIELDS}
                if not old or old["last_heartbeat"] is not None or any(old[k] != v for k, v in stable.items()):
                    # Also clear legacy live metrics on the first post-upgrade report.
                    stable.update(updated_at=fields["updated_at"], state="offline" if installed else "not_installed",
                                  last_heartbeat=None, routes_json="[]", active_route_id="", active_route_label="",
                                  connected_clients=0, active_tasks=0, can_update=True, update_state="idle")
                    updates = ", ".join(f"{key}=excluded.{key}" for key in stable)
                    conn.execute(
                        f"""INSERT INTO remote_devices (device_id, {','.join(stable)})
                            VALUES (?, {','.join('?' for _ in stable)})
                            ON CONFLICT(device_id) DO UPDATE SET {updates}""",
                        (ident, *stable.values()),
                    )
            snapshot = {"device_id": ident, **fields}
            self.live.heartbeats[ident] = snapshot
        return public_remote(snapshot, True)

    def _release_root(self) -> Path | None:
        # Snapshot one immutable kit for the whole manifest or download.
        return self.release_feed.current if self.release_feed else None

    @staticmethod
    def _file(relative: str, root: Path | None) -> Path | None:
        if root is None:
            return None
        path = root / relative
        try:
            if path.resolve(strict=True) == path and path.is_file():
                return path
        except (OSError, RuntimeError):
            pass
        return None

    def _release_metadata(self, component: str, root: Path | None) -> dict[str, Any]:
        if component == "remote":
            relative = "remote/remote_manifest.json"
        elif component == "runtime":
            relative = "runtime/runtime_manifest.json"
        else:
            relative = "client_manifest.json"
        manifest = self._file(relative, root)
        if manifest:
            try:
                data = json.loads(manifest.read_text(encoding="utf-8-sig"))
                if isinstance(data, dict):
                    return data
            except (OSError, ValueError):
                pass
        return {}

    def _measure(self, component: str, handle: BinaryIO, *, download: bool) -> tuple[str, int]:
        # Polls and the web dashboard can share a digest for the same unchanged file.
        # Downloads always hash the exact stream that will be sent.
        stat = os.fstat(handle.fileno())
        key = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        cached = self._digests.get(component)
        if not download and cached and cached[0] == key:
            return cached[1], stat.st_size
        digest = hashlib.file_digest(handle, "sha256").hexdigest().upper()
        handle.seek(0)
        self._digests[component] = (key, digest)
        return digest, stat.st_size

    def _release(self, component: str, *, root: Path | None,
                 stream: BinaryIO | None = None) -> dict[str, Any]:
        remote = component == "remote"
        runtime = component == "runtime"
        folder = "remote/" if remote else "runtime/" if runtime else ""
        meta = self._release_metadata(component, root)
        default_name = REMOTE_BUNDLE if remote else RUNTIME_BUNDLE if runtime else CLIENT_EXE
        filename = str(meta.get("artifact_name", default_name))
        valid_name = BUNDLE_NAME.fullmatch(filename) if (remote or runtime) else filename == CLIENT_EXE
        path = self._file(folder + filename, root) if valid_name else None
        version = str(meta.get("version") or "")
        sha, size = "", 0
        if path:
            try:
                if stream is None:
                    with path.open("rb") as handle:
                        sha, size = self._measure(component, handle, download=False)
                elif path == Path(stream.name):
                    sha, size = self._measure(component, stream, download=True)
            except OSError:
                pass
        prefix = "bundle" if remote else "runtime" if runtime else "exe"
        expected_sha = meta.get("sha256", meta.get(prefix + "_sha256", sha))
        expected_size = meta.get("size_bytes", meta.get(prefix + "_size", size))
        available = bool(sha and size and version and sha == str(expected_sha).upper() and size == expected_size)
        result = {
            "available": available, "version": version, "artifact_name": filename if valid_name else "",
            "sha256": sha, "size_bytes": size, "download_path": f"/download/{folder}{filename}" if available else "",
            "min_client_version": str(meta.get("min_client_version") or ""),
            "requires_idle": bool(meta.get("requires_idle", not runtime)), "changelog": str(meta.get("changelog") or ""),
            "built_at": str(meta.get("built_at") or ""), "published_at": meta.get("published_at"),
        }
        if runtime:
            result["arch"] = str(meta.get("arch") or "x64")
        return result

    def get_releases_manifest(self) -> dict[str, Any]:
        root = self._release_root()
        return {
            "schema_version": 2,
            "updates_disabled": not self.release_feed or self.release_feed.disabled,
            "client": self._release("client", root=root),
            "remote": self._release("remote", root=root),
            "runtime": self._release("runtime", root=root),
        }

    def _asset_download(self, component: str, folder: str, manifest_name: str, filename: str) -> BinaryIO | None:
        root = self._release_root()
        manifest = filename == manifest_name
        path = self._file(folder + filename, root) if manifest or BUNDLE_NAME.fullmatch(filename) or (component == "client" and filename == CLIENT_EXE) else None
        if not path:
            return None
        try:
            handle = path.open("rb")
        except OSError:
            return None
        if manifest or self._release(component, root=root, stream=handle)["available"]:
            return handle
        handle.close()
        return None

    @contextmanager
    def client_download(self, filename: str) -> Iterator[BinaryIO | None]:
        handle = self._asset_download("client", "", "client_manifest.json", filename)
        if handle is None:
            yield None
            return
        with handle:
            yield handle

    @contextmanager
    def remote_download(self, filename: str) -> Iterator[BinaryIO | None]:
        handle = self._asset_download("remote", "remote/", "remote_manifest.json", filename)
        if handle is None:
            yield None
            return
        with handle:
            yield handle

    @contextmanager
    def runtime_download(self, filename: str) -> Iterator[BinaryIO | None]:
        handle = self._asset_download("runtime", "runtime/", "runtime_manifest.json", filename)
        if handle is None:
            yield None
            return
        with handle:
            yield handle
