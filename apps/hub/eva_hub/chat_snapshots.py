"""Resumable, device-scoped chat snapshots. No staging data is searchable."""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
from collections.abc import Iterable
from typing import Any

from .chats import CHAT_ID_RE, VALID_ROLES, VALID_SOURCES, ChatStore, make_chat_key, normalize_timestamp, now_ts

# No timer or idle writes. Reclaim abandoned uploads during the next begin.
MAX_UPLOAD_AGE = 7 * 86400


def _receipt(next_seq: int, upload_id: str | None = None) -> dict[str, Any]:
    result = {"ok": True, "complete": upload_id is None, "next_seq": next_seq}
    if upload_id is None:
        result["stored_messages"] = next_seq - 1
    else:
        result["upload_id"] = upload_id
    return result


def _required_text(body: dict, key: str, limit: int) -> str:
    value = body.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError(f"Invalid {key}.")
    return value


def _begin(conn: sqlite3.Connection, key: str, owner: str, body: dict) -> dict:
    count = body.get("total_messages")
    if type(count) is not int or not 1 <= count <= 1_000_000:
        raise ValueError("Invalid total_messages.")
    digest = _required_text(body, "sha256", 64).lower()
    if not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("Invalid sha256.")
    if not isinstance(body.get("archived", False), bool):
        raise ValueError("Invalid archived flag.")
    metadata = {"title": _required_text(body, "title", 65536)[:240], "archived": body.get("archived", False)}
    for field, limit in (("project", 120), ("summary", 32000), ("handoff_notes", 16000)):
        value = body.get(field, "")
        if not isinstance(value, str):
            raise ValueError(f"Invalid {field}.")
        metadata[field] = value[:limit]
    for field in ("created_at", "updated_at"):
        if body.get(field) is not None:
            metadata[field] = normalize_timestamp(body[field])
    if "updated_at" not in metadata:
        raise ValueError("Snapshot begin requires the source updated_at.")
    if "tags" in body:
        tags = body["tags"]
        if not isinstance(tags, list) or any(not isinstance(t, str) for t in tags):
            raise ValueError("Invalid tags.")
        metadata["tags"] = [t[:40] for t in tags[:20]]
    raw = json.dumps(metadata, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    fingerprint = hashlib.sha256(f"{count}:{digest}:{raw}".encode()).hexdigest()
    ts = now_ts()
    conn.execute("DELETE FROM chat_uploads WHERE touched_at < ?", (ts - MAX_UPLOAD_AGE,))
    live = conn.execute(
        "SELECT snapshot_hash,snapshot_updated_at,message_count FROM chats WHERE chat_key=?", (key,)
    ).fetchone()
    if live and live["snapshot_hash"] == fingerprint and live["message_count"] == count:
        return _receipt(count + 1)
    pending = conn.execute("SELECT * FROM chat_uploads WHERE chat_key=?", (key,)).fetchone()
    if pending and pending["snapshot_hash"] == fingerprint:
        conn.execute("UPDATE chat_uploads SET touched_at=? WHERE chat_key=?", (ts, key))
        return _receipt(pending["next_seq"], pending["upload_id"])
    # Index edits can change updated_at and clear the receipt, but never roll
    # back the independent timestamp of the last verified message body.
    updated = metadata["updated_at"]
    if live and (live["snapshot_updated_at"] or 0) > updated:
        raise ValueError("A newer snapshot is already committed.")
    if pending and json.loads(pending["metadata"])["updated_at"] > updated:
        raise ValueError("A newer snapshot is already uploading.")
    # A different source revision supersedes only the pending transfer.
    upload_id = secrets.token_hex(16)
    conn.execute("DELETE FROM chat_uploads WHERE chat_key=?", (key,))
    conn.execute(
        """INSERT INTO chat_uploads
           (chat_key, upload_id, owner_id, metadata, snapshot_hash, sha256, total_messages, touched_at)
           VALUES (?,?,?,?,?,?,?,?)""",
        (key, upload_id, owner, raw, fingerprint, digest, count, ts),
    )
    return _receipt(1, upload_id)


def _message_rows(messages: Any, max_bytes: int) -> list[tuple]:
    if not isinstance(messages, list) or not 1 <= len(messages) <= 200:
        raise ValueError("Expected 1 to 200 snapshot messages.")
    rows = []
    for msg in messages:
        if not isinstance(msg, dict):
            raise ValueError("Invalid snapshot message.")
        seq = msg.get("seq")
        if type(seq) is not int or not 1 <= seq <= 1_000_000 or (rows and seq != rows[-1][0] + 1):
            raise ValueError("Message sequence must be contiguous.")
        role, author, text = msg.get("role"), msg.get("author", ""), msg.get("content")
        if role not in VALID_ROLES or not isinstance(author, str) or len(author) > 80:
            raise ValueError("Invalid message role or author.")
        if not isinstance(text, str) or len(text.encode("utf-8")) > max_bytes or msg.get("meta"):
            raise ValueError("Invalid or oversized text message.")
        stamp = msg.get("created_at")
        if stamp is not None and (type(stamp) is not int or normalize_timestamp(stamp) != stamp):
            raise ValueError("Expected an integer timestamp in seconds.")
        rows.append((seq, role, author, stamp, text))
    return rows


def _digest(rows: Iterable, expected_count: int) -> str | None:
    # Length prefixes in UTF-8 keep this independent of JSON escaping and locale.
    checksum = hashlib.sha256()
    count = 0
    for count, row in enumerate(rows, 1):
        if row[0] != count:
            return None
        for field in row:
            data = b"" if field is None else str(field).encode("utf-8")
            checksum.update(str(len(data)).encode("ascii") + b":")
            checksum.update(data)
    return checksum.hexdigest() if count == expected_count else None


def _publish(conn: sqlite3.Connection, store: ChatStore, pending: sqlite3.Row,
             device_label: str, source: str, chat_id: str) -> None:
    key, upload_id = pending["chat_key"], pending["upload_id"]
    metadata = json.loads(pending["metadata"])
    store.push_summary(owner_id=pending["owner_id"], device_label=device_label, source=source,
                       chat_id=chat_id, _conn=conn, _snapshot=True, **metadata)
    conn.execute("DELETE FROM chat_messages WHERE chat_key=?", (key,))
    conn.execute("DELETE FROM messages_fts WHERE chat_key=?", (key,))
    conn.execute(
        """INSERT INTO chat_messages (chat_key,seq,role,author,created_at,content)
           SELECT ?,seq,role,author,created_at,content FROM chat_upload_messages WHERE upload_id=?""",
        (key, upload_id),
    )
    conn.execute(
        """INSERT INTO messages_fts(chat_key,seq,content)
           SELECT ?,seq,content FROM chat_upload_messages WHERE upload_id=?""", (key, upload_id),
    )
    ts = now_ts()
    conn.execute(
        """UPDATE chats SET completeness='full', message_count=?, snapshot_hash=?, snapshot_id=?,
           total_chars=(SELECT SUM(length(content)) FROM chat_upload_messages WHERE upload_id=?),
           updated_at=?, snapshot_updated_at=?, synced_at=? WHERE chat_key=?""",
        (pending["total_messages"], pending["snapshot_hash"], upload_id, upload_id,
         metadata["updated_at"], metadata["updated_at"], ts, key),
    )
    store._upsert_sync_state(conn, pending["owner_id"], device_label, source, "ok", "full", ts)


def push_snapshot(store: ChatStore, owner_id: str, device_label: str, body: dict) -> dict:
    """Use only the authenticated caller's identity, never an owner from the payload."""
    source = _required_text(body, "source", 32)
    chat_id = _required_text(body, "chat_id", 128)
    if source not in VALID_SOURCES or not CHAT_ID_RE.fullmatch(chat_id):
        raise ValueError("Invalid source or chat_id.")
    key = make_chat_key(owner_id, source, chat_id)
    if body.get("action") == "begin":
        with store.db.transaction() as conn:
            return _begin(conn, key, owner_id, body)
    if body.get("action") != "batch":
        raise ValueError("Expected begin or batch.")
    upload_id = _required_text(body, "upload_id", 64)
    rows = _message_rows(body.get("messages"), store.max_message_bytes)
    first, last = rows[0][0], rows[-1][0]
    with store.db.transaction() as conn:
        pending = conn.execute(
            "SELECT * FROM chat_uploads WHERE chat_key=? AND owner_id=? AND upload_id=? AND touched_at>=?",
            (key, owner_id, upload_id, now_ts() - MAX_UPLOAD_AGE),
        ).fetchone()
        if not pending:
            # If the final acknowledgement was lost, a retry cannot publish twice.
            done = conn.execute("SELECT message_count FROM chats WHERE chat_key=? AND snapshot_id=?",
                                (key, upload_id)).fetchone()
            if done and last == done[0]:
                stored = conn.execute(
                    """SELECT seq,role,author,created_at,content FROM chat_messages
                       WHERE chat_key=? AND seq>=? ORDER BY seq""", (key, first))
                if [tuple(r) for r in stored] == rows:
                    return _receipt(last + 1)
            raise ValueError("Unknown or expired snapshot. Begin again.")
        if first < pending["next_seq"] and last < pending["next_seq"]:
            stored = conn.execute(
                """SELECT seq,role,author,created_at,content FROM chat_upload_messages
                   WHERE upload_id=? AND seq BETWEEN ? AND ? ORDER BY seq""", (upload_id, first, last))
            if [tuple(r) for r in stored] == rows:
                return _receipt(pending["next_seq"], upload_id)
            raise ValueError("Conflicting batch replay.")
        if first != pending["next_seq"] or last > pending["total_messages"]:
            raise ValueError("Unexpected batch range. Begin again.")
        conn.executemany(
            "INSERT INTO chat_upload_messages(upload_id,seq,role,author,created_at,content) VALUES (?,?,?,?,?,?)",
            ((upload_id, *row) for row in rows),
        )
        if last < pending["total_messages"]:
            conn.execute("UPDATE chat_uploads SET next_seq=?, touched_at=? WHERE upload_id=?",
                         (last + 1, now_ts(), upload_id))
            return _receipt(last + 1, upload_id)
        staged = conn.execute(
            """SELECT seq,role,author,created_at,content FROM chat_upload_messages
               WHERE upload_id=? ORDER BY seq""", (upload_id,))
        valid = _digest(staged, pending["total_messages"]) == pending["sha256"]
        if valid:
            _publish(conn, store, pending, device_label, source, chat_id)
        conn.execute("DELETE FROM chat_uploads WHERE upload_id=?", (upload_id,))
        if valid:
            return _receipt(last + 1)
    # Discard corrupt staging before raising, so begin can start a clean retry.
    raise ValueError("Snapshot verification failed. Previous version preserved.")
