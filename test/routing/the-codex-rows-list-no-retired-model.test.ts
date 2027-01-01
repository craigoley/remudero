import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { codexCandidatesForCapability, codexNotionalCostUsd } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RETIRED = ["gpt-5.3-codex-spark", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol"];
const TIERS = ["economy", "balanced", "frontier"] as const;
const EFFORTS = ["low", "medium", "high"] as const;

test("no Codex row lists a model OpenAI retired from Codex", () => {
  const capabilities = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  for (const tier of TIERS) {
    for (const effort of EFFORTS) {
      const row = capabilities.codex[tier][effort];
      assert.ok(row.length > 0, `${tier}.${effort} remains usable`);
      for (const model of RETIRED) assert.ok(!row.includes(model), `${tier}.${effort} lists ${model}`);
    }
    const fallback = codexCandidatesForCapability(undefined, tier, undefined);
    assert.ok(fallback.length > 0, `fallback.${tier} remains usable`);
    for (const model of RETIRED) assert.ok(!fallback.includes(model), `fallback.${tier} lists ${model}`);
  }
});

test("a model that left the Codex rows still prices its past runs", () => {
  const capabilities = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  const model = "gpt-5.6-sol";
  for (const tier of TIERS) {
    for (const effort of EFFORTS) assert.ok(!capabilities.codex[tier][effort].includes(model));
    assert.ok(!codexCandidatesForCapability(undefined, tier, undefined).includes(model));
  }
  const million = 1_000_000;
  assert.equal(codexNotionalCostUsd(model, { input: million, output: 0, cacheRead: 0 }), 4);
  assert.equal(codexNotionalCostUsd(model, { input: million, output: 0, cacheRead: million }), 0.4);
  assert.equal(codexNotionalCostUsd(model, { input: 0, output: million, cacheRead: 0 }), 20);
});
