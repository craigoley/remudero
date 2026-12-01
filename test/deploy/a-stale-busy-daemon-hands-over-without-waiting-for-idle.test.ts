// test/deploy/a-stale-busy-daemon-hands-over-without-waiting-for-idle.test.ts — W1-T15401.
//
// Host census 11-16..11-30: merge to restart p50 124 min, p95 355, max 673; the ten longest were overnight merges that
// waited 9-11 h: busy with pressure under the limit, each waited for an idle moment that never came. Busy work the freshness
// drain waits out (an in-flight review, a detached fix round) no longer holds the restart when the blue-green handover's
// measured preconditions hold: the switch is on, the drain's prediction fits its limit, and the standby has headroom.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, test } from "node:test";

import { daemonHandoff, type HandoffPorts } from "#src/lib/daemon-handoff.js";
import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
// A namespace import lets runtime proofs exercise the base daemon even when the base lacks the W1-T15401 exports.
import * as judge from "#src/lib/deploy-judge.js";
import { loadPlan } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { detachSweepAction, trackInFlightReview } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const result = (id: string): RunResult => ({ taskId: id, runId: `${id}-run`, merged: false, verdict: "no_pr", costUsd: 0 });
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) { if (predicate()) return; await delay(2); }
  assert.fail(`never observed: ${what}`);
}

// A low-weight advance: a busy daemon defers it on pressure alone (W1-T14662's fixture change).
const STALE: Extract<DaemonFreshness, { stale: true }> = { stale: true, oldSha: "a".repeat(40), newSha: "b".repeat(40),
  changes: [{ sha: "b".repeat(40), subject: "feat: x", files: ["src/lib/inbox.ts"] }] };

/** Three measured reviews of one minute each, in the rows `reviewRunLengthsMs` reads. */
const REVIEW_HISTORY = [1, 2, 3].flatMap((pr) => [
  JSON.stringify({ ts: new Date(Date.UTC(2026, 10, 29, 1, pr * 5)).toISOString(), step: "sweep.review_started", pr_number: pr }),
  JSON.stringify({ ts: new Date(Date.UTC(2026, 10, 29, 1, pr * 5 + 1)).toISOString(), step: "review.posted",
    pr_url: `https://github.com/craigoley/remudero/pull/${pr}` }),
]);

/** The admitted cold-fallback case: twenty one-minute reviews and one fifteen-minute review. */
const LONG_REVIEW_HISTORY = Array.from({ length: 21 }, (_, index) => {
  const pr = index + 1;
  const started = Date.UTC(2026, 10, 29, 1, pr * 2);
  const duration = index === 20 ? 900_000 : 60_000;
  return [
    JSON.stringify({ ts: new Date(started).toISOString(), step: "sweep.review_started", pr_number: pr }),
    JSON.stringify({ ts: new Date(started + duration).toISOString(), step: "review.posted", pr_url: `https://github.com/craigoley/remudero/pull/${pr}` }),
  ];
}).flat();

type Row = { step: string } & Record<string, unknown>;
type HandoverObservations = { rows: Row[]; begun: string[] };

/**
 * The real daemon with two adoptable child lanes and one review in flight, under the handoff switch. Once both lanes
 * started, freshness reads `freshness`; returns every row and the shas `handoff.begin` was asked for.
 */
