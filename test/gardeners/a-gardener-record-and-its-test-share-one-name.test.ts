/**
 * OBSERVED 2026-12-31T23:03Z: a new test's name swapped "census" for a plain word, but the record's file name did not. The
 * sizing check counts a test named unlike its record as a second concern, so it refused the fix lane's filing. These cases run
 * each gardener's own filing step and put the written record through the admission a landing runs.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import { ladderGardenSpec, type FlowAction } from "#src/lib/flow-remedy-gardener.js";
import { gateGardenSpec, type GateProbes } from "#src/lib/gate-gardener.js";
import type { GardenCheckout, GardenerDeps } from "#src/lib/gardener.js";
import { machineShardFilingRefusal } from "#src/lib/machine-filing.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { scoutGardenSpec } from "#src/lib/scout-gardener.js";

const OWNER = "src/lib/owner.ts";
/** Modules whose own names hold the words, as `src/lib/comment-census.ts` would. */
const WORDS = ["census", "ratchet", "baseline"] as const;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-record-name-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [OWNER, ...WORDS.map(word => `src/lib/a-${word}.ts`)]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "// fixture\n");
  }
  const ws: GardenCheckout = { root, branch: "garden-fixture", land: () => "https://github.com/acme/remudero/pull/1", dispose: () => {} };
  const deps: GardenerDeps = { repoRoot: root, stateDir: join(root, "state"), clock: fixedClock(Date.UTC(2027, 0, 1)), seed: 1, openWorkspace: () => ws, log: () => {} };
  return { root, ws, deps };
}

/** The written record passes admission, and its one new test has the record's name. */
function assertAdmitted(root: string, path: string): void {
  const text = readFileSync(join(root, path), "utf8");
  const known = (p: string) => p.startsWith("src/lib/");
  assert.equal(machineShardFilingRefusal(text, path, { pathExists: known, pathExistsAtBase: known }), undefined);
  const made = parseTasksFromYaml(text, path)[0]!.files!.filter(f => f.startsWith("test/"));
  assert.deepEqual(made.map(f => basename(f, ".test.ts")), [basename(path, ".yaml").replace(/^W1-T\d+-/, "")]);
}

test("the fix lane files a cause whose name holds census, ratchet or baseline", t => {
  const { root, ws, deps } = fixture(t);
  const spec = ladderGardenSpec(deps, { kind: FIX_LANE_LADDER, inventory: () => { throw new Error("not read"); },
    sources: { mintTaskId: () => "W1-T9001", ownerSearch: { filesContaining: () => [{ file: OWNER, hits: 1 }], fileExists: () => true } } });
  for (const key of ["commit-refused:census-rename-dodge", "commit-refused:ratchet-raised", "commit-refused:a plain cause", "stood-down:x:baseline moved"]) {
    const action = { class: "draft", target: key, reason: "recurring", origin: `fix-lane:${key}`, rung: 1, charges: [], population: [2],
      price: { key, hours: 2, prs: 2, owners: ["fix-lane"] } } as unknown as FlowAction;
    assertAdmitted(root, spec.apply(ws, { actions: [action], acting: ["draft"] }, {}, ["W1-T9001"])!.paths[0]!);
  }
});

test("the scout files a step whose name holds census, ratchet or baseline", t => {
  const { root, ws, deps } = fixture(t);
  const spec = scoutGardenSpec(deps, { mintTaskId: () => "W1-T9001" });
  for (const word of WORDS) {
    const step = `fix.${word}_refused`;
    const action = { class: "file-uncovered-symptom" as const, target: step, reason: "recurs", origin: `scout:${step}`,
      symptom: { step, older: 2, newer: 3, total: 5, files: [OWNER] } };
    const filed = spec.apply(ws, { actions: [action], acting: [action.class] }, {}, ["W1-T9001"]);
    assertAdmitted(root, filed!.paths[0]!);
  }
});

test("the gate gardener files the compression of a module whose name holds census, ratchet or baseline", t => {
  const { root, ws, deps } = fixture(t);
  const spec = gateGardenSpec(deps, {} as GateProbes, { mintTaskId: () => "W1-T9001" });
  for (const word of WORDS) {
    const file = `src/lib/a-${word}.ts`;
    const action = { class: "defuse" as const, target: `compress:${file}`, reason: "long comments", file,
      edit: { kind: "compress" as const, finding: { file, comments: 400 } } };
    const landing = spec.apply(ws, { actions: [action], acting: ["defuse"] }, {}, ["W1-T9001"]);
    assertAdmitted(root, landing!.paths[0]!);
  }
});
