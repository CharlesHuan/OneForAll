"""Single-event-loop signaling and opaque, end-to-end encrypted relay."""
from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field

from . import __version__
from .config import RelayConfig
from .remote_relay_protocol import (
    ATTENTION_SIGNAL_CAPABILITY,
    MAX_CONTROL_FRAME_BYTES,
    MAX_RELAY_FRAME_BYTES,
    SERVER_SHUTDOWN_CLOSE_CODE,
    SERVER_SHUTDOWN_CLOSE_REASON,
    TRANSPORTS,
    control_frame,
    decode_control_frame,
)
from .remote_relay_store import ApiError, RemoteRelayStore
from .ws_transport import WsConnection

DROPPED_LINK_TTL_MS = 300_000
MAX_DROPPED_LINKS_PER_HOST = 64
MAX_DROPPED_LINKS = 16_384
MAX_ICE_CANDIDATES_PER_CONNECTION = 256
ATTENTION_SIGNAL_BURST = 5
ATTENTION_SIGNAL_REFILL_PER_SEC = 1

_EVENTS = frozenset({
    "hello.ack", "connect.request", "connect.incoming", "connect.accepted", "connect.rejected",
    "signal.offer", "signal.answer", "transport.selected", "secure.handshake", "relay.first",
    "link.closed", "ws.closed", "ws.error", "http.error", "turn.credentials", "device.get",
})
_CODES = frozenset({
    "AUTH_INVALID", "AUTH_REQUIRED", "MEMBERSHIP_REQUIRED", "UNSUPPORTED_VERSION",
    "CAPABILITY_NOT_SUPPORTED", "RATE_LIMITED", "CONNECTION_NOT_FOUND", "CONNECTION_FAILED",
    "CONNECTION_REPLACED", "INVALID_MESSAGE", "HOST_OFFLINE", "FRAME_TOO_LARGE",
    "INTERNAL_ERROR", "SLOW_CONSUMER", "HELLO_TIMEOUT", "RELAY_ONLY", "ACCOUNT_AUTH_REQUIRED",
    "DEVICE_NOT_FOUND", "DEVICE_REVOKED", "PEER_IDENTITY_MISMATCH", "TOKEN_EXPIRED", "METHOD_NOT_FOUND",
})
_DEVICE_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", re.I)
_TRACE_PER_TYPE_PER_SECOND = 6


def _bounded(value, lower: int, upper: int, fallback: int) -> int:
    try:
        number = float(value)
        if number.is_integer() and lower <= number <= upper:
            return int(number)
    except (TypeError, ValueError, OverflowError):
        pass
    return fallback


def _modern_host(version: str) -> bool:
    match = re.fullmatch(r"v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:\+.*)?", version)
    if not match:
        return False
    return tuple(float(part) for part in match.groups()) >= (0, 2, 15)


@dataclass
class _Peer:
    ws: WsConnection
    id: str
    role: str
    capabilities: list[str]
    modern: bool
    last_pong: float = field(default_factory=time.monotonic)
    nonces: list[str] = field(default_factory=list)
    evicted_until: float = 0
    digest: dict | None = None
    attention_tokens: float = ATTENTION_SIGNAL_BURST
    last_refill: float = field(default_factory=time.monotonic)


@dataclass
class _Link:
    host: str
    client: str
    transports: list[str]
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    created: float = field(default_factory=time.monotonic)
    stage: str = "pending"
    counters: dict[str, int] = field(default_factory=dict)
    ice_candidates: int = 0


@dataclass
class _Tombstone:
    host: str
    client: str
    expires: float
    dropped_frames: int = 0


