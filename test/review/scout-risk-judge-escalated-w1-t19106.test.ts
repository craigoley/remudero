import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { runRiskJudge } from "#src/lib/risk-judge.js";
import { riskJudgmentAtHead } from "#src/lib/risk-judgment-gate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19106: the symptom is still recorded when its failure occurs", async (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "risk-judge-escalated").dir, "ledger.ndjson");
  const prNumber = 42;
  const prUrl = "https://github.com/owner/repo/pull/42";
  const headSha = "a1".repeat(20);
  const issueUrl = "https://github.com/owner/ops/issues/17";

  const result = await runRiskJudge({
    change: { description: "change the merge gate", files: ["src/lib/risk-judgment-gate.ts"] },
    gatesState: { lint: "pass", typecheck: "pass", tests: "pass" },
    planContext: { taskId: "W1-T19106" },
    prNumber,
    headSha,
  }, {
    judge: async () => ({
      verdict: "high",
      confidence: 0.98,
      gateConsequence: "STOP",
      reasons: ["An unjudged head could merge."],
    }),
    escalate: async () => issueUrl,
    log: (step, extra) => appendLedger(ledgerPath, {
      ...(step === "risk_judge.decision" ? { pr_number: prNumber, head_sha: headSha } : {}),
      ...extra, run_id: "TEST", task_id: "W1-T19106", step,
    }),
  }, { judgeUnavailableAction: "proceed" });

  assert.equal(result.action.kind, "escalate");
  assert.equal(result.escalationUrl, issueUrl);
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.step), ["risk_judge.decision", "risk_judge.escalated"]);
  const [decision, receipt] = rows;
  assert.equal(receipt.pr_number, prNumber);
  assert.equal(receipt.head_sha, headSha);
  assert.equal(receipt.issue_url, issueUrl);
  assert.deepEqual(riskJudgmentAtHead([decision], { prNumber, prUrl, headSha }), { state: "unjudged", handoff: "stop_not_filed" });
  assert.deepEqual(riskJudgmentAtHead([receipt], { prNumber, prUrl, headSha }), { state: "stopped", issueUrl });
  assert.deepEqual(riskJudgmentAtHead(rows, { prNumber, prUrl, headSha }), { state: "stopped", issueUrl });
});
