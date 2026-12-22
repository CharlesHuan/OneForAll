import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ActivityTracker } from "../src/activity-tracker.ts";
import { startIpcServer } from "../src/ipc-server.ts";
import { writePrivateFile } from "../src/private-file.ts";

async function sandbox(t) {
  const dir = await mkdtemp(join(fileURLToPath(new URL("../", import.meta.url)), ".tmp-ipc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function assertPrivate(filename) {
  if (process.platform !== "win32") {
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    return;
  }
  const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $acl = [IO.File]::GetAccessControl($env:EVA_ACL_TEST)
    $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference -eq $owner
  `], { windowsHide: true, encoding: "utf8", env: { ...process.env, EVA_ACL_TEST: filename } });
  assert.equal(result.trim(), "True");
}

test("private publication is atomic, owner-only, and respects a rejected config revision", async t => {
  const dir = await sandbox(t);
  const path = join(dir, "sample.json");
  await writePrivateFile(path, "before");
  await assert.rejects(writePrivateFile(path, "after", async () => {
    assert.equal(await readFile(path, "utf8"), "before");
    throw new Error("config changed");
  }), /config changed/);
  assert.equal(await readFile(path, "utf8"), "before");
  assert.deepEqual(await readdir(dir), ["sample.json"]);
  await writePrivateFile(path, "after");
  await assertPrivate(path);
  assert.equal(await readFile(path, "utf8"), "after");
});

test("drain gates new tasks and waits for backend counters and existing approvals", async () => {
  const backend = { active_turns: 1 };
  const activity = new ActivityTracker(() => backend);
  const release = activity.begin("active_uploads");
  const idle = activity.drain(2000);
  assert.throws(() => activity.begin("active_terminals"), /draining/);
  const approved = activity.track("pending_approvals");
  assert.deepEqual(activity.snapshot().busy_detail, {
    active_turns: 1, pending_approvals: 1, active_uploads: 1, active_downloads: 0, active_terminals: 0,
  });
  assert.equal(activity.snapshot().active_tasks, 3);
  release();
  release();
  approved();
  assert.equal(activity.snapshot().active_tasks, 1);
  backend.active_turns = 0;
  assert.equal((await idle).can_update, true);
  assert.equal(activity.draining, true);
  activity.resume();
  assert.equal(activity.snapshot().update_state, "idle");
});

test("loopback IPC authenticates every operation, aligns status with M1, drains, reloads and shuts down",
  { timeout: 20_000 }, async t => {
  const ipcFile = join(await sandbox(t), "ipc.json");
  const activity = new ActivityTracker();
  let enabled = true;
  let failed = false;
  let closed;
  const stopped = new Promise(resolve => { closed = resolve; });
  const route = {
    id: "r", name: "test", kind: "lan", realm_id: "a", state: "online", rtt_ms: 1,
    active: true, online: true, reachable: true, last_error: "",
  };
  const server = await startIpcServer({
    ipcFile, version: "0.0.1", serviceMode: "user_daemon", activity,
    status: () => ({
      state: enabled ? "online" : "disabled",
      active_route_id: enabled ? "r" : "", active_route_label: enabled ? "test" : "",
      routes: enabled ? [{ ...route, ca_pem: "omit", endpoint: "omit" }] : [],
      host_device_id: "sample", host_fingerprint: "sample", connected_clients: 0,
      last_error: "", provisions: [{ register_code: "omit" }],
    }),
    reload: async () => {
      if (failed) throw new Error("omit");
      enabled = false;
    },
    shutdown: async () => { await server.close(); closed(); },
  });
  t.after(() => server.close());
  await assertPrivate(ipcFile);
  const info = JSON.parse(await readFile(ipcFile, "utf8"));
  assert.deepEqual(Object.keys(info).sort(), ["pid", "port", "started_at", "token", "version"]);
  assert.equal(Buffer.from(info.token, "base64url").length, 32);
  assert.equal(info.pid, process.pid);
  assert.equal(info.port, server.port);
  assert.equal(info.version, "0.0.1");
  assert.ok(Number.isFinite(Date.parse(info.started_at)));
  const request = async (path, { auth = info.token, body, status = 200 } = {}) => {
    const response = await fetch(`http://127.0.0.1:${info.port}/${path}`, {
      method: path === "status" ? "GET" : "POST",
      headers: auth ? { Authorization: "Bearer " + auth } : {}, body,
    });
    assert.equal(response.status, status);
    const text = await response.text();
    assert.ok(!text.includes(info.token) && !text.includes("omit"));
    return JSON.parse(text);
  };
  for (const path of ["status", "reload-config", "drain", "shutdown"]) {
    await request(path, { auth: null, status: 401 });
    await request(path, { auth: "x".repeat(info.token.length), status: 401 });
  }
  const status = await request("status");
  assert.deepEqual(status, {
    installed: true, service_mode: "user_daemon", state: "online", remote_version: "0.0.1",
    active_route_id: "r", active_route_label: "test", routes: [route],
    host_device_id: "sample", host_fingerprint: "sample", connected_clients: 0,
    active_tasks: 0, can_update: true,
    busy_detail: { active_turns: 0, pending_approvals: 0, active_uploads: 0, active_downloads: 0, active_terminals: 0 },
    update_state: "idle", last_error: "", pid: process.pid, uptime_sec: status.uptime_sec,
  });
  assert.ok(Number.isInteger(status.uptime_sec) && status.uptime_sec >= 0);
  await request("drain", { body: "{", status: 400 });
  await request("drain", { body: JSON.stringify({ timeout_ms: -2 }), status: 400 });
  const release = activity.begin("active_downloads");
  assert.equal((await request("status")).state, "busy");
  const busy = await request("drain", { body: JSON.stringify({ timeout_ms: 10 }) });
  assert.equal(busy.can_update, false);
  assert.equal(busy.busy_detail.active_downloads, 1);
  assert.throws(() => activity.begin("active_turns"), /draining/);
  setTimeout(release, 50);
  assert.equal((await request("drain?timeout_ms=2000")).can_update, true);
  failed = true;
  await request("reload-config", { status: 500 });
  assert.equal(activity.draining, true);
  failed = false;
  assert.equal((await request("reload-config")).state, "disabled");
  assert.equal(activity.draining, false);
  assert.deepEqual((await request("status")).routes, []);
  assert.equal((await request("shutdown")).ok, true);
  await stopped;
  assert.equal(existsSync(ipcFile), false);
});
