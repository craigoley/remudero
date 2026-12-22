import assert from "node:assert/strict";
import { test } from "node:test";

import { type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { DEFAULT_SWEEP_POLICY, runSweep, runSweepLightPass, selectReviewAdmissions, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { reviewAttemptsForInput } from "#src/lib/tick-read-worker.js";

const NOW = Date.parse("2026-12-22T12:00:00Z"), HEAD = "a".repeat(40), DIGEST = "v2:" + "b".repeat(64);
const TASK = "W1-T916930", URL = "https://github.com/o/r/pull/16930";

function fixture(over: Partial<OpenPrView> = {}, delivered = false) {
  // A cannot-evaluate posting counts as an attempt in the production view builder, but delivers no verdict.
  const rows: Record<string, unknown>[] = [{ step: "review.posted", task_id: TASK, pr_url: URL, head_sha: HEAD,
    review_input_digest: DIGEST, ts: new Date(NOW - 3_600_000).toISOString(),
    state: delivered ? "failure" : "pending", decision_verdict: delivered ? { state: "failure", criteria: [] }
      : { state: "pending", cannotEvaluate: true, criteria: [] } }];
  const pr = { prNumber: 16930, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1`,
    isPlanFiling: false, autoMergeArmed: false, priorStrikes: 0, lastActivityAt: new Date(NOW).toISOString(),
    checksState: "green", reviewState: "failure", unmetCriteria: [], reviewInputDigest: DIGEST,
    priorReviewAttemptsForInput: reviewAttemptsForInput(rows, TASK, URL, HEAD, DIGEST).attempts,
    body: `A decision.\n\nRemudero-Task: ${TASK}`, ...over } as OpenPrView;
  const reviewed: number[] = [], asked: string[] = [], fixed: number[] = [], armed: number[] = [];
  const host: ParkedPrHost = {
    planFilingTarget: { owner: "o", repo: "r", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }), reserveTaskId: () => "W1-T916931",
    landTaskFiles: async () => ({ prUrl: "https://github.com/o/r/pull/99" }), closePr: async () => {},
  };
  const deps = { ledgerPath: "/unused/w1-t16930", runId: "w1-t16930", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, parkedPr: host, close: () => {},
    postReview: (review) => { reviewed.push(review.prNumber); }, dispatchFix: (fix) => { fixed.push(fix.prNumber); },
    escalate: (_pr, reason) => { asked.push(reason); }, arm: (arm) => { armed.push(arm.prNumber); },
  } as SweepDeps;
  return { pr, rows, deps, reviewed, asked, fixed, armed,
    pass: () => runSweep([pr], deps, DEFAULT_SWEEP_POLICY),
    light: () => runSweepLightPass([pr], deps, DEFAULT_SWEEP_POLICY),
    select: () => selectReviewAdmissions([pr], DEFAULT_SWEEP_POLICY, NOW, {
      delivered: new Set(delivered ? [`input:${JSON.stringify([TASK, URL, HEAD, DIGEST])}`] : []),
      refused: new Set(), retryableThrows: new Map(),
    }, 1, 0, undefined, undefined, false, rows).spawning,
    disposed: () => rows.findLast(row => row.step === "sweep.disposed") };
}

test("W1-T16930: flow-awaiting-review-parked-pr-remedy-fix-on-pr-task-nothing-is-unmet-and-nothing-is- clears without a person", async () => {
  const f = fixture();
  assert.equal(f.pr.priorReviewAttemptsForInput, 1);
  assert.deepEqual(f.select().map(pr => pr.prNumber), [16930], "the light-pass selector admits the remedy's review");
  await f.light();
  assert.deepEqual(f.reviewed, [16930], "the remedy reaches the review effector");
  assert.equal(f.disposed()?.acted, true);
  assert.equal(f.disposed()?.disposition, "post-review");
  assert.deepEqual(f.asked, []);
  assert.deepEqual(f.fixed, []);
  assert.deepEqual(f.armed, []);
});

test("W1-T16930: flow-awaiting-review-parked-pr-remedy-fix-on-pr-task-nothing-is-unmet-and-nothing-is- leaves other blockers held", async () => {
  assert.deepEqual(fixture().select().map(pr => pr.prNumber), [16930], "control: the remedy's review is admitted");
  for (const over of [{ isDraft: true }, { checksState: "pending" },
    { checksState: "red", ciFailures: [{ name: "build", logTail: "broken" }] },
    { requiredContextsUnreadable: true }, { criteriaRecoverable: false },
    { unmetCriteria: [{ claim: "needs a fix", met: false, proof: "unit test: fix", reason: "broken" }] }] as Partial<OpenPrView>[]) {
    const f = fixture(over);
    assert.deepEqual(f.select(), [], JSON.stringify(over));
    if (over.checksState === "red" || over.unmetCriteria !== undefined) {
      await f.pass();
      assert.deepEqual(f.reviewed, [], "red checks and unmet criteria still require a fix");
      assert.deepEqual(f.armed, []);
      assert.equal(f.disposed()?.disposition, "blocked-fixable");
    }
  }
  const delivered = fixture({}, true);
  assert.deepEqual(delivered.select(), [], "a delivered verdict is excluded before admission");
  await delivered.pass();
  assert.deepEqual(delivered.reviewed, [], "a delivered verdict still holds the review lane");
  assert.equal(delivered.disposed()?.disposition, "wait");
});
