#!/usr/bin/env python3
"""Interactive & CLI Dual-Mode Chat Sync Tool for EVA Hub.

Supports:
  - Interactive conversation picker (`--pick`): scans local Antigravity, Codex
    (`.jsonl` & `.jsonl.zst`), and Claude Code sessions, displays a numbered list,
    and pushes selected chats in one command.
  - Listing discovered chats (`--list`)
  - Single-file upload (`--file <path>`)
  - Load the external profile created by eva_enroll.py.
"""
from __future__ import annotations

import argparse
import hashlib
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import closing
import json
import ntpath
import os
import posixpath
import re
import sqlite3
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


if __package__:
    from .eva_enroll import credentials, device_file, post_json
else:
    from eva_enroll import credentials, device_file, post_json


UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
CODEX_BRANCH_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9a-fA-F]{8}-")
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.S)
STRIP_META_RE = re.compile(r"<(ADDITIONAL_METADATA|CONTEXT_SUMMARY)>.*?</\1>", re.S)
SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_.:-]")
CODEX_BOILERPLATE = (
    "<environment_context>",
    "<permissions instructions>",
    "<instructions>",
    "<app-context>",
    "<user_instructions>",
    "<turn_aborted>",
    "<collaboration_mode>",
    "<codex_apps",
    "<system-reminder>",
    "<skill>",
    "# agents.md",
    "here is a list of plugins that are available",
)


def _read_text_maybe_zst(path: Path, *, strict: bool = False) -> str:
    errors = "strict" if strict else "replace"
    if path.suffix.lower() != ".zst":
        return path.read_text(encoding="utf-8", errors=errors)
    # 1. Python 3.14+ stdlib compression.zstd
    try:
        from compression import zstd as std_zstd  # type: ignore

        return std_zstd.decompress(path.read_bytes()).decode("utf-8", errors=errors)
    except Exception:
        pass
    # 2. zstandard package
    try:
        import zstandard  # type: ignore

        dctx = zstandard.ZstdDecompressor()
        with path.open("rb") as fh, dctx.stream_reader(fh) as reader:
            return reader.read().decode("utf-8", errors=errors)
    except Exception:
        pass
    # 3. zstd CLI fallback
    res = subprocess.run(["zstd", "-dc", "--", str(path)], capture_output=True, check=True)
    return res.stdout.decode("utf-8", errors=errors)


def _parse_ts(val: Any, fallback: int = 0) -> int:
    if isinstance(val, (int, float)):
        n = int(val)
        if n > 10**11:
            n //= 1000
        return n if n >= 946684800 else fallback
    if isinstance(val, str) and val.strip():
        try:
            dt = datetime.fromisoformat(val.strip().replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp())
        except Exception:
            pass
    return fallback


def _sanitize_chat_id(raw: str) -> str:
    s = SAFE_ID_RE.sub("_", (raw or "").strip())
    if not s or not s[0].isalnum():
        s = "c_" + s
    return s[-120:]


def _first_line(text: str, fallback: str) -> str:
    for line in (text or "").splitlines():
        s = line.strip()
        if not s or (s.startswith("<") and s.endswith(">")):
            continue
        return (s[:100] + "…") if len(s) > 100 else s
    return fallback


def _clean_antigravity_user(raw: str) -> str:
    m = USER_REQ_RE.search(raw or "")
    if m:
        return m.group(1).strip()
    return STRIP_META_RE.sub("", raw or "").strip()


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                if item.get("type") in ("tool_use", "tool_result", "thinking"):
                    continue
                txt = item.get("text") or item.get("content") or item.get("output")
                if isinstance(txt, str):
                    parts.append(txt)
        return "\n".join(parts)
    if isinstance(content, dict):
        for k in ("text", "content", "message"):
            if isinstance(content.get(k), str):
                return content[k]
    return ""


CODEX_UNGROUPED = "未分组"


