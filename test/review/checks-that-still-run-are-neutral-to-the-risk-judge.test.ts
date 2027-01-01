/**
 * A head whose review passed is judged beside its checks. The judge read "still running" as gates that are not clean and stopped
 * pull requests for it, although none of them could merge before those checks passed.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Plan } from "#src/lib/plan.js";
import { buildRiskJudgePrompt, type RiskJudgeChangeView } from "#src/lib/risk-judge.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { handedOffHeadRiskJudge } from "#test/helpers/run-task-test.js";
import type { OpenPrView } from "#test/helpers/sweep-test.js";

const NEUTRAL = /CHECKS THAT STILL RUN ARE NEUTRAL/;
const VIEW: RiskJudgeChangeView = { truncated: false, files: [
  { path: "src/pay.ts", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n+const paid = true;", status: "modified" },
] };
const head = (checksState: OpenPrView["checksState"], over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: 7101, prUrl: "https://github.com/o/r/pull/7101", taskId: "W1-T7101", reviewState: "success", checksState, unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: "2027-01-01T12:00:00.000Z", headSha: "7".repeat(40), autoMergeArmed: false, ...over,
});

/** Judges one head with the live judge, and returns its ruling and every prompt the model was sent. */
async function judged(t: TestContext, pr: OpenPrView, reply: string): Promise<{ action: string; prompts: string[] }> {
  const root = ownedFixtureDir(t, "neutral-checks").dir;
  const plan: Plan = { tasks: [], byId: new Map() };
  const prompts: string[] = [];
  const judge = handedOffHeadRiskJudge("o", "r", { claudeBin: "/bin/true", root, installRoot: process.cwd() }, plan, join(root, "ledger.ndjson"), "SWEEP", () => {},
    async (args) => {
      prompts.push(String(args.prompt));
      return { text: reply, costUsd: 0.01, numTurns: 1 } as unknown as WorkerResult;
    },
    () => "", () => VIEW);
  return { action: (await judge(pr)).action, prompts };
}
const LOW = "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: narrow";
const HIGH = "RISK_VERDICT: high\nRISK_CONFIDENCE: 0.95\nRISK_REASON: it drifts from the plan";

test("W1-T20657 criterion 1: both looks at a head beside its checks say that running checks count neither way", async (t) => {
  const { prompts } = await judged(t, head("pending"), HIGH);
  assert.ok(prompts.length >= 2 && prompts.some((prompt) => prompt.includes("const paid = true;")), "the look at the diff is among them");
  for (const prompt of prompts) {
    assert.match(prompt, NEUTRAL);
    assert.match(prompt, /Do not\ncount it against the change: it does not make the gates state concerning/);
    assert.match(prompt, /Do not count it for the change either: nothing has\npassed yet/);
    assert.ok(prompt.indexOf("GATES STATE:") < prompt.search(NEUTRAL) && prompt.search(NEUTRAL) < prompt.indexOf("PLAN CONTEXT:"), "it stands beside the state it explains");
  }
});

test("W1-T20657 criterion 2: checks that failed, passed or were never seen are not called neutral", async (t) => {
  for (const state of ["red", "green", "none"] as const) {
    const { prompts } = await judged(t, head(state), LOW);
    assert.ok(prompts.length > 0, state);
    for (const prompt of prompts) assert.doesNotMatch(prompt, NEUTRAL, state);
  }
  for (const gatesState of [{}, { checks_state: "failure; still running" }, { ci: "pending" }])
    assert.doesNotMatch(buildRiskJudgePrompt({ change: { description: "x" }, gatesState, planContext: {} }), NEUTRAL, JSON.stringify(gatesState));
});

test("W1-T20657 criterion 3: beside running checks every other objection still counts, and a stop still stops", async (t) => {
  const { action, prompts } = await judged(t, head("pending", { reviewState: "failure" }), HIGH);
  assert.equal(action, "escalate");
  for (const prompt of prompts) {
    assert.match(prompt, /Everything else counts as always: a review that did not succeed, drift from the\nplan, an unusual change, or a fault/);
    assert.match(prompt, /high {2}— drifts from the plan, unusual, or the gates state itself is concerning/);
    assert.match(prompt, /"failure"/);
  }
});
