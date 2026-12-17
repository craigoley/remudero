import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildRiskJudgePrompt,
  needsDiffTier,
  runRiskJudge,
  type RiskJudgeChangeView,
  type RiskJudgeDiffSource,
  type RiskJudgeInput,
  type RiskJudgeOrchestratorDeps,
  type RiskJudgeVerdict,
} from "#src/lib/risk-judge.js";

// PR #22547 added one findings note and its required docs index row. On 2026-12-16 the risk judge returned
// `high` at confidence 0.70 from the title and the file list, and 0.70 is not below the 0.70 threshold, so the
// diff was never read and the pull request was handed to the operator. #22463, a test-date fix, went the same way
// that morning. Now every judged `high` is judged again with the diff, and the second judgment is handed the
// first one's reasons to answer.

const NOTE = "docs/forensics/followup-w1-t13590-task-record.md";
const INDEX = "docs/docs-index.json";
const FIRST_REASONS = [
  `The declared FILES TOUCHED lists only ${NOTE}, but the ACTUAL CHANGE shows ${INDEX} (+6/-0) also touched.`,
  'The design says "no existing source changes", and the index is an existing file.',
];

function input(): RiskJudgeInput {
  return {
    change: {
      description: "Record where W1-T13590's task record lives — https://github.com/o/r/pull/22547",
      files: [NOTE],
    },
    gatesState: { review_state: "success", checks_state: "green", owner: "sweep (handed-off head)" },
    planContext: { taskId: "W1-T16403" },
    prNumber: 22547,
    headSha: "f5e7553",
  };
}

const VIEW: RiskJudgeChangeView = {
  files: [
    { path: INDEX, additions: 6, deletions: 0, patch: '@@ -595,6 +595,12 @@\n+      "title": "Follow-up"' },
    { path: NOTE, additions: 46, deletions: 0, patch: "@@ -0,0 +1,46 @@\n+# Follow-up" },
  ],
  truncated: false,
};

const high = (confidence: number): RiskJudgeVerdict => ({ verdict: "high", confidence, reasons: FIRST_REASONS });

interface Harness {
  deps: RiskJudgeOrchestratorDeps;
  calls: RiskJudgeInput[];
  budgetAsks: number[];
  escalations: number;
  reads: number;
  rows: Array<{ step: string; extra?: Record<string, unknown> }>;
}

function harness(verdicts: RiskJudgeVerdict[], source: Partial<RiskJudgeDiffSource> = {}): Harness {
  const h = { calls: [], budgetAsks: [], escalations: 0, reads: 0, rows: [] } as unknown as Harness;
  h.deps = {
    judge: async (judged) => {
      h.calls.push(judged);
      const next = verdicts[h.calls.length - 1];
      if (next === undefined) throw new Error("the second judge is down");
      return next;
    },
    escalate: async () => {
      h.escalations += 1;
      return "https://github.com/o/r/issues/1";
    },
    log: (step, extra) => h.rows.push({ step, extra }),
    diffSource: {
      read: () => {
        h.reads += 1;
        return VIEW;
      },
      inputBudgetChars: (promptChars) => {
        h.budgetAsks.push(promptChars);
        return 100_000;
      },
      ...source,
    },
  };
  return h;
}

const CONFIG = { confidenceThreshold: 0.7, judgeUnavailableAction: "proceed" as const };
const lowOnTheDiff: RiskJudgeVerdict = { verdict: "low", confidence: 0.95, reasons: ["the diff adds one note and its index row"] };

test("W1-T17149 criterion 1: a high made from the description alone is judged again with the diff, at any confidence, and that judgment decides", async () => {
  for (const confidence of [0.7, 0.72, 0.98, 1]) {
    const h = harness([high(confidence), lowOnTheDiff]);
    const result = await runRiskJudge(input(), h.deps, CONFIG);
    assert.equal(h.calls.length, 2, `a high at ${confidence} is judged a second time`);
    assert.equal(h.reads, 1, "the diff is read once");
    assert.equal(result.action.kind, "proceed");
    assert.equal(result.evidenceTier, "diff");
    assert.equal(h.escalations, 0, "nothing is handed to the operator");
    const decisions = h.rows.filter((r) => r.step === "risk_judge.decision");
    assert.equal(decisions.length, 1, "one decision row, the deciding one");
    assert.equal(decisions[0].extra?.tier1_verdict, "high", "the row keeps the verdict it replaced");
    assert.equal(decisions[0].extra?.tier1_confidence, confidence);
  }
});

