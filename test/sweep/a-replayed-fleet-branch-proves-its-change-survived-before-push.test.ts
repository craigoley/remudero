import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { seedDirtyFleetRepo } from "#test/helpers/dirty-fleet-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { DEFAULT_SWEEP_POLICY, rebaseDirtyFleetBranchViaGit, runSweep,
  type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const branch = "run-W1-T11754-1";
const ref = `refs/heads/${branch}`;
type Git = NonNullable<Parameters<typeof rebaseDirtyFleetBranchViaGit>[3]>["git"];
const git: NonNullable<Git> = (file, args) => execFileSync(file, [...args], {
  encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
});

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "replay-preservation");
  const seeded = seedDirtyFleetRepo(dir, branch);
  const worktree = join(dir, "replay");
  const run = (...args: string[]) => git("git", ["-C", seeded.repoDir, ...args]).trim();
  const commit = (path: string, text: string) => {
    writeFileSync(join(seeded.repoDir, path), text);
    run("add", "-A");
    run("commit", "-qm", "change fixture content");
  };
  const calls: string[][] = [];
  const replay = (override?: NonNullable<Git>, useDefault = false) => withLiveWritesAllowed(() =>
    rebaseDirtyFleetBranchViaGit(seeded.repoDir, worktree,
      { prNumber: 11754, headRefName: branch, headSha: seeded.oldHead }, useDefault ? {} : {
        git: (file, args) => {
          calls.push([...args.slice(2)]);
          return (override ?? git)(file, args);
        },
      }));
  const refused = (result: ReturnType<typeof replay>, paths: string[]) => {
    assert.equal(result.outcome, "replay-diverged", JSON.stringify(result));
    if (result.outcome !== "replay-diverged") return;
    assert.deepEqual(result.paths.sort(), paths.sort());
    assert.ok(result.reason.length > 0);
    assert.equal(calls.some(([command]) => command === "push"), false);
    assert.equal(run("ls-remote", "origin", ref).split(/\s+/)[0], seeded.oldHead);
    assert.equal(existsSync(worktree), false);
    assert.equal(run("worktree", "list", "--porcelain").includes(worktree), false);
  };
  return Object.assign(seeded, { worktree, run, commit, calls, replay, refused });
}

