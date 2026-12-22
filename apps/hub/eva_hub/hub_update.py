"""Signed Hub release discovery and a request mailbox for the host updater."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import tempfile
import threading
import time
from io import BytesIO
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from . import __version__
from .git_releases import (
    GitReleases,
    ReleaseError,
    parse_profile,
    unique_fields,
    validate_tag,
)
from .release_kit import component_version

MANIFEST = "hub.json"
SIGNATURE = "hub.json.sig"
LIMIT = 16384


def profile_digest(profile: dict[str, str]) -> str:
    """Identify the entire validated profile, including its repository and origin."""
    return hashlib.sha256(json.dumps(profile, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def confirmed_profile(path: Path, digest: str) -> dict[str, str]:
    """Read the administrator's selection again in the host's isolated verifier."""
    if path.is_symlink() or not path.is_file() or path.resolve() != path.absolute():
        raise ValueError("Invalid profile location")
    with path.open("rb") as stream:
        profile = parse_profile(stream.read(8193))
    if "publicKey" not in profile or profile_digest(profile) != digest:
        raise ValueError("Profile changed or not signed")
    return profile


def _describe(profile: dict[str, str]) -> dict[str, str]:
    key = base64.b64decode(profile["publicKey"], validate=True)
    return {"provider": profile["provider"], "repository": profile["repository"],
            "server": GitReleases(profile["provider"], profile["repository"], profile.get("server", "")).origin,
            "fingerprint": hashlib.sha256(key).hexdigest(), "digest": profile_digest(profile)}


def validate_hub_release(value: dict, source: GitReleases, tag: str) -> None:
    fields = {"schemaVersion", "provider", "repository", "tag", "version", "commit", "notes"}
    if (not isinstance(value, dict) or set(value) != fields
            or type(value["schemaVersion"]) is not int or value["schemaVersion"] != 1
            or value["provider"] != source.provider or value["repository"] != source.repository
            or value["tag"] != validate_tag(tag)
            or not isinstance(value["commit"], str) or not re.fullmatch("[0-9a-f]{40}", value["commit"])
            or not isinstance(value["notes"], str) or len(value["notes"]) > 2000
            or not isinstance(value["version"], str) or not re.fullmatch(r"\d{1,6}\.\d{1,6}\.\d{1,6}", value["version"])):
        raise ValueError("Invalid Hub release")
    component_version(value["version"])


def fetch_hub_release(profile: dict[str, str]) -> dict:
    """Both the UI and the independent host verifier check the same signed bytes."""
    cfg = parse_profile(json.dumps(profile).encode())
    if "publicKey" not in cfg:
        raise ValueError("Hub updates require a trusted signing key")
    source = GitReleases(cfg["provider"], cfg["repository"], cfg.get("server", ""))
    tag, assets = source.release()
    if (MANIFEST not in assets or SIGNATURE not in assets
            or not 0 < assets[MANIFEST].size <= LIMIT or assets[SIGNATURE].size != 64):
        raise ValueError("Missing Hub release metadata")
    # Both the Hub and the isolated verifier can have a read-only root filesystem.
    manifest, signature = BytesIO(), BytesIO()
    source.download(tag, MANIFEST, assets[MANIFEST], manifest)
    source.download(tag, SIGNATURE, assets[SIGNATURE], signature)
    data = manifest.getvalue()
    key = Ed25519PublicKey.from_public_bytes(base64.b64decode(cfg["publicKey"], validate=True))
    try:
        key.verify(signature.getvalue(), data)
    except InvalidSignature:
        raise ValueError("Untrusted Hub release") from None
    release = json.loads(data, object_pairs_hook=unique_fields)
    validate_hub_release(release, source, tag)
    return release


def _read(file: Path) -> dict:
    try:
        if file.is_symlink() or not file.is_file() or file.stat().st_size > LIMIT:
            return {}
        obj = json.loads(file.read_bytes(), object_pairs_hook=unique_fields)
        return obj if isinstance(obj, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


class HubUpdater:
    """The host owns the trust record. The UI may request the initial pin or a verified upgrade."""

    def __init__(self, root: Path = Path("/run/eva-updater")):
        self.outbox = root / "outbox"
        self.request = root / "inbox" / "request.json"
        self._lock = threading.Lock()
        self._checking = False
        self._offer: dict = {}
        self._source: dict = {}
        self._expires = 0.0
        self._issue = ""

    def _profile(self) -> dict | None:
        """None means unavailable. An empty profile explicitly awaits the first confirmation."""
        ready = _read(self.outbox / "ready.json")
        profile = ready.get("profile")
        if (ready.get("enabled") is not True or not isinstance(profile, dict)
                or not self.request.parent.is_dir()):
            return None
        if not profile:
            return {}
        try:
            return parse_profile(json.dumps(profile).encode()) if "publicKey" in profile else None
        except (ValueError, RecursionError):
            return None

    def _job(self) -> dict:
        result = _read(self.outbox / "status.json")
        pending = _read(self.request)
        if pending and pending.get("id") != result.get("id"):
            result = dict(pending, state="running", stage="queued")
        if (result.get("state") not in ("running", "failed", "succeeded", "rolled_back")
                or not re.fullmatch("[a-f0-9]{32}", str(result.get("id", "")))):
            return {}
        # Do not expose stderr, container paths, release profile or arbitrary host-side fields.
        return {key: str(result.get(key, ""))[:64] for key in ("id", "stage", "state", "version")}

    def status(self, configured: dict | None = None) -> dict:
        with self._lock:
            profile = self._profile()
            if profile is None:
                setup = "unavailable"
            elif profile:
                setup = "ready"
            elif not configured or configured.get("provider") == "disabled":
                setup = "missing"
            else:
                setup = "confirm" if "publicKey" in configured else "unsigned"
            valid = profile and profile == self._source and time.monotonic() < self._expires
            offer = self._offer if valid else {}
            return {
                "installed": profile is not None, "setup": setup,
                "source": _describe(profile or configured) if setup in ("ready", "confirm") else {},
                "current": __version__, "enabled": bool(profile), "job": self._job(),
                "checking": self._checking, "issue": self._issue,
                "latest": offer.get("version", ""), "notes": offer.get("notes", ""),
                "tag": offer.get("tag", ""),
                "available": bool(offer and component_version(offer["version"]) > component_version(__version__)),
            }

    def trust(self, selection: dict, configured: dict | None) -> str:
        with self._lock:
            if self._profile() != {}:
                raise ValueError("更新器未安装或已固定来源。请刷新状态。")
            if (not configured or "publicKey" not in configured
                    or selection != {"digest": profile_digest(configured)}):
                raise ValueError("发布来源已变更或未配置签名，请重新核对。")
            # No URLs, public keys, commands or Git settings come from the request.
            return self._enqueue({"action": "trust", "digest": selection["digest"]})

    def check(self) -> None:
        with self._lock:
            if self._checking:
                return
            profile = self._profile()
            if not profile:
                raise ValueError("请先安装更新器并确认可信发布源。")
            if self._job().get("state") == "running":
                raise RuntimeError("conflict")
            self._offer = {}
            self._checking = True
            self._issue = ""

        def discover():
            issue, offer = "", {}
            try:
                offer = fetch_hub_release(profile)
            except (OSError, ReleaseError):
                issue = "source"
            except (ValueError, RecursionError):
                issue = "verification"
            except Exception:  # noqa: BLE001 - expose no upstream response or local details
                issue = "failed"
            finally:
                with self._lock:
                    self._checking = False
                    self._offer, self._source, self._issue = offer, profile, issue
                    self._expires = time.monotonic() + 600
        try:
            threading.Thread(target=discover, daemon=True, name="eva-hub-release").start()
        except RuntimeError:
            with self._lock:
                self._checking = False
                self._issue = "failed"
            raise

    def apply(self, selection: dict) -> str:
        with self._lock:
            offer = self._offer
            if self._checking or self._job().get("state") == "running" or self.request.exists():
                raise RuntimeError("conflict")
            if (not offer or self._profile() != self._source or self._expires <= time.monotonic()
                    or selection != {"version": offer["version"], "tag": offer["tag"]}
                    or component_version(offer["version"]) <= component_version(__version__)):
                raise ValueError("更新信息已失效，请重新检查。")
            job_id = self._enqueue({k: offer[k] for k in ("tag", "version", "commit")})
            self._offer = {}
            return job_id

    def _enqueue(self, job: dict) -> str:
        if self._checking or self._job().get("state") == "running" or self.request.exists():
            raise RuntimeError("conflict")
        job["id"] = secrets.token_hex(16)
        # Atomic publication without overwriting a request from another process.
        try:
            temp_path = None
            try:
                with tempfile.NamedTemporaryFile(dir=self.request.parent, mode="w", delete=False) as temp:
                    temp_path = Path(temp.name)
                    json.dump(job, temp)
                    temp.flush()
                    os.fsync(temp.fileno())
                os.link(temp_path, self.request)
            finally:
                if temp_path:
                    temp_path.unlink(missing_ok=True)
        except FileExistsError:
            raise RuntimeError("conflict") from None
        except OSError:
            raise ValueError("无法提交更新，请检查宿主机更新服务及其目录权限。") from None
        return job["id"]
