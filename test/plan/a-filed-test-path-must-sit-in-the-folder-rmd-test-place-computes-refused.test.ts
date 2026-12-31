import assert from "node:assert/strict";
import { test } from "node:test";
import { computedTestFolder, type Plan, type Task } from "#src/lib/plan.js";
import { lintPlan, lintTask, type LintOpts, type LintResult } from "#src/lib/task-linter.js";

const slug = "filed-test-placement";
const source = "src/lib/task-linter.ts";
const misplaced = `test/inbox/${slug}.test.ts`;
const placed = `test/plan/${slug}.test.ts`;
const MAP = "scripts/test-placement/subsystem-map.json";
const absentAtBase: LintOpts = { addedTaskIds: new Set(["W1-T20222"]), pathExistsAtBase: (path) => path === MAP };

function record(path = misplaced, overrides: Partial<Task> = {}): Task {
  return {
    id: "W1-T20222",
    title: "A filed test follows its computed placement",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "low",
    status: "queued",
    attempts: 0,
    origin: "architect",
    files: [source, path],
    acceptance: [{ claim: "The placement is checked", proof: "unit test: filed test placement" }],
    ...overrides,
  };
}

function filed(task: Task, opts: LintOpts = absentAtBase): LintResult {
  const plan: Plan = { tasks: [task], byId: new Map([[task.id, task]]) };
  return lintPlan(plan, () => opts).get(task.id)!;
}

const placement = (result: LintResult) => result.violations.filter((v) => v.check === "placement-divergence");

test("W1-T20222 criterion 1: a misplaced new test in a queued task is refused by lint-plan", () => {
  assert.equal(computedTestFolder(slug, [source], slug), "plan");
  for (const status of ["queued", "blocked"] as const) {
    for (const path of [misplaced, `test/${slug}.test.ts`, `test/plan/extra/${slug}.test.ts`]) {
      const result = filed(record(path, { status }), { ...absentAtBase, moduleExists: () => true });
      assert.equal(result.ok, false);
      assert.equal(placement(result).length, 1, `${status}: ${path}`);
      const violation = placement(result)[0]!;
      assert.equal(violation.severity, "block");
      assert.ok(violation.message.includes(path), violation.message);
      assert.ok(violation.message.includes(placed), violation.message);
      assert.match(violation.message, /rmd test-place/);
    }
  }
});

test("W1-T20222 criterion 2: a correctly placed new test passes lint-plan", () => {
  const task = record(placed);
  const before = structuredClone(task);
  const result = filed(task);
  assert.equal(result.ok, true, JSON.stringify(result.violations));
  assert.deepEqual(result, filed(task, {}));
  assert.deepEqual(task, before);
  assert.equal(placement(filed(record())).length, 1, "the misplaced counterpart is refused");
  // An existing test retains its path, including a flat or moved test resolved by basename.
  for (const path of [misplaced, `test/${slug}.test.ts`]) {
    const existing = record(path);
    assert.deepEqual(filed(existing, { ...absentAtBase, pathExistsAtBase: (candidate) => candidate === path || candidate === MAP }), filed(existing, {}));
  }
  assert.deepEqual(placement(filed(record("test/helpers/placement.ts"))), []);
});

test("W1-T20222 criterion 3: a merged task with a misplaced new test is not judged by placement", () => {
  for (const status of ["merged", "done", "running"] as const) {
    const task = record(misplaced, { status });
    assert.deepEqual(filed(task), filed(task, {}), status);
  }
  const task = record();
  for (const credit of [
    { mergedTaskIds: new Set([task.id]) },
    { postMergeAmendment: { statusResolvable: true, merged: true, followUpFiled: false } },
  ]) {
    assert.deepEqual(filed(task, { ...absentAtBase, ...credit }), filed(task, credit));
    assert.deepEqual(placement(filed(task, { ...absentAtBase, ...credit })), []);
  }
  assert.equal(placement(filed(task)).length, 1, "an unlanded task is still judged");
});

test("W1-T20222 criterion 4: lintTask without a base fact reports no placement violation", () => {
  const task = record();
  const result = lintTask(task);
  assert.equal(result.ok, true, JSON.stringify(result.violations));
  assert.deepEqual(placement(result), []);
  assert.deepEqual(result, lintTask(record(placed)));
  const withoutBase: LintOpts = { moduleExists: () => false };
  assert.deepEqual(placement(lintTask(task, withoutBase)), []);
  assert.deepEqual(lintTask(task, withoutBase), lintTask(record(placed), withoutBase));
  assert.equal(placement(lintTask(task, absentAtBase)).length, 1, "a supplied base fact activates the rule");
});

test("W1-T20222: an edit to a waiting task, or a tree without the folder map, is not judged by placement", () => {
  const task = record();
  assert.equal(placement(filed(task)).length, 1, "the same task is refused when it is filed");
  for (const addedTaskIds of [undefined, new Set<string>(), new Set(["W1-T1"])]) {
    assert.deepEqual(placement(filed(task, { ...absentAtBase, addedTaskIds })), []);
  }
  assert.deepEqual(placement(filed(task, { ...absentAtBase, pathExistsAtBase: () => false })), []);
});
