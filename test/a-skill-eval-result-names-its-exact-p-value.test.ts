import assert from "node:assert/strict";
import { test } from "node:test";
import type { CorpusProofOutcome, GoldenCorpusItem } from "#src/lib/golden-corpus.js";
import { runSkillEval, selectHeldOutTasks, SKILL_EVAL_STEPS } from "#src/lib/skill-eval.js";

const draft = { markdown: "# Check types before testing", taskType: "implement" };
const corpus: GoldenCorpusItem[] = ["W1-T1", "W1-T2", "W1-T3"].map((taskId) => ({
  taskId, baseSha: "base", headSha: "head", mergedAt: "2026-10-01T00:00:00Z", creditSource: "ledger",
  proofs: [], spec: { type: "implement", verify: "auto", files: [] }, freshness: { ageDays: 1 }, heldOut: true,
}));
const taskIds = corpus.map((item) => item.taskId);

async function evaluate(passCounts: ReadonlyArray<readonly [number, number | null]>) {
  const selection = selectHeldOutTasks({ corpus, draft, excludedTaskIds: [] });
  assert.ok(selection.ok);
  const trialCounts = new Map<string, number>();
  let row: Record<string, unknown> | undefined;
  const result = await runSkillEval({
    selection, draftMarkdown: draft.markdown, argv: ["--confirm-spend"],
    idle: { liveness: { state: "up", quiet: true }, headroom: {
      billingMode: "subscription", session: { percentUsed: 20 }, weekly: [{ label: "all models", percentUsed: 40 }],
    } },
    stack: {
      pin: { provider: "claude", model: "test", effort: "high", billing: "subscription", stackHash: "stack" },
      revisions: { harnessRevision: "h", promptRevision: "p", toolRevision: "t", scorerRevision: "s", environmentRevision: "e" },
      stackEvidence: {},
    },
    dispatcherFor: (item) => async ({ arm }) => {
      const key = `${item.taskId}/${arm}`;
      const trial = trialCounts.get(key) ?? 0;
      trialCounts.set(key, trial + 1);
      const counts = passCounts[taskIds.indexOf(item.taskId)]!;
      const passes = counts[arm === "with-skill" ? 0 : 1];
      const outcome = passes === null ? "unmeasurable" : trial < passes ? "pass" : "fail";
      return { headDir: outcome, headSha: "head", costUsd: 1, servedModel: "test", billingMode: "subscription" };
    },
    grade: ({ headDir }) => {
      const verdict = headDir as CorpusProofOutcome;
      return { verdict, passed: Number(verdict === "pass"), failed: Number(verdict === "fail"),
        unmeasurable: Number(verdict === "unmeasurable"), holdouts: 0, reasons: [] };
    },
    log: (step, fields) => { if (step === SKILL_EVAL_STEPS.result) row = fields; },
  });
  assert.ok(result.state === "evaluated");
  assert.ok(row, "expected a skill_eval.result row");
  return { row, verdict: result.verdict, selectedTaskIds: selection.items.map((item) => item.taskId) };
}

function assertPValue(actual: unknown, expected: number): void {
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-14, `expected p=${expected}, got ${actual}`);
}

test("W1-T9648: a skill eval result names the exact one-sided p-value of its pooled pass counts", async () => {
  for (const [counts, numerator] of [
    [[[2, 1], [2, 1], [2, 1]], 84],
    [[[2, 0], [2, 0], [2, 0]], 1],
    [[[2, 0], [2, 0], [1, 1]], 37],
  ] as const) {
    const { row, verdict, selectedTaskIds } = await evaluate(counts);
    assertPValue(row.pValueOneSided, numerator / 924);
    assert.equal(row.pValueOneSided, verdict.pValueOneSided);
    assert.deepEqual(row.tasksImproved, selectedTaskIds.filter((id) => {
      const [withPasses, withoutPasses] = counts[taskIds.indexOf(id)]!;
      return withPasses > withoutPasses;
    }));
    assert.deepEqual(row.tasksImproved, verdict.tasksImproved);
    assert.equal(row.tasksMeasured, 3);
    assert.equal(row.tasksMeasured, verdict.tasksMeasured);
  }
});

test("W1-T9648: the p-value never changes the verdict", async () => {
  const weak = await evaluate([[2, 1], [2, 1], [2, 1]]);
  assertPValue(weak.row.pValueOneSided, 84 / 924);
  assert.equal(weak.verdict.verdict, "pass");
  assert.equal(weak.verdict.reason, "held-out-benefit");
  assert.equal(weak.row.verdict, "pass");

  const partial = await evaluate([[2, 0], [2, 0], [2, null]]);
  assertPValue(partial.row.pValueOneSided, 1 / 70);
  assert.equal(partial.verdict.reason, "too-few-measurable-tasks");
  assert.equal(partial.row.verdict, "refuse");
  assert.deepEqual(partial.row.tasksImproved, partial.selectedTaskIds.filter((id) => id !== taskIds[2]));
  assert.equal(partial.row.tasksMeasured, 2);
});

test("a skill eval result with no measurable tasks has no p-value", async () => {
  const { row, verdict } = await evaluate([[2, null], [2, null], [2, null]]);
  assert.equal(row.pValueOneSided, null);
  assert.equal(verdict.pValueOneSided, null);
  assert.deepEqual(row.tasksImproved, []);
  assert.equal(row.tasksMeasured, 0);
  assert.equal(row.verdict, "refuse");
});
