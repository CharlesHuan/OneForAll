"""Explicitly paired, independently authenticated relay nodes.

Node control credentials never appear in route payloads. Only the immutable
management origin, not an editable route alias, receives the credential.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import re
import secrets
import socket
import ssl
import threading
import time
import uuid
from urllib.parse import urlsplit

from .devices import now_ts


# How long a node waits for the first sign of a new registration before it offers another code.
_ARRIVAL_SECONDS = 120


class _UpdateConflict(Exception):
    pass


class _LegacyNode(Exception):
    pass


def _dial(address, timeout, source_address=None):
    """A Hub without IPv6, as in a default Docker network, fails last at the AAAA record of a node.
    Report why the address that it can reach refused or timed out."""
    try:
        return socket.create_connection(address, timeout, source_address, all_errors=True)
    except ExceptionGroup as group:
        errors = group.exceptions
        raise next((e for e in errors if isinstance(e, (ConnectionRefusedError, TimeoutError))), errors[-1]) from None


def _connection(url, ca):
    # Always name the port. Otherwise http.client takes the last group of an IPv6 address for it.
    if url.scheme == "https":
        context = ssl.create_default_context(cadata=ca or None)
        conn = http.client.HTTPSConnection(url.hostname, url.port or 443, context=context, timeout=4)
    # Plain HTTP requires a validated private route. Never retry failed TLS in cleartext.
    elif url.scheme != "http" or ca:
        raise ValueError("节点地址或证书配置无效。")
    else:
        conn = http.client.HTTPConnection(url.hostname, url.port or 80, timeout=4)
    conn._create_connection = _dial
    return conn


def _health_error(conn):
    """Only the relay's small, literal health response is accepted. Never follow redirects."""
    conn.request("GET", "/health")
    response = conn.getresponse()
    if response.status != 200:
        return f"/health 返回 HTTP {response.status}，请检查中继地址和反向代理。"
    data = response.read(1025)
    try:
        if len(data) <= 1024 and json.loads(data) == {"status": "ok"}:
            return ""
    except (ValueError, RecursionError):
        pass
    return "/health 响应与中继服务不符，请确认端口指向正确的服务。"


def _probe(endpoint, ca):
    url = urlsplit(endpoint)
    if url.path:
        raise ValueError("请填写中继根地址。")
    start = time.monotonic()
    conn = None
    connected = False
    try:
        conn = _connection(url, ca)
        conn.connect()
        connected = True
        error = _health_error(conn)
    except socket.gaierror:
        error = "主 Hub 无法解析域名，请检查域名和 DNS 设置。"
    except ConnectionRefusedError:
        error = "节点拒绝连接，请检查监听端口和端口转发。"
    except ssl.SSLCertVerificationError:
        error = "证书验证失败，请核对域名、有效期和节点 CA。自签节点可粘贴完整配对信息。"
    except ssl.SSLError:
        error = "TLS 握手失败，请确认该端口提供 HTTPS 并已配置证书。"
    except TimeoutError:
        if connected:
            error = "已连接节点，但 /health 响应超时，请检查中继服务和反向代理。"
        elif conn and conn.sock is not None and url.scheme == "https":
            error = "端口已连通，但 TLS 握手超时，请确认该端口提供 HTTPS。"
        else:
            error = "连接超时，请检查主 Hub 到节点的网络、端口转发和防火墙。"
    except (http.client.HTTPException, OSError, ValueError):
        error = "节点连接异常，请检查中继服务、网络和端口配置。"
    finally:
        if conn:
            conn.close()
    return {"ok": not error, "latency_ms": round((time.monotonic() - start) * 1000),
            "message": error or f"{url.scheme.upper()} 正常"}


