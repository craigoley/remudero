import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { fixedClock } from "#src/lib/clock.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { reconcileCashInvoice, recordCashInvoiceVerdicts, type CashInvoiceReconciliation } from "#src/lib/cash-invoice-reconcile.js";
import { OPENWEIGHT_ALLOWANCE_FILENAME, OPENWEIGHT_PRICES, openWeightCommittedUsd, reserveOpenWeightBudget,
  sendCashRequest, settleOpenWeightBudget, type OpenWeightAllowanceState } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const deployment = "DeepSeek-V4-Flash";
const source = { path: "actual-cost.csv", digest: "invoice-fixture" };

function invoice(day: string, ratio: number, unavailable = false): CashInvoiceReconciliation {
  const control = "gpt-6-luna";
  const receipt = (model: string) => ({ ts: `${day}T10:00:00.000Z`, step: "implement.done", provider: "cash", model,
    billing_mode: "api", tokens: { input: 1_000, output: 500, cacheRead: 0, cacheCreation: 0 } });
  const rows: string[] = ["Date,ResourceId,MeterName,CostInUsd"];
  for (const [model, stem, multiplier] of [[control, "6-luna", 2], [deployment, "V4 Flash", ratio]] as const) {
    if (unavailable && model === deployment) continue;
    const price = OPENWEIGHT_PRICES[model]!;
    rows.push(`${day},fleet,${stem} Inp Tokens,${1_000 * price.inputUsdPerMillion / 1_000_000 * multiplier}`,
      `${day},fleet,${stem} Outp Tokens,${500 * price.outputUsdPerMillion / 1_000_000 * multiplier}`);
  }
  return reconcileCashInvoice({ day, receipts: [receipt(control), receipt(deployment)], exportCsv: rows.join("\n") });
}

async function heldRequest(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "cash-invoice-true-up");
  const clock = fixedClock(Date.now());
  const day = clock.iso().slice(0, 10);
  const config = { root: dir, dailyCapUsd: 25,
    workerProviders: { cashEndpoint: "https://cash.example.test/" } } as Config;
  const outcome = await sendCashRequest(config, { deployment, path: "chat/completions", body: '{"messages":[]}',
    source: "fixture", outputTokenCeiling: 1_000, env: { RMD_OPENWEIGHT_API_KEY: "fixture-only" }, clock,
    fetchImpl: async () => { throw new Error("connection lost after sending"); } });
  assert.equal(outcome.ok, false);
  const stateDir = join(dir, "state");
  const read = () => JSON.parse(readFileSync(join(stateDir, OPENWEIGHT_ALLOWANCE_FILENAME), "utf8")) as OpenWeightAllowanceState;
  const before = read();
  const [requestId, reservation] = Object.entries(before.reservations)[0]!;
  assert.equal(Object.keys(before.reservations).length, 1);
  assert.ok(reservation.reservedUsd > 0);
  assert.equal(reservation.settledUsd, null);
  assert.equal(outcome.heldUsd, reservation.reservedUsd);
  return { config, stateDir, day, clock, read, before, requestId, reservation };
}

test("W1-T14519 criterion 1: a covered failed request settles at the invoice ratio and releases its excess hold", async t => {
  for (const ratio of [0, 0.25, 1.5]) await t.test(`billed-to-metered ratio ${ratio}`, async child => {
    const fixture = await heldRequest(child);
    const { config, day, clock, stateDir, read, reservation, requestId } = fixture;
    reserveOpenWeightBudget(config, { requestId: "already-settled", deployment, requestBodyBytes: 10, atIso: clock.iso(),
      identity: { requestId: "already-settled", attemptId: "previous", provider: "cash", deployment, endpoint: "https://cash.example.test/" } });
    const existing = read().reservations["already-settled"]!;
    settleOpenWeightBudget(config, { requestId: "already-settled", identity: existing.identity, actualUsd: 0.001, atIso: clock.iso() });
    reserveOpenWeightBudget(config, { requestId: "other-deployment", deployment: "Kimi-K2.6", requestBodyBytes: 10, atIso: clock.iso() });
    const before = read();
    const result = invoice(day, ratio);
    assert.equal(result.verdicts.find(v => v.deployment === deployment)!.verdict, "reconciled");
    recordCashInvoiceVerdicts(stateDir, result, source, "INVOICE");
    const after = read();
    const settledUsd = reservation.reservedUsd * Math.min(1, ratio);
    assert.ok(Math.abs(after.reservations[requestId]!.settledUsd! - settledUsd) < 1e-12);
    assert.equal(after.reservations[requestId]!.reservedUsd, reservation.reservedUsd);
    assert.equal(after.reservations[requestId]!.heldUsd, 0);
    assert.equal(after.reservations[requestId]!.billedUsd, after.reservations[requestId]!.settledUsd);
    assert.equal(after.reservations[requestId]!.usageEstimateUsd, null);
    assert.deepEqual(after.reservations[requestId]!.identity, reservation.identity);
    assert.deepEqual(after.reservations["already-settled"], before.reservations["already-settled"]);
    assert.deepEqual(after.reservations["other-deployment"], before.reservations["other-deployment"]);
    assert.ok(Math.abs(openWeightCommittedUsd(after) - (openWeightCommittedUsd(before) - reservation.reservedUsd + settledUsd)) < 1e-12);
    recordCashInvoiceVerdicts(stateDir, invoice(day, 0.75), source, "INVOICE-AGAIN");
    assert.deepEqual(read(), after, "an invoice-settled request cannot settle twice");
  });
});

