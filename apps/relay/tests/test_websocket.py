"""Real loopback WebSockets for both the gateway and the packaged Host tests."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import http.client
import json
import secrets
import socket
import shutil
import subprocess
import ssl
import struct
import tempfile
import time
import unittest
import uuid
from dataclasses import dataclass, replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from relay import __version__, node
from relay.config import RelayConfig
from relay.db import Database
from relay.remote_relay import RemoteRelayServer, relay_origins
from relay.remote_relay_protocol import ApiError
from relay.remote_relay_gateway import _TRACE_PER_TYPE_PER_SECOND
from relay.remote_relay_store import RemoteRelayStore


class RelayClient:
    """Independent synchronous RFC 6455 test client. No frame contents in errors."""

    def __init__(self, port: int, path="/ws/v1/connect", headers: dict | None = None, timeout=8, tls=None):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout)
        if tls:
            self.sock = tls.wrap_socket(self.sock, server_hostname="127.0.0.1")
        self.reader = self.sock.makefile("rb")
        try:
            key = base64.b64encode(secrets.token_bytes(16)).decode()
            request = {
                "Host": f"127.0.0.1:{port}", "Connection": "keep-alive, Upgrade", "Upgrade": "websocket",
                "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13", **(headers or {}),
            }
            fields = "".join(f"{k}: {v}\r\n" for k, v in request.items())
            self.sock.sendall(f"GET {path} HTTP/1.1\r\n{fields}\r\n".encode())
            status = int(self.reader.readline().split()[1])
            if status != 101:
                raise AssertionError(f"WebSocket upgrade returned HTTP {status}")
            response = http.client.parse_headers(self.reader)
            expected = hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            if response["Sec-WebSocket-Accept"] != base64.b64encode(expected).decode():
                raise AssertionError("Incorrect Sec-WebSocket-Accept")
        except Exception:
            self.close()
            raise

    def close(self):
        self.reader.close()
        self.sock.close()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    def write(self, opcode: int, data: bytes, final=True):
        size = len(data)
        if size < 126:
            length = bytes([128 | size])
        elif size < 65536:
            length = struct.pack("!BH", 254, size)
        else:
            length = struct.pack("!BQ", 255, size)
        mask = secrets.token_bytes(4)
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.sock.sendall(bytes([opcode | (128 if final else 0)]) + length + mask + payload)

    def read(self) -> tuple[int, bytes]:
        head = self.reader.read(2)
        if len(head) != 2 or not head[0] & 128 or head[1] & 128:
            raise AssertionError("Missing or invalid server frame")
        size = head[1]
        if size >= 126:
            size = int.from_bytes(self.reader.read(2 if size == 126 else 8), "big")
        return head[0] & 15, self.reader.read(size)

    @staticmethod
    def encode(frame_type: str, payload: dict) -> bytes:
        frame = {"v": 1, "id": str(uuid.uuid4()), "timestamp": int(time.time() * 1000),
                 "type": frame_type, "payload": payload}
        return json.dumps(frame, separators=(",", ":")).encode()

    def send(self, frame_type: str, payload: dict):
        self.write(1, self.encode(frame_type, payload))

    def recv_frame(self) -> dict:
        opcode, data = self.read()
        if opcode != 1:
            raise AssertionError(f"Unexpected opcode {opcode}")
        frame = json.loads(data)
        if frame.keys() != {"v", "id", "timestamp", "type", "payload"} or frame["v"] != 1:
            raise AssertionError("Invalid control frame envelope")
        return frame

    def recv(self, expected_type: str) -> dict:
        frame = self.recv_frame()
        if frame["type"] != expected_type:
            raise AssertionError(f"Expected {expected_type}, received {frame['type']}")
        return frame["payload"]

    def hello(self, device: dict, access_token: str, capabilities: list[str] | None = None) -> dict:
        self.send("hello", {
            "deviceId": device["deviceId"], "role": device["role"], "accessToken": access_token,
            "protocols": [1], "capabilities": ["transport.relay"] if capabilities is None else capabilities,
            "clientVersion": device["clientVersion"],
        })
        return self.recv("hello.ack")


class TestRelayWebSockets(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config = RelayConfig(data_dir=root, relay_hello_timeout_ms=1000)
        db = Database(root)
        db.initialize()
        self.store = RemoteRelayStore(db)
        self.host = self.device("host")
        self.client = self.device("client")
        self.host_token = self.store.register(self.host)["accessToken"]
        self.token = self.store.register(self.client)["accessToken"]

    @staticmethod
    def device(role):
        return {"deviceId": str(uuid.uuid4()), "role": role, "name": role,
                "identityKey": secrets.token_urlsafe(32), "platform": "win32" if role == "host" else "android",
                "clientVersion": "0.6.9"}

    def start(self, **kwargs):
        self.server = RemoteRelayServer(replace(self.config, **kwargs), self.store)
        self.port = self.server.start(0)
        self.addCleanup(self.server.stop)
        self.gateway = self.server.gateway

    def socket(self, **kwargs):
        return self.enterContext(RelayClient(self.port, **kwargs))

    def pair(self, *, caps=None):
        self.h, self.c = self.socket(), self.socket()
        self.ack = self.h.hello(self.host, self.host_token, caps)
        self.c.hello(self.client, self.token, caps)

    def request(self, choices=None):
        self.c.send("connect.request", {"hostDeviceId": self.host["deviceId"],
                                        "preferredTransports": choices or ["relay"]})
        incoming = self.h.recv("connect.incoming")
        self.assertEqual(incoming["authorization"], "account")
        self.assertEqual(incoming["clientDeviceId"], self.client["deviceId"])
        self.assertEqual(incoming["clientIdentityKey"], self.client["identityKey"])
        self.key = incoming["connectionId"]
        self.to_host = {"connectionId": self.key, "targetDeviceId": self.host["deviceId"]}
        self.to_client = {"connectionId": self.key, "targetDeviceId": self.client["deviceId"]}
        return incoming["preferredTransports"]

    def accept(self):
        self.h.send("connect.accepted", {"connectionId": self.key, "parallelConnections": True})
        self.assertEqual(self.c.recv("connect.accepted"), {"connectionId": self.key, "parallelConnections": True})

    def handshake(self):
        for step, source, target, fields in [(1, self.c, self.h, self.to_host), (2, self.h, self.c, self.to_client)]:
            message = {**fields, "step": step, "data": secrets.token_urlsafe(48)}
            source.send("secure.handshake", message)
            self.assertTrue(target.recv("secure.handshake") == message)

    def get(self, path, status=200, token=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("GET", "/api/v1/" + path, headers={"Authorization": "Bearer " + (token or self.token)})
            response = conn.getresponse()
            self.assertEqual(response.status, status)
            return json.loads(response.read())
        finally:
            conn.close()

    def on_loop(self, callback):
        async def run():
            return callback()

        return asyncio.run_coroutine_threadsafe(run(), self.gateway.loop).result(timeout=5)

    def expect_close(self, client, code, reason=""):
        opcode, payload = client.read()
        self.assertEqual(opcode, 8)
        self.assertEqual(int.from_bytes(payload[:2], "big"), code)
        self.assertEqual(payload[2:].decode(), reason)

    def ping(self, client):
        nonce = str(uuid.uuid4())
        client.send("ping", {"nonce": nonce})
        self.assertEqual(client.recv("pong"), {"nonce": nonce})

    def capture_diagnostics(self):
        events = []
        self.enterContext(patch("relay.remote_relay_gateway.print", create=True,
                                new=lambda line, *, flush: events.append(json.loads(line))))
        return events

    def test_diagnostics_allow_only_fixed_fields_and_uuid_prefixes(self):
        events = self.capture_diagnostics()
        self.start()

        def emit():
            trace = self.gateway.trace_stage
            trace("unknown\nvalue")
            trace("ws.error", SimpleNamespace(role="other", id=str(uuid.uuid4())), code="arbitrary\nvalue")
            trace("device.get", SimpleNamespace(role="host", id="abcdef01-" + "-" * 27), status=200)
            trace("connect.request", SimpleNamespace(role="client", id="01234567-89ab-7abc-9def-0123456789ab"))
            for status in (99, 600, True, "200", 200.0, 403):
                trace("http.error", code="AUTH_INVALID", status=status)

        self.on_loop(emit)
        self.assertEqual(events, [
            {"type": "ws.error", "code": "OTHER"},
            {"type": "device.get", "role": "host", "status": 200},
            {"type": "connect.request", "role": "client", "deviceId": "01234567"},
            *[{"type": "http.error", "code": "AUTH_INVALID"}] * 5,
            {"type": "http.error", "code": "AUTH_INVALID", "status": 403},
        ])

    def test_diagnostic_flood_is_bounded_and_cannot_suppress_other_stages(self):
        events = self.capture_diagnostics()
        self.start()

        def flood():
            with patch.object(self.gateway.loop, "time", return_value=10) as now:
                for _ in range(1000):
                    self.gateway.trace_stage("ws.error", code="INVALID_MESSAGE")
                self.gateway.trace_stage("secure.handshake")
                now.return_value += 1
                self.gateway.trace_stage("ws.error", code="TOKEN_EXPIRED")

        self.on_loop(flood)
        self.assertEqual(events, [
            *[{"type": "ws.error", "code": "INVALID_MESSAGE"}] * _TRACE_PER_TYPE_PER_SECOND,
            {"type": "secure.handshake"},
            {"type": "ws.error", "code": "TOKEN_EXPIRED"},
        ])
        with patch("relay.remote_relay_gateway.print", side_effect=ValueError):
            self.pair()
            self.request()
            self.accept()
            self.handshake()

    def test_diagnostics_follow_valid_transitions_and_never_log_payloads(self):
        events = self.capture_diagnostics()
        self.start()
        self.pair()
        self.request()
        link = self.on_loop(lambda: self.gateway.links[self.key])
        self.h.send("connect.rejected", {"connectionId": self.key, "code": "untrusted", "message": "private"})
        self.c.recv("connect.rejected")
        self.on_loop(lambda: self.gateway._drop(link))
        self.request()
        self.get("devices/" + self.client["deviceId"], token=self.host_token)
        self.accept()
        self.get("turn/credentials?connection_id=" + self.key)
        self.c.send("signal.offer", {**self.to_host, "sdp": "private"})
        self.c.send("transport.selected", {**self.to_host, "transport": "relay"})
        self.h.recv("transport.selected")
        self.handshake()
        for counter in range(2):
            self.c.send("relay", {**self.to_host, "counter": counter, "ciphertext": secrets.token_urlsafe(32)})
            self.h.recv("relay")
        self.h.send("secure.handshake", {**self.to_client, "step": 2, "data": secrets.token_urlsafe(48)})
        self.c.recv("error")
        client = {"role": "client", "deviceId": self.client["deviceId"][:8]}
        host = {"role": "host", "deviceId": self.host["deviceId"][:8]}
        # Suppress raw diagnostics on assertion failure as well.
        self.assertTrue(events == [
            {"type": "hello.ack", **host}, {"type": "hello.ack", **client},
            {"type": "connect.request", **client}, {"type": "connect.incoming", **host},
            {"type": "connect.rejected", **host}, {"type": "link.closed", **client},
            {"type": "connect.request", **client}, {"type": "connect.incoming", **host},
            {"type": "device.get", "status": 200, **host}, {"type": "connect.accepted", **host},
            {"type": "turn.credentials", "status": 200, **client},
            {"type": "signal.offer", "code": "RELAY_ONLY", **client},
            {"type": "transport.selected", **client},
            {"type": "secure.handshake", **client}, {"type": "secure.handshake", **host},
            {"type": "relay.first", **client},
            {"type": "ws.error", "code": "INVALID_MESSAGE", **host},
            {"type": "link.closed", "code": "INVALID_MESSAGE", **client},
        ])

    def test_upgrade_origin_harmony_and_path(self):
        self.start()
        for kwargs, status in [
            ({"path": "/ws/v1/connect?x=1"}, 403),
            ({"path": "/ws/v1/connect/"}, 403),
            ({"headers": {"Origin": "http://127.0.0.1"}}, 403),
            ({"headers": {"Origin": "null", "X-DSH-Native-Origin": self.server.public_url}}, 403),
            ({"headers": {"Sec-WebSocket-Version": "12"}}, 400),
            ({"headers": {"Sec-WebSocket-Key": ""}}, 400),
        ]:
            with self.subTest(status=status), self.assertRaisesRegex(AssertionError, f"HTTP {status}"):
                self.socket(**kwargs)
        for headers in ({"Origin": self.server.public_url},
                        {"Origin": "http://127.0.0.1", "X-DSH-Native-Origin": self.server.public_url}):
            ws = self.socket(headers=headers)
            ws.write(8, struct.pack("!H", 1000) + b"done")
            self.expect_close(ws, 1000, "done")

    def test_private_relay_origins_are_bound_to_the_requested_address(self):
        @dataclass(frozen=True)
        class MultiAddress(RelayConfig):
            private_ips: tuple[str, ...] = ("10.0.1.5", "10.1.1.5")

        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        primary, backup = f"10.0.1.5:{port}", f"10.1.1.5:{port}"
        cfg = MultiAddress(self.config.data_dir, relay_port=port, relay_public_url="http://" + primary)
        self.server = RemoteRelayServer(cfg, self.store)
        self.port = self.server.start()
        self.addCleanup(self.server.stop)
        for host in (primary, backup):
            valid = {"Host": host, "Origin": "http://" + host}
            native = {"Host": host, "Origin": "http://" + host.split(":")[0],
                      "X-DSH-Native-Origin": "http://" + host}
            for headers in (valid, native):
                ws = self.socket(headers=headers)
                ws.write(8, struct.pack("!H", 1000) + b"done")
                self.expect_close(ws, 1000, "done")
        for headers in ({"Host": primary, "Origin": "http://" + backup},
                        {"Host": backup, "Origin": "http://other.example"},
                        {**native, "X-DSH-Native-Origin": "http://" + primary}):
            with self.assertRaisesRegex(AssertionError, "HTTP 403"):
                self.socket(headers=headers)
        for origin, status in ((backup, 200), (primary, 403)):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            try:
                conn.request("GET", "/health", headers={"Host": backup, "Origin": "http://" + origin})
                self.assertEqual(conn.getresponse().status, status)
            finally:
                conn.close()

    def test_standalone_public_and_private_aliases(self):
        self.start(relay_public_url="https://relay.example.org",
                   relay_origins=("http://10.8.0.1:8080", "http://100.64.0.10:8081"))
        for origin in self.server.snapshot()["private_urls"]:
            ws = self.socket(headers={"Host": origin.split("//")[1], "Origin": origin})
            ws.hello(self.client, self.token)
            self.ping(ws)
            ws.write(8, struct.pack("!H", 1000))
            self.expect_close(ws, 1000)
        with self.assertRaisesRegex(AssertionError, "HTTP 403"):
            self.socket(headers={"Host": "10.8.0.1:8080", "Origin": "https://relay.example.org"})
        for origin in ("http://relay.example.org", "http://203.0.113.1:8080", "https://invalid.example/a"):
            with self.assertRaises(ValueError):
                relay_origins(replace(self.config, relay_origins=(origin,)), 8080)

    def test_manager_revocation_disconnects_active_host_and_preserves_phone(self):
        self.store.set_account("owner", secrets.token_urlsafe(18))
        code = node.create_pair_code(self.store)
        with patch("relay.node.time.time", return_value=time.time() + 601), self.assertRaises(ApiError):
            node.pair(self.store, {"code": code})
        binding = node.pair(self.store, {"code": node.create_pair_code(self.store)})
        auth = "Bearer " + binding["management_token"]
        permit = {"allowed_device_ids": ["a", "b"], "request_device_id": "a"}
        old = node.sync(self.store, auth, permit)
        grant = node.sync(self.store, auth, permit)
        with self.assertRaises(ApiError):
            self.store.register_with_code(old["register_code"], self.host, require_node=True)
        self.host_token = self.store.register_with_code(grant["register_code"], self.host,
                                                        require_node=True)["accessToken"]
        self.token = self.store.register(self.client)["accessToken"]
        pending = node.sync(self.store, auth, {**permit, "request_device_id": "b"})
        self.start()
        self.pair()
        self.request()
        self.accept()
        self.on_loop(lambda: node.sync(self.store, auth, {"allowed_device_ids": [], "request_device_id": ""}))
        self.expect_close(self.h, 4001, "AUTH_INVALID")
        self.assertEqual(self.server.snapshot()["online_hosts"], 0)
        self.assertEqual(self.server.snapshot()["online_clients"], 1)
        self.assertEqual(self.server.snapshot()["active_tunnels"], 0)
        with self.assertRaises(ApiError):
            self.store.register_with_code(pending["register_code"], self.device("host"), require_node=True)

    def test_rfc6455_masking_fragmentation_ping_and_size(self):
        self.start()
        ws = self.socket()
        hello = ws.encode("hello", {"role": "host", "deviceId": self.host["deviceId"],
                                    "accessToken": self.host_token, "protocols": [1],
                                    "capabilities": ["transport.relay"]})
        ws.write(1, hello[:2], final=False)
        ws.write(9, b"check")
        ws.write(10, b"unsolicited")
        ws.write(0, hello[2:10], final=False)
        ws.write(0, hello[10:])
        self.assertEqual(ws.read(), (10, b"check"))
        self.assertEqual(ws.recv("hello.ack")["capabilities"], ["transport.relay"])
        self.ping(ws)
        for raw, code in [
            (b"\x81\x00", 1002), (b"\x80\x80", 1002), (b"\x09\x80", 1002),
            (b"\x81\xfe\x00\x7d", 1002), (b"\x81\xff" + struct.pack("!Q", 1024 * 1024 + 1), 1009),
        ]:
            with self.subTest(code=code):
                bad = self.socket()
                bad.sock.sendall(raw)
                self.expect_close(bad, code)
        ws.write(1, b"\xff")
        self.expect_close(ws, 1007)

    def test_tls_websocket_and_fragment_limit(self):
        if not shutil.which("openssl"):
            self.skipTest("OpenSSL command required for this TLS test")
        cert, key = self.config.data_dir / "test.crt", self.config.data_dir / "test.key"
        conf = self.config.data_dir / "openssl-test.cnf"
        conf.write_text("[req]\ndistinguished_name=dn\n[dn]\n", encoding="ascii")
        subprocess.run(["openssl", "req", "-config", str(conf), "-x509", "-newkey", "rsa:2048", "-nodes",
                        "-keyout", str(key), "-out", str(cert), "-days", "1", "-subj", "/CN=localhost",
                        "-addext", "subjectAltName=IP:127.0.0.1"], check=True, capture_output=True)
        self.start(relay_cert=str(cert), relay_key=str(key))
        tls = ssl.create_default_context(cafile=str(cert))
        ws = self.socket(tls=tls)
        ws.hello(self.client, self.token)
        self.ping(ws)
        ws.write(1, b"{" * 1024, final=False)
        # Refuse the oversized aggregate before waiting for the advertised body.
        ws.sock.sendall(struct.pack("!BBQ", 128, 255, 1024 * 1024))
        self.expect_close(ws, 1009)

    def test_capacity_includes_unauthenticated_sockets(self):
        self.start(relay_hello_timeout_ms=60000)
        connections = [self.socket() for _ in range(256)]
        with self.assertRaisesRegex(AssertionError, "HTTP 403"):
            self.socket()
        self.assertFalse(self.server.snapshot()["online_device_ids"])
        connections[0].hello(self.client, self.token)
        self.assertEqual(self.server.snapshot()["online_clients"], 1)

    def test_invalid_frames_and_hello_timeout(self):
        self.start()
        ws = self.socket()
        self.assertEqual(ws.recv("error"), {
            "code": "HELLO_TIMEOUT", "message": "Hello handshake timed out after 1000ms", "retryable": True,
        })
        self.expect_close(ws, 4001, "CONNECTION_FAILED")
        frame = RelayClient.encode("ping", {"nonce": "n"})
        for opcode, data, code in [
            (2, frame, "INVALID_MESSAGE"),
            (1, b"[]", "UNSUPPORTED_VERSION"),
            (1, b"null", "INVALID_MESSAGE"),
            (1, frame, "AUTH_REQUIRED"),
            (1, frame.replace(b'"v":1', b'"v":2'), "UNSUPPORTED_VERSION"),
            (1, frame.replace(b'"nonce":', b'"no\\u006ece":"x","nonce":'), "INVALID_MESSAGE"),
            (1, frame.replace(b'"n"', b'"\\ud800"'), "INVALID_MESSAGE"),
            (1, RelayClient.encode("ping", {"nonce": "a" * 65536}), "INVALID_MESSAGE"),
            (1, RelayClient.encode("hello", {"role": "host", "deviceId": self.host["deviceId"],
                                             "accessToken": self.token, "protocols": [1],
                                             "capabilities": []}), "AUTH_INVALID"),
        ]:
            with self.subTest(code=code):
                bad = self.socket()
                bad.write(opcode, data)
                self.assertEqual(bad.recv("error")["code"], code)
                self.expect_close(bad, 4001, code)

    def test_heartbeat_nonces_replacement_invalidation_and_shutdown(self):
        self.start()
        self.pair()
        host_id = self.host["deviceId"]
        self.assertEqual(self.ack, {
            "protocol": 1, "serverVersion": f"eva-remote/{__version__}", "heartbeatIntervalMs": 25000,
            "connectionSessionId": str(uuid.UUID(self.ack["connectionSessionId"])),
            "maxControlFrameBytes": 65536, "maxRelayFrameBytes": 1048576,
            "capabilities": ["transport.relay"], "webrtcEnabled": False, "webrtcFallbackTimeoutMs": 12000,
        })

        def tick():
            self.gateway.timer.cancel()
            self.gateway._heartbeat()

        for _ in range(3):
            self.on_loop(tick)
            nonce = self.h.recv("ping")["nonce"]
            self.c.send("pong", self.c.recv("ping"))
        self.h.send("pong", {"nonce": "unknown"})
        self.ping(self.h)
        self.assertEqual(self.on_loop(lambda: len(self.gateway.peers[host_id].nonces)), 2)
        self.h.send("pong", {"nonce": nonce})
        self.ping(self.h)
        self.assertEqual(self.on_loop(lambda: self.gateway.peers[host_id].nonces), [])
        new = self.socket()
        new.hello(self.host, self.host_token)
        self.expect_close(self.h, 4003, "CONNECTION_REPLACED")
        self.store.revoke(host_id)
        self.expect_close(new, 4001, "AUTH_INVALID")
        self.c.send("connect.request", {"hostDeviceId": host_id, "preferredTransports": ["relay"]})
        self.assertEqual(self.c.recv("error")["code"], "HOST_OFFLINE")
        pending = self.socket()
        self.server.stop()
        for ws in (self.c, pending):
            self.expect_close(ws, 4009, "server shutdown")
        self.assertFalse(self.gateway.peers or self.gateway.links or self.gateway.sockets)

    def test_heartbeat_timeout_and_rate_limit(self):
        self.start(relay_max_frames_per_sec=64)
        self.pair()

        def expire_host():
            self.gateway.peers[self.host["deviceId"]].last_pong -= 76
            self.gateway.timer.cancel()
            self.gateway._heartbeat()

        self.on_loop(expire_host)
        self.expect_close(self.h, 4001, "CONNECTION_FAILED")
        self.c.recv("ping")
        for _ in range(64):
            self.c.send("pong", {"nonce": "unknown"})
        self.assertEqual(self.c.recv("error")["code"], "RATE_LIMITED")
        self.expect_close(self.c, 4001, "RATE_LIMITED")

    def test_a_peer_that_sends_data_lives_while_its_answers_to_pings_are_late(self):
        self.start()
        self.pair()
        self.request()
        self.accept()
        self.handshake()

        def pass_25_seconds():
            for peer in self.gateway.peers.values():
                peer.last_pong -= 25
            self.gateway.timer.cancel()
            self.gateway._heartbeat()

        nonces = []
        for counter in range(6):
            self.on_loop(pass_25_seconds)
            self.h.send("pong", self.h.recv("ping"))
            nonces.append(self.c.recv("ping"))
            # Behind two large pictures a ping needs more than a minute. Its answer has to be one of the last two.
            if counter >= 3:
                self.c.send("pong", nonces[counter - 3])
            message = {**self.to_host, "counter": counter, "ciphertext": secrets.token_urlsafe(32)}
            self.c.send("relay", message)
            self.assertTrue(self.h.recv("relay") == message)
        # Now it sends nothing any more.
        for _ in range(2):
            self.on_loop(pass_25_seconds)
            self.h.send("pong", self.h.recv("ping"))
            self.c.recv("ping")
        self.on_loop(pass_25_seconds)
        self.expect_close(self.c, 4001, "CONNECTION_FAILED")

    def test_handshake_relay_monotonic_counters_and_tombstones(self):
        self.start()
        self.pair()
        self.request()
        self.h.send("connect.rejected", {"connectionId": self.key, "code": "BUSY"})
        self.assertEqual(self.c.recv("connect.rejected")["code"], "BUSY")
        self.c.send("secure.handshake", {**self.to_host, "step": 1, "data": secrets.token_urlsafe(16)})
        self.ping(self.c)
        self.request()
        self.accept()
        self.c.send("signal.offer", {**self.to_host, "sdp": "ignored"})
        self.c.send("transport.selected", {**self.to_host, "transport": "relay"})
        self.assertEqual(self.h.recv("transport.selected")["transport"], "relay")
        self.handshake()
        self.assertEqual(self.server.snapshot()["active_tunnels"], 1)
        self.get("turn/credentials?connection_id=" + self.key, 404)
        for source, target, fields, count in [
            (self.h, self.c, self.to_client, 0), (self.c, self.h, self.to_host, 0), (self.c, self.h, self.to_host, 4),
        ]:
            message = {**fields, "counter": count, "ciphertext": secrets.token_urlsafe(65536)}
            source.send("relay", message)
            self.assertTrue(target.recv("relay") == message)
        self.c.send("relay", message)
        for ws in (self.h, self.c):
            self.assertEqual(ws.recv("error"), {"code": "INVALID_MESSAGE", "message": "INVALID_MESSAGE",
                                                "retryable": True, "connectionId": self.key})
        self.c.send("relay", message)
        self.ping(self.c)
        self.assertEqual(self.server.snapshot()["active_tunnels"], 0)
        self.on_loop(lambda: setattr(self.gateway.dropped_links[self.key], "expires", 0))
        self.c.send("relay", message)
        self.assertEqual(self.c.recv("error")["code"], "CONNECTION_NOT_FOUND")

    def test_tombstone_eviction_and_late_frames(self):
        self.start()
        self.pair()
        for index in range(65):
            self.request()
            if index == 0:
                oldest = self.to_host
            self.h.send("connect.rejected", {"connectionId": self.key})
            self.c.recv("connect.rejected")
        self.assertEqual(self.on_loop(lambda: len(self.gateway.dropped_links)), 64)
        self.assertFalse(self.on_loop(lambda: oldest["connectionId"] in self.gateway.dropped_links))
        self.c.send("signal.offer", {**oldest, "sdp": "late"})
        self.ping(self.c)

    def test_signaling_transport_downgrade_and_ice_cap(self):
        self.start()
        self.pair(caps=["transport.turn", "transport.p2p", "transport.relay", "unsupported"])
        self.assertEqual(self.ack["capabilities"], ["transport.p2p", "transport.relay"])
        self.assertEqual(self.ack["webrtcFallbackTimeoutMs"], 3000)
        self.assertEqual(self.request(["turn", "p2p", "relay", "relay"]), ["p2p", "relay"])
        self.accept()
        self.c.send("signal.offer", {**self.to_host, "sdp": "offer", "extra": 1})
        self.assertEqual(self.h.recv("signal.offer"), {**self.to_host, "sdp": "offer"})
        self.h.send("signal.answer", {**self.to_client, "sdp": "answer"})
        self.assertEqual(self.c.recv("signal.answer")["sdp"], "answer")
        self.c.send("transport.selected", {**self.to_host, "transport": "lan"})
        self.assertEqual(self.h.recv("transport.selected")["transport"], "p2p")
        candidate = {"candidate": "candidate", "sdpMLineIndex": -1}
        self.h.send("signal.ice", {**self.to_client, "candidate": candidate})
        self.assertIsNone(self.c.recv("signal.ice")["candidate"]["sdpMLineIndex"])
        for i in range(256):
            self.c.send("signal.ice", {**self.to_host, "candidate": {"sdpMLineIndex": i}})
        for i in range(255):
            self.assertEqual(self.h.recv("signal.ice")["candidate"]["sdpMLineIndex"], i)
        self.assertEqual(self.h.recv("error")["code"], "INVALID_MESSAGE")
        self.assertEqual(self.c.recv("error")["code"], "INVALID_MESSAGE")
        self.ping(self.h)

    def test_legacy_host_relay_selection_and_invalid_stage(self):
        self.start()
        self.host["clientVersion"] = "0.2.14"
        self.pair()
        self.request()
        self.accept()
        self.c.send("transport.selected", {**self.to_host, "transport": "relay"})
        self.handshake()  # No transport.selected should precede step 1.
        self.request()
        self.assertEqual(self.c.recv("error")["code"], "CONNECTION_REPLACED")
        self.accept()
        self.h.send("secure.handshake", {**self.to_client, "step": 2, "data": secrets.token_urlsafe(48)})
        self.assertEqual(self.c.recv("error")["code"], "INVALID_MESSAGE")
        self.ping(self.h)

    def test_turn_authorization_and_hmac(self):
        secret = secrets.token_urlsafe(24)
        self.start(relay_turn_secret=secret, relay_turn_urls=("turn:127.0.0.1",),
                   relay_stun_urls=("stun:127.0.0.1", "stuns:127.0.0.1"))
        self.pair(caps=["transport.turn", "transport.relay"])
        self.assertEqual(self.ack["webrtcFallbackTimeoutMs"], 12000)
        self.request(["turn", "relay"])
        path = "turn/credentials?connection_id=" + self.key
        self.get(path, 404)
        self.accept()
        outsider = self.store.register(self.device("client"))
        self.get(path, 404, outsider["accessToken"])
        self.handshake()
        for device, token in ((self.host, self.host_token), (self.client, self.token)):
            stun, turn = self.get(path, token=token)["iceServers"]
            self.assertEqual(stun["urls"], ["stun:127.0.0.1", "stuns:127.0.0.1"])
            self.assertEqual(turn["urls"], "turn:127.0.0.1")
            expiry, device_id = turn["username"].split(":")
            self.assertEqual(device_id, device["deviceId"])
            self.assertAlmostEqual(int(expiry), time.time() + 300, delta=3)
            expected = hmac.digest(secret.encode(), turn["username"].encode(), "sha1")
            self.assertTrue(hmac.compare_digest(base64.b64decode(turn["credential"]), expected))

    def test_static_turn_credentials(self):
        username, password = secrets.token_urlsafe(6), secrets.token_urlsafe(24)
        self.start(relay_turn_username=username, relay_turn_password=password, relay_turn_urls=("turns:127.0.0.1",))
        self.pair()
        self.request()
        self.accept()
        response = self.get("turn/credentials?connection_id=" + self.key)
        self.assertTrue(response["iceServers"] == [{"username": username, "credential": password,
                                                   "urls": "turns:127.0.0.1"}])

    def test_attention_strict_schema_throttle_and_latest_digest(self):
        self.start()
        self.pair(caps=["transport.relay", "attention.signal.v1"])
        events = []
        self.on_loop(lambda: setattr(self.gateway, "on_attention_signal",
                                     lambda _id, _name, digest: events.append(digest["revision"])))
        digest = {"pendingApprovals": 1, "pendingQuestions": 2, "runningSessions": 3, "completedUnread": 0,
                  "updatedAt": 0, "urgency": "normal", "urgentKind": "question_needed"}
        for revision in range(7):
            self.h.send("host.attention.signal", {"digest": {**digest, "revision": revision}})
        self.h.send("host.attention.signal", {"digest": {**digest, "revision": 5}})
        self.ping(self.h)
        self.assertEqual(events, list(range(5)))
        self.assertEqual(self.get("devices")["items"][0]["attentionDigest"]["revision"], 6)
        digest.update(urgentKind="clear", revision=7)
        self.h.send("host.attention.signal", {"digest": digest})
        self.ping(self.h)
        self.assertEqual(events[-1], 7)
        path = f"devices/{self.host['deviceId']}/presence"
        self.assertEqual(self.get(path)["attentionDigest"], digest)
        self.h.send("host.attention.signal", {"digest": {**digest, "extra": ""}})
        self.assertEqual(self.h.recv("error")["code"], "INVALID_MESSAGE")
        self.expect_close(self.h, 4001, "INVALID_MESSAGE")
        self.assertNotIn("attentionDigest", self.get(path))
