/**
 * W1-T18996 — A FINISHED "MAIN IS FINE" ANSWER STANDS UNTIL THE HEAD CHANGES.
 *
 * OBSERVED on core over 2026-12-23 to 2026-12-25: a red head whose failing tests had passed on main was held for a new
 * probe each time main moved, up to 75 minutes before its fix round. None of the new probes found the red on main.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { BASE_PROBE_RUNNING_REASON, DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
type BaseProbeResult = Awaited<ReturnType<NonNullable<SweepDeps["reproduceFailingTestsOnMain"]>>>;
const NOW = Date.now();
const PR = 9811;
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
    prNumber: PR, prUrl: `https://github.com/o/r/pull/${PR}`, taskId: "W1-T9811", reviewState: "pending", checksState: "red", unmetCriteria: [],
    priorStrikes: 0, createdAt: ago(90), lastActivityAt: ago(1), headSha: HEAD, headRefName: "run-W1-T9811-1", autoMergeArmed: false, ...over });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    ledgerPath: "/dev/null/w1-t18996.ndjson", runId: "W1-T18996-test", now: () => NOW,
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

test("W1-T18996 criterion 1: a red whose tests passed on an earlier main gets its fix round with no new main probe", async () => {
  const pass = await sweepOnce([probe("passes")]);
  assert.equal(pass.standDown, "");
  assert.deepEqual([pass.dispatched, pass.probed], [[PR], []]);
  assert.equal(pass.disposed.main_probe_standing, EARLIER_MAIN, "the pass's row names the main that answered");
});

test("W1-T18996 criterion 1: an answer for more files than are red now still stands", async () => {
  const pass = await sweepOnce([probe("passes", {}, [OTHER_SUITE, SUITE])]);
  assert.deepEqual([pass.dispatched, pass.probed], [[PR], []]);
});

test("W1-T18996 criterion 2: every red without a standing clear answer is still probed before any fix round", async () => {
  const cases: Array<[why: string, history: Row[], suites?: string[]]> = [
    ["no probe has finished", []],
    ["the answer is for an earlier head", [probe("passes", { head_sha: "1".repeat(40) })]],
    ["the answer is for another PR", [probe("passes", { pr_number: 1 })]],
    ["a test file is red that the answer does not cover", [probe("passes")], [SUITE, OTHER_SUITE]],
    ["the probe could not run the file", [probe("unrunnable")]],
    ["the probe's setup failed", [probe("passes", { setup_error: "no worktree" })]],
    ["the newest answer is that the file failed", [probe("passes"), probe("fails", { ts: ago(20), main_sha: "b".repeat(40) })]],
    ["main has failed the file since, seen from another PR", [probe("passes"), probe("fails", { ts: ago(20), pr_number: 1, main_sha: "b".repeat(40) })]],
  ];
  for (const [why, history, suites = [SUITE]] of cases) {
    const pass = await sweepOnce(history, suites);
    assert.deepEqual(pass.probed, [suites], why);
    assert.deepEqual(pass.dispatched, [], why);
    assert.ok(pass.standDown.includes(`${BASE_PROBE_RUNNING_REASON} at main ${pass.main}`), `${why}: ${pass.standDown}`);
    assert.equal(pass.disposed.main_probe_standing, undefined, why);
  }
});
