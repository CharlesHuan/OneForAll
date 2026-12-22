"""Exercise the real MCP SDK without sending any traffic to live services."""
from __future__ import annotations

import importlib.util
import json
import secrets
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from eva_hub.memory_bridge import MemoryBridge, READ_TOOLS, WRITE_TOOLS

INTERNAL = "http://basic-memory:8000/mcp"


class BridgePolicyTests(unittest.TestCase):
    def test_only_explicit_compose_endpoint_is_anonymous(self):
        self.assertFalse(MemoryBridge().configured)
        self.assertFalse(MemoryBridge(INTERNAL).configured)
        self.assertTrue(MemoryBridge(INTERNAL + "/", internal=True).configured)
        for url in ("", "http://localhost:8000/mcp", INTERNAL + "?redirect=1", INTERNAL + "#",
                    INTERNAL + "/other", INTERNAL.replace("memory:", "memory.example:")):
            with self.subTest(url=url):
                self.assertFalse(MemoryBridge(url, internal=True).configured)
        with self.assertRaises(ValueError):
            MemoryBridge(INTERNAL, internal=True, project="../elsewhere")

    def test_block_unsafe_calls_before_opening_any_connection(self):
        bridge = MemoryBridge(INTERNAL, internal=True)
        invalid = [
            ("bm_delete", {}), ("bm_project_delete", {}), ("bm_move", {}), ("other", {}),
            ("bm_recent", {"project": "other"}), ("bm_search", {"projects": ["other"]}),
            ("bm_search", {"all_projects": True}), ("bm_search", {"search_all_projects": True}),
            ("bm_search", {"query": "memory://other/path"}),
            ("bm_search", {"query": {"project": "other"}}),
            ("bm_search", {"items": [{"projects": ["other"]}]}),
            ("bm_read", {"identifier": "memory://other/notes"}),
            ("bm_read", {"identifier": "other:notes"}),
            ("bm_read", {"identifier": "notes", "source_path": "other"}),
            ("bm_context", {"url": "memory://other/notes"}),
            ("bm_context", {"identifier": "x", "project_id": "other"}),
            ("bm_find", {"path": "../outside"}), ("bm_list", {"path": "notes/%2e%2e"}),
            ("bm_edit", {"identifier": "x", "command": "find_replace", "content": "body"}),
            ("bm_write", {"identifier": "x", "directory": "/", "content": "body"}),
            ("bm_write", {"title": "x", "content": "body"}),
            ("bm_edit", {"command": "append", "content": "body", "metadata": {}}),
            ("bm_edit", {"command": "prepend", "content": "  "}),
            ("bm_write", {"identifier": "x", "content": "body", "overwrite": True}),
            ("bm_write", {"identifier": "x", "content": "body", "expected_checksum": ""}),
            ("bm_write", {"title": "x", "content": "body", "replace_frontmatter": True}),
        ]
        with patch.object(bridge, "_start", side_effect=AssertionError("unexpected upstream call")):
            for name, args in invalid:
                with self.subTest(name=name, keys=tuple(args)):
                    self.assertTrue(bridge.call_tool(name, args)["isError"])

    def test_deadline_short_circuit_and_recovery(self):
        bridge = MemoryBridge(INTERNAL, internal=True, timeout=0.1)
        gate = threading.Event()
        finished = threading.Event()

        async def stalled(*_):
            gate.wait(2)
            finished.set()
            raise OSError("sensitive upstream details")

        with patch.object(bridge, "_request", side_effect=stalled) as request:
            try:
                self.assertEqual(bridge.status()["state"], "checking")
                start = time.monotonic()
                self.assertEqual(bridge.list_tools(), [])
                self.assertLess(time.monotonic() - start, 1.0)
                self.assertEqual(bridge.status()["state"], "unreachable")
                self.assertTrue(bridge.call_tool("bm_recent", {})["isError"])
                self.assertEqual(request.call_count, 1)
            finally:
                gate.set()
                self.assertTrue(finished.wait(2))
                bridge._discovery.result(timeout=2)
        self.assertNotIn("sensitive", json.dumps(bridge.status()))
        bridge._retry = 0
        with patch.object(bridge, "_request", return_value=[{"name": "bm_read"}]):
            self.assertEqual(bridge.list_tools(), [{"name": "bm_read"}])
            self.assertEqual(bridge.status()["state"], "connected")


