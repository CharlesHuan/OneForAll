"""Stage reusable binaries and per-repository OTA metadata without publishing."""
from __future__ import annotations

import argparse
import base64
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps/hub"))
from eva_hub import __version__ as hub_version
from eva_hub.hub_update import validate_hub_release
from eva_hub.git_releases import GitReleases, parse_profile, validate_asset_name, validate_tag
from eva_hub.release_feed import APK_PACKAGE, KIT_NAME, MANIFEST, MAX_APK_BYTES, SIGNATURE, kit_metadata, validate_manifest
from eva_hub.release_kit import MAX_KIT_BYTES, install_kit

# All paths refer to the validated kit. The repository serves each file by basename.
DIRECT_ASSETS = ("client_manifest.json", "EVA-Hub-Connect.exe", "remote/remote_manifest.json",
                 "remote/eva-remote-bundle.zip", "runtime/runtime_manifest.json", "runtime/node-win-x64.zip",
                 "LICENSE.txt", "runtime/Node-LICENSE.txt")


def inspect_apk(apk: Path, sdk: Path) -> dict:
    tools = sdk / 'build-tools' / '36.0.0'
    aapt = tools / ('aapt2.exe' if os.name == 'nt' else 'aapt2')
    size = apk.stat().st_size
    if not 0 < size <= MAX_APK_BYTES:
        raise ValueError('APK exceeds Android client limits.')
    subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/check-clean.py'), '--apk', str(apk.resolve())],
                   cwd=ROOT, check=True)
    subprocess.run(['java', '-jar', tools / 'lib/apksigner.jar', 'verify', apk], check=True, capture_output=True)
    result = subprocess.run([aapt, 'dump', 'badging', apk], check=True, capture_output=True)
    package = re.search(r"^package: name='([^']+)' versionCode='([0-9]+)' versionName='([^']+)'(?:\s|$)",
                        result.stdout.decode('utf-8'), re.MULTILINE)
    if not package or package[1] != APK_PACKAGE or not 1 <= int(package[2]) <= 2147483647:
        raise ValueError('Unexpected app ID or version code.')
    if not package[3].strip() or len(package[3]) > 128 or not package[3].isprintable():
        raise ValueError('Invalid Android version name.')
    with apk.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    return {'packageId': APK_PACKAGE, 'versionCode': int(package[2]),
            'versionName': package[3], 'sizeBytes': size, 'sha256': digest}


def signing_key(file: Path) -> Ed25519PrivateKey:
    if file.resolve().is_relative_to(ROOT) or not 0 < file.stat().st_size <= 8192:
        raise ValueError("Use an external Ed25519 signing key")
    pem = file.read_bytes()
    try:
        key = serialization.load_pem_private_key(pem, password=None)
    except TypeError:
        if not sys.stdin.isatty():
            raise ValueError("Encrypted signing keys need an interactive prompt") from None
        password = getpass.getpass("Signing key passphrase: ").encode()
        key = serialization.load_pem_private_key(pem, password=password)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("Wrong signing key type")
    return key


def encode(data: dict) -> bytes:
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def git_installer(url: str, tag: str, commit: str, config: bytes) -> bytes:
    """Generate a readable Git launcher. Never derive the code origin from an OTA feed."""
    if (not re.fullmatch(r"[a-f0-9]{40}", commit) or not url.isascii()
            or re.search(r"[\s?#\\]", url) or parse_profile(config)["provider"] == "disabled"):
        raise ValueError("Invalid source or channel")
    parts = urlsplit(url)
    if parts.scheme == "ssh" and parts.username == "git" and parts.password is None:
        origin = "https://" + parts.netloc.removeprefix("git@")
    elif parts.scheme in ("http", "https") and parts.username is None:
        origin = f"{parts.scheme}://{parts.netloc}"
    else:
        raise ValueError("Use a credential-free Git URL")
    GitReleases("gitea", parts.path.removeprefix("/").removesuffix(".git"), origin)
    template = (ROOT / "scripts/bootstrap.sh").read_text(encoding="utf-8")
    if template.count("# EVA_SOURCE") != 1 or template.count("# EVA_CHANNEL") != 1:
        raise ValueError("Invalid bootstrap template")
    source = f"repo={shlex.quote(url)}\ntag={shlex.quote(validate_tag(tag))}\ncommit={commit}"
    channel = "export EVA_INSTALL_PROFILE=" + shlex.quote(config.decode("utf-8"))
    return template.replace("# EVA_SOURCE", source).replace("# EVA_CHANNEL", channel).encode("utf-8")


