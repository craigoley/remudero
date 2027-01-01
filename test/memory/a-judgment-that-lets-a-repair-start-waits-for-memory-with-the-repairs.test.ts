// A repair starts only after a judgment of its earlier rounds. The memory queue serves the work nearest a merge first, and that
// judgment waited in the advisory class: behind every repair and every new build. A repair was so held back by a build that the
// same queue puts after it. The judgment now names the class it waits with, as W1-T17259 did for one that holds a merge.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildFixProgressInput } from "#src/lib/fix-progress-judge.js";
import { rankDemand, type WaitingDemand } from "#src/lib/host-memory-priority.js";
import { defaultShadowMemoryPorts } from "#src/lib/host-memory-shadow.js";
import { mountsPath } from "#src/lib/mounts.js";
import { productionFixProgressJudge } from "#src/lib/sweep.js";
import { JUDGE_SHADOW_TRIAL_ID, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2027-01-01T04:00:00.000Z");
const VERDICT = 'FIX_PROGRESS: {"verdict":"continue","reason":"the red shrank"}';
const ROW = "fix_progress_judge:\n  model: haiku\n  effort: low\n  max_turns: 400\n  context_budget: 60000\n";
const SHADOW = "  shadow:\n    deployment: DeepSeek-V4-Flash\n";

/** Every worker start one judgment makes, the real judge asked with a fake spawn. `firstFails` ends the first without a result. */
async function starts(t: TestContext, row: string, firstFails = false): Promise<SpawnWorkerArgs[]> {
  const root = ownedFixtureDir(t, "judge-rank").dir;
  mkdirSync(join(root, ".remudero"), { recursive: true });
  const others = readFileSync(mountsPath(REPO_ROOT), "utf8").replace(/^fix_progress_judge:.*\n(?:[ \t]+.*\n)*/gm, "");
  writeFileSync(mountsPath(root), `${others}\n${row}`);
  const seen: SpawnWorkerArgs[] = [];
  const judge = productionFixProgressJudge({ cwd: root, settingsFile: join(root, "worker.json"), log: () => undefined,
    spawn: async (args) => {
      seen.push(args);
      const failed = firstFails && seen.length === 1;
      return { sessionId: "s", costUsd: 0, numTurns: 1, text: failed ? "" : VERDICT, subtype: failed ? "error_exit_1" : "success",
        provider: "codex", model: "haiku" } as unknown as WorkerResult;
    } });
  const verdict = await judge(buildFixProgressInput({ taskId: "W1-T1", prNumber: 9, headSha: "def5678", currentRed: ["ci"], ledger: [] }));
  assert.equal(verdict?.verdict, "continue");
  return seen;
}

test("a judgment that lets a repair start waits for memory with the repairs, also when it is asked again", async (t) => {
  const asked = await starts(t, ROW, true);
  assert.deepEqual(asked.map((args) => args.memoryRankAs), ["fix", "fix"]);
  assert.deepEqual(asked.map((args) => args.workerClass), [undefined, undefined], "it is still reserved and measured as an advisory start");
});

test("the shadow copy of a repair judgment, which decides nothing, keeps its own place in the memory queue", async (t) => {
  const asked = await starts(t, `${ROW}${SHADOW}`);
  assert.deepEqual(asked.map((args) => [args.routingTrial?.id, args.memoryRankAs]), [[undefined, "fix"], [JUDGE_SHADOW_TRIAL_ID, undefined]]);
});

test("in the queue the daemon uses, a repair judgment goes ahead of new builds and behind reviews, where it stood last before", () => {
  const waiting = (workerClass: WaitingDemand["workerClass"], minutes: number, rankAs?: WaitingDemand["workerClass"]): WaitingDemand =>
    ({ instance: "core", workerClass, waitingSinceMs: NOW - minutes * 60_000, ...(rankAs === undefined ? {} : { rankAs }) });
  const policy = defaultShadowMemoryPorts().priorityPolicy();
  const review = waiting("review", 0), build = waiting("implement", 5), draft = waiting("advisory", 5);
  const before = waiting("advisory", 0), now = waiting("advisory", 0, "fix");
  assert.equal(rankDemand([before, draft, build, review], policy, NOW).at(-1), before);
  assert.deepEqual(rankDemand([now, draft, build, review], policy, NOW), [review, now, build, draft]);
});
