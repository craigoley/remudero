/**
 * W1-T16594 — a pending claim past the ceiling with no heartbeat on file, whose review this process is still running, is held as
 * in flight; the review mutex would refuse the re-run the stale-pending row asks for.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function view(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/acme/example/pull/${prNumber}`, taskId: "W1-T16594",
    headSha: String(prNumber).padStart(40, "b"), checksState: "green", reviewState: "none", autoMergeArmed: false,
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: ago(1), ...over,
  };
}

const stale = (pr: OpenPrView): OpenPrView => ({ ...pr, reviewState: "pending", reviewPendingSince: ago(500) });

function harness(rows: Record<string, unknown>[], postReview: SweepDeps["postReview"]): SweepDeps {
  return {
    ledgerPath: "/unused", runId: "sweep-w1-t16594", now: () => NOW,
    readLedger: () => rows.slice(),
    appendLine: (_path, row) => { rows.push(row); },
    arm: () => {}, close: () => assert.fail("unexpected close"), dispatchFix: () => {}, escalate: () => {},
    postReview,
  };
}

const disposed = (rows: Record<string, unknown>[], prNumber: number) =>
  rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === prNumber)!;

async function runningReview(pr: OpenPrView, rows: Record<string, unknown>[]) {
  let finishReview!: () => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const pass = runSweep([pr], harness(rows, () => new Promise<void>((resolve) => { finishReview = resolve; started(); })),
    DEFAULT_SWEEP_POLICY);
  await running;
  return { finish: async () => { finishReview(); await pass; } };
}

test("W1-T16594: flow-awaiting-review-checks-green-remudero-review-pending-n-m-n-m-ceiling-or-unreadab clears without a person", async () => {
  const pr = view(16594);
  const rows: Record<string, unknown>[] = [];
  const review = await runningReview(pr, rows);
  const posted: number[] = [];
  const next = async () => {
    await runSweep([stale(pr)], harness(rows, (p) => { posted.push(p.prNumber); }), DEFAULT_SWEEP_POLICY);
    return disposed(rows, pr.prNumber);
  };
  try {
    const held = await next();
    assert.equal(held.disposition, "wait");
    assert.match(String(held.reason), /review still running here — a review is already in flight/);
    assert.deepEqual(posted, []);
  } finally {
    await review.finish();
  }
  const released = await next();
  assert.equal(released.disposition, "post-review");
  assert.match(String(released.reason), /ceiling, or unreadable/);
  assert.deepEqual(posted, [pr.prNumber]);
});

test("W1-T16594: flow-awaiting-review-checks-green-remudero-review-pending-n-m-n-m-ceiling-or-unreadab leaves other blockers held", async () => {
  const pr = view(16595);
  const rows: Record<string, unknown>[] = [];
  const review = await runningReview(pr, rows);
  try {
    await runSweep([{ ...stale(pr), checksState: "red" }], harness(rows, () => {}), DEFAULT_SWEEP_POLICY);
    const row = disposed(rows, pr.prNumber);
    assert.equal(row.disposition, "blocked-fixable");
  } finally {
    await review.finish();
  }
});
