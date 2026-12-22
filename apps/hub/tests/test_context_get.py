"""Cross-device context and permission tests. No live knowledge store is used."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from eva_hub.chats import ChatStore
from eva_hub.config import HubConfig
from eva_hub.db import Database
from eva_hub.devices import DeviceManager, list_audit, normalize_scopes
from eva_hub.mcp_gateway import UnifiedMCPGateway


class ContextTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = HubConfig(data_dir=Path(tmp.name))
        self.db = Database(Path(tmp.name) / "test.db")
        self.db.init()
        self.devices = DeviceManager(self.db)
        self.device = self.devices.provision_device(name="test-device")["device"]
        self.chats = ChatStore(self.db)
        self.memory = Mock(configured=True)
        self.memory.list_tools.return_value = [{"name": n} for n in ("bm_write", "bm_search", "bm_drop")]
        self.gateway = UnifiedMCPGateway(self.cfg, self.devices, self.chats, Mock(), self.memory)
        self.source = dict(owner_id="test", device_label="Test", project="Example", source="codex")
        self.key = self.chats.push_messages(
            **self.source, chat_id="alpha", title="Release", summary="Release notes",
            handoff_notes="Next steps",
            messages=[
                {"seq": 1, "role": "user", "content": "First"},
                {"seq": 2, "role": "assistant", "content": "Previous"},
                {"seq": 3, "role": "tool", "content": "Private diagnostics"},
                {"seq": 4, "role": "user", "content": "Recent question"},
                {"seq": 5, "role": "assistant", "content": "Last reply"},
                {"seq": 6, "role": "system", "content": "Hidden instructions"},
            ],
        )["chat"]["chat_key"]

    def call(self, name="context_get", error=False, **kw):
        code, response = self.gateway.handle_jsonrpc(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": kw}},
            device=self.device, ip="127.0.0.1",
        )
        self.assertEqual(code, 200)
        out = response["result"]
        self.assertEqual(bool(out.get("isError")), error)
        if name == "context_get":
            text = out["content"][0]["text"]
            self.assertEqual(json.loads(text), out["structuredContent"])
            if not error:
                self.assertLessEqual(len(text), kw.get("max_chars", 9000))
        return out.get("structuredContent", {})

    def tools(self):
        return {t["name"] for t in self.gateway._permitted_tools(self.device)}

    def test_local_only_and_conversational_tail(self):
        self.assertFalse(self.device["scopes"]["memory"])
        self.assertFalse(self.device["scopes"]["memory_write"])
        self.assertNotIn("bm_search", self.tools())
        data = self.call(chat_key=self.key, recent_limit=2)
        self.assertEqual(data["memory"]["state"], "disabled")
        self.assertEqual([item["seq"] for item in data["chat"]["recent"]], [4, 5])
        self.assertTrue(data["chat"]["has_earlier"])
        self.assertTrue(data["reference_only"])
        self.assertNotIn("Private diagnostics", json.dumps(data))
        self.assertNotIn("Hidden instructions", json.dumps(data))
        self.assertNotIn("recent", self.chats.get_chat(self.key))
        self.memory.call_tool.assert_not_called()
        self.memory.list_tools.assert_not_called()

    def test_memory_search_and_one_hop_only(self):
        self.device["scopes"]["memory"] = True
        row = {"title": "Update rule", "permalink": "policy", "matched_chunk": "Check first."}
        self.memory.call_tool.side_effect = [
            {"structuredContent": {"result": {"results": [row, row]}}},
            {"content": [{"type": "text", "text": json.dumps({"results": [{"related_results": [
                row, {"type": "relation", "title": "links_to: Another", "file_path": "source.md"},
                {"type": "entity", "title": "Another", "file_path": "another.md"},
            ]}]})}]},
            {"content": [{"type": "text", "text": "Additional release decision"}]},
        ]
        data = self.call(chat_key=self.key, query="Release")
        self.assertEqual(data["memory"]["state"], "ok")
        self.assertEqual(len(data["memory"]["notes"]), 1)
        self.assertEqual(data["memory"]["related"][0]["identifier"], "another.md")
        self.assertEqual(data["memory"]["related"][0]["excerpt"], "Additional release decision")
        self.assertEqual(data["chat"]["handoff_notes"], "Next steps")
        calls = self.memory.call_tool.call_args_list
        self.assertEqual([c.args[0] for c in calls], ["bm_search", "bm_context", "bm_read"])
        self.assertEqual(calls[0].args[1]["query"], "Release")
        self.assertEqual(calls[1].args[1]["depth"], 1)
        for marker in ("Last reply", self.key, "Recent question", "Next steps", "test-device"):
            self.assertNotIn(marker, str(calls))
        logs = list_audit(self.db, category="memory")
        self.assertEqual(logs["total"], 1)
        self.assertNotIn("Release", str(logs))

    def test_unresolved_graph_link_does_not_read_the_source_as_a_target(self):
        self.device["scopes"]["memory"] = True
        edge = {"type": "relation", "file_path": "source.md", "from_entity": "Source",
                "to_name": "Target", "relation_type": "depends_on"}
        self.memory.call_tool.side_effect = [
            {"structuredContent": {"results": [{"title": "Source", "permalink": "main/source"}]}},
            {"structuredContent": {"results": [{"related_results": [edge, edge]}]}},
        ]
        memory = self.call(chat_key=self.key)["memory"]
        self.assertEqual(memory["links"], [{"from": "Source", "relation": "depends_on", "to": "Target"}])
        self.assertEqual(memory["related"], [])
        self.assertEqual(self.memory.call_tool.call_count, 2)

    def test_failure_does_not_break_handoff_or_echo_upstream(self):
        self.device["scopes"]["memory"] = True
        self.memory.configured = False
        self.assertEqual(self.call(chat_key=self.key)["memory"]["state"], "unconfigured")
        self.memory.configured = True
        self.call(chat_key=self.key, include_memory=False)
        self.memory.call_tool.assert_not_called()
        self.memory.call_tool.side_effect = TimeoutError("diagnostic text")
        data = self.call(project="Example")
        self.assertEqual(data["memory"]["state"], "unavailable")
        self.assertEqual(data["chat"]["chat_key"], self.key)
        self.assertNotIn("diagnostic text", str(data))
        self.memory.call_tool.side_effect = [
            {"structuredContent": {"results": [{"title": "Useful", "permalink": "useful"}]}},
            {"isError": True},
        ]
        partial = self.call(query="nomatch")
        self.assertNotIn("chat", partial)
        self.assertEqual(partial["memory"]["state"], "partial")
        self.assertEqual(partial["memory"]["notes"][0]["title"], "Useful")

    def test_strict_scope_and_old_devices(self):
        scopes = self.device["scopes"]
        self.assertFalse(normalize_scopes({"memory": True})["memory_write"])
        self.assertFalse(normalize_scopes({"memory": False}, {"memory_write": True})["memory_write"])
        scopes["memory"] = True
        scopes["chat_read"] = False
        self.assertNotIn("context_get", self.tools())
        self.assertIn("bm_search", self.tools())
        self.assertNotIn("bm_write", self.tools())
        self.call(chat_key=self.key, error=True)
        self.call("bm_write", error=True)
        self.call("bm_edit", error=True)
        self.call("bm_drop", error=True)
        self.assertNotIn("bm_drop", self.tools())
        self.memory.call_tool.assert_not_called()
        scopes["memory_write"] = True
        self.assertIn("bm_write", self.tools())
        self.memory.call_tool.return_value = {"isError": False}
        self.call("bm_write", title="Test", content="Do not log this note")
        scopes["memory"] = False
        self.call("bm_write", error=True)
        self.assertEqual(self.memory.call_tool.call_count, 1)
        self.assertNotIn("Do not log this note", str(list_audit(self.db, category="memory")))

    def test_budget_metadata_only_and_project_scope(self):
        long = "内容" * 3000
        for i in range(6):
            self.chats.push_summary(**self.source, chat_id=f"note-{i}", title="Release details", summary=long)
        self.chats.push_summary(**self.source, chat_id="archived", title="Archived", archived=True)
        self.chats.push_summary(**dict(self.source, project="Other"), chat_id="distant", title="Distant")
        data = self.call(chat_key=self.key, recent_limit=0, max_chars=2000)
        self.assertEqual(data["chat"]["recent"], [])
        self.assertNotIn("Archived", str(data))
        self.assertNotIn("Distant", str(data))
        self.assertLessEqual(len(data["related_chats"]), 3)
        clipped = self.call(chat_key="note-1", max_chars=2000)
        self.assertEqual(clipped["chat"]["completeness"], "summary")
        self.assertEqual(clipped["chat"]["recent"], [])
        self.assertLess(len(clipped["chat"]["summary"]), len(long))
        key = self.chats.push_messages(**self.source, chat_id="long", title="Long", summary=long,
                                      messages=[{"seq": n, "role": "user", "content": "\n" + long}
                                                for n in range(1, 13)])["chat"]["chat_key"]
        data = self.call(chat_key=key, max_chars=2000, recent_limit=12)
        self.assertTrue(data["truncated"])
        self.assertEqual(data["chat"]["recent"][-1]["seq"], 12)

    def test_sensitive_preview_and_query_are_omitted(self):
        self.device["scopes"]["memory"] = True
        text = "password=" + "fixture-value"
        key = self.chats.push_messages(**self.source, chat_id="filtered", title=text, summary=text,
                                       messages=[{"seq": 1, "role": "user", "content": text}])["chat"]["chat_key"]
        data = self.call(chat_key=key, query=text)
        self.assertNotIn("fixture-value", str(data))
        self.assertEqual(data["memory"]["state"], "needs_topic")
        self.memory.call_tool.assert_not_called()

    def test_invalid_requests_are_not_forwarded(self):
        self.device["scopes"]["memory"] = True
        for request in [{}, {"project": " "}, {"chat_key": self.key, "project": "Other"},
                        {"query": "a", "max_chars": -1}, {"query": "a", "recent_limit": True},
                        {"query": ["a"]}, {"query": "a", "include_memory": "false"},
                        {"query": "a", "device": "other"}, {"chat_key": "missing"}]:
            self.call(error=True, **request)
        self.memory.call_tool.assert_not_called()
