/** W1-T18061: a sealed copy runs in a run child under a run id of its own, and the daemon's orphan sweep killed its live worker. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "#src/lib/config.js";
import { acquireInflightLock, pairedCopyIsLive, pairedCopyLockDir, whilePairedCopyLive } from "#src/lib/inflight-lock.js";
import { trialBuildDispatcher } from "#src/lib/model-trial-builds.js";
import type { PairedAttemptRequest } from "#src/lib/paired-trial.js";
import type { Task } from "#src/lib/plan.js";
import { isPidAlive, killProcessGroup, RUN_ID_ENV, spawnDetachedGroup, workerInstallationScope, workerMarkerEnv } from "#src/lib/worker-containment.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, reviewWorktreeHoldState, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runInflightLockSweepRung } from "#test/helpers/run-task-test.js";

const SLEEPER = ["-e", "setInterval(() => {}, 1000)"];
const RESULT = { type: "result", subtype: "success", is_error: false, result: "REPORT", session_id: "fixture", total_cost_usd: 0.5, num_turns: 1 };

/** The daemon's own orphan sweep over the real process table, run as the daemon is: in another process than the copy's owner. */
function daemonSweep(root: string): { killed: { pid: number; run_id: string }[]; leftAlone: { pid: number; reason: string }[] } {
  const code = `import { orphanSweepRunActive } from "#test/helpers/run-task-test.js";
    import { defaultListCandidates, defaultReadMarkers, killProcessGroup, sweepOrphanWorkers, workerInstallationScope } from "#src/lib/worker-containment.js";
    const report = sweepOrphanWorkers({ expectedScope: workerInstallationScope(process.argv[1]), listCandidates: defaultListCandidates, readMarkers: defaultReadMarkers,
      isRunActive: orphanSweepRunActive("DAEMON-fixture", process.argv[1] + "/state/inflight"), kill: (pid) => killProcessGroup(pid), ledger: () => {} });
    process.stdout.write(JSON.stringify({ killed: report.killed, leftAlone: report.leftAlone.filter((row) => row.reason === "run_active") }));`;
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, root], { cwd: REPO_ROOT, encoding: "utf8" }));
}

/** One sealed copy through the trial's dispatcher and the real `spawnWorker`; only the model behind the CLI is replaced, by `duringWork`. */
async function sealedCopy(t: TestContext, duringWork: (worker: { pid: number; runId: string; root: string }) => void) {
  const { dir: root } = ownedFixtureDir(t, "sealed-copy-sweep");
  const origin = gitRepo({ kind: "sweep-origin" });
  t.after(origin.cleanup);
  writeFileSync(join(origin.dir, "notes.txt"), "base\n");
  origin.git("add", "-A");
  origin.git("commit", "--quiet", "-m", "base");
  const fleet = gitRepo({ cloneFrom: origin.dir, kind: "sweep-fleet" });
  t.after(fleet.cleanup);
  mkdirSync(join(root, "tmp"), { recursive: true });
  const queryFn = (params: { options: Options }) => (async function* () {
    // The containment spawn that `spawnWorker` installed, with the environment it built: a real process, marked as production marks it.
    const { options } = params;
    const child = options.spawnClaudeCodeProcess!({ command: process.execPath, args: SLEEPER, cwd: options.cwd!, env: options.env!,
      signal: new AbortController().signal }) as unknown as { pid: number };
    duringWork({ pid: child.pid, runId: options.env![RUN_ID_ENV]!, root });
    yield RESULT;
  })();
  const spawn = (args: SpawnWorkerArgs) => spawnWorker({ ...args, egress: { mode: "off" }, queryFn: queryFn as never,
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/fake/claude" },
      home: root, exists: () => true, canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }) } });
  const dispatch = trialBuildDispatcher({ task: { id: "W1-T7", title: "marker", repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low",
    origin: "fixture", files: ["notes.txt"], status: "queued", acceptance: [{ claim: "it ships", proof: "grep: BUILT in notes.txt" }] } as unknown as Task,
    config: { claudeBin: "/unused", root, installRoot: REPO_ROOT } as Config, repoDir: fleet.dir, spawn,
    live: { prompt: "build the marker", base: "origin/main" } });
  const attempt = dispatch({ pilotId: "new-vs-old", pairId: "pair-1", taskId: "W1-T7", arm: "candidate", position: 0,
    pin: { provider: "claude", model: "claude-new", effort: "high", billing: "subscription", stackHash: "" }, revisions: {}, stackEvidence: {},
    isolation: { worktree: "fresh-detached", push: false, openPr: false, merge: false } } as unknown as PairedAttemptRequest<string>);
  return { root, attempt: await attempt };
}

