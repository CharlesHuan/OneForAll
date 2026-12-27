"""Audit the export set and all uncompressed APK members without printing matches."""
import argparse
import io
import json
import os
import re
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED, ZipInfo

ROOT = Path(__file__).resolve().parent.parent
# Export only implementation, tests and operational instructions. Never walk a
# host profile, a deployment volume, an Android prebuild, or an old release.
INCLUDE = ['apps/android', 'apps/host/src', 'apps/host/test', 'apps/relay/relay',
           'apps/relay/tests', 'apps/hub/eva_hub', 'apps/hub/tests', 'tools', 'packages', 'scripts', 'patches', 'licenses', 'tests']
TOP = ['.gitignore', '.npmrc', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
       'tsconfig.base.json', 'vitest.config.mjs', 'LICENSE', 'README.md', 'README.en.md', 'docs/DEPLOY.md',
       'docs/oneforall.png', 'docs/chats.png', 'docs/hub.png', 'docs/windows.png', 'docs/android.png',
       'apps/host/.gitignore', 'apps/host/build.mjs', 'apps/host/tsconfig.json',
       'apps/host/LICENSE-remote', 'apps/host/README.md', 'apps/host/package.json',
       'apps/host/package-lock.json', 'apps/relay/Dockerfile', 'apps/relay/.dockerignore',
       'apps/hub/Dockerfile', 'apps/hub/Dockerfile.dockerignore', 'apps/hub/run.py',
       'apps/hub/requirements.txt', 'deploy/hub.env.example', 'deploy/routes.example.json',
       'deploy/compose.yaml', 'deploy/Caddyfile', 'deploy/compose.node-tls.yaml', 'deploy/Caddyfile.node-tls',
       'deploy/compose.node-updater.yaml', 'deploy/compose.node-local.yaml', 'deploy/Caddyfile.node-local',
       'deploy/.env.example', 'deploy/release-channels.json']
IGNORE = {'node_modules', 'dist', 'generated', 'build', '.expo', '.cxx', '.gradle', '__pycache__'}
FORBIDDEN = {'.keystore', '.p12', '.jks', '.pem', '.cer', '.der', '.crt', '.key', '.planet', '.moon',
             '.dpapi', '.aab', '.apk', '.idsig', '.env', '.kdbx', '.rar', '.zip', '.vault', '.map', '.log', '.sqlite', '.db', '.sqlite3', '.pfx', '.pyc', '.tar', '.tgz'}
paths = [ROOT, Path.home(), Path.cwd()]
markers = {item.encode(encoding).lower() for path in paths for item in
           (str(path),path.as_posix(),str(path).replace('\\','\\\\'))
           if len(item)>6 for encoding in ['utf-8','utf-16le']}
rules = {
    'private IPv4 prefix': re.compile(rb'(?<![0-9])192[.]168[.]\d{1,3}[.]\d{1,3}(?![0-9])'),
    'bound application': re.compile(rb'dshremote[.]home|[-]home[.][0-9]{1,3}\b|family[-_.](?:planet|office|update|server)|dshremote[:][/][/]'),
    'embedded secret': re.compile(rb'-----begin (?:[a-z0-9]+ )?private key-----|(?:ghp_|github_pat_)[a-z0-9_]{30,}|https?://[a-z0-9._%+~-]{1,55}:[^/@\x00-\x20\x7f-\xff]{1,100}@(?!server/|(?:remote[.])?example[.]invalid)'),
    'local deployment path': re.compile(rb'/(?:vol\d+|volume\d+)/[0-9]+/|[a-z]:[\\/]+users[\\/]+[0-9]{4,}[\\/]'),
    'private SCM': re.compile(rb'git@[^/\s]+:|(?:https?://|ssh://)(?:gitea[.]|git[.]|(?:10|172|192)[.]\d+[.][^\s]+[.]git\b)'),
}
failures = []
def inspect(name, data, source):
    p = Path(name)
    if (p.suffix.lower() in FORBIDDEN or p.name.lower() in ('planet','identity.secret','identity.public','local.properties')
        or (p.name.startswith('.env') and name != 'deploy/.env.example') or set(p.parts).intersection(('.local','.git','.private','secrets'))
        or (source and p.suffix.lower() in {'.so','.dex','.jar','.aar','.class','.exe','.dll','.bin'})):
        failures.append((name,'unexpected file type'))
    if source and (p.name.lower() in ('device.json','remote-config.json','endpoints.json','admin_auth.json',
                                       'routes.json','cli-device.json','hub.env','authorized_keys','trusted-peers.json')
                   or p.name.lower().endswith(('.sqlite-wal','.sqlite-shm','.db-wal','.db-shm','.sqlite3-wal','.sqlite3-shm'))
                   or data.startswith(b'SQLite format 3\x00')):
        failures.append((name,'runtime configuration or database'))
    lower = data.lower()
    if any(s in lower for s in markers):
        failures.append((name,'local path'))
    # ASCII, including DEX strings and Hermes string tables, and Android UTF-16 resources.
    for value in (lower, lower.replace(b'\0',b'') if b'\0' in lower else b''):
        for rule, expr in rules.items():
            if expr.search(value):
                failures.append((name,rule))

