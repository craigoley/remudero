// W1-T15435: the daemon loop awaited its lifetime-pressure judging (a live-ledger read, filing history and an LLM
// judge per shard). On 2026-11-30 that held one settle 1,742,843 ms and a selection phase 60 min, so RESTART_REQUESTED
// and the freshness restart went unread. The judging now runs detached; a task in a running judge is not sent again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";

import { createDetachedLifetimePressure, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, inFlightReviewCount, runSweepLightPass, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { loadPlan } from "#src/lib/plan.js";
import type { Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { currentReviewSignal, trackInFlightReview } from "#src/lib/sweep.js";

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const result = (id: string): RunResult => ({ taskId: id, runId: id, merged: false, verdict: "no_pr", costUsd: 0 });

/** A daemon whose pressured tasks' judgings each wait on their own deferred; `pressured` names who is signaled. */
function harness(opts: { pressured: Set<string>; ids?: readonly string[]; expedite?: boolean; judge?: (ids: string[]) => Promise<void>;
  extra?: (rows: ReadonlyArray<Record<string, unknown>>) => Partial<DaemonDeps>; laneCount?: number; max?: number; boundMs?: number }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15435-`));
  scratch.push(root);
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, (opts.ids ?? ["A", "B"]).map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n` +
    (opts.expedite && opts.pressured.has(id) ? "  expedite: an operator ruling\n" : "")).join(""));
  const rows: Array<Record<string, unknown>> = [];
  const judgings: Array<{ ids: string[]; done: ReturnType<typeof deferred<void>>; atRow: number }> = [];
  const state = { stop: false, now: Date.now() };
  const deps: DaemonDeps = {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => state.stop ? "cleanup" : undefined,
    checkFreshness: () => ({ stale: false }),
    isLifetimeCapExceeded: (id) => opts.pressured.has(id),
    onLifetimePressure: async (tasks) => {
      const ids = tasks.map((task) => task.id).sort();
      const done = deferred<void>();
      judgings.push({ ids, done, atRow: rows.length });
      if (opts.judge) return opts.judge(ids);
      await done.promise;
    },
    now: () => new Date(state.now),
    sleep: async () => { state.now += 60_000; await delay(1); },
    runOne: async (id) => result(id),
    log: (step, extra) => { rows.push({ step, ...extra }); },
    ...opts.extra?.(rows),
  };
  const run = runDaemon(loadPlan(planPath), deps, { laneCount: opts.laneCount ?? 2, pollIntervalMs: 5, ...(opts.max === undefined ? {} : { max: opts.max }),
    ...(opts.boundMs === undefined ? {} : { sweepWallClockBoundMs: opts.boundMs }) });
  // The stop bound's timer is unref'd and a judge here waits on a bare promise, so nothing else holds the event loop
  // open while a run waits on its judging: this handle does, until the run returns.
  const keepAlive = setInterval(() => {}, 1_000);
  void run.finally(() => clearInterval(keepAlive)).catch(() => {});
  const ticks = () => rows.filter((row) => row.step === "daemon.tick").length;
  const stop = (): void => { state.stop = true; };
  const finish = async (): Promise<void> => {
    stop();
    for (const judging of judgings) judging.done.resolve();
    await run;
  };
  return { rows, judgings, ticks, stop, finish, run };
}

const waitFor = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 2000 && !done(); i++) await delay(2); };

