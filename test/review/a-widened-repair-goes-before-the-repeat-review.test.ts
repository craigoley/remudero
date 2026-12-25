/**
 * W1-T19026 — A REPAIR THAT WAITS FOR WIDER SCOPE KEEPS ITS PLACE BEFORE THE REPEAT REVIEW.
 *
 * OBSERVED 2026-12-25 (core ledger): #24087's repair asked for two files outside its task at 20:23Z and saved its work. Six minutes
 * later the same commit was queued for a repeat review because the reviewer code had moved on. The amendment had landed, but the
 * repair waited for that review from then on. #24091 did the same at 21:04Z.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { closeRepairTurn, REPEAT_REVIEW_HELD_STEP, repeatReviewHold } from "#src/lib/repeat-review-hold.js";
import { judgeReview } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, REVIEW_REQUEUED_STEP, runSweep, type Disposition, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";

const PR = 19026;
const URL = `https://github.com/acme/scratch/pull/${PR}`;
const AMENDMENT = "https://github.com/acme/scratch-ops/pull/7786";
const TASK = "W1-T19026";
const HEAD = "d1".repeat(20);
type Row = Record<string, unknown>;

const FAILED = { step: "review.posted", run_id: "review-1", task_id: TASK, pr_number: PR, pr_url: URL, head_sha: HEAD, state: "failure" };
const row = (step: string, extra: Row = {}): Row => ({ step, task_id: TASK, pr_number: PR, head_sha: HEAD, ...extra });
const ASKED = row("fix.scope_amendment", { outcome: "created", amendment_url: AMENDMENT });

/** What the rule says for a commit whose repair is not running, in a pass that may or may not start repairs. */
function holdFor(later: Row[], lane: { admits?: boolean; owns?: boolean } = {}) {
  const lines = [FAILED, row("fix.dispatch"), ...later], turns = new Set<string>();
  const fixKey = `${TASK}@${HEAD}`;
  const hold = repeatReviewHold({ fixKey, fixTaskId: TASK, prNumber: PR, headSha: HEAD, delivered: FAILED },
    { live: () => undefined, admits: lane.admits ?? true, owns: lane.owns ?? true }, lines, turns);
  closeRepairTurn(fixKey, turns);
  return hold;
}

/** One full sweep pass over the failed commit, whose reviewer code has moved on. */
async function pass(later: Row[], over: Partial<SweepDeps> = {}) {
  const ledgerPath = join(makeTempDir("widened-repair"), "ledger.ndjson");
  const verdict = judgeReview([{ claim: "the thing works", proof: "grep: the thing works in src/x.ts" }],
    { diff: "diff --git a/src/x.ts b/src/x.ts\n+the thing works\n", report: "the thing works.", headCheckoutDir: "/head", execProof: () => "fail" });
  for (const line of [{ ...FAILED, review_input_digest: "v2:widened", decision_verdict: { ...verdict, state: "failure" }, reviewer_outcome: "success",
    reviewer_code_sha: "a".repeat(40) }, row("fix.dispatch"), ...later]) appendLedger(ledgerPath, { run_id: "sweep-before", task_id: TASK, ...line } as never);
  const did: string[] = [], now = Date.now();
  const deps: SweepDeps = { ledgerPath, runId: "sweep-widened", now: () => now, arm: () => { did.push("arm"); }, close: () => assert.fail("unexpected close"),
    escalate: () => { did.push("escalate"); }, dispatchFix: () => { did.push("fix"); }, postReview: () => { did.push("review"); },
    reviewerCodeAdvance: { judge: async () => ({ status: "stale", codeSha: "a".repeat(40), originMainSha: "b".repeat(40), changedPaths: ["src/lib/review.ts"] }),
      postPending: async () => ({ posted: true }) } as never, ...over };
  await withLiveWritesAllowed(() => runSweep([{ prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, reviewInputDigest: "v2:widened", reviewState: "failure",
    checksState: "green", unmetCriteria: verdict.criteria, priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now - 90 * 60_000).toISOString() }],
    deps, DEFAULT_SWEEP_POLICY));
  const rows = readLedgerLines(ledgerPath);
  return { did, requeued: rows.filter((line) => line.step === REVIEW_REQUEUED_STEP).length, held: rows.filter((line) => line.step === REPEAT_REVIEW_HELD_STEP) };
}

test("W1-T19026 criterion 1: a pass starts no repeat review of a commit whose repair waits for its amendment", async () => {
  const swept = await pass([ASKED]);
  assert.equal(swept.requeued, 0, JSON.stringify(swept));
  assert.ok(!swept.did.includes("review"), "THE CLAIM: no reviewer is asked to judge the commit the repair will replace");
  assert.equal(swept.held[0]?.cause, "repair-widening");
  assert.match(String(swept.held[0]?.reason), /scratch-ops\/pull\/7786/, "the row names what the repair waits for");
});

test("W1-T19026 criterion 2: a pass that may start no repair holds the repeat of such a commit too", async () => {
  const swept = await pass([ASKED], { actionable: (d: Disposition) => d === "post-review" });
  assert.deepEqual([swept.did, swept.requeued], [[], 0], JSON.stringify(swept));
});

test("W1-T19026 criterion 3: an amendment that landed keeps the repair first until the repair starts again", async () => {
  const swept = await pass([ASKED, { step: "pr.terminal", state: "merged", pr_url: AMENDMENT }]);
  assert.deepEqual([swept.did, swept.requeued], [["fix"], 0], `THE CLAIM: the repair starts, and no review goes before it: ${JSON.stringify(swept)}`);
  assert.equal(holdFor([ASKED, { step: "pr.terminal", state: "merged", pr_url: AMENDMENT }])?.cause, "repair-widening");
  assert.equal(holdFor([ASKED, row("fix.dispatch")]), undefined, "the repair had its turn, and a repeat may run after it");
});

test("W1-T19026 criterion 4: the repeat runs once the amendment is closed unmerged or was taken in by a repair", () => {
  assert.equal(holdFor([ASKED, { step: "pr.terminal", state: "closed", pr_url: AMENDMENT }]), undefined);
  assert.equal(holdFor([ASKED, row("fix.scope_amendment", { outcome: "amendment_merged", amendment_url: AMENDMENT })]), undefined);
  assert.equal(holdFor([ASKED, { step: "pr.terminal", state: "closed", pr_url: URL.replace(String(PR), "1") }])?.cause, "repair-widening",
    "another pull request's end says nothing about it");
});

test("W1-T19026 criterion 5: the repeat runs when a person or no repair owns the commit, and for another commit or a refused ask", () => {
  assert.equal(holdFor([ASKED], { owns: false, admits: false }), undefined, "a failure the repair lane gave up is judged again");
  assert.equal(holdFor([{ ...ASKED, head_sha: "e2".repeat(20) }]), undefined);
  assert.equal(holdFor([{ ...ASKED, outcome: "refused" }]), undefined);
});
