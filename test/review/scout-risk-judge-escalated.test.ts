import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runRiskJudge, type RiskJudgeInput } from "#src/lib/risk-judge.js";
import { SCOUT_WINDOW_MS, scoutGardenSpec } from "#src/lib/scout-gardener.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 11, 25, 12);
const STEP = "risk_judge.escalated";
const at = (fractionOfWindow: number): string => new Date(NOW - SCOUT_WINDOW_MS * fractionOfWindow).toISOString();
const recurringRows = (step: string): Record<string, unknown>[] => [0.8, 0.2, 0.1].map((f) => ({ ts: at(f), step }));

test("W1-T18735: risk_judge.escalated no longer recurs", (t) => {
  // The other two steps are the control: the scout still reads this ledger and still files real failures.
  const { dir } = writeLedger([STEP, "pr.escalated", "sweep.risk_judge_unavailable"].flatMap(recurringRows));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inventory = scoutGardenSpec({
    repoRoot: "/unused", stateDir: dir, clock: fixedClock(NOW), log: () => {},
    openWorkspace: () => { throw new Error("unexpected workspace"); },
  }, {
    mintTaskId: () => "W1-T1", plan: () => ({ open: [], all: [], shards: new Map() }),
    mergedTasks: () => new Map(), mergedLastDay: () => 3,
  }).inventory();

  const expected = ["pr.escalated", "sweep.risk_judge_unavailable"];
  assert.deepEqual(inventory.symptoms.map(({ step }) => step), expected);
  assert.deepEqual(inventory.selected.map(({ step }) => step), expected);
});

test("W1-T18735: the symptom is still recorded when its failure occurs", async () => {
  const rows: Record<string, unknown>[] = [];
  const input: RiskJudgeInput = {
    change: { description: "a change the judge rates high" }, gatesState: {}, planContext: {},
    prNumber: 7, headSha: "judged-head",
  };
  await runRiskJudge(input, {
    judge: async () => ({ verdict: "high", confidence: 0.9, reasons: ["removes a guard"] }),
    escalate: () => "https://github.com/test/remudero/issues/1",
    log: (step, extra) => rows.push({ step, ...extra }),
  });

  const [row] = rows.filter((r) => r.step === STEP);
  assert.ok(row, "the escalation is ledgered");
  assert.equal(row.issue_url, "https://github.com/test/remudero/issues/1");
  assert.equal(row.pr_number, 7);
  assert.equal(row.head_sha, "judged-head");
});
