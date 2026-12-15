import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { childGardenPassSpawn } from "#src/lib/garden-registry.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Only a real child pid: kill(0) and kill(-n) signal a whole process group, the test runner's own included. */
const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** Wait for the pass's pid; never return 0, which kill() reads as the whole process group. */
async function passPid(pidFile: string): Promise<number> {
  for (let waited = 0; waited < 15_000; waited += 20) {
    const pid = existsSync(pidFile) ? Number((await readFile(pidFile, "utf8")).trim()) : 0;
    if (Number.isInteger(pid) && pid > 0) return pid;
    await sleep(20);
  }
  throw new Error(`no pid in ${pidFile}`);
}

/** Admission off: the probe spawns its pass at once. */
const ADMISSION_OFF = { mode: "off" as const, hostReserveMib: 0, containerReserveMib: 0, swapInPagesPerSecMax: 0, psiSomeAvg10Max: 0,
  psiFullAvg10Max: 0, serveColdStartReserveMib: 0, uncertaintyMarginMib: 0, daemonGrowthUnmeasuredMib: 0,
  daemonGrowthMinSamples: 0, staleReadingMs: 0 };

/** A pass that writes its pid (by rename, so the file never exists empty), then blocks its own event loop for 20 s, as a pass running synchronous git reads does.
 *  It blocks in Atomics.wait, so a pass nothing ends idles out instead of spinning a core beside the suite's others. */
async function blockingPass(root: string): Promise<{ pass: string; pidFile: string }> {
  const pidFile = join(root, "child.pid");
  const pass = join(root, "pass.mjs");
  await writeFile(pass, `import { renameSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile + ".tmp")}, String(process.pid));
renameSync(${JSON.stringify(pidFile + ".tmp")}, ${JSON.stringify(pidFile)});
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
`);
  return { pass, pidFile };
}

async function scratch(t: TestContext, prefix: string): Promise<{ root: string; pids: number[] }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const pids: number[] = [];
  t.after(async () => {
    for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
    await rm(root, { recursive: true, force: true });
  });
  return { root, pids };
}

async function ended(pid: number): Promise<boolean> {
  for (let waited = 0; alive(pid) && waited < 5_000; waited += 50) await sleep(50);
  return !alive(pid);
}

/** A daemon stand-in: it starts one garden pass through the production spawn, waits until the pass is running, then
 *  exits. Every wait is bounded and a stand-in past its bound is SIGKILLed, so the probe cannot outlive its test. */
async function daemonThatExitsMidPass(t: TestContext): Promise<{ childPid: number; parentExit: number | null }> {
  const { root, pids } = await scratch(t, "rmd-garden-orphan-");
  const { pass, pidFile } = await blockingPass(root);
  const registry = pathToFileURL(join(REPO_ROOT, "src/lib/garden-registry.ts")).href;
  const daemon = join(root, "daemon.mjs");
  await writeFile(daemon, `import { existsSync } from "node:fs";
const { childGardenPassSpawn } = await import(${JSON.stringify(registry)});
const spawnPass = childGardenPassSpawn({ execArgv: [], entry: ${JSON.stringify(pass)}, cwd: ${JSON.stringify(root)},
  root: ${JSON.stringify(root)}, reserve: () => undefined, admission: { policy: () => (${JSON.stringify(ADMISSION_OFF)}) },
  log: () => {} });
void spawnPass("ci-friction", [], { stopped: false, passId: "orphan-probe" }).catch(() => {});
const until = Date.now() + 15_000;
while (!existsSync(${JSON.stringify(pidFile)})) {
  if (Date.now() > until) process.exit(3);
  await new Promise((done) => setTimeout(done, 20));
}
process.exit(0);
`);
  const tsx = pathToFileURL(join(REPO_ROOT, "node_modules/tsx/dist/esm/index.mjs")).href;
  const parentExit = await new Promise<number | null>((done) => {
    execFile(process.execPath, ["--import", tsx, daemon], { cwd: root, timeout: 30_000, killSignal: "SIGKILL" }, (error) => {
      done(error ? (typeof error.code === "number" ? error.code : null) : 0);
    });
  });
  assert.ok(existsSync(pidFile), `the pass started before its daemon exited (stand-in exit ${parentExit})`);
  const childPid = await passPid(pidFile);
  pids.push(childPid);
  return { childPid, parentExit };
}

/** A run that hangs fails here with its output, rather than holding the flake screen to its job's cancel, which keeps no log. */
const BOUNDED = { timeout: 120_000 };

test("W1-T16903: a garden pass running when its daemon exits ends with the daemon", BOUNDED, async (t) => {
  const { childPid, parentExit } = await daemonThatExitsMidPass(t);
  assert.equal(parentExit, 0, "the daemon stand-in exited on its own");
  assert.equal(await ended(childPid), true, "no orphaned pass keeps running after its daemon is gone");
});

test("W1-T16903 criterion 2: a garden pass running when a SIGTERM stops its daemon ends with the daemon", BOUNDED, async (t) => {
  const { root, pids } = await scratch(t, "rmd-garden-sigterm-");
  const { pass, pidFile } = await blockingPass(root);
  const spawnPass = childGardenPassSpawn({ execArgv: [], entry: pass, cwd: root, root, reserve: () => undefined,
    admission: { policy: () => ADMISSION_OFF }, log: () => {} });
  const settled = spawnPass("ci-friction", [], { stopped: false, passId: "sigterm-probe" }).catch(() => null);
  const childPid = await passPid(pidFile);
  pids.push(childPid);

  // The daemon command's own SIGTERM path, with the re-raise captured: a death by that signal never fires "exit".
  const home = join(root, "home");
  const config = join(home, ".config", "remudero");
  const state = join(home, "Remudero");
  mkdirSync(config, { recursive: true });
  mkdirSync(join(state, "state"), { recursive: true });
  writeFileSync(join(config, "config.json"), JSON.stringify({ claudeBin: "/bin/true", root: state }));
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  utimesSync(home, new Date(), new Date());
  const reRaised: NodeJS.Signals[] = [];
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
      processKill: (_pid, signal) => {
        reRaised.push(signal);
        return true;
      },
      runDaemon: async () => {
        (process as EventEmitter).emit("SIGTERM", "SIGTERM");
        return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
      },
    });
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  }
  assert.deepEqual(reRaised, ["SIGTERM"], "the daemon re-raised its SIGTERM once");
  assert.equal(await ended(childPid), true, "no orphaned pass keeps running after a SIGTERM stops its daemon");
  await settled;
});
