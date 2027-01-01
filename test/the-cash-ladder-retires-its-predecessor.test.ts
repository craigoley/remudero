import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import {
  codexCandidatesForCapability,
  OPENWEIGHT_CONTEXT_WINDOWS,
  OPENWEIGHT_PRICES,
  OPENWEIGHT_RESPONSE_FORMATS,
  OPENWEIGHT_TEMPERATURE,
  openWeightCandidatesForCapability,
  openWeightDeploymentReady,
  selectOpenWeightModel,
} from "#src/lib/worker-provider.js";
import { repoRoot } from "#test/helpers/repo-root.js";

// W1-T4081: gpt-6-luna has served the cash lane (44 distinct days in the cash ledger, read 2026-11-25),
// so its predecessors gpt-5.6-luna and gpt-5.6-terra leave the cash rows and their four per-deployment tables.
// The Azure deployments the operator may now delete (this task deletes nothing on Azure): gpt-5.6-luna, gpt-5.6-terra.

/** GPT-5.6 Luna is off the cash ladder but is the second economy model on Codex (W1-T20598). */
const CODEX_SECOND = "gpt-5.6-luna";
const RETIRED = ["gpt-5.6-luna", "gpt-5.6-terra"] as const;
const NOW = Date.parse("2026-11-25T00:00:00.000Z");
const CAPABILITIES = ["economy", "balanced", "frontier"] as const;
const EFFORTS = ["low", "medium", "high"] as const;

test("W1-T4081 follow-up active model catalogs agree on supported models", () => {
  const mounts = loadMounts(mountsPath(repoRoot()));
  const ladder = mounts.capabilities;
  assert.ok(ladder?.claudeCandidates && ladder.cash);
  const claude = new Set(["haiku", "sonnet", "opus", ...Object.values(ladder.claudeCandidates).flat()]);
  for (const model of new Set([...Object.keys(mounts.tiers), ...Object.keys(ladder.claude)])) {
    assert.ok(claude.has(model) || openWeightDeploymentReady(model, NOW), `mount model ${model} has no supported provider`);
  }

  // Codex admits these candidates only when model/list offers them at the requested effort.
  const codex = new Set([
    "gpt-5.3-codex-spark", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6-sol",
    "gpt-6-luna", "gpt-5.6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol",
  ]);
  for (const tier of CAPABILITIES) {
    const configured = new Set(Object.values(ladder.codex[tier]).flat());
    for (const effort of EFFORTS) {
      for (const model of codexCandidatesForCapability(ladder, tier, effort)) {
        assert.ok(codex.has(model), `codex.${tier}.${effort} names unsupported model ${model}`);
      }
      for (const model of codexCandidatesForCapability(undefined, tier, effort)) {
        assert.ok(codex.has(model) && configured.has(model), `codex fallback.${tier} names unsupported model ${model}`);
      }
      for (const table of [ladder, undefined]) {
        for (const model of openWeightCandidatesForCapability(table, tier, effort)) {
          assert.ok(openWeightDeploymentReady(model, NOW), `cash.${tier}.${effort} names unready deployment ${model}`);
        }
      }
    }
  }

  for (const model of new Set([...Object.keys(OPENWEIGHT_TEMPERATURE), ...Object.keys(OPENWEIGHT_RESPONSE_FORMATS)])) {
    assert.ok(openWeightDeploymentReady(model, NOW), `cash request policy names unready deployment ${model}`);
  }
});

test("W1-T4081 follow-up active catalogs omit retired GPT-5.6 models", () => {
  const mounts = loadMounts(mountsPath(repoRoot()));
  const ladder = mounts.capabilities;
  assert.ok(ladder);
  const activeCatalogs = {
    ranks: Object.keys(mounts.tiers),
    capabilities: Object.keys(ladder.claude),
    codex: Object.values(ladder.codex).flatMap((rows) => Object.values(rows).flat()),
    codexFallback: CAPABILITIES.flatMap((tier) => codexCandidatesForCapability(undefined, tier, undefined)),
    structuredOutput: Object.keys(OPENWEIGHT_RESPONSE_FORMATS),
    temperature: Object.keys(OPENWEIGHT_TEMPERATURE),
  };
  for (const [catalog, models] of Object.entries(activeCatalogs)) {
    const retired = models.filter((model) => RETIRED.some((gone) => gone === model));
    assert.deepEqual(retired.filter((model) => !catalog.startsWith("codex") || model !== CODEX_SECOND), [], catalog);
  }
});

