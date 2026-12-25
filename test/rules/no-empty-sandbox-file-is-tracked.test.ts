// @census-reads: src/lib/porcelain-status.ts test/rules/no-empty-sandbox-file-is-tracked.test.ts — the names and sizes of the tracked files.
// W1-T18829: a build that was saved during a restart (#9286) committed ten empty files that an agent's sandbox had made at
// the names it write-protects. W1-T18810 keeps new ones out of a harness commit; this keeps them out of the tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { sandboxPlaceholderPaths } from "#src/lib/porcelain-status.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T18829: no empty file from an agent's sandbox is tracked", () => {
  // The sandbox makes these files at the root and directly in .claude/, so only those two places are listed.
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ":(glob)*", ":(glob).claude/*"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0").filter(Boolean);
  // The listing must hold this repository's own files, or an empty answer would prove nothing.
  assert.ok(tracked.includes("package.json"));
  // Each tracked path goes in as an untracked one, so the rule that a harness commit uses judges it by name and size.
  assert.deepEqual([...sandboxPlaceholderPaths(REPO_ROOT, tracked.map((path) => `?? ${path}\0`).join(""))], []);
});
