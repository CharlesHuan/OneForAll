"""Project-scoped, optional Basic Memory adapter for the Hub's synchronous MCP gateway."""
from __future__ import annotations

import asyncio
import copy
import logging
import re
import threading
import time
from concurrent.futures import Future
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

READ_TOOLS = frozenset({"bm_read", "bm_search", "bm_context", "bm_list", "bm_recent", "bm_find"})
WRITE_TOOLS = frozenset({"bm_write", "bm_edit"})
_INTERNAL = "http://basic-memory:8000/mcp"
# Canonical Basic Memory arguments only. No aliases, extra routing flags,
# arbitrary metadata, replacement operations or implicit overwrite via checksum.
_FIELDS = {
    "bm_read": "identifier section start_line end_line max_tokens include_frontmatter include_content",
    "bm_search": "query mode note_types items categories since lines max_matches identifier path compact min_similarity",
    "bm_context": "identifier depth since max_related compact",
    "bm_list": "path glob sort",
    "bm_recent": "since items",
    "bm_find": "path name depth",
    "bm_write": "content identifier title directory note_type tags",
    "bm_edit": "identifier command content",
}
_ALLOWED = {name: set(fields.split()) | {"output_format"} |
            ({"page", "page_size"} if name in READ_TOOLS - {"bm_read"} else set())
            for name, fields in _FIELDS.items()}
_UNAVAILABLE = "Basic Memory is unavailable. Check the upstream and retry later."


def _error(message: str) -> dict[str, Any]:
    return {"isError": True, "content": [{"type": "text", "text": message}]}


def _supported(tool: dict[str, Any]) -> bool:
    # Fail closed if an older upstream cannot enforce a fixed project or
    # explicitly disable its administrator-configurable overwrite default.
    properties = tool["inputSchema"].get("properties", {})
    return (tool["name"] in _ALLOWED and "project" in properties
            and (tool["name"] != "bm_write" or "overwrite" in properties)
            and (tool["name"] != "bm_edit" or "command" in properties))


def _tools(raw: list[Any]) -> list[dict[str, Any]]:
    """Keep upstream types, defaults and bounds, exposing only our restricted inputs."""
    result = []
    for tool in raw:
        name = tool["name"]
        if not _supported(tool):
            continue
        schema = tool["inputSchema"]
        properties = {key: value for key, value in schema.get("properties", {}).items() if key in _ALLOWED[name]}
        description = {
            "bm_read": "Read one note using its project-relative identifier.",
            "bm_search": "Search the configured project only.",
            "bm_recent": "Show recent activity in the configured project.",
            "bm_list": "List a project-relative directory.",
            "bm_find": "Find files in a project-relative directory.",
            "bm_context": "Follow relations from a project-relative identifier.",
            "bm_write": "Create a new note. Use identifier or title + directory. Cannot overwrite an existing note.",
            "bm_edit": "Append or prepend text to an existing note. No replacement or deletion.",
        }[name]
        if name == "bm_edit":
            properties["command"] = {"type": "string", "enum": ["append", "prepend"]}
        for key in ("identifier", "path", "directory", "content"):
            if key in properties:
                properties[key] = {k: v for k, v in properties[key].items() if k != "description"}
        required = [key for key in schema.get("required", []) if key in properties]
        if name == "bm_edit" and "content" not in required:
            required.append("content")
        projected = {"type": "object", "properties": properties, "required": required, "additionalProperties": False}
        if "$defs" in schema:
            projected["$defs"] = schema["$defs"]
        result.append({"name": name, "description": description, "inputSchema": projected,
                       "annotations": {"readOnlyHint": name in READ_TOOLS, "destructiveHint": False}})
    return result


