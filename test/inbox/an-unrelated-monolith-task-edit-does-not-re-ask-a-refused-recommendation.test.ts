import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  backfillRecommendations,
  gitRecommendationEvidence,
  readRecommendationSource,
  readRecommendationStore,
  recommendationFor,
  recommendationFingerprint,
  recommendationStorePath,
} from "#src/lib/inbox-recommendation.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PLAN = { planDir: "plan", planMonolith: "plan/tasks.yaml" };
const A = "W1-T5418";
const B = "W1-T6088";
const PROPOSAL = { id: `verify-human:${A}`, summary: "A task is waiting for a ruling." };
const monolith = (titleA = "target task", titleB = "sibling task") =>
  `- id: ${A}\n  title: ${titleA}\n- id: ${B}\n  title: ${titleB}\n`;

function monolithFixture(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "recommendation-monolith-identity" });
  repo.addRemote("origin", "https://github.com/acme/target.git");
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  const commit = (text: string) => {
    writeFileSync(join(repo.dir, PLAN.planMonolith), text);
    repo.git("add", "plan");
    repo.git("commit", "--quiet", "-m", "test: update task records");
    repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  };
  commit(monolith());
  const evidence = gitRecommendationEvidence(async (args) => repo.git(...args), PLAN,
    { repository: "acme/target", checkoutRoot: repo.dir });
  let calls = 0;
  const stateDir = join(repo.dir, "state");
  const tick = () => backfillRecommendations({
    stateDir,
    evidence,
    readProposals: () => [PROPOSAL],
    readLanes: () => ({ [PROPOSAL.id]: "notReady" as const }),
    summarize: async () => { calls += 1; return {}; },
  }, 1);
  return { repo, evidence, commit, stateDir, tick, calls: () => calls };
}

test("W1-T18957 criterion 1: an unrelated monolith task edit does not re-ask a refused recommendation", async (t) => {
  const fixture = monolithFixture(t);
  assert.equal((await fixture.tick()).refused, 1);
  assert.equal(fixture.calls(), 2, "two invalid answers establish the refusal through the real backfill");
  const accepted = { id: `machine-judge:${A}`, summary: "A task is waiting for acceptance." };
  let acceptedCalls = 0;
  const acceptedTick = (max = 1) => backfillRecommendations({
    stateDir: fixture.stateDir,
    evidence: fixture.evidence,
    readProposals: () => [accepted],
    readLanes: () => ({ [accepted.id]: "ready" as const }),
    summarize: async () => {
      acceptedCalls += 1;
      return { action: "keep", text: "Keep the task parked for its existing ruling.",
        why: "The task still needs its existing ruling.", evidence: [A], obsolete: false };
    },
  }, max);
  const store = () => readRecommendationStore(recommendationStorePath(fixture.stateDir));
  const served = () => recommendationFor(accepted, "ready", store(), {}, readRecommendationSource(fixture.stateDir));
  assert.equal((await acceptedTick()).written, 1);
  assert.equal(acceptedCalls, 1);
  assert.equal(served()?.action, "keep", "control: accepted advice is initially served");
  const acceptedBefore = store()[accepted.id]!;
  const before = readRecommendationSource(fixture.stateDir)!;
  assert.equal((await fixture.tick()).refused, 0);
  assert.equal(fixture.calls(), 2);
  const pinned = await fixture.evidence.pin!();

  fixture.commit(monolith("target task", "changed sibling task"));
  assert.equal((await fixture.tick()).refused, 0);
  assert.equal(fixture.calls(), 2, "editing B must not ask the writer about unchanged A again");
  await pinned.assertUnchanged({ taskId: A });
  const after = readRecommendationSource(fixture.stateDir)!;
  assert.notEqual(after.commit, before.commit, "the backfill captured the advanced origin/main");
  assert.equal(after.tasks[A], before.tasks[A]);
  assert.notEqual(after.tasks[B], before.tasks[B], "the sibling's edit is visible in the captured source");
  assert.equal(served()?.action, "keep", "a source refresh after B's edit must still serve A's accepted advice");
  assert.equal(acceptedBefore.recordIdentity, before.tasks[A], "stored advice uses the same task identity as refusals");
  assert.notEqual(after.taskBlobs![A], before.taskBlobs![A], "the source file changed while A retained its identity");
  assert.equal(acceptedBefore.shardBlob, before.taskBlobs![A], "the original file blob remains provenance");
  const unchanged = await acceptedTick();
  assert.equal(unchanged.written, 0);
  assert.equal(unchanged.refused, 0);
  assert.equal(unchanged.dropped, 0);
  assert.equal(acceptedCalls, 1, "unchanged accepted advice is not asked again either");
  assert.deepEqual(store()[accepted.id], acceptedBefore, "a sibling edit preserves the accepted answer");

  fixture.commit(monolith("changed target task", "changed sibling task"));
  assert.equal((await acceptedTick(0)).dropped, 1);
  assert.equal(served(), undefined, "A's own edit invalidates its accepted advice");
  assert.equal((await fixture.tick()).refused, 1);
  assert.equal(fixture.calls(), 4, "A's own edit still re-asks the refused item");
  assert.equal((await acceptedTick()).written, 1);
  assert.equal(acceptedCalls, 2, "A's own edit re-asks the accepted item too");
  assert.equal(served()?.action, "keep");
  assert.notEqual(store()[accepted.id]!.shardBlob, acceptedBefore.shardBlob);
  assert.notEqual(store()[accepted.id]!.recordIdentity, acceptedBefore.recordIdentity);
});

