import assert from "node:assert/strict";
import { test } from "node:test";
import { readLedgerLines } from "#src/lib/status.js";
import { handedOffHeadJudgmentPool, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19647: the symptom is still recorded when its failure occurs", async (t) => {
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: 19647,
    prUrl: "https://github.com/craigoley/remudero/pull/19647",
    taskId: "W1-T19647",
    headSha: "a".repeat(40),
    reviewState: "success",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: new Date(now).toISOString(),
    autoMergeArmed: false,
  };
  const ledger = writeLedger([
    { ts: new Date(now).toISOString(), run_id: "RUN-19647", task_id: pr.taskId,
      step: "verdict", verdict: "handed_off", pr_url: pr.prUrl, head_sha: pr.headSha, reason: "pr_open_yield" },
    { ts: new Date(now).toISOString(), run_id: "REVIEW-19647", task_id: pr.taskId,
      step: "review.posted", pr_url: pr.prUrl, head_sha: pr.headSha, state: "success", capped: false, plan_only: false },
  ], { scope: t });
  let expire: (() => void) | undefined;
  let signal: AbortSignal | undefined;
  let cancelCount = 0;
  const pool = handedOffHeadJudgmentPool({ schedule: (_ms, fire) => {
    expire = fire;
    return () => { cancelCount += 1; };
  } });
  const armed: string[] = [];
  const deps: SweepDeps = {
    arm: (head) => { armed.push(head.headSha); },
    close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: ledger.path,
    runId: "SWEEP-19647",
    now: () => now,
    readLedger: () => readLedgerLines(ledger.path),
    log: (step, extra = {}) => ledger.append([{ ts: new Date(now).toISOString(), run_id: "SWEEP-19647", step, ...extra }]),
    handedOffHeadJudgments: pool,
    judgeHandedOffHead: (_head, activeSignal) => {
      signal = activeSignal;
      return new Promise(() => {});
    },
  };
  await runSweep([pr], deps);
  assert.equal(pool.flights.size, 1);
  assert.ok(expire, "the sweep started a bounded judgment");
  assert.equal(readLedgerLines(ledger.path).filter((row) => row.step === "sweep.risk_judge_unavailable").length, 0);
  expire();
  expire();
  const rows = readLedgerLines(ledger.path).filter((row) => row.step === "sweep.risk_judge_unavailable");
  assert.equal(rows.length, 1, "a timeout is persisted exactly once");
  assert.equal(rows[0].pr_number, pr.prNumber);
  assert.equal(rows[0].head_sha, pr.headSha);
  assert.equal(rows[0].task_id, pr.taskId);
  assert.equal(rows[0].handoff, "pr_open_yield");
  assert.equal(rows[0].reason, `risk judgment outlived its ${pool.timeoutMs}ms bound`);
  assert.equal(signal?.aborted, true);
  assert.equal(pool.flights.size, 0);
  assert.equal(cancelCount, 1);
  assert.deepEqual(armed, [], "an unavailable judgment never permits arming");
});
