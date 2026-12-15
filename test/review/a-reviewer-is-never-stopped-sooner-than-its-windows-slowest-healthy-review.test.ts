import assert from "node:assert/strict";
import { test } from "node:test";
import { median } from "#src/lib/host-resource-gardener.js";
import { escalatedReviewerTailBound, REVIEWER_TAIL_STOPPED_STEP, reviewerDurationTail } from "#src/lib/reviewer-duration-tail.js";

const MODEL = "claude-sonnet-5-5";
/** The reviewer's own clock bound in plan/policy.yaml (workerAbandon). */
const CLOCK_BOUND_MS = 7_200_000;

/** A completed review as review.ts logs it. */
function call(seconds: number): Record<string, unknown> {
  return { step: "review.reviewer", subtype: "success", verdict: "success", stopped_by: "completed", routed_model: MODEL,
    served_model: MODEL, worker_duration_ms: seconds * 1000, tokens: { input: 40_000, output: 2_000 } };
}

/** A duration-tail stop as review.ts logs it. */
function stop(seconds: number): Record<string, unknown> {
  return { step: REVIEWER_TAIL_STOPPED_STEP, reason: "reviewer-duration-tail", outcome: "reviewer-duration-tail",
    routed_model: MODEL, observed_duration_ms: seconds * 1000 };
}

/** The core fleet's last 50 completed claude-sonnet-5-5 reviews before 2026-12-15T13:40Z, in seconds (the rule is
 *  order-free within its window). Its median is 17 s and its slowest healthy review 114 s. */
const OBSERVED = [11, 12, 12, 12, 13, 13, 13, 13, 13, 14, 14, 14, 14, 15, 15, 15, 15, 16, 16, 16, 16, 16, 17, 17, 17, 18, 18,
  18, 18, 19, 20, 20, 21, 22, 24, 25, 26, 27, 29, 32, 36, 37, 54, 68, 73, 86, 88, 114, 15, 19];

/** The window rule alone, as reviewerDurationTail computed it before this task. */
function ruleBound(ms: readonly number[]): number {
  const center = median(ms);
  const noise = 1.4826 * median(ms.map((x) => Math.abs(x - center)));
  const logs = ms.map((x) => Math.log(x));
  const logCenter = median(logs);
  const logNoise = 1.4826 * median(logs.map((ln) => Math.abs(ln - logCenter)));
  return Math.max(center + 3 * noise, center * Math.exp(3 * logNoise));
}

test("W1-T16963 criterion 1: a bound fit to a heavy tail is never below the second-slowest healthy review in its window", () => {
  assert.equal(OBSERVED.length, 50);
  const rule = ruleBound(OBSERVED.map((s) => s * 1000));
  assert.ok(rule < 88_000, `the rule alone sits inside the healthy range (${Math.round(rule)} ms), so this window discriminates`);
  const bound = reviewerDurationTail(OBSERVED.map(call), MODEL);
  assert.equal(bound, 88_000, "the bound is the second-longest completion in the window (114 s, then 88 s)");
  // A healthy review as slow as all but one the window holds is not stopped.
  const armed = escalatedReviewerTailBound(bound, 0, CLOCK_BOUND_MS);
  assert.ok(armed !== undefined && armed >= 88_000, `armed at ${armed}`);
  // A run slower than that is still stopped: the bound stays below the clock bound.
  assert.ok(armed! < CLOCK_BOUND_MS);
});

test("W1-T16963 criterion 2: a window whose rule covers its completions, or with fewer than two, is unchanged, and a stop never raises the floor", () => {
  const skewed = [60, 90, 120, 150, 180, 240, 300, 600, 1200, 2400];
  const wide = Array.from({ length: 50 }, (_, i) => skewed[i % skewed.length]!);
  const wideRule = ruleBound(wide.map((s) => s * 1000));
  assert.ok(wideRule > 1_200_000, "the rule already exceeds the second-longest completion here");
  assert.equal(reviewerDurationTail(wide.map(call), MODEL), wideRule);
  // W1-T14038's two pinned windows (raw ms) keep their pinned values.
  const pinned = (ms: number[]) => ms.map((x) => ({ ...call(0), worker_duration_ms: x }));
  assert.equal(reviewerDurationTail(pinned([80, 90, 110, 120, 5000]), MODEL), ruleBound([80, 90, 110, 120, 5000]));
  assert.equal(reviewerDurationTail(pinned([100, 100, 100, 300]), MODEL), 100);
  // A stop at 900 s still trains the rule as before, but its observed time is no healthy review, so the floor stays 88 s.
  const rows = [...OBSERVED.slice(1).map(call), stop(900)];
  const counted = [...OBSERVED.slice(1), 900].map((s) => s * 1000);
  assert.ok(ruleBound(counted) < 88_000);
  assert.equal(reviewerDurationTail(rows, MODEL), 88_000);
  // One completion and three stops: no floor, so the rule alone decides (10 s), not the lone 500 s completion.
  assert.equal(reviewerDurationTail([call(500), stop(10), stop(10), stop(10)], MODEL), 10_000);
});