def check_source(path):
    if path.is_symlink() or not path.resolve().is_relative_to(ROOT):
        raise ValueError('Unexpected path in source selection')
    if getattr(path.lstat(), 'st_file_attributes', 0) & 0x400:
        raise ValueError('Unexpected reparse point in source selection')


def sources():
    for name in TOP:
        path = ROOT / name
        if path.is_file():
            check_source(path)
            yield path
    for base in INCLUDE:
        check_source(ROOT / base)
        for path, dirs, names in os.walk(ROOT / base):
            dirs[:] = sorted(d for d in dirs if d not in IGNORE and not d.startswith(".tmp-") and
                             Path(path, d) != ROOT / 'apps/android/android')
            for d in dirs:
                check_source(Path(path, d))
            for name in sorted(names):
                p = Path(path, name)
                check_source(p)
                yield p


def verify_apk(filename, abi):
    with ZipFile(filename) as apk:
        names = set(apk.namelist())
        if len(names) != len(apk.namelist()):raise ValueError('duplicate APK entry')
        abis = {p.split('/')[1] for p in names if p.startswith('lib/')}
        required = {'assets/index.android.bundle', 'assets/licenses/DSH-Remote-MIT.txt', 'assets/licenses/Happier.txt',
                    'assets/licenses/Pixelarticons.txt',
                    'assets/licenses/libzt.txt', 'assets/licenses/ZeroTierOne.txt',
                    f'lib/{abi}/libeva_zt.so', f'lib/{abi}/libappmodules.so', 'AndroidManifest.xml'}
        if abis != {abi} or not required <= names:raise ValueError('wrong ABI or missing runtime/license')
        for asset, source in [('DSH-Remote-MIT.txt', 'LICENSE'), ('Happier.txt', 'licenses/Happier.txt'),
                              ('Pixelarticons.txt', 'licenses/Pixelarticons.txt')]:
            if apk.read('assets/licenses/' + asset).splitlines() != (ROOT / source).read_bytes().splitlines():
                raise ValueError('Bundled license differs from source: ' + asset)
        for name in sorted(names):
            data = apk.read(name)
            if name.startswith('lib/') and name.endswith('.so'):
                if data[:5] != b'\x7fELF\x02' or int.from_bytes(data[18:20],'little') != {'arm64-v8a':183,'x86_64':62}[abi]:
                    failures.append((name,'native architecture'))
            inspect(name,data,False)
        print(f'APK {abi}: {len(names)} entries, {len([n for n in names if n.endswith(".so")])} native libraries, {len([n for n in names if n.startswith("assets/licenses/")])} notices')

def installer(destination: Path, files: list[Path]) -> None:
    """Bundle just the deployable server sources and the shared installer, never operator files."""
    if destination.suffix != ".pyz" or destination.is_symlink() or destination.exists():
        raise ValueError("Choose an unused .pyz path")
    if destination.resolve().is_relative_to(ROOT) and destination.resolve().parent != ROOT / "output":
        raise ValueError("Put the installer in output/ or outside the source checkout")
    selected = {"LICENSE", "package.json", "scripts/deploy.py", "scripts/install.py",
                "deploy/hub.env.example", "deploy/compose.yaml", "deploy/Caddyfile",
                "apps/hub/Dockerfile", "apps/hub/Dockerfile.dockerignore",
                "apps/hub/requirements.txt", "apps/hub/run.py"}
    payloads = {}
    for path in files:
        name = path.relative_to(ROOT).as_posix()
        if name in selected or name.startswith(("apps/hub/eva_hub/", "apps/relay/relay/")):
            payloads[name] = path.read_bytes()
            inspect(name, payloads[name], True)
    if failures or not selected.issubset(payloads):
        raise ValueError("Incomplete or unexpected Linux installation payload")
    payloads["__main__.py"] = b"""import runpy, sys, tempfile, zipfile
from pathlib import Path
if sys.version_info < (3, 10):
    raise SystemExit('Python 3.10+ required')
sys.dont_write_bytecode = True
with tempfile.TemporaryDirectory(prefix='eva-install-') as folder:
    with zipfile.ZipFile(sys.argv[0]) as package:
        package.extractall(folder)
    wizard = runpy.run_path(str(Path(folder) / 'scripts/install.py'))
    wizard['main']()
"""
    with io.BytesIO() as stream:
        stream.write(b"#!/usr/bin/env python3\n")
        with ZipFile(stream, "w", compression=ZIP_DEFLATED) as archive:
            for name, data in sorted(payloads.items()):
                entry = ZipInfo(name, (2026, 1, 1, 0, 0, 0))
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, data, compress_type=ZIP_DEFLATED)
        package = stream.getvalue()
    with ZipFile(io.BytesIO(package)) as archive:
        if set(archive.namelist()) != set(payloads) or archive.testzip():
            raise ValueError("Damaged Linux installer")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("xb") as stream:
        stream.write(package)
    if destination.read_bytes() != package:
        raise ValueError("Damaged installer output")
    destination.chmod(0o755)
    print("Verified standalone Linux installer")


