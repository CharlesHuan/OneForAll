"""Regression coverage for interrupted sync using only temporary local data."""
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from eva_hub.chat_snapshots import push_snapshot
from eva_hub.chats import ChatStore
from eva_hub.config import HubConfig
from eva_hub.db import Database, SCHEMA_SQL
from eva_hub.server import EvaHubServer
from tools import eva_sync_chats as cli


def messages(n, prefix="item"):
    return [{"seq": i, "role": "assistant", "content": f"{prefix}:{i}"} for i in range(1, n + 1)]


def begin(rows, updated_at=1700000000, **overrides):
    return {
        "source": "codex", "chat_id": "demo", "title": "demo", "project": "alpha", "action": "begin",
        "total_messages": len(rows), "sha256": cli._snapshot_digest(rows), "updated_at": updated_at, **overrides,
    }


def batch(start, rows):
    return {"action": "batch", "source": "codex", "chat_id": "demo",
            "upload_id": start["upload_id"], "messages": rows}


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.db = Database(self.root / "hub.db")
        self.db.init()
        self.store = ChatStore(self.db)

    def send(self, data, owner="pc"):
        return push_snapshot(self.store, owner, "PC", data)

    def test_interruption_resume_restart_and_lost_ack(self):
        old = messages(120, "oldmarker")
        self.send(batch(self.send(begin(old)), old))
        new = messages(161, "newmarker")
        metadata = begin(new, 1700000050, title="New", project="beta", archived=True)
        initial = self.send(metadata)
        old_view = self.store.get_chat("demo", mode="full", limit=200)
        first = batch(initial, new[:80])
        self.assertEqual(self.send(first)["next_seq"], 81)
        self.assertEqual(self.send(first)["next_seq"], 81)
        self.assertEqual(self.store.get_chat("demo", mode="full", limit=200), old_view)
        self.assertEqual(self.store.list_chats(query="newmarker")["total"], 0)
        self.assertEqual(self.store.list_chats(query="oldmarker")["total"], 1)
        self.assertEqual(self.store.folder_tree()["folders"][0]["name"], "alpha")
        self.db.init()
        self.store = ChatStore(self.db)
        resume = self.send(metadata)
        self.assertEqual(resume["upload_id"], initial["upload_id"])
        self.assertEqual(resume["next_seq"], 81)
        self.assertEqual(self.send(batch(resume, new[80:160]))["next_seq"], 161)
        last = batch(resume, new[160:])
        receipt = self.send(last)
        self.assertEqual(receipt, dict(ok=True, next_seq=162, complete=True, stored_messages=161))
        self.assertEqual(self.send(last), receipt)
        self.assertEqual(self.send(metadata), receipt)
        self.assertEqual(self.store.list_chats(query="oldmarker")["total"], 0)
        self.assertEqual(self.store.list_chats(query="newmarker")["total"], 1)
        view = self.store.get_chat("demo", mode="full", limit=200)
        self.assertEqual([m["content"] for m in view["messages"]], [m["content"] for m in new])
        self.assertTrue(view["archived"] and view["snapshot_verified"])
        self.assertEqual((view["project"], view["title"], view["message_count"]), ("beta", "New", 161))
        self.assertTrue(self.store.folder_tree()["folders"][0]["items"][0]["snapshot_verified"])
        with self.db.connect() as conn:
            for table in ("chat_uploads", "chat_upload_messages"):
                self.assertEqual(conn.execute("SELECT count(*) FROM " + table).fetchone()[0], 0)

    def test_reader_does_not_mix_revisions_if_publish_occurs_during_query(self):
        from contextlib import contextmanager

        old = messages(2, "oldmarker")
        self.send(batch(self.send(begin(old, title="Old")), old))
        new = messages(3, "newmarker")
        start = self.send(begin(new, 1700000001, title="New"))
        reader_db = Database(self.db.path)
        reader = ChatStore(reader_db)
        connect = reader_db.connect
        published = []

        @contextmanager
        def race():
            with connect() as conn:
                def publish_before_reading_rows(sql):
                    if "SELECT c.* FROM chats c" in sql and not published:
                        published.append(self.send(batch(start, new))["complete"])
                conn.set_trace_callback(publish_before_reading_rows)
                yield conn

        with patch.object(reader_db, "connect", race):
            found = reader.list_chats(query="oldmarker")
        self.assertEqual(published, [True])
        self.assertEqual(found["items"][0]["title"], "Old")
        self.assertEqual(reader.list_chats(query="oldmarker")["total"], 0)
        self.assertEqual(reader.list_chats(query="newmarker")["items"][0]["title"], "New")

    def test_bad_input_isolation_replay_and_expiry(self):
        data = messages(3)
        meta = begin(data)
        active = self.send(meta)
        self.send(batch(active, data[:1]))
        with self.assertRaises(LookupError):
            self.store.get_chat("demo")
        self.assertEqual(self.store.list_chats()["total"], 0)
        for invalid in ([], data[2:], data[:2], [dict(data[0], content="changed")],
                        [dict(data[1], seq=True)], [dict(data[1], content="x" * 524289)]):
            with self.subTest(length=len(invalid)), self.assertRaises(ValueError):
                self.send(batch(active, invalid))
        for forged in ({"source": "claude"}, {"chat_id": "other"}, {"upload_id": "unknown"}):
            with self.assertRaises(ValueError):
                self.send({**batch(active, data[1:]), **forged})
        with self.assertRaises(ValueError):
            self.send(batch(active, data[1:]), owner="different-device")
        self.assertEqual(self.send(meta)["next_seq"], 2)
        with self.db.transaction() as conn:
            conn.execute("UPDATE chat_uploads SET touched_at=0")
        with self.assertRaises(ValueError):
            self.send(batch(active, data[1:]))
        fresh = self.send(meta)
        self.assertNotEqual(fresh["upload_id"], active["upload_id"])
        self.assertEqual(fresh["next_seq"], 1)
        self.assertTrue(self.send(batch(fresh, data))["complete"])

    def test_reject_corrupt_and_superseded_uploads_and_rollback_index_failure(self):
        old = messages(2)
        self.send(batch(self.send(begin(old)), old))
        saved = self.store.get_chat("demo", mode="full")
        new = messages(4)
        a = self.send(begin(new, 1700000001))
        b = self.send(begin(new, 1700000002))
        with self.assertRaises(ValueError):
            self.send(batch(a, new))
        with self.assertRaises(ValueError):
            self.send(begin(new, 1700000001))
        with self.assertRaises(ValueError):
            self.send(batch(b, messages(4, "different")))
        self.assertEqual(self.store.get_chat("demo", mode="full"), saved)
        retry = self.send(begin(new, 1700000002))
        self.assertNotEqual(b["upload_id"], retry["upload_id"])
        self.send(batch(retry, new[:2]))
        with self.db.transaction() as conn:
            conn.execute("""CREATE TRIGGER simulate_disk_error BEFORE INSERT ON chat_messages
                            WHEN NEW.seq=3 BEGIN SELECT RAISE(ABORT, 'test fault'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.send(batch(retry, new[2:]))
        self.assertEqual(self.store.get_chat("demo", mode="full"), saved)
        self.assertEqual(self.send(begin(new, 1700000002))["next_seq"], 3)
        self.store.delete_chat(saved["chat_key"])
        with self.assertRaises(ValueError):
            self.send(batch(retry, new[2:]))

    def test_legacy_migration_and_summary_do_not_certify_old_content(self):
        legacy = Database(self.root / "legacy.db")
        with legacy.connect() as conn:
            conn.executescript(SCHEMA_SQL.split("-- One resumable")[0].replace(
                ",\n    snapshot_hash   TEXT,\n    snapshot_id     TEXT,\n    snapshot_updated_at INTEGER", ""))
            conn.execute("""INSERT INTO chats(chat_key,owner_id,device_label,source,chat_id,title,
                            updated_at,synced_at,completeness,message_count)
                            VALUES ('pc:codex:demo','pc','PC','codex','demo','old',1,1,'full',1)""")
            conn.execute("INSERT INTO chat_messages(chat_key,seq,role,content) VALUES('pc:codex:demo',1,'user','old')")
        legacy.init()
        self.store = ChatStore(legacy)
        self.assertFalse(self.store.get_chat("demo")["snapshot_verified"])
        rows = messages(3)
        self.send(batch(self.send(begin(rows)), rows))
        self.store.push_summary(owner_id="pc", device_label="PC", source="codex",
                                chat_id="demo", title="changed", message_count=999)
        current = self.store.get_chat("demo")
        self.assertFalse(current["snapshot_verified"])
        self.assertEqual(current["message_count"], 3)

    def test_old_writers_cannot_replace_a_snapshot_or_overlap_pending_messages(self):
        fields = dict(owner_id="pc", device_label="PC", source="codex", chat_id="demo", title="legacy")
        old = messages(2, "old")
        self.store.push_messages(**fields, messages=old)
        self.store.push_messages(**fields, messages=old)
        for replace in (False, True):
            with self.assertRaises(ValueError):
                self.store.push_messages(**fields, messages=messages(1, "different"), replace=replace)
        new = messages(3)
        start = self.send(begin(new))
        with self.assertRaises(ValueError):
            self.store.push_messages(**fields, messages=new[2:])
        self.send(batch(start, new))
        saved = self.store.get_chat("demo", mode="full")
        self.assertTrue(saved["snapshot_revision"])
        for replace in (False, True):
            with self.assertRaises(ValueError):
                self.store.push_messages(**fields, messages=old, replace=replace)
        self.assertEqual(self.store.get_chat("demo", mode="full"), saved)

    def test_source_revision_survives_metadata_edits_and_allows_ungrouping(self):
        rows = messages(3)
        self.send(batch(self.send(begin(rows)), rows))
        key = self.store.get_chat("demo")["chat_key"]
        self.store.set_archived(key, True)
        self.store.push_summary(owner_id="pc", device_label="PC", source="codex", chat_id="demo",
                                title="newer index", updated_at=1700000099)
        for stale in (None, 1600000000):
            with self.assertRaises(ValueError):
                self.send(begin(rows[:1], stale))
        fresh = begin(rows, 1700000001, project="")
        self.send(batch(self.send(fresh), rows))
        current = self.store.get_chat("demo")
        self.assertEqual((current["updated_at"], current["project"]), (1700000001, ""))
        self.assertTrue(self.send(fresh)["complete"])

    def test_stored_sequence_rechecked_independently_of_digest(self):
        rows = messages(3)
        from eva_hub.chat_snapshots import _digest
        stored = [(r["seq"], r["role"], "", None, r["content"]) for r in rows]
        self.assertIsNone(_digest(stored[1:], 2))
        self.assertIsNone(_digest(stored, 4))
        start = self.send(begin(rows))
        self.send(batch(start, rows[:2]))
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM chat_upload_messages WHERE seq=2")
        with self.assertRaisesRegex(ValueError, "verification failed"):
            self.send(batch(start, rows[2:]))
        self.assertEqual(self.store.list_chats()["total"], 0)
        self.assertEqual(self.send(begin(rows))["next_seq"], 1)

    def test_windows_digest_vector_and_strict_source(self):
        rows = messages(161)
        rows[0].update(role="user", author="张三", created_at=1700000000, content="汉字：🌊\nline")
        self.assertEqual(cli._snapshot_digest(rows), "d624bb45a4c9ab47a0a062ca95bee7e7c061f907f6d2732828a617fe638e4823")
        self.assertTrue(self.send(batch(self.send(begin(rows)), rows))["complete"])
        path = self.root / "source.jsonl"
        path.write_text('{"role":"user","content":"ok"}\n{"role":', encoding="utf-8")
        with self.assertRaises(ValueError):
            cli.parse_generic_jsonl(path, strict=True)
        with self.assertRaises(ValueError):
            cli._snapshot_digest([dict(rows[0], content="字" * 180000)])

    def test_cli_https_resume_mcp_and_scope(self):
        hub = EvaHubServer(HubConfig(data_dir=self.root / "hub", bind_host="127.0.0.1",
                                    web_port=0, mcp_port=0, use_tls=True))
        port, _ = hub.start()
        self.addCleanup(hub.stop)
        self.enterContext(patch.dict(os.environ, EVA_HUB_CA_FILE=str(hub.runtime.config.effective_cert_path)))
        base = f"https://127.0.0.1:{port}"
        api = base + "/api/chats/snapshot"
        auth = hub.runtime.devices.provision_device(name="snapshot-test", scopes={"chat_write": True})["token"]
        limited = hub.runtime.devices.provision_device(name="read-only-test", scopes={"chat_write": False})["token"]
        rows = messages(161)
        self.assertEqual(cli.post_json(api, begin(rows), limited, "test")[0], 403)
        self.assertEqual(cli.post_json(base + "/api/chats/push", dict(begin(rows), mode="full",
                         messages=rows[:80], replace=True), auth, "test")[0], 409)
        sent = []
        network = cli.post_json

        def interrupted(url, data, **kwargs):
            if data.get("action") == "batch":
                seq = data["messages"][0]["seq"]
                sent.append(seq)
                if seq == 81 and len(sent) == 2:
                    raise ConnectionError("simulated disconnect")
            return network(url, data, **kwargs)

        def upload():
            cli.push_chat(hub=base, token=auth, source="codex", chat_id="demo", title="test",
                          project="demo", messages=rows, updated_at=1700000000, mode="full")

        with patch.object(cli, "post_json", interrupted):
            with self.assertRaises(ConnectionError):
                upload()
            self.assertEqual(hub.runtime.chats.list_chats()["total"], 0)
            upload()
            upload()
        self.assertEqual(sent, [1, 81, 81, 161])
        self.assertEqual(hub.runtime.chats.get_chat("demo")["message_count"], 161)

        def mcp(data):
            code, out = network(base + "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                "params": {"name": "chat_push_messages", "arguments": data}}, auth, "test")
            self.assertEqual(code, 200)
            self.assertFalse(out["result"]["isError"])
            return out["result"]["structuredContent"]

        start = mcp(begin(rows[:3], 1700000100))
        self.assertTrue(mcp(batch(start, rows[:3]))["complete"])
        self.assertEqual(hub.runtime.chats.get_chat("demo")["message_count"], 3)
