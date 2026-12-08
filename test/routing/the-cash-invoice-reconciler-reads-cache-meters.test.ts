import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileCashInvoice, type CashInvoiceDeploymentFigures } from "#src/lib/cash-invoice-reconcile.js";

const day = "2026-12-05";
const account = "fleet-east";
const accounts = { "gpt-6-luna": account, "DeepSeek-V4-Flash": account };
const csv = (rows: Array<[meter: string, cost: number, account?: string]>): string => ["Date,ResourceId,MeterName,CostInUsd",
  ...rows.map(([meter, cost, name]) => `${day},/subscriptions/0/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/${name ?? account},"${meter}",${cost}`)].join("\n");
const receipt = (model: string) => ({ ts: `${day}T10:00:00.000Z`, step: "implement.done", provider: "cash", model, billing_mode: "api",
  tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheCreation: 0 } });
const receipts = [receipt("gpt-6-luna"), receipt("DeepSeek-V4-Flash")];
const billed = (figures: CashInvoiceDeploymentFigures) => Object.fromEntries(figures.meters.map((m) => [m.meter, m.billedUsd]));

const luna: Array<[string, number]> = [["6-luna LongCo Inp Std Gl 1M Tokens", 1], ["6-luna LongCo Cd Inp Std Gl 1M Tokens", 2],
  ["6-luna LongCo Cd Wr Std Gl 1M Tokens", 4], ["6-luna LongCo Outp Std Gl 1M Tokens", 8]];
const flash: Array<[string, number]> = [["V4 Flash Inp glbl Tokens", 0.19], ["V4 Flash Outp glbl Tokens", 0.51]];

test("W1-T14517 criterion 1: a Cd Inp meter bills cached input and a Cd Wr meter bills input", () => {
  const result = reconcileCashInvoice({ day, accounts, receipts, exportCsv: csv(luna) });
  const control = result.controls.find((c) => c.deployment === "gpt-6-luna")!;
  assert.deepEqual(billed(control), { input: 1 + 4, "cached input": 2, output: 8 });
  assert.equal(control.exportRows, 4);
  assert.equal(control.unclassifiedUsd, 0);
  assert.equal(result.unattributedExportRows, 0);
});

test("W1-T14517 criterion 2: unclassified billed dollars are counted and the deployment is never reconciled", () => {
  const flashOf = (rows: Array<[string, number, string?]>) => {
    const result = reconcileCashInvoice({ day, accounts, receipts, exportCsv: csv([...luna, ...rows]) });
    return { result, verdict: result.verdicts.find((v) => v.deployment === "DeepSeek-V4-Flash")! };
  };
  // The positive control: the same bill without the unknown meter is inside the band.
  assert.equal(flashOf(flash).verdict.verdict, "reconciled");

  const { result, verdict } = flashOf([...flash, ["V4 Flash Provisioned Hours", 3], ["V4 Flash Provisioned Hours", 50, "another-account"],
    ["6-luna LongCo Hosting Unit", 5]]);
  assert.equal(verdict.unclassifiedUsd, 3, "only this account's unplaced dollars");
  assert.ok(verdict.verdict === "unreconcilable" && verdict.reason === "unclassified meter");
  assert.equal(verdict.exportRows, 2, "an unplaced row is not an export row of any meter");
  assert.equal(result.controls.find((c) => c.deployment === "gpt-6-luna")!.unclassifiedUsd, 5, "a control's figures count it too");
  assert.equal(result.unattributedExportRows, 3);

  // With nothing but an unplaced row, the reason names it and not "no export rows".
  const only = flashOf([["V4 Flash Provisioned Hours", 3]]).verdict;
  assert.ok(only.verdict === "unreconcilable" && only.reason === "unclassified meter");
});

test("W1-T14517 criterion 4: every meter name placed before is placed on the same meter", () => {
  const placed: Array<[meter: "input" | "cached input" | "output", name: string]> = [
    ["input", "V4 Flash Inp glbl Tokens"], ["input", "V4 Flash Input Tokens"], ["input", "V4 Flash In Tokens"],
    ["output", "V4 Flash Outp glbl Tokens"], ["output", "V4 Flash Output Tokens"], ["output", "V4 Flash Out Tokens"],
    ["cached input", "V4 Flash cached glbl Tokens"], ["cached input", "V4 Flash cache write Tokens"],
    ["cached input", "V4 Flash cchd Inp Tokens"],
  ];
  for (const [meter, name] of placed) {
    const result = reconcileCashInvoice({ day, accounts, receipts: [], exportCsv: csv([[name, 7]]) });
    const figures = result.verdicts.find((v) => v.deployment === "DeepSeek-V4-Flash")!;
    assert.deepEqual(billed(figures), { [meter]: 7 }, name);
    assert.equal(figures.unclassifiedUsd, 0, name);
  }
  // The deployment-id stem still claims its rows beside the "6-luna" one.
  const byId = reconcileCashInvoice({ day, accounts, receipts, exportCsv: csv([["gpt-6-luna Inp glbl Tokens", 7]]) });
  const control = byId.controls.find((c) => c.deployment === "gpt-6-luna")!;
  assert.equal(control.meters.find((m) => m.meter === "input")!.billedUsd, 7);
  assert.equal(control.unclassifiedUsd, 0);
});
