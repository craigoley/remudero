import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPlanFromYaml, type Task } from "#src/lib/plan.js";
import { assertLintClean, lintTask } from "#src/lib/task-linter.js";

function planWith(...records: Array<Pick<Task, "id" | "status"> & Partial<Task>>) {
  return loadPlanFromYaml(JSON.stringify(records.map((record) => ({
    title: "Return a named widget",
    repo: "remudero",
    type: "implement",
    verify: "auto",
    origin: "architect",
    files: ["src/lib/widget.ts"],
    acceptance: [{ claim: "Returns the widget", proof: "unit test: returns the widget" }],
    ...record,
  }))), "dispatch plan fixture");
}

test("W1-T16030 criterion 2: lint warns a done record without merged credit or a retirement", () => {
  const { tasks: [done, merged, blocked, withPr] } = planWith(
    { id: "W1-T1", status: "done" },
    { id: "W1-T2", status: "merged" },
    { id: "W1-T3", status: "blocked", retirement: "closed" },
    { id: "W1-T4", status: "done", pr: 42 },
  );
  const doneWarnings = (task: Task, opts?: Parameters<typeof lintTask>[1]) =>
    lintTask(task, opts).violations.filter(({ check }) => check === "status-done-without-retirement");
  const result = lintTask(done);
  assert.equal(result.ok, true);
  const findings = doneWarnings(done);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "warn");
  assert.match(findings[0].message, /W1-T1\b/);
  assert.match(findings[0].message, /status: blocked with a retirement/);
  for (const task of [merged, blocked]) {
    assertLintClean(task);
    assert.equal(doneWarnings(task).length, 0);
  }

  // A `pr:` number names a pull request, not a merge (#21704 review): PR #42 may have closed unmerged.
  const prOnly = doneWarnings(withPr);
  assert.equal(prOnly.length, 1);
  assert.match(prOnly[0].message, /W1-T4\b/);
  // Merged credit is the evidence lint-plan already injects for the post-merge checks.
  const credit = (merged: boolean, statusResolvable = true) =>
    ({ postMergeAmendment: { statusResolvable, merged, followUpFiled: false } });
  assert.equal(doneWarnings(withPr, credit(true)).length, 0);
  assert.equal(doneWarnings(done, credit(true)).length, 0);
  assert.equal(doneWarnings(withPr, credit(false)).length, 1);
  assert.equal(doneWarnings(withPr, credit(true, false)).length, 1);
});
