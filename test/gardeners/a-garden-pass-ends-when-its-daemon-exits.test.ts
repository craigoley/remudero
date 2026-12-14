import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** A daemon stand-in: it starts one garden pass through the production spawn, waits until the pass is running, then
 *  exits. The pass blocks its own event loop, as a pass running synchronous git reads does. */
async function daemonThatExitsMidPass(t: TestContext): Promise<{ childPid: number; parentExit: number | null }> {
  const root = await mkdtemp(join(tmpdir(), "rmd-garden-orphan-"));
  const pids: number[] = [];
  t.after(async () => {
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    await rm(root, { recursive: true, force: true });
  });
  const pidFile = join(root, "child.pid");
  const pass = join(root, "pass.mjs");
  await writeFile(pass, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const until = Date.now() + 60_000;
while (Date.now() < until) { /* a synchronous history walk */ }
`);
  const registry = pathToFileURL(join(REPO_ROOT, "src/lib/garden-registry.ts")).href;
  const daemon = join(root, "daemon.mjs");
  await writeFile(daemon, `import { existsSync } from "node:fs";
const { childGardenPassSpawn } = await import(${JSON.stringify(registry)});
const policy = { mode: "off", hostReserveMib: 0, containerReserveMib: 0, swapInPagesPerSecMax: 0, psiSomeAvg10Max: 0,
  psiFullAvg10Max: 0, serveColdStartReserveMib: 0, uncertaintyMarginMib: 0, daemonGrowthUnmeasuredMib: 0,
  daemonGrowthMinSamples: 0, staleReadingMs: 0 };
const spawnPass = childGardenPassSpawn({ execArgv: [], entry: ${JSON.stringify(pass)}, cwd: ${JSON.stringify(root)},
  root: ${JSON.stringify(root)}, reserve: () => undefined, admission: { policy: () => policy }, log: () => {} });
void spawnPass("ci-friction", [], { stopped: false, passId: "orphan-probe" });
while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((done) => setTimeout(done, 20));
process.exit(0);
`);
  const tsx = pathToFileURL(join(REPO_ROOT, "node_modules/tsx/dist/esm/index.mjs")).href;
  const parentExit = await new Promise<number | null>((done) => {
    execFile(process.execPath, ["--import", tsx, daemon], { cwd: root, timeout: 30_000 }, (error) => {
      done(error ? (typeof error.code === "number" ? error.code : null) : 0);
    });
  });
  const childPid = Number(await readFile(pidFile, "utf8"));
  pids.push(childPid);
  return { childPid, parentExit };
}

test("W1-T16903: a garden pass running when its daemon exits ends with the daemon", async (t) => {
  const { childPid, parentExit } = await daemonThatExitsMidPass(t);
  assert.equal(parentExit, 0, "the daemon stand-in exited on its own");
  for (let waited = 0; alive(childPid) && waited < 5_000; waited += 50) await sleep(50);
  assert.equal(alive(childPid), false, "no orphaned pass keeps running after its daemon is gone");
});
