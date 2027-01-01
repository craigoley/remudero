import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DECLARED_BRANCH_GUARDS, readAutomaticBranchReapState, removeLeftoverPullSetsSteps, writeAutomaticBranchReapState } from "#src/lib/branch-reaper.js";
import { runStepsSync } from "#src/lib/git-push.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
// The shared run-task seam: the reach ratchet admits no new direct importer of src/run-task.ts.
import { reapBranchesCommandAsync } from "#test/helpers/run-task-test.js";

const KEPT = "refs/rmd-branch-reap/pulls";
const reapRefs = (repo: ReturnType<typeof fixture>) =>
  repo.git(repo.checkout, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/rmd-branch-reap"]).split("\n").filter(Boolean);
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
  return { origin, checkout, ledgerPath: join(checkout, "ledger.ndjson"), git, commit, base, branches, open, mergedHead, closedHead };
}

async function run(
  repo: ReturnType<typeof fixture>,
  opts: {
    open?: boolean;
    reopened?: boolean;
    movedOpen?: boolean;
    movedMerged?: boolean;
    /** Runs before each read of the open pull requests, with how many went before it. */
    beforeOpenRead?: (earlier: number) => void;
    /** The head that PR 103 has on GitHub when its open state is read. */
    openHead?: () => string;
    beforePush?: () => void;
    fail?: "shallow" | "fetch" | "list" | "walk" | "metadata" | "open" | "leftovers" | "claims";
    leftoverPullSets?: Record<string, number>;
    nowMs?: number;
  } = {},
) {
  const calls: string[][] = [];
  let openReads = 0;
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
        opts.beforeOpenRead?.(openReads++);
        if (opts.fail === "open") throw new Error("open PRs unavailable");
        return opts.open || opts.reopened ? `open-feature\t103\t${opts.openHead?.() ?? (opts.movedOpen ? repo.branches.main : repo.open)}` : "";
      }
      return "";
    }
    if (args[0] === "ls-remote" && args.includes("refs/rmd-dispatch/*")) {
      if (opts.fail === "claims") throw new Error("dispatch claims unavailable");
      return `${repo.branches.main}\trefs/rmd-dispatch/${claimedTask}`;
    }
    if (args[0] === "push") opts.beforePush?.();
    if (args[0] === "push") return repo.git(repo.checkout, ["push", "--dry-run", ...args.slice(1)]);
    if (args[0] === "grep") {
      return args.includes("-E") ? DECLARED_BRANCH_GUARDS.map((name) => `src/reaper.ts:1:${name}`).join("\n") : "";
    }
    if (opts.fail === "shallow" && args.includes("--is-shallow-repository")) return "true";
    if (failList && args[0] === "for-each-ref" && args.at(-1) === KEPT) {
      failList = false;
      throw new Error("temporary refs unavailable");
    }
    if ((opts.fail === "fetch" && args[0] === "fetch") ||
        (opts.fail === "walk" && args[0] === "rev-list") ||
        (opts.fail === "leftovers" && args[0] === "update-ref")) throw new Error("git read unavailable");
    return hostWorktreeGit(repo.checkout, args, { input });
  };
  let leftovers: Record<string, number> | undefined;
  await reapBranchesCommandAsync(["--prune"], {
    ...(opts.leftoverPullSets && {
      leftoverPullSets: opts.leftoverPullSets, onLeftoverPullSetsUpdate: (next: Record<string, number>) => { leftovers = next; },
    }),
    ...(opts.nowMs !== undefined && { clock: { now: () => opts.nowMs! } }),
    root: repo.checkout, ownerRepo: { owner: "test", repo: "reaper" }, ledgerPath: repo.ledgerPath,
    loadPlan: () => { throw new Error("this fixture has no plan"); },
    quiet: true, exec,
  });
  const rows = readFileSync(repo.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return {
    calls,
    leftovers,
    dryRun: rows.findLast((row) => row.step === "branch_reap.dry_run"),
    prune: rows.findLast((row) => row.step === "branch_reap.pruned"),
  };
}

test("W1-T14462 criterion 1: a contained tip inherits merged or closed PR evidence", async (t) => {
  const repo = fixture(t);
  const result = await run(repo);
  assert.equal(result.dryRun.reasons["merged-alias"], "merged_via_pr");
  assert.equal(result.dryRun.reasons["closed-alias"], "closed_via_pr");
  assert.equal(result.dryRun.reasons["unrelated-alias"], "no_pr_ever");
  assert.ok(result.prune.deleted_branches.includes("merged-alias"));
  assert.ok(result.prune.deleted_branches.includes("closed-alias"));
  assert.ok(result.calls.some((call) => call.includes(`--force-with-lease=refs/heads/merged-alias:${repo.branches["merged-alias"]}`)));
  assert.deepEqual(reapRefs(repo), [`${KEPT}/101 ${repo.mergedHead}`, `${KEPT}/102 ${repo.closedHead}`, `${KEPT}/103 ${repo.open}`]);
});

