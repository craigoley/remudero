import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  lightPassHeadContractRefresh, runSweepLightPass, SCOPE_EXCEEDED_GATE_REFUSAL, withSweepTaskReaders, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OPS_REPOSITORY = "fixture/ops";
const AMENDMENT_NUMBER = 21;
const AMENDMENT_URL = `https://github.com/${OPS_REPOSITORY}/pull/${AMENDMENT_NUMBER}`;
const PATHS = ["src/extra.ts", "test/extra.test.ts"];
const ATTEMPT = "sweep.head_contract_refresh.attempted";
const NOW = Date.now();
type Row = Record<string, unknown>;

const pr: OpenPrView = {
  prNumber: 11, prUrl: "https://github.com/fixture/core/pull/11", taskId: "W1-T900001",
  headSha: "a".repeat(40), checksState: "red", reviewState: "pending", unmetCriteria: [],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
  ciFailures: [{ name: "ci-shard (1/8)", logTail: "not ok 1 - the fixture is updated" }],
};

function opsAmendment(view = pr): Row {
  return { step: "fix.scope_amendment", catalog: "ops", kind: "created", outcome: "created", task_id: view.taskId,
    pr_number: view.prNumber, head_sha: view.headSha, amendment_url: AMENDMENT_URL,
    amendmentNumber: AMENDMENT_NUMBER, paths: PATHS, ts: new Date(NOW - 5 * 60_000).toISOString() };
}

function parkedOpsRound(view = pr): Row[] {
  const head = { task_id: view.taskId, head_sha: view.headSha };
  const dispatch = { ...head, run_id: "DAEMON-1-fix", round_id: `fix-${view.prNumber}-${view.headSha}`, strike: 1 };
  return [
    { ...head, step: "sweep.disposed", run_id: "DAEMON-1", pr_number: view.prNumber,
      disposition: "blocked-fixable", acted: true, spent: true },
    { ...dispatch, step: "fix.dispatch", pr_number: view.prNumber, pr_url: view.prUrl, mode: "ci-log" },
    { ...dispatch, ...opsAmendment(view) },
    { ...dispatch, step: "fix.done", subtype: "scope_amendment_pending", fix_outcome: "NEEDS_SCOPE" },
  ];
}

function opsPlan(files: string[]) {
  return mergePlanBlobs([{ label: "ops-task.yaml", text: JSON.stringify([{
    id: pr.taskId, title: "Ops fixture", repo: "core", type: "implement", status: "queued", attempts: 0,
    depends_on: [], files, design: "Update the fixture.",
    acceptance: [{ claim: "The fixture is updated", proof: "grep: fixture in src/fixture.ts" }],
  }]) }]);
}

/** One light pass over `views`, with the refresh and repair capabilities that pass would select. */
function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "ops-amendment-repair");
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Row[] = [];
  const updates: number[] = [];
  const dispatched: number[] = [];
  let files: string[] = PATHS;
  writeFileSync(ledgerPath, "");
  writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const append = (row: Row) => {
    rows.push(row);
    appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  };
  const deps: SweepDeps = {
    ledgerPath, runId: "ops-amendment-repair", now: () => NOW, appendLine: (_path, row) => append(row),
    readTaskContractRevision: () => "current-public-revision",
    updateBranch: async (view) => { updates.push(view.prNumber); return "updated" as const; },
    readAmendmentMergedAt: async () => new Date(NOW - 60_000).toISOString(),
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: (view) => { dispatched.push(view.prNumber); },
  };
  const reading = <R>(run: (views: OpenPrView[]) => Promise<R>) => withSweepTaskReaders({
    reloadPlanForFixImpl: () => mergePlanBlobs([]),
    opsCatalogForContract: { repository: OPS_REPOSITORY, current: () => ({ outcome: "ok", plan: opsPlan(files) }) },
  }, run);
  const select = reading((views) => lightPassHeadContractRefresh(views, deps));
  const pass = reading(async (views) =>
    void await runSweepLightPass(views, { ...deps, updateBranch: undefined, ...await select(views) }));
  return { append, declare: (paths: string[]) => { files = paths; }, updates, dispatched, pass, select };
}

test("W1-T19765: a red head whose file request was approved starts its repair, with no merge of main first", async (t) => {
  const f = fixture(t);
  parkedOpsRound().forEach(f.append);
  await f.pass([pr]);
  assert.deepEqual([f.dispatched, f.updates], [[pr.prNumber], []]);
});

