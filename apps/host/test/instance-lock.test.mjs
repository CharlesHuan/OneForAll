import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireInstanceLock, InstanceLockedError } from "../src/instance-lock.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const child = `
  import { acquireInstanceLock, InstanceLockedError } from "./src/instance-lock.ts";
  try {
    await acquireInstanceLock(process.argv[1]);
    process.stdout.write("held");
    process.stdin.once("data", () => process.exit(0));
  } catch (error) {
    if (!(error instanceof InstanceLockedError)) throw error;
    process.stdout.write("rejected");
  }
`;

test("exclusive lock rejects duplicate instances and survives a crash during stale recovery",
  { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(root, ".tmp-lock-"));
  const lock = join(dir, "host.lock");
  const children = [];
  t.after(async () => {
    for (const { proc, exit } of children) {
      proc.kill();
      await exit;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const first = await acquireInstanceLock(lock);
  const record = JSON.parse(await readFile(lock, "utf8"));
  assert.equal(record.pid, process.pid);
  assert.ok(Date.parse(record.started_at));
  await assert.rejects(acquireInstanceLock(lock), InstanceLockedError);
  await first.release();
  await first.release();
  assert.deepEqual(await readdir(dir), []);

  const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(dead.status, 0);
  const stale = JSON.stringify({ pid: dead.pid, started_at: new Date().toISOString() });
  await writeFile(lock, stale);
  await writeFile(lock + ".reclaim", stale);
  function contender() {
    const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", child, lock],
      { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(proc, "exit");
    children.push({ proc, exit });
    return once(proc.stdout, "data").then(([data]) => ({ proc, exit, result: data.toString() }));
  }
  const contenders = await Promise.all(Array.from({ length: 4 }, contender));
  assert.deepEqual(contenders.map(c => c.result).sort(), ["held", "rejected", "rejected", "rejected"]);
  const owner = contenders.find(c => c.result === "held");
  assert.equal(JSON.parse(await readFile(lock, "utf8")).pid, owner.proc.pid);
  owner.proc.stdin.end("stop");
  assert.equal((await owner.exit)[0], 0);
  assert.equal(existsSync(lock), false);

  const crashed = await contender();
  assert.equal(crashed.result, "held");
  crashed.proc.kill("SIGKILL");
  await crashed.exit;
  const recovered = await acquireInstanceLock(lock);
  await recovered.release();
  assert.deepEqual(await readdir(dir), []);
});
