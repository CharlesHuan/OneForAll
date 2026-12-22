"""Manage the full EVA installation and its untracked runtime settings."""
from __future__ import annotations

import argparse
import json
import re
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps/hub"))
from eva_hub.config import parse_private_ips

DEPLOY = ROOT / "deploy"
MEMORY_URL = "http://basic-memory:8000/mcp"


def external(path: Path) -> Path:
    path = path.expanduser().resolve()
    if path.is_relative_to(ROOT):
        raise ValueError("请使用项目根目录的 config 或源码目录以外的独立路径。")
    return path


def local_home() -> Path:
    # Portable archives extract the code into a temporary directory.
    entry = Path(sys.argv[0])
    return (entry.resolve().parent if entry.suffix == ".pyz" else ROOT) / "config"


def resolve_home(path: Path | None = None) -> Path:
    local = local_home()
    if path is None and os.environ.get("EVA_HOME"):
        path = Path(os.environ["EVA_HOME"])
    if path is None:
        legacy = Path.home() / ".eva-remote"
        if (legacy / "hub.env").is_file():
            if (local / "hub.env").is_file():
                raise ValueError("发现两套配置，请用 --home 指定本次使用的目录。")
            path = legacy
        else:
            path = local
    path = path.expanduser()
    if path.is_symlink():
        raise ValueError("配置目录不能是符号链接。")
    path = path.resolve()
    return path if path == local else external(path)


def settings_dir(directory: Path) -> Path:
    # Keep hub.env and Caddyfile outside the read-only container mount.
    settings = directory / ("settings" if directory == local_home() else "config")
    for path in (directory / "hub.env", directory / "Caddyfile", settings,
                 settings / "routes.json", settings / "updates.json", settings / "updates.default.json"):
        if path.is_symlink():
            raise ValueError("配置文件与目录不能是符号链接。")
    return settings


def ensure_settings_dir(directory: Path) -> Path:
    settings = settings_dir(directory)
    if not directory.exists():
        directory.mkdir(parents=True, mode=0o700)
        directory.chmod(0o700)
    settings.mkdir(exist_ok=True, mode=0o755)
    if not any(settings.iterdir()):
        settings.chmod(0o755)
    return settings


def configure(directory: Path) -> None:
    directory = resolve_home(directory)
    settings = ensure_settings_dir(directory)
    for source, target in (("hub.env.example", directory / "hub.env"),
                           ("routes.example.json", settings / "routes.json")):
        if target.exists():
            continue
        with target.open("xb") as output:
            output.write((DEPLOY / source).read_bytes())
        target.chmod(0o600 if source == "hub.env.example" else 0o644)


def private_ports(hub: dict) -> list[dict]:
    """Mirror the primary bindings on selected addresses, never a loopback proxy upstream."""
    config = hub.get("environment", {})
    ips = parse_private_ips(config.get("EVA_HUB_PRIVATE_IPS") or "")
    if not ips:
        return []
    management = {int(config[key]) for key in ("EVA_HUB_MCP_PORT", "EVA_HUB_WEB_PORT")}
    relay = int(config["EVA_HUB_RELAY_PORT"])
    targets = set()
    extra = []
    for port in hub["ports"]:
        target = int(port["target"])
        if target not in management and target != relay:
            continue
        if target == relay and port.get("host_ip") == "127.0.0.1":
            continue
        if port.get("host_ip") != ips[0]:
            raise ValueError("多地址首项应与 EVA_LISTEN_IP 和私网中继监听地址一致。")
        targets.add(target)
        extra.extend({**port, "host_ip": ip} for ip in ips[1:])
    if not management.issubset(targets):
        raise ValueError("缺少管理后台或 MCP 端口映射。")
    return extra


