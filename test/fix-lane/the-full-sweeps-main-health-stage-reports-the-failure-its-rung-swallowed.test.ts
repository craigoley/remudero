import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildSweepHook } from "#src/cli/commands/sweep.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { buildMainHealthRung, withMainHealthOnLightPass } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FLOOR = "gh call pacer stood down: core at 100/5000, at or below the floor — refusing rather than spending what's left";
const SOCKET = "socket hang up";

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "main-health-stage").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const errors: unknown[] = [];
  const log = (step: string, fields?: Record<string, unknown>) => {
    if (step === "main.health.error") errors.push(fields);
  };
  const fault: { error?: string } = { error: FLOOR };
  let headReads = 0;
  const rung = buildMainHealthRung("fixture", "repo", {
    fetch: async ([, path]) => {
      switch (path) {
        case "repos/fixture/repo": return { default_branch: "main" };
        case "repos/fixture/repo/commits/main":
          headReads++;
          if (fault.error) throw new Error(fault.error);
          return { sha: "a".repeat(40) };
        case `repos/fixture/repo/commits/${"a".repeat(40)}/check-runs?per_page=100`:
          return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] };
        case `repos/fixture/repo/commits/${"a".repeat(40)}/status`: return { statuses: [] };
        default: assert.fail(`unexpected GitHub read: ${path}`);
      }
    },
    readMainRunHistory: () => [],
    issues: { create: () => assert.fail("unexpected issue"), listOpen: () => [], closeWithComment: () => {} },
    ledgerPath, runId: "W1-T13659", log, freshMs: 10_000, now: () => 1_000,
  });
  const fullSweep = (observe: () => Promise<Awaited<ReturnType<typeof rung>> | void>) => {
    const host = {
      buildInboxDraftHook: () => async () => {},
      createPlanFilingClassificationTelemetry: () => () => {},
      buildEscalationTriageRuntime: () => ({}),
    };
    const sweep = buildSweepHook(host as never, "fixture", "repo", { root } as Config, ledgerPath, "W1-T13659",
      { tasks: [], byId: new Map() }, log, undefined, {} as never, undefined, undefined, observe,
      undefined, undefined, undefined, undefined, root, undefined, undefined, undefined,
      (async () => ({ openPrError: "fixture board unavailable" })) as never);
    return () => withLiveWritesAllowed(() => sweep());
  };
  const stages = () => readLedgerLines(ledgerPath).filter((row) => row.stage === "main_health");
  return { rung, fullSweep, stages, errors, fault, headReads: () => headReads, log };
}

test("W1-T13659 criterion 1: a GitHub read failure is logged once and resolves with its error", async (t) => {
  const f = fixture(t);
  for (const error of [FLOOR, SOCKET]) {
    f.fault.error = error;
    const outcome = await f.rung();
    assert.deepEqual(f.errors.at(-1), { error });
    assert.deepEqual(outcome, { ok: false, error });
  }
  assert.deepEqual(f.errors, [{ error: FLOOR }, { error: SOCKET }]);
});

test("W1-T13659 criterion 2: the full sweep records the real rung's failure and later recovery", async (t) => {
  const f = fixture(t);
  const pass = f.fullSweep(f.rung);
  await pass();
  assert.deepEqual(f.errors, [{ error: FLOOR }]);
  assert.deepEqual(f.stages().map(({ step, error }) => ({ step, error })), [
    { step: "sweep.stage.failed", error: FLOOR },
  ]);

  f.fault.error = undefined;
  await pass();
  const [failed, recovered] = f.stages();
  assert.equal(recovered?.step, "sweep.stage.recovered");
  assert.equal(recovered?.first_failure_ts, failed?.ts);
  assert.equal(recovered?.passes, 1);
});

test("W1-T13659 criterion 3: light passes and check bursts contain failures, and skips and void results count as clean", async (t) => {
  const f = fixture(t);
  let lightPasses = 0;
  const light = withMainHealthOnLightPass(async () => { lightPasses++; }, f.rung, { intervalMs: 0, log: f.log });
  await light();
  await light();
  assert.equal(lightPasses, 2);
  assert.equal(f.headReads(), 2, "each light pass still runs the rung after a failure");

  const onCheckBurstSettled = () => void f.rung();
  assert.equal(onCheckBurstSettled(), undefined);
  assert.deepEqual(await f.rung(), { ok: false, error: FLOOR });
  assert.equal(f.headReads(), 3, "the burst and sweep share a single failing observation");
  assert.deepEqual(f.errors, [{ error: FLOOR }, { error: FLOOR }, { error: FLOOR }]);

  let observe: Parameters<typeof f.fullSweep>[0] = f.rung;
  const pass = f.fullSweep(() => observe());
  await pass();
  f.fault.error = undefined;
  assert.deepEqual(await f.rung(), { ok: true });
  assert.deepEqual(await f.rung(), { ok: true, skipped: true });
  await pass();
  assert.equal(f.headReads(), 5, "the full sweep reuses a fresh observation");

  observe = async () => { throw new Error(SOCKET); };
  await pass();
  observe = async () => {};
  await pass();
  assert.deepEqual(f.stages().map((row) => row.step), [
    "sweep.stage.failed", "sweep.stage.recovered", "sweep.stage.failed", "sweep.stage.recovered",
  ]);
});
