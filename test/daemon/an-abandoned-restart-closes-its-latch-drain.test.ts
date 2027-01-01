import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import {
  currentReviewSignal, detachSweepAction, detachedSweepActionCount, drainDetachedSweepActions,
  inFlightReviewCount, trackInFlightReview,
} from "#src/lib/sweep.js";
import { assertLintClean } from "#src/lib/task-linter.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type RunResult = Awaited<ReturnType<DaemonDeps["runOne"]>>;
const minute = 60_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await flush();
  }
  assert.fail(message);
}

function latchedLane(t: TestContext) {
  assert.equal(inFlightReviewCount(), 0);
  assert.equal(detachedSweepActionCount(), 0);
  let cleanup = async () => {};
  t.after(async () => { await cleanup(); });
  const fixture = ownedFixtureDir(t, "t9813");
  const planPath = join(fixture.dir, "tasks.yaml");
  writeFileSync(planPath, ["A", "B"].map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  origin: architect\n  depends_on: ${id === "A" ? "[]" : "[A]"}\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const plan = loadPlan(planPath);
  for (const task of plan.tasks) assertLintClean(task);
  const epoch = Date.now();
  let nowMs = epoch;
  t.mock.method(Date, "now", () => nowMs);
  let stale = false;
  let stop: string | undefined;
  let pause: string | undefined;
  let reviewSignal: AbortSignal | undefined;
  const review = deferred<void>();
  const action = deferred<void>();
  void trackInFlightReview(async () => { reviewSignal = currentReviewSignal(); await review.promise; });
  detachSweepAction(action.promise, { actionKind: "fix-dispatch", taskId: "W1-T9813" });
  const lanes = new Map(["A", "B"].map(id => [id, deferred<RunResult>()]));
  const started: string[] = [];
  const merged = new Set<string>();
  const sleeps: Array<() => void> = [];
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const material = { stale: true as const, oldSha: "a".repeat(40), newSha: "b".repeat(40),
    staleSinceMs: epoch - 120 * minute,
    changes: [{ sha: "b".repeat(40), subject: "fix: update worker", files: ["src/lib/worker.ts"] }] };
  const daemon = runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs),
    readLedgerLines: () => [],
    refreshMerged: () => id => merged.has(id),
    checkFreshness: () => stale ? material : { stale: false },
    checkStop: () => stop,
    checkPause: () => pause,
    runOne: id => { started.push(id); return lanes.get(id)!.promise; },
    sleep: () => new Promise<void>(resolve => sleeps.push(resolve)),
    sleepUntilSweepWake: async () => { await new Promise<void>(resolve => sleeps.push(resolve)); return "timeout"; },
    sweepLight: async () => {},
    log: (step, extra = {}) => rows.push({ step, extra }),
  }, { freshnessMinLifetimeMs: 0, laneCount: 1, sweepWallClockBoundMs: 10 * minute });
  fixture.until(daemon);
  const step = (name: string) => rows.filter(row => row.step === name).map(row => row.extra);
  const tick = async () => {
    for (const wake of sleeps.splice(0)) wake();
    for (let i = 0; i < 50; i++) await flush();
  };
  const at = (minutes: number) => { nowMs = epoch + minutes * minute; };
  const settle = (id: string, verdict: RunResult["verdict"] = "merged") => {
    if (verdict === "merged") merged.add(id);
    lanes.get(id)!.resolve({ taskId: id, runId: `${id}-run`, merged: verdict === "merged", verdict, costUsd: 0 });
  };
  cleanup = async () => {
    stop = "test cleanup";
    review.resolve();
    action.resolve();
    for (const id of lanes.keys()) settle(id);
    for (let i = 0; i < 4; i++) await tick();
    await daemon;
    await drainDetachedSweepActions();
  };
  return {
    daemon, started, step, tick, at, settle, review, action,
    stop: () => { stop = "STOP requested"; },
    pause: () => { pause = "PAUSE requested: operator hold"; },
    resume: () => { stale = false; pause = undefined; },
    reject: () => lanes.get("A")!.reject(new Error("worker failed")),
    assertRunning: () => {
      assert.equal(reviewSignal?.aborted, false, "withdrawal does not cancel the review");
      assert.equal(inFlightReviewCount(), 1);
      assert.equal(detachedSweepActionCount(), 1);
    },
    latch: async (minutes: number, count = 1) => {
      at(minutes);
      stale = true;
      await tick();
      await tick();
      assert.equal(step("daemon.freshness_drain.started").length, count);
      assert.equal(step("daemon.freshness_drain.started")[count - 1]!.started_at, "latch");
    },
  };
}