def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--apk', type=Path)
    ap.add_argument('--abi', default='arm64-v8a', choices=['arm64-v8a','x86_64'])
    ap.add_argument('--export', type=Path)
    ap.add_argument('--installer', type=Path, help='Create an optional offline server archive (.pyz only)')
    args=ap.parse_args()
    files=list(sources())
    if any(ROOT / name not in files for name in [*TOP, 'licenses/Happier.txt', 'apps/android/plugins/package.json']):
        raise ValueError("Required deployment files are missing")
    for f in files:inspect(f.relative_to(ROOT).as_posix(),f.read_bytes(),True)
    print(f'Source selection: {len(files)} files')
    versions = [re.findall(r'^__version__ = "([0-9]+[.][0-9]+[.][0-9]+)"$', (ROOT / name).read_text("utf8"), re.M)
                for name in ("apps/hub/eva_hub/__init__.py", "apps/relay/relay/__init__.py")]
    if len(versions[0]) != 1 or versions[0] != versions[1]:
        raise ValueError("Hub and relay must match the version in the shared signed release")
    config=json.loads((ROOT/'apps/android/app.json').read_text(encoding='utf-8'))['expo']
    if config['android']['package']!='app.eva.remote.clean' or config['scheme']!='evaclean' or config['android']['allowBackup']:
        raise ValueError('unexpected Android identity or backup enabled')
    if args.apk:verify_apk(args.apk,args.abi)
    if failures:
        for f,rule in sorted(set(failures)): print(f'{rule}: {f}')
        raise SystemExit(1)
    print('PASS')
    if args.installer:
        installer(args.installer, files)
    if args.export:
        required = TOP + ['apps/android/app.json', 'apps/host/src/main.ts', 'apps/relay/relay/__main__.py',
                          'apps/hub/eva_hub/server.py', 'apps/hub/eva_hub/web/index.html',
                          'tools/windows_client/TrayApp.cs', 'tools/windows_service/Program.cs',
                          'tools/build_windows.ps1', 'tools/eva_sync_chats.py', 'tools/eva_enroll.py',
                          'scripts/deploy.py', 'scripts/install.py', 'scripts/install.sh',
                          'scripts/prepare-release.py', 'scripts/bootstrap.sh', 'tests/test_full_install.py',
                          'tests/test_remote_e2e.py', 'tests/mobile.test.ts', 'tests/test_node_e2e.py',
                          'apps/hub/eva_hub/relay_nodes.py', 'apps/relay/relay/node.py',
                          'tests/test_backend_e2e.py', 'tests/backend.test.ts', 'tests/backend-fixture.mjs']
        missing = [name for name in required if ROOT / name not in files]
        if missing:
            raise ValueError('Missing files in export: ' + ', '.join(missing))
        if args.export.resolve().is_relative_to(ROOT) or args.export.exists():
            raise ValueError('Choose an unused .zip path outside the source tree')
        args.export.parent.mkdir(exist_ok=True, parents=True)
        if args.export.suffix.lower() != '.zip' or args.export.is_symlink():
            raise ValueError('Export must be a regular .zip file')
        payloads = [(f.relative_to(ROOT).as_posix(), f.read_bytes()) for f in files]
        for name, data in payloads:
            inspect(name, data, True)
        if failures:
            raise ValueError('Source changed during export. Run the audit again.')
        with ZipFile(args.export,'x',compression=ZIP_DEFLATED, compresslevel=7) as archive:
            for name, data in payloads:
                entry=ZipInfo(name, (2026,1,1,0,0,0))
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry,data,compress_type=ZIP_DEFLATED)
        with ZipFile(args.export) as archive:
            if len(archive.namelist()) != len(files) or archive.testzip():raise ValueError('source archive corrupted')
        print('Verified source ZIP')

if __name__ == '__main__':main()
