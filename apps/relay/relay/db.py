"""Relay-only SQLite storage. No database from another application is required."""
from __future__ import annotations

import os
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS relay_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS relay_devices (
    device_id       TEXT PRIMARY KEY,
    descriptor_json TEXT NOT NULL,
    role            TEXT NOT NULL,
    name            TEXT NOT NULL,
    identity_key    TEXT NOT NULL,
    revoked         INTEGER NOT NULL DEFAULT 0, -- 0 active, 1 revoked, 2 suspended by Hub
    last_seen_at    INTEGER NOT NULL DEFAULT 0,
    hub_device_id   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_relay_devices_hub ON relay_devices(hub_device_id);

CREATE TABLE IF NOT EXISTS relay_tokens (
    token_hash                 TEXT PRIMARY KEY,
    kind                       TEXT NOT NULL,
    device_id                  TEXT NOT NULL,
    expires_ms                 INTEGER NOT NULL,
    used                       INTEGER NOT NULL DEFAULT 0,
    recovery_nonce             TEXT NOT NULL DEFAULT '',
    recovery_access_expires_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_device ON relay_tokens(device_id);
CREATE INDEX IF NOT EXISTS idx_relay_tokens_expiry ON relay_tokens(expires_ms);

CREATE TABLE IF NOT EXISTS relay_register_codes (
    code_hash             TEXT PRIMARY KEY,
    id                    TEXT NOT NULL,
    hub_device_id         TEXT NOT NULL DEFAULT '',
    expires_ms            INTEGER NOT NULL,
    consumed_at_ms        INTEGER NOT NULL DEFAULT 0,
    consumed_by_device_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_relay_codes_hub ON relay_register_codes(hub_device_id);
"""


class Database:
    def __init__(self, data_dir: Path) -> None:
        self.path = data_dir / "relay.sqlite3"

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.path.is_symlink():
            raise ValueError("Use a regular file for the relay database")
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            # Old standalone databases predate links to managed hosts.
            columns = {row[1] for row in conn.execute("PRAGMA table_info(relay_devices)")}
            if columns and "hub_device_id" not in columns:
                conn.execute("ALTER TABLE relay_devices ADD COLUMN hub_device_id TEXT NOT NULL DEFAULT ''")
            conn.executescript(SCHEMA_SQL)
        if os.name != "nt":
            self.path.chmod(0o600)

    @contextmanager
    def connect(self, timeout: float = 5.0, *, check_same_thread: bool = True) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.path), timeout=timeout, isolation_level=None, check_same_thread=check_same_thread)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 5000")
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def transaction(self, timeout: float = 5.0) -> Iterator[sqlite3.Connection]:
        with self.connect(timeout=timeout) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
