// @source-text-subject: the comment lines of preventTracking in scripts/fleet-heartbeat.sh.
// @census-reads: scripts/fleet-heartbeat.sh
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T20189 extends the one comment that explains the exclusion. The count needs no git history, so it holds on every checkout.
test("W1-T20189 criterion 2: the heartbeat script's comment-line count is unchanged", () => {
  const source = readFileSync(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), "utf8");
  const body = /^const preventTracking = \(\) => \{\n(.*?)^\};/ms.exec(source)?.[1];
  assert.ok(body, "preventTracking is in the script");
  const comments = body.split("\n").filter((line) => /^\s*(?:#|\/\/|\/\*|\*)/.test(line));
  assert.equal(comments.length, 1, `one comment line explains the exclusion:\n${comments.join("\n")}`);
  assert.match(comments[0]!, /--get-all exits 1 .*explicit-refspec fetch overrides this exclusion/);
});
