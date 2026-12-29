/**
 * W1-T19785 — A TEST PROBE IN FLIGHT HOLDS NEITHER THE LIGHT PASS NOR A RESTART.
 *
 * OBSERVED on core, 2026-12-28: all test probes share one serial queue, and one red pull request had put lists of up to 32 test
 * files on it. Two pull requests that main had already fixed waited behind them for a trial merge, inside the light pass's walk,
 * so one pass stayed open for more than 36 minutes where the others of that day took at most 5. The probe itself counted as work
 * a restart must wait for, and it was older than any finished one, so 425 restart decisions in 25 minutes were all "wait".
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { BaseProbeResult } from "#src/lib/base-reproduction.js";
import {
  BASE_PROBE_RUNNING_REASON, DEFAULT_SWEEP_POLICY, detachedSweepActionCount, drainDetachedSweepActions, lightPassActionLengthsMs,
  LIGHT_REFRESH_HANDOFF_FIELD, restartDrainInventory, restartInterruptibleDetachedActionCount, runSweep, TRIAL_MERGE_RUNNING_REASON,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
type Outcome = "passes" | "fails";
/** A pass that waits for a trial merge never ends here, so the test says so instead of hanging. */
const BOUND = { timeout: 20_000 };
const NOW = Date.now();
const FILE = "test/sweep/some-behaviour.test.ts";
const CHECK = "ci-shard (2/8)";
const [HEAD, NEXT_HEAD, FIRST_MAIN, SECOND_MAIN, RUN_BASE] = ["f", "e", "a", "b", "0"].map((c) => c.repeat(40)) as [string, string, string, string, string];
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const REFRESH_STEPS = ["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"];
/** One row of every refresh step, older than the pull request: its refresh history is then complete without an archive. */
const history = (): Row[] => REFRESH_STEPS.map((step) => ({ step, ts: ago(600), pr_number: 1, head_sha: RUN_BASE }));
const greenMain = (): Row[] => [FIRST_MAIN, SECOND_MAIN].map((sha) => ({ step: "main.health.observed", ts: ago(20), sha, state: "green", failing_checks: [] }));
/** Main once carried this red, so a head still red on it may take the main that fixed it. */
const formerRed: Row = { step: "sweep.base_reproduction", ts: ago(300), pr_number: 1, head_sha: RUN_BASE, main_sha: "d".repeat(40), verdict: "reproduced",
  files: [{ file: FILE, outcome: "fails", duration_ms: 1, cached: false }] };

/** Light passes of one process over one red pull request and one ledger. A trial merge settles only when the test says so. */
async function withPasses(prNumber: number, rows: Row[], body: (f: {
  rows: Row[];
  pass: (main?: string, over?: Partial<OpenPrView>, peers?: OpenPrView[]) => Promise<string>;
  trials: Array<{ main: string; head: string; finish: (outcome: Outcome | Error) => Promise<void> }>;
  dispatched: number[];
  handedOver: () => boolean;
  view: (over?: Partial<OpenPrView>) => OpenPrView;
}) => Promise<void>, over: Partial<SweepDeps> = {}): Promise<void> {
  const trials: Array<{ main: string; head: string; finish: (outcome: Outcome | Error) => Promise<void> }> = [];
  const dispatched: number[] = [];
  const view = (change: Partial<OpenPrView> = {}): OpenPrView => ({
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, headSha: HEAD, headRefName: `run-W1-T${prNumber}-1794000000000`, autoMergeArmed: false, mergeState: "clean",
    createdAt: ago(120), lastActivityAt: ago(5), changedFiles: ["src/subject.ts"],
    ciFailures: [{ name: CHECK, logTail: `not ok 1 - ${FILE}`, conclusion: "FAILURE" }], ...change,
  });
  let main = FIRST_MAIN;
  const deps: SweepDeps = {
    ledgerPath: "/unused/test-probe/ledger.ndjson", runId: "W1-T19785", now: () => NOW, readActiveWorkerCount: () => 0,
    readLedger: () => rows.map((row) => ({ ...row })), appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"), escalate: () => {}, postReview: async () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }), rereadPrAtAct: async (pr) => pr,
    readMainTip: () => main,
    reproduceFailingTestsOnMain: async (_pr, files) => files.map((file) => ({ file, outcome: "passes", duration_ms: 1, cached: false })),
    readRedBaseRefreshFacts: async () => ({ baseChangedFiles: [FILE], prAddedLines: {} }),
    reproduceFailingTestsOnMerge: (pr, files, sha) => new Promise<BaseProbeResult>((resolve, reject) => {
      trials.push({ main: sha, head: pr.headSha, finish: async (outcome) => {
        if (outcome instanceof Error) reject(outcome);
        else resolve(files.map((file) => ({ file, outcome, duration_ms: 1, cached: false })));
        await new Promise((next) => setImmediate(next));
      } });
    }),
    detachBaseProbe: true, repairAdmissionSurface: "light", ...over,
  };
  const disposed = (number: number) => rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === number);
  try {
    await body({ rows, trials, dispatched, view, handedOver: () => disposed(prNumber)?.[LIGHT_REFRESH_HANDOFF_FIELD] !== undefined,
      pass: async (at = main, change = {}, peers = []) => {
        main = at;
        await runSweep([view(change), ...peers], deps, DEFAULT_SWEEP_POLICY);
        return String(disposed(prNumber)?.stand_down_reason);
      } });
  } finally {
    for (const trial of trials) await trial.finish("fails");
    await drainDetachedSweepActions();
  }
}
const running = (main: string) => new RegExp(`${TRIAL_MERGE_RUNNING_REASON} at main ${main}`);
const clearances = (rows: Row[], pr: number) => rows.filter((row) => row.step === "refresh.clearance" && row.pr_number === pr);

