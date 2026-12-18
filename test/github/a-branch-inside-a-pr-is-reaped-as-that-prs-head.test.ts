import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DECLARED_BRANCH_GUARDS } from "#src/lib/branch-reaper.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
// The shared run-task seam: the reach ratchet admits no new direct importer of src/run-task.ts.
import { reapBranchesCommand, reapBranchesCommandAsync } from "#test/helpers/run-task-test.js";

const claimedTask = "W1-T999999";
const claimedBranch = `run-${claimedTask}-1700000000000`;

function fixture(t: TestContext, siblingCount = 0, addMainAncestor = false) {
  const { dir: origin } = gitRepo({ scope: t, bare: true, kind: "reap-pull-origin" });
  const git = (cwd: string, args: string[], input?: string, env = process.env) =>
    execFileSync("git", args, { cwd, input, env, encoding: "utf8" }).trim();
  const tree = git(origin, ["hash-object", "-t", "tree", "-w", "--stdin"], "");
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  const commit = (message: string, parents: string[] = [], date = "2020-01-01T00:00:00Z") =>
    git(origin, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message], undefined, {
      ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date,
    });
  const base = commit("base");
  const main = commit("main", [base]);
  const merged = commit("merged ancestor", [main]);
  const closed = commit("closed ancestor", [main]);
  const shared = commit("shared with open", [merged]);
  const young = commit("recent", [shared], new Date().toISOString());
  const claimed = commit("live claim", [main]);
  const open = commit("open PR", [shared, closed]);
  const mergedHead = commit("merged PR", [young, claimed]);
  const closedHead = commit("closed PR", [closed, merged]);
  const branches = {
    main, "merged-alias": merged, "closed-alias": closed, "shared-alias": shared, "recent-alias": young,
    "feedback-landing": merged, [claimedBranch]: claimed, "unrelated-alias": commit("unrelated", [main]),
  };
  for (const [name, sha] of Object.entries(branches)) git(origin, ["update-ref", `refs/heads/${name}`, sha]);
  if (addMainAncestor) git(origin, ["update-ref", "refs/heads/base-alias", base]);
  for (let i = 0; i < siblingCount; i++) git(origin, ["update-ref", `refs/heads/sibling-${i}`, merged]);
  for (const [number, sha] of [[101, mergedHead], [102, closedHead], [103, open]]) {
    git(origin, ["update-ref", `refs/pull/${number}/head`, String(sha)]);
  }
  const { dir: checkout } = gitRepo({ scope: t, cloneFrom: origin, kind: "reap-pull-checkout" });
  return { origin, checkout, ledgerPath: join(checkout, "ledger.ndjson"), git, branches, open, mergedHead, closedHead };
}