function assertAbandoned(h: ReturnType<typeof latchedLane>, reason: string) {
  const started = h.step("daemon.freshness_drain.started");
  const abandoned = h.step("daemon.freshness_drain.abandoned");
  assert.equal(started.length, 1);
  assert.equal(abandoned.length, 1);
  assert.deepEqual(abandoned[0], { latched_at: started[0]!.latched_at, reason,
    in_flight_reviews_left: 1, detached_sweep_actions_left: 1, duration_ms: 3 * minute });
  assert.equal(h.step("daemon.freshness_drain.completed").length, 0);
  h.assertRunning();
}

test("W1-T9813: a stop after the latch closes the latch drain", async t => {
  const h = latchedLane(t);
  await h.tick();
  await waitFor(() => h.started.length === 1, "the lane never started");
  await h.latch(1);
  h.at(4);
  h.stop();
  h.settle("A");
  await h.tick();
  assertAbandoned(h, "stop");
  h.review.resolve();
  h.action.resolve();
  assert.equal((await h.daemon).stopReason, "stopped");
  assert.equal(h.step("daemon.freshness_drain.abandoned").length, 1);
});

test("W1-T9813: a pause after the latch closes the latch drain", async t => {
  const h = latchedLane(t);
  await h.tick();
  await waitFor(() => h.started.length === 1, "the lane never started");
  await h.latch(1);
  h.at(4);
  h.pause();
  h.settle("A");
  await h.tick();
  assertAbandoned(h, "pause");
  h.resume();
  for (let i = 0; i < 10 && !h.started.includes("B"); i++) await h.tick();
  assert.ok(h.started.includes("B"), "the pause never lifted");
  await h.latch(6, 2);
  h.at(8);
  h.review.resolve();
  h.action.resolve();
  await flush();
  h.settle("B");
  assert.equal((await h.daemon).stopReason, "stale");
  const [first, second] = h.step("daemon.freshness_drain.started");
  const completed = h.step("daemon.freshness_drain.completed");
  assert.notEqual(first!.latched_at, second!.latched_at);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.latched_at, second!.latched_at);
  assert.equal(completed[0]!.duration_ms, 2 * minute);
  assert.equal(h.step("daemon.freshness_drain.abandoned").length, 1);
});

test("W1-T9813: a restart that fires writes one completed row", async t => {
  const h = latchedLane(t);
  await h.tick();
  await waitFor(() => h.started.length === 1, "the lane never started");
  await h.latch(1);
  h.at(4);
  h.pause();
  h.settle("A");
  await h.tick();
  h.resume();
  for (let i = 0; i < 10 && !h.started.includes("B"); i++) await h.tick();
  assert.ok(h.started.includes("B"), "the pause never lifted");
  await h.latch(6, 2);
  h.at(8);
  h.review.resolve();
  h.action.resolve();
  await flush();
  h.settle("B");
  assert.equal((await h.daemon).stopReason, "stale");
  const [withdrawn, fired] = h.step("daemon.freshness_drain.started");
  const completed = h.step("daemon.freshness_drain.completed");
  const abandoned = h.step("daemon.freshness_drain.abandoned");
  assert.notEqual(withdrawn!.latched_at, fired!.latched_at);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.latched_at, fired!.latched_at);
  assert.equal(completed[0]!.duration_ms, 2 * minute);
  assert.equal(abandoned.filter(row => row.latched_at === fired!.latched_at).length, 0);
  assert.deepEqual(abandoned.map(row => ({ latched_at: row.latched_at, reason: row.reason })),
    [{ latched_at: withdrawn!.latched_at, reason: "pause" }]);
  for (const started of [withdrawn!, fired!]) {
    assert.equal([...completed, ...abandoned].filter(row => row.latched_at === started.latched_at).length, 1,
      "each latch has exactly one closing row after the restart fires");
  }
});

for (const reason of ["error", "blocked"] as const) {
  test(`W1-T9813: ${reason === "error" ? "an" : "a"} ${reason} return closes the latch drain`, async t => {
    const h = latchedLane(t);
    await h.tick();
    await waitFor(() => h.started.length === 1, "the lane never started");
    await h.latch(1);
    h.at(4);
    if (reason === "error") h.reject();
    else h.settle("A", "blocked_review");
    assert.equal((await h.daemon).stopReason, reason);
    assertAbandoned(h, reason);
  });
}
