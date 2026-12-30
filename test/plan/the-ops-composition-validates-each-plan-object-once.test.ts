import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import { createPlanRevisionStore } from "#src/lib/plan-revision-store.js";
import { composeSecondaryPlan, snapshotParseCount } from "#src/lib/task-lookup.js";

function plan(...ids: string[]): Plan {
  const records = ids.map(id => ({ id, title: id, repo: "remudero", type: "implement" }));
  const store = createPlanRevisionStore({ strict: true });
  const revision = { key: "fixture", commit: "a".repeat(40), repoDir: "", relPath: "plan/tasks.yaml" };
  const { plan } = store.adopt(revision, [{ label: revision.relPath, text: JSON.stringify(records) }]);
  return { tasks: [...plan.tasks], byId: new Map(plan.byId) };
}

function watchWrites(t: TestContext, ...plans: Plan[]): () => number[] {
  const counts = plans.map(() => 0);
  const lists = plans.map((plan, index) => {
    const { tasks } = plan;
    Object.defineProperty(tasks, "toJSON", { value: () => { counts[index]!++; return tasks; } });
    return tasks;
  });
  const { stringify } = JSON;
  t.mock.method(JSON, "stringify", (value: unknown) => {
    // The installed validator writes one record at a time, so the array hook only sees whole-list writes.
    if (Array.isArray(value) && value.length === 1 && !lists.includes(value)) {
      const index = lists.findIndex(tasks => tasks.includes(value[0]));
      if (index !== -1) counts[index]!++;
    }
    return stringify(value);
  });
  return () => counts.map((count, index) => { counts[index] = 0; return count; });
}

test("W1-T13530 criterion 1: a second composition serializes and parses neither plan", t => {
  const primary = plan("W1-ONCE1"), secondary = plan("OPS-ONCE1");
  const writes = watchWrites(t, primary, secondary);
  Object.freeze(primary.tasks);
  Object.freeze(secondary.tasks);
  const before = snapshotParseCount();
  assert.equal(composeSecondaryPlan(primary, secondary).outcome, "ok");
  assert.ok(writes().every(count => count > 0), "the first composition serializes both plans");
  assert.equal(snapshotParseCount() - before, 2, "the first composition parses both plans");

  assert.equal(composeSecondaryPlan(primary, secondary).outcome, "ok");
  assert.deepEqual(writes(), [0, 0], "the second composition writes neither plan");
  assert.equal(snapshotParseCount() - before, 2);
});

test("W1-T13530 criterion 2: only the new ops plan is validated", t => {
  const primary = plan("W1-ONCE2"), first = plan("OPS-ONCE2"), second = plan("OPS-ONCE3");
  const writes = watchWrites(t, primary, first, second);
  assert.equal(composeSecondaryPlan(primary, first).outcome, "ok");
  assert.ok(writes()[0]! > 0, "the public plan was validated first");

  const before = snapshotParseCount();
  assert.equal(composeSecondaryPlan(primary, second).outcome, "ok");
  const [publicWrites, firstOpsWrites, newOpsWrites] = writes();
  assert.equal(publicWrites, 0, "the public plan keeps its validation");
  assert.equal(firstOpsWrites, 0);
  assert.ok(newOpsWrites! > 0, "the new ops plan is serialized");
  assert.equal(snapshotParseCount() - before, 1);
});

test("W1-T13530 criterion 3: unfamiliar or changed malformed snapshots are refused", t => {
  const secondary = plan("OPS-ONCE4");
  const malformed = { outcome: "malformed" };
  const bad = { ...plan("W1-ONCE3").tasks[0]!, not_before: "not a date" };
  assert.deepEqual(composeSecondaryPlan({ tasks: [bad], byId: new Map([[bad.id, bad]]) }, secondary), malformed);

  const checkChange = (id: string, change: (snapshot: Plan) => void) => {
    const snapshot = plan(id, `${id}-2`);
    assert.equal(composeSecondaryPlan(snapshot, secondary).outcome, "ok");
    change(snapshot);
    assert.deepEqual(composeSecondaryPlan(snapshot, secondary), malformed, id);
  };
  checkChange("W1-REPLACED", p => { p.tasks = [bad, p.tasks[1]!]; });
  checkChange("W1-EXTENDED", p => { p.tasks.push(bad); p.byId.set(bad.id, bad); });
  checkChange("W1-SWAPPED", p => { p.byId = new Map(p.byId).set(p.tasks[0]!.id, { ...p.tasks[0]! }); });
  checkChange("W1-REINDEXED", p => { p.byId.set(p.tasks[0]!.id, { ...p.tasks[0]! }); });

  const reordered = plan("W1-REORDER-A", "W1-REORDER-B");
  const writes = watchWrites(t, reordered);
  const checkValidation = (input: Plan, message: string) => {
    const result = composeSecondaryPlan(input, secondary);
    assert.equal(result.outcome, "ok", message);
    assert.ok(writes()[0]! > 0, message);
    return result.plan;
  };
  checkValidation(reordered, "the original snapshot is validated");
  checkValidation({ ...reordered }, "sharing both containers does not validate a different plan object");
  reordered.byId = new Map(reordered.byId);
  checkValidation(reordered, "a valid replacement index is checked again");
  reordered.tasks.reverse();
  const result = checkValidation(reordered, "a consistent reorder is legal and invalidates the plan-object verdict");
  assert.equal(result.tasks[0], reordered.tasks[0]);
  reordered.tasks.reverse();
  reordered.byId.set(reordered.tasks[0]!.id, { ...reordered.tasks[0]! });
  assert.deepEqual(composeSecondaryPlan(reordered, secondary), malformed, "a reorder with a mismatched index is malformed");
});
