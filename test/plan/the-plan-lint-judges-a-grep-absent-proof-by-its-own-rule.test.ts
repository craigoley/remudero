import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";

const target = "plan/tasks.d/W1-T20108-fixture.yaml";
const pattern = "retired wording";
const proof = `grep-absent: ${pattern} in ${target}`;
const task: Task = {
  id: "W1-T20108",
  title: "Remove retired wording",
  repo: "remudero",
  depends_on: [],
  type: "implement",
  verify: "auto",
  risk: "low",
  status: "queued",
  attempts: 0,
  origin: "architect",
  files: [target],
  acceptance: [{ claim: "The wording is removed", proof }],
};

function alreadyTrue(rationale: string) {
  const text = `- id: ${task.id}
  rationale: ${rationale}
  acceptance:
    - claim: The wording is removed
      proof: "${proof}"
`;
  return lintTask(task, {
    baseAcceptance: [],
    readGrepProofFile: (path) => path === target ? text : undefined,
  }).violations.filter((v) => v.check === "proof-grep-already-true");
}

test("W1-T20108 a grep-absent proof whose text the build will remove is not reported", () => {
  assert.deepEqual(alreadyTrue(pattern), []);
});

test("W1-T20108 a grep-absent proof whose text is already gone is reported", () => {
  const violations = alreadyTrue("replacement wording");
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.severity, "warn");
  assert.match(violations[0]!.message, /criterion 1 .*grep-absent:/);
  assert.match(violations[0]!.message, /already gone.*passes before the build/);
  assert.match(violations[0]!.message, /text the build removes/);
});
