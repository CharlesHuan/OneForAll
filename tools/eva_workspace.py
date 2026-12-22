"""Opt-in local Git handoff. No MCP, Hub, network or background worker."""
from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile

LIMIT = 256 * 1024 * 1024
MAX_TREE = 512 * 1024 * 1024
MAX_FILES = 50000
RISKY = re.compile(rb"(?i)(?:^|/)(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|"
                   rb"credentials(?:\.json)?|.*\.(?:pem|key|pfx|p12|jks|keystore))$")


def git(root: Path, *args: str, check_only: bool = False) -> bytes:
    # Match the Host's read-only Git rules. Never accept repository config
    # from the invoking shell or enable lazy fetch, hooks or external drivers.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
               GIT_CEILING_DIRECTORIES=str(root.resolve().parent),
               GIT_OPTIONAL_LOCKS="0", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
               GIT_NO_REPLACE_OBJECTS="1", GIT_ATTR_NOSYSTEM="1", LC_ALL="C")
    exe = shutil.which("git.exe" if os.name == "nt" else "git")
    if not exe or not os.path.isabs(exe) or Path(exe).resolve().is_relative_to(root):
        raise ValueError("需要安装受信任的 Git。")
    result = subprocess.run(
        [exe, "--no-pager", "-c", "core.hooksPath=" + os.devnull, "-c", "core.fsmonitor=false",
         "-c", "core.symlinks=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
         "-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true", *args],
        env=env, cwd=root, timeout=180, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if result.returncode == 1 and check_only:
        return b""
    if result.returncode:
        raise ValueError("Git 操作失败。请核对仓库、Git 版本、文件权限及归档完整性。")
    return result.stdout


def regular(path: Path, *, directory: bool = False) -> None:
    info = path.lstat()
    if (path.is_symlink() or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode)):
        raise ValueError("只接受真实目录和普通文件，不支持链接或重解析点。")


