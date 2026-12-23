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
        pub.git("push", self.sources["github"], "HEAD:refs/heads/main")
        self.private = self.commit("notes", "private development")
        self.head = self.commit("release", "new")
        pub.git("push", self.sources["gitea"], "HEAD:refs/heads/main")
        self.audit = dict(sources=lambda: [self.dev / "release"], inspect=Mock(), failures=[])
        with patch.object(pub.runpy, "run_path", return_value=self.audit):
            self.tree = pub.checked_tree(self.head)
        self.refs = lambda: {k: pub.references(v, self.tag) for k, v in self.sources.items()}
        self.cut = pub.release_revision(self.tree, self.base, self.tag, "1700000000", self.refs())

    def commit(self, filename, content):
        (self.dev / filename).write_text(content, encoding="ascii")
        pub.git("add", "--", filename)
        pub.git("commit", "-qm", content)
        return pub.text("rev-parse", "HEAD")

    def test_only_approved_files_and_public_ancestry(self):
        self.audit["inspect"].assert_called_once_with("release", b"new", True)
        pub.push_sources(self.sources, self.tag, self.cut)
        refs = self.refs()
        self.assertEqual(refs["gitea"][pub.MAIN], self.head)
        for name in ("github", "gitee"):
            self.assertEqual(refs[name][pub.MAIN], self.cut)
            self.assertEqual(refs[name]["refs/tags/" + self.tag], self.cut)
            git = ["git", "--git-dir", self.sources[name]]
            objects = subprocess.check_output([*git, "rev-list", "--all"], text=True).splitlines()
            self.assertEqual(objects, [self.cut, self.base])
            self.assertEqual(subprocess.check_output([*git, "ls-tree", "--name-only", self.cut]), b"release\n")
        self.assertEqual(pub.release_revision(self.tree, self.cut, self.tag, "1700000000", refs), self.cut)
        self.assertEqual(pub.text("rev-parse", "HEAD"), self.head)
        self.assertFalse(pub.git("status", "--porcelain"))

    def test_no_overwrite_or_public_merge(self):
        refs = self.refs()
        for key in (pub.MAIN, "refs/tags/" + self.tag):
            refs["gitee"] = {key: self.private}
            with self.assertRaises(pub.Blocked):
                pub.release_revision(self.tree, self.base, self.tag, "1700000000", refs)

    def test_no_unaudited_files(self):
        self.audit["failures"].append("rejected")
        with patch.object(pub.runpy, "run_path", return_value=self.audit), self.assertRaises(pub.Blocked):
            pub.checked_tree(self.head)

    @patch("builtins.print")
    def test_no_stable_release_on_failed_upload(self, _output):
        apis = {name: Mock() for name in pub.PROVIDERS}
        apis["gitee"].validate_assets.side_effect = pub.ReleaseAPIError("Oversized")
        with self.assertRaises(pub.ReleaseAPIError):
            pub.distribute(apis, self.sources, self.cut, self.tag, "test", self.base, self.tmp)
        self.assertFalse(self.refs()["gitee"])
        self.assertEqual(self.refs()["github"], {pub.MAIN: self.base})
        apis["gitee"].validate_assets.side_effect = None
        apis["gitee"].stage.side_effect = pub.ReleaseAPIError("Unavailable")
        with self.assertRaises(pub.ReleaseAPIError):
            pub.distribute(apis, self.sources, self.cut, self.tag, "test", self.base, self.tmp)
        for api in apis.values():
            api.publish.assert_not_called()
        apis["gitee"].stage.side_effect = None
        pub.distribute(apis, self.sources, self.cut, self.tag, "test", self.base, self.tmp)
        for name, api in apis.items():
            self.assertEqual(api.stage.call_args.args[1], self.base if name == "gitea" else self.cut)
            api.publish.assert_called_once_with(self.tag)

    def test_retry_pins_original_download_target_and_release_notes(self):
        refs = {pub.MAIN: self.base}
        with patch.object(pub.runpy, "run_path", return_value=self.audit):
            def plan(notes=None, release=self.cut):
                return pub.release_plan(self.tmp, self.tag, refs, notes, release=release)
            self.assertEqual(plan("release notes"), (self.base, "release notes"))
            refs[pub.MAIN] = self.head
            refs["refs/tags/" + self.tag] = self.base
            self.assertEqual(plan(), (self.base, "release notes"))
            with self.assertRaises(pub.Blocked):
                plan("other")
            with self.assertRaises(pub.Blocked):
                plan(release=self.head)
            refs["refs/tags/" + self.tag] = self.head
            with self.assertRaises(pub.Blocked):
                plan()


if __name__ == "__main__":
    unittest.main()
