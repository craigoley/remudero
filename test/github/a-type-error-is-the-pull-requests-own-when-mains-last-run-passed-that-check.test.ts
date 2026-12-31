import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { CI_SHARD_UNOWNED_RED_STEP, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.now();
const SHARD = "ci-shard (1/8)";
const OTHER_SHARD = "ci-shard (2/8)";
const TYPE_ERROR = "##[error]test/other.test.ts(12,5): error TS2741: Property 'readStartedAtMs' is missing.\n##[error]Process completed with exit code 2.";

/** One pass over a pull request whose type check fails in a file it did not change, beside main's newest health row. */
async function sweep(main: Record<string, unknown>) {
  const ledgerPath = join(makeTempDir("t19784-sweep"), "ledger.ndjson");
  writeFileSync(ledgerPath, `${JSON.stringify({
    step: "main.health.observed", ts: new Date(NOW - 60_000).toISOString(), sha: "c".repeat(40), decided_by_sha: "b".repeat(40), failing_checks: [], ...main,
  })}\n`);
  const pr: OpenPrView = {
    prNumber: 19784, prUrl: "https://github.com/craigoley/remudero/pull/19784", taskId: "W1-T19784", headSha: "a".repeat(40),
    reviewState: "success", checksState: "red", redRequiredChecks: ["ci", SHARD], changedFiles: ["src/lib/mine.ts"],
    ciFailures: [{ name: SHARD, conclusion: "FAILURE", jobId: "1978401", logTail: TYPE_ERROR }],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(NOW - 60_000).toISOString(),
  };
  let fixes = 0;
  const deps: SweepDeps = {
    ledgerPath, runId: "t19784", now: () => NOW,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => { fixes += 1; },
    escalate: () => assert.fail("unexpected escalation"), postReview: () => {},
  };
  await withLiveWritesAllowed(() => runSweep([pr], deps, DEFAULT_SWEEP_POLICY));
  return { fixes, held: readLedgerLines(ledgerPath).filter((row) => row.step === CI_SHARD_UNOWNED_RED_STEP).length };
}

test("W1-T19784: a type error in an unchanged file gets a fix round when main's newest finished run passed that check", async () => {
  assert.deepEqual(await sweep({ state: "undetermined", observed_checks: [SHARD, OTHER_SHARD] }), { fixes: 1, held: 0 });
});

test("W1-T19784: the pull request still waits while main's newest finished run failed that check or never finished it", async () => {
  for (const main of [
    { state: "undetermined", observed_checks: [SHARD], failing_checks: [SHARD] },
    { state: "undetermined", observed_checks: [SHARD], advisory_failing_checks: [SHARD] },
    { state: "undetermined", observed_checks: [OTHER_SHARD] },
    { state: "undetermined" },
  ]) assert.deepEqual(await sweep(main), { fixes: 0, held: 1 }, JSON.stringify(main));
});
