"""Anonymous stable releases from a configured GitHub, Gitee or Gitea repository.

The caller authenticates the manifest and checks its artifact digests before
installing. Neither release descriptions nor asset URLs select a download host.
"""
from __future__ import annotations

import base64
import ipaddress
import json
import re
import time
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import BinaryIO, TYPE_CHECKING
from urllib.parse import urlsplit

if TYPE_CHECKING:
    import urllib3

_MAX_INDEX = 2 << 20
_MAX_ASSET = 512 << 20
_GITHUB = "https://github.com"
_GITEE = "https://gitee.com"
_GITHUB_CDNS = {
    "release-assets.githubusercontent.com", "objects.githubusercontent.com", "github-releases.githubusercontent.com"
}
_PART = r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}"


class ReleaseError(ValueError):
    """Safe for display even when a transport exception contains a signed URL."""


def unique_fields(pairs: list[tuple]) -> dict:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ReleaseError("Duplicate release field")
    return obj


def parse_profile(content: bytes) -> dict[str, str]:
    """Shared by the offline Linux installer, release builder and Hub."""
    if not 0 < len(content) <= 8192:
        raise ReleaseError("Invalid update settings size")
    data = json.loads(content, object_pairs_hook=unique_fields)
    if data == {"provider": "disabled"}:
        return data
    if not isinstance(data, dict) or not all(isinstance(v, str) for v in data.values()):
        raise ReleaseError("Invalid update settings")
    GitReleases(data.get("provider", ""), data.get("repository", ""), data.get("server", ""))
    trust = set(data) - {"provider", "server", "repository"}
    if trust == {"releaseTag", "manifestSha256"}:
        validate_tag(data["releaseTag"])
        if not re.fullmatch(r"[a-f0-9]{64}", data["manifestSha256"]):
            raise ReleaseError("Invalid release digest")
    elif trust != {"publicKey"} or len(base64.b64decode(data["publicKey"], validate=True)) != 32:
        raise ReleaseError("Choose a release verification key or pin a complete client release")
    return data


def validate_tag(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value):
        raise ReleaseError("Invalid release tag.")
    return value


def validate_asset_name(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}", value):
        raise ReleaseError("Invalid release attachment name.")
    return value


def _gitea_origin(value: str) -> bool:
    if not isinstance(value, str) or len(value) > 512 or not re.fullmatch(
        r"https?://(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|\[[0-9a-fA-F:]+\])(?::[0-9]{1,5})?/?", value
    ):
        return False
    try:
        parts = urlsplit(value)
        if not parts.hostname or parts.port == 0:
            return False
        if parts.scheme == "https":
            return True
        # Never make exceptions for names that might resolve off the LAN.
        address = ipaddress.ip_address(parts.hostname)
        if address.is_loopback:
            return True
        if address.version == 6:
            return address in ipaddress.ip_network("fc00::/7")
        first, second, _, _ = address.packed
        return (first == 10 or (first, second) == (192, 168)
                or (first == 172 and 16 <= second <= 31) or (first == 100 and 64 <= second <= 127))
    except ValueError:
        return False


def _cdn_redirect(location: str, hosts: set[str], prefix: str) -> str:
    if len(location) <= 8192 and not re.search(r"[^\x21-\x7e]|[\\#]", location):
        url = urlsplit(location)
        if (url.scheme == "https" and url.netloc in hosts
                and url.path.startswith(prefix) and not url.path.startswith("//")):
            return location
    raise ReleaseError("Untrusted release redirect.")


def _gitee_redirect(location: str) -> str:
    return _cdn_redirect(location, {"foruda.gitee.com"}, "/attach_file/")


def _transfer_budget(size: int | None) -> float:
    # Bound total time even on a trickling connection. Large ZIPs and APKs
    # get time for a slow uplink, while stalled reads still time out in 12s.
    if size is None:
        return 30
    return min(900, max(180, 30 + size / (96 * 1024)))


