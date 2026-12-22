"""Exercise only disposable repositories with synthetic history."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools import eva_workspace as workspace


@unittest.skipUnless(shutil.which("git"), "Git required")
class SnapshotTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "private"
        workspace.create_private(self.home)
        self.repo = self.home / "project"
        self.repo.mkdir()
        self.archive = self.home / "transfer.bundle"
        self.restored = self.home / "new workspace"
        self.run_git("init", "--quiet", "--template=", "-b", "test-branch")
        self.commit("first.txt", "sample")
        self.commit("second.txt", "another")

    def run_git(self, *args):
        return workspace.git(self.repo, "-c", "user.name=Demo", "-c", "user.email=example@example.org", *args)

    def commit(self, name, value):
        (self.repo / name).write_bytes(value.encode())
        self.run_git("add", name)
        self.run_git("commit", "-qm", "fixture")

    def test_safe_restore_and_no_overwrite(self):
        with patch.dict(os.environ, GIT_DIR="bad", GIT_WORK_TREE="ignored"):
            head, digest = workspace.backup(self.repo, self.archive)
            self.assertEqual(head, workspace.restore(self.archive, self.restored, digest))
        self.assertEqual(workspace.git(self.restored, "branch", "--show-current").strip(), b"test-branch")
        self.assertEqual(workspace.git(self.restored, "rev-list", "--count", "HEAD").strip(), b"2")
        self.assertEqual(workspace.git(self.restored, "remote"), b"")
        self.assertEqual((self.restored / "first.txt").read_bytes(), b"sample")
        with self.assertRaises(ValueError):
            workspace.backup(self.repo, self.archive)
        with self.assertRaises(ValueError):
            workspace.restore(self.archive, self.restored, digest)
        self.assertEqual(workspace.digest(self.archive), digest)

    def test_git_sha256_branch_and_no_remote(self):
        self.repo = self.home / "modern"
        self.repo.mkdir()
        self.run_git("init", "--quiet", "--template=", "--object-format=sha256", "-b", "feature/demo")
        self.commit("demo.txt", "content")
        self.run_git("remote", "add", "origin", "https://example.invalid/project")
        self.run_git("branch", "unrelated")
        head, digest = workspace.backup(self.repo, self.archive)
        self.assertEqual(len(head), 64)
        self.assertEqual(workspace.restore(self.archive, self.restored, digest), head)
        self.assertEqual(workspace.git(self.restored, "rev-parse", "HEAD").decode().strip(), head)
        self.assertEqual(workspace.git(self.restored, "for-each-ref", "--format=%(refname)").strip(),
                         b"refs/heads/feature/demo")
        self.assertEqual(workspace.git(self.restored, "remote"), b"")

    def test_reject_silent_index_flags_and_home_directory(self):
        with patch.object(Path, "home", return_value=self.repo), self.assertRaisesRegex(ValueError, "用户主目录"):
            workspace.backup(self.repo, self.archive)
        for flag in ("assume-unchanged", "skip-worktree"):
            with self.subTest(flag=flag):
                self.run_git("update-index", "--" + flag, "first.txt")
                (self.repo / "first.txt").write_bytes(b"local")
                self.assertEqual(self.run_git("status", "--porcelain=v1"), b"")
                with self.assertRaisesRegex(ValueError, "索引"):
                    workspace.backup(self.repo, self.archive)
                self.assertFalse(self.archive.exists())
                (self.repo / "first.txt").write_bytes(b"sample")
                self.run_git("update-index", "--no-" + flag, "first.txt")

    def test_digest_and_size_checks(self):
        _, digest = workspace.backup(self.repo, self.archive)
        with patch.object(workspace, "LIMIT", 50), self.assertRaises(ValueError):
            workspace.restore(self.archive, self.restored, digest)
        self.archive.write_bytes(self.archive.read_bytes() + b"corrupt")
        with self.assertRaises(ValueError):
            workspace.restore(self.archive, self.restored, digest)
        self.assertFalse(self.restored.exists())

    def test_dirty_sensitive_and_lfs(self):
        temp = self.repo / "unsaved.txt"
        temp.write_text("not committed")
        with self.assertRaises(ValueError):
            workspace.backup(self.repo, self.archive)
        temp.unlink()
        self.commit("large.txt", "version https://git-lfs.github.com/spec/v1\n")
        with self.assertRaisesRegex(ValueError, "LFS"):
            workspace.backup(self.repo, self.archive)
        self.commit(".env", "redacted")
        with self.assertRaisesRegex(ValueError, "敏感"):
            workspace.backup(self.repo, self.archive)
        self.assertFalse(self.archive.exists())

    def test_confirmation_and_scope(self):
        with self.assertRaises(ValueError):
            workspace.create_private(self.home)
        cmd = [sys.executable, "-B", str(ROOT / "tools/eva_workspace.py"),
               "backup", str(self.repo), str(self.archive)]
        result = subprocess.run(cmd, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.archive.exists())
        with self.assertRaises(ValueError):
            workspace.backup(self.repo, self.repo / "unsafe.bundle")
        with self.assertRaises(ValueError):
            workspace.backup(self.repo, Path("relative.bundle"))
        self.run_git("config", "filter.check.clean", "false")
        with self.assertRaisesRegex(ValueError, "自定义"):
            workspace.backup(self.repo, self.archive)


if __name__ == "__main__":
    unittest.main()
