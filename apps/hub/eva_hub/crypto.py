"""Cryptographic primitives for EVA Hub.

- Vault secret payloads: AES-256-GCM AEAD with per-record 96-bit random nonces and AAD binding.
- Admin login verifier: scrypt (N=65536, r=8, p=2) with constant-time compare.
- Device bearer tokens: 256-bit random tokens stored strictly as SHA-256 hex digests.
- Optional self-signed TLS certificate generation (with IP SANs) via `cryptography`.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography import x509
from cryptography.x509.oid import NameOID


SCRYPT_N = 65536
SCRYPT_R = 8
SCRYPT_P = 2
SCRYPT_DKLEN = 32
SCRYPT_MAXMEM = 96 * 1024 * 1024


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def sha256_bytes(value: str) -> bytes:
    return hashlib.sha256(value.encode("utf-8")).digest()


def constant_time_equal(a: str | bytes, b: str | bytes) -> bool:
    if isinstance(a, str):
        a = a.encode("utf-8")
    if isinstance(b, str):
        b = b.encode("utf-8")
    return hmac.compare_digest(a, b)


def generate_device_token() -> str:
    """Return a high-entropy device bearer token prefixed for easy recognition."""
    return "eva_" + secrets.token_urlsafe(36)


def generate_device_id(token_hash: str) -> str:
    """Derive a deterministic 16-hex device identifier from a token digest."""
    return hashlib.sha256(("EVA-HUB-V2:" + token_hash).encode("ascii")).hexdigest()[:16]


def hash_admin_code(code: str) -> dict[str, Any]:
    salt = secrets.token_bytes(32)
    derived = hashlib.scrypt(
        code.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=SCRYPT_DKLEN,
        maxmem=SCRYPT_MAXMEM,
    )
    return {
        "scheme": "scrypt-v1",
        "n": SCRYPT_N,
        "r": SCRYPT_R,
        "p": SCRYPT_P,
        "salt_b64": base64.b64encode(salt).decode("ascii"),
        "hash_b64": base64.b64encode(derived).decode("ascii"),
    }


def verify_admin_code(code: str, record: dict[str, Any]) -> bool:
    if not isinstance(code, str) or not code or record.get("scheme") != "scrypt-v1":
        return False
    salt = base64.b64decode(record["salt_b64"])
    expected = base64.b64decode(record["hash_b64"])
    derived = hashlib.scrypt(
        code.encode("utf-8"),
        salt=salt,
        n=int(record["n"]),
        r=int(record["r"]),
        p=int(record["p"]),
        dklen=len(expected),
        maxmem=SCRYPT_MAXMEM,
    )
    return hmac.compare_digest(derived, expected)


class VaultCipher:
    """AES-256-GCM envelope for server-resident vault secrets."""

    def __init__(self, key: bytes) -> None:
        if len(key) != 32:
            raise ValueError("Master key must be exactly 32 bytes (256-bit).")
        self._aesgcm = AESGCM(key)

    @classmethod
    def load_or_create(cls, key_path: Path) -> "VaultCipher":
        key_path.parent.mkdir(parents=True, exist_ok=True)
        if key_path.exists():
            raw = key_path.read_bytes()
            if len(raw) == 32:
                return cls(raw)
            try:
                decoded = bytes.fromhex(raw.decode("ascii"))
                if len(decoded) == 32:
                    return cls(decoded)
            except Exception as exc:
                raise RuntimeError("Invalid master key file format.") from exc
            raise RuntimeError("Invalid master key length.")
        key = secrets.token_bytes(32)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(str(key_path), flags, 0o600)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(key.hex().encode("ascii") + b"\n")
                handle.flush()
                os.fsync(handle.fileno())
        finally:
            try:
                os.chmod(key_path, 0o600)
            except OSError:
                pass
        return cls(key)

    @staticmethod
    def _aad(entry_id: str, version: int) -> bytes:
        return f"eva-vault-v2:{entry_id}:{version}".encode("utf-8")

    def encrypt_secret(self, entry_id: str, version: int, payload: dict[str, Any]) -> tuple[bytes, bytes]:
        nonce = secrets.token_bytes(12)
        plaintext = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ciphertext = self._aesgcm.encrypt(nonce, plaintext, self._aad(entry_id, version))
        return ciphertext, nonce

    def decrypt_secret(self, entry_id: str, version: int, ciphertext: bytes, nonce: bytes) -> dict[str, Any]:
        plaintext = self._aesgcm.decrypt(nonce, ciphertext, self._aad(entry_id, version))
        data = json.loads(plaintext.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Corrupted secret payload.")
        return data


def ensure_self_signed_tls(cert_path: Path, key_path: Path, hosts: tuple[str, ...]) -> None:
    """Create an ECDSA P-256 self-signed TLS certificate with IP/DNS SANs if absent."""
    if cert_path.exists() and key_path.exists():
        return
    if cert_path.exists() or key_path.exists():
        raise RuntimeError("TLS key or certificate missing. Restore the original pair before startup.")
    cert_path.parent.mkdir(parents=True, exist_ok=True)
    key_path.parent.mkdir(parents=True, exist_ok=True)

    private_key = ec.generate_private_key(ec.SECP256R1())
    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, "EVA Hub Local TLS"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "EVA"),
        ]
    )
    san_entries: list[x509.GeneralName] = [
        x509.DNSName("localhost"),
        x509.IPAddress(ipaddress.IPv4Address("127.0.0.1")),
    ]
    seen = {"localhost", "127.0.0.1"}
    for host in hosts:
        h = host.strip()
        if not h or h in seen:
            continue
        seen.add(h)
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(h)))
        except ValueError:
            san_entries.append(x509.DNSName(h))

    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=825))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(private_key, hashes.SHA256())
    )

    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_bytes = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    key_path.write_bytes(key_bytes)
    try:
        os.chmod(key_path, 0o600)
        os.chmod(cert_path, 0o644)
    except OSError:
        pass
