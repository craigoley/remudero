import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  landCiLearningShards,
  landCiLearningShardsAsync,
  type LandCiLearningShardsOptions,
} from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { ciLearningRecordVerdict, ciLearningShardYaml, type CiLearningShardDraft } from "#src/lib/measurement-cadence.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ORIGIN = "ci-learning:4321:ci-gate";
const draft: CiLearningShardDraft = {
  findingId: ORIGIN,
  title: "teach the ci gate its repaired failure shape",
  gate: "ci-gate",
  pr: 4321,
  prs: [4321],
  repairFiles: ["src/lib/x.ts"],
  dominantRepairFiles: [{ file: "src/lib/x.ts", prs: 1 }],
  action: "gate",
  author_class: "machine",
  verify: "human",
  remedySurface: "test",
};

/** A real checkout of a bare origin with an empty plan, a state root, and a gh that opens one PR. */
function fixture(t: TestContext): { checkout: string; deps: LandCiLearningShardsOptions; minted: () => number } {
  const bare = gitRepo({ bare: true, kind: "ops-origins-origin" });
  const seed = gitRepo({ seedCommit: true, kind: "ops-origins-seed" });
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), "[]\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: add plan fixture");
  seed.addRemote("origin", bare.dir);
  seed.git("push", "--quiet", "origin", "main");
  const checkout = gitRepo({ cloneFrom: bare.dir, kind: "ops-origins-checkout" });
  checkout.git("config", "user.name", "remudero fixture");
  checkout.git("config", "user.email", "fixture@remudero.invalid");
  const stateRoot = mkdtempSync(join(tmpdir(), "rmd-ops-origins-state-"));
  t.after(() => {
    for (const repo of [bare, seed, checkout]) repo.cleanup();
    rmSync(stateRoot, { recursive: true, force: true });
  });
  let mints = 0;
  return {
    checkout: checkout.dir,
    minted: () => mints,
    deps: {
      stateRoot,
      planOrigins: [],
      mintTaskId: () => `W1-T${9001 + mints++}`,
      renderShard: ciLearningShardYaml,
      recordVerdict: ciLearningRecordVerdict,
      gh: (args) => (args[1] === "create" ? "https://github.com/o/r/pull/1\n" : args[1] === "list" ? "[]" : ""),
    },
  };
}

test("an ops-only origin is skipped as already filed by the landing", async (t) => {
  const { checkout, deps, minted } = fixture(t);
  const opts = { ...deps, opsOrigins: [ORIGIN] };
  const expected = { filed: [], skipped: [ORIGIN], refused: [] };

  assert.deepEqual(await withLiveWritesAllowed(() => landCiLearningShards([draft], checkout, opts)), expected);
  const { planPrPreflight: _unused, ...asyncOpts } = opts;
  assert.deepEqual(await withLiveWritesAllowed(() => landCiLearningShardsAsync([draft], checkout, asyncOpts)), expected);
  assert.equal(minted(), 0, "a held finding takes no task id");
});

test("a planOrigins entry is still skipped as already filed", async (t) => {
  const { checkout, deps, minted } = fixture(t);
  const result = await withLiveWritesAllowed(() =>
    landCiLearningShards([draft], checkout, { ...deps, planOrigins: [ORIGIN], opsOrigins: ["ci-learning:1:other"] }),
  );
  assert.deepEqual(result, { filed: [], skipped: [ORIGIN], refused: [] });
  assert.equal(minted(), 0);
});

test("with no opsOrigins the landing files a finding it does not hold", async (t) => {
  const { checkout, deps, minted } = fixture(t);
  const result = await withLiveWritesAllowed(() => landCiLearningShards([draft], checkout, deps));
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.filed.map((shard) => shard.taskId), ["W1-T9001"]);
  assert.equal(minted(), 1);
});
