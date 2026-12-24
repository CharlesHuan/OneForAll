"""Operator-installed, on-demand Linux worker for one Hub or relay Compose service.

The systemd job executes a root-owned copy in isolated Python mode. Nothing
from the checkout or the running Hub is imported into this process. Only
enable/disable (interactive installer) needs access to the original checkout.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path("/var/lib/eva-hub-updater")
SERVICE = "hub"
UNIT = "eva-hub-updater"
UNITS = Path("/etc/systemd/system")
PROJECT = "eva-remote-hub"
LATEST = "eva-remote-hub-hub:latest"
PREVIOUS = "eva-remote-hub-hub:previous"
TRUST = "eva-remote-hub-hub:updater"
CANDIDATE = "eva-remote-hub-hub:candidate"
MAIL = "/run/eva-updater"
REQUEST = "inbox/request.json"
PENDING = "transaction.json"
COMMIT = r"[0-9a-f]{40}"
IMAGE = r"sha256:[0-9a-f]{64}"
SANDBOX = ("--rm", "--pull=never", "--user=10001:10001", "--read-only", "--cap-drop=ALL",
           "--security-opt=no-new-privileges:true", "--entrypoint=python")
# This CLI runs only in an immutable, isolated container. No Hub mounts or
# Docker socket are provided to the verifier. The profile comes from the host.
VERIFY = """import json,sys
sys.path.insert(0,'/opt/eva')
from eva_hub.hub_update import fetch_hub_release
print(json.dumps(fetch_hub_release(json.load(sys.stdin))))
"""
# Read the installed profile offline. A separate networked verifier receives
# only the validated public configuration, never a mount or a browser URL.
CANDIDATE_PROFILE = """import json,sys
from pathlib import Path
sys.path.insert(0,'/opt/eva')
from eva_hub.hub_update import confirmed_profile
print(json.dumps(confirmed_profile(Path(sys.argv[1]), sys.argv[2])))
"""
VERSION = "import sys;sys.path.insert(0,'/opt/eva');import eva_hub;print(eva_hub.__version__)"


def use_node() -> None:
    """A dedicated systemd unit selects the node worker. A request can never select the project."""
    global SERVICE, ROOT, UNIT, PROJECT, MAIL, LATEST, PREVIOUS, TRUST, CANDIDATE, VERSION
    SERVICE, UNIT, PROJECT = "relay", "eva-node-updater", "eva-remote-node"
    ROOT, MAIL = Path("/var/lib/eva-node-updater"), "/run/eva-node-updater"
    LATEST, PREVIOUS = PROJECT + "-relay:latest", PROJECT + "-relay:previous"
    TRUST, CANDIDATE = PROJECT + "-relay:updater", PROJECT + "-relay:candidate"
    VERSION = "import sys;sys.path.insert(0,'/opt/remote');import relay;print(relay.__version__)"


def command(*args: str, timeout: int = 90, **kwargs) -> bytes:
    # Neither credentials nor arbitrary Git, Docker or release errors belong in
    # the journal or status. No command is interpreted by a shell.
    kwargs.setdefault("stdout", subprocess.PIPE)
    if "input" not in kwargs:
        kwargs.setdefault("stdin", subprocess.DEVNULL)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("GIT_", "COMPOSE_", "DOCKER_"))}
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes"
    return subprocess.run(args, check=True, timeout=timeout, stderr=subprocess.DEVNULL,
                          env=env, **kwargs).stdout or b""


def sync_directory(directory: Path) -> None:
    if os.name == "posix":
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def atomic(path: Path, content: bytes, mode: int = 0o600) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            output.write(content)
            output.flush()
            tmp.chmod(mode)
            os.fsync(output.fileno())
            output.close()
            os.replace(tmp, path)
            sync_directory(path.parent)
        finally:
            tmp.unlink(missing_ok=True)


def save(name: str, obj: dict) -> None:
    atomic(ROOT / name, json.dumps(obj, ensure_ascii=False).encode(),
           0o644 if name.startswith("outbox/") else 0o600)


def version(value: str) -> tuple[int, ...]:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}", value):
        raise ValueError("Hub 版本格式不正确。")
    return tuple(map(int, value.split(".")))


def validate_request(job: dict) -> None:
    if (not isinstance(job, dict) or set(job) != {"id", "tag", "version", "commit"}
            or not all(isinstance(v, str) for v in job.values())
            or not re.fullmatch("[0-9a-f]{32}", job["id"])
            or not re.fullmatch(COMMIT, job["commit"])
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", job["tag"])):
        raise ValueError("Invalid request")
    version(job["version"])


def signed_release(conf: dict, profile: dict) -> dict:
    if not profile:
        raise ValueError("No trusted release channel")
    return json.loads(command("docker", "run", *SANDBOX, "-i", conf["verifier"], "-I", "-B", "-c", VERIFY,
                              input=json.dumps(profile).encode(), timeout=150))


def verify(conf: dict, job: dict, current: str) -> None:
    validate_request(job)
    if version(job["version"]) <= version(current):
        raise ValueError("Stale version")
    signed = signed_release(conf, conf["profile"])
    # The client chooses none of these values. A new release during confirmation
    # invalidates the old offer, even if both carry valid signatures.
    if any(job[k] != signed[k] for k in ("tag", "version", "commit")):
        raise ValueError("Release changed")


def source_url(value: str) -> str:
    # A private origin uses an operator-provisioned noninteractive Git helper
    # or deploy key. Do not store URL credentials, options, or local transports.
    if "://" not in value:
        # Support Git's user@host:path syntax as well as ssh:// URLs.
        user, _, rest = value.partition("@")
        host, _, path = rest.partition(":")
        if user != "git":
            raise ValueError("Git 用户无效。")
    else:
        parts = urlsplit(value)
        host, path = parts.hostname or "", parts.path.removeprefix("/")
        if (parts.scheme not in ("https", "http", "ssh") or parts.password is not None
                or (parts.username is not None and (parts.scheme != "ssh" or parts.username != "git"))
                or parts.query or parts.fragment or parts.port == 0):
            raise ValueError("需要不含登录信息的远程仓库 origin。")
    component = r"[A-Za-z0-9_-][A-Za-z0-9._-]*"
    if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", host)
            or not re.fullmatch(component + "/" + component, path)
            or not re.fullmatch(r"[A-Za-z0-9_./:@-]+", value)):
        raise ValueError("Git 来源无效。")
    return value


def fetch_context(origin: str, job: dict, directory: Path) -> bytes:
    """Never checkout, merge, clear or run hooks in the operator's working tree."""
    validate_request(job)
    git = ("git", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false",
           "-c", "fetch.fsckObjects=true", "-C", str(directory))
    command(*git, "init", "--bare", "--quiet")
    ref = "refs/tags/" + job["tag"]
    command(*git, "check-ref-format", ref)
    command(*git, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1",
            source_url(origin), ref, timeout=300)
    commit = command(*git, "rev-parse", "--verify", "FETCH_HEAD^{commit}").decode().strip()
    if commit != job["commit"]:
        raise ValueError("Git tag mismatch")
    if SERVICE == "relay":
        return command(*git, "archive", "--format=tar", commit + ":apps/relay", "Dockerfile", ".dockerignore", "relay")
    return command(*git, "archive", "--format=tar", commit + ":apps", "hub/Dockerfile",
                   "hub/Dockerfile.dockerignore", "hub/requirements.txt", "hub/run.py",
                   "hub/eva_hub", "relay/relay")


