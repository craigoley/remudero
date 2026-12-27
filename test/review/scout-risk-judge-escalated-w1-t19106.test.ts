import assert from "node:assert/strict";
import { test } from "node:test";

import { runRiskJudge, type RiskJudgeOrchestratorDeps } from "#src/lib/risk-judge.js";

test("W1-T19106: the symptom is still recorded when its failure occurs", async () => {
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps: RiskJudgeOrchestratorDeps = {
    judge: async () => ({ verdict: "high", confidence: 0.95, reasons: ["fixture risk requires review"] }),
    escalate: async () => "https://github.com/craigoley/remudero/issues/19106",
    log: (step, extra) => rows.push({ step, extra }),
  };

  const result = await runRiskJudge({
    change: { description: "fixture change" },
    gatesState: {},
    planContext: { taskId: "W1-T19106" },
    prNumber: 19106,
    headSha: "f00dbabe",
  }, deps);

  assert.equal(result.action.kind, "escalate");
  assert.equal(rows.filter((row) => row.step === "risk_judge.escalated").length, 1);
  assert.deepEqual(rows.find((row) => row.step === "risk_judge.escalated")?.extra, {
    issue_url: "https://github.com/craigoley/remudero/issues/19106",
    pr_number: 19106,
    head_sha: "f00dbabe",
    judge_input_version: 4,
  });
});
