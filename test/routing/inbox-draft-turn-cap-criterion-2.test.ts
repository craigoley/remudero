import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("test/routing/inbox-draft-turn-cap-criterion-2.test.ts — W1-T14785 criterion 2: pins the cap to the reported derivation", () => {
  const cleanDrafts = 1564;
  const p99Turns = 43;
  const rank = Math.ceil(cleanDrafts * 0.99);
  const draftsBelowP99 = 1546;
  const draftsAtOrBelowP99 = 1551;
  assert.ok(draftsBelowP99 < rank && rank <= draftsAtOrBelowP99);

  const { maxTurns } = loadMounts(mountsPath(REPO_ROOT)).synthesis.inbox_draft;
  assert.equal(maxTurns, Math.ceil(p99Turns * 1.25), `cap derived from ${cleanDrafts} clean drafts at p99=${p99Turns}`);
});