describe("test/sweep/a-replayed-fleet-branch-proves-its-change-survived-before-push.test.ts", () => {
  test("an upstream patch later changed on main cannot silently drop the task change", (t) => {
    const f = fixture(t);
    f.run("cherry-pick", f.oldHead);
    f.commit("branch.txt", "main revised the upstream patch\n");
    f.run("push", "origin", "main");
    const result = f.replay();
    f.refused(result, ["branch.txt"]);
    assert.match(result.outcome === "replay-diverged" ? result.reason : "", /lost changes/);
  });

  test("an upstream path lost by replay refuses even when another task commit survives", (t) => {
    const f = fixture(t);
    const upstream = f.oldHead;
    f.run("checkout", branch);
    f.commit("keep.txt", "another task change\n");
    f.oldHead = f.run("rev-parse", "HEAD");
    f.run("push", "origin", branch);
    f.run("checkout", "main");
    f.run("cherry-pick", upstream);
    f.commit("branch.txt", "main revised the upstream patch\n");
    f.run("push", "origin", "main");
    f.refused(f.replay(), ["branch.txt"]);
  });

  test("a commit that becomes empty is recorded as absorbed when main holds its exact blob", (t) => {
    const f = fixture(t);
    writeFileSync(join(f.repoDir, "branch.txt"), "branch change\n");
    f.commit("main.txt", "a combined upstream change with a different patch id\n");
    f.run("push", "origin", "main");
    const main = f.run("rev-parse", "main");
    const result = f.replay();
    assert.equal(result.outcome, "rebased", JSON.stringify(result));
    if (result.outcome !== "rebased") return;
    assert.equal(result.newHeadSha, main);
    assert.deepEqual(result.absorbedPaths, ["branch.txt"]);
    assert.equal(f.run("ls-remote", "origin", ref).split(/\s+/)[0], main);
    assert.equal(existsSync(f.worktree), false);
  });

  test("an already-upstream identical patch is allowed and recorded as absorbed", (t) => {
    const f = fixture(t);
    f.run("cherry-pick", f.oldHead);
    f.run("push", "origin", "main");
    const result = f.replay();
    assert.equal(result.outcome, "rebased", JSON.stringify(result));
    if (result.outcome !== "rebased") return;
    assert.deepEqual(result.absorbedPaths, ["branch.txt"]);
  });

  test("a clean replay uses the production git leaf and publishes its surviving change", (t) => {
    const f = fixture(t);
    const result = f.replay(undefined, true);
    assert.equal(result.outcome, "rebased", JSON.stringify(result));
    if (result.outcome !== "rebased") return;
    f.run("merge-base", "--is-ancestor", "origin/main", result.newHeadSha);
    assert.equal(f.run("show", `${result.newHeadSha}:branch.txt`), "branch change");
    assert.equal(f.run("rev-list", "--count", `origin/main..${result.newHeadSha}`), "1");
    assert.equal(f.run("ls-remote", "origin", ref).split(/\s+/)[0], result.newHeadSha);
    assert.equal(existsSync(f.worktree), false);
  });

  test("a silently reverted path refuses publication even with another surviving commit", (t) => {
    const f = fixture(t);
    f.run("checkout", branch);
    f.commit("keep.txt", "survives\n");
    f.oldHead = f.run("rev-parse", "HEAD");
    f.run("push", "origin", branch);
    f.run("checkout", "main");
    f.refused(f.replay((file, args) => {
      const output = git(file, args);
      if (args[2] === "rebase") {
        rmSync(join(f.worktree, "branch.txt"));
        git(file, ["-C", f.worktree, "add", "-A"]);
        git(file, ["-C", f.worktree, "commit", "-qm", "silently discard one path"]);
      }
      return output;
    }), ["branch.txt"]);
  });

  test("a replay outside main's ancestry refuses publication", (t) => {
    const f = fixture(t);
    f.refused(f.replay((file, args) => args[2] === "rebase" ? "" : git(file, args)), ["branch.txt"]);
  });

  test("a replay with no own commit refuses even if a substituted head has the old blob", (t) => {
    const f = fixture(t);
    f.refused(f.replay((file, args) => args[2] === "rev-list" ? "0\n" : git(file, args)), ["branch.txt"]);
  });

  test("a replay with no own diff refuses even if a substituted tree read claims preservation", (t) => {
    const f = fixture(t);
    f.refused(f.replay((file, args) =>
      args[2] === "diff" && args[6] === f.run("rev-parse", "main") ? "" : git(file, args)), ["branch.txt"]);
  });

  test("a changed path with a newline keeps its literal identity", (t) => {
    const f = fixture(t);
    const path = "odd\nname.txt";
    f.run("checkout", branch);
    f.commit(path, "literal path\n");
    f.oldHead = f.run("rev-parse", "HEAD");
    f.run("push", "origin", branch);
    f.run("checkout", "main");
    f.refused(f.replay((file, args) => {
      const output = git(file, args);
      if (args[2] === "rebase") {
        rmSync(join(f.worktree, path));
        git(file, ["-C", f.worktree, "add", "-A"]);
        git(file, ["-C", f.worktree, "commit", "-qm", "drop literal path"]);
      }
      return output;
    }), [path]);
  });

  test("an old deletion stays deleted across a clean replay", (t) => {
    const f = fixture(t);
    f.run("checkout", branch);
    f.run("merge", "--no-edit", "main");
    f.run("rm", "main.txt");
    f.run("commit", "-qm", "delete fixture file");
    f.oldHead = f.run("rev-parse", "HEAD");
    f.run("push", "origin", branch);
    f.run("checkout", "main");
    const result = f.replay();
    assert.equal(result.outcome, "rebased", JSON.stringify(result));
    if (result.outcome !== "rebased") return;
    assert.equal(f.run("ls-tree", result.newHeadSha, "--", "main.txt"), "");
  });

  test("a deletion silently restored during replay refuses publication", (t) => {
    const f = fixture(t);
    f.run("checkout", branch);
    f.run("merge", "--no-edit", "main");
    f.run("rm", "main.txt");
    f.run("commit", "-qm", "delete fixture file");
    f.oldHead = f.run("rev-parse", "HEAD");
    f.run("push", "origin", branch);
    f.run("checkout", "main");
    f.refused(f.replay((file, args) => {
      const output = git(file, args);
      if (args[2] === "rebase") {
        git(file, ["-C", f.worktree, "restore", "--source=origin/main", "--staged", "--worktree", "--", "main.txt"]);
        git(file, ["-C", f.worktree, "commit", "-qm", "silently restore deleted fixture file"]);
      }
      return output;
    }), ["main.txt"]);
  });

  test("a path also changed by main keeps the cleanly merged task change", (t) => {
    const f = fixture(t);
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);
    f.commit("shared.txt", lines.join(""));
    f.run("push", "origin", "main");
    f.run("checkout", branch);
    f.run("merge", "--no-edit", "main");
    const taskLines = [...lines];
    taskLines[0] = "task change\n";
    f.commit("shared.txt", taskLines.join(""));
    f.oldHead = f.run("rev-parse", "HEAD");
    f.run("push", "origin", branch);
    f.run("checkout", "main");
    lines[19] = "main change\n";
    f.commit("shared.txt", lines.join(""));
    f.run("push", "origin", "main");
    const result = f.replay();
    assert.equal(result.outcome, "rebased", JSON.stringify(result));
    if (result.outcome !== "rebased") return;
    const content = f.run("show", `${result.newHeadSha}:shared.txt`);
    assert.match(content, /^task change/);
    assert.match(content, /main change$/);
  });

  for (const failure of ["merge-base", "diff", "ls-tree", "rev-list", "main-read", "head-read"]) {
    test(`an unreadable ${failure} fails closed and removes the worktree`, (t) => {
      const f = fixture(t);
      f.refused(f.replay((file, args) => {
        if (args[1] === f.worktree && (args[2] === failure ||
            (failure === "main-read" && args[2] === "rev-parse" && args[3] !== "HEAD") ||
            (failure === "head-read" && args[2] === "rev-parse" && args[3] === "HEAD"))) {
          throw new Error(`cannot read ${failure}`);
        }
        return git(file, args);
      }), ["merge-base", "diff", "main-read", "head-read"].includes(failure) ? [] : ["branch.txt"]);
    });
  }

  test("the replay check precedes the unchanged lease and remote verification", (t) => {
    const f = fixture(t);
    const result = f.replay();
    assert.equal(result.outcome, "rebased", JSON.stringify(result));
    const push = f.calls.findIndex(([command]) => command === "push");
    assert.ok(f.calls.findIndex(([command]) => command === "ls-tree") < push);
    assert.deepEqual(f.calls[push], ["push", `--force-with-lease=${ref}:${f.oldHead}`, "origin", `HEAD:${ref}`]);
    assert.deepEqual(f.calls[push + 1], ["ls-remote", "origin", ref]);
  });

  test("a verified replay still refuses a rejected push lease", (t) => {
    const f = fixture(t);
    const result = f.replay((file, args) => {
      if (args[2] === "push") throw new Error("stale lease");
      return git(file, args);
    });
    assert.equal(result.outcome, "lease-mismatch", JSON.stringify(result));
    if (result.outcome !== "lease-mismatch") return;
    assert.match(result.reason, /stale lease/);
    assert.deepEqual(f.calls.find(([command]) => command === "push"),
      ["push", `--force-with-lease=${ref}:${f.oldHead}`, "origin", `HEAD:${ref}`]);
    assert.equal(f.run("ls-remote", "origin", ref).split(/\s+/)[0], f.oldHead);
    assert.equal(existsSync(f.worktree), false);
  });

  test("a verified replay still detects a remote head changed after publication", (t) => {
    const f = fixture(t);
    const result = f.replay((file, args) => args[2] === "ls-remote" ? `other-head\t${ref}\n` : git(file, args));
    assert.equal(result.outcome, "lease-mismatch", JSON.stringify(result));
    if (result.outcome !== "lease-mismatch") return;
    assert.match(result.reason, /reported success/);
    assert.match(result.reason, /other-head/);
    assert.equal(f.calls.filter(([command]) => command === "push").length, 1);
    assert.equal(existsSync(f.worktree), false);
  });

  test("both sweep callers ledger divergence paths without a strike or conflict escalation", async (t) => {
    const f = fixture(t);
    f.run("cherry-pick", f.oldHead);
    f.commit("branch.txt", "main revised the upstream patch\n");
    f.run("push", "origin", "main");
    const now = Date.now();
    const candidate: OpenPrView = {
      prNumber: 11754, prUrl: "https://github.com/acme/remudero/pull/11754", taskId: "W1-T11754",
      headRefName: branch, headSha: f.oldHead, reviewState: "none", checksState: "none", unmetCriteria: [],
      priorStrikes: 0, lastActivityAt: new Date(now - 15 * 60_000).toISOString(), autoMergeArmed: false,
      mergeState: "dirty", mergeable: false, mergeableState: "dirty",
    };
    for (const route of ["dirty", "stale-red"]) {
      const rows: Record<string, unknown>[] = [];
      let spent = 0;
      const deps: SweepDeps = {
        arm: () => {}, close: () => {}, dispatchFix: () => { spent++; }, escalate: () => { spent++; },
        ledgerPath: join(f.repoDir, "unused-ledger.ndjson"), runId: "replay-proof", now: () => now,
        readLedger: () => [], appendLine: (_path, row) => rows.push(row),
        rebaseDirtyFleetBranch: () => f.replay(),
        readLiveState: pr => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
        readMainRepair: () => ({ sha: f.run("rev-parse", "main"), committedAt: new Date(now - 2 * 60 * 60_000).toISOString() }),
        readStaleRedWorkflowRuns: () => [],
        runStaleRedLocalRoute: () => ({ outcome: "passed", detail: "local route passed" }),
        releaseStaleRed: () => f.replay(),
      };
      const pr = route === "dirty" ? candidate : { ...candidate, reviewState: "success" as const,
        checksState: "red" as const, mergeState: "behind" as const, mergeable: true, mergeableState: "behind",
        priorStrikes: DEFAULT_SWEEP_POLICY.strikeCap,
        ciFailures: [{ name: "comment-load-ratchet", logTail: "fixture failure", conclusion: "FAILURE" as const,
          completedAt: new Date(now - 3 * 60 * 60_000).toISOString() }], redRequiredChecks: ["comment-load-ratchet"] };
      const peer = { ...candidate, prNumber: 11755, prUrl: "https://github.com/acme/remudero/pull/11755",
        headSha: "peer", mergeState: "clean" as const, mergeable: true, mergeableState: "clean",
        checksState: "green" as const, reviewState: "success" as const };
      await runSweep(route === "dirty" ? [pr] : [pr, peer], deps, DEFAULT_SWEEP_POLICY);
      const step = route === "dirty" ? "sweep.dirty_fleet_rebase.replay-diverged" : "sweep.stale_red_redrive.replay-diverged";
      const receipt = rows.find(row => row.step === step);
      assert.ok(receipt, JSON.stringify(rows));
      assert.deepEqual(receipt.paths, ["branch.txt"]);
      assert.match(String(receipt.reason), /lost changes/);
      assert.equal(spent, 0, route);
    }
  });
});
