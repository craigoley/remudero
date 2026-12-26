import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewWithheldLadder, withheldEvaluatorsForInput } from "#src/lib/sweep.js";

const input = {
  prUrl: "https://github.com/acme/remudero/pull/42",
  headSha: "a".repeat(40),
  reviewInputDigest: "review-input",
};

function attempt(sequence: number, provider: "codex" | "claude", stoppedBy?: string) {
  const identity = { pr_url: input.prUrl, head_sha: input.headSha, review_input_digest: input.reviewInputDigest,
    run_id: `review-PR42-${sequence}` };
  return [
    { ...identity, step: "review.reviewer", provider, eligible_providers: ["codex", "claude"],
      ...(stoppedBy === undefined ? {} : { stopped_by: stoppedBy }) },
    { ...identity, step: "review.semantic_incomplete", provider,
      reason: "review envelope unavailable", reviewer_outcome: "error_incomplete_output" },
  ];
}

test("withheldEvaluatorsForInput names the stop bound of each withheld attempt", () => {
  const rows = [...attempt(1, "codex", "clock-bound"), ...attempt(2, "claude", "turn-cap"), ...attempt(3, "codex")];
  assert.deepEqual(withheldEvaluatorsForInput(input, rows).attempts.map(attempt => attempt.stoppedBy),
    ["clock-bound", "turn-cap", undefined]);
});

test("a clock-bound withheld attempt followed by a second re-runs on another provider", () => {
  const ladder = reviewWithheldLadder(input, [...attempt(1, "codex", "clock-bound"), ...attempt(2, "claude", "completed")]);
  assert.equal(ladder?.rung, 2);
  assert.deepEqual(ladder?.excludeProviders, ["codex", "claude"]);
  assert.match(ladder?.reason ?? "", /re-running it on a different evaluator/);
});

test("clock-bound withheld attempts never count toward eligible-set exhaustion", () => {
  const ladder = reviewWithheldLadder(input, [...attempt(1, "codex", "clock-bound"), ...attempt(2, "claude", "clock-bound")]);
  assert.equal(ladder?.rung, 2);
  assert.deepEqual(ladder?.excludeProviders, ["codex", "claude"]);
});

test("a semantic withheld attempt keeps the same ladder rung and reason", () => {
  const old = reviewWithheldLadder(input, [...attempt(1, "codex"), ...attempt(2, "claude")]);
  const labelled = reviewWithheldLadder(input, [...attempt(1, "codex", "completed"), ...attempt(2, "claude", "turn-cap")]);
  assert.equal(old?.rung, 4);
  assert.match(old?.reason ?? "", /no eligible evaluator is left to try/);
  assert.equal(labelled?.rung, old?.rung);
  assert.equal(labelled?.reason, old?.reason);
  assert.deepEqual(labelled?.excludeProviders, old?.excludeProviders);
});
