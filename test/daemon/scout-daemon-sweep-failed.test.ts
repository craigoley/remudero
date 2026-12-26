/**
 * W1-T19108: a restart's exit waits for the full pass it finds running and for no other. Until this task a GitHub event or
 * the interval could start another pass once that one settled, seconds before the exit. The exit then closed the read plane
 * under it, and the ledger got `daemon.sweep.failed` with "read plane stopped": 6 of the 7 rows of 2026-12-19..26.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD, FRESHNESS_COALESCE_WINDOW_MS } from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import { detachSweepAction } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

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
    sweep: () => { const pass = deferred(); passes.push(pass); return pass.promise; },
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
  return { run, rows, passes, tick, turn, repair, steps,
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
