// @source-text-subject: the comment lines of preventTracking in scripts/fleet-heartbeat.sh.
// @census-reads: scripts/fleet-heartbeat.sh
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T20302 criterion 1: the heartbeat comment change has distinct evidence from the count guard", () => {
  const comment = "  // --get-all exits 1 when no fetch refspec is configured; the gardener's explicit-refspec fetch overrides this exclusion, so keeping it is safe.";
  // Compare with PR #25716's parent: current main already includes that PR's wording.
  const before = execFileSync("git", ["show", "f2d0bffa5c679db7262929f025145c4a7e6692f0^:scripts/fleet-heartbeat.sh"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const beforeBody = /^const preventTracking = \(\) => \{\n(.*?)^\};/ms.exec(before)?.[1];
  assert.ok(beforeBody, "preventTracking exists before PR #25716");
  assert.ok(beforeBody.split("\n").includes("  // --get-all exits 1 when no fetch refspec is configured."),
    "the historical control contains the original comment");
  assert.ok(!before.includes(comment), "the added wording is absent before PR #25716");
  const source = readFileSync(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), "utf8");
  const body = /^const preventTracking = \(\) => \{\n(.*?)^\};/ms.exec(source)?.[1];
  assert.ok(body, "preventTracking is in the script");
  assert.ok(body.split("\n").includes(comment),
    "preventTracking retains the exact comment added by PR #25716");
});

// Regression guard: the one-comment count holds on main too; it is not evidence of PR #25716's change.
test("W1-T20302 criterion 2: the heartbeat script's comment-line count is unchanged", () => {
  const source = readFileSync(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), "utf8");
  const body = /^const preventTracking = \(\) => \{\n(.*?)^\};/ms.exec(source)?.[1];
  assert.ok(body, "preventTracking is in the script");
  const comments = body.split("\n").filter((line) => /^\s*(?:#|\/\/|\/\*|\*)/.test(line));
  assert.equal(comments.length, 1, `one comment line explains the exclusion:\n${comments.join("\n")}`);
  assert.match(comments[0]!, /--get-all exits 1 .*explicit-refspec fetch overrides this exclusion/);
});