test("an unrelated monolith task edit preserves seeded recommendation identity and serving", async (t) => {
  const fixture = monolithFixture(t);
  const seeded = await backfillRecommendations({
    stateDir: fixture.stateDir, evidence: fixture.evidence,
    readProposals: () => [PROPOSAL], readLanes: () => ({ [PROPOSAL.id]: "notReady" as const }),
    readSeed: () => JSON.stringify({ recommendations: { [PROPOSAL.id]: {
      action: "keep", text: "Keep the task parked.", why: "The task needs its existing ruling.", evidence: [A], obsolete: false,
    } } }),
  }, 1);
  assert.equal(seeded.seeded, 1);
  const stored = readRecommendationStore(recommendationStorePath(fixture.stateDir));
  assert.equal(stored[PROPOSAL.id]!.recordIdentity, readRecommendationSource(fixture.stateDir)!.tasks[A]);
  assert.equal(recommendationFor(PROPOSAL, "notReady", stored, {}, readRecommendationSource(fixture.stateDir))?.action, "keep");

  fixture.commit(monolith("target task", "changed sibling task"));
  const unchanged = await fixture.tick();
  assert.equal(unchanged.written, 0);
  assert.equal(unchanged.dropped, 0);
  assert.equal(fixture.calls(), 0);
  assert.deepEqual(readRecommendationStore(recommendationStorePath(fixture.stateDir)), stored);
  assert.equal(recommendationFor(PROPOSAL, "notReady", stored, {}, readRecommendationSource(fixture.stateDir))?.action, "keep");
});

