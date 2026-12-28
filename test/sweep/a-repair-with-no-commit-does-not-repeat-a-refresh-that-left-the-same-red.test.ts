/**
 * A REPAIR ROUND THAT COMMITTED NOTHING TAKES MAIN ONCE FOR A RED, NOT ONCE FOR EVERY HEAD.
 *
 * When a round changes nothing and main has moved, the sweep merges main into the branch (W1-T11294). That was bounded
 * once per head, but the refresh makes a new head. Core #25008 took main four times on one `comment-load-ratchet` red of
 * its own, with a full CI run and a repair round each time. W1-T8396 rule 3 already says a refresh that left a red is
 * repeated only when a trial merge clears it; this arm neither read that history nor added to it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import {
  DEFAULT_SWEEP_POLICY, LIGHT_REFRESH_HANDOFF_FIELD, runLightPassRefreshAdmission, runSweep, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PR = 25008;
const TASK = "W1-T19578";
const [FIRST, SECOND, RUN_BASE, MAIN] = ["a", "e", "b", "c"].map((c) => c.repeat(40)) as [string, string, string, string];
const FILE = "test/sweep/a-suite-the-branch-broke.test.ts";
const RATCHET = [{ name: "comment-load-ratchet", logTail: "an expiring date", conclusion: "FAILURE" }];
const SUITE = [{ name: "coverage-shard (8/8)", logTail: `not ok 1 - ${FILE}`, conclusion: "FAILURE" }];

const view = (headSha: string, ciFailures = RATCHET): OpenPrView => ({
  prNumber: PR, prUrl: `https://github.com/o/r/pull/${PR}`, taskId: TASK, headSha, headRefName: `run-${TASK}-1794000000000`,
  reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, mergeState: "clean",
  createdAt: ago(120), lastActivityAt: ago(5), changedFiles: ["src/subject.ts"],
  // The gate and the matrix's own summary are red beside every failure, so neither may make two reds look the same.
  ciFailures: [...ciFailures, { name: "ci", logTail: "", conclusion: "FAILURE" }, { name: "ci-gate", logTail: "", conclusion: "FAILURE" }],
});
/** A repair round at this head that ended without a commit. */
const emptyRound = (headSha: string): Row[] => [
  { step: "sweep.disposed", ts: ago(30), task_id: TASK, pr_number: PR, head_sha: headSha, disposition: "blocked-fixable", acted: true },
  { step: "fix.dispatch", ts: ago(29), task_id: TASK, head_sha: headSha, round_id: `round-${headSha[0]}`, strike: 1, mode: "ci-log", verdict_regime: "executed" },
  { step: "fix.done", ts: ago(28), task_id: TASK, head_sha: headSha, round_id: `round-${headSha[0]}`, strike: 1, subtype: "success" },
];
/** One row of every refresh step, older than the pull request: its refresh history is then complete without an archive. */
const history = (): Row[] => ["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"]
  .map((step) => ({ step, ts: ago(600), pr_number: 1, head_sha: "0".repeat(40) }));

function fixture(over: Partial<SweepDeps> = {}) {
  const rows: Row[] = [...history(), ...emptyRound(FIRST), ...emptyRound(SECOND)];
  const pressed: string[] = [];
  const dispatched: string[] = [];
  const parked: string[] = [];
  const probed: string[] = [];
  let baseReads = 0;
  const judge: FixProgressJudge = async (facts) => { parked.push(String(facts.parkedReason)); return { verdict: "continue", reason: "a new plan" }; };
  const deps: SweepDeps = {
    ledgerPath: "/unused/refresh-loop", runId: "refresh-loop", now: () => NOW,
    readLedger: () => rows.map((row) => ({ ...row })), appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"), escalate: () => assert.fail("unexpected escalation"),
    dispatchFix: (pr) => { dispatched.push(pr.headSha); },
    readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    readMainTip: () => MAIN,
    readFailedRunBase: async () => { baseReads++; return RUN_BASE; },
    updateBranch: (pr) => { pressed.push(pr.headSha); return "updated"; },
    fixProgressJudge: judge,
    ...over,
  };
  return {
    rows, deps, pressed, dispatched, parked, probed, baseReads: () => baseReads,
    pass: async (pr: OpenPrView, more: Partial<SweepDeps> = {}) => {
      await runSweep([pr], { ...deps, ...more }, DEFAULT_SWEEP_POLICY);
      return rows.findLast((row) => row.step === "sweep.disposed")!;
    },
  };
}

