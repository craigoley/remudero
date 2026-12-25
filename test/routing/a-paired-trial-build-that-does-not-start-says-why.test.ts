/** Every task a trial takes for a paired build leaves a ledger row, so a rare pair can be told from a broken one. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { evaluateModelTrial, MODEL_TRIAL_BUILD_STEP, type ModelTrial } from "#src/lib/model-trial.js";
import { runTrialBuildPair, type TrialBuildInput } from "#src/lib/model-trial-builds.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};
const NOW = Date.parse("2026-03-01T01:00:00.000Z");
const weekly = (usedPercent: number): ProviderCapacity => ({ provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent }] });

/** One task's pair over a temp state directory, with every port open unless `over` closes it. */
function pairOf(t: TestContext) {
  const stateDir = join(ownedFixtureDir(t, "trial-build-skips").dir, "state");
  const rows: Row[] = [];
  let copies = 0;
  const input: TrialBuildInput = {
    task: { id: "W1-T7", type: "implement", acceptance: [{ claim: "it ships", proof: "grep: BUILT in notes.txt" }] }, stateDir,
    capacity: async () => weekly(10), settings: () => ({ effort: "high", reservePercent: 5, memoryFloorMib: 1000 }), availableMib: () => 2000,
    clock: fixedClock(NOW), trials: () => [TRIAL], log: (step, fields) => { rows.push({ step, ...fields }); },
    grade: async () => ({ verdict: "pass", reasons: [] }) as never,
    dispatchAttempt: async (request) => {
      copies += 1;
      return { headDir: "/head", headSha: "a".repeat(40), servedModel: request.pin.model, billingMode: "subscription", costUsd: 1,
        pushedRef: null, prUrl: null, breach: null, cleanup: () => {} } as never;
    },
  };
  return { stateDir, rows, copies: () => copies,
    run: (over: Partial<TrialBuildInput> = {}) => withLiveWritesAllowed(() => runTrialBuildPair({ ...input, ...over })) };
}

test("a pair that lacks quota or memory leaves one row that names which, with what was measured", async (t) => {
  const p = pairOf(t);
  const skipped = async (over: Partial<TrialBuildInput>): Promise<Row> => {
    p.rows.length = 0;
    assert.equal(await p.run(over), "refused");
    assert.equal(p.rows.length, 1);
    const { step, trial_id, outcome, ...rest } = p.rows[0]!;
    assert.deepEqual([step, trial_id, outcome], [MODEL_TRIAL_BUILD_STEP, TRIAL.id, "skipped"]);
    return rest;
  };
  assert.deepEqual(await skipped({ capacity: async () => weekly(97) }),
    { kind: "quota", reason: "Claude's subscription has no room for a comparison beside ordinary work", headroom_percent: 3 });
  for (const capacity of [async () => undefined, async () => ({ ...weekly(10), readable: false, windows: [] })]) {
    assert.deepEqual(await skipped({ capacity }),
      { kind: "quota", reason: "Claude's subscription headroom could not be read", headroom_percent: null }, "an unread quota is not called a full one");
  }
  assert.deepEqual(await skipped({ availableMib: () => 1999 }),
    { kind: "memory", reason: "too little free memory for a copy and the next live start", available_mib: 1999, needed_mib: 2000 });
  assert.equal(p.copies(), 0);
});

test("a pair stopped by an error, or already built, leaves a row that says so", async (t) => {
  const p = pairOf(t);
  assert.equal(await p.run({ settings: () => { throw new Error("no mounts"); } }), "refused");
  assert.equal(await p.run(), "paired");
  assert.equal(await p.run(), "refused");
  assert.deepEqual(p.rows.map(({ outcome, kind, reason }) => [outcome, kind, reason]), [["skipped", "fault", "no mounts"],
    ["paired", undefined, undefined], ["skipped", "repeat", "the task already has its pair"]]);
  assert.equal(await p.run({ log: () => { throw new Error("disk full"); } }), "refused", "a ledger that fails never reaches dispatch");
  const untried = pairOf(t);
  assert.equal(await untried.run({ trials: () => { throw new Error("no trials file"); } }), "refused");
  assert.equal(untried.rows[0]!.trial_id, null, "an error before a trial is drawn names none");
});

test("a skipped pair uses up nothing and scores nothing: the task's next dispatch still builds the one that counts", async (t) => {
  const p = pairOf(t);
  await p.run({ availableMib: () => 0 });
  assert.ok(!existsSync(join(p.stateDir, "model-trials")), "a skip does not take the task's one pair");
  assert.equal(await p.run(), "paired");
  assert.equal(p.copies(), 2);
  const at = new Date(NOW).toISOString();
  const builds = (rows: Row[]) => evaluateModelTrial(rows.map((row) => ({ ...row, ts: at, task_id: "W1-T7" })), TRIAL, NOW + 1).builds;
  assert.deepEqual(builds(p.rows), builds(p.rows.slice(1)), "the skip row changes no count");
  assert.equal(builds(p.rows)!.bothRight, 1);
});
