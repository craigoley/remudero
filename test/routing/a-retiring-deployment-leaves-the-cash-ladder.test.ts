/**
 * W1-T17479 -- gpt-5-nano leaves every cash ladder row before Azure retires it on 2027-02-09, and
 * gpt-oss-120b leads economy and balanced.
 *
 * Three readers must agree: the mounts table (`capabilities.cash`), the code fallback a checkout
 * with no table resolves through (`FALLBACK_OPENWEIGHT_MODELS`, driven here by passing no
 * capabilities), and the price tables that invoice reconcile and history readers still use for
 * the retired deployment's past rows. No assertion compares a fixed date with the real clock.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import {
  OPENWEIGHT_CONTEXT_WINDOWS,
  OPENWEIGHT_PRICES,
  OPENWEIGHT_TEMPERATURE,
  openWeightCandidatesForCapability,
  openWeightReservationUsd,
  openWeightUsageUsd,
} from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RETIRED = "gpt-5-nano";
const LEAD = "gpt-oss-120b";
const TIERS = ["economy", "balanced", "frontier"] as const;
const EFFORTS = ["low", "medium", "high"] as const;

function cashRows() {
  const cash = loadMounts(mountsPath(REPO_ROOT)).capabilities?.cash;
  assert.ok(cash, ".remudero/mounts.yaml must declare capabilities.cash");
  return cash;
}

function fallbackRow(tier: (typeof TIERS)[number], effort: string): string[] {
  return openWeightCandidatesForCapability(undefined, tier, effort);
}

test("W1-T17479 criterion 1: a retiring deployment leaves the cash ladder: no cash row lists gpt-5-nano", () => {
  const cash = cashRows();
  let rows = 0;
  for (const [tier, efforts] of Object.entries(cash)) {
    for (const [effort, row] of Object.entries(efforts)) {
      rows++;
      assert.equal(row.includes(RETIRED), false, `mounts cash.${tier}.${effort} still lists ${RETIRED}: ${row.join(", ")}`);
    }
  }
  assert.equal(rows, 9, "all nine cash rows were inspected");
  for (const tier of TIERS) {
    for (const effort of EFFORTS) {
      assert.equal(fallbackRow(tier, effort).includes(RETIRED), false, `fallback ${tier}.${effort} still lists ${RETIRED}`);
    }
  }
  for (const tier of ["economy", "balanced"] as const) {
    for (const effort of EFFORTS) {
      assert.equal(cash[tier][effort]?.[0], LEAD, `mounts cash.${tier}.${effort} must lead with ${LEAD}`);
      assert.equal(fallbackRow(tier, effort)[0], LEAD, `fallback ${tier}.${effort} must lead with ${LEAD}`);
    }
  }
});

test("W1-T17479 criterion 2: a retiring deployment leaves the cash ladder: the code fallback and the mounts ladder agree", () => {
  const cash = cashRows();
  for (const tier of TIERS) {
    for (const effort of EFFORTS) {
      const fromMounts = cash[tier][effort];
      const fromFallback = fallbackRow(tier, effort);
      assert.ok(fromMounts && fromMounts.length > 0, `mounts cash.${tier}.${effort} must be a non-empty row`);
      assert.equal(fromFallback[0], fromMounts[0], `${tier}.${effort}: one leading deployment, with or without a mounts table`);
      // Every fallback candidate sits in the mounts row in the same order, so neither reader keeps a
      // deployment the other has dropped -- removing nano from only one of them fails here.
      let cursor = -1;
      for (const model of fromFallback) {
        const at = fromMounts.indexOf(model);
        assert.ok(at > cursor, `${tier}.${effort}: fallback ${model} must appear in the mounts row after its predecessor`);
        cursor = at;
      }
    }
  }
  for (const tier of ["economy", "balanced"] as const) {
    assert.equal(fallbackRow(tier, "medium")[0], LEAD, `${tier}: the shared lead is ${LEAD}`);
  }
});

test("W1-T17479 criterion 3: a retiring deployment leaves the cash ladder: the retired deployment keeps its price row", () => {
  // Retired from selection ...
  const cash = cashRows();
  for (const efforts of Object.values(cash)) {
    for (const row of Object.values(efforts)) assert.equal(row.includes(RETIRED), false);
  }
  // ... yet still priced, sized and shaped, so its past ledger rows reconcile and history still prices.
  const price = OPENWEIGHT_PRICES[RETIRED];
  assert.ok(price, `${RETIRED} keeps its OPENWEIGHT_PRICES row`);
  assert.equal(price.inputUsdPerMillion, 0.05);
  assert.equal(price.outputUsdPerMillion, 0.4);
  assert.ok(OPENWEIGHT_CONTEXT_WINDOWS[RETIRED], `${RETIRED} keeps its context-window row`);
  assert.ok(RETIRED in OPENWEIGHT_TEMPERATURE, `${RETIRED} keeps its temperature row`);
  assert.equal(OPENWEIGHT_TEMPERATURE[RETIRED], null, "nano still sends no temperature field");
  assert.equal(openWeightUsageUsd(RETIRED, 1_000_000, 1_000_000), 0.45);
  assert.ok(openWeightReservationUsd(RETIRED, 4_096) > 0);
});
