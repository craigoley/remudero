/**
 * W1-T15997 — a pending-CI head with no review is sent to the review lane once.
 *
 * OBSERVED 2026-12-26 on #24313: the review sent at "checks pending 6m" held its capped pass at 10:18:54Z. At 10:22:26Z a
 * view built on a list read before that review's pending post still showed no review, and the same input was reviewed again.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { postReviewPending, postReviewStatusGuarded, reviewInputDigest, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const TASK = "W1-T15997";
const HEAD = "a".repeat(40);
const URL = "https://github.com/acme/remudero/pull/15997";
const BODY = `Remudero-Task: ${TASK}`;
const CAPPED: ReviewVerdict = {
  state: "success", capped: true, planOnly: false, keywordOnly: false, testTheater: false, floorDegraded: false,
  summary: "remudero-review: CAPPED — 0/1 proofs executed",
  criteria: [{ claim: "the change ships", proof: "grep: ships in src/x.ts", met: true, floorMet: true,
    reason: "keyword floor only", proof_exec: "exec_error" }],
};

/** A six-minute pending head with no review, whose review lane claims the head and holds a capped pass. */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-pending-6m-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const now = Date.now();
  const since = new Date(now - 6 * 60_000).toISOString();
  const pr: OpenPrView = {
    prNumber: 15997, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1798314998014`,
    reviewInputDigest: reviewInputDigest(HEAD, BODY), reviewState: "none", checksState: "pending",
    checksPendingSince: since, lastActivityAt: since, unmetCriteria: [], priorStrikes: 0,
    priorReviewAttemptsForInput: 0, autoMergeArmed: false,
  };
  const reviews: OpenPrView[] = [];
  const escalations: OpenPrView[] = [];
  const arms: OpenPrView[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-pending-6m", now: () => now,
    arm: view => { arms.push(view); return "armed"; },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: view => { escalations.push(view); },
    postReview: async view => {
      reviews.push(view);
      const opts = {
        owner: "acme", repo: "remudero", sha: view.headSha, taskId: TASK, runId: `review-${reviews.length}`, ledgerPath,
        prUrl: URL, reviewInputDigest: view.reviewInputDigest,
        fetchLifecycle: () => ({ merged: false, closed: false }),
        fetchCurrentStatusEntry: () => undefined,
        readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }),
        post: () => {},
      };
      assert.equal((await postReviewPending({ ...opts, fetchStatus: () => ({ statuses: [] }) })).posted, true);
      const held = await postReviewStatusGuarded({ ...opts, state: "success", verdict: CAPPED,
        evidence: "no_evidence", semanticJudgement: { planOnly: false, reviewerOutcome: "success" } });
      assert.ok(held.cappedHold, "the real publisher records the capped hold");
    },
  };
  /** One sweep pass. The default view is the one the list read built before the review posted anything. */
  const pass = async (over: Partial<OpenPrView> = {}) => {
    await runSweep([{ ...pr, ...over }], deps, DEFAULT_SWEEP_POLICY);
    const row = readLedgerLines(ledgerPath).findLast(line => line.step === "sweep.disposed");
    assert.ok(row);
    return row;
  };
  return { pass, reviews, escalations, arms, now };
}

test("a six-minute pending CI head with no review enters the review lane once", async t => {
  const f = fixture(t);
  const first = await f.pass();
  assert.equal(first.disposition, "post-review");
  assert.equal(first.acted, true);
  assert.match(String(first.reason), /^checks pending 6m, review never posted/);
  await f.pass();
  await f.pass();
  assert.equal(f.reviews.length, 1, "the unchanged input is not reviewed again");
});

test("a six-minute pending CI head with no review keeps waiting without escalation", async t => {
  const f = fixture(t);
  await f.pass();
  for (const view of [{}, { reviewState: "pending" as const }]) {
    const row = await f.pass(view);
    assert.equal(row.disposition, "wait");
    assert.equal(row.blocker, "awaiting-ci");
    assert.match(String(row.reason), /checks pending 6m \(< 60m ceiling\)/);
  }
  assert.equal(f.escalations.length, 0);
});

test("a six-minute pending CI head with no review is never armed while checks remain pending", async t => {
  const f = fixture(t);
  await f.pass();
  assert.equal((await f.pass()).disposition, "wait", "the capped hold leaves the head waiting on CI");
  assert.equal(f.arms.length, 0);
});

test("W1-T15997: the capped hold keeps the CI ceiling and binds only its own input while checks are pending", async t => {
  const f = fixture(t);
  await f.pass();
  const overdue = await f.pass({ checksPendingSince: new Date(f.now - 60 * 60_000).toISOString() });
  assert.equal(overdue.disposition, "blocked-ambiguous");
  assert.match(String(overdue.reason), /^stale-pending/);
  const headSha = "b".repeat(40);
  assert.equal((await f.pass({ headSha, reviewInputDigest: reviewInputDigest(headSha, BODY) })).disposition, "post-review");
  assert.equal(f.reviews.at(-1)?.headSha, headSha);
  const reviewed = f.reviews.length;
  const settled = await f.pass({ checksState: "green", checksPendingSince: undefined });
  assert.equal(settled.review_view_settled, "capped-hold-without-status", "the same input takes its own hold once CI ends");
  assert.equal(settled.disposition, "blocked-ambiguous");
  assert.equal(f.reviews.length, reviewed, "the held input is not reviewed again");
  const revisedInput = reviewInputDigest(HEAD, `${BODY}\nEdited proof`);
  const green = await f.pass({ checksState: "green", checksPendingSince: undefined, reviewInputDigest: revisedInput });
  assert.equal(green.disposition, "post-review", "a finished-CI head with no review keeps its own route");
  assert.equal(f.reviews.at(-1)?.reviewInputDigest, revisedInput);
  assert.equal(f.arms.length, 0);
});
