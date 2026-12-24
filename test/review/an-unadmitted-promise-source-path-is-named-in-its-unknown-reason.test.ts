import assert from "node:assert/strict";
import { test } from "node:test";
import { observePromisedFollowUps } from "#src/lib/review.js";

const refused = "docs/not-admitted/tasks.yaml";
const args = { diff: "", headSha: "a".repeat(40), headCheckoutDir: "/never-read", task: { id: "W1-T15132", sourcePath: refused }, runGit: async () => { throw new Error("must not be read"); } };

test("an unadmitted promise source path is named in its unknown reason", async () => {
  const observed = await observePromisedFollowUps(args);
  assert.equal(observed.state, "unknown");
  if (observed.state !== "unknown") return;
  assert.ok(observed.reason.includes(`promise task source path is unavailable: ${refused}`), observed.reason);
});

test("an unadmitted promise source path still observes unknown with no promises", async () => {
  const observed = await observePromisedFollowUps(args);
  assert.equal(observed.state, "unknown");
  assert.equal("promised" in observed, false);
  assert.equal("planRecords" in observed, false);
});
