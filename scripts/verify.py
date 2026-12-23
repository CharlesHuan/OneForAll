"""Build the portable Host and exercise all three participants locally, without an Android SDK."""
from __future__ import annotations

import argparse
from importlib.util import find_spec
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
HOST = ROOT / "apps" / "host"
RELAY = ROOT / "apps" / "relay"


def execute(command: list[str], cwd: Path = ROOT) -> str:
    command[0] = shutil.which(command[0]) or command[0]
    return subprocess.check_output(command, cwd=cwd, text=True).strip()


def run(*command: str, cwd: Path = ROOT, quiet: bool = False) -> None:
    print(f"> {cwd.relative_to(ROOT)}: {Path(command[0]).name} {' '.join(command[1:])}", flush=True)
    exe = shutil.which(command[0]) or command[0]
    result = subprocess.run([exe, *command[1:]], cwd=cwd, stdout=subprocess.DEVNULL if quiet else None)
    if result.returncode:
        raise SystemExit(result.returncode)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-install", action="store_true", help="Use previously installed dependencies.")
    parser.add_argument("--offline", action="store_true", help="Install from local caches only.")
    args = parser.parse_args()
    if sys.version_info < (3, 11):
        raise SystemExit("Use Python 3.11+")
    if not shutil.which("node") or not shutil.which("npm"):
        raise SystemExit("Install Node.js 24 with npm first.")
    if int(execute(["node", "-p", "process.versions.node.split('.')[0]"])) < 24:
        raise SystemExit("Use Node.js 24 for source verification.")
    os.environ.update(CI="1", PYTHONDONTWRITEBYTECODE="1", EXPO_NO_TELEMETRY="1")
    if args.offline:
        os.environ["COREPACK_ENABLE_NETWORK"] = "0"
        os.environ["EXPO_OFFLINE"] = "1"
    # Keep npm on the system PATH for the standalone Host's separate lockfile.
    pnpm = ["corepack", "pnpm"] if shutil.which("corepack") else ["pnpm"]
    expected = json.loads((ROOT / "package.json").read_text("utf-8"))["packageManager"]
    if not shutil.which(pnpm[0]) or "pnpm@" + execute([*pnpm, "--version"]).splitlines()[-1] != expected:
        raise SystemExit(f"Install {expected} or run corepack enable pnpm")
    os.environ["PYTHONPATH"] = os.pathsep.join(map(str, (ROOT, ROOT / "apps/hub", RELAY, ROOT / "tools")))
    run(sys.executable, "-B", "scripts/check-clean.py")
    run(sys.executable, "-B", "-m", "unittest", "discover", "-s", "apps/hub/tests")
    run(sys.executable, "-B", "tests/test_full_install.py")
    run(sys.executable, "-B", "tests/test_hub_updater.py")
    run(sys.executable, "-B", "tests/test_workspace_snapshot.py")
    if find_spec("requests"):
        run(sys.executable, "-B", "tests/test_publish.py")
        run(sys.executable, "-B", "tests/test_release_api.py")
    run(sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests", cwd=RELAY)
    if not args.skip_install:
        cache = ["--offline"] if args.offline else []
        run("npm", "ci", "--no-audit", "--no-fund", *cache, cwd=HOST)
        run(*pnpm, "install", "--frozen-lockfile", "--prod=false", "--ignore-scripts", *cache)
    run("npm", "run", "check", cwd=HOST)
    run("npm", "test", cwd=HOST)
    run("node", "dist/eva-remote-host.mjs", "--self-test", cwd=HOST)
    run(*pnpm, "--filter", "@dsh-remote/app-core...", "--fail-if-no-match", "-r", "run", "build")
    # Keep the pinned package manager even on PCs with a second pnpm on PATH.
    # The package's shorthand "check" shells out to a bare pnpm.
    for step in ("build:renderers", "verify:workspace"):
        run(*pnpm, "--filter", "@dsh-remote/app-core", "run", step)
    # Resolve the actual Android plugins without generating a native project or printing configuration.
    run(*pnpm, "exec", "expo", "config", "--type", "prebuild", "--json", cwd=ROOT / "apps/android", quiet=True)
    run(*pnpm, "--filter", "@dsh-remote/app-core", "exec", "tsc", "--noEmit")
    run("node", "node_modules/vitest/vitest.mjs", "run", "packages/app-core/tests", "--no-cache",
        "--silent", "--maxWorkers=3", "--minWorkers=1")
    run(sys.executable, "-B", "tests/test_remote_e2e.py")
    run(sys.executable, "-B", "tests/test_node_e2e.py")
    run(sys.executable, "-B", "tests/test_backend_e2e.py")
    print("PASS: standalone and integrated relay, Hub, Host and Android connection code")


if __name__ == "__main__":
    main()