def _codex_settings(root: Path) -> dict[str, Any]:
    """Use one desktop snapshot. The JSON export can predate SQLite by months."""
    keys = ("local-projects", "thread-project-assignments", "projectless-thread-ids",
            "app-server-project-id-by-legacy-project-id-by-host")
    path = root / ".codex-global-state.sqlite"
    if path.exists():
        try:
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
                rows = db.execute(
                    "SELECT key,value FROM settings WHERE scope='global' AND key IN (?,?,?,?)", keys
                ).fetchall()
            return {k: json.loads(v) for k, v in rows}
        except (OSError, sqlite3.Error, ValueError, TypeError):
            return {}  # Never substitute stale JSON while a live SQLite store is busy.
    legacy_path = root / ".codex-global-state.json"
    try:
        if legacy_path.stat().st_size > 8 * 1024 * 1024:
            return {}
        legacy = json.loads(legacy_path.read_text(encoding="utf-8-sig"))
        return {k: legacy[k] for k in keys if k in legacy} if isinstance(legacy, dict) else {}
    except (OSError, ValueError):
        return {}


def _codex_path(raw: str) -> str:
    """Compare exact roots, including Windows paths read from a copied snapshot."""
    path = str(raw or "").strip()
    if not path:
        return ""
    if ntpath.splitdrive(path)[0] or path.startswith(("//", "\\\\")):
        path = path.replace("/", "\\")
        if path[:8].lower() == "\\\\?\\unc\\":
            path = "\\\\" + path[8:]
        return ntpath.normcase(ntpath.normpath(path.removeprefix("\\\\?\\"))).rstrip("\\")
    return posixpath.normpath(path)


class _CodexGroups:
    def __init__(self, root: Path):
        settings = _codex_settings(root)
        projects = settings.get("local-projects")
        assignments = settings.get("thread-project-assignments")
        ungrouped = settings.get("projectless-thread-ids")
        self.assignments = assignments if isinstance(assignments, dict) else {}
        self.ungrouped = {t for t in ungrouped if isinstance(t, str)} if isinstance(ungrouped, list) else set()
        self.names: dict[str, str] = {}
        self.roots: dict[str, set[str]] = {}
        self.primary: dict[str, set[str]] = {}
        for pid, obj in (projects.items() if isinstance(projects, dict) else ()):
            if not isinstance(obj, dict) or not str(obj.get("name") or "").strip():
                continue
            self.names[pid] = str(obj["name"]).strip()
            paths = obj.get("rootPaths")
            if isinstance(paths, list):
                for i, raw in enumerate(paths):
                    path = _codex_path(raw)
                    if path:
                        self.roots.setdefault(path, set()).add(pid)
                        if i == 0:
                            self.primary.setdefault(path, set()).add(pid)
        self.state_names: dict[str, str] = {}
        self.cwd: dict[str, str] = {}
        by_host = settings.get("app-server-project-id-by-legacy-project-id-by-host")
        local = by_host.get("local:" + str(root)) if isinstance(by_host, dict) else None
        mapped: dict[str, set[str]] = {}
        if isinstance(local, dict):
            for pid, native in local.items():
                if pid in self.names and isinstance(native, str) and native:
                    mapped.setdefault(native, set()).add(pid)
        try:
            uri = (root / "state_5.sqlite").resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db:
                if any(row[1] == "cwd" for row in db.execute("PRAGMA table_info(threads)")):
                    self.cwd = dict(db.execute("SELECT id,cwd FROM threads"))
                for tid, native, name in db.execute(
                    "SELECT t.id,p.id,p.name FROM threads t JOIN projects p ON t.project_id=p.id"
                ):
                    name = str(name or "").strip()
                    options = mapped.get(native, set())
                    if len(options) == 1:
                        self.state_names[tid] = self.names[next(iter(options))]
                    elif name and (not isinstance(projects, dict) or name in self.names.values()):
                        self.state_names[tid] = name
        except sqlite3.Error:
            pass  # Older builds do not have threads.project_id or projects.

    def resolve(self, tid: str, cwd: str = "") -> str:
        if tid in self.ungrouped:
            return CODEX_UNGROUPED
        selection = self.assignments.get(tid)
        if isinstance(selection, dict) and selection.get("projectKind", "local") == "local":
            name = self.names.get(str(selection.get("projectId") or ""))
            if name:
                return name
        if tid in self.state_names:
            return self.state_names[tid]
        path = _codex_path(self.cwd.get(tid) or cwd)
        options = self.primary.get(path) or self.roots.get(path, set())
        return self.names[next(iter(options))] if len(options) == 1 else CODEX_UNGROUPED


def _file_id(path: Path) -> str:
    ids = UUID_RE.findall(path.name)
    return ids[-1] if ids else ""


