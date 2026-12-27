import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { dispatchTaskRecord } from "#src/cli/commands/run-task-verb.js";
import { loadPlan } from "#src/lib/plan.js";
import { opsTaskRecordContract, renderTaskRecordContext } from "#src/lib/task-record-context.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const id = "W1-T990338";
const shard = `plan/tasks.d/${id}-fixture.yaml`;
const record = `- id: ${id}
  title: Deliver the selected fixture
  repo: remudero
  type: implement
  deps: []
  files: [src/fixture.ts]
  acceptance:
    - claim: the fixture is delivered
      proof: "unit test: delivers the fixture"
  design: Read the selected record.
  falsifier: Remove the record and check the fallback.
`;

const citation = `[src: plan#${id}]`;
const pointer = `- YOUR TASK'S OWN RECORD IS AT ${shard} — READ IT FIRST. It carries the design, ` +
  "rationale and acceptance criteria that recon would otherwise have relayed, and nothing " +
  `else in this prompt contains them. ${citation}`;
const contractBody = [
  "    Title:",
  "      | Deliver the selected fixture",
  "    Files:",
  "      | src/fixture.ts",
  "    Acceptance criteria:",
  "    (a) the fixture is delivered",
  "        proof: unit test: delivers the fixture",
  "    Design:",
  "      | Read the selected record.",
  "    Falsifier:",
  "      | Remove the record and check the fallback.",
  `    Proof labels: a proof of the form \`grep: ${id} criterion N in <test>\` means the test ` +
    `proving criterion N must be titled "${id} criterion N: ...".`,
].join("\n");

function fixture(t: TestContext, workerHasRecord: boolean) {
  const { dir } = ownedFixtureDir(t, "worker-task-record");
  const planner = join(dir, "planner");
  const worker = join(dir, "worker");
  const planPath = join(planner, "plan", "tasks.yaml");
  const plannerRecord = join(planner, shard);
  const workerRecord = join(worker, shard);
  mkdirSync(dirname(plannerRecord), { recursive: true });
  writeFileSync(planPath, "[]\n");
  writeFileSync(plannerRecord, record);
  mkdirSync(dirname(workerRecord), { recursive: true });
  if (workerHasRecord) writeFileSync(workerRecord, record);
  const task = loadPlan(planPath).byId.get(id);
  assert.ok(task);
  assert.equal(task.sourcePath, plannerRecord);
  return { task, planPath, plannerRecord, worker, workerRecord };
}

function render(decision: ReturnType<typeof dispatchTaskRecord>): string {
  const { recordPath, recordAbsent, workerContract } = decision;
  return renderTaskRecordContext({ taskId: id, recordPath, recordAbsent, contract: workerContract });
}

test("a public record the worker tree lacks is delivered inline, never as a dangling pointer", (t) => {
  const { task, planPath, worker, workerRecord } = fixture(t, false);
  assert.equal(existsSync(workerRecord), false);
  const decision = dispatchTaskRecord(task, planPath, worker);
  assert.equal(decision.recordPath, undefined);
  const context = render(decision);
  assert.ok(context.includes(`The task contract used for dispatch follows. ${citation}\n${contractBody}`));
  assert.doesNotMatch(context, /OWN RECORD IS AT/);
  assert.ok(!context.includes(shard));
});

test("the record presence check asks the worker worktree, not the orchestrator checkout", (t) => {
  const { task, planPath, plannerRecord, worker, workerRecord } = fixture(t, true);
  const checked: string[] = [];
  const decision = dispatchTaskRecord(task, planPath, worker, undefined, (path: string) => {
    checked.push(path);
    // Model the worker's file disappearing between the task lookup and the presence check.
    return path === plannerRecord;
  });
  assert.deepEqual(checked, [workerRecord]);
  assert.equal(decision.recordPath, undefined);
  assert.ok(render(decision).includes(contractBody));
});

test("a record the worker tree holds keeps its pointer line", (t) => {
  const { task, planPath, worker } = fixture(t, true);
  assert.equal(render(dispatchTaskRecord(task, planPath, worker)), pointer);
});

test("an ops-catalog task still renders its inline contract unchanged", (t) => {
  const { task, planPath, worker } = fixture(t, true);
  const ops = opsTaskRecordContract({ outcome: "found", catalog: "ops", task });
  assert.ok(ops);
  const context = render(dispatchTaskRecord(task, planPath, worker, ops));
  assert.equal(context, "- YOUR TASK'S OWN CONTRACT, verbatim from its ops-catalog record (that record is not in your " +
    `worktree; nothing else in this prompt contains it). ${citation}\n${contractBody}`);
});

test("no rendered record line names an absolute path", (t) => {
  for (const present of [false, true]) {
    const { task, planPath, plannerRecord, worker, workerRecord } = fixture(t, present);
    const context = render(dispatchTaskRecord(task, planPath, worker));
    assert.ok(!context.includes(plannerRecord));
    assert.ok(!context.includes(workerRecord));
    assert.deepEqual([...context.matchAll(/OWN RECORD IS AT (\S+)/g)].map((match) => match[1]), present ? [shard] : []);
  }
});
