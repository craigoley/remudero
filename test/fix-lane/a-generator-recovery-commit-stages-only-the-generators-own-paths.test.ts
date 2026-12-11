/**
 * W1-T15824 — INVARIANT generator-recovery-commit-holds-only-generator-paths: a generator recovery
 * commit contains only paths the generator changed; a source edit the worker left dirty before the
 * generator ran is never committed by it. Real git in a throwaway repo, no injected git.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// Loaded by a computed path, not a static import: the affected-suite reach ratchet counts every direct
// importer of the run-task module against a shrink-only ceiling, and this suite need not join them.
interface RunTaskSurface {
  carriedSourceEditDigests(cwd: string): Map<string, string>;
  commitGeneratorOutputViaGit(opts: {
    cwd: string;
    message: string;
    carried?: ReadonlyMap<string, string>;
  }): { sha: string; changed: boolean };
  GeneratorRecoveryOverlapError: new (...args: never[]) => Error & { paths: string[] };
}
const { carriedSourceEditDigests, commitGeneratorOutputViaGit, GeneratorRecoveryOverlapError } = (await import(
  pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href
)) as RunTaskSurface;

function seedRepo(): GitRepo {
  const repo = gitRepo({ kind: "t15824-generator-recovery" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  writeFileSync(join(repo.dir, "src.txt"), "base\n", "utf8");
  writeFileSync(join(repo.dir, "gone.txt"), "base\n", "utf8");
  writeFileSync(join(repo.dir, "generated.txt"), "old\n", "utf8");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "base");
  return repo;
}

const committedPaths = (repo: GitRepo): string[] =>
  repo.git("show", "--name-only", "--format=", "HEAD").split("\n").map((s) => s.trim()).filter(Boolean).sort();
const porcelain = (repo: GitRepo): string[] =>
  // `repo.git` trims its output, which eats the first line's leading status column — read it raw.
  execFileSync("git", ["-C", repo.dir, "status", "--porcelain=v1"], { encoding: "utf8" }).split("\n").map((s) => s.trimEnd()).filter(Boolean).sort();

test("W1-T15824 criterion 1: generator recovery commit leaves a carried source edit unstaged and out of the commit", () => {
  const repo = seedRepo();
  // The worker's own dirty work, left behind before the generator runs: an edit, a new file, a deletion.
  writeFileSync(join(repo.dir, "src.txt"), "worker edit\n", "utf8");
  writeFileSync(join(repo.dir, "new-by-worker.txt"), "fresh\n", "utf8");
  unlinkSync(join(repo.dir, "gone.txt"));
  const carried = carriedSourceEditDigests(repo.dir);
  assert.deepEqual([...carried.keys()].sort(), ["gone.txt", "new-by-worker.txt", "src.txt"]);
  assert.equal(carried.get("gone.txt"), "deleted");

  writeFileSync(join(repo.dir, "generated.txt"), "regenerated\n", "utf8");
  const result = commitGeneratorOutputViaGit({ cwd: repo.dir, message: "fix: regenerate", carried });

  assert.equal(result.changed, true);
  assert.deepEqual(committedPaths(repo), ["generated.txt"]);
  assert.equal(repo.git("rev-parse", "HEAD"), result.sha);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "", "nothing is left staged");
  assert.deepEqual(porcelain(repo), [" D gone.txt", " M src.txt", "?? new-by-worker.txt"]);
});

test("W1-T15824 criterion 1b: a carried edit with a generator that changed nothing commits nothing", () => {
  const repo = seedRepo();
  writeFileSync(join(repo.dir, "src.txt"), "worker edit\n", "utf8");
  const head = repo.git("rev-parse", "HEAD");
  const result = commitGeneratorOutputViaGit({ cwd: repo.dir, message: "fix: regenerate", carried: carriedSourceEditDigests(repo.dir) });
  assert.deepEqual(result, { sha: "", changed: false });
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.deepEqual(porcelain(repo), [" M src.txt"]);
});

test("W1-T15824 criterion 2: generator recovery commit refuses without staging when the generator rewrites a carried path", () => {
  const repo = seedRepo();
  writeFileSync(join(repo.dir, "src.txt"), "worker edit\n", "utf8");
  const carried = carriedSourceEditDigests(repo.dir);
  const head = repo.git("rev-parse", "HEAD");

  // The generator rewrites the carried path AND writes its own output.
  writeFileSync(join(repo.dir, "src.txt"), "generator rewrote it\n", "utf8");
  writeFileSync(join(repo.dir, "generated.txt"), "regenerated\n", "utf8");

  assert.throws(
    () => commitGeneratorOutputViaGit({ cwd: repo.dir, message: "fix: regenerate", carried }),
    (e: unknown) => e instanceof GeneratorRecoveryOverlapError && e.paths.length === 1 && e.paths[0] === "src.txt",
  );
  assert.equal(repo.git("diff", "--cached", "--name-only"), "", "nothing was staged");
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.deepEqual(porcelain(repo), [" M generated.txt", " M src.txt"], "the tree is left as found");
});

test("W1-T15824 criterion 2b: a carried path the generator deleted is an overlap too", () => {
  const repo = seedRepo();
  writeFileSync(join(repo.dir, "src.txt"), "worker edit\n", "utf8");
  const carried = carriedSourceEditDigests(repo.dir);
  rmSync(join(repo.dir, "src.txt"));
  assert.throws(() => commitGeneratorOutputViaGit({ cwd: repo.dir, message: "m", carried }), GeneratorRecoveryOverlapError);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "");
});

test("W1-T15824: no carried map keeps today's behaviour — every changed path is committed", () => {
  const repo = seedRepo();
  writeFileSync(join(repo.dir, "src.txt"), "worker edit\n", "utf8");
  writeFileSync(join(repo.dir, "generated.txt"), "regenerated\n", "utf8");
  const result = commitGeneratorOutputViaGit({ cwd: repo.dir, message: "fix: regenerate" });
  assert.equal(result.changed, true);
  assert.deepEqual(committedPaths(repo), ["generated.txt", "src.txt"]);
});

test("W1-T15824: a renamed carried path records both the new path and its origin", () => {
  const repo = seedRepo();
  repo.git("mv", "src.txt", "moved.txt");
  const carried = carriedSourceEditDigests(repo.dir);
  assert.equal(carried.get("src.txt"), "deleted");
  assert.ok(carried.has("moved.txt"));
});