def _codex_title(cid: str, *values: Any) -> str:
    for raw in values:
        value = str(raw or "").strip()
        if value and not value.lower().startswith(CODEX_BOILERPLATE):
            title = _first_line(value, "")
            if title:
                return title
    return f"Codex 对话 · {cid[:8]}"


def _codex_thread_rows(db: sqlite3.Connection) -> list[tuple] | None:
    """Keep the native sidebar authoritative even when its filtered result is empty."""
    columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
    if "id" not in columns:
        return None
    # Only select fixed, known fields. Older Codex versions lack one or more optional columns.
    fields = ("id", "rollout_path", "title", "name", "cwd", "archived", "updated_at", "preview")
    projection = ",".join(key if key in columns else "NULL" for key in fields)
    predicates = ["id IS NOT NULL"]
    if "thread_source" in columns:
        predicates.append("COALESCE(thread_source,'') IN ('','user','agent_created_thread')")
    if "source" in columns:
        predicates.append("COALESCE(source,'') IN ('','vscode','cli','appServer','app_server')")
    if "ephemeral" in columns:
        predicates.append("COALESCE(ephemeral,0) = 0")
    if "attached_thread_parent_id" in columns:
        predicates.append("COALESCE(attached_thread_parent_id,'') = ''")
    if any(row[1] == "child_thread_id" for row in db.execute("PRAGMA table_info(thread_spawn_edges)")):
        predicates.append("id NOT IN (SELECT child_thread_id FROM thread_spawn_edges WHERE child_thread_id IS NOT NULL)")
    return db.execute("SELECT " + projection + " FROM threads WHERE " + " AND ".join(predicates)).fetchall()


def _codex_fallback(path: Path, index_title: str) -> tuple[str, str] | None:
    """Inspect only the start of a plain rollout when the desktop has no thread database."""
    cwd = ""
    if path.suffix.lower() == ".jsonl":
        try:
            with path.open(encoding="utf-8-sig", errors="replace") as file:
                for _ in range(40):
                    line = file.readline(512 * 1024)
                    if not line:
                        break
                    try:
                        item = json.loads(line)
                    except ValueError:
                        continue
                    payload = item.get("payload") if isinstance(item, dict) else None
                    if not isinstance(payload, dict):
                        continue
                    if item.get("type") == "session_meta":
                        if payload.get("source") not in (None, "", "cli", "vscode", "appServer", "app_server"):
                            return None
                        cwd = str(payload.get("cwd") or "")
                        if index_title:
                            break
                    elif (item.get("type") == "response_item" and payload.get("type") == "message"
                          and payload.get("role") == "user" and not index_title):
                        text = _extract_text(payload.get("content")).strip()
                        if text and not text.lower().startswith(CODEX_BOILERPLATE):
                            index_title = text
                            break
        except OSError:
            return None
    return index_title, cwd