test("W1-T15435 a tick does not wait for a running lifetime-pressure judge", async () => {
  // Every flush site calls the loop's one flush, which starts the judging and returns void: no site can await the
  // judge through it. The settle flush and the target-job reservation flush are driven here; the idle and the
  // governor-deferred selection flushes in the two tests after it, whose titles extend this one.
  const h = harness({ pressured: new Set(["A", "B"]) });
  try {
    await waitFor(() => h.judgings.length > 0);
    assert.deepEqual(h.judgings[0]!.ids, ["A", "B"], "the flush hands both pressured tasks to the judging");
    const ticksAtJudging = h.ticks();
    await waitFor(() => h.ticks() >= ticksAtJudging + 3);
    assert.ok(h.ticks() >= ticksAtJudging + 3, `the loop keeps ticking while the judging runs (${ticksAtJudging} -> ${h.ticks()})`);
  } finally {
    await h.finish();
  }
  // The target-job reservation flush (W1-T14600). Two run children that never settle hold two of three lanes. A
  // reservation tick admits no core task (its budget leaves the job's lane free), so it selects nothing and signals no
  // pressure itself: what its flush judges was signaled by an earlier tick that did not flush. Tick 1 is such a tick: a
  // WIP-only hold opens it to the expedited tasks A and B, both signaled and both skipped for their open PRs, and an
  // empty expedite-only selection paces with no flush. From tick 2 a native target job is pending and the WIP limit is
  // 2, so each tick reserves the last lane for the job and flushes before it paces: the first one starts the judging of
  // A and B, which never settles, and the loop must keep reserving and pacing while it runs.
  const job = { taskId: "WRECK-T1", origin: "product:prd_w1t15435/pbuild_reserve", repo: "wreckterra" };
  const childrenRun = deferred<RunResult>();
  const child = (id: string) => ({ started: true, runId: `${id}-child`, taskId: id, dir: "/nonexistent", pid: 0, settled: childrenRun.promise,
    abort: async () => ({}), acknowledge: () => {} });
  const reserved = harness({ pressured: new Set(["A", "B"]), ids: ["A", "B", "CORE-A", "CORE-B"], expedite: true, laneCount: 3, extra: (rows) => {
    const firstTick = () => rows.filter((row) => row.step === "daemon.tick").length <= 1;
    return {
      adoptRunChildren: () => [child("CORE-A"), child("CORE-B")] as unknown as ReturnType<NonNullable<DaemonDeps["adoptRunChildren"]>>,
      isOpenPr: (id: string) => (id === "A" || id === "B" ? 7 : undefined),
      readExpeditePastWipHistory: async () => [],
      checkQueueGovernor: () => (firstTick()
        ? { deferred: true, tier: "growing", pressureHeld: false, measuredBound: 3, observedOpenCount: 3, wipLimit: 3 } : undefined),
      readQueueAdmission: () => ({ wipLimit: firstTick() ? 3 : 2, observedOpenCount: 0 }),
      pendingTargetJobs: () => (firstTick() ? [] : [job]),
      runTargetJob: async () => { throw new Error("no lane is free for the job"); },
      runOne: async () => { throw new Error("no core task is admitted"); },
    };
  } });
  const holds = () => reserved.rows.filter((row) => row.reserved_for_target_job === job.origin).length;
  try {
    await waitFor(() => reserved.judgings.length > 0);
    assert.deepEqual(reserved.judgings[0]?.ids, ["A", "B"], "reservation flush: it hands both pressured tasks to the judging");
    const startedAt = reserved.judgings[0]!.atRow;
    const tickHead = reserved.rows.slice(0, startedAt).map((row) => row.step).lastIndexOf("daemon.tick");
    const startingTick = reserved.rows.slice(tickHead, startedAt);
    assert.ok(startingTick.some((row) => row.step === "target_job.capacity_deferred" && row.reason === "no free lane")
      && startingTick.some((row) => row.reserved_for_target_job === job.origin),
      `positive control: the tick that started the judging reserved a lane for the job: ${JSON.stringify(startingTick.map((row) => row.step))}`);
    assert.ok(!startingTick.some((row) => row.step === "daemon.idle" || row.step === "dispatch.lifetime_pressure"),
      "positive control: that tick signaled no pressure and took no idle flush; the reservation flush started the judging");
    const at = holds();
    await waitFor(() => holds() >= at + 3);
    assert.ok(holds() >= at + 3, `reservation flush: the loop keeps reserving and pacing while the judging runs (${at} -> ${holds()})`);
    assert.equal(reserved.judgings.length, 1, "reservation flush: the running judging is not started again");
  } finally {
    childrenRun.resolve(result("CORE"));
    await reserved.finish();
  }
});

/** The judging starts at the flush the scenario reaches; the loop must keep ticking while it runs. */
async function keepsTicking(h: ReturnType<typeof harness>, progress: () => number, why: string): Promise<void> {
  try {
    await waitFor(() => h.judgings.length > 0);
    assert.deepEqual(h.judgings[0]!.ids, ["A", "B"], `${why}: the flush hands both pressured tasks to the judging`);
    const at = progress();
    await waitFor(() => progress() >= at + 3);
    assert.ok(progress() >= at + 3, `${why}: the loop keeps passing this flush while the judging runs (${at} -> ${progress()})`);
    assert.equal(h.judgings.length, 1, `${why}: the running judging is not started again`);
  } finally {
    await h.finish();
  }
}

