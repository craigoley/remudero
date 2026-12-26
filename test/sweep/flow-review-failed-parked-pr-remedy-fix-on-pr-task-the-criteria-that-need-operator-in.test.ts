import assert from "node:assert/strict";
import { test } from "node:test";

import { PARKED_PR_REMEDY_STEP, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { runSweep, type OpenPrView, type SweepDeps, type UpdateBranchOutcome } from "#src/lib/sweep.js";

// W1-T17433: a round ended "needs design", and the parked-PR ladder then ran fix-on-pr on the same head and task record.
const TASK = "W1-T17433-FIXTURE";
const PR = 17433;
const PR_URL = `https://github.com/o/remudero/pull/${PR}`;
const HEAD = "17433ab".padEnd(40, "1");
const NEXT_HEAD = "17433cd".padEnd(40, "2");
const MAIN = "a".repeat(40);
const NOW = Date.parse("2026-12-22T12:00:00Z");
const CLAIM = "the gate admits the new scanner";
const WHY = "the scanner exclusion needs the operator's yes";

type Row = { step: string } & Record<string, unknown>;

function designRows(covers?: readonly string[]): Row[] {
  const common = { task_id: TASK, head_sha: HEAD, run_id: "DESIGN-ROUND", host: "fixture-host", actor_pid: 777 };
  const round = { ...common, round_id: "DESIGN-ROUND:1", repair_pr_url: PR_URL };
  return [
    { ...round, step: "fix.dispatch", ts: new Date(NOW - 3000).toISOString(), mode: "review-unmet-criterion" },
    { ...common, step: "fix.needs_design", ts: new Date(NOW - 2000).toISOString(), contract_revision: "contract-A", reason: WHY,
      ...(covers === undefined ? {} : { covers_criteria: covers, covers_checks: [] }) },
    { ...round, step: "fix.done", ts: new Date(NOW - 1000).toISOString(), fix_outcome: "NEEDS_DESIGN", subtype: "success" },
  ];
}

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1`, checksState: "green", reviewState: "failure",
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
  unmetCriteria: [{ claim: CLAIM, proof: "unit test: scanner", met: false, reason: "not met", proof_exec: "executed_fail" }],
  ...over,
} as OpenPrView);

function world(rows: Row[], revision = () => "contract-A") {
  const state = { escalated: 0, dispatched: 0 };
  const host: ParkedPrHost = {
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }), reserveTaskId: () => "W1-T99001",
    landTaskFiles: async () => ({ prUrl: "https://github.com/o/remudero/pull/99999" }), closePr: async () => {},
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t17433-ledger", runId: "w1-t17433", now: () => NOW,
    readLedger: () => rows, readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows }),
    appendLine: (_path, row) => { rows.push(row as Row); },
    fixProgressJudge: async () => ({ verdict: "continue", reason: "the judge permits another round" }),
    readTaskContractRevision: revision, readMainTip: async () => MAIN, behindMainByPr: new Map([[PR, 0]]),
    updateBranch: async (): Promise<UpdateBranchOutcome> => "updated", arm: () => {}, close: () => {},
    escalate: () => { state.escalated++; }, dispatchFix: () => { state.dispatched++; },
    claimFixAdmission: () => ({ admitted: true }), parkedPr: host,
  };
  return { deps, state, disposed: () => rows.findLast(row => row.step === "sweep.disposed")!,
    remedies: () => rows.filter(row => row.step === PARKED_PR_REMEDY_STEP) };
}

test("W1-T17433: a round that needs design is not repeated on the same head and task record", async () => {
  // A row with no coverage is the "criteria that need operator input" fix-on-pr; a claim the round did not cover is the other.
  for (const covers of [undefined, ["another claim"]]) {
    const w = world(designRows(covers));
    for (let pass = 0; pass < 2; pass++) {
      await runSweep([view()], w.deps);
      assert.equal(w.disposed().disposition, "wait");
      assert.match(String(w.disposed().reason), /no fix round is repeated \(W1-T17433\)/);
      assert.ok(String(w.disposed().reason).includes(WHY), "the row repeats the round's own reason");
    }
    assert.deepEqual(w.state, { escalated: 0, dispatched: 0 });
    assert.deepEqual(w.remedies().map(row => [row.remedy, row.outcome]), [["fix-on-pr", "refused"]], "written once, never as taken");
  }
});

test("W1-T17433: a new head or a changed task record starts a round again", async () => {
  const moved = world(designRows());
  await runSweep([view()], moved.deps);
  assert.equal(moved.state.dispatched, 0, "control: the unchanged head waits");
  await runSweep([view({ headSha: NEXT_HEAD })], moved.deps);
  assert.equal(moved.state.dispatched, 1, "a new head is due a round");

  let revision = "contract-A";
  const amended = world(designRows(), () => revision);
  await runSweep([view()], amended.deps);
  assert.equal(amended.disposed().disposition, "wait", "control: the unchanged record waits");
  revision = "contract-B";
  await runSweep([view()], amended.deps);
  assert.equal(amended.disposed().disposition, "blocked-fixable", "a changed record is due a round");
});

test("W1-T17433: a pull request with another blocker is handled as before", async () => {
  const held = world(designRows());
  await runSweep([view()], held.deps);
  assert.equal(held.disposed().disposition, "wait", "control: the design hold alone waits");

  // No design round: an unmet criterion still gets its fix round.
  const plain = world([]);
  await runSweep([view()], plain.deps);
  assert.equal(plain.disposed().disposition, "blocked-fixable");
  assert.equal(plain.state.dispatched, 1);

  // A merge conflict beside the design hold still gets its conflict round.
  const conflicted = world(designRows());
  await runSweep([view({ reviewState: "success", unmetCriteria: [], priorStrikes: 0, mergeState: "dirty",
    mergeConflict: { files: [{ path: "src/x.ts", oursDeleted: 0, theirsDeleted: 0 }], oursLog: "branch", theirsLog: "main" } })],
  conflicted.deps);
  assert.equal(conflicted.disposed().disposition, "conflicted");
  assert.equal(conflicted.state.dispatched, 1);
});
