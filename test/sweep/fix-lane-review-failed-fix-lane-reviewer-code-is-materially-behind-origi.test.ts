import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.now();
const URL = "https://github.com/craigoley/remudero/pull/20709";
const HEAD = "a".repeat(40);
const LOADED = "c".repeat(40);
const REQUIRED = "e".repeat(40);
const DIGEST = "v2:t20709";

function fixture(t: TestContext, recovered: boolean, red = false) {
  const root = makeTempDir("t20709-reviewer-freshness");
  t.after(() => import("node:fs").then(({ rmSync }) => rmSync(root, { recursive: true, force: true })));
  const ledgerPath = `${root}/ledger.ndjson`;
  const attemptedAt = new Date(NOW - 60_000).toISOString();
  appendLedger(ledgerPath, {
    ts: attemptedAt, run_id: "review-refused", task_id: "W1-T20709", step: "review.post_refused",
    pr_number: 20709, pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST,
    reviewer_code_freshness: "stale", origin_main_sha: REQUIRED,
    reason: `reviewer code ${LOADED.slice(0, 12)} is materially behind origin/main`,
  });
  const pr: OpenPrView = {
    prNumber: 20709, taskId: "W1-T20709", prUrl: URL, headSha: HEAD, reviewInputDigest: DIGEST,
    reviewState: "none", checksState: red ? "red" : "green", redRequiredChecks: red ? ["unit"] : [],
    unmetCriteria: [{ claim: "the change works", proof: "grep: t in src/x.ts", met: false,
      reason: "not shown", proof_exec: "executed_fail" }],
    priorStrikes: 0, autoMergeArmed: false, lastActivityAt: attemptedAt,
  };
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-current", now: () => NOW,
    reviewerCodeRecovery: { loadedCodeSha: LOADED, isLoadedCodeAtOrAfter: () => recovered },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => {}, escalate: () => assert.fail("unexpected escalation"), postReview: () => {},
  };
  return { pr, deps, ledgerPath };
}

async function sweep(f: ReturnType<typeof fixture>) {
  await withLiveWritesAllowed(() => runSweep([f.pr], f.deps, DEFAULT_SWEEP_POLICY));
  return readLedgerLines(f.ledgerPath).findLast(row => row.step === "sweep.disposed");
}

test("W1-T20709: fix-lane-review-failed-fix-lane-reviewer-code-is-materially-behind-origi clears without a person", async t => {
  const f = fixture(t, true);
  const row = await sweep(f);
  assert.notEqual(row?.blocker, "stale-reviewer-withheld", JSON.stringify(row));
  assert.doesNotMatch(String(row?.reason), /materially behind origin\/main/, JSON.stringify(row));
});

test("W1-T20709: fix-lane-review-failed-fix-lane-reviewer-code-is-materially-behind-origi leaves other blockers held", async t => {
  const f = fixture(t, true, true);
  const row = await sweep(f);
  assert.equal(row?.blocker, "own-red", JSON.stringify(row));
  assert.equal(row?.disposition, "blocked-fixable", JSON.stringify(row));
});

test("W1-T20709: fix-lane-review-failed-fix-lane-reviewer-code-is-materially-behind-origi still refuses while its cause is real", async t => {
  const f = fixture(t, false);
  const row = await sweep(f);
  assert.equal(row?.blocker, "stale-reviewer-withheld", JSON.stringify(row));
  assert.match(String(row?.stand_down_reason), /freshness recovery backoff remains/, JSON.stringify(row));
});
