"""Linux setup for a full Hub or a separate remote relay node."""
from __future__ import annotations

import argparse
import base64
import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "apps/hub")]
from eva_hub.config import DOMAIN, node_address, parse_private_ips, private_ip, private_network
from eva_hub.git_releases import GitReleases, parse_profile, unique_fields

from scripts import deploy

PROJECT = "eva-remote-hub"
MARKER = "# EVA Linux setup 1\n"
NODE_PROJECT = "eva-remote-node"
NODE_MARKER = "# OneForAll relay node 1\n"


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
    if domain and (len(domain) > 253 or not re.fullmatch(DOMAIN, domain)):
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
        # Hosted providers use the same anonymous feed for HTTPS and SSH clones.
        host, _, path = remote.partition(":")
        if host in ("git@github.com", "git@gitee.com") and path:
            remote = "https://" + host.removeprefix("git@") + "/" + path
        elif remote.startswith(("ssh://git@github.com/", "ssh://git@gitee.com/")):
            remote = "https://" + remote.removeprefix("ssh://git@")
        parts = urlsplit(remote.rstrip("/").removesuffix(".git"))
        if (parts.scheme not in ("https", "http") or parts.username is not None
                or parts.query or parts.fragment):
            return None
        origin = f"{parts.scheme}://{parts.netloc.lower()}"
        owner, repo = parts.path.removeprefix("/").split("/")
        source_id = hashlib.sha256(f"{origin}/{owner}/{repo}".encode()).hexdigest()
        entries = json.loads(channels.read_bytes(), object_pairs_hook=unique_fields)
        for item in entries:
            if item["provider"] in ("github", "gitee") and "origins" not in item:
                # A same-repository profile is also a standalone updates.json.
                data = validated_profile(json.dumps(item).encode())
                if (origin == GitReleases(item["provider"], item["repository"]).origin and parts.path.isascii()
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


def existing_project(project: str = PROJECT) -> bool:
    volumes = capture("docker", "volume", "ls", "--format", "{{.Name}}").splitlines()
    return (any(v.startswith(project + "_") for v in volumes)
            or bool(capture("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=" + project)))


def node_config(host: str, port: int, domain: str, proxy: str) -> dict[str, str]:
    if not 1 <= port <= 65535:
        raise ValueError("节点端口需为 1 到 65535。")
    if domain and (proxy or len(domain) > 253 or not re.fullmatch(DOMAIN, domain)):
        raise ValueError("请填写有效的 HTTPS 域名，不含协议、路径或端口。")
    if proxy:
        if not re.fullmatch(r"https://" + DOMAIN + r"(?::[1-9][0-9]{0,4})?", proxy):
            raise ValueError("反向代理入口格式为 https://域名 或 https://域名:端口。")
        if len(urlsplit(proxy).hostname) > 253 or (urlsplit(proxy).port or 443) > 65535:
            raise ValueError("请检查反向代理域名与端口。")
    if host != "127.0.0.1":
        private_ip(host)
    elif not domain and not proxy:
        raise ValueError("请选择 HTTPS 入口或指定私网地址。")
    private = f"http://{host}:{port}" if host != "127.0.0.1" else ""
    public = "https://" + domain if domain else proxy
    return {"EVA_PUBLISH_IP": host, "EVA_PUBLISH_PORT": str(port), "EVA_DOMAIN": domain,
            "EVA_PUBLIC_URL": public or private, "EVA_RELAY_ORIGINS": private if public else ""}


def tls_node_config(ip: str, port: int, domain: str, cert: str = "", key: str = "") -> dict[str, str]:
    # The relay advertises the outside origin. Only Caddy publishes a host port.
    private_ip(ip)
    if not 1 <= port <= 65535 or len(domain) > 253 or not re.fullmatch(DOMAIN, domain):
        raise ValueError("请检查 HTTPS 域名（不含协议和端口）及端口号（1–65535）。")
    public = "https://" + domain + ("" if port == 443 else f":{port}")
    settings = {**node_config("127.0.0.1", 8080, "", public), "EVA_TLS_DOMAIN": domain,
                "EVA_TLS_IP": ip, "EVA_TLS_PORT": str(port)}
    if not cert and not key:
        return {**settings, "EVA_TLS_ISSUER": "internal"}
    for name in (cert, key):
        if not Path(name).is_absolute() or not re.fullmatch(r"[\w./ +@:-]+", name) or name != name.strip():
            raise ValueError("证书和私钥须使用绝对路径，不能包含引号、换行或变量。")
    if cert == key:
        raise ValueError("请分别指定证书链和私钥文件。")
    return {**settings, "EVA_TLS_CERT": cert, "EVA_TLS_KEY": key}


def tls_settings(args: argparse.Namespace, home: Path, old: dict[str, str], *, interactive=False,
                 address: str = "") -> dict[str, str]:
    if args.private_http or args.proxy_url or args.port is not None:
        raise ValueError("指定 HTTPS 端口时请勿同时指定 --private-http、--proxy-url 或 --port。")
    raw = address or args.domain or old.get("EVA_TLS_DOMAIN") or old.get("EVA_DOMAIN") or ask("证书对应的域名或域名:端口")
    domain, port = node_address(raw)
    if port is not None and args.https_port not in (None, port):
        raise ValueError("域名中的端口与 --https-port 不一致。")
    port = port or args.https_port
    ip = args.ip or old.get("EVA_TLS_IP") or old.get("EVA_PUBLISH_IP")
    if not ip or ip == "127.0.0.1":
        ip = ask("HTTPS 监听的私网 IPv4", next(iter(local_addresses()), ""))
    if port is None:
        port = int(ask("HTTPS 端口（路由器内外端口保持一致）", "18090"))
    cert = args.tls_cert or old.get("EVA_TLS_CERT") or (home / "tls/fullchain.pem").as_posix()
    key = args.tls_key or old.get("EVA_TLS_KEY") or (home / "tls/privkey.pem").as_posix()
    if interactive:
        cert = ask("完整证书链文件路径", cert)
        key = ask("私钥文件路径（只填路径）", key)
    # Never replace an existing trust configuration if a mounted file disappears.
    if not interactive and not args.tls_cert and (old.get("EVA_TLS_ISSUER") == "internal" or (
            "EVA_TLS_CERT" not in old and not os.path.lexists(cert) and not os.path.lexists(key))):
        cert = key = ""
    values = tls_node_config(ip, port, domain, cert, key)
    # A migration can legitimately take over the current node's HTTP socket.
    if not ((ip, str(port)) in ((old.get("EVA_PUBLISH_IP"), old.get("EVA_PUBLISH_PORT")),
                               (old.get("EVA_TLS_IP"), old.get("EVA_TLS_PORT")))
            or (old.get("EVA_DOMAIN") and port in (80, 443))):
        check_ports(ip, (port,))
    return values


def verify_node_tls(values: dict[str, str]) -> None:
    cert, key = values["EVA_TLS_CERT"], values["EVA_TLS_KEY"]
    if not Path(cert).is_file() or not Path(key).is_file():
        raise ValueError("未找到证书链或私钥。请准备配置目录下的 tls/fullchain.pem 和 tls/privkey.pem，"
                         "或用 --tls-cert 和 --tls-key 指定已有文件的绝对路径。")
    if not shutil.which("openssl") or not shutil.which("curl"):
        raise ValueError("自备证书模式需安装 openssl 和 curl。")
    try:
        # An encrypted file must fail without requesting a password on the terminal.
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key, password=lambda: "")
    except OSError:
        raise ValueError("请检查 PEM 证书和私钥是否匹配、当前用户能否读取以及私钥是否需要口令。") from None
    try:
        capture("openssl", "verify", "-purpose", "sslserver", "-verify_hostname",
                values["EVA_TLS_DOMAIN"], "-untrusted", cert, cert)
    except subprocess.CalledProcessError:
        raise ValueError("证书验证失败。请核对域名、有效期、完整证书链和系统信任库。") from None