async function busyDaemon(input: {
  freshness: DaemonFreshness;
  /** Number of fresh reads to make with both lanes and the review in flight before returning `freshness`. */
  freshReadsBeforeAdvance?: number;
  switchOn?: boolean;
  history?: readonly string[];
  headroom?: { ok: boolean; detail: string };
  /** Each lane: an adoptable child (the default), a child adoption would refuse, or a run inside the daemon's process. */
  lanes?: Record<"A" | "B", "child" | "refused" | "in-process">;
  /** Waits for this before stopping, while the review is still in flight; default the first freshness decision. */
  settle?: (rows: Row[], begun: string[]) => boolean;
  restartRequest?: { origin: string; codeSha: string };
  scoreLimit?: number;
  reviewAgeMs?: number;
  releaseReviewOnDrain?: boolean;
}): Promise<HandoverObservations & { beforeAdvance?: HandoverObservations }> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15401-`));
  scratch.push(root);
  const path = join(root, "tasks.yaml");
  writeFileSync(path, (["A", "B"] as const).map((id) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""));
  const settles = new Map((["A", "B"] as const).map((id) => [id, deferred<RunResult>()]));
  const rows: Row[] = [];
  const begun: string[] = [];
  const started: string[] = [];
  let reading = false;
  let freshReads = 0;
  let beforeAdvance: HandoverObservations | undefined;
  let stop = false;
  let requestAvailable = input.restartRequest !== undefined;
  const review = deferred<void>();
  const nowMs = Date.now();
  void trackInFlightReview(review.promise, { taskId: "A", prNumber: 15401,
    ...(input.reviewAgeMs === undefined ? {} : { admittedAtMs: nowMs - input.reviewAgeMs }) });
  const run = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    ...(input.reviewAgeMs === undefined ? {} : { now: () => new Date(nowMs) }),
    refreshMerged: () => () => false,
    checkStop: () => stop ? "cleanup" : undefined,
    checkFreshness: () => {
      if (!reading) return { stale: false };
      if (input.freshReadsBeforeAdvance !== undefined) {
        if (freshReads++ < input.freshReadsBeforeAdvance) return { stale: false };
        beforeAdvance ??= { rows: [...rows], begun: [...begun] };
      }
      return input.freshness;
    },
    sleep: async () => { await delay(1); },
    readLedgerLines: () => input.history ?? [],
    runOne: (id, options) => {
      started.push(id);
      const settled = settles.get(id as "A" | "B")!.promise;
      if (input.lanes?.[id as "A" | "B"] === "in-process") return settled;
      options!.onChild!({ started: true, runId: `${id}-run`, dir: join(root, "runs", `${id}-run`), pid: process.pid, settled,
        abort: async () => { throw new Error("a freshness restart never aborts a child"); } });
      return settled;
    },
    runChildAdoptable: (dir: string) => !(["A", "B"] as const).some((id) => input.lanes?.[id] === "refused" && dir.endsWith(`${id}-run`)),
    handoff: {
      enabled: () => input.switchOn ?? true,
      headroom: () => input.headroom ?? { ok: true, detail: "fixture: 8 GiB free" },
      begin: async (sha: string) => { begun.push(sha); return undefined; },
    },
    consumeRestartRequest: () => {
      if (!requestAvailable || started.length < 2) return null;
      requestAvailable = false;
      return { ...input.restartRequest!, requestedAt: new Date().toISOString() };
    },
    log: (step, extra) => {
      rows.push({ step, ...extra });
      if (input.releaseReviewOnDrain && step === "daemon.freshness_drain.started") review.resolve();
    },
  } as DaemonDeps, { laneCount: 2, pollIntervalMs: 5, freshnessMinLifetimeMs: 0,
    freshnessScoreLimit: input.scoreLimit });
  let observed: HandoverObservations | undefined;
  try {
    await until(() => started.length >= 2, "both lanes started");
    reading = true;
    await until(() => (input.settle ?? ((r) => r.some((row) => row.step === "daemon.freshness_decision")))(rows, begun), "the daemon settled");
    observed = { rows: [...rows], begun: [...begun] };
  } finally {
    stop = input.restartRequest === undefined || observed === undefined;
    review.resolve();
    for (const [id, settle] of settles) settle.resolve(result(id));
    await run;
  }
  // The watchdog proof needs to observe preparation and exit, which can run after the request is consumed.
  return { ...(input.restartRequest ? { rows, begun } : observed), beforeAdvance };
}

const firstDecision = (rows: Row[]): Row => rows.find((row) => row.step === "daemon.freshness_decision")!;

async function cycleTopDaemon(input: {
  freshness: DaemonFreshness;
  loadedCodeSha: string;
  reviewerStale?: boolean;
  switchOn?: boolean;
  detachedFix?: boolean;
  activeSweep?: boolean;
  refuseStandby?: boolean;
  failReadiness?: boolean;
  withdrawReadiness?: boolean;
  adoptedChildRefused?: boolean;
  slowStandbyFetchMs?: number;
  longReview?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15401-cycle-`));
  scratch.push(root);
  const path = join(root, "tasks.yaml");
  writeFileSync(path, "[]\n");
  const rows: Row[] = [];
  const begun: string[] = [];
  const fix = deferred<void>();
  const sweep = deferred<void>();
  const yielded: string[] = [];
  let sweeps = 0;
  let readinessReads = 0;
  let standbyFetchResolved = input.slowStandbyFetchMs === undefined;
  let stop = false;
  const measuredFixMs = input.activeSweep ? 5_000 : 900_000;
  const fixHistory = [1, 2, 3].flatMap((round) => {
    const start = Date.UTC(2026, 10, 29, 2, round);
    const round_id = String(round);
    return [
      JSON.stringify({ ts: new Date(start).toISOString(), step: "fix.dispatch", round_id }),
      JSON.stringify({ ts: new Date(start + measuredFixMs).toISOString(), step: "fix.done", round_id }),
    ];
  });
  const adoptedSettlement = deferred<RunResult>();
  const adopted = input.adoptedChildRefused ? {
    started: true as const, runId: "quiet-hours-build", taskId: "W1-QUIET", dir: join(root, "runs", "quiet-hours-build"),
    pid: process.pid, settled: adoptedSettlement.promise, abort: async () => ({ outcome: "still_running" as const }),
  } : undefined;
  const review = input.longReview ? deferred<void>() : undefined;
  if (review) void trackInFlightReview(review.promise, { taskId: "W1-LONG-REVIEW", prNumber: 15401, admittedAtMs: Date.now() - 60_900 });
  if (input.detachedFix) detachSweepAction(fix.promise, { actionKind: "fix-dispatch", taskId: "W1-FIX" });
  const run = runDaemon(loadPlan(path), {
    ...hostIndependentDaemonDeps(),
    loadedCodeSha: input.loadedCodeSha,
    refreshMerged: () => () => false,
    checkStop: () => stop ? "cleanup" : undefined,
    checkFreshness: () => input.activeSweep && sweeps === 0 ? { stale: false } : input.freshness,
    sleep: async () => { await delay(1); },
    readLedgerLines: () => input.longReview ? LONG_REVIEW_HISTORY : fixHistory,
    runOne: async () => assert.fail("the empty plan cannot dispatch"),
    ...(adopted ? { adoptRunChildren: () => [adopted], runChildAdoptable: () => false } : {}),
    ...(input.reviewerStale || input.activeSweep ? { sweep: async () => {
      sweeps++;
      if (input.activeSweep) await sweep.promise;
      if (input.reviewerStale) return { reviewerCodeStale: { oldSha: STALE.oldSha, newSha: STALE.newSha } };
    } } : {}),
    handoff: {
      enabled: () => input.switchOn ?? true,
      headroom: () => ({ ok: true, detail: "fixture: 8 GiB free" }),
      begin: async (sha: string) => {
        begun.push(sha);
        if (input.slowStandbyFetchMs !== undefined) await delay(input.slowStandbyFetchMs);
        standbyFetchResolved = true;
        if (input.refuseStandby) return undefined;
        return {
          runId: "standby", pid: undefined, slot: { dir: root, sha },
          ready: async () => !input.failReadiness && (!input.withdrawReadiness || readinessReads++ === 0),
          yieldTo: () => { yielded.push(sha); },
          abort: () => assert.fail("the ready standby should not be aborted"),
        };
      },
    },
    log: (step, extra) => { rows.push({ step, ...extra }); },
  }, { pollIntervalMs: 5, freshnessMinLifetimeMs: 0, sweepWallClockBoundMs: input.activeSweep ? 9_000 : 50,
    freshnessMaxDrainWaitMs: input.activeSweep ? 10_000 : 1_800_000 });
  return { rows, begun, yielded, sweeps: () => sweeps, finishFix: () => fix.resolve(), finishSweep: () => sweep.resolve(), run,
    standbyFetchResolved: () => standbyFetchResolved,
    cleanup: async () => { stop = true; fix.resolve(); sweep.resolve(); review?.resolve();
      adoptedSettlement.resolve(result("W1-QUIET")); await run; } };
}

