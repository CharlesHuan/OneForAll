"""Read-only cross-device handoff. No persistent copy of a user's history."""
from __future__ import annotations

import json
from pathlib import PurePosixPath, PureWindowsPath
import re
from typing import Any

from .chats import CHAT_ID_RE, VALID_SOURCES, ChatStore, now_ts
from .memory_bridge import MemoryBridge


# Match the Windows preview policy. These checks are deliberately conservative,
# not a substitute for excluding secrets before uploading a transcript.
_SENSITIVE = re.compile(
    r"-----BEGIN [^\r\n]{0,48}PRIVATE KEY-----|(?:password|passwd|api[_ -]?key|"
    r"(?:access|refresh)[_ -]?token|token|secret|cookie|authorization|密码|口令|密钥|令牌)"
    r"""["']?\s*[:=：]\s*\S|(?:\bBearer\s+|\b(?:sk-|gh[pousr]_))[a-z0-9_.-]{8,}""",
    re.I,
)


def _text(value: Any, size: int) -> str:
    if not isinstance(value, str):
        return ""
    value = value.strip()
    if _SENSITIVE.search(value):
        return "（疑似含敏感信息，已省略）"
    return value if len(value) <= size else value[:size - 1] + "…"


def _results(reply: dict[str, Any]) -> list:
    """Accept the two structured MCP conventions and JSON encoded as text."""
    if reply.get("isError"):
        raise ValueError("Memory call failed")
    result = reply.get("structuredContent")
    if not isinstance(result, dict) or not ("results" in result or "result" in result):
        raw = next((item.get("text") for item in reply.get("content", [])
                    if isinstance(item, dict) and item.get("type") == "text"), "")
        result = json.loads(raw)
    if isinstance(result, dict):
        result = result.get("result", result)
    rows = result.get("results") if isinstance(result, dict) else result
    if not isinstance(rows, list):
        raise ValueError("Invalid memory response")
    return [row for row in rows if isinstance(row, dict)]


def _note(row: dict[str, Any]) -> dict[str, str]:
    ref = _text(row.get("permalink") or row.get("file_path"), 260)
    return {
        "title": _text(row.get("title"), 120),
        "identifier": ref,
        "excerpt": _text(row.get("matched_chunk") or row.get("content") or row.get("snippet"), 520),
    }


def _excerpt(reply: dict[str, Any]) -> str:
    if reply.get("isError"):
        return ""
    result = reply.get("structuredContent")
    if isinstance(result, dict):
        value = result.get("result", result)
        if isinstance(value, dict):
            value = value.get("content") or value.get("text")
        if isinstance(value, str):
            return _text(value, 420)
    return next((_text(item.get("text"), 420) for item in reply.get("content", [])
                 if isinstance(item, dict) and item.get("type") == "text"), "")


