/**
 * W1-T17068 — A REFRESH SKIPPED BECAUSE CI IS RUNNING IS TAKEN WHEN THAT CI ENDS.
 *
 * Core ledger, 2026-12-16, #22470 at 0269b3c467: `comment-load-ratchet` was red while the rest of the run went on, main had
 * already fixed it, and the trial merge was clear. The value test skipped the refresh for the running CI, and the skip row
 * counted as the head's one refresh, so the next pass sent the head to the fix lane.
 *
 * The fixtures keep that pull request's shape: while CI runs the rollup reads "pending" with one required check already red,
 * and once it ends the rollup reads "red". The real `runSweep`, `runSweepLightPass` and `runLightPassRefreshAdmission`
 * write and read every row here; only GitHub, the workers and the probes are fakes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BASE_FIXED_REFRESH_STEP,
  BASE_RED_REFRESH_ADMISSION_STEP,
  BASE_RED_REFRESH_STEP,
  BASE_RED_STOOD_DOWN_STEP,
  DEFAULT_SWEEP_POLICY,
  REFRESH_ADMISSION_FORCED_BY,
  runLightPassRefreshAdmission,
  runSweep,
  runSweepLightPass,
  UPDATE_BRANCH_HELD_BY_REVIEW,
  type OpenPrView,
  type SweepDeps,
  type UpdateBranchOutcome,
} from "#src/lib/sweep.js";

type Row = Record<string, unknown>;

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PR = 22470;
const HEAD = "0269b3c467178682f720a753ed388a45bedc1d94";
const MAIN = "3ca3ee38a38fddf7439516f70f308f78e1529a91";
const NEXT_MAIN = "e20f3b48b758ff0d753af946be599da3505024b0";
const CHECK = "comment-load-ratchet";
const FILE = "test/an-update-branch-422-is-not-always-a-conflict.test.ts";
const SECOND_FILE = "test/the-pr-diff-reads-run-off-the-daemon-loop.test.ts";
const SKIP = "value-skip";
const REFRESH_STEPS = [BASE_FIXED_REFRESH_STEP, BASE_RED_REFRESH_STEP];
const WAITS_FOR_CI = /the branch refresh waits for (?:this head's CI to end|the light pass's refresh admission, whose last value test skipped it for this head's CI) — no fix dispatched/;

/** The head while its run goes on: one required check is red, the gate is still pending. */
function running(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR, prUrl: `https://github.com/craigoley/remudero/pull/${PR}`, taskId: "W1-T17061", headSha: HEAD,
    headRefName: "run-W1-T17061-1797411000000", reviewState: "success", checksState: "pending", checksPendingSince: ago(8),
    redRequiredChecks: [CHECK], unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, mergeState: "clean",
    createdAt: ago(120), lastActivityAt: ago(10), changedFiles: ["scripts/census-precheck.mjs"],
    ciFailures: [{ name: CHECK, logTail: `expiring-fixture-census refused:\n${FILE}`, conclusion: "FAILURE" }], ...over,
  };
}
/** The same head after that run ended with the same red. */
const ended = (over: Partial<OpenPrView> = {}) => running({ checksState: "red", checksPendingSince: undefined, ...over });
/** Another pull request, red on a check of its own, whose run has ended. */
const OTHER = 22471;
const other = (over: Partial<OpenPrView> = {}) => ended({ prNumber: OTHER, headSha: "d".repeat(40), redRequiredChecks: ["test-slow-shard (2/4)"],
  prUrl: `https://github.com/craigoley/remudero/pull/${OTHER}`, taskId: `W1-T${OTHER}`, headRefName: `run-W1-T${OTHER}-1797411000000`,
  ciFailures: [{ name: "test-slow-shard (2/4)", logTail: `not ok 1 - ${SECOND_FILE}`, conclusion: "FAILURE" }], ...over });

