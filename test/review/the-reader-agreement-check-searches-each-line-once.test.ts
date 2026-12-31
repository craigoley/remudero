import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plan } from "#src/lib/plan.js";
import { holdsAnyOf, namesPlanTask } from "#src/lib/reader-agreement.js";

const plan = { tasks: ["W1-T7", "W1-T70", "ops-A-1", "odd id", "dotted.id-1"].map((id) => ({ id })) } as unknown as Pick<Plan, "tasks">;
const lines = [
  '{"ts":"2026-12-31T00:00:00.000Z","task_id":"W1-T7","step":"verdict"}',
  '{"task_id":"W1-T71","step":"verdict.merged"}',
  '{"task_id":"W1-T700","reason":"follows W1-T7 closely"}',
  '{"reason":"see \\"W1-T7\\" first"}',
  '{"list":["x","W1-T70","y-z"]}',
  '{"task":"ops-A-1"}', '{"task":"ops-A"}', '{"task":"odd id"}', '{"task":"dotted.id-1"}', '{"task":"dottedXid-1"}',
  '{"step":"dispatchXcircuit_broken"}', '{"step":"dispatch.circuit_broken"}', '{"step":"deploy.ok"}', '{"W1-T7":1}', '{"task_id":"W1-', "", "not json",
];

test("one pass over a line finds what a search per text finds", () => {
  for (const texts of [[], ['"verdict"'], ['"dispatch.circuit_broken"', '"deploy.ok"'], ['"a+b"', '"W1-T7"', "$^(|)"]]) {
    const held = holdsAnyOf(texts);
    for (const line of lines) assert.equal(held(line), texts.some((text) => line.includes(text)), `${JSON.stringify(texts)} in ${line}`);
  }
});

test("a line that names a plan task is found wherever the id stands, and a near miss is not", () => {
  const names = namesPlanTask(plan);
  for (const line of lines) {
    const whole = plan.tasks.some((task) => line.includes(JSON.stringify(task.id)));
    assert.equal(names(line), whole, line);
    assert.equal(names(line), whole, `the answer is the same when asked again: ${line}`);
  }
  assert.equal(lines.filter(names).length, 6, "control: some of these lines name a task");
  const onlyOdd = namesPlanTask({ tasks: [{ id: "odd id" }] } as unknown as Pick<Plan, "tasks">);
  assert.deepEqual(lines.filter(onlyOdd), ['{"task":"odd id"}']);
  assert.deepEqual(lines.filter(namesPlanTask({ tasks: [] })), []);
});
