import assert from "node:assert/strict";
import test from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { CODEX_NOTIONAL_PRICES, codexCandidatesForCapability, codexNotionalCostUsd } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RETIRED = ["gpt-5.3-codex-spark", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol"];
const TIERS = ["economy", "balanced", "frontier"] as const;
const EFFORTS = ["low", "medium", "high"] as const;

function rows(): Array<[string, string[]]> {
  const table = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  const result: Array<[string, string[]]> = [];
  for (const tier of TIERS) {
    for (const effort of EFFORTS) {
      result.push([`mounts.${tier}.${effort}`, table.codex[tier]![effort]!]);
      result.push([`fallback.${tier}.${effort}`, codexCandidatesForCapability(undefined, tier, effort)]);
      result.push([`missing-row.${tier}.${effort}`, codexCandidatesForCapability(
        { ...table, codex: { ...table.codex, [tier]: {} } }, tier, effort)]);
    }
  }
  return result;
}

test("no Codex row lists a model OpenAI retired from Codex", () => {
  const candidates = rows();
  assert.equal(candidates.length, 27);
  for (const [name, row] of candidates) {
    assert.ok(row.length > 0, name);
    for (const model of RETIRED) assert.ok(!row.includes(model), `${name} still lists ${model}`);
  }
});

test("every Codex row keeps its working lead and surviving order", () => {
  for (const [name, row] of rows()) {
    assert.deepEqual(row, name.includes(".economy.")
      ? ["gpt-6-luna"] : ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"], name);
  }
});

test("a model that left the Codex rows still prices its past runs", () => {
  for (const [name, row] of rows()) assert.ok(!row.includes("gpt-5.6-sol"), name);
  assert.deepEqual(CODEX_NOTIONAL_PRICES["gpt-5.6-sol"], {
    inputUsdPerMillion: 4, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 0.4, readAt: "2026-10-08",
  });
  assert.equal(codexNotionalCostUsd("gpt-5.6-sol", { input: 1_000_000, cacheRead: 250_000, output: 100_000 }), 5.1);
});
