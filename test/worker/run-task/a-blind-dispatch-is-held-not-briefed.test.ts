import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { loadPlan } from "#src/lib/plan.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import {
  cleanIsolationExec, holdingContainmentExec, OFFLINE_GITHUB, planFor, runTaskBody, TASK_ID, type RunTaskContext, workerResult,
} from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RECORD_PATH = "plan/tasks.yaml";
const WITH_CRITERIA = planFor("unit test: fixture proof");
const WITHOUT_CRITERIA = WITH_CRITERIA.split("  acceptance:")[0]!;

function fixture(t: TestContext, record = WITHOUT_CRITERIA) {
  const root = ownedFixtureDir(t, "blind-dispatch").dir;
  const planPath = join(root, "planner", RECORD_PATH);
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, record);
  const plan = loadPlan(planPath);
  return { root, planPath, plan, task: plan.byId.get(TASK_ID)! };
}

test("W1-T19021 criterion 1: a public task with no criteria and no worker-tree record is classed blind", t => {
  const { root, planPath, task } = fixture(t);
  assert.equal(task.acceptance?.length ?? 0, 0);
  const decision = dispatchTaskRecord(task, planPath, root);
  assert.equal(decision.recordPath, undefined);
  assert.equal(decision.recordBlind, true);
  assert.equal(decision.workerContract, undefined);
});

test("an absent record with holdout-only criteria keeps its inline contract", t => {
  const { root, planPath, task } = fixture(t, WITH_CRITERIA + "      holdout: true\n");
  assert.equal(task.acceptance?.[0]?.holdout, true);
  const decision = dispatchTaskRecord(task, planPath, root);
  assert.equal(decision.recordPath, undefined);
  assert.equal(decision.recordBlind, false);
  assert.deepEqual(decision.workerContract?.criteria, []);
});

test("W1-T19021 criterion 2: a blind implement dispatch starts no worker and logs task_record_blind", async t => {
  const { root, planPath, plan, task } = fixture(t);
  const repoDir = join(root, "repos", task.repo);
  mkdirSync(dirname(repoDir), { recursive: true });
  originWithClone(repoDir, { scope: t, seed: { [RECORD_PATH]: "[]\n", "README.md": "fixture\n" } });
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let spawns = 0;
  const ctx: RunTaskContext = {
    config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT }, github: OFFLINE_GITHUB,
    owner: "fixture", plan, planPath, task, taskId: task.id, runId: `${task.id}-fixture`, repoRoot: REPO_ROOT,
    ledgerPath: join(root, "state", "ledger.ndjson"), isMerged: () => false, openTaskIds: new Set([task.id]),
    spawnInjected: true, opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec },
    fetchPrBodyFn: async () => { throw Error("fixture never opens a PR"); },
    runReviewFn: async () => { throw Error("fixture never reaches review"); },
    recordDecisionFn: () => ({ landed: false, files: [] }),
    workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    log: (step, fields) => rows.push({ step, ...fields }), say: () => {},
    spawn: async () => {
      spawns++;
      return workerResult({ subtype: "error_max_budget_usd", isError: true });
    },
  };
  const result = await runTaskBody(ctx);
  assert.equal(spawns, 0);
  assert.equal(result.verdict, "blocked");
  assert.deepEqual(rows.filter(row => row.step === "verdict").map(({ reason, task_id }) => ({ reason, task_id })),
    [{ reason: "task_record_blind", task_id: task.id }]);
});

test("W1-T19021 criterion 3: a present worker-tree record keeps its pointer and criteria and is not classed blind", t => {
  const { root, planPath, task } = fixture(t, WITH_CRITERIA);
  const worker = join(root, "worker");
  const recordPath = join(worker, RECORD_PATH);
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileSync(recordPath, WITH_CRITERIA);
  const decision = dispatchTaskRecord(task, planPath, worker);
  assert.equal(decision.recordBlind, false);
  assert.equal(decision.recordPath, RECORD_PATH);
  assert.equal(decision.workerContract, undefined);
  assert.equal(decision.promptTask.acceptance, task.acceptance);
  assert.equal(dispatchTaskRecord({ ...task, acceptance: [] }, planPath, worker).recordBlind, false);
});

test("W1-T19021 criterion 4: an ops-catalog task keeps its inline contract and is never classed blind", t => {
  const { root, planPath, task } = fixture(t, WITH_CRITERIA);
  const lookup = { outcome: "found", catalog: "ops", task } as const;
  const contract = opsTaskRecordContract(lookup);
  assert.ok(contract);
  const decision = dispatchTaskRecord(task, planPath, root, contract);
  assert.equal(decision.recordBlind, false);
  assert.deepEqual(decision.workerContract, contract);
  assert.match(renderTaskRecordContext({ taskId: task.id, recordPath: decision.recordPath, contract: decision.workerContract }),
    /verbatim from its ops-catalog record/);
  assert.equal(dispatchTaskRecord({ ...task, catalog: "ops", acceptance: [] }, planPath, root).recordBlind, false);
});
