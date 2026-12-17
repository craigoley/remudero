import assert from "node:assert/strict";
import { test } from "node:test";

import { planCandidates, quietOpenState, retirementCandidates, type PlanInventory } from "#src/lib/plan-gardener.js";
import type { Task } from "#src/lib/plan.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const draft = (overrides: Partial<Task> = {}): Task => ({
  id: "W1-T16305", title: "a test-only draft", repo: "remudero", depends_on: [],
  type: "implement", status: "queued", verify: "auto", risk: "low", attempts: 0,
  files: ["test/gardeners/draft.test.ts"], ...overrides,
});
const facts = { ageDays: 31, merged: false, rescoped: false, findingRecorded: false };
const quietAgeDays = 30;

test("a quiet test-only draft past the quiet age is named quiet-open, not retired", () => {
  const task = draft({ files: ["test/gardeners/one.test.ts", "test/helpers/two.ts"] });
  const before = structuredClone(task);
  assert.equal(quietOpenState(task, facts, quietAgeDays), "quiet-open");
  assert.deepEqual(task, before);
  assert.deepEqual(facts, { ageDays: 31, merged: false, rescoped: false, findingRecorded: false });

  for (const ageDays of [0, 29, 30]) {
    assert.equal(quietOpenState(task, { ...facts, ageDays }, quietAgeDays), "active");
  }
  assert.equal(quietOpenState(task, facts, 31), "active", "the caller owns the quiet bound");
  for (const files of [undefined, [], ["src/lib/plan-gardener.ts"], ["test/a.ts", "src/a.ts"], ["testing/a.ts"]]) {
    assert.equal(quietOpenState(draft({ files }), facts, quietAgeDays), "active");
  }
  for (const type of ["review", "manual"] as const) {
    assert.equal(quietOpenState(draft({ type }), facts, quietAgeDays), "active");
  }
  for (const status of ["blocked", "running", "merged", "done"] as const) {
    assert.equal(quietOpenState(draft({ status }), facts, quietAgeDays), "active");
  }
  assert.equal(quietOpenState(draft({ status: "blocked", retirement: "retired" }), facts, quietAgeDays), "retired");
});

test("a merged, rescoped or finding-recorded draft is never named quiet-open", () => {
  for (const type of ["implement", "recon", "diagnose"] as const) {
    const task = draft({ type });
    assert.equal(quietOpenState(task, { ...facts, merged: true }, quietAgeDays), "merged");
    assert.equal(quietOpenState(task, { ...facts, rescoped: true }, quietAgeDays), "rescoped");
    assert.equal(quietOpenState(task, { ...facts, findingRecorded: true }, quietAgeDays), "finding-recorded");
    assert.equal(quietOpenState(task, { ...facts, merged: true, rescoped: true, findingRecorded: true }, quietAgeDays), "merged");
    assert.equal(quietOpenState(task, { ...facts, rescoped: true, findingRecorded: true }, quietAgeDays), "rescoped");
  }
  assert.equal(quietOpenState(draft({ status: "merged" }), facts, quietAgeDays), "active", "status grants no merge credit");
  assert.equal(quietOpenState(draft({ status: "done" }), { ...facts, merged: true }, quietAgeDays), "merged");
});

test("a quiet queued investigation is never a retirement candidate", () => {
  for (const type of ["recon", "diagnose", "implement"] as const) {
    const task = draft({ type, files: type === "implement" ? ["test/a.test.ts"] : ["src/lib/plan-gardener.ts"] });
    const inv: PlanInventory = {
      open: [task], all: [task], known: new Set([task.id]),
      shards: new Map([[task.id, "plan/tasks.d/draft.yaml"]]),
    };
    for (const ageDays of [31, 3650]) {
      assert.equal(quietOpenState(task, { ...facts, ageDays }, quietAgeDays), "quiet-open");
      assert.deepEqual(retirementCandidates(inv, REPO_ROOT), []);
      assert.deepEqual(planCandidates(inv, REPO_ROOT), []);
    }
  }
  const stranded = draft({ type: "diagnose", depends_on: ["W1-T0"] });
  const inv: PlanInventory = { open: [stranded], all: [stranded], shards: new Map(), known: new Set([stranded.id]) };
  assert.deepEqual(retirementCandidates(inv, REPO_ROOT).map((action) => action.retirement), ["retired"],
    "dependency evidence still permits retirement");
});