test("W1-T19785: a light pass ends while a trial merge still runs, and holds that head with no fix", BOUND, async () => {
  await withPasses(1978511, [...history(), ...greenMain(), formerRed], async (f) => {
    const reason = await f.pass();
    assert.equal(f.trials.length, 1, "the trial merge was started");
    assert.match(reason, running(FIRST_MAIN));
    assert.match(reason, /no fix dispatched or strike spent$/);
    assert.deepEqual([f.dispatched, f.handedOver(), clearances(f.rows, 1978511)], [[], false, []], "nothing is decided before the answer");
  });
});

test("W1-T19785: a later pass starts no second trial merge and acts on the answer, also when main has moved", BOUND, async () => {
  for (const [prNumber, outcome] of [[1978521, "passes"], [1978522, "fails"]] as const) {
    await withPasses(prNumber, [...history(), ...greenMain(), formerRed], async (f) => {
      await f.pass();
      assert.match(await f.pass(SECOND_MAIN), running(FIRST_MAIN));
      assert.equal(f.trials.length, 1, "one trial merge, however many passes come back");
      await f.trials[0]!.finish(outcome);
      assert.deepEqual(clearances(f.rows, prNumber).map((row) => [row.main_sha, row.refresh]), [[FIRST_MAIN, outcome === "passes"]]);
      await f.pass(SECOND_MAIN);
      assert.equal(f.trials.length, 1, "the answer is used, not asked for again");
      assert.deepEqual([f.handedOver(), f.dispatched], outcome === "passes" ? [true, []] : [false, [prNumber]]);
    });
  }
});

test("W1-T19785: a new head gets its own trial merge, and one that could not be recorded is asked for again", BOUND, async () => {
  let broken = false;
  const rows: Row[] = [...history(), ...greenMain(), formerRed];
  const logs: string[] = [];
  await withPasses(1978531, rows, async (f) => {
    await f.pass();
    await f.pass(FIRST_MAIN, { headSha: NEXT_HEAD });
    assert.deepEqual(f.trials.map((trial) => trial.head), [HEAD, NEXT_HEAD]);
    broken = true;
    await f.trials[1]!.finish("passes");
    broken = false;
    assert.deepEqual(logs, ["sweep.base_reproduction.queue_failed"]);
    assert.match(await f.pass(FIRST_MAIN, { headSha: NEXT_HEAD }), running(FIRST_MAIN));
    assert.equal(f.trials.length, 3);
  }, { log: (step) => { if (step === "sweep.base_reproduction.queue_failed") logs.push(step); },
    appendLine: (_path, row) => {
      if (broken) throw new Error("disk full");
      rows.push({ ts: new Date(NOW).toISOString(), ...row });
    } });
});

