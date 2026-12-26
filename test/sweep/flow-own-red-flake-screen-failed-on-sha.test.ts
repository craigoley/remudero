import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

const NOW = Date.now();
const URL = "https://github.com/craigoley/remudero/pull/16499";
const HEAD = "a".repeat(40);
const CODE = "c".repeat(40);
const MAIN = "e".repeat(40);
const DIGEST = "v2:t16499";

async function run(over: Partial<OpenPrView>) {
  const ledgerPath = join(makeTempDir("t16499-sweep"), "ledger.ndjson");
  if (over.redRequiredChecks?.length === 0) appendLedger(ledgerPath, {
    ts: new Date(NOW - 3_600_000).toISOString(), run_id: "review-original", task_id: "W1-T16499", step: "review.posted",
    state: over.reviewState ?? "success", pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, reviewer_code_sha: CODE,
  });
  if (over.reviewState === "failure") appendLedger(ledgerPath, spentRepairTurn({ run_id: "review-original", task_id: "W1-T16499", head_sha: HEAD }, 16499));
  const pr: OpenPrView = {
    prNumber: 16499, prUrl: URL, taskId: "W1-T16499", headSha: HEAD, reviewInputDigest: DIGEST,
    reviewState: "success", checksState: "red", redRequiredChecks: ["flake-screen"],
    ciFailures: [{ name: "flake-screen", conclusion: "FAILURE", jobId: "1649901", logTail: "test failed" }],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    ...over,
  };
  const reruns: string[] = [];
  const fixes: number[] = [];
  const posts: string[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "t16499", now: () => NOW,
    reviewerCodeAdvance: {
      judge: async () => ({ status: "stale", codeSha: MAIN, originMainSha: MAIN, changedPaths: ["src/lib/review.ts"] }),
      postPending: async (target) => { posts.push(target.headSha); return { posted: true }; },
    },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: (target) => { fixes.push(target.prNumber); }, escalate: () => assert.fail("unexpected escalation"),
    postReview: () => {}, requeueCheck: async (_target, check) => { reruns.push(check.name); return true; },
  };
  await withLiveWritesAllowed(() => runSweep([pr], deps, DEFAULT_SWEEP_POLICY));
  const rows = readLedgerLines(ledgerPath);
  return { row: rows.findLast((r) => r.step === "sweep.disposed"), rows, reruns, fixes, posts };
}

test("W1-T16499: flow-own-red-flake-screen-failed-on-sha clears without a person", async () => {
  const { row, rows, reruns, fixes } = await run({});
  assert.deepEqual(reruns, ["flake-screen"], "the production check owner re-runs its exact failed job");
  assert.deepEqual(fixes, [], "the automatic rerun spends no fix-round strike");
  assert.ok(rows.some((r) => r.step === "sweep.check_requeued" && r.check_name === "flake-screen"));
  assert.equal(row?.acted, false);
  assert.match(String(row?.stand_down_reason), /flake-screen failed on/);
});

test("W1-T16499: flow-own-red-flake-screen-failed-on-sha leaves other blockers held", async () => {
  const { row, reruns, fixes, posts } = await run({
    checksState: "pending", redRequiredChecks: [], ciFailures: [], reviewState: "failure",
    unmetCriteria: [{ claim: "the change works", proof: "grep: t in src/x.ts", met: false, reason: "not shown", proof_exec: "executed_fail" }],
  });
  assert.deepEqual(reruns, [], "a non-red blocker does not enter the flake-screen owner path");
  assert.equal(row?.disposition, "post-review");
  assert.deepEqual(posts, [HEAD], "the existing review owner still handles the other blocker");
  assert.deepEqual(fixes, []);
});
