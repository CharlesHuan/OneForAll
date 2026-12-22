"""Build the portable Host and exercise all three participants locally, without an Android SDK."""
from __future__ import annotations

import argparse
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


def run(*command: str, cwd: Path = ROOT) -> None:
    print(f"> {cwd.relative_to(ROOT)}: {Path(command[0]).name} {' '.join(command[1:])}", flush=True)
    exe = shutil.which(command[0]) or command[0]
    result = subprocess.run([exe, *command[1:]], cwd=cwd)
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
    # Keep npm on the system PATH for the standalone Host's separate lockfile.
    pnpm = ["corepack", "pnpm"] if shutil.which("corepack") else ["pnpm"]
    expected = json.loads((ROOT / "package.json").read_text("utf-8"))["packageManager"]
    if not shutil.which(pnpm[0]) or "pnpm@" + execute([*pnpm, "--version"]).splitlines()[-1] != expected:
        raise SystemExit(f"Install {expected} or run corepack enable pnpm")
    os.environ["PYTHONPATH"] = os.pathsep.join(map(str, (ROOT, ROOT / "apps/hub", RELAY, ROOT / "tools")))
    run(sys.executable, "-B", "scripts/check-clean.py")
    run(sys.executable, "-B", "-m", "unittest", "discover", "-s", "apps/hub/tests")
    run(sys.executable, "-B", "tests/test_full_install.py")
    run(sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests", cwd=RELAY)
    if not args.skip_install:
        cache = ["--offline"] if args.offline else []
        run("npm", "ci", "--no-audit", "--no-fund", *cache, cwd=HOST)
        run(*pnpm, "install", "--frozen-lockfile", "--prod=false", "--ignore-scripts", *cache)
    run("npm", "run", "check", cwd=HOST)
    run("npm", "run", "build", cwd=HOST)
    run("node", "dist/eva-remote-host.mjs", "--self-test", cwd=HOST)
    run(*pnpm, "--filter", "@dsh-remote/app-core...", "--fail-if-no-match", "-r", "run", "build")
    run(sys.executable, "-B", "tests/test_remote_e2e.py")
    print("PASS: standalone and integrated relay, Hub, Host and Android connection code")


if __name__ == "__main__":
    main()
