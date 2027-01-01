import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("test/routing/inbox-draft-turn-cap-criterion-1.test.ts — W1-T14785 criterion 1: derives the cap from clean draft turns", () => {
  // Counts by num_turns, starting at zero, for the 35 days ending 2026-12-31T21:16:19.335Z.
  // Each lint-clean inbox.drafted receipt takes the last preceding inbox.draft_synthesized
  // turn count for the same run_id, proposal_id and draft_input_key.
  const countsByTurns = [
    0, 500, 20, 68, 74, 58, 55, 46, 39, 37,
    24, 26, 23, 38, 43, 39, 31, 32, 40, 36,
    26, 30, 30, 25, 26, 19, 17, 25, 19, 15,
    10, 14, 8, 8, 10, 4, 6, 4, 4, 3,
    5, 6, 3, 5, 0, 3, 1, 1, 0, 0,
    3, 2, 0, 0, 2, 0, 0, 0, 0, 1,
  ];
  const population = countsByTurns.reduce((sum, count) => sum + count, 0);
  assert.equal(population, 1564);
  const rank = Math.ceil(population * 0.99);
  let cumulative = 0;
  const p99 = countsByTurns.findIndex((count) => {
    cumulative += count;
    return cumulative >= rank;
  });
  assert.equal(p99, 43);

  const { maxTurns } = loadMounts(mountsPath(REPO_ROOT)).synthesis.inbox_draft;
  assert.equal(maxTurns, p99 + Math.ceil(p99 * 0.25));
  assert.ok(maxTurns < 400);
});