def node_public_ca(docker) -> str:
    # Caddy may still be creating the local PKI when Compose reports "running".
    for attempt in range(6):
        try:
            pem = docker("exec", "-T", "https", "cat", "/data/caddy/pki/authorities/local/root.crt", read=True)
            if re.fullmatch(r"-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]{1,8192}-----END CERTIFICATE-----", pem):
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                context.load_verify_locations(cadata=pem)
                if len(context.get_ca_certs()) == 1:
                    return pem + "\n"
            break
        except subprocess.CalledProcessError:
            if attempt < 5:
                time.sleep(1)
        except ssl.SSLError:
            break
    raise ValueError("无法读取节点的公开 CA 证书，请检查 HTTPS 容器和原 Caddy 数据卷。")


def check_node_https(values: dict[str, str], ca_file: str = "") -> None:
    # Check SNI, certificate trust and the public Host without depending on NAT loopback.
    endpoint = f"{values['EVA_TLS_DOMAIN']}:{values['EVA_TLS_PORT']}:{values['EVA_TLS_IP']}"
    try:
        trust = ["--cacert", ca_file, "--capath", str(Path(ca_file).parent)] if ca_file else []
        body = capture("curl", "-q", "--noproxy", "*", "--resolve", endpoint, "--fail", "--silent", *trust,
                       "--max-time", "3", "--retry", "3", "--retry-delay", "1", "--retry-connrefused",
                       values["EVA_PUBLIC_URL"] + "/health")
        if json.loads(body) == {"status": "ok"}:
            return
    except (ValueError, subprocess.SubprocessError):
        pass
    raise ValueError("本机 HTTPS 健康检查未通过。已保留节点配置和数据，请检查 Caddy、证书链与端口后重试 upgrade。")