test("W1-T19785: every way to a branch refresh waits for a running trial merge without holding the pass", BOUND, async () => {
  // A held red whose refresh history cannot be read: only a trial merge may clear it.
  const stoodDown = (pr: number, check: string): Row => ({ step: "sweep.base_red.stood_down", ts: ago(60), pr_number: pr, head_sha: HEAD, check_name: check, main_sha: RUN_BASE });
  await withPasses(1978541, [...greenMain().slice(0, 1), stoodDown(1978541, CHECK)], async (f) => {
    const reason = await f.pass();
    assert.match(reason, /^base red: /);
    assert.match(reason, running(FIRST_MAIN));
    assert.deepEqual([f.trials.length, f.dispatched, f.handedOver()], [1, [], false]);
  });
  // A held rule red, which main's own run never observes: a clear probe of main, then the trial merge.
  const rule = { ciFailures: [{ name: "rule-checks", logTail: `rule-checks: failed suites: ${FILE}` }] };
  const observed = greenMain().map((row) => ({ ...row, observed_checks: ["ci"], decided_by_sha: row.sha }));
  await withPasses(1978542, [...history(), ...observed, stoodDown(1978542, "rule-checks")], async (f) => {
    const reason = await f.pass(FIRST_MAIN, rule);
    assert.match(reason, /rule-checks was held, and its branch refresh waits for the answer/);
    assert.match(reason, running(FIRST_MAIN));
    assert.deepEqual([f.trials.length, f.dispatched, f.handedOver()], [1, [], false]);
    await f.trials[0]!.finish("passes");
    await f.pass(FIRST_MAIN, rule);
    assert.equal(f.handedOver(), true);
  });
  // A repair round with no commit, on a red that an earlier refresh already left.
  const round = { task_id: "W1-T1978543", head_sha: HEAD, round_id: "round-1", strike: 1 };
  await withPasses(1978543, [...history(),
    { step: "fix.base_refreshed", ts: ago(60), pr_number: 1978543, head_sha: NEXT_HEAD, main_sha: RUN_BASE, red_checks: [CHECK], test_files: [FILE] },
    { step: "sweep.disposed", ts: ago(30), task_id: round.task_id, pr_number: 1978543, head_sha: HEAD, disposition: "blocked-fixable", acted: true },
    { step: "fix.dispatch", ts: ago(29), ...round, mode: "ci-log", verdict_regime: "executed" },
    { step: "fix.done", ts: ago(28), ...round, subtype: "success" }], async (f) => {
    const reason = await f.pass();
    assert.match(reason, /^no-commit CI fix: /);
    assert.match(reason, running(FIRST_MAIN));
    assert.deepEqual([f.trials.length, f.dispatched, f.handedOver()], [1, [], false]);
    await f.trials[0]!.finish("passes");
    await f.pass();
    assert.equal(f.handedOver(), true, "the trial merge clears the red, so the refresh is repeated");
  }, { readFailedRunBase: async () => RUN_BASE });
});

test("W1-T19785: a restart does not wait for a probe of main or of a trial merge", BOUND, async () => {
  assert.equal(detachedSweepActionCount(), 0, "precondition: no earlier action is left");
  const measured = lightPassActionLengthsMs().length;
  let answerMain!: () => void;
  const inFlight = (kind: string) => {
    assert.equal(detachedSweepActionCount(), 1, `${kind} runs`);
    assert.equal(restartInterruptibleDetachedActionCount(), 0, `${kind} does not make the daemon busy`);
    assert.deepEqual(restartDrainInventory(), []);
  };
  await withPasses(1978551, [...history(), ...greenMain(), formerRed], async (f) => {
    await f.pass();
    inFlight("a trial merge");
    const released: string[] = [];
    assert.deepEqual(await drainDetachedSweepActions({ boundMs: 0, freshness: true, onRelease: (action) => { released.push(action.actionKind); } }), []);
    assert.deepEqual(released, ["test-probe"]);
  });
  await withPasses(1978552, [...history(), ...greenMain()], async (f) => {
    assert.match(await f.pass(), new RegExp(BASE_PROBE_RUNNING_REASON));
    inFlight("a probe of main");
    answerMain();
  }, { reproduceFailingTestsOnMain: () => new Promise<BaseProbeResult>((resolve) => { answerMain = () => resolve([]); }) });
  assert.equal(lightPassActionLengthsMs().length, measured, "a probe's length never stands for a light-pass action's");
});
