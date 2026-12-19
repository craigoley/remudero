import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllocatableTaskId, MAX_ALLOCATABLE_TASK_ID } from "#src/lib/task-id.js";
import { nextPrefixedTaskIdStart, prefixedTaskIdsIn } from "#src/lib/task-id-reservation.js";

test("W1-T14491 criterion 1: a burned sentinel in plan prose cannot exhaust a prefixed mint", () => {
  const planText = [
    "- id: W1-T14491",
    "  title: a real task",
    "  design: the burned sentinel is W1-T100000",
  ].join("\n");

  for (const texts of [
    [planText],
    [planText, "PR body: W1-T100000 and W1-T100001 are burned"],
    [planText, "sha\trefs/heads/run-W1-T100000-123", "sha\trefs/rmd-id/W1-T100000"],
  ]) {
    assert.deepEqual(prefixedTaskIdsIn(texts, "W1"), [14491]);
    assert.equal(nextPrefixedTaskIdStart(texts, "W1"), 14492);
  }
});

test("W1-T14491 criterion 2: the highest id below the bound still sets the next start", () => {
  const highest = 99999;

  assert.equal(highest, MAX_ALLOCATABLE_TASK_ID - 1);
  assert.equal(isAllocatableTaskId(highest), true);
  assert.equal(isAllocatableTaskId(MAX_ALLOCATABLE_TASK_ID), true);
  assert.equal(nextPrefixedTaskIdStart([`W1-T${highest}`], "W1"), MAX_ALLOCATABLE_TASK_ID);
  assert.equal(nextPrefixedTaskIdStart([
    `W1-T${highest}; burned W1-T${MAX_ALLOCATABLE_TASK_ID}`,
  ], "W1"), MAX_ALLOCATABLE_TASK_ID);
});

test("sentinel-only texts leave the prefixed mint at its initial id", () => {
  for (const prefix of ["W1", "CONSOLE"]) {
    const texts = [`${prefix}-T100000 ${prefix}-T100001 ${prefix}-T0`];
    assert.deepEqual(prefixedTaskIdsIn(texts, prefix), []);
    assert.equal(nextPrefixedTaskIdStart(texts, prefix), 1);
  }
});