test("W1-T15401 criterion 1: a stale busy daemon hands over once a safe handover is available", async () => {
  const { rows, begun } = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY,
    settle: (_rows, begun) => begun.length > 0 });
  const decision = firstDecision(rows);
  assert.equal(decision.busy, true, "the review is in flight");
  assert.deepEqual(decision.busy_reasons, ["reviews"]);
  assert.equal(decision.action, "restart", "a safe handover takes the advance while busy");
  assert.match(String(decision.reason), /^busy, but a safe handover is available: the drain's predicted wait \d+ ms fits its limit/);
  assert.equal((decision.handover as { safe: boolean }).safe, true);
  assert.deepEqual(begun, [STALE.newSha], "the blue-green handover was started for the new head");

  const high = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY, scoreLimit: 1,
    settle: (rows, begun) => begun.length > 0 || rows.some((row) =>
      row.step === "daemon.freshness_decision" && row.action === "defer") });
  const highDecision = firstDecision(high.rows);
  assert.equal(highDecision.busy, true);
  assert.ok(Number(highDecision.weight) >= Number(highDecision.score_limit), "change pressure reaches the score limit");
  assert.equal(highDecision.action, "restart", "a safe handover takes precedence over the quiet window");
  assert.deepEqual(high.begun, [STALE.newSha]);

  const cycle = await cycleTopDaemon({ freshness: STALE, loadedCodeSha: STALE.oldSha, detachedFix: true });
  try {
    await until(() => cycle.begun.length > 0 || cycle.rows.some((row) =>
      row.step === "daemon.freshness_decision" && row.action === "defer"), "cycle-top handover is considered");
    assert.deepEqual(cycle.begun, [STALE.newSha], String(firstDecision(cycle.rows)?.reason));
    const drain = cycle.rows.find((row) => row.step === "daemon.freshness_drain.started");
    assert.equal(drain?.derived_wait_ms, 900_000, "the cycle-top exit uses the measured fix wait");
    await delay(100);
    assert.equal(cycle.rows.some((row) => row.step === "daemon.freshness_drain.completed"), false,
      "the fix remains protected past the 50 ms sweep fallback");
    assert.deepEqual(cycle.yielded, []);
    cycle.finishFix();
    assert.equal((await cycle.run).handedOff, true);
    assert.deepEqual(cycle.yielded, [STALE.newSha], "the standby takes over after the fix settles");
  } finally {
    await cycle.cleanup();
  }

  for (const standby of [{ refuseStandby: true }, { failReadiness: true }]) {
    const refused = await cycleTopDaemon({ freshness: STALE, loadedCodeSha: STALE.oldSha, detachedFix: true, ...standby });
    try {
      await until(() => refused.rows.some((row) => row.step === "daemon.freshness_drain.started"), "failed standby falls back to a cold drain");
      const drain = refused.rows.find((row) => row.step === "daemon.freshness_drain.started");
      assert.deepEqual(refused.begun, [STALE.newSha]);
      assert.equal(drain?.derived_wait_ms, undefined, "a refused standby does not carry the 900-second measured wait");
      const summary = await refused.run;
      const completed = refused.rows.find((row) => row.step === "daemon.freshness_drain.completed");
      assert.equal(completed?.exit_bound_ms, 50, "the cold drain retains the original sweep bound");
      assert.equal(summary.handedOff, undefined);
      assert.deepEqual(refused.yielded, []);
    } finally {
      await refused.cleanup();
    }
  }

  const coldFallback = await busyDaemon({ freshness: STALE, history: LONG_REVIEW_HISTORY, reviewAgeMs: 60_900,
    releaseReviewOnDrain: true, settle: (rows) => rows.some((row) => row.step === "daemon.freshness_drain.completed") });
  const coldStarted = coldFallback.rows.find((row) => row.step === "daemon.freshness_drain.started");
  const coldCompleted = coldFallback.rows.find((row) => row.step === "daemon.freshness_drain.completed");
  assert.equal(coldStarted?.derived_wait_ms, 5_000,
    "a standby fetch failure uses the whole-second cold prediction, not the precise 840-second handover estimate");
  assert.equal(coldCompleted?.exit_bound_ms, 5_000, "the cold fallback retains the original drain bound");
  assert.equal(coldFallback.rows.some((row) => row.step === "daemon.freshness_exit"), true);
  assert.deepEqual(coldFallback.begun, [STALE.newSha], "the standby fetch was attempted and refused");

  const slowFetch = await cycleTopDaemon({ freshness: STALE, loadedCodeSha: STALE.oldSha, longReview: true,
    slowStandbyFetchMs: 500, refuseStandby: true });
  try {
    await until(() => slowFetch.rows.some((row) => row.step === "daemon.freshness_drain.completed"),
      "the cold drain reaches its existing deadline while slot preparation is still pending");
    const completed = slowFetch.rows.find((row) => row.step === "daemon.freshness_drain.completed");
    assert.equal(slowFetch.standbyFetchResolved(), false, "the cold drain does not wait for the slow failed slot fetch");
    assert.ok(Number(completed?.exit_bound_ms) <= 50, "the cold-exit bound is measured from the original decision");
    assert.equal(slowFetch.rows.some((row) => row.step === "daemon.handoff_readiness_cold_deadline"), true);
  } finally {
    await slowFetch.cleanup();
  }

  const lost = await cycleTopDaemon({ freshness: STALE, loadedCodeSha: STALE.oldSha, detachedFix: true, withdrawReadiness: true });
  try {
    await until(() => lost.rows.some((row) => row.step === "daemon.freshness_drain.started"), "the ready standby permits the measured drain");
    lost.finishFix();
    const summary = await lost.run;
    assert.equal(summary.handedOff, undefined, "readiness is checked again after the drain before yielding");
    assert.deepEqual(lost.yielded, []);
  } finally {
    await lost.cleanup();
  }

  const withSweep = await cycleTopDaemon({ freshness: STALE, loadedCodeSha: STALE.oldSha, detachedFix: true, activeSweep: true });
  try {
    await until(() => withSweep.begun.length > 0, "cycle-top handover starts alongside the sweep");
    withSweep.finishFix();
    await delay(5_100);
    assert.equal(withSweep.rows.some((row) => row.step === "daemon.freshness_pre_exit_pass_abandoned"), false,
      "a ready standby does not cut the cycle-top sweep short at the fix's five-second deadline");
    assert.deepEqual(withSweep.yielded, []);
    withSweep.finishSweep();
    assert.equal((await withSweep.run).handedOff, true);
  } finally {
    await withSweep.cleanup();
  }

  const watchdog = await busyDaemon({ freshness: { stale: false }, history: REVIEW_HISTORY,
    switchOn: false, reviewAgeMs: 60_900, restartRequest: { origin: "watchdog", codeSha: STALE.oldSha },
    settle: (rows) => rows.some((row) => row.step === "daemon.restart_request_consumed") });
  const watchdogDrain = watchdog.rows.find((row) => row.step === "daemon.freshness_drain.started");
  assert.equal(watchdogDrain?.derived_wait_ms, 5_000, "a watchdog restart retains its whole-second drain estimate");
  assert.deepEqual(watchdog.begun, []);
});

