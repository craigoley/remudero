import assert from "node:assert/strict";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getPriority, setPriority } from "node:os";
import { join } from "node:path";
import test, { afterEach, type TestContext } from "node:test";
import { atLoopPriority, DAEMON_CHILD_NICENESS, daemonChildNiceness, lowerDaemonChild } from "#src/lib/daemon-child-priority.js";
import { daemonBoot } from "#src/lib/daemon.js";
import { spawnStandbyDaemon } from "#src/lib/daemon-handoff.js";
import { startReadPlaneTelemetry } from "#src/lib/read-plane.js";
import { RUN_CHILD_NICENESS } from "#src/lib/run-child.js";
import { installedSpawnHelper, installSpawnHelper, runRouted, startSpawnHelper } from "#src/lib/spawn-helper.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

// A test host may run this suite at a lowered priority already (a review's proofs do), and nothing here may raise it.
const LOOP = getPriority();
const LOWERED = Math.max(LOOP, DAEMON_CHILD_NICENESS);
/** Waits for a line on its stdin before it looks, so the lowering, which follows the start, is always done. */
const REPORT = `process.stdin.once("data", () => { const { readdirSync } = require("node:fs"); const { getPriority } = require("node:os");
  console.log(JSON.stringify([...new Set(readdirSync("/proc/self/task").map((id) => getPriority(Number(id))))])); process.exit(0); });`;

const linux = { skip: process.platform === "linux" ? false : "reads /proc" };

/** The priorities of every thread a started child has, once it has loaded. */
async function prioritiesOf(child: ChildProcess): Promise<number[]> {
  let out = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  const closed = new Promise((resolve) => child.on("close", resolve));
  child.stdin!.write("go\n");
  await closed;
  return JSON.parse(out) as number[];
}
const started: ChildProcess[] = [];
const node = (): ChildProcess => {
  const child = spawn(process.execPath, ["-e", REPORT], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, NODE_V8_COVERAGE: "" } });
  started.push(child);
  return child;
};
// A failed assertion must not leave a child waiting for its line: it would hold the test run open.
afterEach(() => { for (const child of started.splice(0)) child.kill("SIGKILL"); });

/** A program called `name` that reports its own priority as every other child here does. */
function named(t: TestContext, name: string): string {
  const file = join(ownedFixtureDir(t, "rmd-child-priority").dir, name);
  writeFileSync(file, `#!/bin/sh\nread -r line\nexec "${process.execPath}" -p 'require("node:os").getPriority()'\n`);
  chmodSync(file, 0o755);
  return file;
}
const reported = async (file: string): Promise<number> => Number((await runRouted({ file, input: "go\n", env: { ...process.env, NODE_V8_COVERAGE: "" } })).stdout);

