import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadPlan, parseTasksFromYaml } from "#src/lib/plan.js";
import { opsTaskRecordContract } from "#src/lib/task-record-context.js";
import {
  buildRun, cleanIsolationExec, holdingContainmentExec, OFFLINE_GITHUB, planFor,
  runTaskBody, TASK_ID, type RunTaskContext, workerResult,
} from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T19667 criterion 1: a missing in-tree record requires reading the ops catalog before work", async t => {
  const proof = "unit test: fixture proof";
  const fixture = buildRun(proof, { installRoot: REPO_ROOT });
  t.after(fixture.cleanup);
  const taskId = "W1-T990667";
  const [record] = parseTasksFromYaml(planFor(proof).replace(TASK_ID, taskId), "tasks.yaml");
  const task = { ...record!, catalog: "ops" as const };
  const commit = "a".repeat(40);
  const stop = new Error("fixture reached implement dispatch");
  let implementPrompt = "";
  let anchor = "";
  const ctx: RunTaskContext = {
    config: fixture.config, github: OFFLINE_GITHUB, owner: "fixture", planPath: fixture.planPath,
    plan: { tasks: [task], byId: new Map([[taskId, task]]) }, task, taskId,
    runId: `${taskId}-fixture`, repoRoot: REPO_ROOT, ledgerPath: join(fixture.root, "state", "ledger.ndjson"),
    opsTaskContract: opsTaskRecordContract({ outcome: "found", catalog: "ops", task, commit }),
    opsCriteriaAtOpen: {
      catalog: "ops", taskId, title: task.title, targetRepository: "fixture/remudero",
      sourceCommit: commit, criteria: task.acceptance ?? [],
    },
    isMerged: () => false, openTaskIds: new Set([taskId]), spawnInjected: true,
    opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec },
    fetchPrBodyFn: async () => { throw Error("fixture never opens a PR"); },
    runReviewFn: async () => { throw Error("fixture never reaches review"); },
    recordDecisionFn: () => ({ landed: false, files: [] }),
    workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
    log: (step, fields) => {
      if (step === "anchor.built") anchor = String(fields?.anchor);
    },
    say: () => {},
    spawn: async ({ cwd, prompt }) => {
      if (String(prompt).startsWith("You are a RECON")) {
        return workerResult({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
      }
      assert.equal(loadPlan(join(cwd, "plan", "tasks.yaml")).byId.has(taskId), false);
      implementPrompt = String(prompt);
      throw stop;
    },
  };

  await assert.rejects(() => runTaskBody(ctx), error => error === stop);
  assert.match(implementPrompt, /verbatim from its ops-catalog record/);
  const requiredRead = /If your task has no record in this worktree and the ops catalog holds its authoritative record,\s+read the copy of that ops catalog record supplied inline before starting any implementation work\./;
  assert.match(implementPrompt, requiredRead);
  assert.match(anchor, requiredRead);
});