def parse_generic_jsonl(
    path: Path, source: str = "", *, codex_id: str = "", codex_group: str = "", strict: bool = False
) -> tuple[str, list[dict[str, Any]], int, str]:
    """Parse Antigravity / Codex (.jsonl & .jsonl.zst) / Claude JSONL into intact messages."""
    messages: list[dict[str, Any]] = []
    title = ""
    project = ""
    session_id = session_cwd = ""
    mtime = int(path.stat().st_mtime)
    seq = 0
    raw_text = _read_text_maybe_zst(path, strict=strict).lstrip("\ufeff")

    for number, raw_line in enumerate(raw_text.split("\n"), 1):
        if not raw_line.strip():
            continue
        try:
            obj = json.loads(raw_line)
            if not isinstance(obj, dict):
                raise ValueError()
        except ValueError:
            if strict:
                raise ValueError(f"第 {number} 行记录不完整，已保留云端原记录。") from None
            continue

        role = ""
        text = ""
        ts = 0
        tp = str(obj.get("type") or "")

        # Antigravity transcript_full.jsonl / transcript.jsonl
        if tp == "USER_INPUT" and isinstance(obj.get("content"), str):
            role = "user"
            text = _clean_antigravity_user(obj["content"])
            ts = _parse_ts(obj.get("created_at"))
        elif tp == "PLANNER_RESPONSE" and isinstance(obj.get("content"), str):
            role = "assistant"
            text = obj["content"].strip()
            ts = _parse_ts(obj.get("created_at"))
        # Codex session_meta & response_item
        elif tp == "session_meta" and isinstance(obj.get("payload"), dict):
            session_id = session_id or str(obj["payload"].get("id") or "")
            session_cwd = session_cwd or str(obj["payload"].get("cwd") or "")
            if source and source != "codex" and session_cwd and not project:
                project = Path(session_cwd.rstrip("\\/")).name
            continue
        elif tp == "response_item" and isinstance(obj.get("payload"), dict):
            p = obj["payload"]
            if p.get("type") == "message" and str(p.get("role") or "").lower() in ("user", "assistant"):
                r = str(p["role"]).lower()
                t_val = _extract_text(p.get("content")).strip()
                if r == "user" and t_val.lower().startswith(CODEX_BOILERPLATE):
                    continue
                role, text = r, t_val
                ts = _parse_ts(obj.get("timestamp"))
        # Claude Code JSONL
        elif tp in ("user", "assistant") and isinstance(obj.get("message"), dict):
            if not project and isinstance(obj.get("cwd"), str):
                project = Path(obj["cwd"].rstrip("\\/")).name
            role = tp
            text = _extract_text(obj["message"].get("content")).strip()
            ts = _parse_ts(obj.get("timestamp"))
        # Generic {role, content}
        elif isinstance(obj.get("role"), str):
            r = obj["role"].lower()
            if r in ("user", "assistant", "model"):
                role = "assistant" if r == "model" else r
                text = _extract_text(obj.get("content")).strip()
                ts = _parse_ts(obj.get("created_at") or obj.get("timestamp"))

        text = text.strip()
        if not role or not text:
            continue
        if not strict and len(text) > 180_000:
            text = text[:180_000] + "\n\n[...内容超长已截断...]"
        seq += 1
        if not title and role == "user":
            title = _first_line(text, "")
        msg: dict[str, Any] = {"seq": seq, "role": role, "content": text}
        if ts >= 946684800:
            msg["created_at"] = ts
            mtime = max(mtime, ts)
        messages.append(msg)

    if not title:
        title = path.stem
    if source == "codex" or (not source and (session_id or session_cwd)):
        root = next((p for p in path.parents if p.name == ".codex"), Path.home() / ".codex")
        project = codex_group
        if not project or (project == CODEX_UNGROUPED and path.suffix == ".zst" and session_cwd):
            project = _CodexGroups(root).resolve(codex_id or _file_id(path) or session_id, session_cwd)
    return title, messages, mtime, project


