/**
 * W1-T19108: a restart's exit waits for the full pass it finds running and for no other. Until this task a GitHub event or
 * the interval could start another pass once that one settled, seconds before the exit. The exit then closed the read plane
 * under it, and the ledger got `daemon.sweep.failed` with "read plane stopped": 6 of the 7 rows of 2026-12-19..26.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon, type DaemonDeps, type ReviewAdmissionGate } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD, FRESHNESS_COALESCE_WINDOW_MS } from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { detachSweepAction } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { trackOpenSweepPasses } from "#src/cli/commands/daemon.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

type Row = { step: string; extra: Record<string, unknown> };
const windowMs = FRESHNESS_COALESCE_WINDOW_MS.value;
const stale = { stale: true as const, oldSha: "a".repeat(40), newSha: "b".repeat(40),
  changes: Array.from({ length: DEPLOY_RESTART_SCORE_THRESHOLD.value }, (_, index) => ({
    sha: index === 0 ? "b".repeat(40) : String(index).padStart(40, "e"), subject: "fix: refresh", files: ["src/lib/daemon.ts"],
  })) };

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

type Result = Awaited<ReturnType<DaemonDeps["runOne"]>>;

/**
 * A daemon whose one lane runs in a child process, as in production, so a decided restart prepares its exit while the
 * dispatch ticker still runs. A repair in flight holds the restart's drain open, and every full pass stays open until the
 * test ends it.
 */
