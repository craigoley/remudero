import assert from "node:assert/strict";
import { test } from "node:test";
import { pullRequestHeadFiles } from "#src/lib/pull-request-head-files.js";
import { buildRiskJudgePrompt, parseRiskJudgeResponse, runRiskJudge, type RiskJudgeChangeView } from "#src/lib/risk-judge.js";

const PATH = "src/lib/order.ts";
const ISSUE = "https://github.com/example/repo/issues/1";
const NEW_LINE = '  return "Order cancelled";';
const GUARD = '  if (order.shipped) return "Already shipped";';
const CONTEXT = ["  audit(order);", "  notify(order);", "  releaseReservation(order);"];
const VIEW: RiskJudgeChangeView = {
  truncated: false,
  files: [{
    path: PATH,
    additions: 1,
    deletions: 1,
    status: "modified",
    patch: ["@@ -4,5 +4,5 @@ function cancel(order) {", ...CONTEXT.map((line) => " " + line),
      '-  return "Payment cancelled";', "+" + NEW_LINE, " }"].join("\n"),
  }],
};

async function judgeHead(headSha: string, guarded: boolean) {
  const source = ["function cancel(order) {", guarded ? GUARD : "", "", ...CONTEXT, NEW_LINE, "}"].join("\n");
  const readPaths: string[] = [];
  const prompts: string[] = [];
  const rows: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  let escalations = 0;
  const result = await runRiskJudge({
    change: { description: "Clarify the cancellation message", files: [PATH] },
    gatesState: { review_state: "success", checks_state: "green" },
    planContext: {},
    prNumber: 7,
    headSha,
  }, {
    wholeChange: () => VIEW,
    diffSource: { read: () => VIEW, inputBudgetChars: () => 10_000 },
    headFiles: pullRequestHeadFiles("https://github.com/example/repo/pull/7", headSha, async (args) => {
      readPaths.push(args[1]!);
      return source;
    }),
    judge: async (input) => {
      const prompt = buildRiskJudgePrompt(input);
      prompts.push(prompt);
      const seesGuard = prompt.includes(GUARD);
      const quote = input.change.supplied === undefined ? 'return "Order cancelled"; // even for shipped orders' : NEW_LINE;
      const fault = { path: PATH, line: quote, breaks: "A shipped order can be cancelled" };
      const answer = seesGuard ? "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: The shipping guard remains"
        : `RISK_VERDICT: high\nRISK_CONFIDENCE: 0.95\nRISK_REASON: The shipping guard is missing\nRISK_FAULT: ${JSON.stringify(fault)}`;
      const parsed = parseRiskJudgeResponse(answer);
      if (parsed.kind !== "parsed") throw new Error("invalid fixture verdict");
      return parsed.verdict;
    },
    escalate: () => { escalations++; return ISSUE; },
    log: (step, fields) => rows.push({ step, fields }),
  }, { judgeUnavailableAction: "proceed" });
  return { result, escalations, prompts, rows, readPaths };
}

test("W1-T19556: risk_judge.escalated no longer recurs", async () => {
  for (const headSha of ["a".repeat(40), "b".repeat(40)]) {
    const { result, escalations, prompts, rows, readPaths } = await judgeHead(headSha, true);
    assert.equal(result.action.kind, "proceed");
    assert.equal(escalations, 0);
    assert.equal(prompts.length, 3);
    assert.ok(!prompts[1]!.includes(GUARD));
    assert.ok(prompts[2]!.includes(GUARD));
    assert.deepEqual(readPaths, [`repos/example/repo/contents/${PATH}?ref=${headSha}`]);
    assert.equal(rows.filter((row) => row.step === "risk_judge.escalated").length, 0);
  }
});

test("W1-T19556: the symptom is still recorded when its failure occurs", async () => {
  const headSha = "c".repeat(40);
  const { result, escalations, rows } = await judgeHead(headSha, false);
  assert.equal(result.action.kind, "escalate");
  assert.equal(escalations, 1);
  assert.equal(rows.find((row) => row.step === "risk_judge.decision")?.fields?.fault_named, true);
  const held = rows.filter((row) => row.step === "risk_judge.escalated");
  assert.equal(held.length, 1);
  assert.equal(held[0]!.fields?.pr_number, 7);
  assert.equal(held[0]!.fields?.head_sha, headSha);
  assert.equal(held[0]!.fields?.issue_url, ISSUE);
});
