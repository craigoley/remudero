import assert from "node:assert/strict";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import {
  CODEX_NOTIONAL_PRICES,
  codexCandidatesForCapability,
  codexNotionalCostUsd,
  OPENWEIGHT_CONTEXT_WINDOWS,
  OPENWEIGHT_PRICES,
  openWeightCandidatesForCapability,
  selectCodexModel,
  type CodexModelInfo,
} from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const LEAD = "gpt-6-luna";
const SECOND = "gpt-5.6-luna";
const TIERS = ["economy", "balanced", "frontier"] as const;
const EFFORTS = ["low", "medium", "high"] as const;
const MOUNTS = loadMounts(mountsPath(REPO_ROOT));
const LADDER = MOUNTS.capabilities!;
const CONFIG: Config = {
  claudeBin: "/unused",
  root: REPO_ROOT,
  workerProviders: { enabled: ["codex"], reservePercent: 5 },
};
const LIMITS = {
  rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 20, windowDurationMins: 10080 } } },
};

function offered(...ids: string[]): CodexModelInfo[] {
  return ids.map((id) => ({
    id,
    model: id,
    supportedReasoningEfforts: EFFORTS.map((reasoningEffort) => ({ reasoningEffort })),
  }));
}

test("W1-T20598 criterion 1: economy work uses GPT-6 Luna, and GPT-5.6 Luna when GPT-6 Luna is missing", () => {
  for (const effort of EFFORTS) {
    for (const table of [LADDER, undefined]) {
      assert.deepEqual(codexCandidatesForCapability(table, "economy", effort), [LEAD, SECOND]);
    }
    const pick = (...ids: string[]) => selectCodexModel(offered(...ids), LIMITS, CONFIG, "haiku", effort, LADDER);
    // The second model is offered first, so the row decides and not the account's order.
    assert.equal(pick(SECOND, LEAD, "gpt-6.2-sol").model, LEAD, `${effort}: the first model leads`);
    const second = pick("gpt-6.2-sol", SECOND);
    assert.equal(second.readable, true, `${effort}: the work stays on Codex`);
    assert.equal(second.model, SECOND);
    assert.equal(second.effort, effort);
  }
});

test("W1-T20598 criterion 2: a finished GPT-5.6 Luna run on Codex gets its published price", () => {
  const million = 1_000_000;
  const near = (actual: number | undefined, expected: number) =>
    assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is ${expected}`);
  near(codexNotionalCostUsd(SECOND, { input: million, output: 0, cacheRead: 0 }), 0.2);
  near(codexNotionalCostUsd(SECOND, { input: million, output: 0, cacheRead: million }), 0.02);
  near(codexNotionalCostUsd(SECOND, { input: 0, output: million, cacheRead: 0 }), 1.2);
});

test("W1-T20598 criterion 3: GPT-5.6 Luna serves no cash row, Claude row or larger Codex row", () => {
  for (const tier of TIERS) {
    for (const effort of EFFORTS) {
      for (const table of [LADDER, undefined]) {
        const cash = openWeightCandidatesForCapability(table, tier, effort);
        assert.ok(cash.length > 0, `cash.${tier}.${effort} was read`);
        assert.ok(!cash.includes(SECOND), `cash.${tier}.${effort}`);
        if (tier !== "economy") assert.ok(!codexCandidatesForCapability(table, tier, effort).includes(SECOND), `codex.${tier}.${effort}`);
      }
    }
  }
  assert.ok(!(SECOND in MOUNTS.tiers) && !(SECOND in LADDER.claude));
  assert.ok(!(SECOND in OPENWEIGHT_PRICES) && !(SECOND in OPENWEIGHT_CONTEXT_WINDOWS));
  assert.ok(SECOND in CODEX_NOTIONAL_PRICES, "the price row is for Codex only");
});
