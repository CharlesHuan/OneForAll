"""Publish the audited GitHub main commit first, then mirror that release and its binaries."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from zipfile import ZipFile, ZIP_DEFLATED

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "scripts"), str(ROOT / "apps/hub")]
from eva_hub.git_releases import GitReleases, validate_tag
from eva_hub.release_kit import read_components
from release_api import ReleaseAPI, ReleaseAPIError

PREPARE = runpy.run_path(str(ROOT / "scripts/prepare-release.py"))
MIRRORS = ("gitea", "gitee")
PROVIDERS = ("github", *MIRRORS)
MAIN = "refs/heads/main"


class Blocked(Exception):
    """Only messages constructed locally, never remote errors or credentials."""


def require(condition, message):
    if not condition:
        raise Blocked(message)


def git(*args, data=None, env=None, optional=False) -> bytes:
    settings = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never", **(env or {})}
    result = subprocess.run(["git", "-c", "credential.interactive=never", "-c", "http.followRedirects=false",
                             "--no-replace-objects", *args], cwd=ROOT, env=settings,
                            input=data, capture_output=True, timeout=300)
    if result.returncode and not (optional and result.returncode == 1):
        raise Blocked("Git " + args[0] + " 失败，请检查仓库、网络和非交互授权。")
    return result.stdout


def text(*args, **kwargs) -> str:
    return git(*args, **kwargs).decode().strip()


def setting(name: str) -> str:
    value = text("config", "--local", "--get", "ofa." + name, optional=True)
    require(value, "缺少本地 Git 设置 ofa." + name)
    return value


def external_file(name: str) -> Path:
    p = Path(setting(name)).expanduser().resolve(strict=True)
    require(p.is_file() and not p.is_relative_to(ROOT), "请配置仓库外的 ofa." + name)
    return p


def signer() -> Ed25519PrivateKey:
    import keyring
    credential = keyring.get_credential(setting("signingCredential"), None)
    require(credential is not None, "缺少本机签名凭据。")
    key = serialization.load_pem_private_key(external_file("signingKey").read_bytes(), credential.password.encode())
    require(isinstance(key, Ed25519PrivateKey), "发布签名密钥类型不匹配。")
    return key


def channels() -> dict[str, GitReleases]:
    source = text("remote", "get-url", "nas")
    url = urlsplit(source)
    server = f"{url.scheme}://{url.netloc}"
    repo = url.path.removeprefix("/").removesuffix(".git")
    GitReleases("gitea", repo, server)
    require(source in (f"{server}/{repo}", f"{server}/{repo}.git") and
            text("remote", "get-url", "--push", "nas") == source, "内网源码地址不一致。")
    public = text("remote", "get-url", "origin")
    require(public.startswith("https://github.com/") and text("remote", "get-url", "--push", "origin") == public,
            "请核对 GitHub 目标。")
    results = {
        "github": GitReleases("github", public.removeprefix("https://github.com/").removesuffix(".git")),
        "gitea": GitReleases("gitea", setting("giteaReleases"), server),
        "gitee": GitReleases("gitee", setting("giteeRepository")),
    }
    require(results["gitea"].repository != repo, "内网发布仓库必须独立于私有源码仓库。")
    return results


def api_for(channel: GitReleases) -> ReleaseAPI:
    # Only ask the configured local credential helper for this exact destination.
    url = channel.origin + "/" + channel.repository + ".git"
    try:
        data = git("credential", "fill", data=f"url={url}\n\n".encode())
    except Blocked:
        raise Blocked(channel.provider + " 缺少 Git 授权。") from None
    fields = dict(line.split("=", 1) for line in data.decode().splitlines() if "=" in line)
    return ReleaseAPI(channel.provider, channel.repository, fields.get("username", ""),
                      fields.get("password", ""), channel.server)


def checked_tree(revision: str) -> str:
    """Apply the existing export list AND audit committed bytes, ignoring local build output."""
    audit = runpy.run_path(str(ROOT / "scripts/check-clean.py"))
    allowed = {p.relative_to(ROOT).as_posix() for p in audit["sources"]()}
    entries = {}
    for line in git("ls-tree", "-rz", revision).split(b"\0"):
        if not line:
            continue
        meta, path = line.split(b"\t", 1)
        name = path.decode()
        if name in allowed:
            mode, kind, oid = meta.split()
            require(mode in (b"100644", b"100755") and kind == b"blob", "禁止发布符号链接或子模块。")
            entries[name] = (mode, oid)
    require(set(entries) == allowed, "导出范围中有未提交文件，请检查源码。")
    # Read in batches to avoid hundreds of process launches on Windows.
    records = bytearray()
    names = list(entries)
    for start in range(0, len(names), 64):
        batch = names[start:start + 64]
        buf = git("cat-file", "--batch", data=b"".join(entries[n][1] + b"\n" for n in batch))
        offset = 0
        for name in batch:
            mode, oid = entries[name]
            end = buf.index(b"\n", offset)
            actual, kind, length = buf[offset:end].split()
            require(actual == oid and kind == b"blob", "Git 文件对象不一致。")
            offset = end + 1
            audit["inspect"](name, buf[offset:offset + int(length)], True)
            offset += int(length) + 1
            records.extend(mode + b" " + oid + b"\t" + name.encode() + b"\0")
    require(not audit["failures"], "源码隐私检查未通过，请运行 scripts/check-clean.py。")
    with TemporaryDirectory() as tmp:
        env = {"GIT_INDEX_FILE": str(Path(tmp) / "index")}
        git("update-index", "-z", "--index-info", data=bytes(records), env=env)
        return text("write-tree", env=env)


def references(url: str, tag: str) -> dict:
    rows = text("ls-remote", "--refs", url, MAIN, "refs/tags/" + validate_tag(tag)).splitlines()
    return {ref: oid for oid, ref in (row.split() for row in rows)}


def check_primary(refs: dict, tag: str, release: str):
    pinned = refs.get("refs/tags/" + tag)
    require(pinned in (None, release), "GitHub 已有不同的同名标签。")
    require(refs.get(MAIN) == release or pinned == release, "请先将待发布的 main 推送到 GitHub。")


def nas_revision(url: str, tip: str, release: str) -> str:
    """Merge only into the private branch. The OTA source tag always uses GitHub's commit."""
    git("fetch", "--quiet", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", url, MAIN)
    base = text("merge-base", tip, release)
    if tip == base:
        return release

    def extras(parent, revision):
        changed = git("diff", "--no-renames", "--name-only", "--diff-filter=ADMT", "-z", parent, revision)
        require(all(path.startswith(b"docs/") for path in changed.split(b"\0") if path) and
                not git("diff", "--no-renames", "--name-only", "--diff-filter=DMT", parent, revision),
                "内网主分支存在独立代码改动，请先人工核对。")
        return git("diff", "--no-renames", "--raw", "--no-abbrev", "-z", parent, revision)

    private = extras(base, tip)
    if base == release:
        return tip
    tree = text("merge-tree", "--write-tree", tip, release)
    require(extras(release, tree) == private, "内网文档与正式版冲突，未覆盖原文件。")
    return text("commit-tree", tree, "-p", tip, "-p", release, "-m", "Sync GitHub release " + release)


def push_source(provider: str, url: str, tag: str, release: str):
    tagref = "refs/tags/" + tag
    before = references(url, tag)
    require(before.get(tagref, release) == release, provider + " 上存在不同的同名标签，禁止覆盖。")
    refs = [f"{release}:{tagref}"]
    if provider == "github":
        check_primary(before, tag, release)
    else:
        tip = before.get(MAIN)
        target = nas_revision(url, tip, release) if provider == "gitea" and tip else release
        refs.insert(0, f"{target}:{MAIN}")
    git("push", "--atomic", "--no-follow-tags", "--recurse-submodules=no", url, *refs)
    after = references(url, tag)
    require(after.get(tagref) == release and (provider == "github" or after.get(MAIN) == target),
            provider + " 源码回读不符，已停止。")


def build_clients(work: Path, tag: str) -> tuple[Path, Path]:
    app = json.loads((ROOT / "apps/android/app.json").read_bytes())["expo"]
    require("v" + app["version"] == tag, "发布标签须匹配 Android 版本。")
    runtime = subprocess.check_output(["node", "-p", "process.versions.node"], text=True).strip()
    require(runtime == setting("nodeVersion"), "请核对运行时及其 LICENSE 的版本。")
    license_file = external_file("nodeLicense")
    identity = Path(os.environ.get("EVA_ANDROID_SIGNING_DIR") or
                    (Path(os.environ["LOCALAPPDATA"]) / "EVA Remote/signing"))
    require((identity / "local-test-signing.dpapi").is_file(), "缺少原 Android 发布身份，拒绝生成新身份。")
    subprocess.run(["pwsh", "-NoProfile", "-File", "scripts/build.ps1", "-SkipInstall"], cwd=ROOT, check=True)
    folder = work / "windows"
    subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                    "tools/build_windows.ps1", "-OutputDirectory", folder, "-IncludeNode",
                    "-NodeLicense", license_file], cwd=ROOT, check=True)
    parts = read_components(folder)
    kit = work / f"EVA-Windows-client-kit-{parts['client']}-host-{parts['remote']}-x64.zip"
    with ZipFile(kit, "x", compression=ZIP_DEFLATED) as out:
        for name in PREPARE["DIRECT_ASSETS"]:
            out.write(folder / name, name)
    apk = ROOT / "output" / f"EVA-{app['version']}-arm64-v8a.apk"
    return shutil.copyfile(apk, work / apk.name), kit