def _memory(bridge: MemoryBridge | None, topic: str) -> dict[str, Any]:
    if bridge is None:
        return {"state": "disabled"}
    if not bridge.configured:
        return {"state": "unconfigured"}
    if not topic or _SENSITIVE.search(topic):
        return {"state": "needs_topic"}
    notes: list[dict[str, str]] = []
    linked: list[dict[str, str]] = []
    links: list[dict[str, str]] = []
    seen: set[str] = set()

    def collect(row: dict, group: list) -> None:
        note = _note(row)
        key = (note["identifier"] or note["title"] or note["excerpt"]).casefold()
        if key and key not in seen:
            group.append(note)
            seen.add(key)

    # Only search terms or a project label leave the Hub, never messages,
    # summaries, user identity, vault data or an arbitrary path from history.
    try:
        rows = _results(bridge.call_tool("bm_search", {
            "query": topic, "page_size": 5, "output_format": "json",
        }))
        for row in rows[:5]:
            collect(row, notes)
        target = next((n["identifier"] for n in notes if n["identifier"]), None)
        if target:
            graph = _results(bridge.call_tool("bm_context", {
                "identifier": target, "depth": 1, "compact": False,
                "max_related": 6, "page_size": 8, "output_format": "json",
            }))
            if graph:
                # A relation's file_path belongs to the source, not its target.
                # Follow only a resolved entity returned by the scoped server.
                for item in graph[0].get("related_results", [])[:8]:
                    if not isinstance(item, dict):
                        continue
                    if item.get("type", "entity") == "entity" and len(linked) < 3:
                        collect(item, linked)
                    elif item.get("type") == "relation" and len(links) < 3:
                        # Names are useful even while a new link is awaiting indexing.
                        # Do not infer identifiers from names or follow ambiguous notes.
                        edge = {"from": _text(item.get("from_entity"), 100),
                                "relation": _text(item.get("relation_type"), 60),
                                "to": _text(item.get("to_entity") or item.get("to_name"), 100)}
                        if edge["from"] and edge["to"] and edge not in links:
                            links.append(edge)
            if linked and linked[0]["identifier"] and not linked[0]["excerpt"]:
                linked[0]["excerpt"] = _excerpt(bridge.call_tool("bm_read", {
                    "identifier": linked[0]["identifier"], "max_tokens": 320,
                    "include_frontmatter": False, "output_format": "text",
                }))
    except Exception:
        # Optional upstream errors must not leak private URLs or break chat access.
        state = "partial" if notes else "unavailable"
    else:
        state = "ok" if notes else "empty"
    return {"state": state, "notes": notes, "related": linked, "links": links}


def _budget(data: dict, maximum: int) -> None:
    """Bound the serialized MCP text, including escaped characters and keys."""
    def size() -> int:
        return len(json.dumps(data, ensure_ascii=False, separators=(",", ":")))

    if size() <= maximum:
        return
    data["truncated"] = True
    memory = data["memory"]
    chat = data.get("chat", {})
    # Keep the selected handoff, the newest turn and the best note longest.
    for rows, keep in ((data["related_chats"], 0), (memory.get("links", []), 0),
                       (memory.get("related", []), 0),
                       (memory.get("notes", []), 1), (chat.get("recent", []), 1)):
        while len(rows) > keep and size() > maximum:
            if rows is chat.get("recent"):
                rows.pop(0)
                chat["has_earlier"] = True
            else:
                rows.pop()
    if size() <= maximum:
        return
    for entry, key in [(chat, "summary"), (chat, "handoff_notes"),
                       *((n, "excerpt") for n in memory.get("notes", [])),
                       *((m, "content") for m in chat.get("recent", []))]:
        if size() > maximum and entry.get(key):
            entry[key] = _text(entry[key], 200)
    if size() > maximum:
        memory.pop("notes", None)
    if size() > maximum and "workspace" in data:
        data["workspace"] = {"state": "review", "issues": ["increase_context_budget"]}
    if size() > maximum:
        for key in ("title", "project", "summary", "handoff_notes", "recent"):
            chat.pop(key, None)
            if size() <= maximum:
                break


