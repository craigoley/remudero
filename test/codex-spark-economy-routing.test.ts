import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { selectCodexModel, type CodexModelInfo } from "#src/lib/worker-provider.js";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const MOUNTS = loadMounts(mountsPath(REPO_ROOT));
const CAPABILITIES = MOUNTS.capabilities!;
const CONFIG = {
  claudeBin: "/unused",
  root: REPO_ROOT,
  workerProviders: { enabled: ["codex"] as Array<"codex">, reservePercent: 5 },
};

const SPARK: CodexModelInfo = {
  id: "fixture-spark",
  displayName: "Fixture Spark",
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: [
    { reasoningEffort: "low" },
    { reasoningEffort: "medium" },
    { reasoningEffort: "high" },
    { reasoningEffort: "xhigh" },
  ],
};
const LUNA: CodexModelInfo = {
  id: "gpt-6-luna",
  displayName: "GPT-6-Luna",
  defaultReasoningEffort: "low",
  supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
};

function limits(sparkUsed: number, lunaUsed: number): unknown {
  return {
    rateLimitsByLimitId: {
      spark: {
        limitId: "spark",
        limitName: "Fixture Spark",
        primary: { usedPercent: sparkUsed, windowDurationMins: 300 },
      },
      luna: {
        limitId: "luna",
        limitName: "GPT-6-Luna",
        primary: { usedPercent: lunaUsed, windowDurationMins: 300 },
      },
    },
  };
}

function select(models: CodexModelInfo[], rateLimits: unknown) {
  return selectCodexModel(models, rateLimits, CONFIG, "haiku", "low", {
    ...CAPABILITIES,
    codex: { ...CAPABILITIES.codex, economy: { ...CAPABILITIES.codex.economy, low: [SPARK.id, LUNA.id] } },
  });
}

test("the real economy/low policy offers Luna after the retired models leave", () => {
  assert.deepEqual(CAPABILITIES.codex.economy.low, ["gpt-6-luna", "gpt-5.6-luna"]);
});

test("an account-visible Spark with independent headroom serves an economy/low request", () => {
  const selected = select([SPARK, LUNA], limits(10, 35));
  assert.equal(selected.readable, true);
  assert.equal(selected.model, "fixture-spark");
  assert.equal(selected.effort, "low");
  assert.deepEqual(selected.windows.map((window) => window.usedPercent), [10]);
});

test("an absent, unsupported, or below-reserve Spark is bypassed for eligible Luna", () => {
  assert.equal(select([LUNA], limits(10, 35)).model, "gpt-6-luna", "absent Spark");

  const unsupportedSpark = {
    ...SPARK,
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
  };
  assert.equal(select([unsupportedSpark, LUNA], limits(10, 35)).model, "gpt-6-luna", "unsupported effort");
  assert.equal(select([SPARK, LUNA], limits(96, 35)).model, "gpt-6-luna", "below reserve");
});

test("Luna stays in economy while balanced and frontier rows remain Sol-first", () => {
  // Balanced and frontier retain Sol backups; quota tests above use their own synthetic economy row.
  assert.deepEqual(CAPABILITIES.codex.balanced, {
    low: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
    medium: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
    high: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
  });
  assert.deepEqual(CAPABILITIES.codex.frontier, {
    low: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
    medium: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
    high: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"],
  });
  // A decommissioning model must never LEAD a row, and no row may be single-candidate.
  for (const rows of [CAPABILITIES.codex.balanced, CAPABILITIES.codex.frontier]) {
    for (const [effort, models] of Object.entries(rows)) {
      assert.notEqual(models[0], "gpt-5.5", `gpt-5.5 must not lead ${effort}`);
      if (models.includes("gpt-5.5")) assert.ok(models.length > 1, `${effort} needs a non-5.5 candidate`);
      // THE GAP THIS GUARD USED TO HAVE. "No row may be single-candidate" was only ENFORCED for
      // rows naming gpt-5.5, so `balanced.low: ["gpt-5.4"]` sat single-candidate and unflagged
      // until its one model stopped being offered. The rule is about the ROW, not about 5.5.
      assert.ok(models.length > 1, `${effort} is single-candidate: one withdrawn model empties it`);
    }
  }
  for (const rows of [CAPABILITIES.codex.balanced, CAPABILITIES.codex.frontier]) {
    for (const models of Object.values(rows)) assert.ok(!models.includes("gpt-5.3-codex-spark"));
  }
});
