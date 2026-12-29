import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan, parseTasksFromYaml } from "#src/lib/plan.js";
import { assertProvenance } from "#src/lib/provenance.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { cleanIsolationExec, holdingContainmentExec, OFFLINE_GITHUB, readLedger, runTask, workerResult } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const taskId = "W1-T990392";
const pointer = `plan/tasks.d/${taskId}-record.yaml`;
const summary = `- id: ${taskId}
  title: deliver the loaded task record
  repo: remudero
  type: implement
  verify: auto
  deps: []
  files: [README.md]
  origin: test
`;
const inlinePlan = summary + `  acceptance:
    - claim: the worker receives its contract
      proof: "unit test: a worker receives the record"
`;
const record = inlinePlan + `    - claim: private check
      proof: "unit test: private check"
      holdout: true
  design: Ship the record with the brief.
  amendment: Include the updated design notes.
`;

test("an unopenable record pointer is replaced by the task's own contract inline", (t) => {
  const { dir } = ownedFixtureDir(t, "missing-task-record");
  const planPath = join(dir, "planner", "plan", "tasks.yaml");
  const plannerRecord = join(dir, "planner", pointer);
  fs.mkdirSync(dirname(plannerRecord), { recursive: true });
  fs.writeFileSync(planPath, "[]\n");
  fs.writeFileSync(plannerRecord, record);
  const worktree = join(dir, "worker");
  fs.mkdirSync(worktree);
  const task = loadPlan(planPath).byId.get(taskId)!;
  assert.equal(task.sourcePath, plannerRecord);
  assert.equal(fs.existsSync(join(worktree, pointer)), false);

  const { recordPath, recordContract } = dispatchTaskRecord(task, planPath, worktree);
  const context = renderTaskRecordContext({ taskId, recordPath, contract: recordContract });
  assert.equal(recordPath, undefined);
  assert.match(context, /The task contract used for dispatch follows\./);
  assert.match(context, /Title:\n {6}\| deliver the loaded task record/);
  assert.match(context, /Files:\n {6}\| README\.md/);
  assert.match(context, /the worker receives its contract\n {8}proof: unit test: a worker receives the record/);
  assert.match(context, /Design:\n {6}\| Ship the record with the brief\./);
  assert.match(context, /Amendment:\n {6}\| Include the updated design notes\./);
  assert.doesNotMatch(context, /OWN RECORD IS AT|ops-catalog|private check/);
  assert.ok(!context.includes(pointer));
  assertProvenance(`# CONTEXT\n${context}\n\n# TASK\nDeliver the fixture.`);
});

test("a task with no resolvable record path is inlined, never rendered empty", (t) => {
  const { dir } = ownedFixtureDir(t, "unresolved-task-record");
  const planPath = join(dir, "planner", "plan", "tasks.yaml");
  fs.mkdirSync(dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, inlinePlan);
  const worktree = join(dir, "worker");
  fs.mkdirSync(join(worktree, "plan"), { recursive: true });
  fs.writeFileSync(join(worktree, "plan", "tasks.yaml"), "[]\n");
  const task = loadPlan(planPath).byId.get(taskId)!;
  const { recordPath, recordAbsent, workerContract } = dispatchTaskRecord(task, planPath, worktree);
  assert.equal(recordPath, undefined);
  assert.equal(workerContract?.pointerUnopenable, true);
  const context = renderTaskRecordContext({ taskId, recordPath, recordAbsent, contract: workerContract });
  assert.match(context, /Title:\n {6}\| deliver the loaded task record/);
  assert.doesNotMatch(context, /OWN RECORD IS AT/);
});

test("an unopenable public record is reported as inline delivery", async (t) => {
  const { dir } = ownedFixtureDir(t, "task-record-delivery");
  const planPath = join(dir, "plan", "tasks.yaml");
  fs.mkdirSync(dirname(planPath));
  fs.writeFileSync(planPath, inlinePlan);
  originWithClone(join(dir, "repos", "remudero"), { scope: t });
  const prompts: string[] = [];

  await withLiveWritesAllowed(() => runTask(taskId, {
    config: { root: dir, claudeBin: "/bin/true", installRoot: REPO_ROOT },
    owner: "acme",
    planPath,
    skipGitSync: true,
    github: OFFLINE_GITHUB,
    containmentExec: holdingContainmentExec,
    isolationExec: cleanIsolationExec,
    spawn: async ({ cwd, prompt }) => {
      assert.equal(fs.existsSync(join(cwd, "plan", "tasks.yaml")), false);
      prompts.push(String(prompt));
      return prompts.length === 1
        ? workerResult({ text: "RECON REPORT\nOBSERVED: fixture checkout\n" })
        : workerResult({ subtype: "error_max_budget_usd", isError: true });
    },
  }));

  assert.equal(readLedger(dir).find((row) => row.step === "prompt.linted")?.record_delivery, "inline");
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /Title:\n {6}\| deliver the loaded task record/);
    assert.doesNotMatch(prompt, /OWN RECORD IS AT/);
  }
});

test("a record the worker can open keeps the frozen pointer bytes", (t) => {
  const { dir } = ownedFixtureDir(t, "present-task-record");
  const path = join(dir, pointer);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, record);
  const task = parseTasksFromYaml(record, path)[0]!;
  const { recordPath, workerContract } = dispatchTaskRecord(task, join(dir, "plan", "tasks.yaml"), dir);
  assert.equal(workerContract, undefined);
  assert.equal(renderTaskRecordContext({ taskId, recordPath, contract: workerContract, criteria: task.acceptance }),
    `- YOUR TASK'S OWN RECORD IS AT ${pointer} — READ IT FIRST. It carries the design, rationale and ` +
    `acceptance criteria that recon would otherwise have relayed, and nothing else in this prompt contains them. [src: plan#${taskId}]\n` +
    "    Acceptance criteria, verbatim from that record:\n" +
    "    (a) the worker receives its contract\n        proof: unit test: a worker receives the record");
});

test("an ops-catalog contract wins over the worker-tree check", (t) => {
  const { dir } = ownedFixtureDir(t, "ops-record-precedence");
  const planPath = join(dir, "plan", "tasks.yaml");
  fs.mkdirSync(dirname(planPath));
  fs.writeFileSync(planPath, record);
  const task = parseTasksFromYaml(record, planPath)[0]!;
  const ops = opsTaskRecordContract({ outcome: "found", catalog: "ops", task });
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    reads.mock.restore();
    syncBuiltinESMExports();
  });

  const decision = dispatchTaskRecord(task, planPath, dir, ops);
  assert.equal(decision.recordPath, undefined);
  const context = renderTaskRecordContext({ taskId, recordPath: decision.recordPath, contract: decision.opsContract });
  assert.match(context, /verbatim from its ops-catalog record/);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(dispatchTaskRecord(task, planPath, dir).recordPath, "plan/tasks.yaml");
  assert.ok(reads.mock.calls.some((call) => call.arguments[0] === planPath));
});