/** One row of every refresh step older than the pull request, so the live ledger covers its whole life, and a green main. */
const history = (): Row[] => [
  ...["fix.base_refreshed", ...REFRESH_STEPS, "refresh.clearance"]
    .map((step) => ({ step, ts: ago(600), pr_number: 1, head_sha: "0".repeat(40), outcome: "updated" })),
  { step: "main.health.observed", ts: ago(20), sha: MAIN, state: "green", failing_checks: [] },
];
const stoodDown = (): Row => ({ step: BASE_RED_STOOD_DOWN_STEP, ts: ago(60), pr_number: PR, head_sha: HEAD, check_name: CHECK, main_sha: MAIN });
/** The head has been its own red for longer than the stage backstop, as a pass recorded it. */
const stalled = (): Row => ({ ts: ago(90), step: "sweep.disposed", pr_number: PR, task_id: "W1-T17061", head_sha: HEAD,
  disposition: "blocked-fixable", acted: false, blocker: "own-red", blocker_since: ago(90) });

function board(seed: Row[] = [], over: Partial<SweepDeps> = {}) {
  const rows: Row[] = [...history(), ...seed];
  const updated: number[] = [];
  const dispatched: number[] = [];
  const escalated: string[] = [];
  const trialMerges: string[] = [];
  const ci = { running: true };
  const main = { sha: MAIN };
  const outcomes: Array<UpdateBranchOutcome | Error> = [];
  const passes = (files: readonly string[]) => files.map((file) => ({ file, outcome: "passes" as const, duration_ms: 5, cached: false }));
  const deps: SweepDeps = {
    ledgerPath: "/dev/null/w1-t17068.ndjson", runId: "W1-T17068-test", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => {}, close: () => {}, postReview: async () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    escalate: (_pr, reason) => { escalated.push(reason); },
    readMainTip: () => main.sha, behindMainByPr: new Map([[PR, 3], [OTHER, 3]]),
    reproduceFailingTestsOnMain: async (_pr, files) => passes(files),
    reproduceFailingTestsOnMerge: async (pr, files, mainSha) => {
      trialMerges.push(`${pr.prNumber}@${mainSha.slice(0, 7)}:${files.length}`);
      return passes(files);
    },
    readBranchProtectionStrict: async () => false,
    refreshCiRunForHead: async () => ci.running,
    refreshJudge: async () => "independent",
    updateBranch: (pr) => {
      updated.push(pr.prNumber);
      const outcome = outcomes.shift() ?? "updated";
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    ...over,
  };
  return {
    rows, updated, dispatched, escalated, trialMerges, ci, main, outcomes, deps,
    full: (prs: OpenPrView[], passOver: Partial<SweepDeps> = {}) => runSweep(prs, { ...deps, ...passOver }, DEFAULT_SWEEP_POLICY),
    /** A light pass as the daemon composes it: the whole-snapshot admission, then the fan-out, which carries no updateBranch. */
    light: async (prs: OpenPrView[], passOver: Partial<SweepDeps> = {}) => {
      await runLightPassRefreshAdmission(prs, { ...deps, ...passOver });
      await runSweepLightPass(prs, { ...deps, ...passOver, updateBranch: undefined }, DEFAULT_SWEEP_POLICY);
    },
    refreshes: (prNumber = PR) => rows.filter((row) => REFRESH_STEPS.includes(String(row.step)) && row.pr_number === prNumber)
      .map((row) => String(row.outcome)),
    disposed: () => rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR),
    reason: () => String(rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR)?.stand_down_reason),
    fixRows: () => rows.filter((row) => /^fix\.|^sweep\.fix\./.test(String(row.step)) && row.pr_number === PR),
  };
}