def node_settings(args: argparse.Namespace, home: Path) -> dict[str, str]:
    domain, proxy = args.domain or "", args.proxy_url or ""
    private = args.private_http
    if not (domain or proxy or private):
        mode = ask("节点入口  1 域名或域名:端口  2 已有 HTTPS 反代  3 仅隔离私网  4 自备证书", "1")
        if mode == "1":
            address = ask("中继域名或域名:端口（默认用公网 HTTPS，自定义端口可自动签发节点证书）")
            domain, port = node_address(address)
            if port not in (None, 443):
                return tls_settings(args, home, {}, address=address)
        elif mode == "2":
            proxy = ask("已有 HTTPS 反向代理的域名或域名:端口")
        elif mode == "4":
            return tls_settings(args, home, {}, interactive=True)
        elif mode != "3":
            raise ValueError("请选择 1、2、3 或 4。")
        if mode != "3" and not (domain or proxy):
            raise ValueError("未填写 HTTPS 入口。")
        private = confirm("允许在隔离测试网或加密专网额外开放未加密 HTTP 入口吗？")
    if args.ip and not private:
        raise ValueError("指定私网节点地址须同时确认 --private-http。")
    host = "127.0.0.1"
    if private:
        host = args.ip or ask("节点监听的私网 IPv4，仅选一个", next(iter(local_addresses()), ""))
        private_ip(host)
    port = args.port if args.port is not None else 18090
    if proxy:
        proxy_host, proxy_port = node_address(proxy)
        proxy = "https://" + proxy_host + (f":{proxy_port}" if proxy_port not in (None, 443) else "")
    values = node_config(host, port, domain.lower(), proxy)
    check_ports(host, (port,))
    if domain:
        if port in (80, 443):
            raise ValueError("内置 HTTPS 占用 80 和 443，请另选节点端口。")
        check_ports("0.0.0.0", (80, 443))
    return values


def node_env(values: dict[str, str]) -> str:
    return NODE_MARKER + "".join(f"{key}={value}\n" for key, value in values.items())


def read_node_env(path: Path) -> dict[str, str]:
    # Only pass the exact, validated format generated here to Compose.
    raw = path.read_text(encoding="utf-8")
    try:
        data = dict(line.split("=", 1) for line in raw.splitlines()[1:])
        if "EVA_TLS_DOMAIN" in data:
            values = tls_node_config(data["EVA_TLS_IP"], int(data["EVA_TLS_PORT"]), data["EVA_TLS_DOMAIN"],
                                     data.get("EVA_TLS_CERT", ""), data.get("EVA_TLS_KEY", ""))
        else:
            proxy = data["EVA_PUBLIC_URL"] if not data["EVA_DOMAIN"] and data["EVA_PUBLIC_URL"].startswith("https:") else ""
            values = node_config(data["EVA_PUBLISH_IP"], int(data["EVA_PUBLISH_PORT"]), data["EVA_DOMAIN"], proxy)
        if node_env(values) == raw:
            return values
    except (ValueError, KeyError):
        pass
    raise ValueError("节点配置不是向导生成的有效配置，未覆盖原文件。")


