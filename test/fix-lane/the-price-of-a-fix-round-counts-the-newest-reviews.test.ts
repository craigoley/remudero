/**
 * W1-T20062 — THE PRICE OF A FIX ROUND COUNTS THE NEWEST REVIEWS.
 *
 * A review's median time is added to a fix round and to a build, whose own medians cover the newest rows the live log
 * keeps of a step. For reviews the log keeps that many of EACH reviewer model since #21768, for the reviewer's time limit.
 * MEASURED on core's log 2026-12-30: 436 of 637 kept reviews came from models last used on 12-27 to 12-29. They put the
 * median at 162 s, while the one model that reviewed in the last day has a median of 60 s.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixRoundEconomics, laneCosts } from "#src/lib/fix-round-economics.js";
import { MAX_RETAINED_LINES_PER_STEP } from "#src/lib/ledger.js";

type Row = Record<string, unknown>;
const reviews = (model: string, count: number, ms: number | undefined): Row[] => Array.from({ length: count }, (_, index) =>
  ({ step: "review.reviewer", run_id: `${model}-${index}`, routed_model: model, ...(ms === undefined ? {} : { worker_duration_ms: ms }) }));
const IDLE = reviews("idle", MAX_RETAINED_LINES_PER_STEP, 2_000);
const CURRENT = reviews("current", MAX_RETAINED_LINES_PER_STEP, 20);

/** One fix round of 100 ms on pull request `number`, which then ended as `state`. */
const round = (number: number, state: "merged" | "closed"): Row[] => [
  { step: "fix.dispatch", pr_number: number, round_id: `r${number}`, ci_failures: [{ check: "test" }] },
  { step: "fix.done", pr_number: number, round_id: `r${number}`, worker_duration_ms: 100 },
  { step: "pr.terminal", pr_number: number, state },
];
/** One pull request that merged after its round, three that closed, and one build of 1,000 ms that merged. */
const LANE: Row[] = [
  ...round(1, "merged"), ...round(2, "closed"), ...round(3, "closed"), ...round(4, "closed"),
  { step: "run.start", run_id: "b", task_id: "W1-T1" },
  { step: "verdict", run_id: "b", task_id: "W1-T1", worker_duration_ms: 1_000 },
  { step: "verdict.merged", task_id: "W1-T1" },
];

test("W1-T20062: the review time in the price counts the newest reviews, not those of each model", () => {
  assert.equal(laneCosts([...IDLE, ...CURRENT]).reviewMs, 20);
  const half = MAX_RETAINED_LINES_PER_STEP / 2;
  assert.equal(laneCosts([...IDLE, ...CURRENT.slice(0, half + 1)]).reviewMs, 20, "idle reviews count while they are among the newest");
  assert.equal(laneCosts([...IDLE, ...CURRENT.slice(0, half - 1)]).reviewMs, 2_000);
  assert.equal(laneCosts([...CURRENT, ...reviews("current", half, undefined)]).reviewMs, 20, "a review without a time is no time of 0");
});

test("W1-T20062: old reviews of an idle model no longer turn a fix round into a rebuild", () => {
  const next = { completedRounds: 1, stallDepth: 0 };
  assert.equal(fixRoundEconomics([...LANE, ...IDLE], next)?.decision, "restructure", "control: at the idle model's time a rebuild is cheaper");
  const priced = fixRoundEconomics([...LANE, ...IDLE, ...CURRENT], next);
  assert.equal(priced?.decision, "continue");
  assert.deepEqual(priced, fixRoundEconomics([...LANE, ...CURRENT], next));
});
