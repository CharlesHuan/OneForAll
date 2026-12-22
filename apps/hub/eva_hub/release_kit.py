"""Verify and atomically stage the complete Windows kit produced by tools/build_windows.ps1."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import zipfile
import zlib

MAX_KIT_BYTES = 200 << 20
# Keep these bounds in sync with ClientUpdate, VersionStore and NodeRuntime.
_COMPONENTS = {
    "client": ("client_manifest.json", "EVA-Hub-Connect.exe", 32 << 20),
    "remote": ("remote/remote_manifest.json", "remote/eva-remote-bundle.zip", 32 << 20),
    "runtime": ("runtime/runtime_manifest.json", "runtime/node-win-x64.zip", 128 << 20),
}
_LIMITS = {name: 64 << 10 for name, _, _ in _COMPONENTS.values()}
_LIMITS.update({name: limit for _, name, limit in _COMPONENTS.values()})
_LIMITS.update({"LICENSE.txt": 1 << 20, "runtime/Node-LICENSE.txt": 1 << 20})
_VERSION = re.compile(r"[0-9]{1,9}(?:\.[0-9]{1,9}){1,3}")
_DIGEST = re.compile(r"[a-fA-F0-9]{64}")


def component_version(value: str) -> tuple[int, ...]:
    if not isinstance(value, str) or not _VERSION.fullmatch(value):
        raise ValueError("Invalid component version")
    parts = tuple(map(int, value.split(".")))
    return parts + (0,) * (4 - len(parts))


def _file(root: Path, name: str) -> Path:
    path = root / name
    if (not path.is_file() or path.resolve(strict=True) != path.absolute()
            or not 0 < path.stat().st_size <= _LIMITS[name]):
        raise ValueError("Missing, linked or invalid Windows kit file")
    return path


def _sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _fields(pairs: list[tuple]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate Windows kit manifest field")
    return result


def read_components(kit_dir: Path) -> dict[str, str]:
    """Check every artifact against its own manifest before exposing any version."""
    versions = {}
    for name in ("LICENSE.txt", "runtime/Node-LICENSE.txt"):
        _file(kit_dir, name)
    for component, (manifest, artifact, _) in _COMPONENTS.items():
        try:
            meta = json.loads(_file(kit_dir, manifest).read_text("utf-8-sig"), object_pairs_hook=_fields)
        except RecursionError as exc:
            raise ValueError("Excessively nested Windows kit manifest") from exc
        if not isinstance(meta, dict):
            raise ValueError("Invalid Windows kit manifest")
        version = meta.get("version")
        component_version(version)
        if (meta.get("download_path") != "/download/" + artifact
                or meta.get("artifact_name", Path(artifact).name) != Path(artifact).name):
            raise ValueError("Unexpected Windows kit download path")
        if component == "runtime" and (
            meta.get("component") != "node_win_x64" or meta.get("arch") != "x64"
            or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or int(version.split(".")[0]) < 20
        ):
            raise ValueError("Unsupported Windows kit runtime")
        # The tray uses exe_* fields. Prevent extra fields from overriding them
        # in the Hub's unified release manifest.
        if component == "client":
            if "size_bytes" in meta or "sha256" in meta:
                raise ValueError("Ambiguous Windows client metadata")
            size, sha = meta.get("exe_size"), meta.get("exe_sha256")
        else:
            size, sha = meta.get("size_bytes"), meta.get("sha256")
        payload = _file(kit_dir, artifact)
        if (type(size) is not int or size != payload.stat().st_size or not isinstance(sha, str)
                or not _DIGEST.fullmatch(sha) or _sha256(payload) != sha.lower()):
            raise ValueError("Windows kit component integrity check failed")
        versions[component] = version
    return versions


def _extract(zipped: zipfile.ZipFile, stage: Path) -> None:
    # Use exact original names, before zipfile's platform or NUL normalization.
    # Only the two known folders can exist, and no archive attributes are applied.
    seen = set()
    for item in zipped.infolist():
        name = item.orig_filename
        folder = name in ("remote/", "runtime/")
        if (name in seen or name != item.filename or (not folder and name not in _LIMITS)
                or stat.S_IFMT(item.external_attr >> 16) not in (0, stat.S_IFDIR if folder else stat.S_IFREG)
                or item.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or item.flag_bits & 1 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
            raise ValueError("Unexpected or duplicate Windows kit entry")
        seen.add(name)
        if folder and item.file_size == 0:
            continue
        if folder or not 0 < item.file_size <= _LIMITS[name]:
            raise ValueError("Invalid Windows kit entry size")
        path = stage / name
        path.parent.mkdir(exist_ok=True)
        with zipped.open(item) as source, path.open("xb") as dest:
            shutil.copyfileobj(source, dest)
            if dest.tell() != item.file_size:
                raise ValueError("Truncated Windows kit entry")


def install_kit(archive: Path, cache: Path, digest: str) -> Path:
    """Publish under cache/<sha256>, never editing an installed directory in place.

    The caller authenticates the expected digest independently of the downloaded ZIP.
    """
    if not isinstance(digest, str) or not _DIGEST.fullmatch(digest):
        raise ValueError("Invalid Windows kit digest")
    digest = digest.lower()
    if (cache.resolve() != cache.absolute() or archive.resolve() != archive.absolute()
            or not archive.is_file() or not 0 < archive.stat().st_size <= MAX_KIT_BYTES):
        raise ValueError("Invalid Windows kit path or size")
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    destination = cache / digest
    with tempfile.TemporaryDirectory(dir=cache, prefix=".kit-") as temp:
        stage = Path(temp)
        with archive.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != digest:
                raise ValueError("Windows kit archive integrity check failed")
            source.seek(0)
            try:
                with zipfile.ZipFile(source) as zipped:
                    _extract(zipped, stage)
            except (zipfile.BadZipFile, EOFError, zlib.error) as exc:
                raise ValueError("Invalid Windows kit ZIP") from exc
        read_components(stage)
        try:
            if not os.path.lexists(destination):
                stage.rename(destination)
                return destination
        except OSError:
            if not destination.is_dir():
                raise
        # A concurrent import or a previous run may own this digest. Never
        # replace it. Even a modified artifact and matching manifest must fail.
        for name in _LIMITS:
            path = stage / name
            if path.exists() and _sha256(_file(destination, name)) != _sha256(path):
                raise ValueError("Cached Windows kit differs from the verified archive")
        return destination
