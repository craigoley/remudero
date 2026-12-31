import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, type FixDispatchEvidence, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const TASK = "W1-T19711";
const PR = 77;
const PR_URL = "https://github.com/o/r/pull/77";
const HEAD = "a".repeat(40);
const REVISION = "contract-A";
const READ_ERROR = "plan source unavailable";
const CHECK = "ci-shard (1/8)";
const DESIGN_REASON = "the producer needs a design decision";

function fixture(t: TestContext, designHandoff = false) {
  const now = Date.now();
  const at = (offset: number) => new Date(now + offset).toISOString();
  const actor = { task_id: TASK, head_sha: HEAD, host: "fixture-host", actor_pid: 777 };
  const round = { ...actor, run_id: "EARLIER-SWEEP", round_id: "EARLIER-SWEEP:1", repair_pr_url: PR_URL };
  const recordedRead = { read_head_sha: HEAD, read_contract_revision: REVISION };
  const ledger = writeLedger([
    { ...round, step: "fix.dispatch", mode: "ci-log", ts: at(-5000) },
    ...(designHandoff ? [
      { ...round, ...recordedRead, step: "fix.needs_design", reason: DESIGN_REASON, contract_revision: REVISION, ts: at(-4000) },
      { ...round, step: "fix.done", fix_outcome: "NEEDS_DESIGN", subtype: "success", ts: at(-3000) },
    ] : []),
    { step: "sweep.disposed", pr_number: PR, head_sha: HEAD, run_id: round.run_id,
      disposition: "blocked-fixable", acted: true, ts: at(-2000) },
    { ...actor, ...recordedRead, step: "fix.stood_down", run_id: round.run_id, ts: at(-1000),
      ...(designHandoff ? { site: "rung.needs_design", reason: DESIGN_REASON } :
        { site: "rung.strike", reason: "base_inherited", read_checks_state: "red", read_red_checks: [CHECK] }) },
  ], { scope: t });

  const pr: OpenPrView = {
    prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD,
    headRefName: `run-${TASK}-${now}`, body: `Remudero-Task: ${TASK}\n`,
    autoMergeArmed: false, priorStrikes: 0, reviewState: "none", checksState: "red",
    unmetCriteria: [], lastActivityAt: at(0), createdAt: at(-60_000), mergeState: "clean",
    ciFailures: [{ name: CHECK, logTail: "not ok 1 - fixture behavior" }], redRequiredChecks: [CHECK],
  };
  const effects = { admissions: 0, rounds: [] as Array<{ head: string; evidence: FixDispatchEvidence }> };
  const failures: unknown[] = [];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "SWEEP", now: () => now, readMainTip: () => "b".repeat(40),
    arm: () => assert.fail("a blocked pull request cannot arm"),
    close: () => assert.fail("a blocked pull request cannot close"),
    escalate: () => {},
    dispatchFix: (head, evidence) => {
      effects.rounds.push({ head: head.headSha, evidence });
      if (evidence.mergeConflict !== undefined) {
        ledger.append([{ ...round, run_id: "CONFLICT-ROUND", round_id: "CONFLICT-ROUND:1", ts: at(0),
          step: "fix.dispatch", mode: "merge-conflict" }]);
      }
    },
    claimFixAdmission: () => { effects.admissions++; return { admitted: true }; },
    readActiveWorkerCount: () => 0,
    readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    readTaskContractRevision: () => { throw new Error(READ_ERROR); },
    log: (step, fields) => { if (step === "sweep.stand_down_hold.unreadable") failures.push(fields); },
  };
  const disposed = () => readLedgerLines(ledger.path).findLast(row => row.step === "sweep.disposed")!;
  return { pr, deps, effects, failures, disposed };
}

test("W1-T19711 criterion 1: a stood-down head whose contract read throws stays held and is not dispatched", async t => {
  const f = fixture(t);
  await runSweep([f.pr], f.deps);
  const row = f.disposed();
  assert.deepEqual({
    disposition: row.disposition,
    held: row.stand_down_hold,
    admissions: f.effects.admissions,
    dispatches: f.effects.rounds.length,
  }, { disposition: "refused-escalate", held: true, admissions: 0, dispatches: 0 });
});

test("W1-T19711 criterion 2: a conflicted head under a design handoff still gets its conflict round when the contract read throws", async t => {
  const f = fixture(t, true);
  f.pr.mergeState = "dirty";
  const conflict = { files: [{ path: "src/lib/example.ts", oursDeleted: 0, theirsDeleted: 0 }],
    oursLog: "branch changes", theirsLog: "main changes" };
  f.pr.mergeConflict = conflict;
  await runSweep([f.pr], f.deps);
  const row = f.disposed();
  assert.deepEqual([row.disposition, row.design_hold_kept, row.acted], ["conflicted", true, true]);
  assert.match(String(row.reason), /task contract revision is unreadable.*plan source unavailable/);

  await runSweep([f.pr], f.deps);
  assert.equal(f.effects.admissions, 1);
  assert.deepEqual(f.effects.rounds.map(({ head, evidence }) => ({
    head, conflict: evidence.mergeConflict, criteria: evidence.unmetCriteria, ciFailures: evidence.ciFailures,
  })), [{ head: HEAD, conflict, criteria: [], ciFailures: undefined }]);
});

test("W1-T19711 criterion 3: an unreadable non-conflict design handoff still waits and admits no fix", async t => {
  const f = fixture(t, true);
  await runSweep([f.pr], f.deps);
  const row = f.disposed();
  assert.equal(row.disposition, "wait");
  assert.match(String(row.reason), /terminal design handoff task contract revision unavailable.*plan source unavailable/);
  assert.deepEqual(f.effects, { admissions: 0, rounds: [] });
});

test("W1-T19711 criterion 4: a readable stood-down head with an unchanged revision is still refused-escalate", async t => {
  const f = fixture(t);
  f.deps.readTaskContractRevision = () => REVISION;
  await runSweep([f.pr], f.deps);
  const row = f.disposed();
  assert.deepEqual([row.disposition, row.stand_down_hold], ["refused-escalate", true]);
  assert.deepEqual(f.effects, { admissions: 0, rounds: [] });
});

test("W1-T19711 criterion 5: a failed stand-down contract read logs sweep.stand_down_hold.unreadable", async t => {
  const f = fixture(t);
  await runSweep([f.pr], f.deps);
  assert.deepEqual(f.failures, [{ pr_number: PR, head_sha: HEAD, reason: `Error: ${READ_ERROR}` }]);
  assert.equal(f.disposed().stand_down_hold, true, "the logged read failure leaves the hold in place");
});