def _copy(response: urllib3.HTTPResponse, target: BinaryIO, size: int | None, deadline: float) -> None:
    limit = size if size is not None else _MAX_INDEX
    length = response.headers.get("Content-Length")
    transfer = response.headers.get("Transfer-Encoding")
    if (response.headers.get("Content-Encoding", "identity").lower() != "identity"
            or (transfer is not None and transfer.lower() != "chunked")):
        raise ReleaseError("Unexpected release encoding.")
    if length is not None:
        if (transfer is not None or not re.fullmatch("[0-9]{1,12}", length)
                or int(length) > limit or (size is not None and int(length) != size)):
            raise ReleaseError("Unexpected release size.")
    total = 0
    while True:
        if time.monotonic() >= deadline:
            raise ReleaseError("Release download timed out.")
        block = response.read1(min(128 << 10, limit + 1 - total))
        if not block:
            break
        total += len(block)
        if total > limit:
            raise ReleaseError("Oversized release data.")
        target.write(block)
    if (size is not None and total != size) or (length is not None and total != int(length)):
        raise ReleaseError("Incomplete release data.")


@dataclass(frozen=True)
class ReleaseAsset:
    size: int
    asset_id: int | None = None

    def __post_init__(self) -> None:
        if (self.asset_id is not None and
                (type(self.asset_id) is not int or not 0 < self.asset_id < 2**63)):
            raise ReleaseError("Invalid release asset ID.")


