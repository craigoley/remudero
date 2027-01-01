// A triage round clears the trees and branches of ended runs before it cuts its own, and it runs inside the daemon. Each
// `git worktree remove` of the blocking prune stopped the daemon's loop, for seconds on a busy host.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pruneStaleRuns, pruneStaleRunsAsync, runLockPath, worktreeBasePath } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const DEAD_PID = 999_999;
const onlyThisProcessLives = (pid: number): boolean => pid === process.pid;
const lock = (pid: number): string => JSON.stringify({ pid, runId: "r", startedAt: "2026-01-01T00:00:00.000Z" });

/** A checkout with one tree of each kind a prune meets, and a run branch that no tree holds. */
function busy(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "prune-subject" });
  const root = realpathSync(ownedFixtureDir(t, "prune-trees").dir);
  const tree = (branch: string, pid?: number): string => {
    const path = join(root, branch);
    repo.git("worktree", "add", "-q", "-b", branch, path);
    if (pid !== undefined) writeFileSync(runLockPath(path), lock(pid));
    return path;
  };
  const trees = {
    dead: tree("run-dead", DEAD_PID),
    fresh: tree("run-fresh"),
    live: tree("run-live", process.pid),
    other: tree("topic"),
  };
  writeFileSync(worktreeBasePath(trees.dead), "{}");
  repo.git("branch", "run-leftover");
  return { repo, root, trees };
}

test("a prune that waits for git removes and keeps the same trees and branches as the blocking one", async (t) => {
  const opts = { graceMs: 60_000, isPidAlive: onlyThisProcessLives };
  const outcome = (at: ReturnType<typeof busy>, summary: ReturnType<typeof pruneStaleRuns>) => {
    const named = (paths: readonly string[]): string[] => paths.map((path) => path.slice(at.root.length + 1)).sort();
    return {
      removed: named(summary.worktrees), skipped: named(summary.skipped), branches: [...summary.branches].sort(), configLock: summary.configLock,
      trees: Object.values(at.trees).map((path) => existsSync(path)),
      records: [runLockPath(at.trees.dead), worktreeBasePath(at.trees.dead), runLockPath(at.trees.live)].map((path) => existsSync(path)),
      heads: at.repo.git("for-each-ref", "--format=%(refname:short)", "refs/heads"),
    };
  };
  const blocking = busy(t);
  const waiting = busy(t);
  const want = outcome(blocking, pruneStaleRuns(blocking.repo.dir, blocking.root, opts));
  assert.deepEqual(outcome(waiting, await pruneStaleRunsAsync(waiting.repo.dir, waiting.root, opts)), want);
  assert.deepEqual([want.removed, want.skipped, want.branches], [["run-dead"], ["run-fresh", "run-live"], ["run-dead", "run-leftover"]]);
  assert.deepEqual([want.trees, want.records], [[false, true, true, true], [false, false, true]]);
});

test("a prune that waits for git lets the loop run and starts no blocking git", async (t) => {
  const { repo, root } = busy(t);
  let blockingStarts = 0;
  const count = <F extends (...args: never[]) => unknown>(real: F): F =>
    ((...args: Parameters<F>) => { blockingStarts++; return real(...args); }) as F;
  const execFile = t.mock.method(childProcess, "execFileSync", count(childProcess.execFileSync));
  const spawn = t.mock.method(childProcess, "spawnSync", count(childProcess.spawnSync));
  syncBuiltinESMExports();
  let turns = 0;
  let counting = true;
  const turn = (): void => { turns++; if (counting) setImmediate(turn); };
  setImmediate(turn);
  try {
    const summary = await pruneStaleRunsAsync(repo.dir, root, { isPidAlive: onlyThisProcessLives });
    assert.equal(summary.worktrees.length, 2);
  } finally {
    counting = false;
    execFile.mock.restore();
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(blockingStarts, 0);
  assert.ok(turns > 10, `the loop turned ${turns} times`);
});

test("a tree that a run takes while the prune waits for git is kept", async (t) => {
  const repo = gitRepo({ scope: t, kind: "prune-race" });
  const root = realpathSync(ownedFixtureDir(t, "prune-race-trees").dir);
  const [first, second] = ["run-a", "run-b"].map((branch) => {
    repo.git("worktree", "add", "-q", "-b", branch, join(root, branch));
    writeFileSync(runLockPath(join(root, branch)), lock(DEAD_PID));
    return join(root, branch);
  });
  const summary = await pruneStaleRunsAsync(repo.dir, root, {
    isPidAlive: (pid) => {
      // The prune has judged the first tree. Before it reaches the second, a live run takes that one.
      setImmediate(() => writeFileSync(runLockPath(second!), lock(process.pid)));
      return onlyThisProcessLives(pid);
    },
  });
  assert.deepEqual([summary.worktrees, summary.skipped, summary.branches], [[first], [second], ["run-a"]]);
  assert.ok(existsSync(second!));
});
