import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { loadedReviewerCodeSha } from "#src/lib/reviewer-health.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import {
  DEFAULT_SWEEP_POLICY,
  REVIEWER_START_FAILED_OUTCOME,
  runSweep,
  type OpenPrView,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";

// All recency checks in this fixture use the same injected clock.
// expiring-fixture: exempt -- this is the sweep's fixed clock in every case.
const NOW = Date.parse("2026-11-29T08:52:00Z");
const PR_NUMBER = 21071;
const PR_URL = "https://github.com/craigoley/remudero/pull/" + PR_NUMBER;
const TASK = "W1-T900330";
const HEAD = "3c171414c53252b0c67e91ee8d4d8ab6b0b45e1f";
const DIGEST = "v1:t15330-review-input";
const OWNER_RUN = "review-PR21071-1795942069000";
const CLAIMED_AT = "2026-11-29T08:47:49Z";
const CODE = loadedReviewerCodeSha();
const identity = { task_id: TASK, head_sha: HEAD, pr_url: PR_URL, review_input_digest: DIGEST };

type Row = Record<string, unknown>;

const claim: Row = {
  ...identity, ts: CLAIMED_AT, run_id: OWNER_RUN, step: "review.pending_posted",
  owner_pid: process.pid, owner_started_at: "2026-11-29T08:00:00Z",
};

function post(state: "pending" | "success" | "failure" | undefined, ts = CLAIMED_AT): Row {
  return { ...identity, ts, run_id: OWNER_RUN, step: "review.posted", state };
}

function startFailure(ts = "2026-11-29T08:48:41Z", runId = OWNER_RUN): Row {
  return {
    ...identity, ts, run_id: runId, step: "review.semantic_incomplete",
    reason: "required-semantic-" + REVIEWER_START_FAILED_OUTCOME,
    reviewer_outcome: REVIEWER_START_FAILED_OUTCOME,
    ...(CODE === null ? {} : { reviewer_code_sha: CODE }),
  };
}

async function observe(t: TestContext, rows: Row[]) {
  const ledger = writeLedger(rows, { scope: t });
  const reviewed: string[] = [];
  const escalated: string[] = [];
  const pr: OpenPrView = {
    prNumber: PR_NUMBER, prUrl: PR_URL, taskId: TASK, headRefName: "run-" + TASK + "-1795942000000",
    reviewState: "pending", reviewPendingSince: CLAIMED_AT, reviewPendingOwnerRunId: OWNER_RUN,
    reviewPendingStatusRunId: OWNER_RUN, checksState: "green", unmetCriteria: [], priorStrikes: 0,
    // expiring-fixture: exempt -- evaluated against NOW.
    lastActivityAt: "2026-11-29T08:47:00Z", headSha: HEAD, autoMergeArmed: false,
    reviewInputDigest: DIGEST, priorReviewAttemptsForInput: 0,
  };
  const deps: SweepDeps = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: (_view, reason) => { escalated.push(reason); },
    postReview: (view) => { reviewed.push(view.headSha); },
    ledgerPath: ledger.path,
    runId: "SWEEP-1",
    now: () => NOW,
  };
  await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
  const decisions = readFileSync(ledger.path, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Row)
    .filter(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER);
  assert.equal(decisions.length, 1, "one decision for the fixture head");
  return { reviewed, escalated, decision: decisions[0]! };
}

test("W1-T15330 criterion 1: a pending claim post followed by a start failure is re-reviewed, not deduped as delivered", async (t) => {
  const result = await observe(t, [claim, post("pending"), startFailure()]);
  assert.equal(result.decision.disposition, "post-review");
  assert.equal(result.decision.owner_gone_cause, "start-failed");
  assert.deepEqual(result.reviewed, [HEAD]);
  assert.equal(result.decision.acted, true);
});

test("W1-T15330 criterion 2: only a success or failure post marks a review key delivered", async (t) => {
  for (const state of [undefined, "pending", "success", "failure"] as const) {
    const result = await observe(t, [claim, post(state), startFailure()]);
    assert.deepEqual(result.reviewed, state === undefined || state === "pending" ? [HEAD] : [], "posted state " + state);
  }
});

test("a completed verdict still dedups and a second start failure stays held", async (t) => {
  for (const state of ["success", "failure"] as const) {
    const result = await observe(t, [claim, post("pending"), startFailure(), post(state, "2026-11-29T08:49:30Z")]);
    assert.deepEqual(result.reviewed, []);
  }
  const held = await observe(t, [
    claim, post("pending"), startFailure(),
    startFailure("2026-11-29T08:50:10Z", "review-PR21071-1795942210000"),
  ]);
  assert.deepEqual(held.reviewed, []);
  assert.equal(held.decision.disposition, "blocked-ambiguous");
  assert.match(held.escalated[0] ?? "", /refused 2 times at head 3c17141/);
  assert.equal(held.escalated.length, 1);
});
