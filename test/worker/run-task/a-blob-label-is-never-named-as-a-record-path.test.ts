import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";
import {
  buildRun, cleanIsolationExec, holdingContainmentExec, OFFLINE_GITHUB, planFor,
  runTaskBody, TASK_ID, type RunTaskContext, workerResult,
} from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const criteria = [{ claim: "the fixture claim holds", proof: "unit test: fixture proof" }];
const labels = ["tasks.yaml", `tasks.d/${TASK_ID}-fixture.yaml`];

test("a blob label is never rendered as a record path", () => {
  for (const recordPath of labels) {
    const task = parseTasksFromYaml(planFor("unit test: fixture proof"), recordPath)[0]!;
    const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task });
    assert.ok(contract);
    const dispatched = dispatchTaskRecord(task, "/fixture/plan/tasks.yaml", "/fixture");
    assert.equal(dispatched.recordPath, undefined);
    assert.ok(dispatched.workerContract);
    const noCriteria = renderTaskRecordContext({ taskId: TASK_ID, recordPath });
    assert.match(noCriteria, /RECORD lives in the ops catalog/);
    assert.doesNotMatch(noCriteria, /OWN RECORD IS AT|Acceptance criteria/);
    for (const inline of [undefined, contract]) {
      const rendered = renderTaskRecordContext({ taskId: TASK_ID, recordPath, criteria, contract: inline });
      assert.doesNotMatch(rendered, /OWN RECORD IS AT/);
      assert.ok(!rendered.includes(recordPath));
      if (inline) {
        assert.ok(rendered.includes("YOUR TASK'S OWN CONTRACT"));
        assert.ok(rendered.includes(task.title));
        assert.ok(rendered.includes("proof: unit test: fixture proof"));
      } else {
        assert.match(rendered, /RECORD lives in the ops catalog/);
        assert.match(rendered, /was not readable in this worktree/);
        assert.match(rendered, /Report the gap/);
        assert.ok(rendered.includes("Acceptance criteria, as dispatched"));
      }
    }
  }
});

test("the prompt.linted row names which record label a dispatch was given", async t => {
  const fx = buildRun("unit test: fixture proof", { files: ["README.md"], installRoot: REPO_ROOT });
  t.after(fx.cleanup);
  for (const [sourcePath, expected] of [
    [labels[0], "ops-blob"], [labels[1], "ops-blob"],
    [fx.planPath, "path"], [undefined, "none"],
  ] as const) {
    const task = { ...parseTasksFromYaml(planFor("unit test: fixture proof"), fx.planPath)[0]!, sourcePath };
    const rows: Array<{ step: string } & Record<string, unknown>> = [];
    const stop = new Error("fixture reached the implement worker");
    const ctx: RunTaskContext = {
      config: fx.config, github: OFFLINE_GITHUB, owner: "fixture", planPath: fx.planPath,
      plan: { tasks: [task], byId: new Map([[TASK_ID, task]]) }, task, taskId: TASK_ID,
      runId: `${TASK_ID}-fixture`, repoRoot: REPO_ROOT, ledgerPath: `${fx.root}/state/ledger.ndjson`,
      isMerged: () => false, openTaskIds: new Set([TASK_ID]), spawnInjected: true,
      opts: { containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec },
      fetchPrBodyFn: async () => { throw Error("fixture never opens a PR"); },
      runReviewFn: async () => { throw Error("fixture never reaches review"); },
      recordDecisionFn: () => ({ landed: false, files: [] }),
      workerStateSensor: { observer: () => {}, startPolling: () => () => {}, setRunawayBound: () => {} },
      log: (step, fields) => rows.push({ step, ...fields }), say: () => {},
      spawn: async ({ prompt }) => {
        if (String(prompt).startsWith("You are a RECON")) {
          return workerResult({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" });
        }
        throw stop;
      },
    };
    await assert.rejects(() => withLiveWritesAllowed(() => runTaskBody(ctx)), error => error === stop);
    const linted = rows.filter(row => row.step === "prompt.linted");
    assert.equal(linted.length, 1);
    assert.equal(linted[0]!.record_label, expected);
    assert.equal(linted[0]!.provenance, "clean");
    assert.match(String(linted[0]!.prompt_template_hash), /^[a-f0-9]{64}$/);
    assert.equal(linted[0]!.record_delivery, expected === "ops-blob" ? "inline" : "pointer");
  }
});

test("a plan/tasks.d record pointer renders byte-identically", () => {
  for (const recordPath of [`plan/tasks.d/${TASK_ID}-fixture.yaml`, "plan/tasks.yaml"]) {
    const pointer = `- YOUR TASK'S OWN RECORD IS AT ${recordPath} — READ IT FIRST. It carries the design, ` +
      "rationale and acceptance criteria that recon would otherwise have relayed, and nothing " +
      `else in this prompt contains them. [src: plan#${TASK_ID}]`;
    assert.equal(renderTaskRecordContext({ taskId: TASK_ID, recordPath }), pointer);
    assert.equal(renderTaskRecordContext({ taskId: TASK_ID, recordPath, criteria }), pointer +
      "\n    Acceptance criteria, verbatim from that record:\n    (a) the fixture claim holds\n" +
      "        proof: unit test: fixture proof");
  }
});
