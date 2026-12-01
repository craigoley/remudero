import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { REVIEWER_CODE_ADVANCED } from "#src/lib/review.js";
import { loadedReviewerCodeSha } from "#src/lib/reviewer-health.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import {
  DEFAULT_SWEEP_POLICY,
  drainInFlightReviews,
  REVIEWER_START_FAILED_OUTCOME,
  REVIEW_REQUEUED_STEP,
  REVIEW_STATUS_RESTORED_STEP,
  runSweep,
  runSweepLightPass,
  type OpenPrView,
  type ReviewDispatchMode,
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
const OLD_CODE = "a".repeat(40);
const NEW_CODE = "b".repeat(40);
const HOLD_SINCE = "2026-11-29T07:30:00Z";
const HOLD_RUN = `review-PR${PR_NUMBER}-${Date.parse(HOLD_SINCE)}`;
const HELD_VIEW: Partial<OpenPrView> = {
  reviewPendingSince: HOLD_SINCE, reviewPendingOwnerRunId: HOLD_RUN, reviewPendingStatusRunId: HOLD_RUN,
  reviewVerdictPostedAt: "2026-11-29T07:40:00Z",
};
const CRITERION = { claim: "the proof completed", proof: "unit test: the proof completed" };
const identity = { task_id: TASK, head_sha: HEAD, pr_url: PR_URL, review_input_digest: DIGEST };

type Row = Record<string, unknown>;

const claim: Row = {
  ...identity, ts: CLAIMED_AT, run_id: OWNER_RUN, step: "review.pending_posted",
  owner_pid: process.pid, owner_started_at: "2026-11-29T08:00:00Z",
};

function post(state: "pending" | "success" | "failure", ts = CLAIMED_AT): Row {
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

function hold(cannotEvaluate = false): Row[] {
  return [
    { ...claim, ts: HOLD_SINCE, run_id: HOLD_RUN, owner_started_at: "2026-11-29T07:29:00Z" },
    {
      ...post("pending", "2026-11-29T07:40:01Z"), run_id: HOLD_RUN,
      decision_verdict: {
        state: "pending", cannotEvaluate, summary: cannotEvaluate ? "remudero-review: cannot-evaluate" : "remudero-review: inconclusive-load",
        criteria: [
          { ...CRITERION, met: false, proof_exec: "inconclusive_load", load: { start: { load1: 30 }, end: { load1: 41 } } },
          ...(cannotEvaluate ? [{ claim: "the second proof completed", proof: "unit test: the second proof completed",
            met: false, proof_exec: "cannot_evaluate" }] : []),
        ],
      },
    },
  ];
}

function terminal(state: "success" | "failure", code: string, runId: string, ts: string): Row {
  const met = state === "success";
  return {
    ...post(state, ts), run_id: runId, reviewer_code_sha: code, reviewer_outcome: state,
    ...(met ? {} : { unmet_criteria: [CRITERION.claim], reasons: ["the proof failed"], failure_class: "criteria_unmet" }),
    decision_verdict: { state, cannotEvaluate: false, summary: met ? "remudero-review: PASS" : "remudero-review: FAIL",
      criteria: [{ ...CRITERION, met, proof_exec: met ? "executed_pass" : "executed_fail" }] },
  };
}

function fixture(t: TestContext, rows: Row[], view: Partial<OpenPrView> = {}) {
  const ledger = writeLedger(rows, { scope: t });
  const reviewed: string[] = [];
  const restored: Extract<ReviewDispatchMode, { kind: "restore" }>[] = [];
  const escalated: string[] = [];
  const pr: OpenPrView = {
    prNumber: PR_NUMBER, prUrl: PR_URL, taskId: TASK, headRefName: "run-" + TASK + "-1795942000000",
    reviewState: "pending", reviewPendingSince: CLAIMED_AT, reviewPendingOwnerRunId: OWNER_RUN,
    reviewPendingStatusRunId: OWNER_RUN, checksState: "green", unmetCriteria: [], priorStrikes: 0,
    // expiring-fixture: exempt -- evaluated against NOW.
    lastActivityAt: "2026-11-29T08:47:00Z", headSha: HEAD, autoMergeArmed: false,
    reviewInputDigest: DIGEST, priorReviewAttemptsForInput: 0,
    ...view,
  };
  const deps: Omit<SweepDeps, "runId"> = {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: (_view, reason) => { escalated.push(reason); },
    postReview: (view, mode) => {
      if (mode?.kind === "restore") {
        restored.push(mode);
        ledger.append([{
          ...identity, step: REVIEW_STATUS_RESTORED_STEP, ts: new Date(NOW).toISOString(),
          run_id: "restore-fixture", regression_key: mode.regressionKey,
        }]);
      } else {
        assert.ok(mode === undefined || mode.kind === "full-review", JSON.stringify(mode));
        reviewed.push(view.headSha);
      }
    },
    ledgerPath: ledger.path,
    now: () => NOW,
    sampleLoad: () => ({ load1: 50 }),
    readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 65_536, floorMib: 1_024 }),
  };
  const readRows = () => readFileSync(ledger.path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Row);
  let pass = 0;
  async function run(over: Partial<OpenPrView> = {}, effects: Partial<SweepDeps> = {}) {
    const runId = `SWEEP-${++pass}`;
    await runSweep([{ ...pr, ...over }], { ...deps, ...effects, runId }, DEFAULT_SWEEP_POLICY);
    const decisions = readRows()
      .filter(row => row.step === "sweep.disposed" && row.pr_number === PR_NUMBER && row.run_id === runId);
    assert.equal(decisions.length, 1, "one decision for the fixture head per pass");
    return { reviewed, restored, escalated, decision: decisions[0]! };
  }
  async function lightPass(peer: OpenPrView) {
    await runSweepLightPass([pr, peer], { ...deps, runId: `LIGHT-${++pass}` }, {
      ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1,
    });
    await drainInFlightReviews({ boundMs: 1_000 });
  }
  return { run, lightPass, reviewed, append: ledger.append, readRows };
}

