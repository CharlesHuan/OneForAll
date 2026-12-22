"""Linux full setup. Uses the same Compose project and persistent state as deploy.py."""
from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "apps/hub")]
from eva_hub.config import parse_private_ips, private_ip, private_network
from eva_hub.git_releases import GitReleases, parse_profile, unique_fields

from scripts import deploy

PROJECT = "eva-remote-hub"
MARKER = "# EVA Linux setup 1\n"


def capture(*args: str) -> str:
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          text=True, timeout=20).stdout.strip()


def ask(label: str, default: str = "") -> str:
    if not sys.stdin.isatty():
        raise ValueError("请在交互终端运行，SSH 请使用 -t。禁止通过管道传递密码。")
    value = input(label + (f" [{default}]" if default else "") + "  ").strip()
    return value or default


def confirm(label: str, default: bool = False) -> bool:
    reply = ask(label + (" [Y/n]" if default else " [y/N]"))
    return default if not reply else reply.lower() in ("y", "yes", "是")


def install_engine() -> None:
    if not shutil.which("apt-get") or not shutil.which("apt-cache") or not shutil.which("systemctl"):
        raise ValueError("需要 Docker Engine 和 Compose v2，安装说明 https://docs.docker.com/engine/install/")
    if not confirm("未找到 Docker。允许用系统已配置的 APT 软件源安装 Docker 和 Compose 并启动服务吗？"):
        raise ValueError("未安装 Docker，已退出。")
    privileged = [] if os.geteuid() == 0 else ["sudo"]
    subprocess.run([*privileged, "apt-get", "update"], check=True)
    for package in ("docker-compose-v2", "docker-compose"):
        policy = subprocess.run(["apt-cache", "policy", package], env={**os.environ, "LC_ALL": "C"},
                                capture_output=True, text=True, check=True)
        if re.search(r"Candidate:\s+(?:\d+:)?(?:[2-9]|\d{2,})\.", policy.stdout):
            break
    else:
        raise ValueError("系统软件源没有 Compose v2。请安装 Docker 官方插件后重试。")
    subprocess.run([*privileged, "apt-get", "install", "--no-remove", "docker.io", package], check=True)
    subprocess.run([*privileged, "systemctl", "enable", "--now", "docker"], check=True)


def preflight(dry: bool) -> None:
    if not shutil.which("docker") and not dry:
        install_engine()
    if not shutil.which("docker") or "--wait " not in capture("docker", "compose", "up", "--help"):
        raise ValueError("需要支持 up --wait 的 Docker Compose v2。")
    try:
        if capture("docker", "info", "--format", "{{.OSType}}") != "linux":
            raise ValueError("需要 Linux 容器。")
    except subprocess.CalledProcessError:
        raise ValueError("当前用户无法访问 Docker，请检查服务和权限后以同一用户重试。") from None


def local_addresses() -> dict[str, tuple[str, str]]:
    found = {}
    if shutil.which("ip"):
        for link in json.loads(capture("ip", "-j", "-4", "addr", "show", "up")):
            name = link["ifname"]
            if name.startswith(("docker", "br-", "veth", "lo")):
                continue
            for entry in link.get("addr_info", []):
                ip = entry.get("local", "")
                try:
                    private_ip(ip)
                except ValueError:
                    continue
                prefix = max(24, entry["prefixlen"])
                found[ip] = (str(ipaddress.IPv4Network((ip, prefix), strict=False)), name)
    return dict(sorted(found.items(), key=lambda item: item[1][1].startswith("zt")))


def select_addresses(local: dict[str, tuple[str, str]], explicit: str | None) -> tuple[str, ...]:
    if explicit is not None:
        raw = explicit
    elif not local:
        raw = ask("请输入服务器私网 IPv4，多个用逗号分隔")
    else:
        print("检测到的私网地址")
        for i, (ip, (_, name)) in enumerate(local.items(), 1):
            print(f"  [{i}] {ip}    {name}")
        raw = ask("选择监听地址（回车全部，也可输入序号或 IPv4，多个用逗号分隔）",
                  ",".join(str(i) for i in range(1, len(local) + 1)))
        choices = {str(i): ip for i, ip in enumerate(local, 1)}
        raw = ",".join(choices.get(item.strip(), item.strip()) for item in raw.replace("，", ",").split(","))
    try:
        addresses = parse_private_ips(raw)
    except ValueError:
        raise ValueError("监听地址无效，请使用列表中的序号或私网 IPv4，多个用逗号分隔。") from None
    if not addresses:
        raise ValueError("请至少选择一个私网 IPv4。")
    return addresses


