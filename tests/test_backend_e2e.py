"""Run python -B tests/test_backend_e2e.py after building the Host and shared packages."""
from __future__ import annotations

import json
import subprocess
import time
import unittest
from pathlib import Path

import test_remote_e2e as harness


class TestBackendEndToEnd(harness.TestRemoteEndToEnd):
    """Exercise both relay types with production backends and offline stdio agents."""
    phones = 1

    def run_clients(self, root: Path, node: str, bundle: Path, vitest: Path,
                    port: int, email: str, password: str) -> None:
        root = root.resolve()
        home, data, phone = root / "home", root / "host", root / "phone"
        workspace = home / "Demo"
        workspace.mkdir(parents=True)
        phone.mkdir()
        env = harness.isolated_env(home, node)
        env.update(PATH=str(home), EVA_E2E_WORKSPACE=str(workspace))
        fixture = harness.ROOT / "tests" / "backend-fixture.mjs"
        # The child process hook is confined to this invocation of the bundled Host.
        # The only writable location is the per-test profile. No user agent is run.
        command = [node, "--no-global-search-paths", "--permission", "--allow-child-process",
                   f"--allow-fs-read={root}", f"--allow-fs-write={root}", f"--allow-fs-read={bundle}",
                   f"--allow-fs-read={fixture}", "--import", fixture.as_uri(), bundle, "--data-dir", data]
        subprocess.run([*command, "--setup", "--server", f"http://127.0.0.1:{port}",
                        "--email", email, "--name", "Test-PC"],
                       input=(password + "\n").encode(), cwd=home, env=env, check=True, timeout=60,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        ipc_path = data / "remote-host.ipc.json"
        ipc = None
        host = subprocess.Popen(command, cwd=home, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline:
                self.assertIsNone(host.poll(), "Host exited before going online")
                if ipc_path.exists():
                    ipc = json.loads(ipc_path.read_text(encoding="utf-8"))
                    self.assertEqual(ipc["pid"], host.pid)
                    status = harness.ipc_request(ipc, "/status")
                    if status["state"] == "online":
                        break
                time.sleep(0.1)
            else:
                self.fail("Host did not go online with backends enabled")

            mobile = harness.isolated_env(phone, node)
            mobile.update(EVA_E2E_PORT=str(port), EVA_E2E_ACCOUNT=email, EVA_E2E_PASSWORD=password,
                          EVA_E2E_WORKSPACE=str(workspace), EVA_E2E_HOST=status["host_device_id"],
                          EVA_E2E_FINGERPRINT=status["host_fingerprint"].replace(" ", ""))
            subprocess.run([node, vitest, "run", "tests/backend.test.ts", "--no-cache", "--silent",
                            "--pool=threads", "--poolOptions.threads.singleThread"],
                           cwd=harness.ROOT, env=mobile, check=True, timeout=70)
        finally:
            try:
                if host.poll() is None and ipc is not None:
                    harness.ipc_request(ipc, "/shutdown")
                    host.wait(timeout=15)
            finally:
                if host.poll() is None:
                    host.kill()
                    host.wait(timeout=5)
        self.assertEqual(host.returncode, 0)


if __name__ == "__main__":
    unittest.main()
