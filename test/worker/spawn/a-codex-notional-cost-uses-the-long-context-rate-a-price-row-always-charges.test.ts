import assert from "node:assert/strict";
import { test } from "node:test";
import { CODEX_NOTIONAL_PRICES, codexNotionalCostUsd } from "#src/lib/worker-provider.js";

const tokens = { input: 1_000_000, output: 100_000, cacheRead: 400_000 };

test("W1-T14573 criterion 1: a -1 threshold row prices at its long-context rates", () => {
  for (const model of ["gpt-6.2-sol", "gpt-6.1-terra"]) {
    const lc = CODEX_NOTIONAL_PRICES[model].longContext;
    assert.ok(lc !== undefined && lc.thresholdInputTokens < 0);
    const expected = (600_000 * lc.inputUsdPerMillion + 400_000 * (lc.cachedInputUsdPerMillion ?? lc.inputUsdPerMillion) + 100_000 * lc.outputUsdPerMillion) / 1_000_000;
    assert.equal(codexNotionalCostUsd(model, tokens), expected);
  }
  // 600k*4 + 400k*0.2 + 100k*15 = 3.98
  assert.ok(Math.abs((codexNotionalCostUsd("gpt-6.2-sol", tokens) ?? 0) - 3.98) < 1e-9);
});

test("W1-T14573 criterion 2: positive-threshold, no-longContext and unpriced models are unchanged", () => {
  const base = (p: { inputUsdPerMillion: number; cachedInputUsdPerMillion?: number; outputUsdPerMillion: number }) =>
    (600_000 * p.inputUsdPerMillion + 400_000 * (p.cachedInputUsdPerMillion ?? p.inputUsdPerMillion) + 100_000 * p.outputUsdPerMillion) / 1_000_000;
  const positive = CODEX_NOTIONAL_PRICES["gpt-6-luna"];
  assert.ok((positive.longContext?.thresholdInputTokens ?? -1) > 0);
  assert.equal(codexNotionalCostUsd("gpt-6-luna", tokens), base(positive));
  assert.equal(codexNotionalCostUsd("gpt-6-sol", tokens), base(CODEX_NOTIONAL_PRICES["gpt-6-sol"]));
  assert.equal(codexNotionalCostUsd("no-such-model", tokens), undefined);
});
