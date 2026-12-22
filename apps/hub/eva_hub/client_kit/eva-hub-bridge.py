#!/usr/bin/env python3
"""EVA Hub macOS/Linux stdio-to-HTTPS MCP bridge with TLS SHA-256 pinning and proxy bypass."""
from __future__ import annotations

import argparse
import hashlib
import json
import ssl
import sys
import http.client
from urllib.parse import urlsplit
from pathlib import Path


def _pinned_urlopen(url: str, body: bytes, headers: dict[str, str], expected_sha: str, ca_file: str = "") -> tuple[int, str]:
    target = urlsplit(url)
    if target.scheme != "https" or not target.hostname or target.username or target.query or target.fragment:
        raise ValueError("An HTTPS MCP endpoint is required")
    ctx = ssl.create_default_context(cafile=ca_file or None)
    if expected_sha:
        # An explicit leaf fingerprint also supports self-signed private installations.
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    conn = http.client.HTTPSConnection(target.hostname, target.port or 443, context=ctx, timeout=25)
    try:
        conn.connect()
        if expected_sha:
            der = conn.sock.getpeercert(binary_form=True)
            if hashlib.sha256(der).hexdigest().upper() != expected_sha:
                raise RuntimeError("TLS certificate SHA256 mismatch")
        # Bind the request to the verified socket. Never follow redirects or retry on a new socket.
        conn.auto_open = False
        conn.request("POST", target.path or "/", body=body, headers=headers)
        with conn.getresponse() as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    finally:
        conn.close()


def main() -> None:
    # MCP stdio uses UTF-8 even when Windows pipes default to a local code page.
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--agent", default="unknown")
    parser.add_argument("--config", default=str(Path.home() / ".eva-hub" / "device.json"))
    args = parser.parse_args()

    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    token = cfg["token"]
    device_id = cfg.get("id", "")
    pin = "".join(c for c in cfg.get("cert_sha256", "").upper() if c in "0123456789ABCDEF")
    endpoints = cfg.get("endpoints") or []

    for line in sys.stdin:
        trimmed = line.strip()
        if not trimmed:
            continue
        req_id = None
        has_id = False
        try:
            obj = json.loads(trimmed)
            if "id" in obj and obj["id"] is not None:
                req_id = obj["id"]
                has_id = True
        except Exception:
            pass

        headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
            "X-EVA-Agent": args.agent,
        }
        status, text = 503, "unreachable"
        for ep in endpoints:
            try:
                status, text = _pinned_urlopen(ep, trimmed.encode("utf-8"), headers, pin, cfg.get("ca_file", ""))
                if status != 503:
                    break
            except Exception as exc:
                status, text = 503, str(exc)

        if status == 202 or (not has_id and 200 <= status < 300):
            continue
        if status == 200 and text:
            sys.stdout.write(text.strip() + "\n")
            sys.stdout.flush()
            continue
        if has_id:
            msg = (
                f"EVA Hub 未批准或已撤销此设备（编号 {device_id}）"
                if status == 401
                else f"EVA Hub 已暂停此设备（编号 {device_id}）"
                if status == 403
                else f"EVA Hub 错误 ({status}): {text}"
            )
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000 - status, "message": msg}}, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
