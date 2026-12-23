"""SQLite database initialization and connection helper for EVA Hub."""
from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from relay.db import SCHEMA_SQL as RELAY_SCHEMA_SQL


SCHEMA_SQL = """
PRAGMA foreign_keys = ON;

-- 1. ZeroTier-style device registry & granular capability matrix
CREATE TABLE IF NOT EXISTS devices (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    alias           TEXT NOT NULL DEFAULT '',
    note            TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'pending', -- pending | approved | paused | denied | revoked | expired
    apply_ip        TEXT NOT NULL,
    last_ip         TEXT,
    last_seen       INTEGER,
    last_tool       TEXT,
    last_agent      TEXT,
    agents_json     TEXT NOT NULL DEFAULT '[]',
    request_count   INTEGER NOT NULL DEFAULT 0,
    scopes_json     TEXT NOT NULL DEFAULT '{}',
    token_hash      TEXT NOT NULL UNIQUE,
    rev             INTEGER NOT NULL DEFAULT 1,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status, updated_at DESC);

-- 2. Shared Chats 2.0: dual-mode (index+summary AND full conversation transcript)
CREATE TABLE IF NOT EXISTS chats (
    chat_key        TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL,
    device_label    TEXT NOT NULL,
    source          TEXT NOT NULL,           -- codex | claude | antigravity | dsh | other
    chat_id         TEXT NOT NULL,
    title           TEXT NOT NULL,
    project         TEXT NOT NULL DEFAULT '',
    tags_json       TEXT NOT NULL DEFAULT '[]',
    archived        INTEGER NOT NULL DEFAULT 0,
    completeness    TEXT NOT NULL DEFAULT 'index_only', -- index_only | summary | full
    summary_text    TEXT NOT NULL DEFAULT '',
    handoff_notes   TEXT NOT NULL DEFAULT '',
    message_count   INTEGER NOT NULL DEFAULT 0,
    total_chars     INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER,
    updated_at      INTEGER NOT NULL,
    synced_at       INTEGER NOT NULL,
    snapshot_hash   TEXT,
    snapshot_id     TEXT,
    snapshot_updated_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_chats_updated ON chats(updated_at DESC, chat_key);
CREATE INDEX IF NOT EXISTS idx_chats_filter ON chats(owner_id, source, completeness, archived);
CREATE INDEX IF NOT EXISTS idx_chats_project ON chats(project);

-- A project is an explicit link across device-local Agent groups. The optional
-- Git checkpoint is reported by the owning device, never probed by the Hub.
CREATE TABLE IF NOT EXISTS chat_workspaces (
    owner_id TEXT NOT NULL,
    source TEXT NOT NULL,
    project TEXT NOT NULL,
    project_id TEXT NOT NULL,
    checkpoint TEXT,
    captured_at INTEGER,
    PRIMARY KEY(owner_id, source, project),
    UNIQUE(project_id, owner_id, source)
);

CREATE TABLE IF NOT EXISTS chat_messages (
    chat_key        TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    role            TEXT NOT NULL,           -- user | assistant | system | tool
    author          TEXT NOT NULL DEFAULT '',
    created_at      INTEGER,
    content         TEXT NOT NULL,
    meta_json       TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (chat_key, seq),
    FOREIGN KEY (chat_key) REFERENCES chats(chat_key) ON DELETE CASCADE
);

-- One resumable, unlisted replacement per device/source/chat. Staging is
-- deliberately independent of chats so a first upload has no visible stub.
CREATE TABLE IF NOT EXISTS chat_uploads (
    chat_key        TEXT PRIMARY KEY,
    upload_id       TEXT NOT NULL UNIQUE,
    owner_id        TEXT NOT NULL,
    metadata        TEXT NOT NULL,
    snapshot_hash   TEXT NOT NULL,
    sha256          TEXT NOT NULL,
    total_messages  INTEGER NOT NULL,
    next_seq        INTEGER NOT NULL DEFAULT 1,
    touched_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_uploads_touched ON chat_uploads(touched_at);

CREATE TABLE IF NOT EXISTS chat_upload_messages (
    upload_id TEXT NOT NULL REFERENCES chat_uploads(upload_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL,
    author TEXT NOT NULL,
    created_at INTEGER,
    content TEXT NOT NULL,
    PRIMARY KEY (upload_id, seq)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chat_syncs (
    owner_id        TEXT NOT NULL,
    device_label    TEXT NOT NULL,
    source          TEXT NOT NULL,
    status          TEXT NOT NULL,           -- ok | partial | missing | error | never
    mode            TEXT NOT NULL DEFAULT 'summary',
    synced_at       INTEGER,
    attempted_at    INTEGER NOT NULL,
    PRIMARY KEY (owner_id, source)
);

-- FTS5 full-text search across chat metadata, summaries, and full transcripts
CREATE VIRTUAL TABLE IF NOT EXISTS chats_fts USING fts5(
    chat_key UNINDEXED,
    title,
    project,
    summary_text,
    handoff_notes,
    tags_text,
    tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    chat_key UNINDEXED,
    seq UNINDEXED,
    content,
    tokenize='unicode61'
);

-- 3. server-side Shared Encrypted Password Vault
CREATE TABLE IF NOT EXISTS vault_entries (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    category          TEXT NOT NULL DEFAULT '其他',
    project           TEXT NOT NULL DEFAULT '',
    aliases_json      TEXT NOT NULL DEFAULT '[]',
    username          TEXT NOT NULL DEFAULT '',
    target            TEXT NOT NULL DEFAULT '',
    access_policy     TEXT NOT NULL DEFAULT 'device_read', -- device_read | proxy_only | catalog_only | scoped
    verified_state    TEXT NOT NULL DEFAULT 'active',      -- active | unverified | historical
    notes_public      TEXT NOT NULL DEFAULT '',
    has_secret        INTEGER NOT NULL DEFAULT 0,
    secret_ciphertext BLOB,
    secret_nonce      BLOB,
    version           INTEGER NOT NULL DEFAULT 1,
    archived          INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    updated_by        TEXT NOT NULL DEFAULT 'admin'
);

CREATE INDEX IF NOT EXISTS idx_vault_cat ON vault_entries(archived, category, updated_at DESC);

-- A scoped grant never follows a credential edit or a change to the device's permissions.
CREATE TABLE IF NOT EXISTS vault_grants (
    entry_id TEXT NOT NULL REFERENCES vault_entries(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    entry_version INTEGER NOT NULL,
    device_rev INTEGER NOT NULL,
    project TEXT NOT NULL,
    target TEXT NOT NULL,
    permission TEXT NOT NULL CHECK (permission IN ('query','use','read')),
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (entry_id, device_id)
);

CREATE TABLE IF NOT EXISTS vault_versions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id          TEXT NOT NULL,
    version           INTEGER NOT NULL,
    secret_ciphertext BLOB,
    secret_nonce      BLOB,
    meta_snapshot     TEXT NOT NULL,
    changed_at        INTEGER NOT NULL,
    changed_by        TEXT NOT NULL,
    change_reason     TEXT NOT NULL DEFAULT '',
    FOREIGN KEY (entry_id) REFERENCES vault_entries(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_vault_versions_entry ON vault_versions(entry_id, version DESC);

-- 4. Unified Security & Access Audit Trail
CREATE TABLE IF NOT EXISTS audit_events (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    at              INTEGER NOT NULL,
    actor_type      TEXT NOT NULL,           -- device | admin_web | system
    actor_id        TEXT NOT NULL,
    actor_name      TEXT NOT NULL,
    ip              TEXT NOT NULL DEFAULT '',
    agent           TEXT NOT NULL DEFAULT '',
    category        TEXT NOT NULL,           -- device | vault | chat | mcp | auth
    action          TEXT NOT NULL,
    target_id       TEXT NOT NULL DEFAULT '',
    target_name     TEXT NOT NULL DEFAULT '',
    reason          TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL            -- ok | denied | rate_limited | error
);

CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_events(at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_events(category, target_id, at DESC);

-- 5. EVA Remote routes, device heartbeats and single-use enrollment codes
CREATE TABLE IF NOT EXISTS remote_routes (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    realm_id           TEXT NOT NULL DEFAULT 'remote',
    kind               TEXT NOT NULL DEFAULT 'lan' CHECK (kind IN ('lan','zerotier','public','relay')),
    endpoint           TEXT NOT NULL,
    priority           INTEGER NOT NULL DEFAULT 10,
    force_relay        INTEGER NOT NULL DEFAULT 1,
    allow_http         INTEGER NOT NULL DEFAULT 0,
    ca_pem             TEXT NOT NULL DEFAULT '',
    enabled            INTEGER NOT NULL DEFAULT 1,
    notes              TEXT NOT NULL DEFAULT '',
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remote_routes_priority ON remote_routes(priority, id);

CREATE TABLE IF NOT EXISTS remote_nodes (
    realm_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL UNIQUE,
    endpoint TEXT NOT NULL UNIQUE,
    ca_pem TEXT NOT NULL,
    account TEXT NOT NULL,
    name TEXT NOT NULL,
    ciphertext BLOB NOT NULL,
    nonce BLOB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    update_json TEXT NOT NULL DEFAULT '{}',
    synced_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS remote_node_hosts (
    realm_id TEXT NOT NULL REFERENCES remote_nodes(realm_id) ON DELETE CASCADE,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    binding TEXT NOT NULL,
    confirmed INTEGER NOT NULL,
    retry_at INTEGER NOT NULL,
    PRIMARY KEY (realm_id, device_id)
);

CREATE TABLE IF NOT EXISTS remote_devices (
    device_id          TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
    installed          INTEGER NOT NULL DEFAULT 0,
    service_mode       TEXT NOT NULL DEFAULT 'none'
                       CHECK (service_mode IN ('windows_service','user_daemon','legacy_harness','none')),
    state              TEXT NOT NULL DEFAULT 'disabled'
                       CHECK (state IN ('disabled','not_installed','connecting','online','degraded',
                                        'offline','busy','updating','error')),
    client_version     TEXT NOT NULL DEFAULT '',
    remote_version     TEXT NOT NULL DEFAULT '',
    active_route_id    TEXT NOT NULL DEFAULT '',
    active_route_label TEXT NOT NULL DEFAULT '',
    routes_json        TEXT NOT NULL DEFAULT '[]',
    host_device_id     TEXT NOT NULL DEFAULT '',
    host_fingerprint   TEXT NOT NULL DEFAULT '',
    connected_clients  INTEGER NOT NULL DEFAULT 0,
    active_tasks       INTEGER NOT NULL DEFAULT 0,
    can_update         INTEGER NOT NULL DEFAULT 1,
    update_state       TEXT NOT NULL DEFAULT 'idle',
    last_error         TEXT NOT NULL DEFAULT '',
    last_heartbeat     INTEGER,
    updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_provisions (
    id                       TEXT PRIMARY KEY,
    device_id                TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    realm_id                 TEXT NOT NULL,
    register_code_hash       TEXT NOT NULL,
    register_code_ciphertext BLOB,
    register_code_nonce      BLOB,
    expires_at               INTEGER NOT NULL,
    consumed_at              INTEGER,
    created_at               INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_remote_provisions_device ON remote_provisions(device_id, consumed_at, expires_at);

""" + RELAY_SCHEMA_SQL


