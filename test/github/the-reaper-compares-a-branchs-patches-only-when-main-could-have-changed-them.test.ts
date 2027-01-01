import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DECLARED_BRANCH_GUARDS, readAutomaticBranchReapState, writeAutomaticBranchReapState, type AutomaticBranchReapState,
  type PatchIdMiss } from "#src/lib/branch-reaper.js";
import { fixedClock } from "#src/lib/clock.js";
import { hostWorktreeGit } from "#src/lib/worktree-git.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { reapBranchesCommandAsync, runAutomaticBranchReapRung } from "#test/helpers/run-task-test.js";

/** An origin whose `held` branch has two commits: one changes `a`, one changes `b`. Neither is in main. */
function fixture(t: TestContext) {
  const origin = gitRepo({ scope: t, bare: true, kind: "patch-cost-origin" });
  const work = gitRepo({ scope: t, kind: "patch-cost-work" });
  work.git("remote", "add", "origin", origin.dir);
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(work.dir, path), text);
    work.git("add", "-A");
    work.git("commit", "-q", "--allow-empty", "-m", message);
    return work.git("rev-parse", "HEAD").trim();
  };
  work.git("checkout", "-q", "-B", "main");
  commit({ a: "0\n", b: "0\n", c: "0\n" }, "base");
  work.git("checkout", "-q", "-b", "held");
  const first = commit({ a: "1\n" }, "first");
  const second = commit({ b: "1\n" }, "second");
  work.git("checkout", "-q", "main");
  commit({ c: "1\n" }, "main moves on");
  work.git("push", "-q", "origin", "main", "held");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "patch-cost-checkout" });
  const ledgerPath = join(checkout.dir, "ledger.ndjson");
  let misses: Record<string, PatchIdMiss> = {};
  /** Only the reads this file asserts on: the comparison itself, and the failing read a test asks for. */
  const reader = (fail?: (args: string[]) => boolean) => {
    const compared: string[] = [];
    const exec = (cmd: string, args: string[], input?: string): string => {
      if (cmd === "gh") return "";
      if (args[0] === "grep") return args.includes("-E") ? DECLARED_BRANCH_GUARDS.map((name) => `src/reaper.ts:1:${name}`).join("\n") : "";
      if (fail?.(args)) throw new Error("unavailable");
      if (args[0] === "cherry") compared.push(args[2]);
      return hostWorktreeGit(checkout.dir, args, { input });
    };
    return { exec, compared };
  };
  return {
    work, commit, checkout, ledgerPath, first, second, reader,
    misses: () => misses,
    publish: (...refs: string[]) => { work.git("push", "-q", "origin", ...refs); checkout.git("fetch", "-q", "origin"); },
    pass: async (opts: { fail?: (args: string[]) => boolean } = {}) => {
      const { exec, compared } = reader(opts.fail);
      await reapBranchesCommandAsync([], {
        root: checkout.dir, ownerRepo: { owner: "test", repo: "reaper" }, ledgerPath, quiet: true, exec,
        loadPlan: () => { throw new Error("this fixture has no plan"); },
        patchIdMisses: misses, onPatchIdMissesUpdate: (next) => { misses = next; },
      });
      const row = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line))
        .filter((line) => line.step === "branch_reap.dry_run").at(-1);
      return { compared, reason: row.reasons.held, counts: [row.patch_ids_compared, row.patch_ids_reused] };
    },
  };
}

test("a held branch is compared once, then reused while main changes other files", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.pass(), { compared: [repo.second], reason: "no_pr_ever", counts: [1, 0] });
  assert.deepEqual(await repo.pass(), { compared: [], reason: "no_pr_ever", counts: [0, 1] });
  repo.commit({ c: "2\n" }, "an unrelated file");
  repo.commit({ a: "9\n", c: "3\n" }, "one of its files, with another");
  repo.publish("main");
  assert.deepEqual(await repo.pass(), { compared: [], reason: "no_pr_ever", counts: [0, 1] });
});

test("a branch whose patches land in main between passes is still found equivalent", async (t) => {
  const repo = fixture(t);
  await repo.pass();
  repo.work.git("cherry-pick", repo.first);
  repo.publish("main");
  assert.deepEqual(await repo.pass(), { compared: [repo.second], reason: "no_pr_ever", counts: [1, 0] }, "half landed");
  repo.work.git("cherry-pick", repo.second);
  repo.publish("main");
  assert.deepEqual(await repo.pass(), { compared: [repo.second], reason: "patch_id_equivalent", counts: [1, 0] });
  assert.equal(repo.misses().held, undefined, "an answer the caller deletes on is never kept");
  assert.equal((await repo.pass()).compared.length, 1, "and is a fresh comparison every time");
});

test("a branch that moved is compared again", async (t) => {
  const repo = fixture(t);
  await repo.pass();
  repo.work.git("checkout", "-q", "held");
  const moved = repo.commit({ b: "2\n" }, "third");
  repo.publish("held");
  assert.deepEqual((await repo.pass()).compared, [moved]);
});

test("a kept answer is not reused when main's new commits cannot be read", async (t) => {
  const repo = fixture(t);
  await repo.pass();
  repo.commit({ c: "2\n" }, "an unrelated file");
  repo.publish("main");
  const unread = await repo.pass({ fail: (args) => args[0] === "log" && args.includes("--no-merges") });
  assert.deepEqual(unread, { compared: [repo.second], reason: "no_pr_ever", counts: [1, 0] });
});

test("a branch holding a merge stays unknown and is not compared on every pass", async (t) => {
  const repo = fixture(t);
  repo.work.git("checkout", "-q", "held");
  repo.work.git("merge", "-q", "--no-edit", "main");
  repo.publish("held");
  assert.equal((await repo.pass()).compared.length, 1);
  assert.equal(repo.misses().held.complete, false);
  assert.deepEqual(await repo.pass(), { compared: [], reason: "no_pr_ever", counts: [0, 1] });
});

test("the automatic reaper keeps the answers from one pass to the next, in its state file", (t) => {
  const repo = fixture(t);
  const statePath = join(repo.checkout.dir, "reap-state.json");
  const pass = (nowMs: number): string[] => {
    const state: AutomaticBranchReapState = readAutomaticBranchReapState(statePath);
    state.lastBranchFingerprint = undefined; // another run pushed a branch, as nearly every live pass finds
    const { exec, compared } = repo.reader();
    void runAutomaticBranchReapRung("test", "reaper", { root: repo.checkout.dir } as never, repo.ledgerPath, "SWEEP-1", () => {}, state, {
      root: repo.checkout.dir, prune: false, clock: fixedClock(nowMs), exec, plan: () => { throw new Error("no plan"); },
    });
    writeAutomaticBranchReapState(statePath, state);
    return compared;
  };
  assert.deepEqual(pass(1), [repo.second]);
  assert.deepEqual(pass(2), []);
});

test("a malformed kept answer is dropped, so its branch is compared again", (t) => {
  const statePath = join(gitRepo({ scope: t, kind: "patch-cost-state" }).dir, "state.json");
  const good = { tip: "t", main: "m", files: ["f"], complete: true };
  writeFileSync(statePath, JSON.stringify({ patchIdMisses: {
    good, none: null, noFiles: { ...good, files: [] }, badFiles: { ...good, files: [1] }, noTip: { ...good, tip: 1 },
  } }));
  assert.deepEqual(readAutomaticBranchReapState(statePath).patchIdMisses, { good });
});
