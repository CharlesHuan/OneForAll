"""Exercise the release API at the prepared HTTP request boundary, without a network."""
from __future__ import annotations

import hashlib
from io import BytesIO
import json
from pathlib import Path
import secrets
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.release_api import ReleaseAPI, ReleaseAPIError

TAG = "v1.2.3"
REVISION = "f" * 40


def response(value, code=200, redirect=None):
    result = requests.Response()
    result.status_code = code
    result.raw = BytesIO(value if isinstance(value, bytes) else json.dumps(value).encode())
    if redirect:
        result.headers["Location"] = redirect
    return result


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.assets = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in ("client.exe", "hub.json"):
            (self.assets / name).write_bytes(name.encode())
        self.secret = secrets.token_hex(16)
        self.writable = True
        self.redirect = "https://foruda.gitee.com/attach_file/download"
        self.enterContext(patch("requests.adapters.HTTPAdapter.send", side_effect=self.serve))
        self.client("github")

    def client(self, provider):
        self.provider = provider
        self.api = ReleaseAPI(provider, "demo/project", "publisher", self.secret,
                              "http://127.0.0.1:3000" if provider == "gitea" else "")
        self.data = None
        self.files = []
        self.writes = []
        self.download = None

    def test_create_only_authorized_empty_gitee_repository(self):
        self.client("gitee")
        with (patch.object(self.api, "_json", side_effect=[{"login": "demo"}, None, {}]) as http,
              patch.object(self.api, "preflight") as preflight):
            self.api.initialize_gitee()
            self.assertEqual(http.call_args.args, ("POST", self.api.api + "/user/repos"))
            data = http.call_args.kwargs["json"]
            self.assertEqual(data["path"], "project")
            self.assertFalse(data["auto_init"] or data["private"])
            preflight.assert_called_once()
        with patch.object(self.api, "_json", return_value={"login": "someone"}) as http:
            with self.assertRaises(ReleaseAPIError):
                self.api.initialize_gitee()
            http.assert_called_once_with("GET", self.api.api + "/user")
        with (patch.object(self.api, "_json", side_effect=[{"login": "demo"}, {"private": True}]) as http,
              patch.object(self.api, "preflight") as preflight):
            self.api.initialize_gitee()
            self.assertTrue(all(call.args[0] == "GET" for call in http.call_args_list))
            preflight.assert_called_once()

    def serve(self, req, **kwargs):
        result = self.route(req)
        result.request = req
        result.url = req.url
        return result

    def route(self, req):
        auth = req.headers.get("Authorization", "")
        self.assertFalse(self.secret in req.url)
        url = urlsplit(req.url)
        if url.netloc == "foruda.gitee.com":
            self.assertFalse(auth)
            return response(self.download)
        if req.method == "GET" and ("/download/" in url.path or "/releases/assets/" in url.path):
            name = url.path.split("/")[-1]
            if self.provider == "gitee":
                self.assertFalse(auth)
                self.download = name.encode()
                return response(b"", 302, self.redirect)
            self.assertTrue(auth.startswith("Basic "))
            return response(name.encode())
        if req.method != "GET":
            self.writes.append(req.method)
        if not auth:
            self.assertEqual(req.method, "GET")
            self.assertFalse(self.data.get("draft"))
            self.assertFalse(self.data["prerelease"])
        if self.provider in ("github", "gitee") and auth:
            self.assertTrue(auth == "Bearer " + self.secret)
        if req.url == self.api.api + "/user":
            return response({"login": "publisher"})
        if req.url == self.api.repo:
            return response({"full_name": "demo/project", "private": False,
                             "permissions": {"push": self.writable}})
        if req.url == self.api.repo + "/collaborators/publisher/permission":
            return response({"permission": "admin" if self.writable else "read"})
        if req.url == self.api.releases + "/tags/" + TAG:
            if self.data and not self.data.get("draft"):
                return response(self.data)
            return response(None, 200 if self.provider == "gitee" else 404)
        if req.url.startswith(self.api.releases + "?"):
            self.assertIn("page=1", url.query)
            return response([self.data] if self.data else [])
        if req.url == self.api.releases:
            self.assertEqual(req.method, "POST")
            self.assertIsNone(self.data)
            self.data = {"id": 22, **json.loads(req.body), "assets": self.files}
            if self.provider == "gitee":
                self.assertNotIn("draft", self.data)
                self.assertTrue(self.data["prerelease"])
                self.data["assets"] = [{"name": "auto-source.zip"}]
            else:
                self.assertTrue(self.data["draft"])
            return response(self.data, 201)
        if req.url == self.api.releases + "/22":
            if req.method == "PATCH":
                self.data.update(json.loads(req.body))
                if self.provider == "github":
                    self.assertEqual(self.data.get("make_latest"), "true")
            return response(self.data)
        if req.url.startswith(self.api.releases + "/22/attach_files?"):
            self.assertEqual(self.provider, "gitee")
            return response(self.files)
        self.assertEqual(req.method, "POST")
        if self.provider == "github":
            self.assertEqual(url.netloc, "uploads.github.com")
            self.assertEqual(req.headers["Content-Type"], "application/octet-stream")
            name = parse_qs(url.query)["name"][0]
            raw = req.body.read()
        else:
            field = "file" if self.provider == "gitee" else "attachment"
            self.assertIn(f'name="{field}"'.encode(), req.body)
            self.assertTrue(url.path.endswith("/attach_files" if field == "file" else "/assets"))
            name = req.body.split(b'filename="')[1].split(b'"')[0].decode()
            raw = req.body.split(b"\r\n\r\n")[1].split(b"\r\n")[0]
        self.assertEqual(raw, name.encode())
        row = {"id": len(self.files) + 1, "name": name, "size": len(raw)}
        if self.provider == "github":
            row.update(digest="sha256:" + hashlib.sha256(raw).hexdigest(), state="uploaded")
        self.files.append(row)
        return response(row, 201)

    def stage(self):
        self.api.stage(TAG, REVISION, "Release notes", self.assets)

    def test_stages_resumes_publishes_and_rechecks_without_duplicate_writes(self):
        for provider in ("github", "gitea", "gitee"):
            with self.subTest(provider=provider):
                self.client(provider)
                self.stage()
                self.assertEqual(self.writes, ["POST"] * 3)
                self.files.pop()
                self.stage()
                self.assertEqual(self.writes, ["POST"] * 4)
                self.api.publish(TAG)
                self.stage()
                self.api.publish(TAG)
                self.assertEqual(self.writes, ["POST"] * 4 + ["PATCH"])

    def test_gitee_oversized_upload_is_rejected_offline(self):
        self.client("gitee")
        large = Mock(spec=Path)
        large.name = "large.apk"
        large.is_symlink.return_value = False
        large.stat.return_value.st_size = 100 * 1024**2 + 1
        with patch.object(Path, "iterdir", return_value=[large]), self.assertRaisesRegex(ReleaseAPIError, "100 MiB"):
            self.api.validate_assets(self.assets)
        self.assertFalse(self.writes)

    def test_missing_or_read_only_credentials(self):
        with self.assertRaises(ReleaseAPIError):
            ReleaseAPI("github", "demo/project", "publisher", "")
        self.writable = False
        for provider in ("github", "gitea", "gitee"):
            self.client(provider)
            with self.assertRaisesRegex(ReleaseAPIError, "write access"):
                self.stage()
            self.assertEqual(self.writes, [])

    def test_refuses_replaced_or_partial_public_assets(self):
        self.stage()
        self.files[0]["id"] += 5
        with self.assertRaisesRegex(ReleaseAPIError, "changed"):
            self.api.publish(TAG)
        self.files[0]["digest"] = "sha256:" + "0" * 64
        with self.assertRaisesRegex(ReleaseAPIError, "digest mismatch"):
            self.stage()
        with self.assertRaisesRegex(ReleaseAPIError, "verify attachments"):
            self.api.publish(TAG)
        self.data["draft"] = False
        self.files.pop()
        with self.assertRaisesRegex(ReleaseAPIError, "different assets"):
            self.stage()
        self.assertEqual(self.writes, ["POST"] * 3)

    def test_rejects_hostile_redirect_and_non_file(self):
        self.client("gitee")
        self.redirect = "https://attacker.invalid/attach_file/download"
        with self.assertRaisesRegex(ValueError, "redirect"):
            self.stage()
        (self.assets / "nested").mkdir()
        with self.assertRaisesRegex(ReleaseAPIError, "directory"):
            self.stage()

    def test_unavailable_api_and_rate_limits(self):
        for status, expected in ((401, "credentials"), (403, "rate limit"), (429, "rate limit")):
            with patch.object(self.api._http, "request", return_value=response(b"Forbidden rate limit", status)):
                with self.assertRaisesRegex(ReleaseAPIError, expected):
                    self.api.preflight()

    def test_network_errors_do_not_disclose_credentials(self):
        with patch.object(self.api._http, "request", side_effect=requests.ConnectionError(self.secret)):
            with self.assertRaises(ReleaseAPIError) as result:
                self.stage()
        self.assertFalse(self.secret in str(result.exception))


if __name__ == "__main__":
    unittest.main()