class MemoryBridge:
    def __init__(
        self, url: str = "", token_file: Path | None = None, verify_tls: bool = True,
        timeout: float = 4.0, *, internal: bool = False, project: str = "main",
    ) -> None:
        self.url = (url or "").strip()
        self.token_file = token_file
        self.internal = internal
        self.verify_tls = verify_tls
        self.timeout = timeout
        if not re.fullmatch(r"[\w-][\w.-]{0,127}", project):
            raise ValueError("A single Basic Memory project name is required.")
        self.project = project
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(4)
        self._cached_tools: list[dict[str, Any]] = []
        self._expires = self._retry = 0.0
        self._discovery: Future | None = None

    @property
    def configured(self) -> bool:
        if self.internal:
            return self.url in (_INTERNAL, _INTERNAL + "/") and self.token_file is None
        try:
            address = urlsplit(self.url)
            return bool(address.scheme in {"http", "https"} and address.hostname and address.username is None
                        and not address.query and not address.fragment and self.token_file and self.token_file.is_file())
        except (OSError, ValueError):
            return False

    def _prepare(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if name not in _ALLOWED or not isinstance(arguments, dict):
            raise ValueError("Unsupported Basic Memory tool or arguments.")
        args = dict(arguments)
        if args.pop("project", self.project) != self.project:
            raise ValueError("Only the configured Basic Memory project is available.")
        if name == "bm_write" and args.pop("overwrite", False) is not False:
            raise ValueError("Overwriting notes is disabled.")
        if args.keys() - _ALLOWED[name] or any(isinstance(v, dict) for v in args.values()):
            raise ValueError("Unsupported Basic Memory arguments.")
        for key, value in args.items():
            if isinstance(value, list) and (key not in {"note_types", "items", "categories", "tags"}
                                            or not all(isinstance(item, str) for item in value)):
                raise ValueError("Unsupported Basic Memory list.")
        if "query" in args and (not isinstance(args["query"], str) or "memory://" in args["query"].lower()):
            raise ValueError("Search by text or a project-relative identifier.")
        # The explicit project wins over any conflicting mount in BM's own
        # resolve_project_path_route. Reject URIs, aliases and traversal here too.
        for key in ("identifier", "path", "directory", "title", "glob", "name"):
            if key not in args:
                continue
            target = args[key]
            if target == "/" and key in ("directory", "path"):
                continue
            if (not isinstance(target, str) or not target.strip() or target.startswith(("/", "~"))
                    or re.search(r"[:\\%\x00-\x1f]", target)
                    or any(part.strip() in ("", ".", "..") for part in target.rstrip("/").split("/"))):
                raise ValueError("Use a project-relative identifier or path.")
        if name in WRITE_TOOLS and (not isinstance(args.get("content"), str) or not args["content"].strip()):
            raise ValueError("Non-empty note content is required.")
        if name in {"bm_read", "bm_context", "bm_edit"} and not args.get("identifier"):
            raise ValueError("A project-relative note identifier is required.")
        if name == "bm_edit" and args.get("command") not in ("append", "prepend"):
            raise ValueError("Only append and prepend are available.")
        if name == "bm_write":
            if ("identifier" in args and "directory" in args) or (
                "identifier" not in args and not {"title", "directory"} <= args.keys()
            ):
                raise ValueError("Specify an identifier or title + directory.")
            args["overwrite"] = False
        args["project"] = self.project
        return args

    async def _request(self, name: str | None, arguments: dict[str, Any] | None) -> Any:
        # Optional dependency. A Hub without a configured bridge does not import
        # the SDK. One short-lived session per call avoids sharing device state.
        import httpx
        from mcp import ClientSession, types
        from mcp.client.streamable_http import streamable_http_client

        headers = {}
        if not self.internal:
            token = self.token_file.read_text(encoding="utf-8").strip()
            if not token or not token.isprintable():
                raise ValueError("Missing Basic Memory authorization.")
            headers["Authorization"] = "Bearer " + token

        async def check_destination(request: httpx.Request) -> None:
            # SDK versions may follow same-origin redirects independently of
            # httpx. Only allow the equivalent trailing slash on the MCP path.
            if str(request.url).rstrip("/") != str(httpx.URL(self.url)).rstrip("/"):
                raise ValueError("Unexpected Basic Memory redirect.")

        async with httpx.AsyncClient(headers=headers, trust_env=False, verify=self.verify_tls,
                                     timeout=self.timeout, follow_redirects=False,
                                     event_hooks={"request": [check_destination]}) as client:
            async with streamable_http_client(self.url, http_client=client) as (reader, writer, *_):
                async with ClientSession(reader, writer) as session:
                    await session.initialize()
                    # Prime the SDK's result-schema cache *before* a mutation.
                    # Never perform discovery as an automatic follow-up to a write.
                    tools = []
                    params = None
                    for _ in range(8):
                        # Use the wire aliases, stable across MCP SDK field name changes.
                        raw_page = await session.list_tools(params=params)
                        page = raw_page.model_dump(mode="json", by_alias=True, exclude_none=True)
                        tools.extend(page["tools"])
                        if name and any(tool["name"] == name and _supported(tool) for tool in page["tools"]):
                            result = await session.call_tool(name, arguments)
                            body = result.model_dump(mode="json", by_alias=True, exclude_none=True)
                            if body.get("isError"):
                                return _error("Basic Memory rejected the request. Check the note and arguments.")
                            return {k: body[k] for k in ("content", "structuredContent", "isError") if k in body}
                        if not page.get("nextCursor"):
                            if name:
                                return _error("Basic Memory does not expose this tool.")
                            return _tools(tools)
                        params = types.PaginatedRequestParams(cursor=page["nextCursor"])
                    raise ValueError("Too many pages in Basic Memory tool list.")

    def _start(self, name: str | None = None, arguments: dict[str, Any] | None = None) -> Future | None:
        # A hard caller deadline also covers slow DNS, TLS and SDK teardown.
        # The slot is held until the worker exits. Never retry a write.
        async def run():
            return await asyncio.wait_for(self._request(name, arguments), timeout=self.timeout)

        def worker():
            # SDK transport diagnostics can include session IDs and note bodies.
            # Filter this worker only, without changing other SDK users' logging.
            logger = logging.getLogger("mcp.client.streamable_http")
            worker_id = threading.get_ident()

            def private(record):
                return record.thread != worker_id

            logger.addFilter(private)
            try:
                value = asyncio.run(run())
                if name is None and not value:
                    raise ValueError("No supported tools.")
                if name is None:
                    with self._lock:
                        self._cached_tools = value
                        self._expires = time.monotonic() + 120
                future.set_result(value)
            except Exception:
                self._offline()
                future.set_result(None)
            finally:
                logger.removeFilter(private)
                self._slots.release()

        with self._lock:
            now = time.monotonic()
            if now < self._retry:
                return None
            if name is None and self._discovery and (not self._discovery.done() or now < self._expires):
                return self._discovery
            if not self._slots.acquire(blocking=False):
                return None
            future = Future()
            if name is None:
                self._discovery = future
        threading.Thread(target=worker, name="basic-memory", daemon=True).start()
        return future

    def _offline(self) -> None:
        with self._lock:
            self._retry = time.monotonic() + 15
            self._expires = 0
            self._cached_tools = []

    def _wait(self, future: Future | None) -> Any:
        if future is not None:
            try:
                return future.result(timeout=self.timeout)
            except TimeoutError:
                self._offline()
        return None

    def status(self) -> dict[str, Any]:
        if not self.configured:
            return {"state": "unconfigured", "tool_count": 0}
        self._start()  # A status request never waits on the upstream.
        with self._lock:
            if time.monotonic() < self._retry:
                return {"state": "unreachable", "tool_count": 0, "error": _UNAVAILABLE}
            count = len(self._cached_tools)
            return {"state": "connected" if count else "checking", "tool_count": count}

    def list_tools(self) -> list[dict[str, Any]]:
        if not self.configured:
            return []
        return copy.deepcopy(self._wait(self._start()) or [])

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        try:
            params = self._prepare(name, arguments)
        except ValueError as exc:
            return _error(str(exc))
        if not self.configured:
            return _error("Basic Memory is not configured.")
        return self._wait(self._start(name, params)) or _error(_UNAVAILABLE)
