import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  CI_SHARD_UNOWNED_RED_STEP, DEFAULT_SWEEP_POLICY, ciShardRedNamingNoOwnedFile, runSweep,
  type CiFailure, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";

const NOW = Date.now();
const URL = "https://github.com/craigoley/remudero/pull/15123";
const HEAD = "a".repeat(40);
const SHARD = "ci-shard (2/4)";

const tsc = (path: string) => `2026-12-01T00:00:00.0000000Z ${path}(12,5): error TS2345: Argument of type 'x' is not assignable.\n` +
  "2026-12-01T00:00:01.0000000Z ##[error]Process completed with exit code 2.";

async function run(logTail: string, changedFiles: string[] | undefined = ["src/lib/mine.ts"]) {
  const ledgerPath = join(makeTempDir("t15123-sweep"), "ledger.ndjson");
  const pr: OpenPrView = {
    prNumber: 15123, prUrl: URL, taskId: "W1-T15123", headSha: HEAD, reviewState: "success", checksState: "red",
    redRequiredChecks: ["ci", SHARD], changedFiles,
    ciFailures: [{ name: SHARD, conclusion: "FAILURE", jobId: "1512301", logTail }],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(NOW - 60_000).toISOString(),
  };
  const fixes: CiFailure[][] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "t15123", now: () => NOW,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: (_target, evidence) => { fixes.push([...(evidence.ciFailures ?? [])]); },
    escalate: () => assert.fail("unexpected escalation"), postReview: () => {},
  };
  await withLiveWritesAllowed(() => runSweep([pr], deps, DEFAULT_SWEEP_POLICY));
  const rows = readLedgerLines(ledgerPath);
  return { row: rows.findLast((r) => r.step === "sweep.disposed"), rows, fixes };
}

test("W1-T15123 criterion 1: a ci-shard tsc red naming no file the pull request changed stands down before dispatchFix", async () => {
  const { row, fixes } = await run(tsc("src/lib/other.ts"));
  assert.deepEqual(fixes, []);
  assert.equal(row?.acted, false);
  assert.match(String(row?.stand_down_reason), /ci-shard \(2\/4\) fails on src\/lib\/other\.ts, a file this PR did not change/);
});

test("W1-T15123 criterion 2: the ci-shard unowned-path stand-down writes its row and opens no fix round", async () => {
  const { rows, fixes } = await run(tsc("./src/lib/other.ts"));
  assert.deepEqual(fixes, []);
  const written = rows.filter((r) => r.step === CI_SHARD_UNOWNED_RED_STEP);
  assert.equal(written.length, 1);
  assert.equal(written[0]?.check_name, SHARD);
  assert.equal(written[0]?.unowned_path, "src/lib/other.ts");
  assert.equal(written[0]?.pr_number, 15123);
  assert.ok(!rows.some((r) => r.step === "fix.strike" || r.step === "sweep.fix_dispatched"));
});

test("W1-T15123 criterion 3: a ci-shard tsc red naming a file the pull request changed still dispatches a fix round", async () => {
  const { rows, fixes } = await run(`${tsc("src/lib/other.ts")}\n${tsc("src/lib/mine.ts")}`);
  assert.equal(fixes.length, 1);
  assert.equal(fixes[0]![0]!.name, SHARD);
  assert.ok(!rows.some((r) => r.step === CI_SHARD_UNOWNED_RED_STEP));
});

test("W1-T15123: an unparseable or file-less ci-shard diagnostic keeps the prior dispatch path", () => {
  const failure = (name: string, logTail: string): CiFailure => ({ name, conclusion: "FAILURE", logTail });
  const changed = ["src/lib/mine.ts"];
  assert.equal(ciShardRedNamingNoOwnedFile([failure(SHARD, "error TS2345: no path here")], changed), undefined);
  assert.equal(ciShardRedNamingNoOwnedFile([failure(SHARD, "boom")], changed), undefined);
  assert.equal(ciShardRedNamingNoOwnedFile([failure(SHARD, tsc("src/lib/other.ts"))], undefined), undefined);
  assert.equal(ciShardRedNamingNoOwnedFile([failure(SHARD, tsc("src/lib/other.ts"))], []), undefined);
  assert.equal(ciShardRedNamingNoOwnedFile([failure(SHARD, `${tsc("src/lib/other.ts")}\nnot ok 3 - a test`)], changed), undefined);
  assert.equal(ciShardRedNamingNoOwnedFile([failure(SHARD, tsc("src/lib/other.ts")), failure("lint-plan", tsc("src/lib/other.ts"))], changed), undefined);
  assert.deepEqual(ciShardRedNamingNoOwnedFile([failure("ci", "a shard FAILED"), failure(SHARD, tsc("src/lib/other.ts"))], changed),
    { check: SHARD, path: "src/lib/other.ts" });
});
