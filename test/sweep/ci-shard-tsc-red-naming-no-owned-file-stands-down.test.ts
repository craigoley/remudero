import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_SWEEP_POLICY, runSweep, type CiFailure, type OpenPrView } from "#src/lib/sweep.js";
import { fetchCiFailuresAsync } from "#src/lib/tick-read-worker.js";

const SHARD = "ci-shard (1/8)";
const OWNED = "src/changed.ts";
const UNOWNED = "src/elsewhere.ts";
const MESSAGE = "Type 'string' is not assignable to type 'number'.";
const diagnostic = (path: string) => `##[error]${path}(12,3): error TS2322: ${MESSAGE}`;
const EXIT = "##[error]Process completed with exit code 2.";

async function readShard(...lines: string[]): Promise<CiFailure[]> {
  const jobLog = ["##[group]Run npx tsc -p tsconfig.json --noEmit", "##[endgroup]", ...lines, EXIT,
    "Post job cleanup."].map(line => `2026-12-20T08:00:00.0000000Z ${line}`).join("\n");
  return fetchCiFailuresAsync("example", "repo", [{
    name: SHARD, conclusion: "FAILURE", detailsUrl: "https://github.com/example/repo/actions/runs/100/job/101",
  }], 60, { fetchAnnotations: () => [MESSAGE], fetchJobLog: () => jobLog });
}

async function sweep(ciFailures: CiFailure[], over: Partial<OpenPrView> = {}) {
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: 15123, prUrl: "https://github.com/example/repo/pull/15123", taskId: "W1-T15123",
    headRefName: "run-W1-T15123-1", headSha: "a".repeat(40), checksState: "red", reviewState: "pending",
    redRequiredChecks: ["ci", "ci-gate"], ciFailures, changedFiles: [OWNED],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(), ...over,
  };
  const rows: Array<Record<string, unknown>> = [];
  const fixes: number[] = [];
  const summary = await runSweep([pr], {
    runId: "tsc-ownership", ledgerPath: "/dev/null/tsc-ownership.ndjson", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    dispatchFix: (target) => { fixes.push(target.prNumber); },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    escalate: () => assert.fail("unexpected escalation"), postReview: () => assert.fail("unexpected review"),
  }, DEFAULT_SWEEP_POLICY);
  return { fixes, rows, action: summary.actions.find(action => action.prNumber === pr.prNumber) };
}

test("a ci-shard tsc red naming only a file the pull request did not change stands down before dispatchFix", async () => {
  const failures = await readShard(diagnostic(UNOWNED));
  assert.equal(failures[0]?.tailSource, "log");
  const { action, fixes } = await sweep(failures);
  assert.deepEqual(fixes, []);
  assert.equal(action?.acted, false);
  assert.ok(action?.reason.includes(UNOWNED));
});

test("the ci-shard unowned-path stand-down writes its row and opens no fix round", async () => {
  const { rows, fixes } = await sweep(await readShard(diagnostic(UNOWNED), "  The expected type comes from this assignment.",
    diagnostic("test/other.test.ts")));
  const decisions = rows.filter(row => row.step === "sweep.disposed" && row.pr_number === 15123);
  assert.equal(decisions.length, 1);
  const [row] = decisions;
  assert.equal(row.acted, false);
  assert.equal(row.spent, undefined);
  assert.match(String(row.stand_down_reason), /ci-shard \(1\/8\).*src\/elsewhere\.ts.*test\/other\.test\.ts/);
  assert.deepEqual(fixes, []);
});

test("a ci-shard tsc red naming a file the pull request changed still dispatches a fix round", async () => {
  const { fixes } = await sweep(await readShard(diagnostic(UNOWNED), diagnostic(`./${OWNED}`)));
  assert.deepEqual(fixes, [15123]);
});

test("ambiguous ci-shard typecheck evidence still dispatches a fix round", async () => {
  const unowned = await readShard(diagnostic(UNOWNED));
  const cases = [
    ["file-less diagnostic", await readShard(diagnostic(UNOWNED), "error TS18003: No inputs were found.")],
    ["unparseable diagnostic", await readShard(diagnostic(UNOWNED), "##[error]src/changed.ts: error TS2322: unknown location")],
    ["path outside the checkout", await readShard(diagnostic("../another/changed.ts"))],
    ["another failing shard", [...unowned, { name: "ci-shard (2/8)", logTail: "not ok 2 - regression" }]],
    ["an excerpt at the retention limit", await readShard(...Array.from({ length: 60 }, (_, i) => diagnostic(`src/other-${i}.ts`)))],
    ["compiler output at the context limit", await readShard(diagnostic(UNOWNED), ...Array.from({ length: 8 }, (_, i) => `  Related detail ${i}.`))],
  ] as const;
  for (const [label, failures] of cases) {
    const { fixes, action } = await sweep([...failures]);
    assert.deepEqual(fixes, [15123], `${label}: ${action?.reason} ${action?.actionError ?? ""}`);
  }
  assert.deepEqual((await sweep(unowned, { changedFiles: undefined })).fixes, [15123]);
  assert.deepEqual((await sweep(unowned, { redRequiredChecks: ["ci", "ci-gate", "rule-checks"] })).fixes, [15123]);
});
