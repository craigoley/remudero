import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dispatchFallbackObserver } from "#src/lib/benchmark-run.js";

function fallbackWithoutResult() {
  const rows: Record<string, unknown>[] = [];
  dispatchFallbackObserver((step, fields) => {
    assert.equal(step, "worker.attempt");
    rows.push(fields);
  })({
    selectionAssignmentId: "fallback-assignment",
    model: "fallback-model",
    reason: "unsupported-response-format",
  });
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.selection_assignment_id, "fallback-assignment");
  assert.equal(row.attempted_model, "fallback-model");
  assert.equal(row.success, false);
  assert.equal(row.worker_failure, "unsupported-response-format");
  return row;
}

describe("test/worker/run-task/a-fallback-row-with-no-worker-result-names-why-its-model-is-absent.test.ts", () => {
  test("a dispatch fallback with no worker result names why its served model is absent", () => {
    const row = fallbackWithoutResult();
    assert.equal(row.served_model_reason, "worker-result-not-reported");
    assert.equal(Object.hasOwn(row, "served_model"), false);
  });

  test("a dispatch fallback with no worker result carries unavailable terminal evidence, not an absent field", () => {
    const row = fallbackWithoutResult();
    assert.deepEqual(row.terminal_evidence, { state: "unavailable", reason: "worker-result-not-reported" });
  });

  test("a dispatch fallback with no worker result writes no zero for any worker count", () => {
    const row = fallbackWithoutResult();
    for (const field of ["turns", "model_steps", "uncached_input_tokens", "cached_input_tokens",
      "tokens", "token_usage_state", "total_cost_usd", "notional_cost_usd", "worker_duration_ms", "billing_mode"]) {
      assert.equal(Object.hasOwn(row, field), false, `${field} must remain unreported`);
    }
  });
});
