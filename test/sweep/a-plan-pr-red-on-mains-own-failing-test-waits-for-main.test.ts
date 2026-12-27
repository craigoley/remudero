import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, PLAN_REPAIR_STEP, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const HEAD = "a".repeat(40);
const [M1, M2, M3] = ["1", "2", "3"].map((c) => c.repeat(40)) as [string, string, string];
const FILE = "test/a-draft-that-cannot-finish-spends-nothing.test.ts";
const OBSERVED = ["ci", "ci-gate", "ci-shard (3/8)", "ci-shard (4/8)"];
const shardRed = { name: "ci-shard (4/8)", conclusion: "FAILURE", logTail: `not ok 7 - a draft spends nothing\n  location: '/home/runner/work/r/r/${FILE}:9:1'` };
const plan: OpenPrView = {
  prNumber: 9000, prUrl: "https://github.com/acme/remudero/pull/9000", headSha: HEAD, headRefName: "run-RETRO-1791084979333",
  isPlanFiling: true, planFilingSource: "github-files", checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: new Date().toISOString(), autoMergeArmed: false, ciFailures: [shardRed], body: "## Acceptance\n",
};
const green = { ...plan, prNumber: 9001, checksState: "green", reviewState: "success", isPlanFiling: false, ciFailures: undefined } as OpenPrView;
/** Main's tests are split over shards of its own, so the check a test fails under there can have another name. */
const mainRed = (sha: string): Row => ({ step: "main.health.observed", sha, state: "red", failing_checks: ["ci-shard (3/8)"], observed_checks: OBSERVED, decided_by_sha: sha });
const mainGreen = (sha: string): Row => ({ step: "main.health.observed", sha, state: "green", failing_checks: [], observed_checks: OBSERVED, decided_by_sha: sha });

function harness(rows: Row[], over: Partial<SweepDeps> = {}) {
  const seen = { probes: [] as string[], rounds: 0, refreshed: 0 };
  const main = { tip: M1, outcome: "fails" as "fails" | "passes" };
  const deps = {
    runId: "plan-probe-test", ledgerPath: "/dev/null/ledger", readLedger: () => [...rows], appendLine: (_: string, row: Row) => rows.push(row),
    arm() {}, close() {}, postReview: async () => {}, escalate() {}, dispatchFix() { assert.fail("a plan PR never enters the code route"); },
    readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]" }), repairPlanPr() { assert.fail("no mechanical repair applies"); },
    updateBranch() { seen.refreshed++; return "updated"; }, readMainTip: () => main.tip,
    reproduceFailingTestsOnMain: async (_pr: OpenPrView, files: readonly string[], sha: string) => {
      seen.probes.push(...files.map((file) => `${file}@${sha}`));
      return files.map((file) => ({ file, outcome: main.outcome, duration_ms: 1, cached: false }));
    },
    dispatchPlanGateRound: async () => { seen.rounds++; return { outcome: "refused", reason: "the worker changed nothing" }; },
    ...over,
  } as unknown as SweepDeps;
  return {
    seen, main, rows,
    sweep: (pr: OpenPrView = plan) => runSweep([pr, green], deps, DEFAULT_SWEEP_POLICY),
    reason: () => String(rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === plan.prNumber)?.reason),
  };
}

test("a plan PR red only on a test that main fails too gets no fix round, and is refreshed once main is green", async () => {
  const h = harness([mainRed(M1)]);
  await h.sweep();
  assert.deepEqual([h.seen.probes, h.seen.rounds, h.seen.refreshed], [[`${FILE}@${M1}`], 0, 0]);
  assert.match(h.reason(), /waits on base red: test\/a-draft\S+ fail at main 1{40}/);
  assert.equal(h.rows.find((row) => row.step === PLAN_REPAIR_STEP)?.action, "wait");

  // Main's fix has landed but its checks are still running: a round now would find nothing to change either.
  h.main.tip = M2;
  h.main.outcome = "passes";
  await h.sweep();
  assert.deepEqual([h.seen.probes.length, h.seen.rounds, h.seen.refreshed], [1, 0, 0]);
  assert.match(h.reason(), /main is not green yet/);

  h.rows.push(mainGreen(M2));
  await h.sweep();
  assert.deepEqual([h.seen.rounds, h.seen.refreshed], [0, 1]);

  // The refresh was this head's one: a red that outlives it is worked on.
  h.main.tip = M3;
  h.rows.push(mainRed(M3));
  await h.sweep();
  assert.deepEqual([h.seen.rounds, h.seen.refreshed], [1, 1]);
});

test("a plan PR whose failing test passes on main gets its fix round", async () => {
  const h = harness([mainRed(M1)]);
  h.main.outcome = "passes";
  await h.sweep();
  assert.deepEqual([h.seen.probes, h.seen.rounds], [[`${FILE}@${M1}`], 1]);
});

test("a plan PR is not held by main when main is green, or when it also fails a check that runs no test", async () => {
  const onGreen = harness([mainGreen(M1)]);
  await onGreen.sweep();
  assert.deepEqual([onGreen.seen.probes, onGreen.seen.rounds], [[], 1]);

  const ownRedToo = harness([mainRed(M1)]);
  await ownRedToo.sweep({ ...plan, ciFailures: [shardRed, { name: "lint-plan", conclusion: "FAILURE", logTail: "rationale is missing" }] });
  assert.deepEqual([ownRedToo.seen.probes, ownRedToo.seen.rounds], [[], 1]);
});

test("a plan PR's fix round waits while its failing test is still running on main", async () => {
  let finish = (): void => {};
  const running = new Promise<void>((resolve) => { finish = resolve; });
  const h = harness([mainRed(M1)], {
    detachBaseProbe: true,
    reproduceFailingTestsOnMain: async (_pr, files) => {
      await running;
      return files.map((file) => ({ file, outcome: "fails", duration_ms: 1, cached: false }));
    },
  });
  await h.sweep();
  assert.equal(h.seen.rounds, 0);
  assert.match(h.reason(), /base reproduction running at main/);
  finish();
  await drainDetachedSweepActions({ boundMs: 5_000 });
});
