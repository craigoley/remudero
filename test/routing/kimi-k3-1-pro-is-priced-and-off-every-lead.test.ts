import assert from "node:assert/strict";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { reconcileCashInvoice } from "#src/lib/cash-invoice-reconcile.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { cashSonnetAlternatives } from "#src/lib/worker.js";
import {
  OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_PRICES, OPENWEIGHT_REASONING_EFFORTS, OPENWEIGHT_RESPONSE_FORMATS,
  OPENWEIGHT_TEMPERATURE, openWeightCandidatesForCapability, openWeightDeploymentReady,
} from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T15594: Kimi-K3.1-Pro (Direct from Azure) is a bake-off arm priced from the "Azure Kimi" meters, and no
// cash lead row names it until it wins the bake-off.
const KIMI = "Kimi-K3.1-Pro";

test("Kimi-K3.1-Pro is priced, shaped and ready as a bake-off arm", () => {
  assert.deepEqual(OPENWEIGHT_PRICES[KIMI], { inputUsdPerMillion: 2.3, outputUsdPerMillion: 11.5,
    cachedInputUsdPerMillion: 0.23, reservationInputUsdPerMillion: 2.3, readAt: "2026-12-01" });
  assert.deepEqual(OPENWEIGHT_CONTEXT_WINDOWS[KIMI], { totalTokens: 1_048_576, readAt: "2026-12-01" });
  assert.equal(OPENWEIGHT_TEMPERATURE[KIMI], 0);
  assert.deepEqual(OPENWEIGHT_REASONING_EFFORTS[KIMI], ["low", "medium", "high", "max"]);
  assert.equal(OPENWEIGHT_RESPONSE_FORMATS[KIMI], undefined, "one JSON probe does not discriminate, as for K2.6");
  assert.equal(openWeightDeploymentReady(KIMI), true);
});

test("Kimi-K3.1-Pro bills on the Azure Kimi meters, never the Baseten K3.1 listing", () => {
  const csv = ["Date,ResourceId,MeterName,CostInBillingCurrency",
    "2026-12-02,/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct,Kimi 3.1 Pro Inp Glbl 1M Tokens,1",
    "2026-12-02,/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct,Kimi 3.1 Cached Inp Glbl 1M Tokens,1",
    "2026-12-02,/subscriptions/s/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/acct,Kimi K3.1 Inp Gl 1M Tokens,1"].join("\n");
  const result = reconcileCashInvoice({ day: "2026-12-02", receipts: [], exportCsv: csv,
    prices: { [KIMI]: OPENWEIGHT_PRICES[KIMI]! }, accounts: { [KIMI]: "acct" } });
  const verdict = result.verdicts.find((v) => v.deployment === KIMI);
  assert.ok(verdict, "the deployment is verdicted");
  assert.equal(verdict.exportRows, 2, "both Azure Kimi meters, and not the Baseten row");
  assert.equal(result.unattributedExportRows, 1);
});

test("no cash lead row names Kimi-K3.1-Pro", () => {
  // The arm must be READY for "off every lead" to mean anything: an unpriced deployment is off every lead trivially.
  assert.equal(openWeightDeploymentReady(KIMI), true, "Kimi-K3.1-Pro is a ready arm");
  const cash = loadMounts(mountsPath(REPO_ROOT)).capabilities?.cash;
  assert.ok(cash);
  const routed = Object.values(cash).flatMap((efforts) => Object.values(efforts).flat());
  assert.ok(routed.includes("gpt-oss-120b"), "positive control: the mounted cash ladder was read");
  const alternatives = cashSonnetAlternatives("small prompt", { root: REPO_ROOT, dailyCapUsd: 100,
    workerProviders: { cashEndpoint: "https://foundry.example.test/" } } as Config, {});
  assert.ok(alternatives.includes("gpt-6.1-terra"), "positive control: Sonnet alternatives were enumerated");
  const fallback = (["economy", "balanced", "frontier"] as const).flatMap((tier) => openWeightCandidatesForCapability(undefined, tier, "high"));
  assert.ok(fallback.includes("gpt-oss-120b"));
  assert.equal(routed.includes(KIMI), false);
  assert.equal(fallback.includes(KIMI), false);
  assert.equal(alternatives.includes(KIMI), false);
});