def _codex_catalog(codex: Path) -> list[dict[str, Any]]:
    """The sidebar can explicitly select a parent_checkpoint rollout."""
    items: list[dict[str, Any]] = []
    if codex.is_dir():
        groups = _CodexGroups(codex)
        idx_map: dict[str, tuple[str, int]] = {}
        idx_file = codex / "session_index.jsonl"
        try:
            index_lines = idx_file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
        except OSError:
            index_lines = []
        for line in index_lines:
            if not line.lstrip().startswith("{"):
                continue
            try:
                o = json.loads(line)
                if isinstance(o, dict) and o.get("id"):
                    idx_map[str(o["id"])] = (str(o.get("thread_name") or ""), _parse_ts(o.get("updated_at")))
            except ValueError:
                continue
        rollout_by_id: dict[str, tuple[Path, bool]] = {}
        for sub, archived in (("sessions", False), ("archived_sessions", True)):
            root = codex / sub
            if not root.is_dir():
                continue
            for p in root.rglob("*.jsonl*"):
                if not p.is_file():
                    continue
                if not (p.name.endswith(".jsonl") or p.name.endswith(".jsonl.zst")):
                    continue
                if CODEX_BRANCH_RE.search(p.name):
                    continue
                uuids = UUID_RE.findall(p.name)
                if not uuids:
                    continue
                cid = uuids[-1]
                prev = rollout_by_id.get(cid)
                if not prev or (prev[1] and not archived):
                    rollout_by_id[cid] = (p, archived)

        used_state_db = False
        state_db = codex / "state_5.sqlite"
        if state_db.exists():
            try:
                with closing(sqlite3.connect(state_db.resolve().as_uri() + "?mode=ro", uri=True, timeout=2.0)) as conn:
                    rows = _codex_thread_rows(conn)
                if rows is not None:
                    used_state_db = True
                    for cid, rpath, t_val, n_val, cwd, arch, upd, preview in rows:
                        cid = str(cid or "").strip()
                        if not cid:
                            continue
                        rp_str = str(rpath or "").strip()
                        if rp_str[:8].lower() == "\\\\?\\unc\\":
                            rp_str = "\\\\" + rp_str[8:]
                        elif rp_str.startswith("\\\\?\\"):
                            rp_str = rp_str[4:]
                        p = Path(rp_str) if rp_str else None
                        if not p or not p.is_file():
                            if rp_str and Path(rp_str + ".zst").is_file():
                                p = Path(rp_str + ".zst")
                            elif cid in rollout_by_id:
                                p = rollout_by_id[cid][0]
                            else:
                                continue
                        # Indexed top-level threads can point to a parent_checkpoint rollout.
                        try:
                            info = p.stat()
                        except OSError:
                            continue  # A concurrent archive/compression must not truncate the scan.
                        if info.st_size == 0:
                            continue
                        idx_t, idx_ts = idx_map.get(cid, ("", 0))
                        items.append({
                            "source": "codex",
                            "chat_id": _sanitize_chat_id(cid),
                            "title": _codex_title(cid, n_val, idx_t, preview, t_val),
                            "project": groups.resolve(cid, cwd),
                            "path": p,
                            "updated_at": max(_parse_ts(upd), int(info.st_mtime), idx_ts),
                            "archived": str(arch) == "1" if arch is not None else "archived_sessions" in p.parts,
                        })
            except Exception:
                pass

        if not used_state_db:
            for cid, (p, archived) in rollout_by_id.items():
                if idx_map and cid not in idx_map:
                    continue
                try:
                    info = p.stat()
                except OSError:
                    continue
                if info.st_size == 0:
                    continue
                title, idx_ts = idx_map.get(cid, ("", 0))
                meta = _codex_fallback(p, title)
                if meta is None:
                    continue
                title, cwd = meta
                items.append({
                    "source": "codex",
                    "chat_id": _sanitize_chat_id(cid),
                    "title": _codex_title(cid, title),
                    "project": groups.resolve(cid, cwd),
                    "path": p,
                    "updated_at": max(int(info.st_mtime), idx_ts),
                    "archived": archived,
                })

    return items


def _single_codex_entry(path: Path) -> dict:
    """Use the same identity and archive state for file uploads and picker uploads."""
    root = next((p for p in path.parents if p.name == ".codex"), None)
    if root is None and os.environ.get("CODEX_HOME"):
        candidate = Path(os.environ["CODEX_HOME"]).resolve()
        if candidate in path.parents:
            root = candidate
    if root is None:
        return {}
    matches = [entry for entry in _codex_catalog(root) if entry["path"].resolve() == path]
    if len(matches) == 1:
        return matches[0]
    if (root / "state_5.sqlite").exists() and path.relative_to(root).parts[0] in ("sessions", "archived_sessions"):
        raise ValueError("无法唯一确认这份文件对应的 Codex 主对话，请从本机对话列表选择。")
    return {}


