// W1-T18706 (2026-12-24): v0-word-archipelago #227 passed its review and was refused at every arm, because the later
// #232 had merged #227's branch and had no passing review: the guard of W1-T15506 read #227's own commits as #232's.
// The base of a stack merges on its own review; a head that carries another PR's commits is refused as before.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runStepsAsync } from "#src/lib/git-push.js";
import { planSafetyGitAsync, type PlanSafetyGit } from "#src/lib/plan-pr-merge-safety.js";
import { sharedCommitsGuardSteps, sharedUnpassedCommitsSteps, type OpenHead } from "#src/lib/shared-commits-guard.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const url = (n: number) => `https://github.com/acme/game/pull/${n}`;

function branches() {
  const repo = gitRepo({ kind: "w1-t18706" });
  const from = (branch: string, start: string) => { repo.git("checkout", "--quiet", "-b", branch, start); };
  const commit = (msg: string) => { repo.git("commit", "--quiet", "--allow-empty", "-m", msg); return repo.git("rev-parse", "HEAD"); };
  const merge = (branch: string) => { repo.git("merge", "--quiet", "--no-ff", "-m", `merge ${branch}`, branch); return repo.git("rev-parse", "HEAD"); };
  const git = planSafetyGitAsync(repo.dir);
  const check = (prNumber: number, headSha: string, others: OpenHead[], read: PlanSafetyGit = git) =>
    runStepsAsync(sharedUnpassedCommitsSteps({ prNumber, headSha }, others, read, "main", () => false));
  return { repo, git, from, commit, merge, check };
}

test("W1-T18706 criterion 1: a passed base PR is clear although a later open PR carries all of its commits unpassed", async () => {
  const b = branches();
  b.from("base", "main");
  b.commit("base 1");
  const base = b.commit("base 2");
  b.from("on-top", "base");
  const onTop = b.commit("on top");
  assert.deepEqual(await b.check(1, base, [{ prNumber: 2, headSha: onTop }]), { state: "clear", parents: [] });
  // Through the guard an arm calls: no refusal row, and no review is asked for the PR on top.
  const rows: unknown[] = [];
  const guard = await runStepsAsync(sharedCommitsGuardSteps(url(1), {
    openHeads: [{ prNumber: 1, headSha: base, reviewPassed: true }, { prNumber: 2, headSha: onTop }],
    rest: () => { throw new Error("no GitHub read is needed"); },
    git: (args) => args[0] === "fetch" ? { status: 0, stdout: "", stderr: "" } : b.git(args.map((arg) => arg === "refs/remotes/origin/main" ? "main" : arg)),
    record: (row) => { rows.push(row); },
  }));
  assert.equal(guard.state, "clear");
  assert.deepEqual(rows, []);
});

test("W1-T18706 criterion 2: a base PR that got new commits after a later PR merged its branch in is clear", async () => {
  const b = branches();
  b.from("base", "main");
  b.commit("base 1");
  b.from("later", "main");
  b.commit("later 1");
  const later = b.merge("base");
  b.repo.git("checkout", "--quiet", "base");
  const base = b.commit("base 2, after the merge");
  assert.deepEqual(await b.check(1, base, [{ prNumber: 2, headSha: later }]), { state: "clear", parents: [] });
});

test("W1-T18706 criterion 3: the head that carries another PR's unpassed commits is still refused, whichever PR opened first", async () => {
  const b = branches();
  b.from("base", "main");
  const base = b.commit("base 1");
  b.from("on-top", "base");
  const onTop = b.commit("on top");
  b.from("merged-in", "main");
  b.commit("merged-in 1");
  const mergedIn = b.merge("base");
  for (const head of [onTop, mergedIn]) {
    const later = await b.check(2, head, [{ prNumber: 1, headSha: base }]);
    assert.equal(later.state, "blocked");
    assert.deepEqual(later.parents, [{ prNumber: 1, headSha: base, sharedCommits: [base] }]);
    // The carrying PR opened first: its lower number proves nothing about whose the commits are.
    const earlier = await b.check(1, head, [{ prNumber: 2, headSha: base }]);
    assert.equal(earlier.state, "blocked");
    assert.deepEqual(earlier.parents.map((parent) => parent.sharedCommits), [[base]]);
  }
  // Two branches cut from one unmerged commit: git shows no owner, so neither is let through.
  b.from("sibling", "base");
  const sibling = b.commit("sibling");
  assert.equal((await b.check(1, onTop, [{ prNumber: 2, headSha: sibling }])).state, "blocked");
  // One head under two PRs has no base.
  assert.equal((await b.check(1, onTop, [{ prNumber: 2, headSha: onTop }])).state, "blocked");
});

test("W1-T18706 criterion 4: a first-parent read that fails refuses and names the pull request it could not read", async () => {
  const b = branches();
  b.from("base", "main");
  b.commit("base 1");
  b.from("later", "main");
  b.commit("later 1");
  const later = b.merge("base");
  b.repo.git("checkout", "--quiet", "base");
  const base = b.commit("base 2");
  const failing: PlanSafetyGit = (args) => args.includes("--first-parent") && args.includes(later)
    ? { status: 128, stdout: "", stderr: "bad object" } : b.git(args);
  const check = await b.check(1, base, [{ prNumber: 2, headSha: later }], failing);
  assert.equal(check.state, "unreadable");
  assert.match(String(check.detail), /^shared commits: could not list the first-parent commits of #2 .*bad object/);
  assert.deepEqual(check.parents.map((parent) => parent.prNumber), [2]);
});