async function restarting(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}sweep-failed-`));
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  let finishLane!: (result: Result) => void;
  const lane = new Promise<Result>((resolve) => { finishLane = resolve; });
  const repair = deferred();
  const sleeps: Array<ReturnType<typeof deferred>> = [];
  const passes: Array<ReturnType<typeof deferred>> = [];
  const rows: Row[] = [];
  const bounds: unknown[] = [];
  const epoch = Date.now();
  let nowMs = epoch;
  let isStale = false;
  let exited = false;
  const run = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    checkFreshness: () => (isStale ? stale : { stale: false }),
    refreshMerged: () => () => false,
    adoptRunChildren: () => [],
    runOne: (id, options) => {
      options?.onChild?.({ started: true, runId: `${id}-run`, dir: root, pid: 1, settled: lane, abort: async () => undefined as never });
      return lane;
    },
    sweep: (gate) => { bounds.push(gate?.boundMs); const pass = deferred(); passes.push(pass); return pass.promise; },
    sleep: () => { const wait = deferred(); if (exited) wait.resolve(); else sleeps.push(wait); return wait.promise; },
    log: (step, extra = {}) => { rows.push({ step, extra }); },
  }, { freshnessMinLifetimeMs: 0, laneCount: 1, max: 1, sweepRetriggerIntervalMs: 2 * windowMs });
  void run.finally(() => { exited = true; });
  const turn = async (): Promise<void> => { for (let i = 0; i < 12; i++) await flush(); };
  const tick = async (ageMs: number): Promise<void> => {
    nowMs = epoch + ageMs;
    for (const wait of sleeps.splice(0)) wait.resolve();
    await turn();
  };
  t.after(async () => {
    repair.resolve();
    for (const pass of passes) pass.resolve();
    finishLane({ taskId: "A", runId: "A-run", merged: true, verdict: "merged", costUsd: 0 });
    for (let i = 1; i <= 50 && !exited; i++) await tick(20 * windowMs + i);
    await run;
    rmSync(root, { recursive: true, force: true });
  });
  await turn();
  const steps = (step: string) => rows.filter((row) => row.step === step);
  return { run, rows, bounds, passes, tick, turn, repair, steps,
    decide: async () => {
      detachSweepAction(repair.promise, { actionKind: "fix-dispatch", taskId: "FIX", phase: "worker" });
      isStale = true;
      await tick(1);
      await tick(windowMs + 1);
      assert.ok(steps("daemon.freshness_decision").some(({ extra }) => extra.action === "restart"), "the restart is decided");
      assert.equal(steps("daemon.freshness_exit").length, 0, "the drain still holds the exit");
    } };
}

test("W1-T19108: daemon.sweep.failed no longer recurs", async (t) => {
  const h = await restarting(t);
  assert.equal(h.passes.length, 1, "the boot pass is running");
  await h.decide();
  h.passes[0]!.resolve();
  await h.turn();
  assert.equal(h.steps("daemon.sweep.settled").length, 1, "the pass the exit waits for has ended");

  await h.tick(4 * windowMs); // past the retrigger interval, with the exit prepared and its drain still open
  assert.deepEqual(h.steps("daemon.sweep.retrigger_held").map(({ extra }) => [extra.detail, extra.trigger]),
    [["a decided restart waits for no new full pass", "interval"]]);
  assert.equal(h.passes.length, 1, "no pass starts that the exit would not wait for");

  h.repair.resolve();
  await h.turn();
  assert.equal((await h.run).stopReason, "stale");
  // The command closes the read plane once the loop returns, which rejects the read of any pass still open.
  for (const pass of h.passes) pass.reject(new Error("read plane stopped"));
  await h.turn();
  assert.deepEqual(h.steps("daemon.sweep.failed"), []);
});

test("W1-T19108: the symptom is still recorded when its failure occurs", async (t) => {
  const h = await restarting(t);
  await h.decide();
  h.passes[0]!.reject(new Error("read plane stopped"));
  await h.turn();
  assert.deepEqual(h.steps("daemon.sweep.failed").map(({ extra }) => extra.error), ["read plane stopped"],
    "the pass the exit waits for still records its own failure");
});

test("W1-T19108: with no restart decided the interval still starts a full pass", async (t) => {
  const h = await restarting(t);
  h.passes[0]!.resolve();
  await h.turn();
  await h.tick(4 * windowMs);
  assert.equal(h.passes.length, 2);
  assert.deepEqual(h.steps("daemon.sweep.retrigger_held"), []);
});

/** The daemon command over a stand-in loop that starts one full pass and returns at once with `stopReason`. */
async function command(stopReason: "max_reached" | "blocked" | "error" | "stale") {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}open-pass-`));
  mkdirSync(join(root, "state"));
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const pass = deferred();
  let returned!: () => void;
  const loopReturned = new Promise<void>((resolve) => { returned = resolve; });
  let ended = false;
  const run = daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT,
    startGithubAppRefresh: () => ({ armed: false }), applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    buildSweepHook: () => () => pass.promise, buildSweepLightHook: () => async () => {},
    runDaemon: async (_plan, deps) => {
      void Promise.resolve(deps.sweep!()).catch(() => {});
      returned();
      return { attempted: [], merged: [], stopReason, costUsd: 0, ticks: 0 };
    },
  }).then((code) => { ended = true; return code; });
  await loopReturned;
  for (let i = 0; i < 20; i++) await flush();
  return { run, pass, ended: () => ended, lockHeld: () => existsSync(join(root, "state", "drain.lock")),
    cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

for (const stopReason of ["max_reached", "blocked", "error"] as const) {
  test(`W1-T19108: a run that ends with ${stopReason} closes nothing before its open pass has settled`, async () => {
    const h = await command(stopReason);
    assert.equal(h.ended(), false, "the command waits for the pass");
    assert.equal(h.lockHeld(), true, "and still holds the lock, so no other daemon starts beside that pass");
    if (stopReason === "error") h.pass.reject(new Error("the pass failed on its own")); else h.pass.resolve();
    await h.run;
    assert.equal(h.lockHeld(), false);
    h.cleanup();
  });
}

test("W1-T19108: a restart's exit does not wait for a pass its own decision left behind", async () => {
  const h = await command("stale");
  await h.run;
  assert.equal(h.lockHeld(), false);
  h.pass.resolve();
  h.cleanup();
});

test("W1-T19108: the wait for an open pass ends at its bound", async () => {
  const passes = trackOpenSweepPasses();
  void passes.track(() => new Promise<void>(() => {}))();
  let guard: NodeJS.Timeout | undefined;
  const held = new Promise<string>((resolve) => { guard = setTimeout(() => resolve("still held"), 5_000); });
  const outcome = await Promise.race([passes.settled(5).then(() => "let go"), held]);
  clearTimeout(guard);
  assert.equal(outcome, "let go", "a pass that never settles does not hold the command for good");
});

test("W1-T19108: the wait lasts as long as the open pass may run, not only the shorter policy bound", async () => {
  const passes = trackOpenSweepPasses();
  const pass = deferred();
  const gate: ReviewAdmissionGate = Object.assign(() => true, { boundMs: 60_000 });
  void passes.track((_gate?: ReviewAdmissionGate) => pass.promise)(gate);
  let waited = false;
  const wait = passes.settled(1).then(() => { waited = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(waited, false, "the policy bound is over and the pass still reads");
  pass.resolve();
  await wait;
});

test("W1-T19108: a full pass is told the bound it runs under", async (t) => {
  const h = await restarting(t);
  assert.equal(typeof h.bounds[0], "number");
  assert.deepEqual(h.bounds, h.steps("daemon.sweep.started").map(({ extra }) => extra.bound_ms));
});
