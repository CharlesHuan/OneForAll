"""A single server, a single account, no environment-specific defaults."""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path


@dataclass(frozen=True)
class RelayConfig:
    data_dir: Path
    relay_bind_host: str = "127.0.0.1"
    relay_port: int = 8080
    relay_public_url: str = ""
    relay_origins: tuple[str, ...] = ()
    relay_realm_id: str = "remote"
    relay_cert: str = ""
    relay_key: str = ""
    relay_trusted_proxy_ips: tuple[str, ...] = ()
    relay_stun_urls: tuple[str, ...] = ()
    relay_turn_urls: tuple[str, ...] = ()
    relay_turn_username: str = ""
    relay_turn_password: str = field(default="", repr=False)
    relay_turn_secret: str = field(default="", repr=False)
    relay_turn_ttl_seconds: int = 300
    relay_hello_timeout_ms: int = 5000
    relay_heartbeat_interval_ms: int = 25_000
    relay_heartbeat_disconnect_ms: int = 75_000
    relay_force_terminate_grace_ms: int = 1000
    relay_max_frames_per_sec: int = 512

    @property
    def relay_tls(self) -> bool:
        return bool(self.relay_cert and self.relay_key)

    @classmethod
    def from_env(cls) -> RelayConfig:
        env = os.environ
        domain = env.get("EVA_DOMAIN", "").strip()
        if domain and not re.fullmatch(r"(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}", domain):
            raise ValueError("EVA_DOMAIN expects a DNS name without scheme, path or port")
        public = env.get("EVA_PUBLIC_URL", "").strip()
        if domain and public and public.rstrip("/") != "https://" + domain:
            raise ValueError("EVA_DOMAIN and EVA_PUBLIC_URL disagree")
        port = int(env.get("EVA_PORT", "8080"))
        if not 1 <= port <= 65535:
            raise ValueError("EVA_PORT must be 1..65535")
        return cls(
            data_dir=Path(env.get("EVA_DATA_DIR") or Path.home() / ".eva-remote-relay").expanduser(),
            relay_bind_host=env.get("EVA_BIND_HOST") or "127.0.0.1",
            relay_port=port,
            relay_public_url=("https://" + domain) if domain else public,
            relay_origins=tuple(v.strip() for v in env.get("EVA_RELAY_ORIGINS", "").split(",") if v.strip()),
            relay_cert=env.get("EVA_CERT", ""),
            relay_key=env.get("EVA_KEY", ""),
            relay_trusted_proxy_ips=tuple(ip.strip() for ip in env.get("EVA_TRUSTED_PROXY_IPS", "").split(",") if ip.strip()),
        )
