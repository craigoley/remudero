// W1-T18344: a row that landed while the posted-verdict evidence was being read dropped the head's review whatever the
// row said, including a cannot-evaluate hold that had judged nothing.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW_MS = Date.now();
const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();
const PR = "https://github.com/acme/remudero/pull/42";
const HEAD = "a".repeat(40);
const DIGEST = reviewInputDigest(HEAD, "The change works.");
const TASK = "W1-T900044";
const HOLD = { state: "pending", decision_verdict: { state: "failure", cannotEvaluate: true, criteria: [] } };
const CLAIM = { state: "pending" };
const verdict = (state: "success" | "failure") => ({ state, decision_verdict: { state, criteria: [] } });

/** One full pass over a head whose status is posted, while `rows` land on the ledger during the evidence read. */
async function swept(t: TestContext, rows: Record<string, unknown>[], over: Partial<OpenPrView> = {}) {
  const ledgerPath = join(ownedFixtureDir(t, "t18344").dir, "ledger.ndjson");
  const pr: OpenPrView = {
    prNumber: 42, prUrl: PR, taskId: TASK, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "success",
    checksState: "green", mergeState: "clean", priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: at(5), ...over,
  };
  const reviewed: number[] = [];
  const armed: number[] = [];
  let reads = 0;
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-t18344", now: () => NOW_MS,
    readReviewEvidenceRecord: async () => {
      reads++;
      for (const row of rows) {
        appendLedger(ledgerPath, { run_id: "review-PR42-other", task_id: TASK, step: "review.posted", pr_url: PR,
          head_sha: HEAD, review_input_digest: DIGEST, ...row } as unknown as LedgerLine);
      }
      return undefined;
    },
    postReview: (p) => { reviewed.push(p.prNumber); }, arm: (p) => { armed.push(p.prNumber); return "armed"; },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"),
  };
  await runSweep([pr], deps);
  const reason = () => String(readLedgerLines(ledgerPath).filter((r) => r.step === "sweep.disposed").at(-1)?.reason);
  return { reviewed, armed, reason, reads: () => reads };
}

test("W1-T18344: flow-awaiting-review-a-review-row-for-the-exact-input-arrived-during-the-evidence-rea clears without a person", async (t) => {
  const hold = await swept(t, [HOLD]);
  assert.equal(hold.reads(), 1, "control: the row landed during the evidence read");
  assert.deepEqual(hold.reviewed, [42], "a hold judged nothing, so this same pass still reviews the head");

  const passed = await swept(t, [verdict("success"), HOLD]);
  assert.deepEqual(passed.reviewed, []);
  assert.equal(passed.reason(), "the exact-input success verdict was recorded during the evidence read");

  const claimed = await swept(t, [CLAIM]);
  assert.equal(claimed.reason(), "review run review-PR42-other claimed this exact input during the evidence read");
});

test("W1-T18344: flow-awaiting-review-a-review-row-for-the-exact-input-arrived-during-the-evidence-rea leaves other blockers held", async (t) => {
  const claimed = await swept(t, [CLAIM]);
  assert.deepEqual(claimed.reviewed, [], "another review's claim still admits no second review");
  assert.deepEqual(claimed.armed, []);

  const failed = await swept(t, [verdict("failure")]);
  assert.deepEqual(failed.reviewed, [], "a recorded failure is not reviewed again");
  assert.deepEqual(failed.armed, []);

  const pending = await swept(t, [HOLD], { checksState: "pending" });
  assert.equal(pending.reads(), 0, "a head whose checks are not green reads no evidence");
  assert.deepEqual(pending.reviewed, []);
  assert.deepEqual(pending.armed, []);
});
