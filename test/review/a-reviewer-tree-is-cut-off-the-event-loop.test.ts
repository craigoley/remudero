import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { buildFreshTreeReviewRunner, type FreshTreeReviewSeams } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** A repository whose origin/main is its own HEAD, and seams that answer each git call a turn later. */
function daemon(t: Parameters<typeof ownedFixtureDir>[0], extra: Partial<FreshTreeReviewSeams> = {}) {
  const origin = gitRepo({ bare: true, scope: t });
  const repo = gitRepo({ scope: t });
  repo.addRemote("origin", origin.dir);
  repo.git("push", "-q", "origin", "HEAD:refs/heads/main");
  const sha = repo.git("rev-parse", "HEAD").trim();
  const worktreeRoot = ownedFixtureDir(t, "reviewer-trees").dir;
  const adds: string[] = [];
  const reviewed: string[] = [];
  let cutting = 0;
  let most = 0;
  const later = async (args: string[]): Promise<string> => {
    await nextTurn();
    return execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
  };
  const seams: FreshTreeReviewSeams = {
    git: later,
    addWorktree: async (dir, path, revision) => {
      most = Math.max(most, ++cutting);
      adds.push(path);
      await later(["-C", dir, "worktree", "add", "--detach", path, revision]);
      cutting--;
    },
    prepareWorktree: () => true,
    withWorktreeLease: (_tree, action) => action(),
    spawnReview: async (tree) => { reviewed.push(tree); return 0; },
    worktreeRoot,
    ...extra,
  };
  return { repo, sha, worktreeRoot, adds, reviewed, seams, most: () => most };
}

test("a review from a fresh tree is reviewed only once its awaited cut is done", async (t) => {
  const d = daemon(t);
  assert.equal(await buildFreshTreeReviewRunner(d.repo.dir, d.seams)("7", [], { originMainSha: d.sha }), 0);
  assert.deepEqual(d.reviewed, [join(d.worktreeRoot, `reviewer-${d.sha.slice(0, 12)}`)]);
  assert.ok(existsSync(join(d.reviewed[0]!, ".git")), "the review started in a tree that was fully cut");
});

test("two reviews that need one tree at the same time cut it once and share it", async (t) => {
  const d = daemon(t);
  // Two runners, as a stale-code review and a reviewer shadow each build their own.
  const failures: string[] = [];
  const codes = await Promise.all(["7", "8"].map((pr) =>
    buildFreshTreeReviewRunner(d.repo.dir, d.seams)(pr, [], { originMainSha: d.sha }, (why) => { failures.push(why); })));
  assert.deepEqual({ codes, failures, adds: d.adds.length, most: d.most() }, { codes: [0, 0], failures: [], adds: 1, most: 1 });
  assert.equal(d.reviewed[0], d.reviewed[1]);
});

test("a review waiting behind a cut that fails makes its own attempt", async (t) => {
  let first = true;
  const d = daemon(t);
  const add = d.seams.addWorktree;
  d.seams.addWorktree = async (dir, path, revision) => {
    if (first) { first = false; await nextTurn(); throw new Error("disk full"); }
    return add(dir, path, revision);
  };
  const codes = await Promise.all(["7", "8"].map((pr) =>
    buildFreshTreeReviewRunner(d.repo.dir, d.seams)(pr, [], { originMainSha: d.sha })));
  assert.deepEqual(codes, [undefined, 0]);
});