test("a repair with no commit takes main once for a red, and the same red on the refreshed head goes to the progress judge", async () => {
  const f = fixture();
  await f.pass(view(FIRST));
  assert.deepEqual(f.pressed, [FIRST], "the first refresh is taken as before");
  assert.deepEqual(f.rows.filter((row) => row.step === "fix.base_refreshed" && row.pr_number === PR)
    .map((row) => [row.head_sha, row.main_sha, row.red_checks, row.test_files]), [[FIRST, MAIN, ["comment-load-ratchet"], []]]);
  assert.deepEqual(f.parked, []);

  const second = await f.pass(view(SECOND));
  assert.deepEqual(f.pressed, [FIRST], "main is not merged again");
  assert.equal(second.no_commit_refresh_repeat, true);
  assert.match(f.parked[0]!, /^rerun-still-red: a branch refresh already left this red/);
  assert.deepEqual(f.dispatched, [SECOND], "the judge let the repair go on");

  // The decision is recorded once for the head: the next pass asks GitHub nothing more about it.
  const reads = f.baseReads();
  await f.pass(view(SECOND));
  assert.equal(f.baseReads(), reads);
  assert.deepEqual(f.pressed, [FIRST]);
});

test("a repair with no commit still takes main for a red no refresh has left", async () => {
  const f = fixture();
  await f.pass(view(FIRST));
  await f.pass(view(SECOND, [{ name: "lint", logTail: "a new error", conclusion: "FAILURE" }]));
  assert.deepEqual(f.pressed, [FIRST, SECOND]);
  assert.deepEqual(f.parked, []);
});

test("a repair with no commit repeats a refresh only when the failing test passes on a trial merge", async () => {
  for (const outcome of ["passes", "fails"] as const) {
    const f = fixture();
    const trial: Partial<SweepDeps> = {
      readRedBaseRefreshFacts: async () => ({ baseChangedFiles: [FILE], prAddedLines: {} }),
      reproduceFailingTestsOnMerge: async (_pr, files) => { f.probed.push(...files); return files.map((file) => ({ file, outcome, duration_ms: 1, cached: false })); },
    };
    await f.pass(view(FIRST, SUITE), trial);
    assert.deepEqual(f.probed, [], "a first refresh waits for no trial merge");
    await f.pass(view(SECOND, SUITE), trial);
    assert.deepEqual(f.probed, [FILE]);
    assert.deepEqual(f.pressed, outcome === "passes" ? [FIRST, SECOND] : [FIRST]);
    assert.equal(f.parked.length, outcome === "passes" ? 0 : 1);
  }
});

test("a light pass records the refresh of a repair with no commit and hands over no repeat of it", async () => {
  const f = fixture({ updateBranch: undefined, repairAdmissionSurface: "light" });
  const press: Partial<SweepDeps> = { updateBranch: (pr) => { f.pressed.push(pr.headSha); return "updated"; } };
  const handed = await f.pass(view(FIRST));
  assert.ok(handed[LIGHT_REFRESH_HANDOFF_FIELD], "the first refresh is handed to the pass's one admission");
  await runLightPassRefreshAdmission([view(FIRST)], { ...f.deps, ...press });
  assert.deepEqual(f.pressed, [FIRST]);
  assert.deepEqual(f.rows.filter((row) => row.step === "fix.base_refreshed" && row.pr_number === PR).map((row) => row.red_checks), [["comment-load-ratchet"]]);

  const second = await f.pass(view(SECOND));
  assert.equal(second[LIGHT_REFRESH_HANDOFF_FIELD], undefined);
  assert.equal(second.no_commit_refresh_repeat, true);
  await runLightPassRefreshAdmission([view(SECOND)], { ...f.deps, ...press });
  assert.deepEqual(f.pressed, [FIRST]);
});

test("a repeated red that main itself held is left to the base-red refresh, not judged", async () => {
  const f = fixture();
  await f.pass(view(FIRST));
  f.rows.push(
    { step: "sweep.base_red.stood_down", ts: ago(20), pr_number: PR, head_sha: SECOND, check_name: "comment-load-ratchet", main_sha: RUN_BASE },
    { step: "main.health.observed", ts: ago(10), sha: MAIN, state: "green", failing_checks: [] });
  const second = await f.pass(view(SECOND));
  assert.deepEqual(f.parked, []);
  assert.notEqual(second.no_commit_refresh_repeat, true);
  assert.match(String(second.stand_down_reason), /^base red: comment-load-ratchet was held while main was red/);
});