@unittest.skipUnless(importlib.util.find_spec("mcp"), "optional MCP Python SDK is not installed")
class StreamableHttpTests(unittest.TestCase):
    def setUp(self):
        import httpx
        from mcp import ClientSession  # noqa: F401  Warm SDK imports before short transport deadlines.

        self.calls = []
        self.expected_header = None
        self.sse = False
        self.redirect = False
        self.rejected = False
        self.no_overwrite = False
        self.version = "2025-06-18"
        self.sid = secrets.token_hex(12)
        client = httpx.AsyncClient
        transport = httpx.MockTransport(self.respond)
        mock = patch("httpx.AsyncClient", side_effect=lambda **kw: client(transport=transport, **kw))
        mock.start()
        self.addCleanup(mock.stop)

    async def respond(self, request):
        import httpx

        data = json.loads(request.content) if request.content else {}
        method = data.get("method", request.method)
        self.calls.append((method, data.get("params"), request.headers.get("authorization") == self.expected_header,
                           request.headers.get("mcp-session-id") == self.sid,
                           request.headers.get("mcp-protocol-version") == self.version,
                           request.url.path))
        if self.redirect:
            return httpx.Response(307, headers={"location": "/other"})
        if method == "GET":
            return httpx.Response(405)
        if method == "DELETE":
            return httpx.Response(204)
        if method == "notifications/initialized":
            return httpx.Response(202)
        headers = {}
        if method == "initialize":
            result = {"protocolVersion": self.version, "capabilities": {"tools": {}},
                      "serverInfo": {"name": "mock", "version": "1"}}
            headers["Mcp-Session-Id"] = self.sid
        elif method == "tools/list":
            names = sorted(READ_TOOLS | WRITE_TOOLS | {"bm_delete", "bm_project_delete", "exec"})
            if (data.get("params") or {}).get("cursor") == "next":
                names = names[5:]
            else:
                headers["page"] = "1"
                names = names[:5]
            result = {"tools": [
                {"name": name, "inputSchema": {"type": "object", "required": ["project"],
                 "properties": {key: {"type": "string"} for key in (
                     "query", "all_projects", "project", "command", "content", "overwrite", "find_text")}}}
                for name in names]}
            if self.no_overwrite:
                for tool in result["tools"]:
                    tool["inputSchema"]["properties"].pop("overwrite")
            if "page" in headers:
                result["nextCursor"] = "next"
        elif method == "tools/call":
            result = {"content": [{"type": "text", "text": "ok"}],
                      "structuredContent": {"results": [{"title": "Project"}]},
                      "_meta": {"hidden": True}}
            if self.rejected:
                result = {"content": [{"type": "text", "text": "private rejection detail"}], "isError": True}
        else:
            return httpx.Response(400)
        envelope = {"jsonrpc": "2.0", "id": data["id"], "result": result}
        if self.sse:
            headers["Content-Type"] = "text/event-stream"
            return httpx.Response(200, headers=headers, text="event: message\ndata: " + json.dumps(envelope) + "\n\n")
        return httpx.Response(200, headers=headers, json=envelope)

    def test_session_paging_schema_json_and_sse(self):
        bridge = MemoryBridge(INTERNAL, internal=True, project="docs")
        tools = {t["name"]: t["inputSchema"] for t in bridge.list_tools()}
        self.assertEqual(set(tools), READ_TOOLS | WRITE_TOOLS)
        self.assertEqual(set(tools["bm_search"]["properties"]), {"query"})
        self.assertNotIn("project", tools["bm_search"]["required"])
        self.assertEqual(tools["bm_edit"]["properties"]["command"]["enum"], ["append", "prepend"])
        self.assertNotIn("find_text", tools["bm_edit"]["properties"])
        self.assertNotIn("overwrite", tools["bm_write"]["properties"])
        count = len(self.calls)
        bridge.list_tools()
        self.assertEqual(len(self.calls), count)
        self.sse = True
        args = {"query": "project", "output_format": "json"}
        result = bridge.call_tool("bm_search", args)
        self.assertFalse(result["isError"])
        self.assertNotIn("_meta", result)
        self.assertEqual(result["structuredContent"]["results"][0]["title"], "Project")
        self.assertEqual([p["arguments"] for m, p, *_ in self.calls if m == "tools/call"], [{**args, "project": "docs"}])
        methods = [m for m, *_ in self.calls if m != "GET"]
        self.assertEqual(methods[:5], ["initialize", "notifications/initialized", "tools/list", "tools/list", "DELETE"])
        self.assertEqual(methods.count("initialize"), 2)
        self.assertEqual(methods.count("DELETE"), 2)
        for method, _, auth_ok, session_ok, version_ok, _ in self.calls:
            self.assertTrue(auth_ok)
            if method != "initialize":
                self.assertTrue(session_ok and version_ok, method)

    def test_external_auth_and_non_destructive_writes(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "auth"
            path.write_text(secrets.token_hex(24), encoding="utf-8")
            self.expected_header = "Bearer " + path.read_text(encoding="utf-8")
            self.assertFalse(MemoryBridge(INTERNAL, path, internal=True).configured)
            bridge = MemoryBridge("https://example.invalid/mcp", path)
            create = {"identifier": "notes/topic", "content": "new"}
            edit = {**create, "command": "append"}
            self.assertFalse(bridge.call_tool("bm_write", create)["isError"])
            self.assertFalse(bridge.call_tool("bm_edit", edit)["isError"])
            self.assertTrue(all(call[2] for call in self.calls))
            writes = [p["arguments"] for m, p, *_ in self.calls if m == "tools/call"]
            self.assertEqual(writes, [{**create, "project": "main", "overwrite": False}, {**edit, "project": "main"}])
            path.unlink()
            self.assertFalse(bridge.configured)

    def test_write_needs_create_only_support_and_redacts_upstream_errors(self):
        create = {"title": "Test", "directory": "/", "content": "new"}
        bridge = MemoryBridge(INTERNAL, internal=True)
        self.no_overwrite = True
        self.assertNotIn("bm_write", [t["name"] for t in bridge.list_tools()])
        self.assertTrue(bridge.call_tool("bm_write", create)["isError"])
        self.assertFalse(any(c[0] == "tools/call" for c in self.calls))
        self.no_overwrite = False
        self.rejected = True
        reply = bridge.call_tool("bm_write", create)
        self.assertTrue(reply["isError"])
        self.assertNotIn("private rejection detail", json.dumps(reply))
        self.assertEqual(sum(c[0] == "tools/call" for c in self.calls), 1)
        self.assertEqual(bridge.status()["state"], "connected")

    def test_no_redirect_or_automatic_write_retry(self):
        self.redirect = True
        bridge = MemoryBridge(INTERNAL, internal=True)
        self.assertTrue(bridge.call_tool("bm_write", {"title": "note", "directory": "/", "content": "body"})["isError"])
        self.assertEqual([c[-1] for c in self.calls], ["/mcp"])
        self.assertEqual(bridge.status()["state"], "unreachable")