test("W1-T15435 a tick does not wait for a running lifetime-pressure judge started at the idle selection flush", async () => {
  // Every task has an open PR: nothing is dispatched, so the nothing-runnable flush starts the judging.
  const h = harness({ pressured: new Set(["A", "B"]), extra: () => ({ isOpenPr: () => 7, runOne: async () => { throw new Error("nothing is dispatched"); } }) });
  await keepsTicking(h, () => h.rows.filter((row) => row.step === "dispatch.skipped" && row.reason === "open-pr").length, "idle flush");
});

test("W1-T15435 a tick does not wait for a running lifetime-pressure judge started at the governor-deferred selection flush", async () => {
  // The tick's gate reading admits, and the fresh per-candidate reading defers: no candidate is admitted.
  let reads = 0;
  const h = harness({ pressured: new Set(["A", "B"]), extra: () => ({
    checkQueueGovernor: () => (++reads % 2 === 0 ? { deferred: true, observedOpenCount: 23, wipLimit: 20 } : undefined),
    runOne: async () => { throw new Error("nothing is admitted"); },
  }) });
  await keepsTicking(h, () => reads, "governor-deferred flush");
});

const task = (id: string) => ({ id, title: id, repo: "remudero", type: "implement", verify: "auto", depends_on: [], status: "queued" }) as unknown as Task;

/** The flush the loop calls, over a hook whose every call waits on its own deferred. */
function detached() {
  const calls: Array<{ ids: string[]; done: ReturnType<typeof deferred<void>> }> = [];
  const rows: Array<Record<string, unknown>> = [];
  const pressure = createDetachedLifetimePressure(async (tasks) => {
    const done = deferred<void>();
    calls.push({ ids: tasks.map((t) => t.id).sort(), done });
    await done.promise;
  }, (step, extra) => { rows.push({ step, ...extra }); });
  const pending = new Map<string, Task>();
  const signal = (...ids: string[]) => { for (const id of ids) pending.set(id, task(id)); };
  return { calls, rows, pressure, pending, signal };
}

test("W1-T15435 a task signaled while its judge runs is judged once and again by the next flush", async () => {
  const d = detached();
  d.signal("A", "B");
  const first = d.pressure.flush(d.pending);
  assert.deepEqual(d.calls.map((c) => c.ids), [["A", "B"]]);
  d.signal("A", "B");
  assert.equal(d.pressure.flush(d.pending), undefined, "a task already being judged is not sent to a second judge");
  assert.equal(d.calls.length, 1);
  assert.deepEqual([...d.pending.keys()].sort(), ["A", "B"], "the re-signaled tasks stay pending");
  d.calls[0]!.done.resolve();
  await first;
  assert.deepEqual([...d.pressure.judging], [], "a settled run frees its tasks");
  const second = d.pressure.flush(d.pending);
  assert.deepEqual(d.calls.map((c) => c.ids), [["A", "B"], ["A", "B"]], "the next flush after the run settles judges them");
  d.calls[1]!.done.resolve();
  await second;
});

test("W1-T15435 pressure signaled during a running judge is judged by the next flush", async () => {
  const d = detached();
  d.signal("A");
  const first = d.pressure.flush(d.pending);
  d.signal("A", "B");
  const second = d.pressure.flush(d.pending);
  assert.deepEqual(d.calls.map((c) => c.ids), [["A"], ["B"]], "B is judged while A's judging still runs, and A is not sent again");
  assert.deepEqual([...d.pending.keys()], ["A"], "A waits for its own run to settle, none lost");
  for (const call of d.calls) call.done.resolve();
  await Promise.all([first, second]);
});

