/**
 * W1-T19709 — A FINISHED MAIN PROBE THAT SHOWS THE PULL REQUEST'S OWN RED STANDS WHEN MAIN MOVES.
 *
 * OBSERVED on core on 2026-12-28: of #25136's three red test files one failed on main too. Each of its eight finished
 * probes in 50 minutes was dropped because main had moved, so no fix round started.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { BASE_PROBE_RUNNING_REASON, DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
type BaseProbeResult = Awaited<ReturnType<NonNullable<SweepDeps["reproduceFailingTestsOnMain"]>>>;
const NOW = Date.now();
const PR = 9817;
const HEAD = "f".repeat(40);
const EARLIER_MAIN = "a".repeat(40);
const SUITE = "test/sweep/some-behaviour.test.ts";
const OTHER_SUITE = "test/sweep/another-behaviour.test.ts";
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const shard = (...suites: string[]): NonNullable<OpenPrView["ciFailures"]> => [{ name: "ci-shard (2/8)", conclusion: "FAILURE",
  logTail: suites.flatMap((suite, index) => [`not ok ${index + 1} - a behaviour of ${suite}`, "  ---", `  location: '/home/runner/work/remudero/remudero/${suite}:1:20'`, "  ..."]).join("\n") }];
/** One finished probe of this head: what each file did on main. */
const probe = (outcomes: Record<string, string>, over: Row = {}): Row => ({ step: "sweep.base_reproduction", ts: ago(40), pr_number: PR,
  head_sha: HEAD, main_sha: EARLIER_MAIN, verdict: "partial",
  files: Object.entries(outcomes).map(([file, outcome]) => ({ file, outcome, duration_ms: 5, cached: false })), ...over });
const PARTIAL = { [SUITE]: "passes", [OTHER_SUITE]: "fails" };

let passes = 0;
/** One light pass over a red PR, at a main no probe has answered for, with a probe that finishes only after the pass is
 *  read. It must finish: a detached action still open here fails the next drain of any suite in the same process. */
async function sweepOnce(history: Row[], suites: string[] = [SUITE, OTHER_SUITE]) {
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
    prNumber: PR, prUrl: `https://github.com/o/r/pull/${PR}`, taskId: "W1-T9817", reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, createdAt: ago(90), lastActivityAt: ago(1), headSha: HEAD, headRefName: "run-W1-T9817-1", autoMergeArmed: false, ...over });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    ledgerPath: "/dev/null/own-red-probe.ndjson", runId: "own-red-probe-test", now: () => NOW,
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

test("W1-T19709: a file that passed on an earlier main starts the fix round though another file fails there", async () => {
  const pass = await sweepOnce([probe(PARTIAL)]);
  assert.equal(pass.standDown, "");
  assert.deepEqual([pass.dispatched, pass.probed], [[PR], []]);
  assert.equal(pass.disposed.main_probe_standing, EARLIER_MAIN, "the pass's row names the main that answered");
});

test("W1-T19709: a red that no finished probe showed to be the pull request's own is still probed first", async () => {
  const cases: Array<[why: string, history: Row[], suites?: string[]]> = [
    ["no file passed on main", [probe({ [SUITE]: "unrunnable", [OTHER_SUITE]: "fails" })]],
    ["every file failed on main", [probe({ [SUITE]: "fails", [OTHER_SUITE]: "fails" }, { verdict: "reproduced" })]],
    ["the answer is for an earlier head", [probe(PARTIAL, { head_sha: "1".repeat(40) })]],
    ["the probe's setup failed", [probe(PARTIAL, { setup_error: "no worktree" })]],
    ["the file that passed is not red now", [probe(PARTIAL)], [OTHER_SUITE]],
    ["main has failed the passing file since, seen from another PR",
      [probe(PARTIAL), probe({ [SUITE]: "fails" }, { ts: ago(20), pr_number: 1, main_sha: "b".repeat(40), verdict: "reproduced" })]],
  ];
  for (const [why, history, suites = [SUITE, OTHER_SUITE]] of cases) {
    const pass = await sweepOnce(history, suites);
    assert.deepEqual(pass.probed, [suites], why);
    assert.deepEqual(pass.dispatched, [], why);
    assert.ok(pass.standDown.includes(`${BASE_PROBE_RUNNING_REASON} at main ${pass.main}`), `${why}: ${pass.standDown}`);
    assert.equal(pass.disposed.main_probe_standing, undefined, why);
  }
});