def scan_local_chats(home: Path | None = None) -> list[dict[str, Any]]:
    """Fast scan of local Antigravity, Codex, and Claude Code chats."""
    base = home or Path.home()
    items: list[dict[str, Any]] = []

    # 1. Antigravity (use native conversation_summaries.db for real sidebar titles & filtering subagents)
    agy_root = base / ".gemini" / "antigravity"
    brain = agy_root / "brain"
    agy_meta: dict[str, tuple[str, bool, int]] = {}
    agy_db = agy_root / "conversation_summaries.db"
    if agy_db.exists():
        try:
            with sqlite3.connect(f"file:{agy_db}?mode=ro", uri=True, timeout=2.0) as conn:
                for cid, t_val, depth, parent_id, mod in conn.execute(
                    "SELECT conversation_id, title, nesting_depth, parent_conversation_id, last_modified_time FROM conversation_summaries"
                ):
                    agy_meta[str(cid)] = (str(t_val or "").strip(), bool(depth) or bool(parent_id), _parse_ts(mod))
        except Exception:
            pass
    if brain.is_dir():
        for d in brain.iterdir():
            if not d.is_dir() or not UUID_RE.search(d.name):
                continue
            meta = agy_meta.get(d.name)
            if meta and meta[1]:
                continue
            full_log = d / ".system_generated" / "logs" / "transcript_full.jsonl"
            compact_log = d / ".system_generated" / "logs" / "transcript.jsonl"
            p = full_log if full_log.exists() else (compact_log if compact_log.exists() else None)
            if not p or p.stat().st_size == 0:
                continue
            title = meta[0] if meta and meta[0] else ""
            if not title:
                try:
                    with p.open("r", encoding="utf-8", errors="replace") as fh:
                        for idx, line in enumerate(fh):
                            if idx >= 25:
                                break
                            if not line.lstrip().startswith("{"):
                                continue
                            obj = json.loads(line)
                            if obj.get("type") == "USER_INPUT" and isinstance(obj.get("content"), str):
                                title = _first_line(_clean_antigravity_user(obj["content"]), "")
                                if title:
                                    break
                except Exception:
                    pass
            items.append({
                "source": "antigravity",
                "chat_id": _sanitize_chat_id(d.name),
                "title": title or f"Antigravity 对话 · {d.name[:8]}",
                "project": "",
                "path": p,
                "updated_at": max(int(p.stat().st_mtime), meta[2] if meta else 0),
                "archived": False,
            })

    # 2. Codex (the sidebar can explicitly select a parent_checkpoint rollout).
    codex = Path(os.environ["CODEX_HOME"]) if home is None and os.environ.get("CODEX_HOME") else base / ".codex"
    items.extend(_codex_catalog(codex))

    # 3. Claude Code
    claude = base / ".claude" / "projects"
    if claude.is_dir():
        for p in claude.rglob("*.jsonl"):
            if not p.is_file() or p.stat().st_size == 0 or p.name.startswith("agent-"):
                continue
            title = ""
            project = ""
            cid = _sanitize_chat_id(p.stem)
            try:
                with p.open("r", encoding="utf-8", errors="replace") as fh:
                    for idx, line in enumerate(fh):
                        if idx >= 40:
                            break
                        if not line.lstrip().startswith("{"):
                            continue
                        obj = json.loads(line)
                        if not project and isinstance(obj.get("cwd"), str):
                            project = Path(obj["cwd"].rstrip("\\/")).name
                        if obj.get("sessionId"):
                            cid = _sanitize_chat_id(str(obj["sessionId"]))
                        if obj.get("type") == "user" and isinstance(obj.get("message"), dict):
                            title = _first_line(_extract_text(obj["message"].get("content")), "")
                            if title:
                                break
            except Exception:
                pass
            items.append({
                "source": "claude",
                "chat_id": cid,
                "title": title or f"Claude 对话 · {cid[:8]}",
                "project": project,
                "path": p,
                "updated_at": int(p.stat().st_mtime),
                "archived": False,
            })

    items.sort(key=lambda x: x["updated_at"], reverse=True)
    return items


def auto_summary(messages: list[dict[str, Any]]) -> str:
    if not messages:
        return ""
    first_user = next((m["content"] for m in messages if m["role"] == "user"), "")
    last_assistant = next((m["content"] for m in reversed(messages) if m["role"] == "assistant"), "")
    parts = [f"共 {len(messages)} 条消息。"]
    if first_user:
        parts.append("【首轮需求】\n" + first_user[:600] + ("…" if len(first_user) > 600 else ""))
    if last_assistant:
        parts.append("【最新答复摘要】\n" + last_assistant[:1000] + ("…" if len(last_assistant) > 1000 else ""))
    return "\n\n".join(parts)


def _snapshot_digest(messages: list[dict[str, Any]]) -> str:
    digest = hashlib.sha256()
    for seq, message in enumerate(messages, 1):
        if message.get("seq") != seq:
            raise ValueError("Message sequence must be contiguous from 1.")
        for field in ("seq", "role", "author", "created_at", "content"):
            value = message.get(field)
            data = b"" if value is None else str(value).encode("utf-8")
            if field == "content" and len(data) > 512 * 1024:
                raise ValueError("单条消息超过 512 KiB，已保留云端原记录。")
            digest.update(str(len(data)).encode("ascii") + b":")
            digest.update(data)
    return digest.hexdigest()