test("W1-T14462 criterion 2: open containment, guards, recent tips and live claims win", async (t) => {
  const result = await run(fixture(t), { open: true });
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

test("W1-T14462 criterion 3: containment uses one Git history walk for the branch corpus", async (t) => {
  const result = await run(fixture(t, 12));
  assert.equal(result.calls.filter(([cmd, verb]) => cmd === "git" && verb === "fetch").length, 1);
  const walks = result.calls.filter(([cmd, verb]) => cmd === "git" && verb === "rev-list");
  assert.equal(walks.length, 1);
  assert.deepEqual(walks[0].slice(-2), ["--not", "origin/main"]);
  assert.equal(result.calls.filter(([cmd, , api]) => cmd === "gh" && api === "graphql").length, 1);
  assert.equal(result.dryRun.reasons["sibling-11"], "merged_via_pr");
});

test("the final open-head reread protects tips when a containing PR reopens", async (t) => {
  const result = await run(fixture(t), { reopened: true });
  assert.equal(result.dryRun.reasons["shared-alias"], "merged_via_pr");
  assert.ok(result.prune.withheld_branches.includes("shared-alias"));
  assert.ok(!result.prune.deleted_branches.includes("shared-alias"));
});

test("a moved open PR head blocks containment-based pruning", async (t) => {
  const result = await run(fixture(t), { reopened: true, movedOpen: true });
  assert.equal(result.dryRun.reasons["recent-alias"], "merged_via_pr");
  assert.ok(result.prune.withheld_branches.includes("shared-alias"));
  assert.ok(result.prune.withheld_branches.includes("closed-alias"));
  assert.deepEqual(result.prune.deleted_branches, []);
});

const pullWalks = (calls: readonly string[][]) => calls.filter(([cmd, verb]) => cmd === "git" && verb === "rev-list").length;

test("an open PR that moves during the pass is walked again, so branches outside it are still pruned", async (t) => {
  const repo = fixture(t);
  let head = repo.open;
  const result = await run(repo, { open: true, openHead: () => head, beforeOpenRead: (earlier) => {
    if (earlier > 0) return;
    head = repo.commit("pushed during the pass", [repo.open]);
    repo.git(repo.origin, ["update-ref", "refs/pull/103/head", head]);
  } });
  assert.equal(pullWalks(result.calls), 2);
  assert.ok(result.prune.withheld_branches.every((name: string) => name === "recent-alias" || name === claimedBranch), result.prune.withheld_branches.join());
  assert.equal(result.prune.open_pulls_moved, false);
  assert.ok(result.dryRun.held_branches.includes("shared-alias"));
});

test("the second walk holds a branch that an open PR took in during the pass", async (t) => {
  const repo = fixture(t);
  let head = repo.open;
  const result = await run(repo, { reopened: true, openHead: () => head, beforeOpenRead: (earlier) => {
    if (earlier > 0) return;
    head = repo.commit("takes in the unmerged branch", [repo.closedHead]);
    repo.git(repo.origin, ["update-ref", "refs/pull/103/head", head]);
  } });
  assert.equal(result.dryRun.reasons["closed-alias"], "closed_via_pr");
  assert.ok(result.prune.withheld_branches.includes("closed-alias"));
  assert.ok(!result.prune.deleted_branches.includes("closed-alias"));
});

test("an open PR that never settles is walked twice at most, and the row says why nothing was deleted", async (t) => {
  const result = await run(fixture(t), { reopened: true, movedOpen: true });
  assert.equal(pullWalks(result.calls), 2);
  assert.deepEqual(result.prune.deleted_branches, []);
  assert.equal(result.prune.open_pulls_moved, true);
});

test("a terminal state cannot certify a different PR head SHA", async (t) => {
  const result = await run(fixture(t), { movedMerged: true });
  assert.equal(result.dryRun.reasons["merged-alias"], "state_undetermined");
  assert.ok(result.prune.deleted_branches.includes("closed-alias"));
  assert.ok(!result.prune.deleted_branches.includes("merged-alias"));
});

test("a tip already in main is deleted while an open PR cut from later main contains it", async (t) => {
  const repo = fixture(t, 0, true);
  const result = await run(repo, { open: true });
  assert.equal(result.dryRun.reasons["base-alias"], "tip_in_main");
  assert.ok(result.prune.deleted_branches.includes("base-alias"));
  assert.ok(result.calls.some((call) => call.includes(`--force-with-lease=refs/heads/base-alias:${repo.base}`)));
  assert.equal(result.dryRun.reasons["shared-alias"], "open", "a tip that main lacks is still the open PR's work");
  assert.ok(!result.prune.deleted_branches.includes("shared-alias"));
});

test("a branch in main is kept while its tip is young, its task is claimed, or a PR is open on its name", async (t) => {
  const young = `run-W1-T999998-1700000000000`, named = "open-feature";
  const repo = fixture(t);
  const recent = repo.commit("recent main", [repo.branches.main], new Date().toISOString());
  for (const [name, sha] of [["main", recent], [young, recent], [claimedBranch, repo.branches.main], [named, repo.branches.main]]) {
    repo.git(repo.origin, ["update-ref", `refs/heads/${name}`, sha]);
  }
  repo.git(repo.checkout, ["fetch", "--quiet", "origin"]);
  const result = await run(repo, { reopened: true });
  for (const name of [young, claimedBranch, named]) {
    assert.equal(result.dryRun.reasons[name], "tip_in_main", name);
    assert.ok(result.prune.withheld_branches.includes(name), name);
    assert.ok(!result.prune.deleted_branches.includes(name), name);
  }
});

test("a branch in main that gains a commit after it was judged survives the prune", async (t) => {
  const repo = fixture(t, 0, true);
  const result = await run(repo, { open: true, beforePush: () =>
    repo.git(repo.origin, ["update-ref", "refs/heads/base-alias", repo.commit("first commit of the build", [repo.base])]) });
  assert.equal(result.dryRun.reasons["base-alias"], "tip_in_main");
  assert.ok(!result.prune.deleted_branches.includes("base-alias"));
});

test("a branch in main is kept when the live claims cannot be read", async (t) => {
  const result = await run(fixture(t, 0, true), { fail: "claims" });
  assert.equal(result.dryRun.reasons["base-alias"], "tip_in_main");
  assert.ok(result.prune.withheld_branches.includes("base-alias"));
  assert.deepEqual(result.prune.deleted_branches, []);
});

test("a stale tracking ref cannot certify that the live tip is in main", async (t) => {
  const repo = fixture(t, 0, true);
  repo.git(repo.origin, ["update-ref", "refs/heads/base-alias", repo.open]);
  const result = await run(repo, { open: true });
  assert.ok(result.prune.withheld_branches.includes("base-alias"));
  assert.ok(!result.prune.deleted_branches.includes("base-alias"));
});

test("an open PR that moves mid-pass, or an unreadable containment walk, holds only what main lacks", async (t) => {
  for (const opts of [{ open: true, movedOpen: true }, { open: true, fail: "fetch" }] as const) {
    const result = await run(fixture(t, 0, true), opts);
    assert.equal(result.dryRun.reasons["base-alias"], "tip_in_main");
    assert.deepEqual(result.prune.deleted_branches, ["base-alias"], JSON.stringify(opts));
  }
});

for (const fail of ["shallow", "fetch", "list", "walk", "metadata", "open", "claims"] as const) {
  test(`pruning retains contained tips when the ${fail} read fails`, async (t) => {
    const repo = fixture(t);
    const result = await run(repo, { fail });
    assert.ok(!result.calls.some(([, verb]) => verb === "push"));
    assert.ok(reapRefs(repo).every((ref) => ref.startsWith(`${KEPT}/`)), "a failed run leaves no set of its own");
  });
}

const DAY = 24 * 60 * 60 * 1000;
const OLD_SET = "0f0e0d0c-1111-4222-8333-444455556666";
const YOUNG_SET = "aaaabbbb-1111-4222-8333-444455556666";
/** A set as the reaper wrote it before W1-T18002: every head, under the uuid of its run. */
function leave(repo: ReturnType<typeof fixture>, id: string) {
  repo.git(repo.checkout, ["fetch", "--quiet", "--refmap=", "origin", `refs/pull/*/head:refs/rmd-branch-reap/${id}/*`]);
}

test("W1-T18002 criterion 1: a run downloads only the pull request heads that the last run did not have", async (t) => {
  const repo = fixture(t);
  await run(repo);
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  const added = repo.git(repo.origin, ["-c", `user.name=${name}`, "-c", `user.email=${email}`,
    "commit-tree", `${repo.branches.main}^{tree}`, "-p", repo.open, "-m", "one new head"]);
  repo.git(repo.origin, ["update-ref", "refs/pull/104/head", added]);
  const objects = () => new Set(repo.git(repo.checkout, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]).split("\n"));
  const before = objects();
  const trace = join(repo.checkout, "packet.trace");
  const saved = process.env.GIT_TRACE_PACKET;
  process.env.GIT_TRACE_PACKET = trace;
  try {
    await run(repo);
  } finally {
    if (saved === undefined) delete process.env.GIT_TRACE_PACKET;
    else process.env.GIT_TRACE_PACKET = saved;
  }
  assert.deepEqual([...objects()].filter((sha) => !before.has(sha)), [added]);
  const said = readFileSync(trace, "utf8");
  assert.deepEqual([...new Set([...said.matchAll(/fetch> want ([0-9a-f]+)/g)].map(([, sha]) => sha))], [added]);
  assert.match(said, new RegExp(`fetch> have ${repo.open}`), "the kept refs tell the origin what this checkout has");
  assert.equal(reapRefs(repo).length, 4);
});

test("W1-T18002 criterion 2: a set that a stopped run left is removed once its wait is over, and the row counts it", async (t) => {
  const repo = fixture(t);
  leave(repo, OLD_SET);
  leave(repo, YOUNG_SET);
  const nowMs = Date.now();
  const result = await run(repo, { nowMs, leftoverPullSets: { [OLD_SET]: nowMs - DAY, [YOUNG_SET]: nowMs - DAY + 1 } });
  assert.deepEqual(result.leftovers, { [YOUNG_SET]: nowMs - DAY + 1 });
  assert.deepEqual([...new Set(reapRefs(repo).map((ref) => ref.split("/")[2]))].sort(), [YOUNG_SET, "pulls"].sort());
  assert.equal(result.dryRun.leftover_pull_sets_removed, 1);
  assert.equal(result.dryRun.leftover_pull_refs_removed, 3);
  assert.equal(result.dryRun.leftover_pull_sets_waiting, 1);
});

test("W1-T18002 criterion 3: invariant:a-live-set-is-never-removed — a set seen for the first time waits, whatever its run is doing", async (t) => {
  const repo = fixture(t);
  leave(repo, OLD_SET);
  const nowMs = Date.now();
  const first = await run(repo, { nowMs, leftoverPullSets: {} });
  assert.deepEqual(first.leftovers, { [OLD_SET]: nowMs });
  assert.equal(first.dryRun.leftover_pull_sets_removed, 0);
  assert.equal(reapRefs(repo).filter((ref) => ref.includes(OLD_SET)).length, 3);
  // The command line keeps nothing between runs, so it can prove no wait and removes no set.
  const manual = await run(repo, { nowMs: nowMs + 10 * DAY });
  assert.equal("leftover_pull_sets_removed" in manual.dryRun, false);
  assert.equal(reapRefs(repo).filter((ref) => ref.includes(OLD_SET)).length, 3);
});

test("W1-T18002: no set is removed before the kept copy exists, since the next fetch would download every head again", async (t) => {
  const repo = fixture(t);
  leave(repo, OLD_SET);
  const result = await run(repo, { fail: "fetch", leftoverPullSets: { [OLD_SET]: 0 } });
  assert.deepEqual(result.leftovers, { [OLD_SET]: 0 });
  assert.equal(reapRefs(repo).length, 3);
});

test("W1-T18002: a removal that fails keeps the set for the next run and leaves the containment verdict standing", async (t) => {
  const repo = fixture(t);
  leave(repo, OLD_SET);
  const result = await run(repo, { fail: "leftovers", leftoverPullSets: { [OLD_SET]: 0 } });
  assert.deepEqual(result.leftovers, { [OLD_SET]: 0 });
  assert.equal(result.dryRun.leftover_pull_sets_removed, 0);
  assert.equal(result.dryRun.reasons["merged-alias"], "merged_via_pr");
  assert.ok(result.prune.deleted_branches.includes("merged-alias"));
});

test("W1-T18002: a listing that fails removes nothing and forgets no wait", () => {
  const said: string[] = [];
  const answer = runStepsSync(removeLeftoverPullSetsSteps(() => { throw new Error("no refs today"); }, { [OLD_SET]: 7 }, DAY * 9, (why) => said.push(why)));
  assert.deepEqual(answer, { firstSeen: { [OLD_SET]: 7 }, removedSets: 0, removedRefs: 0 });
  assert.match(said.join(), /could not be listed .*no refs today/);
});

test("W1-T18002: the wait survives a restart, and a damaged state file only starts it again", (t) => {
  const file = join(fixture(t).checkout, "state.json");
  writeAutomaticBranchReapState(file, { lastRunAtMs: 1, leftoverPullSets: { [OLD_SET]: 5 } });
  assert.deepEqual(readAutomaticBranchReapState(file).leftoverPullSets, { [OLD_SET]: 5 });
  writeFileSync(file, JSON.stringify({ lastRunAtMs: 1, leftoverPullSets: { [OLD_SET]: "soon" } }));
  assert.deepEqual(readAutomaticBranchReapState(file).leftoverPullSets, {});
});

test("the async Git default refuses an empty remote before consulting GitHub", async (t) => {
  const empty = gitRepo({ scope: t, bare: true });
  const { dir: checkout } = gitRepo({ scope: t, cloneFrom: empty.dir });
  const opts = { root: checkout, ownerRepo: { owner: "test", repo: "reaper" }, quiet: true };
  assert.equal(await reapBranchesCommandAsync([], opts), 1);
});