def _post(endpoint, ca, action, body, token=""):
    url = urlsplit(endpoint)
    if url.path or action not in ("pair", "sync", "update"):
        raise ValueError("节点地址仅填写协议、主机和端口。")
    conn = None
    failure = "节点请求失败，请核对地址、证书、账号和配对状态。"
    try:
        conn = _connection(url, ca)
        if url.scheme == "https" and action == "pair":
            # A previous probe never substitutes for a fresh check before sending a code.
            failure = "中继 HTTPS 自检未通过，请确认端口和反向代理支持 /health。"
            if _health_error(conn):
                raise ValueError
            failure = "节点已连通，但配对失败。请核对远控账号和一次性配对码。"
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        conn.request("POST", "/api/v1/node/" + action, json.dumps(body), headers)
        response = conn.getresponse()
        if action == "pair" and response.status == 401:
            failure = "配对码无效、已过期或节点已有绑定。请在未配对的节点上重新运行 bash scripts/install.sh pair。"
        if action == "pair" and response.status == 409:
            failure = "节点账号与主 Hub 的手机远控账号不一致。"
        if action == "update" and response.status == 409:
            raise _UpdateConflict
        if action == "update" and response.status in (404, 405):
            raise _LegacyNode
        if response.status == 200:
            data = response.read(65537)
            if len(data) <= 65536:
                result = json.loads(data)
                if isinstance(result, dict):
                    return result
    except ssl.SSLCertVerificationError:
        failure = "节点证书验证失败。请核对域名和有效期，自动签发的节点请粘贴完整配对信息。"
    except ssl.SSLError:
        failure = "节点 TLS 握手失败，请确认此端口提供 HTTPS。不会自动改用明文 HTTP。"
    except (TimeoutError, ConnectionRefusedError):
        failure = "主 Hub 无法连接节点，请检查域名解析、端口转发和防火墙。"
    except (http.client.HTTPException, OSError, ValueError):
        pass
    finally:
        if conn:
            conn.close()
    raise ValueError(failure)


def _compatible(version):
    return bool(re.fullmatch(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}", version or "") and
                tuple(map(int, version.split("."))) >= (2, 0, 13))


def _aad(row):
    return "node:" + hashlib.sha256(json.dumps([row[k] for k in
        ("node_id", "realm_id", "endpoint", "ca_pem", "account")]).encode()).hexdigest()


_VERSION = re.compile(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}")
_STAGES = ("", "queued", "checking", "ready", "verifying", "fetching", "building", "backup",
           "switching", "health", "rollback", "done", "failed", "disabled", "expired", "timeout")


def _update_info(data):
    """Only store the public status fields, never node credentials, paths or raw errors."""
    if isinstance(data, dict):
        version, latest = data.get("version"), data.get("latest", "")
        state, stage, enabled = data.get("state"), data.get("stage", ""), data.get("enabled")
        if (isinstance(version, str) and _VERSION.fullmatch(version)
                and isinstance(latest, str) and (not latest or _VERSION.fullmatch(latest))
                and state in ("idle", "checking", "available", "current", "updating", "succeeded",
                              "failed", "rolled_back", "disabled")
                and stage in _STAGES and type(enabled) is bool):
            newer = bool(latest and tuple(map(int, latest.split("."))) > tuple(map(int, version.split("."))))
            return dict(version=version, latest=latest, state=state, stage=stage, enabled=enabled,
                        can_upgrade=enabled and state == "available" and stage != "expired" and newer)
    raise ValueError("节点返回的更新状态无效，请检查节点版本。")


def _reported_update(reply):
    # Bad or absent optional metadata must never prevent pairing or revocation.
    try:
        return _update_info(reply.get("node_update"))
    except ValueError:
        version = reply.get("node_version")
        if isinstance(version, str) and _VERSION.fullmatch(version):
            return {"version": version, "state": "idle"}
        return {"state": "legacy"}


