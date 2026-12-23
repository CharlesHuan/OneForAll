"""Stage and promote one signed release. No API call deletes or replaces an asset."""
from __future__ import annotations

import hashlib
from pathlib import Path
import re
import sys

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/hub"))
from eva_hub.git_releases import (
    GitReleases, _cdn_redirect, _GITHUB_CDNS, _gitee_redirect, validate_asset_name, validate_tag,
)


class ReleaseAPIError(RuntimeError):
    """Intentionally exclude request and response data from operator output."""


def _id(row: dict) -> int:
    value = row.get("id") if isinstance(row, dict) else None
    if type(value) is not int or not 0 < value < 2**63:
        raise ReleaseAPIError("Invalid release or attachment ID")
    return value


class ReleaseAPI:
    """Use a draft on GitHub/Gitea and a visible prerelease on Gitee."""

    def __init__(self, provider: str, repository: str, username: str, password: str, server: str = ""):
        self.provider = provider
        self.repository = repository
        self.origin = GitReleases(provider, repository, server).origin
        self.api = {"github": "https://api.github.com", "gitea": self.origin + "/api/v1",
                    "gitee": self.origin + "/api/v5"}[provider]
        self.repo = self.api + "/repos/" + repository
        self.releases = self.repo + "/releases"
        if not username or not password or any(x in username + password for x in "\r\n"):
            raise ReleaseAPIError(f"{provider}: missing or invalid release credentials")
        self._auth = (username, password) if provider == "gitea" else "Bearer " + password
        self._http = requests.Session()
        # In particular, never inherit netrc credentials for an asset CDN.
        self._http.trust_env = False
        self._http.headers.update({"User-Agent": "OneForAll-release", "Accept-Encoding": "identity"})
        self._authorized = False
        self._staged = {}

    def _request(self, method, url, *, authenticated=True, **kwargs):
        self._http.cookies.clear()
        if authenticated:
            if self.provider == "gitea":
                kwargs["auth"] = self._auth
            else:
                kwargs.setdefault("headers", {})["Authorization"] = self._auth
        try:
            proxies = requests.utils.get_environ_proxies(url) if url.startswith("https://") else {}
            return self._http.request(method, url, timeout=(12, 300), allow_redirects=False,
                                      proxies=proxies, **kwargs)
        except (OSError, ValueError, requests.RequestException):
            raise ReleaseAPIError(f"{self.provider}: {method} failed, check connection and retry staging") from None

    def _json(self, method, url, *, optional=False, **kwargs):
        with self._request(method, url, **kwargs) as response:
            status = response.status_code
            if optional and status == 404:
                return None
            if status not in (200, 201):
                reason = "release API failed"
                if status == 429 or (status == 403 and (response.headers.get("X-RateLimit-Remaining") == "0"
                                                        or b"rate limit" in response.content[:2048].lower())):
                    reason = "API rate limit reached, retry later"
                elif status in (401, 403):
                    reason = "check release credentials and write permissions"
                raise ReleaseAPIError(f"{self.provider}: {reason} ({method} HTTP {status})")
            try:
                return response.json()
            except ValueError:
                raise ReleaseAPIError(f"{self.provider}: expected JSON response") from None

    def initialize_gitee(self) -> None:
        """Create only the operator's requested empty public repo, never change an existing repo."""
        if self.provider != "gitee":
            raise ReleaseAPIError("Only Gitee initialization is supported")
        owner, path = self.repository.split("/")
        profile = self._json("GET", self.api + "/user")
        if not isinstance(profile, dict) or str(profile.get("login")).lower() != owner.lower():
            raise ReleaseAPIError("Gitee login does not match the configured owner")
        found = self._json("GET", self.repo, optional=True)
        if found is None:
            self._json("POST", self.api + "/user/repos", json={
                "name": "OneForAll" if path.lower() == "oneforall" else path,
                "path": path, "private": False, "auto_init": False,
                "description": "OneForAll · self-hosted AI conversation archives and remote access",
            })
        self.preflight()

    def preflight(self) -> None:
        """A successful anonymous GET on a public repository is not proof of write access."""
        self._authorized = False
        user = self._json("GET", self.api + "/user")
        login = user.get("login") if isinstance(user, dict) else None
        if not isinstance(login, str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}", login):
            raise ReleaseAPIError(f"{self.provider}: API authentication failed")
        repo = self._json("GET", self.repo)
        if (not isinstance(repo, dict) or str(repo.get("full_name")).lower() != self.repository.lower()
                or repo.get("private") is not False or repo.get("internal") or repo.get("archived")):
            raise ReleaseAPIError(f"{self.provider}: expected a public, writable release repository")
        if self.provider == "gitee":
            permissions = self._json("GET", self.repo + f"/collaborators/{login}/permission")
            allowed = isinstance(permissions, dict) and permissions.get("permission") in ("admin", "write", "push")
        else:
            allowed = isinstance(repo.get("permissions"), dict) and repo["permissions"].get("push") is True
        if not allowed:
            raise ReleaseAPIError(f"{self.provider}: release credentials lack repository write access")
        self._authorized = True

    def _lookup(self, tag):
        found = self._json("GET", self.releases + "/tags/" + tag, optional=True)
        # GitHub's tag lookup omits unpublished drafts. Gitee returns JSON null
        # for an unknown tag and does not support drafts.
        if found is not None or self.provider == "gitee":
            return found
        for page in range(1, 101):
            query = "per_page=100" if self.provider == "github" else "draft=true&limit=50"
            rows = self._json("GET", f"{self.releases}?{query}&page={page}")
            if not isinstance(rows, list):
                raise ReleaseAPIError("Invalid release listing")
            if not rows:
                return None
            for row in rows:
                _id(row)
                if row.get("tag_name") == tag:
                    return row
        raise ReleaseAPIError("Cannot safely rule out an existing draft")

    def _metadata(self, tag, commit, notes, *, draft):
        data = dict(tag_name=tag, name=f"OneForAll {tag}", body=notes, target_commitish=commit,
                    prerelease=draft and self.provider == "gitee")
        if self.provider != "gitee":
            data["draft"] = draft
        if not draft and self.provider == "github":
            data["make_latest"] = "true"
        return data

    def _check(self, row, tag, commit):
        _id(row)
        draft = row.get("draft", False if self.provider == "gitee" else None)
        preview = row.get("prerelease")
        if (row.get("tag_name") != tag or type(draft) is not bool or type(preview) is not bool
                or (draft if self.provider == "gitee" else preview)):
            raise ReleaseAPIError(f"{self.provider}: unexpected release identity or channel")
        if row.get("target_commitish") != commit:
            # Existing tags can report the default branch instead of the tagged commit.
            path = "/tags/" if self.provider == "gitea" else "/commits/"
            actual = self._json("GET", self.repo + path + tag)
            if self.provider == "gitea" and isinstance(actual, dict):
                actual = actual.get("commit")
            if not isinstance(actual, dict) or actual.get("sha") != commit:
                raise ReleaseAPIError(f"{self.provider}: release tag points to another revision")
        return not (draft or preview)

    def _entries(self, row, *, public=False):
        entries = row.get("assets")
        if self.provider == "gitee":
            # The regular release index also contains generated source archives and omits size.
            entries = self._json("GET", f"{self.releases}/{_id(row)}/attach_files?page=1&per_page=100",
                                 authenticated=not public)
        elif self.provider == "gitea" and entries is None and row.get("draft"):
            entries = []
        if not isinstance(entries, list) or len(entries) >= 100:
            raise ReleaseAPIError("Invalid or incomplete asset listing")
        result = {}
        for item in entries:
            _id(item)
            name = validate_asset_name(item.get("name"))
            if name in result or type(item.get("size")) is not int or item.get("state", "uploaded") != "uploaded":
                raise ReleaseAPIError(f"{self.provider}: duplicate or incomplete attachment")
            result[name] = item
        return result

    def _upload(self, release_id, path):
        with path.open("rb") as data:
            if self.provider == "github":
                endpoint = f"https://uploads.github.com/repos/{self.repository}/releases/{release_id}/assets"
                self._json("POST", endpoint, params={"name": path.name}, data=data,
                           headers={"Content-Type": "application/octet-stream"})
            else:
                gitee = self.provider == "gitee"
                endpoint = f"{self.releases}/{release_id}/" + ("attach_files" if gitee else "assets")
                files = {"file" if gitee else "attachment": (path.name, data, "application/octet-stream")}
                self._json("POST", endpoint, files=files, params=None if gitee else {"name": path.name})

    def _digest(self, tag, name, item):
        if self.provider == "github" and item.get("digest"):
            return item["digest"]
        if self.provider == "github":
            url = f"{self.releases}/assets/{_id(item)}"
        elif self.provider == "gitee":
            url = f"{self.origin}/{self.repository}/attach_files/{_id(item)}/download/{name}"
        else:
            url = f"{self.origin}/{self.repository}/releases/download/{tag}/{name}"
        for hop in range(3):
            try:
                with self._request("GET", url, stream=True, headers={"Accept": "application/octet-stream"},
                                   authenticated=hop == 0 and self.provider != "gitee") as response:
                    if response.status_code in (301, 302, 303, 307, 308) and self.provider != "gitea":
                        location = response.headers.get("Location", "")
                        url = (_gitee_redirect(location) if self.provider == "gitee"
                               else _cdn_redirect(location, _GITHUB_CDNS, "/"))
                        continue
                    if response.status_code != 200:
                        raise ReleaseAPIError(f"{self.provider}: download check failed (HTTP {response.status_code})")
                    remaining = item["size"]
                    digest = hashlib.sha256()
                    for chunk in response.iter_content(256 * 1024):
                        remaining -= len(chunk)
                        if remaining < 0:
                            raise ReleaseAPIError(f"{self.provider}: attachment exceeds expected size")
                        digest.update(chunk)
                    if remaining == 0:
                        return "sha256:" + digest.hexdigest()
                    break
            except (OSError, requests.RequestException):
                raise ReleaseAPIError(f"{self.provider}: interrupted attachment verification") from None
        raise ReleaseAPIError(f"{self.provider}: incomplete attachment verification")

    @staticmethod
    def _identity(entries):
        return {name: (_id(item), item["size"], item.get("digest")) for name, item in entries.items()}

    def _verify(self, tag, path, item):
        with path.open("rb") as stream:
            digest = "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()
        if item["size"] != path.stat().st_size or self._digest(tag, path.name, item) != digest:
            raise ReleaseAPIError(f"{self.provider}: digest mismatch for {path.name}, no files replaced")

    def validate_assets(self, assets: Path) -> dict[str, Path]:
        if not assets.is_dir() or assets.is_symlink():
            raise ReleaseAPIError("Expected full release commit and staging directory")
        files = {validate_asset_name(f.name): f for f in sorted(assets.iterdir())}
        if not 0 < len(files) < 100 or any(f.is_symlink() or not f.is_file() or f.stat().st_size < 1
                                          for f in files.values()):
            raise ReleaseAPIError("Invalid or empty release directory")
        if self.provider == "gitee" and any(f.stat().st_size > 100 * 1024**2 for f in files.values()):
            raise ReleaseAPIError("Gitee: attachment exceeds the standard 100 MiB limit")
        return files

    def stage(self, tag: str, commit: str, notes: str, assets: Path) -> None:
        """Resume matching assets after interruption. Never modify a stable release."""
        validate_tag(tag)
        self._staged.pop(tag, None)
        if not re.fullmatch(r"[a-f0-9]{40}", commit):
            raise ReleaseAPIError("Expected full release commit")
        files = self.validate_assets(assets)
        if not self._authorized:
            self.preflight()
        row = self._lookup(tag)
        if row is None:
            row = self._json("POST", self.releases, json=self._metadata(tag, commit, notes, draft=True))
        stable = self._check(row, tag, commit)
        release_id = _id(row)
        entries = self._entries(row)
        if set(entries) - set(files) or (stable and set(entries) != set(files)):
            raise ReleaseAPIError(f"{self.provider}: release contains different assets")
        for name, item in entries.items():
            self._verify(tag, files[name], item)
        for name, path in files.items():
            if name not in entries:
                self._upload(release_id, path)
        refreshed = self._json("GET", f"{self.releases}/{release_id}")
        if _id(refreshed) != release_id or self._check(refreshed, tag, commit) != stable:
            raise ReleaseAPIError("Release changed during staging")
        current = self._entries(refreshed)
        if set(current) != set(files) or not self._identity(entries).items() <= self._identity(current).items():
            raise ReleaseAPIError(f"{self.provider}: release incomplete or changed")
        for name in current.keys() - entries.keys():
            self._verify(tag, files[name], current[name])
        self._staged[tag] = (release_id, commit, notes, self._identity(current))

    def publish(self, tag: str) -> None:
        """Promote only the attachments already verified in this invocation."""
        if tag not in self._staged:
            raise ReleaseAPIError(f"{self.provider}: verify attachments before publishing")
        release_id, commit, notes, expected = self._staged[tag]
        endpoint = f"{self.releases}/{release_id}"
        row = self._json("GET", endpoint)
        stable = self._check(row, tag, commit)
        if _id(row) != release_id or self._identity(self._entries(row)) != expected:
            raise ReleaseAPIError("Release changed after verification")
        if not stable:
            self._json("PATCH", endpoint, json=self._metadata(tag, commit, notes, draft=False))
        live = self._json("GET", self.releases + "/tags/" + tag, authenticated=False)
        if (_id(live) != release_id or not self._check(live, tag, commit)
                or self._identity(self._entries(live, public=True)) != expected):
            raise ReleaseAPIError(f"{self.provider}: published release not yet verified")
