// W1-T15842: a conflicted head under a design handoff read its task-contract revision to decide whether the record was amended.
// An unreadable read stood the whole pull request down ("wait"), so a head that only needed main taken in got no conflict round.
// The conflict-only round reads no contract, so it runs; a clean head, which needs the readable contract, keeps its stand-down.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { runSweep, type FixDispatchEvidence, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const TASK = "W1-T15842", PR = 24601, PR_URL = `https://github.com/o/r/pull/${PR}`;
const HELD = "3ddaee544d2f1f0d9a3c6b1e7f1a2b3c4d5e6f70", MAIN = "a1".repeat(20);
const FILES = [{ path: "src/lib/example.ts", oursDeleted: 0, theirsDeleted: 2 }];
const CONFLICTED: Partial<OpenPrView> = { mergeState: "dirty", mergeConflict: { files: FILES, oursLog: "branch changes", theirsLog: "main changes" } };

/** A pull request whose own conflict round asked a design question at HELD, and whose task contract can no longer be read. */
function fixture(t: TestContext) {
  const now = systemClock.now(), at = (ms: number) => new Date(now + ms).toISOString();
  const ledgerPath = join(ownedFixtureDir(t, "conflict-with-unreadable-revision").dir, "ledger.ndjson");
  const actor = { task_id: TASK, host: "fixture-host", actor_pid: 777 };
  const own = { ...actor, run_id: "DESIGN-ROUND", round_id: "DESIGN-ROUND:1", head_sha: HELD, repair_pr_url: PR_URL };
  writeFileSync(ledgerPath, "");
  const rows: Row[] = [
    { ...own, step: "fix.dispatch", ts: at(-3000), mode: "merge-conflict" },
    { ...actor, step: "fix.needs_design", ts: at(-2000), run_id: "DESIGN-ROUND", head_sha: HELD, reason: "choose where the reader lives",
      contract_revision: "contract-A" },
    { ...own, step: "fix.done", ts: at(-1000), subtype: "success", fix_outcome: "NEEDS_DESIGN" },
  ];
  appendFileSync(ledgerPath, rows.map(row => JSON.stringify(row) + "\n").join(""));
  const seen = { rounds: [] as Array<{ head: string; evidence: FixDispatchEvidence }>, updates: [] as string[], escalations: [] as string[] };
  const deps: SweepDeps = { ledgerPath, runId: "SWEEP", now: () => now,
    arm: () => assert.fail("a held pull request cannot arm"), close: () => assert.fail("a held pull request cannot close"),
    dispatchFix: (pr, evidence) => {
      seen.rounds.push({ head: pr.headSha, evidence });
      // The round has started and is still running, as a detached round is on the next pass.
      appendFileSync(ledgerPath, JSON.stringify({ ...own, run_id: "SWEEP-RUNNING", round_id: "SWEEP-RUNNING:1", head_sha: pr.headSha,
        step: "fix.dispatch", ts: at(-100), mode: "merge-conflict" }) + "\n");
    },
    escalate: (_pr, why) => { seen.escalations.push(why); },
    claimFixAdmission: () => ({ admitted: true }), readMainTip: () => MAIN,
    readTaskContractRevision: () => { throw new Error("plan source unavailable"); },
    updateBranch: async pr => { seen.updates.push(pr.headSha); return "updated" as const; },
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  };
  const view = (over: Partial<OpenPrView>): OpenPrView => ({ prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HELD,
    headRefName: `run-${TASK}-1792554338769`, autoMergeArmed: false, priorStrikes: 0, reviewState: "none", checksState: "red",
    unmetCriteria: [], lastActivityAt: at(0), createdAt: at(-60_000), mergeState: "clean",
    ciFailures: [{ name: "ci-shard (1/8)", logTail: "not ok 1 - fixture behavior" }], redRequiredChecks: ["ci-shard (1/8)"], ...over });
  const disposed = () => readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row)
    .findLast(row => row.step === "sweep.disposed")!;
  return { seen, disposed, pass: async (over: Partial<OpenPrView>, times = 1) => { for (let i = 0; i < times; i++) await runSweep([view(over)], deps); } };
}

test("W1-T15842 criterion 1: a conflicted PR still gets one conflict round when the progress contract revision is unreadable", async t => {
  const f = fixture(t);
  await f.pass(CONFLICTED);
  const row = f.disposed();
  assert.deepEqual([row.disposition, row.acted, row.design_hold_kept], ["conflicted", true, true], "the first pass dispatches");
  assert.match(String(row.reason), /task contract revision is unreadable \(Error: plan source unavailable\) — the conflict round runs/);
  assert.deepEqual(f.seen.rounds.map(round => [round.head, round.evidence.mergeConflict?.files]), [[HELD, FILES]], "with the captured files");
  await f.pass(CONFLICTED, 5);
  assert.equal(f.seen.rounds.length, 1, "a round already dispatched at this head is not dispatched again");
  assert.deepEqual([f.seen.updates, f.seen.escalations], [[], []], "no refresh GitHub refuses, and no question to a person");
});

test("W1-T15842 criterion 1: a clean head under the same handoff keeps its stand-down while the revision is unreadable", async t => {
  const f = fixture(t);
  await f.pass({}, 3);
  assert.equal(f.disposed().disposition, "wait");
  assert.match(String(f.disposed().reason), /terminal design handoff task contract revision unavailable.*plan source unavailable/);
  assert.deepEqual([f.seen.rounds.length, f.seen.updates.length, f.seen.escalations.length], [0, 0, 0]);
});