async function requeueAndReview(f: ReturnType<typeof fixture>, state: "success" | "failure") {
  const deliveredRun = "review-old-code";
  f.append([terminal(state, OLD_CODE, deliveredRun, "2026-11-29T07:50:00Z")]);
  const pendingPosts: number[] = [];
  const result = await f.run({}, { reviewerCodeAdvance: {
    judge: async sha => {
      assert.equal(sha, OLD_CODE);
      return { status: "stale", codeSha: OLD_CODE, originMainSha: NEW_CODE };
    },
    postPending: async pr => { pendingPosts.push(pr.prNumber); return { posted: true }; },
  } });
  const requeues = f.readRows().filter(row => row.step === REVIEW_REQUEUED_STEP && row.reason === REVIEWER_CODE_ADVANCED);
  assert.equal(requeues.length, 1);
  assert.equal(requeues[0]?.delivered_run_id, deliveredRun);
  assert.equal(requeues[0]?.delivered_state, state);
  assert.deepEqual(pendingPosts, state === "failure" ? [PR_NUMBER] : []);
  assert.equal(result.decision.acted, true, JSON.stringify(result.decision));
  assert.deepEqual(result.restored, []);
  return requeues[0]!;
}

test("W1-T15330 criterion 1: a pending claim post followed by a start failure is re-reviewed, not deduped as delivered", async (t) => {
  const result = await fixture(t, [claim, post("pending"), startFailure()]).run();
  assert.equal(result.decision.disposition, "post-review");
  assert.equal(result.decision.owner_gone_cause, "start-failed");
  assert.deepEqual(result.reviewed, [HEAD]);
  assert.equal(result.decision.acted, true);
});

