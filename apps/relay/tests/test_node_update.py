"""Real HTTP requests to a paired relay with an isolated, simulated host mailbox."""
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
from pathlib import Path
import secrets
import tempfile
import time
import unittest
from unittest.mock import patch

from relay import __version__, node, node_update
from relay.config import RelayConfig
from relay.db import Database
from relay.remote_relay import RemoteRelayServer
from relay.remote_relay_store import RemoteRelayStore


class TestNodeUpdate(unittest.TestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(node_update, "ROOT", home))
        self.request = home / "inbox/request.json"
        self.status = home / "outbox/status.json"
        self.request.parent.mkdir()
        self.status.parent.mkdir()
        self.ready = home / "outbox/ready.json"
        self.ready.write_text('{"enabled":true}')
        db = Database(home)
        db.initialize()
        self.store = RemoteRelayStore(db)
        self.store.set_account("owner", secrets.token_urlsafe(24))
        pair = node.pair(self.store, {"code": node.create_pair_code(self.store)})
        self.auth = "Bearer " + pair["management_token"]
        self.node_id = pair["node_id"]
        server = RemoteRelayServer(RelayConfig(data_dir=home), self.store)
        self.port = server.start(0)
        self.addCleanup(server.stop)
        self.latest = f"{int(__version__.split('.')[0]) + 1}.0.0"
        self.upgrade = {"action": "upgrade", "version": self.latest}

    def post(self, body, expected=200, suffix=""):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            headers = {"Content-Type": "application/json", "Authorization": self.auth}
            data = body if isinstance(body, bytes) else json.dumps(body)
            conn.request("POST", "/api/v1/node/update" + suffix, data, headers)
            response = conn.getresponse()
            self.assertEqual(response.status, expected)
            result = json.loads(response.read())
            if expected == 200:
                self.assertEqual(set(result), {"node_id", "version", "latest", "enabled", "stage", "state"})
                self.assertEqual(result["version"], __version__)
                self.assertEqual(result["node_id"], self.node_id)
            return result
        finally:
            conn.close()

    def publish(self, state, latest="", stage="ready", **extra):
        job_id = json.loads(self.request.read_bytes())["id"] if self.request.is_file() else secrets.token_hex(16)
        self.status.write_text(json.dumps(dict(id=job_id, state=state, stage=stage, latest=latest, **extra)))

    def test_check_upgrade_rollback_and_recheck(self):
        self.assertEqual(self.post({"action": "status"})["state"], "idle")
        self.post(self.upgrade, 409)
        self.assertEqual(self.post({"action": "check"})["state"], "checking")
        job = json.loads(self.request.read_bytes())
        self.assertEqual(set(job), {"id", "action", "version"})
        self.assertRegex(job["id"], "^[0-9a-f]{32}$")
        self.assertEqual((job["action"], job["version"]), ("check", ""))
        self.post({"action": "check"}, 409)
        self.publish("available", self.latest)
        self.post(self.upgrade, 409)  # Never replace even a completed job.
        self.assertEqual(job, json.loads(self.request.read_bytes()))
        self.request.unlink()
        self.post({"action": "upgrade", "version": __version__}, 409)
        self.assertEqual(self.post(self.upgrade)["state"], "updating")
        self.assertEqual(self.post({"action": "status"})["stage"], "queued")
        self.post(self.upgrade, 409)
        self.publish("updating", self.latest, "backup")
        self.assertEqual(self.post({"action": "status"})["stage"], "backup")
        self.publish("rolled_back", self.latest, "health")
        self.request.unlink()
        self.assertEqual(self.post({"action": "status"})["state"], "rolled_back")
        self.post(self.upgrade, 409)
        self.post({"action": "check"})
        self.publish("current", __version__)
        self.request.unlink()
        self.assertEqual(self.post({"action": "status"})["state"], "current")

    def test_reject_extra_or_ambiguous_fields_and_revoked_manager(self):
        for bad in ({}, {"action": "check", "version": ""}, {"action": "status", "path": "/tmp"},
                    {"action": "check", "url": "https://example.org"}, {"action": "upgrade"},
                    {**self.upgrade, "command": "ignored"}, {"action": ["check"]},
                    b'{"action":"check","action":"upgrade"}',
                    *({"action": "upgrade", "version": v} for v in (1, None, [], "1.0", "1.0.0+build"))):
            self.post(bad, 400)
        self.post({"action": "check"}, 400, "?version=2.0.0")
        with patch("relay.remote_relay._private_ip", return_value=False):
            self.post({"action": "check"}, 403)
        self.store.set_account("owner", secrets.token_urlsafe(24))
        self.post({"action": "check"}, 401)
        self.assertFalse(self.request.exists())

    def test_status_filter_expiry_and_storage_failure(self):
        self.publish("failed", stage="sensitive", reason="do not expose")
        self.assertEqual(self.post({"action": "status"})["stage"], "")
        self.publish("available", __version__)
        self.assertEqual(self.post({"action": "status"})["state"], "current")
        self.publish("available", self.latest)
        old = time.time() - node_update.OFFER_SECONDS - 1
        os.utime(self.status, (old, old))
        self.assertEqual(self.post({"action": "status"})["stage"], "expired")
        self.post(self.upgrade, 409)
        self.publish("checking")
        old = time.time() - node_update.JOB_SECONDS - 1
        os.utime(self.status, (old, old))
        self.assertEqual(self.post({"action": "status"})["stage"], "timeout")
        self.status.write_text('{"latest":"bad","latest":"2.0.0"}')
        self.assertEqual(self.post({"action": "status"})["state"], "failed")
        with patch("relay.node_update.os.link", side_effect=PermissionError):
            self.post({"action": "check"}, 503)
        self.assertFalse(list(self.request.parent.iterdir()))
        self.ready.write_text('{"enabled":"true"}')
        self.assertFalse(self.post({"action": "status"})["enabled"])
        self.post({"action": "check"}, 409)

    def test_concurrent_writers_publish_exactly_one_job(self):
        def try_check(_):
            try:
                return node_update.request({"action": "check"})["state"]
            except node_update.ApiError as error:
                return error.code
        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(try_check, range(8)))
        self.assertEqual(results.count("checking"), 1)
        self.assertEqual(results.count("UPDATE_BUSY"), 7)
        self.assertEqual(list(self.request.parent.iterdir()), [self.request])
        self.assertEqual(json.loads(self.request.read_bytes())["action"], "check")
