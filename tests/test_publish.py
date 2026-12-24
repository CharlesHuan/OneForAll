"""Exercise a release against disposable local Git object databases, never an actual forge."""
from pathlib import Path
import os
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import publish as pub


class Publication(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.dev = self.tmp / "source"
        self.dev.mkdir()
        self.enterContext(patch.object(pub, "ROOT", self.dev))
        self.enterContext(patch.dict(os.environ, {
            "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.invalid",
            "GIT_CONFIG_COUNT": "0", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}))
        pub.git("init", "--quiet", "-b", "main")
        self.sources = {}
        for name in pub.PROVIDERS:
            dst = str(self.tmp / name)
            pub.git("init", "--quiet", "--bare", "-b", "main", dst)
            self.sources[name] = dst
        self.tag = "v1.2.3"
        self.base = self.commit("release", "base")
        downloads = str(self.tmp / "download.git")
        pub.git("init", "--quiet", "--bare", "-b", "main", downloads)
        for url in (downloads, self.sources["gitee"]):
            pub.git("push", url, "HEAD:" + pub.MAIN)
        pub.git("switch", "-q", "-c", "private")
        (self.dev / "docs").mkdir()
        self.private = self.commit("docs/notes", "private development")
        pub.git("push", self.sources["gitea"], "HEAD:" + pub.MAIN)
        pub.git("switch", "-q", "main")
        self.middle = self.commit("release", "middle")
        self.head = self.commit("release", "new")
        pub.git("push", self.sources["github"], "HEAD:" + pub.MAIN)
        self.audit = dict(sources=lambda: [self.dev / "release"], inspect=Mock(), failures=[])
        with patch.object(pub.runpy, "run_path", return_value=self.audit):
            self.tree = pub.checked_tree(self.head)
        self.refs = lambda: {k: pub.references(v, self.tag) for k, v in self.sources.items()}

    def commit(self, filename, content):
        (self.dev / filename).write_text(content, encoding="ascii")
        pub.git("add", "--", filename)
        pub.git("commit", "-qm", content)
        return pub.text("rev-parse", "HEAD")

    def test_only_approved_files_and_public_ancestry(self):
        self.audit["inspect"].assert_called_once_with("release", b"new", True)
        for provider, url in self.sources.items():
            pub.push_source(provider, url, self.tag, self.head)
        refs = self.refs()
        private = refs["gitea"][pub.MAIN]
        self.assertEqual(pub.text("rev-parse", private + "^1"), self.private)
        self.assertEqual(pub.text("rev-parse", private + "^2"), self.head)
        self.assertEqual(pub.text("show", private + ":docs/notes"), "private development")
        self.assertEqual(pub.text("show", private + ":release"), "new")
        for name in ("github", "gitee"):
            self.assertEqual(refs[name][pub.MAIN], self.head)
            git = ["git", "--git-dir", self.sources[name]]
            objects = subprocess.check_output([*git, "rev-list", "--all"], text=True).splitlines()
            self.assertEqual(objects, [self.head, self.middle, self.base])
            self.assertEqual(subprocess.check_output([*git, "ls-tree", "--name-only", self.head]), b"release\n")
        for provider, url in self.sources.items():
            self.assertEqual(refs[provider]["refs/tags/" + self.tag], self.head)
            pub.push_source(provider, url, self.tag, self.head)
        self.assertEqual(self.refs(), refs)
        self.assertEqual(pub.text("rev-parse", "HEAD"), self.head)
        self.assertFalse(pub.git("status", "--porcelain"))

    def test_no_overwrite_or_public_merge(self):
        with self.assertRaises(pub.Blocked):
            pub.check_primary({pub.MAIN: self.base}, self.tag, self.head)
        pub.git("push", self.sources["gitee"], self.base + ":refs/tags/" + self.tag)
        with self.assertRaises(pub.Blocked):
            pub.push_source("gitee", self.sources["gitee"], self.tag, self.head)
        self.assertEqual(self.refs()["gitee"][pub.MAIN], self.base)
        pub.git("switch", "-q", "private")
        changed = self.commit("release", "independent")
        pub.git("push", self.sources["gitea"], "HEAD:" + pub.MAIN)
        with self.assertRaises(pub.Blocked):
            pub.push_source("gitea", self.sources["gitea"], self.tag, self.head)
        self.assertEqual(self.refs()["gitea"], {pub.MAIN: changed})

    def test_no_unaudited_files(self):
        self.audit["failures"].append("rejected")
        with patch.object(pub.runpy, "run_path", return_value=self.audit), self.assertRaises(pub.Blocked):
            pub.checked_tree(self.head)

    def distribute(self, apis):
        feeds = {name: Mock(provider=name) for name in pub.PROVIDERS}
        feeds["gitea"].origin = str(self.tmp)
        feeds["gitea"].repository = "download"
        with patch.object(pub, "api_for", side_effect=lambda channel: apis[channel.provider]):
            pub.distribute(feeds, self.sources, self.head, self.tag, "test", self.tmp,
                           lambda name: self.tmp / name, apis["github"])

    @patch("builtins.print")
    def test_github_must_be_published_before_mirrors(self, _output):
        apis = {name: Mock() for name in pub.PROVIDERS}
        before = self.refs()
        for step in ("validate_assets", "stage", "publish"):
            action = getattr(apis["github"], step)
            action.side_effect = pub.ReleaseAPIError("Unavailable")
            with self.assertRaises(pub.ReleaseAPIError):
                self.distribute(apis)
            action.side_effect = None
            for mirror in pub.MIRRORS:
                self.assertEqual(self.refs()[mirror], before[mirror])
                apis[mirror].preflight.assert_not_called()

    @patch("builtins.print")
    def test_independent_mirrors_and_retry(self, _output):
        apis = {name: Mock() for name in pub.PROVIDERS}
        apis["gitea"].preflight.side_effect = pub.ReleaseAPIError("offline")
        with self.assertRaises(pub.Blocked):
            self.distribute(apis)
        apis["github"].publish.assert_called_once_with(self.tag)
        apis["gitee"].publish.assert_called_once_with(self.tag)
        self.assertEqual(self.refs()["gitea"], {pub.MAIN: self.private})
        apis["gitea"].preflight.side_effect = None
        apis["gitee"].validate_assets.side_effect = pub.ReleaseAPIError("Oversized")
        with self.assertRaises(pub.Blocked):
            self.distribute(apis)
        apis["gitea"].publish.assert_called_once_with(self.tag)
        apis["gitee"].validate_assets.side_effect = None
        self.distribute(apis)
        for name, api in apis.items():
            self.assertEqual(api.stage.call_args.args[1], self.base if name == "gitea" else self.head)
            api.publish.assert_called_with(self.tag)

    def test_retry_pins_original_download_target_and_release_notes(self):
        refs = {pub.MAIN: self.base}
        with patch.object(pub.runpy, "run_path", return_value=self.audit):
            def plan(notes=None, release=self.head):
                return pub.release_plan(self.tmp, self.tag, notes, release=release)
            self.assertEqual(plan("release notes"), "release notes")
            self.assertEqual(pub.download_target(self.tmp, refs, self.tag), self.base)
            refs[pub.MAIN] = self.head
            refs["refs/tags/" + self.tag] = self.base
            self.assertEqual(plan(), "release notes")
            self.assertEqual(pub.download_target(self.tmp, refs, self.tag), self.base)
            with self.assertRaises(pub.Blocked):
                plan("other")
            with self.assertRaises(pub.Blocked):
                plan(release=self.base)
            refs["refs/tags/" + self.tag] = self.head
            with self.assertRaises(pub.Blocked):
                pub.download_target(self.tmp, refs, self.tag)


if __name__ == "__main__":
    unittest.main()
