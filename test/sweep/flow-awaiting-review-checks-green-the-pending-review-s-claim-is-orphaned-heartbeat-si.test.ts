/**
 * W1-T18199 — a claim whose reviewer is quiet past its heartbeat bound, while this process is still running the review of
 * that exact input, is held as in flight. The sweep used to call it orphaned and ask for a re-run its own review mutex then
 * refused (#23681 and #23814, 2026-12-24).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_HEARTBEAT_STEP, REVIEWER_CHECKOUT_VANISHED_REASON } from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const CLAIM_RUN = "review-PR23681-1798107270016";

function view(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/acme/example/pull/${prNumber}`, taskId: "W1-T18370",
    headSha: String(prNumber).padStart(40, "a"), checksState: "green", reviewState: "none", autoMergeArmed: false,
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: ago(1), ...over,
  };
}

/** The claim as the next pass reads it: GitHub pending, posted nine minutes ago by {@link CLAIM_RUN}. */
const claimed = (pr: OpenPrView): OpenPrView =>
  ({ ...pr, reviewState: "pending", reviewPendingSince: ago(9), reviewPendingOwnerRunId: CLAIM_RUN });

/** Settled reviews whose two-minute beat gaps measure the silence bound, then the claim's last beat eight minutes ago. */
function claimHistory(headSha: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < 12; r++) {
    const run = { run_id: `review-settled-${r}`, head_sha: "e".repeat(40) };
    for (let i = 0; i < 4; i++) rows.push({ ...run, step: REVIEW_HEARTBEAT_STEP, phase: "judge", ts: ago(100 + r * 10 - i * 2) });
    rows.push({ ...run, step: "review.stood_down", ts: ago(90 + r * 10) });
  }
  rows.push({ run_id: CLAIM_RUN, head_sha: headSha, step: REVIEW_HEARTBEAT_STEP, phase: "judge", ts: ago(8) });
  return rows;
}

function harness(rows: Record<string, unknown>[], postReview: SweepDeps["postReview"]): SweepDeps {
  return {
    ledgerPath: "/unused", runId: "sweep-w1-t18199", now: () => NOW,
    readLedger: () => rows.slice(),
    appendLine: (_path, row) => { rows.push(row); },
    arm: () => {}, close: () => assert.fail("unexpected close"), dispatchFix: () => {}, escalate: () => {},
    postReview,
  };
}

const disposed = (rows: Record<string, unknown>[], prNumber: number) =>
  rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === prNumber)!;

/** Starts a review of `pr` through the sweep and leaves it running until the returned `finish` is called. */
async function runningReview(pr: OpenPrView, rows: Record<string, unknown>[]) {
  let finishReview!: () => void;
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const pass = runSweep([pr], harness(rows, () => new Promise<void>((resolve) => { finishReview = resolve; started(); })),
    DEFAULT_SWEEP_POLICY);
  await running;
  return { finish: async () => { finishReview(); await pass; } };
}

test("W1-T18199: flow-awaiting-review-checks-green-the-pending-review-s-claim-is-orphaned-heartbeat-si clears without a person", async () => {
  const pr = view(23681);
  const rows = claimHistory(pr.headSha);
  const review = await runningReview(pr, rows);
  const posted: number[] = [];
  const next = async () => {
    await runSweep([claimed(pr)], harness(rows, (p) => { posted.push(p.prNumber); }), DEFAULT_SWEEP_POLICY);
    return disposed(rows, pr.prNumber);
  };
  try {
    const held = await next();
    assert.equal(held.disposition, "wait");
    assert.match(String(held.reason), /heartbeat silent 8m \(.*\), its review still running here — a review is already in flight/);
    assert.equal(rows.some((row) => row.step === "sweep.review_rerun_contradiction"), false);
    assert.deepEqual(posted, []);
  } finally {
    await review.finish();
  }
  // The review has ended and the claim is still silent: the review lane takes it over on its own.
  const released = await next();
  assert.equal(released.disposition, "post-review");
  assert.match(String(released.reason), /claim is orphaned \(heartbeat silent 8m/);
  assert.deepEqual(posted, [pr.prNumber]);
});

test("W1-T18199: flow-awaiting-review-checks-green-the-pending-review-s-claim-is-orphaned-heartbeat-si leaves other blockers held", async (t) => {
  const pr = view(23690);
  const vanished = { run_id: CLAIM_RUN, head_sha: pr.headSha, step: "review.stood_down", reason: REVIEWER_CHECKOUT_VANISHED_REASON,
    ts: ago(7) };
  const cases: [string, OpenPrView, Record<string, unknown>[], string, RegExp][] = [
    ["red checks", { ...claimed(pr), checksState: "red" }, [], "blocked-fixable", /red|fail/],
    ["a vanished reviewer checkout", claimed(pr), [vanished], "post-review", /claim is orphaned \(reviewer checkout vanished\)/],
    // A review of another input is running: nothing in this process holds this claim's input.
    ["a silent claim on an edited body", { ...claimed(pr), reviewInputDigest: "edited" }, [], "post-review", /claim is orphaned/],
  ];
  for (const [name, current, extra, disposition, reason] of cases) {
    await t.test(name, async () => {
      const rows = [...claimHistory(pr.headSha), ...extra];
      const review = await runningReview(pr, rows);
      try {
        await runSweep([current], harness(rows, () => {}), DEFAULT_SWEEP_POLICY);
        const row = disposed(rows, pr.prNumber);
        assert.equal(row.disposition, disposition);
        assert.match(String(row.reason), reason);
      } finally {
        await review.finish();
      }
    });
  }
});
