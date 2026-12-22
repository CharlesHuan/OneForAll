#!/usr/bin/env python3
"""Enroll a command-line client. Device identity is always scoped to its own Hub."""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import secrets
import ssl
import time
from urllib.parse import urlsplit


def device_file() -> Path:
    return Path(os.environ.get("EVA_DEVICE_FILE") or Path.home() / ".eva-hub" / "cli-device.json").expanduser()


def origin(value: str) -> str:
    url = urlsplit(value)
    if (url.scheme != "https" or not url.hostname or url.username is not None or url.query or url.fragment
            or url.path not in ("", "/", "/mcp") or url.port == 0
            or any(ord(char) <= 32 or char == "\\" for char in value)):
        raise ValueError("Invalid HTTPS Hub origin")
    return "https://" + url.netloc.lower()


def post_json(url: str, body: dict, token: str = "", agent: str = "") -> tuple[int, dict]:
    # Direct HTTPS only. Never forward a device credential across a redirect.
    address = urlsplit(url)
    origin(f"{address.scheme}://{address.netloc}")
    context = ssl.create_default_context(cafile=os.environ.get("EVA_HUB_CA_FILE") or None)
    conn = http.client.HTTPSConnection(address.hostname, address.port, timeout=45, context=context)
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if agent:
        headers["X-EVA-Agent"] = agent
    try:
        conn.request("POST", address.path, json.dumps(body, ensure_ascii=False).encode(), headers)
        result = conn.getresponse()
        data = result.read()
        return result.status, json.loads(data) if data and result.status == 200 else {}
    finally:
        conn.close()


def external_path(path: Path) -> Path:
    path = path.expanduser().resolve()
    if path.is_relative_to(Path(__file__).resolve().parents[1]):
        raise ValueError("Choose an external profile path")
    return path


def credentials(path: Path, requested: str = "") -> tuple[str, str]:
    profile = json.loads(external_path(path).read_text(encoding="utf-8-sig"))
    base = origin(profile["hub"])
    if requested and origin(requested) != base:
        raise SystemExit("This device belongs to a different Hub. Use a separate device file.")
    return profile["token"], base


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hub", default=os.environ.get("EVA_HUB_URL", ""))
    parser.add_argument("--name", default=platform.node() or "EVA-Device")
    parser.add_argument("--alias", default="")
    parser.add_argument("--token-out", type=Path, default=device_file())
    parser.add_argument("--wait", action="store_true")
    args = parser.parse_args()
    path = external_path(args.token_out)
    if path.exists():
        token, base = credentials(path, args.hub)
    else:
        if not args.hub:
            parser.error("--hub is required on first use")
        base = origin(args.hub)
        token = "eva_" + secrets.token_urlsafe(36)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        code, result = post_json(base + "/api/device/apply", {
            "name": args.name, "alias": args.alias, "token_hash": hashlib.sha256(token.encode()).hexdigest(),
        })
        if code != 200:
            raise SystemExit(f"Enrollment failed (HTTP {code})")
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf8") as handle:
            json.dump({"hub": base, "id": result["id"], "name": args.name, "token": token}, handle)
        print("Device registration submitted. Approve the device in the Web console.")
    if args.wait:
        device_id = json.loads(path.read_text(encoding="utf8"))["id"]
        for _ in range(200):
            code, result = post_json(base + "/api/device/status", {"id": device_id})
            if code != 200 or result.get("status") in ("denied", "revoked", "expired"):
                raise SystemExit("The device was not approved.")
            if result.get("status") == "approved":
                break
            time.sleep(3)
        else:
            raise SystemExit("Approval timed out. Re-run to check status.")
    code, reply = post_json(base + "/mcp", {
        "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "eva_whoami", "arguments": {}},
    }, token, "eva-enroll")
    if code != 200 or "result" not in reply or reply["result"].get("isError"):
        raise SystemExit(f"MCP not active yet (HTTP {code}). Check device approval.")
    print("Unified MCP check OK.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, http.client.HTTPException) as exc:
        raise SystemExit(f"Enrollment failed ({type(exc).__name__}). Check URL, CA and profile.") from None