function run(
  repo: ReturnType<typeof fixture>,
  opts: {
    open?: boolean;
    reopened?: boolean;
    movedOpen?: boolean;
    movedMerged?: boolean;
    fail?: "shallow" | "fetch" | "list" | "walk" | "metadata" | "open" | "cleanup" | "claims";
  } = {},
) {
  const calls: string[][] = [];
  let failList = opts.fail === "list";
  const exec = (cmd: string, args: string[], input?: string): string => {
    calls.push([cmd, ...args]);
    if (cmd === "gh") {
      if (args.includes("graphql")) {
        if (opts.fail === "metadata") throw new Error("PR metadata unavailable");
        return JSON.stringify({ data: { repository: {
          pr101: { state: "MERGED", headRefOid: opts.movedMerged ? repo.branches.main : repo.mergedHead },
          pr102: { state: "CLOSED", headRefOid: repo.closedHead },
          pr103: { state: opts.open ? "OPEN" : "CLOSED", headRefOid: repo.open },
        } } });
      }
      if (args[1].includes("state=open")) {
        if (opts.fail === "open") throw new Error("open PRs unavailable");
        return opts.open || opts.reopened ? `open-feature\t103\t${opts.movedOpen ? repo.branches.main : repo.open}` : "";
      }
      return "";
    }
    if (args[0] === "ls-remote" && args.includes("refs/rmd-dispatch/*")) {
      if (opts.fail === "claims") throw new Error("dispatch claims unavailable");
      return `${repo.branches.main}\trefs/rmd-dispatch/${claimedTask}`;
    }
    if (args[0] === "push") return repo.git(repo.checkout, ["push", "--dry-run", ...args.slice(1)]);
    if (args[0] === "grep") {
      return args.includes("-E") ? DECLARED_BRANCH_GUARDS.map((name) => `src/reaper.ts:1:${name}`).join("\n") : "";
    }
    if (opts.fail === "shallow" && args.includes("--is-shallow-repository")) return "true";
    if (failList && args[0] === "for-each-ref" && args.at(-1)?.startsWith("refs/rmd-branch-reap/")) {
      failList = false;
      throw new Error("temporary refs unavailable");
    }
    if ((opts.fail === "fetch" && args[0] === "fetch") ||
        (opts.fail === "walk" && args[0] === "rev-list") ||
        (opts.fail === "cleanup" && args[0] === "update-ref")) throw new Error("git read unavailable");
    return hostWorktreeGit(repo.checkout, args, { input });
  };
  reapBranchesCommand(["--prune"], {
    root: repo.checkout, ownerRepo: { owner: "test", repo: "reaper" }, ledgerPath: repo.ledgerPath,
    loadPlan: () => { throw new Error("this fixture has no plan"); },
    quiet: true, exec,
  });
  const rows = readFileSync(repo.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return {
    calls,
    dryRun: rows.find((row) => row.step === "branch_reap.dry_run"),
    prune: rows.find((row) => row.step === "branch_reap.pruned"),
  };
}

test("W1-T14462 criterion 1: a contained tip inherits merged or closed PR evidence", (t) => {
  const repo = fixture(t);
  const result = run(repo);
  assert.equal(result.dryRun.reasons["merged-alias"], "merged_via_pr");
  assert.equal(result.dryRun.reasons["closed-alias"], "closed_via_pr");
  assert.equal(result.dryRun.reasons["unrelated-alias"], "no_pr_ever");
  assert.ok(result.prune.deleted_branches.includes("merged-alias"));
  assert.ok(result.prune.deleted_branches.includes("closed-alias"));
  assert.ok(result.calls.some((call) => call.includes(`--force-with-lease=refs/heads/merged-alias:${repo.branches["merged-alias"]}`)));
  assert.equal(repo.git(repo.checkout, ["for-each-ref", "refs/rmd-branch-reap"]), "");
});

test("W1-T14462 criterion 2: open containment, guards, recent tips and live claims win", (t) => {
  const result = run(fixture(t), { open: true });
  assert.equal(result.dryRun.reasons["shared-alias"], "open");
  assert.equal(result.dryRun.reasons["feedback-landing"], "protected");
  assert.equal(result.dryRun.reasons["recent-alias"], "merged_via_pr");
  assert.ok(result.dryRun.held_branches.includes("shared-alias"));
  assert.ok(result.prune.withheld_branches.includes("recent-alias"));
  assert.ok(result.prune.withheld_branches.includes(claimedBranch));
  for (const name of ["shared-alias", "feedback-landing", "recent-alias", claimedBranch]) {
    assert.ok(!result.prune.deleted_branches.includes(name), name);
  }
});

test("W1-T14462 criterion 3: containment uses one Git history walk for the branch corpus", (t) => {
  const result = run(fixture(t, 12));
  assert.equal(result.calls.filter(([cmd, verb]) => cmd === "git" && verb === "fetch").length, 1);
  const walks = result.calls.filter(([cmd, verb]) => cmd === "git" && verb === "rev-list");
  assert.equal(walks.length, 1);
  assert.deepEqual(walks[0].slice(-2), ["--not", "origin/main"]);
  assert.equal(result.calls.filter(([cmd, , api]) => cmd === "gh" && api === "graphql").length, 1);
  assert.equal(result.dryRun.reasons["sibling-11"], "merged_via_pr");
});

test("the final open-head reread protects tips when a containing PR reopens", (t) => {
  const result = run(fixture(t), { reopened: true });
  assert.equal(result.dryRun.reasons["shared-alias"], "merged_via_pr");
  assert.ok(result.prune.withheld_branches.includes("shared-alias"));
  assert.ok(!result.prune.deleted_branches.includes("shared-alias"));
});

test("a moved open PR head blocks containment-based pruning", (t) => {
  const result = run(fixture(t), { reopened: true, movedOpen: true });
  assert.equal(result.dryRun.reasons["recent-alias"], "merged_via_pr");
  assert.ok(result.prune.withheld_branches.includes("shared-alias"));
  assert.ok(result.prune.withheld_branches.includes("closed-alias"));
  assert.deepEqual(result.prune.deleted_branches, []);
});

test("a terminal state cannot certify a different PR head SHA", (t) => {
  const result = run(fixture(t), { movedMerged: true });
  assert.equal(result.dryRun.reasons["merged-alias"], "state_undetermined");
  assert.ok(result.prune.deleted_branches.includes("closed-alias"));
  assert.ok(!result.prune.deleted_branches.includes("merged-alias"));
});

test("the single walk also protects a tip shared by main and an open PR", (t) => {
  const result = run(fixture(t, 0, true), { open: true });
  assert.equal(result.dryRun.reasons["base-alias"], "open");
  assert.ok(result.dryRun.held_branches.includes("base-alias"));
  assert.equal(result.calls.filter(([cmd, verb]) => cmd === "git" && verb === "rev-list").length, 1);
});

test("a stale tracking ref cannot certify that the live tip is in main", (t) => {
  const repo = fixture(t, 0, true);
  repo.git(repo.origin, ["update-ref", "refs/heads/base-alias", repo.open]);
  const result = run(repo, { open: true });
  assert.ok(result.prune.withheld_branches.includes("base-alias"));
  assert.ok(!result.prune.deleted_branches.includes("base-alias"));
});

test("an unreadable containment walk preserves the main verdict and blocks pruning", (t) => {
  const result = run(fixture(t, 0, true), { fail: "fetch", open: true });
  assert.equal(result.dryRun.reasons["base-alias"], "tip_in_main");
  assert.ok(result.prune.withheld_branches.includes("base-alias"));
  assert.deepEqual(result.prune.deleted_branches, []);
});

for (const fail of ["shallow", "fetch", "list", "walk", "metadata", "open", "claims"] as const) {
  test(`pruning retains contained tips when the ${fail} read fails`, (t) => {
    const repo = fixture(t);
    const result = run(repo, { fail });
    assert.ok(!result.calls.some(([, verb]) => verb === "push"));
    assert.equal(repo.git(repo.checkout, ["for-each-ref", "refs/rmd-branch-reap"]), "");
  });
}

test("cleanup failure does not make a complete containment read uncertain", (t) => {
  const result = run(fixture(t), { fail: "cleanup" });
  assert.equal(result.dryRun.reasons["merged-alias"], "merged_via_pr");
  assert.ok(result.prune.deleted_branches.includes("merged-alias"));
});

test("the sync and async Git defaults refuse an empty remote before consulting GitHub", async (t) => {
  const empty = gitRepo({ scope: t, bare: true });
  const { dir: checkout } = gitRepo({ scope: t, cloneFrom: empty.dir });
  const opts = { root: checkout, ownerRepo: { owner: "test", repo: "reaper" }, quiet: true };
  assert.equal(reapBranchesCommand([], opts), 1);
  assert.equal(await reapBranchesCommandAsync([], opts), 1);
});
