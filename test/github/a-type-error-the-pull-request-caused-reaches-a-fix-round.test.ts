import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import { CI_SHARD_UNOWNED_RED_STEP, DEFAULT_SWEEP_POLICY, runSweep, type CiFailure, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.now();
const HEAD = "a".repeat(40);
const SHARD = "ci-shard (1/8)";

/** The line GitHub writes for a tsc error: its own marker is joined to the path. */
const annotated = (path: string) => `2026-12-28T15:40:00.0000000Z ##[error]${path}(712,56): error TS2741: Property 'repository' is missing.\n` +
  "2026-12-28T15:40:01.0000000Z ##[error]Process completed with exit code 2.";

async function sweep(logTail: string, main: string | undefined) {
  const ledgerPath = join(makeTempDir("t19714-sweep"), "ledger.ndjson");
  writeFileSync(ledgerPath, main === undefined ? "" : `${JSON.stringify({
    step: "main.health.observed", ts: new Date(NOW - 60_000).toISOString(), sha: "c".repeat(40), state: main, failing_checks: [],
  })}\n`);
  const pr: OpenPrView = {
    prNumber: 19714, prUrl: "https://github.com/craigoley/remudero/pull/19714", taskId: "W1-T19714", headSha: HEAD,
    reviewState: "success", checksState: "red", redRequiredChecks: ["ci", SHARD], changedFiles: ["src/lib/mine.ts"],
    ciFailures: [{ name: SHARD, conclusion: "FAILURE", jobId: "1971401", logTail }],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(NOW - 60_000).toISOString(),
  };
  const fixes: CiFailure[][] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "t19714", now: () => NOW,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: (_target, evidence) => { fixes.push([...(evidence.ciFailures ?? [])]); },
    escalate: () => assert.fail("unexpected escalation"), postReview: () => {},
  };
  await withLiveWritesAllowed(() => runSweep([pr], deps, DEFAULT_SWEEP_POLICY));
  return { fixes, held: readLedgerLines(ledgerPath).filter((row) => row.step === CI_SHARD_UNOWNED_RED_STEP) };
}

test("W1-T19714: a type error GitHub marks in a file the pull request changed gets a fix round", async () => {
  const { fixes, held } = await sweep(annotated("src/lib/mine.ts"), undefined);
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0]![0]!.name, SHARD);
  assert.deepEqual(held, []);
});

test("W1-T19714: a type error in an unchanged file gets a fix round while main is green", async () => {
  const { fixes, held } = await sweep(annotated("test/other.test.ts"), "green");
  assert.equal(fixes.length, 1);
  assert.deepEqual(held, []);
});

test("W1-T19714: a type error in an unchanged file still waits while main is not known to be green", async () => {
  for (const main of [undefined, "undetermined"]) {
    const { fixes, held } = await sweep(annotated("test/other.test.ts"), main);
    assert.deepEqual(fixes, [], String(main));
    assert.deepEqual(held.map((row) => row.unowned_path), ["test/other.test.ts"], String(main));
  }
});
