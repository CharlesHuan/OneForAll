"""Tests for atomic Windows release-kit ingestion. All assets are synthetic."""
from __future__ import annotations

import concurrent.futures
import hashlib
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile

from eva_hub.release_kit import install_kit, read_components


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def kit(client: bytes = b"tray") -> dict[str, bytes]:
    files = {"LICENSE.txt": b"notice", "runtime/Node-LICENSE.txt": b"notice"}
    for manifest, name, payload, version in (
        ("client_manifest.json", "EVA-Hub-Connect.exe", client, "1.2.3"),
        ("remote/remote_manifest.json", "remote/eva-remote-bundle.zip", b"host", "2.0.1"),
        ("runtime/runtime_manifest.json", "runtime/node-win-x64.zip", b"node", "24.1.0"),
    ):
        data = {"version": version, "download_path": "/download/" + name}
        if name.endswith(".exe"):
            data.update(exe_sha256=digest(payload).upper(), exe_size=len(payload))
        else:
            data.update(artifact_name=Path(name).name, sha256=digest(payload), size_bytes=len(payload))
        if name.startswith("runtime/"):
            data.update(arch="x64", component="node_win_x64")
        files[manifest] = json.dumps(data).encode()
        files[name] = payload
    return files


class TestReleaseKit(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = self.root / "cache"
        self.archive = self.root / "kit.zip"

    def write(self, files, extra=()) -> str:
        with zipfile.ZipFile(self.archive, "w", compression=zipfile.ZIP_DEFLATED) as z:
            for name, payload in files.items():
                z.writestr(name, payload)
            for name, payload in extra:
                z.writestr(name, payload)
        return digest(self.archive.read_bytes())

    def test_repeated_concurrent_install_and_versions(self):
        files = kit()
        sha = self.write(files, [("remote/", b""), ("runtime/", b"")])
        target = self.cache / sha
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            paths = list(pool.map(lambda key: install_kit(self.archive, self.cache, key),
                                  [sha.upper(), sha, sha]))
        self.assertEqual(paths, [target] * 3)
        self.assertEqual(read_components(target), {"client": "1.2.3", "remote": "2.0.1", "runtime": "24.1.0"})
        self.assertEqual({p.relative_to(target).as_posix(): p.read_bytes()
                          for p in target.rglob("*") if p.is_file()}, files)
        self.assertEqual(list(self.cache.iterdir()), [target])

    def test_reject_traversal_duplicates_links_and_large_metadata(self):
        link = zipfile.ZipInfo("LICENSE.txt")
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        reparse = zipfile.ZipInfo("LICENSE.txt")
        reparse.external_attr = stat.FILE_ATTRIBUTE_REPARSE_POINT
        files = kit()
        del files["LICENSE.txt"]
        for name in ("../escape", "runtime/../../escape", "runtime\\Node-LICENSE.txt",
                     "unrelated.txt", "client_manifest.json", "CLIENT_MANIFEST.JSON",
                     "runtime/node-win-x64.zip:data", link, reparse):
            with self.subTest(name=name), warnings.catch_warnings():
                warnings.filterwarnings("ignore", message="Duplicate name")
                sha = self.write(files, [(name, b"x")])
                with self.assertRaises(ValueError):
                    install_kit(self.archive, self.cache, sha)
                self.assertEqual(list(self.cache.iterdir()), [])
        self.assertFalse((self.root / "escape").exists())
        sha = self.write({**files, "client_manifest.json": b" " * 65537})
        with self.assertRaises(ValueError):
            install_kit(self.archive, self.cache, sha)
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_each_component_and_manifest_must_match(self):
        for name in kit():
            if name.endswith(".txt"):
                continue
            files = kit()
            with self.subTest(name=name):
                if name.endswith(".json"):
                    meta = json.loads(files[name])
                    meta["download_path"] = "/download/wrong"
                    files[name] = json.dumps(meta).encode()
                else:
                    files[name] = b"!" * len(files[name])
                sha = self.write(files)
                with self.assertRaises(ValueError):
                    install_kit(self.archive, self.cache, sha)
                self.assertFalse((self.cache / sha).exists())

    def test_invalid_metadata_and_missing_runtime(self):
        original = kit()["client_manifest.json"]
        for malformed in [b"[]", b"{" * 10000, b"[" * 10000,
                          b'{"version":"9.9.9",' + original[1:], b'{"sha256":"",' + original[1:]]:
            sha = self.write({**kit(), "client_manifest.json": malformed})
            with self.assertRaises(ValueError):
                install_kit(self.archive, self.cache, sha)
        for key, val in [("version", "../v1"), ("artifact_name", "../node-win-x64.zip"),
                         ("arch", "arm64"), ("size_bytes", True), ("sha256", "z" * 64)]:
            files = kit()
            name = "runtime/runtime_manifest.json"
            files[name] = json.dumps({**json.loads(files[name]), key: val}).encode()
            sha = self.write(files)
            with self.subTest(field=key), self.assertRaises(ValueError):
                install_kit(self.archive, self.cache, sha)
        files = kit()
        del files["runtime/node-win-x64.zip"]
        with self.assertRaises(ValueError):
            install_kit(self.archive, self.cache, self.write(files))

    def test_failure_preserves_published_cache_and_cleans_staging(self):
        old = install_kit(self.archive, self.cache, self.write(kit()))
        new_sha = self.write(kit(b"next"))
        with patch("eva_hub.release_kit.MAX_KIT_BYTES", 1), self.assertRaises(ValueError):
            install_kit(self.archive, self.cache, new_sha)
        for bad in ("../escape", "f" * 64, ""):
            with self.assertRaises(ValueError):
                install_kit(self.archive, self.cache, bad)
        with patch.object(Path, "rename", side_effect=PermissionError), self.assertRaises(PermissionError):
            install_kit(self.archive, self.cache, new_sha)
        self.archive.write_bytes(b"broken")
        with self.assertRaises(ValueError):
            install_kit(self.archive, self.cache, digest(b"broken"))
        self.assertEqual(list(self.cache.iterdir()), [old])
        self.assertEqual((old / "EVA-Hub-Connect.exe").read_bytes(), b"tray")

    def test_existing_cache_with_modified_artifact_and_matching_manifest_fails_closed(self):
        sha = self.write(kit())
        target = install_kit(self.archive, self.cache, sha)
        for name, data in kit(b"impostor").items():
            (target / name).write_bytes(data)
        with self.assertRaises(ValueError):
            install_kit(self.archive, self.cache, sha)
        self.assertEqual(list(self.cache.iterdir()), [target])
        self.assertEqual((target / "EVA-Hub-Connect.exe").read_bytes(), b"impostor")
