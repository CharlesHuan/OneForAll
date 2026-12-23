"""Runtime configuration for EVA Hub.

All sensitive materials (master key, admin verifier, TLS key, SQLite databases)
stay strictly under data_dir by default and are never exported to clients.
"""
from __future__ import annotations

import ipaddress
import os
import re
from dataclasses import dataclass, field
from pathlib import Path


DEFAULT_ALLOWED_NETS = ("127.0.0.0/8",)
DOMAIN = r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}"


def node_address(value: str) -> tuple[str, int | None]:
    """Parse the same public DNS endpoint in setup and the pairing console."""
    match = re.fullmatch(rf"(?:https://)?({DOMAIN})(?::([1-9][0-9]{{0,4}}))?/?", value, re.I | re.ASCII)
    if not match or len(match[1]) > 253 or (match[2] and int(match[2]) > 65535):
        raise ValueError("请填写域名或域名:端口，可带 https://，端口范围 1–65535。")
    return match[1].lower(), int(match[2]) if match[2] else None


def private_network(net: ipaddress.IPv4Network) -> bool:
    # Match the shared relay's private IPv4 policy, including carrier-grade VPN addresses.
    first, second, _, _ = net.network_address.packed
    return ((first == 10 and net.prefixlen >= 8)
            or (first == 172 and 16 <= second <= 31 and net.prefixlen >= 12)
            or (first == 192 and second == 168 and net.prefixlen >= 16)
            or (first == 100 and 64 <= second <= 127 and net.prefixlen >= 10))


def private_ip(value: str) -> str:
    try:
        address = ipaddress.IPv4Address(value)
    except ipaddress.AddressValueError:
        raise ValueError("请输入完整的私网 IPv4 地址。") from None
    if not private_network(ipaddress.IPv4Network(address)):
        raise ValueError("请使用服务器的私网 IPv4，不能绑定所有网卡或公网地址。")
    return str(address)


def parse_private_ips(raw: str) -> tuple[str, ...]:
    if not raw.strip():
        return ()
    addresses = tuple(dict.fromkeys(private_ip(item.strip()) for item in raw.split(",")))
    if len(addresses) > 64:
        raise ValueError("最多可选择 64 个私网 IPv4 地址。")
    return addresses


def _parse_networks(raw: str | None) -> tuple[ipaddress.IPv4Network, ...]:
    items = [p.strip() for p in (raw or "").split(",") if p.strip()]
    if not items:
        items = list(DEFAULT_ALLOWED_NETS)
    return tuple(ipaddress.ip_network(item, strict=False) for item in items)


