"""One signed or locally pinned Git release for both EVA clients."""
from __future__ import annotations

import base64
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import threading
from typing import BinaryIO

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .git_releases import GitReleases, ReleaseAsset, parse_profile, unique_fields, validate_asset_name, validate_tag
from .release_kit import MAX_KIT_BYTES, component_version, install_kit, read_components

KIT_NAME = re.compile(r"EVA-Windows-client-kit-[A-Za-z0-9._-]+-x64\.zip")
DIGEST = re.compile(r"[a-f0-9]{64}")
APK_PACKAGE = "app.eva.remote.clean"
MAX_APK_BYTES = 250 << 20
MANIFEST = "clients.json"
SIGNATURE = MANIFEST + ".sig"
_LIMIT = 8192
# read_components verifies every binary against its own manifest. Authenticate
# these files too so we can discard the bulky ZIP and still verify offline.
_KIT_METADATA = (
    "client_manifest.json", "remote/remote_manifest.json", "runtime/runtime_manifest.json",
    "LICENSE.txt", "runtime/Node-LICENSE.txt",
)


def _small_file(path: Path, limit: int = _LIMIT) -> bytes:
    if not path.is_file() or path.resolve() != path.absolute() or not 0 < path.stat().st_size <= limit:
        raise ValueError("Invalid release metadata file")
    return path.read_bytes()


def _sha(value: str) -> bool:
    return isinstance(value, str) and DIGEST.fullmatch(value) is not None


def kit_metadata(kit: Path) -> dict[str, str]:
    """Digest the exact manifests and notices already checked by read_components."""
    return {name: hashlib.sha256(_small_file(kit / name, 1 << 20)).hexdigest() for name in _KIT_METADATA}


def validate_manifest(data: dict, client: GitReleases, tag: str) -> None:
    if (not isinstance(data, dict) or set(data) != {"schemaVersion", "tag", "provider", "repository", "windows", "android"}
            or type(data["schemaVersion"]) is not int or data["schemaVersion"] != 1
            or data["provider"] != client.provider or data["repository"] != client.repository
            or validate_tag(data["tag"]) != tag):
        raise ValueError("Release identity mismatch")
    for kind, limit in (("windows", MAX_KIT_BYTES), ("android", MAX_APK_BYTES)):
        info = data[kind]
        keys = {"name", "sha256", "sizeBytes"}
        keys.update({"files"} if kind == "windows" else {"versionName", "versionCode", "packageId"})
        if (not isinstance(info, dict) or set(info) != keys or not _sha(info["sha256"])
                or type(info["sizeBytes"]) is not int or not 0 < info["sizeBytes"] <= limit):
            raise ValueError("Invalid client metadata")
        validate_asset_name(info["name"])
    windows, android = data["windows"], data["android"]
    files = windows["files"]
    if (not KIT_NAME.fullmatch(windows["name"]) or not isinstance(files, dict)
            or set(files) != set(_KIT_METADATA) or not all(_sha(value) for value in files.values())):
        raise ValueError("Invalid Windows metadata")
    version = android["versionName"]
    if (not android["name"].endswith(".apk") or android["packageId"] != APK_PACKAGE
            or not isinstance(version, str) or not version.strip() or len(version) > 128 or not version.isprintable()
            or type(android["versionCode"]) is not int or not 1 <= android["versionCode"] <= 2147483647):
        raise ValueError("Invalid Android metadata")


def _open_verified(path: Path, android: dict) -> BinaryIO:
    if not path.is_file() or path.resolve() != path:
        raise ValueError("Invalid APK path")
    handle = path.open("rb")
    try:
        if (os.fstat(handle.fileno()).st_size != android["sizeBytes"]
                or hashlib.file_digest(handle, "sha256").hexdigest() != android["sha256"]):
            raise ValueError("APK integrity check failed")
        handle.seek(0)
        return handle
    except BaseException:
        handle.close()
        raise


@dataclass(frozen=True)
class _Pair:
    folder: Path
    metadata: dict
    versions: dict[str, str]


class CheckInProgress(Exception):
    """Another request is already refreshing this Hub."""


class MissingReleaseMetadata(ValueError):
    """The selected release lacks the dual-client manifest or its required signature."""


