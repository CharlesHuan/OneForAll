"""Build once from a private main branch. Only a curated release commit goes to public hosts."""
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
PROVIDERS = ("gitea", "github", "gitee")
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
    source = text("remote", "get-url", "origin")
    url = urlsplit(source)
    server = f"{url.scheme}://{url.netloc}"
    repo = url.path.removeprefix("/").removesuffix(".git")
    GitReleases("gitea", repo, server)
    require(source in (f"{server}/{repo}", f"{server}/{repo}.git") and
            text("remote", "get-url", "--push", "origin") == source, "内网源码地址不一致。")
    public = text("remote", "get-url", "github")
    require(public.startswith("https://github.com/") and text("remote", "get-url", "--push", "github") == public,
            "请核对 GitHub 目标。")
    results = {
        "gitea": GitReleases("gitea", setting("giteaReleases"), server),
        "github": GitReleases("github", public.removeprefix("https://github.com/").removesuffix(".git")),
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


def snapshot(tree: str, parent: str, tag: str, timestamp: str) -> str:
    """Only an already public commit may parent a release, never the private development tip."""
    author = {}
    for role in ("AUTHOR", "COMMITTER"):
        author.update({f"GIT_{role}_NAME": "OneForAll Release", f"GIT_{role}_EMAIL": "release@example.invalid",
                       f"GIT_{role}_DATE": timestamp + " +0000"})
    return text("commit-tree", tree, "-p", parent, "-m", "OneForAll " + validate_tag(tag), env=author)


def references(url: str, tag: str) -> dict:
    rows = text("ls-remote", "--refs", url, MAIN, "refs/tags/" + validate_tag(tag)).splitlines()
    return {ref: oid for oid, ref in (row.split() for row in rows)}


def release_revision(tree, gh_main, tag, timestamp, targets):
    tagref = "refs/tags/" + tag
    # A retry may find GitHub already promoted. Recompute and compare the entire commit.
    if targets["github"].get(tagref) == gh_main:
        parent = text("rev-parse", "--verify", gh_main + "^")
    else:
        parent = gh_main
    release = snapshot(tree, parent, tag, timestamp)
    for provider, refs in targets.items():
        require(refs.get(tagref, release) == release, provider + " 上存在不同的同名标签，禁止覆盖。")
        if provider != "gitea":
            require(refs.get(MAIN) in (None, parent, release), provider + " 公开分支已分叉，停止发布。")
    return release


def push_sources(sources: dict, tag: str, release: str):
    # Explicit refspecs. No --mirror, no follow-tags and no force pushes.
    tagref = "refs/tags/" + tag
    for provider, url in sources.items():
        refs = [f"{release}:{tagref}"]
        if provider != "gitea":
            refs.insert(0, f"{release}:{MAIN}")
        git("push", "--atomic", "--no-follow-tags", "--recurse-submodules=no", url, *refs)
        actual = references(url, tag)
        require(actual.get(tagref) == release and (provider == "gitea" or actual.get(MAIN) == release),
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
    require(len(apis) == len(PROVIDERS), "发布渠道尚未就绪。没有推送源码或上传附件。")
    return apis


def release_plan(work: Path, tag: str, refs: dict, notes: str | None, **inputs) -> tuple[str, str]:
    """Bind retries to the same metadata, even if the separate downloads branch advances."""
    path = work / "publish.json"
    saved = json.loads(path.read_bytes()) if path.exists() else {}
    target = saved.get("target", refs.get(MAIN))
    require(target and refs.get("refs/tags/" + tag, target) == target,
            "内网安装包仓库缺少 main 或同名标签已指向另一个提交。")
    notes = notes or saved.get("notes") or ("OneForAll " + tag)
    require(isinstance(notes, str) and len(notes) <= 2000, "发布说明无效或过长。")
    audit = runpy.run_path(str(ROOT / "scripts/check-clean.py"))
    audit["inspect"]("notes.txt", notes.encode(), False)
    require(not audit["failures"], "请移除发布说明中的私人信息。")
    plan = dict(inputs, target=target, tag=tag, notes=notes)
    if path.exists():
        require(plan == saved, "与首次发布的说明、渠道或提交不符。请沿用原参数重试。")
    else:
        with path.open("x", encoding="utf8") as output:
            json.dump(plan, output, ensure_ascii=False)
    return target, notes


def distribute(apis, sources, release, tag, notes, gitea_target, packages):
    for name in PROVIDERS:
        apis[name].validate_assets(packages / name / "release")
    push_sources(sources, tag, release)
    for name in PROVIDERS:
        revision = gitea_target if name == "gitea" else release
        print(name, "暂存并核对安装包及签名。", flush=True)
        apis[name].stage(tag, revision, notes, packages / name / "release")
    # No provider is promoted until every provider has verified all assets.
    for name in PROVIDERS:
        apis[name].publish(tag)
        print(name, "正式版已发布并回读。", flush=True)


def run(tag: str | None, notes: str | None) -> None:
    feeds = channels()
    key = signer()
    pub = base64.b64encode(key.public_key().public_bytes_raw()).decode("ascii")
    profiles = json.loads((ROOT / "deploy/release-channels.json").read_bytes())
    for name in ("github", "gitee"):
        require({"provider": name, "repository": feeds[name].repository, "publicKey": pub} in profiles,
                name + " 安装器中的仓库或签名公钥不匹配。")
    print("已核对发布仓库和签名身份。")
    apis = preflight(feeds)
    if tag is None:
        print("预检完成，未发布。")
        return
    validate_tag(tag)
    require(tag == "v" + json.loads((ROOT / "apps/android/app.json").read_bytes())["expo"]["version"],
            "标签须匹配待发布版本。")
    require(text("symbolic-ref", "HEAD") == MAIN and not git("status", "--porcelain"),
            "请先把 main 的开发改动提交到内网主仓库。")
    sources = {name: channel.origin + "/" + channel.repository + ".git" for name, channel in feeds.items()}
    downloads = sources["gitea"]
    download_refs = references(downloads, tag)
    sources["gitea"] = text("remote", "get-url", "origin")
    refs = {name: references(url, tag) for name, url in sources.items()}
    head = text("rev-parse", "HEAD")
    require(refs["gitea"].get(MAIN) == head, "请先将 main 同步到内网 Gitea。")
    public_head = refs["github"].get(MAIN)
    require(public_head, "找不到 GitHub 公开主分支。")
    git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", sources["github"], MAIN)
    require(text("rev-parse", "FETCH_HEAD") == public_head, "公开分支发生变化，请重新检查。")
    tree = checked_tree(head)
    release = release_revision(tree, public_head, tag, text("show", "-s", "--format=%ct", head), refs)
    work = (Path(setting("storage")).expanduser() / "published" / tag).resolve()
    require(not work.is_relative_to(ROOT), "发布产物必须放在仓库外。")
    work.mkdir(parents=True, exist_ok=True)
    gitea_target, notes = release_plan(work, tag, download_refs, notes, revision=head, release=release,
                                       sources=sources, downloads=downloads, publicKey=pub)
    print("核验源码与测试，正式版提交", release, flush=True)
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
        for name, feed in feeds.items():
            PREPARE["prepare"](feed, tag, apk, kit, sdk, packages / name, key,
                               source_url=sources[name], source_commit=release, hub_commit=release, hub_notes=notes)
        require(text("rev-parse", "HEAD") == head and not git("status", "--porcelain") and
                checked_tree(head) == tree, "构建期间源码变化，停止发布。")
        distribute(apis, sources, release, tag, notes, gitea_target, packages)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="默认只读预检。显式指定 --publish 时构建并同步三个正式渠道。")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="检查凭据和发布目标，不上传")
    mode.add_argument("--init-gitee", action="store_true", help="首次创建已配置的 Gitee 个人公开空仓，保留已有仓库")
    mode.add_argument("--publish", metavar="TAG", help="创建公开源码快照和正式发布")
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
