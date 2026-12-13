import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseDraftDeployment, DRAFT_CONTRACT_RESCUE_USD } from "../../src/lib/draft-routing.js";
import { seededRandom } from "../../src/lib/knowledge-value.js";

// Shapes from the 2026-12-13 ledger: gpt-oss-120b drafted clean 1 of 15 and missed the fragment contract 12 times at
// about $0.006 a try, each miss rescued by Sonnet; Haiku drafted at about $0.033 a try and rarely missed.
const arms = [{ deployment: "gpt-oss-120b", estimatedCostUsd: 0.006 }, { deployment: "claude-haiku-5-5", estimatedCostUsd: 0.033 }];
const stats = {
  "gpt-oss-120b": { attempts: 15, clean: 1, contractFailures: 12, costUsd: 0.095 },
  "claude-haiku-5-5": { attempts: 40, clean: 22, contractFailures: 2, costUsd: 1.32 },
};

test("a route that is cheap per try but misses the fragment contract loses to one that drafts clean", () => {
  const random = seededRandom(22200);
  const counts: Record<string, number> = {};
  for (let i = 0; i < 2000; i++) {
    const choice = chooseDraftDeployment(stats, arms, random);
    counts[choice.deployment] = (counts[choice.deployment] ?? 0) + 1;
  }
  assert.ok((counts["claude-haiku-5-5"] ?? 0) > 1900, JSON.stringify(counts));
});

test("each route's rescue cost is its measured contract-failure rate times the Sonnet rescue", () => {
  const choice = chooseDraftDeployment(stats, arms, seededRandom(1));
  const oss = choice.arms.find((arm) => arm.deployment === "gpt-oss-120b")!;
  assert.ok(Math.abs(oss.rescueCostPerAttemptUsd - 12 / 15 * DRAFT_CONTRACT_RESCUE_USD) < 1e-12);
  assert.ok(Math.abs(oss.cleanPerDollar - oss.sampledCleanRate / (oss.costPerAttemptUsd + oss.rescueCostPerAttemptUsd)) < 1e-12);
});

test("an untried route carries no rescue cost, so it is still explored", () => {
  const choice = chooseDraftDeployment({}, arms, seededRandom(2));
  assert.ok(choice.arms.every((arm) => arm.rescueCostPerAttemptUsd === 0));
});
