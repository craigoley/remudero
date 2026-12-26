import assert from "node:assert/strict";
import test from "node:test";
import type { Task } from "#src/lib/plan.js";
import {
  absentPublicTaskRecordContract,
  renderTaskRecordContext,
  taskRecordDelivery,
} from "#src/lib/task-record-context.js";

const TASK_ID = "FIX-T1";
const CLAIM_A = "The fixture writes the marker file.";
const PROOF_A = "unit test: fixture criterion one passes";
const CLAIM_B = "The fixture leaves the index untouched.";
const PROOF_B = "grep: FIX-T1 index in test/fixture.test.ts";

function fixtureTask(): Task {
  return {
    id: TASK_ID,
    title: "A fixture public task",
    repo: "remudero",
    depends_on: [],
    design: "Build the fixture.\n",
    files: ["src/fixture.ts"],
    acceptance: [
      { claim: CLAIM_A, proof: PROOF_A },
      { claim: CLAIM_B, proof: PROOF_B },
    ],
  } as unknown as Task;
}

test("W1-T18841 criterion 1: an absent public task record delivers its acceptance criteria inline", () => {
  const contract = absentPublicTaskRecordContract(fixtureTask());
  assert.equal(taskRecordDelivery(contract), "inline");
  const rendered = renderTaskRecordContext({ taskId: TASK_ID, recordPath: undefined, contract });
  assert.ok(rendered.includes("COULD NOT BE LOCATED AT DISPATCH"), "the absent-record notice is present");
  assert.ok(rendered.includes(
    "    Acceptance criteria:\n" +
    `    (a) ${CLAIM_A}\n` +
    `        proof: ${PROOF_A}\n` +
    `    (b) ${CLAIM_B}\n` +
    `        proof: ${PROOF_B}`,
  ), "every criterion is inline, verbatim, in order");
  assert.ok(!rendered.includes("YOUR TASK'S OWN RECORD IS AT"), "no pointer is rendered for an absent record");
});

test("W1-T18841 criterion 2: a present task record renders as a pointer to its path", () => {
  const recordPath = "plan/tasks.d/fixture.yaml";
  const { absentInWorktree: _absent, ...presentContract } = absentPublicTaskRecordContract(fixtureTask());
  assert.equal(taskRecordDelivery(presentContract), "pointer");
  const rendered = renderTaskRecordContext({
    taskId: TASK_ID,
    recordPath,
    criteria: fixtureTask().acceptance,
    contract: presentContract,
  });
  assert.ok(rendered.startsWith(`- YOUR TASK'S OWN RECORD IS AT ${recordPath} — READ IT FIRST.`));
  assert.ok(!rendered.includes("    Title:"), "no inline contract copy is rendered");
  assert.ok(!rendered.includes("COULD NOT BE LOCATED"), "no not-located notice is rendered");
});

test("W1-T18841 criterion 3: an unlocated record's notice names its task id", () => {
  const withCriteria = renderTaskRecordContext({
    taskId: TASK_ID,
    recordPath: undefined,
    criteria: fixtureTask().acceptance,
  });
  assert.ok(withCriteria.startsWith(`- TASK ${TASK_ID}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH`));

  const bare = renderTaskRecordContext({ taskId: TASK_ID, recordPath: undefined });
  assert.ok(bare.startsWith(`- TASK ${TASK_ID}'S OWN RECORD COULD NOT BE LOCATED AT DISPATCH`));
});
