import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { postReviewPending, postReviewStatusGuarded, reviewInputDigest, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, reviewInFlightOnHead, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const TASK = "W1-T16614";
const HEAD = "a".repeat(40);
const URL = "https://github.com/acme/remudero/pull/16614";
const BODY = `Remudero-Task: ${TASK}`;
const RUN = "review-capped-hold";
const CAPPED: ReviewVerdict = {
  state: "success", capped: true, planOnly: false, keywordOnly: false, testTheater: false, floorDegraded: false,
  summary: "remudero-review: CAPPED — 0/1 proofs executed",
  criteria: [{ claim: "the change ships", proof: "grep: ships in src/x.ts", met: true, floorMet: true,
    reason: "keyword floor only", proof_exec: "exec_error" }],
};

async function fixture(t: TestContext, priorFailures = false) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-capped-hold-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const now = Date.now();
  const digest = reviewInputDigest(HEAD, BODY);
  if (priorFailures) for (let attempt = 0; attempt <= DEFAULT_SWEEP_POLICY.strikeCap; attempt++) {
    appendLedger(ledgerPath, { run_id: `failed-${attempt}`, task_id: TASK, step: "review.post_refused",
      pr_url: URL, head_sha: HEAD, review_input_digest: digest,
      reason: "post-review attempt threw — standing down rather than retrying this head unbounded: transient read error" });
  }
  const pr: OpenPrView = {
    prNumber: 16614, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1797345821804`,
    reviewInputDigest: digest, reviewState: "pending", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - 3_600_000).toISOString(),
    reviewPendingSince: new Date(now - 2 * 3_600_000).toISOString(),
    reviewPendingOwnerRunId: RUN, reviewPendingStatusRunId: RUN, reviewPendingStatusId: 1, reviewPendingOwnerDead: true,
  };
  const posts: string[] = [];
  const opts = {
    owner: "acme", repo: "remudero", sha: HEAD, taskId: TASK, runId: RUN, ledgerPath,
    prUrl: URL, reviewInputDigest: digest,
    fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchCurrentStatusEntry: () => undefined,
    readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }),
    post: (status: { state: string }) => { posts.push(status.state); },
  };
  const claim = await postReviewPending({ ...opts, fetchStatus: () => ({ statuses: [] }) });
  assert.equal(claim.posted, true);
  const held = await postReviewStatusGuarded({ ...opts, state: "success", verdict: CAPPED,
    evidence: "no_evidence", semanticJudgement: { planOnly: false, reviewerOutcome: "success" } });
  assert.equal(held.effectiveState, "pending");
  assert.ok(held.cappedHold);
  assert.deepEqual(posts, ["pending", "pending"], "the real publisher keeps a capped pass pending");
  const reviews: OpenPrView[] = [];
  const escalations: OpenPrView[] = [];
  const arms: OpenPrView[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-capped-hold", now: () => now,
    arm: candidate => { arms.push(candidate); return "armed"; },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: candidate => { escalations.push(candidate); },
    postReview: candidate => { reviews.push(candidate); },
    rereadPrAtAct: candidate => candidate,
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  const rows = () => readLedgerLines(ledgerPath);
  const run = async (over: Partial<OpenPrView> = {}) => {
    await runSweep([{ ...pr, ...over }], deps, DEFAULT_SWEEP_POLICY);
    const row = rows().findLast(line => line.step === "sweep.disposed" && line.pr_number === pr.prNumber);
    assert.ok(row);
    return row;
  };
  return { pr, ledgerPath, rows, run, reviews, escalations, arms };
}

test("W1-T16614 criterion 1: a capped pending pass escalates once per head without another review", async t => {
  const f = await fixture(t, true);
  for (let pass = 0; pass < 3; pass++) {
    const row = await f.run();
    assert.equal(row.disposition, "blocked-ambiguous");
    assert.equal(row.blocker, "plan-proof-unrunnable");
    assert.equal(row.acted, pass === 0);
    assert.match(String(row.reason), /CAPPED.*no operator override/);
  }
  assert.equal(f.escalations.length, 1);
  assert.equal((f.escalations[0] as (OpenPrView & { reviewCappedPassHeld?: true }) | undefined)?.reviewCappedPassHeld,
    true, "the production ledger supplies the marker");
  assert.equal(f.escalations[0]?.reviewPendingOwnerGone, undefined, "a hold is not a dead owner");
  assert.equal(f.escalations[0]?.reviewPendingOwnerDead, undefined);
  assert.equal(f.rows().filter(row => row.step === "sweep.review_admitted").length, 0);
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.arms, []);
});

test("W1-T16614 criterion 2: a settled hold ends its claim and changed inputs or overrides re-earn review", async t => {
  const f = await fixture(t);
  assert.equal(reviewInFlightOnHead({ ...f.pr, reviewPendingOwnerDead: undefined }, f.rows(), () => true, () => true),
    undefined, "even a live process has no claim after its capped hold");
  const held = await f.run({ reviewPendingOwnerDead: undefined });
  assert.equal(held.disposition, "blocked-ambiguous", "a settled hold cannot become an orphaned pending claim");

  const newHead = "b".repeat(40);
  const pushed = await f.run({ headSha: newHead, reviewInputDigest: reviewInputDigest(newHead, BODY), reviewState: "none" });
  assert.equal(pushed.disposition, "post-review");
  assert.equal(f.reviews.at(-1)?.headSha, newHead);
  const editedDigest = reviewInputDigest(HEAD, `${BODY}\nCorrected proof`);
  const edited = await f.run({ reviewInputDigest: editedDigest });
  assert.equal(edited.disposition, "post-review", JSON.stringify(edited));
  assert.equal(f.reviews.at(-1)?.reviewInputDigest, editedDigest);

  appendLedger(f.ledgerPath, { run_id: "operator", task_id: TASK, step: "automerge.capped_override_granted",
    pr_url: URL, head_sha: newHead, by: "operator", reason: "reviewed by hand" });
  assert.equal((await f.run()).disposition, "blocked-ambiguous", "an override on another head grants nothing here");
  appendLedger(f.ledgerPath, { run_id: "operator", task_id: TASK, step: "automerge.capped_override_granted",
    pr_url: URL, head_sha: HEAD, by: "operator", reason: "reviewed by hand" });
  assert.equal((await f.run()).disposition, "post-review");
  assert.equal(f.reviews.at(-1)?.reviewInputDigest, f.pr.reviewInputDigest);
  assert.equal(f.reviews.length, 3);
  assert.equal(f.escalations.length, 1, "the unchanged head retains its one escalation");
  assert.deepEqual(f.arms, [], "an override still requires the pending review to finish");

  const rotated = await fixture(t);
  assert.ok(rotated.rows().some(row => row.step === "review.capped_pass_held"));
  appendLedger(rotated.ledgerPath, { run_id: "noise", task_id: "NOISE", step: "ci.polling", detail: "x".repeat(2048) });
  assert.equal(rotateLedger(rotated.ledgerPath, { ceilingBytes: 1024, smoothingWindowMs: 0 }).rotated, true);
  assert.equal(reviewInFlightOnHead({ ...rotated.pr, reviewPendingOwnerDead: undefined }, rotated.rows(), () => true, () => true),
    undefined, "rotation must preserve the row that settles the claim");
  assert.equal((await rotated.run()).disposition, "blocked-ambiguous", "rotation must not reopen a settled capped hold");
  const repeated = await rotated.run();
  assert.equal(repeated.disposition, "blocked-ambiguous");
  assert.equal(repeated.acted, false, "rotation must not repeat the escalation on the next pass");
  assert.equal(rotated.escalations.length, 1);
  assert.deepEqual(rotated.reviews, []);
});