def clients(head: str, tag: str, work: Path):
    """Persist only final binaries plus a local fingerprint so a network retry never rebuilds them."""
    dest = work / "binaries"
    if not dest.exists():
        with TemporaryDirectory(dir=work) as tmp:
            stage = Path(tmp)
            apk, kit = build_clients(stage, tag)
            saved = stage / "binaries"
            saved.mkdir()
            for f in (apk, kit):
                f.rename(saved / f.name)
            hashes = {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in saved.iterdir()}
            (saved / "build.json").write_text(json.dumps({"revision": head, "files": hashes}), encoding="utf8")
            saved.rename(dest)
    record = json.loads((dest / "build.json").read_bytes())
    apk, = dest.glob("*.apk")
    kit, = dest.glob("*.zip")
    require(record == {"revision": head, "files": {f.name: hashlib.sha256(f.read_bytes()).hexdigest()
                                                  for f in (apk, kit)}}, "缓存安装包与本次提交不匹配。")
    return apk, kit


def preflight(feeds):
    apis = {}
    for name, channel in feeds.items():
        try:
            api = api_for(channel)
            api.preflight()
            apis[name] = api
            print(name, "发布仓库及写入授权已验证。")
        except (Blocked, ReleaseAPIError) as exc:
            print(str(exc))
    require(len(apis) == len(feeds), "发布渠道尚未就绪。没有推送源码或上传附件。")
    return apis


