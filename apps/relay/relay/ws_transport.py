"""Single-request HTTP/1.1 and RFC 6455 server transport for the relay."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import re
import ssl
import struct
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from http import HTTPStatus

MAX_BODY = 16 * 1024
MAX_HEADERS = 16 * 1024
_TOKEN = re.compile(rb"[!#$%&'*+.^_~`|0-9A-Za-z-]+")
_GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


@dataclass
class Request:
    method: str
    target: str
    headers: dict[str, str]
    raw_headers: list[tuple[str, str]]
    body: bytes
    remote_address: str


class HttpError(Exception):
    def __init__(self, status: int = 400) -> None:
        self.status = status


async def _read_chunked(reader: asyncio.StreamReader) -> bytes:
    data = bytearray()
    while True:
        line = await reader.readuntil(b"\r\n")
        size = line[:-2].split(b";", 1)[0]
        if not re.fullmatch(rb"[0-9a-fA-F]{1,16}", size):
            raise HttpError()
        length = int(size, 16)
        if len(data) + length > MAX_BODY:
            raise HttpError(413)
        if not length:
            # Trailers have no meaning in this API and cannot override auth or framing.
            if await reader.readexactly(2) != b"\r\n":
                raise HttpError()
            return bytes(data)
        data.extend(await reader.readexactly(length))
        if await reader.readexactly(2) != b"\r\n":
            raise HttpError()


async def _request(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> Request:
    async with asyncio.timeout(10):
        head = await reader.readuntil(b"\r\n\r\n")
    if len(head) > MAX_HEADERS:
        raise HttpError(431)
    lines = head[:-4].split(b"\r\n")
    parts = lines[0].split(b" ")
    if (len(parts) != 3 or not _TOKEN.fullmatch(parts[0]) or parts[2] != b"HTTP/1.1"
            or not re.fullmatch(rb"/[\x21-\x7e]*", parts[1])):
        raise HttpError()
    headers: dict[str, str] = {}
    raw = []
    for line in lines[1:]:
        key, sep, value = line.partition(b":")
        if not sep or not _TOKEN.fullmatch(key) or re.search(rb"[\x00-\x08\x0a-\x1f\x7f]", value):
            raise HttpError()
        name, text = key.decode("ascii").lower(), value.strip(b" \t").decode("latin1")
        raw.append((key.decode("ascii"), text))
        if name in headers:
            if name in {"host", "content-length", "transfer-encoding", "origin", "authorization",
                        "sec-websocket-key", "sec-websocket-version", "x-dsh-native-origin"}:
                raise HttpError()
            text = headers[name] + ("; " if name == "cookie" else ", ") + text
        headers[name] = text

    length = headers.get("content-length", "0")
    chunked = "transfer-encoding" in headers
    if (not headers.get("host") or not re.fullmatch(r"[0-9]{1,19}", length)
            or (chunked and ("content-length" in headers or headers["transfer-encoding"].lower() != "chunked"))):
        raise HttpError()
    if int(length) > MAX_BODY:
        raise HttpError(413)
    if "upgrade" in headers and (chunked or int(length)):
        raise HttpError()
    if headers.get("expect", "").lower() == "100-continue":
        writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
    body = await _read_chunked(reader) if chunked else await reader.readexactly(int(length))
    return Request(parts[0].decode(), parts[1].decode(), headers, raw, body,
                   writer.get_extra_info("peername")[0])


def response_head(status: int, size: int, headers: dict[str, str]) -> bytes:
    head = [f"HTTP/1.1 {status} {HTTPStatus(status).phrase}", f"Content-Length: {size}", "Connection: close"]
    head.extend(f"{key}: {value}" for key, value in headers.items())
    return ("\r\n".join(head) + "\r\n\r\n").encode("latin1")


def respond(writer: asyncio.StreamWriter, status: int, body: bytes, headers: dict[str, str]) -> None:
    writer.write(response_head(status, len(body), headers) + body)


# Precomputed XOR tables allow even large payloads to be unmasked in C.
_XOR = tuple(bytes(i ^ k for i in range(256)) for k in range(256))


class WsConnection:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, max_payload: int) -> None:
        self.reader = reader
        self.writer = writer
        self.max_payload = max_payload
        self.remote_address = writer.get_extra_info("peername")[0]

    @classmethod
    def upgrade(cls, request: Request, reader: asyncio.StreamReader, writer: asyncio.StreamWriter,
                max_payload: int) -> WsConnection:
        headers = request.headers
        key = headers.get("sec-websocket-key", "")
        if (request.method != "GET" or headers.get("upgrade", "").lower() != "websocket"
                or "upgrade" not in {v.strip().lower() for v in headers.get("connection", "").split(",")}
                or headers.get("sec-websocket-version") != "13"
                or not re.fullmatch(r"[A-Za-z0-9+/]{22}==", key)):
            raise HttpError()
        accept = base64.b64encode(hashlib.sha1(key.encode("ascii") + _GUID).digest())
        writer.write(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                     b"Connection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
        return cls(reader, writer, max_payload)

    @property
    def is_open(self) -> bool:
        return not self.writer.is_closing()

    def buffered_amount(self) -> int:
        return self.writer.transport.get_write_buffer_size()

    def _send(self, opcode: int, data: bytes) -> None:
        if not self.is_open:
            return
        size = len(data)
        if size < 126:
            length = bytes([size])
        elif size <= 65535:
            length = struct.pack("!BH", 126, size)
        else:
            length = struct.pack("!BQ", 127, size)
        self.writer.write(bytes([0x80 | opcode]) + length + data)

    def send_text(self, text: str) -> None:
        self._send(1, text.encode("utf-8"))

    def close(self, code: int = 1000, reason: str = "") -> None:
        if self.is_open:
            self._send(8, struct.pack("!H", code) + reason.encode()[:123].decode("utf-8", "ignore").encode())
            self.writer.close()

    def terminate(self) -> None:
        self.writer.transport.abort()

    async def recv(self) -> str | bytes | None:
        """Read one complete message. Control frames may interrupt a fragmented message."""
        try:
            return await self._message()
        except UnicodeDecodeError:
            self.close(1007)
        except (OSError, asyncio.IncompleteReadError):
            self.terminate()
        return None

    async def _message(self) -> str | bytes | None:
        data = bytearray()
        kind = 0
        read = self.reader.readexactly
        while self.is_open:
            first, second = await read(2)
            final, opcode, size = first & 128, first & 15, second & 127
            if (first & 0x70 or not second & 128 or opcode not in (0, 1, 2, 8, 9, 10)
                    or (opcode >= 8 and (not final or size > 125))
                    or (opcode < 8 and bool(kind) == bool(opcode))):
                return self.close(1002)
            if size in (126, 127):
                wide = size == 127
                size = int.from_bytes(await read(8 if wide else 2), "big")
                if size < (65536 if wide else 126) or size >= 1 << 63:
                    return self.close(1002)
            if opcode < 8 and len(data) + size > self.max_payload:
                return self.close(1009)
            mask = await read(4)
            payload = bytearray(await read(size))
            for offset, key in enumerate(mask):
                payload[offset::4] = payload[offset::4].translate(_XOR[key])
            if opcode == 8:
                if size == 1:
                    return self.close(1002)
                if size:
                    code = int.from_bytes(payload[:2], "big")
                    if not (1000 <= code <= 1014 and code not in (1004, 1005, 1006) or 3000 <= code < 5000):
                        return self.close(1002)
                    payload[2:].decode("utf-8")
                self._send(8, bytes(payload))
                self.writer.close()
                return None
            if opcode == 9:
                self._send(10, bytes(payload))
                await self.writer.drain()
            elif opcode != 10:
                kind = kind or opcode
                data.extend(payload)
                if final:
                    return data.decode("utf-8") if kind == 1 else bytes(data)
        return None


class HttpServer:
    """Own all pending requests as well as upgraded sockets on one event loop."""

    def __init__(self, handler: Callable[[Request, asyncio.StreamReader, asyncio.StreamWriter], Awaitable[None]],
                 error: Callable[[asyncio.StreamWriter, int], None]) -> None:
        self.handler = handler
        self.error = error
        self.writers: set[asyncio.StreamWriter] = set()

    async def start(self, host: str, port: int, context: ssl.SSLContext | None = None) -> int:
        self.server = await asyncio.start_server(self._accept, host, port, ssl=context, limit=MAX_HEADERS,
                                                 ssl_handshake_timeout=10 if context else None,
                                                 ssl_shutdown_timeout=2 if context else None)
        return self.server.sockets[0].getsockname()[1]

    async def _accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.writers.add(writer)
        try:
            try:
                async with asyncio.timeout(15):
                    request = await _request(reader, writer)
            except asyncio.LimitOverrunError:
                raise HttpError(431) from None
            except TimeoutError:
                raise HttpError(408) from None
            await self.handler(request, reader, writer)
        except HttpError as exc:
            self.error(writer, exc.status)
        except (asyncio.IncompleteReadError, OSError):
            pass
        finally:
            writer.close()
            try:
                await asyncio.wait_for(writer.wait_closed(), 2)
            except (OSError, TimeoutError):
                writer.transport.abort()
            finally:
                self.writers.discard(writer)

    async def close_all(self) -> None:
        self.server.close()
        for writer in list(self.writers):
            writer.close()
        await self.server.wait_closed()
