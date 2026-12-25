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
const URL = "https://github.com/craigoley/remudero/pull/19400";
const HEAD = "a".repeat(40);
const CODE = "c".repeat(40);
const MAIN = "e".repeat(40);
const DIGEST = "v2:t13535";

async function run(over: Partial<OpenPrView>, state: "success" | "failure" = "success") {
  const ledgerPath = join(makeTempDir("t13535-sweep"), "ledger.ndjson");
  appendLedger(ledgerPath, {
    ts: new Date(NOW - 3_600_000).toISOString(), run_id: "review-original", task_id: "W1-T90535", step: "review.posted",
    state, pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST, reviewer_code_sha: CODE,
  });
  if (state === "failure") appendLedger(ledgerPath, spentRepairTurn({ run_id: "review-original", task_id: "W1-T90535", head_sha: HEAD }, 19400));
  const pr: OpenPrView = {
    prNumber: 19400, prUrl: URL, taskId: "W1-T90535", headSha: HEAD, reviewInputDigest: DIGEST, reviewState: state,
    checksState: "pending", redRequiredChecks: ["unit"], unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - 3_600_000).toISOString(), ...over,
  };
  const posts: string[] = [];
  const fixes: number[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "t13535", now: () => NOW,
    reviewerCodeAdvance: {
      judge: async () => ({ status: "stale", codeSha: MAIN, originMainSha: MAIN, changedPaths: ["src/lib/review.ts"] }),
      postPending: async (target) => { posts.push(target.headSha); return { posted: true }; },
    },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: (target) => { fixes.push(target.prNumber); }, escalate: () => assert.fail("unexpected escalation"),
    postReview: () => {},
  };
  await withLiveWritesAllowed(() => runSweep([pr], deps, DEFAULT_SWEEP_POLICY));
  const row = readLedgerLines(ledgerPath).findLast((r) => r.step === "sweep.disposed");
  return { row, posts, fixes };
}

test("W1-T13535: flow-own-red-reviewer-code-sha-is-materially-behind-origin-main clears without a person", async () => {
  const { row, posts, fixes } = await run({});
  assert.equal(row?.disposition, "blocked-fixable", JSON.stringify(row));
  assert.doesNotMatch(String(row?.reason), /materially behind origin\/main/, JSON.stringify(row));
  assert.deepEqual(posts, [], "no pending is posted over a red head");
  assert.deepEqual(fixes, [19400], "the fix lane owns the red");
});

test("W1-T13535: flow-own-red-reviewer-code-sha-is-materially-behind-origin-main leaves other blockers held", async () => {
  const { row, posts } = await run({ redRequiredChecks: [], checksState: "green",
    unmetCriteria: [{ claim: "the change works", proof: "grep: t in src/x.ts", met: false, reason: "not shown", proof_exec: "executed_fail" }] }, "failure");
  assert.equal(row?.disposition, "post-review", JSON.stringify(row));
  assert.match(String(row?.reason), /materially behind origin\/main/, JSON.stringify(row));
  assert.deepEqual(posts, [HEAD], "a head with no red check keeps its requeued review");
});
