import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { recordWorktreeBase, worktreeAdd } from "#src/lib/worker.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function compareBase(cwd: string) {
  return spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "compare-base.mjs")], {
    cwd,
    encoding: "utf8",
  });
}

test("W1-T19491 criterion 1: script outputs the expected diff when main and base differ", (t) => {
  const { dir } = ownedFixtureDir(t, "compare-base");
  const { clone } = originWithClone(join(dir, "clone"), {
    scope: t,
    seed: { "example.txt": "recorded base\n" },
  });
  const worktree = join(dir, "worker");
  worktreeAdd(clone.dir, worktree, "worker", "origin/main", { resolveSource: () => undefined });

  writeFileSync(join(clone.dir, "example.txt"), "origin main\n");
  clone.git("commit", "-am", "advance main");
  clone.git("push", "origin", "main");
  clone.git("fetch", "origin");
  clone.git("reset", "--hard", "HEAD^");

  writeFileSync(join(worktree, "example.txt"), "worker commit\n");
  clone.git("-C", worktree, "commit", "-am", "advance worker");
  writeFileSync(join(worktree, "example.txt"), "uncommitted edit\n");
  const subdirectory = join(worktree, "subdirectory");
  mkdirSync(subdirectory);

  const result = compareBase(subdirectory);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^diff --git a\/example\.txt b\/example\.txt$/m);
  assert.match(result.stdout, /\n-origin main\n\+recorded base\n$/);
});

test("compare-base rejects a recorded tree object as a base commit", (t) => {
  const repo = gitRepo({ scope: t });
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const worktree = repo.addWorktree(join(repo.dir, "worker"), "worker");
  recordWorktreeBase(worktree.dir, worktree.git("rev-parse", "HEAD^{tree}"));

  const result = compareBase(worktree.dir);
  assert.equal(result.status, 128, result.stderr);
  assert.equal(result.stdout, "");
});

test("compare-base reports an invalid recorded base and exits with status 1", (t) => {
  const repo = gitRepo({ scope: t });
  const worktree = repo.addWorktree(join(repo.dir, "worker"), "worker");
  const root = worktree.git("rev-parse", "--show-toplevel");
  recordWorktreeBase(root, "invalid-base");

  const result = compareBase(worktree.dir);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trimEnd(), `compare-base: no valid recorded base at ${root}.base`);
});
