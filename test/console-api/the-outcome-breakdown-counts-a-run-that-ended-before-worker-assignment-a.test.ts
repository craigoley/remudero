// W1-T16741: the outcome breakdown counts a run that ended before worker assignment apart from success and failure.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAnalyticsBreakdowns } from "#src/lib/analytics-breakdowns.js";

type Row = Record<string, unknown>;

function outcome(lines: Row[]) {
  const dimension = buildAnalyticsBreakdowns(lines).dimensions.find((item) => item.key === "outcome")!;
  return {
    denominator: dimension.denominator,
    buckets: dimension.buckets.map(({ key, count, denominator }) => ({ key, count, denominator })),
  };
}

const start = (runId: string): Row => ({ step: "run.start", run_id: runId, type: "implement" });
const verdict = (runId: string, fields: Row = {}): Row => ({ step: "verdict", run_id: runId, ...fields });

test("W1-T16741 criterion 1: a verdict that ended before worker assignment counts apart from failure", () => {
  const result = outcome([
    start("r1"),
    verdict("r1", { verdict: "blocked_transient", worker_assigned: false }),
    verdict("orphan", { verdict: "failed", worker_assigned: false }),
    { step: "verdict", verdict: "failed", worker_assigned: false },
  ]);
  const ended = result.buckets.find((bucket) => bucket.key === "ended-before-worker");
  assert.equal(ended?.count, 3);
  assert.equal(result.buckets.find((bucket) => bucket.key === "failure"), undefined);
  assert.equal(result.buckets.find((bucket) => bucket.key === "unknown"), undefined);
});

test("W1-T16741 criterion 2: the outcome denominator leaves out a run that ended before worker assignment", () => {
  const result = outcome([
    start("a"), verdict("a", { verdict: "merged", success: true }),
    start("b"), verdict("b", { verdict: "failed", worker_assigned: true }),
    start("c"), verdict("c", { verdict: "blocked_transient", worker_assigned: false }),
    start("d"), verdict("d", { verdict: "handed_off", worker_assigned: false }),
  ]);
  assert.equal(result.denominator, 2);
  assert.deepEqual(result.buckets.filter((bucket) => bucket.key !== "ended-before-worker"), [
    { key: "success", count: 1, denominator: 2 },
    { key: "failure", count: 1, denominator: 2 },
  ]);
  assert.equal(result.buckets.find((bucket) => bucket.key === "ended-before-worker")?.count, 2);
});

test("W1-T16741 criterion 3: a run that assigned a worker keeps its success or failure outcome", () => {
  const result = outcome([
    start("a"), verdict("a", { verdict: "merged", success: true, worker_assigned: true }),
    start("b"), verdict("b", { verdict: "failed" }),
    start("c"), verdict("c", { verdict: "blocked_transient", selection_assignment_id: "asg-1" }),
    start("d"),
    start("e"), verdict("e", {}),
  ]);
  assert.equal(result.denominator, 5);
  assert.deepEqual(result.buckets, [
    { key: "success", count: 1, denominator: 5 },
    { key: "failure", count: 2, denominator: 5 },
    { key: "missing-terminal-receipt", count: 1, denominator: 5 },
    { key: "unknown", count: 1, denominator: 5 },
  ]);
});
