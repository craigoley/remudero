/**
 * A full pass does its upkeep beside its walk.
 *
 * THE DEFECT. Before a full pass looked at its first pull request, it waited for its upkeep: fleet state, artifact listings
 * and plan amendments. An amendment runs its own checks first, which takes minutes, and every pull request waited for them.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  createFullPreludeTimer, DEFAULT_SWEEP_POLICY, detachedActionInFlight, drainDetachedSweepActions, restartInterruptibleDetachedActionCount,
  runSweep, withFullSweepRepairAdmission, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";
import { FOLD_DEBT_PULL_ERROR_STEP } from "#src/lib/fold-debt-pull.js";
import { REFUSAL_AMENDMENT_STEP } from "#src/lib/refusal-amendment.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const view: OpenPrView = {
  prNumber: 7, prUrl: "https://github.com/craigoley/remudero/pull/7", taskId: "W1-T7", reviewState: "none", checksState: "pending",
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW - 60_000).toISOString(), headSha: "head7", autoMergeArmed: false,
  isPlanFiling: false,
};

function harness(t: TestContext, over: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const calls: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const ledgerPath = join(ownedFixtureDir(t, "upkeep").dir, "ledger.ndjson");
  const deps: SweepDeps = {
    log: () => {}, arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: () => {},
    readLedger: () => [], appendLine: (_path, row) => { rows.push(row); }, ledgerPath, runId: "SWEEP-UPKEEP", now: () => NOW,
    readFleetState: async () => { calls.push("fleet_state"); return { rows: [], history: [], parts: { union_ms: 5 } as never }; },
    pullMutationVerdicts: async () => { calls.push("mutation_verdicts"); return []; },
    pullFoldDebt: async () => { calls.push("fold_debt"); return []; },
    draftRefusalAmendments: async () => {
      calls.push("refusal_amendments");
      await gate;
      return [{ taskId: "W1-T9", sourceRunId: "RUN-9", outcome: "drafted", classes: [] }];
    },
    ...over,
  };
  /** One full pass; answers the row that times its way to the walk. */
  const pass = async (): Promise<Record<string, unknown>> => {
    let row: Record<string, unknown> = {};
    const timer = createFullPreludeTimer((fields) => { row = fields; });
    await runSweep([view], withFullSweepRepairAdmission({ ...deps, markPrelude: timer.mark }), DEFAULT_SWEEP_POLICY);
    timer.write(false);
    return row;
  };
  t.after(async () => { open(); await drainDetachedSweepActions(); });
  return { deps, rows, calls, pass, open, seen: () => rows.filter((r) => r.step === "sweep.disposed" && r.pr_number === 7).length };
}

test("a full pass handles its pull requests while a plan amendment is still being checked", { timeout: 30_000 }, async (t) => {
  const h = harness(t);
  await h.pass();
  assert.equal(h.seen(), 1, "the pull request was handled");
  assert.equal(detachedActionInFlight("pass-upkeep"), true, "sanity: the amendment is still being checked");
  assert.equal(h.rows.some((r) => r.step === REFUSAL_AMENDMENT_STEP), false);
  assert.equal(restartInterruptibleDetachedActionCount(), 0, "a restart does not wait for it");
  h.open();
  await drainDetachedSweepActions();
  assert.equal(h.rows.filter((r) => r.step === REFUSAL_AMENDMENT_STEP && r.outcome === "drafted").length, 1, "its result is still recorded");
  assert.deepEqual(h.calls, ["fleet_state", "mutation_verdicts", "fold_debt", "refusal_amendments"], "the stages keep their order");
});

test("one upkeep runs at a time, and a later pass says how long it took", { timeout: 30_000 }, async (t) => {
  const h = harness(t);
  await h.pass();
  const second = await h.pass();
  assert.equal(h.calls.filter((c) => c === "refusal_amendments").length, 1, "the running upkeep is not started twice");
  assert.equal(typeof second.upkeep_running_ms, "number");
  assert.equal(second.upkeep_stages, undefined);
  h.open();
  await drainDetachedSweepActions();
  const third = await h.pass();
  assert.deepEqual(Object.keys(third.upkeep_stages as object), ["fleet_state", "mutation_verdicts", "fold_debt", "refusal_amendments"]);
  assert.deepEqual([typeof third.upkeep_ms, third.upkeep_running_ms, third.fleet_state_parts], ["number", undefined, { union_ms: 5 }]);
  assert.equal(h.calls.filter((c) => c === "refusal_amendments").length, 2, "a finished upkeep lets the next pass start one");
});

test("a decided restart ends the upkeep at its next stage", async (t) => {
  for (const [at, ran] of [["fleet_state", 1], ["mutation_verdicts", 2], ["fold_debt", 3]] as const) {
    let restart = false;
    const h = harness(t, { continueReviewAdmissions: { restartDecided: () => restart } as SweepDeps["continueReviewAdmissions"] });
    const seam = { fleet_state: "readFleetState", mutation_verdicts: "pullMutationVerdicts", fold_debt: "pullFoldDebt" } as const;
    const before = h.deps[seam[at]] as () => Promise<never>;
    Object.assign(h.deps, { [seam[at]]: async () => { restart = true; return before(); } });
    await h.pass();
    await drainDetachedSweepActions();
    assert.equal(h.calls.length, ran, `${at}: ${h.calls.join(", ")}`);
  }
});

test("an upkeep that fails is named by the next pass and stops nothing", async (t) => {
  const h = harness(t, { pullWorkflowAlerts: async () => { throw new Error("the alert listing broke"); } });
  await h.pass();
  await drainDetachedSweepActions();
  const next = await h.pass();
  assert.deepEqual([h.seen(), next.upkeep_error], [2, "the alert listing broke"]);
});

test("a dry run and a caller that detaches nothing still wait for their upkeep", async (t) => {
  const h = harness(t);
  h.open();
  await runSweep([view], { ...h.deps, repairAdmissionSurface: "full" }, DEFAULT_SWEEP_POLICY);
  assert.equal(h.rows.some((r) => r.step === REFUSAL_AMENDMENT_STEP), true);
  assert.equal(detachedActionInFlight("pass-upkeep"), false);
});

test("a stage that fails is logged, and the stages after it still run", async (t) => {
  const logged: string[] = [];
  const h = harness(t, {
    log: (step) => { logged.push(step); },
    readFleetState: undefined,
    reconcileMainRunGaps: async () => { throw new Error("no gap read"); },
    pullFoldDebt: async () => { throw new Error("no fold debt"); },
    draftRefusalAmendments: async () => { throw new Error("no amendment"); },
  });
  await h.pass();
  await drainDetachedSweepActions();
  assert.deepEqual(logged.filter((step) => /main_run_gap|fold_debt|refusal_amendment/.test(step)),
    ["sweep.main_run_gap.error", FOLD_DEBT_PULL_ERROR_STEP, "sweep.refusal_amendment.error"]);
  assert.deepEqual(h.calls, ["mutation_verdicts"]);
});
