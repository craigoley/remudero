import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { gardenStatePath, readGardenState, runGardenAsync, type GardenLandRefusal, type GardenerDeps } from "#src/lib/gardener.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29);
const OWNER = "src/lib/ledger-union.ts";
const CAUSE = "census-rename-dodge: readLedgerUnionRawLinesSync → readLedgerUnionRawLinesAsync leaves an unchanged reader";
const STEP = "fix-lane.garden_landing_preflight_refused";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t19932-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  let now = NOW;
  let cause = CAUSE;
  const minted: string[] = [];
  const attempts: GardenLandRefusal[] = [];
  const rows: Record<string, unknown>[] = [];
  let nextTimedOut = false;
  const deps: GardenerDeps = {
    stateDir, repoRoot: root, seed: 1, clock: clockFromMillisFn(() => now),
    log: (step, fields) => rows.push({ step, ...fields }),
    mergedPlanLint: () => undefined,
    openWorkspace: async () => {
      const checkout = mkdtempSync(join(root, "checkout-"));
      return {
        root: checkout, branch: "fix-lane-garden-fixture",
        land: async ({ paths }) => {
          assert.equal(paths.length, 1);
          const path = paths[0]!;
          const id = minted.at(-1)!;
          assert.ok(path.startsWith(`plan/tasks.d/${id}-fix-lane-commit-refused-`));
          assert.ok(existsSync(join(checkout, path)));
          // Destination landings remove the shard from the drafting checkout before returning.
          rmSync(join(checkout, path));
          const refusal = { path, task_ids: [id], reason: `the plan-PR preflight refused ${id}`, ...(nextTimedOut ? { timedOut: true as const } : {}) };
          nextTimedOut = false;
          attempts.push(refusal);
          return { refused: [refusal] };
        },
        dispose: async () => rmSync(checkout, { recursive: true, force: true }),
      };
    },
  };
  const spec = fixLaneGardenSpec(deps, {
    owner: "fixture", repo: "public",
    mintTaskId: () => {
      const id = `W1-T${90001 + minted.length}`;
      minted.push(id);
      return id;
    },
    ledgerRecords: () => [9, 7, 1].map((hours, index) => ({
      step: "fix.commit_refused", ts: new Date(now - hours * HOUR).toISOString(), pr_number: index + 1, reason: cause,
    })),
    planState: () => ({ tasks: [] }),
    prOutcomes: () => new Map(),
    interventions: () => ({ ok: true, interventions: [] }),
    ownerSearch: { filesContaining: () => [{ file: OWNER, hits: 1 }], fileExists: path => path === OWNER },
  });
  return {
    attempts, minted,
    refusals: () => rows.filter(row => row.step === STEP),
    pass: () => {
      now += 24 * HOUR;
      return runGardenAsync({ ...spec, cheapFingerprint: () => String(now) }, deps);
    },
    changeCause: () => { cause = "census-rename-dodge: hostWorktreeGit → hostWorktreeGitAsync leaves an unchanged reader"; },
    timeOutNextRefusal: () => { nextTimedOut = true; },
    state: () => readGardenState(gardenStatePath(stateDir, spec.name), spec.classes),
  };
}

test("W1-T19932: fix-lane.garden_landing_preflight_refused no longer recurs", async t => {
  const garden = fixture(t);
  await garden.pass();
  assert.equal(garden.attempts.length, 1);
  await garden.pass();
  await garden.pass();
  assert.deepEqual(garden.minted, ["W1-T90001"], "the same finding must stop before another reservation");
  assert.equal(garden.attempts.length, 1);
  assert.equal(garden.refusals().length, 1);
  const origin = `fix-lane:commit-refused:${CAUSE}`;
  assert.equal(garden.state().refusedActions?.[origin]?.path, garden.attempts[0]!.path);
});

test("W1-T19932: the symptom is still recorded when its failure occurs", async t => {
  const garden = fixture(t);
  await garden.pass();
  garden.changeCause();
  await garden.pass();
  assert.deepEqual(garden.minted, ["W1-T90001", "W1-T90002"]);
  assert.equal(garden.attempts.length, 2);
  assert.deepEqual(garden.refusals(), garden.attempts.map(refusal => ({
    step: STEP, paths: [refusal.path], task_ids: refusal.task_ids, landed: [], refusals: [refusal],
  })));
});

test("W1-T19932: a timed-out preflight stays eligible for a fresh verdict", async t => {
  const garden = fixture(t);
  garden.timeOutNextRefusal();
  await garden.pass();
  await garden.pass();
  assert.deepEqual(garden.minted, ["W1-T90001", "W1-T90002"]);
  assert.equal(garden.attempts.length, 2);
  assert.equal(garden.refusals().length, 2);
});