def build(conf: dict, job: dict, archive: bytes) -> str:
    args = []
    if SERVICE == "hub":
        index = urlsplit(conf["pip"])
        if index.scheme not in ("http", "https") or index.username is not None or index.query or index.fragment:
            raise ValueError("Unexpected package source")
        args = ["-f", "hub/Dockerfile", "--build-arg", "EVA_PIP_INDEX_URL=" + conf["pip"]]
    command("docker", "build", *args, "-t", CANDIDATE, "-",
            input=archive, timeout=1500, stdout=subprocess.DEVNULL)
    image = command("docker", "image", "inspect", "--format", "{{.Id}}", CANDIDATE).decode().strip()
    if not re.fullmatch(IMAGE, image):
        raise ValueError("Invalid image")
    found = command("docker", "run", *SANDBOX, "--network=none", image, "-I", "-B", "-c", VERSION)
    if found.decode().strip() != job["version"]:
        raise ValueError("Hub image version does not match signed version")
    return image


def compose(spec: dict, *args: str, timeout: int = 180) -> bytes:
    # Escape literal '$' in the already interpolated spec on this second pass.
    body = json.dumps(spec).replace("$", "$$").encode()
    return command("docker", "compose", "--project-name", PROJECT, "--env-file", "/dev/null",
                   "-f", "-", *args, cwd=ROOT, input=body, timeout=timeout)


