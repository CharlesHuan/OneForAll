"""Exercise a fresh installation, then restart with an edited external route file."""
from __future__ import annotations

import argparse
import base64
import contextlib
from dataclasses import replace
import hashlib
import io
import json
import os
import runpy
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "apps/hub"), str(ROOT / "apps/relay")]

from apps.hub.run import check_data, check_setup, guide, health, initialize, prompt_secret, seed_channel
from eva_hub.config import HubConfig
from eva_hub.crypto import ensure_self_signed_tls
from eva_hub.server import EvaHubServer
from scripts.deploy import MEMORY_URL, compose, configure, private_ports
from scripts import deploy, hub_updater, install
from tools.eva_enroll import credentials, post_json
from tools.eva_sync_chats import push_chat


class FullInstall(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {k: v for k, v in os.environ.items()
                                                  if not k.startswith("EVA_")}, clear=True))

    def test_optional_python_archive(self):
        archive = self.home / "EVA Install.pyz"
        subprocess.run([sys.executable, "-B", ROOT / "scripts/check-clean.py", "--installer", archive],
                       cwd=ROOT, check=True, capture_output=True, timeout=60)
        with zipfile.ZipFile(archive) as bundle:
            self.assertNotIn("updates.json", bundle.namelist())
        result = subprocess.run([sys.executable, "-I", "-S", "-B", "-X", "utf8", archive, "--help"],
                                check=True, capture_output=True, timeout=15)
        self.assertIn(b"--with-updates", result.stdout)

    def test_apk_requires_upstream_notices(self):
        verify = runpy.run_path(str(ROOT / "scripts/check-clean.py"))["verify_apk"]
        arm64 = b"\x7fELF\x02" + bytes(13) + b"\xb7\0"
        entries = {"assets/index.android.bundle": b"js", "AndroidManifest.xml": b"<manifest/>",
                   "lib/arm64-v8a/libeva_zt.so": arm64, "lib/arm64-v8a/libappmodules.so": arm64,
                   "assets/licenses/libzt.txt": b"fixture", "assets/licenses/ZeroTierOne.txt": b"fixture",
                   "assets/licenses/DSH-Remote-MIT.txt": (ROOT / "LICENSE").read_bytes(),
                   "assets/licenses/Happier.txt": (ROOT / "licenses/Happier.txt").read_bytes(),
                   "assets/licenses/Pixelarticons.txt": (ROOT / "licenses/Pixelarticons.txt").read_bytes()}

        def check(files):
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as apk:
                for path, content in files.items():
                    apk.writestr(path, content)
            with contextlib.redirect_stdout(io.StringIO()):
                verify(data, "arm64-v8a")

        check(entries)
        for name in ("assets/licenses/DSH-Remote-MIT.txt", "assets/licenses/Happier.txt",
                     "assets/licenses/Pixelarticons.txt"):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "missing runtime/license"):
                check({k: v for k, v in entries.items() if k != name})
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "license differs"):
                check({**entries, name: b"wrong notice"})

    def test_git_installer_rejects_bad_source(self):
        generate = runpy.run_path(str(ROOT / "scripts/prepare-release.py"))["git_installer"]
        profile = json.dumps(dict(provider="github", repository="demo/releases",
                                  releaseTag="v1", manifestSha256="a"*64)).encode()
        for url in ("https://user@example.org/demo/code.git", "http://example.org/demo/code.git",
                    "https://example.org/demo/code.git?query", "file:///tmp/code", "-u", "https://example.org/.git"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                generate(url, "v1", "a"*40, profile)
        with self.assertRaises(ValueError):
            generate("https://example.org/demo/code.git", "v1", "HEAD", profile)

    @unittest.skipUnless(shutil.which("git"), "requires Git")
    def test_git_installer_fresh_repeat_upgrade_and_safe_failures(self):
        bash = shutil.which("bash")
        if os.name == "nt":
            git_bash = Path(shutil.which("git")).parents[1] / "bin/bash.exe"
            bash = str(git_bash) if git_bash.is_file() else None
        if not bash:
            self.skipTest("requires Bash")
        generate = runpy.run_path(str(ROOT / "scripts/prepare-release.py"))["git_installer"]
        url = "https://example.org/demo/source.git"
        remote = self.home / "fixture"
        remote.mkdir()
        env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="file", GIT_CONFIG_COUNT="1",
                   GIT_CONFIG_KEY_0=f"url.{remote.as_uri()}.insteadOf", GIT_CONFIG_VALUE_0=url)

        def git(*args, cwd=remote):
            return subprocess.run(["git", *args], env=env, cwd=cwd, check=True, capture_output=True,
                                  timeout=15).stdout.decode().strip()

        git("init", "-q")
        shutil.copyfile(ROOT / ".gitignore", remote / ".gitignore")
        (remote / "scripts").mkdir()
        (remote / "scripts/install.sh").write_bytes(
            b'printf "wizard %s %s" "$#" "$1"\nprintf "%s" "$EVA_INSTALL_PROFILE" | sha256sum\n')
        commits = {}
        for tag in ("v1", "v2", "blocked"):
            (remote / "version").write_text(tag)
            if tag == "blocked":
                (remote / "config").mkdir()
                (remote / "config/template").touch()
                git("add", "-f", "config/template")
            git("add", ".")
            git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", tag)
            git("tag", tag)
            commits[tag] = git("rev-parse", "HEAD")
        script = self.home / "EVA Install.sh"
        profile = json.dumps(dict(provider="github", repository="demo/releases",
                                  releaseTag="v1", manifestSha256="b"*64)).encode()

        def launch(tag, expected=None, *, success=True):
            script.write_bytes(generate(url, tag, expected or commits[tag], profile))
            result = subprocess.run([bash, script.name, "a b"], cwd=self.home, env=env,
                                    capture_output=True, timeout=30)
            if success:
                self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
                self.assertIn(b"wizard 1 a b" + hashlib.sha256(profile).hexdigest().encode(), result.stdout)
            else:
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(b"wizard", result.stdout)

        checkout = self.home / "source"
        launch("v1")
        config = checkout / "config"
        if os.name != "nt":
            config.symlink_to(remote / "config", target_is_directory=True)
            launch("v1", success=False)
            config.unlink()
        config.mkdir(mode=0o700)
        marker = config / "hub.env"
        marker.write_text("operator-owned")
        stamp = marker.stat().st_mtime_ns
        self.assertEqual(git("status", "--porcelain", cwd=checkout), "")
        git("add", "-f", "config/hub.env", cwd=checkout)
        launch("v1", success=False)
        git("restore", "--staged", "--", "config/hub.env", cwd=checkout)
        ignored = checkout / "foreign.log"
        ignored.touch()
        launch("v1", success=False)
        ignored.unlink()
        if os.name != "nt":
            config.chmod(0)
        try:
            launch("v1")
        finally:
            if os.name != "nt":
                config.chmod(0o700)
        launch("v2", "c"*40, success=False)
        self.assertEqual(git("rev-parse", "HEAD", cwd=checkout), commits["v1"])
        launch("v2")
        self.assertEqual((checkout / "version").read_text(), "v2")
        launch("blocked", success=False)
        self.assertEqual(git("rev-parse", "HEAD", cwd=checkout), commits["v2"])
        self.assertFalse((config / "template").exists())
        self.assertEqual(marker.stat().st_mtime_ns, stamp)
        git("checkout", "--detach", "--quiet", commits["blocked"], cwd=checkout)
        launch("blocked", success=False)
        git("checkout", "--detach", "--quiet", commits["v2"], cwd=checkout)
        git("switch", "-c", "manual", cwd=checkout)
        launch("v1", success=False)
        (checkout / "version").write_text("user edits")
        launch("v2", success=False)
        self.assertEqual((checkout / "version").read_text(), "user edits")

    def wizard(self, *args, occupied=False, bundled=None, default_home=False):
        location = [] if default_home else ["--home", str(self.home)]
        with (patch.object(install, "preflight"), patch.object(install, "existing_project", return_value=occupied),
              patch.object(install, "check_ports"), patch.object(install, "local_addresses", return_value={}),
              patch.object(install, "confirm", return_value=True),
              patch.object(sys, "argv", ["install.py", *location, *args]),
              patch.object(install, "initial_mounts", return_value=[]),
              patch.object(install, "setup_updater") as setup,
              patch("scripts.deploy.compose") as docker):
            install.main(bundled)
            self.setup_updater = setup
        return docker

    def node_wizard(self, *args, responses=(), initialized="no", paired="no", tty=True, occupied=False,
                    default_home=False, leaked_port=False, caddy_error=False):
        calls = []

        def command(cmd, **options):
            self.assertEqual(cmd[:4], ["docker", "compose", "--project-name", "eva-remote-node"])
            self.assertFalse(any(k.startswith(("EVA_", "COMPOSE_")) for k in options["env"]))
            self.assertNotIn("hub", cmd)
            self.assertNotIn("basic-memory", cmd)
            self.assertTrue(Path(cmd[cmd.index("--env-file") + 1]).is_file())
            calls.append(cmd)
            if cmd[-3:] == ["config", "--format", "json"]:
                config = install.read_node_env(Path(cmd[cmd.index("--env-file") + 1]))
                overlay = "compose.node-local.yaml" if "EVA_TLS_ISSUER" in config else "compose.node-tls.yaml"
                self.assertIn(str(deploy.DEPLOY / overlay), cmd)
                port = {"published": config["EVA_TLS_PORT"], "host_ip": config["EVA_TLS_IP"], "target": 443}
                services = {"relay": {"ports": [port] if leaked_port else []}, "https": {"ports": [port]}}
                return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"services": services}))
            if caddy_error and "validate" in cmd:
                raise subprocess.CalledProcessError(1, cmd)
            if cmd[-1] in ("init", "pair"):
                self.assertIsNone(options["stdout"])
                self.assertNotIn("-T", cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout={"initialized": initialized, "paired": paired}.get(cmd[-1]))

        with (patch.dict(os.environ, EVA_PUBLISH_IP="0.0.0.0", COMPOSE_PROFILES="full"),
              patch.object(install, "updater_supported", return_value=False),
              patch.object(install, "ask", side_effect=responses),
              patch.object(sys.stdin, "isatty", return_value=tty),
              patch.object(sys.stdout, "isatty", return_value=tty),
              patch.object(subprocess, "run", side_effect=command)):
            full = self.wizard(*args, occupied=occupied, default_home=default_home)
        full.assert_not_called()
        self.setup_updater.assert_not_called()
        return calls

    def test_interactive_node_pair_and_reuse(self):
        calls = self.node_wizard(responses=["2", "2", "https://relay.example.org:8443", "10.3.0.7"])
        self.assertEqual([cmd[-1] for cmd in calls], ["--quiet", "relay", "initialized", "init", "relay", "paired", "pair"])
        self.assertEqual(calls[-1][-5:], ["relay", "python", "-m", "relay", "pair"])
        self.assertEqual(set(self.home.iterdir()), {self.home / "node.env"})
        env = (self.home / "node.env").read_bytes()
        self.assertIn(b"EVA_RELAY_ORIGINS=http://10.3.0.7:18090", env)
        self.assertIn(b"EVA_PUBLIC_URL=https://relay.example.org:8443", env)
        self.assertNotIn(b"PASSWORD", env)
        self.assertEqual(self.node_wizard("status", tty=False)[-1][-2:], ["ps", "relay"])
        self.assertEqual([cmd[-1] for cmd in self.node_wizard("pair")], ["--quiet", "pair"])
        for action in ["install", "upgrade"]:
            calls = self.node_wizard(action, initialized="yes", paired="yes")
            self.assertFalse(any(cmd[-1] in ("init", "pair") for cmd in calls))
            self.assertEqual((self.home / "node.env").read_bytes(), env)
        with self.assertRaises(SystemExit):
            self.node_wizard("upgrade", initialized="no")
        with self.assertRaises(SystemExit):
            self.node_wizard("pair", tty=False)

    def test_node_ignores_unrelated_legacy_hub(self):
        root = self.home / "src"
        local = root / "config"
        legacy = self.home / ".eva-remote"
        legacy.mkdir()
        (legacy / "hub.env").write_bytes(b"existing")
        with patch.object(deploy, "ROOT", root), patch.object(Path, "home", return_value=self.home):
            with self.assertRaisesRegex(SystemExit, "找不到 node.env"):
                self.node_wizard("pair", default_home=True)
            self.node_wizard("node", "--domain", "relay.example.org", "--dry-run", default_home=True)
            self.assertFalse(local.exists())
            self.node_wizard("node", "--domain", "relay.example.org", default_home=True)
            node = local / "node.env"
            original = node.read_bytes()
            for action in ("status", "pair", "upgrade", "install"):
                with self.subTest(action=action):
                    calls = self.node_wizard(action, default_home=True, initialized="yes", paired="yes")
                    self.assertEqual(calls[0][calls[0].index("--env-file") + 1], str(node))
            with self.assertRaisesRegex(SystemExit, "中继节点"):
                self.wizard("enable-updater", default_home=True)
            with patch.dict(os.environ, EVA_HOME=str(legacy)):
                with self.assertRaisesRegex(SystemExit, "已有 Hub 配置"):
                    self.node_wizard("node", default_home=True)
                self.node_wizard("status", "--home", str(local), default_home=True)
            self.assertEqual(node.read_bytes(), original)
            self.assertEqual(list(legacy.iterdir()), [legacy / "hub.env"])
            self.assertEqual((legacy / "hub.env").read_bytes(), b"existing")

    def test_node_dry_run_and_builtin_https(self):
        dry = self.node_wizard("node", "--private-http", "--ip", "10.3.0.7", "--port", "8123",
                               "--dry-run", tty=False)
        self.assertEqual([cmd[-1] for cmd in dry], ["--quiet"])
        self.assertFalse(list(self.home.iterdir()))
        calls = self.node_wizard("node", "--domain", "relay.example.org")
        self.assertIn(["up", "--wait", "-d", "relay", "https"], [cmd[-5:] for cmd in calls])
        env = (self.home / "node.env").read_text()
        self.assertIn("EVA_PUBLISH_IP=127.0.0.1", env)
        self.assertIn("EVA_DOMAIN=relay.example.org", env)
        self.assertNotIn("http://", env)
        with self.assertRaises(SystemExit):
            self.node_wizard("node", "--domain", "other.example.org")
        (self.home / "node.env").write_text(env + "COMPOSE_PROFILES=full\n")
        with self.assertRaises(SystemExit):
            self.node_wizard("upgrade")

    def test_custom_https_migrates_occupied_http_port_and_reuses_node(self):
        self.node_wizard("node", "--domain", "relay.example.org", "--ip", "10.3.0.7", "--private-http")
        path = self.home / "node.env"
        old = path.read_bytes()
        change = ["upgrade", "--domain", "https://relay.example.org:18090"]
        # A partial user-supplied certificate must not silently change issuers.
        (self.home / "tls").mkdir()
        (self.home / "tls/fullchain.pem").touch()
        with self.assertRaisesRegex(SystemExit, "未找到证书链"):
            self.node_wizard(*change)
        with patch.object(install, "verify_node_tls"), patch.object(install, "check_node_https") as health:
            self.node_wizard("upgrade", "--https-port", "18090", "--dry-run", tty=False)
            self.node_wizard(*change, "--dry-run", tty=False)
            for opts in ({"caddy_error": True}, {"leaked_port": True}, {"paired": "yes"}):
                with self.subTest(opts=opts), self.assertRaises(SystemExit):
                    self.node_wizard(*change, initialized="yes", **opts)
                self.assertEqual(path.read_bytes(), old)
            health.assert_not_called()
            calls = self.node_wizard(*change, initialized="yes")
            cfg = install.read_node_env(path)
            health.assert_called_once_with(cfg)
            self.assertEqual(cfg["EVA_PUBLIC_URL"], "https://relay.example.org:18090")
            self.assertEqual(cfg["EVA_TLS_IP"], "10.3.0.7")
            self.assertEqual(cfg["EVA_RELAY_ORIGINS"], "")
            self.assertEqual(cfg["EVA_DOMAIN"], "")
            self.assertNotIn(b"http://", path.read_bytes())
            self.assertFalse(any("init" in cmd or "down" in cmd or "pair" in cmd for cmd in calls))
            self.assertEqual([cmd[-1] for cmd in calls if "up" in cmd], ["relay", "https"])
            self.assertEqual(self.node_wizard("status", tty=False)[-1][-3:], ["ps", "relay", "https"])
            self.assertEqual(self.node_wizard("pair")[-1][-1], "pair")
            renew = self.node_wizard("upgrade", initialized="yes", paired="yes")
            self.assertIn("--force-recreate", renew[-1])
            self.assertEqual(install.read_node_env(path), cfg)

    def test_local_ca_migrates_once_verifies_tls_then_pairs(self):
        self.node_wizard("node", "--domain", "relay.example.org", "--ip", "10.3.0.7", "--private-http")
        path = self.home / "node.env"
        before = path.read_bytes()
        args = ("upgrade", "--domain", "relay.example.org:18090")
        self.node_wizard(*args, "--dry-run", tty=False)
        self.assertEqual(path.read_bytes(), before)
        for options in ({"leaked_port": True}, {"paired": "yes"}, {"caddy_error": True}):
            with self.assertRaises(SystemExit):
                self.node_wizard(*args, initialized="yes", **options)
            self.assertEqual(path.read_bytes(), before)
        cert = self.home / "test-ca.crt"
        ensure_self_signed_tls(cert, self.home / "test.key", ("relay.example.org",))
        pem = cert.read_text()
        def health(values, ca_file):
            self.assertEqual(Path(ca_file).read_text(), pem)
            self.assertEqual(values["EVA_PUBLIC_URL"], "https://relay.example.org:18090")
        with patch.object(install, "node_public_ca", return_value=pem), patch.object(
                install, "check_node_https", side_effect=health) as check:
            calls = self.node_wizard(*args, initialized="yes")
            self.assertEqual(check.call_count, 1)
            cfg = install.read_node_env(path)
            self.assertEqual(cfg["EVA_TLS_ISSUER"], "internal")
            self.assertNotIn("http://", path.read_text())
            self.assertNotIn("EVA_TLS_KEY", cfg)
            self.assertNotIn("CERTIFICATE", path.read_text())
            self.assertEqual(calls[-1][-3:-1], ["pair", "--with-ca"])
            self.assertNotIn("-T", calls[-1])
            self.assertEqual(base64.b64decode(calls[-1][-1]).decode(), pem)
            self.assertEqual(self.node_wizard("pair")[-1], calls[-1])
            self.assertFalse(any("--with-ca" in cmd for cmd in self.node_wizard(
                "upgrade", initialized="yes", paired="yes")))
            check.side_effect = ValueError("TLS self-check failed")
            with self.assertRaisesRegex(SystemExit, "TLS self-check failed"):
                self.node_wizard("pair")

    def test_local_ca_only_exports_a_public_ca(self):
        cert, key = self.home / "ca.crt", self.home / "test.key"
        ensure_self_signed_tls(cert, key, ("relay.example.org",))
        for bad in ("", "invalid", key.read_text(), cert.read_text() + key.read_text(), cert.read_text() * 2):
            with self.assertRaisesRegex(ValueError, "公开 CA"):
                install.node_public_ca(lambda *args, **options: bad.strip())

    def test_custom_https_interactive_install_and_validation(self):
        cert, key = (self.home / "chain.pem").as_posix(), (self.home / "server.key").as_posix()
        args = ["node", "--ip", "10.3.0.7", "--domain", "relay.example.org"]
        for extra in (["--https-port", "0"], ["--https-port", "65536"], ["--tls-cert", cert],
                      ["--https-port", "8443", "--private-http"], ["--https-port", "8443", "--port", "8443"],
                      ["--https-port", "8443", "--tls-cert", cert + "\nX=1", "--tls-key", key]):
            with self.subTest(extra=extra), self.assertRaises(SystemExit):
                self.node_wizard(*args, *extra)
        with self.assertRaises(SystemExit):
            self.node_wizard("install", "--https-port", "18090")
        with patch.object(install, "verify_node_tls"), patch.object(install, "check_node_https"):
            self.node_wizard(*args, "--https-port", "443", "--dry-run", tty=False)
            self.assertFalse((self.home / "node.env").exists())
            calls = self.node_wizard("node", responses=["4", "relay.example.org", "10.3.0.7", "8443", cert, key])
            self.assertEqual(calls[-1][-1], "pair")
            self.assertLess(next(i for i, cmd in enumerate(calls) if "validate" in cmd),
                            next(i for i, cmd in enumerate(calls) if "up" in cmd))
            cfg = install.read_node_env(self.home / "node.env")
            self.assertEqual(cfg["EVA_TLS_CERT"], cert)
            self.assertEqual(cfg["EVA_TLS_KEY"], key)
            self.assertEqual(cfg["EVA_PUBLIC_URL"], "https://relay.example.org:8443")
            self.assertEqual(install.tls_node_config("10.3.0.7", 443, "relay.example.org", cert, key)
                             ["EVA_PUBLIC_URL"], "https://relay.example.org")

    def test_generic_node_domain_port(self):
        for value in ("relay.example.org:0", "relay.example.org:65536", "relay.example.org:",
                      "relay.example.org:1234/api", "relay.example.org:88?bad", "https://user@relay.example.org",
                      "http://relay.example.org:1234", "relay.example.org:5555:2345"):
            with self.subTest(value=value), self.assertRaises(SystemExit):
                self.node_wizard("node", "--domain", value, "--ip", "10.3.0.7", "--dry-run")
        with self.assertRaisesRegex(SystemExit, "不一致"):
            self.node_wizard("node", "--domain", "relay.example.org:2443", "--https-port", "6443")
        self.node_wizard("node", "--domain", "https://relay.example.org:443/", "--dry-run")
        self.node_wizard("node", "--proxy-url", "relay.example.org:9443", "--dry-run")
        with patch.object(install, "verify_node_tls") as check, patch.object(install, "check_node_https"):
            for port in (1234, 2443, 65535):
                self.node_wizard("node", "--domain", f"BRANCH.example.org:{port}", "--ip", "10.3.0.7",
                                 "--tls-cert", (self.home / "cert.pem").as_posix(),
                                 "--tls-key", (self.home / "key.pem").as_posix(), "--dry-run", tty=False)
                cfg = check.call_args.args[0]
                self.assertEqual(cfg["EVA_PUBLIC_URL"], f"https://branch.example.org:{port}")
                self.assertEqual(cfg["EVA_TLS_PORT"], str(port))
            with patch.object(install, "node_public_ca", return_value="public CA"):
                self.node_wizard("node", responses=["1", "relay.example.org:7443", "10.3.0.7"])
        self.assertEqual(install.read_node_env(self.home / "node.env")["EVA_TLS_ISSUER"], "internal")
        self.assertEqual(install.read_node_env(self.home / "node.env")["EVA_PUBLIC_URL"],
                         "https://relay.example.org:7443")

    @unittest.skipUnless(shutil.which("openssl") and shutil.which("curl"), "needs OpenSSL and curl")
    def test_node_certificate_matches_name_key_and_trust(self):
        cert, key = self.home / "chain.pem", self.home / "key.pem"
        ensure_self_signed_tls(cert, key, ("relay.example.org",))
        other = self.home / "other.pem"
        ensure_self_signed_tls(self.home / "other.crt", other, ("other.example.org",))
        cfg = install.tls_node_config("10.3.0.7", 18090, "relay.example.org", cert.as_posix(), key.as_posix())
        with patch.dict(os.environ, SSL_CERT_FILE=str(cert)):
            install.verify_node_tls(cfg)
            with self.assertRaisesRegex(ValueError, "验证失败"):
                install.verify_node_tls(dict(cfg, EVA_TLS_DOMAIN="other.example.org"))
            with self.assertRaisesRegex(ValueError, "匹配"):
                install.verify_node_tls(dict(cfg, EVA_TLS_KEY=str(other)))
        with patch.dict(os.environ, SSL_CERT_FILE=str(self.home / "other.crt")), self.assertRaises(ValueError):
            install.verify_node_tls(cfg)
        with patch.object(install, "capture", return_value='{"status":"ok"}') as capture:
            install.check_node_https(cfg)
            self.assertIn("relay.example.org:18090:10.3.0.7", capture.call_args.args)
            self.assertEqual(capture.call_args.args[-1], "https://relay.example.org:18090/health")
            self.assertNotIn("-k", capture.call_args.args)
            capture.return_value = "{}"
            with self.assertRaisesRegex(ValueError, "健康检查"):
                install.check_node_https(cfg)

    def test_node_rejects_mixed_state_or_insecure_endpoints(self):
        for args in [("--private-http", "--ip", "0.0.0.0"), ("--private-http", "--ip", "203.0.113.5"),
                     ("--domain", "relay.example.org", "--ip", "10.0.0.1"),
                     ("--domain", "relay.example.org", "--port", "443"),
                     ("--proxy-url", "http://relay.example.org"), ("--proxy-url", "https://relay.example.org/api"),
                     ("--proxy-url", "https://relay.example.org?query"), ("--domain", "invalid"),
                     ("--domain", "relay.example.org", "--memory")]:
            with self.subTest(args=args), self.assertRaises(SystemExit):
                self.node_wizard("node", *args)
        with self.assertRaises(SystemExit):
            self.node_wizard("node", occupied=True)
        self.assertFalse(list(self.home.iterdir()))
        (self.home / "hub.env").write_text("existing")
        with self.assertRaises(SystemExit):
            self.node_wizard("node", "--domain", "relay.example.org")
        self.assertEqual((self.home / "hub.env").read_text(), "existing")

    def test_updater_bootstrap_after_success_only(self):
        flags = ["--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--private-http", "--no-memory"]
        self.wizard(*flags, "--dry-run")
        self.setup_updater.assert_not_called()
        self.wizard(*flags)
        self.setup_updater.assert_called_once_with(self.home, attached=False)
        self.wizard("upgrade")
        self.setup_updater.assert_called_once_with(self.home, attached=False)
        self.wizard("status")
        self.setup_updater.assert_not_called()

    def test_wizard_setup_and_reuse(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "updates.json"
            source.write_text(json.dumps(dict(provider="github", repository="demo/releases",
                                              releaseTag="v1", manifestSha256="a"*64)))
            flags = ["--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--domain", "relay.example.org",
                     "--updates", str(source), "--memory"]
            docker = self.wizard(*flags, "--dry-run")
            self.assertEqual([call.args[1] for call in docker.call_args_list], ["check"])
            self.assertEqual(list(self.home.iterdir()), [])
            docker = self.wizard(*flags)
            self.assertEqual([call.args[1] for call in docker.call_args_list], ["check","install","status","guide"])
            self.assertTrue(all(call.kwargs["guided"] for call in docker.call_args_list))
            config = (self.home / "hub.env").read_text()
            self.assertIn("EVA_RELAY_LISTEN_IP=127.0.0.1", config)
            self.assertIn("EVA_HUB_MEMORY_INTERNAL=1", config)
            self.assertIn("EVA_HUB_RELAY_PUBLIC_URL=https://relay.example.org", config)
            self.assertFalse(any(line.startswith("EVA_HUB_ROUTES_FILE=") for line in config.splitlines()))
            self.assertEqual((self.home / "config/updates.json").read_bytes(), source.read_bytes())
            self.assertFalse((self.home / "config/routes.json").exists())
            self.wizard("upgrade")
            self.assertEqual((self.home / "hub.env").read_text(), config)
            source.write_text(source.read_text().replace("v1", "v2"))
            with self.assertRaises(SystemExit):
                self.wizard("upgrade","--updates",str(source))

    def test_wizard_rejects_public_management_and_foreign_state(self):
        for ip, network in [("0.0.0.0", "10.0.0.0/24"), ("10.0.3.4", "0.0.0.0/0"),
                            ("10.0.3.4", "10.0.0.0/7"), ("203.0.113.1", "10.0.0.0/24")]:
            with self.assertRaises(SystemExit):
                self.wizard("--ip", ip, "--network", network, "--private-http", "--no-memory", "--no-updates")
        with self.assertRaises(SystemExit):
            self.wizard(occupied=True)
        self.assertFalse((self.home / "hub.env").exists())
        with patch("scripts.install.ask", return_value=""):
            self.assertFalse(install.confirm("test"))
        self.wizard("--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--private-http", "--no-memory", "--no-updates")
        config = (self.home / "hub.env").read_text()
        self.assertIn("EVA_RELAY_LISTEN_IP=10.0.3.4", config)
        self.assertIn("EVA_HUB_RELAY_PUBLIC_URL=http://10.0.3.4:18090", config)
        self.assertIn("EVA_HUB_MEMORY_INTERNAL=0", config)

    def test_multiple_interfaces_default_to_lan_then_zerotier(self):
        addresses = [
            {"ifname": name, "addr_info": [{"local": address, "prefixlen": prefix}]}
            for name, address, prefix in (("zt123", "100.64.3.4", 25), ("docker0", "172.17.0.1", 16),
                                          ("eth0", "10.1.2.3", 16), ("eth1", "203.0.113.9", 24))
        ]
        with patch("scripts.install.shutil.which", return_value="ip"), patch(
                "scripts.install.capture", return_value=json.dumps(addresses)):
            local = install.local_addresses()
        self.assertEqual(list(local), ["10.1.2.3", "100.64.3.4"])
        args = argparse.Namespace(ip=None, network=None, domain=None, private_http=True, memory=False)
        with patch.object(install, "local_addresses", return_value=local), patch.object(
                install, "ask", side_effect=lambda label, default: default), patch.object(install, "check_ports") as ports:
            result = install.network_settings(args)
        self.assertEqual(result["EVA_HUB_PRIVATE_IPS"], "10.1.2.3,100.64.3.4")
        self.assertEqual(result["EVA_HUB_LAN_HOST"], "10.1.2.3")
        self.assertEqual(result["EVA_HUB_ZEROTIER_HOST"], "100.64.3.4")
        self.assertEqual(result["EVA_HUB_ALLOWED_NETS"], "127.0.0.0/8,10.1.2.0/24,100.64.3.0/25")
        self.assertEqual([call.args for call in ports.call_args_list],
                         [(ip, (18095, 18096, 18090)) for ip in local])
        with patch.object(install, "ask", return_value="2，1,2"):
            self.assertEqual(install.select_addresses(local, None), ("100.64.3.4", "10.1.2.3"))
        for raw in ("0", "3", "10.1.2.3,0.0.0.0", "10.1.2.3,", "203.0.113.9"):
            with self.subTest(raw=raw), patch.object(install, "ask", return_value=raw), self.assertRaises(ValueError):
                install.select_addresses(local, None)

    def test_multiple_addresses_check_every_binding_before_install(self):
        def blocked(ip, ports):
            if ip == "100.64.3.4":
                raise ValueError("busy")
        with patch.object(install, "preflight"), patch.object(install, "existing_project", return_value=False), \
             patch.object(install, "check_ports", side_effect=blocked), patch.object(install, "local_addresses", return_value={}), \
             patch.object(sys, "argv", ["install.py", "--home", str(self.home), "--ip", "10.1.2.3,100.64.3.4",
                                      "--network", "10.1.2.0/24,100.64.3.0/24", "--private-http", "--no-memory"]):
            with self.assertRaisesRegex(SystemExit, "busy"):
                install.main()
        self.assertEqual(list(self.home.iterdir()), [])

    def test_compose_preserves_each_ip_and_interactive_setup(self):
        configure(self.home)
        primary, other = "10.1.2.3", "100.64.3.4"
        config = {"EVA_HUB_PRIVATE_IPS": primary + "," + other,
                  "EVA_HUB_WEB_PORT": "18096", "EVA_HUB_MCP_PORT": "18095", "EVA_HUB_RELAY_PORT": "18090"}
        original = [{"target": port, "published": str(port), "host_ip": primary, "protocol": "tcp"}
                    for port in (18095, 18096, 18090)]
        def simulate(cmd, **kwargs):
            if "config" not in cmd:
                return subprocess.CompletedProcess(cmd, 0)
            ports = list(original)
            if "input" in kwargs:
                ports.extend(json.loads(kwargs["input"])["services"]["hub"]["ports"])
            body = {"services": {"hub": {"ports": ports, "environment": config}}}
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(body).encode())
        with patch("scripts.deploy.shutil.which", return_value="docker"), \
             patch("scripts.deploy.subprocess.run", side_effect=simulate) as run:
            compose(self.home, "install", guided=True, startup_mounts=hub_updater.mounts())
        init = next(c for c in run.call_args_list if c.args[0][-1] == "init-guided")
        self.assertNotIn("input", init.kwargs)
        up = next(c for c in run.call_args_list if "up" in c.args[0])
        self.assertIn("-", up.args[0])
        self.assertEqual(json.loads(up.kwargs["input"])["services"]["hub"]["volumes"], hub_updater.mounts())
        extra = json.loads(up.kwargs["input"])["services"]["hub"]["ports"]
        self.assertEqual(extra, [dict(port, host_ip=other) for port in original])
        original[-1]["host_ip"] = "127.0.0.1"
        hub = {"ports": original, "environment": config}
        self.assertEqual(private_ports(hub), extra[:2])
        original[0]["host_ip"] = "0.0.0.0"
        with self.assertRaises(ValueError):
            private_ports(hub)

    def test_wizard_compose_order_and_persistent_proxy(self):
        configure(self.home)
        env = {"EVA_HUB_RELAY_TLS": "0", "EVA_HUB_MEMORY_INTERNAL": "1",
               "EVA_HUB_RELAY_PUBLIC_URL": "https://relay.example.org"}
        services = {"hub":{"environment":env}, "https":{"environment":{"EVA_DOMAIN":"relay.example.org"}}}
        with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout = json.dumps({"services":services}).encode()
            compose(self.home, "install", guided=True)
            commands = [call.args[0] for call in run.call_args_list]
            self.assertEqual([cmd[-1] for cmd in commands[1:]],
                             ["hub", "check-setup", "basic-memory", "init-guided", "hub", "https"])
            self.assertNotIn("-T",commands[4])
            self.assertIn("--wait",commands[-1])
            self.assertEqual((self.home / "Caddyfile").read_bytes(), (ROOT / "deploy/Caddyfile").read_bytes())
            self.assertEqual(run.call_args.kwargs["env"]["EVA_CADDYFILE"], (self.home/"Caddyfile").as_posix())

    def test_wizard_uses_only_the_bundled_channel_on_fresh_install(self):
        flags = ["--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--private-http", "--no-memory"]
        profile = json.dumps(dict(provider="gitea", repository="demo/releases", server="http://10.0.3.5",
                                  publicKey=base64.b64encode(secrets.token_bytes(32)).decode())).encode()
        config = self.home / "config/updates.json"
        with patch.object(install, "ask", side_effect=AssertionError("Unexpected question")):
            self.wizard(*flags, "--dry-run", bundled=profile)
            self.assertFalse(config.exists())
            with contextlib.redirect_stdout(io.StringIO()) as buf:
                self.wizard(*flags, bundled=profile)
            self.assertIn("http://10.0.3.5/demo/releases", buf.getvalue())
            self.assertFalse(json.loads(profile)["publicKey"] in buf.getvalue())
            self.assertTrue(config.read_bytes() == profile)
            self.wizard("upgrade", bundled=b"invalid")
            self.assertTrue(config.read_bytes() == profile)
            disabled = b'{"provider":"disabled"}'
            config.write_bytes(disabled)
            self.wizard("upgrade", "--with-updates", bundled=profile)
            self.assertTrue(config.read_bytes() == disabled)

    def test_official_github_checkout_uses_published_profile_only_for_its_own_repo(self):
        repo = "CharlesHuan/OneForAll"
        checkout = self.home / "source"
        (checkout / ".git").mkdir(parents=True)
        (checkout / ".git/config").touch()
        (checkout / "deploy").mkdir()
        table = (ROOT / "deploy/release-channels.json").read_bytes()
        (checkout / "deploy/release-channels.json").write_bytes(table)
        github = "git@github.com"
        with patch.object(install, "ROOT", checkout), patch.object(install, "capture") as capture:
            for url in ("https://github.com/" + repo + ".git", "https://github.com/" + repo.lower(),
                        f"{github}:{repo}.git", f"ssh://{github}/{repo}.git"):
                with self.subTest(url=url):
                    capture.return_value = url
                    profile = json.loads(install.checkout_channel())
                    self.assertEqual(profile, json.loads(table)[0])
                    self.assertEqual(set(profile), {"provider", "repository", "publicKey"})
                    self.assertEqual((profile["provider"], profile["repository"]), ("github", repo))
            for url in ("https://github.com/another/OneForAll", f"{github}:another/OneForAll",
                        "https://github.com/" + repo + "-fork", "https://user@github.com/" + repo,
                        "http://github.com/" + repo, "https://github.com.example.org/" + repo,
                        "https://github.com/" + repo + "?redirect=1", "https://example.org/" + repo):
                with self.subTest(url=url):
                    capture.return_value = url
                    self.assertIsNone(install.checkout_channel())

    def test_gitee_checkout_selects_only_its_matching_release_profile(self):
        checkout = self.home / "source"
        (checkout / ".git").mkdir(parents=True)
        (checkout / ".git/config").touch()
        (checkout / "deploy").mkdir()
        profile = dict(provider="gitee", repository="team/Project", publicKey=base64.b64encode(bytes(32)).decode())
        channels = [{**profile, "provider": "github"}, profile]
        (checkout / "deploy/release-channels.json").write_text(json.dumps(channels))
        with patch.object(install, "ROOT", checkout), patch.object(install, "capture") as capture:
            gitee = "git@gitee.com"
            for url in ("https://gitee.com/team/project.git", f"{gitee}:team/Project.git",
                        f"ssh://{gitee}/team/Project.git"):
                capture.return_value = url
                self.assertEqual(json.loads(install.checkout_channel()), profile)
            for url in ("http://gitee.com/team/Project", "https://gitee.com/other/Project",
                        "https://gitee.com.example.org/team/Project", "https://user@gitee.com/team/Project"):
                capture.return_value = url
                self.assertIsNone(install.checkout_channel())

    def test_checkout_default_is_scoped_and_editable_after_first_install(self):
        flags = ["--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--private-http", "--no-memory"]
        origin = "https://forge.example.org/team/project"
        channel = dict(provider="gitea", origins=[hashlib.sha256(origin.encode()).hexdigest()],
                       repository="releases", publicKey=base64.b64encode(bytes(32)).decode())
        checkout = self.home / "source"
        (checkout / ".git").mkdir(parents=True)
        (checkout / ".git/config").touch()
        (checkout / "deploy").mkdir()
        table = checkout / "deploy/release-channels.json"
        table.write_text(json.dumps([channel]))
        with patch.object(install, "ROOT", checkout), patch.object(install, "capture") as capture:
            for foreign in (origin + "-fork", origin.replace("team", "other"), origin + "?query",
                            origin.replace("https://", "https://user@")):
                capture.return_value = foreign
                self.assertIsNone(install.checkout_channel())
            capture.return_value = origin + ".git"
            self.wizard(*flags)
            capture.reset_mock()
            self.wizard("upgrade")
            capture.assert_not_called()
        seed = self.home / "config/updates.default.json"
        self.assertFalse((self.home / "config/updates.json").exists())
        info = json.loads(seed.read_bytes())
        self.assertEqual((info["server"], info["repository"]), ("https://forge.example.org", "team/releases"))
        cfg = HubConfig(data_dir=self.home)
        seed_channel(cfg, seed)
        self.assertEqual(json.loads(cfg.console_updates_path.read_bytes()), info)
        cfg.console_updates_path.write_bytes(b'{"provider":"disabled"}')
        seed_channel(cfg, seed)
        self.assertEqual(json.loads(cfg.console_updates_path.read_bytes()), {"provider": "disabled"})

    def test_explicit_opt_out_never_imports_checkout_default(self):
        flags = ["--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--private-http", "--no-memory"]
        with patch.object(install, "checkout_channel", side_effect=AssertionError("unexpected default")):
            self.wizard(*flags, "--no-updates")
            self.wizard("upgrade")
        self.assertFalse((self.home / "config/updates.default.json").exists())

    def test_wizard_generic_install_and_explicit_channel_opt_in(self):
        flags = ["--ip", "10.0.3.4", "--network", "10.0.3.0/24", "--private-http", "--no-memory"]
        profile = json.dumps(dict(provider="github", repository="demo/releases",
                                  releaseTag="v1", manifestSha256="a"*64)).encode()
        config = self.home / "config/updates.json"
        with patch.object(install, "ask", side_effect=AssertionError("Unexpected question")):
            self.assertIsNone(install.release_source(None, True, self.home, profile))
            with patch.object(install, "checkout_channel", return_value=None):
                self.wizard(*flags)
            self.assertFalse(config.exists())
            self.wizard("upgrade", bundled=profile)
            self.assertFalse(config.exists())
            with self.assertRaises(SystemExit):
                self.wizard("upgrade", "--with-updates")
            self.wizard("upgrade", "--with-updates", bundled=profile)
            self.assertTrue(config.read_bytes() == profile)

    def test_wizard_explicit_profile_wins_and_bad_profiles_are_refused(self):
        source = self.home / "trusted.json"
        profile = dict(provider="github", repository="demo/releases", releaseTag="v1", manifestSha256="b"*64)
        source.write_text(json.dumps(profile))
        self.assertTrue(install.release_source(source, False, self.home, b"invalid") == source.read_bytes())
        for bad in [b'{"provider":"github","repository":"demo/downloads"}',
                    b'{"provider":"github",' + source.read_bytes()[1:],
                    json.dumps({**profile, "server": "https://forge.example.org"}).encode(),
                    json.dumps({**profile, "provider": "gitea", "server": "http://example.org"}).encode(),
                    json.dumps({**profile, "other": "unexpected"}).encode(),
                    json.dumps({**profile, "publicKey": "invalid"}).encode()]:
            with self.assertRaises(ValueError):
                install.release_source(None, False, self.home, bad)

    def test_wizard_resumes_after_admin_and_retries_only_invalid_fields(self):
        cfg = HubConfig(data_dir=self.home / "data", lan_host="127.0.0.1", relay_port=18090,
                        relay_public_url="http://127.0.0.1:18090")
        admin, remote, wrong = (secrets.token_urlsafe(24) for _ in range(3))
        log = io.StringIO()
        with patch.object(sys.stdin, "isatty", return_value=True), contextlib.redirect_stdout(log), \
             contextlib.redirect_stderr(log):
            with patch("builtins.input", side_effect=EOFError), \
                 patch("getpass.getpass", side_effect=["", admin * 9, admin, admin]):
                with self.assertRaises(EOFError):
                    initialize(cfg, guided=True)
            saved = cfg.admin_auth_path.read_bytes()
            values = [remote[:11], "😀" * 513, remote, wrong, admin, admin, remote, remote]
            with patch("builtins.input", side_effect=["  ", "x" * 255, "usr"]) as account, \
                 patch("getpass.getpass", side_effect=values) as prompt:
                initialize(cfg, guided=True)
            self.assertEqual(account.call_count, 3)
            self.assertEqual(prompt.call_count, len(values))
            with patch("builtins.input", side_effect=AssertionError), patch("getpass.getpass", side_effect=AssertionError):
                initialize(cfg, guided=True)
        self.assertTrue(saved == cfg.admin_auth_path.read_bytes())
        server = EvaHubServer(cfg)
        self.addCleanup(server.stop)
        self.assertTrue(server.runtime.verify_admin(admin))
        self.assertTrue(server.runtime.relay_store.verify_account("usr", remote))
        self.assertEqual(len(server.runtime.remote.list_routes()), 1)
        output = log.getvalue()
        for value in (admin, remote, wrong, remote[:11]):
            self.assertFalse(value in output)
        for message in ("不能为空", "256 个字符", "已保留原管理口令", "不足 12", "不一致", "与管理口令相同", "1024"):
            self.assertTrue(message in output, message)

    def test_hidden_prompts_require_a_terminal_and_abort_on_fallback(self):
        import getpass
        import warnings

        with patch.object(sys.stdin, "isatty", return_value=False), patch("getpass.getpass") as hidden:
            with self.assertRaisesRegex(SystemExit, "交互终端"):
                prompt_secret("管理口令")
            hidden.assert_not_called()
        with patch.object(sys.stdin, "isatty", return_value=True), \
             patch("getpass.getpass", side_effect=lambda _: warnings.warn("fallback", getpass.GetPassWarning)):
            with self.assertRaises(getpass.GetPassWarning):
                prompt_secret("管理口令")

    def test_interrupted_setup_explains_how_to_resume_without_resetting(self):
        failure = subprocess.CalledProcessError(1, ["docker", "compose", "run", "hub", "init-guided"])
        with patch.object(sys, "argv", ["install.py"]), patch.object(install, "run", side_effect=failure):
            with self.assertRaisesRegex(SystemExit, "原命令.*保留"):
                install.main()

    def test_wizard_route_is_editable_and_guide_does_not_disclose_secrets(self):
        import socket
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        cfg = HubConfig(data_dir=self.home/"data", lan_host="127.0.0.1", mcp_port=0, web_port=0,
                        relay_port=port, relay_public_url=f"http://127.0.0.1:{port}",
                        relay_realm_id="site", bootstrap_admin_code=secrets.token_urlsafe(24),
                        relay_account="sample@example.invalid", relay_password=secrets.token_urlsafe(24))
        check_setup(cfg)
        initialize(cfg,guided=True)
        server = EvaHubServer(cfg)
        mcp, web = server.start()
        try:
            manager = server.runtime.remote
            route, = manager.list_routes()
            self.assertEqual((route["realm_id"],route["endpoint"]), ("site",cfg.relay_public_url))
            self.assertTrue(route["enabled"] and route["allow_http"])
            manager.upsert_route(id=route["id"],name="Edited")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                guide(replace(cfg,web_port=web,mcp_port=mcp))
            msg = buf.getvalue()
            self.assertTrue("SHA-256" in msg and cfg.relay_public_url in msg)
            for secret in (cfg.bootstrap_admin_code, cfg.relay_password, cfg.relay_account):
                self.assertFalse(secret in msg)
        finally:
            server.stop()
        initialize(cfg,guided=True)
        restored = EvaHubServer(cfg)
        self.addCleanup(restored.stop)
        self.assertEqual([r["name"] for r in restored.runtime.remote.list_routes()], ["Edited"])

    def test_checkout_default_and_build_mirror(self):
        root = self.home / "src"
        with patch.object(deploy, "ROOT", root), patch.object(Path, "home", return_value=self.home):
            home = deploy.resolve_home()
            self.assertEqual(home, root / "config")
            install.prepare(home, {}, b'{"provider":"disabled"}')
            self.assertIn("EVA_PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple",
                          (home / "hub.env").read_text(encoding="utf-8").splitlines())
            self.assertTrue((home / "settings/updates.json").is_file())
            self.assertFalse((home / "config").exists())
            self.assertFalse((self.home / ".eva-remote").exists())
            with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
                run.return_value.stdout = b'{"services":{"hub":{}}}'
                compose(home, "check")
                self.assertEqual(run.call_args.kwargs["env"]["EVA_SETTINGS"], (home / "settings").as_posix())
            with self.assertRaises(ValueError):
                deploy.resolve_home(root / "config/settings")

    def test_legacy_settings_require_explicit_home(self):
        root = self.home / "src"
        legacy = self.home / ".eva-remote"
        with patch.object(deploy, "ROOT", root), patch.object(Path, "home", return_value=self.home):
            configure(legacy)
            self.assertEqual(deploy.resolve_home(), root / "config")
            configure(root / "config")
            self.assertEqual(deploy.resolve_home(), root / "config")
            self.assertEqual(deploy.resolve_home(legacy), legacy)
            os.environ["EVA_HOME"] = str(legacy)
            self.assertEqual(deploy.resolve_home(), legacy)
            self.assertEqual(deploy.resolve_home(root / "config"), root / "config")
            self.assertTrue((root / "config/settings/routes.json").is_file())
            self.assertTrue((legacy / "config/routes.json").is_file())

    def test_portable_home_survives_source_extraction(self):
        with patch.object(sys, "argv", [str(self.home / "EVA Install.pyz")]), patch.object(Path, "home", return_value=self.home):
            self.assertEqual(deploy.resolve_home(), self.home / "config")

    def test_external_settings(self):
        with self.assertRaises(ValueError):
            configure(ROOT / "deploy")
        configure(self.home)
        env = self.home / "hub.env"
        env.write_text("EVA_HUB_WEB_PORT=10001\n", encoding="utf8")
        routes = self.home / "config/routes.json"
        routes.write_text("[]", encoding="utf8")
        configure(self.home)
        self.assertEqual(env.read_text(), "EVA_HUB_WEB_PORT=10001\n")
        self.assertEqual(routes.read_text(), "[]")
        self.assertFalse((self.home / "android").exists())
        self.assertFalse((self.home / "config/client-kit").exists())
        cfg = HubConfig(self.home / "missing")
        with self.assertRaises(ValueError):
            check_data(cfg)
        self.assertFalse(cfg.data_dir.exists())

    def test_release_profile_is_detected_without_extra_env_or_static_mounts(self):
        configure(self.home)
        profile = self.home / "config/updates.json"
        with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout = b'{"services":{"hub":{}}}'
            compose(self.home, "check")
            self.assertNotIn("EVA_DEFAULT_UPDATES_FILE", run.call_args.kwargs["env"])
            profile.write_text('{"provider":"disabled"}')
            compose(self.home, "check")
            current = run.call_args.kwargs["env"]
            self.assertEqual(current["EVA_DEFAULT_UPDATES_FILE"], "/config/updates.json")
            self.assertNotIn("EVA_ANDROID_RELEASES", current)

    def test_upgrade_checks_storage_before_switching_services(self):
        configure(self.home)
        spec = {"services": {"hub": {"volumes": [{"target": "/data", "type": "volume"}]}}}
        with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout = json.dumps(spec).encode()
            os.environ["EVA_HUB_RELAY_PUBLIC_URL"] = "https://other.invalid"
            compose(self.home, "upgrade")
            commands = [call.args[0] for call in run.call_args_list]
            self.assertEqual(commands[-3][-2:], ["hub", "check-data"])
            self.assertEqual(commands[-2][-4:], ["--force-recreate", "--wait", "-d", "hub"])
            self.assertEqual(commands[-1][-4:], ["--profile", "memory", "stop", "basic-memory"])
            self.assertEqual(commands[1][-2:], ["build", "hub"])
            self.assertTrue(all(str(self.home / "hub.env") in args for args in commands))
            self.assertFalse(any("init" in args for args in commands))
            self.assertNotIn("EVA_HUB_RELAY_PUBLIC_URL", run.call_args.kwargs["env"])
            spec["services"]["hub"]["volumes"] = [{"target": "/data", "type": "bind", "source": str(ROOT)}]
            run.return_value.stdout = json.dumps(spec).encode()
            run.reset_mock()
            with self.assertRaises(ValueError):
                compose(self.home, "install")
            self.assertEqual(run.call_count, 1)

    def test_install_from_local_release(self):
        configure(self.home)
        version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        image = f"eva-remote-clean/hub:{version}"
        with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout = json.dumps({"services": {"hub": {}}}).encode()
            compose(self.home, "install", prebuilt=True)
            config, inspect, init, up = run.call_args_list
            self.assertEqual(config.kwargs["env"]["EVA_HUB_IMAGE"], image)
            self.assertEqual(inspect.args[0], ["docker", "image", "inspect", image])
            self.assertEqual(init.args[0][-4:], ["--rm", "--no-deps", "hub", "init"])
            self.assertEqual(up.args[0][-6:], ["--no-build", "--pull", "never", "--wait", "-d", "hub"])
            self.assertFalse(any("memory" in call.args[0] for call in run.call_args_list))

    def test_optional_memory_profile(self):
        configure(self.home)
        self.assertIn("EVA_HUB_MEMORY_INTERNAL=0", (self.home / "hub.env").read_text(encoding="utf8"))
        memory = {"EVA_HUB_MEMORY_INTERNAL": "1", "EVA_HUB_MEMORY_PROJECT": "main"}
        profile = {"services": {"hub": {"environment": memory}}}
        with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout = json.dumps(profile).encode()
            compose(self.home, "check")
            self.assertEqual(run.call_args.args[0][-4:], ["--profile", "memory", "config", "--quiet"])
            self.assertFalse(any("up" in call.args[0] for call in run.call_args_list))
            for action in ("install", "upgrade"):
                run.reset_mock()
                compose(self.home, action, prebuilt=True)
                commands = [call.args[0] for call in run.call_args_list]
                self.assertEqual(commands[1][1:3], ["image", "inspect"])
                service = next(i for i, args in enumerate(commands) if args[-1] == "basic-memory")
                self.assertEqual(commands[service][-5:], ["--pull", "missing", "--wait", "-d", "basic-memory"])
                self.assertEqual(commands[-1][-3:], ["--wait", "-d", "hub"])
                self.assertTrue(all("memory" in args for args in commands[2:]))
                self.assertEqual(commands[2][-1], "check-data" if action == "upgrade" else "basic-memory")
                self.assertEqual("init" in commands[-2], action == "install")
                env = run.call_args.kwargs["env"]
                with patch.dict(os.environ, {**memory, "EVA_HUB_MEMORY_URL": env["EVA_HUB_MEMORY_URL"]}):
                    cfg = HubConfig.from_env()
                self.assertTrue(cfg.memory_internal)
                self.assertEqual(cfg.memory_upstream_url, MEMORY_URL)
                self.assertEqual(cfg.memory_project, "main")
                self.assertIsNone(cfg.memory_upstream_token_file)
            for action, verb in (("status", "ps"), ("stop", "stop")):
                compose(self.home, action)
                self.assertEqual(run.call_args.args[0][-4:], [verb, "hub", "https", "basic-memory"])

    def test_private_memory_defaults(self):
        # Keep the installer tests usable without a Docker daemon or a YAML package.
        spec = (ROOT / "deploy/compose.yaml").read_text(encoding="utf8")
        service = spec.split("\n  basic-memory:\n", 1)[1].split("\n  relay:\n", 1)[0]
        self.assertIn("profiles: [memory]", service)
        self.assertIn("networks: [memory_private]", service)
        self.assertIn("memory_private:\n    internal: true", spec)
        self.assertIn("basic_memory_data:/app/data", service)
        self.assertNotIn("ports:", service)
        self.assertNotIn("depends_on:", service)
        self.assertIn('FASTMCP_CHECK_FOR_UPDATES: "off"', service)
        self.assertIn('FASTMCP_STATELESS_HTTP: "true"', service)
        self.assertIn('FASTMCP_JSON_RESPONSE: "true"', service)
        self.assertIn('FASTMCP_HTTP_ALLOWED_HOSTS: \'["basic-memory:8000","127.0.0.1:8000"]\'', service)
        self.assertIn('HF_HUB_OFFLINE: "1"', service)
        self.assertIn("BASIC_MEMORY_DEFAULT_SEARCH_TYPE: text", service)
        self.assertIn("BASIC_MEMORY_MCP_PROJECT: main", service)
        self.assertIn('"--project", "main"', service)
        self.assertIn('"--path", "/mcp"', service)
        self.assertRegex(service, r"ghcr\.io/basicmachines-co/basic-memory:1\.1\.0@sha256:[a-f0-9]{64}\n")

    def test_memory_configuration_does_not_replace_an_external_bridge(self):
        configure(self.home)
        external = {"EVA_HUB_MEMORY_URL": "https://memory.invalid/mcp",
                    "EVA_HUB_MEMORY_TOKEN_FILE": "/config/memory-token"}
        with patch("scripts.deploy.shutil.which", return_value="docker"), patch("scripts.deploy.subprocess.run") as run:
            run.return_value.stdout = json.dumps({"services": {"hub": {"environment": external}}}).encode()
            os.environ["EVA_HUB_MEMORY_INTERNAL"] = "1"
            compose(self.home, "install")
            self.assertNotIn("memory", run.call_args.args[0])
            self.assertNotIn("EVA_HUB_MEMORY_INTERNAL", run.call_args.kwargs["env"])
            self.assertNotIn("EVA_HUB_MEMORY_URL", run.call_args.kwargs["env"])
            for conflict in [external, {"EVA_HUB_MEMORY_PROJECT": "other"}, {"EVA_HUB_MEMORY_INTERNAL": "yes"}]:
                run.reset_mock()
                env = {"EVA_HUB_MEMORY_INTERNAL": "1", **conflict}
                run.return_value.stdout = json.dumps({"services": {"hub": {"environment": env}}}).encode()
                with self.assertRaises(ValueError):
                    compose(self.home, "upgrade")
                self.assertEqual(run.call_count, 1)

    def test_memory_failure_never_replaces_hub_or_deletes_data(self):
        configure(self.home)
        settings = {"EVA_HUB_MEMORY_INTERNAL": "1"}
        config = json.dumps({"services": {"hub": {"environment": settings}}}).encode()
        def simulate(args, **kwargs):
            if args[-1] == "basic-memory":
                raise subprocess.CalledProcessError(1, args)
            return subprocess.CompletedProcess(args, 0, stdout=config)
        with patch("scripts.deploy.shutil.which", return_value="docker"), \
             patch("scripts.deploy.subprocess.run", side_effect=simulate) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                compose(self.home, "upgrade")
            commands = [call.args[0] for call in run.call_args_list]
            self.assertEqual(commands[-2][-2:], ["hub", "check-data"])
            self.assertEqual(commands[-1][-1], "basic-memory")
            self.assertFalse(any("down" in a or "--force-recreate" in a for a in commands))

    def test_credentials_are_bound_to_origin(self):
        profile = self.home / "profile.json"
        profile.write_text(json.dumps({"hub": "https://one.invalid", "token": secrets.token_urlsafe(24)}))
        with self.assertRaises(SystemExit):
            credentials(profile, "https://two.invalid")

    def test_upgrade(self):
        configure(self.home)
        routes = self.home / "config/routes.json"
        route = {"id": "remote", "name": "LAN", "realm_id": "remote", "kind": "lan",
                 "endpoint": "https://old.example.org", "enabled": True}
        routes.write_text(json.dumps([route]), encoding="utf8")
        admin, relay, value = (secrets.token_urlsafe(24) for _ in range(3))
        bootstrap = self.home / "setup"
        bootstrap.write_text(admin, encoding="utf8")
        os.environ.update(EVA_HUB_DATA_DIR=str(self.home / "data"), EVA_HUB_ROUTES_FILE=str(routes),
                          EVA_HUB_ADMIN_CODE_FILE=str(bootstrap), EVA_HUB_MCP_PORT="0", EVA_HUB_WEB_PORT="0")
        cfg = HubConfig.from_env()
        initialize(cfg)
        bootstrap.unlink()
        server = EvaHubServer(HubConfig.from_env())
        actor = dict(actor_type="admin_web", actor_id="admin", actor_name="admin")
        mcp, web = server.start()
        try:
            runtime = server.runtime
            runtime.relay_store.set_account("test-user", relay)
            port = server.start_relay(0)
            health(replace(cfg, relay_port=port, mcp_port=mcp, web_port=web))
            self.assertEqual(runtime.remote.list_routes()[0]["endpoint"], route["endpoint"])
            entry = runtime.vault.upsert_entry({"name": "test", "secret": {"password": value}},
                                               **actor, is_admin=True)
            base = f"https://127.0.0.1:{mcp}"
            os.environ["EVA_HUB_CA_FILE"] = str(cfg.effective_cert_path)
            identity = self.home / "cli.json"
            command = [sys.executable, "-B", str(ROOT / "tools/eva_enroll.py"),
                       "--hub", base, "--name", "test-client", "--token-out", str(identity)]
            pending = subprocess.run(command, capture_output=True, timeout=15)
            self.assertNotEqual(pending.returncode, 0)
            device = json.loads(identity.read_text(encoding="utf8"))
            self.assertFalse(device["token"].encode() in pending.stdout + pending.stderr)
            record = next(row for row in runtime.devices.list_devices() if row["id"] == device["id"])
            runtime.devices.decide_device(device_id=device["id"], rev=record["rev"], action="approve",
                                          scopes={"chat_read": True, "chat_write": True})
            active = subprocess.run(command + ["--wait"], capture_output=True, timeout=15)
            self.assertEqual(active.returncode, 0)
            self.assertFalse(device["token"].encode() in active.stdout + active.stderr)
            push_chat(hub=base, token=device["token"], source="codex", chat_id="test", title="Example",
                      project="workspace", mode="full", updated_at=1700000000, messages=[
                          {"seq": 1, "role": "user", "content": "demo", "created_at": 1700000000},
                      ])
        finally:
            server.stop()

        check_data(HubConfig.from_env())
        self.assertFalse(value.encode() in cfg.db_path.read_bytes())
        route["endpoint"] = "https://new.example.org"
        routes.write_text(json.dumps([route]), encoding="utf8")
        initialize(HubConfig.from_env())
        restarted = EvaHubServer(HubConfig.from_env())
        mcp, _ = restarted.start()
        try:
            current = restarted.runtime
            self.assertTrue(current.verify_admin(admin))
            self.assertTrue(current.relay_store.verify_account("test-user", relay))
            self.assertEqual(current.remote.list_routes()[0]["endpoint"], route["endpoint"])
            self.assertEqual(current.chats.get_chat("test")["message_count"], 1)
            actual = current.vault.read_secret(entry["id"], **actor)["secret"]["password"]
            self.assertTrue(secrets.compare_digest(actual, value))
            code, result = post_json(f"https://127.0.0.1:{mcp}/mcp", {
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "eva_whoami", "arguments": {}},
            }, device["token"], "test")
            self.assertEqual(code, 200)
            self.assertIn("result", result)
            self.assertFalse(result["result"].get("isError"))
        finally:
            restarted.stop()


