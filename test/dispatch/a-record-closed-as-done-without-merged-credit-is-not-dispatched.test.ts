import assert from "node:assert/strict";
import { test } from "node:test";
import { curatedCandidates, nextRunnable, runnableCandidateIds, runnableCandidates, tallyDispatchFilters } from "#src/lib/drain.js";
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

test("W1-T16030 criterion 1: dispatch selectors refuse closed records without merge credit", () => {
  const plan = planWith(
    { id: "W1-T1", status: "done" },
    { id: "W1-T2", status: "merged", pr: 42 },
    { id: "W1-T3", status: "queued" },
  );
  const ids = plan.tasks.map((task) => task.id);
  const noCredit = () => false;
  assert.deepEqual(runnableCandidates(plan, noCredit, 3).map(({ id }) => id), ["W1-T3"]);
  assert.equal(nextRunnable(plan, noCredit)?.id, "W1-T3");
  assert.deepEqual(runnableCandidateIds(plan, noCredit), new Set(["W1-T3"]));

  assert.deepEqual(curatedCandidates(plan, ids, [], noCredit, 3).map(({ id }) => id), ["W1-T3"]);
});

test("W1-T16030 criterion 2: lint warns a done record without a PR or retirement", () => {
  const { tasks: [done, merged, blocked, withPr] } = planWith(
    { id: "W1-T1", status: "done" },
    { id: "W1-T2", status: "merged" },
    { id: "W1-T3", status: "blocked", retirement: "closed" },
    { id: "W1-T4", status: "done", pr: 42 },
  );
  const result = lintTask(done);
  assert.equal(result.ok, true);
  const findings = result.violations.filter(({ check }) => check === "status-done-without-retirement");
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, "warn");
  assert.match(findings[0].message, /W1-T1\b/);
  assert.match(findings[0].message, /status: blocked with a retirement/);
  for (const task of [merged, blocked, withPr]) {
    assertLintClean(task);
    assert.equal(lintTask(task).violations.some(({ check }) => check === findings[0].check), false);
  }
});

test("W1-T16030 criterion 3: queued and credited records keep their existing filter outcomes", () => {
  const plan = planWith(
    { id: "W1-T1", status: "queued" },
    { id: "W1-T2", status: "queued", dispatch_hold: true },
    { id: "W1-T3", status: "queued" },
    { id: "W1-T4", status: "done" },
    { id: "W1-T5", status: "merged" },
    { id: "W1-T6", status: "queued" },
  );
  const credited = new Set(["W1-T3", "W1-T4", "W1-T5"]);
  const filtered = tallyDispatchFilters();
  const selected = runnableCandidates(plan, (id) => credited.has(id), 6, {
    ...filtered,
    isCreditIndeterminate: (id) => id === "W1-T6",
  });

  assert.deepEqual(selected.map(({ id }) => id), ["W1-T1"]);
  const reasons = filtered.snapshot();
  assert.deepEqual(reasons["already-merged"].ids, [...credited]);
  assert.deepEqual(reasons.blocked.ids, ["W1-T2"]);
  assert.deepEqual(reasons["credit-indeterminate"].ids, ["W1-T6"]);
});