def windows_acl(path: Path, *, create: bool = False) -> None:
    """Use Windows' built-in ACL APIs, without shell interpolation or changing existing ACLs."""
    script = """
    $ErrorActionPreference = 'Stop'
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $path = $env:OFA_PRIVATE_PATH
    if ($env:OFA_CREATE_DIR -eq '1') {
        if (Test-Path -LiteralPath $path) { exit 1 }
        $policy = New-Object Security.AccessControl.DirectorySecurity
        $policy.SetAccessRuleProtection($true, $false)
        $policy.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        [void][IO.Directory]::CreateDirectory($path, $policy)
    }
    $acl = [IO.Directory]::GetAccessControl($path)
    $trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { exit 1 }
    $own = $false
    foreach ($entry in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($entry.AccessControlType -ne 'Allow') { continue }
        if ($entry.IdentityReference.Value -notin $trusted) { exit 1 }
        if ($entry.IdentityReference.Value -eq $user.Value -and
            ($entry.InheritanceFlags -band 3) -eq 3 -and $entry.PropagationFlags -eq 0) { $own = $true }
    }
    if (-not $own) { exit 1 }
    """
    exe = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    result = subprocess.run([str(exe), "-NoProfile", "-NonInteractive", "-Command", script],
                            env={**os.environ, "OFA_PRIVATE_PATH": str(path), "OFA_CREATE_DIR": str(int(create))},
                            timeout=20, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if result.returncode:
        raise ValueError("无法确认目录 ACL 仅限当前用户、管理员和系统。可用 init-private 创建新目录。")


def create_private(path: Path) -> None:
    if not path.is_absolute() or ".." in path.parts or path.exists() or path.is_symlink():
        raise ValueError("请指定尚未使用的新目录绝对路径。")
    for part in (path.parent, *path.parent.parents):
        regular(part, directory=True)
    if os.name == "nt":
        windows_acl(path, create=True)
    else:
        path.mkdir(mode=0o700)


def protected(path: Path) -> Path:
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("请使用受保护目录的绝对路径。")
    for part in (path.parent, *path.parent.parents):
        regular(part, directory=True)
    info = path.parent.stat()
    if os.name == "nt":
        windows_acl(path.parent)
    elif info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("请使用仅当前用户可访问的专用目录（权限 0700）。")
    return path


def inspect_commit(root: Path, commit: str) -> None:
    # Bound the checked-out content separately from the compressed pack size.
    entries = git(root, "ls-tree", "-r", "-l", "-z", commit).split(b"\0")
    if len(entries) - 1 > MAX_FILES:
        raise ValueError("提交中文件数超过 50000。")
    total = 0
    for line in entries[:-1]:
        header, name = line.split(b"\t", 1)
        mode, _, _, size = header.split()
        if mode not in (b"100644", b"100755") or name == b".gitmodules":
            raise ValueError("不支持子模块和符号链接。请单独安排迁移。")
        if RISKY.search(name):
            raise ValueError("提交中检测到潜在敏感文件名，已拒绝处理。")
        total += int(size)
        if total > MAX_TREE:
            raise ValueError("提交中文件总大小超过 512 MiB。")
    if git(root, "grep", "-l", "-e", "^version https://git-lfs[.]github[.]com/spec/v1$",
           commit, "--", check_only=True):
        raise ValueError("不支持 Git LFS 指针，请单独安排大文件迁移。")


def inspect_source(root: Path) -> tuple[str, str]:
    regular(root, directory=True)
    # As in Happier workspace handoff, a home or filesystem root isn't a project.
    resolved = root.resolve(strict=True)
    if resolved == resolved.parent or resolved == Path.home().resolve():
        raise ValueError("请指定独立项目目录，不能备份用户主目录或文件系统根目录。")
    regular(root / ".git", directory=True)
    regular(root / ".git/config")
    if (git(root, "config", "--local", "--no-includes", "--name-only", "--get-regexp",
            r"^(include|includeif|filter|diff|url|alias)\.|^core\.(worktree|fsmonitor|hookspath|attributesfile)$"
            r"|^extensions\.(partialclone|worktreeconfig)$|^remote\..*\.promisor$", check_only=True)
            or any((root / ".git" / name).exists() for name in
                   ("shallow", "objects/info/alternates", "info/sparse-checkout", "commondir", "config.worktree"))):
        raise ValueError("不支持浅克隆、外部对象库、部分工作树或自定义 Git 执行配置。")
    # Git status can silently omit modifications to skip-worktree and
    # assume-unchanged entries. Git's -v reports only ordinary entries as H.
    if any(entry and not entry.startswith(b"H ") for entry in git(root, "ls-files", "-v", "-z").split(b"\0")):
        raise ValueError("Git 索引存在被忽略或冲突的文件，请检查 skip-worktree 和 assume-unchanged 设置。")
    if git(root, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"):
        raise ValueError("工作区存在未提交或未跟踪的文件。请手动处理后重试。")
    branch = git(root, "symbolic-ref", "-q", "HEAD", check_only=True).decode().strip()
    if not branch.startswith("refs/heads/"):
        raise ValueError("仅支持已提交的本地分支，分离的 HEAD 暂不支持。")
    commit = git(root, "rev-parse", "--verify", "HEAD^{commit}").decode().strip()
    if int(git(root, "rev-list", "--disk-usage", "--objects", commit)) > LIMIT:
        raise ValueError("分支历史过大，归档上限 256 MiB。")
    inspect_commit(root, commit)
    return commit, branch


def digest(path: Path) -> str:
    if not 0 < path.stat().st_size <= LIMIT:
        raise ValueError("归档必须非空且不超过 256 MiB。")
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        while data := stream.read(1024 * 1024):
            sha.update(data)
    return sha.hexdigest()


def verify(repo: Path, bundle: Path, *, initialize: bool = False) -> tuple[str, str]:
    # Let Git read both v2 (SHA-1) and v3 (including SHA-256) bundle headers.
    refs = [line.split(" ", 1) for line in git(repo, "bundle", "list-heads", str(bundle)).decode().splitlines()]
    if len(refs) != 2 or any(len(pair) != 2 for pair in refs):
        raise ValueError("需要本工具导出的单分支归档。")
    heads = {ref: revision for revision, ref in refs}
    branch = next((ref for ref in heads if ref.startswith("refs/heads/")), None)
    if not branch or heads.get("HEAD") != heads[branch] or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", heads[branch]):
        raise ValueError("归档引用不一致或 Git 对象格式不受支持。")
    if initialize:
        object_format = "sha256" if len(heads[branch]) == 64 else "sha1"
        git(repo, "init", "--quiet", "--template=", "--object-format=" + object_format)
    git(repo, "check-ref-format", "--branch", branch.removeprefix("refs/heads/"))
    git(repo, "bundle", "verify", str(bundle))
    return heads[branch], branch


def backup(source: Path, output: Path) -> tuple[str, str]:
    output = protected(output)
    if output.exists() or output.is_symlink() or output.resolve().is_relative_to(source.resolve()):
        raise ValueError("请使用工作区外尚不存在的归档文件名。")
    commit, branch = inspect_source(source)
    with tempfile.TemporaryDirectory(dir=output.parent) as folder:
        bundle = Path(folder) / "workspace.bundle"
        git(source, "bundle", "create", str(bundle), "HEAD", branch)
        checksum = digest(bundle)
        if verify(source, bundle) != (commit, branch) or inspect_source(source) != (commit, branch):
            raise ValueError("归档期间仓库发生变化，未发布备份。")
        # Publish without ever replacing a file created by another process.
        with bundle.open("rb") as src, output.open("xb") as dst:
            shutil.copyfileobj(src, dst)
    return commit, checksum


def restore(bundle: Path, destination: Path, checksum: str) -> str:
    protected(destination)
    regular(protected(bundle))
    if destination.exists() or destination.is_symlink():
        raise ValueError("目标已存在，拒绝写入。请选择未使用的新目录名。")
    if not re.fullmatch(r"[a-fA-F0-9]{64}", checksum) or not 0 < bundle.stat().st_size <= LIMIT:
        raise ValueError("请核对归档大小和原始 SHA-256。")
    with tempfile.TemporaryDirectory(dir=destination.parent) as folder:
        snapshot, staging = Path(folder) / "snapshot.bundle", Path(folder) / "checkout"
        # Verify the very copy we consume, even if a shared file changes.
        with bundle.open("rb") as src, snapshot.open("xb") as dst:
            for _ in range(LIMIT // (1024 * 1024) + 1):
                block = src.read(1024 * 1024)
                if not block:
                    break
                dst.write(block)
        if digest(snapshot) != checksum.lower():
            raise ValueError("归档 SHA-256 与原始记录不一致。")
        staging.mkdir(mode=0o700)
        commit, branch = verify(staging, snapshot, initialize=True)
        git(staging, "bundle", "unbundle", str(snapshot))
        git(staging, "fsck", "--strict", "--no-reflogs", commit)
        inspect_commit(staging, commit)
        # Git creates the branch and switches the worktree transactionally.
        # Keep all transports disabled and never create a remote or upstream.
        git(staging, "switch", "--no-track", "--create", branch.removeprefix("refs/heads/"), commit)
        if git(staging, "status", "--porcelain=v1"):
            raise ValueError("文件系统无法还原完整工作树，已停止。")
        if destination.exists() or destination.is_symlink():
            raise ValueError("目标目录已被占用。")
        staging.rename(destination)
    return commit


def main() -> None:
    parser = argparse.ArgumentParser(description="仅本机使用的 Git 单分支快照。不会访问 Hub 或自动同步。")
    parser.add_argument("action", choices=("init-private", "backup", "restore"))
    parser.add_argument("workspace", type=Path, help="备份源根目录，或恢复后要创建的新目录")
    parser.add_argument("bundle", type=Path, nargs="?", help="指定私有目录中的归档绝对路径")
    parser.add_argument("--sha256", help="恢复时必须提供从可信渠道核对的原始 SHA-256")
    parser.add_argument("--private-history", action="store_true",
                        help="确认已检查当前分支的全部历史，且归档和恢复目录仅本人可访问")
    args = parser.parse_args()
    if args.action != "init-private" and not args.bundle:
        parser.error("缺少归档文件名。")
    if args.action != "init-private" and not args.private_history:
        parser.error("归档未加密，包含该分支全部可达历史及作者信息，可能含已删除的秘密。"
                     "请先核对历史、目录访问权限和可信来源，再指定 --private-history。")
    if os.name != "nt":
        os.umask(0o077)
    try:
        if args.action == "init-private":
            create_private(args.workspace)
            print("已创建专用目录。")
        elif args.action == "backup":
            commit, checksum = backup(args.workspace.absolute(), args.bundle)
            print("Git HEAD", commit, "\nSHA-256", checksum)
        else:
            print("Git HEAD", restore(args.bundle, args.workspace, args.sha256 or ""))
    except (OSError, UnicodeError, subprocess.SubprocessError) as exc:
        raise SystemExit(f"文件或 Git 操作失败（{type(exc).__name__}），请检查目录、权限和磁盘。") from None
    except ValueError as exc:
        raise SystemExit(str(exc)) from None


if __name__ == "__main__":
    main()