test("W1-T15401 criterion 1: a safe handover restarts past the minimum lifetime and is still held by it inside", () => {
  const handover = judge.freshnessHandover({ enabled: true, busyReasons: ["reviews", "detached_work"], maxDrainWaitMs: 1_800_000,
    drain: { derivedWaitMs: 60_000, predictions: [{ kind: "review", source: "observed" }, { kind: "fix-dispatch", source: "observed" }] },
    headroom: { ok: true, detail: "fixture" } });
  assert.equal(handover.safe, true);
  const nowMs = 10 * 60 * 60_000;
  const decision = judge.decideFreshnessRestart({ changes: STALE.changes, busy: true, staleSinceMs: nowMs - 60_000, nowMs,
    state: { total: 0, scoredShas: [] }, handover });
  assert.equal(decision.action, "restart");
  assert.equal(decision.restartTrigger, "handover");
  const scoreLimit = { value: 1, reason: "fixture threshold" };
  const aboveChangeLimit = judge.decideFreshnessRestart({ changes: STALE.changes, busy: true, staleSinceMs: nowMs - 60_000, nowMs,
    state: { total: 0, scoredShas: [] }, threshold: scoreLimit, handover });
  assert.equal(aboveChangeLimit.action, "restart");
  assert.equal(aboveChangeLimit.restartTrigger, "handover", "safe handover takes precedence over the change score limit");
  const base = { decision, newSha: "b".repeat(40), staleSinceMs: nowMs - 60_000, nowMs, window: judge.FRESHNESS_COALESCE_WINDOW_MS,
    lastAdvanceAtMs: nowMs - judge.FRESHNESS_COALESCE_WINDOW_MS.value };
  const past = judge.coalesceFreshnessRestart({ ...base, lifetimeStartedAtMs: nowMs - judge.FRESHNESS_MIN_LIFETIME_MS });
  assert.equal(past.action, "restart", "past the floor the handover is taken at once");
  const inside = judge.coalesceFreshnessRestart({ ...base, lifetimeStartedAtMs: nowMs - 60_000 });
  assert.deepEqual([inside.action, inside.reason], ["hold", judge.MIN_LIFETIME_HOLD], "the minimum lifetime still holds a busy handover");
  const testsOnly = judge.decideFreshnessRestart({ changes: [{ sha: "c".repeat(40), subject: "test: x", files: ["test/x.test.ts"], changeClass: "worker_only" }],
    busy: true, staleSinceMs: nowMs, nowMs, state: { total: 0, scoredShas: [] }, handover });
  assert.equal(testsOnly.action, "defer", "an advance no daemon code loads gives the handover nothing to take");
  assert.match(testsOnly.reason, /a safe handover is available, but the advance changes no code this daemon runs$/);
});

