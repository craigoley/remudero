import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileCashInvoice, type CashInvoiceReconciliation } from "#src/lib/cash-invoice-reconcile.js";
import { OPENWEIGHT_PRICES, type OpenWeightPrice } from "#src/lib/worker-provider.js";

const day = "2026-12-26";
const account = "fleet-east";

const solAndTerra = ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-sol", "gpt-6.1-terra"];
const bare = (deployment: string): string => deployment.slice("gpt-".length);
// The fleet sends cash requests to priced deployments only, so only these have receipts and accounts in production.
const cashPriced = solAndTerra.filter((deployment) => deployment in OPENWEIGHT_PRICES);

type Row = [meterName: string, costUsd: number];

/** With no `prices`, the reconciler runs on its own default set, as the production caller does. */
function reconcile(deployments: readonly string[], rows: readonly Row[],
  prices?: Readonly<Record<string, OpenWeightPrice>>): CashInvoiceReconciliation {
  const exportCsv = ["Date,ResourceId,MeterName,CostInUsd", ...rows.map(([meter, cost]) =>
    `${day},/subscriptions/0/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/${account},"${meter}",${cost}`)].join("\n");
  const receipts = deployments.map((model) => ({ ts: `${day}T10:00:00.000Z`, step: "implement.done", provider: "cash", model,
    billing_mode: "api", tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheCreation: 0 } }));
  const accounts = Object.fromEntries(deployments.map((deployment) => [deployment, account]));
  return reconcileCashInvoice({ day, accounts, receipts, exportCsv, prices });
}

/** Where the day's rows landed: each deployment's claimed row count and billed dollars by meter. */
function placed(result: CashInvoiceReconciliation, deployment: string): { rows: number; billed: Record<string, number> } {
  const figures = [...result.controls, ...result.verdicts].find((f) => f.deployment === deployment);
  // A control that claimed no row is listed in neither array.
  if (!figures) return { rows: 0, billed: {} };
  return { rows: figures.exportRows,
    billed: Object.fromEntries(figures.meters.filter((m) => m.billedUsd > 0).map((m) => [m.meter, m.billedUsd])) };
}

test("each of the four GPT-6 sol and terra stems claims a billed row under either meter spelling", () => {
  for (const deployment of solAndTerra) {
    for (const spelling of [deployment, bare(deployment)]) {
      const result = reconcile(solAndTerra, [[`${spelling} LongCo Inp Std Gl 1M Tokens`, 3]]);
      for (const other of solAndTerra) {
        assert.deepEqual(placed(result, other), other === deployment ? { rows: 1, billed: { input: 3 } } : { rows: 0, billed: {} },
          `${spelling} row, read on ${other}`);
      }
      assert.equal(result.unattributedExportRows, 0, spelling);
    }
  }
});

test("no billed row under a GPT-6 sol or terra meter is left unattributed in the reconciled day", () => {
  const rows = solAndTerra.flatMap((deployment): Row[] => [deployment, bare(deployment)].flatMap((spelling): Row[] => [
    [`${spelling} LongCo Inp Std Gl 1M Tokens`, 1], [`${spelling} LongCo Cd Inp Std Gl 1M Tokens`, 2],
    [`${spelling} LongCo Cd Wr Std Gl 1M Tokens`, 4], [`${spelling} LongCo Outp Std Gl 1M Tokens`, 8],
  ]));
  const result = reconcile(cashPriced, rows);
  assert.equal(result.unattributedExportRows, 0);
  assert.equal(result.verdicts.some((v) => v.deployment === "gpt-6-sol"), false);
  for (const deployment of cashPriced) {
    assert.deepEqual(placed(result, deployment), { rows: 8, billed: { input: 10, "cached input": 4, output: 16 } }, deployment);
  }
});

test("the existing stems keep their rows", () => {
  const existing: Array<[deployment: string, stem: string]> = [
    ["gpt-6-luna", "gpt-6-luna"], ["gpt-6-luna", "6-luna"], ["DeepSeek-V4-Flash", "V4 Flash"],
    ["DeepSeek-V4.1-Flash", "V4.1 Flash"], ["Kimi-K2.6", "K2.6"], ["Kimi-K3.1-Pro", "Kimi 3.1"],
    // A deployment with no stem entry is matched on its own id.
    ["gpt-5-nano", "gpt-5-nano"],
  ];
  const deployments = [...new Set(existing.map(([deployment]) => deployment))];
  // Distinct costs, so a row that moved to another deployment or meter changes a sum.
  const rows = existing.flatMap(([, stem], at): Row[] => [[`${stem} Inp glbl Tokens`, 4 ** at], [`${stem} Outp glbl Tokens`, 2 * 4 ** at]]);
  // The day also carries the new stems' rows, so a new entry that took an existing row, or lost its own, shows here.
  const added = cashPriced.map((deployment): Row => [`${bare(deployment)} LongCo Inp Std Gl 1M Tokens`, 1]);
  // DeepSeek-V4.1-Flash has a stem but left the price table (W1-T15593), so this test supplies a row for it.
  const result = reconcile([...deployments, ...cashPriced], [...rows, ...added],
    { ...OPENWEIGHT_PRICES, "DeepSeek-V4.1-Flash": OPENWEIGHT_PRICES["DeepSeek-V4-Flash"]! });
  for (const deployment of deployments) {
    const own = existing.flatMap(([name], at) => name === deployment ? [4 ** at] : []);
    const input = own.reduce((sum, cost) => sum + cost, 0);
    assert.deepEqual(placed(result, deployment), { rows: 2 * own.length, billed: { input, output: 2 * input } }, deployment);
  }
  assert.equal(result.unattributedExportRows, 0);
});
