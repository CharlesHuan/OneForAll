import { randomBytes, timingSafeEqual } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { once } from "node:events";
import type { ActivityTracker } from "./activity-tracker.js";
import { writePrivateFile } from "./private-file.js";

interface RouteStatus {
  id: string;
  name: string;
  kind: string;
  realm_id: string;
  state: string;
  rtt_ms: number;
  active: boolean;
  online: boolean;
  reachable: boolean;
  last_error: string;
}

interface HostStatus {
  state: string;
  routes: readonly RouteStatus[];
  active_route_id: string;
  active_route_label: string;
  host_device_id: string;
  host_fingerprint: string;
  connected_clients: number;
  last_error: string;
}

interface IpcOptions {
  ipcFile: string;
  version: string;
  serviceMode: string;
  activity: ActivityTracker;
  status: () => HostStatus;
  reload: () => Promise<void>;
  shutdown: () => Promise<void>;
}

function send(response: ServerResponse, code: number, data: unknown) {
  response.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
  response.end(JSON.stringify(data));
}

class BadRequest extends Error {}

async function drainTimeout(request: IncomingMessage, query: URLSearchParams) {
  let raw = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 4096) throw new BadRequest();
  }
  const param = query.get("timeout_ms");
  if (param !== null && !/^\d+$/.test(param)) throw new BadRequest();
  let timeout = Number(param);
  if (raw.length) {
    let data;
    try { data = JSON.parse(raw); } catch { throw new BadRequest(); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new BadRequest();
    if ("timeout_ms" in data) timeout = data.timeout_ms;
  }
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 0x7fffffff) throw new BadRequest();
  return timeout;
}

export async function startIpcServer(options: IpcOptions) {
  if (!["windows_service", "user_daemon", "legacy_harness", "none"].includes(options.serviceMode)) {
    throw new Error("Unknown EVA Remote service mode");
  }
  const ipcFile = resolve(options.ipcFile);
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const started = performance.now();
  const activity = options.activity;
  let stopping = false;
  let reloading = false;
  let waiting = 0;

  // Only expose heartbeat fields. Never serialize a runtime or raw route.
  function status() {
    const current = options.status();
    const tasks = activity.snapshot();
    const busy = !tasks.can_update && !["disabled", "error"].includes(current.state);
    return {
      installed: true, service_mode: options.serviceMode, state: busy ? "busy" : current.state,
      remote_version: options.version,
      active_route_id: current.active_route_id, active_route_label: current.active_route_label,
      routes: current.routes.map(({ id, name, kind, realm_id, state, rtt_ms, active, online, reachable, last_error }) =>
        ({ id, name, kind, realm_id, state, rtt_ms, active, online, reachable, last_error })),
      host_device_id: current.host_device_id, host_fingerprint: current.host_fingerprint,
      connected_clients: current.connected_clients, ...tasks, last_error: current.last_error,
      pid: process.pid, uptime_sec: Math.floor((performance.now() - started) / 1000),
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const given = Buffer.from(request.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return send(response, 401, { error: "Unauthorized" });
    }
    if (stopping) return send(response, 503, { error: "Stopping" });
    const url = new URL(request.url!, "http://127.0.0.1");
    switch (`${request.method} ${url.pathname}`) {
      case "GET /status":
        return send(response, 200, status());
      case "POST /reload-config":
        if (reloading || waiting) return send(response, 409, { error: "Busy" });
        reloading = true;
        try {
          await options.reload();
          if (!stopping) activity.resume();
          return send(response, 200, status());
        } finally {
          reloading = false;
        }
      case "POST /drain": {
        const timeout = await drainTimeout(request, url.searchParams);
        if (reloading || stopping) return send(response, 409, { error: "Busy" });
        const abort = new AbortController();
        response.once("close", () => abort.abort());
        waiting++;
        try {
          return send(response, 200, await activity.drain(timeout, abort.signal));
        } finally {
          waiting--;
        }
      }
      case "POST /shutdown":
        stopping = true;
        response.once("close", () => {
          void options.shutdown().catch(() => { process.exitCode = 1; });
        });
        return send(response, 200, { ok: true });
      default:
        return send(response, 404, { error: "Unknown operation" });
    }
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    void handle(request, response).catch(error => {
      if (response.destroyed || response.headersSent) return;
      if (error instanceof BadRequest) return send(response, 400, { error: "Invalid request" });
      send(response, 500, { error: "Remote control operation failed" });
    });
  });
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Missing IPC port");
  }
  const port = address.port;
  let identity: BigIntStats;
  try {
    await writePrivateFile(ipcFile, JSON.stringify({
      port, token, pid: process.pid, started_at: new Date().toISOString(), version: options.version,
    }));
    identity = await stat(ipcFile, { bigint: true });
  } catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }
  let closing: Promise<void> | undefined;
  async function close() {
    stopping = true;
    const closed = new Promise<void>(done => server.close(() => done()));
    server.closeAllConnections();
    await closed;
    const current = await stat(ipcFile, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (current && current.dev === identity.dev && current.ino === identity.ino) await unlink(ipcFile);
  }
  return { port, close: () => (closing ??= close()) };
}