def running(spec: dict) -> tuple[str, str]:
    cid = compose(spec, "ps", "-q", SERVICE).decode().strip()
    if not re.fullmatch("[0-9a-f]{12,64}", cid):
        raise ValueError("请先启动当前的 Hub 容器。")
    item = json.loads(command("docker", "inspect", cid))[0]
    if (item["State"]["Health"]["Status"] != "healthy"
            or item["Config"]["Labels"]["com.docker.compose.project"] != PROJECT
            or item["Config"]["Labels"]["com.docker.compose.service"] != SERVICE
            or not re.fullmatch(IMAGE, item["Image"])):
        raise ValueError("Hub 运行状态不正确。")
    mounted = {m["Destination"]: m for m in item["Mounts"]}
    bindings = spec["services"][SERVICE]["volumes"]
    required = {"/data", "/config"} if SERVICE == "hub" else {"/data", MAIL + "/inbox", MAIL + "/outbox"}
    if not required <= {v["target"] for v in bindings}:
        raise ValueError("缺少必要挂载。")
    for binding in bindings:
        target = binding["target"]
        if target not in required:
            continue
        actual = mounted[target]
        expected = (spec["volumes"][binding["source"]]["name"]
                    if binding["type"] == "volume" else binding["source"])
        if ((actual.get("Name") or actual["Source"]) != expected
                or actual["Type"] != binding["type"] or actual["RW"] != (target in ("/data", MAIL + "/inbox"))):
            raise ValueError("Hub 挂载已改变，请重新核实并启用更新器。")
        if (target == "/data" and binding["type"] == "bind"
                and (not os.path.isabs(expected) or "," in expected or len(Path(expected).parts) < 3
                     or Path(expected).resolve() != Path(expected) or ROOT.is_relative_to(expected)
                     or Path(expected).is_relative_to(ROOT))):
            raise ValueError("请使用独立、无符号链接的 Hub 数据目录。")
    return cid, item["Image"]


def start(spec: dict, image: str, expected: str) -> None:
    command("docker", "image", "tag", image, LATEST)
    compose(spec, "up", "--no-deps", "--pull", "never", "--no-build", "--force-recreate",
            "--wait", "--wait-timeout", "120", "-d", SERVICE)
    cid, actual = running(spec)
    if actual != image or command("docker", "exec", cid, "python", "-I", "-B", "-c", VERSION).decode().strip() != expected:
        raise ValueError("Hub version verification failed")
    if SERVICE == "hub":
        command("docker", "exec", cid, "python", "-B", "run.py", "health")
    else:
        if command("docker", "exec", cid, "python", "-m", "relay", "paired").strip() != b"yes":
            raise ValueError("Node pairing missing")


# Archive/restore only inside an unprivileged, offline helper. Never unpack a
# container-controlled file on the host or follow links into unrelated mounts.
SNAPSHOT = """import shutil,sys,tarfile
def regular(entry):
    if not (entry.isfile() or entry.isdir()):
        raise ValueError('Only regular data is supported')
    return entry
with tarfile.open(fileobj=sys.stdout.buffer,mode='w|',dereference=False) as tar:
    for name in (('data',) if sys.argv[1:] == ['relay'] else ('config','data')):
        tar.add('/'+name,arcname=name,filter=regular)
# Rollback stages a complete copy next to the live data before moving it.
if shutil.disk_usage('/data').free < tar.offset + (64 << 20):
    raise OSError('Insufficient space for restore')
"""
RESTORE = """import pathlib,shutil,sys,tarfile,tempfile
data = pathlib.Path('/data')
# Do not use TemporaryDirectory here. On a failed rename, both the restored
# files and the displaced originals must survive for recovery after restart.
root=pathlib.Path(tempfile.mkdtemp(prefix='.eva-recovery-',dir=data))
with tarfile.open(fileobj=sys.stdin.buffer,mode='r|') as tar:
    for item in tar:
        if item.name == 'data' or item.name.startswith('data/'):
            if not (item.isfile() or item.isdir()):
                raise ValueError('Invalid backup')
            tar.extract(item,root,filter='data')
staged=root/'data'
if not any(staged.iterdir()):
    raise ValueError('Empty backup')
failed=root/'failed'
failed.mkdir()
for p in list(data.iterdir()):
    if not p.name.startswith('.eva-recovery-'):
        p.rename(failed/p.name)
for p in list(staged.iterdir()):
    p.rename(data/p.name)
shutil.rmtree(root)
"""


def backup(conf: dict, cid: str, old: str) -> None:
    dest = ROOT / "backup"
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        folder = Path(tmp)
        with (folder / "hub.tar").open("xb") as output:
            command("docker", "run", *SANDBOX, "--network=none", "--volumes-from", cid + ":ro",
                    old, "-I", "-B", "-c", SNAPSHOT, *(["relay"] if SERVICE == "relay" else []),
                    stdout=output, timeout=1800)
            output.flush()
            os.fsync(output.fileno())
        if not (folder / "hub.tar").stat().st_size or shutil.disk_usage(ROOT).free < (64 << 20):
            raise OSError("Insufficient backup space")
        # The operator's configuration is mounted read-only and never rewritten.
        # Retain the Compose environment and effective settings as well.
        for file in (("node.env",) if SERVICE == "relay" else ("hub.env", "Caddyfile")):
            source = Path(conf["home"]) / file
            if source.exists():
                if source.is_symlink() or not source.is_file():
                    raise ValueError("Unexpected configuration")
                shutil.copyfile(source, folder / file)
        shutil.copyfile(ROOT / "settings.json", folder / "settings.json")
        sync_directory(folder)
        previous = ROOT / "prior-backup"
        if dest.exists():
            if previous.exists():
                shutil.rmtree(previous)
            dest.rename(previous)
        folder.rename(dest)
        sync_directory(ROOT)
        if previous.exists():
            shutil.rmtree(previous)
    command("docker", "image", "tag", old, PREVIOUS)


