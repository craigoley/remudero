import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  pendingProofRetryCause,
  REVIEW_WITHHELD_EXHAUSTED_STEP,
  reviewOutcomeTaskIdFor,
  reviewWithheldLadder,
  runSweep,
  type OpenPrView,
} from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-02T17:00:00Z");
const pr: OpenPrView = {
  prNumber: 20913, prUrl: "https://github.com/craigoley/remudero/pull/20913",
  headSha: "f8ff01f952", reviewInputDigest: "v2:bd84ef42", checksState: "green", reviewState: "pending",
  reviewPendingSince: "2026-12-02T16:01:38Z", lastActivityAt: "2026-12-02T16:01:38Z",
  unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
};
const proof = "W1-T14786 the fifteen clock drift suites pass under a seven day clock shift";

function inconclusive(proof: string, start: number, end = start) {
  return { proof, met: false, proof_exec: "inconclusive_load", load: { start: { load1: start }, end: { load1: end } } };
}

function posted(runId: string, criteria: Record<string, unknown>[], over: Record<string, unknown> = {}) {
  return {
    step: "review.posted", state: "pending", run_id: runId, task_id: reviewOutcomeTaskIdFor(pr),
    pr_url: pr.prUrl, head_sha: pr.headSha, review_input_digest: pr.reviewInputDigest,
    ts: pr.reviewPendingSince, decision_verdict: { criteria, cannotEvaluate: false, state: "pending" }, ...over,
  };
}

function retry(rows: Record<string, unknown>[], load1 = 15) {
  return pendingProofRetryCause(pr, rows, () => ({ load1 }), NOW);
}