@dataclass
class _Window:
    """One-second budget. Stale traffic has its own bounded allowance."""

    limit: int
    start: float = field(default_factory=time.monotonic)
    frames: int = 0
    size: int = 0
    stale_frames: int = 0
    stale_size: int = 0

    def check(self, size: int) -> None:
        now = time.monotonic()
        if now - self.start >= 1:
            self.start = now
            self.frames = self.size = self.stale_frames = self.stale_size = 0
        if (self.frames + self.stale_frames + 1 > self.limit + max(2 * self.limit, 1024)
                or self.size + self.stale_size + size > 24 * MAX_RELAY_FRAME_BYTES):
            raise ApiError("RATE_LIMITED")

    def count(self, size: int, stale: bool) -> None:
        if stale:
            self.stale_frames += 1
            self.stale_size += size
            if self.stale_frames > max(2 * self.limit, 1024) or self.stale_size > 8 * MAX_RELAY_FRAME_BYTES:
                raise ApiError("RATE_LIMITED")
        else:
            self.frames += 1
            self.size += size
            if self.frames > self.limit or self.size > 16 * MAX_RELAY_FRAME_BYTES:
                raise ApiError("RATE_LIMITED")


class Gateway:
    def __init__(self, store: RemoteRelayStore, config: RelayConfig):
        self.store = store
        self.peers: dict[str, _Peer] = {}
        self.links: dict[str, _Link] = {}
        self.dropped_links: dict[str, _Tombstone] = {}
        self.sockets: set[WsConnection] = set()
        self.on_attention_signal: Callable[[str, str, dict], None] | None = None
        self.closed = False
        self.turn = bool(config.relay_turn_urls)
        self.supported = [
            f"transport.{name}" for name in TRANSPORTS if name != "turn" or self.turn
        ] + [ATTENTION_SIGNAL_CAPABILITY]
        self.hello_ms = _bounded(config.relay_hello_timeout_ms, 1000, 60_000, 5000)
        self.interval_ms = _bounded(config.relay_heartbeat_interval_ms, 5000, 120_000, 25_000)
        self.disconnect_ms = _bounded(config.relay_heartbeat_disconnect_ms, self.interval_ms * 2, 600_000,
                                      max(75_000, self.interval_ms * 3))
        self.grace_ms = _bounded(config.relay_force_terminate_grace_ms, 100, 10_000, 1000)
        self.frame_limit = _bounded(config.relay_max_frames_per_sec, 64, 65_536, 512)
        self.loop = asyncio.get_running_loop()
        self._trace_until = 0.0
        self._trace_counts: dict[str, int] = {}
        self.timer = self.loop.call_later(self.interval_ms / 1000, self._heartbeat)

    def trace_stage(self, kind: str, peer: _Peer | None = None, *, code: str = "", status: int = 0) -> None:
        """Bound writes on the relay loop. Never retain addresses, frame data or arbitrary strings."""
        if type(kind) is not str or kind not in _EVENTS:
            return
        # Only fixed event names enter the counter map. An HTTP error flood
        # cannot consume the diagnostics budget for a valid handshake.
        now = self.loop.time()
        if now >= self._trace_until:
            self._trace_counts.clear()
            self._trace_until = now + 1
        count = self._trace_counts.get(kind, 0)
        if count >= _TRACE_PER_TYPE_PER_SECOND:
            return
        self._trace_counts[kind] = count + 1
        event = {"type": kind}
        if code:
            event["code"] = code if type(code) is str and code in _CODES else "OTHER"
        if peer and peer.role in ("host", "client"):
            event["role"] = peer.role
            if isinstance(peer.id, str) and _DEVICE_UUID.fullmatch(peer.id):
                event["deviceId"] = peer.id[:8]
        if type(status) is int and 100 <= status <= 599:
            event["status"] = status
        try:
            print(json.dumps(event, separators=(",", ":")), flush=True)
        except (OSError, ValueError):
            pass  # A closed diagnostic stream must not affect signaling.

    def snapshot(self) -> dict:
        hosts = sum(p.role == "host" for p in self.peers.values())
        return {"online_hosts": hosts, "online_clients": len(self.peers) - hosts,
                "active_tunnels": len(self.links), "online_device_ids": list(self.peers)}

    def attention_digest(self, device_id: str) -> dict | None:
        peer = self.peers.get(device_id)
        return peer.digest.copy() if peer and peer.digest else None

    def authorize_ice(self, device_id: str, connection_id: str) -> bool:
        link = self.links.get(connection_id)
        return bool(link and device_id in (link.host, link.client) and link.stage != "pending"
                    and (link.stage != "ready" or link.transports != ["relay"])
                    and link.host in self.peers and link.client in self.peers)

    def _close(self, ws: WsConnection, code: int, reason: str) -> None:
        if ws.is_open:
            ws.close(code, reason)
            self.loop.call_later(self.grace_ms / 1000, ws.terminate)

    def shutdown(self) -> None:
        self.closed = True
        self.timer.cancel()
        self.peers.clear()
        self.links.clear()
        self.dropped_links.clear()
        for ws in self.sockets:
            self._close(ws, SERVER_SHUTDOWN_CLOSE_CODE, SERVER_SHUTDOWN_CLOSE_REASON)

    def disconnect_device(self, device_id: str, code: str = "AUTH_INVALID") -> None:
        peer = self.peers.pop(device_id, None)
        for link in list(self.links.values()):
            if device_id in (link.host, link.client):
                self._drop(link, code)
        if peer:
            self.trace_stage("ws.closed", peer, code=code)
            self._close(peer.ws, 4003 if code == "CONNECTION_REPLACED" else 4001, code)

    def _heartbeat(self) -> None:
        if self.closed:
            return
        self.timer = self.loop.call_later(self.interval_ms / 1000, self._heartbeat)
        now = time.monotonic()
        for peer in list(self.peers.values()):
            if now - peer.last_pong > self.disconnect_ms / 1000:
                self.disconnect_device(peer.id, "CONNECTION_FAILED")
                continue
            nonce = str(uuid.uuid4())
            peer.nonces = peer.nonces[-1:] + [nonce]
            self._send(peer, control_frame("ping", nonce=nonce))
        for link in list(self.links.values()):
            if link.stage != "ready" and now - link.created > 30:
                self._drop(link, "CONNECTION_FAILED")
        self._prune(now)

    def _send(self, peer: _Peer, frame: dict) -> None:
        if not peer.ws.is_open:
            return
        if peer.ws.buffered_amount() > 4 * MAX_RELAY_FRAME_BYTES:
            self.disconnect_device(peer.id, "SLOW_CONSUMER")
            return
        try:
            peer.ws.send_text(json.dumps(frame, ensure_ascii=False, separators=(",", ":")))
            if frame["type"] in ("hello.ack", "connect.incoming"):
                self.trace_stage(frame["type"], peer)
        except OSError:
            # A reset on the receiving socket is unrelated to the sender.
            peer.ws.terminate()
            self.disconnect_device(peer.id, "CONNECTION_FAILED")

    def _prune(self, now: float) -> None:
        # Entries are inserted in expiration order.
        while self.dropped_links:
            oldest = next(iter(self.dropped_links))
            if self.dropped_links[oldest].expires > now:
                break
            del self.dropped_links[oldest]

    def _evict(self, connection_id: str) -> None:
        entry = self.dropped_links.pop(connection_id)
        for device_id in (entry.host, entry.client):
            peer = self.peers.get(device_id)
            if peer:
                peer.evicted_until = max(peer.evicted_until, entry.expires)

    def _drop(self, link: _Link, code: str | None = None) -> None:
        if not self.links.pop(link.id, None):
            return
        self.trace_stage("link.closed", self.peers.get(link.client), code=code or "")
        now = time.monotonic()
        self._prune(now)
        ids = [key for key, entry in self.dropped_links.items() if entry.host == link.host]
        if len(ids) >= MAX_DROPPED_LINKS_PER_HOST:
            self._evict(ids[0])
        if len(self.dropped_links) >= MAX_DROPPED_LINKS:
            self._evict(next(iter(self.dropped_links)))
        self.dropped_links[link.id] = _Tombstone(link.host, link.client, now + DROPPED_LINK_TTL_MS / 1000)
        if code:
            for device_id in (link.host, link.client):
                peer = self.peers.get(device_id)
                if peer and (peer.role == "client" or peer.modern):
                    self._send(peer, control_frame("error", code=code, message=code, connectionId=link.id,
                                                   retryable=True))

    def _stale(self, peer: _Peer, frame: dict) -> bool:
        key = frame["payload"].get("connectionId")
        if not key or key in self.links:
            return False
        entry = self.dropped_links.get(key)
        now = time.monotonic()
        if entry is None:
            return now < peer.evicted_until
        if entry.expires <= now:
            del self.dropped_links[key]
            return False
        if peer.id not in (entry.host, entry.client):
            return False
        entry.dropped_frames += 1
        return True

    def _hello(self, ws: WsConnection, frame: dict) -> _Peer:
        if frame["type"] != "hello":
            raise ApiError("AUTH_REQUIRED")
        p = frame["payload"]
        device = self.store.authenticate(p["accessToken"])["descriptor"]
        if device["deviceId"] != p["deviceId"] or device["role"] != p["role"]:
            raise ApiError("AUTH_INVALID")
        if 1 not in p["protocols"]:
            raise ApiError("UNSUPPORTED_VERSION")
        self.disconnect_device(device["deviceId"], "CONNECTION_REPLACED")
        caps = [cap for cap in self.supported if cap in p["capabilities"]]
        peer = _Peer(ws, device["deviceId"], device["role"], caps,
                     _modern_host(p.get("clientVersion", device["clientVersion"])))
        self.store.touch(peer.id, p.get("clientVersion", ""), p.get("harnessVersion", ""))
        self.peers[peer.id] = peer
        webrtc = any(cap in caps for cap in ("transport.lan", "transport.p2p", "transport.turn"))
        self._send(peer, control_frame(
            "hello.ack", protocol=1, serverVersion=f"eva-remote/{__version__}", connectionSessionId=str(uuid.uuid4()),
            heartbeatIntervalMs=self.interval_ms, maxControlFrameBytes=MAX_CONTROL_FRAME_BYTES,
            maxRelayFrameBytes=MAX_RELAY_FRAME_BYTES, capabilities=caps, webrtcEnabled=webrtc,
            webrtcFallbackTimeoutMs=3000 if webrtc and not self.turn else 12_000,
        ))
        return peer

    def _error(self, ws: WsConnection, peer: _Peer | None, frame: dict | None, code: str) -> None:
        self.trace_stage("ws.error", peer, code=code)
        # An authenticated, well-formed link failure must not kill unrelated tunnels.
        key = frame["payload"].get("connectionId") if frame else None
        if peer and key and code != "RATE_LIMITED":
            link = self.links.get(key)
            if link and peer.id in (link.host, link.client):
                self._drop(link, code)
            else:
                self._send(peer, control_frame("error", code=code, message=code, connectionId=key, retryable=False))
            return
        ws.send_text(json.dumps(control_frame("error", code=code, message=code, retryable=False)))
        if peer:
            self.disconnect_device(peer.id, code)
        else:
            self._close(ws, 4001, code)

    def _hello_timeout(self, ws: WsConnection) -> None:
        if ws.is_open:
            self.trace_stage("ws.error", code="HELLO_TIMEOUT")
            ws.send_text(json.dumps(control_frame("error", code="HELLO_TIMEOUT", retryable=True,
                                                 message=f"Hello handshake timed out after {self.hello_ms}ms")))
            self._close(ws, 4001, "CONNECTION_FAILED")

    async def handle(self, ws: WsConnection, address: str) -> None:
        self.sockets.add(ws)
        peer = None
        deadline = self.loop.call_later(self.hello_ms / 1000, self._hello_timeout, ws)
        budget = _Window(self.frame_limit)
        try:
            while ws.is_open and not self.closed:
                data = await ws.recv()
                if data is None or not ws.is_open:
                    break
                frame = None
                try:
                    if not isinstance(data, str):
                        raise ApiError("INVALID_MESSAGE")
                    size = len(data.encode())
                    budget.check(size)
                    frame = decode_control_frame(data, size)
                    if peer is None:
                        budget.count(size, False)
                        peer = self._hello(ws, frame)
                        deadline.cancel()
                    else:
                        if frame["type"] == "hello":
                            raise ApiError("INVALID_MESSAGE")
                        if self.peers.get(peer.id) is not peer:
                            raise ApiError("AUTH_INVALID")
                        # Store invalidations remove the peer and all its links on
                        # this loop after commit. Avoid two SQLite opens per frame.
                        stale = self._stale(peer, frame)
                        budget.count(size, stale)
                        if not stale:
                            self._route(peer, frame)
                except ApiError as exc:
                    self._error(ws, peer, frame, exc.code)
                except (ValueError, TypeError, sqlite3.Error):
                    self._error(ws, peer, frame, "INVALID_MESSAGE")
                # A full input buffer can satisfy multiple recv()s synchronously.
                # Yield to invalidations, deadlines and other peers between frames.
                await asyncio.sleep(0)
        finally:
            deadline.cancel()
            self.sockets.discard(ws)
            if peer and self.peers.get(peer.id) is peer:
                self.disconnect_device(peer.id, "CONNECTION_FAILED")

    def _connect(self, peer: _Peer, request: dict) -> None:
        if peer.role != "client":
            raise ApiError("MEMBERSHIP_REQUIRED")
        self.trace_stage("connect.request", peer)
        host = self.peers.get(request["hostDeviceId"])
        if host and time.monotonic() - host.last_pong > self.disconnect_ms / 1000:
            self.disconnect_device(host.id, "CONNECTION_FAILED")
            host = None
        if not host or host.role != "host":
            self.trace_stage("ws.error", peer, code="HOST_OFFLINE")
            self._send(peer, control_frame("error", code="HOST_OFFLINE", message="Host is offline.", retryable=True))
            return
        self.store.get(host.id)
        identity_key = self.store.get(peer.id)["descriptor"]["identityKey"]
        transports = [name for name in dict.fromkeys(request["preferredTransports"])
                      if f"transport.{name}" in peer.capabilities and f"transport.{name}" in host.capabilities]
        if "relay" not in transports:
            raise ApiError("CAPABILITY_NOT_SUPPORTED")
        for old in list(self.links.values()):
            if old.client == peer.id or (old.host == host.id and not host.modern):
                self._drop(old, "CONNECTION_REPLACED")
        if len(self.links) >= 256:
            raise ApiError("RATE_LIMITED")
        link = _Link(host.id, peer.id, transports)
        self.links[link.id] = link
        self._send(host, control_frame(
            "connect.incoming", connectionId=link.id, clientDeviceId=peer.id, authorization="account",
            clientIdentityKey=identity_key, preferredTransports=transports,
        ))

    def _attention(self, peer: _Peer, digest: dict) -> None:
        if peer.role != "host":
            raise ApiError("MEMBERSHIP_REQUIRED")
        if ATTENTION_SIGNAL_CAPABILITY not in peer.capabilities:
            raise ApiError("CAPABILITY_NOT_SUPPORTED")
        if peer.digest and digest["revision"] <= peer.digest["revision"]:
            return
        # Throttle notification fan-out only. Discovery always sees the newest digest.
        peer.digest = digest
        now = time.monotonic()
        peer.attention_tokens = min(ATTENTION_SIGNAL_BURST, peer.attention_tokens
                                    + (now - peer.last_refill) * ATTENTION_SIGNAL_REFILL_PER_SEC)
        peer.last_refill = now
        if peer.attention_tokens < 1 and digest["urgency"] != "critical" and digest["urgentKind"] != "clear":
            return
        peer.attention_tokens = max(0, peer.attention_tokens - 1)
        if self.on_attention_signal:
            self.on_attention_signal(peer.id, self.store.get(peer.id)["descriptor"]["name"], digest.copy())

    def _route(self, peer: _Peer, frame: dict) -> None:
        kind, p = frame["type"], frame["payload"]
        if kind == "ping":
            self._send(peer, control_frame("pong", nonce=p["nonce"]))
            return
        if kind == "pong":
            if p["nonce"] in peer.nonces:
                peer.last_pong = time.monotonic()
                del peer.nonces[:peer.nonces.index(p["nonce"]) + 1]
            return
        if kind == "connect.request":
            return self._connect(peer, p)
        if kind == "host.attention.signal":
            return self._attention(peer, p["digest"])

        link = self.links.get(p.get("connectionId"))
        if not link or peer.id not in (link.host, link.client):
            raise ApiError("CONNECTION_NOT_FOUND")
        client = peer.id == link.client
        other_id = link.host if client else link.client
        other = self.peers.get(other_id)
        if not other:
            raise ApiError("CONNECTION_FAILED")
        if kind in ("connect.accepted", "connect.rejected"):
            if client or link.stage != "pending":
                raise ApiError("INVALID_MESSAGE")
            self.trace_stage(kind, peer)
            if kind == "connect.rejected":
                self._drop(link)
            else:
                link.stage = "accepted"
            self._send(other, frame)
            return
        if p.get("targetDeviceId") != other.id or link.stage == "pending":
            raise ApiError("CONNECTION_NOT_FOUND")

        if kind.startswith("signal."):
            if link.stage == "ready":
                return
            if link.transports == ["relay"]:
                if kind == "signal.offer":
                    self.trace_stage(kind, peer, code="RELAY_ONLY")
                return
            if (kind == "signal.offer" and not client) or (kind == "signal.answer" and client):
                raise ApiError("INVALID_MESSAGE")
            if kind == "signal.ice":
                link.ice_candidates += 1
                if link.ice_candidates > MAX_ICE_CANDIDATES_PER_CONNECTION:
                    raise ApiError("INVALID_MESSAGE")
            else:
                self.trace_stage(kind, peer)
        elif kind == "transport.selected":
            if not client:
                return
            if link.stage not in ("accepted", "handshake"):
                raise ApiError("INVALID_MESSAGE")
            selected = p["transport"]
            if selected == "lan" and "lan" not in link.transports and "p2p" in link.transports:
                selected = "p2p"
            if selected not in link.transports:
                raise ApiError("CAPABILITY_NOT_SUPPORTED")
            self.trace_stage(kind, peer)
            if selected == "relay" and not other.modern:
                return
            frame = control_frame(kind, **{**p, "transport": selected})
        elif kind == "secure.handshake":
            if client and p["step"] == 1 and link.stage == "accepted":
                link.stage = "handshake"
            elif not client and p["step"] == 2 and link.stage == "handshake":
                link.stage = "ready"
            else:
                raise ApiError("INVALID_MESSAGE")
            self.trace_stage(kind, peer)
        elif kind == "relay":
            if link.stage != "ready" or p["counter"] <= link.counters.get(peer.id, -1):
                raise ApiError("INVALID_MESSAGE")
            if peer.id not in link.counters:
                self.trace_stage("relay.first", peer)
            link.counters[peer.id] = p["counter"]
            # A ping waits behind the data for this peer, on a slow line too long for its answer to count.
            # But what the peer sends shows as well that it is there.
            peer.last_pong = time.monotonic()
        else:
            raise ApiError("INVALID_MESSAGE")
        self._send(other, frame)
