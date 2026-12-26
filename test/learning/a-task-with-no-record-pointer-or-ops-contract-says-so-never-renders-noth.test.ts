import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { parseTasksFromYaml, taskRecordPath } from "#src/lib/plan.js";
import { assertProvenance } from "#src/lib/provenance.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";
import { workerVisibleRecordPath } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const taskId = "W1-T990959";
const recordText = `- id: ${taskId}
  title: record context fixture
  repo: remudero
  type: implement
  verify: human
  deps: []
`;
const criteria = [{ claim: "The fixture holds.", proof: "unit test: the fixture holds" }];

function checkout(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "task-record-context");
  const planPath = join(dir, "planner", "plan", "tasks.yaml");
  const worktree = join(dir, "worker");
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, recordText);
  mkdirSync(join(worktree, "plan"), { recursive: true });
  writeFileSync(join(worktree, "plan", "tasks.yaml"), "[]\n");
  return { planPath, worktree, task: parseTasksFromYaml(recordText, planPath)[0]! };
}

test("a task with no record pointer or ops contract says so, never renders nothing", (t) => {
  const { task, planPath, worktree } = checkout(t);
  const { recordPath, recordContract, recordAbsent } = dispatchTaskRecord(task, planPath, worktree);
  assert.equal(recordPath, undefined);
  assert.equal(recordAbsent, true);
  assert.equal(recordContract, undefined);

  const line = renderTaskRecordContext({ taskId, recordPath, contract: recordContract, recordAbsent });
  assert.equal(line.split("\n").length, 1);
  assert.match(line, new RegExp(`^- TASK ${taskId}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH\\.`));
  assert.match(line, /This prompt carries no design or acceptance criteria from the record\./);
  assert.match(line, /Do not invent criteria\. Report the absence\./);
  assert.match(line, new RegExp(`\\[src: plan#${taskId}\\]$`));
  assert.doesNotThrow(() => assertProvenance(`CONTEXT\n${line}\n\n## TASK\nBuild the fixture.`));
});

test("the absence line names the task id but no path, and never throws", () => {
  for (const supplied of [undefined, [], criteria]) {
    let line = "";
    assert.doesNotThrow(() => {
      line = renderTaskRecordContext({ taskId, recordPath: undefined, recordAbsent: true, criteria: supplied });
    });
    assert.ok(line.includes(taskId));
    assert.match(line, /Public records live under plan\/tasks\.d in this worktree\./);
    assert.match(line, /Ops records live in the private ops catalog outside this worktree\./);
    const withoutPublicDirectory = line.replace("plan/tasks.d", "");
    assert.doesNotMatch(withoutPublicDirectory, /[/\\]|\.ya?ml|<id>|<slug>|The fixture holds/);
  }
});

test("a resolvable pointer and an ops contract render exactly as before", (t) => {
  const { task, planPath, worktree } = checkout(t);
  const pointer = "- YOUR TASK'S OWN RECORD IS AT plan/tasks.yaml — READ IT FIRST. It carries the design, " +
    "rationale and acceptance criteria that recon would otherwise have relayed, and nothing else in this " +
    `prompt contains them. [src: plan#${taskId}]`;
  const opsHeader = "- YOUR TASK'S OWN CONTRACT, verbatim from its ops-catalog record (that record is not in your " +
    `worktree; nothing else in this prompt contains it). [src: plan#${taskId}]` +
    "\n    Title:\n      | record context fixture\n    Files:\n    Acceptance criteria:";
  const opsFooter = `\n    Proof labels: a proof of the form \`grep: ${taskId} criterion N in <test>\` means the test ` +
    `proving criterion N must be titled "${taskId} criterion N: ...".`;

  for (const acceptance of [undefined, criteria]) {
    const opsTask = { ...task, acceptance };
    const contract = opsTaskRecordContract({ outcome: "found", catalog: "ops", task: opsTask });
    const ops = dispatchTaskRecord(opsTask, planPath, worktree, contract);
    assert.equal(ops.recordAbsent, true, "even a confirmed lookup miss leaves the ops contract in control");
    const criterionLines = acceptance ? "\n    (a) The fixture holds.\n        proof: unit test: the fixture holds" : "";
    assert.equal(renderTaskRecordContext({ taskId, ...ops, contract: ops.recordContract, criteria: acceptance }),
      opsHeader + criterionLines + opsFooter);
  }

  const alternate = "config/tasks.yaml";
  mkdirSync(join(worktree, "config"));
  writeFileSync(join(worktree, alternate), recordText);
  const alternatePlan = join(dirname(dirname(planPath)), alternate);
  const alternateDecision = dispatchTaskRecord(task, alternatePlan, worktree);
  assert.equal(alternateDecision.recordAbsent, false);
  assert.equal(renderTaskRecordContext({ taskId, ...alternateDecision }), pointer.replace("plan/tasks.yaml", alternate));

  writeFileSync(join(worktree, "plan", "tasks.yaml"), recordText);
  const present = dispatchTaskRecord(task, planPath, worktree);
  assert.equal(present.recordAbsent, false);
  assert.equal(renderTaskRecordContext({ taskId, ...present }), pointer);
  assert.equal(renderTaskRecordContext({ taskId, ...present, criteria }), pointer +
    "\n    Acceptance criteria, verbatim from that record:\n    (a) The fixture holds.\n        proof: unit test: the fixture holds");
});

test("a record path refused as escaping the tree still renders nothing", (t) => {
  const { planPath, worktree } = checkout(t);
  const resolved = taskRecordPath(planPath, taskId);
  assert.equal(resolved, planPath);
  const recordPath = workerVisibleRecordPath(join(worktree, "plan", "tasks.yaml"), resolved);
  assert.equal(recordPath, undefined);
  for (const supplied of [undefined, criteria]) {
    const line = renderTaskRecordContext({ taskId, recordPath, recordAbsent: resolved === undefined, criteria: supplied });
    assert.equal(line, "");
  }
});
