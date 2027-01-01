import assert from "node:assert/strict";
import { test } from "node:test";

import { needsReproductionDoneFields, reproductionCheckRegressed, reproductionFollowupAllowed } from "#src/cli/commands/fix.js";

test("W1-T20508: repeat.fix-done.needs-reproduction no longer recurs", () => {
  const reproducedBefore = new Set([0]);
  const reproducedAfterProgress = new Set([0]);
  assert.equal(reproductionCheckRegressed(reproducedBefore, reproducedAfterProgress), false,
    "a new candidate commit with unchanged proof results gets another reproduction turn");
  assert.equal(reproductionCheckRegressed(reproducedBefore, new Set()), true,
    "a candidate that loses a reproduced criterion still stops");
  assert.equal(reproductionFollowupAllowed(undefined, reproducedBefore, 0), true,
    "the first candidate gets its reproduction check");
  assert.equal(reproductionFollowupAllowed(reproducedBefore, reproducedAfterProgress, 1), false,
    "an unchanged result cannot produce another follow-up candidate");
  assert.equal(reproductionFollowupAllowed(reproducedBefore, new Set([0, 1]), 0), true,
    "newly reproduced criteria count as progress");
  assert.equal(reproductionFollowupAllowed(reproducedBefore, new Set(), 0), false,
    "a result that loses reproduced criteria still stops");
});

test("W1-T20508: the symptom is still recorded when its failure occurs", () => {
  assert.deepEqual(needsReproductionDoneFields("FIXED", "candidate-sha", "proof did not reproduce"), {
    fix_outcome: "NEEDS_REPRODUCTION",
    worker_fix_outcome: "FIXED",
    unpushed_head_sha: "candidate-sha",
    reason: "proof did not reproduce",
  });
});