test("the daemon's orphan sweep leaves a sealed copy's worker running until the copy ends", async (t) => {
  let seen: { pid: number; runId: string; swept: ReturnType<typeof daemonSweep>; alive: boolean } | undefined;
  const { root, attempt } = await sealedCopy(t, ({ pid, runId, root: at }) => {
    seen = { pid, runId, swept: daemonSweep(at), alive: isPidAlive(pid) };
  });
  assert.ok(seen, "setup: the copy's worker ran");
  assert.match(seen.runId, /^paired-pair-1-candidate-\d+$/, "setup: it runs under an id that no task lock names");
  assert.deepEqual([seen.swept.killed, seen.swept.leftAlone.map((row) => row.pid), seen.alive], [[], [seen.pid], true]);
  assert.equal(attempt.costUsd, 0.5);
  await attempt.cleanup!();

  // Its hold ends with it, so a worker it left behind is swept like any other.
  assert.deepEqual(readdirSync(pairedCopyLockDir(join(root, "state", "inflight"))), []);
  const stray = spawnDetachedGroup({ command: process.execPath, args: SLEEPER, cwd: root, signal: new AbortController().signal,
    env: { ...process.env, ...workerMarkerEnv(seen.runId, "pair-1:candidate", workerInstallationScope(root)) } } as never);
  t.after(() => killProcessGroup(stray.pid));
  assert.deepEqual(daemonSweep(root).killed.map((row) => [row.pid, row.run_id]), [[stray.pid, seen.runId]]);
});

test("a sealed copy whose owner died is no live run, and the lock sweep retires its hold", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "sealed-copy-hold");
  const inflight = join(root, "state", "inflight"), locks = pairedCopyLockDir(inflight);
  await assert.rejects(whilePairedCopyLive(inflight, "paired-a", async () => {
    assert.equal(pairedCopyIsLive(inflight, "paired-a"), true);
    assert.equal(pairedCopyIsLive(inflight, "paired-b"), false);
    assert.equal(pairedCopyIsLive(inflight, "paired-a", () => false), false, "its owner died");
    const [held] = readdirSync(locks);
    const dead = acquireInflightLock(locks, "dead-copy", { run_id: "paired-dead", info: { pid: 99_999_999 } });
    const swept = runInflightLockSweepRung({ root } as never, () => {});
    assert.deepEqual([swept.reaped, swept.live, readdirSync(locks)], [["dead-copy"], [held!.replace(/\.lock$/, "")], [held]]);
    dead.release();
    throw new Error("the copy failed");
  }), /the copy failed/);
  assert.deepEqual(readdirSync(locks), [], "a copy that fails holds nothing");
});

test("a live sealed copy leaves a review checkout's ownership readable", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "sealed-copy-review");
  const checkout = join(root, "worktrees", "review-PR7-1792784104686"), inflight = join(root, "state", "inflight");
  mkdirSync(join(inflight, "review-workers"), { recursive: true });
  await whilePairedCopyLive(inflight, "paired-a", async () => {
    assert.equal(reviewWorktreeHoldState(checkout), "unheld");
    // The control: the same hold among the review claims would keep every review checkout.
    const stranger = acquireInflightLock(join(inflight, "review-workers"), "paired-copy", { run_id: "paired-a" });
    assert.equal(reviewWorktreeHoldState(checkout), "unknown");
    stranger.release();
  });
});