def restore(conf: dict, old: str) -> None:
    spec = conf["spec"]
    compose(spec, "stop", SERVICE)
    binding, = [item for item in spec["services"][SERVICE]["volumes"] if item["target"] == "/data"]
    if binding["type"] == "volume":
        mount = "type=volume,src=" + spec["volumes"][binding["source"]]["name"]
    else:
        source = binding["source"]
        if not os.path.isabs(source) or "," in source or source == "/":
            raise ValueError("Invalid data path")
        mount = "type=bind,src=" + source
    with (ROOT / "backup/hub.tar").open("rb") as stream:
        command("docker", "run", *SANDBOX, "--network=none", "--mount", mount + ",dst=/data",
                "-i", old, "-I", "-B", "-c", RESTORE, stdin=stream, timeout=1800)


def report(job: dict, stage: str, state: str = "running") -> None:
    if SERVICE == "relay":
        save("outbox/status.json", {"id": job["id"], "latest": job.get("version", ""), "stage": stage,
                                    "state": "updating" if state == "running" else state})
        return
    save("outbox/status.json", {"id": job["id"], "version": job.get("version", ""), "stage": stage,
                                "state": state, "updatedAt": int(time.time())})


def trust_source(conf: dict, job: dict) -> None:
    """One-time pin. Never change the installer's Git origin or deploy code here."""
    if (set(job) != {"id", "action", "digest"} or job["action"] != "trust"
            or not all(isinstance(v, str) for v in job.values())
            or not re.fullmatch("[0-9a-f]{32}", job["id"]) or not re.fullmatch("[0-9a-f]{64}", job["digest"])):
        raise ValueError("Invalid confirmation")
    report(job, "trusting")
    stage = "trust_source"
    try:
        ready = json.loads((ROOT / "outbox/ready.json").read_bytes())
        if ready.get("enabled") is not True or ready.get("profile") != {}:
            raise ValueError("Already pinned or disabled")
        if conf["profile"]:
            # Recover a power loss between the two atomic writes. Only publish
            # the already stored host pin; a retry cannot replace it.
            profile = conf["profile"]
        else:
            spec = conf["spec"]
            cid, _ = running(spec)
            env = spec["services"]["hub"].get("environment", {})
            path = env.get("EVA_HUB_UPDATES_FILE") or "/data/console-updates.json"
            if not path.startswith(("/config/", "/data/")) or ".." in Path(path).parts:
                raise ValueError("Invalid source path")
            read = ("docker", "run", *SANDBOX, "--network=none", "--volumes-from", cid + ":ro",
                    conf["verifier"], "-I", "-B", "-c", CANDIDATE_PROFILE, path, job["digest"])
            profile = json.loads(command(*read))
            stage = "trust_verify"
            signed_release(conf, profile)
            stage = "trust_source"
            if json.loads(command(*read)) != profile:
                raise ValueError("Source changed during verification")
            save("settings.json", {**conf, "profile": profile})
        save("outbox/ready.json", {"enabled": True, "profile": profile})
    except (OSError, KeyError, ValueError, subprocess.SubprocessError):
        report(job, stage, "failed")
        return
    report(job, "trusted", "succeeded")


def recover(conf: dict, tx: dict) -> None:
    job, old = tx["job"], tx["old"]
    # A full filesystem must not prevent recovery or trigger a second restore.
    # The transaction file stays mandatory until the old Hub is healthy again.
    with suppress(OSError):
        report(job, "rollback")
    try:
        if tx["restore"]:
            restore(conf, old)
        start(conf["spec"], old, tx["version"])
    except Exception:
        with suppress(OSError):
            report(job, "rollback", "failed")
        raise
    (ROOT / PENDING).unlink()
    sync_directory(ROOT)
    with suppress(OSError):
        report(job, tx["stage"], "rolled_back")


