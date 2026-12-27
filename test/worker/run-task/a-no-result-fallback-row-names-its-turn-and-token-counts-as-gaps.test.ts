import assert from "node:assert/strict";
import { test } from "node:test";
import { benchmarkRunLedgerLogger, dispatchFallbackObserver } from "#test/helpers/run-task-test.js";

function fallbackWithoutResult() {
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  const log = benchmarkRunLedgerLogger((step, fields) => rows.push({ step, fields }));
  dispatchFallbackObserver(log)({
    selectionAssignmentId: "fallback-assignment",
    model: "fallback-model",
    reason: "unsupported-response-format",
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.step, "worker.attempt");
  return rows[0]!.fields;
}

function assertCountGap(row: Record<string, unknown>, field: string): void {
  assert.equal(row[field], null, `${field} must be an explicit gap`);
  assert.equal(row[`${field}_unreported_reason`], "worker-result-not-reported", `${field} must name its reason`);
}

test("a no-result fallback row keeps every worker count a named gap, never zero", () => {
  const row = fallbackWithoutResult();
  for (const field of ["turns", "model_steps", "uncached_input_tokens", "cached_input_tokens"]) {
    assertCountGap(row, field);
  }
});

test("a dispatch fallback with no worker result names its turn count as a gap, never zero", () => {
  assertCountGap(fallbackWithoutResult(), "turns");
});

test("a dispatch fallback with no worker result names its model-step and token counts as gaps, never zero", () => {
  const row = fallbackWithoutResult();
  for (const field of ["model_steps", "uncached_input_tokens", "cached_input_tokens"]) {
    assertCountGap(row, field);
  }
});