test("W1-T15401 criterion 2: a stale daemon with no safe handover keeps running and says why", async () => {
  const unmeasured = await busyDaemon({ freshness: STALE });
  const decision = firstDecision(unmeasured.rows);
  assert.equal(decision.action, "defer");
  assert.match(String(decision.reason), /; no safe handover: no measured length covers the review in flight$/);
  assert.deepEqual(decision.handover, { safe: false, reason: "no measured length covers the review in flight" });
  assert.deepEqual(unmeasured.begun, [], "nothing was started");

  const tight = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY, headroom: { ok: false, detail: "fixture: 1 byte free" } });
  assert.equal(firstDecision(tight.rows).action, "defer");
  assert.match(String(firstDecision(tight.rows).reason), /; no safe handover: no memory headroom for the standby: fixture: 1 byte free$/);
  assert.deepEqual(tight.begun, []);

  const tooOld = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY, reviewAgeMs: 60_900 });
  const ageDecision = firstDecision(tooOld.rows);
  assert.equal(ageDecision.action, "defer", "a 60.9-second review exceeds the longest 60-second sample");
  assert.match(String(ageDecision.reason), /no measured length covers the review in flight$/);
  assert.deepEqual(tooOld.begun, []);

  const off = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY, switchOn: false });
  assert.equal(firstDecision(off.rows).action, "defer");
  assert.match(String(firstDecision(off.rows).reason), /; no safe handover: the handoff switch is off$/);

  // A lane the successor cannot adopt: the pool awaits an in-process build for its whole length, which the drain does not
  // predict, and a child adoption refuses is not carried across. Either keeps the restart, and the row names which.
  const lanes = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY, lanes: { A: "in-process", B: "refused" } });
  const laneDecision = firstDecision(lanes.rows);
  assert.deepEqual(laneDecision.busy_reasons, ["lanes", "reviews"]);
  assert.equal(laneDecision.action, "defer");
  assert.match(String(laneDecision.reason), /; no safe handover: lanes the successor cannot adopt are in flight: 1 in-process \(awaited for the whole build, which the drain does not predict\), 1 child\(ren\) adoption would refuse$/);
  assert.deepEqual(lanes.begun, []);

  const quietHoursChild = await cycleTopDaemon({ freshness: STALE, loadedCodeSha: STALE.oldSha,
    adoptedChildRefused: true, detachedFix: true });
  try {
    await until(() => quietHoursChild.rows.some((row) => row.step === "daemon.freshness_decision"),
      "cycle-top scoring includes an adopted build child the successor would refuse");
    const childDecision = firstDecision(quietHoursChild.rows);
    assert.equal(childDecision.action, "defer");
    assert.deepEqual(childDecision.busy_reasons, ["lanes", "detached_work"]);
    assert.deepEqual(childDecision.handover, { safe: false,
      reason: "lanes the successor cannot adopt are in flight: 0 in-process (awaited for the whole build, which the drain does not predict), 1 child(ren) adoption would refuse" });
    assert.deepEqual(quietHoursChild.begun, [], "the unsafe handover does not start a standby");
  } finally {
    await quietHoursChild.cleanup();
  }

  const nowMs = 10 * 60 * 60_000;
  const pressureDecision = judge.decideFreshnessRestart({ changes: STALE.changes, busy: true, staleSinceMs: nowMs - 60_000,
    nowMs, ageHorizonMs: 1_000, threshold: { value: 10, reason: "fixture threshold" }, state: { total: 0, scoredShas: [] },
    handover: { safe: false, reason: "the handoff switch is off" } });
  assert.ok(pressureDecision.weight < 10, "change alone stays below the limit");
  assert.ok(pressureDecision.pressure >= 10, "age raises pressure past the limit");
  assert.equal(pressureDecision.action, "defer", "age pressure cannot bypass an unsafe handover");
  assert.match(pressureDecision.reason, /no safe handover: the handoff switch is off$/);

  const recovery = await cycleTopDaemon({ freshness: { stale: false }, loadedCodeSha: STALE.oldSha,
    detachedFix: true, switchOn: false, reviewerStale: true });
  try {
    await until(() => recovery.rows.some((row) =>
      row.step === "daemon.freshness_decision" || row.step === "review.stale_reviewer_restart_requested"), "reviewer recovery is considered");
    const recoveryDecision = firstDecision(recovery.rows);
    assert.equal(recoveryDecision?.action, "defer", "reviewer recurrence also defers while the fix is live");
    assert.match(String(recoveryDecision.reason), /no safe handover: the handoff switch is off$/);
    assert.equal(recovery.rows.some((row) => row.step === "review.stale_reviewer_restart_requested"), false);
    assert.deepEqual(recovery.begun, []);
  } finally {
    await recovery.cleanup();
  }
});