class Database:
    """Thread-safe SQLite manager using WAL mode for concurrent reads and atomic writes."""

    def __init__(self, path: Path) -> None:
        self.path = path

    def init(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as conn:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.executescript(SCHEMA_SQL)
            # Non-destructive schema migrations for existing EVA Hub databases.
            chat_cols = {r[1] for r in conn.execute("PRAGMA table_info(chats)")}
            for column, kind in (("snapshot_hash", "TEXT"), ("snapshot_id", "TEXT"), ("snapshot_updated_at", "INTEGER")):
                if column not in chat_cols:
                    conn.execute(f"ALTER TABLE chats ADD COLUMN {column} {kind}")
            route_cols = {r[1] for r in conn.execute("PRAGMA table_info(remote_routes)")}
            if "allow_http" not in route_cols:
                conn.execute("ALTER TABLE remote_routes ADD COLUMN allow_http INTEGER NOT NULL DEFAULT 0")
            node_cols = {r[1] for r in conn.execute("PRAGMA table_info(remote_nodes)")}
            if "update_json" not in node_cols:
                conn.execute("ALTER TABLE remote_nodes ADD COLUMN update_json TEXT NOT NULL DEFAULT '{}'")
            dev_cols = {r[1] for r in conn.execute("PRAGMA table_info(devices)")}
            if "machine_id" not in dev_cols:
                conn.execute("ALTER TABLE devices ADD COLUMN machine_id TEXT NOT NULL DEFAULT ''")
            if "replaces_id" not in dev_cols:
                conn.execute("ALTER TABLE devices ADD COLUMN replaces_id TEXT NOT NULL DEFAULT ''")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_devices_machine ON devices(machine_id)")
            conn.commit()
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            pass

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
