"""Publisher, atomic dual-client cache and read-only HTTP routes. No external network."""
from __future__ import annotations

import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from eva_hub.config import HubConfig
from eva_hub.git_releases import GitReleases, ReleaseAsset
from eva_hub.hub_update import HubUpdater, fetch_hub_release
from eva_hub.release_feed import APK_PACKAGE, CheckInProgress, MANIFEST, SIGNATURE, ReleaseFeed
from eva_hub.server import EvaHubServer, HubRuntime
from test_release_kit import kit

ROOT = Path(__file__).resolve().parents[3]
TAG = "v1.2.3"
SOURCE_URL = "https://forge.example.org/demo/source.git"
SOURCE_COMMIT = "a" * 40
WIN_FILES = {Path(name).name for name in kit()}


class TestReleaseFeed(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.apk = self.root / "app.apk"
        self.apk.write_bytes(b"test apk")
        self.archive = self.root / "EVA-Windows-client-kit-1.2.3-host-2.0.1-x64.zip"
        self.write_kit()
        self.key = Ed25519PrivateKey.generate()
        self.github = GitReleases("github", "sample/releases")
        self.home = GitReleases("gitea", "sample/downloads", "https://forge.example.org")
        self.data = self.root / "data"
        self.prepare = runpy.run_path(str(ROOT / "scripts/prepare-release.py"))["prepare"]
        self.attempts = []
        self.downloads = []
        self.count = 0

        def release(client, tag=None):
            self.attempts.append(tag)
            return self.tag, {f.name: ReleaseAsset(f.stat().st_size) for f in self.assets.iterdir()}

        def download(client, tag, name, asset, dest):
            self.assertEqual(tag, self.tag)
            self.assertEqual(asset.size, (self.assets / name).stat().st_size)
            self.downloads.append(name)
            if isinstance(dest, Path):
                shutil.copyfile(self.assets / name, dest)
            else:
                dest.write((self.assets / name).read_bytes())

        self.enterContext(patch.object(GitReleases, "download", download))
        self.enterContext(patch.object(GitReleases, "release", release))

    def write_kit(self, client=b"tray", version="1.2.3"):
        files = kit(client)
        name = "client_manifest.json"
        files[name] = json.dumps({**json.loads(files[name]), "version": version}).encode()
        with zipfile.ZipFile(self.archive, "w") as bundle:
            for name, payload in files.items():
                bundle.writestr(name, payload)

    def stage(self, client=None, *, signed=True, tag=TAG, code=123, **source):
        self.count += 1
        self.tag = tag
        output = self.root / str(self.count)
        # Simulate the export audit and Android SDK on the same staged APK.
        package = f"package: name='{APK_PACKAGE}' versionCode='{code}' versionName='1.2.{code}'\n"
        with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, stdout=package.encode())) as sdk:
            self.prepare(client or self.github, tag, self.apk, self.archive, self.root, output,
                         self.key if signed else None, **source)
            audit, signature, metadata = sdk.call_args_list
            self.assertEqual(audit.args[0][-3:-1], [str(ROOT / "scripts/check-clean.py"), "--apk"])
            self.assertIn("verify", signature.args[0])
            self.assertIn("badging", metadata.args[0])
            staged = Path(audit.args[0][-1])
            self.assertEqual(staged.parts[-3:], ("stage", "release", self.apk.name))
            for command in (audit, signature, metadata):
                self.assertTrue(command.kwargs["check"])
                self.assertEqual(Path(command.args[0][-1]), staged)
        self.assets = output / "release"
        self.config = output / "config" / "updates.json"
        self.downloads.clear()

    def load(self):
        return ReleaseFeed(self.config, self.data)

    def check_installer(self, client, signed):
        script = (self.assets / "EVA-Install.sh").read_bytes()
        self.assertLess(len(script), 16 * 1024)
        self.assertFalse(b"EVA_ARCHIVE" in script)
        for item in (f"repo={SOURCE_URL}", f"commit={SOURCE_COMMIT}", f"tag={self.tag}",
                     " clone ", "scripts/install.sh"):
            self.assertTrue(item.encode() in script, item)
        data = (self.assets / "updates.json").read_bytes()
        self.assertTrue(data == self.config.read_bytes())
        self.assertTrue(b"export EVA_INSTALL_PROFILE='" + data + b"'" in script)
        profile = json.loads(data)
        fields = {"provider", "repository"}
        if client.provider == "gitea":
            fields.add("server")
            self.assertEqual(profile["server"], client.origin)
        self.assertEqual(profile["provider"], client.provider)
        self.assertEqual(profile["repository"], client.repository)
        self.assertEqual(set(profile), fields | ({"publicKey"} if signed else {"releaseTag", "manifestSha256"}))

    def first_install(self):
        self.stage()
        feed = self.load()
        feed.check({})
        return feed

    def rewrite_manifest(self, change, sign=True):
        path = self.assets / MANIFEST
        obj = json.loads(path.read_bytes())
        change(obj)
        path.write_bytes(json.dumps(obj).encode())
        if sign:
            (self.assets / SIGNATURE).write_bytes(self.key.sign(path.read_bytes()))

    def start(self):
        server = EvaHubServer(HubConfig(data_dir=self.data, updates_file=self.config,
                                        web_port=0, mcp_port=0, use_tls=False))
        _, self.port = server.start()
        self.addCleanup(server.stop)
        return server.runtime

    def get(self, path, headers=None, expected=200):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("GET", path, headers=headers or {})
            response = conn.getresponse()
            self.assertEqual(response.status, expected)
            return response.read()
        finally:
            conn.close()

    def test_default_release_needs_no_source_checkout_or_installer(self):
        self.stage()
        self.assertEqual({p.name for p in self.assets.iterdir()},
                         WIN_FILES | {self.apk.name, self.archive.name, MANIFEST, SIGNATURE, "updates.json"})
        with zipfile.ZipFile(self.archive) as archive:
            for path in archive.namelist():
                self.assertEqual((self.assets / Path(path).name).read_bytes(), archive.read(path))
        self.assertTrue((self.assets / "updates.json").read_bytes() == self.config.read_bytes())

    def test_hub_offer_is_signed_independently_and_never_accepts_browser_commands(self):
        self.stage(self.home, hub_commit=SOURCE_COMMIT, hub_notes="Release notes")
        profile = json.loads(self.config.read_bytes())
        root = self.root / "mail"
        updater = HubUpdater(root)
        updater.outbox.mkdir(parents=True)
        updater.request.parent.mkdir()
        ready = updater.outbox / "ready.json"
        ready.write_text(json.dumps({"enabled": True, "profile": profile}))
        self.assertFalse(self.downloads)
        def check():
            updater.check()
            for _ in range(250):
                if not updater.status()["checking"]:
                    return updater.status()
                time.sleep(0.01)
            self.fail("check did not finish")
        with patch("eva_hub.hub_update.__version__", "1.0.0"):
            info = check()
            self.assertTrue(info["available"])
            self.assertNotIn("publicKey", json.dumps(info))
            self.assertEqual(self.downloads, ["hub.json", "hub.json.sig"])
            selection = dict(version=info["latest"], tag=info["tag"])
            for change in (dict(command="anything"), dict(version="9.0.1"), dict(tag="v2")):
                with self.assertRaises(ValueError):
                    updater.apply({**selection, **change})
            job = updater.apply(selection)
            self.assertEqual(json.loads(updater.request.read_bytes()), dict(selection, commit=SOURCE_COMMIT, id=job))
            self.assertEqual(updater.status()["job"]["state"], "running")
            with self.assertRaises(RuntimeError):
                updater.apply(selection)
        updater.request.unlink()
        self.assertFalse(check()["available"])
        with self.assertRaises(ValueError):
            updater.apply(selection)
        (self.assets / "hub.json").write_bytes((self.assets / "hub.json").read_bytes() + b" ")
        self.assertEqual(check()["issue"], "verification")
        with self.assertRaises(ValueError):
            fetch_hub_release(dict(provider="disabled"))
        ready.unlink()
        self.assertFalse(updater.status()["enabled"])

    def test_incomplete_source_settings_do_not_publish_a_partial_release(self):
        for source in ({"source_url": SOURCE_URL}, {"source_commit": SOURCE_COMMIT}):
            with self.subTest(setting=next(iter(source))):
                with self.assertRaises(ValueError):
                    self.stage(**source)
                self.assertFalse((self.root / str(self.count)).exists())

    def test_same_binaries_three_sources_and_no_legacy_metadata(self):
        caches = set()
        for client in (self.github, self.home, GitReleases("gitee", self.github.repository)):
            self.stage(client, source_url=SOURCE_URL, source_commit=SOURCE_COMMIT)
            feed = self.load()
            caches.add(feed.cache)
            self.assertEqual({p.name for p in self.assets.iterdir()},
                             WIN_FILES | {self.apk.name, self.archive.name, MANIFEST, SIGNATURE, "EVA-Install.sh", "updates.json"})
            self.check_installer(client, True)
            self.assertEqual(list(self.config.parent.iterdir()), [self.config])
            self.assertFalse(feed.current or feed.android or feed.current_tag or feed.open_apk())
            feed.check({})
            self.assertIsNone(self.attempts[-1])
            self.assertNotIn("EVA-Install.sh", self.downloads)
            self.assertNotIn("updates.json", self.downloads)
            self.assertEqual(feed.current_tag, TAG)
            self.assertEqual(feed.android, {
                "version": "1.2.123", "version_code": 123, "size_bytes": self.apk.stat().st_size,
                "sha256": hashlib.sha256(self.apk.read_bytes()).hexdigest(), "artifact_name": self.apk.name,
            })
            self.assertEqual(feed.apk_path.read_bytes(), self.apk.read_bytes())
            self.assertEqual((feed.current / "EVA-Hub-Connect.exe").read_bytes(), b"tray")
        self.assertEqual(len(caches), 3)

    def test_gitee_hub_release_is_signed_and_bound_to_the_provider(self):
        self.stage(GitReleases("gitee", self.github.repository), hub_commit=SOURCE_COMMIT)
        profile = json.loads(self.config.read_bytes())
        self.assertEqual(fetch_hub_release(profile)["commit"], SOURCE_COMMIT)
        with self.assertRaisesRegex(ValueError, "Invalid Hub release"):
            fetch_hub_release({**profile, "provider": "github"})
        (self.assets / "hub.json.sig").write_bytes(bytes(64))
        with self.assertRaisesRegex(ValueError, "Untrusted"):
            fetch_hub_release(profile)

    def test_repeated_checks_skip_payloads_and_offline_http_reads_never_contact_remote(self):
        feed = self.first_install()
        feed.check({})
        self.assertEqual(self.attempts, [None, None])
        for file in (self.apk, self.archive):
            self.assertEqual(self.downloads.count(file.name), 1)
        with patch.object(GitReleases, "release", side_effect=OSError("offline")) as release:
            restored = self.load()
            self.assertEqual(restored.current, feed.current)
            self.assertEqual(restored.android, feed.android)
            runtime = self.start()
            self.assertEqual(runtime.release_status()["tag"], TAG)
            items = json.loads(self.get("/api/releases/manifest", {"X-EVA-Update-Check": "1"}))
            for kind, payload in (("client", b"tray"), ("remote", b"host"), ("runtime", b"node")):
                self.assertTrue(items[kind]["available"])
                self.assertEqual(self.get(items[kind]["download_path"]), payload)
            self.get("/download/eva-remote.apk", expected=401)
            session = runtime.create_session("127.0.0.1")
            self.assertEqual(self.get("/download/eva-remote.apk", {"Cookie": "evahub_sid=" + session}),
                             self.apk.read_bytes())
            release.assert_not_called()
            with self.assertRaises(OSError):
                restored.check({})
            self.assertEqual(restored.android, feed.android)

    def test_busy_check_does_not_block_cached_reads(self):
        feed = self.first_install()
        with feed._lock:
            with self.assertRaises(CheckInProgress):
                feed.check({})
            with feed.open_apk() as apk:
                self.assertEqual(apk.read(), self.apk.read_bytes())
        self.assertEqual(len(self.attempts), 1)

    def test_invalid_signature_wrong_repository_and_tag_never_activate(self):
        self.stage(self.home)
        feed = self.load()
        self.rewrite_manifest(lambda obj: obj.update(repository="other/releases"), sign=False)
        with self.assertRaisesRegex(ValueError, "signature"):
            feed.check({})
        self.rewrite_manifest(lambda obj: None)
        with self.assertRaisesRegex(ValueError, "identity"):
            feed.check({})
        self.rewrite_manifest(lambda obj: obj.update(repository=self.home.repository, tag="v0"))
        with self.assertRaisesRegex(ValueError, "identity"):
            feed.check({})
        self.assertFalse(feed.marker.exists())

    def test_pinned_profile_binds_tag_and_both_payloads(self):
        self.stage(self.home, signed=False, source_url=SOURCE_URL, source_commit=SOURCE_COMMIT)
        self.check_installer(self.home, False)
        feed = self.load()
        self.assertFalse((self.assets / SIGNATURE).exists())
        for file in (self.archive, self.apk, self.assets / MANIFEST):
            asset = self.assets / file.name
            original = asset.read_bytes()
            asset.write_bytes(bytes([original[0] ^ 1]) + original[1:])
            with self.assertRaisesRegex(ValueError, "integrity"):
                feed.check({})
            self.assertFalse(feed.marker.exists())
            asset.write_bytes(original)
        # A failed fetch does not impose a cooldown on explicit retries.
        feed.check({})
        self.assertEqual(self.attempts, [TAG] * 4)
        self.assertEqual(self.load().android, feed.android)

    def test_incomplete_or_malformed_releases_fail_before_downloading_packages(self):
        for change in (
            lambda obj: obj.pop("android"),
            lambda obj: obj["android"].update(packageId="another.app"),
            lambda obj: obj["android"].update(versionCode=True),
            lambda obj: obj["windows"].update(sizeBytes=True),
            lambda obj: obj["android"].update(name="../app.apk"),
            lambda obj: obj["android"].update(sizeBytes=251 << 20),
            lambda obj: obj["windows"].update(files={}),
        ):
            self.stage()
            self.rewrite_manifest(change)
            with self.assertRaises(ValueError):
                self.load().check({})
            self.assertEqual(self.downloads, [MANIFEST, SIGNATURE])
        self.stage()
        (self.assets / self.apk.name).unlink()
        with self.assertRaises(ValueError):
            self.load().check({})
        self.assertEqual(self.downloads, [MANIFEST, SIGNATURE])

    def test_pin_rotation_never_serves_an_older_pin_or_refetches_unchanged_kit(self):
        self.stage(self.home, signed=False)
        old = self.load()
        old.check({})
        self.apk.write_bytes(b"another apk")
        self.stage(self.home, signed=False, tag="v1.2.4", code=124)
        changed = self.load()
        self.assertIsNone(changed.current)
        self.assertIsNone(changed.open_apk())
        changed.check({})
        self.assertEqual(changed.current_tag, "v1.2.4")
        self.assertEqual(self.downloads, [MANIFEST, self.apk.name])
        self.assertEqual(self.load().android, changed.android)
        self.assertEqual(self.attempts, [TAG, "v1.2.4"])

    def test_failed_console_profile_commit_keeps_previous_pin_after_restart(self):
        self.stage(self.home, signed=False)
        self.load().check({})
        cfg = HubConfig(data_dir=self.data)
        shutil.copyfile(self.config, cfg.console_updates_path)
        runtime = HubRuntime(cfg)
        old = runtime.remote.release_feed.current
        self.apk.write_bytes(b"next apk")
        self.stage(self.home, signed=False, tag="v1.2.4", code=124)
        replace = os.replace

        def fail_commit(src, dest):
            if dest == cfg.console_updates_path:
                raise OSError("storage failure")
            replace(src, dest)

        with patch("os.replace", side_effect=fail_commit), self.assertRaises(OSError):
            runtime._verify_source(self.config.read_bytes(), {})
        self.assertEqual(ReleaseFeed(cfg.effective_updates_file, self.data).current, old)

    def test_rejects_android_downgrade_on_new_repository(self):
        self.stage(self.home, code=122)
        with self.assertRaisesRegex(ValueError, "downgrade"):
            self.load().check({"android": {"version_code": 123, "sha256": "a"*64}})
        self.assertIsNone(self.load().current)

    def test_old_single_platform_profiles_rejected_and_disabled_mode_is_idle(self):
        self.config = self.root / "settings.json"
        for field in ({"kitTag": TAG, "kitSha256": "a" * 64}, {"releaseTag": TAG}):
            self.config.write_text(json.dumps({"provider": "github", "repository": "test/repo", **field}))
            with self.assertRaises(ValueError):
                self.load()
        self.config.write_text('{"provider":"disabled"}')
        feed = self.load()
        feed.check({})
        self.assertTrue(feed.disabled)
        self.assertIsNone(feed.open_apk())
        self.assertFalse(self.data.exists())
        self.assertFalse(self.attempts)

    def test_pair_is_atomic_and_failed_attempts_leave_no_unpublished_directories(self):
        feed = self.first_install()
        old = feed.current
        original = feed.marker.read_bytes()
        self.write_kit(b"next", "1.2.4")
        self.apk.write_bytes(b"updated")
        self.stage(tag="v1.2.4", code=124)
        (self.assets / self.apk.name).write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "APK integrity"):
            feed.check({})
        self.assertEqual(feed.current, old)
        self.assertEqual(feed.apk_path.read_bytes(), b"test apk")
        (self.assets / self.apk.name).write_bytes(self.apk.read_bytes())
        with patch("eva_hub.release_feed.os.replace", side_effect=OSError), self.assertRaises(OSError):
            feed.check({})
        self.assertEqual(feed.marker.read_bytes(), original)
        self.assertEqual(self.load().current, old)
        self.assertEqual(set(feed.cache.iterdir()), {old.parent, feed.marker})
        feed.check({})
        self.assertEqual(feed.current_tag, "v1.2.4")
        self.assertEqual(feed.android["version_code"], 124)
        self.assertEqual((feed.current / "EVA-Hub-Connect.exe").read_bytes(), b"next")

    def test_downgrade_and_replaced_version_are_refused(self):
        feed = self.first_install()
        self.apk.write_bytes(b"changed")
        self.stage(tag="v1.2.4", code=122)
        with self.assertRaisesRegex(ValueError, "downgrade"):
            feed.check({})
        self.stage(tag="v1.2.4", code=123)
        with self.assertRaisesRegex(ValueError, "downgrade"):
            feed.check({})
        self.stage(tag="v1.2.4", code=124)
        with self.assertRaisesRegex(ValueError, "downgrade"):
            feed.check({"runtime": {"available": True, "version": "24.10.0"}})
        self.write_kit(b"old", "1.2.2")
        self.stage(tag="v1.2.4", code=124)
        with self.assertRaisesRegex(ValueError, "downgrade"):
            self.load().check({})
        self.stage(tag=TAG, code=124)
        with self.assertRaisesRegex(ValueError, "immutable"):
            feed.check({})
        self.assertEqual(self.load().current_tag, TAG)

    def test_only_changed_payloads_download_and_retention_is_bounded(self):
        feed = self.first_install()
        for version in (124, 125, 126):
            self.apk.write_bytes(str(version).encode())
            self.stage(tag=f"v{version}", code=version)
            feed.check({})
            self.assertEqual(self.downloads, [MANIFEST, SIGNATURE, self.apk.name])
            self.assertEqual(len(list(feed.cache.iterdir())), 3)  # marker and two pairs
            self.assertFalse(list(feed.cache.rglob("*.zip.tmp")))
        self.write_kit(b"updated", "1.2.4")
        self.stage(tag="v127", code=126)
        feed.check({})
        self.assertEqual(self.downloads, [MANIFEST, SIGNATURE, self.archive.name])
        self.assertEqual(self.load().current_tag, "v127")

    def test_offline_cache_checks_apk_and_authenticated_component_metadata(self):
        feed = self.first_install()
        feed.apk_path.write_bytes(b"fake apk")
        self.assertIsNone(feed.open_apk())
        with self.assertRaisesRegex(ValueError, "integrity"):
            self.load()
        feed.apk_path.write_bytes(self.apk.read_bytes())
        for name, payload in kit(b"replacement").items():
            (feed.current / name).write_bytes(payload)
        with self.assertRaisesRegex(ValueError, "integrity"):
            self.load()

    def test_invalid_apk_never_leaves_publisher_output(self):
        target = self.root / "rejected"
        for step, name in enumerate(("check-clean", "verify", "badging")):
            results = [subprocess.CompletedProcess([], 0)] * step + [subprocess.CalledProcessError(1, name)]
            with self.subTest(name=name), patch("subprocess.run", side_effect=results):
                with self.assertRaises(subprocess.CalledProcessError):
                    self.prepare(self.github, TAG, self.apk, self.archive, self.root, target, self.key)
                self.assertFalse(target.exists())

    def test_unknown_settings_block_checks_without_disabling_hub(self):
        self.config = self.root / "updates.json"
        self.config.write_text('{"provider":"github","unknown":"field"}')
        with patch.dict(os.environ, EVA_HUB_UPDATES_FILE=str(self.config)):
            self.assertEqual(HubConfig.from_env().updates_file, self.config)
        runtime = self.start()
        self.get("/api/bootstrap/state")
        self.get("/api/releases/manifest")
        self.assertTrue(runtime.release_config_error)
        self.assertFalse(self.attempts)
