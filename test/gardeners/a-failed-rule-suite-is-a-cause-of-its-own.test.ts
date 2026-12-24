import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FIX_LANE_CODE, FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import { draftShard, episodesOf, FLOW_LADDER, ladderOf, markEligibility, type FlowAction, type LadderKind } from "#src/lib/flow-remedy-gardener.js";
import { prCauseClass, ruleSuiteOfCause } from "#src/lib/operator-interventions.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Failures = NonNullable<OpenPrView["ciFailures"]>;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 23, 12);
const HEAD = "a".repeat(40);
const CENSUS = "test/host-capability-fixtures.test.ts";
const COPIES = "test/fixture-copy-census.test.ts";
const CENSUS_CAUSE = "rule suite host-capability-fixtures in test";
const REASON = "rule-checks failed on aaaaaaa — ci-log fix, strike 1/2";

const row = (pr: number, hoursAgo: number, over: Record<string, unknown> = {}): LedgerRecord => ({ step: "sweep.disposed", pr_number: pr, head_sha: HEAD,
  ts: new Date(NOW - hoursAgo * HOUR).toISOString(), blocker: "own-red", blocker_owner: "fix-lane", reason: REASON, ...over });
const suites = (...named: string[]) => ({ failed_rule_suites: named });
const keys = (rows: LedgerRecord[]) => episodesOf(rows, new Map(), NOW).map(e => e.key);

/** The one remedy a ladder drafts for a pull request closed unmerged after `rows`. */
function actionFor(kind: LadderKind, rows: LedgerRecord[]): FlowAction {
  const episodes = episodesOf(rows, new Map([[1, { state: "closed" as const, at: new Date(NOW - HOUR / 2).toISOString() }]]), NOW);
  const next = ladderOf(kind, episodes, rows, [], NOW, markEligibility(episodes, NOW)).next;
  assert.ok(next, "the fixture prices one eligible cause");
  return next;
}

/** The files at this checkout, and a text search that must not be asked. */
const search = { filesContaining: (text: string): never => assert.fail(`searched the text for ${text}`),
  fileExists: (file: string) => existsSync(join(REPO_ROOT, file)), readSource: (file: string) => readFileSync(join(REPO_ROOT, file), "utf8") };
const ownerOf = (kind: LadderKind, action: FlowAction, over: Partial<typeof search> = {}) =>
  loadPlanFromYaml(draftShard(action, "W1-T99469", { ...search, ...over }, kind), "suite").tasks[0]!.files![0];

async function disposedRow(ciFailures: Failures): Promise<Record<string, unknown>> {
  const now = Date.now();
  const rows: Record<string, unknown>[] = [];
  const view: OpenPrView = { prNumber: 1, prUrl: "https://github.com/o/r/pull/1", taskId: "W1-T1", reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, createdAt: new Date(now - HOUR).toISOString(), lastActivityAt: new Date(now - 60_000).toISOString(), headSha: HEAD,
    headRefName: "run-W1-T1-1", autoMergeArmed: false, ciFailures };
  const deps: SweepDeps = { arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {}, dispatchFix: () => {},
    ledgerPath: "/dev/null/rule-suite.ndjson", runId: "rule-suite-test", now: () => now, readLedger: () => [...rows], appendLine: (_path, line) => { rows.push(line); } };
  await runSweep([view], deps, DEFAULT_SWEEP_POLICY);
  return rows.findLast(line => line.step === "sweep.disposed")!;
}
const ruleChecks = (...named: string[]): Failures[number] => ({ name: "rule-checks", conclusion: "FAILURE", logTail: `ℹ fail 1\nrule-checks: failed suites: ${named.join(" ")}` });

test("a sweep row names the rule suites that hold a pull request red", async () => {
  assert.deepEqual((await disposedRow([ruleChecks(CENSUS, COPIES)])).failed_rule_suites, [COPIES, CENSUS]);
  const beside = await disposedRow([ruleChecks(CENSUS), { name: "test-slow-shard (2/4)", conclusion: "FAILURE", logTail: "not ok 1 - a test" }]);
  assert.deepEqual(beside.failed_rule_suites, [], "another red check is part of the cause");
  assert.equal("failed_rule_suites" in await disposedRow([{ name: "rule-checks", conclusion: "FAILURE", logTail: "The runner lost its connection" }]), false);
});

