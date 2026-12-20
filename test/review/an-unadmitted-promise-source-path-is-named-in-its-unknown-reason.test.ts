import assert from "node:assert/strict";
import { test } from "node:test";
import { observePromisedFollowUps } from "#src/lib/review.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const sourcePath = "plan/custom-tasks.yaml";

test("an unadmitted promise source path is named in its unknown reason", async () => {
  const observation = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), headCheckoutDir: REPO_ROOT,
    task: { id: "W1-T15132", sourcePath },
  });
  assert.equal(observation.state, "unknown");
  if (observation.state !== "unknown") assert.fail("expected a refused source");
  assert.equal(observation.reason,
    `promise source unavailable: Error: promise task source path is unavailable: ${sourcePath}`);
});

test("an unadmitted promise source path still observes unknown with no promises", async () => {
  const observation = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), headCheckoutDir: REPO_ROOT,
    task: { id: "W1-T15132", sourcePath },
  });
  assert.equal(observation.state, "unknown");
  assert.equal(Object.hasOwn(observation, "promised"), false);
  assert.equal(Object.hasOwn(observation, "planRecords"), false);
});
