import assert from "node:assert/strict";
import { test } from "node:test";
import { rebuildCreditOutcome } from "#src/lib/rebuild-credit.js";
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

test("W1-T18624 criterion 7: missing --pr or --by returns code 2 and writes nothing when flag values are omitted", () => {
  const original = "W1-T123";
  const pr = "https://github.com/octo/widget/pull/42";
  const deps = {
    get ledgerPath(): string { return assert.fail("invalid arguments must not open the ledger"); },
    repository: () => assert.fail("invalid arguments must not resolve the repository"),
    github: () => assert.fail("invalid arguments must not construct a GitHub gateway"),
    appendLedger: () => assert.fail("invalid arguments must not append to the ledger"),
  };

  for (const args of [[original], [original, "--pr", pr, "--by"], [original, "--by", "operator:casey", "--pr"]]) {
    const outcome = rebuildCreditOutcome(args, deps);
    assert.equal(outcome.code, 2, outcome.error);
    assert.equal(outcome.out, "");
    assert.match(outcome.error, /Usage: rmd rebuild-credit <original-id> --pr <url> --by <actor>/);
  }
});