def save_workspace(chats: ChatStore, owner: str, arguments: dict) -> dict:
    """Only store explicit owner-reported metadata. Never execute Git against a supplied path."""
    required = {"project_id", "source", "directory", "branch", "commit", "changes", "access", "agent_ready"}
    if arguments.keys() - {"local_group"} != required:
        raise ValueError("Incomplete workspace snapshot")
    for field in ("directory", "branch", "commit", "project_id", "source", "local_group"):
        value = arguments.get(field, "")
        if (not isinstance(value, str) or len(value) > (512 if field == "directory" else 128)
                or any(ord(c) < 32 for c in value) or _SENSITIVE.search(value)):
            raise ValueError("Invalid workspace metadata")
    project_id, source = arguments["project_id"], arguments["source"]
    directory = arguments["directory"].replace("\\", "/")
    # Interpret the device's path without resolving it on the Hub filesystem.
    # The source machine can run a different OS from this server.
    path = PurePosixPath(directory) if directory.startswith("/") else PureWindowsPath(directory)
    if (not CHAT_ID_RE.fullmatch(project_id) or source not in VALID_SOURCES
            or not path.is_absolute() or len(path.parts) < 2 or directory.startswith("//")
            or any(c in directory for c in "?#")
            or (isinstance(path, PureWindowsPath) and any(":" in part for part in path.parts[1:]))
            or any(part in (".", "..") for part in directory.split("/"))
            or not re.fullmatch(r"[a-fA-F0-9]{40}(?:[a-fA-F0-9]{24})?", arguments["commit"])
            or not re.fullmatch(r"[\w./-]*", arguments["branch"])
            or type(arguments["changes"]) is not int or not 0 <= arguments["changes"] <= 10_000_000
            or arguments["access"] not in ("read", "write", "denied") or type(arguments["agent_ready"]) is not bool):
        raise ValueError("Invalid workspace metadata")
    local = arguments.get("local_group", "").strip()
    payload = {field: arguments[field] for field in required - {"project_id", "source"}}
    captured = now_ts()
    key = (project_id, owner, source)
    with chats.db.transaction() as db:
        row = db.execute("SELECT project FROM chat_workspaces WHERE project_id=? AND owner_id=? AND source=?", key).fetchone()
        if not row:
            # New computers may not yet have a thread. Bind only the invoking device,
            # with an explicit local group and an existing administrator-created ID.
            if (not local or not db.execute("SELECT 1 FROM chat_workspaces WHERE project_id=?", (project_id,)).fetchone()
                    or db.execute("SELECT 1 FROM chat_workspaces WHERE owner_id=? AND source=? AND project=?",
                                  (owner, source, local)).fetchone()):
                raise ValueError("Check the mapped project and local Agent group before reporting this workspace")
            db.execute("INSERT INTO chat_workspaces(project_id,owner_id,source,project) VALUES(?,?,?,?)", (*key, local))
        elif local and row[0] != local:
            raise ValueError("The local Agent group does not match")
        db.execute("""UPDATE chat_workspaces SET checkpoint=?,captured_at=?
                      WHERE project_id=? AND owner_id=? AND source=?""", (json.dumps(payload), captured, *key))
    return {"project_id": project_id, "source": source, "captured_at": captured}


def workspace_check(chats: ChatStore, chat: dict, owner: str, target: str) -> dict:
    """A comparison of checkpoints, never a live assertion about permissions or file contents."""
    issues = []
    report = {"project_id": chat["project_id"], "target_agent": target, "issues": issues,
              "reference_only": True, "state": "reported", "files_transferred": False}
    if chat["completeness"] != "full" or not chat["snapshot_verified"]:
        issues.append("context_unverified")
    with chats.db.connect() as db:
        db.execute("BEGIN")
        for side, device, agent in (("source", chat["owner_id"], chat["source"]), ("target", owner, target)):
            row = db.execute("""SELECT project,checkpoint,captured_at FROM chat_workspaces
                                WHERE project_id=? AND owner_id=? AND source=?""",
                             (chat["project_id"], device, agent)).fetchone()
            if not row or (side == "source" and row["project"] != chat["project"]):
                issues.append(side + "_unmapped")
                continue
            if not row["checkpoint"]:
                issues.append(side + "_missing")
                continue
            item = json.loads(row["checkpoint"])
            if side == "source":
                item.pop("directory")  # Paths are only returned to the owning device.
            elif not item["agent_ready"] or item["access"] != "write":
                issues.append("target_agent_or_permission")
            if item["changes"]:
                issues.append(side + "_dirty")
            if not item["branch"]:
                issues.append(side + "_detached")
            if row["captured_at"] < (chat["updated_at"] if side == "source" else now_ts() - 900):
                issues.append(side + "_stale")
            report[side] = dict(item, captured_at=row["captured_at"])
    if "source" in report and "target" in report:
        for field in ("branch", "commit"):
            if report["source"][field] != report["target"][field]:
                issues.append(field + "_mismatch")
    if issues:
        report["state"] = "review"
    return report