test("W1-T15269 criterion 1: #20913 holds and escalates once after the same proof is inconclusive at two loads", async t => {
  const earlier = [inconclusive(proof, 30.6, 59.97)];
  const latest = [inconclusive(proof, 56.28, 56.22),
    ...[53, 57, 59].map((load, i) => inconclusive(`clock-sweep group ${i + 1}`, load))];
  const rows = [
    posted("first", earlier, { ts: "2026-12-02T11:34:58Z",
      decision_verdict: { criteria: earlier, cannotEvaluate: true, state: "pending" } }),
    posted("second", latest),
  ];
  const dir = mkdtempSync(join(tmpdir(), "rmd-repeat-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger: Record<string, unknown>[] = [...rows];
  const escalations: string[] = [];
  const reviews: number[] = [];
  const deps = {
    ledgerPath: join(dir, "ledger.ndjson"), runId: "sweep", now: () => NOW, sampleLoad: () => ({ load1: 15 }),
    readLedger: () => ledger, appendLine: (_path: string, row: Record<string, unknown>) => { ledger.push(row); },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"),
    escalate: (_pr: OpenPrView, reason: string) => { escalations.push(reason); },
    postReview: () => { reviews.push(pr.prNumber); },
  };
  await runSweep([pr], deps);
  await runSweep([pr], deps);

  assert.deepEqual(reviews, []);
  assert.equal(retry(rows), undefined);
  const ladder = reviewWithheldLadder(pr, rows);
  assert.equal(ladder?.rung, 4);
  assert.deepEqual(ladder.excludeProviders, []);
  assert.deepEqual(ladder.attempts.map(a => [a.runId, a.provider, a.cause]), [
    ["first", undefined, `proof '${proof}' inconclusive_load at load1 59.97`],
    ["second", undefined, `proof '${proof}' inconclusive_load at load1 56.28`],
  ]);
  assert.equal(ladder.reason,
    `proof '${proof}' was inconclusive under host load 2 times at head f8ff01f (load1 59.97, 56.28) — no quieter re-run can conclude it`);
  const holds = ledger.filter(row => row.step === REVIEW_WITHHELD_EXHAUSTED_STEP);
  assert.equal(holds.length, 1);
  assert.equal(holds[0]?.reason, ladder.reason);
  assert.equal(holds[0]?.review_input_digest, pr.reviewInputDigest);
  assert.equal(escalations.length, 1);
  assert.ok(escalations[0]?.includes(ladder.reason));

  ledger.push(posted("manual-review", [{ proof, met: false, proof_exec: "sandbox_start_failed" }]));
  await runSweep([pr], deps);
  assert.deepEqual(reviews, [pr.prNumber], "a later sandbox-only hold still gets the next-pass retry");
});

test("W1-T15269 criterion 2: a first hold, different proofs, or the same recorded load still permits a quieter retry", () => {
  const first = posted("first", [inconclusive(proof, 56)]);
  assert.equal(retry([first], 30), "inconclusive-load");
  assert.equal(retry([first], 60), undefined);
  assert.equal(reviewWithheldLadder(pr, [first]), undefined);

  for (const rows of [
    [first, posted("second", [inconclusive("another proof", 58)])],
    [first, posted("second", [inconclusive(proof, 54, 56)])],
    [posted("first", [inconclusive(proof, 56), inconclusive(proof, 58)])],
  ]) {
    assert.equal(retry(rows, 30), "inconclusive-load");
    assert.equal(reviewWithheldLadder(pr, rows), undefined);
  }
});

test("W1-T15269 criterion 3: terminal verdicts reset the count and other review inputs never contribute", () => {
  const first = posted("first", [inconclusive(proof, 56)]);
  const newest = posted("newest", [inconclusive(proof, 58)]);
  for (const state of ["success", "failure"]) {
    const verdict = { ...inconclusive(proof, 22), proof_exec: state === "success" ? "executed_pass" : "executed_fail",
      met: state === "success" };
    const terminal = posted("terminal", [verdict], { state, decision_verdict: { state, criteria: [verdict] } });
    const rows = [first, terminal, newest];
    assert.equal(retry(rows), "inconclusive-load");
    assert.equal(reviewWithheldLadder(pr, rows), undefined);
  }
  for (const identity of [{ head_sha: "different-head" }, { review_input_digest: "v2:different" },
    { pr_url: "https://github.com/craigoley/remudero/pull/20914" }]) {
    const rows = [{ ...first, ...identity }, newest];
    assert.equal(retry(rows), "inconclusive-load");
    assert.equal(reviewWithheldLadder(pr, rows), undefined);
    assert.equal(reviewWithheldLadder(pr, [first, { ...first, ...identity, state: "success" }, newest])?.rung, 4);
  }

  assert.equal(reviewWithheldLadder(pr, [{ ...first, review_input_digest: undefined }, newest])?.rung, 4);
  assert.equal(reviewWithheldLadder({ ...pr, reviewInputDigest: undefined }, [first, newest])?.rung, 4);
  assert.equal(reviewWithheldLadder(pr, [first, { ...first, review_input_digest: undefined, state: "success" }, newest]), undefined);
});

test("W1-T15269 criterion 4: sandbox start retries and the evaluator ladder retain their existing results", () => {
  const failure = { proof, met: false, proof_exec: "sandbox_start_failed" };
  const startFailures = [posted("first", [failure]), posted("second", [failure])];
  assert.equal(retry(startFailures, 99), "sandbox-start-failed");
  assert.equal(reviewWithheldLadder(pr, startFailures), undefined);

  const cause = "reviewer output incomplete";
  const attempts = ["first", "second"].map(runId => ({ runId, provider: "codex", routedModel: "gpt-6.2-sol", cause }));
  const rows = attempts.map(attempt => ({
    ...posted(attempt.runId, []), step: "review.semantic_incomplete",
    provider: attempt.provider, routed_model: attempt.routedModel, reason: cause,
  }));
  const named = "attempt 1 run first on codex/gpt-6.2-sol (reviewer output incomplete); " +
    "attempt 2 run second on codex/gpt-6.2-sol (reviewer output incomplete)";
  const description = `the review withheld its verdict 2 times at head f8ff01f (${named})`;
  for (const [eligible, rung, suffix] of [
    [["codex", "claude"], 2, " — re-running it on a different evaluator (excluding codex)"],
    [["codex"], 4, " and no eligible evaluator is left to try"],
  ] as const) {
    const reviewer = { step: "review.reviewer", run_id: "second", execution_evidence: { assignment: { value: { routing: {
      decision: { considered: eligible.map(provider => ({ provider, eligible: true })) },
    } } } } };
    assert.deepEqual(reviewWithheldLadder(pr, [...rows, reviewer]), {
      rung, attempts, excludeProviders: ["codex"], reason: description + suffix,
    });
  }
});
