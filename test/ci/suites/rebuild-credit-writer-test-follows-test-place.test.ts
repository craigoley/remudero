import assert from "node:assert/strict";
import { test } from "node:test";
import { testPlaceOutcome } from "#src/lib/test-placement.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("the rebuild-credit writer test stays in the folder computed from its imports", () => {
  const outcome = testPlaceOutcome(
    ["test/deploy/rebuild-credit-writer-credits-an-original-task-id-only-from-a-merged-pr.test.ts"],
    REPO_ROOT,
    () => "working-tree",
  );

  assert.equal(outcome.code, 0, outcome.error);
  assert.match(outcome.out, /^test\/deploy\/rebuild-credit-writer-credits-an-original-task-id-only-from-a-merged-pr\.test\.ts -> test\/deploy\//);
});
