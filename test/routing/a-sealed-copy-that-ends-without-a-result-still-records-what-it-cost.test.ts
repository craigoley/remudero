/** W1-T18062: the first live pairs were lost after their workers were paid for, and their ledger rows said nothing of the cost. */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { ModelTrial } from "#src/lib/model-trial.js";
import { runTrialBuildPair, trialBuildDispatcher } from "#src/lib/model-trial-builds.js";
import type { SealedPairedAttemptOptions } from "#src/lib/paired-trial.js";
import type { Task } from "#src/lib/plan.js";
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

/** One pair through the trial's real dispatcher; `worker` and `probeIsolation` stand in for the model and the check after it. */
async function pairRow(t: TestContext, worker: (args: SpawnWorkerArgs) => Promise<Partial<WorkerResult>>, probeIsolation: SealedPairedAttemptOptions["probeIsolation"]) {
  const { dir: root } = ownedFixtureDir(t, "lost-copy-cost");
  const origin = gitRepo({ kind: "lost-copy-origin" });
  t.after(origin.cleanup);
  writeFileSync(join(origin.dir, "notes.txt"), "base\n");
  origin.git("add", "-A");
  origin.git("commit", "--quiet", "-m", "base");
  const fleet = gitRepo({ cloneFrom: origin.dir, kind: "lost-copy-fleet" });
  t.after(fleet.cleanup);
  mkdirSync(join(root, "tmp"), { recursive: true });
  const rows: Record<string, unknown>[] = [];
  await withLiveWritesAllowed(() => runTrialBuildPair({ task: TASK, stateDir: join(root, "state"), clock: fixedClock(Date.parse("2026-03-02T00:00:00.000Z")),
    capacity: async () => ({ provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }), trials: () => [TRIAL],
    settings: () => ({ effort: "high", reservePercent: 5, memoryFloorMib: 1 }), availableMib: () => 100, log: (_step, fields) => { rows.push(fields); },
    dispatchAttempt: trialBuildDispatcher({ task: TASK, config: { claudeBin: "/unused", root, installRoot: REPO_ROOT } as Config, repoDir: fleet.dir, probeIsolation,
      live: { prompt: "build the marker", base: fleet.git("rev-parse", "origin/main") },
      spawn: async (args) => ({ provider: "claude", text: "REPORT", blocks: [], childEnvKeys: [], servedModel: args.model, ...await worker(args) }) as unknown as WorkerResult }) }));
  assert.equal(rows.length, 1, "setup: the pair wrote its row");
  assert.deepEqual(readdirSync(join(root, "paired-attempts")), [], "a lost copy is still removed");
  return rows[0]!.arms as Record<"baseline" | "candidate", Record<string, unknown>>;
}
const facts = (arm: Record<string, unknown>) => [arm.outcome, arm.served_model, arm.cost_usd, arm.reason];

test("a sealed copy that is lost after its worker ended records its cost and served model, and stays ungraded", async (t) => {
  const arms = await pairRow(t, async (args) => ({ costUsd: args.model === "claude-new" ? 1.25 : 2.5 }), () => { throw new Error("stdout maxBuffer length exceeded"); });
  const reason = "the attempt could not finish: stdout maxBuffer length exceeded";
  assert.deepEqual([facts(arms.candidate), facts(arms.baseline)], [["unmeasurable", "claude-new", 1.25, reason], ["unmeasurable", "claude-old", 2.5, reason]]);
});

test("a sealed copy whose worker never reported a cost records none", async (t) => {
  const arms = await pairRow(t, async () => { throw new Error("terminated by signal SIGKILL"); }, undefined);
  for (const arm of [arms.candidate, arms.baseline])
    assert.deepEqual(facts(arm), ["unmeasurable", null, null, "the attempt could not finish: terminated by signal SIGKILL"], "unknown is not zero");
});