def get_context(chats: ChatStore, memory: MemoryBridge | None, arguments: dict[str, Any], owner: str = "") -> dict[str, Any]:
    text_fields = {"query": 200, "project": 240, "chat_key": 260, "project_id": 128, "target_source": 32}
    numbers = {"recent_limit": (0, 12, 6), "max_chars": (2000, 24000, 9000)}
    if arguments.keys() - text_fields.keys() - numbers.keys() - {"include_memory"}:
        raise ValueError("Unsupported context parameter")
    for field, limit in text_fields.items():
        val = arguments.get(field, "")
        if not isinstance(val, str) or len(val) > limit or any(ord(c) < 32 for c in val):
            raise ValueError(f"Invalid {field}")
    for field, (low, high, default) in numbers.items():
        value = arguments.get(field, default)
        if type(value) is not int or not low <= value <= high:
            raise ValueError(f"Invalid {field}")
    if type(arguments.get("include_memory", True)) is not bool:
        raise ValueError("Invalid include_memory")
    query, project, key = (arguments.get(k, "").strip() for k in ("query", "project", "chat_key"))
    project_id = arguments.get("project_id", "").strip()
    if project_id and not CHAT_ID_RE.fullmatch(project_id):
        raise ValueError("Invalid project ID")
    target = arguments.get("target_source", "")
    if target and target not in VALID_SOURCES:
        raise ValueError("Invalid target agent")
    if not any((key, project, query, project_id)):
        raise ValueError("Specify a chat_key, project or query")
    count = arguments.get("recent_limit", 6)
    selected = chats.get_chat(key, recent_limit=count) if key else None
    if selected:
        if (project and project != selected["project"]) or (project_id and project_id != selected["project_id"]):
            raise ValueError("The selected chat is outside this project")
        project_id = selected["project_id"]
        project = selected["project"] if not project_id else ""
    # A user-selected thread wins even if the optional topic doesn't occur in it.
    matches = []
    if project or project_id or query:
        matches = chats.list_chats(query=query, project=project, project_id=project_id, archived="active", limit=5)["items"]
    if not selected and matches:
        selected = chats.get_chat(matches[0]["chat_key"], recent_limit=count)
        if (selected["archived"] or (project and selected["project"] != project)
                or (project_id and selected["project_id"] != project_id)):
            raise ValueError("Chat list changed. Retry the request.")
    result: dict[str, Any] = {
        "reference_only": True, "truncated": False, "related_chats": [],
    }
    seen: set[str] = set()

    def unique(value: str, length: int) -> str:
        normalized = " ".join(value.split()).casefold()
        if normalized in seen:
            return ""
        seen.add(normalized)
        return _text(value, length)

    if selected:
        brief = {k: selected[k] for k in (
            "chat_key", "updated_at", "completeness", "snapshot_verified",
        )}
        brief["title"] = _text(selected["title"], 240)
        brief["project"] = _text(selected["project"], 120)
        brief["handoff_notes"] = unique(selected["handoff_notes"], 1000)
        brief["summary"] = unique(selected["summary"], 1600)
        brief["has_earlier"] = selected.get("has_earlier", bool(selected["message_count"]))
        result["truncated"] = len(selected["summary"]) > 1600 or len(selected["handoff_notes"]) > 1000
        brief["recent"] = []
        for msg in selected.get("recent", []):
            if len(msg["content"]) > 2000:
                result["truncated"] = True
            msg["content"] = _text(msg["content"], 2000)
            brief["recent"].append(msg)
        result["chat"] = brief
        if selected["project_id"] and owner:
            result["workspace"] = workspace_check(chats, selected, owner, target or selected["source"])
        for hit in matches:
            if hit["chat_key"] == selected["chat_key"]:
                continue
            result["related_chats"].append({
                "chat_key": hit["chat_key"], "title": _text(hit["title"], 120),
                "updated_at": hit["updated_at"], "project": _text(hit["project"], 120),
                "summary": unique(hit["handoff_notes"] or hit["summary"], 360),
            })
            if len(result["related_chats"]) == 3:
                break
    result["memory"] = _memory(memory if arguments.get("include_memory", True) else None,
                               query or (project_id or project)[:200])
    _budget(result, arguments.get("max_chars", 9000))
    return result