def _upload_snapshot(url: str, token: str, metadata: dict, messages: list[dict[str, Any]]) -> None:
    count = len(messages)
    if not count:
        raise ValueError("未读取到有效消息，已保留云端原记录。")
    identity = {"source": metadata["source"], "chat_id": metadata["chat_id"]}
    body = {**metadata, "action": "begin", "total_messages": count, "sha256": _snapshot_digest(messages)}
    upload_id = None
    sent_through = 0
    while True:
        code, res = post_json(url, body, token=token, agent=f"eva-sync-{identity['source']}")
        if code != 200 or not isinstance(res, dict) or res.get("ok") is not True:
            if code == 404:
                raise RuntimeError("EVA Hub 尚未支持断点续传，请先更新服务端。")
            raise RuntimeError(f"Snapshot upload failed ({code}). Rerun to resume.")
        next_seq = res.get("next_seq")
        if (type(next_seq) is not int or not 1 <= next_seq <= count + 1
                or (sent_through and next_seq != sent_through + 1)):
            raise RuntimeError("Invalid upload progress.")
        if res.get("complete") is True and next_seq == count + 1 and res.get("stored_messages") == count:
            return
        current = res.get("upload_id")
        if (res.get("complete") is not False or next_seq > count or not isinstance(current, str)
                or not current or (upload_id is not None and current != upload_id)):
            raise RuntimeError("Invalid snapshot acknowledgement.")
        upload_id = current
        batch: list[dict] = []
        body = {**identity, "action": "batch", "upload_id": upload_id, "messages": batch}
        size = len(json.dumps(body, ensure_ascii=False).encode("utf-8"))
        for message in messages[next_seq - 1:next_seq - 1 + 80]:
            size += len(json.dumps(message, ensure_ascii=False).encode("utf-8")) + 2
            if size > 4 * 1024 * 1024:
                if not batch:
                    raise ValueError("Message exceeds upload size limit.")
                break
            batch.append(message)
        sent_through = next_seq + len(batch) - 1


def push_chat(
    *,
    hub: str,
    token: str,
    source: str,
    chat_id: str,
    title: str,
    project: str,
    messages: list[dict[str, Any]],
    updated_at: int,
    mode: str,
    summary: str = "",
    archived: bool = False,
) -> None:
    url = hub.rstrip("/") + "/api/chats/push"
    eff_summary = summary or auto_summary(messages)
    if mode == "summary":
        code, res = post_json(
            url,
            {
                "mode": "summary",
                "source": source,
                "chat_id": chat_id,
                "title": title,
                "project": project,
                "summary": eff_summary,
                "updated_at": updated_at,
                "archived": archived,
                "message_count": len(messages),
            },
            token=token,
            agent=f"eva-sync-{source}",
        )
        if code != 200:
            raise RuntimeError(f"Sync summary failed ({code}).")
        print(f"[summary] {source} OK ({len(messages)} msgs indexed)")
        return

    _upload_snapshot(hub.rstrip("/") + "/api/chats/snapshot", token, {
        "source": source, "chat_id": chat_id, "title": title, "project": project,
        "summary": eff_summary, "updated_at": updated_at, "archived": archived,
        "created_at": next((m["created_at"] for m in messages if m.get("created_at")), updated_at),
    }, messages)
    print(f"[full] {source} OK ({len(messages)} intact messages synced)")


def _parse_pick_selection(expr: str, max_n: int) -> list[int]:
    s = expr.strip().lower()
    if s in ("all", "*"):
        return list(range(max_n))
    chosen: list[int] = []
    for part in re.split(r"[\s,，]+", s):
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            if a.isdigit() and b.isdigit():
                for i in range(int(a), int(b) + 1):
                    if 1 <= i <= max_n and (i - 1) not in chosen:
                        chosen.append(i - 1)
        elif part.isdigit():
            i = int(part)
            if 1 <= i <= max_n and (i - 1) not in chosen:
                chosen.append(i - 1)
    return chosen