test("W1-T15330 criterion 2: only a success or failure post marks a review key delivered", async (t) => {
  const f = fixture(t, hold(true), { ...HELD_VIEW, lastActivityAt: HOLD_SINCE, createdAt: HOLD_SINCE });
  const peerHead = "c".repeat(40);
  const peer: OpenPrView = {
    prNumber: PR_NUMBER + 1, prUrl: `https://github.com/craigoley/remudero/pull/${PR_NUMBER + 1}`,
    taskId: "W1-T900331", headSha: peerHead, reviewState: "none", checksState: "green", autoMergeArmed: false,
    lastActivityAt: CLAIMED_AT, createdAt: CLAIMED_AT, unmetCriteria: [], priorStrikes: 0, reviewInputDigest: "v1:peer",
  };
  for (let pass = 1; pass <= 3; pass++) {
    await f.lightPass(peer);
    assert.deepEqual(f.reviewed, Array<string>(pass).fill(peerHead), `the green peer gets the only slot on pass ${pass}`);
  }

  await requeueAndReview(f, "success");
  assert.deepEqual(f.reviewed, [peerHead, peerHead, peerHead, HEAD]);

  // The replacement posts pending, then fails at startup. Its claim cannot resurrect the old verdict.
  const startedAt = "2026-11-29T08:52:01Z";
  const replacementRun = `review-PR${PR_NUMBER}-${Date.parse(startedAt)}`;
  f.append([{ ...claim, ts: startedAt, run_id: replacementRun }, { ...post("pending", startedAt), run_id: replacementRun },
    startFailure("2026-11-29T08:52:02Z", replacementRun)]);
  const retry = await f.run({ reviewPendingSince: startedAt, reviewPendingOwnerRunId: replacementRun,
    reviewPendingStatusRunId: replacementRun, reviewVerdictPostedAt: startedAt }, { now: () => NOW + 60_000 });
  assert.equal(retry.decision.owner_gone_cause, "start-failed");
  assert.equal(retry.decision.acted, true, JSON.stringify(retry.decision));
  assert.deepEqual(retry.reviewed, [peerHead, peerHead, peerHead, HEAD, HEAD]);
});

test("a completed verdict still dedups and a second start failure stays held", async (t) => {
  for (const state of ["success", "failure"] as const) {
    const f = fixture(t, hold(), HELD_VIEW);
    const requeue = await requeueAndReview(f, state);
    assert.deepEqual(f.reviewed, [HEAD], "a superseded load hold cannot block the re-review");

    const freshRun = "review-new-code";
    f.append([
      terminal(state, NEW_CODE, freshRun, "2026-11-29T08:52:01Z"),
      // A racing sweep recorded a request against the old verdict after the replacement completed.
      { ...requeue, run_id: "SWEEP-RACING", ts: "2026-11-29T08:52:02Z" },
    ]);
    const after = await f.run({}, { now: () => NOW + 60_000, reviewerCodeAdvance: {
      judge: async sha => {
        assert.equal(sha, NEW_CODE);
        return { status: "fresh", codeSha: NEW_CODE, originMainSha: NEW_CODE, advance: "none" };
      },
      postPending: async () => assert.fail("the current verdict needs no requeue"),
    } });
    assert.deepEqual(after.reviewed, [HEAD], "the older requeue cannot release the replacement verdict");
    if (state === "success") assert.equal(after.restored.length, 1, "the latest success can still settle the pending status");
    else assert.equal(after.decision.review_view_settled_at, "2026-11-29T08:52:01Z", JSON.stringify(after.decision));
  }
  const held = await fixture(t, [
    claim, post("pending"), startFailure(),
    startFailure("2026-11-29T08:50:10Z", "review-PR21071-1795942210000"),
  ]).run();
  assert.deepEqual(held.reviewed, []);
  assert.equal(held.decision.disposition, "blocked-ambiguous");
  assert.match(held.escalated[0] ?? "", /refused 2 times at head 3c17141/);
  assert.equal(held.escalated.length, 1);
});

test("W1-T15330 invariant: a stale pending status after an inconclusive-load hold and a newer delivered success is restored once", async (t) => {
  const { run } = fixture(t, [
    ...hold(),
    terminal("success", CODE ?? HEAD, "review-PR21071-1795938240000", "2026-11-29T07:50:00Z"),
  ], HELD_VIEW);

  const first = await run();
  const expected = [{ kind: "restore", judgedHeadSha: HEAD,
    regressionKey: `input:${JSON.stringify([TASK, PR_URL, HEAD, DIGEST])}|${HOLD_SINCE}` }];
  assert.deepEqual(first.restored, expected, JSON.stringify(first.decision));
  assert.deepEqual(first.reviewed, []);
  assert.equal(first.decision.acted, true);

  const second = await run();
  assert.deepEqual(second.restored, expected);
  assert.deepEqual(second.reviewed, []);
  assert.equal(second.decision.acted, false);
  assert.equal(second.decision.deduped, true);
  assert.match(String(second.decision.stand_down_reason), /already DELIVERED/);
});
