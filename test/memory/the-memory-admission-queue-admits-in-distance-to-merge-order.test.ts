// W1-T15398 — the memory admission queue admits waiting starts nearest-to-merge first: the default ports rank by
// MERGE_DISTANCE_PRIORITY_PROPOSAL, the order W1-T15397 recorded in shadow for 24 h. Aging is unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  HOST_MEMORY_PRIORITY_PROPOSAL, MERGE_DISTANCE_PRIORITY_PROPOSAL, rankDemand, type WaitingDemand,
} from "#src/lib/host-memory-priority.js";
import { defaultShadowMemoryPorts } from "#src/lib/host-memory-shadow.js";

const NOW = Date.parse("2026-12-02T20:00:00.000Z");
const MIN = 60_000;
const waiting = (workerClass: WaitingDemand["workerClass"], minutes: number): WaitingDemand =>
  ({ instance: "state2", workerClass, waitingSinceMs: NOW - minutes * MIN });
const classes = (ranked: readonly WaitingDemand[]): string[] => ranked.map((d) => d.workerClass);

test("W1-T15398 criterion 1: the default admission policy ranks a fix before an advisory start and a build before a garden", () => {
  const policy = defaultShadowMemoryPorts().priorityPolicy();
  assert.equal(policy, MERGE_DISTANCE_PRIORITY_PROPOSAL, "every memory admission ranks by the distance-to-merge weights");
  // Equal waits: the fix that unblocks a red head goes before the advisory lane, the build before the garden.
  assert.deepEqual(classes(rankDemand([waiting("advisory", 5), waiting("fix", 5)], policy, NOW)), ["fix", "advisory"]);
  assert.deepEqual(classes(rankDemand([waiting("garden", 5), waiting("implement", 5)], policy, NOW)), ["implement", "garden"]);
  // The pair the shadow saw most (advisory ahead of fix, 30 of 88 rows): an advisory start five minutes older no
  // longer heads the queue, as it did under the policy it replaces.
  const measured = [waiting("advisory", 10), waiting("fix", 5)];
  assert.deepEqual(classes(rankDemand(measured, HOST_MEMORY_PRIORITY_PROPOSAL, NOW)), ["advisory", "fix"], "positive control");
  assert.deepEqual(classes(rankDemand(measured, policy, NOW)), ["fix", "advisory"]);
});

test("W1-T15398 criterion 2: aging still lets a long-waiting advisory start outrank a newer fix", () => {
  const policy = defaultShadowMemoryPorts().priorityPolicy();
  // The guard is about the NEW default: the distance weights keep the aging every waiter relies on.
  assert.equal(policy, MERGE_DISTANCE_PRIORITY_PROPOSAL, "the aged order is read from the distance-to-merge default");
  assert.equal(policy.agingPerMinute, HOST_MEMORY_PRIORITY_PROPOSAL.agingPerMinute, "the aging rate is unchanged");
  // advisory 1 x (1 + 0.05 x 120) = 7 beats fix 3 x (1 + 0.05 x 10) = 4.5: nothing starves, whatever its class.
  assert.deepEqual(classes(rankDemand([waiting("fix", 10), waiting("advisory", 120)], policy, NOW)), ["advisory", "fix"]);
  // A garden waiting long enough outranks a fresh review too.
  assert.deepEqual(classes(rankDemand([waiting("review", 0), waiting("garden", 180)], policy, NOW)), ["garden", "review"]);
});
