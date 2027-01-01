import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { measureCleanDraftTurns } from "#test/routing/inbox-draft-turn-cap-criterion-1.test.js";

test("W1-T20594 criterion 2: pins the cap to ledger-backed clean-draft receipts", () => {
  const { countsByTurns, population, rank, p99 } = measureCleanDraftTurns();
  const draftsBelowP99 = countsByTurns.slice(0, p99).reduce((sum, count) => sum + count, 0);
  const draftsAtOrBelowP99 = draftsBelowP99 + countsByTurns[p99]!;
  assert.ok(draftsBelowP99 < rank && rank <= draftsAtOrBelowP99,
    `rank ${rank} must fall within the ${p99}-turn bucket (${draftsBelowP99}, ${draftsAtOrBelowP99}]`);

  const { maxTurns } = loadMounts(mountsPath(REPO_ROOT)).synthesis.inbox_draft;
  assert.equal(maxTurns, Math.ceil(p99 * 1.25), `cap derived from ${population} clean drafts at p99=${p99}`);
});