class UpdaterInstallation(unittest.TestCase):
    """Model Linux service registration in a disposable directory on every OS."""

    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.root = self.home / "state"
        self.units = self.home / "units"
        self.units.mkdir()
        (self.home / "hub.env").write_bytes(b"EVA_HUB_MEMORY_INTERNAL=0")
        (self.home / ".git").mkdir()
        (self.home / ".git/config").touch()
        (self.home / "scripts").mkdir()
        (self.home / "scripts/hub_updater.py").touch()
        self.settings = self.root / "settings.json"
        self.ready = self.root / "outbox/ready.json"
        self.source = self.home / "updates.json"
        self.profile = {"provider": "github", "repository": "example/distribution",
                        "publicKey": base64.b64encode(bytes(32)).decode()}
        self.source.write_text(json.dumps(self.profile))
        self.origin = "https://example.org/demo/source.git"
        self.file_state = b"enabled"
        self.old_image = False
        original_stat = Path.stat
        original_is_dir = Path.is_dir

        def fake_stat(path, *args, **kwargs):
            result = original_stat(path, *args, **kwargs)
            if path == self.root:
                fields = list(result)
                fields[0], fields[4] = 0o40700, 0
                return os.stat_result(fields)
            return result

        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(patch.object(Path, "stat", fake_stat))
        self.enterContext(patch.object(Path, "is_dir", lambda p: p == Path("/run/systemd/system") or original_is_dir(p)))
        self.enterContext(patch.object(install, "ROOT", self.home))
        self.enterContext(patch.object(hub_updater, "ROOT", self.root))
        self.enterContext(patch.object(hub_updater, "UNITS", self.units))
        self.enterContext(patch.object(sys, "platform", "linux"))
        self.enterContext(patch.object(os, "geteuid", return_value=0, create=True))
        self.enterContext(patch.object(os, "chown", create=True))
        self.enterContext(patch.object(shutil, "which", return_value="/usr/bin/python3"))
        self.enterContext(patch.object(install, "confirm", side_effect=AssertionError("Unexpected prompt")))
        self.enterContext(patch.object(deploy, "compose", side_effect=lambda *a, **kw: {
            "spec": {"services": {"hub": {"environment": {"EVA_HUB_UPDATES_FILE": "/config/updates.json"},
                                          "volumes": []}}}}))
        self.enterContext(patch.object(hub_updater, "running", return_value=("container", "image")))
        self.start = self.enterContext(patch.object(hub_updater, "start"))
        self.commands = self.enterContext(patch.object(hub_updater, "command", side_effect=self.simulate))

    def simulate(self, *args, **kwargs):
        if args[0] == "git":
            self.assertEqual(args[1], "config")
            return self.origin.encode()
        if "UnitFileState" in args:
            return self.file_state
        if "ActiveState" in args:
            return b"inactive"
        if args[-1] == hub_updater.VERSION:
            return b"2.7.1"
        if args[0:2] == ("docker", "run"):
            self.assertIn("--network=none", args)
            self.assertIn("profile_digest", args[-1])
            if self.old_image:
                raise subprocess.CalledProcessError(1, args)
        self.assertNotIn(hub_updater.CANDIDATE_PROFILE, args)
        return b""

    def test_fresh_mailbox_does_not_restart_initial_downloads(self):
        self.assertEqual(install.initial_mounts(), hub_updater.mounts())
        self.assertEqual(install.initial_mounts(), [])
        install.setup_updater(self.home, attached=True)
        self.assertEqual(json.loads(self.ready.read_bytes()), {"enabled": True, "profile": {}})
        self.start.assert_not_called()
        self.assertTrue((self.units / "eva-hub-updater.path").is_file())

    def test_initial_no_trust_then_preserve_web_confirmation(self):
        install.setup_updater(self.home)
        self.assertEqual(json.loads(self.ready.read_bytes()), {"enabled": True, "profile": {}})
        conf = json.loads(self.settings.read_bytes())
        self.assertEqual(conf["profile"], {})
        self.assertEqual(conf["spec"]["services"]["hub"]["environment"]["EVA_HUB_UPDATES_FILE"],
                         "/config/updates.json")
        conf["profile"] = self.profile
        hub_updater.save("settings.json", conf)
        self.origin = "https://example.org/other/new.git"
        install.setup_updater(self.home)
        self.assertEqual(json.loads(self.settings.read_bytes())["origin"], conf["origin"])
        self.assertEqual(json.loads(self.ready.read_bytes())["profile"], self.profile)
        self.assertEqual(self.start.call_count, 2)
        self.assertTrue(all("ls-remote" not in call.args for call in self.commands.call_args_list))

    def test_direct_trust_requires_explicit_rotation_after_disable(self):
        install.setup_updater(self.home)
        def manual(enable, source=None):
            hub_updater.manage(self.home, enable, source, lambda *_: True)
        manual(True, self.source)
        self.assertEqual(json.loads(self.ready.read_bytes())["profile"], self.profile)
        changed = {**self.profile, "repository": "example/new"}
        self.source.write_text(json.dumps(changed))
        with self.assertRaises(ValueError):
            manual(True, self.source)
        manual(False)
        install.setup_updater(self.home)
        self.assertFalse(self.ready.exists())
        self.assertTrue((self.root / "disabled").exists())
        manual(True, self.source)
        self.assertEqual(json.loads(self.ready.read_bytes())["profile"], changed)
        self.assertFalse((self.root / "disabled").exists())

    def test_legacy_disabled_and_interrupted_installs(self):
        install.setup_updater(self.home)
        self.ready.unlink()
        conf = json.loads(self.settings.read_bytes())
        conf.pop("managed")
        hub_updater.save("settings.json", conf)
        install.setup_updater(self.home)
        self.assertTrue(self.ready.exists())
        self.ready.unlink()
        hub_updater.save("settings.json", conf)
        self.file_state = b"disabled"
        install.setup_updater(self.home)
        self.assertFalse(self.ready.exists())
        self.assertTrue((self.root / "disabled").exists())

    def test_old_image_non_root_and_optional_failure_do_not_replace_hub(self):
        with patch.object(os, "geteuid", return_value=1000):
            install.setup_updater(self.home)
            self.commands.assert_not_called()
        self.old_image = True
        install.setup_updater(self.home)
        self.assertFalse(self.settings.exists())
        self.old_image = False
        with patch.object(hub_updater, "install_units", side_effect=OSError):
            install.setup_updater(self.home)
        self.assertFalse(self.ready.exists())
        self.start.assert_not_called()
        install.setup_updater(self.home)
        self.assertTrue(self.ready.exists())


if __name__ == "__main__":
    unittest.main()
