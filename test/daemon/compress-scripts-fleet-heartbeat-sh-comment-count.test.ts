// @source-text-subject: comment-line count in scripts/fleet-heartbeat.sh.
// @census-reads: scripts/fleet-heartbeat.sh
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T20189 criterion 2: the heartbeat script's comment-line count is unchanged", () => {
  const source = "scripts/fleet-heartbeat.sh";
  const base = execFileSync("git", ["merge-base", "origin/main", "HEAD"], {
    cwd: REPO_ROOT, encoding: "utf8",
  }).trim();
  const before = execFileSync("git", ["show", `${base}:${source}`], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  const after = readFileSync(join(REPO_ROOT, source), "utf8");
  const commentLines = (text: string) => text.split("\n").filter((line) => /^[\t ]*(?:#(?!!)|\/\/|\/\*|\*)/.test(line)).length;
  assert.equal(commentLines(after), commentLines(before),
    "shell and embedded JavaScript comment lines stay unchanged");
  execFileSync("bash", ["--noprofile", "--norc", "-n"], {
    input: after, encoding: "utf8", env: { PATH: process.env.PATH },
  });
});
