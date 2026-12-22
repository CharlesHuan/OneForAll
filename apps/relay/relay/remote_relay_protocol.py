"""Control wire format shared by the relay and tools/remote_host/src/vendor/protocol."""
from __future__ import annotations

import json
import math
import re
import time
import uuid
from typing import Any
from urllib.parse import urlsplit

MAX_CONTROL_FRAME_BYTES = 64 * 1024
MAX_RELAY_FRAME_BYTES = 1024 * 1024
SERVER_SHUTDOWN_CLOSE_CODE = 4009
SERVER_SHUTDOWN_CLOSE_REASON = "server shutdown"
ATTENTION_SIGNAL_CAPABILITY = "attention.signal.v1"
TRANSPORTS = ("lan", "p2p", "turn", "relay")
_MAX_SAFE_INTEGER = 2**53 - 1


class ApiError(Exception):
    def __init__(self, code: str, status: int = 400) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


def _require(ok: bool) -> None:
    if not ok:
        raise ApiError("INVALID_MESSAGE")


def _unique_object(pairs: list[tuple[str, Any]]) -> dict:
    obj = dict(pairs)
    _require(len(obj) == len(pairs))
    return obj


def _number(text: str) -> float | int:
    value = float(text)
    _require(math.isfinite(value))
    return int(value) if value.is_integer() else value


def parse_wire_json(data: str | bytes) -> Any:
    """Reject duplicate keys at every nesting depth, including escaped aliases."""
    try:
        if isinstance(data, bytes):
            data = data.decode("utf-8-sig")
        value = json.loads(data, object_pairs_hook=_unique_object, parse_constant=_number, parse_float=_number)
        if "\\u" in data:
            # An escaped lone surrogate is legal to Python's JSON parser but
            # cannot be sent over a UTF-8 socket or compared to a SQLite key.
            json.dumps(value, ensure_ascii=False).encode()
        return value
    except (ValueError, RecursionError):
        # A JSONDecodeError can contain the original credentials or payload.
        raise ApiError("INVALID_MESSAGE") from None


def control_frame(kind: str, **payload) -> dict:
    return {"v": 1, "id": str(uuid.uuid4()), "type": kind, "timestamp": int(time.time() * 1000),
            "payload": payload}


def _integer(value: Any, low: int = 0, high: int = _MAX_SAFE_INTEGER) -> bool:
    return type(value) is int and low <= value <= high


def _text(value: Any, maximum: int | None = None) -> bool:
    return (isinstance(value, str) and bool(value)
            and (maximum is None or len(value.encode("utf-16-le")) <= maximum * 2))


def _base64url(value: Any) -> bool:
    if not _text(value) or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        return False
    # Unpadded base64url has exactly zero, four, or two unused low bits.
    remainder = len(value) % 4
    return (remainder == 0 or (remainder == 2 and value[-1] in "AQgw")
            or (remainder == 3 and value[-1] in "AEIMQUYcgkosw048"))


def _capabilities(value: Any) -> bool:
    return (isinstance(value, list) and len(value) <= 128 and all(_text(item) for item in value)
            and len(value) == len(set(value)))


def _pick(obj: dict, fields: str) -> dict:
    # Like z.object(), discard unknown fields instead of passing arbitrary data on.
    return {key: obj[key] for key in fields.split() if key in obj}


def _attention(payload: dict) -> dict:
    digest = payload.get("digest")
    _require(set(payload) == {"digest"} and isinstance(digest, dict))
    counts = {"pendingApprovals", "pendingQuestions", "runningSessions", "completedUnread"}
    _require(set(digest) - {"attentionToken"} == counts | {"revision", "urgentKind", "urgency", "updatedAt"})
    _require(all(_integer(digest[key], 0, 99) for key in counts))
    _require(_integer(digest["revision"]) and _integer(digest["updatedAt"]))
    _require(digest["urgentKind"] in (
        "approval_needed", "question_needed", "turn_completed", "turn_failed", "clear", None,
    ))
    _require(digest["urgency"] in ("critical", "normal", "silent"))
    if "attentionToken" in digest:
        token = digest["attentionToken"]
        _require(isinstance(token, str) and re.fullmatch(r"[a-f0-9]{32}", token) is not None)
    return payload