test("W1-T15435 a detached lifetime-pressure judge that throws still writes its failed row", async () => {
  const h = harness({ pressured: new Set(["A", "B"]), judge: async () => { await delay(5); throw new Error("judge refused"); } });
  try {
    await waitFor(() => h.rows.some((row) => row.step === "dispatch.lifetime_pressure.failed"));
  } finally {
    await h.finish();
  }
  // Every judge run threw: once the loop has stopped and the runs settled, each wrote exactly one failed row naming its tasks.
  await waitFor(() => h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed").length === h.judgings.length);
  const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
  assert.ok(h.judgings.length >= 1, "positive control: the judge ran");
  assert.equal(failed.length, h.judgings.length, `one failed row per failed judge run (${failed.length} rows, ${h.judgings.length} runs)`);
  for (const row of failed) {
    assert.deepEqual([...(row.tasks as string[])].sort(), ["A", "B"]);
    assert.equal(row.error, "judge refused");
  }
  // A bounded run (`rmd daemon --max 1`) whose judge rejects only after the loop has reached its bound: the CLI exits
  // once runDaemon returns (src/lib/flush-exit.ts), so the run returns only after the failed row is written.
  let rejected = false;
  const bounded = harness({ pressured: new Set(["A"]), max: 1, judge: async () => { await delay(50); rejected = true; throw new Error("judge refused late"); } });
  assert.equal((await bounded.run).stopReason, "max_reached", "positive control: the bound ended the run");
  assert.ok(rejected, "runDaemon returned only after the late judge settled");
  assert.deepEqual(bounded.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed").map((row) => [row.tasks, row.error]),
    [[["A"], "judge refused late"]], "the late failure is reported before the run returns");
  // A judge that outlives the stop bound and rejects afterwards, while the process lives on (the review drain keeps it
  // up after STOP): the bound names that invocation once, and its own late rejection writes no second row. Driven for a
  // bounded run and for an operator STOP.
  for (const end of ["max", "stop"] as const) {
    const late = deferred<void>();
    let lateRejected = false;
    const outlived = harness({ pressured: new Set(["A"]), boundMs: 20, ...(end === "max" ? { max: 1 } : {}),
      judge: () => late.promise.then(() => { lateRejected = true; throw new Error("judge refused after the bound"); }) });
    if (end === "stop") {
      await waitFor(() => outlived.judgings.length > 0);
      await outlived.finish();
    }
    assert.equal((await outlived.run).stopReason, end === "max" ? "max_reached" : "stopped", `${end}: positive control: the run ended`);
    assert.equal(outlived.judgings.length, 1, `${end}: positive control: one judge invocation`);
    late.resolve();
    await waitFor(() => lateRejected);
    await delay(20);
    assert.ok(lateRejected, `${end}: positive control: the judge rejected after the run returned`);
    const outlivedRows = outlived.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
    assert.deepEqual(outlivedRows.map((row) => [row.tasks, row.error]), [[["A"], "still judging at the 20 ms stop bound; left unjudged"]],
      `${end}: exactly one failed row for one judge invocation`);
  }
});

test("W1-T15435 a detached lifetime-pressure judge that throws during STOP drain still writes its failed row", async () => {
  const pending = deferred<void>();
  const h = harness({ pressured: new Set(["A", "B"]), judge: () => pending.promise });
  try {
    await waitFor(() => h.judgings.length > 0);
    assert.equal(h.judgings.length, 1, "positive control: one detached judge is pending");
    h.stop();
    await waitFor(() => h.rows.some((row) => row.step === "daemon.stop"));
    assert.equal(h.rows.some((row) => row.step === "dispatch.lifetime_pressure.failed"), false);
    pending.reject(new Error("judge refused during STOP drain"));
    const summary = await h.run;
    assert.equal(summary.stopReason, "stopped", "the daemon completes its STOP path");
    const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
    assert.equal(failed.length, 1, "the throwing detached judge writes exactly one failed row");
    assert.deepEqual([...(failed[0]!.tasks as string[])].sort(), ["A", "B"], "the row names every judged task");
    assert.equal(failed[0]!.error, "judge refused during STOP drain");
  } finally {
    await h.finish();
  }
});

test("W1-T15435 STOP closes refills promptly but drains reviews after the admitting sweep settles", async () => {
  const pass = deferred<void>();
  const review = deferred<void>();
  let reviewAborted = false;
  let passStarted = false;
  const boundMs = 200;
  const h = harness({ pressured: new Set(), boundMs, extra: () => ({
    sweep: async () => {
      passStarted = true;
      await pass.promise;
    },
  }) });
  void trackInFlightReview(async () => {
    currentReviewSignal()?.addEventListener("abort", () => { reviewAborted = true; review.resolve(); }, { once: true });
    await review.promise;
  }, { taskId: "W1-T5491", prNumber: 15491 });
  try {
    await waitFor(() => passStarted);
    assert.ok(passStarted, "positive control: the admitting sweep started");
    h.stop();
    await waitFor(() => h.rows.some((row) => row.step === "daemon.stop"));
    await delay(boundMs / 4);
    assert.equal(reviewAborted, false, "STOP has closed refills but has not started the review drain during its pass");
    assert.equal(await Promise.race([h.run.then(() => true), delay(0).then(() => false)]), false,
      "STOP continues to wait for the admitting sweep");
    review.resolve();
    pass.resolve();
    assert.equal((await h.run).stopReason, "stopped");
    assert.equal(reviewAborted, false, "the review settled normally after the pass and before the drain bound");
  } finally {
    review.resolve();
    pass.resolve();
    await h.finish();
  }
});

test("W1-T15435 a bounded run waits for a detached judge that rejects after the loop returns", async () => {
  // `rmd daemon --max 1`: B's run reaches the bound while A's judging is still running. The CLI exits as soon as
  // runDaemon returns (src/lib/flush-exit.ts), so the summary must not return before the judge has settled and reported.
  let rejected = false;
  const h = harness({ pressured: new Set(["A"]), max: 1, judge: async () => { await delay(50); rejected = true; throw new Error("judge refused late"); } });
  const summary = await h.run;
  assert.equal(summary.stopReason, "max_reached", "positive control: the bound ended the run");
  assert.ok(h.judgings.length >= 1, "positive control: the judge was started");
  assert.ok(rejected, "runDaemon returned only after the judge settled");
  const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
  assert.equal(failed.length, 1, "its failed row is written before the run returns");
  assert.deepEqual(failed[0]!.tasks, ["A"]);
  assert.equal(failed[0]!.error, "judge refused late");
});

test("W1-T15435 a bounded run names a judge still running at the stop bound instead of hanging on it", async () => {
  const never = new Promise<void>(() => {});
  const h = harness({ pressured: new Set(["A"]), max: 1, boundMs: 20, judge: () => never });
  const summary = await h.run;
  assert.equal(summary.stopReason, "max_reached");
  const failed = h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed");
  assert.equal(failed.length, 1, "the outlived judging is reported once");
  assert.deepEqual(failed[0]!.tasks, ["A"]);
  assert.equal(failed[0]!.error, "still judging at the 20 ms stop bound; left unjudged");
});

test("W1-T15435 no console PR action starts while a stop waits for a detached judge", async () => {
  // Host review 2026-12-01: the judge wait ran before the stop closed the PR action pump, so a review the Console
  // queued after `rmd stop` (POST /v1/pr-actions) started during the wait. The pump closes first, then the wait.
  let release!: () => void;
  let judgeStarted = false;
  const started: number[] = [];
  const h = harness({
    pressured: new Set(["A"]),
    judge: () => { judgeStarted = true; return new Promise<void>((resolve) => { release = resolve; }); },
    // The review is queued only once the daemon has recorded its stop, as `rmd stop` then a Console POST would.
    extra: (rows) => ({
      pendingPrActions: () => rows.some((row) => row.step === "daemon.stop") ? [{ action: "review", prNumber: 4242, origin: "console", requestedAt: new Date().toISOString() }] as never : [],
      runPrAction: async (request: { prNumber: number }) => { started.push(request.prNumber); return { outcome: "completed" as const }; },
      clearPrAction: () => {},
    }) as Partial<DaemonDeps>,
  });
  await waitFor(() => judgeStarted);
  assert.ok(judgeStarted, "positive control: the judge is running when the stop arrives");
  const done = h.finish().then(() => true);
  // The stop is waiting on the judge: give a live pump many intervals to pick up the queued review.
  await waitFor(() => h.rows.some((row) => row.step === "daemon.stop"));
  await delay(100);
  assert.ok(h.rows.some((row) => row.step === "daemon.stop"), "positive control: the stop was recorded");
  assert.equal(await Promise.race([done, delay(0).then(() => false)]), false, "positive control: the stop is still waiting on the judge");
  release();
  await done;
  assert.deepEqual(started, [], "the review queued after the stop never started");
  assert.equal(h.rows.some((row) => row.step === "console.pr_action_started"), false);
});

test("W1-T15435 a review settling while a stop waits for a detached judge starts no new review", async (t) => {
  // Host review 2026-12-01 (C4): after `rmd stop` with a judge pending, the summary waited on the judge before the stop
  // drain closed review refills, so a review settling in that wait refilled its lane and started a review the exit then
  // lost. Four green PRs and two review lanes: reviews 1 and 2 run in this daemon process when the stop arrives.
  const state = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15435-refill-`));
  scratch.push(state);
  const now = Date.now();
  const prs: OpenPrView[] = [1, 2, 3, 4].map((n) => ({
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`, headSha: `head-${n}`, reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: new Date(now - (10 - n) * 60_000).toISOString(), lastActivityAt: new Date(now - n * 60_000).toISOString(),
  }));
  const gates = new Map(prs.map((pr) => [pr.prNumber, deferred<void>()]));
  const started: number[] = [];
  const finished: number[] = [];
  const sweepRows: Array<Record<string, unknown>> = [];
  const sweepDeps: SweepDeps = {
    ledgerPath: join(state, "ledger.ndjson"), runId: "w1-t15435-refill", now: () => now,
    readLedger: () => [], appendLine: (_path, row) => { sweepRows.push(row); }, readActiveWorkerCount: () => 0,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (pr) => { started.push(pr.prNumber); await gates.get(pr.prNumber)!.promise; finished.push(pr.prNumber); },
  };
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await drainInFlightReviews({ boundMs: 1_000 });
  });
  let judgeStarted = false;
  const judge = deferred<void>();
  const h = harness({ pressured: new Set(["A"]), judge: async () => {
    judgeStarted = true;
    await judge.promise;
    throw new Error("judge refused after the stop");
  } });
  await waitFor(() => judgeStarted);
  assert.ok(judgeStarted, "positive control: the judge is running when the stop arrives");
  await runSweepLightPass(prs, sweepDeps, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 1, reviewLaneMax: 2 });
  await waitFor(() => started.length === 2);
  assert.deepEqual(started, [1, 2], "positive control: the light pass admitted two reviews before the stop");
  let returned = false;
  const stopped = h.run.then((summary) => { returned = true; return summary; });
  h.finish().catch(() => {});
  await waitFor(() => h.rows.some((row) => row.step === "daemon.stop"));
  assert.ok(h.rows.some((row) => row.step === "daemon.stop"), "positive control: the stop was recorded");
  // Review 1 settles while the stop waits on the judge: its freed lane must not take review 3.
  gates.get(1)!.resolve();
  await waitFor(() => finished.includes(1));
  for (let i = 0; i < 20; i++) await delay(1);
  assert.deepEqual(finished, [1], "positive control: review 1 settled during the wait");
  assert.equal(returned, false, "positive control: the stop is still waiting on the judge");
  assert.deepEqual(started, [1, 2], "no review starts after the stop");
  assert.deepEqual(sweepRows.filter((row) => row.step === "sweep.review_refilled"), [], "no sweep.review_refilled row after the stop");
  // The judge throws; the in-flight review 2 still drains, and the stop returns.
  judge.resolve();
  await waitFor(() => h.rows.some((row) => row.step === "dispatch.lifetime_pressure.failed"));
  gates.get(2)!.resolve();
  const summary = await stopped;
  assert.equal(summary.stopReason, "stopped", "positive control: the operator stop ended the run");
  assert.deepEqual(finished, [1, 2], "the in-flight review drained normally");
  assert.equal(inFlightReviewCount(), 0);
  assert.deepEqual(started, [1, 2], "no review started at any point after the stop");
  assert.deepEqual(h.rows.filter((row) => row.step === "dispatch.lifetime_pressure.failed").map((row) => [row.tasks, row.error]),
    [[["A"], "judge refused after the stop"]], "the judge's throw still writes exactly one failed row naming its tasks");
});
