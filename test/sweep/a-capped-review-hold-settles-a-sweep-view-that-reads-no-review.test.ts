import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { rotateLedger } from "#src/lib/ledger.js";
import { postReviewPending, postReviewStatusGuarded, reviewInputDigest, type ReviewVerdict } from "#src/lib/review.js";
import {
  DEFAULT_SWEEP_POLICY, REVIEW_REQUEUED_STEP, REVIEWER_IMAGE_CHANGED, deriveDisposition, readLiveLedgerRows, runSweep, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const TASK = "W1-T19643";
const HEAD = "a".repeat(40);
const URL = "https://github.com/acme/remudero/pull/19643";
const BODY = `Remudero-Task: ${TASK}`;
const DIGEST = reviewInputDigest(HEAD, BODY);
const OTHER_INPUT = reviewInputDigest(HEAD, `${BODY}\nEdited proof`);
const UNMET = { claim: "the proof passes", proof: "grep: ships in src/x.ts", met: false, reason: "no hit", proof_exec: "executed_fail" } as const;
const CAPPED: ReviewVerdict = {
  state: "success", capped: true, planOnly: false, keywordOnly: false, testTheater: false, floorDegraded: false,
  summary: "remudero-review: CAPPED — 0/1 proofs executed",
  criteria: [{ ...UNMET, met: true, floorMet: true, proof_exec: "exec_error" }],
};

function fixture(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  const ledgerPath = ledger.path;
  const pr: OpenPrView = {
    prNumber: 19643, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1798539531348`,
    reviewInputDigest: DIGEST, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: new Date().toISOString(),
  };
  const reviews: OpenPrView[] = [];
  const fixes: OpenPrView[] = [];
  const escalations: OpenPrView[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-capped-settle",
    arm: () => assert.fail("unexpected arm"),
    close: () => assert.fail("unexpected close"),
    postReview: view => { reviews.push(view); },
    dispatchFix: view => { fixes.push(view); },
    escalate: view => { escalations.push(view); },
    rereadPrAtAct: view => view,
    parkedPr: {
      planFilingTarget: { owner: "acme", repo: "remudero", checkoutDir: ledger.dir },
      readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }),
      reserveTaskId: () => assert.fail("unexpected task reservation"),
      landTaskFiles: async () => assert.fail("unexpected task filing"),
      closePr: async () => assert.fail("unexpected parked PR close"),
    },
  };
  const rows = () => readLiveLedgerRows(ledgerPath);
  const sweep = async (view = pr, run: typeof runSweep | typeof runSweepLightPass = runSweep) => {
    await run([view], deps, DEFAULT_SWEEP_POLICY);
    const disposed = rows().findLast(row => row.step === "sweep.disposed" && row.pr_number === pr.prNumber);
    assert.ok(disposed);
    return disposed;
  };
  let holdRuns = 0;
  const hold = async (digest = DIGEST, delivery: "posted" | "refused" | "failed" = "posted") => {
    const opts = {
      owner: "acme", repo: "remudero", sha: HEAD, taskId: TASK, runId: `review-hold-${++holdRuns}`, ledgerPath,
      prUrl: URL, reviewInputDigest: digest,
      fetchLifecycle: () => ({ merged: false, closed: false }),
      fetchCurrentStatusEntry: () => undefined,
      readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }),
      post: (status: { state: string }) => assert.equal(status.state, "pending"),
    };
    assert.equal((await postReviewPending({ ...opts, fetchStatus: () => ({ statuses: [] }) })).posted, true);
    const result = await postReviewStatusGuarded({ ...opts, state: "success", verdict: CAPPED,
      fetchLifecycle: () => ({ merged: false, closed: false, reviewInputDigest: delivery === "refused" ? OTHER_INPUT : digest }),
      post: status => {
        opts.post(status);
        if (delivery === "failed") throw new Error("status transport failed");
      },
      evidence: "no_evidence", semanticJudgement: { planOnly: false, reviewerOutcome: "success" } });
    assert.equal(result.posted, delivery === "posted");
    assert.ok(result.cappedHold);
    const row = rows().findLast(row => row.step === "review.capped_pass_held" && row.run_id === opts.runId);
    assert.ok(row?.ts);
    return row.ts;
  };
  return { ledger, pr, rows, sweep, hold, reviews, fixes, escalations };
}

test("W1-T19643 criterion 1: a capped hold settles a view that reads no review", async t => {
  for (const run of [runSweep, runSweepLightPass]) {
    const f = fixture(t);
    assert.equal(deriveDisposition(f.pr, DEFAULT_SWEEP_POLICY).disposition, "post-review");
    const older = await f.hold();
    // The two holds are told apart by their time, so the second waits for the next millisecond.
    while (Date.now() <= Date.parse(String(older))) await new Promise(resolve => setImmediate(resolve));
    const deliveredAt = await f.hold();
    assert.notEqual(older, deliveredAt);
    await f.hold(OTHER_INPUT);
    await f.hold(DIGEST, "failed");
    const disposed = await f.sweep(f.pr, run);
    assert.equal(disposed.review_view_settled, "capped-hold-without-status");
    assert.equal(disposed.review_view_settled_at, deliveredAt);
    assert.equal(disposed.disposition, "blocked-ambiguous");
    assert.equal(disposed.blocker, "plan-proof-unrunnable");
    assert.match(String(disposed.reason), /capped pending hold/);
    assert.equal(f.escalations.length, 1);
    assert.equal(f.escalations[0]?.reviewState, "pending");
    assert.deepEqual(f.reviews, []);
    assert.deepEqual(f.fixes, []);
    assert.equal(f.rows().some(row => row.step === "sweep.review_admitted"), false);
  }

  for (const delivery of ["refused", "failed"] as const) {
    const f = fixture(t);
    await f.hold(DIGEST, delivery);
    assert.ok(f.rows().some(row => row.step === `review.post_${delivery}` && row.attempted_state === "pending"));
    const disposed = await f.sweep();
    assert.equal(Object.hasOwn(disposed, "review_view_settled"), false);
    assert.deepEqual(f.escalations, []);
  }

  const rotated = fixture(t);
  await rotated.hold(DIGEST, "failed");
  assert.ok(rotated.rows().some(row => row.step === "review.post_failed"));
  assert.equal(rotateLedger(rotated.ledger.path, { ceilingBytes: 1, smoothingWindowMs: 0 }).rotated, true);
  assert.ok(rotated.rows().some(row => row.step === "review.capped_pass_held"));
  assert.ok(rotated.rows().some(row => row.step === "review.post_failed"), "an open pull request's failed post stays beside its hold");
  const disposed = await rotated.sweep(rotated.pr, runSweepLightPass);
  assert.equal(Object.hasOwn(disposed, "review_view_settled"), false);
  assert.deepEqual(rotated.escalations, []);
});

test("W1-T19643 criterion 2: a delivered failure settles a view that reads none only for its exact head and input with unmet criteria and no requeue release", async t => {
  for (const scenario of ["exact failure", "failure after a capped hold", "other head", "other input", "no unmet criteria", "released"] as const) {
    const f = fixture(t);
    if (scenario === "failure after a capped hold") await f.hold();
    const ts = new Date().toISOString();
    const head = scenario === "other head" ? "b".repeat(40) : HEAD;
    const digest = scenario === "other input" ? OTHER_INPUT : reviewInputDigest(head, BODY);
    const unmet = scenario === "no unmet criteria" ? [] : [UNMET];
    f.ledger.append([{
      run_id: "review-failure", task_id: TASK, step: "review.posted", ts,
      pr_url: URL, head_sha: head, review_input_digest: digest, state: "failure", failure_class: "criteria_unmet",
      unmet_criteria: unmet.map(criterion => criterion.claim), reasons: unmet.map(criterion => criterion.reason),
      decision_verdict: { state: "failure", summary: "remudero-review: FAIL", criteria: unmet },
    }]);
    if (scenario === "released") f.ledger.append([{
      run_id: "image-refresh", task_id: TASK, step: REVIEW_REQUEUED_STEP, pr_number: f.pr.prNumber, ts,
      head_sha: HEAD, reason: REVIEWER_IMAGE_CHANGED, new_image_sha: "image-b",
      review_key: `input:${JSON.stringify([TASK, URL, HEAD, DIGEST])}`,
    }]);
    const disposed = await f.sweep();
    if (scenario === "exact failure" || scenario === "failure after a capped hold") {
      assert.equal(disposed.review_view_settled, "verdict-without-status");
      assert.equal(disposed.review_view_settled_at, ts);
      assert.equal(disposed.disposition, "blocked-fixable");
      assert.equal(f.fixes.length, 1);
      assert.deepEqual(f.fixes[0]?.unmetCriteria.map(criterion => criterion.claim), [UNMET.claim]);
      assert.deepEqual(f.reviews, []);
    } else {
      assert.equal(Object.hasOwn(disposed, "review_view_settled"), false, scenario);
      assert.deepEqual(f.fixes, [], scenario);
    }
    if (scenario === "other input") {
      await f.hold();
      const held = await f.sweep();
      assert.equal(held.review_view_settled, "capped-hold-without-status");
      assert.equal(held.blocker, "plan-proof-unrunnable");
      assert.deepEqual(f.fixes, [], "a capped hold cannot route another input's delivered failure to a fix");
    }
  }
});
