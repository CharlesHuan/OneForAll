"""Container entry point. Credentials are entered once via the local terminal."""
from __future__ import annotations

import getpass
import hmac
import http.client
import os
from pathlib import Path
import ssl
import sys
import warnings
from collections.abc import Callable
from urllib.parse import urlsplit

# In the source tree the two Python packages have separate app roots.
# The container image keeps them side by side under the entry point.
if __package__ in (None, "") and not (Path(__file__).resolve().parent / "relay").is_dir():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "relay"))

from eva_hub.config import HubConfig
from relay.remote_relay_store import valid_account_name, valid_account_password


def prompt_secret(label: str, *, verify_admin: Callable[[str], bool] | None = None) -> str:
    if not sys.stdin.isatty():
        raise SystemExit("请在可隐藏输入的交互终端中运行安装向导。")
    # Never allow getpass to fall back to visible input.
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        while True:
            first = getpass.getpass(f"请输入{label}：")
            if not first.strip():
                print(f"{label}不能为空或全是空格，请重新输入。")
                continue
            if len(first) < 12:
                print(f"{label}不足 12 个字符，请重新输入。")
                continue
            if verify_admin is None and len(first) > 256:
                print("管理口令不能超过 256 个字符，请重新输入。")
                continue
            if verify_admin is not None and not valid_account_password(first):
                print("远控密码含无效字符或超过 1024 个字符上限，请重新输入。")
                continue
            try:
                again = getpass.getpass(f"请再次输入{label}：")
                matches = hmac.compare_digest(first.encode(), again.encode())
            except UnicodeEncodeError:
                print("输入包含无效字符，请检查终端编码后重新输入。")
                continue
            if not matches:
                print(f"两次输入的{label}不一致，请重新输入。")
                continue
            if verify_admin is not None and verify_admin(first):
                print("远控密码与管理口令相同，请换一个独立的远控密码。")
                continue
            return first


def seed_channel(config: HubConfig, source: Path) -> None:
    """Give the console an editable default once. Never override an operator or existing deployment."""
    from eva_hub.git_releases import parse_profile

    if config.effective_updates_file is not None or not source.is_file() or source.is_symlink():
        return
    try:
        with source.open("rb") as stream:
            data = stream.read(8193)
        if "publicKey" not in parse_profile(data):
            return
        with config.console_updates_path.open("xb") as output:
            output.write(data)
    except (OSError, ValueError, RecursionError):
        print("未导入默认发布源，仍可在后台配置。")


def initialize(config: HubConfig, *, guided: bool = False) -> None:
    from eva_hub.server import HubRuntime

    runtime = HubRuntime(config)
    if not runtime.has_admin_passcode():
        print("设置管理后台口令，12 至 256 个字符。输入时不显示。")
        runtime.set_admin_passcode(prompt_secret("管理口令"), initial=True)
    elif guided:
        print("已保留原管理口令，跳过此步骤。")
    if config.relay_port and not runtime.relay_store.account:
        if not sys.stdin.isatty():
            raise SystemExit("请在交互终端中设置手机远控账号。")
        while True:
            account = input("手机远控账号（用户名或邮箱）：").strip()
            if valid_account_name(account):
                break
            print("请输入有效的用户名或邮箱，不能为空，最长 254 个字符。")
        print("设置独立的远控密码，12 至 1024 个字符，不能与管理口令相同。输入时不显示。")
        password = prompt_secret("远控密码", verify_admin=runtime.verify_admin)
        runtime.relay_store.set_account(account, password)
    if guided:
        seed_channel(config, Path("/config/updates.default.json"))
        try:
            runtime.remote.seed_guided_routes(config)
        except ValueError:
            raise SystemExit("账号已保存，但线路初始化失败。请检查 hub.env 中的地址和中继设置后重试。") from None
    print("Hub 初始化完成，已保留已有账号和数据。")


def check_setup(config: HubConfig) -> None:
    source = config.effective_updates_file
    if source:
        from eva_hub.release_feed import ReleaseFeed

        try:
            ReleaseFeed(source, config.data_dir)
        except (OSError, ValueError, RecursionError):
            raise SystemExit("无法验证发布配置或缓存。请检查 updates.json、容器读取权限和受信发布源。") from None
    if not config.lan_host or not config.relay_public_url:
        raise SystemExit("请先在 hub.env 设置内网主机与中继地址。")
    if config.use_tls and config.private_ips:
        _check_private_cert(config)