test("W1-T17068 criterion 1: a full pass that skipped the refresh for running CI requests it once when that CI ends with the same red, and dispatches no fix round", async () => {
  const arms: Array<[name: string, seed: Row[], over: Partial<SweepDeps>]> = [
    ["main's fix landed before this head was probed", [], {}],
    ["the head was held while main was red", [stoodDown()], {}],
    ["the stalled-stage report presses for a head no fix round may take", [stalled()], { actionable: () => false }],
  ];
  for (const [name, seed, over] of arms) {
    const b = board(seed, over);
    await b.full([running()]);
    assert.deepEqual(b.updated, [], `${name}: CI still runs at this head`);
    assert.deepEqual(b.refreshes(), [SKIP], name);

    b.ci.running = false;
    await b.full([ended()]);
    assert.deepEqual(b.updated, [PR], `${name}: the run ended, so the head takes main`);
    assert.deepEqual(b.refreshes(), [SKIP, "updated"], `${name}: the real refresh is recorded beside the skip`);
    assert.deepEqual(b.dispatched, [], `${name}: main's fix clears this red, not a worker`);
    assert.deepEqual(b.escalated, [], name);
  }

  // Main moved while the run went on, as it did twice for #22470: the new main is tried on its own, and the head still takes it once.
  const moved = board();
  await moved.full([running()]);
  moved.ci.running = false;
  moved.main.sha = NEXT_MAIN;
  await moved.full([ended()]);
  assert.deepEqual(moved.updated, [PR]);
  assert.deepEqual(moved.trialMerges, [`${PR}@${MAIN.slice(0, 7)}:1`, `${PR}@${NEXT_MAIN.slice(0, 7)}:1`]);
  assert.deepEqual(moved.dispatched, []);
});

test("W1-T17068 criterion 2: the light pass's refresh admission updates a head it skipped for running CI once, in a later light pass after that CI ends", async () => {
  const b = board();
  await b.light([running()]); // the fan-out names the head
  await b.light([running()]); // the admission takes it, and its value test skips the press
  assert.deepEqual(b.refreshes(), [SKIP]);
  await b.light([running()]);
  assert.deepEqual(b.updated, []);
  assert.deepEqual(b.refreshes(), [SKIP], "a repeated skip adds no row");
  assert.equal(b.trialMerges.length, 1);
  assert.match(b.reason(), WAITS_FOR_CI);

  b.ci.running = false;
  await b.light([ended()]);
  assert.deepEqual(b.updated, [PR]);
  assert.deepEqual(b.refreshes(), [SKIP, "updated"]);
  await b.light([ended()]);
  assert.deepEqual(b.updated, [PR], "a view that still shows the old head is not pressed again");
  assert.deepEqual(b.dispatched, []);
  assert.deepEqual(b.escalated, []);

  // A head a full pass skipped, then held behind another head's refresh: the light replay of held heads still asks the value test.
  const held = board();
  await held.full([running()]);
  held.rows.push({ ts: ago(0), step: BASE_RED_REFRESH_ADMISSION_STEP, surface: "full", signal: "slow-start", width: 1,
    admitted: [{ pr_number: OTHER, head_sha: "d".repeat(40), arm: "base-fixed", outcome: "updated", refreshed_head: "e".repeat(40) }],
    waiting: [{ pr_number: PR, head_sha: HEAD, arm: "base-fixed", held_since: ago(10), behind: [OTHER],
      refresh_row: { run_id: "full", task_id: "W1-T17061", step: BASE_FIXED_REFRESH_STEP, pr_number: PR, head_sha: HEAD, main_sha: MAIN,
        test_files: [FILE], check_names: [CHECK] } }] });
  await runLightPassRefreshAdmission([running()], held.deps);
  assert.deepEqual(held.updated, [], "the run at this head is not cancelled by the replay");
  assert.deepEqual(held.refreshes(), [SKIP]);
  // The replay's own admission row holds no waiting head, so the fan-out names the head again, and the next pass takes it.
  held.ci.running = false;
  await held.light([ended()]);
  await held.light([ended()]);
  assert.deepEqual(held.updated, [PR]);
});