def update(conf: dict, job: dict) -> None:
    spec = conf["spec"]
    stage = "verifying"
    report(job, stage)
    try:
        cid, old = running(spec)
        current = command("docker", "exec", cid, "python", "-I", "-B", "-c", VERSION).decode().strip()
        verify(conf, job, current)
        stage = "fetching"
        report(job, stage)
        with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
            archive = fetch_context(conf["origin"], job, Path(tmp))
        stage = "building"
        report(job, stage)
        image = build(conf, job, archive)
        stage = "checking"
        report(job, stage)
        if "envDigest" in conf and env_digest(Path(conf["home"])) != conf["envDigest"]:
            raise ValueError("Deployment changed")
        candidate = json.loads(json.dumps(spec))
        hub = candidate["services"][SERVICE]
        hub["image"] = CANDIDATE
        for volume in hub["volumes"]:
            volume["read_only"] = True
        if SERVICE == "hub":
            for check in ("check-setup", "check-data"):
                compose(candidate, "run", "--rm", "--no-deps", "-T", "hub", check)
        else:
            command("docker", "run", *SANDBOX, "--network=none", image, "-I", "-B", "-c",
                    "import sys;sys.path.insert(0,'/opt/remote');from relay import remote_relay,node_update")
        if running(spec) != (cid, old):
            raise ValueError("Installation changed")
        stage = "backup"
        report(job, stage)
        tx = {"job": job, "old": old, "version": current, "restore": False, "stage": stage}
        save(PENDING, tx)
        compose(spec, "stop", SERVICE)
        backup(conf, cid, old)
        stage = "switching"
        report(job, stage)
        tx.update(restore=True, stage=stage)
        save(PENDING, tx)
        stage = "health"
        report(job, stage)
        start(spec, image, job["version"])
    except Exception:  # noqa: BLE001 - recover for all failures after stopping the Hub
        if (ROOT / PENDING).is_file():
            tx["stage"] = stage
            recover(conf, tx)
        else:
            report(job, stage, "failed")
        return
    (ROOT / PENDING).unlink()
    sync_directory(ROOT)
    report(job, "done", "succeeded")


def node_request(conf: dict, request: dict) -> None:
    # Only these two operations cross the container boundary. Git, tag and image
    # selection stay on the host, including across a reboot or a changed release.
    if (not isinstance(request, dict) or set(request) != {"id", "action", "version"}
            or not all(isinstance(x, str) for x in request.values())
            or not re.fullmatch("[0-9a-f]{32}", request["id"])
            or request["action"] not in ("check", "upgrade")):
        raise ValueError("Invalid node request")
    offer = ROOT / "offer.json"
    stage = "checking" if request["action"] == "check" else "verifying"
    try:
        if stage == "checking":
            if request["version"]:
                raise ValueError("Unexpected target")
            offer.unlink(missing_ok=True)
            report(request, stage, "checking")
            cid, _ = running(conf["spec"])
            current = command("docker", "exec", cid, "python", "-I", "-B", "-c", VERSION).decode().strip()
            signed = signed_release(conf, conf["profile"])
            job = {k: signed[k] for k in ("tag", "commit", "version")}
            validate_request(dict(job, id=request["id"]))
            newer = version(job["version"]) > version(current)
            if newer:
                save("offer.json", {"job": job, "expires": time.time() + 600})
            report(dict(job, id=request["id"]), "ready" if newer else "done", "available" if newer else "current")
            return
        checked = json.loads(offer.read_bytes())
        job = dict(checked["job"], id=request["id"])
        validate_request(job)
        if request["version"] != job["version"] or not 0 < checked["expires"] - time.time() <= 600:
            raise ValueError("Expired update offer")
        offer.unlink()
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        report(request, stage, "failed")
        return
    # Shared upgrade path fetches and verifies the signature again before building.
    update(conf, job)


