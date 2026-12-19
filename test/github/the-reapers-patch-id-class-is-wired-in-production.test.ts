import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DECLARED_BRANCH_GUARDS } from "#src/lib/branch-reaper.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { reapBranchesCommand, reapBranchesCommandAsync } from "#test/helpers/run-task-test.js";

function fixture(t: TestContext, count = 2) {
  const origin = gitRepo({ scope: t, bare: true, kind: "patch-reap-origin" });
  const { name, email } = GIT_REPO_FIXTURE_IDENTITY;
  const git = (args: string[], input?: string, date = "2020-01-01T00:00:00Z") =>
    execFileSync("git", args, { cwd: origin.dir, encoding: "utf8", input, env: {
      ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date,
    } }).trim();
  const upstream = git(["hash-object", "-w", "--stdin"], "upstream\n");
  const tree = (value: string, onMain = false) => {
    const blob = git(["hash-object", "-w", "--stdin"], `${value}\n`);
    return git(["mktree"], `100644 blob ${blob}\tfile\n` +
      (onMain ? `100644 blob ${upstream}\tupstream\n` : ""));
  };
  const commit = (tree: string, parent: string | undefined, message: string, date?: string) =>
    git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], undefined, date);
  const base = commit(tree("0"), undefined, "base");
  let equivalent = base;
  let shorter = base;
  let main = commit(tree("0", true), base, "upstream change");
  for (let i = 1; i <= count; i++) {
    shorter = equivalent;
    equivalent = commit(tree(String(i)), equivalent, `topic ${i}`);
    main = commit(tree(String(i), true), main, `rebased ${i}`);
  }
  const unique = commit(tree("unique"), equivalent, "unique patch");
  const recent = commit(tree(String(count)), shorter, "recent rebased commit", new Date().toISOString());
  const branches = { main, equivalent, unique, recent, shorter, "open-head": equivalent, "in-main": base };
  for (const [branch, sha] of Object.entries(branches)) origin.git("update-ref", `refs/heads/${branch}`, sha);
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "patch-reap-checkout" });
  return { origin, checkout, branches, ledgerPath: join(checkout.dir, "ledger.ndjson") };
}

async function run(
  repo: ReturnType<typeof fixture>,
  opts: { async?: boolean; fail?: "log" | "cherry" } = {},
) {
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[], input?: string): string => {
    calls.push([cmd, ...args]);
    if (cmd === "gh") {
      return args[1].includes("state=all") && !args[1].includes("head=") ? "open-head\topen\tfalse" : "";
    }
    if (args[0] === "grep") {
      return args.includes("-E") ? DECLARED_BRANCH_GUARDS.map((name) => `src/reaper.ts:1:${name}`).join("\n") : "";
    }
    if (args[0] === opts.fail) throw new Error(`${opts.fail} unavailable`);
    return hostWorktreeGit(repo.checkout.dir, args, { input });
  };
  const options = {
    root: repo.checkout.dir, ownerRepo: { owner: "test", repo: "reaper" }, ledgerPath: repo.ledgerPath,
    loadPlan: () => { throw new Error("this fixture has no plan"); }, quiet: true,
    exec: opts.async ? async (cmd: string, args: string[], input?: string) => exec(cmd, args, input) : exec,
  };
  await (opts.async ? reapBranchesCommandAsync(["--prune"], options) : reapBranchesCommand(["--prune"], options));
  const rows = readFileSync(repo.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return {
    calls,
    dryRun: rows.find((row) => row.step === "branch_reap.dry_run"),
    prune: rows.find((row) => row.step === "branch_reap.pruned"),
  };
}

for (const async of [false, true]) {
  test(`W1-T14465 criterion 1: equivalent no-PR patches are reaped by the ${async ? "async" : "sync"} caller`, async (t) => {
    const repo = fixture(t);
    assert.equal(repo.checkout.git("merge-base", "origin/main", "origin/equivalent"), repo.branches["in-main"]);
    const result = await run(repo, { async });
    assert.equal(result.dryRun.reasons.equivalent, "patch_id_equivalent");
    assert.ok(result.prune.deleted_branches.includes("equivalent"));
    assert.equal(repo.origin.git("for-each-ref", "refs/heads/equivalent"), "");
    assert.equal(result.dryRun.reasons.recent, "patch_id_equivalent");
    assert.ok(result.prune.withheld_branches.includes("recent"), "the 24-hour no-PR age gate still applies");
    assert.ok(repo.origin.git("for-each-ref", "refs/heads/recent"));
    assert.equal(result.dryRun.reasons["open-head"], "open");
    assert.ok(!result.calls.some(([, verb, , sha]) => verb === "cherry" && sha === repo.branches.main));
    assert.equal(result.dryRun.reasons["in-main"], "tip_in_main");
  });
}

test("W1-T14465 criterion 2: one unique patch or a head past the cap is held", async (t) => {
  const repo = fixture(t);
  const result = await run(repo);
  assert.equal(result.dryRun.reasons.unique, "no_pr_ever");
  assert.ok(result.dryRun.held_branches.includes("unique"));
  assert.ok(repo.origin.git("for-each-ref", "refs/heads/unique"));
  const capped = fixture(t, 101);
  assert.ok(capped.checkout.git("cherry", "origin/main", capped.branches.equivalent)
    .split("\n").every((line) => line.startsWith("- ")), "all over-cap patches really are equivalent");
  const skipped = await run(capped);
  assert.equal(skipped.dryRun.reasons.equivalent, "no_pr_ever");
  assert.ok(skipped.dryRun.held_branches.includes("equivalent"));
  assert.ok(!skipped.calls.some(([, verb, , sha]) => verb === "cherry" && sha === capped.branches.equivalent),
    "over-cap heads skip the expensive check");
  assert.ok(capped.origin.git("for-each-ref", "refs/heads/equivalent"));
  assert.equal(skipped.dryRun.reasons.shorter, "patch_id_equivalent", "exactly 100 commits are still checked");
});

for (const fail of ["log", "cherry"] as const) {
  test(`an unreadable patch-id ${fail} check keeps the no-PR head`, async (t) => {
    const repo = fixture(t);
    const result = await run(repo, { fail });
    assert.ok(result.calls.some(([, verb]) => verb === fail), "the failing read was reached");
    assert.equal(result.dryRun.reasons.equivalent, "no_pr_ever");
    assert.ok(result.dryRun.held_branches.includes("equivalent"));
    assert.ok(repo.origin.git("for-each-ref", "refs/heads/equivalent"));
  });
}
