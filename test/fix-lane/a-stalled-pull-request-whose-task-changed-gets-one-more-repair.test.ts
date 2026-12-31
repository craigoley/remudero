import assert from "node:assert/strict";
import { test } from "node:test";

import { taskContractRevision } from "#src/lib/escalate.js";
import { buildFixProgressInput } from "#src/lib/fix-progress-judge.js";
import type { ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type FixDispatchEvidence, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

type Row = Record<string, unknown>;
const TASK = "W1-T19970-FIXTURE";
const PR = 19970;
const HEAD = "a".repeat(40);
const CHECK = "unit";
const NOW = Date.now();
const taskText = (amended: boolean) => `- id: ${TASK}\n  title: Repair the check\n  repo: remudero\n` +
  `  type: implement\n  verify: auto\n  risk: low\n  status: queued\n  attempts: 0\n  depends_on: []\n` +
  `  files: [src/lib/sweep.ts${amended ? ", test/fix-lane/repair.test.ts" : ""}]\n` +
  `  acceptance:\n    - claim: the check passes\n      proof: "unit test: repair passes"\n`;
const revision = (amended: boolean) => taskContractRevision(parseTasksFromYaml(taskText(amended), "fixture.yaml")[0]!);
const OLD = revision(false);
const NEW = revision(true);
const common = { task_id: TASK, pr_number: PR, head_sha: HEAD };
const pr: OpenPrView = {
  prNumber: PR, prUrl: `https://github.com/o/remudero/pull/${PR}`, taskId: TASK, headSha: HEAD,
  body: `Remudero-Task: ${TASK}`, checksState: "red", reviewState: "pending", unmetCriteria: [],
  ciFailures: [{ name: CHECK, logTail: "not ok 1 - repair passes" }],
  autoMergeArmed: false, priorStrikes: 1, lastActivityAt: new Date(NOW).toISOString(),
};

function history(): Row[] {
  return Array.from({ length: 4 }, (_, i) => [
    { ...common, step: "fix.progress_judged", contract_revision: OLD, verdict: "continue" },
    { ...common, step: "fix.dispatch", round_id: `r${i}`, ci_failures: [{ check: CHECK }] },
    { ...common, step: "fix.done", round_id: `r${i}`, fix_outcome: "FIXED", subtype: "commit_refused" },
  ]).flat();
}
const stronger: Row = { ...common, step: "fix.stall_remedy", criterion: CHECK,
  remedy: "stronger-worker", outcome: "taken", mount: "step_up", rounds: 3 };
const spent: Row[] = [stronger,
  { ...common, step: "fix.stall_remedy", criterion: CHECK, remedy: "amend-criterion", outcome: "skipped", rounds: 4 },
  { ...common, step: "fix.stall_remedy", criterion: CHECK, remedy: "operator-input", outcome: "taken", rounds: 4 }];

function world(rows: Row[], readRevision: () => string | undefined = () => NEW) {
  const dispatched: FixDispatchEvidence[] = [], closed: string[] = [], landed: string[] = [], logs: Row[] = [];
  const parkedPr: ParkedPrHost = {
    readTaskShard: async () => ({ outcome: "read", target: { owner: "o", repo: "remudero", checkoutDir: "/unused" },
      shard: { relPath: `plan/tasks.d/${TASK}.yaml`, text: taskText(true) } }),
    reserveTaskId: () => "W1-T99999",
    landTaskFiles: async files => { landed.push(...files.map(f => f.content)); return { prUrl: "https://github.com/o/remudero/pull/99999" }; },
    closePr: async url => { closed.push(url); },
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t19970-ledger", runId: "stall-amendment", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    readTaskContractRevision: readRevision, log: (step, fields) => { logs.push({ step, ...fields }); },
    fixProgressJudge: async () => ({ verdict: "continue", reason: "try the repair" }),
    rerunFailedChecks: async () => ({ outcome: "rerun", runIds: [1] }),
    arm: () => {}, close: () => {}, escalate: () => {}, claimFixAdmission: () => ({ admitted: true }),
    dispatchFix: (_pr, evidence) => {
      dispatched.push(evidence);
      rows.push({ ...common, step: "fix.dispatch", mode: "ci-log", round_id: "extra", ci_failures: [{ check: CHECK }] });
    },
    parkedPr,
  };
  const pass = () => runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
  const remedies = () => rows.filter(row => row.step === "fix.stall_remedy");
  return { pass, dispatched, closed, landed, logs, remedies };
}

test("W1-T19970: a task changed after the last round gets a repair round, not a close", async () => {
  const rows = [...history(), ...spent];
  // A judgment written after the last round knows the amendment, but no worker has used it.
  rows.push({ ...common, step: "fix.progress_judged", contract_revision: NEW, verdict: "continue" });
  const w = world(rows);
  await w.pass();
  assert.deepEqual({ closed: w.closed, heldRebuilds: w.landed.length }, { closed: [], heldRebuilds: 0 });
  assert.equal(w.dispatched.length, 1);
  assert.equal(w.dispatched[0]!.stallRemedy, undefined);
  assert.deepEqual(w.remedies(), spent);
});

test("W1-T19970: one amendment earns one extra round and then the ladder goes on", async () => {
  for (const prior of [[], [stronger], spent]) {
    const rows = [...history(), ...prior];
    const w = world(rows);
    await w.pass();
    assert.equal(w.dispatched.length, 1);
    assert.equal(w.dispatched[0]!.stallRemedy, undefined);
    assert.deepEqual(w.remedies(), prior, "the amendment spends no remedy");
    rows.push({ ...common, step: "fix.done", round_id: "extra", fix_outcome: "FIXED", subtype: "success" });
    await w.pass();
    assert.equal(rows.findLast(row => row.step === "sweep.disposed")?.no_commit_rerun_attempted, true);
    await w.pass();
    if (prior.length === 0) {
      assert.equal(w.dispatched.length, 2);
      assert.equal(w.dispatched[1]!.stallRemedy?.mount, "step_up");
      assert.deepEqual(w.remedies().map(r => r.remedy), ["stronger-worker"]);
    } else {
      assert.equal(w.dispatched.length, 1, "one amendment cannot grant a second ordinary round");
      assert.deepEqual(w.closed, [pr.prUrl]);
      assert.equal(w.landed.length, 1);
      assert.deepEqual(w.remedies().map(r => r.remedy), spent.map(r => r.remedy));
    }
  }
});

test("W1-T19970: an unchanged or unreadable task stalls as before", async () => {
  for (const read of [() => OLD, () => undefined, () => { throw new Error("catalog unavailable"); }]) {
    const rows = history();
    const w = world(rows, read);
    await w.pass();
    assert.equal(w.dispatched.length, 1);
    assert.equal(w.dispatched[0]!.stallRemedy?.mount, "step_up");
    rows.push({ ...common, step: "fix.done", round_id: "extra", fix_outcome: "FIXED", subtype: "success" });
    await w.pass();
    await w.pass();
    assert.equal(w.dispatched.length, 1);
    assert.deepEqual(w.remedies().map(r => [r.remedy, r.outcome]),
      [["stronger-worker", "taken"], ["amend-criterion", "skipped"], ["operator-input", "taken"]],
      JSON.stringify(rows.findLast(row => row.step === "sweep.disposed")));
    assert.deepEqual(w.closed, [pr.prUrl]);
    assert.equal(w.landed.length, 1);
    for (const log of w.logs.filter(r => r.step === "sweep.progress_contract_unreadable")) {
      assert.match(String(log.error), /catalog unavailable/);
    }
  }
  const unknown = history().filter(row => row.step !== "fix.progress_judged");
  const w = world([...unknown, ...spent]);
  await w.pass();
  assert.equal(w.dispatched.length, 0);
  assert.deepEqual(w.closed, [pr.prUrl]);
  const completed = history();
  completed.at(-1)!.contract_revision = NEW;
  const usedAmendment = world([...completed, ...spent]);
  await usedAmendment.pass();
  assert.equal(usedAmendment.dispatched.length, 0, "the completion's revision takes precedence over the earlier judgment");
  assert.deepEqual(usedAmendment.closed, [pr.prUrl]);
});

test("round revisions come from the judgment before dispatch or the round's own completion", () => {
  const rows = history();
  rows.splice(10, 0,
    { ...common, task_id: "W1-T99998", step: "fix.progress_judged", contract_revision: NEW },
    { ...common, pr_number: PR + 1, step: "fix.progress_judged", contract_revision: NEW });
  const lastDone = rows.at(-1)!;
  lastDone.contract_revision = NEW;
  rows.push({ ...common, step: "fix.progress_judged", contract_revision: "too-late" });
  const input = buildFixProgressInput({ taskId: TASK, prNumber: PR, headSha: HEAD, currentRed: [CHECK], ledger: rows });
  assert.deepEqual(input.rounds.map(r => r.contractRevision), [OLD, OLD, OLD, NEW]);
  rows.push({ ...common, step: "fix.progress_judged" },
    { ...common, step: "fix.dispatch", round_id: "unreadable", ci_failures: [{ check: CHECK }] });
  const unknown = buildFixProgressInput({ taskId: TASK, prNumber: PR, headSha: HEAD, currentRed: [CHECK], ledger: rows });
  assert.equal(unknown.rounds.at(-1)!.contractRevision, undefined);
});