test("W1-T17149 criterion 2: the second judgment is handed each reason of the first high to answer, and is told which dangers keep it high", async () => {
  const h = harness([high(0.7), lowOnTheDiff]);
  await runRiskJudge(input(), h.deps, CONFIG);
  const [first, second] = h.calls.map((call) => buildRiskJudgePrompt(call));
  for (const reason of FIRST_REASONS) {
    assert.ok(second.includes(JSON.stringify(reason)), `the second prompt quotes: ${reason}`);
    assert.ok(!first.includes(JSON.stringify(reason)));
  }
  assert.match(second, /alone was HIGH at confidence 0\.70/);
  const asked = second.replace(/\n/g, " ");
  assert.match(asked, /Answer EACH of them in RISK_REASON from the change's actual diff/);
  assert.match(asked, /Classify HIGH when the diff shows a danger: it departs from what the plan asks for, weakens a check, a test or a guard/);
  assert.match(asked, /Classify HIGH too when a reason names such a danger and the code that would answer it is in a file you are not shown in full/);
  assert.match(asked, /false, or true but harmless, does not make the change HIGH/);
  assert.doesNotMatch(second, /alone was UNCERTAIN/);
  assert.ok(h.budgetAsks[0] > first.length + FIRST_REASONS.join("").length, "the reasons count against the diff's size budget");

  // An uncertain `low` has no concern to hand over: its second prompt is the one it had before.
  const low = harness([{ verdict: "low", confidence: 0.6, reasons: ["unsure"] }, lowOnTheDiff]);
  await runRiskJudge(input(), low.deps, CONFIG);
  const lowSecond = buildRiskJudgePrompt(low.calls[1]);
  assert.match(lowSecond, /alone was UNCERTAIN, so you are given the change's actual diff below/);
  assert.doesNotMatch(lowSecond, /was HIGH at confidence/);
  assert.equal(low.budgetAsks[0], buildRiskJudgePrompt(low.calls[0]).length);
});

test("W1-T17149 criterion 3: a high still reaches the operator when the diff confirms it, leaves it uncertain or cannot be read, and a STOP is never judged again", async () => {
  const confirmed = harness([high(0.7), { verdict: "high", confidence: 0.75, reasons: ["the diff rewrites the merge gate"] }]);
  const kept = await runRiskJudge(input(), confirmed.deps, CONFIG);
  assert.equal(kept.action.kind, "escalate");
  assert.equal(confirmed.escalations, 1);
  assert.equal(confirmed.calls.length, 2, "a high on the diff is final, never judged a third time");
  assert.match(kept.action.reason, /judged on the diff/);

  const unsure = harness([high(0.98), { verdict: "low", confidence: 0.6, reasons: ["unclear"] }]);
  assert.equal((await runRiskJudge(input(), unsure.deps, CONFIG)).action.kind, "escalate");

  // Where the diff is unread, the second judge is up and would answer `low`, so only the unread diff holds the `high`.
  const unreadable: Array<[string, Partial<RiskJudgeDiffSource>]> = [
    ["a failed read", { read: () => { throw new Error("files read failed"); } }],
    ["an incomplete view", { read: () => ({ ...VIEW, truncated: true }) }],
    ["no patch shown in full", { inputBudgetChars: () => 0 }],
  ];
  for (const [why, source] of unreadable) {
    const h = harness([high(0.98), lowOnTheDiff], source);
    const result = await runRiskJudge(input(), h.deps, CONFIG);
    assert.equal(result.action.kind, "escalate", `${why} leaves the high standing`);
    assert.equal(h.calls.length, 1, `${why} asks no second judge`);
    assert.equal(h.escalations, 1, why);
    assert.match(result.action.reason, /^high-risk verdict at confidence 0\.98/);
    assert.match(result.action.reason, /no diff was read/);
  }
  const down = harness([high(0.98)]);
  const held = await runRiskJudge(input(), down.deps, CONFIG);
  assert.equal(held.action.kind, "escalate", "a second judge that is down leaves the high standing");
  assert.equal(down.calls.length, 2);
  assert.match(held.action.reason, /diff re-judgment unavailable/);

  const stop = harness([{ ...high(0.9), gateConsequence: "STOP" }]);
  assert.equal((await runRiskJudge(input(), stop.deps, CONFIG)).action.kind, "escalate");
  assert.equal(stop.calls.length, 1);
  assert.equal(stop.reads, 0);

  assert.equal(needsDiffTier({ verdict: "low", confidence: 0.9, reasons: [] }, CONFIG), false, "a confident low proceeds as before");
  assert.equal(needsDiffTier({ ...high(0.9), availability: "unavailable" }, CONFIG), false);
});
