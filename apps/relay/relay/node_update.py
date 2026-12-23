"""Fixed control messages for the host updater. No Docker access in the relay."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import time

from . import __version__
from .remote_relay_protocol import ApiError, parse_wire_json

ROOT = Path("/run/eva-node-updater")
OFFER_SECONDS = 600
JOB_SECONDS = 1800
_STATES = ("idle", "checking", "available", "current", "updating", "succeeded", "failed", "rolled_back")
_STAGES = ("", "checking", "ready", "verifying", "fetching", "building", "backup",
           "switching", "health", "rollback", "done", "failed", "disabled")


def _version(value) -> tuple[int, ...]:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}", value):
        return ()
    return tuple(map(int, value.split(".")))


def _read(path: Path) -> tuple[dict, float]:
    # Read age from the same file as the payload, even during an atomic replacement.
    try:
        if not path.is_symlink() and path.is_file():
            with path.open("rb") as stream:
                data = stream.read(4097)
                age = time.time() - os.fstat(stream.fileno()).st_mtime
            if len(data) <= 4096:
                obj = parse_wire_json(data)
                if isinstance(obj, dict):
                    return obj, age
    except (OSError, ApiError):
        pass
    return {}, 0


def _result(state: str, stage: str = "", latest: str = "") -> dict:
    return {"enabled": state != "disabled", "version": __version__, "latest": latest,
            "state": state, "stage": stage}


def status() -> dict:
    inbox, outbox = ROOT / "inbox", ROOT / "outbox"
    ready, _ = _read(outbox / "ready.json")
    if ready.get("enabled") is not True or not inbox.is_dir():
        return _result("disabled", "disabled")
    pending, wait = _read(inbox / "request.json")
    job, age = _read(outbox / "status.json")
    if pending:
        if wait > JOB_SECONDS:
            return _result("failed", "timeout")
        if pending.get("id") != job.get("id"):
            return _result("checking" if pending.get("action") == "check" else "updating", "queued")
    if not job and not (outbox / "status.json").exists():
        return _result("idle")
    state, stage, latest = job.get("state"), job.get("stage", ""), job.get("latest", "")
    if (state not in _STATES or not re.fullmatch("[a-f0-9]{32}", str(job.get("id", "")))
            or (latest != "" and not _version(latest))):
        return _result("failed", "failed")
    if state == "available":
        if not _version(latest) or not -5 <= age < OFFER_SECONDS:
            return _result("failed", "expired")
        if _version(latest) <= _version(__version__):
            return _result("current", "done", latest)
    if state in ("checking", "updating") and age > JOB_SECONDS:
        return _result("failed", "timeout")
    # Ignore arbitrary worker output, including upstream messages and file paths.
    return _result(state, stage if stage in _STAGES else "", latest)


def request(body: dict) -> dict:
    action = body.get("action")
    if action == "status" and body.keys() == {"action"}:
        return status()
    if not ((action == "check" and body.keys() == {"action"})
            or (action == "upgrade" and body.keys() == {"action", "version"} and _version(body["version"]))):
        raise ApiError("INVALID_MESSAGE")
    current = status()
    if not current["enabled"]:
        raise ApiError("UPDATER_DISABLED", 409)
    if current["state"] in ("checking", "updating"):
        raise ApiError("UPDATE_BUSY", 409)
    version = body.get("version", "")
    if action == "upgrade" and (current["state"] != "available" or version != current["latest"]):
        raise ApiError("UPDATE_STALE", 409)
    job = {"id": secrets.token_hex(16), "action": action, "version": version}
    target = ROOT / "inbox" / "request.json"
    # Same no-clobber publication as the Hub updater. Only the host removes a job.
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, mode="w", delete=False) as stream:
            tmp = Path(stream.name)
            try:
                json.dump(job, stream)
                stream.flush()
                os.fsync(stream.fileno())
                stream.close()
                os.link(tmp, target)
            finally:
                tmp.unlink(missing_ok=True)
    except FileExistsError:
        raise ApiError("UPDATE_BUSY", 409) from None
    except OSError:
        raise ApiError("UPDATE_UNAVAILABLE", 503) from None
    return _result("checking" if action == "check" else "updating", "queued", version)