class ReleaseFeed:
    """Publish one verified directory and switch its marker only after both clients pass."""

    def __init__(self, path: Path, data_dir: Path):
        config = parse_profile(_small_file(path))
        # Only the allowlisted, public verification profile may leave the Hub.
        self.profile = config
        self._pair: _Pair | None = None
        self._lock = threading.Lock()
        self.disabled = config["provider"] == "disabled"
        if self.disabled:
            return
        self.client = GitReleases(config["provider"], config.get("repository", ""), config.get("server", ""))
        self.pin = config.get("manifestSha256")
        self.tag = config.get("releaseTag")
        self.key = None if self.pin else Ed25519PublicKey.from_public_bytes(
            base64.b64decode(config["publicKey"], validate=True))
        # Keep different servers, repositories and signing keys isolated. Rotating
        # pins share the same bounded cache, but never serve another pin's files.
        identity = {k: v for k, v in config.items() if k not in ("releaseTag", "manifestSha256")}
        source = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        self.cache = data_dir.resolve() / "updates" / "clients" / source
        self.marker = self.cache / "current"
        if self.cache.resolve() != self.cache:
            raise ValueError("Invalid release cache location")
        self._previous: _Pair | None = None
        if self.marker.exists():
            digest = _small_file(self.marker, 64).decode("ascii")
            if not _sha(digest):
                raise ValueError("Invalid release cache marker")
            folder = self.cache / digest
            metadata = self._read(folder, digest)
            self._previous = self._verify(folder, metadata)
            if not self.pin or digest == self.pin:
                self._pair = self._previous

    @property
    def current(self) -> Path | None:
        pair = self._pair
        return pair.folder / "windows" if pair else None

    @property
    def current_tag(self) -> str | None:
        pair = self._pair
        return pair.metadata["tag"] if pair else None

    @property
    def android(self) -> dict | None:
        pair = self._pair
        if not pair:
            return None
        entry = pair.metadata["android"]
        return {"version": entry["versionName"], "version_code": entry["versionCode"],
                "size_bytes": entry["sizeBytes"], "sha256": entry["sha256"], "artifact_name": entry["name"]}

    @property
    def apk_path(self) -> Path | None:
        pair = self._pair
        return pair.folder / "client.apk" if pair else None

    def open_apk(self) -> BinaryIO | None:
        """Validate and rewind the same handle the caller will stream and close."""
        pair = self._pair
        if not pair:
            return None
        try:
            return _open_verified(pair.folder / "client.apk", pair.metadata["android"])
        except (OSError, ValueError):
            return None

    def _read(self, folder: Path, digest: str, tag: str | None = None) -> dict:
        payload = _small_file(folder / MANIFEST)
        if hashlib.sha256(payload).hexdigest() != digest:
            raise ValueError("Release manifest integrity check failed")
        if self.key:
            try:
                self.key.verify(_small_file(folder / SIGNATURE, 64), payload)
            except InvalidSignature:
                raise ValueError("Invalid release signature") from None
        data = json.loads(payload, object_pairs_hook=unique_fields)
        if not isinstance(data, dict):
            raise ValueError("Invalid release metadata")
        validate_manifest(data, self.client, tag or data.get("tag"))
        if self.pin == digest and data["tag"] != self.tag:
            raise ValueError("Pinned tag mismatch")
        return data

    @staticmethod
    def _verify(folder: Path, metadata: dict) -> _Pair:
        windows = folder / "windows"
        versions = read_components(windows)
        if kit_metadata(windows) != metadata["windows"]["files"]:
            raise ValueError("Windows kit metadata integrity check failed")
        with _open_verified(folder / "client.apk", metadata["android"]):
            pass
        return _Pair(folder, metadata, versions)

    def _select(self, tag: str, assets: dict[str, ReleaseAsset], folder: Path) -> tuple[str, dict]:
        for name in ((MANIFEST, SIGNATURE) if self.key else (MANIFEST,)):
            asset = assets.get(name)
            if not asset:
                raise MissingReleaseMetadata("Missing client release metadata")
            if not 0 < asset.size <= _LIMIT or (name == SIGNATURE and asset.size != 64):
                raise ValueError("Invalid client release metadata size")
            self.client.download(tag, name, asset, folder / name)
        digest = self.pin or hashlib.sha256(_small_file(folder / MANIFEST)).hexdigest()
        meta = self._read(folder, digest, tag)
        for kind in ("windows", "android"):
            item = meta[kind]
            asset = assets.get(item["name"])
            if not asset or asset.size != item["sizeBytes"]:
                raise ValueError("Release attachment missing or size mismatch")
        return digest, meta

    def _fetch(self, tag: str, assets: dict[str, ReleaseAsset], folder: Path, meta: dict) -> _Pair:
        old = self._previous
        for kind in ("windows", "android"):
            item = meta[kind]
            if old and old.metadata[kind]["sha256"] == item["sha256"]:
                # A newly pinned profile may reuse these bytes only after another
                # verification against the new, independently trusted manifest.
                if kind == "windows":
                    source = old.folder / "windows"
                    read_components(source)
                    for name in (*_KIT_METADATA, "EVA-Hub-Connect.exe", "remote/eva-remote-bundle.zip",
                                 "runtime/node-win-x64.zip"):
                        dest = folder / "windows" / name
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(source / name, dest)
                else:
                    src = old.folder / "client.apk"
                    if not src.is_file() or src.resolve() != src or src.stat().st_size != item["sizeBytes"]:
                        raise ValueError("Invalid cached APK")
                    shutil.copyfile(src, folder / "client.apk")
                continue
            path = folder / ("kit.zip" if kind == "windows" else "client.apk")
            self.client.download(tag, item["name"], assets[item["name"]], path)
            if kind == "windows":
                extracted = install_kit(path, folder, item["sha256"])
                extracted.rename(folder / "windows")
                path.unlink()
        return self._verify(folder, meta)

    def _check_versions(self, pair: _Pair, installed: dict[str, dict]) -> None:
        for kind, version in pair.versions.items():
            row = installed.get(kind, {})
            if row.get("available") and component_version(version) < component_version(row["version"]):
                raise ValueError("Refusing a component downgrade")
            if self._previous and component_version(version) < component_version(self._previous.versions[kind]):
                raise ValueError("Refusing a component downgrade")
        # A different repository or verification key has its own cache. Also
        # compare against the APK currently being served during a source change.
        new = pair.metadata["android"]
        versions = []
        if self._previous:
            old = self._previous.metadata["android"]
            versions.append((old["versionCode"], old["sha256"]))
        if installed.get("android"):
            live = installed["android"]
            versions.append((live["version_code"], live["sha256"]))
        for code, digest in versions:
            if new["versionCode"] < code or (new["versionCode"] == code and new["sha256"] != digest):
                raise ValueError("Refusing an Android downgrade or replacement at the same version")

    def _remove(self, folder: Path) -> None:
        # Remove only digest-named release directories that we own.
        if (folder.parent == self.cache and _sha(folder.name) and folder.is_dir()
                and folder.resolve() == folder and (folder / MANIFEST).is_file()):
            shutil.rmtree(folder)

    def _sync(self, installed: dict[str, dict]) -> None:
        tag, assets = self.client.release(self.tag)
        self.cache.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".fetch-", dir=self.cache) as temp:
            stage = Path(temp)
            folder = stage / "release"
            folder.mkdir()
            digest, meta = self._select(tag, assets, folder)
            target = self.cache / digest
            if self._previous and self._previous.metadata["tag"] == tag and self._previous.folder != target:
                raise ValueError("Release tag is immutable")
            existing = target.exists()
            if existing:
                pair = self._verify(target, self._read(target, digest, tag))
            else:
                pair = self._fetch(tag, assets, folder, meta)
            self._check_versions(pair, installed)
            if self._pair and self._pair.folder == target:
                return
            new = stage / "current"
            new.write_text(digest, encoding="ascii")
            if not existing:
                folder.rename(target)
            try:
                os.replace(new, self.marker)
            except OSError:
                if not existing:
                    self._remove(target)
                raise
            old = self._previous
            self._pair = self._previous = _Pair(target, meta, pair.versions)
            # Leave the preceding pair intact for readers resolving its paths.
            # A temporarily busy file on Windows will be retried on the next update.
            try:
                directories = list(self.cache.iterdir())
            except OSError:
                return
            for directory in directories:
                if directory != target and (not old or directory != old.folder):
                    try:
                        self._remove(directory)
                    except OSError:
                        pass

    def check(self, installed: dict[str, dict]) -> None:
        if self.disabled:
            return
        if not self._lock.acquire(blocking=False):
            raise CheckInProgress
        try:
            self._sync(installed)
        finally:
            self._lock.release()
