import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DECISION_RELEVANT_LEDGER_STEPS, REVIEW_LANE_ABORTED_STEP, rotateLedger } from "#src/lib/ledger.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const reviewEndings = [REVIEW_LANE_ABORTED_STEP, "review.in_process_reclaimed"];
const priorSteps = ["review.pending_posted", "review.run_threw", "run.start"];
const noisyStep = "ci.polling";

function rotatedSteps(t: TestContext, steps: string[]): string[] {
  const path = join(ownedFixtureDir(t, "review-ending-rotation").dir, "ledger.ndjson");
  const ts = new Date().toISOString();
  const row = (step: string, index: number) => JSON.stringify({
    step, ts, run_id: `review-PR42-${index}`, task_id: "W1-T18989", pr_number: 42,
    head_sha: "a".repeat(40),
  });
  const content = [...steps.map(row), ...Array.from({ length: 30 }, (_, index) => row(noisyStep, index + 10))].join("\n") + "\n";
  writeFileSync(path, content);
  assert.equal(rotateLedger(path, { ceilingBytes: Buffer.byteLength(content) - 1, smoothingWindowMs: 0 }).rotated, true);
  return readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line).step);
}

test("W1-T18989 criterion 1: the lane-abort and in-process-reclaim steps are in the retained set", () => {
  for (const step of reviewEndings) assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), step);
});

test("W1-T18989 criterion 2: a rotation keeps both review ending rows live", (t) => {
  const live = rotatedSteps(t, [...reviewEndings, ...priorSteps]);
  for (const step of reviewEndings) assert.equal(live.filter(value => value === step).length, 1, step);
});

test("W1-T18989 criterion 3: every step the retained set held before is still retained through rotation", (t) => {
  const baseline = rotatedSteps(t, priorSteps);
  const withReviewEndings = rotatedSteps(t, [...priorSteps, ...reviewEndings]);
  assert.deepEqual(withReviewEndings.filter(step => !reviewEndings.includes(step)), baseline);
  for (const step of priorSteps) assert.ok(baseline.includes(step), step);
  assert.equal(baseline.includes(noisyStep), false);
});
