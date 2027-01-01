/**
 * W1-T20591: a repair that starts more than half an hour after its file request was approved keeps its branch still. The pass that
 * takes main in for the approved files used to move the head under that repair, and its push was refused (core 26033, 26053).
 */
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  lightPassHeadContractRefresh, runSweepLightPass, withSweepTaskReaders, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OPS_REPOSITORY = "fixture/ops";
const PATHS = ["src/extra.ts", "test/extra.test.ts"];
const TASK = "W1-T900002";
const START = Date.now();
const MINUTE = 60_000;
type Row = Record<string, unknown>;

/** The registry of running repairs lives as long as the process, so each pull request has a commit of its own. */
let nextHead = 0;
const pullRequest = (prNumber: number): OpenPrView => ({
  prNumber, prUrl: `https://github.com/fixture/core/pull/${prNumber}`, taskId: TASK,
  headSha: (nextHead += 1).toString(16).padStart(40, "c"), checksState: "red", reviewState: "pending", unmetCriteria: [],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(START).toISOString(),
  ciFailures: [{ name: "ci-shard (1/8)", logTail: "not ok 1 - the fixture is updated" }],
});

/** The ended round that asked for the files, `minutesAgo` before the start. */
function approvedRequest(pr: OpenPrView, minutesAgo: number): Row[] {
  const round = { task_id: TASK, head_sha: pr.headSha, run_id: "DAEMON-1-fix", round_id: `fix-${pr.prNumber}-${pr.headSha}`, strike: 1 };
  return [
    { ...round, step: "fix.dispatch", pr_number: pr.prNumber, pr_url: pr.prUrl, mode: "ci-log" },
    { ...round, step: "fix.scope_amendment", catalog: "ops", kind: "created", outcome: "created", pr_number: pr.prNumber,
      amendment_url: `https://github.com/${OPS_REPOSITORY}/pull/21`, amendmentNumber: 21, paths: PATHS,
      ts: new Date(START - minutesAgo * MINUTE).toISOString() },
    { ...round, step: "fix.done", subtype: "scope_amendment_pending", fix_outcome: "NEEDS_SCOPE" },
  ];
}

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "main-under-a-repair");
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Row[] = [];
  const merged: number[] = [];
  const repairs: number[] = [];
  let nowMs = START;
  let endRepair = () => {};
  writeFileSync(ledgerPath, "");
  writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const append = (row: Row) => {
    rows.push(row);
    appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  };
  const deps: SweepDeps = {
    ledgerPath, runId: "main-under-a-repair", now: () => nowMs, appendLine: (_path, row) => append(row),
    readTaskContractRevision: () => "current-public-revision",
    updateBranch: async (view) => { merged.push(view.prNumber); return "updated" as const; },
    readAmendmentMergedAt: async () => new Date(START - MINUTE).toISOString(),
    arm: () => {}, close: () => {}, escalate: () => {}, detachFixWait: true,
    dispatchFix: (view) => { repairs.push(view.prNumber); return new Promise<void>((resolve) => { endRepair = resolve; }); },
  };
  const plan = mergePlanBlobs([{ label: "ops-task.yaml", text: JSON.stringify([{
    id: TASK, title: "Ops fixture", repo: "core", type: "implement", status: "queued", attempts: 0,
    depends_on: [], files: PATHS, design: "Update the fixture.",
    acceptance: [{ claim: "The fixture is updated", proof: "grep: fixture in src/fixture.ts" }],
  }]) }]);
  const reading = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => withSweepTaskReaders({
    reloadPlanForFixImpl: () => mergePlanBlobs([]),
    opsCatalogForContract: { repository: OPS_REPOSITORY, current: () => ({ outcome: "ok", plan }) },
  }, run);
  const select = reading((views: OpenPrView[], over: Partial<SweepDeps> = {}) => lightPassHeadContractRefresh(views, { ...deps, ...over }));
  const act = reading(async (views: OpenPrView[], chosen: Partial<SweepDeps>, over: Partial<SweepDeps> = {}) =>
    void await runSweepLightPass(views, { ...deps, ...over, updateBranch: undefined, ...chosen }));
  return { append, merged, repairs, select, act,
    pass: async (views: OpenPrView[], over: Partial<SweepDeps> = {}) => act(views, await select(views, over), over),
    later: (minutes: number) => { nowMs += minutes * MINUTE; },
    endRepair: async () => { endRepair(); await new Promise((resolve) => setImmediate(resolve)); },
    reason: () => rows.findLast((row) => row.step === "sweep.disposed")?.stand_down_reason };
}

test("W1-T20591: main is not merged alone while the repair of that head runs, and is once it ended without a new commit", async (t) => {
  const f = fixture(t);
  const pr = pullRequest(11);
  approvedRequest(pr, 25).forEach(f.append);
  await f.pass([pr]);
  assert.deepEqual([f.repairs, f.merged], [[11], []], "the approved files start the repair");
  f.later(10);
  await f.pass([pr]);
  assert.deepEqual([f.repairs, f.merged], [[11], []], "the half hour is over, and the repair still runs");
  await f.endRepair();
  await f.pass([pr]);
  assert.deepEqual([f.repairs, f.merged], [[11], [11]], "nothing repairs this head any more");
});

test("W1-T20591: a live round on the branch holds main back too, and another head takes the turn", async (t) => {
  const f = fixture(t);
  const [held, other] = [pullRequest(11), pullRequest(12)];
  [held, other].flatMap((pr) => approvedRequest(pr, 31)).forEach(f.append);
  await f.pass([held, other], { fixRoundHoldsBranch: (pr) => pr.prNumber === held.prNumber });
  assert.deepEqual(f.merged, [other.prNumber]);
});

test("W1-T20591: a repair that starts after the pass chose its head stops the merge, and the next pass can still do it", async (t) => {
  const f = fixture(t);
  const pr = pullRequest(11);
  approvedRequest(pr, 31).forEach(f.append);
  const chosen = await f.select([pr]);
  assert.notEqual(chosen.headContractOpsScopeRefreshFor, undefined, "no repair runs when the pass chooses");
  await f.act([pr], chosen, { fixRoundHoldsBranch: () => true });
  assert.deepEqual(f.merged, []);
  assert.match(String(f.reason()), /main is not merged alone: a live fix round holds this branch/);
  await f.pass([pr]);
  assert.deepEqual(f.merged, [pr.prNumber]);
});
