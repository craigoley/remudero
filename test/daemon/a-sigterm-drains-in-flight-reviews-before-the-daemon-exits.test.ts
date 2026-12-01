import assert from "node:assert/strict";
import { test } from "node:test";
import { runDaemon, type SignalDrain } from "#src/lib/daemon.js";
import type { Plan } from "#src/lib/plan.js";
import { stoppedCycleRow } from "#src/lib/restart-cycle.js";
import { trackInFlightReview } from "#src/lib/sweep.js";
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