class RelayNodes:
    def __init__(self, manager):
        self.manager = manager
        self.db = manager.db
        self._lock = threading.Lock()
        self._start_lock = threading.Lock()
        self._wake = threading.Event()
        self._closed = threading.Event()
        self._worker = None

    def list(self):
        with self.db.connect() as db:
            nodes = [dict(row) for row in db.execute(
                "SELECT realm_id, name, endpoint, status, synced_at, update_json FROM remote_nodes ORDER BY name")]
        for node in nodes:
            node["update"] = json.loads(node.pop("update_json"))
        return nodes

    def pair(self, body):
        m = self.manager
        if m._external_routes is not None or not m.relay_store or not m.relay_store.account:
            raise ValueError("请先启用内置中继、设置手机远控账号并使用后台线路管理。")
        account = m.relay_store.account
        code = body.get("code")
        if not isinstance(code, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", code):
            raise ValueError("请填写节点生成的一次性配对码。")
        realm = "node-" + secrets.token_hex(8)
        route = m._validate_route({**{key: body[key] for key in
            ("name", "endpoint", "ca_pem", "allow_http", "priority", "kind") if key in body},
            "realm_id": realm, "id": secrets.token_hex(8), "enabled": True})
        if urlsplit(route["endpoint"]).path:
            raise ValueError("请填写中继根地址。")
        with self._lock:
            with self.db.connect() as db:
                routes = m._enabled_routes(db)
                if len(routes) >= 64 or not any(r["realm_id"] == m.default_realm for r in routes):
                    raise ValueError("请先启用主中继线路，并确保启用线路少于 64 条。")
                if db.execute("SELECT 1 FROM remote_nodes WHERE endpoint=? UNION ALL SELECT 1 FROM remote_routes WHERE endpoint=?",
                              (route["endpoint"], route["endpoint"])).fetchone():
                    raise ValueError("地址已被使用，请检查现有线路。")
            result = _post(route["endpoint"], route["ca_pem"], "pair", {"code": code, "account": account})
            secret = result.get("management_token")
            if (not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", secret)
                    or result.get("account") != account):
                raise ValueError("节点账号或配对响应不匹配。")
            row = dict(route, account=account, node_id=str(uuid.UUID(str(result.get("node_id")))))
            ciphertext, nonce = m.cipher.encrypt_secret(_aad(row), 1, {"token": secret})
            with self.db.transaction() as db:
                db.execute("""INSERT INTO remote_nodes(realm_id,node_id,endpoint,name,ca_pem,account,ciphertext,nonce,update_json)
                              VALUES (:realm_id,:node_id,:endpoint,:name,:ca_pem,:account,:ciphertext,:nonce,:update_json)""",
                           dict(row, ciphertext=ciphertext, nonce=nonce, update_json=json.dumps(_reported_update(result))))
                m._save_route(db, route)
        self.changed()
        return realm

    def probe(self, body):
        from .remote_control import _identifier, _route_transport
        if set(body) == {"realm_id"}:
            realm = _identifier(body["realm_id"], "realm_id")
            # Use only the saved management address and CA, never credentials or route aliases.
            with self.db.connect() as db:
                route = db.execute("SELECT endpoint,ca_pem FROM remote_nodes WHERE realm_id=?", (realm,)).fetchone()
            if not route:
                raise ValueError("中继节点不存在。")
        elif "endpoint" in body and set(body) <= {"endpoint", "ca_pem", "allow_http"}:
            route = _route_transport(body)
        else:
            raise ValueError("测试时请仅提供节点地址及证书设置，或选择已配对的节点。")
        return _probe(route["endpoint"], route["ca_pem"])

    def admin(self, action, body, ip):
        from .remote_control import _identifier
        m = self.manager
        if action == "probe":
            return self.probe(body)
        if action == "pair":
            realm = self.pair(body)
        elif action in ("sync", "remove", "forget", "status", "check", "upgrade"):
            realm = _identifier(body.get("realm_id"), "realm_id")
            with self._lock:
                with self.db.connect() as db:
                    row = db.execute("SELECT * FROM remote_nodes WHERE realm_id=?", (realm,)).fetchone()
                    if not row:
                        raise ValueError("中继节点不存在。")
                if action in ("status", "check", "upgrade"):
                    update = self._update(row, action, body)
                    if action != "status":
                        m._audit("node_" + action, realm, "管理员", ip)
                    return {"ok": True, "realm_id": realm, "update": update}
                if action in ("remove", "forget"):
                    if action == "remove":
                        # Never claim a successful unlink until the edge suspended all hosts.
                        self._send(row, [], "")
                    elif body.get("confirm_endpoint") != row["endpoint"] or body.get("local_only") is not True:
                        raise ValueError("仅忘记本地记录需再次核对节点地址，无法代替远端撤销。")
                    with self.db.transaction() as db:
                        for table in ("remote_provisions", "remote_routes", "remote_nodes"):
                            db.execute("DELETE FROM " + table + " WHERE realm_id=?", (realm,))
                else:
                    self._reconcile(row, force=bool(body.get("reauthorize") is True))
        else:
            raise LookupError("Unknown node action")
        m._audit("node_" + action, realm, "管理员", ip)
        return {"ok": True, "realm_id": realm}

    def _request(self, row, action, body):
        token = self.manager.cipher.decrypt_secret(_aad(row), 1, row["ciphertext"], row["nonce"])["token"]
        result = _post(row["endpoint"], row["ca_pem"], action, body, token)
        if result.get("node_id") != row["node_id"]:
            raise ValueError("节点身份不匹配。")
        return result

    def _send(self, row, allowed, device, force=False, hosts=None):
        body = {"allowed_device_ids": allowed, "request_device_id": device, "force": force}
        if hosts:
            body["request_host_ids"] = hosts
        return self._request(row, "sync", body)

    def _update(self, row, action, body):
        command = {"action": action}
        expected = {"realm_id"}
        if action == "upgrade":
            expected.update(("version", "confirm"))
            offer = json.loads(row["update_json"])
            if (body.get("confirm") is not True or not offer.get("can_upgrade")
                    or body.get("version") != offer.get("latest")):
                raise ValueError("请先检查更新并确认目标版本。")
            command["version"] = offer["latest"]
        if body.keys() != expected:
            raise ValueError("节点更新参数无效。")
        try:
            try:
                info = _update_info(self._request(row, "update", command))
            except _UpdateConflict:
                # Read current state, never replay a rejected or ambiguous upgrade.
                info = _update_info(self._request(row, "update", {"action": "status"}))
        except _UpdateConflict:
            raise ValueError("节点正在处理其他操作，请稍后检查。") from None
        except _LegacyNode:
            info = {"state": "legacy"}
        encoded = json.dumps(info)
        if encoded != row["update_json"]:
            with self.db.transaction() as db:
                db.execute("UPDATE remote_nodes SET update_json=? WHERE realm_id=?", (encoded, row["realm_id"]))
        return info

    def _snapshot(self, db, row):
        from .remote_control import _route_binding
        m = self.manager
        routes = m._enabled_routes(db)
        if (m._external_routes is not None or not m.relay_store or m.relay_store.get_account(db) != row["account"]
                or not any(r["realm_id"] == m.default_realm for r in routes)):
            return "", []
        binding = _route_binding(routes, row["realm_id"])
        if not binding:
            return "", []
        hosts = db.execute("""SELECT d.id, d.scopes_json, r.remote_version FROM devices d
            JOIN remote_devices r ON d.id=r.device_id WHERE d.status='approved'
            AND EXISTS (SELECT 1 FROM relay_devices p WHERE p.hub_device_id=d.id
                AND p.role='host' AND p.revoked=0) ORDER BY d.id""")
        return binding, [h[0] for h in hosts if json.loads(h[1]).get("remote_control") is True and _compatible(h[2])]

    def _reconcile(self, row, force=False):
        realm = row["realm_id"]
        with self.db.connect() as db:
            binding, allowed = self._snapshot(db, row)
            known = {r["device_id"]: r for r in db.execute(
                "SELECT * FROM remote_node_hosts WHERE realm_id=?", (realm,))}
        # A revocation can reach the node even if its reply is lost. Compare
        # actual registrations before trusting a previously confirmed binding.
        snapshot = self._send(row, allowed, "")
        active = snapshot.get("registered_device_ids")
        if not isinstance(active, list) or any(d not in allowed for d in active):
            raise ValueError("请更新中继节点以支持登记状态核对。")
        # Older nodes neither tell this nor accept request_host_ids.
        unconfirmed = snapshot.get("unconfirmed_device_ids")
        if unconfirmed is not None and not isinstance(unconfirmed, list):
            raise ValueError("节点授权响应无效。")
        targets = [d for d in allowed if force or d not in known or known[d]["binding"] != binding or
                   (known[d]["confirmed"] and d not in active) or
                   (not known[d]["confirmed"] and known[d]["retry_at"] <= now_ts())]
        with self.db.transaction() as db:
            if self._snapshot(db, row) != (binding, allowed):
                self._wake.set()
                return
            # A computer that enrolled again continues its registration. The built-in relay knows which one it is.
            hosts = {d: [h[0] for h in db.execute("""SELECT device_id FROM relay_devices WHERE hub_device_id=?
                         AND role='host' AND revoked=0""", (d,))] for d in targets if unconfirmed is not None}
            for old in known.keys() - set(allowed):
                db.execute("DELETE FROM remote_node_hosts WHERE realm_id=? AND device_id=?", (realm, old))
                db.execute("DELETE FROM remote_provisions WHERE realm_id=? AND device_id=?", (realm, old))
            for device in known.keys() & set(active) - set(targets):
                if device in (unconfirmed or ()):
                    # Its credentials may have been lost on the way, so look again as soon as the node knows.
                    soon = now_ts() + _ARRIVAL_SECONDS
                    db.execute("""UPDATE remote_node_hosts SET confirmed=0, retry_at=? WHERE realm_id=? AND device_id=?
                                  AND (confirmed=1 OR retry_at>?)""", (soon, realm, device, soon))
                elif not known[device]["confirmed"]:
                    db.execute("UPDATE remote_node_hosts SET confirmed=1, retry_at=0 WHERE realm_id=? AND device_id=?",
                               (realm, device))
        for device in targets:
            reissue = force or (device in known and known[device]["binding"] != binding)
            result = self._send(row, allowed, device, reissue, hosts.get(device))
            with self.db.transaction() as db:
                if self._snapshot(db, row) != (binding, allowed):
                    self._wake.set()
                    return
                code, expiry = result.get("register_code"), result.get("expires_at")
                if code:
                    if (not isinstance(code, str) or len(code) > 4096 or type(expiry) is not int
                            or not now_ts() < expiry <= now_ts() + 900):
                        raise ValueError("节点授权响应无效。")
                    self.manager._queue(db, device, realm, code, expiry)
                elif result.get("registered") is not True:
                    raise ValueError("节点未确认设备授权。")
                elif device in (result.get("unconfirmed_device_ids") or ()):
                    expiry = now_ts() + _ARRIVAL_SECONDS
                else:
                    expiry = 0
                db.execute("INSERT OR REPLACE INTO remote_node_hosts VALUES (?,?,?,?,?)",
                           (realm, device, binding, int(not expiry), expiry))
        with self.db.transaction() as db:
            db.execute("UPDATE remote_nodes SET status=?, synced_at=?, update_json=? WHERE realm_id=?",
                       ("ok" if binding else "inactive", now_ts(), json.dumps(_reported_update(snapshot)), realm))

    def for_host(self, db, device, routes):
        """Exclude paired routes for legacy engines with strict route schemas."""
        from .remote_control import _route_binding
        nodes = {r[0] for r in db.execute("SELECT realm_id FROM remote_nodes")}
        if not nodes:
            return routes
        base = [r for r in routes if r["realm_id"] not in nodes]
        m = self.manager
        version = db.execute("SELECT remote_version FROM remote_devices WHERE device_id=?", (device,)).fetchone()
        if (not version or not _compatible(version[0]) or m._external_routes is not None
                or not any(r["realm_id"] == m.default_realm for r in base)
                or not db.execute("SELECT 1 FROM relay_devices WHERE role='host' AND revoked=0 AND hub_device_id=?",
                                  (device,)).fetchone()):
            return base
        ready = set()
        for row in db.execute("""SELECT n.realm_id,h.binding,h.confirmed,h.retry_at,n.status,n.synced_at FROM remote_nodes n
            LEFT JOIN remote_node_hosts h ON h.realm_id=n.realm_id AND h.device_id=? WHERE n.account=?""",
                              (device, m.relay_store.get_account(db))):
            realm = row[0]
            binding = _route_binding(routes, realm)
            if not binding:
                continue
            # Only the one-time enrollment expires. The registered Host can
            # remain live while we confirm its status with the paired node.
            if binding == row[1]:
                ready.add(realm)
            # A confirmed registration can still run out on the node while its computer is away. Look again daily.
            if row[4] != "retry" and (binding != row[1] or (not row[2] and row[3] <= now_ts())
                                      or row[5] <= now_ts() - 86400):
                self._schedule()
        return [dict(r, identity_realm=m.default_realm) if r["realm_id"] in ready else r
                for r in routes if r["realm_id"] not in nodes or r["realm_id"] in ready]

    def changed(self):
        if self.list():
            self._schedule()

    def _schedule(self):
        # Called even from a config transaction: never wait on network or a worker lock.
        self._wake.set()
        with self._start_lock:
            if self._worker is None and not self._closed.is_set():
                self._worker = threading.Thread(target=self._run, name="relay-node-sync", daemon=True)
                self._worker.start()

    def _run(self):
        delay = None
        while not self._closed.is_set():
            self._wake.wait(delay)
            if self._closed.is_set():
                break
            self._wake.clear()
            failed = False
            with self.db.connect() as db:
                realms = [r[0] for r in db.execute("SELECT realm_id FROM remote_nodes")]
            for realm in realms:
                if self._closed.is_set():
                    return
                with self._lock:
                    with self.db.connect() as db:
                        row = db.execute("SELECT * FROM remote_nodes WHERE realm_id=?", (realm,)).fetchone()
                    if row:
                        try:
                            self._reconcile(row)
                        except Exception:
                            failed = True
                            with self.db.transaction() as db:
                                db.execute("UPDATE remote_nodes SET status='retry' WHERE realm_id=? AND status!='retry'", (realm,))
            delay = min((delay or 5) * 2, 300) if failed else None

    def stop(self):
        self._closed.set()
        self._wake.set()
        if self._worker:
            self._worker.join(timeout=6)