def worker() -> None:
    conf = json.loads((ROOT / "settings.json").read_bytes())
    transaction = ROOT / PENDING
    request = ROOT / REQUEST
    if transaction.exists():
        recover(conf, json.loads(transaction.read_bytes()))
        request.unlink(missing_ok=True)
        return
    if not request.exists() and not request.is_symlink():
        return
    # Keep request.json visible until the final status is durable. This closes
    # the polling race, blocks duplicate clicks and re-arms systemd after reboot.
    try:
        if request.is_symlink() or not request.is_file():
            return
        fd = os.open(request, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(fd, "rb") as handle:
            entry = os.fstat(fd)
            if not stat.S_ISREG(entry.st_mode) or not 0 < entry.st_size <= 1024:
                return
            job = json.loads(handle.read(1025))
        if SERVICE == "relay":
            if (ROOT / "outbox/ready.json").is_file() and 0 <= time.time() - entry.st_mtime < 1800:
                node_request(conf, job)
            return
        if isinstance(job, dict) and job.get("action") == "trust":
            trust_source(conf, job)
            return
        validate_request(job)
        status_file = ROOT / "outbox/status.json"
        last = json.loads(status_file.read_bytes()) if status_file.is_file() else {}
        if last.get("id") == job["id"] and last.get("state") != "running":
            return
        if (ROOT / "outbox/ready.json").exists():
            update(conf, job)
    finally:
        if not request.is_symlink() and request.is_dir():
            request.rmdir()
        else:
            request.unlink(missing_ok=True)


def mounts() -> list[dict]:
    return [{"type": "bind", "source": str(ROOT / name), "target": MAIL + "/" + name,
             "read_only": name == "outbox", "bind": {"create_host_path": False}}
            for name in ("inbox", "outbox")]


def prepare_mailbox() -> None:
    for name, mode in (("inbox", 0o700), ("outbox", 0o755)):
        folder = ROOT / name
        if folder.is_symlink():
            raise ValueError("更新目录无效。")
        folder.mkdir(mode=mode, exist_ok=True)
        folder.chmod(mode)
    os.chown(ROOT / "inbox", 10001, 10001)


def install_units() -> None:
    interpreter = shutil.which("python3") or sys.executable
    if not re.fullmatch(r"/(?:usr/)?(?:local/)?bin/python3(?:\.[0-9]+)?", interpreter):
        raise ValueError("请使用系统 Python 3.10 或更高版本。")
    service = f"""[Unit]
Description=EVA {SERVICE} signed upgrade or recovery
After=docker.service
Requires=docker.service
StartLimitIntervalSec={300 if SERVICE == 'hub' else 60}
StartLimitBurst={3 if SERVICE == 'hub' else 20}

[Service]
Type=oneshot
ExecStart={interpreter} -I -B {ROOT}/worker.py{'' if SERVICE == 'hub' else ' --node'}
WorkingDirectory={ROOT}
UMask=0077
TimeoutStartSec=2h
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
# Buildx records activity before starting a build. Keep HOME read-only.
RuntimeDirectory={UNIT}-buildx
RuntimeDirectoryMode=0700
Environment=BUILDX_CONFIG=/run/{UNIT}-buildx
ReadWritePaths={ROOT}
StandardOutput=null
StandardError=null
"""
    path = f"""[Unit]
Description=EVA {SERVICE} upgrade requests
[Path]
PathExists={ROOT}/{REQUEST}
PathExists={ROOT}/{PENDING}
[Install]
WantedBy=multi-user.target
"""
    atomic(ROOT / "worker.py", Path(__file__).read_bytes())
    atomic(UNITS / (UNIT + ".service"), service.encode(), 0o644)
    atomic(UNITS / (UNIT + ".path"), path.encode(), 0o644)
    command("systemctl", "daemon-reload")
    command("systemctl", "enable", "--now", UNIT + ".path")


def env_digest(home: Path) -> str:
    path = home / ("node.env" if SERVICE == "relay" else "hub.env")
    if path.is_symlink() or not path.is_file():
        raise ValueError("部署配置路径无效。")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def select_profile(source: Path) -> dict:
    from eva_hub.git_releases import parse_profile

    with source.expanduser().open("rb") as file:
        data = file.read(8193)
    profile = parse_profile(data)
    if not profile.get("publicKey"):
        raise ValueError("需要独立核对含发布公钥的 updates.json。")
    return profile


def node_verifier(apps: Path) -> str:
    """Build a small verifier once, without installing Hub dependencies in the relay."""
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        context = Path(tmp)
        for name in ("__init__.py", "git_releases.py", "release_kit.py", "hub_update.py"):
            shutil.copyfile(apps / "hub/eva_hub" / name, context / name)
        deps = [s for s in (apps / "hub/requirements.txt").read_text("utf-8").splitlines()
                if s.startswith(("cryptography>", "urllib3>"))]
        if len(deps) != 2:
            raise ValueError("Missing release verifier requirements")
        (context / "requirements.txt").write_text("\n".join(deps) + "\n", encoding="utf8")
        (context / "Dockerfile").write_text("""FROM python:3.12-slim
COPY requirements.txt /tmp/requirements.txt
RUN pip install --disable-pip-version-check --no-cache-dir --index-url https://pypi.tuna.tsinghua.edu.cn/simple -r /tmp/requirements.txt
COPY *.py /opt/eva/eva_hub/
RUN chmod 755 /opt/eva/eva_hub && chmod 644 /opt/eva/eva_hub/*.py
USER 10001:10001
""", encoding="utf8")
        command("docker", "build", "-t", TRUST, str(context), timeout=600, stdout=subprocess.DEVNULL)
    image = command("docker", "image", "inspect", "--format", "{{.Id}}", TRUST).decode().strip()
    if not re.fullmatch(IMAGE, image):
        raise ValueError("Invalid verifier")
    command("docker", "run", *SANDBOX, "--network=none", image, "-I", "-B", "-c",
            "import sys,urllib3;sys.path.insert(0,'/opt/eva');from eva_hub.hub_update import fetch_hub_release")
    return image


def prepare_node(home: Path, checkout: Path, profile: dict | None, *, disable=False, automatic=False) -> dict | None:
    """Only the local installer can pin a source and supply a Compose definition."""
    use_node()
    if ROOT.is_symlink() or (ROOT.exists() and (ROOT.stat().st_uid or ROOT.stat().st_mode & 0o077)):
        raise ValueError("节点更新器目录需由 root 独占。")
    path = ROOT / "settings.json"
    old = json.loads(path.read_bytes()) if path.exists() else {}
    if old and old["home"] != str(home):
        raise ValueError("节点更新器已关联其他配置目录。")
    if (ROOT / REQUEST).exists() or (ROOT / PENDING).exists() or (
            (UNITS / (UNIT + ".path")).exists() and
            command("systemctl", "show", UNIT + ".service", "-p", "ActiveState", "--value").strip()
            not in (b"inactive", b"failed")):
        raise ValueError("请先等待节点更新或恢复任务完成。")
    if disable:
        ROOT.mkdir(mode=0o700, exist_ok=True)
        (ROOT / "outbox/ready.json").unlink(missing_ok=True)
        atomic(ROOT / "disabled", b"disabled\n")
        if (UNITS / (UNIT + ".path")).exists():
            command("systemctl", "disable", "--now", UNIT + ".path")
        return None
    if (ROOT / "disabled").exists() and not profile:
        return None
    if old and not (ROOT / "disabled").exists():
        if profile and profile != old["profile"]:
            raise ValueError("节点发布源已固定。如需更换，先用 upgrade --no-updates 停用，再指定 --updates。")
        profile = old["profile"]
    if not profile or not profile.get("publicKey"):
        return None
    origin = source_url(command("git", "config", "--file", str(checkout / ".git/config"),
                                "--get", "remote.origin.url").decode().strip())
    if old and old["origin"] != origin and not (ROOT / "disabled").exists():
        raise ValueError("节点 Git 地址已更改，请先核对原仓库。")
    ROOT.mkdir(mode=0o700, exist_ok=True)
    try:
        verifier = node_verifier(checkout / "apps")
    except subprocess.SubprocessError:
        if old or not automatic:
            raise
        print("构建签名验证镜像失败，本次仅启动中继。网络恢复后可用 sudo bash scripts/install.sh upgrade 重试。")
        return None
    (ROOT / "outbox/ready.json").unlink(missing_ok=True)
    if (UNITS / (UNIT + ".path")).exists():
        command("systemctl", "stop", UNIT + ".path")
    prepare_mailbox()
    return dict(profile=profile, origin=origin, home=str(home), verifier=verifier)


def activate_node(conf: dict, rendered: dict) -> None:
    # Freeze only the existing relay. An update never recreates the proxy or
    # reevaluates the checkout's environment, scripts, ports or volumes.
    relay = rendered["services"]["relay"]
    relay.pop("build", None)
    relay["image"] = LATEST
    spec = {"services": {"relay": relay}, "volumes": {"relay_data": rendered["volumes"]["relay_data"]},
            "networks": {"default": rendered["networks"]["default"]}}
    if (spec["volumes"]["relay_data"]["name"] != PROJECT + "_relay_data"
            or len(relay["volumes"]) != 3 or relay.get("privileged") or relay.get("devices")
            or relay.get("cap_add") or not relay.get("read_only")):
        raise ValueError("中继容器配置已变更，无法启用节点更新器。")
    cid, _ = running(spec)
    command("docker", "exec", cid, "python", "-I", "-B", "-c",
            "import os; assert os.access('/run/eva-node-updater/inbox',os.W_OK) "
            "and os.access('/run/eva-node-updater/outbox',os.R_OK)")
    for name in ("offer.json", "outbox/status.json"):
        (ROOT / name).unlink(missing_ok=True)
    save("settings.json", dict(conf, spec=spec, envDigest=env_digest(Path(conf["home"]))))
    install_units()
    (ROOT / "disabled").unlink(missing_ok=True)
    save("outbox/ready.json", {"enabled": True})


def manage(home: Path, enable: bool, source: Path | None, confirm, *,
           automatic: bool = False, attached: bool = False) -> None:
    # Called only from the local installer, never from the installed worker.
    import base64

    from scripts import deploy

    if sys.platform != "linux" or os.geteuid() != 0 or not Path("/run/systemd/system").is_dir():
        raise ValueError("后台升级需要运行 systemd 的 Linux 宿主机和 sudo。仍可用原有 upgrade 命令。")
    if automatic and (not enable or source is not None):
        raise ValueError("自动安装不能代替管理员更改信任来源。")
    if ROOT.is_symlink() or (ROOT.exists() and (ROOT.stat().st_uid != 0 or ROOT.stat().st_mode & 0o077)):
        raise ValueError("更新器目录必须为 root 私有目录。")
    settings = ROOT / "settings.json"
    ready = ROOT / "outbox/ready.json"
    disabled = ROOT / "disabled"
    existing = json.loads(settings.read_bytes()) if settings.is_file() else {}
    if existing and existing["home"] != str(home):
        raise ValueError("更新器已关联另一套配置，已停止。")
    # Legacy installations only removed ready.json and disabled the path.
    # An interrupted installation can also lack ready.json, so verify both.
    path_unit = UNIT + ".path"
    installed = (UNITS / path_unit).is_file()
    if (existing and not existing.get("managed") and installed and not ready.exists()
            and command("systemctl", "show", path_unit, "-p", "UnitFileState", "--value").strip() == b"disabled"):
        atomic(disabled, b"disabled\n")
    if automatic and disabled.exists():
        print("后台升级已由管理员停用，保留原选择。")
        return
    if (ROOT / REQUEST).exists() or (ROOT / PENDING).exists():
        raise ValueError("已有更新或恢复任务，请先检查其状态。")
    if installed and command("systemctl", "show", UNIT + ".service", "-p", "ActiveState", "--value").strip() not in (
            b"inactive", b"failed"):
        raise ValueError("正在运行更新任务，请稍后重试。")
    ROOT.mkdir(mode=0o700, exist_ok=True)
    if not enable:
        if confirm("停用后台升级并保留已有备份？", False):
            atomic(disabled, b"disabled\n")
            ready.unlink(missing_ok=True)
            if installed:
                command("systemctl", "disable", "--now", path_unit)
            print("已停用后台升级，后续手动升级将保留此选择。")
        return
    if not all(shutil.which(tool) for tool in ("docker", "git", "python3", "systemctl")):
        raise ValueError("需要 Docker、Git、系统 Python3 和 systemctl。")
    # A routine rebuild never follows a new remote or adopts GUI/client settings.
    rotate = disabled.exists() and source is not None
    if existing and not rotate:
        origin = source_url(existing["origin"])
    else:
        origin = source_url(command("git", "config", "--file", str(deploy.ROOT / ".git/config"),
                                    "--get", "remote.origin.url").decode().strip())
    conf = deploy.compose(home, "updater-spec", guided=True)
    spec = conf["spec"]
    cid, image = running(spec)
    try:
        command("docker", "run", *SANDBOX, "--network=none", image, "-I", "-B", "-c",
                "import sys;sys.path.insert(0,'/opt/eva');"
                "from eva_hub.hub_update import fetch_hub_release,profile_digest")
    except subprocess.CalledProcessError:
        raise ValueError("当前镜像缺少升级组件，请先通过原安装器执行一次 upgrade。") from None
    profile = existing.get("profile", {})
    if source is not None:
        try:
            proposed = select_profile(source)
        except (OSError, ValueError):
            raise ValueError("请用 --updates 指定带签名公钥的可信文件。") from None
        if profile and proposed != profile and not rotate:
            raise ValueError("如需更换已固定的服务端发布源，请先停用，再用 --updates 指定独立核验的配置。")
        profile = proposed
    if not automatic:
        print("固定源码仓库", origin)
        if profile:
            fingerprint = hashlib.sha256(base64.b64decode(profile["publicKey"], validate=True)).hexdigest()
            hosted = {"github": "https://github.com", "gitee": "https://gitee.com"}
            print("固定签名来源", profile.get("server") or hosted[profile["provider"]], profile["repository"])
            print("请独立核对发布公钥 SHA-256 指纹", fingerprint)
        if not confirm("确认以上设置并启用按需更新器？将重建 Hub 容器。", False):
            return
    ready.unlink(missing_ok=True)
    if installed:
        command("systemctl", "stop", path_unit)
    prepare_mailbox()
    command("docker", "image", "tag", image, TRUST)
    conf.update(profile=profile, verifier=image, home=str(home), origin=origin,
                envDigest=env_digest(home), managed=True)
    current = command("docker", "exec", cid, "python", "-I", "-B", "-c", VERSION).decode().strip()
    version(current)
    hub = spec["services"]["hub"]
    hub.setdefault("environment", {}).setdefault("EVA_HUB_UPDATES_FILE", "")
    original = list(hub["volumes"])
    hub["volumes"].extend(mounts())
    save("settings.json", conf)
    # Prepare the entire worker before touching the already healthy Hub.
    install_units()
    try:
        if not attached:
            start(spec, image, current)
        cid, _ = running(spec)
        command("docker", "exec", cid, "python", "-I", "-B", "-c",
                "import os; assert os.access('/run/eva-updater/inbox',os.W_OK) "
                "and os.access('/run/eva-updater/outbox',os.R_OK)")
        save("outbox/ready.json", {"enabled": True, "profile": profile})
        disabled.unlink(missing_ok=True)
    except Exception:
        ready.unlink(missing_ok=True)
        hub["volumes"] = original
        start(spec, image, current)
        raise
    if profile:
        print("已启用按需升级，保留已确认的服务端发布源。")
    else:
        print("已启用按需升级。请在管理后台独立核对并确认服务端发布源。")


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--node"]:
            use_node()
        worker()
    except Exception:  # noqa: BLE001 - suppress sensitive subprocess diagnostics
        # Do not emit arbitrary subprocess details, environment values or file contents.
        raise SystemExit(1) from None
