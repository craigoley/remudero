/**
 * W1-T20817: two judges found a fault in #26288 on 2027-01-02. Its next head only took main in, and the judge let it go from its
 * description alone, so it merged with the fault. These drive the real sweep, judge step and merge gate; only the model is a stand-in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { buildRiskJudgePrompt, type RiskJudgeChangeView, type RiskJudgeInput, type RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { riskJudgeHandedOffHead, runSweep, type OpenPrView } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
type Answer = Pick<RiskJudgeVerdict, "verdict" | "confidence" | "reasons">;
const N = 26288;
const URL = `https://github.com/craigoley/remudero/pull/${N}`;
const TASK = "W1-T20817";
const [FIRST, SECOND] = ["a1", "b2"].map((byte) => byte.repeat(20)) as [string, string];
const FAULT = "scripts/baseline.json: the second new step has no entry, and the design asks for one";
const VIEW: RiskJudgeChangeView = { files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n a\n+b" }], truncated: false };
const LOW: Answer = { verdict: "low", confidence: 0.95, reasons: ["the plan asks for it"] };
const HIGH: Answer = { verdict: "high", confidence: 0.98, reasons: [FAULT] };

/** One pull request at two heads. `withDiff` is the judge's answer once it reads the change; its description alone always looks low-risk. */
function fixture(t: TestContext) {
  let at = Date.now() - 60_000;
  const stamp = (row: Row): Row => ({ ts: new Date(at += 1_000).toISOString(), run_id: "FIXTURE", task_id: TASK, ...row });
  const ledger = writeLedger([stamp({ step: "verdict", verdict: "handed_off", reason: "pr_open_yield", pr_url: URL })], { scope: t });
  const rows = (): Row[] => readFileSync(ledger.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const log = (step: string, extra: Row = {}): void => { ledger.append([stamp({ step, ...extra })]); };
  const armed: string[] = [];
  const pass = async (headSha: string, withDiff: Answer, view: RiskJudgeChangeView = VIEW) => {
    ledger.append([stamp({ step: "review.posted", pr_url: URL, head_sha: headSha, state: "success", capped: false, plan_only: false,
      review_input_digest: `v2:${headSha}`, own_diff_digest: `sha256:${"1".repeat(64)}`, review_contract_digest: `contract-v1:${"d".repeat(64)}` })]);
    const asked: RiskJudgeInput[] = [];
    const pr: OpenPrView = { prNumber: N, prUrl: URL, taskId: TASK, headRefName: `run-${TASK}-1798902328110`, reviewState: "success",
      checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(at).toISOString(), headSha, autoMergeArmed: false };
    await runSweep([pr], {
      arm: (armedPr) => { armed.push(armedPr.headSha); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      ledgerPath: ledger.path, runId: "SWEEP", log,
      judgeHandedOffHead: riskJudgeHandedOffHead(() => ({
        input: { change: { description: "a change" }, gatesState: {}, planContext: { taskId: TASK } },
        orchestrator: { log, escalate: () => "https://github.com/o/r/issues/1", diffSource: { read: async () => view, inputBudgetChars: () => 50_000 },
          judge: async (input) => {
            asked.push(input);
            const answer = input.change.diff === undefined ? LOW : withDiff;
            return { ...answer, reasons: [...answer.reasons], servedModel: "claude-haiku-5-5" };
          } },
      })),
    });
    return asked;
  };
  const stopFirst = (): void => {
    log("risk_judge.decision", { pr_number: N, pr_url: URL, head_sha: FIRST, handoff: "pr_open_yield", verdict: "high", confidence: 0.98, action: "escalate",
      reasons: [FAULT], evidence_tier: "diff", served_model: "gpt-6-luna" });
    log("risk_judge.escalated", { pr_number: N, pr_url: URL, head_sha: FIRST, issue_url: "https://github.com/o/r/issues/1" });
  };
  const ruling = (headSha: string): Row => rows().findLast((row) => row.step === "risk_judge.decision" && row.head_sha === headSha)!;
  return { armed, log, pass, stopFirst, ruling };
}

test("W1-T20817 criterion 1: a later version of a stopped change is read before it goes", async (t) => {
  const f = fixture(t);
  f.stopFirst();
  const asked = await f.pass(SECOND, HIGH);
  assert.deepEqual(asked.map((input) => input.change.diff !== undefined), [false, true], "the second question shows the diff");
  assert.deepEqual(asked[1]!.change.firstHigh, { confidence: 0.98, reasons: [FAULT], earlierStop: true });
  assert.match(buildRiskJudgePrompt(asked[1]!), /An earlier version of this pull request was STOPPED[\s\S]*the second new step has no entry/);
  assert.deepEqual([f.ruling(SECOND).action, f.ruling(SECOND).evidence_tier, f.ruling(SECOND).earlier_stop_head], ["escalate", "diff", FIRST]);
  assert.deepEqual(f.armed, []);
});

test("W1-T20817 criterion 2: an unread diff leaves the earlier stop standing", async (t) => {
  const f = fixture(t);
  f.stopFirst();
  await f.pass(SECOND, LOW, { ...VIEW, truncated: true });
  const ruling = f.ruling(SECOND);
  assert.deepEqual([ruling.verdict, ruling.action, ruling.reasons], ["high", "escalate", [FAULT]]);
  assert.match(String(ruling.diff_unread), /diff not read/);
  assert.deepEqual(f.armed, []);
});

test("W1-T20817 criterion 3: without a standing stop the description is enough, as before", async (t) => {
  for (const lifted of [false, true]) {
    const f = fixture(t);
    if (lifted) {
      f.stopFirst();
      // Another reviewed change, so that the go-ahead itself does not carry over and the judge is asked.
      f.log("risk_judge.decision", { pr_number: N, pr_url: URL, head_sha: FIRST, verdict: "low", action: "proceed", decided_by: "second_opinion",
        reviewed_change: "another change" });
    }
    const asked = await f.pass(SECOND, HIGH);
    assert.deepEqual(asked.map((input) => input.change.diff !== undefined), [false], `lifted: ${lifted}`);
    assert.deepEqual([f.ruling(SECOND).evidence_tier, "earlier_stop_head" in f.ruling(SECOND)], ["description", false]);
    assert.deepEqual(f.armed, [SECOND]);
  }
});

test("W1-T20817 criterion 4: a repaired change goes once its diff answers the earlier reasons", async (t) => {
  const f = fixture(t);
  f.stopFirst();
  const asked = await f.pass(SECOND, LOW);
  assert.equal(asked.length, 2);
  assert.deepEqual([f.ruling(SECOND).action, f.ruling(SECOND).evidence_tier], ["proceed", "diff"]);
  assert.deepEqual(f.armed, [SECOND]);
});