def release_plan(work: Path, tag: str, notes: str | None, **inputs) -> str:
    """Bind retries to the same release metadata and destinations."""
    path = work / "publish.json"
    saved = json.loads(path.read_bytes()) if path.exists() else {}
    notes = notes or saved.get("notes") or ("OneForAll " + tag)
    require(isinstance(notes, str) and len(notes) <= 2000, "发布说明无效或过长。")
    audit = runpy.run_path(str(ROOT / "scripts/check-clean.py"))
    audit["inspect"]("notes.txt", notes.encode(), False)
    require(not audit["failures"], "请移除发布说明中的私人信息。")
    plan = dict(inputs, tag=tag, notes=notes)
    if path.exists():
        require(plan == saved, "与首次发布的说明、渠道或提交不符。请沿用原参数重试。")
    else:
        with path.open("x", encoding="utf8") as output:
            json.dump(plan, output, ensure_ascii=False)
    return notes


def download_target(work: Path, refs: dict, tag: str) -> str:
    """Pin the separate Gitea downloads repository only when that mirror is reached."""
    path = work / "gitea-target"
    target = path.read_text(encoding="ascii") if path.exists() else refs.get(MAIN)
    require(target and refs.get("refs/tags/" + tag, target) == target,
            "内网安装包仓库缺少 main 或同名标签已指向另一个提交。")
    if not path.exists():
        with path.open("x", encoding="ascii") as output:
            output.write(target)
    return target


def distribute(feeds, sources, release, tag, notes, work, prepare, primary):
    def publish(name, api):
        assets = prepare(name)
        api.validate_assets(assets)
        revision = release
        if name == "gitea":
            downloads = feeds[name].origin + "/" + feeds[name].repository + ".git"
            revision = download_target(work, references(downloads, tag), tag)
        push_source(name, sources[name], tag, release)
        print(name, "暂存并核对安装包及签名。", flush=True)
        api.stage(tag, revision, notes, assets)
        api.publish(tag)
        print(name, "正式版已发布并回读。", flush=True)

    # publish() includes an anonymous read-back. No mirror request before it succeeds.
    publish("github", primary)
    failed = []
    for name in MIRRORS:
        try:
            api = api_for(feeds[name])
            api.preflight()
            publish(name, api)
        except Exception as exc:
            failed.append(name)
            reason = str(exc) if isinstance(exc, (Blocked, ReleaseAPIError)) else type(exc).__name__
            print(name, "同步未完成。", reason, flush=True)
    require(not failed, "GitHub 已发布。请用同一版本重试未完成的渠道 " + ", ".join(failed))