test("legacy monolith advice refreshes once before sibling edits preserve it", async (t) => {
  const fixture = monolithFixture(t);
  let calls = 0;
  const tick = () => backfillRecommendations({
    stateDir: fixture.stateDir, evidence: fixture.evidence,
    readProposals: () => [PROPOSAL], readLanes: () => ({ [PROPOSAL.id]: "notReady" as const }),
    summarize: async () => {
      calls += 1;
      return { action: "keep", text: "Keep the task parked.", why: "The task needs its existing ruling.", evidence: [A], obsolete: false };
    },
  }, 1);
  assert.equal((await tick()).written, 1);
  const path = recommendationStorePath(fixture.stateDir);
  const store = readRecommendationStore(path);
  const { recordIdentity: _identity, ...legacy } = store[PROPOSAL.id]!;
  legacy.sourceFingerprint = recommendationFingerprint(PROPOSAL, "notReady", legacy.shardBlob);
  writeFileSync(path, JSON.stringify({ [PROPOSAL.id]: legacy }));
  assert.equal(recommendationFor(PROPOSAL, "notReady", readRecommendationStore(path), {}, readRecommendationSource(fixture.stateDir)), undefined);
  assert.equal((await tick()).written, 1, "legacy whole-file advice is refreshed once on upgrade");
  assert.equal(calls, 2);
  assert.equal((await tick()).written, 0);
  fixture.commit(monolith("target task", "changed sibling task"));
  const unchanged = await tick();
  assert.equal(unchanged.written, 0);
  assert.equal(unchanged.dropped, 0);
  assert.equal(calls, 2, "the upgrade refresh does not recur after a sibling edit");
  assert.equal(recommendationFor(PROPOSAL, "notReady", readRecommendationStore(path), {}, readRecommendationSource(fixture.stateDir))?.action, "keep");
});

test("W1-T18957 criterion 2: two monolith tasks in one file carry different identities", async (t) => {
  const { evidence } = monolithFixture(t);
  const pinned = await evidence.pin!();
  const source = await pinned.qualification();
  const records = await pinned.shards();
  assert.deepEqual(source.monolith, [A, B]);
  assert.equal(typeof source.tasks[A], "string");
  assert.equal(typeof source.tasks[B], "string");
  assert.notEqual(source.tasks[A], source.tasks[B]);
  assert.deepEqual(records.get(A), { path: PLAN.planMonolith, blob: source.tasks[A] });
  assert.deepEqual(records.get(B), { path: PLAN.planMonolith, blob: source.tasks[B] });
});

test("W1-T18957 criterion 3: a monolith task whose own record changes is asked again after a refusal", async (t) => {
  const fixture = monolithFixture(t);
  assert.equal((await fixture.tick()).refused, 1);
  assert.equal(fixture.calls(), 2);
  const before = readRecommendationSource(fixture.stateDir)!;
  const pinned = await fixture.evidence.pin!();

  fixture.commit(monolith("changed target task"));
  await assert.rejects(pinned.assertUnchanged({ taskId: A }), /moved from .* during the pass/);
  assert.equal((await fixture.tick()).refused, 1);
  assert.equal(fixture.calls(), 4, "editing A must ask again even with the same proposal and lane");
  const after = readRecommendationSource(fixture.stateDir)!;
  assert.notEqual(after.tasks[A], before.tasks[A]);
  assert.equal(after.tasks[B], before.tasks[B], "only A's record changed");
  assert.equal((await fixture.tick()).refused, 0);
  assert.equal(fixture.calls(), 4, "the changed record's refusal is remembered too");
});

test("W1-T18957 criterion 4: a shard task keeps its own git blob as its identity", async (t) => {
  const fixture = monolithFixture(t);
  const shardPath = `plan/tasks.d/${A}-task.yaml`;
  writeFileSync(join(fixture.repo.dir, shardPath), `- id: ${A}\n  title: shard version\n`);
  fixture.commit(monolith("monolith copy"));
  const pinned = await fixture.evidence.pin!();
  const blob = fixture.repo.git("rev-parse", `origin/main:${shardPath}`);
  const source = await pinned.qualification();
  assert.equal(source.tasks[A], blob);
  assert.deepEqual((await pinned.shards()).get(A), { path: shardPath, blob });
  assert.deepEqual(source.monolith, [B], "the shard takes precedence over its monolith copy");

  fixture.commit(monolith("changed monolith copy"));
  const after = await (await fixture.evidence.pin!()).qualification();
  assert.equal(after.tasks[A], blob);
  assert.equal(after.tasks[B], source.tasks[B], "the unchanged monolith sibling keeps its identity too");
});
