"""Shared Chats 2.0 — Dual-mode (index+summary AND full conversation transcript) with FTS5 search."""
from __future__ import annotations

import json
import re
import time
from contextlib import nullcontext
from typing import Any

from .db import Database


VALID_SOURCES = ("codex", "claude", "antigravity", "dsh", "other")
VALID_ROLES = ("user", "assistant", "system", "tool")
CHAT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
COMPLETENESS_RANK = {"index_only": 0, "summary": 1, "full": 2}


def now_ts() -> int:
    return int(time.time())


def normalize_timestamp(value: Any, fallback: int | None = None) -> int:
    if value is None:
        return fallback if fallback is not None else now_ts()
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Invalid timestamp.")
    ts = int(value)
    if ts > 10**11:
        ts //= 1000
    if ts < 946684800 or ts > now_ts() + 86400 * 2:
        raise ValueError("Timestamp out of valid range.")
    return ts


def make_chat_key(owner_id: str, source: str, chat_id: str) -> str:
    return f"{owner_id}:{source}:{chat_id}"


def migrate_owner_chats_in_conn(
    conn: Any,
    old_owner_id: str,
    new_owner_id: str,
    new_device_label: str,
) -> dict[str, int]:
    """Atomically migrate and deduplicate all chats from old_owner_id to new_owner_id inside an active transaction."""
    if not old_owner_id or not new_owner_id or old_owner_id == new_owner_id:
        return {"moved": 0, "merged": 0}
    # A pending upload belongs to the original device identity only.
    conn.execute("DELETE FROM chat_uploads WHERE owner_id IN (?,?)", (old_owner_id, new_owner_id))
    moved = 0
    merged = 0
    old_rows = conn.execute("SELECT * FROM chats WHERE owner_id=?", (old_owner_id,)).fetchall()
    for old in old_rows:
        old_key = old["chat_key"]
        new_key = make_chat_key(new_owner_id, old["source"], old["chat_id"])
        existing = conn.execute("SELECT * FROM chats WHERE chat_key=?", (new_key,)).fetchone()
        if existing is None:
            # FK-safe move: insert new parent row -> re-key child messages -> delete old parent row -> rebuild FTS.
            conn.execute(
                """INSERT INTO chats
                   (chat_key, owner_id, device_label, source, chat_id, title, project, tags_json,
                    archived, completeness, summary_text, handoff_notes, message_count, total_chars,
                    created_at, updated_at, synced_at, snapshot_hash, snapshot_updated_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    new_key,
                    new_owner_id,
                    new_device_label,
                    old["source"],
                    old["chat_id"],
                    old["title"],
                    old["project"],
                    old["tags_json"],
                    old["archived"],
                    old["completeness"],
                    old["summary_text"],
                    old["handoff_notes"],
                    old["message_count"],
                    old["total_chars"],
                    old["created_at"],
                    old["updated_at"],
                    old["synced_at"],
                    old["snapshot_hash"],
                    old["snapshot_updated_at"],
                ),
            )
            conn.execute("UPDATE chat_messages SET chat_key=? WHERE chat_key=?", (new_key, old_key))
            conn.execute("UPDATE messages_fts SET chat_key=? WHERE chat_key=?", (new_key, old_key))
            conn.execute("DELETE FROM chats_fts WHERE chat_key=?", (old_key,))
            conn.execute("DELETE FROM chats WHERE chat_key=?", (old_key,))
            try:
                tags = " ".join(json.loads(old["tags_json"] or "[]"))
            except ValueError:
                tags = ""
            conn.execute(
                "INSERT INTO chats_fts(chat_key, title, project, summary_text, handoff_notes, tags_text) VALUES (?,?,?,?,?,?)",
                (new_key, old["title"], old["project"], old["summary_text"], old["handoff_notes"], tags),
            )
            moved += 1
        else:
            # Merge duplicate: keep richer completeness/messages and fill any missing project/summary/handoff.
            old_rank = COMPLETENESS_RANK.get(old["completeness"], 0)
            new_rank = COMPLETENESS_RANK.get(existing["completeness"], 0)
            if old_rank > new_rank or (old_rank == new_rank and old["message_count"] > existing["message_count"]):
                conn.execute("DELETE FROM chat_messages WHERE chat_key=?", (new_key,))
                conn.execute("DELETE FROM messages_fts WHERE chat_key=?", (new_key,))
                conn.execute("UPDATE chat_messages SET chat_key=? WHERE chat_key=?", (new_key, old_key))
                conn.execute("UPDATE messages_fts SET chat_key=? WHERE chat_key=?", (new_key, old_key))
                final_comp = old["completeness"]
                final_cnt = old["message_count"]
                final_chars = old["total_chars"]
                body_updated = old["snapshot_updated_at"]
            else:
                final_comp = existing["completeness"]
                final_cnt = existing["message_count"] if final_comp == "full" else max(existing["message_count"], old["message_count"])
                final_chars = existing["total_chars"]
                body_updated = existing["snapshot_updated_at"]

            final_proj = existing["project"] or old["project"]
            final_sum = existing["summary_text"] or old["summary_text"]
            final_ho = existing["handoff_notes"] or old["handoff_notes"]
            # Prefer non-placeholder shorter clean title when existing title looks like raw long prompt or placeholder.
            cur_t = existing["title"] or ""
            old_t = old["title"] or ""
            is_old_hidden = old_t.startswith(("标题已隐藏", "未命名对话", "Codex 对话", "Antigravity 对话"))
            is_cur_raw = len(cur_t) > 60 or cur_t.startswith(("未命名对话", "Codex 对话", "Antigravity 对话"))
            final_title = old_t if (old_t and not is_old_hidden and (not cur_t or (is_cur_raw and len(old_t) <= 60))) else (cur_t or old_t)

            crt_vals = [v for v in (existing["created_at"], old["created_at"]) if v]
            final_crt = min(crt_vals) if crt_vals else None
            final_upd = max(existing["updated_at"] or 0, old["updated_at"] or 0)
            final_sync = max(existing["synced_at"] or 0, old["synced_at"] or 0)

            conn.execute(
                """UPDATE chats
                   SET snapshot_hash=NULL, snapshot_id=NULL, snapshot_updated_at=?,
                       device_label=?, title=?, project=?, completeness=?, summary_text=?, handoff_notes=?,
                       message_count=?, total_chars=?, created_at=?, updated_at=?, synced_at=?
                   WHERE chat_key=?""",
                (
                    body_updated,
                    new_device_label,
                    final_title,
                    final_proj,
                    final_comp,
                    final_sum,
                    final_ho,
                    final_cnt,
                    final_chars,
                    final_crt,
                    final_upd,
                    final_sync,
                    new_key,
                ),
            )
            conn.execute("DELETE FROM messages_fts WHERE chat_key=?", (old_key,))
            conn.execute("DELETE FROM chats_fts WHERE chat_key=?", (old_key,))
            conn.execute("DELETE FROM chats WHERE chat_key=?", (old_key,))
            conn.execute("DELETE FROM chats_fts WHERE chat_key=?", (new_key,))
            try:
                tags = " ".join(json.loads(existing["tags_json"] or "[]"))
            except ValueError:
                tags = ""
            conn.execute(
                "INSERT INTO chats_fts(chat_key, title, project, summary_text, handoff_notes, tags_text) VALUES (?,?,?,?,?,?)",
                (new_key, final_title, final_proj, final_sum, final_ho, tags),
            )
            merged += 1

    # A handover changes ownership of archived chats, not the physical checkout.
    # Never attribute a different computer's directory or Git state to the new one.
    conn.execute("""INSERT OR IGNORE INTO chat_workspaces(owner_id,source,project,project_id)
                    SELECT ?,source,project,project_id FROM chat_workspaces WHERE owner_id=?""",
                 (new_owner_id, old_owner_id))
    conn.execute("DELETE FROM chat_workspaces WHERE owner_id=?", (old_owner_id,))
    # Also clean up superseded chat_syncs rows.
    conn.execute("DELETE FROM chat_syncs WHERE owner_id=?", (old_owner_id,))
    return {"moved": moved, "merged": merged}


def _clean_tags(raw: Any) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        raw = [p.strip() for p in raw.split(",")]
    if not isinstance(raw, list):
        raise ValueError("tags must be a list of strings.")
    out: list[str] = []
    for item in raw[:20]:
        s = str(item).strip()[:40]
        if s and s not in out:
            out.append(s)
    return out


def _fts_query(raw: str) -> str:
    tokens = [t for term in raw.split() if (t := term.replace('"', ""))]
    if not tokens:
        return ""
    return " AND ".join(f'"{t}"' for t in tokens[:8])


_WORKSPACES = """ FROM chats c LEFT JOIN chat_workspaces w
    ON (w.owner_id,w.source,w.project)=(c.owner_id,c.source,c.project)"""


def _search(query: str) -> tuple[str, str, list[Any]]:
    """Keep the first actual sequence number and apply device filters before pagination."""
    columns = "c.*,COALESCE(w.project_id,'') AS project_id"
    terms = [t.casefold() for t in query.replace("\x00", "").split()[:8]]
    if not terms:
        return columns + ",NULL AS match_seq", _WORKSPACES, []

    def matches(field: str) -> str:
        return " AND ".join(f"instr(fold({field}), ?) > 0" for _ in terms)

    # FTS for tokenized terms, substring fallback for CJK and punctuation.
    # SQL-side union avoids both the old global hit limit and an unbounded IN list.
    meta = "title||' '||c.project||' '||summary_text||' '||handoff_notes||' '||chat_id||' '||device_label||' '||COALESCE(w.project_id,'')"
    sql = (f"SELECT c.chat_key,NULL AS seq {_WORKSPACES} WHERE {matches(meta)}"
           f" UNION ALL SELECT chat_key,seq FROM chat_messages WHERE {matches('content')}")
    params = terms * 2
    fts = _fts_query(query.replace("\x00", ""))
    if fts:
        sql += """ UNION ALL SELECT chat_key,NULL FROM chats_fts WHERE chats_fts MATCH ?
                   UNION ALL SELECT chat_key,CAST(seq AS INTEGER) FROM messages_fts WHERE messages_fts MATCH ?"""
        params.extend([fts, fts])
    return (columns + ",hits.match_seq", _WORKSPACES +
            f" JOIN (SELECT chat_key,MIN(seq) match_seq FROM ({sql}) GROUP BY chat_key) hits ON hits.chat_key=c.chat_key",
            params)


class ChatStore:
    def __init__(self, db: Database, max_message_bytes: int = 512 * 1024) -> None:
        self.db = db
        self.max_message_bytes = max_message_bytes

    def _refresh_chat_fts(self, conn: Any, chat_key: str) -> None:
        row = conn.execute(
            "SELECT title, project, summary_text, handoff_notes, tags_json FROM chats WHERE chat_key=?",
            (chat_key,),
        ).fetchone()
        conn.execute("DELETE FROM chats_fts WHERE chat_key=?", (chat_key,))
        if not row:
            return
        try:
            tags = " ".join(json.loads(row["tags_json"] or "[]"))
        except ValueError:
            tags = ""
        conn.execute(
            "INSERT INTO chats_fts(chat_key, title, project, summary_text, handoff_notes, tags_text) VALUES (?,?,?,?,?,?)",
            (chat_key, row["title"], row["project"], row["summary_text"], row["handoff_notes"], tags),
        )

    def _upsert_sync_state(
        self, conn: Any, owner_id: str, device_label: str, source: str, status: str, mode: str, ts: int
    ) -> None:
        synced_at = ts if status in ("ok", "partial") else None
        conn.execute(
            """INSERT INTO chat_syncs(owner_id, device_label, source, status, mode, synced_at, attempted_at)
               VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(owner_id, source) DO UPDATE SET
                 device_label=excluded.device_label,
                 status=excluded.status,
                 mode=CASE WHEN excluded.mode='full' THEN 'full' ELSE chat_syncs.mode END,
                 synced_at=COALESCE(excluded.synced_at, chat_syncs.synced_at),
                 attempted_at=excluded.attempted_at""",
            (owner_id, device_label, source, status, mode, synced_at, ts),
        )

    def push_summary(
        self,
        *,
        owner_id: str,
        device_label: str,
        source: str,
        chat_id: str,
        title: str,
        project: str = "",
        summary: str = "",
        handoff_notes: str = "",
        tags: list[str] | None = None,
        created_at: int | None = None,
        updated_at: int | None = None,
        archived: bool = False,
        message_count: int | None = None,
        sync_status: str = "ok",
        _conn: Any = None,
        _snapshot: bool = False,
    ) -> dict[str, Any]:
        """Mode 1: Push/update chat index + structured summary without wiping existing full messages."""
        source = (source or "other").strip().lower()
        if source not in VALID_SOURCES:
            raise ValueError(f"source must be one of {VALID_SOURCES}.")
        chat_id = (chat_id or "").strip()
        if not CHAT_ID_RE.fullmatch(chat_id):
            raise ValueError("Invalid chat_id format.")
        title = (title or "").strip().replace("\r", " ").replace("\n", " ")[:240]
        if not title:
            title = f"未命名对话 · {chat_id[-8:]}"
        project = (project or "").strip().replace("\r", " ").replace("\n", " ")[:120]
        summary_text = (summary or "").strip()[:32000]
        handoff_text = (handoff_notes or "").strip()[:16000]
        tag_list = _clean_tags(tags)
        ts = now_ts()
        upd = normalize_timestamp(updated_at, fallback=ts)
        crt = normalize_timestamp(created_at) if created_at is not None else None
        chat_key = make_chat_key(owner_id, source, chat_id)

        target_level = "summary" if (summary_text or handoff_text) else "index_only"

        with (self.db.transaction() if _conn is None else nullcontext(_conn)) as conn:
            if _conn is None:
                conn.execute("DELETE FROM chat_uploads WHERE chat_key=?", (chat_key,))
            existing = conn.execute("SELECT * FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
            if existing:
                cur_level = existing["completeness"]
                final_level = (
                    cur_level
                    if COMPLETENESS_RANK.get(cur_level, 0) > COMPLETENESS_RANK[target_level]
                    else target_level
                )
                final_summary = summary_text if summary_text else existing["summary_text"]
                final_handoff = handoff_text if handoff_text else existing["handoff_notes"]
                final_project = project if _snapshot or project else existing["project"]
                final_tags = json.dumps(tag_list, ensure_ascii=False) if tag_list else existing["tags_json"]
                final_msg_count = (
                    max(existing["message_count"], int(message_count))
                    if cur_level != "full" and isinstance(message_count, int) and message_count >= 0
                    else existing["message_count"]
                )
                conn.execute(
                    """UPDATE chats
                       SET snapshot_hash=NULL, snapshot_id=NULL,
                           device_label=?, title=?, project=?, tags_json=?, archived=?,
                           completeness=?, summary_text=?, handoff_notes=?,
                           message_count=?, created_at=COALESCE(?, created_at),
                           updated_at=MAX(updated_at, ?), synced_at=?
                       WHERE chat_key=?""",
                    (
                        device_label,
                        title,
                        final_project,
                        final_tags,
                        int(bool(archived)),
                        final_level,
                        final_summary,
                        final_handoff,
                        final_msg_count,
                        crt,
                        upd,
                        ts,
                        chat_key,
                    ),
                )
            else:
                conn.execute(
                    """INSERT INTO chats
                       (chat_key, owner_id, device_label, source, chat_id, title, project, tags_json,
                        archived, completeness, summary_text, handoff_notes, message_count, total_chars,
                        created_at, updated_at, synced_at)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)""",
                    (
                        chat_key,
                        owner_id,
                        device_label,
                        source,
                        chat_id,
                        title,
                        project,
                        json.dumps(tag_list, ensure_ascii=False),
                        int(bool(archived)),
                        target_level,
                        summary_text,
                        handoff_text,
                        int(message_count) if isinstance(message_count, int) and message_count >= 0 else 0,
                        crt,
                        upd,
                        ts,
                    ),
                )
            self._refresh_chat_fts(conn, chat_key)
            self._upsert_sync_state(conn, owner_id, device_label, source, sync_status, target_level, ts)
            row = conn.execute("SELECT * FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
        return self._chat_row_to_dict(row)

    def push_messages(
        self,
        *,
        owner_id: str,
        device_label: str,
        source: str,
        chat_id: str,
        title: str,
        messages: list[dict[str, Any]],
        project: str = "",
        summary: str = "",
        handoff_notes: str = "",
        tags: list[str] | None = None,
        created_at: int | None = None,
        updated_at: int | None = None,
        archived: bool = False,
        replace: bool = False,
    ) -> dict[str, Any]:
        """Legacy incremental writes may only append or replay unverified messages."""
        if replace:
            raise ValueError("Replacing a conversation requires snapshot begin/batch.")
        if not isinstance(messages, list) or not 1 <= len(messages) <= 200:
            raise ValueError("messages must be a list of 1 to 200 items per call.")
        source = (source or "other").strip().lower()
        if source not in VALID_SOURCES:
            raise ValueError(f"source must be one of {VALID_SOURCES}.")
        chat_id = (chat_id or "").strip()
        if not CHAT_ID_RE.fullmatch(chat_id):
            raise ValueError("Invalid chat_id format.")

        clean_msgs: list[tuple[int, str, str, int | None, str, str]] = []
        latest_msg_ts: int | None = None
        for idx, msg in enumerate(messages, start=1):
            if not isinstance(msg, dict):
                raise ValueError("Each message must be an object.")
            seq = msg.get("seq", idx)
            if isinstance(seq, bool) or not isinstance(seq, int) or not 1 <= seq <= 1_000_000:
                raise ValueError("Each message seq must be a positive integer.")
            role = str(msg.get("role", "user")).strip().lower()
            if role not in VALID_ROLES:
                role = "assistant" if role in ("model", "ai", "bot") else "user"
            author = str(msg.get("author", "")).strip()[:64]
            content = msg.get("content")
            if not isinstance(content, str):
                raise ValueError("Each message content must be a string.")
            if len(content.encode("utf-8")) > self.max_message_bytes:
                raise ValueError("Single message exceeds maximum allowed size.")
            msg_ts = normalize_timestamp(msg.get("created_at")) if msg.get("created_at") is not None else None
            if msg_ts is not None and (latest_msg_ts is None or msg_ts > latest_msg_ts):
                latest_msg_ts = msg_ts
            meta = msg.get("meta")
            meta_json = json.dumps(meta if isinstance(meta, dict) else {}, ensure_ascii=False, separators=(",", ":"))
            clean_msgs.append((seq, role, author, msg_ts, content, meta_json))

        # Ensure parent chat row exists first.
        eff_updated = updated_at if updated_at is not None else latest_msg_ts
        chat_key = make_chat_key(owner_id, source, chat_id)
        ts = now_ts()

        with self.db.transaction() as conn:
            if conn.execute("SELECT 1 FROM chats WHERE chat_key=? AND snapshot_updated_at IS NOT NULL",
                            (chat_key,)).fetchone() or conn.execute(
                                "SELECT 1 FROM chat_uploads WHERE chat_key=?", (chat_key,)).fetchone():
                raise ValueError("Use snapshot begin/batch for this conversation.")
            self.push_summary(
                owner_id=owner_id,
                device_label=device_label,
                source=source,
                chat_id=chat_id,
                title=title,
                project=project,
                summary=summary,
                handoff_notes=handoff_notes,
                tags=tags,
                created_at=created_at,
                updated_at=eff_updated,
                archived=archived,
                sync_status="ok", _conn=conn,
            )
            for seq, role, author, msg_ts, content, meta_json in clean_msgs:
                values = (role, author, msg_ts, content, meta_json)
                existing = conn.execute(
                    """SELECT role,author,created_at,content,meta_json FROM chat_messages
                       WHERE chat_key=? AND seq=?""", (chat_key, seq),
                ).fetchone()
                if existing:
                    if tuple(existing) != values:
                        raise ValueError("Conflicting message. Use snapshot begin/batch.")
                    continue
                conn.execute(
                    """INSERT INTO chat_messages(chat_key, seq, role, author, created_at, content, meta_json)
                       VALUES (?,?,?,?,?,?,?)""",
                    (chat_key, seq, *values),
                )
                conn.execute(
                    "INSERT INTO messages_fts(chat_key, seq, content) VALUES (?,?,?)",
                    (chat_key, seq, content),
                )
            stats = conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(LENGTH(content)), 0) FROM chat_messages WHERE chat_key=?",
                (chat_key,),
            ).fetchone()
            conn.execute(
                """UPDATE chats
                   SET completeness='full', message_count=?, total_chars=?, synced_at=?
                   WHERE chat_key=?""",
                (stats[0], stats[1], ts, chat_key),
            )
            self._upsert_sync_state(conn, owner_id, device_label, source, "ok", "full", ts)
            row = conn.execute("SELECT * FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
        return {
            "chat": self._chat_row_to_dict(row),
            "received_messages": len(clean_msgs),
            "stored_messages": row["message_count"],
        }

    def list_chats(
        self,
        *,
        query: str = "",
        project_id: str = "",
        device: str = "",
        source: str = "",
        project: str = "",
        completeness: str = "",
        archived: str = "all",
        limit: int = 30,
        offset: int = 0,
    ) -> dict[str, Any]:
        limit = max(1, min(int(limit), 100))
        offset = max(0, int(offset))
        query = (query or "").strip()[:200]
        criteria: list[str] = []
        params: list[Any] = []

        if device:
            criteria.append("c.device_label = ?")
            params.append(device)
        if source:
            criteria.append("c.source = ?")
            params.append(source)
        if project:
            criteria.append("c.project = ?")
            params.append(project)
        if completeness in ("index_only", "summary", "full"):
            criteria.append("c.completeness = ?")
            params.append(completeness)
        if archived == "active":
            criteria.append("c.archived = 0")
        elif archived == "archived":
            criteria.append("c.archived = 1")

        with self.db.connect() as conn:
            # Search hits, counts and display rows must refer to the same publication.
            conn.execute("BEGIN")
            conn.create_function("fold", 1, lambda s: (s or "").casefold())
            if project_id:
                criteria.append("w.project_id = ?")
                params.append(project_id)
            columns, selection, terms = _search(query)
            params = terms + params

            where = (" WHERE " + " AND ".join(criteria)) if criteria else ""
            devices = [
                r[0]
                for r in conn.execute(
                    "SELECT DISTINCT device_label FROM chats WHERE device_label != '' ORDER BY device_label COLLATE NOCASE"
                )
            ]
            # Avoid scanning the entire message corpus twice for the page and its count.
            if terms:
                columns += ",COUNT(*) OVER () AS filtered_count"
            rows = conn.execute(
                "SELECT " + columns + selection + where + " ORDER BY c.updated_at DESC, c.chat_key LIMIT ? OFFSET ?",
                (*params, limit, offset),
            ).fetchall()
            if terms and rows:
                total = rows[0]["filtered_count"]
            elif terms and not offset:
                total = 0
            else:
                total = conn.execute("SELECT COUNT(*)" + selection + where, params).fetchone()[0]
            projects = [
                r[0]
                for r in conn.execute(
                    "SELECT DISTINCT project FROM chats WHERE project != '' ORDER BY project COLLATE NOCASE LIMIT 1000"
                )
            ]
            syncs = [
                dict(r)
                for r in conn.execute(
                    """SELECT s.owner_id, s.device_label, s.source, s.status, s.mode, s.synced_at, s.attempted_at,
                              COUNT(c.chat_key) AS total_chats,
                              SUM(CASE WHEN c.completeness='full' THEN 1 ELSE 0 END) AS full_chats,
                              SUM(CASE WHEN c.completeness='summary' THEN 1 ELSE 0 END) AS summary_chats
                       FROM chat_syncs s
                       LEFT JOIN chats c ON c.owner_id=s.owner_id AND c.source=s.source
                       GROUP BY s.owner_id, s.source
                       ORDER BY s.device_label, s.source"""
                )
            ]
            counts_row = conn.execute(
                """SELECT COUNT(*) AS all_count,
                          SUM(CASE WHEN completeness='full' THEN 1 ELSE 0 END) AS full_count,
                          SUM(CASE WHEN completeness='summary' THEN 1 ELSE 0 END) AS summary_count,
                          SUM(CASE WHEN completeness='index_only' THEN 1 ELSE 0 END) AS index_count
                   FROM chats"""
            ).fetchone()

        return {
            "total": total,
            "items": [dict(self._chat_row_to_dict(r), project_id=r["project_id"], match_seq=r["match_seq"])
                      for r in rows],
            "devices": devices,
            "projects": projects,
            "syncs": syncs,
            "stats": {
                "all": counts_row["all_count"] or 0,
                "full": counts_row["full_count"] or 0,
                "summary": counts_row["summary_count"] or 0,
                "index_only": counts_row["index_count"] or 0,
            },
        }

    def get_chat(
        self,
        chat_key: str,
        *,
        mode: str = "summary",
        start_seq: int = 1,
        limit: int = 50,
        recent_limit: int = 0,
    ) -> dict[str, Any]:
        if mode not in ("summary", "full"):
            raise ValueError("mode must be 'summary' or 'full'.")
        start_seq = max(1, int(start_seq))
        limit = max(1, min(int(limit), 200))
        with self.db.connect() as conn:
            # Keep the header and body on one SQLite read snapshot if a sync commits mid-read.
            conn.execute("BEGIN")
            row = conn.execute("SELECT * FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
            if not row:
                # Allow short lookup by raw chat_id if unambiguous.
                matches = conn.execute("SELECT * FROM chats WHERE chat_id=? ORDER BY updated_at DESC", (chat_key,)).fetchall()
                if len(matches) == 1:
                    row = matches[0]
                    chat_key = row["chat_key"]
                elif len(matches) > 1:
                    raise ValueError("Ambiguous chat_id across devices; pass full chat_key.")
                else:
                    raise LookupError("Chat not found.")

            data = self._chat_row_to_dict(row)
            binding = conn.execute("""SELECT project_id FROM chat_workspaces
                WHERE owner_id=? AND source=? AND project=?""",
                (row["owner_id"], row["source"], row["project"])).fetchone()
            data["project_id"] = binding[0] if binding else ""
            # Recent conversational turns and the summary must be from one publication.
            # Gaps in seq are legal. Do not calculate the tail from message_count.
            if recent_limit:
                latest = conn.execute(
                    """SELECT seq, role, created_at, substr(content, 1, 2001) AS content
                       FROM chat_messages WHERE chat_key=? AND role IN ('user','assistant')
                       ORDER BY seq DESC LIMIT ?""",
                    (chat_key, min(12, recent_limit) + 1),
                ).fetchall()
                data["recent"] = [dict(msg) for msg in reversed(latest[:recent_limit])]
                data["has_earlier"] = len(latest) > recent_limit
            if mode == "full":
                msgs = conn.execute(
                    """SELECT seq, role, author, created_at, content, meta_json
                       FROM chat_messages
                       WHERE chat_key=? AND seq >= ?
                       ORDER BY seq ASC LIMIT ?""",
                    (chat_key, start_seq, limit + 1),
                ).fetchall()
                has_more = len(msgs) > limit
                page = msgs[:limit]
                data["messages"] = [
                    {
                        "seq": m["seq"],
                        "role": m["role"],
                        "author": m["author"],
                        "created_at": m["created_at"],
                        "content": m["content"],
                        "meta": json.loads(m["meta_json"] or "{}"),
                    }
                    for m in page
                ]
                data["pagination"] = {
                    "start_seq": start_seq,
                    "returned": len(page),
                    "total_stored": row["message_count"],
                    "has_more": has_more,
                    "next_seq": (page[-1]["seq"] + 1) if has_more and page else None,
                }
        return data

    def link_project(self, chat_key: str, project: str, previous: str, project_id: str) -> None:
        """An administrator explicitly links one device's Agent group. Never infer from a basename."""
        if project_id and not CHAT_ID_RE.fullmatch(project_id):
            raise ValueError("项目 ID 请使用字母、数字、点、冒号、下划线或短横线。")
        with self.db.transaction() as db:
            row = db.execute("SELECT owner_id,source,project FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
            if not row or not project.strip() or project != row["project"]:
                raise ValueError("原分组已变更或为空，请先为对话归类。")
            binding = tuple(row)
            current = db.execute("SELECT project_id FROM chat_workspaces WHERE owner_id=? AND source=? AND project=?",
                                 binding).fetchone()
            if (current[0] if current else "") != previous:
                raise ValueError("项目关联已更改，请刷新后再试。")
            if previous == project_id:
                return
            if project_id and db.execute("SELECT 1 FROM chat_workspaces WHERE owner_id=? AND source=? AND project_id=?",
                                         (*binding[:2], project_id)).fetchone():
                raise ValueError("本机该 Agent 已关联此项目，请先解除原关联。")
            db.execute("DELETE FROM chat_workspaces WHERE owner_id=? AND source=? AND project=?", binding)
            if project_id:
                db.execute("INSERT INTO chat_workspaces(owner_id,source,project,project_id) VALUES(?,?,?,?)",
                           (*binding, project_id))

    def owner_sync_status(self, owner_id: str) -> dict[str, Any]:
        with self.db.connect() as conn:
            rows = conn.execute(
                """SELECT s.source, s.status, s.mode, s.synced_at, s.attempted_at,
                          COUNT(c.chat_key) AS total_chats,
                          SUM(CASE WHEN c.completeness='full' THEN 1 ELSE 0 END) AS full_chats,
                          SUM(CASE WHEN c.completeness='summary' THEN 1 ELSE 0 END) AS summary_chats
                   FROM chat_syncs s
                   LEFT JOIN chats c ON c.owner_id=s.owner_id AND c.source=s.source
                   WHERE s.owner_id=?
                   GROUP BY s.source""",
                (owner_id,),
            ).fetchall()
        by_source = {r["source"]: dict(r) for r in rows}
        return {
            s: by_source.get(
                s,
                {
                    "source": s,
                    "status": "never",
                    "mode": "none",
                    "synced_at": None,
                    "attempted_at": None,
                    "total_chats": 0,
                    "full_chats": 0,
                    "summary_chats": 0,
                },
            )
            for s in VALID_SOURCES
        }

    @staticmethod
    def _delete_keys_in_conn(conn: Any, keys: list[str]) -> int:
        unique_keys = [k for k in dict.fromkeys(str(k or "").strip() for k in keys) if k]
        if not unique_keys:
            return 0
        deleted = 0
        chunk_size = 400
        for i in range(0, len(unique_keys), chunk_size):
            chunk = unique_keys[i : i + chunk_size]
            ph = ",".join("?" for _ in chunk)
            conn.execute(f"DELETE FROM chat_uploads WHERE chat_key IN ({ph})", chunk)
            cur = conn.execute(f"DELETE FROM chats WHERE chat_key IN ({ph})", chunk)
            deleted += cur.rowcount
            conn.execute(f"DELETE FROM chats_fts WHERE chat_key IN ({ph})", chunk)
            conn.execute(f"DELETE FROM messages_fts WHERE chat_key IN ({ph})", chunk)
        return deleted

    def delete_chat(self, chat_key: str) -> bool:
        with self.db.transaction() as conn:
            return self._delete_keys_in_conn(conn, [chat_key]) > 0

    def delete_chats(self, chat_keys: list[str]) -> dict[str, Any]:
        if not isinstance(chat_keys, list):
            raise ValueError("chat_keys must be a list.")
        clean = [str(k or "").strip() for k in chat_keys[:5000] if str(k or "").strip()]
        with self.db.transaction() as conn:
            deleted = self._delete_keys_in_conn(conn, clean)
        return {"deleted": deleted, "chat_keys": clean}

    def delete_folder(
        self,
        *,
        project: str = "",
        is_unassigned: bool = False,
        device: str = "",
        source: str = "",
        completeness: str = "",
        archived: str = "all",
    ) -> dict[str, Any]:
        clean_proj = (project or "").strip()
        unassigned = bool(is_unassigned) or not clean_proj
        criteria: list[str] = []
        params: list[Any] = []
        if unassigned:
            criteria.append("trim(project) = ''")
        else:
            criteria.append("trim(project) = ?")
            params.append(clean_proj)
        if device:
            criteria.append("device_label = ?")
            params.append(device)
        if source:
            criteria.append("source = ?")
            params.append(source)
        if completeness in ("index_only", "summary", "full"):
            criteria.append("completeness = ?")
            params.append(completeness)
        if archived == "active":
            criteria.append("archived = 0")
        elif archived == "archived":
            criteria.append("archived = 1")

        where = " WHERE " + " AND ".join(criteria)
        with self.db.transaction() as conn:
            keys = [r[0] for r in conn.execute("SELECT chat_key FROM chats" + where, params).fetchall()]
            deleted = self._delete_keys_in_conn(conn, keys)
        return {
            "deleted": deleted,
            "project": "未归类" if unassigned else clean_proj,
            "device": device,
            "chat_keys": keys,
        }

    def folder_tree(
        self,
        *,
        query: str = "",
        project_id: str = "",
        device: str = "",
        source: str = "",
        completeness: str = "",
        archived: str = "all",
        max_items: int = 2000,
    ) -> dict[str, Any]:
        """Codex-style view: top-level device list + project folders containing nested threads."""
        query = (query or "").strip()[:200]
        max_items = max(50, min(int(max_items), 5000))

        with self.db.connect() as conn:
            # Search hits, counts and display rows must refer to the same publication.
            conn.execute("BEGIN")
            conn.create_function("fold", 1, lambda s: (s or "").casefold())
            dev_rows = conn.execute(
                """SELECT device_label AS device,
                          COUNT(*) AS total,
                          SUM(CASE WHEN completeness='full' THEN 1 ELSE 0 END) AS full_count,
                          SUM(CASE WHEN completeness='summary' THEN 1 ELSE 0 END) AS summary_count,
                          SUM(CASE WHEN completeness='index_only' THEN 1 ELSE 0 END) AS index_count,
                          MAX(updated_at) AS latest_updated
                   FROM chats
                   WHERE device_label != ''
                   GROUP BY device_label
                   ORDER BY latest_updated DESC, device_label COLLATE NOCASE"""
            ).fetchall()
            devices = [
                {
                    "device": r["device"],
                    "total": r["total"] or 0,
                    "full": r["full_count"] or 0,
                    "summary": r["summary_count"] or 0,
                    "index_only": r["index_count"] or 0,
                    "latest_updated": r["latest_updated"],
                }
                for r in dev_rows
            ]

            # Scoped stats for currently selected device (ignoring completeness filter so pills show full distribution).
            stat_where = " WHERE device_label = ?" if device else ""
            stat_params = (device,) if device else ()
            st_row = conn.execute(
                """SELECT COUNT(*) AS all_count,
                          SUM(CASE WHEN completeness='full' THEN 1 ELSE 0 END) AS full_count,
                          SUM(CASE WHEN completeness='summary' THEN 1 ELSE 0 END) AS summary_count,
                          SUM(CASE WHEN completeness='index_only' THEN 1 ELSE 0 END) AS index_count
                   FROM chats"""
                + stat_where,
                stat_params,
            ).fetchone()

            criteria: list[str] = []
            params: list[Any] = []
            if device:
                criteria.append("c.device_label = ?")
                params.append(device)
            if source:
                criteria.append("c.source = ?")
                params.append(source)
            if completeness in ("index_only", "summary", "full"):
                criteria.append("c.completeness = ?")
                params.append(completeness)
            if archived == "active":
                criteria.append("c.archived = 0")
            elif archived == "archived":
                criteria.append("c.archived = 1")

            if project_id:
                criteria.append("w.project_id = ?")
                params.append(project_id)
            columns, selection, terms = _search(query)
            params = terms + params

            where = (" WHERE " + " AND ".join(criteria)) if criteria else ""
            project_ids = [r[0] for r in conn.execute("SELECT DISTINCT project_id FROM chat_workspaces ORDER BY project_id")]
            rows = conn.execute(
                "SELECT " + columns + selection + where + " ORDER BY c.updated_at DESC, c.chat_key LIMIT ?",
                (*params, max_items),
            ).fetchall()
            syncs = [
                dict(r)
                for r in conn.execute(
                    """SELECT s.owner_id, s.device_label, s.source, s.status, s.mode, s.synced_at, s.attempted_at,
                              COUNT(c.chat_key) AS total_chats,
                              SUM(CASE WHEN c.completeness='full' THEN 1 ELSE 0 END) AS full_chats,
                              SUM(CASE WHEN c.completeness='summary' THEN 1 ELSE 0 END) AS summary_chats
                       FROM chat_syncs s
                       LEFT JOIN chats c ON c.owner_id=s.owner_id AND c.source=s.source
                       GROUP BY s.owner_id, s.source
                       ORDER BY s.device_label, s.source"""
                )
            ]

        folder_map: dict[str, dict[str, Any]] = {}
        for r in rows:
            item = self._chat_tree_item(r)
            folder_name = item["project"].strip() or "未归类"
            bucket = folder_map.get(folder_name)
            if bucket is None:
                bucket = {
                    "name": folder_name,
                    "is_unassigned": not bool(item["project"].strip()),
                    "total": 0,
                    "full_count": 0,
                    "summary_count": 0,
                    "latest_updated": item["updated_at"],
                    "items": [],
                }
                folder_map[folder_name] = bucket
            bucket["total"] += 1
            if item["completeness"] == "full":
                bucket["full_count"] += 1
            elif item["completeness"] == "summary":
                bucket["summary_count"] += 1
            if item["updated_at"] > bucket["latest_updated"]:
                bucket["latest_updated"] = item["updated_at"]
            bucket["items"].append(item)

        # Put real named folders first sorted by latest activity, and "未归类" last unless searched.
        folders = sorted(
            folder_map.values(),
            key=lambda f: (1 if f["is_unassigned"] else 0, -f["latest_updated"], f["name"].casefold()),
        )

        return {
            "total": len(rows),
            "project_ids": project_ids,
            "selected_device": device,
            "devices": devices,
            "folders": folders,
            "syncs": syncs,
            "stats": {
                "all": st_row["all_count"] or 0,
                "full": st_row["full_count"] or 0,
                "summary": st_row["summary_count"] or 0,
                "index_only": st_row["index_count"] or 0,
            },
        }

    def move_folder(self, chat_key: str, project: str) -> dict[str, Any]:
        clean_proj = (project or "").strip().replace("\r", " ").replace("\n", " ")[:120]
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM chat_uploads WHERE chat_key=?", (chat_key,))
            cur = conn.execute("UPDATE chats SET project=?, snapshot_hash=NULL, snapshot_id=NULL WHERE chat_key=?", (clean_proj, chat_key))
            if cur.rowcount == 0:
                raise LookupError("Chat not found.")
            self._refresh_chat_fts(conn, chat_key)
            row = conn.execute("SELECT * FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
        return self._chat_row_to_dict(row)

    def set_archived(self, chat_key: str, archived: bool) -> dict[str, Any]:
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM chat_uploads WHERE chat_key=?", (chat_key,))
            cur = conn.execute(
                "UPDATE chats SET archived=?, snapshot_hash=NULL, snapshot_id=NULL WHERE chat_key=?",
                (int(bool(archived)), chat_key),
            )
            if cur.rowcount == 0:
                raise LookupError("Chat not found.")
            row = conn.execute("SELECT * FROM chats WHERE chat_key=?", (chat_key,)).fetchone()
        return self._chat_row_to_dict(row)

    @staticmethod
    def _chat_tree_item(row: Any) -> dict[str, Any]:
        return {
            "chat_key": row["chat_key"],
            "project_id": row["project_id"],
            "match_seq": row["match_seq"],
            "owner_id": row["owner_id"],
            "device": row["device_label"],
            "source": row["source"],
            "chat_id": row["chat_id"],
            "title": row["title"],
            "project": row["project"],
            "archived": bool(row["archived"]),
            "completeness": row["completeness"],
            "snapshot_verified": bool(row["snapshot_hash"]),
            "snapshot_revision": row["snapshot_hash"],
            "message_count": row["message_count"],
            "total_chars": row["total_chars"],
            "updated_at": row["updated_at"],
            "synced_at": row["synced_at"],
        }

    @staticmethod
    def _chat_row_to_dict(row: Any) -> dict[str, Any]:
        try:
            tags = json.loads(row["tags_json"] or "[]")
        except ValueError:
            tags = []
        return {
            "chat_key": row["chat_key"],
            "owner_id": row["owner_id"],
            "device": row["device_label"],
            "source": row["source"],
            "chat_id": row["chat_id"],
            "title": row["title"],
            "project": row["project"],
            "tags": tags,
            "archived": bool(row["archived"]),
            "completeness": row["completeness"],
            "snapshot_verified": bool(row["snapshot_hash"]),
            "snapshot_revision": row["snapshot_hash"],
            "summary": row["summary_text"],
            "handoff_notes": row["handoff_notes"],
            "message_count": row["message_count"],
            "total_chars": row["total_chars"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "synced_at": row["synced_at"],
        }
