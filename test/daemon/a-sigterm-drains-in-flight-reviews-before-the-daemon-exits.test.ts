import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lightPassFixAdmitted, runDaemon, type DaemonDeps, type LightPassScope, type ReviewAdmissionGate, type SignalDrain } from "#src/lib/daemon.js";
import { loadPlan, loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import { stoppedCycleRow } from "#src/lib/restart-cycle.js";
import { currentReviewSignal, detachSweepAction, drainDetachedSweepActions, trackInFlightReview } from "#src/lib/sweep.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

type Row = Record<string, unknown>;
const iso = (ms: number) => new Date(ms).toISOString();

/** Measured review runs of 300 ms: their 95th percentile is under the 5 s granularity, so the derived wait is 5000 ms. */
function measuredReviews(startMs: number): Row[] {
  return [1, 2, 3].flatMap(pr => [
    { ts: iso(startMs + pr * 1000), step: "sweep.review_started", pr_number: pr },
    { ts: iso(startMs + pr * 1000 + 300), step: "review.posted", pr_url: `https://github.com/o/r/pull/${pr}` },
  ]);
}

test("W1-T15427 criterion 1: a SIGTERM drains the in-flight review on a bound derived from measured work", async () => {
  const bootMs = Date.now() - 60_000;
  const prior: Row[] = [{ ts: iso(bootMs), step: "daemon.boot", run_id: "DAEMON-old", head_sha: "aaa" }, ...measuredReviews(bootMs)];
  const rows: Row[] = [];
  let drain: SignalDrain | undefined;
  let withdrawn = 0;
  let finishReview!: () => void;
  const review = trackInFlightReview(() => new Promise<void>(resolve => { finishReview = resolve; }),
    { prNumber: 42, kind: "review", admittedAtMs: Date.now() });
  let drained: Promise<void> | undefined;
  let startedAtSignal: Row | undefined;
  const empty: Plan = { tasks: [], byId: new Map() };
  const result = await runDaemon(empty, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(),
    readLedgerLines: () => [...prior, ...rows].map(r => JSON.stringify(r)),
    refreshMerged: () => () => false,
    checkStop: () => undefined,
    runOne: async () => { throw new Error("empty plan must not dispatch"); },
    registerSignalDrain: (registered) => { drain = registered; return () => { withdrawn++; }; },
    log: (step, fields = {}) => { rows.push({ ts: iso(Date.now()), step, ...fields }); },
    sleep: async () => {
      if (drained) return;
      assert.ok(drain, "the drain is registered before the loop sleeps");
      rows.push({ ts: iso(Date.now()), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" });
      drained = drain("SIGTERM");
      // The inventory is ledgered before the drain's first await, so a kill inside the drain still leaves it.
      startedAtSignal = rows.find(r => r.step === "daemon.signal_drain.started");
      setTimeout(finishReview, 50);
    },
  }, { pollIntervalMs: 1, freshnessMaxDrainWaitMs: 1 });
  await review;
  assert.ok(startedAtSignal, "the started row is written synchronously at the signal");
  assert.equal(startedAtSignal.in_flight_reviews, 1);
  assert.equal(startedAtSignal.deadline_source, "derived");
  assert.equal(startedAtSignal.derived_wait_ms, 5000);
  assert.equal("max_drain_wait_ms" in startedAtSignal, false, "no maxDrainWaitMs caps a signal drain");
  const completed = rows.find(r => r.step === "daemon.signal_drain.completed");
  assert.ok(completed);
  assert.equal(completed.abandoned_in_flight_reviews, 0, "the review ending inside the derived bound is waited for");
  const bound = completed.exit_bound_ms as number;
  assert.ok(bound > 4000 && bound <= 5000, `the exit bound is the derived wait left at the drain: ${bound}`);
  assert.equal(rows.some(r => r.step === "daemon.in_flight_review_abandoned"), false);
  assert.equal(result.stopReason, "stopped");
  assert.match(result.stopDetail ?? "", /SIGTERM received; drained/);
  assert.equal(withdrawn, 1, "the loop's end withdraws the drain, so a later signal exits at once");
  // One reading for the successor's boot: two clock reads can straddle a millisecond and miss the boot row.
  const successorAtMs = Date.now() + 1000;
  const cycle = stoppedCycleRow([...prior, ...rows, { ts: iso(successorAtMs), step: "daemon.boot", run_id: "DAEMON-new" }],
    successorAtMs);
  assert.equal(cycle?.kind, "signal");
  assert.equal(cycle?.signal, "SIGTERM");
  assert.equal(cycle?.drain, "completed");
  assert.equal(cycle?.in_flight_reviews, 1);
  assert.equal(cycle?.abandoned_in_flight_reviews, 0);
});

test("W1-T15427 criterion 1: a signal cycle says when its drain was cut short or never ran", () => {
  const boot = (ms: number, run: string) => ({ ts: iso(ms), step: "daemon.boot", run_id: run });
  const cycle = (after: Row[]) => stoppedCycleRow([boot(0, "old"),
    { ts: iso(100), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" }, ...after, boot(400, "new")], 400);
  const cut = cycle([{ ts: iso(110), step: "daemon.signal_drain.started", in_flight_reviews: 3 }]);
  assert.deepEqual([cut?.drain, cut?.in_flight_reviews, cut?.abandoned_in_flight_reviews], ["cut_short", 3, null]);
  const idle = cycle([]);
  assert.deepEqual([idle?.drain, idle?.in_flight_reviews, idle?.abandoned_in_flight_reviews], ["nothing_in_flight", 0, 0]);
  const old = stoppedCycleRow([boot(0, "old"), { ts: iso(100), step: "daemon.signal_exit", signal: "SIGTERM" }, boot(400, "new")], 400);
  assert.deepEqual([old?.drain, old?.in_flight_reviews], ["not_run", null]);
});

test("W1-T15427 criterion 1: a SIGTERM drains the in-flight review on a bound derived from measured work, and admits nothing new beside it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-t15427-admit-"));
  const planPath = join(dir, "tasks.yaml");
  writeFileSync(planPath, "- id: A\n  title: A\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  const bootMs = Date.now() - 60_000;
  const prior: Row[] = [{ ts: iso(bootMs), step: "daemon.boot", run_id: "DAEMON-old" }, ...measuredReviews(bootMs)];
  const rows: Row[] = [];
  let drain: SignalDrain | undefined;
  let drained: Promise<void> | undefined;
  let settledDrain = false;
  let finishReview!: () => void;
  let finishFix!: () => void;
  let finishLane!: () => void;
  const review = trackInFlightReview(() => new Promise<void>(resolve => { finishReview = resolve; }),
    { prNumber: 43, kind: "review", admittedAtMs: Date.now() });
  // A detached fix in flight is what started the drain's own review clock (#21395 review, finding 1).
  detachSweepAction(new Promise<void>(resolve => { finishFix = resolve; }), { actionKind: "fix-dispatch", taskId: "FIX-43" });
  const lane = new Promise<void>(resolve => { finishLane = resolve; });
  const during: Array<{ review: boolean; fix: boolean; scope: string | undefined }> = [];
  let fullGate: ReviewAdmissionGate | undefined;
  let captureLightAdmission!: (admit: LightPassScope["admit"]) => void;
  const lightAdmission = new Promise<LightPassScope["admit"]>(resolve => { captureLightAdmission = resolve; });
  let lightAtSignal: Array<boolean | undefined> | undefined;
  let fullAtSignal: { review: boolean; hold: string | undefined } | undefined;
  try {
    const result = await runDaemon(loadPlan(planPath), {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(),
      readLedgerLines: () => [...prior, ...rows].map(r => JSON.stringify(r)),
      refreshMerged: () => () => false,
      checkStop: () => undefined,
      registerSignalDrain: (registered) => { drain = registered; return () => {}; },
      log: (step, fields = {}) => { rows.push({ ts: iso(Date.now()), step, ...fields }); },
      runOne: async (id) => {
        const admit = await lightAdmission;
        assert.ok(drain);
        rows.push({ ts: iso(Date.now()), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" });
        drained = drain("SIGTERM");
        lightAtSignal = [admit?.("review", "light"), admit?.("fix-dispatch", "light")];
        void drained.then(() => { settledDrain = true; finishLane(); });
        setTimeout(() => { finishReview(); finishFix(); }, 150);
        await lane;
        return { taskId: id, runId: `${id}-run`, merged: false, verdict: "failed", costUsd: 0 };
      },
      sleep: async () => { await new Promise(resolve => setTimeout(resolve, 1)); },
      sleepUntilSweepWake: async () => { await new Promise(resolve => setTimeout(resolve, 1)); return "timeout"; },
      sweep: async (gate?: ReviewAdmissionGate) => { fullGate ??= gate; },
      sweepLight: async (scope?: LightPassScope) => {
        if (drained === undefined) captureLightAdmission(scope?.admit);
        if (drained === undefined || settledDrain) return;
        // A full pass still running asks its gate per review and per fix: closed from the signal on.
        if (fullGate) fullAtSignal ??= { review: fullGate(), hold: fullGate.workerAdmissionHold?.() };
        during.push({ review: scope?.admit?.("review", "light") !== false, fix: lightPassFixAdmitted(scope), scope: scope?.scope });
      },
    } as DaemonDeps, { pollIntervalMs: 1, freshnessMaxDrainWaitMs: 1, laneCount: 1, max: 1 });
    assert.ok(settledDrain, "the drain settled before the loop returned");
    assert.deepEqual(lightAtSignal, [false, false], "SIGTERM closes the callback captured by an existing light pass");
    assert.ok(during.length > 0, "a light pass ran beside the drain, so the gate was asked");
    assert.deepEqual(during.filter(pass => pass.review || pass.fix), [], "no light pass beside a signal drain admits a review or a fix");
    assert.deepEqual(during.filter(pass => pass.scope === "drain"), [], "a signal drain runs no review clock of its own");
    assert.ok(rows.some(r => r.step === "daemon.admission_held" && r.reason === "signal drain"));
    assert.ok(fullGate, "a full pass ran before the drain ended");
    assert.deepEqual(fullAtSignal, { review: false, hold: "signal drain: the daemon is stopping and admits no new work" });
    assert.equal(result.stopReason, "stopped");
  } finally {
    finishReview(); finishFix(); finishLane();
    await review;
    await drainDetachedSweepActions();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Three independent build tasks, `files:`-disjoint, so two lanes run A and B together and C is the refill's pick. */
const threeTasks = (): Plan => loadPlanFromYaml(["A", "B", "C"].map(id =>
  `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/${id}.ts]\n`).join(""),
"fixture");
const failed = (id: string) => ({ taskId: id, runId: `${id}-run`, merged: false, verdict: "failed" as const, costUsd: 0 });
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The daemon deps every build-lane case shares: the real loop and lane pool, with the signal handed in by the test. */
function signalLaneDeps(rows: Row[], prior: Row[], onDrain: (drain: SignalDrain) => void): Partial<DaemonDeps> {
  return {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(),
    readLedgerLines: () => [...prior, ...rows].map(r => JSON.stringify(r)),
    refreshMerged: () => () => false,
    checkStop: () => undefined,
    registerSignalDrain: (registered) => { onDrain(registered); return () => {}; },
    log: (step, fields = {}) => { rows.push({ ts: iso(Date.now()), step, ...fields }); },
    sleep: async () => { await pause(1); },
    sleepUntilSweepWake: async () => { await pause(1); return "timeout"; },
  };
}

test("W1-T15427 criterion 1: a SIGTERM drains the in-flight review on a bound derived from measured work, and refills no build lane past the signal", async () => {
  // #21395 review: two lanes run A and B; the signal comes; A ends while the drain still waits on its review. Before
  // the fix the freed lane refilled with C (dispatch.lane_refilled), a run the exit after the drain then killed.
  const bootMs = Date.now() - 60_000;
  const prior: Row[] = [{ ts: iso(bootMs), step: "daemon.boot", run_id: "DAEMON-old" }, ...measuredReviews(bootMs)];
  const rows: Row[] = [];
  let drain: SignalDrain | undefined;
  let settledDrain = false;
  let finishReview!: () => void;
  const review = trackInFlightReview(() => new Promise<void>(resolve => { finishReview = resolve; }),
    { prNumber: 44, kind: "review", admittedAtMs: Date.now() });
  const started: string[] = [];
  try {
    const result = await runDaemon(threeTasks(), {
      ...signalLaneDeps(rows, prior, (registered) => { drain = registered; }),
      runOne: async (id) => {
        started.push(id);
        if (id === "A") {
          await pause(5); // B is running beside A before the signal.
          rows.push({ ts: iso(Date.now()), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" });
          void drain!("SIGTERM").then(() => { settledDrain = true; });
          setTimeout(finishReview, 100);
          await pause(10); // A ends while the drain still waits on the review.
        } else await pause(200);
        return failed(id);
      },
    } as DaemonDeps, { pollIntervalMs: 1, freshnessMaxDrainWaitMs: 1, laneCount: 2 });
    assert.deepEqual(started, ["A", "B"], "the lane A freed starts nothing during the drain");
    assert.deepEqual(rows.filter(r => r.step === "dispatch.lane_refilled" || r.step === "dispatch.lane_grow"), []);
    const heldA = rows.find(r => r.step === "dispatch.lane_refill_held" && r.finished_task === "A");
    assert.match(String(heldA?.reason), /^signal drain: SIGTERM received/, "the held row names the signal drain");
    assert.ok(rows.some(r => r.step === "daemon.signal_drain.completed"));
    assert.ok(settledDrain, "the drain settled before the loop returned");
    assert.equal(result.stopReason, "stopped");
    assert.match(result.stopDetail ?? "", /SIGTERM received; drained/);
  } finally {
    finishReview();
    await review;
  }
});

test("W1-T15427 criterion 1: a SIGTERM drains the in-flight review on a bound derived from measured work, and a tick past its loop-head check starts no lane", async () => {
  // #21395 review: a signal during the tick's merged-set read, after the loop head's signal check, started A, B and C.
  const rows: Row[] = [];
  let drain: SignalDrain | undefined;
  let signalled = false;
  const started: string[] = [];
  const result = await runDaemon(threeTasks(), {
    ...signalLaneDeps(rows, [{ ts: iso(Date.now() - 60_000), step: "daemon.boot", run_id: "DAEMON-old" }],
      (registered) => { drain = registered; }),
    refreshMergedAsync: async () => {
      if (drain && !signalled) {
        signalled = true;
        rows.push({ ts: iso(Date.now()), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" });
        void drain("SIGTERM");
      }
      return () => false;
    },
    runOne: async (id) => { started.push(id); return failed(id); },
  } as DaemonDeps, { pollIntervalMs: 1, laneCount: 3 });
  assert.ok(signalled, "the signal came during the tick's merged-set read");
  assert.deepEqual(started, [], "no build lane starts once the signal is in");
  assert.ok(rows.some(r => r.step === "daemon.admission_held" && r.surface === "dispatch" && r.control === "SIGNAL"),
    "the dispatch gate names the signal drain as its hold");
  assert.equal(result.stopReason, "stopped");
  assert.match(result.stopDetail ?? "", /SIGTERM received; drained/);
});

test("W1-T15427 criterion 1: a SIGTERM drains the in-flight review on a bound derived from measured work, and a refill read in flight at the signal starts nothing", async () => {
  // The refill's own reads are awaited: a signal that lands inside them still holds the lane it was choosing for.
  const rows: Row[] = [];
  let drain: SignalDrain | undefined;
  let aEnded = false;
  let signalled = false;
  const started: string[] = [];
  const result = await runDaemon(threeTasks(), {
    ...signalLaneDeps(rows, [{ ts: iso(Date.now() - 60_000), step: "daemon.boot", run_id: "DAEMON-old" }],
      (registered) => { drain = registered; }),
    refreshMergedAsync: async () => {
      if (aEnded && !signalled) {
        signalled = true;
        rows.push({ ts: iso(Date.now()), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" });
        void drain!("SIGTERM");
      }
      return () => false;
    },
    runOne: async (id) => {
      started.push(id);
      if (id === "A") { await pause(5); aEnded = true; } else await pause(100);
      return failed(id);
    },
  } as DaemonDeps, { pollIntervalMs: 1, laneCount: 2 });
  assert.ok(signalled, "the signal came while the lane A freed was reading for its refill");
  assert.deepEqual(started, ["A", "B"], "the refill chosen across the signal never starts");
  const heldA = rows.find(r => r.step === "dispatch.lane_refill_held" && r.finished_task === "A");
  assert.match(String(heldA?.reason), /signal drain: SIGTERM received/);
  assert.equal(result.stopReason, "stopped");
});

/** A review that settles only when its drain aborts it, beside a detached fix that settles on its own abort. */
function abortedWork(pr: number) {
  let finishReview!: () => void;
  const reviewWork = new Promise<void>(resolve => { finishReview = resolve; });
  const failsafe = setTimeout(finishReview, 2000);
  const review = trackInFlightReview(() => {
    currentReviewSignal()?.addEventListener("abort", finishReview, { once: true });
    return reviewWork;
  }, { prNumber: pr, kind: "review", admittedAtMs: Date.now() });
  const abandon = new AbortController();
  let settleFix!: () => void;
  const fix = new Promise<void>(resolve => { settleFix = resolve; });
  abandon.signal.addEventListener("abort", () => settleFix(), { once: true });
  detachSweepAction(fix, { actionKind: "fix-dispatch", taskId: `FIX-${pr}`, abandon, release: () => {} });
  return { done: async () => {
    if (!abandon.signal.aborted) abandon.abort();
    await drainDetachedSweepActions();
    await review;
    clearTimeout(failsafe);
  } };
}

test("W1-T15427 criterion 1: a signal cycle says when its drain was cut short or never ran, and counts each review its drain gave up once", async () => {
  // A signal drain: the review it gives up at its bound settles on the abort, and is still counted.
  const signalWork = abortedWork(51);
  const rows: Row[] = [];
  const bootMs = Date.now() - 60_000;
  const prior: Row[] = [{ ts: iso(bootMs), step: "daemon.boot", run_id: "DAEMON-old" }];
  let drain: SignalDrain | undefined;
  let drained: Promise<void> | undefined;
  const empty: Plan = { tasks: [], byId: new Map() };
  try {
    await runDaemon(empty, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(),
      readLedgerLines: () => [...prior, ...rows].map(r => JSON.stringify(r)),
      refreshMerged: () => () => false,
      checkStop: () => undefined,
      runOne: async () => { throw new Error("empty plan must not dispatch"); },
      registerSignalDrain: (registered) => { drain = registered; return () => {}; },
      log: (step, fields = {}) => { rows.push({ ts: iso(Date.now()), step, ...fields }); },
      sleep: async () => {
        if (drained) return;
        rows.push({ ts: iso(Date.now()), step: "daemon.signal_exit", signal: "SIGTERM", drain: "begun" });
        drained = drain!("SIGTERM");
      },
    } as DaemonDeps, { pollIntervalMs: 1, sweepWallClockBoundMs: 0 });
  } finally { await signalWork.done(); }
  assert.equal(rows.filter(r => r.step === "daemon.in_flight_review_abandoned").length, 1);
  const completed = rows.find(r => r.step === "daemon.signal_drain.completed");
  assert.equal(completed?.abandoned_in_flight_reviews, 1);
  const successorAtMs = Date.now() + 1000;
  const cycle = stoppedCycleRow([...prior, ...rows, { ts: iso(successorAtMs), step: "daemon.boot", run_id: "DAEMON-new" }], successorAtMs);
  assert.deepEqual([cycle?.drain, cycle?.abandoned_in_flight_reviews], ["completed", 1]);

  // The freshness drain shares drainBeforeRestart: its review clock's second wait no longer sees the review the first
  // wait gave up on (it settled on the abort), and the count still holds it, once.
  const freshWork = abortedWork(52);
  const freshRows: Row[] = [];
  try {
    const result = await runDaemon(empty, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(),
      readLedgerLines: () => [...prior, ...freshRows].map(r => JSON.stringify(r)),
      refreshMerged: () => () => false,
      checkFreshness: () => ({ stale: true, oldSha: "old", newSha: "new", staleSinceMs: Date.now() - 100,
        changes: [{ sha: "new", subject: "fix: refresh worker", files: ["src/lib/worker.ts"] }] }),
      runOne: async () => { throw new Error("empty plan must not dispatch"); },
      log: (step, fields = {}) => { freshRows.push({ ts: iso(Date.now()), step, ...fields }); },
      sleep: async () => {},
      sleepUntilSweepWake: async () => { await new Promise(resolve => setTimeout(resolve, 1)); return "timeout"; },
      sweepLight: async () => {},
    } as DaemonDeps, { pollIntervalMs: 1, freshnessMinLifetimeMs: 0, freshnessScoreLimit: 0,
      freshnessQuietWindowMs: 0, sweepWallClockBoundMs: 0 });
    assert.equal(result.stopReason, "stale");
  } finally { await freshWork.done(); }
  assert.equal(freshRows.filter(r => r.step === "daemon.in_flight_review_abandoned").length, 1);
  assert.equal(freshRows.find(r => r.step === "daemon.freshness_drain.completed")?.abandoned_in_flight_reviews, 1);
});