def install_node(args: argparse.Namespace, home: Path) -> None:
    if not (ROOT / "apps/relay/Dockerfile").is_file():
        raise ValueError("请从完整 Git 源码运行节点向导。")
    if args.network or args.memory is not None or args.with_updates:
        raise ValueError("中继节点无需 Hub 管理网段、知识库或客户端安装包。")
    if (args.updates or args.no_updates) and args.action not in ("node", "upgrade"):
        raise ValueError("请在节点安装或升级时指定发布源。")
    path = home / "node.env"
    fresh = not path.exists()
    if fresh:
        if args.action != "node":
            raise ValueError("找不到 node.env，请指定原 --home。")
        if existing_project(NODE_PROJECT):
            raise ValueError("发现现有节点容器或卷，请使用原 --home。")
    old = {} if fresh else read_node_env(path)
    if args.https_port is not None:
        values = tls_settings(args, home, old)
    elif fresh:
        values = node_settings(args, home)
    else:
        if args.ip or args.domain or args.proxy_url or args.private_http or args.port is not None:
            raise ValueError("已有 node.env，重复运行只需指定原 --home。")
        values = old
    custom = "EVA_TLS_DOMAIN" in values
    internal = values.get("EVA_TLS_ISSUER") == "internal"
    changing = not fresh and old != values
    print("轻量中继入口    " + values["EVA_PUBLIC_URL"])
    if values["EVA_RELAY_ORIGINS"]:
        print("隔离私网入口    " + values["EVA_RELAY_ORIGINS"])
    if custom:
        print(f"仅在 {values['EVA_TLS_IP']}:{values['EVA_TLS_PORT']} 提供 HTTPS。")
        if internal:
            print("节点自动签发并续期，保留 Caddy 数据卷。主 Hub 配对时导入公开 CA，安卓需手动信任一次。")
            if args.action != "status" and not shutil.which("curl"):
                raise ValueError("节点 HTTPS 自检需要 curl。")
        else:
            print("使用自备证书，请自行续期。")
        if changing:
            print("将替换原节点入口，取消原有 HTTP 端口和自动 HTTPS 端口映射，保留节点数据卷。")
        if not internal and args.action not in ("status", "pair"):
            verify_node_tls(values)
    elif not values["EVA_DOMAIN"] and values["EVA_PUBLIC_URL"].startswith("https:"):
        print("现有反向代理请保留 Host 和 WebSocket 升级，上游为 http://"
              + values["EVA_PUBLISH_IP"] + ":" + values["EVA_PUBLISH_PORT"])
    services = ["relay", "https"] if custom or values["EVA_DOMAIN"] else ["relay"]
    env = {key: val for key, val in os.environ.items() if not key.startswith(("EVA_", "COMPOSE_"))}

    source = path
    updater = None

    def docker(*command: str, read: bool = False) -> str:
        prefix = ["docker", "compose", "--project-name", NODE_PROJECT, "--env-file", str(source),
                  "-f", str(deploy.DEPLOY / "compose.yaml")]
        if custom:
            override = "compose.node-local.yaml" if internal else "compose.node-tls.yaml"
            prefix.extend(["-f", str(deploy.DEPLOY / override)])
        if updater:
            prefix.extend(["-f", str(deploy.DEPLOY / "compose.node-updater.yaml")])
        if "https" in services:
            prefix.extend(["--profile", "https"])
        result = subprocess.run([*prefix, *command], cwd=deploy.DEPLOY, env=env, check=True,
                                stdout=subprocess.PIPE if read else None, text=True)
        return result.stdout.strip() if read else ""

    def validate() -> None:
        if not custom:
            docker("config", "--quiet")
            return
        try:
            rendered = json.loads(docker("config", "--format", "json", read=True))["services"]
            ports = rendered["https"]["ports"]
            if (rendered["relay"].get("ports") or len(ports) != 1 or ports[0]["target"] != 443
                    or ports[0]["host_ip"] != values["EVA_TLS_IP"]
                    or str(ports[0]["published"]) != values["EVA_TLS_PORT"]):
                raise ValueError
        except (subprocess.CalledProcessError, ValueError, KeyError, TypeError, IndexError):
            raise ValueError("HTTPS 端口隔离检查失败，需要 Docker Compose v2.24.4 或更高版本。") from None

    if fresh or changing:
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "node.env"
            source.write_text(node_env(values), encoding="utf-8")
            validate()
        source = path
    else:
        validate()
    if args.dry_run:
        print("节点配置预检通过，未写入配置或启动容器。")
        return
    if args.action == "status":
        docker("ps", *services)
        return
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise ValueError("请在交互终端操作，禁止将配对码重定向到日志。")

    def verify_local() -> str:
        pem = node_public_ca(docker)
        with tempfile.TemporaryDirectory() as tmp:
            public = Path(tmp) / "node.crt"
            public.write_text(pem, encoding="ascii")
            check_node_https(values, str(public))
        return pem

    public_ca = ""
    if args.action != "pair":
        profile = None
        if updater_supported():
            from scripts import hub_updater
            if args.updates:
                profile = hub_updater.select_profile(args.updates)
            elif not args.no_updates and not Path("/var/lib/eva-node-updater/disabled").exists():
                profile = json.loads(checkout_channel() or b"{}")
            if profile:
                print("节点更新将使用签名正式版    " + profile["repository"])
        elif args.updates or args.no_updates or Path("/etc/systemd/system/eva-node-updater.path").is_file():
            raise ValueError("请在原 Git 源码目录用 sudo 和 systemd 管理节点更新器。")
        else:
            print("仅手动维护。启用主 Hub 远程升级需在支持 systemd 的主机执行 sudo bash scripts/install.sh upgrade。")
        if not confirm("确认构建并启动轻量中继节点？", not changing):
            return
        if fresh:
            home.mkdir(mode=0o700, parents=True, exist_ok=True)
            with path.open("x", encoding="utf-8", newline="\n") as output:
                output.write(node_env(values))
            path.chmod(0o600)
        with tempfile.TemporaryDirectory(dir=home if changing else None) as tmp:
            if changing:
                source = Path(tmp) / "node.env"
                source.write_text(node_env(values), encoding="utf-8")
                source.chmod(0o600)
            if custom:
                docker("run", "--rm", "--no-deps", "-T", "https", "caddy", "validate",
                       "--config", "/etc/caddy/Caddyfile")
            docker("build", "relay")
            initialized = docker("run", "--rm", "--no-deps", "-T", "relay", "initialized", read=True)
            if initialized == "no" and args.action == "node" and not changing:
                print("请使用和主 Hub 手机远控相同的账号名，另设节点登录密码。")
                docker("run", "--rm", "--no-deps", "relay", "init")
            elif initialized != "yes":
                raise ValueError("未找到已初始化的节点卷，停止升级。请检查原部署。")
            if changing:
                if ((values["EVA_PUBLIC_URL"] != old["EVA_PUBLIC_URL"] or
                     internal != (old.get("EVA_TLS_ISSUER") == "internal")) and
                        docker("run", "--rm", "--no-deps", "-T", "relay", "paired", read=True) != "no"):
                    raise ValueError("节点已配对。更换入口前请先在主 Hub 解除配对，切换后用新地址重新配对。")
                if read_node_env(path) != old:
                    raise ValueError("节点配置在升级期间发生变化，未覆盖。")
            if updater_supported():
                updater = hub_updater.prepare_node(home, ROOT, profile, disable=args.no_updates,
                                                   automatic=not args.updates)
                if updater:
                    validate()
                else:
                    print("未启用远程升级。需要时用 sudo bash scripts/install.sh upgrade --updates /path/to/updates.json 配置签名发布源。")
            if changing:
                source.replace(path)
                source = path
        if custom:
            # Release the old HTTP socket first. Refresh bind mounts on certificate renewal.
            docker("up", "--wait", "-d", "relay")
            docker("up", "--wait", "-d", "--no-deps", "--force-recreate", "https")
            if internal:
                public_ca = verify_local()
            else:
                check_node_https(values)
            print("本机 HTTPS 验证通过。主 Hub 配对时将自动检查节点入口。")
            if changing and not internal and values["EVA_PUBLIC_URL"] != old["EVA_PUBLIC_URL"]:
                print("准备配对时，在原目录运行 bash scripts/install.sh pair，按原安装方式指定配置目录。")
        else:
            docker("up", "--wait", "-d", *services)
        if updater:
            hub_updater.activate_node(updater, json.loads(docker("config", "--format", "json", read=True)))
            print("已启用节点按需升级。配对后请在主 Hub 的「轻量中继节点」列表操作。")
        if (args.action == "upgrade" and not (changing and internal)) or docker(
                "exec", "-T", "relay", "python", "-m", "relay", "paired", read=True) == "yes":
            return
    if internal:
        public_ca = public_ca or verify_local()
        print("复制 OFA1. 开头的整行到主 Hub 的「远控管理 → 轻量中继节点 → 配对节点」。10 分钟内有效，请勿转发。")
        docker("exec", "relay", "python", "-m", "relay", "pair", "--with-ca",
               base64.b64encode(public_ca.encode("ascii")).decode("ascii"))
        return
    print("在主 Hub 的远控管理中添加中继节点，填入节点入口和一次性配对码。请勿转发或截图。")
    docker("exec", "relay", "python", "-m", "relay", "pair")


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
    print("配置目录    " + str(home))
    node_file = home / "node.env"
    if args.domain and (args.action == "node" or (args.action == "upgrade" and node_file.is_file())):
        args.domain, inline_port = node_address(args.domain)
        if inline_port is not None:
            if args.https_port not in (None, inline_port):
                raise ValueError("域名中的端口与 --https-port 不一致。")
            if inline_port != 443 or args.tls_cert or args.tls_key:
                args.https_port = inline_port
    if args.tls_cert is not None or args.tls_key is not None:
        if not (args.tls_cert and args.tls_key and args.https_port is not None):
            raise ValueError("自定义文件路径时须同时指定 --https-port、--tls-cert 和 --tls-key。")
    if args.https_port is not None and not (args.action == "node" or (args.action == "upgrade" and node_file.exists())):
        raise ValueError("--https-port 仅用于 node 新装或已有轻量节点的 upgrade。")
    if node_file.is_symlink() or env_file.is_symlink() or (node_file.exists() and env_file.exists()):
        raise ValueError("请选择只含一套服务配置的真实目录。")
    if node_file.exists():
        if args.action in ("enable-updater", "disable-updater"):
            raise ValueError("中继节点未安装 Hub 更新器。")
        if args.action == "install":
            args.action = "node"
    elif (not env_file.exists() and args.action == "install" and sys.stdin.isatty()
          and (ROOT / "apps/relay/Dockerfile").is_file()
          and not (args.network or args.memory is not None or args.updates or args.with_updates
                   or args.ip or args.private_http or args.domain or args.proxy_url or args.port is not None)):
        mode = ask("选择部署模式  1 完整主服务器  2 轻量中继节点", "1")
        if mode == "2":
            args.action = "node"
        elif mode != "1":
            raise ValueError("请选择 1 或 2。")
    if args.action in ("node", "pair") or node_file.exists():
        if env_file.exists():
            raise ValueError("当前目录已有 Hub 配置。请在另一台机器安装节点或用 --home 指定独立目录。")
        preflight(args.dry_run or args.action != "node")
        install_node(args, home)
        return
    if args.proxy_url or args.port is not None:
        raise ValueError("--proxy-url 和 --port 仅用于 node。")
    if args.domain and args.private_http:
        raise ValueError("完整版请选择域名 HTTPS 或隔离私网 HTTP 其中一种。")
    settings = deploy.settings_dir(home)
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
        client = GitReleases(profile["provider"], profile["repository"], profile.get("server", ""))
        channel = client.origin + "/" + client.repository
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
    parser = argparse.ArgumentParser(description="OneForAll Linux 主服务器与轻量中继节点部署向导")
    parser.add_argument("action", choices=("install", "node", "pair", "upgrade", "status",
                                         "enable-updater", "disable-updater"), nargs="?", default="install",
                        help="首次交互安装可选择模式。node 仅部署中继，pair 重新生成节点配对码。")
    parser.add_argument("--home", type=Path, help="配置目录，首次安装默认使用源码根目录下的 config")
    parser.add_argument("--ip", help="监听的私网 IPv4，多个用逗号分隔，首项优先")
    parser.add_argument("--network", help="允许的客户端 CIDR，多个用逗号分隔")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--domain", help="中继域名，轻量节点也可填域名:端口或 https://域名:端口")
    mode.add_argument("--proxy-url", help="中继节点已有 HTTPS 反向代理的完整外部入口")
    parser.add_argument("--port", type=int, help="中继节点的本机 HTTP 上游端口，默认 18090")
    parser.add_argument("--https-port", type=int, help="指定节点 HTTPS 端口，没有自备证书时由节点自动签发")
    parser.add_argument("--tls-cert", help="节点完整 PEM 证书链的绝对路径，默认配置目录下的 tls/fullchain.pem")
    parser.add_argument("--tls-key", help="节点 PEM 私钥文件的绝对路径，默认配置目录下的 tls/privkey.pem")
    parser.add_argument("--private-http", action="store_true", help="明确允许隔离网或加密专网中的 HTTP 中继")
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