def _hello(kind: str, p: dict) -> dict:
    if kind == "hello":
        _require(p.get("role") in ("host", "client") and _text(p.get("deviceId")) and _text(p.get("accessToken")))
        protocols = p.get("protocols")
        _require(isinstance(protocols, list) and 1 <= len(protocols) <= 16
                 and all(_integer(i) for i in protocols) and len(protocols) == len(set(protocols)))
        _require(_capabilities(p.get("capabilities")))
        _require(all(isinstance(p.get(key, ""), str) for key in ("clientVersion", "harnessVersion")))
        tickets = p.get("recoveryTickets", [])
        _require(isinstance(tickets, list) and len(tickets) <= 64 and all(_text(t, 4096) for t in tickets))
        return _pick(p, "role deviceId accessToken protocols capabilities clientVersion "
                        "harnessVersion recoveryTickets")
    _require(_integer(p.get("protocol"), 1, 1) and _text(p.get("serverVersion"))
             and _text(p.get("connectionSessionId")) and _integer(p.get("heartbeatIntervalMs"), 1)
             and _integer(p.get("maxControlFrameBytes"), 1, MAX_CONTROL_FRAME_BYTES)
             and _integer(p.get("maxRelayFrameBytes"), 1, MAX_RELAY_FRAME_BYTES)
             and _capabilities(p.get("capabilities", [])) and type(p.get("webrtcEnabled", False)) is bool
             and _integer(p.get("webrtcFallbackTimeoutMs", 1), 1))
    return _pick(p, "protocol serverVersion connectionSessionId heartbeatIntervalMs maxControlFrameBytes "
                    "maxRelayFrameBytes capabilities webrtcEnabled webrtcFallbackTimeoutMs")


def _connect(kind: str, p: dict) -> dict:
    if kind in ("connect.request", "connect.incoming"):
        choices = p.get("preferredTransports")
        _require(isinstance(choices, list) and 1 <= len(choices) <= len(TRANSPORTS)
                 and all(choice in TRANSPORTS for choice in choices))
        if kind == "connect.request":
            _require(_text(p.get("hostDeviceId")))
            return _pick(p, "hostDeviceId preferredTransports")
    _require(_text(p.get("connectionId")))
    if kind == "connect.rejected":
        _require(isinstance(p.get("code", ""), str) and isinstance(p.get("message", ""), str))
        return _pick(p, "connectionId code message")
    for key in ("recoveryTicket", "relayRecoveryTicket"):
        _require(key not in p or _text(p[key], 4096))
    for key in ("relayTicket", "relayNodeId"):
        _require(key not in p or _text(p[key]))
    _require(_integer(p.get("relayEpoch", 0)))
    if "relayEndpoint" in p:
        _require(_text(p["relayEndpoint"]))
        try:
            url = urlsplit(p["relayEndpoint"])
            _require(bool(url.scheme))
            if url.scheme in ("http", "https", "ws", "wss"):
                _require(bool(url.hostname) and not re.search(r"[\s<>^|]", url.hostname))
            # Accessing .port also validates the numeric range.
            _require(url.port is None or 0 <= url.port <= 65535)
        except ValueError:
            raise ApiError("INVALID_MESSAGE") from None
    fields = "connectionId recoveryTicket relayRecoveryTicket relayEndpoint relayTicket relayNodeId relayEpoch "
    if kind == "connect.accepted":
        _require(type(p.get("parallelConnections", False)) is bool
                 and _integer(p.get("webrtcFallbackTimeoutMs", 1), 1, 2**31 - 1))
        return _pick(p, fields + "parallelConnections webrtcFallbackTimeoutMs")
    _require(_integer(p.get("memberUploadExpiresAt", 1), 1) and _text(p.get("clientDeviceId"))
             and p.get("authorization") == "account" and _base64url(p.get("clientIdentityKey"))
             and len(p["clientIdentityKey"]) == 43)
    return _pick(p, fields + "memberUploadExpiresAt clientDeviceId clientIdentityKey "
                             "authorization preferredTransports")


