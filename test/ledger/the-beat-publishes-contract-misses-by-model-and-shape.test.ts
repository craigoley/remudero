/**
 * 2026-12-13: scripts/fleet-heartbeat.sh publishes draft_quality_contract_misses, the newest 100 drafted proposals'
 * fragment-contract misses by model and shape, so an escalation spike names its model without a host ledger read.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { runBeat } from "#test/helpers/fleet-heartbeat-harness.js";

const ACCOUNT = (ts: string, account: Record<string, unknown>): string => JSON.stringify({ ts, run_id: "DAEMON-1",
  step: "inbox.draft_account", proposal_id: `p-${ts}`, draft_input_key: "k", outcome: "clean", attempts: 1, relints: 0,
  autofixed: 0, escalated: false, first_try_clean: true, cost_usd: 0, relint_checks: {}, unresolved_checks: [], ...account });

function field(published: string, key: string): string | undefined {
  for (const line of published.split("\n")) if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  return undefined;
}

test("the beat publishes which model missed the fragment contract and how, once rows carry the count", () => {
  const before = runBeat({ ledger: [ACCOUNT("2026-12-13T00:00:00.000Z", { escalated: true })] }).published;
  assert.equal(field(before, "draft_quality_contract_misses"), undefined, "rows written before misses were counted publish nothing, never none");

  const published = runBeat({ ledger: [
    ACCOUNT("2026-12-13T00:00:00.000Z", { escalated: true }),
    ACCOUNT("2026-12-13T01:00:00.000Z", { escalated: true, contract_misses: { "gpt-oss-120b:prose": 1, "claude-haiku-5-5:no-stamp": 1 } }),
    ACCOUNT("2026-12-13T02:00:00.000Z", { escalated: true, contract_misses: { "gpt-oss-120b:prose": 2 } }),
    ACCOUNT("2026-12-13T03:00:00.000Z", { contract_misses: {} }),
  ] }).published;
  assert.equal(field(published, "draft_quality_contract_misses"), "gpt-oss-120b:prose:3,claude-haiku-5-5:no-stamp:1",
    "model:shape:count, most first");

  const clean = runBeat({ ledger: [ACCOUNT("2026-12-13T03:00:00.000Z", { contract_misses: {} })] }).published;
  assert.equal(field(clean, "draft_quality_contract_misses"), "none");
});
