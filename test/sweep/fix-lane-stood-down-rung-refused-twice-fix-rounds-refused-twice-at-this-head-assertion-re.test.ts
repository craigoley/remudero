import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fixRoundTally, fixRungInputFields, prBodyDigest, repeatedFixRefusalReason, runSweep,
  type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const taskId = "W1-T20733";
const prNumber = 22792;
const headSha = "a".repeat(40);
const now = Date.parse("2026-12-28T12:00:00Z");
const originalBody = "Acceptance:\n- Preserve the result | unit test: keeps the result";
const assertionRemoved = "assertion-removed";

function fixture(taskless = false) {
  const identity = { task_id: taskless ? `PR-${prNumber}` : taskId, head_sha: headSha, run_id: "earlier-fix" };
  const rows: Record<string, unknown>[] = [
    { ...identity, step: "sweep.disposed", pr_number: prNumber, disposition: "blocked-fixable", acted: true },
  ];
  const contract = { revision: "contract-a" as string | undefined };
  const pr: OpenPrView = {
    prNumber, headSha, prUrl: `https://github.com/acme/remudero/pull/${prNumber}`,
    ...(taskless ? { body: originalBody, headRefName: "run-unfiled-1" }
      : { taskId, body: `Remudero-Task: ${taskId}`, headRefName: `run-${taskId}-1` }),
    checksState: "green", reviewState: "failure", priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now).toISOString(),
    unmetCriteria: [{ claim: "preserve the result", proof: "unit test: keeps the result", met: false,
      reason: "the implementation returns the wrong result", proof_exec: "executed_fail" }],
  };
  const refuse = (round: number, reason: string) => {
    const fields = { ...identity, round_id: `round-${round}`, strike: round, mode: "reviewer-unmet" };
    rows.push({ ...fields, step: "fix.dispatch" }, { ...fields, step: "fix.commit_refused", reason },
      { ...fields, step: "fix.done", subtype: "commit_refused" });
  };
  const standDown = (reason: string) => rows.push({
    ...identity, step: "fix.stood_down", site: "rung.refused_twice", pr_number: prNumber,
    reason: repeatedFixRefusalReason(reason),
    ...fixRungInputFields({ headSha, contractRevision: taskless ? undefined : contract.revision,
      bodySha256: taskless ? prBodyDigest(pr.body) : undefined }),
  });
  refuse(1, assertionRemoved);
  rows.push({ ...identity, step: "fix.progress_judged", pr_number: prNumber, verdict: "continue" });
  refuse(2, assertionRemoved);
  standDown(assertionRemoved);

  const dispatched: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: "/unused/repeated-assertion-refusal", runId: "sweep", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    readTaskContractRevision: () => contract.revision,
    arm: () => {}, close: () => {}, escalate: () => {},
    claimFixAdmission: () => ({ admitted: true }),
    dispatchFix: candidate => { dispatched.push(candidate.headSha); },
  };
  const sweep = () => {
    const tally = fixRoundTally(rows, identity.task_id, pr.headSha);
    return runSweep([{ ...pr, priorStrikes: tally.strikes, repeatedFixRefusal: tally.repeatedRefusal }], deps);
  };
  const disposition = () => rows.findLast(row => row.step === "sweep.disposed");
  return { contract, pr, deps, dispatched, sweep, disposition, refuse, standDown };
}

test("W1-T20733: fix-lane-stood-down-rung-refused-twice-fix-rounds-refused-twice-at-this-head-assertion-re clears without a person", async () => {
  const filed = fixture();
  filed.contract.revision = undefined;
  filed.deps.readFreshTaskContractRevision = async () => ({ outcome: "revision", revision: "contract-b" });
  filed.deps.readTaskContractAtHead = async () => ({ unreadable: `task ${taskId} absent at head` });
  filed.deps.fixProgressJudge = async input => {
    assert.equal(input.parkedReason, undefined);
    return { verdict: "continue", reason: "the amended proof contract is ready for a fix" };
  };
  await filed.sweep();
  assert.deepEqual(filed.dispatched, [headSha], JSON.stringify(filed.disposition()));

  const publicPlan = fixture();
  publicPlan.contract.revision = "contract-b";
  publicPlan.deps.readTaskContractAtHead = async () => ({ revision: "contract-a" });
  publicPlan.deps.readHeadContractRefreshHistory = async () => ({ complete: true, lines: [] });
  const refreshedHead = "b".repeat(40);
  publicPlan.deps.updateBranch = () => {
    publicPlan.pr.headSha = refreshedHead;
    return "updated";
  };
  await publicPlan.sweep();
  assert.deepEqual(publicPlan.dispatched, []);
  assert.match(String(publicPlan.disposition()?.stand_down_reason), /took main into the branch \(updated\)/);
  await publicPlan.sweep();
  assert.deepEqual(publicPlan.dispatched, [refreshedHead]);

  const taskless = fixture(true);
  taskless.pr.body = "Acceptance:\n- Preserve the result | unit test: returns the expected result";
  await taskless.sweep();
  assert.deepEqual(taskless.dispatched, [headSha], JSON.stringify(taskless.disposition()));
});

test("W1-T20733: fix-lane-stood-down-rung-refused-twice-fix-rounds-refused-twice-at-this-head-assertion-re leaves other blockers held", async () => {
  const fix = fixture();
  const otherRefusal = "the worker changed nothing";
  fix.refuse(3, otherRefusal);
  fix.refuse(4, otherRefusal);
  fix.contract.revision = "contract-b";
  await fix.sweep();
  assert.deepEqual(fix.dispatched, []);
  assert.equal(fix.disposition()?.reason, repeatedFixRefusalReason(otherRefusal));
});

test("W1-T20733: fix-lane-stood-down-rung-refused-twice-fix-rounds-refused-twice-at-this-head-assertion-re still refuses while its cause is real", async () => {
  const fix = fixture();
  for (const revision of ["contract-a", undefined]) {
    fix.contract.revision = revision;
    await fix.sweep();
    assert.deepEqual(fix.dispatched, []);
    assert.equal(fix.disposition()?.reason, repeatedFixRefusalReason(assertionRemoved));
  }
  fix.contract.revision = "contract-b";
  await fix.sweep();
  assert.deepEqual(fix.dispatched, [headSha]);

  const raced = fixture();
  raced.contract.revision = "contract-b";
  raced.deps.fixProgressJudge = async () => {
    raced.refuse(3, assertionRemoved);
    raced.standDown(assertionRemoved);
    return { verdict: "continue", reason: "continue on the evidence read before the new refusal" };
  };
  await raced.sweep();
  assert.deepEqual(raced.dispatched, [], "a new refusal landed while the sweep judged the old snapshot");
  assert.equal(raced.disposition()?.stand_down_reason, repeatedFixRefusalReason(assertionRemoved));
  raced.deps.fixProgressJudge = undefined;
  await raced.sweep();
  assert.deepEqual(raced.dispatched, []);
  assert.equal(raced.disposition()?.reason, repeatedFixRefusalReason(assertionRemoved));
});
