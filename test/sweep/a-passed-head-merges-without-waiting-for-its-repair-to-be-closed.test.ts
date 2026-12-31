/** W1-T20179 — a head that is green and has passed review ends its repair's CI wait inside the pass, and merges in that pass. */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as sweep from "#src/lib/sweep.js";
import type { FixCiWaitHandoff, OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const taskId = "W1-T20179";
const prNumber = 20179;
const prUrl = `https://github.com/o/r/pull/${prNumber}`;
const headSha = "a1".repeat(20);

function fixture(t: TestContext, withWorker = true) {
  const ledgerPath = join(ownedFixtureDir(t, "rmd-passed-handoff-").dir, "ledger.ndjson");
  const rows: Record<string, unknown>[] = [];
  const log = (step: string, fields?: Record<string, unknown>) =>
    void rows.push({ step, task_id: taskId, run_id: "pass", ts: new Date().toISOString(), ...fields });
  const handoff: FixCiWaitHandoff = { roundId: "round-1", headSha, priorHeadSha: "b2".repeat(20), strikes: 1, retriggers: 0, mode: "ci",
    ...(withWorker ? { workerRound: { runId: "fix-child", attempt: 1, round: "r1" } } : {}) };
  log("fix.dispatch", { round_id: "round-1", pr_number: prNumber });
  log("fix.done", { round_id: "round-1", pr_number: prNumber });
  log("fix.ci_wait_handoff", { pr_number: prNumber, pr_url: prUrl, head_sha: headSha, round_id: "round-1", handoff });
  log("review.posted", { pr_url: prUrl, head_sha: headSha, state: "success", capped: false, plan_only: false, proof_exec: ["executed_pass"] });
  const pr = (over: Partial<OpenPrView> = {}): OpenPrView => ({
    prNumber, taskId, prUrl, headSha, headRefName: `run-${taskId}-1798665000000`, checksState: "green", reviewState: "success",
    unmetCriteria: [], priorStrikes: 0, mergeState: "clean", autoMergeArmed: false, lastActivityAt: new Date().toISOString(), ...over,
  });
  const armed: number[] = [];
  const resumed: string[] = [];
  const pass = (view: OpenPrView, over: Partial<SweepDeps> = {}) => sweep.runSweep([view], {
    runId: "pass", ledgerPath, log, readLedger: () => [...rows], appendLine: (_path, row) => log(String(row.step), row),
    arm: (candidate) => { armed.push(candidate.prNumber); }, close: () => {}, escalate: () => {},
    dispatchFix: async (_candidate, evidence) => { resumed.push(evidence.resumeCi?.state ?? "ordinary"); return true; },
    ...over,
  });
  const of = (step: string) => rows.filter((row) => row.step === step);
  const save = () => writeFileSync(ledgerPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return { pass, pr, armed, resumed, of, save };
}

test("W1-T20179 criterion 1: a green, passed head arms in the pass that finds its handoff and starts no fix child", async (t) => {
  const f = fixture(t);
  await f.pass(f.pr());
  assert.deepEqual(f.resumed, [], "no child is queued for memory");
  assert.deepEqual(f.armed, [prNumber]);
});

test("W1-T20179 criterion 2: the pass writes the two rows a resumed child would write, once", async (t) => {
  const f = fixture(t);
  await f.pass(f.pr());
  await f.pass(f.pr());
  const ended = f.of("fix.live_round_resumed");
  assert.equal(ended.length, 1);
  assert.deepEqual([ended[0]!.pr_number, ended[0]!.head_sha, ended[0]!.round_id, ended[0]!.ci_wait_handoff, ended[0]!.ci],
    [prNumber, headSha, "round-1", true, "green"]);
  const outcome = f.of("fix.learnings_outcome");
  assert.equal(outcome.length, 1);
  assert.deepEqual([outcome[0]!.run_id, outcome[0]!.attempt, outcome[0]!.round, outcome[0]!.outcome, outcome[0]!.pushed_head_sha, outcome[0]!.rounds_to_green],
    ["fix-child", 1, "r1", "green", headSha, 1]);
  const bare = fixture(t, false);
  await bare.pass(bare.pr());
  assert.deepEqual([bare.of("fix.live_round_resumed").length, bare.of("fix.learnings_outcome").length], [1, 0]);
});

test("W1-T20179 criterion 2: a light pass, which cannot read the archives, leaves out the round count", async (t) => {
  const f = fixture(t);
  f.save();
  await f.pass(f.pr(), { repairAdmissionSurface: "light", readLedger: undefined });
  const outcome = f.of("fix.learnings_outcome");
  assert.equal(outcome.length, 1);
  assert.equal("rounds_to_green" in outcome[0]!, false);
});

test("W1-T20179 criterion 3: a handoff that is red or not yet reviewed still goes to a resumed child", async (t) => {
  const red = fixture(t);
  await red.pass(red.pr({ checksState: "red" }));
  assert.deepEqual([red.resumed, red.armed], [["red"], []]);
  const unreviewed = fixture(t);
  await unreviewed.pass(unreviewed.pr({ reviewState: "none" }));
  assert.deepEqual([unreviewed.resumed, unreviewed.armed], [["green"], []]);
});

test("W1-T20179 criterion 3: a passed head with a required check still running neither settles nor arms", async (t) => {
  const f = fixture(t);
  await f.pass(f.pr({ checksState: "pending", pendingRequiredChecks: ["ci-gate"] }));
  assert.deepEqual([f.resumed, f.armed, f.of("fix.live_round_resumed").length], [[], [], 0]);
});
