/**
 * W1-T19435: THE COHORT INDEX PRICES A CODEX CALL FROM ITS OWN ROW.
 *
 * W1-T14571 read `notional_cost_usd` only on a row that says `provider: "codex"`. The `worker.attempt` row a call is priced
 * from names no provider, so every such Codex call read as unpriced and its cohort's subscription value stayed 0.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COHORT_COST_BASIS, runBenchmarkCohortPass, type BenchmarkCohortSnapshot } from "#src/lib/benchmark-cohort.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const now = "2026-11-20T12:00:00.000Z";
const line = (value: Record<string, unknown>) => JSON.stringify(value) + "\n";

/** One assignment and its attempt row, as the shared spawn wrapper writes it: the attempt names no provider. */
function call(id: string, provider: string, model: string, attempt: Record<string, unknown>, day = "2026-11-20"): string {
  const own = { task_id: `W1-T9${id}`, run_id: `run-${id}` };
  return line({ ...own, ts: `${day}T10:00:00.000Z`, step: "worker.assignment", worker_assignment: { id, selected: { provider, model } } })
    + line({ ...own, ts: `${day}T10:05:00.000Z`, step: "worker.attempt", selection_assignment_id: id, success: true,
      served_model: model, ...attempt });
}

const group = (snapshot: BenchmarkCohortSnapshot, model: string) => {
  const found = snapshot.cohorts.filter((cohort) => cohort.dimensions.model === model);
  assert.equal(found.length, 1, `one cohort for ${model}`);
  return found[0]!;
};

test("W1-T19435 criterion 1: a Codex attempt row that names no provider is priced at its notional_cost_usd", async (t) => {
  const dir = ownedFixtureDir(t, "codex-own-row-1").dir;
  writeFileSync(join(dir, "ledger.ndjson"),
    call("101", "codex", "gpt-6-sol", { billing_mode: "subscription", notional_cost_usd: 0.4 })
    + call("102", "codex", "gpt-6-luna", { billing_mode: "subscription" })
    + call("103", "claude", "claude-opus-5-5", { billing_mode: "subscription", total_cost_usd: 0.25 })
    + call("104", "cash", "DeepSeek-V4-Flash", { billing_mode: "api", total_cost_usd: 0.02, notional_cost_usd: 0.9 }));
  const { snapshot } = await runBenchmarkCohortPass(dir, { nowIso: now });
  assert.equal(group(snapshot, "gpt-6-sol").subscriptionNotionalUsd, 0.4);
  assert.equal(group(snapshot, "gpt-6-sol").apiCostUsd, 0, "a notional price is never billed money");
  assert.equal(group(snapshot, "claude-opus-5-5").subscriptionNotionalUsd, 0.25);
  assert.equal(group(snapshot, "DeepSeek-V4-Flash").apiCostUsd, 0.02, "an api call keeps its billed figure");
  assert.equal(group(snapshot, "gpt-6-luna").subscriptionNotionalUsd, 0);
  assert.equal(snapshot.coverage.cost.observed, 3);
  assert.equal(snapshot.coverage.cost.notRecorded, 1, "a Codex call with no price is still unpriced, never free");
});

test("W1-T19435 criterion 2: a cohort row stored under the old pricing is priced again without rescanning its ledger file", async (t) => {
  const dir = ownedFixtureDir(t, "codex-own-row-2").dir;
  writeFileSync(join(dir, "ledger.2026-11-19T11-00-00-000Z.ndjson"),
    call("201", "codex", "gpt-6-sol", { billing_mode: "subscription", notional_cost_usd: 1.5 }, "2026-11-19"));
  const live = join(dir, "ledger.ndjson");
  const claude = call("202", "claude", "claude-opus-5-5", { billing_mode: "subscription", total_cost_usd: 0.25 });
  writeFileSync(live, claude);
  await runBenchmarkCohortPass(dir, { nowIso: now });
  // Leave the index as the old pricing stored it: no basis named, and the Codex row at 0.
  const index = join(dir, "benchmark-cohort-index.json");
  const stored = JSON.parse(readFileSync(index, "utf8"));
  delete stored.lastGood.costBasis;
  group(stored.lastGood, "gpt-6-sol").subscriptionNotionalUsd = 0;
  writeFileSync(index, JSON.stringify(stored));
  writeFileSync(live, claude + call("203", "claude", "claude-opus-5-5", { billing_mode: "subscription", total_cost_usd: 0.5 }));
  const next = await runBenchmarkCohortPass(dir, { nowIso: now });
  assert.equal(next.scannedSources, 1, "only the live file, which grew, is read again");
  assert.equal(group(next.snapshot, "gpt-6-sol").subscriptionNotionalUsd, 1.5, "the untouched day is priced again");
  assert.equal(group(next.snapshot, "claude-opus-5-5").subscriptionNotionalUsd, 0.75);
  assert.equal(next.snapshot.costBasis, COHORT_COST_BASIS);
});