def check_ports(address: str, ports: tuple[int, ...]) -> None:
    for port in ports:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((address, port))
            except PermissionError:
                if port >= 1024:
                    raise
                print(f"当前用户不能预检低端口 {port}，将由 Docker 在启动 HTTPS 时确认。")
            except OSError:
                raise ValueError(f"无法绑定 {address}:{port}，请检查本机网卡、端口占用和权限。不会停止现有服务。") from None


def network_settings(args: argparse.Namespace) -> dict[str, str]:
    local = local_addresses()
    addresses = select_addresses(local, args.ip)
    host = addresses[0]
    zt = next((ip for ip in addresses if ip in local and local[ip][1].startswith("zt")), "")
    suggested = ",".join(dict.fromkeys(local[ip][0] for ip in addresses if ip in local))
    raw = args.network or ask("允许电脑和手机访问后台的私网网段，多个 CIDR 用逗号分隔", suggested)
    nets = []
    for part in raw.split(","):
        net = ipaddress.IPv4Network(part.strip(), strict=False)
        if not private_network(net):
            raise ValueError("仅允许指定的私网网段访问管理台和 MCP。")
        nets.append(str(net))
    domain = args.domain
    if not domain and not args.private_http:
        domain = ask("提供中继 HTTPS 的域名（DNS 须指向本机，开放 80/443）。留空改用隔离测试网")
        if not domain and not confirm("私网 HTTP 不加密，仅适合隔离测试网或加密专网。确认使用吗？"):
            raise ValueError("未选择中继线路。")
    if domain and (len(domain) > 253 or not re.fullmatch(
            r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}", domain)):
        raise ValueError("请填写有效域名，不含协议、路径或端口。")
    for address in addresses:
        check_ports(address, (18095, 18096) if domain else (18095, 18096, 18090))
    if domain:
        check_ports("127.0.0.1", (18090,))
        check_ports("0.0.0.0", (80, 443))
    enabled = args.memory if args.memory is not None else confirm("启用独立 Basic Memory 知识库（首次需访问 GHCR）？", True)
    return {
        "EVA_LISTEN_IP": host, "EVA_HUB_LAN_HOST": host,
        "EVA_HUB_ZEROTIER_HOST": zt,
        "EVA_HUB_PRIVATE_IPS": ",".join(addresses) if len(addresses) > 1 else "",
        "EVA_HUB_ALLOWED_NETS": ",".join(dict.fromkeys(["127.0.0.0/8", *nets])),
        "EVA_RELAY_LISTEN_IP": "127.0.0.1" if domain else host,
        "EVA_HUB_RELAY_PUBLIC_URL": "https://" + domain if domain else f"http://{host}:18090",
        "EVA_HUB_MEMORY_INTERNAL": "1" if enabled else "0",
        **({"EVA_DOMAIN": domain} if domain else {}),
    }


def validated_profile(content: bytes) -> bytes:
    try:
        profile = parse_profile(content)
    except (ValueError, RecursionError):
        raise ValueError("发布配置无效，请使用可信安装包或配套的 updates.json。") from None
    if profile["provider"] == "disabled":
        raise ValueError("无法从已禁用的发布配置启用客户端下载。")
    return content


def release_source(source: Path | None, skip: bool, settings: Path,
                   bundled: bytes | None = None) -> bytes | None:
    if skip:
        return None
    if source:
        path = source.expanduser().resolve()
        if not path.is_file() or not 0 < path.stat().st_size <= 8192:
            raise ValueError("未找到有效的 updates.json。")
        return validated_profile(path.read_bytes())
    if bundled is None or (settings / "updates.json").exists():
        return None
    return validated_profile(bundled)


def checkout_channel() -> bytes | None:
    """Match the local Git origin offline. A fork or an archive gets no implicit channel."""
    config = ROOT / ".git/config"
    channels = ROOT / "deploy/release-channels.json"
    if not config.is_file() or not channels.is_file():
        return None
    try:
        remote = capture("git", "config", "--file", str(config), "--get", "remote.origin.url")
        # GitHub's HTTPS and SSH clone URLs refer to the same public release feed.
        host, _, path = remote.partition(":")
        if host == "git@github.com" and path:
            remote = "https://github.com/" + path
        elif remote.startswith("ssh://git@github.com/"):
            remote = "https://github.com/" + remote.removeprefix("ssh://git@github.com/")
        parts = urlsplit(remote.rstrip("/").removesuffix(".git"))
        if (parts.scheme not in ("https", "http") or parts.username is not None
                or parts.query or parts.fragment):
            return None
        origin = f"{parts.scheme}://{parts.netloc.lower()}"
        owner, repo = parts.path.removeprefix("/").split("/")
        source_id = hashlib.sha256(f"{origin}/{owner}/{repo}".encode()).hexdigest()
        entries = json.loads(channels.read_bytes(), object_pairs_hook=unique_fields)
        for item in entries:
            if item["provider"] == "github" and "origins" not in item:
                # A same-repository profile is also a standalone updates.json.
                data = validated_profile(json.dumps(item).encode())
                if (origin == "https://github.com" and parts.path.isascii()
                        and f"{owner}/{repo}".lower() == item["repository"].lower()):
                    return data
                continue
            if source_id not in item["origins"]:
                continue
            provider = item["provider"]
            repository = owner + "/" + item["repository"]
            channel = GitReleases(provider, repository, origin)
            profile = {"provider": provider, "repository": repository, "publicKey": item["publicKey"]}
            if provider == "gitea":
                profile["server"] = channel.origin
            return validated_profile(json.dumps(profile).encode())
    except (OSError, ValueError, TypeError, KeyError, RecursionError, subprocess.SubprocessError):
        print("无法识别此源码的默认发布源，安装后可在后台配置。")
    return None


def write_profile(settings: Path, data: bytes, *, seed: bool = False) -> None:
    path = settings / ("updates.default.json" if seed else "updates.json")
    if path.exists():
        if path.read_bytes() != data:
            raise ValueError("已存在不同的发布配置，请先独立核对并手动更换，安装器不会覆盖。")
        return
    with path.open("xb") as output:
        output.write(data)
    path.chmod(0o644)


def prepare(directory: Path, values: dict[str, str], updates: bytes | None, *, seed: bool = False) -> None:
    # Write hub.env last. An interrupted setup must not masquerade as a ready configuration.
    directory = deploy.resolve_home(directory)
    settings = deploy.ensure_settings_dir(directory)
    if updates:
        write_profile(settings, updates, seed=seed)
    template = (deploy.DEPLOY / "hub.env.example").read_text(encoding="utf-8")
    lines = [line for line in template.splitlines() if line.partition("=")[0] not in values]
    text = MARKER + "\n".join(lines) + "\n" + "".join(f"{k}={v}\n" for k, v in values.items())
    with (directory / "hub.env").open("x", encoding="utf-8", newline="\n") as output:
        output.write(text)
    (directory / "hub.env").chmod(0o600)


def existing_project() -> bool:
    volumes = capture("docker", "volume", "ls", "--format", "{{.Name}}").splitlines()
    return (any(v in volumes for v in (PROJECT + "_hub_data", PROJECT + "_basic_memory_data"))
            or bool(capture("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + PROJECT)))


def updater_supported() -> bool:
    return (sys.platform == "linux" and os.geteuid() == 0 and Path("/run/systemd/system").is_dir()
            and (ROOT / ".git/config").is_file() and (ROOT / "scripts/hub_updater.py").is_file())


def initial_mounts() -> list[dict]:
    """Only a brand new mailbox may be attached before the installer checks the current service."""
    if updater_supported():
        from scripts import hub_updater

        try:
            hub_updater.ROOT.mkdir(mode=0o700)
            hub_updater.prepare_mailbox()
            return hub_updater.mounts()
        except OSError:
            # An existing installation needs the full ownership and disable checks in manage().
            pass
    return []


def setup_updater(home: Path, *, attached: bool = False) -> None:
    """The optional watcher must not turn a successful Hub install into an error."""
    if not updater_supported():
        print("当前环境未配置按需更新器，仍可手动运行 bash scripts/install.sh upgrade。")
        return
    try:
        from scripts import hub_updater
        hub_updater.manage(home, True, None, confirm, automatic=True, attached=attached)
    except Exception:  # noqa: BLE001 - never surface installation credentials or subprocess output
        print("按需更新器配置失败。请检查 Hub 状态，稍后可运行 sudo bash scripts/install.sh enable-updater 重试。")


def run(args: argparse.Namespace, bundled: bytes | None = None) -> None:
    home = deploy.resolve_home(args.home)
    env_file = home / "hub.env"
    settings = deploy.settings_dir(home)
    print("配置目录    " + str(home))
    if args.action in ("enable-updater", "disable-updater"):
        if (args.dry_run or args.ip or args.network or args.domain or args.private_http or args.memory is not None
                or args.with_updates or args.no_updates or (args.action == "disable-updater" and args.updates)):
            raise ValueError("管理后台更新器仅支持 --home，启用时可另加 --updates。")
        if not (ROOT / "scripts/hub_updater.py").is_file():
            raise ValueError("请从原 Git 源码目录运行 bash scripts/install.sh。")
        from scripts import hub_updater
        hub_updater.manage(home, args.action == "enable-updater", args.updates, confirm)
        return
    preflight(args.dry_run or args.action != "install")
    if args.action == "status":
        deploy.compose(home, "status", guided=True)
        deploy.compose(home, "guide", guided=True)
        return
    values = None
    action = "upgrade" if args.action == "upgrade" else "install"
    if env_file.exists():
        if args.ip or args.network or args.domain or args.private_http or args.memory is not None:
            raise ValueError("已有 hub.env。为保护现有配置，请在原文件中修改线路或知识库设置。")
        if not env_file.read_text(encoding="utf-8").startswith(MARKER):
            raise ValueError("发现手工部署的配置。请沿用原有 scripts/deploy.py 流程，不会覆盖现有文件。")
        print("将复用现有配置和数据。")
        if action == "install" and not args.dry_run and not confirm("继续首次安装或恢复中断的初始化？已完成安装请用 upgrade"):
            return
    elif action == "upgrade":
        raise ValueError("找不到原 hub.env，无法升级。")
    else:
        if existing_project():
            raise ValueError("发现同名容器或数据卷。请指定原 --home，避免将已有库当作新安装。")
        values = network_settings(args)
        for ip in (values["EVA_HUB_PRIVATE_IPS"] or values["EVA_LISTEN_IP"]).split(","):
            print(f"管理地址    https://{ip}:18096")
        print("手机中继    " + values["EVA_HUB_RELAY_PUBLIC_URL"])
        print("允许访问后台的网段    " + values["EVA_HUB_ALLOWED_NETS"])
    # An upgrade must never silently enable a channel, including after a deliberate opt-out.
    if args.with_updates and bundled is None:
        raise ValueError("通用安装器未附带发布配置，请使用对应渠道的安装器或 --updates 指定文件。")
    data = release_source(args.updates, args.no_updates, settings,
                          bundled if values or args.with_updates else None)
    seed = False
    if (values and not args.no_updates and data is None and not (settings / "updates.json").exists()
            and not (settings / "updates.default.json").exists()):
        data = checkout_channel()
        seed = data is not None
    if data and (settings / "updates.json").exists() and (settings / "updates.json").read_bytes() != data:
        raise ValueError("已有不同的发布配置，不能覆盖。请独立核对后更换文件。")
    if data:
        profile = json.loads(data)
        channel = (profile.get("server") or "https://github.com").rstrip("/") + "/" + profile["repository"]
        mode = "验证发布签名" if "publicKey" in profile else "固定版本 " + profile["releaseTag"]
        print(f"客户端下载源    {channel}（{mode}）")
        if seed:
            print("已按源码仓库匹配默认发布源，后台可修改。系统更新需另行确认信任。")
    elif (settings / "updates.json").exists():
        print("保留现有客户端下载设置。")
    else:
        print("未指定外部发布源。可在后台「客户端下载」点击「从 Git 刷新」配置，已有后台设置将保留。")
    if args.dry_run:
        with tempfile.TemporaryDirectory() as tmp:
            if values:
                target = Path(tmp) / "settings"
                prepare(target, values, data, seed=seed)
            else:
                target = home
            deploy.compose(target, "check", guided=True)
        print("预检完成。未构建镜像、启动容器或改写安装目录。")
        return
    if not confirm("确认构建并启动完整版 EVA Hub？", True):
        return
    if values:
        prepare(home, values, data, seed=seed)
    elif data:
        write_profile(settings, data)
    deploy.compose(home, "check", guided=True)
    mounts = initial_mounts()
    deploy.compose(home, action, guided=True, startup_mounts=mounts)
    setup_updater(home, attached=bool(mounts))
    deploy.compose(home, "status", guided=True)
    deploy.compose(home, "guide", guided=True)


def main(bundled: bytes | None = None) -> None:
    parser = argparse.ArgumentParser(description="OneForAll Linux 全功能部署向导")
    parser.add_argument("action", choices=("install", "upgrade", "status", "enable-updater", "disable-updater"),
                        nargs="?", default="install")
    parser.add_argument("--home", type=Path, help="配置目录，首次安装默认使用源码根目录下的 config")
    parser.add_argument("--ip", help="监听的私网 IPv4，多个用逗号分隔，首项优先")
    parser.add_argument("--network", help="允许的客户端 CIDR，多个用逗号分隔")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--domain", help="由 Caddy 自动配置 HTTPS 的中继域名")
    mode.add_argument("--private-http", action="store_true", help="明确允许隔离网或加密专网中的 HTTP 中继")
    parser.add_argument("--memory", action=argparse.BooleanOptionalAction, help="启用独立知识库")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--updates", type=Path, help="可信 updates.json 文件路径")
    source.add_argument("--with-updates", action="store_true", help="用安装包内置的发布配置补充缺失的下载源")
    source.add_argument("--no-updates", action="store_true", help="跳过导入发布配置，保留已有设置")
    parser.add_argument("--dry-run", action="store_true", help="只预检 Docker、网络、配置和 Compose")
    args = parser.parse_args()
    try:
        run(args, bundled)
    except subprocess.CalledProcessError as exc:
        if isinstance(exc.cmd, (list, tuple)) and tuple(exc.cmd[-2:]) == ("hub", "init-guided"):
            raise SystemExit("首次初始化未完成。请按上方提示处理后，用原命令重新运行安装向导，"
                             "确认继续初始化。已保存的账号和配置会保留，无需删卷或运行 upgrade。") from None
        raise SystemExit(f"部署命令失败（退出码 {exc.returncode}）。请检查上方输出，已有数据保留。") from None
    except (OSError, subprocess.TimeoutExpired):
        raise SystemExit("无法访问本地文件、Docker 或系统工具，请检查权限和服务状态。") from None
    except (KeyboardInterrupt, EOFError):
        raise SystemExit("部署已中断，已有数据保留。") from None
    except (UnicodeError, json.JSONDecodeError, ipaddress.AddressValueError, ipaddress.NetmaskValueError):
        raise SystemExit("地址、网段或发布配置格式不正确，请核对后重试。") from None
    except ValueError as exc:
        raise SystemExit(str(exc)) from None


if __name__ == "__main__":
    channel = os.environ.pop("EVA_INSTALL_PROFILE", "")
    main(channel.encode("utf-8") if channel else None)
