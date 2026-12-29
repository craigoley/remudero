import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { postReviewPending, postReviewStatusGuarded, reviewInputDigest, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const TASK = "W1-T19653";
const HEAD = "a".repeat(40);
const URL = "https://github.com/acme/remudero/pull/19653";
const BODY = `Remudero-Task: ${TASK}`;
const CAPPED: ReviewVerdict = {
  state: "success", capped: true, planOnly: false, keywordOnly: false, testTheater: false, floorDegraded: false,
  summary: "remudero-review: CAPPED — 0/1 proofs executed",
  criteria: [{ claim: "the change ships", proof: "grep: ships in src/x.ts", met: true, floorMet: true,
    reason: "keyword floor only", proof_exec: "exec_error" }],
};

async function fixture(t: TestContext, held = true) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-stale-none-capped-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: 19653, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1798564455966`,
    reviewInputDigest: reviewInputDigest(HEAD, BODY), reviewState: "none", checksState: "green",
    lastActivityAt: new Date(now - 6 * 60_000).toISOString(), unmetCriteria: [], priorStrikes: 0,
    priorReviewAttemptsForInput: 0, autoMergeArmed: false,
  };
  let publications = 0;
  const settle = async (view: OpenPrView) => {
    const opts = {
      owner: "acme", repo: "remudero", sha: view.headSha, taskId: TASK, runId: `review-${++publications}`, ledgerPath,
      prUrl: URL, reviewInputDigest: view.reviewInputDigest,
      fetchLifecycle: () => ({ merged: false, closed: false }),
      fetchCurrentStatusEntry: () => undefined,
      readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }),
      post: () => {},
    };
    assert.equal((await postReviewPending({ ...opts, fetchStatus: () => ({ statuses: [] }) })).posted, true);
    const result = await postReviewStatusGuarded({ ...opts, state: "success", verdict: CAPPED,
      evidence: "no_evidence", semanticJudgement: { planOnly: false, reviewerOutcome: "success" } });
    assert.equal(result.posted, true);
    return result;
  };
  if (held) {
    const result = await settle(pr);
    assert.equal(result.effectiveState, "pending");
    assert.ok(result.cappedHold, "the real publisher settles this input with a capped hold");
  }
  const reviews: OpenPrView[] = [];
  const escalations: OpenPrView[] = [];
  const arms: OpenPrView[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-stale-none-capped", now: () => now,
    arm: view => { arms.push(view); return "armed"; },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: view => { escalations.push(view); },
    postReview: async view => { reviews.push(view); await settle(view); },
    rereadPrAtAct: view => view,
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  const rows = () => readLedgerLines(ledgerPath);
  const pass = async (over: Partial<OpenPrView> = {}) => {
    await runSweep([{ ...pr, ...over }], deps, DEFAULT_SWEEP_POLICY);
    const row = rows().findLast(line => line.step === "sweep.disposed" && line.pr_number === pr.prNumber);
    assert.ok(row);
    return row;
  };
  return { pr, ledgerPath, rows, pass, reviews, escalations, arms };
}

test("W1-T19653 criterion 1: a stale no-review view on a green head escalates once and posts no review for a settled capped input", async t => {
  const f = await fixture(t);
  for (let pass = 0; pass < 3; pass++) {
    const row = await f.pass();
    assert.equal(row.disposition, "blocked-ambiguous");
    assert.equal(row.blocker, "plan-proof-unrunnable");
    assert.equal(row.acted, pass === 0);
  }
  assert.equal(f.escalations.length, 1);
  assert.equal(f.rows().filter(row => row.step === "sweep.review_admitted").length, 0);
  assert.deepEqual(f.reviews, []);
});

test("W1-T19653 criterion 2: the no-review capped-hold escalation reason says capped, never success", async t => {
  const f = await fixture(t);
  const row = await f.pass();
  assert.equal(row.blocker, "plan-proof-unrunnable");
  assert.match(String(row.reason), /a capped hold/);
  assert.doesNotMatch(String(row.reason), /success/i);
});

test("W1-T19653 criterion 3: a changed review input on a capped head is reviewed again", async t => {
  const f = await fixture(t);
  assert.equal((await f.pass()).blocker, "plan-proof-unrunnable");
  const digest = reviewInputDigest(HEAD, `${BODY}\nCorrected proof`);
  assert.notEqual(digest, f.pr.reviewInputDigest);
  const row = await f.pass({ reviewInputDigest: digest });
  assert.equal(row.disposition, "post-review");
  assert.equal(row.acted, true);
  assert.equal(f.reviews.length, 1);
  assert.equal(f.reviews[0]?.headSha, HEAD);
  assert.equal(f.reviews[0]?.reviewInputDigest, digest);
  assert.equal(f.escalations.length, 1, "the changed input adds no escalation");
});

test("W1-T19653 criterion 4: a green no-review view under a recorded capped override is reviewed", async t => {
  const f = await fixture(t);
  assert.equal((await f.pass()).blocker, "plan-proof-unrunnable");
  appendLedger(f.ledgerPath, { run_id: "operator", task_id: TASK, step: "automerge.capped_override_granted",
    pr_url: URL, head_sha: HEAD, by: "operator", reason: "reviewed by hand" });
  const row = await f.pass();
  assert.equal(row.disposition, "post-review");
  assert.equal(row.acted, true);
  assert.equal(f.reviews.length, 1);
  assert.equal(f.reviews[0]?.reviewInputDigest, f.pr.reviewInputDigest);
  assert.equal(f.escalations.length, 1, "the override adds no escalation");
  assert.deepEqual(f.arms, []);
});

test("W1-T19653 criterion 5: a green head with no review and no capped hold is sent to the review lane once", async t => {
  const f = await fixture(t, false);
  const row = await f.pass();
  assert.equal(row.disposition, "post-review");
  assert.equal(row.acted, true);
  await f.pass();
  await f.pass();
  assert.equal(f.reviews.length, 1);
  assert.deepEqual(f.arms, []);
});

test("W1-T19653 criterion 6: a capped pending pass escalates once per head without another review", async t => {
  const f = await fixture(t);
  for (let pass = 0; pass < 3; pass++) {
    const row = await f.pass({ reviewState: "pending" });
    assert.equal(row.disposition, "blocked-ambiguous");
    assert.equal(row.blocker, "plan-proof-unrunnable");
    assert.equal(row.acted, pass === 0);
    assert.match(String(row.reason), /a capped pending hold/);
  }
  const unseen = await f.pass();
  assert.equal(unseen.disposition, "blocked-ambiguous");
  assert.equal(unseen.blocker, "plan-proof-unrunnable");
  assert.equal(unseen.acted, false, "a stale no-review view shares the pending view's escalation");
  assert.equal(f.escalations.length, 1);
  assert.deepEqual(f.reviews, []);
  assert.deepEqual(f.arms, []);
});

test("W1-T19653 criterion 7: a no-review view on a capped-held green head never arms auto-merge", async t => {
  for (const held of [true, false]) {
    const f = await fixture(t, held);
    for (let pass = 0; pass < 3; pass++) {
      const row = await f.pass();
      assert.equal(row.disposition, !held && pass === 0 ? "post-review" : "blocked-ambiguous");
    }
    assert.deepEqual(f.arms, []);
  }
});
