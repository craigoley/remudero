import assert from "node:assert/strict";
import { test } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { RISK_JUDGE_INPUT_VERSION, runRiskJudge, type RiskJudgeAction } from "#src/lib/risk-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19106: the symptom is still recorded when its failure occurs", async (t) => {
  const { path } = writeLedger([], { scope: t });
  const runId = "risk-judge-test";
  const taskId = "W1-T19106";
  const issueUrl = "https://github.com/example/ops/issues/42";
  const filedActions: RiskJudgeAction[] = [];

  const result = await runRiskJudge({
    change: { description: "fixture change" },
    gatesState: {},
    planContext: { taskId },
    prNumber: 42,
    headSha: "f".repeat(40),
  }, {
    judge: async () => ({ verdict: "high", confidence: 0.95, reasons: ["fixture risk requires review"] }),
    escalate: async (_verdict, action) => {
      filedActions.push(action);
      return issueUrl;
    },
    log: (step, extra) => appendLedger(path, { run_id: runId, task_id: taskId, step, ...extra }),
  });

  assert.equal(result.action.kind, "escalate");
  assert.equal(result.escalationUrl, issueUrl);
  assert.deepEqual(filedActions, [result.action]);
  const rows = readLedgerLines(path);
  assert.deepEqual(rows.map((row) => row.step), ["risk_judge.decision", "risk_judge.escalated"]);
  assert.equal(rows[0].reason, result.action.reason);
  assert.equal(rows[1].issue_url, issueUrl);
  assert.equal(rows[1].pr_number, 42);
  assert.equal(rows[1].head_sha, "f".repeat(40));
  assert.equal(rows[1].judge_input_version, RISK_JUDGE_INPUT_VERSION);
});
