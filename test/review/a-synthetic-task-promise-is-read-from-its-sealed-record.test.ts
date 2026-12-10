import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mineSyntheticTasksFromGoldenCorpus, type GoldenCorpusItem } from "#src/lib/golden-corpus.js";
import { observePromisedFollowUps } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const SHARD = "plan/tasks.d/W1-T9100-a-fix.yaml";
const shardWith = (promise: string): string => [
  "- id: W1-T9100",
  "  title: a fix",
  "  design: |",
  "    Follow-up tasks this record files:",
  `    - ${promise}`,
  "",
].join("\n");

function mergedFixture(shardPath: string | undefined) {
  const repo = gitRepo({ kind: "synthetic-promises" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, "feature.txt"), "broken\n");
  writeFileSync(join(repo.dir, SHARD), shardWith("old promise"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "base");
  writeFileSync(join(repo.dir, "feature.txt"), "fixed\n");
  writeFileSync(join(repo.dir, SHARD), shardWith("pinned promise"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "feat: fix W1-T9100", "-m", "Remudero-Task: W1-T9100");
  const mergedSha = repo.git("rev-parse", "HEAD");
  const item: GoldenCorpusItem = {
    taskId: "W1-T9100", baseSha: repo.git("rev-parse", "HEAD^"), headSha: mergedSha,
    mergedAt: "2026-09-28T00:00:00.000Z", creditSource: "trailer",
    proofs: [{ claim: "the feature works", proof: "unit test: test/feature.test.ts", holdout: true }],
    ...(shardPath ? { shardPath } : {}),
    freshness: { ageDays: 1 }, heldOut: true,
  };
  const mine = () => mineSyntheticTasksFromGoldenCorpus([item], {
    repoDir: repo.dir, mainRef: "HEAD",
    execProof: (_proof, cwd) => (readFileSync(join(cwd, "feature.txt"), "utf8").trim() === "fixed" ? "pass" : "fail"),
  });
  return { repo, mergedSha, mine };
}

const noShardRead = async (): Promise<string> => { throw new Error("a synthetic task must read no shard"); };

test("W1-T15069 criterion 1: a synthetic task reads its promised follow-ups from its sealed record", async () => {
  const { mine } = mergedFixture(SHARD);
  const record = mine().kept[0]!;
  const observation = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), task: { id: record.id, sourcePath: SHARD }, synthetic: record, runGit: noShardRead,
  });
  assert.deepEqual(observation, { state: "complete", planRecords: [],
    promised: [{ path: SHARD, text: "pinned promise", taskId: record.id }] });
});

test("W1-T15069 criterion 2: a sealed record for another task is refused, not read", async () => {
  const { mine } = mergedFixture(SHARD);
  const record = mine().kept[0]!;
  const observation = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), task: { id: "W1-T9999" }, synthetic: record, runGit: noShardRead,
  });
  assert.equal(observation.state, "unknown");
  const unpinned = mergedFixture(undefined).mine().kept[0]!;
  assert.equal(unpinned.promises, undefined);
  const unknown = await observePromisedFollowUps({
    diff: "", headSha: "0".repeat(40), task: { id: unpinned.id }, synthetic: unpinned, runGit: noShardRead,
  });
  assert.equal(unknown.state, "unknown");
});

test("W1-T15069 criterion 3: a sealed synthetic record pins its promises at the merged sha", () => {
  const { repo, mine } = mergedFixture(SHARD);
  writeFileSync(join(repo.dir, SHARD), shardWith("edited later"));
  repo.git("add", "-A");
  repo.git("commit", "-m", "plan: later shard edit");
  const record = mine().kept[0]!;
  assert.deepEqual(record.promises, [{ path: SHARD, text: "pinned promise" }]);
  assert.ok(Object.isFrozen(record.promises));
  // a shard unreadable at the merged sha is unknown, not an empty list
  const missing = mergedFixture("plan/tasks.d/W1-T0000-absent.yaml").mine().kept[0]!;
  assert.equal(missing.promises, undefined);
});