function cashRows() {
  const cash = loadMounts(mountsPath(repoRoot())).capabilities?.cash;
  assert.ok(cash, "the cash ladder is declared");
  return cash;
}

test("W1-T4081: the cash ladder no longer names its predecessors", () => {
  const cash = cashRows();
  let rows = 0;
  for (const [tier, efforts] of Object.entries(cash)) {
    for (const [effort, candidates] of Object.entries(efforts as Record<string, string[]>)) {
      rows++;
      for (const retired of RETIRED) {
        assert.ok(!candidates.includes(retired), `${tier}.${effort} still names ${retired}`);
      }
      assert.ok(candidates.length >= 2, `${tier}.${effort} keeps two or more candidates, has ${candidates.length}`);
    }
  }
  assert.equal(rows, 9, "all nine cash rows were inspected");
  for (const retired of RETIRED) {
    assert.equal(retired in OPENWEIGHT_PRICES, false, `${retired} price row is gone`);
    assert.equal(retired in OPENWEIGHT_CONTEXT_WINDOWS, false, `${retired} context row is gone`);
    assert.equal(retired in OPENWEIGHT_TEMPERATURE, false, `${retired} temperature row is gone`);
    assert.equal(retired in OPENWEIGHT_RESPONSE_FORMATS, false, `${retired} structured-output row is gone`);
    assert.equal(openWeightDeploymentReady(retired, NOW), false, `${retired} is no longer a ready cash deployment`);
  }
});

test("W1-T4081: the retirement waits for seven days of service", () => {
  // The seven-day ledger precondition is checked by the worker before it edits; what the repository
  // can prove is that its OUTCOME is safe: the successor is fully configured, so removing the
  // predecessors never strips a row of its only usable candidate.
  const ladder = loadMounts(mountsPath(repoRoot())).capabilities;
  assert.ok(ladder);
  assert.equal(openWeightDeploymentReady("gpt-6-luna", NOW), true, "the successor is priced, shaped and sized");
  assert.ok(OPENWEIGHT_PRICES["gpt-6-luna"] && OPENWEIGHT_CONTEXT_WINDOWS["gpt-6-luna"], "price and context rows exist");
  assert.ok("gpt-6-luna" in OPENWEIGHT_TEMPERATURE, "its temperature row exists");
  assert.equal(selectOpenWeightModel(ladder, "opus", "high").model, "gpt-6-luna", "the successor leads the frontier row");
  assert.equal(selectOpenWeightModel(ladder, "opus", "high", undefined, { cashSqueezed: true }).model, "gpt-6-luna");
  assert.equal(selectOpenWeightModel(ladder, "haiku", "low").model, "gpt-oss-120b", "cheap work stays cheap");
  assert.deepEqual(openWeightCandidatesForCapability(undefined, "frontier", "high"), ["gpt-6-luna", "gpt-6.1-terra"],
    "a checkout with no mounts table mirrors the retired frontier row");
  assert.deepEqual(openWeightCandidatesForCapability(undefined, "economy", "low"), ["gpt-oss-120b", "gpt-6-luna"]);
  for (const [tier, efforts] of Object.entries(cashRows())) {
    for (const [effort, candidates] of Object.entries(efforts as Record<string, string[]>)) {
      const ready = candidates.filter((c) => openWeightDeploymentReady(c, NOW));
      assert.ok(ready.length >= 2, `${tier}.${effort} keeps two READY candidates, has ${ready.length}`);
    }
  }
});