test("W1-T15401 criterion 2: each unmet precondition is named", () => {
  const ok = { enabled: true, busyReasons: ["reviews"], maxDrainWaitMs: 1_000,
    drain: { derivedWaitMs: 500, predictions: [{ kind: "review", source: "observed" }] }, headroom: { ok: true, detail: "fixture" } };
  assert.equal(judge.freshnessHandover(ok).safe, true, "the positive control");
  const why = (over: Partial<typeof ok> & Record<string, unknown>) => {
    const handover = judge.freshnessHandover({ ...ok, ...over } as Parameters<typeof judge.freshnessHandover>[0]);
    assert.equal(handover.safe, false);
    return handover.safe ? "" : handover.reason;
  };
  assert.equal(why({ busyReasons: ["lanes", "reviews", "direct_merge"] }), "lanes the successor cannot adopt are in flight");
  assert.equal(why({ busyReasons: ["reviews", "direct_merge", "inbox_draft"] }), "direct_merge, inbox_draft in flight, which a restart would interrupt");
  assert.equal(why({ headroom: undefined }), "the standby's memory headroom is unread");
  assert.equal(why({ drain: undefined }), "the drain's wait is unpredicted");
  assert.equal(why({ drain: { derivedWaitMs: 500, predictions: [{ kind: "review", source: "observed_with_fallback_lane" }] } }),
    "no measured length covers the review in flight");
  assert.equal(why({ drain: { derivedWaitMs: 1_001, predictions: [{ kind: "review", source: "observed" }] } }),
    "the drain's predicted wait 1001 ms passes its limit 1000 ms");
});

