import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { fixCommandHelpers } from "#src/cli/commands/fix.js";
import { taskContractRevision } from "#src/lib/escalate.js";
import { NEW_FINDINGS_REDESIGN_REASON, type FixProgressInput, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { CONTRACT_AMENDED_REFRESH_STEP, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

// #22622 (W1-T14477), 2026-12-17: its report lacked ledger rows, its record gained them at 02:56Z and the sweep released it
// at 03:00Z. At 03:05Z the judge wrote that the next round is the first to use the amended record, answered
// change-approach with a usable instruction, and that answer held the pull request with no round run.

const TASK = "W1-T14477";
const PR = 22622;
const PR_URL = `https://github.com/o/remudero/pull/${PR}`;
const CLAIM = "the record gives the share of failed calls for each arm";
const APPROACH = "rebuild the table from the staged worker.assignment rows";
const sha = (seed: string) => seed.padEnd(40, "0");
const HEADS = ["b0", "b1", "b2"].map(sha);
const HELD = HEADS[2]!;
const RELEASED = sha("8f62724c");
const AFTER_ROUND = sha("9a41");
const NOW = Date.now();
const MIN = 60_000;
type Row = Record<string, unknown>;

const record = (evidence: string[]) => parseTasksFromYaml([
  `- id: ${TASK}`, "  title: judge call failures", "  repo: remudero", "  depends_on: []", "  type: recon", "  verify: auto", "  risk: low",
  "  status: queued", "  attempts: 0", `  files: [${["docs/forensics/calls.md", ...evidence].join(", ")}]`, "  acceptance:",
  `    - claim: ${JSON.stringify(CLAIM)}`, '      proof: "grep: selection_assignment_id in docs/forensics/calls.md"',
].join("\n") + "\n", "fixture.yaml")[0]!;
const BEFORE = record([]);
const AMENDED = record(["src/lib/draft-routing.ts"]);

const finding = (head: string): Row => ({ step: "review.finding", task_id: TASK, pr_url: PR_URL, head_sha: head,
  finding_id: `gap@${head}`, lineage_key: `gap-${head.slice(0, 8)}`, category: "evidence", severity: "high" });
const round = (id: number, from: string, to: string): Row[] => {
  const common = { task_id: TASK, lane: "sweep-fix", pr_number: PR, repair_pr_url: PR_URL, head_sha: from, round_id: `work-fix-${PR}:${id}` };
  return [
    { ...common, step: "fix.dispatch", mode: "reviewer-unmet", strike: 1, unmet_claims: [CLAIM], ci_failures: [], diff_digest: `digest-${id}` },
    { ...common, step: "fix.done", pushed_head_sha: to, fix_outcome: "FIXED", subtype: "success" },
    finding(to),
  ];
};

const view = (headSha: string, priorStrikes: number): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha, checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: "grep: selection_assignment_id in docs/forensics/calls.md", met: false, reason: "no table",
    proof_exec: "executed_fail" }],
  priorStrikes, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
});

const changeApproach: FixProgressJudge = async () => ({ verdict: "change-approach", approach: APPROACH, reason: "the rows are staged now" });
const escalate: FixProgressJudge = async () => ({ verdict: "escalate", loop: "missing-input", reason: "only a person can decide this" });

/** Two rounds on the old record, the hold that follows, and the sweep's own release when the record is amended. */
async function heldThenAmended(priorStrikes: number, { amended = true } = {}) {
  let clock = NOW - 300 * MIN;
  const rows: Row[] = [];
  const add = (more: Row[]) => { for (const row of more) rows.push({ ts: new Date(clock += 1000).toISOString(), host: "h", run_id: "DAEMON-1", ...row }); };
  add([finding(HEADS[0]!), ...round(0, HEADS[0]!, HEADS[1]!), ...round(1, HEADS[1]!, HELD)]);
  const judged: FixProgressInput[] = [];
  const dispatched: Array<{ head: string; approach: string | undefined }> = [];
  const escalated: string[] = [];
  const state = { task: BEFORE, judge: changeApproach };
  const deps: SweepDeps = {
    ledgerPath: "/unused/amended-record-round", runId: "DAEMON-1", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => add([row]),
    readTaskContractRevision: () => taskContractRevision(state.task),
    fixProgressJudge: async input => { judged.push(input); return state.judge(input); },
    updateBranch: async () => "updated" as const,
    arm: () => {}, close: () => {}, escalate: (_pr, reason) => { escalated.push(reason); },
    dispatchFix: (pr, evidence) => { dispatched.push({ head: pr.headSha, approach: evidence.progressApproach }); },
  };
  const pass = (head: string) => runSweep([view(head, priorStrikes)], deps, DEFAULT_SWEEP_POLICY);
  const lastDisposition = () => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR);
  await pass(HELD);
  assert.equal(lastDisposition()?.disposition, "refused-escalate", "two rounds of new findings hold the old record");
  if (amended) state.task = AMENDED;
  await pass(HELD);
  assert.equal(rows.some(row => row.step === CONTRACT_AMENDED_REFRESH_STEP && row.outcome === "updated"), amended);
  assert.equal(dispatched.length, 0);
  return { rows, judged, dispatched, escalated, state, add, pass, lastDisposition };
}

