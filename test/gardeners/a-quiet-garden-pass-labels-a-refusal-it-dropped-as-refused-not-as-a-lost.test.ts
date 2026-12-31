import assert from "node:assert/strict";
import { test } from "node:test";

import { gardenQuietReason } from "#src/lib/gardener.js";

test("W1-T20421 criterion 1: a pass that dropped a refused draft action with no skipped refusal reads refused", () => {
  const skippedRefusals: string[] = [];
  const draftDrops = ["refused-draft-action"];
  assert.equal(gardenQuietReason(2, [...skippedRefusals, ...draftDrops]), "refused");
});

test("W1-T20421 criterion 2: a pass with no candidates still reads nothing_to_do", () => {
  assert.equal(gardenQuietReason(0, []), "nothing_to_do");
});

test("W1-T20421 criterion 3: a pass that lost its draw with nothing refused still reads lost_draw", () => {
  assert.equal(gardenQuietReason(1, []), "lost_draw");
});

test("W1-T20421 criterion 4: a pass whose only drops are skipped refusals still reads refused", () => {
  const skippedRefusals = ["refused-action-from-skipped-class"];
  assert.equal(gardenQuietReason(1, skippedRefusals), "refused");
});
