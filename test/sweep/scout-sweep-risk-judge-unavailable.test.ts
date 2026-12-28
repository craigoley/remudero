import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { handedOffHeadJudgmentPool, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19647: the symptom is still recorded when its failure occurs", async (t) => {
  const now = Date.now();
  const pr: OpenPrView = {
    prNumber: 19647, prUrl: "https://github.com/craigoley/remudero/pull/19647", taskId: "PR-19647",
    headSha: "a".repeat(40), reviewState: "success", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(now).toISOString(), autoMergeArmed: false,
  };
  let expire!: () => void;
  const pool = handedOffHeadJudgmentPool({ schedule: (_ms, fire) => { expire = fire; return () => {}; } });
  const rows: Record<string, unknown>[] = [{
    step: "review.posted", task_id: pr.taskId, pr_url: pr.prUrl, head_sha: pr.headSha,
    ts: new Date(now).toISOString(), state: "success", capped: false, plan_only: false,
  }];
  let signal: AbortSignal | undefined;
  let answer!: (value: { action: "proceed"; reason: string }) => void;
  let armed = 0;
  const deps: SweepDeps = {
    ledgerPath: join(ownedFixtureDir(t, "scout-risk-judge-unavailable").dir, "ledger.ndjson"),
    runId: "SWEEP-19647", now: () => now, readLedger: () => rows,
    log: (step, extra) => { rows.push({ step, ...extra }); },
    arm: () => { armed += 1; }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    outsideRunMode: () => "block", handedOffHeadJudgments: pool,
    judgeHandedOffHead: (_pr, abort) => {
      signal = abort;
      return new Promise((resolve) => { answer = resolve; });
    },
  };
  await runSweep([pr], deps);
  assert.equal(pool.flights.size, 1);
  assert.equal(signal?.aborted, false);
  assert.equal(rows.some((row) => row.step === "sweep.risk_judge_unavailable"), false);
  expire();
  expire();
  assert.equal(signal?.aborted, true);
  assert.equal(pool.flights.size, 0);
  const failures = rows.filter((row) => row.step === "sweep.risk_judge_unavailable");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].pr_number, pr.prNumber);
  assert.equal(failures[0].head_sha, pr.headSha);
  assert.equal(failures[0].reason, `risk judgment outlived its ${pool.timeoutMs}ms bound`);
  answer({ action: "proceed", reason: "late answer" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(pool.settled.size, 0);
  assert.equal(armed, 0);
  assert.equal(rows.filter((row) => row.step === "sweep.risk_judge_unavailable").length, 1);
});
