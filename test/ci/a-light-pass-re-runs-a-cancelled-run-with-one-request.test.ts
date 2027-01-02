// On 2027-01-02 one light pass sent GitHub 46 job re-runs for one cancelled CI run, and GitHub refused every one after the first:
// the pass that may only re-run cancelled checks could not see that they shared a run.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import type { OpenPrView, RollupCheckEntry, SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

const NO_PLAN: Plan = { tasks: [], byId: new Map() };
const NOW = Date.now();
const HEAD = "d".repeat(40);
const RUN = 4600;
const CHECKS = ["rule-checks (1/3)", "rule-checks (2/3)", "rule-checks (3/3)", "flake-screen", "squash-trailer-gate"];
type Row = Record<string, unknown>;

const jobOf = (name: string) => String(9000 + CHECKS.indexOf(name));
const entry = (name: string, conclusion: string | undefined): RollupCheckEntry => ({
  name, status: conclusion === undefined ? "IN_PROGRESS" : "COMPLETED", ...(conclusion === undefined ? {} : { conclusion }),
  startedAt: new Date(NOW - 600_000).toISOString(), detailsUrl: `https://github.com/o/r/actions/runs/${RUN}/job/${jobOf(name)}`,
});

/** The real light pass over one pull request whose every red check was cancelled with its run. */
function lightPass(t: TestContext, over: Partial<OpenPrView> = {}) {
  const root = ownedFixtureDir(t, "one-request-rerun").dir;
  const pr: OpenPrView = {
    prNumber: 4600, prUrl: "https://github.com/o/r/pull/4600", taskId: "W1-T46", reviewState: "pending", checksState: "red",
    unmetCriteria: [], priorStrikes: 0, headSha: HEAD, headRefName: "run-W1-T46-1794000000000", autoMergeArmed: false, mergeState: "clean",
    lastActivityAt: new Date(NOW - 600_000).toISOString(), changedFiles: ["src/subject.ts"],
    ciFailures: CHECKS.map((name) => ({ name, logTail: "", conclusion: "CANCELLED" })),
    cancelledRequiredChecks: CHECKS.map((name) => ({ name, jobId: jobOf(name) })), ...over,
  };
  const rows: Row[] = [];
  const logs: Row[] = [];
  const requests: string[] = [];
  const github = { rollup: [...CHECKS.map((name) => entry(name, "CANCELLED")), entry("commitlint", "SUCCESS")] };
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP", readLedger: () => [...rows],
    appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    readLedgerUnion: () => ({ complete: true, lines: rows }), readActiveWorkerCount: () => 0, now: () => NOW,
    arm: () => assert.fail("armed"), close: () => assert.fail("closed"), dispatchFix: () => assert.fail("a cancelled check is not repaired"),
    escalate: () => assert.fail("a person was asked"), postReview: () => {},
    reaggregateCiGate: () => assert.fail("this pass may only re-run cancelled checks"),
    readLiveState: () => ({ ok: true, state: "OPEN", headSha: HEAD }), rereadPrAtAct: async (view) => view,
    readCiGateRollup: async () => github.rollup,
    requeueCheck: (_pr, check) => { requests.push(`job ${check.name}`); return true; },
    rerunRunFailedJobs: (_pr, runId, names) => { requests.push(`run ${runId} for ${names.length} checks`); return { kind: "dispatched" }; },
  };
  const pass = buildSweepLightHook("o", "r", { root } as never, effects.ledgerPath, "SWEEP", NO_PLAN,
    (step, extra) => { logs.push({ step, ...extra }); }, undefined, () => false, () => NO_PLAN, undefined, undefined, {
      effects: () => effects, readCompare: async () => ({ ahead_by: 0, files: [] }), clock: { now: () => NOW },
      openPrViews: () => Promise.resolve([structuredClone(pr)]),
    });
  return { github, requests, rows, pass: async () => {
    await pass();
    assert.deepEqual(logs.filter((row) => row.step === "sweep_light.error"), []);
  } };
}

test("a light pass re-runs every cancelled check of one run with one request", async (t) => {
  for (const isPlanFiling of [false, true]) {
    const f = lightPass(t, { isPlanFiling });
    await f.pass();
    assert.deepEqual(f.requests, [`run ${RUN} for ${CHECKS.length} checks`], `plan filing: ${isPlanFiling}`);
    const bounds = f.rows.filter((row) => row.step === "sweep.check_requeued");
    assert.deepEqual(bounds.map((row) => row.check_name).sort(), [...CHECKS].sort(), "each check still spends its one re-run");
  }
});

test("a light pass sends no re-run while the run still goes on, and sends it once the run is over", async (t) => {
  const f = lightPass(t);
  f.github.rollup.push(entry("coverage-ratchet", undefined));
  await f.pass();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.rows.filter((row) => String(row.step).startsWith("sweep.check_requeue")), [], "a wait spends nothing");
  f.github.rollup.pop();
  await f.pass();
  assert.deepEqual(f.requests, [`run ${RUN} for ${CHECKS.length} checks`]);
});

test("the pass that re-runs cancelled checks leaves a stale ci-gate to the full pass", async (t) => {
  const f = lightPass(t);
  // Another run's check passed after the gate had failed, which is what makes a full pass re-drive the gate.
  f.github.rollup.push(entry("ci-gate", "FAILURE"), { ...entry("codeql", "SUCCESS"), startedAt: new Date(NOW - 60_000).toISOString(),
    detailsUrl: `https://github.com/o/r/actions/runs/${RUN + 1}/job/1` });
  await f.pass();
  assert.deepEqual(f.requests, [`run ${RUN} for ${CHECKS.length} checks`]);
  assert.equal(f.rows.some((row) => String(row.step).includes("reaggregate")), false);
});