def prepare(client: GitReleases, tag: str, apk: Path, kit: Path, sdk: Path,
            output: Path, key: Ed25519PrivateKey | None = None, *,
            source_url: str | None = None, source_commit: str | None = None,
            hub_commit: str | None = None, hub_notes: str = "") -> None:
    """Stage both clients and optionally a Git launcher for the source repository."""
    if (source_url is None) != (source_commit is None):
        raise ValueError("Specify both source URL and commit")
    if hub_commit is not None and (not key or (source_commit and source_commit != hub_commit)):
        raise ValueError("Hub updates require a signing key and the same verified source revision")
    output = output.resolve()
    if output.is_relative_to(ROOT) or output.exists():
        raise ValueError("Choose a new output directory outside the checkout")
    validate_tag(tag)
    if not validate_asset_name(apk.name).endswith(".apk") or not KIT_NAME.fullmatch(validate_asset_name(kit.name)):
        raise ValueError("Invalid release filename")
    for file, limit in ((apk, MAX_APK_BYTES), (kit, MAX_KIT_BYTES)):
        if not file.is_file() or not 0 < file.stat().st_size <= limit:
            raise ValueError("Invalid release artifact size")
    profile = {"provider": client.provider, "repository": client.repository}
    if client.provider == "gitea":
        profile["server"] = client.origin

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as tmp:
        stage = Path(tmp) / "stage"
        public = stage / "release"
        local = stage / "config"
        public.mkdir(parents=True)
        local.mkdir()
        # Validate the exact bytes being staged, even if a build runs concurrently.
        payload = public / apk.name
        shutil.copyfile(apk, payload)
        android = {"name": apk.name, **inspect_apk(payload, sdk)}

        archive = public / kit.name
        shutil.copyfile(kit, archive)
        with archive.open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        installed = install_kit(archive, Path(tmp) / "validation", digest)
        for name in DIRECT_ASSETS:
            shutil.copyfile(installed / name, public / Path(name).name)
        metadata = {
            "schemaVersion": 1, "provider": client.provider, "repository": client.repository, "tag": tag,
            "windows": {"name": kit.name, "sizeBytes": archive.stat().st_size, "sha256": digest,
                        "files": kit_metadata(installed)},
            "android": android,
        }
        validate_manifest(metadata, client, tag)
        manifest = encode(metadata)
        (public / MANIFEST).write_bytes(manifest)
        if key:
            (public / SIGNATURE).write_bytes(key.sign(manifest))
            if hub_commit is not None:
                hub = dict(schemaVersion=1, provider=client.provider, repository=client.repository,
                           tag=tag, version=hub_version, commit=hub_commit, notes=hub_notes)
                validate_hub_release(hub, client, tag)
                hub_bytes = encode(hub)
                (public / "hub.json").write_bytes(hub_bytes)
                (public / "hub.json.sig").write_bytes(key.sign(hub_bytes))
            raw = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
            profile["publicKey"] = base64.b64encode(raw).decode("ascii")
        else:
            # Pin the exact manifest, including both artifact hashes, sizes and identities.
            profile["releaseTag"] = tag
            profile["manifestSha256"] = hashlib.sha256(manifest).hexdigest()
        config = encode(profile)
        (local / "updates.json").write_bytes(config)
        # Use the same public verification data for existing Hubs and fresh installs.
        # Never publish an operator's configuration or import trust from the feed.
        (public / "updates.json").write_bytes(config)
        if source_url is not None and source_commit is not None:
            launcher = public / "EVA-Install.sh"
            launcher.write_bytes(git_installer(source_url, tag, source_commit, config))
            launcher.chmod(0o755)
        stage.rename(output)


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--provider", choices=("github", "gitea", "gitee"), required=True)
    cli.add_argument("--repository", required=True, help="owner/repository")
    cli.add_argument("--server", default="", help="Gitea origin")
    cli.add_argument("--tag", required=True)
    cli.add_argument("--source-url", help="Source Git URL for the optional Linux launcher")
    cli.add_argument("--source-commit", help="Full commit ID for the matching source tag")
    cli.add_argument("--hub-commit", help="Sign the Hub upgrade for the full source commit at --tag")
    cli.add_argument("--hub-notes", default="", help="Plain text Hub release notes")
    cli.add_argument("--apk", type=Path, required=True)
    cli.add_argument("--kit", type=Path, required=True)
    cli.add_argument("--signing-key", type=Path, help="External Ed25519 PEM. Omit for single-release pinning.")
    sdk = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    cli.add_argument("--sdk", type=Path, default=Path(sdk) if sdk else Path.home() / "AppData/Local/Android/Sdk")
    cli.add_argument("--output", type=Path, required=True)
    args = cli.parse_args()
    try:
        client = GitReleases(args.provider, args.repository, args.server)
        # Run the checked-out release's isolated clients before opening the signing key.
        if args.signing_key:
            subprocess.run([sys.executable, "-B", str(ROOT / "scripts/verify.py"), "--skip-install"],
                           cwd=ROOT, check=True)
        key = signing_key(args.signing_key) if args.signing_key else None
        prepare(client, args.tag, args.apk, args.kit, args.sdk, args.output, key,
                source_url=args.source_url, source_commit=args.source_commit,
                hub_commit=args.hub_commit, hub_notes=args.hub_notes)
    except (OSError, ValueError, TypeError, subprocess.CalledProcessError):
        cli.error("Staging failed. Check source URL and commit, client repository, APK, SDK, kit, signing key and output path.")
    print("Prepared release/ for this channel. No files uploaded.")
    for name in ("EVA-Install.sh", "updates.json"):
        path = args.output / "release" / name
        if path.exists():
            print(name, "SHA-256", hashlib.sha256(path.read_bytes()).hexdigest())
    if not key:
        print("Pinned both clients. A new release requires a trusted profile change.")


if __name__ == "__main__":
    main()
