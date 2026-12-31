/**
 * A go-ahead holds for a later head of the same change (#24376), which the gate showed by the judged head's review row. Rotation
 * drops that row once a newer head passes, so on 2026-12-29 #25424 was stopped again 10 minutes after its go-ahead. From 26 to
 * 29 December, 32 of 53 such heads were judged again. These drive the real sweep, judge step, gate and rotation.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { rotateLedger } from "#src/lib/ledger.js";
import { riskJudgmentAtHead } from "#src/lib/risk-judgment-gate.js";
import { settleStandingStop, type SecondOpinionPorts, type StandingRiskStop } from "#src/lib/risk-stop-second-opinion.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { riskJudgeHandedOffHead, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const N = 25424;
const URL = `https://github.com/craigoley/remudero/pull/${N}`;
const TASK = "W1-T19948";
const [FIRST, SECOND] = ["a1", "b2"].map((byte) => byte.repeat(20)) as [string, string];
const SAME = `sha256:${"1".repeat(64)}`;
const CONTRACT = `contract-v1:${"d".repeat(64)}`;

function fixture(t: TestContext) {
  let at = Date.now() - 60_000;
  const stamp = (row: Row): Row => ({ ts: new Date(at += 1_000).toISOString(), run_id: "FIXTURE", task_id: TASK, ...row });
  const passed = (head: string, over: Row = {}): Row => stamp({ step: "review.posted", pr_url: URL, head_sha: head, state: "success", capped: false,
    plan_only: false, review_input_digest: `v2:${head}`, own_diff_digest: SAME, review_contract_digest: CONTRACT, ...over });
  const ledger = writeLedger([stamp({ step: "verdict", verdict: "handed_off", reason: "pr_open_yield", pr_url: URL }), passed(FIRST)], { scope: t });
  const rows = (): Row[] => readFileSync(ledger.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  const judged: string[] = [];
  const armed: string[] = [];
  const log = (step: string, extra: Row = {}): void => { ledger.append([stamp({ step, ...extra })]); };
  const pass = async (headSha: string, verdict: "low" | "high" = "low", extra: Partial<SweepDeps> = {}): Promise<void> => {
    const pr: OpenPrView = { prNumber: N, prUrl: URL, taskId: TASK, headRefName: `run-${TASK}-1798564248943`, reviewState: "success",
      checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(at).toISOString(), headSha, autoMergeArmed: false };
    await runSweep([pr], {
      arm: (view) => { armed.push(view.headSha); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      ledgerPath: ledger.path, runId: "SWEEP", log,
      judgeHandedOffHead: riskJudgeHandedOffHead(() => ({
        input: { change: { description: "a change" }, gatesState: {}, planContext: { taskId: TASK } },
        orchestrator: { log, escalate: () => "https://github.com/o/r/issues/1",
          judge: async () => { judged.push(headSha); return { verdict, confidence: 0.95, reasons: ["a reason"], servedModel: "claude-haiku-5-5" }; } },
      })),
      ...extra,
    });
  };
  /** The refreshed head passes its review, and the log rotates before the next pass. */
  const refreshAndRotate = (over: Row = {}): void => {
    ledger.append([passed(SECOND, over)]);
    assert.equal(rotateLedger(ledger.path, { ceilingBytes: 1, smoothingWindowMs: 0 }).rotated, true);
    assert.deepEqual(rows().filter((row) => row.step === "review.posted").map((row) => row.head_sha), [SECOND], "rotation dropped the judged head's review");
  };
  const at2 = () => riskJudgmentAtHead(rows(), { prNumber: N, prUrl: URL, headSha: SECOND }).state;
  return { ledger, rows, judged, armed, log, pass, refreshAndRotate, at2 };
}

test("W1-T19948: a go-ahead holds for the same change after the log rotates", async (t) => {
  const f = fixture(t);
  await f.pass(FIRST);
  assert.deepEqual([f.judged, f.armed], [[FIRST], [FIRST]]);
  f.refreshAndRotate();
  assert.equal(f.at2(), "proceed");
  await f.pass(SECOND);
  assert.deepEqual([f.judged, f.armed], [[FIRST], [FIRST, SECOND]], "the judge is not asked again");
});

test("W1-T19948: a stop that a second model lifted stays lifted for the same change after the log rotates", async (t) => {
  const f = fixture(t);
  await f.pass(FIRST, "high");
  assert.deepEqual(f.armed, []);
  f.log("parked_pr.remedy", { pr_number: N, head_sha: FIRST, cause: "risk-judge-escalated", remedy: "fix-on-pr", outcome: "taken" });
  f.log("fix.dispatch", { pr_number: N, head_sha: FIRST });
  const stops: StandingRiskStop[] = [];
  await f.pass(FIRST, "high", { settleStandingStop: (stop) => { stops.push(stop); return "asked"; } } as Partial<SweepDeps>);
  assert.equal(stops.length, 1, "the stop is offered to the second model");
  await settleStandingStop({ ...stops[0]!, opinion: { label: "false_alarm", faults: [] } }, { log: f.log } as unknown as SecondOpinionPorts);
  f.refreshAndRotate();
  assert.equal(f.at2(), "proceed");
});

test("W1-T19948: after the log rotates, another change, another contract, an unread change and a stop are still judged", async (t) => {
  const cases: Array<[string, "low" | "high", Row]> = [
    ["another change", "low", { own_diff_digest: `sha256:${"2".repeat(64)}` }],
    ["another contract", "low", { review_contract_digest: `contract-v1:${"e".repeat(64)}` }],
    ["an unread change", "low", { own_diff_digest: undefined }],
    ["a stop", "high", {}],
  ];
  for (const [why, verdict, over] of cases) {
    const f = fixture(t);
    await f.pass(FIRST, verdict);
    f.refreshAndRotate(over);
    assert.equal(f.at2(), "unjudged", why);
    await f.pass(SECOND, verdict);
    assert.deepEqual(f.judged, [FIRST, SECOND], why);
  }
});
