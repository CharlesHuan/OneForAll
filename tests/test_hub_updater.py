"""Offline tests: no real Docker, systemd, credentials or network needed."""
from __future__ import annotations

import base64
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import deploy
from scripts import hub_updater as u

OLD = "sha256:" + "1" * 64
NEW = "sha256:" + "2" * 64
JOB = {"id": "a"*32, "tag": "v1.2.3-clean.4", "version": "2.7.1", "commit": "b"*40}
ORIGIN = "https://example.org/demo/eva.git"


class HubUpdaterTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.stack.enter_context(patch.object(u, "ROOT", self.root))
        for name in ("inbox", "outbox", "units"):
            (self.root / name).mkdir()
        self.stack.enter_context(patch.object(u, "UNITS", self.root / "units"))
        self.job = dict(JOB)
        self.conf = {"spec": {"services": {"hub": {"image": u.LATEST, "volumes": [
            {"type": "volume", "target": "/data", "source": "hub_data"},
            {"type": "bind", "target": "/config", "source": "/operator", "read_only": True},
            *u.mounts()]}}, "volumes": {"hub_data": {"name": "test_data"}}},
            "verifier": OLD, "origin": ORIGIN, "home": str(self.root), "pip": "https://example.org/simple",
            "profile": {"repository": "demo/public", "provider": "github"}}
        self.operations = []
        self.failure = ""
        self.old = True
        self.stack.enter_context(patch.object(u, "command", side_effect=self.simulate))
        u.save("settings.json", self.conf)
        u.save("outbox/ready.json", {"enabled": True, "profile": self.conf["profile"]})
        u.save(u.REQUEST, self.job)
        (self.root / "hub.env").write_bytes(b"EVA_HUB_MEMORY_INTERNAL=0")

    def status(self):
        return json.loads((self.root / "outbox/status.json").read_bytes())

    def simulate(self, *args, **opts):
        def step(name):
            self.operations.append(name)
            if name == self.failure:
                raise subprocess.CalledProcessError(1, args)
        if args[0] == "systemctl":
            return b""
        if args[0] == "git":
            if "fetch" in args:
                self.assertEqual(args[-2:], (ORIGIN, "refs/tags/" + JOB["tag"]))
                step("fetch")
            if "rev-parse" in args:
                return (JOB["commit"] if self.failure != "tag" else "c" * 40).encode()
            if "archive" in args:
                return b"context"
            return b""
        self.assertEqual(args[0], "docker")
        if args[1] == "compose":
            spec = json.loads(opts["input"])
            self.assertEqual(set(spec["services"]), {u.SERVICE})
            self.assertNotIn("docker.sock", str(spec))
            if "ps" in args:
                return b"c"*64
            if "stop" in args:
                step("stop")
            if "up" in args:
                self.assertIn("--wait", args)
                step("start-old" if self.old else "start-new")
            if "run" in args:
                self.assertEqual(spec["services"]["hub"]["image"], u.CANDIDATE)
                step(args[-1])
            return b""
        if args[1] == "inspect":
            return json.dumps([{"Image": OLD if self.old else NEW, "State": {"Health": {"Status": "healthy"}},
                "Config": {"Labels": {"com.docker.compose.project": u.PROJECT,
                                      "com.docker.compose.service": u.SERVICE}},
                "Mounts": [{"Destination": "/config", "Source": "/operator", "Type": "bind", "RW": False},
                           *[{"Destination": v["target"], "Source": v["source"], "Type": "bind",
                              "RW": not v["read_only"]} for v in u.mounts()],
                           {"Destination": "/data", "Name": "test_data", "Type": "volume", "RW": True}]}]).encode()
        if args[1:3] == ("image", "tag"):
            if args[-1] == u.LATEST:
                self.old = args[-2] == OLD
            return b""
        if args[1:3] == ("image", "inspect"):
            return NEW.encode()
        if args[1] == "build":
            self.assertEqual(opts["input"], b"context")
            step("build")
            return b""
        if args[1] == "exec":
            if args[-1] == u.VERSION:
                return b"2.7.0" if self.old else b"2.7.1"
            step("health-old" if self.old else "health-new")
            return b"yes" if args[-1] == "paired" else b""
        self.assertEqual(args[1], "run")
        self.assertIn("--user=10001:10001", args)
        if args[-1] == u.VERIFY:
            self.assertIn(OLD, args)
            self.assertNotIn("--mount", args)
            self.assertNotIn("--volumes-from", args)
            self.assertIn("--read-only", args)
            self.assertEqual(json.loads(opts["input"]), self.conf["profile"])
            self.assertTrue((self.root/u.REQUEST).exists())
            if u.SERVICE == "relay":
                self.assertIn(self.status()["state"], ("checking", "updating"))
            else:
                self.assertEqual(self.status()["state"], "running")
            step("verify")
            return json.dumps(JOB).encode()
        self.assertIn("--network=none", args)
        if args[-1] == u.VERSION:
            return b"2.7.1" if self.failure != "wrong-version" else b"2.6.1"
        if args[-1].endswith("remote_relay,node_update"):
            step("probe")
        elif args[-1] == u.SNAPSHOT or args[-2:] == (u.SNAPSHOT, "relay"):
            step("snapshot")
            opts["stdout"].write(b"backup")
        elif args[-1] == u.RESTORE:
            self.assertEqual(opts["stdin"].read(), b"backup")
            self.assertIn("type=volume,src=test_data,dst=/data", args)
            step("restore")
        else:
            self.fail("Unexpected command")
        return b""

    def test_switch_only_after_signature_build_and_cold_backup(self):
        u.worker()
        self.assertEqual(self.operations, ["verify","fetch","build","check-setup","check-data",
                                           "stop","snapshot","start-new","health-new"])
        self.assertEqual(self.status()["state"], "succeeded")
        self.assertTrue((self.root / "backup/hub.env").is_file())
        self.assertFalse((self.root / u.PENDING).exists())
        self.assertFalse((self.root / u.REQUEST).exists())

    def test_bad_input_or_build_never_stops(self):
        for cause in ("verify", "tag", "fetch", "build", "check-data", "wrong-version"):
            with self.subTest(cause=cause):
                self.failure = cause
                u.update(self.conf, self.job)
                self.assertEqual(self.status()["state"], "failed")
                self.assertNotIn("stop", self.operations)
        for change in ({"version":"2.6.0"}, {"commit":"c"*40}, {"tag":"other"}):
            with self.subTest(change=change):
                self.operations.clear()
                u.update(self.conf, {**self.job, **change})
                self.assertEqual(self.status()["state"], "failed")
                self.assertNotIn("fetch", self.operations)
        for change in ({"id":"../../xx"}, {"argv":[]}, {"tag":"--help"}, {"version":"2.8..9"}):
            with self.assertRaises(ValueError):
                u.validate_request({**self.job, **change})
        for origin in ("file:///tmp/repo", "ext::helper", "https://user@example.org/org/repo", "/repo.git"):
            with self.assertRaises(ValueError):
                u.source_url(origin)

    def test_restore_after_failed_health_check(self):
        self.failure = "health-new"
        u.worker()
        self.assertEqual(self.operations[-4:], ["stop","restore","start-old","health-old"])
        self.assertEqual(self.status()["state"], "rolled_back")
        self.assertEqual(self.status()["stage"], "health")

    def test_full_backup_volume_never_starts_the_candidate(self):
        with patch.object(u.shutil, "disk_usage") as disk:
            disk.return_value.free = 0
            u.worker()
        self.assertEqual(self.operations[-2:], ["start-old", "health-old"])
        self.assertNotIn("start-new", self.operations)
        self.assertNotIn("restore", self.operations)
        self.assertEqual(self.status()["state"], "rolled_back")

    def test_status_write_error_does_not_prevent_recovery(self):
        self.failure = "health-new"
        report = u.report

        def failing_report(job, stage, state="running"):
            if stage == "rollback" or state == "rolled_back":
                raise OSError("No space left on device")
            report(job, stage, state)

        with patch.object(u, "report", failing_report):
            u.worker()
        self.assertEqual(self.operations[-3:], ["restore", "start-old", "health-old"])
        self.assertFalse((self.root / u.PENDING).exists())

    def test_backup_failure_restarts_original_without_rewriting_data(self):
        self.failure = "snapshot"
        u.worker()
        self.assertEqual(self.operations[-2:], ["start-old","health-old"])
        self.assertNotIn("restore", self.operations)
        self.assertEqual(self.status()["state"], "rolled_back")

    def test_power_failure_and_retry_recovery_use_old_image_and_backup(self):
        u.save(u.PENDING, {"job": JOB, "old": OLD, "version": "2.7.0", "restore": True, "stage": "switching"})
        (self.root / "backup").mkdir()
        (self.root / "backup/hub.tar").write_bytes(b"backup")
        self.failure = "restore"
        with self.assertRaises(subprocess.CalledProcessError):
            u.worker()
        self.assertEqual((self.status()["stage"], self.status()["state"]), ("rollback", "failed"))
        self.assertTrue((self.root/u.PENDING).exists())
        self.failure = ""
        u.worker()
        self.assertEqual(self.operations[-3:], ["restore","start-old","health-old"])
        self.assertFalse((self.root/u.PENDING).exists())
        self.assertEqual(self.status()["state"], "rolled_back")

    def select_node(self):
        fields = ("SERVICE", "ROOT", "UNIT", "PROJECT", "MAIL", "LATEST", "PREVIOUS", "TRUST",
                  "CANDIDATE", "VERSION")
        self.stack.enter_context(patch.multiple(u, **{k: getattr(u, k) for k in fields}))
        u.use_node()
        u.ROOT = self.root
        data = self.conf["spec"]["services"]["hub"]["volumes"][0]
        self.conf["spec"]["services"] = {"relay": {"image": u.LATEST, "volumes": [data, *u.mounts()]}}
        (self.root/"node.env").write_bytes(b"EVA_DOMAIN=relay.example.org")
        self.conf["envDigest"] = u.env_digest(self.root)
        u.save("settings.json", self.conf)

    def node_action(self, action="check", target=""):
        u.save(u.REQUEST, {"id": "a"*32, "action": action, "version": target})
        u.worker()
        return self.status()["state"]

    def test_node_queries_then_reverifies_and_only_recreates_relay(self):
        self.select_node()
        self.assertEqual(self.node_action(), "available")
        self.assertEqual(self.operations, ["verify"])
        self.assertEqual(self.node_action("upgrade", JOB["version"]), "succeeded")
        self.assertEqual(self.operations, ["verify", "verify", "fetch", "build", "probe",
                                           "stop", "snapshot", "start-new", "health-new"])
        self.assertTrue((self.root/"backup/node.env").is_file())
        self.assertFalse((self.root/"backup/hub.env").exists())
        self.assertEqual(self.node_action(), "current")
        self.assertFalse((self.root/"offer.json").exists())

    def test_node_no_stale_or_unverified_cutover(self):
        self.select_node()
        self.assertEqual(self.node_action("upgrade", JOB["version"]), "failed")
        self.assertEqual(self.node_action(), "available")
        self.assertEqual(self.node_action("upgrade", "9.9.9"), "failed")
        with patch.object(u.time, "time", return_value=1):
            u.node_request(self.conf, {"id":"a"*32, "action":"upgrade", "version":JOB["version"]})
        self.assertEqual(self.status()["state"], "failed")
        self.failure = "verify"
        self.assertEqual(self.node_action("upgrade", JOB["version"]), "failed")
        self.assertEqual(self.operations, ["verify", "verify"])
        self.assertNotIn("stop", self.operations)

    def test_node_rollback_includes_pairing_and_old_data(self):
        self.select_node()
        self.assertEqual(self.node_action(), "available")
        self.failure = "health-new"
        self.assertEqual(self.node_action("upgrade", JOB["version"]), "rolled_back")
        self.assertEqual(self.operations[-4:], ["stop", "restore", "start-old", "health-old"])
        self.assertFalse((self.root/u.PENDING).exists())

    def test_archive_roundtrip_and_failed_move_preserve_originals(self):
        folder = self.root/"files"
        data, settings = folder/"data", folder/"config"
        data.mkdir(parents=True)
        settings.mkdir()
        (data/"old.db").write_bytes(b"snapshot")
        (settings/"profile").write_bytes(b"initial")
        output = io.BytesIO()
        with patch.object(sys, "stdout", type("Stream", (), {"buffer": output})):
            snapshot = u.SNAPSHOT.replace("'/'+name", "str(folder/name)").replace("'/data'", "str(folder/'data')")
            exec(snapshot, {"folder": folder})  # noqa: S102 - fixed helper
        (data/"old.db").write_bytes(b"new")
        (data/"unique").write_bytes(b"keep")
        (settings/"profile").write_bytes(b"untouched")
        script = u.RESTORE.replace("pathlib.Path('/data')", "target")
        def restore():
            with patch.object(sys, "stdin", type("Stream", (), {"buffer": io.BytesIO(output.getvalue())})):
                exec(script, {"target": data})  # noqa: S102 - fixed helper
        rename = Path.rename
        def interrupted(p, dst):
            if p.parent.name == "data" and p.parent != data:
                raise OSError
            return rename(p, dst)
        with patch.object(Path, "rename", interrupted), self.assertRaises(OSError):
            restore()
        self.assertEqual(next(data.glob(".eva-recovery-*/failed/unique")).read_bytes(), b"keep")
        restore()
        self.assertEqual((data/"old.db").read_bytes(), b"snapshot")
        self.assertEqual((settings/"profile").read_bytes(), b"untouched")
        self.assertEqual(next(data.glob(".eva-recovery-*/failed/unique")).read_bytes(), b"keep")

    def test_on_demand_service_only_executes_pinned_worker(self):
        with patch.object(shutil, "which", return_value="/usr/bin/python3"):
            u.install_units()
        path = (u.UNITS/(u.UNIT+".path")).read_text()
        self.assertIn("PathExists="+str(self.root)+"/"+u.REQUEST, path)
        self.assertIn("PathExists="+str(self.root)+"/"+u.PENDING, path)
        service = (u.UNITS/(u.UNIT+".service")).read_text()
        self.assertIn("ExecStart=/usr/bin/python3 -I -B ", service)
        self.assertNotIn("request.json", service)
        self.assertEqual((self.root/"worker.py").read_bytes(), Path(u.__file__).read_bytes())

    def test_buildx_state_is_private_and_writable_under_read_only_home(self):
        for unit in ("eva-hub-updater", "eva-node-updater"):
            with self.subTest(unit=unit), patch.object(shutil, "which", return_value="/usr/bin/python3"):
                if unit == "eva-node-updater":
                    self.select_node()
                u.install_units()
                lines = (u.UNITS / (unit + ".service")).read_text().splitlines()
                self.assertIn("ProtectSystem=strict", lines)
                self.assertIn("ProtectHome=read-only", lines)
                self.assertIn("RuntimeDirectory=" + unit + "-buildx", lines)
                self.assertIn("RuntimeDirectoryMode=0700", lines)
                self.assertIn("Environment=BUILDX_CONFIG=/run/" + unit + "-buildx", lines)

    def test_compose_snapshot_reuses_settings_and_contains_only_hub(self):
        home = self.root/"operator"
        deploy.configure(home)
        fake = {"services": {"hub": {"build":{"args":{"EVA_PIP_INDEX_URL":self.conf["pip"]}},
                                     "profiles":["full"],"environment": {"EVA_HUB_MEMORY_INTERNAL":"1"}},
                              "basic-memory": {}}, "networks": {"default":{}}, "volumes": {}}
        with patch("scripts.deploy.shutil.which",return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout=json.dumps(fake).encode()
            result=deploy.compose(home,"updater-spec",guided=True)
        self.assertEqual(run.call_args.kwargs["env"]["EVA_HUB_MEMORY_URL"], deploy.MEMORY_URL)
        self.assertEqual(list(result["spec"]["services"]), ["hub"])
        self.assertNotIn("build",result["spec"]["services"]["hub"])

    def test_explicit_profile_requires_a_signed_channel(self):
        home = self.root / "config"
        channel = {"provider": "github", "repository": "demo/channel",
                   "publicKey": base64.b64encode(bytes(32)).decode()}
        with patch.object(deploy, "local_home", return_value=home):
            mounted = deploy.ensure_settings_dir(home) / "updates.json"
        self.assertEqual(mounted, home / "settings" / "updates.json")
        mounted.write_text(json.dumps(channel))
        self.assertEqual(u.select_profile(mounted), channel)
        mounted.write_text('{"provider":"disabled"}')
        with self.assertRaises(ValueError):
            u.select_profile(mounted)

    def test_first_trust_cannot_rotate_an_existing_pin_or_supply_a_url(self):
        job = {"id": JOB["id"], "action": "trust", "digest": "a"*64}
        u.save(u.REQUEST, job)
        u.worker()
        self.assertEqual(self.status()["state"], "failed")
        self.assertEqual(json.loads((self.root / "settings.json").read_bytes()), self.conf)
        u.save(u.REQUEST, {**job, "origin": "https://example.org/other/project"})
        with self.assertRaises(ValueError):
            u.worker()
        self.assertEqual(self.operations, [])

    def test_profile_changed_during_confirmation_does_not_commit(self):
        conf = {**self.conf, "profile": {}}
        conf["spec"]["services"]["hub"]["environment"] = {"EVA_HUB_UPDATES_FILE": "/config/updates.json"}
        u.save("settings.json", conf)
        u.save("outbox/ready.json", {"enabled": True, "profile": {}})
        job = {"id": JOB["id"], "action": "trust", "digest": "a"*64}
        u.save(u.REQUEST, job)
        with patch.object(u, "running", return_value=("hub", OLD)), patch.object(u, "command") as call:
            call.side_effect = [b'{"provider":"github"}', json.dumps(JOB).encode(), subprocess.CalledProcessError(1, [])]
            u.worker()
        self.assertEqual(call.call_args.args[-2], "/config/updates.json")
        self.assertEqual(self.status()["stage"], "trust_source")
        self.assertEqual(self.status()["state"], "failed")
        self.assertEqual(json.loads((self.root / "settings.json").read_bytes())["profile"], {})

    def test_reject_request_containing_commands_or_wrong_version(self):
        u.save(u.REQUEST, {**JOB, "argv":["unexpected"]})
        with self.assertRaises(ValueError):
            u.worker()
        self.assertEqual(self.operations, [])
        self.assertFalse((self.root/u.REQUEST).exists())
        u.save(u.REQUEST, {**JOB, "version":"2.7.0"})
        u.worker()
        self.assertEqual(self.status()["state"], "failed")
        self.assertEqual(self.operations, [])

    def test_untrusted_settings_drift_blocks_cutover(self):
        self.conf["envDigest"] = u.env_digest(self.root)
        (self.root/"hub.env").write_bytes(b"EVA_HUB_MEMORY_INTERNAL=1")
        u.update(self.conf, self.job)
        self.assertNotIn("stop", self.operations)
        self.assertEqual(self.status()["stage"], "checking")
        self.assertEqual(self.status()["state"], "failed")


if __name__ == "__main__":
    unittest.main()
