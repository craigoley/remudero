import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllocatableTaskId, MAX_ALLOCATABLE_TASK_ID } from "#src/lib/task-id.js";
import { nextPrefixedTaskIdStart } from "#src/lib/task-id-reservation.js";

test("W1-T14491 criterion 1: a burned sentinel in plan prose cannot exhaust a prefixed mint", () => {
  const planText = [
    "- id: W1-T14491",
    "  title: a real task",
    `  design: the reservation namespace also holds W1-T${MAX_ALLOCATABLE_TASK_ID}`,
  ].join("\n");

  assert.equal(nextPrefixedTaskIdStart([planText], "W1"), 14492);
});

test("W1-T14491 criterion 2: the highest id below the bound still sets the next start", () => {
  const highest = MAX_ALLOCATABLE_TASK_ID - 1;

  assert.equal(isAllocatableTaskId(highest), true);
  assert.equal(isAllocatableTaskId(MAX_ALLOCATABLE_TASK_ID), true);
  assert.equal(nextPrefixedTaskIdStart([`W1-T${highest}`], "W1"), MAX_ALLOCATABLE_TASK_ID);
  assert.equal(nextPrefixedTaskIdStart([
    `W1-T${highest}; burned W1-T${MAX_ALLOCATABLE_TASK_ID}`,
  ], "W1"), MAX_ALLOCATABLE_TASK_ID);
});
