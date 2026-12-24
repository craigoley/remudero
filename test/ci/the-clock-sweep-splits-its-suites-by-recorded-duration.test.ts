import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Manifest = { files: Record<string, number> };
// @ts-expect-error -- the script has no type declaration; the cast below states the shape this suite uses.
const { shardSlice, deriveCandidates, runnableCandidates } = (await import("#scripts/clock-sweep.mjs")) as {
  shardSlice: (suites: string[], i: number, n: number, manifest?: Manifest) => string[];
  deriveCandidates: () => string[];
  runnableCandidates: (candidates: string[]) => string[];
};
const slices = (suites: string[], n: number, manifest?: Manifest) =>
  Array.from({ length: n }, (_, k) => shardSlice(suites, k + 1, n, manifest));

test("W1-T18722 criterion 1: two slow suites that share a turn by name go to different shards", () => {
  const suites = ["a-slow", "b", "c-slow", "d"];
  const manifest = { files: { "test/a-slow.test.ts": 60_000, "test/b.test.ts": 1_000, "test/c-slow.test.ts": 60_000, "test/d.test.ts": 1_000 } };
  for (const slice of slices(suites, 2, manifest)) {
    assert.equal(slice.filter((s) => s.endsWith("-slow")).length, 1, JSON.stringify(slice));
    assert.equal(slice.length, 2);
  }
});

test("W1-T18722 criterion 2: the sweep's own split reads the durations this checkout records", () => {
  const recorded = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "test-tier-manifest.json"), "utf8")) as Manifest;
  const suites = runnableCandidates(deriveCandidates());
  assert.ok(suites.length > 1000, `${suites.length} suites derived`);
  const ms = (s: string) => recorded.files[`test/${s}.test.ts`] ?? 0;
  const loads = slices(suites, 16).map((slice) => slice.reduce((sum, s) => sum + ms(s), 0));
  const fair = Math.max(loads.reduce((a, b) => a + b, 0) / 16, ...suites.map(ms));
  assert.ok(Math.max(...loads) < fair * 1.1, `the heaviest shard holds ${(Math.max(...loads) / fair).toFixed(2)} fair shares`);
});

test("W1-T18722 invariant: every suite is in exactly one shard, measured or not", () => {
  const suites = Array.from({ length: 41 }, (_, k) => `suite-${String(k).padStart(2, "0")}`);
  const files = Object.fromEntries(suites.slice(0, 20).map((s, k) => [`test/${s}.test.ts`, (k + 1) * 700]));
  for (const manifest of [{ files }, { files: {} }]) {
    for (const n of [1, 2, 16, 64]) assert.deepEqual(slices(suites, n, manifest).flat().sort(), suites, `n=${n}`);
  }
});
