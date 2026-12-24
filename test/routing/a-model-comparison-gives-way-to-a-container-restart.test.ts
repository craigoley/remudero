/** W1-T18712: on 2026-12-24 a container restart waited 34 minutes for two sealed copies after every ordinary build had given way. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { pauseFilePath } from "#src/lib/fleet-control.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { evaluateModelTrial, MODEL_TRIAL_BUILD_STEP, type ModelTrial } from "#src/lib/model-trial.js";
import { runTrialBuildPair, trialBuildDispatcher, trialBuildOrder } from "#src/lib/model-trial-builds.js";
import type { Task } from "#src/lib/plan.js";
import { recycleYieldSignal } from "#src/lib/recycle-yield.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};
const TASK = { id: "W1-T7", title: "marker", repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low", origin: "fixture",
  files: ["notes.txt"], status: "queued", acceptance: [{ claim: "it ships", proof: "grep: base in notes.txt" }] } as unknown as Task;
const NOW = Date.parse("2026-03-02T00:00:00.000Z");
const RECYCLE = "container recycle (deploy/recycle-container.sh)";
const [FIRST, SECOND] = trialBuildOrder(TRIAL.id, TASK.id);

/** A trial's pair on one host, through its real dispatcher and the real restart signal; `worker` stands in for the model. */
function host(t: TestContext, ownPoll = true) {
  const { dir: root } = ownedFixtureDir(t, "pair-restart");
  const origin = gitRepo({ kind: "pair-restart-origin" });
  t.after(origin.cleanup);
  writeFileSync(join(origin.dir, "notes.txt"), "base\n");
  origin.git("add", "-A");
  origin.git("commit", "--quiet", "-m", "base");
  const fleet = gitRepo({ cloneFrom: origin.dir, kind: "pair-restart-fleet" });
  t.after(fleet.cleanup);
  for (const dir of ["tmp", "state"]) mkdirSync(join(root, dir), { recursive: true });
  const rows: Record<string, unknown>[] = [];
  const spawned: string[] = [];
  const polls = new Set<() => void>();
  return {
    rows, spawned, polls,
    marker: join(root, "state", "model-trials", TRIAL.id, "builds", `${TASK.id}.json`),
    copies: () => (existsSync(join(root, "paired-attempts")) ? readdirSync(join(root, "paired-attempts")) : []),
    pause: (reason: string) => writeFileSync(pauseFilePath(root), JSON.stringify({ reason, requestedAt: "2026-03-02T00:00:00.000Z" })),
    resume: () => rmSync(pauseFilePath(root)),
    tick: () => { for (const poll of [...polls]) poll(); },
    run: (worker: (args: SpawnWorkerArgs) => Promise<Partial<WorkerResult>>) => withLiveWritesAllowed(() => runTrialBuildPair({
      task: TASK, stateDir: join(root, "state"), clock: fixedClock(NOW), trials: () => [TRIAL], availableMib: () => 100,
      capacity: async () => ({ provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }),
      settings: () => ({ effort: "high", reservePercent: 5, memoryFloorMib: 1 }), log: (step, fields) => { rows.push({ step, ...fields }); },
      ...(ownPoll ? { restart: (ended: AbortSignal) => recycleYieldSignal(root, { release: ended,
        clock: { every: (_ms, poll) => (polls.add(poll), () => void polls.delete(poll)) } }) } : {}),
      dispatchAttempt: trialBuildDispatcher({ task: TASK, config: { claudeBin: "/unused", root, installRoot: REPO_ROOT } as Config, repoDir: fleet.dir,
        probeIsolation: () => ({ pushedRef: null, prUrl: null, breach: null }),
        live: { prompt: "build the marker", base: fleet.git("rev-parse", "origin/main") },
        spawn: async (args) => {
          spawned.push(args.model!);
          return { provider: "claude", text: "REPORT", blocks: [], childEnvKeys: [], servedModel: args.model, costUsd: 1.5, ...await worker(args) } as unknown as WorkerResult;
        } }) })),
  };
}
type Arms = Partial<Record<"baseline" | "candidate", Record<string, unknown>>>;