test("two rule suites are two causes, each with its own cost", () => {
  const rows = [row(1, 4, suites(CENSUS)), row(1, 1, suites(CENSUS)), row(2, 4, suites(COPIES)), row(2, 2, suites(COPIES)), row(3, 4, suites(CENSUS, COPIES)), row(3, 3)];
  const priced = episodesOf(rows, new Map(), NOW).map(e => [e.key, e.charges.reduce((sum, c) => sum + c.hours, 0)]);
  assert.deepEqual(priced, [[`own-red:${CENSUS_CAUSE}`, 3], ["own-red:rule suite fixture-copy-census in test", 2], ["own-red:several rule suites", 1]]);
});

test("a hand push to a red pull request is charged to the rule suite", () => {
  assert.equal(prCauseClass([row(1, 4, suites(CENSUS)), row(1, 2)], 1, NOW - HOUR), `own-red:fix-lane:${CENSUS_CAUSE}`);
  assert.equal(prCauseClass([row(1, 4), row(1, 0, suites(CENSUS))], 1, NOW - HOUR), "own-red:fix-lane:rule-checks-failed-on-ci-log-fix-strike", "a later read is not known yet");
});

test("a pass that did not read the log keeps the suite its head already named", () => {
  assert.deepEqual(keys([row(1, 4, suites(CENSUS)), row(1, 3), row(1, 2, { reason: "required checks red — ci-log fix, strike 2/2" })]), [`own-red:${CENSUS_CAUSE}`]);
});

test("a red without a named suite keeps the class it has today", () => {
  assert.deepEqual(keys([row(1, 4, suites(CENSUS)), row(1, 3, { head_sha: "b".repeat(40) })]), [`own-red:${CENSUS_CAUSE}`, "own-red:rule-checks failed on <sha>"]);
  assert.deepEqual(keys([row(1, 4, suites(CENSUS)), row(1, 3, suites()), row(1, 2)]), ["own-red:rule-checks failed on <sha>"], "another check failed later at the same head");
  assert.equal(prCauseClass([row(1, 3, suites()), row(1, 4, suites(CENSUS))], 1, NOW), "own-red:fix-lane:rule-checks-failed-on-ci-log-fix-strike", "the newest reading decides, in any row order");
  assert.deepEqual(keys([row(1, 4, { ...suites(CENSUS), blocker: "awaiting-review", reason: "waiting" })]), ["awaiting-review:waiting"]);
  assert.equal(ruleSuiteOfCause("own-red:rule-checks failed on <sha>"), undefined);
});

test("a rule suite's remedy is filed for the code the suite checks", () => {
  const suite = "test/rules/a-test-run-behind-a-lock-needs-the-setup-preload.test.ts";
  const rows = [row(1, 4, suites(suite)), row(1, 1, suites(suite))];
  const relative = ["..", "..", "scripts/preflight-author.mjs"].join("/"); // built, because a new test file may not hold a relative import
  const imports = 'import { t } from "#src/lib/tmp.js";\nimport { x } from "#src/lib/plan.js";\nimport { y } from ' + JSON.stringify(relative) + ';\nimport { z } from "#src/lib/test-slot.js";\nimport h from "#test/helpers/repo-root.js";\nimport "node:fs";\nimport g from "#src/lib/gone.js";';
  for (const kind of [FLOW_LADDER, FIX_LANE_LADDER]) {
    const action = actionFor(kind, rows);
    assert.equal(ruleSuiteOfCause(action.price.key), suite);
    assert.equal(ownerOf(kind, action, { readSource: () => imports }), "src/lib/test-slot.ts", "the module that shares a word with the suite's name");
  }
});

test("a rule suite that imports no code is owned by the lane that repairs it", () => {
  const rows = [row(1, 4, suites(CENSUS)), row(1, 1, suites(CENSUS))];
  const none = { readSource: () => 'import { test } from "node:test";' };
  assert.ok(FIX_LANE_CODE.includes(ownerOf(FIX_LANE_LADDER, actionFor(FIX_LANE_LADDER, rows), none)!));
  assert.equal(ownerOf(FLOW_LADDER, actionFor(FLOW_LADDER, rows), none), "src/lib/sweep.ts", "the owner the row declares");
});