def _check_private_cert(config: HubConfig) -> None:
    """Check existing TLS coverage before replacing the service. Clients pin this certificate."""
    from cryptography import x509

    cert, key = config.effective_cert_path, config.effective_key_path
    if not config.tls_cert_path and not cert.exists() and not key.exists():
        return  # First launch will create the pair with all selected addresses.
    if not cert.is_file() or not key.is_file():
        raise SystemExit("未找到完整的 TLS 证书和密钥，请检查挂载或恢复原文件。")
    try:
        leaf = x509.load_pem_x509_certificate(cert.read_bytes())
        san = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        covered = {str(ip) for ip in san.get_values_for_type(x509.IPAddress)}
    except x509.ExtensionNotFound:
        covered = set()
    except (OSError, ValueError):
        raise SystemExit("无法读取现有 TLS 证书，请检查文件格式和权限。") from None
    missing = [ip for ip in config.private_ips if ip not in covered]
    if missing:
        raise SystemExit("现有 TLS 证书未覆盖 " + "、".join(missing)
                         + "。未替换证书。请恢复原监听地址，或配置覆盖全部地址的证书并重新核对客户端指纹。")


def guide(config: HubConfig) -> None:
    from eva_hub.server import _cert_sha256
    from eva_hub.release_feed import ReleaseFeed
    from relay.remote_relay import relay_origins

    health(config)
    print("Hub 网页、MCP 和中继的容器内健康检查通过。")
    scheme = "https" if config.use_tls else "http"
    for host in config.private_ips or (config.lan_host,):
        print(f"管理后台    {scheme}://{host}:{config.web_port}")
        print(f"MCP 地址    {scheme}://{host}:{config.mcp_port}/mcp")
    if config.use_tls:
        print(f"证书 SHA-256    {_cert_sha256(config.effective_cert_path)}")
    print(f"Windows 首选主机    {config.lan_host}")
    if config.zerotier_host and config.zerotier_host != config.lan_host:
        print(f"Windows ZeroTier 备用主机    {config.zerotier_host}")
    url = urlsplit(config.relay_public_url)
    if url.hostname and url.username is None and not url.query and not url.fragment and url.path in ('', '/'):
        print(f"Android Remote 主地址    {url.scheme}://{url.netloc}")
        for backup in relay_origins(config, config.relay_port)[1:]:
            print(f"Android Remote 备用地址    {backup}")
    source = config.effective_updates_file
    if source:
        try:
            feed = ReleaseFeed(source, config.data_dir)
        except (OSError, ValueError, RecursionError):
            print("无法验证客户端发布源或缓存，请在「客户端下载」查看详情。")
        else:
            if feed.disabled:
                print("已禁用客户端发布源。")
            elif feed.current and feed.android:
                print(f"客户端缓存已通过校验    {feed.current_tag} · Windows x64 和 Android ARM64")
            else:
                print("安装包尚未就绪。首次拉取在后台执行，打开「客户端下载」查看进度或重试。")
    else:
        print("尚未配置客户端发布源，请在「客户端下载」点击「从 Git 刷新」完成配置。")
    print("请登录后台，打开「设备网络 → 客户端下载」查看安装和配对步骤。")


def health(config: HubConfig) -> None:
    # Loopback-only readiness probes carry no device or admin credentials.
    for port, tls, status in ((config.mcp_port, config.use_tls, 204),
                              (config.web_port, config.use_tls, 204),
                              (config.relay_port, config.relay_tls, 200)):
        if not port:
            continue
        args = ("127.0.0.1", port)
        conn = (http.client.HTTPSConnection(*args, timeout=2, context=ssl._create_unverified_context())
                if tls else http.client.HTTPConnection(*args, timeout=2))
        try:
            conn.request("GET", "/ready")
            if conn.getresponse().status != status:
                raise RuntimeError("Listener not ready")
        finally:
            conn.close()


def check_data(config: HubConfig) -> None:
    # A mistaken empty bind mount must never turn an upgrade into a new installation.
    files = (config.db_path, config.admin_auth_path, config.effective_master_key_file)
    if any(not path.is_file() or not path.stat().st_size for path in files):
        raise ValueError("Missing persistent state")


def main() -> None:
    from eva_hub.server import main as serve

    os.umask(0o077)
    if sys.argv[1:] in (["init"], ["init-guided"]):
        initialize(HubConfig.from_env(), guided=sys.argv[1] == "init-guided")
    elif sys.argv[1:] == ["check-setup"]:
        check_setup(HubConfig.from_env())
    elif sys.argv[1:] == ["guide"]:
        guide(HubConfig.from_env())
    elif sys.argv[1:] == ["check-data"]:
        check_data(HubConfig.from_env())
    elif sys.argv[1:] == ["health"]:
        health(HubConfig.from_env())
    else:
        check_data(HubConfig.from_env())
        serve()


if __name__ == "__main__":
    try:
        main()
    except getpass.GetPassWarning:
        raise SystemExit("当前终端无法隐藏输入，已停止。请在交互终端中重试。") from None
    except (EOFError, KeyboardInterrupt):
        raise SystemExit("操作已中断，已保存的设置会保留。") from None
    except (OSError, RuntimeError, ValueError) as exc:
        # Never echo configuration, secrets or an HTTP response on failure.
        raise SystemExit(f"Hub command failed ({type(exc).__name__}). Check setup, mounts and configuration.") from None