def run(tag: str | None, notes: str | None) -> None:
    feeds = channels()
    key = signer()
    pub = base64.b64encode(key.public_key().public_bytes_raw()).decode("ascii")
    profiles = json.loads((ROOT / "deploy/release-channels.json").read_bytes())
    for name in ("github", "gitee"):
        require({"provider": name, "repository": feeds[name].repository, "publicKey": pub} in profiles,
                name + " 安装器中的仓库或签名公钥不匹配。")
    print("已核对发布仓库和签名身份。")
    if tag is None:
        preflight(feeds)
        print("预检完成，未发布。")
        return
    validate_tag(tag)
    require(tag == "v" + json.loads((ROOT / "apps/android/app.json").read_bytes())["expo"]["version"],
            "标签须匹配待发布版本。")
    require(text("symbolic-ref", "HEAD") == MAIN and not git("status", "--porcelain"),
            "请在干净的 GitHub main 分支上发布。")
    sources = {name: channel.origin + "/" + channel.repository + ".git" for name, channel in feeds.items()}
    downloads = sources["gitea"]
    sources["gitea"] = text("remote", "get-url", "nas")
    head = text("rev-parse", "HEAD")
    check_primary(references(sources["github"], tag), tag, head)
    tree = checked_tree(head)
    require(tree == text("rev-parse", head + "^{tree}"), "GitHub 提交包含公开清单以外的文件。")
    primary = preflight({"github": feeds["github"]})["github"]
    work = (Path(setting("storage")).expanduser() / "published" / tag).resolve()
    require(not work.is_relative_to(ROOT), "发布产物必须放在仓库外。")
    work.mkdir(parents=True, exist_ok=True)
    notes = release_plan(work, tag, notes, revision=head, sources=sources, downloads=downloads, publicKey=pub)
    print("核验源码与测试，正式版提交", head, flush=True)
    # Nested pnpm scripts need Corepack's shim; the standalone host still uses native npm.
    corepack = shutil.which("corepack")
    if corepack:
        tools = Path(corepack).parent
        shims = tools / "node_modules/corepack/shims"
        if shims.is_dir():
            os.environ["PATH"] = os.pathsep.join([str(tools), str(shims), os.environ["PATH"]])
    subprocess.run([sys.executable, "-B", "scripts/verify.py", "--skip-install", "--offline"], cwd=ROOT, check=True)
    apk, kit = clients(head, tag, work)
    sdk = Path(os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
               or Path.home() / "AppData/Local/Android/Sdk")
    with TemporaryDirectory(dir=work) as tmp:
        packages = Path(tmp)
        def prepare(name):
            PREPARE["prepare"](feeds[name], tag, apk, kit, sdk, packages / name, key,
                               source_url=sources[name], source_commit=head, hub_commit=head, hub_notes=notes)
            return packages / name / "release"

        require(text("rev-parse", "HEAD") == head and not git("status", "--porcelain") and
                checked_tree(head) == tree, "构建期间源码变化，停止发布。")
        distribute(feeds, sources, head, tag, notes, work, prepare, primary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="默认只读预检。显式指定 --publish 时构建并同步三个正式渠道。")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="检查凭据和发布目标，不上传")
    mode.add_argument("--init-gitee", action="store_true", help="首次创建已配置的 Gitee 个人公开空仓，保留已有仓库")
    mode.add_argument("--publish", metavar="TAG", help="先发布 GitHub 正式版，回读成功后同步镜像")
    parser.add_argument("--notes", default="", help="供三个正式渠道使用的公开说明")
    args = parser.parse_args()
    try:
        if args.init_gitee:
            api_for(channels()["gitee"]).initialize_gitee()
            print("Gitee 仓库已就绪，没有推送源码或上传附件。")
        else:
            run(args.publish, args.notes)
    except (Blocked, ReleaseAPIError) as exc:
        raise SystemExit(str(exc)) from None
    except Exception as exc:
        raise SystemExit(f"发布流程已停止（{type(exc).__name__}）。请核对本机构建、依赖及渠道设置。") from None
