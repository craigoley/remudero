import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  lightPassHeadContractRefresh, runSweepLightPass, withSweepTaskReaders, type OpenPrView, type SweepDeps,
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
    amendmentNumber: AMENDMENT_NUMBER, paths: PATHS };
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

function fixture(t: TestContext, failingHead?: string) {
  const { dir } = ownedFixtureDir(t, "ops-scope-refresh");
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Row[] = [];
  const updates: number[] = [];
  let files: string[] = [];
  writeFileSync(ledgerPath, "");
  writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const append = (row: Row) => {
    rows.push(row);
    appendFileSync(ledgerPath, JSON.stringify(row) + "\n");
  };
  const deps: SweepDeps = {
    ledgerPath, runId: "scope-refresh-test", now: () => NOW, appendLine: (_path, row) => append(row),
    readTaskContractRevision: () => "current-public-revision",
    updateBranch: async view => {
      assert.ok(rows.some(row => row.step === ATTEMPT && row.pr_number === view.prNumber && row.head_sha === view.headSha));
      updates.push(view.prNumber);
      if (view.headSha === failingHead) throw new Error("branch update unavailable");
      return "updated" as const;
    },
    arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => {},
    claimFixAdmission: () => assert.fail("contract refresh does not admit a fix worker"),
  };
  const select = withSweepTaskReaders({
    reloadPlanForFixImpl: () => mergePlanBlobs([]),
    opsCatalogForContract: { repository: OPS_REPOSITORY, current: () => ({ outcome: "ok", plan: opsPlan(files) }) },
  }, (views: OpenPrView[]) => lightPassHeadContractRefresh(views, deps));
  const run = (views: OpenPrView[], capability: Awaited<ReturnType<typeof select>>) =>
    runSweepLightPass(views, { ...deps, updateBranch: undefined, ...capability });
  return { append, declare: (paths: string[]) => { files = paths; }, rows, updates, select, run,
    archive: (row: Row) => writeFileSync(join(dir, "ledger.2026-10-23.ndjson"), JSON.stringify(row) + "\n") };
}

test("a merged ops scope amendment brings main into its pull request", async t => {
  const f = fixture(t);
  parkedOpsRound().forEach(f.append);
  f.append({ ...opsAmendment(), amendmentNumber: 22,
    amendment_url: `https://github.com/${OPS_REPOSITORY}/pull/22`, paths: ["src/pending.ts"] });
  f.declare(["src/original.ts", ...PATHS]);

  await f.run([pr], await f.select([pr]));

  assert.deepEqual(f.updates, [pr.prNumber]);
  const attempts = f.rows.filter(row => row.step === ATTEMPT);
  assert.equal(attempts.length, 1);
  const revision = createHash("sha256").update(JSON.stringify([AMENDMENT_URL, PATHS])).digest("hex");
  assert.deepEqual([attempts[0]?.task_id, attempts[0]?.pr_number, attempts[0]?.head_sha, attempts[0]?.contract_revision],
    [pr.taskId, pr.prNumber, pr.headSha, revision]);
});

test("an unmerged ops amendment refreshes nothing and a refresh happens once per head", async t => {
  const f = fixture(t);
  parkedOpsRound().forEach(f.append);
  f.declare(PATHS.slice(0, 1));
  assert.deepEqual(await f.select([pr]), {}, "one missing path keeps the open amendment ineligible");
  f.append({ step: "pr.terminal", pr_url: AMENDMENT_URL, pr_number: AMENDMENT_NUMBER, state: "closed" });
  assert.deepEqual(await f.select([pr]), {}, "a close without the declaration grants no refresh");

  const nextHead = { ...pr, headSha: "b".repeat(40) };
  const applied = fixture(t, nextHead.headSha);
  applied.archive(opsAmendment());
  applied.declare(PATHS);
  const selected = await applied.select([pr]);
  applied.declare(PATHS.slice(0, 1));
  await applied.run([pr], selected);
  assert.equal(applied.rows.some(row => row.step === ATTEMPT), false, "the declaration must still hold at the write");
  assert.deepEqual(applied.updates, []);

  applied.declare(PATHS);
  await applied.run([pr], await applied.select([pr]));
  assert.deepEqual(applied.updates, [pr.prNumber]);
  applied.declare([...PATHS, "src/unrelated.ts"]);
  assert.deepEqual(await applied.select([pr]), {}, "extra declared files do not retry this amendment");
  assert.deepEqual(await applied.select([nextHead]), {}, "the old amendment row does not match a new head");
  parkedOpsRound(nextHead).forEach(applied.append);
  await applied.run([nextHead], await applied.select([nextHead]));
  assert.deepEqual(applied.updates, [pr.prNumber, nextHead.prNumber]);
  assert.equal(applied.rows.findLast(row => row.step === "sweep.contract_amended.refresh")?.outcome,
    "error: Error: branch update unavailable");
  assert.deepEqual(await applied.select([nextHead]), {}, "a failed update still spends its attempt");
});

test("W1-T16109 criterion 3: public refusal holds and scope amendments use the current contract revision", async t => {
  const f = fixture(t);
  const refusal = { ...pr, prNumber: 12, prUrl: "https://github.com/fixture/core/pull/12", taskId: "W1-T900002" };
  const scope = { ...pr, prNumber: 13, prUrl: "https://github.com/fixture/core/pull/13", taskId: "W1-T900003" };
  parkedOpsRound().forEach(f.append);
  f.declare(PATHS);
  f.append({ step: "fix.contract_hold", kind: "open-escalation", task_id: refusal.taskId, pr_url: refusal.prUrl,
    head_sha: refusal.headSha, contract_revision: "old-public-revision" });
  f.append({ step: "fix.scope_amendment", outcome: "instrument-escalated", task_id: scope.taskId,
    pr_number: scope.prNumber, head_sha: scope.headSha, contract_revision: "old-public-revision",
    issue_url: "https://github.com/fixture/core/issues/20", paths: ["scripts/instrument.ts"] });
  const views = [scope, pr, refusal];
  await f.run(views, await f.select(views));
  assert.deepEqual(f.updates, [refusal.prNumber]);
  await f.run(views, await f.select(views));
  assert.deepEqual(f.updates, [refusal.prNumber, scope.prNumber]);
  assert.deepEqual(f.rows.filter(row => row.step === ATTEMPT).map(row => [row.pr_number, row.contract_revision]),
    [[refusal.prNumber, "current-public-revision"], [scope.prNumber, "current-public-revision"]]);
  await f.run(views, await f.select(views));
  assert.deepEqual(f.updates, [refusal.prNumber, scope.prNumber, pr.prNumber]);
  assert.deepEqual(await f.select(views), {});
});
