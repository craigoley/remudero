/**
 * W1-T19070 — A MAIN PROBE THAT TIMED OUT IS NOT RUN AGAIN FOR THE SAME HEAD.
 *
 * OBSERVED on core over about 26 hours to 2026-12-26: a probe that stopped a test file at its time limit let the fix round
 * go only while main stood still. Once main moved, the file was run again: 40 times, and it never failed on main.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { LoopBoundedChildTimeout } from "#src/lib/loop-bounded-child.js";
import { BASE_PROBE_RUNNING_REASON, DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
type BaseProbeResult = Awaited<ReturnType<NonNullable<SweepDeps["reproduceFailingTestsOnMain"]>>>;
const NOW = Date.now();
const PR = 9813;
const HEAD = "f".repeat(40);
const EARLIER_MAIN = "a".repeat(40);
const SUITE = "test/sweep/some-behaviour.test.ts";
const OTHER_SUITE = "test/sweep/another-behaviour.test.ts";
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const shard = (...suites: string[]): NonNullable<OpenPrView["ciFailures"]> => [{ name: "ci-shard (2/8)", conclusion: "FAILURE",
  logTail: suites.flatMap((suite, index) => [`not ok ${index + 1} - a behaviour of ${suite}`, "  ---", `  location: '/home/runner/work/remudero/remudero/${suite}:1:20'`, "  ..."]).join("\n") }];
const probe = (outcome: string, over: Row = {}, suites: string[] = [SUITE]): Row => ({ step: "sweep.base_reproduction", ts: ago(40), pr_number: PR,
  head_sha: HEAD, main_sha: EARLIER_MAIN, verdict: outcome === "passes" ? "clear" : outcome === "fails" ? "reproduced" : "unrunnable",
  files: suites.map((file) => ({ file, outcome, duration_ms: 5, cached: false })), ...over });
/** The reason production records when the probe stops a file at its time limit. */
const TIMED_OUT = `${new LoopBoundedChildTimeout("bwrap --die-with-parent node --test", 180_000)}`;
const timedOut = (over: Row = {}, reason: string | null = TIMED_OUT): Row => probe("unrunnable", { files: [{ file: SUITE, outcome: "unrunnable",
  duration_ms: 185_000, cached: false, ...(reason === null ? {} : { reason }) }], ...over });

let passes = 0;
/** One light pass over a red PR, at a main no probe has answered for, with a probe that finishes only after the pass is
 *  read. It must finish: a detached action still open here fails the next drain of any suite in the same process. */
async function sweepOnce(history: Row[], suites: string[] = [SUITE]) {
  const main = (passes += 1).toString(16).padStart(40, "c");
  const rows: Row[] = [
    // Every refresh question is settled for this head, so what is left is the fix round.
    ...["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"].map((step) => ({ step, ts: ago(120), pr_number: 1, outcome: "skipped" })),
    { step: "main.health.observed", ts: ago(120), sha: main, state: "green", failing_checks: [], decided_by_sha: "0".repeat(40) }, ...history];
  const dispatched: number[] = [];
  const probed: string[][] = [];
  let finishProbe!: (result: BaseProbeResult) => void;
  const probeRun = new Promise<BaseProbeResult>((resolve) => { finishProbe = resolve; });
  const view = (over: Partial<OpenPrView>): OpenPrView => ({
    prNumber: PR, prUrl: `https://github.com/o/r/pull/${PR}`, taskId: "W1-T9813", reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, createdAt: ago(90), lastActivityAt: ago(1), headSha: HEAD, headRefName: "run-W1-T9813-1", autoMergeArmed: false, ...over });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    ledgerPath: "/dev/null/timed-out-probe.ndjson", runId: "timed-out-probe-test", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); }, readMainTip: () => main, detachBaseProbe: true,
    reproduceFailingTestsOnMain: (_pr, asked) => { probed.push([...asked]); return probeRun; },
  };
  await runSweep([view({ ciFailures: shard(...suites) }),
    view({ prNumber: 6000, taskId: "W1-T6000", headSha: "e".repeat(40), checksState: "green", reviewState: "success" })], deps, DEFAULT_SWEEP_POLICY);
  const disposed = rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR)!;
  const read = { main, dispatched: [...dispatched], probed: [...probed], disposed, standDown: String(disposed.stand_down_reason ?? "") };
  finishProbe([]);
  await drainDetachedSweepActions();
  return read;
}

test("W1-T19070 criterion 1: a red whose probe timed out on an earlier main gets its fix round with no new main probe", async () => {
  const pass = await sweepOnce([timedOut()]);
  assert.equal(pass.standDown, "");
  assert.deepEqual([pass.dispatched, pass.probed], [[PR], []]);
  assert.equal(pass.disposed.main_probe_standing, EARLIER_MAIN, "the pass's row names the main that was probed");
});

test("W1-T19070 criterion 1: a timeout beside a file that passed on main stands too", async () => {
  const files = [{ file: SUITE, outcome: "unrunnable", duration_ms: 185_000, cached: false, reason: TIMED_OUT }, { file: OTHER_SUITE, outcome: "passes", duration_ms: 5, cached: false }];
  const pass = await sweepOnce([timedOut({ files })], [SUITE, OTHER_SUITE]);
  assert.deepEqual([pass.dispatched, pass.probed], [[PR], []]);
});

test("W1-T19070 criterion 2: every other unanswered red is still probed before any fix round", async () => {
  const failedHere = { file: SUITE, outcome: "fails", duration_ms: 5, cached: false };
  const cases: Array<[why: string, history: Row[], suites?: string[]]> = [
    ["the file could not run for another reason", [timedOut({}, "Error: unexecutable test path")]],
    ["the reason only mentions a timeout", [timedOut({}, `Error: after ${TIMED_OUT}`)]],
    ["no reason was recorded", [timedOut({}, null)]],
    ["the probe's setup failed", [timedOut({ setup_error: "no worktree" })]],
    ["the answer is for an earlier head", [timedOut({ head_sha: "1".repeat(40) })]],
    ["the answer is for another PR", [timedOut({ pr_number: 1 })]],
    ["a test file is red that the answer does not cover", [timedOut()], [SUITE, OTHER_SUITE]],
    ["another file of the same probe failed on main", [timedOut({ verdict: "partial", files: [{ file: SUITE, outcome: "unrunnable", duration_ms: 5, cached: false, reason: TIMED_OUT },
      { ...failedHere, file: OTHER_SUITE }] })], [SUITE, OTHER_SUITE]],
    ["an earlier probe of this head saw the file fail on main", [probe("fails", { ts: ago(50), verdict: "partial", files: [failedHere, { ...failedHere, file: OTHER_SUITE, outcome: "passes" }] }), timedOut()]],
    ["main has failed the file, seen from another PR", [timedOut(), probe("fails", { ts: ago(20), pr_number: 1, main_sha: "b".repeat(40) })]],
  ];
  for (const [why, history, suites = [SUITE]] of cases) {
    const pass = await sweepOnce(history, suites);
    assert.deepEqual(pass.probed, [suites], why);
    assert.deepEqual(pass.dispatched, [], why);
    assert.ok(pass.standDown.includes(`${BASE_PROBE_RUNNING_REASON} at main ${pass.main}`), `${why}: ${pass.standDown}`);
    assert.equal(pass.disposed.main_probe_standing, undefined, why);
  }
});
