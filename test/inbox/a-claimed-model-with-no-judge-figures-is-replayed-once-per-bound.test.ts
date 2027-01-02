import assert from "node:assert/strict";
import { test } from "node:test";

import { readBakeoffTrialState, runDeploymentBakeoff, type DeployedModel } from "#src/lib/bakeoff-trigger.js";
import { JUDGE_REPLAY_STALE_DAYS, readJudgeShadowPoolRecord } from "#src/lib/judge-shadow.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const model: DeployedModel = { model: "gpt-oss-120b", billing: "cash", efforts: [], readinessDigest: "row-digest" };
const incumbent = { id: "incumbent", label: "incumbent", model: "sonnet", billing: "subscription" as const, tools: true };
const roles = ["ci-judge"];
const day = 86_400_000;
const bound = JUDGE_REPLAY_STALE_DAYS * day;

async function pass(stateDir: string, now: number): Promise<string[]> {
  const replayed: string[] = [];
  await runDeploymentBakeoff({
    stateDir, deployed: [model], incumbent, judgeReplayRoles: roles,
    clock: { now: () => now, iso: () => new Date(now).toISOString() },
    judgeReplay: async (candidate) => {
      replayed.push(candidate.model);
      return [{ roles, row: { corpus: "all", outcome: "refused", reason: "over-ceiling", sent: 0, rejected: 0,
        median_case_settled_usd: null, settled_usd: 0 } }];
    },
  });
  return replayed;
}

test("W1-T20681 criterion 1: a claimed model with no judge figures is replayed once per staleness bound", async (t) => {
  const { dir } = ownedFixtureDir(t, "judge-replay-missing-figures");
  const started = Date.now();
  const id = `cash:${model.model}`;
  assert.deepEqual(await pass(dir, started), [model.model]);
  assert.deepEqual(readBakeoffTrialState(dir).judgeTrialed, [id]);
  assert.deepEqual(readJudgeShadowPoolRecord(dir).replays, {});
  assert.deepEqual(await pass(dir, started + day), [], "a recent start with no figures still holds the claim");

  const stale = started + bound + day;
  assert.deepEqual(await pass(dir, stale), [model.model], "an old claim with no figures is replayed");
  assert.equal(readBakeoffTrialState(dir).judgeReplayedAt?.[id], new Date(stale).toISOString());
  assert.deepEqual(readJudgeShadowPoolRecord(dir).replays, {});
  assert.deepEqual(await pass(dir, stale + day), [], "the next day is inside the new bound");
  assert.deepEqual(await pass(dir, stale + bound + day), [model.model], "the model is eligible after another bound");
});