test("W1-T18527 criterion 1: a child the daemon's loop starts runs below the loop, with every thread it has", linux, async (t) => {
  assert.equal(DAEMON_CHILD_NICENESS, RUN_CHILD_NICENESS, "level with the builds and reviews the daemon starts");
  const root = ownedFixtureDir(t, "rmd-child-priority-daemon").dir;
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "tasks.yaml"), "[]\n");
  let inDaemon: number[] | undefined;
  await daemonCommand(["--allow-self-target", "--plan", join(root, "tasks.yaml"), "--max", "0"], {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, startGithubAppRefresh: () => ({ armed: false }),
    applyMemoryPolicy: () => ({ heap_growing_percent: 10 }), checkPause: () => undefined, checkStop: () => undefined,
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    readRunChildMode: () => "off", buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    startGitCredentialSocket: async () => undefined, startMemoryCensus: () => () => {},
    startReadPlane: () => ({ read: async () => { throw new Error("read refused by fixture"); }, stop: async () => {} }),
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    runDaemon: async () => {
      inDaemon = await prioritiesOf(node());
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.deepEqual(inDaemon, [LOWERED], "a child of the real daemon command");
  const telemetry = startReadPlaneTelemetry({ onChildStarted: lowerDaemonChild });
  try {
    assert.deepEqual(await prioritiesOf(node()), [LOWERED], "a spawned child");
    assert.deepEqual(await prioritiesOf(execFile(process.execPath, ["-e", REPORT], { env: { ...process.env, NODE_V8_COVERAGE: "" } })), [LOWERED],
      "a child of execFile");
  } finally { telemetry.stop(); }
  assert.deepEqual(await prioritiesOf(node()), [LOOP], "with the meter stopped, a child is left alone again");

  // The threads a child already has when the daemon gets to it are lowered too.
  const late = node();
  await new Promise((resolve) => setTimeout(resolve, 300));
  lowerDaemonChild(late.pid, process.execPath);
  assert.deepEqual(await prioritiesOf(late), [LOWERED]);
});

test("W1-T18527 criterion 2: a child the spawn helper starts for the daemon runs below the loop", linux, async (t) => {
  const before = installedSpawnHelper();
  t.after(() => { installedSpawnHelper()?.stop(); installSpawnHelper(before); });
  installSpawnHelper(undefined);
  await daemonBoot(() => {}, {});
  assert.ok(installedSpawnHelper(), "the daemon's boot starts the helper");
  assert.equal(await reported(named(t, "retro")), LOWERED);
  assert.equal(await reported(named(t, "gh")), LOOP, "gh is a read a pass awaits");
});

test("W1-T18527 criterion 3: the children the loop waits for keep its priority", linux, async (t) => {
  assert.deepEqual(["git", "/usr/bin/git", "gh", "node", "/usr/bin/claude"].map(daemonChildNiceness),
    [undefined, undefined, undefined, DAEMON_CHILD_NICENESS, DAEMON_CHILD_NICENESS]);
  const slot = join(ownedFixtureDir(t, "rmd-child-priority-slot").dir, "a");
  mkdirSync(join(slot, "bin"), { recursive: true });
  const seen = join(slot, "seen.txt");
  writeFileSync(join(slot, "bin", "rmd"), `#!/bin/sh\nsleep 0.3\n"${process.execPath}" -p 'require("node:os").getPriority()' > "${seen}"\n`);
  chmodSync(join(slot, "bin", "rmd"), 0o755);
  const telemetry = startReadPlaneTelemetry({ onChildStarted: lowerDaemonChild });
  try {
    const helper = startSpawnHelper();
    await helper.run({ file: "git", args: ["--version"] });
    assert.equal(getPriority(helper.pid!), LOOP, "the spawn helper");
    helper.stop();
    const standby = spawnStandbyDaemon(slot, [])({ dir: slot, sha: "a".repeat(40) }, "DAEMON-REAL-1");
    const deadline = Date.now() + 20_000;
    while (standby.exited() === undefined && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(Number(readFileSync(seen, "utf8")), LOOP, "a standby daemon");
    const sync = spawnSync(process.execPath, ["-p", "require('node:os').getPriority()"], { encoding: "utf8" });
    assert.equal(Number(sync.stdout), LOOP, "a synchronous child");
    assert.throws(() => atLoopPriority(() => { throw new Error("refused"); }), /refused/);
    assert.deepEqual(await prioritiesOf(node()), [LOWERED], "a start that threw leaves the rule as it was");
  } finally { telemetry.stop(); }
});

test("W1-T18527 criterion 4: a child already lower is never raised, and a child that ended is no error", linux, async () => {
  const housekeeping = node();
  setPriority(housekeeping.pid!, 19);
  lowerDaemonChild(housekeeping.pid, process.execPath);
  assert.equal(getPriority(housekeeping.pid!), 19);
  await prioritiesOf(housekeeping);
  assert.doesNotThrow(() => lowerDaemonChild(housekeeping.pid, process.execPath));
  assert.doesNotThrow(() => lowerDaemonChild(undefined, "node"));
  lowerDaemonChild(process.pid, process.execPath);
  assert.equal(getPriority(), LOOP, "the daemon never lowers itself");
});
