"""Local administration only. Never accept a password as a command-line argument."""
from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
from getpass import getpass
import hmac
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import ssl
import sys
from threading import Event
import time
from typing import Iterator
from urllib.parse import urlsplit

from .config import RelayConfig
from .db import Database
from .node import create_pair_code
from .remote_relay import RemoteRelayServer, _normalize_origin, initialize_relay_store
from .remote_relay_store import ApiError, RemoteRelayStore, validate_device_id


@contextmanager
def exclusive(directory: Path) -> Iterator[None]:
    """Keep account maintenance offline so open sockets cannot outlive a revocation."""
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (directory / "relay.lock").open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ValueError("Relay data directory is busy. Stop the running relay first.") from exc
        yield


def read_password(allow_pipe: bool) -> str:
    if allow_pipe:
        if sys.stdin.isatty():
            raise ValueError("--password-stdin requires a pipe")
        value = sys.stdin.readline(4097).rstrip("\r\n")
    else:
        if not sys.stdin.isatty():
            raise ValueError("An interactive terminal or --password-stdin is required")
        value = getpass("New password (12 or more characters): ")
        confirm = getpass("Repeat password: ")
        if not hmac.compare_digest(value.encode(), confirm.encode()):
            raise ValueError("Passwords differ")
    if not value.strip() or len(value) < 12 or len(value.encode("utf-16-le")) > 2048:
        raise ValueError("Use a non-blank password, 12 to 1024 characters")
    return value


def serve(server: RemoteRelayServer) -> None:
    done = Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: done.set())
    server.start()
    try:
        print(f"EVA Remote listening on port {server.port}", flush=True)
        while not done.wait(1):
            if not server.running:
                raise RuntimeError("Relay exited unexpectedly")
    finally:
        server.stop()


def pairing_prefix(encoded: str) -> str:
    """Validate the advertised origin and one public Caddy root before rotating the code."""
    endpoint = _normalize_origin(os.environ.get("EVA_PUBLIC_URL", ""))
    url = urlsplit(endpoint)
    if url.scheme != "https" or not re.fullmatch(
        r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", url.hostname or ""
    ):
        raise ValueError("Pairing with a CA requires an HTTPS DNS origin in EVA_PUBLIC_URL.")
    try:
        pem = base64.b64decode(encoded, validate=True).decode("ascii").replace("\r\n", "\n")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cadata=pem)
        root, = context.get_ca_certs()
        # Re-encode from OpenSSL. Its PEM reader can otherwise ignore extra blocks or text.
        canonical = ssl.DER_cert_to_PEM_cert(context.get_ca_certs(binary_form=True)[0])
        if (pem.rstrip("\n") != canonical.rstrip("\n") or root["issuer"] != root["subject"]
                or not ssl.cert_time_to_seconds(root["notBefore"]) <= time.time() < ssl.cert_time_to_seconds(root["notAfter"])):
            raise ValueError
    except (ValueError, ssl.SSLError, KeyError, OverflowError):
        raise ValueError("Expected one valid public PEM root CA certificate in standard Base64.") from None
    data = json.dumps({"endpoint": endpoint, "ca_pem": canonical}, separators=(",", ":")).encode("utf-8")
    return "OFA1." + base64.urlsafe_b64encode(data).decode("ascii").rstrip("=") + "."