test("W1-T15401 criterion 2: the handoff's headroom answer is begin's own memory check, read without starting anything", () => {
  const ports = (headroom: HandoffPorts["headroom"], peakBytes: HandoffPorts["peakBytes"] = () => 1024): HandoffPorts => ({
    stateDir: "/nonexistent", log: () => {}, clock: { now: () => 0 } as HandoffPorts["clock"], sleep: async () => {}, switchOn: () => true,
    activeDir: "/nonexistent", activeSha: undefined, headroom, peakBytes, readyBoundMs: 0, pollMs: 0, newRunId: () => "x",
    prepareSlot: async () => { throw new Error("headroom() starts nothing"); },
    spawnStandby: () => { throw new Error("headroom() starts nothing"); },
  });
  const plenty = daemonHandoff(ports(() => ({ availableBytes: 4 * 1024 ** 3, source: "cgroup" }))).headroom!();
  assert.equal(plenty.ok, true);
  assert.match(plenty.detail, /^4294967296 bytes free \(cgroup\), the standby needs 1073742848$/);
  assert.equal(daemonHandoff(ports(() => ({ availableBytes: 1024, source: "meminfo" }))).headroom!().ok, false);
  assert.deepEqual(daemonHandoff(ports(() => ({ availableBytes: undefined, source: "unreadable" }))).headroom!(),
    { ok: false, detail: "no memory reading (unreadable)" });
  assert.deepEqual(daemonHandoff(ports(() => { throw new Error("EACCES"); })).headroom!(), { ok: false, detail: "memory unreadable: EACCES" });
});