def _payload(kind: str, p: dict) -> dict:
    if kind in ("hello", "hello.ack"):
        return _hello(kind, p)
    if kind in ("connect.request", "connect.incoming", "connect.accepted", "connect.rejected"):
        return _connect(kind, p)
    if kind == "host.attention.signal":
        return _attention(p)
    if kind in ("ping", "pong"):
        _require(_text(p.get("nonce")))
        return _pick(p, "nonce")
    if kind == "error":
        _require(_text(p.get("code")) and _text(p.get("message")) and type(p.get("retryable", False)) is bool
                 and ("connectionId" not in p or _text(p["connectionId"])))
        return _pick(p, "code message retryable connectionId")
    if kind in ("connection.lease.request", "connection.lease.ack", "connection.lease.close"):
        _require(_text(p.get("connectionId"), 128))
        if kind == "connection.lease.close":
            return _pick(p, "connectionId")
        _require(_text(p.get("requestId"), 128) and _text(p.get("ticket"), 4096))
        if kind == "connection.lease.ack":
            _require(p.get("leaseMs") == 300_000)
            return _pick(p, "connectionId requestId ticket leaseMs")
        return _pick(p, "connectionId requestId ticket")

    _require(_text(p.get("connectionId")) and _text(p.get("targetDeviceId")))
    fields = "connectionId targetDeviceId "
    if kind == "secure.handshake":
        _require(_integer(p.get("step"), 1, 2) and _base64url(p.get("data")))
        return _pick(p, fields + "step data")
    if kind == "relay":
        _require(_integer(p.get("counter")) and _base64url(p.get("ciphertext")))
        return _pick(p, fields + "counter ciphertext")
    if kind in ("signal.offer", "signal.answer"):
        _require(_text(p.get("sdp")))
        return _pick(p, fields + "sdp")
    if kind == "signal.ice":
        c = p.get("candidate")
        _require(isinstance(c, dict) and isinstance(c.get("candidate", ""), str))
        _require(all(c.get(key) is None or isinstance(c[key], str) for key in ("sdpMid", "usernameFragment")))
        if "sdpMLineIndex" in c and not _integer(c["sdpMLineIndex"]):
            c["sdpMLineIndex"] = None
        return {**_pick(p, fields), "candidate": _pick(c, "candidate sdpMid sdpMLineIndex usernameFragment")}
    if kind == "transport.selected":
        _require(p.get("transport") in TRANSPORTS and ("turnNode" not in p or _text(p["turnNode"], 253)))
        return _pick(p, fields + "transport turnNode")
    raise ApiError("INVALID_MESSAGE")


def decode_control_frame(text: str, size: int) -> dict:
    frame = parse_wire_json(text)
    # The v1 gateway checks envelope.v before the object schema. JS arrays
    # (including []) and objects are truthy, even when empty.
    if not isinstance(frame, dict):
        raise ApiError("UNSUPPORTED_VERSION" if frame or isinstance(frame, list) else "INVALID_MESSAGE")
    if not _integer(frame.get("v"), 1, 1):
        raise ApiError("UNSUPPORTED_VERSION")
    _require(set(frame) == {"v", "id", "type", "timestamp", "payload"})
    _require(_text(frame["id"]) and _text(frame["type"]) and _integer(frame["timestamp"], 1)
             and isinstance(frame["payload"], dict))
    _require(size <= (MAX_RELAY_FRAME_BYTES if frame["type"] == "relay" else MAX_CONTROL_FRAME_BYTES))
    frame["payload"] = _payload(frame["type"], frame["payload"])
    return frame