def pairing_code(store: RemoteRelayStore, output: Path | None, with_ca: str | None = None) -> None:
    if with_ca is not None:
        if output is not None or not sys.stdin.isatty() or not sys.stdout.isatty():
            raise ValueError("Pairing with a CA requires an interactive terminal.")
        prefix = pairing_prefix(with_ca)
        print(prefix + create_pair_code(store))
        return
    if output is None:
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            raise ValueError("Use an interactive terminal or --output with a new private file.")
        print("Enter this one-time code in Hub within 10 minutes:")
        print(create_pair_code(store))
        return
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as handle:
            handle.write(create_pair_code(store) + "\n")
    except BaseException:
        output.unlink(missing_ok=True)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description="Manage a single-user EVA Remote relay.")
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("init", "passwd"):
        sub = commands.add_parser(command)
        if command == "init":
            sub.add_argument("--account", help="Login name. Prompted if omitted.")
        sub.add_argument("--password-stdin", action="store_true", help="Read one line from a secure pipe.")
    commands.add_parser("serve")
    commands.add_parser("devices")
    commands.add_parser("initialized", help="Check whether the local account is initialized.")
    commands.add_parser("paired", help="Check whether the node is managed by a Hub.")
    pair = commands.add_parser("pair", help="Create a single-use Hub pairing code, valid for 10 minutes.")
    target = pair.add_mutually_exclusive_group()
    target.add_argument("--output", type=Path, help="Write only to a new private file instead of an interactive terminal.")
    target.add_argument("--with-ca", metavar="BASE64", help="Include the public PEM root CA and HTTPS origin (TTY only).")
    commands.add_parser("unpair", help="Offline only. Revoke the manager and all managed Host credentials.")
    commands.add_parser("revoke").add_argument("device_id")
    options = parser.parse_args()
    if os.name != "nt":
        os.umask(0o077)
    config = RelayConfig.from_env()
    db = Database(config.data_dir)
    if options.command in ("initialized", "paired"):
        ready = False
        if db.path.exists():
            if db.path.is_symlink() or not db.path.is_file():
                raise ValueError("Use a regular file for the relay database.")
            store = initialize_relay_store(db, config)
            with db.connect() as conn:
                ready = bool(store.get_account(conn)) if options.command == "initialized" else store.is_managed_node(conn)
        print("yes" if ready else "no")
        return
    if options.command != "init" and not db.path.is_file():
        raise ValueError("No database. Run init in this data directory first.")
    if db.path.is_symlink():
        raise ValueError("Use a regular file for the relay database.")
    if options.command == "pair":
        pairing_code(initialize_relay_store(db, config), options.output, options.with_ca)
        return
    if options.command == "devices":
        store = initialize_relay_store(db, config)
        for row in store.list_active():
            desc = row["descriptor"]
            print(json.dumps({k: desc[k] for k in ("deviceId", "role", "name", "platform")}, ensure_ascii=True))
        return
    with exclusive(config.data_dir):
        db.initialize()
        store = initialize_relay_store(db, config)
        if options.command == "init":
            if store.account:
                raise ValueError("Already initialized. Use passwd to rotate credentials.")
            if not options.account and not sys.stdin.isatty():
                raise ValueError("--account is required without a terminal")
            account = (options.account or input("Account: ")).strip()
            if not account or any(ord(c) < 32 for c in account):
                raise ValueError("An account name is required")
            store.set_account(account, read_password(options.password_stdin))
            print("Relay initialized.")
            return
        if not store.account:
            raise ValueError("No account. Run init first.")
        if options.command == "unpair":
            with db.transaction() as conn:
                store.clear_node_binding(conn)
            print("Manager and pending pairing codes revoked. Managed Hosts suspended.")
        elif options.command == "passwd":
            value = read_password(options.password_stdin)
            if store.verify_account(store.account, value):
                raise ValueError("Choose a different password.")
            store.set_account(store.account, value)
            print("Password changed. Sign in again on each device.")
        elif options.command == "revoke":
            store.revoke(validate_device_id(options.device_id))
            print("Device revoked.")
        elif options.command == "serve":
            if config.relay_bind_host in ("0.0.0.0", "::") and not config.relay_public_url:
                raise ValueError("Set EVA_PUBLIC_URL or EVA_DOMAIN when listening on all interfaces")
            serve(RemoteRelayServer(config, store))


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        raise SystemExit(130) from None
    except ApiError as exc:
        raise SystemExit(f"Relay request failed ({exc.code})") from None
    except (OSError, sqlite3.Error) as exc:
        raise SystemExit(f"Relay operation failed ({type(exc).__name__}). Check files, port and permissions.") from None
    except (ValueError, RuntimeError) as exc:
        raise SystemExit(str(exc)) from None
