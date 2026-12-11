import assert from "node:assert/strict";
import test from "node:test";
import { dispatchFallbackObserver } from "#src/run-task.js";

function noResultRow(): Record<string, unknown> {
  const rows: Record<string, unknown>[] = [];
  dispatchFallbackObserver((step, fields) => {
    assert.equal(step, "worker.attempt");
    rows.push(fields);
  })({ selectionAssignmentId: "a1", model: "cash-a", reason: "deployment-absent" });
  assert.equal(rows.length, 1);
  return rows[0] as Record<string, unknown>;
}

test("W1-T14507 criterion 1: the fallback row with no worker result states why each worker field is absent", () => {
  const row = noResultRow();
  assert.equal(row.served_model_reason, "worker-result-not-reported");
  assert.deepEqual(row.terminal_evidence, { state: "unavailable", reason: "worker-result-not-reported" });
  assert.equal(row.attempted_model, "cash-a");
  assert.equal(row.success, false);
});

test("W1-T14507 criterion 2: a dispatch fallback with no worker result names why its served model is absent", () => {
  const row = noResultRow();
  assert.equal(row.served_model_reason, "worker-result-not-reported");
  assert.equal(Object.hasOwn(row, "served_model"), false);
});

test("W1-T14507 criterion 3: a dispatch fallback with no worker result carries unavailable terminal evidence, not an absent field", () => {
  const row = noResultRow();
  assert.equal(Object.hasOwn(row, "terminal_evidence"), true);
  assert.deepEqual(row.terminal_evidence, { state: "unavailable", reason: "worker-result-not-reported" });
});

test("W1-T14507 criterion 4: a dispatch fallback with no worker result writes no zero for any worker count", () => {
  const row = noResultRow();
  for (const field of ["tokens", "total_cost_usd", "worker_duration_ms", "billing_mode", "served_model"]) {
    assert.equal(Object.hasOwn(row, field), false, `${field} must be absent`);
  }
  const zeros = Object.entries(row).filter(([, value]) => value === 0).map(([key]) => key);
  assert.deepEqual(zeros, []);
});
