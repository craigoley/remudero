import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { measureCleanDraftTurns } from "#test/helpers/inbox-draft-turns.js";

test("W1-T20594 criterion 1: derives the clean-draft population and p99 from ledger-backed receipts", () => {
  const { p99 } = measureCleanDraftTurns();
  const { maxTurns } = loadMounts(mountsPath(REPO_ROOT)).synthesis.inbox_draft;
  assert.equal(maxTurns, p99 + Math.ceil(p99 * 0.25));
  assert.ok(maxTurns < 400);
});