test("W1-T19765: a request the record does not hold yet starts nothing", async (t) => {
  const f = fixture(t);
  parkedOpsRound().forEach(f.append);
  f.declare(PATHS.slice(0, 1));
  await f.pass([pr]);
  assert.deepEqual([f.dispatched, f.updates], [[], []]);
});

test("W1-T19765: main is still merged alone for a green head, an old request and a repair that had its turn", async (t) => {
  const pushedNothing = { step: "fix.dispatch", task_id: pr.taskId, head_sha: pr.headSha, pr_number: pr.prNumber, round_id: "second" };
  const cases: [string, Row[]][] = [
    ["old request", parkedOpsRound().map((row) => row.step === "fix.scope_amendment"
      ? { ...row, ts: new Date(NOW - 31 * 60_000).toISOString() } : row)],
    ["no readable time", parkedOpsRound().map(({ ts: _ts, ...row }) => row as Row)],
    ["a repair already had its turn", [...parkedOpsRound(), pushedNothing]],
  ];
  for (const [label, rows] of cases) {
    const f = fixture(t);
    rows.forEach(f.append);
    await f.pass([pr]);
    assert.deepEqual(f.updates, [pr.prNumber], label);
    assert.deepEqual(f.dispatched, [], label);
  }
  const green = fixture(t);
  parkedOpsRound().forEach(green.append);
  const capability = await green.select([{ ...pr, checksState: "green", ciFailures: [] }]);
  assert.equal(capability.opsAmendmentRepairFor, undefined);
  assert.notEqual(capability.headContractOpsScopeRefreshFor, undefined);
});

test("W1-T19765: a repair that waits does not hold the refresh another head needs", async (t) => {
  const f = fixture(t);
  const other = { ...pr, prNumber: 12, prUrl: "https://github.com/fixture/core/pull/12", headSha: "b".repeat(40) };
  parkedOpsRound().forEach(f.append);
  parkedOpsRound(other).map(({ ts: _ts, ...row }) => row as Row).forEach(f.append);
  await f.pass([pr, other]);
  assert.ok(f.dispatched.includes(pr.prNumber));
  assert.deepEqual(f.updates, [other.prNumber]);
});

test("W1-T20393: the round that asked has had no turn when its own dispatch row follows its request", async (t) => {
  const own = { step: "fix.dispatch", task_id: pr.taskId, head_sha: pr.headSha, pr_number: pr.prNumber, mode: "ci-log" };
  const asked = [...parkedOpsRound().filter((row) => row.step !== "fix.dispatch")];
  const waiting = fixture(t);
  [...asked, { ...own, round_id: `DAEMON-1-fix:1:${NOW - 20 * 60_000}` }].forEach(waiting.append);
  await waiting.pass([pr]);
  assert.deepEqual([waiting.dispatched, waiting.updates], [[pr.prNumber], []]);
  const served = fixture(t);
  [...asked, { ...own, round_id: `DAEMON-2-fix:1:${NOW - 60_000}` }].forEach(served.append);
  await served.pass([pr]);
  assert.deepEqual([served.dispatched, served.updates], [[], [pr.prNumber]]);
});

test("W1-T20393: a failed review is repaired with the approved files too, unless it refuses only the scope main now declares", async (t) => {
  const reviewed = (reason: string): OpenPrView => ({ ...pr, checksState: "green", ciFailures: [], reviewState: "failure",
    unmetCriteria: [{ claim: "The fixture is updated", proof: "grep: fixture in src/fixture.ts", proof_exec: "not_executable", met: false, reason }] });
  const repaired = fixture(t);
  parkedOpsRound().forEach(repaired.append);
  await repaired.pass([reviewed("the fixture does not hold the new line")]);
  assert.deepEqual([repaired.dispatched, repaired.updates], [[pr.prNumber], []]);
  const scopeOnly = fixture(t);
  parkedOpsRound().forEach(scopeOnly.append);
  const capability = await scopeOnly.select([reviewed(`${SCOPE_EXCEEDED_GATE_REFUSAL}: src/extra.ts`)]);
  assert.equal(capability.opsAmendmentRepairFor, undefined);
  assert.notEqual(capability.headContractOpsScopeRefreshFor, undefined);
});
