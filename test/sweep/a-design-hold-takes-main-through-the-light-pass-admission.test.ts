import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import type { ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import {
  BASE_RED_REFRESH_ADMISSION_STEP, DESIGN_HOLD_MAIN_ADOPTION_FIELD, DESIGN_HOLD_MAIN_CAUSE, LIGHT_REFRESH_HANDOFF_FIELD, UPDATE_BRANCH_HELD_BY_REVIEW,
  type MainInheritanceReads, type OpenPrView, type SweepDeps, type UpdateBranchOutcome,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

// A design hold on a head behind main takes main once before a rebuild (W1-T10608, W1-T15108). Only a full pass could press
// that update, and a daemon that always has a run in flight ticks light passes alone, so the pull request stood still until
// the hold's limit closed it. The light pass now names the head for its one refresh admission.

type Row = Record<string, unknown>;
const NO_PLAN: Plan = { tasks: [], byId: new Map() };
const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const MAIN = "c".repeat(40);
const HEAD = "b".repeat(40);
const PR = 2522300;
const TASK = `W1-T${PR}`;
const PR_URL = `https://github.com/o/r/pull/${PR}`;
const CHECK = "coverage-shard (12/24)";

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 1, headSha: HEAD,
  headRefName: `run-${TASK}-1794000000000`, autoMergeArmed: false, mergeState: "clean", createdAt: ago(240), lastActivityAt: ago(60),
  changedFiles: ["src/subject.ts"], ciFailures: [{ name: CHECK, logTail: "AssertionError: census", conclusion: "FAILURE" }], ...over,
});

function designRows(): Row[] {
  const common = { task_id: TASK, head_sha: HEAD, run_id: "DESIGN-ROUND", host: "fixture-host", actor_pid: 777 };
  const round = { ...common, round_id: "DESIGN-ROUND:1", repair_pr_url: PR_URL };
  return [
    { step: "main.health.observed", ts: ago(90), sha: MAIN, state: "green", failing_checks: [] },
    { ...round, step: "fix.dispatch", ts: ago(62), mode: "ci-log" },
    { ...common, step: "fix.needs_design", ts: ago(61), contract_revision: "contract-A", reason: "the remedy is on main", covers_checks: [CHECK] },
    { ...round, step: "fix.done", ts: ago(60), fix_outcome: "NEEDS_DESIGN", subtype: "success" },
  ];
}

const unused = (name: string) => async () => assert.fail(`${name} must not run`);
const parkedPr = { readTaskShard: unused("readTaskShard"), reserveTaskId: () => assert.fail("no rebuild is numbered"),
  landTaskFiles: unused("landTaskFiles"), closePr: unused("closePr"), readHeldRebuilds: () => [] } as unknown as ParkedPrHost;

function fixture(t: TestContext, headHasMain = false, outcomes: UpdateBranchOutcome[] = [], over: Partial<SweepDeps> = {}) {
  const root = ownedFixtureDir(t, "design-hold-light").dir;
  const rows = designRows();
  const logs: Row[] = [];
  const pressed: string[] = [];
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "DESIGN-LIGHT", readLedger: () => [...rows],
    appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    readLedgerUnion: () => ({ complete: true, lines: rows }), readActiveWorkerCount: () => 0, now: () => NOW,
    readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows as never }),
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"), postReview: () => {},
    dispatchFix: () => assert.fail("a design hold dispatches no fix"), escalate: () => assert.fail("no person is asked"),
    readLiveState: (p) => ({ ok: true, state: "OPEN", headSha: p.headSha }), rereadPrAtAct: async (p) => p,
    readTaskContractRevision: () => "contract-A", readMainTip: async () => MAIN, parkedPr,
    mainInheritance: { contains: async () => headHasMain } as unknown as MainInheritanceReads,
    updateBranch: (pr) => { pressed.push(pr.headSha); return outcomes.shift() ?? "updated"; },
    ...over,
  };
  let views: OpenPrView[] = [];
  const hook = buildSweepLightHook("o", "r", { root } as never, effects.ledgerPath, "DESIGN-LIGHT", NO_PLAN,
    (step, extra) => { logs.push({ step, ...extra }); }, undefined, () => false, () => NO_PLAN, undefined, undefined, {
      effects: () => effects, readCompare: async () => ({ ahead_by: 0, files: [] }),
      openPrViews: () => Promise.resolve(structuredClone(views)), clock: { now: () => NOW },
    });
  return {
    rows, pressed,
    pass: async (next = view()) => {
      views = [next];
      await hook();
      assert.deepEqual(logs.filter((row) => row.step === "sweep_light.error"), []);
    },
    disposed: () => rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR && row.reason !== undefined)!,
    adoptions: () => rows.filter((row) => typeof row[DESIGN_HOLD_MAIN_ADOPTION_FIELD] === "string"),
  };
}

test("a design hold on a head behind main takes main through the light pass's admission, once per pull request", async (t) => {
  const f = fixture(t);
  await f.pass();
  assert.deepEqual(f.pressed, [], "the per-pull-request walk presses nothing");
  assert.equal(f.disposed().disposition, "wait");
  assert.equal(f.disposed().design_hold_main_adoption_decision, "updater-unavailable");
  assert.equal((f.disposed()[LIGHT_REFRESH_HANDOFF_FIELD] as Row).cause, DESIGN_HOLD_MAIN_CAUSE);

  await f.pass();
  assert.deepEqual(f.pressed, [HEAD]);
  assert.deepEqual(f.adoptions().map((row) => [row.pr_number, row.head_sha, row.outcome, row.surface, row.needs_design_round_id]),
    [[PR, HEAD, "updated", "light", "DESIGN-ROUND:1"]]);
  const admission = f.rows.findLast((row) => row.step === BASE_RED_REFRESH_ADMISSION_STEP)!;
  assert.deepEqual((admission.admitted as Row[]).map((row) => [row.pr_number, row.arm, row.outcome]), [[PR, DESIGN_HOLD_MAIN_CAUSE, "updated"]]);
});

test("a design-hold update that a live review holds is asked for again, and only the update that ran is recorded", async (t) => {
  const f = fixture(t, false, [UPDATE_BRANCH_HELD_BY_REVIEW, "updated"]);
  await f.pass();
  await f.pass();
  assert.deepEqual(f.adoptions(), [], "a held update spends nothing");
  await f.pass();
  assert.deepEqual(f.pressed, [HEAD, HEAD]);
  assert.deepEqual(f.adoptions().map((row) => row.outcome), ["updated"]);
});

test("a design hold whose head already has main, or whose adoption was attempted, is not handed to the light pass's admission", async (t) => {
  const current = fixture(t, true);
  await current.pass();
  await current.pass();
  assert.equal(current.disposed()[LIGHT_REFRESH_HANDOFF_FIELD], undefined);
  assert.deepEqual(current.pressed, []);

  const f = fixture(t, false, [], { escalate: () => {}, parkedPr: undefined });
  f.rows.push({ step: "sweep.disposed", ts: ago(30), pr_number: PR, head_sha: "a".repeat(40), [DESIGN_HOLD_MAIN_ADOPTION_FIELD]: "updated" });
  await f.pass();
  await f.pass();
  assert.equal(f.disposed()[LIGHT_REFRESH_HANDOFF_FIELD], undefined);
  assert.deepEqual(f.pressed, []);
});