@dataclass(frozen=True)
class HubConfig:
    data_dir: Path
    routes_file: Path | None = None
    bind_host: str = "127.0.0.1"
    mcp_port: int = 18095
    web_port: int = 18096
    use_tls: bool = True
    tls_cert_path: Path | None = None
    tls_key_path: Path | None = None
    master_key_file: Path | None = None
    allowed_networks: tuple[ipaddress.IPv4Network, ...] = field(
        default_factory=lambda: _parse_networks(None)
    )
    allowed_hosts: tuple[str, ...] = ()
    session_ttl_seconds: int = 1800
    vault_read_limit_per_min: int = 10
    chat_max_message_bytes: int = 512 * 1024
    # Optional bridge to existing basic-memory MCP service so all tools unify under one MCP.
    memory_upstream_url: str = ""
    memory_upstream_token_file: Path | None = None
    memory_upstream_verify_tls: bool = True
    memory_internal: bool = False
    memory_project: str = "main"
    # Optional reference addresses shown in UI & client config generator.
    zerotier_host: str = ""
    lan_host: str = ""
    primary_device_name: str = ""
    bootstrap_admin_code: str = field(default="", repr=False)
    relay_port: int = 0
    relay_bind_host: str = ""
    relay_public_url: str = ""
    relay_realm_id: str = "remote"
    relay_tls: bool = False
    relay_cert: Path | None = None
    relay_key: Path | None = None
    relay_account: str = ""
    relay_password: str = field(default="", repr=False)
    relay_import_state: str = ""
    relay_trusted_proxy_ips: tuple[str, ...] = ()
    relay_stun_urls: tuple[str, ...] = ()
    relay_turn_urls: tuple[str, ...] = ()
    relay_turn_secret: str = field(default="", repr=False)
    relay_turn_username: str = ""
    relay_turn_password: str = field(default="", repr=False)
    relay_turn_ttl_seconds: int = 300
    relay_hello_timeout_ms: int = 5000
    relay_heartbeat_interval_ms: int = 25000
    relay_heartbeat_disconnect_ms: int | None = None
    relay_force_terminate_grace_ms: int = 1000
    relay_max_frames_per_sec: int = 512
    updates_file: Path | None = None
    private_ips: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if bool(self.tls_cert_path) != bool(self.tls_key_path):
            raise ValueError("EVA_HUB_TLS_CERT and EVA_HUB_TLS_KEY must be configured together")
        if any(not part.isalnum() and part not in ".-:" for host in (self.lan_host, self.zerotier_host) for part in host):
            raise ValueError("Hub hostnames cannot include a scheme, path or credentials")
        if self.private_ips and parse_private_ips(",".join(self.private_ips)) != self.private_ips:
            raise ValueError("Expected distinct private IPv4 addresses")

    @property
    def db_path(self) -> Path:
        return self.data_dir / "eva_hub.db"

    @property
    def effective_master_key_file(self) -> Path:
        return self.master_key_file or (self.data_dir / "master.key")

    @property
    def effective_cert_path(self) -> Path:
        return self.tls_cert_path or (self.data_dir / "tls" / "server.crt")

    @property
    def effective_key_path(self) -> Path:
        return self.tls_key_path or (self.data_dir / "tls" / "server.key")

    @property
    def admin_auth_path(self) -> Path:
        return self.data_dir / "admin_auth.json"

    @property
    def console_updates_path(self) -> Path:
        return self.data_dir / "console-updates.json"

    @property
    def effective_updates_file(self) -> Path | None:
        # An operator-managed file, including a disabled or invalid one, always wins.
        if self.updates_file is not None:
            return self.updates_file
        path = self.console_updates_path
        return path if path.exists() or path.is_symlink() else None

    def ip_allowed(self, ip_str: str) -> bool:
        try:
            addr = ipaddress.ip_address(ip_str)
        except ValueError:
            return False
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
            addr = addr.ipv4_mapped
        if not isinstance(addr, ipaddress.IPv4Address):
            return ip_str == "::1"
        return any(addr in net for net in self.allowed_networks)

    @classmethod
    def from_env(cls) -> "HubConfig":
        def relay(name: str, default: str = "") -> str:
            return os.environ.get("EVA_HUB_RELAY_" + name, default).strip()

        def urls(name: str) -> tuple[str, ...]:
            return tuple(dict.fromkeys(v.strip() for v in relay(name).split(",") if v.strip()))

        def timing(name: str, default: int | None) -> int | None:
            try:
                return int(relay(name))
            except ValueError:
                return default

        def external_path(name: str) -> Path | None:
            value = os.environ.get("EVA_HUB_" + name, "").strip()
            return Path(value).expanduser().resolve() if value else None

        def secret(name: str) -> str:
            path = external_path(name + "_FILE")
            value = os.environ.get("EVA_HUB_" + name, "")
            if path is None:
                return value
            if value:
                raise ValueError(f"Configure EVA_HUB_{name}_FILE or EVA_HUB_{name}, not both")
            value = path.read_text(encoding="utf-8-sig").rstrip("\r\n")
            if not value.strip():
                raise ValueError(f"EVA_HUB_{name}_FILE is empty")
            return value

        data_dir = external_path("DATA_DIR") or Path.home() / ".eva-hub-server"
        initialized = (data_dir / "admin_auth.json").is_file()
        hosts_raw = os.environ.get("EVA_HUB_ALLOWED_HOSTS", "")
        allowed_hosts = tuple(h.strip() for h in hosts_raw.split(",") if h.strip())
        master_key = os.environ.get("EVA_HUB_MASTER_KEY_FILE", "").strip()
        cert_file = os.environ.get("EVA_HUB_TLS_CERT", "").strip()
        key_file = os.environ.get("EVA_HUB_TLS_KEY", "").strip()
        mem_tok = os.environ.get("EVA_HUB_MEMORY_TOKEN_FILE", "").strip()
        return cls(
            data_dir=data_dir,
            routes_file=external_path("ROUTES_FILE"),
            updates_file=external_path("UPDATES_FILE"),
            bind_host=os.environ.get("EVA_HUB_BIND_HOST", "127.0.0.1"),
            mcp_port=int(os.environ.get("EVA_HUB_MCP_PORT", "18095")),
            web_port=int(os.environ.get("EVA_HUB_WEB_PORT", "18096")),
            use_tls=os.environ.get("EVA_HUB_TLS", "1").strip().lower() not in ("0", "false", "no"),
            tls_cert_path=Path(cert_file) if cert_file else None,
            tls_key_path=Path(key_file) if key_file else None,
            master_key_file=Path(master_key) if master_key else None,
            allowed_networks=_parse_networks(os.environ.get("EVA_HUB_ALLOWED_NETS")),
            allowed_hosts=allowed_hosts,
            session_ttl_seconds=int(os.environ.get("EVA_HUB_SESSION_TTL", "1800")),
            vault_read_limit_per_min=int(os.environ.get("EVA_HUB_VAULT_RPM", "10")),
            memory_internal=os.environ.get("EVA_HUB_MEMORY_INTERNAL", "").strip() == "1",
            memory_project=os.environ.get("EVA_HUB_MEMORY_PROJECT", "").strip() or "main",
            memory_upstream_url=os.environ.get("EVA_HUB_MEMORY_URL", "").strip(),
            memory_upstream_token_file=Path(mem_tok) if mem_tok else None,
            memory_upstream_verify_tls=os.environ.get("EVA_HUB_MEMORY_VERIFY_TLS", "1").strip() == "1",
            zerotier_host=os.environ.get("EVA_HUB_ZEROTIER_HOST", "").strip(),
            lan_host=os.environ.get("EVA_HUB_LAN_HOST", "").strip(),
            private_ips=parse_private_ips(os.environ.get("EVA_HUB_PRIVATE_IPS", "")),
            primary_device_name=os.environ.get("EVA_HUB_PRIMARY_NAME", "").strip(),
            bootstrap_admin_code="" if initialized else secret("ADMIN_CODE"),
            relay_port=int(relay("PORT") or "0"),
            relay_bind_host=relay("BIND_HOST"),
            relay_public_url=relay("PUBLIC_URL"),
            relay_realm_id=relay("REALM_ID") or "remote",
            relay_tls=relay("TLS").lower() in ("1", "true", "yes"),
            relay_cert=Path(relay("CERT")) if relay("CERT") else None,
            relay_key=Path(relay("KEY")) if relay("KEY") else None,
            relay_account=relay("ACCOUNT"),
            relay_password=secret("RELAY_PASSWORD"),
            relay_import_state=relay("IMPORT_STATE"),
            relay_trusted_proxy_ips=tuple(relay("TRUSTED_PROXY_IPS").split(",")) if relay("TRUSTED_PROXY_IPS") else (),
            relay_stun_urls=urls("STUN_URLS"),
            relay_turn_urls=urls("TURN_URLS"),
            relay_turn_secret=secret("RELAY_TURN_SECRET"),
            relay_turn_username=relay("TURN_USERNAME"),
            relay_turn_password=secret("RELAY_TURN_PASSWORD"),
            relay_turn_ttl_seconds=int(relay("TURN_TTL_SECONDS") or "300"),
            relay_hello_timeout_ms=timing("HELLO_TIMEOUT_MS", 5000),
            relay_heartbeat_interval_ms=timing("HEARTBEAT_INTERVAL_MS", 25000),
            relay_heartbeat_disconnect_ms=timing("HEARTBEAT_DISCONNECT_MS", None),
            relay_force_terminate_grace_ms=timing("FORCE_TERMINATE_GRACE_MS", 1000),
            relay_max_frames_per_sec=timing("MAX_FRAMES_PER_SEC", 512),
        )
