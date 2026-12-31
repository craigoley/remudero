import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// @ts-expect-error The manifest runner is plain .mjs and has no declaration file.
import * as tiers from "#scripts/test-tier-manifest.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CLOCK_DRIFT = "test/infra/the-fifteen-clock-drift-suites-pass-a-seven-day-shift.test.ts";
/** W1-T18704 moved the longest whole-suite runs of that file here; they need a shard of their own as much. */
const CLOCK_DRIFT_WHOLE = "test/infra/the-longest-clock-drift-suites-pass-whole-at-the-sweep-shift.test.ts";

test("W1-T16917 criterion 1: the clock-drift suite is packed alone in its slow shard", () => {
  const manifest = tiers.loadManifest(join(REPO_ROOT, "scripts/test-tier-manifest.json"));
  const { count } = tiers.slowTierShardPlan(manifest);
  const { slow } = tiers.tierFiles(Object.keys(manifest.files), manifest);
  const shards: string[][] = tiers.balanceSlowFilesByDuration(slow, manifest, count);
  assert.deepEqual(shards.find(files => files.includes(CLOCK_DRIFT)), [CLOCK_DRIFT]);
  assert.deepEqual(shards.flat().sort(), slow.sort());
  assert.deepEqual(tiers.mergeDurations(manifest, { [CLOCK_DRIFT]: 0 }).isolatedSlowFiles, [CLOCK_DRIFT, CLOCK_DRIFT_WHOLE]);
  assert.deepEqual(tiers.foldDurationsEwma(manifest, {}).isolatedSlowFiles, [CLOCK_DRIFT, CLOCK_DRIFT_WHOLE]);
});

test("W1-T18704 criterion 3: each half of the clock-drift suite is packed alone in a slow shard", () => {
  const manifest = tiers.loadManifest(join(REPO_ROOT, "scripts/test-tier-manifest.json"));
  const { slow } = tiers.tierFiles(Object.keys(manifest.files), manifest);
  const shards: string[][] = tiers.balanceSlowFilesByDuration(slow, manifest, tiers.slowTierShardPlan(manifest).count);
  for (const file of [CLOCK_DRIFT, CLOCK_DRIFT_WHOLE]) {
    assert.ok(existsSync(join(REPO_ROOT, file)), `${file} exists`);
    assert.deepEqual(shards.find(files => files.includes(file)), [file]);
  }
});

test("W1-T16917 criterion 2: the other slow files are packed by duration as before", () => {
  const files = { "test/a.test.ts": 12, "test/b.test.ts": 4, "test/c.test.ts": 7, [CLOCK_DRIFT]: 20 };
  const manifest = { thresholdMs: 2, files, isolatedSlowFiles: [CLOCK_DRIFT] };
  const regular = Object.keys(files).filter(file => file !== CLOCK_DRIFT);
  const packed = tiers.balanceSlowFilesByDuration(Object.keys(files), manifest, 3);
  assert.deepEqual(packed, [...tiers.packFilesByMakespan(regular, manifest, 2, tiers.SLOW_TIER_WORKERS), [CLOCK_DRIFT]]);
  assert.deepEqual(tiers.tierFiles([CLOCK_DRIFT], { ...manifest, files: {} }), { fast: [], slow: [CLOCK_DRIFT] });
  assert.throws(() => tiers.balanceSlowFilesByDuration(Object.keys(files), manifest, 1), /shard/);
});

test("W1-T16917 criterion 3: a manifest with no isolation field packs unchanged", () => {
  const files = { "test/a.test.ts": 15, "test/b.test.ts": 4, "test/c.test.ts": 7 };
  const manifest = { thresholdMs: 2, files };
  const entries = Object.keys(files);
  assert.deepEqual(tiers.balanceSlowFilesByDuration(entries, manifest, 2), tiers.packFilesByMakespan(entries, manifest, 2, tiers.SLOW_TIER_WORKERS));
  assert.deepEqual(tiers.slowTierShardPlan(manifest, { ceilingMs: 100, headroom: 0.6 }), {
    count: 2, makespanMs: 15, budgetMs: 60, slowFiles: 3, fits: true,
  });
});
