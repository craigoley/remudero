import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { recordWorktreeBase } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T19491 criterion 1: script outputs the expected diff when main and base differ", (t) => {
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "example.txt"), "recorded base\n");
  repo.git("add", "example.txt");
  repo.git("commit", "-m", "create base");
  const worktree = repo.addWorktree(join(repo.dir, "worker"), "worker");
  recordWorktreeBase(worktree.dir, worktree.git("rev-parse", "HEAD"));

  writeFileSync(join(repo.dir, "example.txt"), "origin main\n");
  repo.git("commit", "-am", "advance main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("reset", "--hard", "HEAD^");

  writeFileSync(join(worktree.dir, "example.txt"), "worker commit\n");
  worktree.git("commit", "-am", "advance worker");
  writeFileSync(join(worktree.dir, "example.txt"), "uncommitted edit\n");
  const subdirectory = join(worktree.dir, "subdirectory");
  mkdirSync(subdirectory);

  const output = execFileSync(process.execPath, [join(REPO_ROOT, "scripts", "compare-base.mjs")], {
    cwd: subdirectory,
    encoding: "utf8",
  });
  assert.match(output, /^diff --git a\/example\.txt b\/example\.txt$/m);
  assert.match(output, /\n-origin main\n\+recorded base\n$/);
});
