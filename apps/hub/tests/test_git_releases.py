"""Exercise all release providers with a loopback origin. No credentials or external requests."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import urllib3

from eva_hub.git_releases import GitReleases, ReleaseAsset, ReleaseError, _transfer_budget


class ReleaseTests(unittest.TestCase):
    def test_large_client_downloads_have_a_bounded_slow_link_budget(self):
        self.assertEqual(_transfer_budget(None), 30)
        self.assertEqual(_transfer_budget(8192), 180)
        self.assertGreater(_transfer_budget(50_000_000), 400)
        self.assertEqual(_transfer_budget(512 << 20), 900)

    def setUp(self):
        self.dest = Path(self.enterContext(tempfile.TemporaryDirectory())) / "kit.zip"
        self.requests = []
        self.replies = []
        self.release = {
            "url": "https://canonical.example.org/api/v1/repos/org/releases/releases/5",
            "tag_name": "v0.8-clean.1", "prerelease": False, "draft": False,
            "body": "Ignored", "assets": [{"name": "kit.zip", "size": 4,
                                          "browser_download_url": "https://other.example.org/ignored"}],
        }
        self.path = "/org/releases/releases/download/v0.8-clean.1/kit.zip"

    def serve(self):
        requests, replies = self.requests, self.replies

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                requests.append((self.path, self.headers))
                status, headers, body = replies.pop(0) if replies else (404, {}, b"")
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

        server = self.enterContext(HTTPServer(("127.0.0.1", 0), Handler))
        worker = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server.shutdown)
        return server.server_port

    def gitea(self):
        return GitReleases("gitea", "org/releases", f"http://127.0.0.1:{self.serve()}/")

    def test_gitea_download_reuses_configured_origin_not_advertised_alias(self):
        source = self.gitea()
        self.assertFalse(source.origin.endswith("/"))
        self.replies.extend([(200, {}, json.dumps(self.release).encode()),
                             (200, {"Content-Length": "4"}, b"file")])
        with patch.dict("os.environ", HTTP_PROXY="http://127.0.0.1:1", NO_PROXY=""):
            tag, assets = source.release()
            self.assertEqual(assets, {"kit.zip": ReleaseAsset(4)})
            source.download(tag, "kit.zip", assets["kit.zip"], self.dest)
        self.assertEqual(self.dest.read_bytes(), b"file")
        self.assertEqual([path for path, _ in self.requests],
                         ["/api/v1/repos/org/releases/releases/latest", self.path])
        for _, fields in self.requests:
            self.assertTrue(fields["User-Agent"])
            self.assertFalse({"authorization", "cookie", "proxy-authorization"} & {k.lower() for k in fields})

    def test_pinned_tag_uses_exact_release(self):
        source = self.gitea()
        self.replies.extend([(200, {}, json.dumps(self.release).encode())] * 2)
        self.assertEqual(source.release("v0.8-clean.1")[0], "v0.8-clean.1")
        self.assertEqual(self.requests[0][0], "/api/v1/repos/org/releases/releases/tags/v0.8-clean.1")
        with self.assertRaises(ReleaseError):
            source.release("other")

    def test_github_api_then_github_and_only_the_trusted_asset_cdn(self):
        port = self.serve()
        source = GitReleases("github", "org/releases")
        self.assertEqual(source.origin, "https://github.com")
        self.release["url"] = "https://api.github.com/repos/org/releases/releases/5"
        self.release["assets"][0]["id"] = 789
        location = "https://release-assets.githubusercontent.com/asset/123?expires=5"
        self.replies.extend([(200, {}, json.dumps(self.release).encode()),
                             (302, {"Location": location}, b""), (200, {}, b"file")])
        with patch("urllib3.PoolManager.connection_from_host", side_effect=lambda *a, **kw:
                   urllib3.HTTPConnectionPool("127.0.0.1", port)) as connect:
            tag, sizes = source.release()
            source.download(tag, "kit.zip", sizes["kit.zip"], self.dest)
            self.assertEqual([call.args[0] for call in connect.call_args_list],
                             ["api.github.com", "api.github.com", "release-assets.githubusercontent.com"])
        self.assertEqual([path for path, _ in self.requests],
                         ["/repos/org/releases/releases/latest", "/repos/org/releases/releases/assets/789",
                          "/asset/123?expires=5"])
        self.assertEqual(self.requests[1][1]["Accept"], "application/octet-stream")
        for bad in (0, True, "123/other", -1, 2**63):
            with self.assertRaises(ReleaseError):
                ReleaseAsset(4, bad)
        self.assertEqual(self.dest.read_bytes(), b"file")

    def test_gitee_uses_the_attachment_listing_and_ignores_generated_archives(self):
        source = GitReleases("gitee", "Org/Releases")
        self.assertEqual(source.origin, "https://gitee.com")
        port = self.serve()
        tag = self.release["tag_name"]
        index = {"tag_name": tag, "id": 76, "prerelease": False,
                 "assets": [{"name": "kit.zip"}, {"name": tag + ".zip"}]}
        attachment = {"name": "kit.zip", "size": 4, "id": 57,
                      "browser_download_url": "https://gitee.com" + self.path}
        listing = [(200, {}, json.dumps(obj).encode()) for obj in (index, [attachment])]
        self.replies.extend(listing * 2 + [
            (302, {"Location": "https://foruda.gitee.com/attach_file/13/kit.zip?expires=123"}, b""),
            (200, {"Content-Length": "4"}, b"file")])
        with patch("urllib3.PoolManager.connection_from_host", side_effect=lambda *a, **kw:
                   urllib3.HTTPConnectionPool("127.0.0.1", port)) as connect:
            current, assets = source.release()
            self.assertEqual(source.release(tag), (current, assets))
            self.assertEqual(assets, {"kit.zip": ReleaseAsset(4, 57)})
            source.download(current, "kit.zip", assets["kit.zip"], self.dest)
            self.assertEqual([call.args[0] for call in connect.call_args_list],
                             ["gitee.com"] * 5 + ["foruda.gitee.com"])
        self.assertEqual(self.dest.read_bytes(), b"file")
        api = "/api/v5/repos/Org/Releases/releases/"
        files = api + "76/attach_files?page=1&per_page=100"
        self.assertEqual([p for p, _ in self.requests],
                         [api + "latest", files, api + "tags/" + tag, files,
                          "/Org/Releases/attach_files/57/download/kit.zip", "/attach_file/13/kit.zip?expires=123"])
        for _, headers in self.requests:
            self.assertFalse({"authorization", "cookie", "proxy-authorization"} & {k.lower() for k in headers})

    def test_gitee_rejects_foreign_or_ambiguous_attachments_and_unsafe_redirects(self):
        with self.assertRaises(ReleaseError):
            GitReleases("gitee", "org/releases", "https://example.org")
        source = GitReleases("gitee", "org/releases")
        port = self.serve()
        tag = self.release["tag_name"]
        index = {"tag_name": tag, "id": 76, "prerelease": False}
        url = "https://gitee.com" + self.path
        entry = {"name": "kit.zip", "size": 4, "id": 57, "browser_download_url": url}
        with patch("urllib3.PoolManager.connection_from_host", side_effect=lambda *a, **kw:
                   urllib3.HTTPConnectionPool("127.0.0.1", port)):
            for change in ({"draft": True}, {"prerelease": True}, {"id": True}, {"id": "42"}):
                self.replies.append((200, {}, json.dumps({**index, **change}).encode()))
                with self.assertRaises(ReleaseError):
                    source.release()
            for rows in ([], [entry, entry], [{**entry, "size": False}], [{**entry, "id": None}],
                         [{**entry, "browser_download_url": url.replace("/org/", "/other/")}],
                         [{**entry, "browser_download_url": url.replace(tag, tag.upper())}],
                         [{**entry, "browser_download_url": url + "?arg=1"}],
                         [{**entry, "browser_download_url": url.replace("kit.zip", "Kit.zip")}]):
                self.replies.extend((200, {}, json.dumps(o).encode()) for o in (index, rows))
                with self.assertRaises(ReleaseError):
                    source.release()
            for location in ("https://foruda.gitee.com.example.org/attach_file/kit.zip",
                             "https://foruda.gitee.com/login", "http://foruda.gitee.com/attach_file/x",
                             "https://user@foruda.gitee.com/attach_file/x",
                             "https://objects.githubusercontent.com/attach_file/x"):
                self.replies.append((302, {"Location": location}, b""))
                with self.assertRaises(ReleaseError):
                    source.download(tag, "kit.zip", ReleaseAsset(4, 57), self.dest)
                self.assertFalse(self.dest.exists())

    def test_rejects_untrusted_origins_and_path_components(self):
        for invalid in ("https://other.example.org", "http://github.com"):
            with self.assertRaises(ReleaseError):
                GitReleases("github", "org/releases", invalid)
        for server in ("", "http://public.example.org", "http://203.0.113.4", "http://169.254.169.254",
                       "https://user@example.org", "https://example.org?x", "https://example.org/#x",
                       "https://example.org/path", "https://example.org:0", "https://example.org\n"):
            with self.assertRaises(ReleaseError):
                GitReleases("gitea", "org/releases", server)
        for name in ("org", "a/..", "../repo", "a/b/c", "org/r%2ff", "org/r?x"):
            with self.assertRaises(ReleaseError):
                GitReleases("github", name)
        for origin in ("http://10.1.2.3:3000", "http://[::1]:3000", "https://scm.example.org"):
            self.assertEqual(GitReleases("gitea", "org/releases", origin).origin, origin)
        source = self.gitea()
        for tag, name, size in (("../v1", "f", 1), ("v1", "/f", 1), ("v1", "f", True), ("v1", "f", 1 << 32)):
            with self.assertRaises(ReleaseError):
                source.download(tag, name, ReleaseAsset(size), self.dest)
        self.assertFalse(self.dest.exists())
        self.assertFalse(self.requests)

    def test_rejects_wrong_repository_unstable_or_ambiguous_metadata(self):
        source = self.gitea()
        for changes in ({"url": "https://canonical.example.org/api/v1/repos/wrong/releases/releases/5"},
                        {"url": self.release["url"] + "?incorrect"},
                        {"draft": True}, {"prerelease": True}, {"tag_name": "v1%2ff"},
                        {"assets": [{"name": "a", "size": False}]}, {"assets": self.release["assets"] * 2}):
            self.replies.append((200, {}, json.dumps({**self.release, **changes}).encode()))
            with self.assertRaises(ReleaseError):
                source.release()
        for reply in ((200, {"Content-Length": str(8 << 20)}, b""), (200, {}, b"<html>"),
                      (301, {"Location": "https://other.example.org"}, b"")):
            self.replies.append(reply)
            with self.assertRaises(ReleaseError):
                source.release()

    def test_failed_download_never_leaves_a_file_or_replaces_old_content(self):
        source = self.gitea()
        for reply in ((200, {"Content-Length": "4"}, b"abc"), (200, {}, b"abcde"),
                      (200, {"Content-Encoding": "gzip"}, b"data"),
                      (200, {"Transfer-Encoding": "chunked", "Content-Length": "4"}, b"data"),
                      (200, {"Content-Length": "3"}, b"abc"), (404, {}, b""),
                      (302, {"Location": "https://objects.githubusercontent.com/path"}, b"")):
            self.replies.append(reply)
            with self.assertRaises(ReleaseError):
                source.download("v1", "file.zip", ReleaseAsset(4), self.dest)
            self.assertFalse(self.dest.exists())
        self.dest.write_bytes(b"original")
        with self.assertRaises(ReleaseError):
            source.download("v1", "file.zip", ReleaseAsset(4), self.dest)
        self.assertEqual(self.dest.read_bytes(), b"original")

    def test_connection_refused_once_then_recovers(self):
        source = self.gitea()
        self.replies.append((200, {}, json.dumps(self.release).encode()))
        connect = urllib3.util.connection.create_connection
        tries = []

        def transient(*args, **kwargs):
            tries.append(True)
            if len(tries) == 1:
                raise ConnectionRefusedError
            return connect(*args, **kwargs)

        with patch("urllib3.util.connection.create_connection", side_effect=transient):
            self.assertEqual(source.release()[0], self.release["tag_name"])
        self.assertEqual(len(tries), 2)

    def test_timeout_before_headers_retries_once(self):
        source = self.gitea()
        self.replies.append((200, {}, json.dumps(self.release).encode()))
        request = urllib3.connection.HTTPConnection.request
        attempts = []

        def read_timeout(client, *args, **kwargs):
            attempts.append(True)
            if len(attempts) == 1:
                raise urllib3.exceptions.ReadTimeoutError(None, "/", "timeout")
            return request(client, *args, **kwargs)

        with patch.object(urllib3.connection.HTTPConnection, "request", read_timeout):
            self.assertEqual(source.release()[0], self.release["tag_name"])
        self.assertEqual(len(attempts), 2)

    def test_chunked_asset_and_sanitized_timeout(self):
        source = self.gitea()
        with patch("urllib3.PoolManager.request", side_effect=TimeoutError("private transport details")):
            with self.assertRaises(ReleaseError) as raised:
                source.download("v1", "file.zip", ReleaseAsset(4), self.dest)
            self.assertNotIn("private", str(raised.exception))
            self.assertFalse(self.dest.exists())
        self.replies.append((200, {"Transfer-Encoding": "chunked"}, b"2\r\nda\r\n2\r\nta\r\n0\r\n\r\n"))
        source.download("v1", "file.zip", ReleaseAsset(4), self.dest)
        self.assertEqual(self.dest.read_bytes(), b"data")

    def test_github_never_redirects_to_untrusted_locations(self):
        port = self.serve()
        source = GitReleases("github", "org/releases")
        for location in ("https://objects.githubusercontent.com.example.org/path",
                         "https://example.org@objects.githubusercontent.com/path",
                         "http://objects.githubusercontent.com/path", "https://github.com/org/private",
                         "https://objects.githubusercontent.com:444/path"):
            self.replies.append((302, {"Location": location}, b""))
            with patch("urllib3.PoolManager.connection_from_host", side_effect=lambda *a, **kw:
                       urllib3.HTTPConnectionPool("127.0.0.1", port)) as connect:
                with self.assertRaises(ReleaseError) as raised:
                    source.download("v1", "file.zip", ReleaseAsset(4), self.dest)
                self.assertEqual(connect.call_count, 1)
            self.assertNotIn(location, str(raised.exception))
            self.assertFalse(self.dest.exists())