@dataclass(frozen=True)
class GitReleases:
    provider: str
    repository: str
    server: str = ""

    def __post_init__(self) -> None:
        if not isinstance(self.repository, str) or not re.fullmatch(f"{_PART}/{_PART}", self.repository):
            raise ReleaseError("Expected a repository in owner/name format.")
        if self.provider == "github" and self.server in ("", _GITHUB, _GITHUB + "/"):
            return
        if self.provider == "gitee" and self.server == "":
            return
        if self.provider == "gitea" and _gitea_origin(self.server):
            return
        raise ReleaseError("Invalid release provider or server origin.")

    @property
    def origin(self) -> str:
        if self.provider == "gitee":
            return _GITEE
        return _GITHUB if self.provider == "github" else self.server.rstrip("/")

    def _get(self, url: str, target: BinaryIO, size: int | None = None) -> None:
        # Profile validation also runs before Docker starts, with only the standard library.
        import urllib3
        from urllib3.util import Retry, Timeout

        # Retry a GET only before its response is streamed, and only at the
        # configured origin. Do not retry or log a temporary signed CDN URL.
        headers = {"User-Agent": "EVA-Remote-Hub", "Accept-Encoding": "identity",
                   "Accept": "application/json" if size is None else "application/octet-stream"}
        retry = Retry(total=1, connect=1, read=1, status=0, other=0, redirect=0,
                      allowed_methods={"GET"}, respect_retry_after_header=False)
        deadline = time.monotonic() + _transfer_budget(size)
        try:
            with urllib3.PoolManager(timeout=Timeout(connect=5, read=12)) as http:
                for hop in range(3):
                    with http.request("GET", url, headers=headers, preload_content=False,
                                      decode_content=False, redirect=False,
                                      retries=retry if not hop else False) as response:
                        if response.status == 200:
                            _copy(response, target, size, deadline)
                            return
                        if (self.provider in ("github", "gitee") and size is not None and hop < 2
                                and response.status in (301, 302, 303, 307, 308)):
                            location = response.headers.get("Location", "")
                            url = (_gitee_redirect(location) if self.provider == "gitee"
                                   else _cdn_redirect(location, _GITHUB_CDNS, "/"))
                            continue
                        raise ReleaseError(f"Release request failed (HTTP {response.status}).")
        except ReleaseError:
            raise
        except (TimeoutError, urllib3.exceptions.TimeoutError):
            raise ReleaseError("Release download timed out.") from None
        except (OSError, urllib3.exceptions.HTTPError, ValueError):
            raise ReleaseError("Release request failed.") from None

    def _gitee_assets(self, release_id: int, tag: str) -> dict[str, ReleaseAsset]:
        # The release index mixes source archives and attachments and omits sizes.
        # Use the documented attachment listing for the exact release, never HEAD
        # an untrusted URL or guess an artifact size.
        if type(release_id) is not int or not 0 < release_id < 2**63:
            raise ValueError
        api = f"{_GITEE}/api/v5/repos/{self.repository}/releases/{release_id}/attach_files"
        # Gitee can canonicalize the casing of owner/repository, but the tag
        # and file name must still match the release exactly.
        repository = f"{_GITEE}/{self.repository}".lower()
        assets: dict[str, ReleaseAsset] = {}
        ids = set()
        for page in range(1, 12):
            body = BytesIO()
            self._get(f"{api}?page={page}&per_page=100", body)
            rows = json.loads(body.getvalue(), object_pairs_hook=unique_fields)
            if not isinstance(rows, list) or len(rows) > 100 or len(assets) + len(rows) > 1024:
                raise ValueError
            for entry in rows:
                name = validate_asset_name(entry["name"])
                size, asset_id = entry["size"], entry["id"]
                repo, _, asset = entry["browser_download_url"].partition("/releases/download/")
                if (not repo.isascii() or repo.lower() != repository or asset != f"{tag}/{name}" or name in assets
                        or type(size) is not int or not 0 < size <= _MAX_ASSET
                        or asset_id is None or asset_id in ids):
                    raise ValueError
                assets[name] = ReleaseAsset(size, asset_id)
                ids.add(asset_id)
            if len(rows) < 100:
                if not assets:
                    raise ValueError
                return assets
        raise ValueError

    def release(self, pinned_tag: str | None = None) -> tuple[str, dict[str, ReleaseAsset]]:
        api = {"github": "https://api.github.com", "gitee": _GITEE + "/api/v5",
               "gitea": self.origin + "/api/v1"}[self.provider]
        path = f"/repos/{self.repository}/releases"
        data = BytesIO()
        endpoint = "latest" if pinned_tag is None else f"tags/{validate_tag(pinned_tag)}"
        self._get(f"{api}{path}/{endpoint}", data)
        try:
            obj = json.loads(data.getvalue(), object_pairs_hook=unique_fields)
            if not isinstance(obj, dict) or obj.get("prerelease") is not False:
                raise ValueError
            tag = validate_tag(obj["tag_name"])
            if pinned_tag is not None and tag != pinned_tag:
                raise ValueError
            if self.provider == "gitee":
                if obj.get("draft", False) is not False:
                    raise ValueError
                return tag, self._gitee_assets(obj["id"], tag)
            if obj.get("draft") is not False:
                raise ValueError
            # Gitea can advertise its canonical hostname even when contacted
            # through another LAN address. Verify repository identity by path.
            prefix = path if self.provider == "github" else "/api/v1" + path
            link = urlsplit(obj["url"])
            if (link.scheme not in ("http", "https") or not link.hostname or link.username is not None
                    or link.query or link.fragment
                    or (self.provider == "github" and (link.scheme, link.netloc) != ("https", "api.github.com"))
                    or not re.fullmatch(re.escape(prefix) + r"/[0-9]+", link.path, re.IGNORECASE | re.ASCII)):
                raise ValueError
            entries = obj["assets"]
            if not isinstance(entries, list) or not entries or len(entries) > 1024:
                raise ValueError
            assets: dict[str, ReleaseAsset] = {}
            for entry in entries:
                name = validate_asset_name(entry["name"])
                size = entry["size"]
                if name in assets or type(size) is not int or size < 0:
                    raise ValueError
                assets[name] = ReleaseAsset(size, entry.get("id") if self.provider == "github" else None)
            return tag, assets
        except ReleaseError:
            raise
        except (TypeError, ValueError, KeyError, AttributeError, RecursionError):
            raise ReleaseError("Invalid stable release metadata.") from None

    def download(self, tag: str, name: str, asset: ReleaseAsset, dest: Path | BytesIO) -> None:
        size = asset.size
        validate_tag(tag)
        validate_asset_name(name)
        if type(size) is not int or not 0 < size <= _MAX_ASSET:
            raise ReleaseError("Invalid release attachment size.")
        if self.provider == "github" and asset.asset_id is not None:
            url = f"https://api.github.com/repos/{self.repository}/releases/assets/{asset.asset_id}"
        elif self.provider == "gitee":
            if asset.asset_id is None:
                raise ReleaseError("Missing Gitee attachment ID.")
            url = f"{_GITEE}/{self.repository}/attach_files/{asset.asset_id}/download/{name}"
        else:
            url = f"{self.origin}/{self.repository}/releases/download/{tag}/{name}"
        if isinstance(dest, BytesIO):
            if size > _MAX_INDEX:
                raise ReleaseError("Release metadata too large.")
            self._get(url, dest, size)
            return
        try:
            handle = dest.open("xb")
        except OSError:
            raise ReleaseError("Cannot create release attachment.") from None
        try:
            with handle:
                self._get(url, handle, size)
        except BaseException:
            dest.unlink(missing_ok=True)
            raise