def compose(directory: Path, action: str, *, prebuilt: bool = False, guided: bool = False,
            startup_mounts: list[dict] | None = None) -> dict | None:
    directory = resolve_home(directory)
    env_file, settings = directory / "hub.env", settings_dir(directory)
    if not env_file.is_file() or not settings.is_dir():
        raise ValueError("Run configure first. Upgrades require the existing settings directory.")
    docker = shutil.which("docker")
    if not docker:
        raise ValueError("Docker with the Compose plugin is required.")
    # An inherited test URL or another installation's environment must not redirect this one.
    env = {key: value for key, value in os.environ.items() if not key.startswith(("EVA_", "COMPOSE_"))}
    env["EVA_SETTINGS"] = settings.as_posix()
    if guided:
        # A portable installer builds from a temporary checkout. Bind a persistent file.
        env["EVA_CADDYFILE"] = (directory / "Caddyfile").as_posix()
    if (settings / "updates.json").is_file():
        env["EVA_DEFAULT_UPDATES_FILE"] = "/config/updates.json"
    env["EVA_RELAY_TARGET"] = "hub"
    env["EVA_HUB_IMAGE"] = "eva-remote-hub-hub:latest"
    if prebuilt:
        version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        env["EVA_HUB_IMAGE"] = f"eva-remote-clean/hub:{version}"
    prefix = [docker, "compose", "--project-name", "eva-remote-hub", "--env-file", str(env_file),
              "-f", str(DEPLOY / "compose.yaml"), "--profile", "full", "--profile", "https"]

    overlay = None

    def run(*args: str) -> None:
        # Only the Hub's 'up' publishes ports. Keep the original TTY for 'run ... init'.
        if overlay and args[0] == "up" and args[-1] == "hub":
            subprocess.run([*prefix, "-f", "-", *args], input=overlay, cwd=directory, env=env, check=True)
        else:
            subprocess.run(prefix + list(args), cwd=directory, env=env, check=True)

    # Validate Compose's resolved paths instead of interpreting .env syntax again.
    spec = subprocess.run(prefix + ["config", "--format", "json"], cwd=directory, env=env,
                          stdout=subprocess.PIPE, check=True)
    services = json.loads(spec.stdout)["services"]
    config = services["hub"].get("environment", {})
    switch = config.get("EVA_HUB_MEMORY_INTERNAL", "0")
    if action == "guide":
        run("exec", "-T", "hub", "python", "-B", "run.py", "guide")
        return
    if action in ("status", "stop"):
        # Include the old container even if the operator has just turned the profile off.
        run("--profile", "memory", "ps" if action == "status" else "stop", "hub", "https", "basic-memory")
        return
    if switch not in ("0", "1"):
        raise ValueError("Set EVA_HUB_MEMORY_INTERNAL to 0 or 1.")
    internal = switch == "1"
    if internal:
        if (config.get("EVA_HUB_MEMORY_URL") not in (None, "", MEMORY_URL)
                or config.get("EVA_HUB_MEMORY_TOKEN_FILE") or config.get("EVA_HUB_MEMORY_PROJECT", "main") != "main"):
            raise ValueError("The internal memory profile uses main. Remove the external memory settings first.")
        env["EVA_HUB_MEMORY_URL"] = MEMORY_URL
        prefix.extend(["--profile", "memory"])
    for volume in services["hub"].get("volumes", []):
        if volume["target"] == "/data" and volume["type"] == "bind":
            storage = external(Path(volume["source"]))
            if storage.is_relative_to(settings) or storage.is_relative_to(directory / "android"):
                raise ValueError("Separate the data directory from configuration and release files.")
    host = services.get("https", {}).get("environment", {}).get("EVA_DOMAIN") or ""
    if action == "https" or (guided and host):
        if not re.fullmatch(r"(?:[a-zA-Z0-9-]+[.])+[a-zA-Z]{2,63}", host):
            raise ValueError("Set EVA_DOMAIN in hub.env before starting the public HTTPS proxy.")
        if services["hub"]["environment"]["EVA_HUB_RELAY_TLS"] != "0":
            raise ValueError("The integrated proxy requires a plain HTTP upstream on the container network.")
        if guided and config.get("EVA_HUB_RELAY_PUBLIC_URL") != "https://" + host:
            raise ValueError("EVA_DOMAIN must match the configured HTTPS relay address.")
    extra = private_ports(services["hub"])
    if extra:
        overlay = json.dumps({"services": {"hub": {"ports": extra}}}).encode()
        merged = subprocess.run([*prefix, "-f", "-", "config", "--format", "json"], input=overlay,
                                cwd=directory, env=env, stdout=subprocess.PIPE, check=True)
        ports = json.loads(merged.stdout)["services"]["hub"]["ports"]
        expected = services["hub"]["ports"] + extra
        if len(ports) != len(expected) or any(port not in ports for port in expected):
            raise ValueError("Docker Compose 未保留全部私网端口映射，已停止部署。")
    if action == "updater-spec":
        # Systemd uses this root-owned snapshot, never a mutable checkout or a
        # request-supplied Compose file. Re-resolve after enabling internal memory.
        command = [*prefix, *(["-f", "-"] if overlay else []), "config", "--format", "json"]
        config = json.loads(subprocess.run(command, input=overlay, cwd=directory, env=env,
                                           stdout=subprocess.PIPE, check=True).stdout)
        hub = config["services"]["hub"]
        index = hub.pop("build")["args"]["EVA_PIP_INDEX_URL"]
        hub.pop("profiles", None)
        return {"pip": index, "spec": {"services": {"hub": hub},
                "networks": config["networks"], "volumes": config.get("volumes", {})}}
    if action == "check":
        if internal and not overlay:
            run("config", "--quiet")
        return
    if action == "https":
        # Caddy exposes the relay and the two Android files only, never MCP or administration.
        run("up", "--no-deps", "-d", "https")
        return
    if guided and host:
        caddy = directory / "Caddyfile"
        if caddy.is_symlink() or (caddy.exists() and not caddy.is_file()):
            raise ValueError("Expected a regular Caddyfile.")
        if not caddy.exists():
            with caddy.open("xb") as target:
                target.write((DEPLOY / "Caddyfile").read_bytes())
            caddy.chmod(0o644)
    if prebuilt:
        subprocess.run([docker, "image", "inspect", env["EVA_HUB_IMAGE"]], env=env,
                       stdout=subprocess.DEVNULL, check=True)
    else:
        run("build", "hub")
    if guided:
        run("run", "--rm", "--no-deps", "-T", "hub", "check-setup")
    if action == "upgrade":
        # Inspect the persisted markers before replacing a running container.
        run("run", "--rm", "--no-deps", "-T", "hub", "check-data")
    if internal:
        # Wait for the pinned service before initializing or switching the Hub.
        run("up", "--no-deps", "--no-build", "--pull", "missing", "--wait", "-d", "basic-memory")
    if action == "install":
        run("run", "--rm", "--no-deps", "hub", "init-guided" if guided else "init")
    if startup_mounts:
        # Attach at first start so the initial client downloads are not interrupted.
        override = json.loads(overlay) if overlay else {"services": {"hub": {}}}
        override["services"]["hub"]["volumes"] = startup_mounts
        overlay = json.dumps(override).encode()
    # Compose cannot detect changes inside a mounted routes file.
    recreate = ["--force-recreate"] if action == "upgrade" else []
    run("up", "--no-deps", "--no-build", "--pull", "never", *recreate, "--wait", "-d", "hub")
    if guided and host:
        run("up", "--no-deps", "--wait", "-d", "https")
    if action == "upgrade" and not internal:
        # Only stop this project's optional service after a successful switchover.
        # Compose stop never pulls an image or removes the operator's volume.
        run("--profile", "memory", "stop", "basic-memory")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["configure", "check", "install", "upgrade", "https", "status", "stop"])
    parser.add_argument("--home", type=Path, help="配置目录，首次安装默认使用源码根目录下的 config")
    parser.add_argument("--prebuilt", action="store_true", help="Use the matching locally loaded release image")
    args = parser.parse_args()
    if args.prebuilt and args.action not in ("install", "upgrade"):
        parser.error("--prebuilt requires install or upgrade")
    directory = resolve_home(args.home)
    if args.action == "configure":
        configure(directory)
        print("主配置", directory / "hub.env")
        print("中继线路", settings_dir(directory) / "routes.json")
    else:
        compose(directory, args.action, prebuilt=args.prebuilt)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        raise SystemExit(exc.returncode) from None
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