def main() -> None:
    parser = argparse.ArgumentParser(description="Interactive & CLI chat sync for EVA Hub (summary or full mode).")
    parser.add_argument("--hub", default=os.environ.get("EVA_HUB_URL", ""))
    parser.add_argument("--token-file", type=Path, default=device_file())
    parser.add_argument("--mode", choices=("summary", "full"), default="full")
    parser.add_argument("--source", choices=("", "codex", "claude", "antigravity", "dsh", "other"), default="")
    parser.add_argument("--archived", choices=("all", "active", "archived"), default="all", help="Filter by archive status")
    parser.add_argument("--project", default="", help="Override project/folder name")
    parser.add_argument("--file", default="", help="Upload a specific JSONL/JSONL.ZST transcript file")
    parser.add_argument("--chat-id", default="", help="Override chat_id")
    parser.add_argument("--title", default="", help="Override chat title")
    parser.add_argument("--list", action="store_true", help="List locally discovered conversations")
    parser.add_argument("--pick", action="store_true", help="Interactive picker: choose chats by number and sync")
    parser.add_argument("--limit", type=int, default=30, help="Max items shown in --list / --pick")
    parser.add_argument("--workers", type=int, default=0, help="Concurrent upload workers (0 = auto by CPU cores)")
    args = parser.parse_args()

    if args.list or args.pick or not args.file:
        chats = scan_local_chats()
        if args.source:
            chats = [c for c in chats if c["source"] == args.source]
        if args.archived == "active":
            chats = [c for c in chats if not c["archived"]]
        elif args.archived == "archived":
            chats = [c for c in chats if c["archived"]]
        shown = chats[: max(1, args.limit)]
        for i, c in enumerate(shown, 1):
            ts = time.strftime("%Y-%m-%d %H:%M", time.localtime(c["updated_at"]))
            tag = f"{c['source']}{'(归档)' if c['archived'] else ''}"
            group = f"{c['project']} | " if c["source"] == "codex" else ""
            print(f"{i:2d}. [{tag:13s}] {ts} | {group}{c['title']}")
        if args.list or not shown:
            if not shown:
                print("未发现本地对话记录。")
            return
        token, hub = credentials(args.token_file, args.hub)
        sel = input("\n请输入要同步的序号（如 1,3,5 或 1-5 或 all，直接回车取消）: ").strip()
        idxs = _parse_pick_selection(sel, len(shown))
        if not idxs:
            print("已取消同步。")
            return
        workers = args.workers if args.workers > 0 else max(2, min(os.cpu_count() or 4, 12))
        workers = min(workers, len(idxs))
        print(f"启用 {workers} 路并发上传 {len(idxs)} 条对话...")

        def _sync_one(idx: int) -> None:
            c = shown[idx]
            parsed_title, messages, mtime, parsed_proj = parse_generic_jsonl(
                c["path"], c["source"], codex_id=c["chat_id"], codex_group=c["project"], strict=args.mode == "full"
            )
            push_chat(
                hub=hub,
                token=token,
                source=c["source"],
                chat_id=c["chat_id"],
                title=c["title"] if not c["title"].startswith(("Antigravity 对话", "Claude 对话")) else parsed_title,
                project=args.project or parsed_proj or c["project"],
                messages=messages,
                updated_at=max(mtime, c["updated_at"]),
                mode=args.mode,
                archived=c["archived"],
            )

        with ThreadPoolExecutor(max_workers=workers) as pool:
            futs = [pool.submit(_sync_one, i) for i in idxs]
            for fut in as_completed(futs):
                fut.result()
        return

    token, hub = credentials(args.token_file, args.hub)

    path = Path(args.file).expanduser().resolve()
    codex_file = ".codex" in path.parts or (path.name.startswith("rollout-") and _file_id(path))
    src = args.source or ("codex" if codex_file else "antigravity")
    entry = _single_codex_entry(path) if src == "codex" else {}
    chat_id = args.chat_id or entry.get("chat_id") or (_file_id(path) if src == "codex" else "")
    title, messages, mtime, parsed_proj = parse_generic_jsonl(
        path, src, codex_id=chat_id, codex_group=entry.get("project", ""), strict=args.mode == "full",
    )
    if not chat_id:
        chat_id = path.parents[2].name if path.name.startswith("transcript") and len(path.parents) >= 3 else path.stem
    push_chat(
        hub=hub,
        token=token,
        source=src,
        chat_id=_sanitize_chat_id(chat_id),
        title=args.title or entry.get("title") or title,
        project=args.project or parsed_proj,
        messages=messages,
        updated_at=max(mtime, entry.get("updated_at", 0)),
        archived=entry.get("archived", False),
        mode=args.mode,
    )


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error) as exc:
        raise SystemExit(f"Sync failed ({type(exc).__name__}). Check the profile, TLS and source file.") from None
