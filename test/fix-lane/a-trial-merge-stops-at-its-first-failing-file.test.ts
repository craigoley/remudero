import assert from "node:assert/strict";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { assessRefreshClearance } from "#src/lib/base-reproduction.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";

// A trial merge asks one question: would merging main clear this red? One file that still fails answers it. Every trial
// merge shares one queue with every other probe, so a list of 32 failing files run to the end held that queue for nothing.
const MAIN = "b".repeat(40);
const PR = { prNumber: 25186, headSha: "a".repeat(40) } as OpenPrView;
const [A, B, C, D] = ["a", "b", "c", "d"].map((name) => `test/${name}.test.ts`) as [string, string, string, string];

function probeWith(t: TestContext, failing: readonly string[], merge = true) {
  const root = ownedFixtureDir(t, "trial-merge").dir;
  const ran = new Set<string>();
  let trees = 0;
  const probe = buildBaseReproductionProbe({ root } as Config, join(root, "repo"), join(root, "ledger.ndjson"), () => {}, {
    git: async (args) => { if (args.includes("add")) trees++; }, treeGit: async () => {}, link: () => "linked",
    readFile: async () => "contents", readLedger: () => [], timeout: () => 60_000, clock: fixedClock(0), merge,
    execute: async (proof) => { ran.add(proof.label); return failing.includes(proof.label) ? "fail" : "pass"; } });
  return { probe: (files: string[]) => probe(PR, files, MAIN), trees: () => trees,
    took: () => { const files = [...ran]; ran.clear(); return files; } };
}

test("a trial merge runs no more files once one still fails on it", async (t) => {
  const h = probeWith(t, [B, D]);
  const files = await h.probe([A, B, C, D]);
  assert.deepEqual(h.took(), [A, B]);
  const reason = `not run: ${B} already fails on this trial merge`;
  assert.deepEqual([...files], [
    { file: A, outcome: "passes", duration_ms: 0, cached: false }, { file: B, outcome: "fails", duration_ms: 0, cached: false },
    { file: C, outcome: "unrunnable", duration_ms: 0, cached: false, reason }, { file: D, outcome: "unrunnable", duration_ms: 0, cached: false, reason },
  ]);
  const clearance = await assessRefreshClearance({ failingTestFiles: [A, B, C, D], priorRefresh: false,
    reach: { counted: ["src/lib/sweep.ts"], complete: true } }, async () => files);
  assert.equal(clearance.refresh, false, "the refresh is refused exactly as if every file had run");
  assert.match(clearance.reason, new RegExp(`the trial merge is partial: ${B} still fails on it`));
});

test("a trial merge asked again answers from its known failure, and a file it never ran is still run when asked alone", async (t) => {
  const h = probeWith(t, [A]);
  await h.probe([A, B]);
  assert.deepEqual([h.took(), h.trees()], [[A], 1]);
  const again = await h.probe([B, A]);
  assert.deepEqual([h.took(), h.trees()], [[], 1], "no tree is built and nothing runs");
  assert.deepEqual(again.map((file) => file.outcome), ["unrunnable", "fails"]);
  assert.equal((await h.probe([B]))[0]?.outcome, "passes");
  assert.deepEqual(h.took(), [B]);
});

test("a trial merge with no failing file, and every probe of main alone, still runs every file", async (t) => {
  const clear = probeWith(t, []);
  assert.deepEqual((await clear.probe([A, B, C])).map((file) => file.outcome), ["passes", "passes", "passes"]);
  assert.deepEqual(clear.took(), [A, B, C]);
  const main = probeWith(t, [A, B], false);
  assert.deepEqual((await main.probe([A, B, C])).map((file) => file.outcome), ["fails", "fails", "passes"]);
  assert.deepEqual(main.took(), [A, B, C]);
});
