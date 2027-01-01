import assert from "node:assert/strict";
import { test } from "node:test";

import { needsReproductionDoneFields, reproductionCheckRegressed } from "#src/cli/commands/fix.js";

test("W1-T20508: repeat.fix-done.needs-reproduction no longer recurs", () => {
  const reproducedBefore = new Set([0]);
  const reproducedAfterProgress = new Set([0]);
  assert.equal(reproductionCheckRegressed(reproducedBefore, reproducedAfterProgress), false,
    "a new candidate commit with unchanged proof results gets another reproduction turn");
  assert.equal(reproductionCheckRegressed(reproducedBefore, new Set()), true,
    "a candidate that loses a reproduced criterion still stops");
});

test("W1-T20508: the symptom is still recorded when its failure occurs", () => {
  assert.deepEqual(needsReproductionDoneFields("FIXED", "candidate-sha", "proof did not reproduce"), {
    fix_outcome: "NEEDS_REPRODUCTION",
    worker_fix_outcome: "FIXED",
    unpushed_head_sha: "candidate-sha",
    reason: "proof did not reproduce",
  });
});
