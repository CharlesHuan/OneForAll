#!/usr/bin/env bash
# EVA Hub one-click macOS/Linux ZeroTier-style enrollment & MCP configurator.
set -euo pipefail
umask 077
HUB="${EVA_HUB_MCP_URL:?Set EVA_HUB_MCP_URL to the Hub MCP origin}"
WEB="${EVA_HUB_WEB_URL:?Set EVA_HUB_WEB_URL to the Hub web origin}"
CLIENT="${1:-all}"
EVA_DIR="$HOME/.eva-hub"
mkdir -p "$EVA_DIR"
chmod 700 "$EVA_DIR"

python3 - "$HUB" "$WEB" "$CLIENT" "$EVA_DIR" <<'PY'
import hashlib, json, os, platform, secrets, ssl, sys, urllib.request
from urllib.parse import urlsplit
from pathlib import Path

hub, web, client, eva_dir = sys.argv[1], sys.argv[2], sys.argv[3], Path(sys.argv[4])
hub, web = hub.rstrip("/"), web.rstrip("/")
def origin(value):
    parts = urlsplit(value)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.query or parts.fragment or parts.path):
        raise SystemExit("Provide HTTPS origins without credentials, paths or queries.")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


origin(hub)
origin(web)
ctx = ssl.create_default_context(cafile=os.environ.get("EVA_HUB_CA_FILE") or None)
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
                                      urllib.request.HTTPSHandler(context=ctx))
with opener.open(web + "/download/eva-hub-bridge.py", timeout=15) as response:
    source = response.read()
compile(source, "eva-hub-bridge.py", "exec")
bridge_file = eva_dir / "eva-hub-bridge.py"
bridge_file.write_bytes(source)
bridge_file.chmod(0o700)

dev_file = eva_dir / "device.json"
token = json.loads(dev_file.read_text()).get("token") if dev_file.exists() else None
if not token:
    token = "eva_" + secrets.token_urlsafe(36)
token_hash = hashlib.sha256(token.encode()).hexdigest()

body = json.dumps({"name": platform.node() or "Unix-Device", "token_hash": token_hash}).encode()
req = urllib.request.Request(hub + "/api/device/apply", data=body, method="POST", headers={"Content-Type": "application/json"})
with opener.open(req, timeout=15) as r:
    res = json.loads(r.read().decode())

dev_id = res["id"]
dev_file.write_text(json.dumps({
    "id": dev_id, "name": platform.node(), "token": token,
    "ca_file": str(Path(os.environ["EVA_HUB_CA_FILE"]).resolve()) if os.environ.get("EVA_HUB_CA_FILE") else "",
    "endpoints": [hub + "/mcp"], "web": web,
}, indent=2))
os.chmod(dev_file, 0o600)

bridge = str(eva_dir / "eva-hub-bridge.py")
if client in ("all", "antigravity") and (client == "antigravity" or (Path.home() / ".gemini").exists()):
    pdir = Path.home() / ".gemini" / "config" / "plugins" / "eva-hub"
    (pdir / "assets").mkdir(parents=True, exist_ok=True)
    (pdir / "plugin.json").write_text(json.dumps({"name": "eva-hub", "displayName": "EVA Hub", "version": "2.0.0", "description": "EVA Hub unified cross-device MCP."}, indent=2))
    (pdir / "mcp_config.json").write_text(json.dumps({"mcpServers": {"eva-hub": {"command": "python3", "args": [bridge, "--agent", "antigravity"]}}}, indent=2))
    print(f"Configured Antigravity plugin -> {pdir}")

pretty = " ".join(dev_id[i:i+4] for i in range(0, 16, 4))
print(f"\nEVA Hub 设备编号: {pretty}  状态: {res['status']}\n请到 {web}「设备网络 -> 待审批申请」核对编号并批准接入。")
PY
