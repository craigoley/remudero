import assert from "node:assert/strict";
import test from "node:test";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { lintPrompt } from "#src/lib/provenance.js";
import { opsTaskRecordContract, renderTaskRecordContext, taskRecordContractForWorker } from "#src/lib/task-record-context.js";

const ID = "W1-T990003";
const LABEL = `tasks.d/${ID}-fixture.yaml`;
const record = (holdout: boolean) => `- id: ${ID}
  title: "A fixture whose instructions stand in its rationale"
  repo: remudero
  type: implement
  verify: auto
  risk: low
  status: queued
  attempts: 0
  files: [src/lib/fixture-one.ts]
  acceptance:
    - claim: "the fixture claim holds"
      proof: "unit test: the fixture claim"
${holdout ? `    - claim: "a hidden check"
      proof: "unit test: hidden"
      holdout: true
` : ""}  design: "Shorten the fixture."
  amendment: |
    The second attempt keeps the marker comment.
  rationale: |
    Found on a red build.

    Keep the phrase "A SCORE FLOOR" on one line.
`;

function parsed(holdout = false): Task {
  return parseTasksFromYaml(record(holdout), LABEL, undefined, {}, "preserve-external")[0]!;
}

function opsContract(task: Task) {
  return opsTaskRecordContract({ outcome: "found", catalog: "ops", task: { ...task, catalog: "ops" }, commit: "a".repeat(40) });
}

test("W1-T20413 criterion 1: an ops task's inline contract carries its rationale and its amendment as one cited claim", () => {
  const rendered = renderTaskRecordContext({ taskId: ID, recordPath: LABEL, contract: opsContract(parsed()) });
  assert.match(rendered, /Amendment:\n {6}\| The second attempt keeps the marker comment\./);
  assert.match(rendered, /Rationale \(.*the design and the criteria win over it\):\n {6}\| Found on a red build\./);
  assert.ok(rendered.includes('      | Keep the phrase "A SCORE FLOOR" on one line.'));
  assert.deepEqual(lintPrompt(`CONTEXT\n${rendered}\n\n## TASK\nbody`), { ok: true, violations: [] });
});

test("W1-T20413 criterion 2: a public task delivered inline carries its rationale too", () => {
  const contract = taskRecordContractForWorker(parsed(), undefined, undefined);
  const rendered = renderTaskRecordContext({ taskId: ID, recordPath: undefined, contract });
  assert.ok(rendered.includes('      | Keep the phrase "A SCORE FLOOR" on one line.'));
});

test("W1-T20413 criterion 3: a task with a holdout criterion keeps its rationale from the worker", () => {
  const contract = opsContract(parsed(true));
  assert.equal(contract?.taskRationale, undefined);
  const rendered = renderTaskRecordContext({ taskId: ID, recordPath: LABEL, contract });
  assert.doesNotMatch(rendered, /Rationale|A SCORE FLOOR/);
  assert.match(rendered, /Amendment:/);
});
