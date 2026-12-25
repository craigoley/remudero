/** The committed trial record: each trial compares two models the mounts table would really route its capability to. */
import assert from "node:assert/strict";
import test from "node:test";

import { trialRecordFor } from "#src/lib/model-adoption-gardener.js";
import { readModelTrials } from "#src/lib/model-trial.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("every registered trial compares two models of its own capability's ladder", () => {
  const { claude, claudeCandidates } = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  const registered = readModelTrials(REPO_ROOT).map(({ id, capability }) => `${capability}: ${id}`);
  for (const trial of ["frontier: opus-5-6-vs-5-5", "balanced: sonnet-5-6-vs-5-5", "balanced: sonnet-5-6-low-vs-5-5"]) assert.ok(registered.includes(trial), `${trial} is registered`);
  // A closed record names a model that has left the ladder.
  const trials = readModelTrials(REPO_ROOT).filter(({ closed }) => closed !== true);
  // A spawn takes the first record of its capability, so a newer trial listed after an older one would never get a task, unless it says it waits.
  for (const [i, { id, capability, startedOn, after }] of trials.entries()) {
    const older = trials.slice(0, i).find((trial) => trial.capability === capability && trial.startedOn <= startedOn && trial.id !== after);
    assert.equal(older?.id, undefined, `${id} is listed after an older ${capability} trial`);
  }
  for (const { id, capability, arms } of trials) for (const { modelId } of Object.values(arms)) {
    assert.equal(claude[modelId], capability, `${id}: ${modelId} is not a ${capability} model`);
    assert.ok(claudeCandidates![capability]!.includes(modelId), `${id}: ${modelId} is not on the ${capability} ladder`);
  }
});

test("trials registered from 2026-12-24 on carry the operator's cost limit, and the two that ran before keep the shared ceiling", () => {
  const trials = readModelTrials(REPO_ROOT);
  const limits = Object.fromEntries(trials.map(({ id, decision }) => [id, decision.clearlyBetterMaxCostRatio]));
  assert.deepEqual([limits["sonnet-5-6-low-vs-5-5"], limits["opus-5-6-vs-5-5"], limits["sonnet-5-6-vs-5-5"]], [3, undefined, undefined]);
  // The adoption gardener copies an older trial's rules into a new one, and the limit does not depend on that one having it.
  for (const capability of ["frontier", "balanced"]) {
    const started = trialRecordFor({ model: "claude-next", incumbent: "claude-now", capability }, trials, "2027-06-01");
    assert.equal(started.decision.clearlyBetterMaxCostRatio, 3, capability);
  }
});
