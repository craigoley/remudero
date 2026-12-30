import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { measurePrBaseDistance, recordLocalPrBaseDistance, recordPrBaseDistance, WorktreeBaseStaleError, worktreeAdd } from "#src/lib/worker.js";

// W1-T405: a run-task dispatch on a stale worktree base used to be detected only AFTER
// recon, implement, and commit had all run, by the out-of-scope scope guard -- which then
// named the RAREST of several causes that produce the identical diff shape ("a forged
// merge-base") rather than the actual, far more likely one (the base was simply behind).
// `worktreeAdd` (lib/worker.ts) is the single function every run-task dispatch path calls
// BEFORE any worker (recon/implement/commit) ever spawns, so asserting base currency there
// makes "refuses before any worker runs" true structurally, for free.
//
// The mechanism that lets a base go stale despite `worktreeAdd`'s own fail-closed `git
// fetch` is, per the task's own rationale, UNMEASURED -- so these tests simulate it the
// only honest way available: injecting the independent remote-head read, never faking the
// fetch/worktree-add themselves, which run for real against a real local git repo.

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedClone(clone: string): void {
  mkdirSync(clone, { recursive: true });
  execFileSync("git", ["-C", clone, "init", "--quiet", "--initial-branch", "main"]);
  execFileSync("git", ["-C", clone, "config", "user.email", "probe@example.invalid"]);
  execFileSync("git", ["-C", clone, "config", "user.name", "probe"]);
  writeFileSync(join(clone, "seed.txt"), "x\n");
  execFileSync("git", ["-C", clone, "add", "-A"]);
  execFileSync("git", ["-C", clone, "commit", "--no-verify", "--quiet", "-m", "chore: seed"]);
  // `worktreeAdd` fetches origin; point it at itself so that fetch (and the default
  // ls-remote) are both local no-ops, same convention as worktree-node-modules.test.ts.
  execFileSync("git", ["-C", clone, "remote", "add", "origin", clone]);
  execFileSync("git", ["-C", clone, "fetch", "origin", "--quiet"]);
}

test("worktreeAdd REFUSES (throws WorktreeBaseStaleError) when the base it just created is behind an independently-read remote head", () => {
  const root = tmp("rmd-wt-stale-");
  const clone = join(root, "clone");
  const wt = join(root, "wt");
  try {
    seedClone(clone);
    assert.throws(
      () =>
        worktreeAdd(clone, wt, "run-stale-probe", "origin/main", {
          // Simulates the unmeasured failure mode the task's rationale describes: the
          // fetch exits zero, but an independent read of the remote disagrees with the
          // base the worktree was actually cut from.
          readRemoteHead: () => "0000000000000000000000000000000000000000",
        }),
      (e: unknown) => e instanceof WorktreeBaseStaleError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the refusal names being BEHIND -- never the scope guard's rarer 'forged merge-base' cause", () => {
  const root = tmp("rmd-wt-stale-msg-");
  const clone = join(root, "clone");
  const wt = join(root, "wt");
  try {
    seedClone(clone);
    try {
      worktreeAdd(clone, wt, "run-stale-probe-2", "origin/main", {
        readRemoteHead: () => "1111111111111111111111111111111111111111",
      });
      assert.fail("expected worktreeAdd to throw");
    } catch (e) {
      assert.ok(e instanceof WorktreeBaseStaleError);
      const message = (e as Error).message;
      assert.match(message, /behind/i, "must name the observed condition: behind");
      assert.doesNotMatch(message, /forged/i, "must never assert the rarer forged-merge-base cause");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T18983 criterion 6: a stale base at worktree creation still throws before any worker runs", () => {
  const root = tmp("rmd-wt-stale-order-");
  const clone = join(root, "clone");
  const wt = join(root, "wt");
  try {
    seedClone(clone);
    let reachedCaller = false;
    try {
      worktreeAdd(clone, wt, "run-stale-probe-3", "origin/main", {
        readRemoteHead: () => "2222222222222222222222222222222222222222",
      });
      reachedCaller = true; // would mean the caller could now proceed to spawn a worker
    } catch (error) {
      assert.ok(error instanceof WorktreeBaseStaleError);
    }
    assert.equal(reachedCaller, false, "a worker must never be reachable once the base is stale");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const headSha = "worker-head";
const baseSha = "observed-main";

test("W1-T18983 criterion 2: a head three commits behind origin/main reports behind 3 and the base it measured", async (t) => {
  const repo = gitRepo({ scope: t });
  const head = repo.git("rev-parse", "HEAD");
  for (let i = 1; i <= 3; i++) repo.git("commit", "--allow-empty", "-m", `main advance ${i}`);
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);

  const pr = { pr_url: "https://github.com/acme/project/pull/1", branch: "run-fixture", head_sha: head };
  const rows: unknown[] = [];
  await recordLocalPrBaseDistance(repo.dir, pr, (step, fields) => rows.push({ step, ...fields }));
  assert.deepEqual(rows, [{ step: "pr.base_behind", ...pr, behind: 3, base_sha: base }]);
});

test("W1-T18983 criterion 3: a head level with origin/main reports behind 0", async () => {
  const distance = await measurePrBaseDistance(headSha, () => headSha, (head, base) => {
    assert.equal(head, base);
    return 0;
  });
  assert.deepEqual(distance, { behind: 0, base_sha: headSha, head_sha: headSha });
});

test("W1-T18983 criterion 4: an unreadable origin/main writes pr.base_unmeasured and never throws", async () => {
  const rows: unknown[] = [];
  const pr = { pr_url: "https://github.com/acme/project/pull/1", branch: "run-fixture", head_sha: headSha };
  await recordPrBaseDistance(pr, () => baseSha, async () => {
    throw new Error("git rev-list could not read the base commit");
  }, (step, fields) => rows.push({ step, ...fields }));
  assert.deepEqual(rows, [{
    step: "pr.base_unmeasured", ...pr, base_sha: baseSha, error: "Error: git rev-list could not read the base commit",
  }]);
});

test("W1-T18983 criterion 5: the measurement reads only the injected count and never gates the PR open", async () => {
  const calls: string[] = [];
  const distance = await measurePrBaseDistance(headSha, () => {
    calls.push("resolve local base");
    return baseSha;
  }, () => {
    calls.push("count local commits");
    return 99;
  });
  assert.deepEqual(calls, ["resolve local base", "count local commits"]);
  assert.deepEqual(distance, { behind: 99, base_sha: baseSha, head_sha: headSha });
});