describe("an amended record gets one fix round before a redesign answer can hold its pull request", () => {
  for (const strikes of [1, DEFAULT_SWEEP_POLICY.strikeCap]) {
    test(`W1-T17185 criterion 1: a released head gets its round with the judge's approach after ${strikes} strike(s)`, async () => {
      const f = await heldThenAmended(strikes);
      await f.pass(RELEASED);
      assert.equal(f.judged.at(-1)?.headSha, RELEASED);
      assert.equal(f.judged.at(-1)?.signals.newFindingRounds, 2);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, 2);
      assert.deepEqual(f.dispatched, [{ head: RELEASED, approach: APPROACH }]);
      assert.notEqual(f.lastDisposition()?.disposition, "refused-escalate");
    });
  }

  test("W1-T17185 criterion 1: an operator-requested fix on a released head starts its round too", async () => {
    const f = await heldThenAmended(1);
    const { routeFix } = fixCommandHelpers(fixCommandHost());
    const sent: Array<string | undefined> = [];
    const outcome = await routeFix("OPEN", view(RELEASED, 1), {
      dispatchFix: async (_pr, evidence) => { sent.push(evidence.progressApproach); },
      escalate: async () => assert.fail("a change-approach answer escalates nothing"),
      ledgerLines: () => f.rows, fixProgressJudge: changeApproach, log: () => {},
    });
    assert.deepEqual(sent, [APPROACH], JSON.stringify(outcome));
  });

  for (const strikes of [1, DEFAULT_SWEEP_POLICY.strikeCap]) {
    test(`W1-T17185 criterion 2: after one round on the amended record the same answer holds again, ${strikes} strike(s)`, async () => {
      const f = await heldThenAmended(strikes);
      await f.pass(RELEASED);
      assert.equal(f.dispatched.length, 1, "the first round on the amended record ran");
      f.add(round(2, RELEASED, AFTER_ROUND));
      await f.pass(AFTER_ROUND);
      assert.equal(f.judged.at(-1)?.headSha, AFTER_ROUND);
      assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, undefined);
      assert.equal(f.dispatched.length, 1, "no second round");
      assert.equal(f.lastDisposition()?.head_sha, AFTER_ROUND);
      assert.equal(f.lastDisposition()?.disposition, "refused-escalate");
      assert.ok(String(f.lastDisposition()?.reason).startsWith(`${NEW_FINDINGS_REDESIGN_REASON} — 3 round(s)`));
    });
  }

  test("W1-T17185 criterion 3: a new head whose record was never amended is held as before", async () => {
    const f = await heldThenAmended(1, { amended: false });
    await f.pass(RELEASED);
    assert.equal(f.judged.at(-1)?.headSha, RELEASED);
    assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, undefined);
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.lastDisposition()?.disposition, "refused-escalate");
    assert.ok(String(f.lastDisposition()?.reason).startsWith(`${NEW_FINDINGS_REDESIGN_REASON} — 2 round(s)`));
  });

  test("W1-T17185 criterion 3: an escalate answer still stops a released head", async () => {
    const f = await heldThenAmended(1);
    f.state.judge = escalate;
    await f.pass(RELEASED);
    assert.equal(f.judged.at(-1)?.signals.recordAmendedAfterRounds, 2);
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.escalated.length, 1);
    assert.match(f.escalated[0]!, /missing-input/);
  });
});