test("W1-T14519 criterion 2: missing, unreconcilable, diverged and other-day verdicts retain the full reservation", async t => {
  const fixture = await heldRequest(t);
  const { stateDir, day, read, before, requestId } = fixture;
  const missing = { ...invoice(day, 0.5), verdicts: [] };
  const unreconcilable = invoice(day, 0.5, true);
  assert.equal(unreconcilable.verdicts.find(v => v.deployment === deployment)!.verdict, "unreconcilable");
  const diverged = invoice(day, 3);
  assert.equal(diverged.verdicts.find(v => v.deployment === deployment)!.verdict, "diverged");
  const yesterday = fixedClock(fixture.clock.now() - 86_400_000).iso().slice(0, 10);
  const otherDay = invoice(yesterday, 0.5);
  for (const result of [missing, unreconcilable, diverged, otherDay]) {
    recordCashInvoiceVerdicts(stateDir, result, source, "NOT-COVERED");
    assert.deepEqual(read(), before);
    assert.equal(openWeightCommittedUsd(read()), fixture.reservation.reservedUsd);
  }
  assert.equal(readLedgerUnionRecordsSync(stateDir).rows.filter(row => row.step === "cash.reservation.trued_up").length, 0);
  recordCashInvoiceVerdicts(stateDir, invoice(day, 0.5), source, "COVERED");
  assert.equal(read().reservations[requestId]!.settledUsd, fixture.reservation.reservedUsd * 0.5,
    "the positive control settles the same reservation when its day becomes covered");
});

test("W1-T14519 criterion 3: each true-up audits the exact request, dollars and recorded verdict once", async t => {
  const fixture = await heldRequest(t);
  const { stateDir, day, read } = fixture;
  const decision = await sendCashRequest(fixture.config, { deployment, path: "chat/completions", body: '{"messages":[]}',
    source: "decision-model", outputTokenCeiling: 1_000, env: { RMD_OPENWEIGHT_API_KEY: "fixture-only" }, clock: fixture.clock,
    fetchImpl: async () => { throw new Error("decision connection lost"); } });
  assert.equal(decision.ok, false);
  const before = read();
  assert.equal(Object.keys(before.reservations).length, 2);
  const result = invoice(day, 0.5);
  recordCashInvoiceVerdicts(stateDir, result, source, "AUDIT");
  recordCashInvoiceVerdicts(stateDir, result, source, "AUDIT-REPEAT");
  const rows = readLedgerUnionRecordsSync(stateDir).rows;
  const changes = rows.filter(row => row.step === "cash.reservation.trued_up");
  assert.equal(changes.length, 2);
  for (const [requestId, reservation] of Object.entries(before.reservations)) {
    const matching = changes.filter(row => row.request_id === requestId);
    assert.equal(matching.length, 1);
    const row = matching[0]!;
    assert.equal(row.deployment, deployment);
    assert.equal(row.day, day);
    assert.equal(row.reserved_usd, reservation.reservedUsd);
    assert.equal(row.settled_usd, read().reservations[requestId]!.settledUsd);
    assert.equal(row.settled_usd, reservation.reservedUsd * 0.5);
    assert.equal(row.run_id, "AUDIT");
    assert.equal(row.export_file, source.path);
    assert.equal(row.export_digest, source.digest);
    const verdictIndex = rows.findIndex(r => r.step === "cash.invoice.reconciled" && r.deployment === deployment);
    assert.ok(verdictIndex >= 0 && verdictIndex < rows.indexOf(row), "the verdict is recorded before its true-up");
    assert.deepEqual(row.verdict, rows[verdictIndex]!.verdict);
  }
  assert.equal(read().decisionDailyUsd?.[day], decision.reservedUsd * 0.5);
});

test("invoice recording without an allowance does not create one", t => {
  const { dir } = ownedFixtureDir(t, "cash-invoice-no-allowance");
  const day = fixedClock(Date.now()).iso().slice(0, 10);
  recordCashInvoiceVerdicts(dir, invoice(day, 0.5), source, "NO-ALLOWANCE");
  assert.equal(existsSync(join(dir, OPENWEIGHT_ALLOWANCE_FILENAME)), false);
});