test("W1-T18712 criterion 1: a restart request ends the running copy and starts no second one", async (t) => {
  const f = host(t);
  let ended = false;
  assert.equal(await f.run(async (args) => {
    assert.equal(args.signal?.aborted, false, "the copy runs under a signal that has not fired");
    f.pause(RECYCLE);
    f.tick();
    ended = args.signal!.aborted; // the real worker stops its model process on this signal
    return {};
  }), "refused");
  assert.equal(ended, true, "the running copy is told to end at the next poll");
  assert.deepEqual(f.spawned, [TRIAL.arms[FIRST].modelId], "the second copy never starts");
  assert.equal(f.rows.length, 1);
  const { arms, ...row } = f.rows[0]! as { arms: Arms };
  assert.deepEqual(row, { step: MODEL_TRIAL_BUILD_STEP, trial_id: TRIAL.id, outcome: "skipped", kind: "restart",
    reason: "a container restart was waiting for this pair, so it ended", order: [FIRST, SECOND] });
  assert.deepEqual(Object.keys(arms), [FIRST]);
  assert.deepEqual([arms[FIRST]!.outcome, arms[FIRST]!.cost_usd], ["unmeasurable", 1.5], "what the copy spent is kept");
  assert.deepEqual(f.copies(), [], "the ended copy is removed");
  assert.equal(existsSync(f.marker), true, "a task whose pair was cut short may have an answer to read next time, so it gets no second pair");
  assert.equal(f.polls.size, 0, "the pair stops watching once it has ended");
});

test("W1-T18712: a restart that asks during the second copy ends that one too", async (t) => {
  const f = host(t);
  await f.run(async (args) => {
    if (args.model === TRIAL.arms[SECOND].modelId) { f.pause(RECYCLE); f.tick(); }
    return {};
  });
  const row = f.rows[0]! as { kind: string; arms: Arms };
  assert.deepEqual([f.rows.length, row.kind, row.arms[FIRST]!.outcome, row.arms[SECOND]!.outcome], [1, "restart", "pass", "unmeasurable"]);
});

test("W1-T18712 criterion 2: no pair starts while a restart waits, and the task keeps its turn", async (t) => {
  const f = host(t, false); // the signal every daemon run gets, with nothing injected
  f.pause(RECYCLE);
  assert.equal(await f.run(async () => ({})), "refused");
  assert.deepEqual([f.spawned, f.rows.map(({ kind, reason }) => [kind, reason])], [[], [["restart", "a container restart was waiting, so no copy started"]]]);
  assert.equal(existsSync(f.marker), false);
  f.resume();
  assert.equal(await f.run(async () => ({})), "paired", "the same task gets its pair after the restart");
});

test("W1-T18712 criterion 3: a pair that gave way changes no trial result", async (t) => {
  const f = host(t);
  await f.run(async () => { f.pause(RECYCLE); f.tick(); return {}; });
  const cut = { ts: "2026-03-02T00:00:00.000Z", task_id: TASK.id, ...f.rows[0]! };
  const score = (rows: Record<string, unknown>[]) => evaluateModelTrial(rows, TRIAL, NOW).builds;
  assert.deepEqual(score([cut]), score([]));
  const whole = { ...cut, outcome: "paired", prompt: "live", arms: { baseline: { outcome: "pass" }, candidate: { outcome: "pass" } } };
  assert.notDeepEqual(score([whole]), score([]), "control: a finished pair does change it");
});

test("W1-T18712 invariant: an operator's own pause ends no comparison", async (t) => {
  const f = host(t);
  assert.equal(await f.run(async () => { f.pause("the operator is looking at something"); f.tick(); return {}; }), "paired");
  assert.equal(f.spawned.length, 2);
});