test("W1-T15401 criterion 3: a fresh daemon never hands over", async () => {
  const { rows, begun, beforeAdvance } = await busyDaemon({ freshness: STALE, history: REVIEW_HISTORY,
    freshReadsBeforeAdvance: 3, settle: (rows, begun) =>
      begun.length > 0 || rows.some((row) => row.step === "daemon.freshness_decision" && row.action === "defer") });
  assert.ok(beforeAdvance, "the busy daemon made fresh reads before main advanced");
  assert.equal(beforeAdvance.rows.some((row) => row.step === "daemon.freshness_decision"), false, "no freshness decision while fresh");
  assert.equal(beforeAdvance.rows.some((row) => row.step === "daemon.freshness_exit"), false);
  assert.deepEqual(beforeAdvance.begun, [], "no handover was started while fresh");

  const decision = firstDecision(rows);
  assert.deepEqual(decision.busy_reasons, ["reviews"]);
  assert.equal(decision.action, "restart", "the same busy daemon can hand over after main advances");
  assert.deepEqual(begun, [STALE.newSha]);

  const watchdog = await busyDaemon({ freshness: { stale: false }, history: REVIEW_HISTORY,
    restartRequest: { origin: "watchdog", codeSha: STALE.oldSha },
    settle: (rows) => rows.some((row) => row.step === "daemon.restart_request_consumed") });
  assert.equal(watchdog.rows.some((row) => row.step === "daemon.freshness_decision"), false,
    "a same-sha watchdog request does not become a freshness decision");
  const exit = watchdog.rows.find((row) => row.step === "daemon_selfrestart_for_freshness");
  assert.ok(exit, "the watchdog request reaches the restart-in-place exit");
  assert.equal(exit.old_sha, STALE.oldSha);
  assert.equal(exit.new_sha, STALE.oldSha);
  assert.deepEqual(watchdog.begun, [], "a current daemon never starts a standby for a watchdog request");

  const recovery = await cycleTopDaemon({ freshness: { stale: false }, loadedCodeSha: STALE.newSha, reviewerStale: true });
  try {
    await until(() => recovery.sweeps() >= 4 || recovery.begun.length > 0, "stale reviewer recurrence");
    assert.ok(recovery.sweeps() >= 4, "reviewer observations recur while the boot SHA is current");
    assert.equal(recovery.rows.some((row) =>
      row.step === "review.stale_reviewer_restart_requested" || row.step === "daemon.freshness_decision"), false);
    assert.deepEqual(recovery.begun, [], "an older checkout SHA cannot start a handover from the current boot SHA");
  } finally {
    await recovery.cleanup();
  }
});
