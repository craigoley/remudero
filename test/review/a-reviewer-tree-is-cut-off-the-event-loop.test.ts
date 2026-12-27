import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { buildSweepEffects, type SweepCommandHost } from "#src/cli/commands/sweep.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { buildFreshTreeReviewRunner, sweepCommandHost, type FreshTreeReviewSeams } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** The seams the sweep itself hands its fresh-tree runner, taken where the sweep builds that runner. */
function sweepSeams(root: string): FreshTreeReviewSeams {
  let handed: FreshTreeReviewSeams | undefined;
  const host = {
    ...sweepCommandHost({ freshTreeGit: (args) => hostWorktreeGitAsync(args[1]!, args.slice(2)) }),
    buildFreshTreeReviewRunner: (_dir: string, seams: FreshTreeReviewSeams) => { handed = seams; return async () => 0; },
  } as unknown as SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>;
  buildSweepEffects(host, { owner: "o", repo: "r", localRepoName: "not-r", config: { root } as never, ledgerPath: join(root, "ledger.ndjson"),
    runId: "reviewer-tree-fixture", plan: { tasks: [], byId: new Map() } as never, log: () => {}, reviewRunner: async () => 0 });
  assert.ok(handed, "the sweep builds a fresh-tree runner");
  return handed;
}

/** A repository whose origin/main is its own HEAD, reviewed through the sweep's own git and worktree seams. */
function daemon(t: Parameters<typeof ownedFixtureDir>[0]) {
  const origin = gitRepo({ bare: true, scope: t });
  const repo = gitRepo({ scope: t });
  repo.addRemote("origin", origin.dir);
  repo.git("push", "-q", "origin", "HEAD:refs/heads/main");
  const sha = repo.git("rev-parse", "HEAD").trim();
  const worktreeRoot = ownedFixtureDir(t, "reviewer-trees").dir;
  const production = sweepSeams(ownedFixtureDir(t, "reviewer-state").dir);
  const adds: string[] = [];
  const reviewed: string[] = [];
  let cutting = 0;
  let most = 0;
  const seams: FreshTreeReviewSeams = {
    ...production,
    addWorktree: async (dir, path, revision) => {
      most = Math.max(most, ++cutting);
      adds.push(path);
      const added = production.addWorktree(dir, path, revision);
      assert.equal(existsSync(join(path, ".git")), false, "the loop has its turn back before git has cut the tree");
      await added;
      cutting--;
    },
    prepareWorktree: () => true,
    withWorktreeLease: (_tree, action) => action(),
    spawnReview: async (tree) => { reviewed.push(tree); return 0; },
    worktreeRoot,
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
  const d = daemon(t);
  const review = (pr: string) => buildFreshTreeReviewRunner(d.repo.dir, d.seams)(pr, [], { originMainSha: d.sha });
  const add = d.seams.addWorktree;
  // The second review starts inside the first one's cut, so which of them fails never depends on whose git answers first.
  const second: { code?: Promise<number | undefined> } = {};
  d.seams.addWorktree = async (dir, path, revision) => {
    if (second.code !== undefined) return add(dir, path, revision);
    second.code = review("8");
    await delay(200); // long enough for the second review to reach the cut it must wait for
    throw new Error("disk full");
  };
  const firstCode = await review("7");
  assert.deepEqual({ firstCode, secondCode: await second.code }, { firstCode: undefined, secondCode: 0 });
  assert.equal(d.reviewed.length, 1);
});
