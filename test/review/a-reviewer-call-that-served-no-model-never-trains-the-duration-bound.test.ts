import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewerDurationTail } from "#src/lib/reviewer-duration-tail.js";

const MODEL = "claude-sonnet-5-5";
const row = (ms: number, tokens: Record<string, number> | undefined, extra: Record<string, unknown> = {}) => ({
  step: "review.reviewer", routed_model: MODEL, subtype: "success", verdict: "success", worker_exit: "unobserved",
  worker_duration_ms: ms, ...(tokens ? { tokens } : {}), ...extra,
});
const REAL = { input: 18, output: 3_360, cacheRead: 237_764, cacheCreation: 39_892 };
const NONE = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
const real = [19_000, 30_000, 48_000, 75_000, 92_000, 142_000].map((ms) => row(ms, REAL));

test("W1-T15942 criterion 1: a reviewer call that served no model is left out of the duration bound", () => {
  const realBound = reviewerDurationTail(real, MODEL);
  assert.ok(realBound !== undefined && realBound > 142_000);
  // The Mac agent's ledger: a sign-in failure logged as a success, sub-second and 0 tokens, outnumbering the real calls.
  const failed = Array.from({ length: 20 }, (_, i) => row(500 + i * 20, NONE, { served_model: null, token_usage_state: "observed" }));
  assert.equal(reviewerDurationTail([...failed, ...real], MODEL), realBound);
  assert.equal(reviewerDurationTail(failed, MODEL), undefined, "failed calls alone fit no bound");
});

test("W1-T15942 the duration bound still stops a reviewer far past real calls", () => {
  const bound = reviewerDurationTail(real, MODEL)!;
  assert.ok(bound < 1_000_000, "a reviewer far past the real calls is still stopped");
  // served_model null with real tokens is a real call (the sol models report none) and still trains the bound.
  const nullServed = [400_000, 410_000, 420_000, 430_000].map((ms) => row(ms, REAL, { served_model: null }));
  assert.notEqual(reviewerDurationTail([...real, ...nullServed], MODEL), bound);
  // A reply whose usage was not reported (its counters default to 0), or one naming its served model, is a real call.
  const unreported = [400_000, 410_000, 420_000, 430_000].map((ms) => row(ms, NONE, { served_model: null, token_usage_state: "unavailable" }));
  assert.notEqual(reviewerDurationTail([...real, ...unreported], MODEL), bound, "unavailable usage still counts");
  const named = [400_000, 410_000, 420_000, 430_000].map((ms) => row(ms, NONE, { served_model: MODEL }));
  assert.notEqual(reviewerDurationTail([...real, ...named], MODEL), bound, "a named served model still counts");
  // A row with no token record at all is not judged as served-nothing.
  assert.equal(reviewerDurationTail(real.map((r) => { const { tokens: _t, ...rest } = r; return rest; }), MODEL), bound);
});
