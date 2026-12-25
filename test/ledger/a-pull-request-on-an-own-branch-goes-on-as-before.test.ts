import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { home, listing, review, row, VIEW_DEPS } from "#test/helpers/pull-request-pick-up.js";
import { buildOpenPrViews } from "#test/helpers/run-task-test.js";

async function goesOnAsBefore(t: TestContext, author: { login: string; type: string; ref: string }) {
  const { config, ledgerPath, left } = home(t);
  const pr = row(author);
  const { fetch } = listing([pr]);
  assert.deepEqual(buildOpenPrViews("acme", "core", ledgerPath, { ...VIEW_DEPS, fetch }).map((view) => view.prNumber), [42]);
  const { code, reached } = await review(config, pr);
  assert.equal(code, "checkout");
  assert.ok(reached.includes("checkout"));
  assert.deepEqual(left(), []);
}

test("the owner's pull request on the repository's own branch is listed and reviewed as before", (t) =>
  goesOnAsBefore(t, { login: "acme", type: "User", ref: "claude/topic" }));
test("dependabot's pull request on the repository's own branch is listed and reviewed as before", (t) =>
  goesOnAsBefore(t, { login: "dependabot[bot]", type: "Bot", ref: "dependabot/npm_and_yarn/example-1.0.1" }));
test("the fleet app's pull request on the repository's own branch is listed and reviewed as before", (t) =>
  goesOnAsBefore(t, { login: "remudero-fleet[bot]", type: "Bot", ref: "run-W1-T900001-1798000000000" }));
test("claude's pull request on the repository's own branch is listed and reviewed as before", (t) =>
  goesOnAsBefore(t, { login: "claude[bot]", type: "Bot", ref: "claude/fix-topic" }));
