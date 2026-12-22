import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export class InstanceLockedError extends Error {
  readonly code = "ELOCKED";

  constructor() { super("Another EVA Remote host holds the instance lock"); }
}

function ownerState(path: string): "missing" | "dead" | "live" {
  let record;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw new InstanceLockedError();
  }
  const pid = record?.pid;
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) throw new InstanceLockedError();
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead";
    // EPERM or an unknown OS error does not prove the process has stopped.
  }
  return "live";
}

function publish(candidate: string, path: string, depth = 0): void {
  try {
    // Exclusive publication of a *complete* record. No contender sees an empty file.
    linkSync(candidate, path);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (ownerState(path) === "live" || depth >= 8) throw new InstanceLockedError();
  // Serialize stale recovery, then check the PID again. This guard is itself
  // recoverable if a process dies during recovery.
  const guard = path + ".reclaim";
  publish(candidate, guard, depth + 1);
  try {
    const state = ownerState(path);
    if (state === "live") throw new InstanceLockedError();
    if (state === "dead") unlinkSync(path);
    try {
      linkSync(candidate, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new InstanceLockedError();
      throw error;
    }
  } finally {
    unlinkSync(guard);
  }
}

export async function acquireInstanceLock(filename: string) {
  const path = resolve(filename);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const candidate = join(dir, `.eva-${randomUUID()}.lock`);
  writeFileSync(candidate, JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
    { flag: "wx", mode: 0o600 });
  const identity = statSync(candidate, { bigint: true });
  try {
    publish(candidate, path);
  } finally {
    unlinkSync(candidate);
  }
  let released = false;
  function release() {
    if (released) return;
    const current = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (current?.ino === identity.ino && current.dev === identity.dev) unlinkSync(path);
    released = true;
    process.off("exit", onExit);
  }
  function onExit() {
    try { release(); } catch { /* A later instance can reclaim the dead PID. */ }
  }
  process.once("exit", onExit);
  return { release: async () => release() };
}
