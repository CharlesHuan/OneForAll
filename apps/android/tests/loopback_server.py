"""Loopback-only, disposable Remote and OTA fixtures for a dedicated emulator."""
import hashlib, json, time, secrets, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def request_test(self):
        port = self.server.server_port
        now = int(time.time()*1000)
        # Never store request headers, bodies or token values.
        self.rfile.read(min(int(self.headers.get("Content-Length", "0")), 65536))
        route = self.path.split('?',1)[0]
        if route in ALLOWED: print(f"{port} {self.command} {route}", flush=True)
        code, data = 200, {"items":[]}
        if port == 47832 and Path(".build/ui/lan-down").exists():
            code,data=503,{}
        elif route == "/health": data={"status":"ok"}
        elif route == "/api/v1/auth/login": data={"token":secrets.token_hex(24),"expiresAt":now+120000,"account":"demo@example.invalid","isAdmin":False}
        elif route in ("/api/v1/devices/register","/api/v1/auth/refresh"):
            data={"accessToken":secrets.token_hex(24),"accessTokenExpiresAt":now+600000,"refreshToken":secrets.token_hex(32),"refreshTokenExpiresAt":now+3600000}
        elif route == "/api/v1/devices/self/membership": data={"status":"none","expiresAt":None}
        elif route.startswith("/updates/") and not self.headers.get("Authorization","").startswith("Bearer "): code=401
        elif route == "/updates/android.json":
            data={"schemaVersion":1,"packageId":"app.eva.remote.clean","versionCode":609001,"versionName":"0.6.9-clean.1","sizeBytes":len(DUMMY),"sha256":hashlib.sha256(DUMMY).hexdigest(),"apkUrl":"/updates/eva-remote.apk","releaseNotes":""}
            if Path(".build/ui/reject-apk").exists():data["versionCode"]+=1
        elif route == "/updates/eva-remote.apk": data=DUMMY
        elif route not in ALLOWED:code=404
        binary=isinstance(data,bytes)
        payload=data if binary else json.dumps(data).encode()
        self.send_response(code)
        self.send_header('Content-Type','application/vnd.android.package-archive' if binary else 'application/json')
        self.send_header('Content-Length',str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET=do_POST=do_DELETE=request_test

ALLOWED={"/health","/api/v1/auth/login","/api/v1/auth/oauth/providers","/api/v1/devices/register","/api/v1/auth/refresh","/api/v1/devices","/api/v1/devices/self","/api/v1/devices/self/membership","/updates/android.json","/updates/eva-remote.apk"}
DUMMY=b'invalid-test-archive'
if __name__ == '__main__':
    servers=[ThreadingHTTPServer(('127.0.0.1',port),Fixture) for port in (47831,47832,47833)]
    for server in servers:threading.Thread(target=server.serve_forever,daemon=True).start()
    print('ready',flush=True)
    for i in range(3600):
        if Path(".build/ui/stop").exists():break
        time.sleep(1)