test("W1-T17068 criterion 3: while that CI runs, repeated passes dispatch no fix, spend no strike, raise no escalation, run the trial merge once and write the skipped refresh once", async () => {
  // The stage is past its backstop, so a pass that gave up on the refresh would report it and escalate.
  for (const over of [{}, { actionable: () => false }] as Array<Partial<SweepDeps>>) {
    const b = board([stalled()], over);
    for (let pass = 0; pass < 3; pass += 1) {
      await b.full([running()]);
      await b.light([running()]);
    }
    assert.deepEqual(b.updated, []);
    assert.deepEqual(b.dispatched, []);
    assert.deepEqual(b.escalated, []);
    assert.deepEqual(b.fixRows(), [], "no strike, dispatch or fix child is recorded");
    assert.deepEqual(b.rows.filter((row) => row.step === "pr.stuck"), []);
    assert.deepEqual(b.trialMerges, [`${PR}@${MAIN.slice(0, 7)}:1`]);
    assert.deepEqual(b.refreshes(), [SKIP]);
    assert.equal(b.rows.filter((row) => row.step === "refresh.clearance" && row.pr_number === PR).length, 1);
  }

  const said = board();
  await said.full([running()]);
  assert.match(said.reason(), WAITS_FOR_CI, "the first skip says what the head waits for");
  assert.equal(said.disposed()?.acted, false);
  await said.full([running()]);
  assert.match(said.reason(), WAITS_FOR_CI, "and so does a repeated one");

  // A red that grows while the run goes on is a different trial merge, never covered by the first one.
  await said.full([running({ ciFailures: [{ name: CHECK, logTail: `${FILE}\n${SECOND_FILE}`, conclusion: "FAILURE" }] })]);
  assert.deepEqual(said.trialMerges.map((merge) => merge.at(-1)), ["1", "2"]);

  // Slow start admits one press a pass. A skip starts no CI, so on every pass that press is left for the head that can use it.
  const slot = board([], { refreshCiRunForHead: async (pr) => pr.prNumber === PR });
  await slot.full([running({ createdAt: ago(300) }), other()]);
  assert.deepEqual(slot.updated, [OTHER], "the skipped head does not hold the slot");
  const admission = slot.rows.findLast((row) => row.step === BASE_RED_REFRESH_ADMISSION_STEP);
  assert.equal(admission?.width, 1);
  assert.deepEqual((admission?.admitted as Row[]).map((entry) => [entry.pr_number, entry.outcome]), [[PR, SKIP], [OTHER, "updated"]]);
  // Nor does a pass that only skips forget the refresh whose CI the admission still waits for.
  slot.rows.push({ ...admission, admitted: (admission?.admitted as Row[]).slice(0, 1) });
  const unstarted = other({ headSha: "e".repeat(40), checksState: "pending", redRequiredChecks: [], ciFailures: [] });
  await slot.full([running(), unstarted]);
  const after = slot.rows.findLast((row) => row.step === BASE_RED_REFRESH_ADMISSION_STEP);
  assert.equal(after?.signal, "waiting");
  assert.deepEqual(after?.ci_not_started, [OTHER]);
});

test("W1-T17068 criterion 4: invariant:one-refresh-per-head — a requested update is never sent twice whatever GitHub answered, and one a live review held spends nothing", async () => {
  const answers: Array<UpdateBranchOutcome | Error> = ["updated", "conflict", "head-moved", "up-to-date", "error", new Error("422 merge conflict")];
  for (const answer of answers) {
    const recorded = answer instanceof Error ? `error: ${answer.message}` : answer;
    for (const surface of ["full", "light"] as const) {
      const b = board();
      b.ci.running = false;
      b.outcomes.push(answer);
      for (let pass = 0; pass < 4; pass += 1) await b[surface]([ended()]);
      assert.deepEqual(b.updated, [PR], `${surface}: ${recorded}`);
      assert.deepEqual(b.refreshes(), [recorded], `${surface}: ${recorded}`);
    }
  }
  for (const surface of ["full", "light"] as const) {
    const b = board();
    b.ci.running = false;
    b.outcomes.push(UPDATE_BRANCH_HELD_BY_REVIEW);
    for (let pass = 0; pass < 4; pass += 1) await b[surface]([ended()]);
    assert.deepEqual(b.updated, [PR, PR], `${surface}: asked again once the review let the head go, then never more`);
    assert.deepEqual(b.refreshes(), [UPDATE_BRANCH_HELD_BY_REVIEW, "updated"]);
    assert.ok(b.rows.filter((row) => REFRESH_STEPS.includes(String(row.step)) && row.pr_number === PR)
      .every((row) => row.forced_by === REFRESH_ADMISSION_FORCED_BY));
  }
});
