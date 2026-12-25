"""How long the registration of a computer lasts, and how the computer gets back in."""
from __future__ import annotations

import secrets
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps/relay"))

from relay import node, remote_relay_store
from relay.config import RelayConfig
from relay.db import Database
from relay.remote_relay import initialize_relay_store
from relay.remote_relay_store import ApiError

DAY = 86_400_000
MINUTE = 1 / 1440


class TestHostGrants(unittest.TestCase):
    def setUp(self):
        cfg = RelayConfig(data_dir=Path(self.enterContext(tempfile.TemporaryDirectory())))
        db = Database(cfg.data_dir)
        db.initialize()
        self.store = initialize_relay_store(db, cfg)
        self.store.set_account("mobile", secrets.token_urlsafe(25))
        self.day = 0
        start = time.time_ns() // 1_000_000
        self.enterContext(patch.object(remote_relay_store, "_now_ms", lambda: start + round(self.day * DAY)))

    def descriptor(self, role="host", **changes):
        return {"deviceId": str(uuid.uuid4()), "role": role, "name": "Test", "platform": "win32",
                "identityKey": secrets.token_urlsafe(32), "clientVersion": "1.0", **changes}

    def register(self, hub_id, device):
        return self.store.register_with_code(self.store.issue_register_code(hub_id)["code"], device)

    def assertRefused(self, code, call, *args):
        with self.assertRaises(ApiError) as error:
            call(*args)
        self.assertEqual(error.exception.code, code)

    def hub_id(self, device):
        with self.store.db.connect() as db:
            return tuple(db.execute("SELECT hub_device_id,revoked FROM relay_devices WHERE device_id=?",
                                    (device["deviceId"],)).fetchone())

    def test_computer_in_use_stays_registered(self):
        device = self.descriptor()
        pair = self.register("hub-1", device)
        for self.day in range(1, 100):
            pair = self.store.refresh(device["deviceId"], pair["refreshToken"])
        self.assertTrue(self.store.has_active_host_for_hub_device("hub-1"))
        # A computer refreshes hourly. Used tokens must not pile up until the relay's limit refuses everyone.
        with self.store.db.connect() as db:
            self.assertLessEqual(db.execute("SELECT count(*) FROM relay_tokens").fetchone()[0], 3)
        self.day += 29
        pair = self.store.refresh(device["deviceId"], pair["refreshToken"])
        self.day += 31
        self.assertRefused("TOKEN_EXPIRED", self.store.refresh, device["deviceId"], pair["refreshToken"])
        self.assertFalse(self.store.has_active_host_for_hub_device("hub-1"))

    def test_phone_signs_in_again_after_30_days(self):
        phone = self.descriptor("client")
        pair = self.store.register(phone)
        end = pair["refreshTokenExpiresAt"]
        for self.day in range(1, 30):
            pair = self.store.refresh(phone["deviceId"], pair["refreshToken"])
            self.assertEqual(pair["refreshTokenExpiresAt"], end)
        self.day = 30
        self.assertRefused("TOKEN_EXPIRED", self.store.refresh, phone["deviceId"], pair["refreshToken"])

    def test_lost_reply_is_repeated_until_the_successor_is_used(self):
        for role in ("host", "client"):
            with self.subTest(role=role):
                self.day = 0
                device = self.descriptor(role)
                first = self.store.register(device)["refreshToken"]
                self.day = 3
                second = self.store.refresh(device["deviceId"], first)
                self.day = 5
                again = self.store.refresh(device["deviceId"], first)
                self.assertEqual((again["refreshToken"], again["refreshTokenExpiresAt"]),
                                 (second["refreshToken"], second["refreshTokenExpiresAt"]))
                self.store.refresh(device["deviceId"], second["refreshToken"])
                self.assertRefused("AUTH_INVALID", self.store.refresh, device["deviceId"], first)

    def test_lost_reply_is_repeated_after_the_clock_was_set_back(self):
        device = self.descriptor()
        first = self.register("hub-1", device)["refreshToken"]
        self.day = -1 / 12
        second = self.store.refresh(device["deviceId"], first)
        self.day = 1
        self.assertEqual(self.store.refresh(device["deviceId"], first)["refreshToken"], second["refreshToken"])

    def test_credentials_that_never_arrived_do_not_keep_a_computer_out(self):
        device = self.descriptor()
        active = lambda: self.store.has_active_host_for_hub_device("hub-1")
        # The reply to the registration gets lost, so the computer never says hello.
        self.register("hub-1", device)
        self.day = MINUTE
        self.assertTrue(active())
        self.day = 3 * MINUTE
        self.assertFalse(active())
        pair = self.register("hub-1", device)
        self.store.touch(device["deviceId"])
        self.day = 20
        self.assertTrue(active())
        # The reply to a refresh gets lost. The computer can ask again until the token it has runs out.
        self.store.refresh(device["deviceId"], pair["refreshToken"])
        self.day = 29
        self.assertTrue(active())
        self.day = 31
        self.assertRefused("TOKEN_EXPIRED", self.store.refresh, device["deviceId"], pair["refreshToken"])
        self.assertFalse(active())
        # Nothing got lost, the computer was just away for the same time.
        pair = self.register("hub-1", device)
        self.day += 20
        self.store.refresh(device["deviceId"], pair["refreshToken"])
        self.store.touch(device["deviceId"])
        self.day += 11
        self.assertTrue(active())

    def test_password_change_and_absence_leave_no_usable_registration(self):
        device = self.descriptor()
        self.register("hub-1", device)
        self.assertTrue(self.store.has_active_host_for_hub_device("hub-1"))
        self.store.set_account("mobile", secrets.token_urlsafe(25))
        self.assertFalse(self.store.has_active_host_for_hub_device("hub-1"))
        self.register("hub-1", device)
        self.assertTrue(self.store.has_active_host_for_hub_device("hub-1"))
        self.day = 31
        self.assertFalse(self.store.has_active_host_for_hub_device("hub-1"))

    def test_node_offers_a_new_code_when_the_credentials_ran_out(self):
        manager = "Bearer " + node.pair(self.store, {"code": node.create_pair_code(self.store)})["management_token"]
        body = {"allowed_device_ids": ["hub-1"], "request_device_id": "hub-1"}
        device = self.descriptor()
        self.store.register_with_code(node.sync(self.store, manager, body)["register_code"], device, require_node=True)
        # As long as the reply may still arrive there is no second code. The Hub learns that nothing is proven yet.
        reply = node.sync(self.store, manager, body)
        self.assertEqual((reply["registered_device_ids"], reply["register_code"]), (["hub-1"], ""))
        self.assertEqual(reply["unconfirmed_device_ids"], ["hub-1"])
        self.store.touch(device["deviceId"])
        reply = node.sync(self.store, manager, body)
        self.assertEqual((reply["registered_device_ids"], reply["unconfirmed_device_ids"]), (["hub-1"], []))
        self.day = 31
        reply = node.sync(self.store, manager, body)
        self.assertEqual((reply["registered_device_ids"], reply["registered"]), ([], False))
        pair = self.store.register_with_code(reply["register_code"], device, require_node=True)
        self.assertEqual(node.sync(self.store, manager, body)["registered_device_ids"], ["hub-1"])
        # A Host that uses its credentials has them, also before it says hello.
        self.store.refresh(device["deviceId"], pair["refreshToken"])
        self.assertEqual(node.sync(self.store, manager, body)["unconfirmed_device_ids"], [])

    def test_node_continues_a_registration_only_when_the_hub_says_so(self):
        manager = "Bearer " + node.pair(self.store, {"code": node.create_pair_code(self.store)})["management_token"]
        device = self.descriptor()

        def sync(*allowed, request="", **more):
            return node.sync(self.store, manager, {"allowed_device_ids": list(allowed), "request_device_id": request, **more})

        def enroll(hub_id, device=device, **more):
            code = sync(*{"hub-9", hub_id}, request=hub_id, force=True, **more)["register_code"]
            return self.store.register_with_code(code, device, require_node=True)
        other = self.descriptor()
        enroll("hub-9", other)
        enroll("hub-1")
        for hosts in (device["deviceId"], [""], [1], ["hub-1"], [device["deviceId"]] * 257):
            self.assertRefused("INVALID_MESSAGE", lambda: sync("hub-1", request="hub-1", request_host_ids=hosts))
        self.assertRefused("INVALID_MESSAGE", lambda: sync("hub-1", request_host_ids=[device["deviceId"]]))
        # Paused or revoked? Only the Hub knows, so another enrollment cannot take the registration over.
        sync("hub-2", "hub-9")
        self.assertRefused("DEVICE_REVOKED", enroll, "hub-2")
        self.assertRefused("DEVICE_REVOKED", lambda: enroll("hub-2", request_host_ids=[str(uuid.uuid4())]))
        self.assertEqual(self.hub_id(device), ("hub-1", 2))
        # It is the same computer. A registration in use stays with its own enrollment.
        pair = enroll("hub-2", request_host_ids=[device["deviceId"], other["deviceId"]])
        self.assertEqual((self.hub_id(device), self.hub_id(other)), (("hub-2", 0), ("hub-9", 0)))
        self.store.authenticate(pair["accessToken"])
        # Revoked on the relay itself: this is no suspension that a Hub grant could undo.
        self.store.revoke(device["deviceId"])
        self.assertRefused("DEVICE_REVOKED", lambda: enroll("hub-3", request_host_ids=[device["deviceId"]]))

    def test_new_identity_replaces_an_unusable_one_on_a_node(self):
        manager = "Bearer " + node.pair(self.store, {"code": node.create_pair_code(self.store)})["management_token"]
        invalidated = []
        self.store.on_invalidate = invalidated.append

        def enroll(device):
            code = node.sync(self.store, manager, {"allowed_device_ids": ["hub-1"], "request_device_id": "hub-1",
                                                   "force": True})["register_code"]
            return self.store.register_with_code(code, device, require_node=True)
        former, fresh = self.descriptor(), self.descriptor()
        pair = enroll(former)
        # The data of the engine are lost, but its former identity could still return.
        self.assertRefused("PEER_IDENTITY_MISMATCH", enroll, fresh)
        self.store.authenticate(pair["accessToken"])
        self.day = 31
        invalidated.clear()
        enroll(fresh)
        self.assertEqual((self.hub_id(former), self.hub_id(fresh)), (("hub-1", 2), ("hub-1", 0)))
        self.assertEqual(sorted(invalidated), sorted([former["deviceId"], fresh["deviceId"]]))
        self.assertRefused("PEER_IDENTITY_MISMATCH", enroll, former)

    def test_new_enrollment_continues_its_suspended_registration(self):
        device = self.descriptor()
        self.register("hub-1", device)
        # Someone else's grant never takes over a registration in use.
        self.assertRefused("PEER_IDENTITY_MISMATCH", self.register, "hub-2", device)
        with self.store.db.transaction() as db:
            self.assertEqual(self.store.suspend_hub_hosts(db, "hub-1", device["deviceId"]), [device["deviceId"]])
        self.assertRefused("DEVICE_REVOKED", self.store.register, device)
        # A relay that knows nothing about the enrollments keeps the registration for its computer.
        self.assertRefused("DEVICE_REVOKED", self.register, "hub-2", device)
        self.assertEqual(self.hub_id(device), ("hub-1", 2))
        self.enterContext(patch.object(self.store, "may_continue", lambda conn, *ids: ids == ("hub-1", "hub-2")))
        self.assertRefused("DEVICE_REVOKED", self.register, "hub-3", device)
        self.assertRefused("PEER_IDENTITY_MISMATCH", self.register, "hub-2",
                           dict(device, identityKey=secrets.token_urlsafe(32)))
        pair = self.register("hub-2", device)
        self.assertEqual(self.hub_id(device), ("hub-2", 0))
        self.store.authenticate(pair["accessToken"])
        self.assertRefused("PEER_IDENTITY_MISMATCH", self.register, "hub-1", device)
        # Revoked from the phone or on the relay itself: no Hub grant may undo that.
        self.store.revoke(device["deviceId"])
        for hub_id in ("hub-2", "hub-3"):
            self.assertRefused("DEVICE_REVOKED", self.register, hub_id, device)


if __name__ == "__main__":
    unittest.main()
