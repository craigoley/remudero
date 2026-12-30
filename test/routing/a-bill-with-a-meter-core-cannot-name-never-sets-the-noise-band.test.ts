import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileCashInvoice } from "#src/lib/cash-invoice-reconcile.js";

const day = "2026-12-29";
type Row = [meterName: string, costUsd: number];

const reconcile = (deployments: readonly string[], rows: readonly Row[]) => reconcileCashInvoice({
  day,
  exportCsv: ["Date,ResourceId,MeterName,CostInUsd", ...rows.map(([meter, cost]) =>
    `${day},/subscriptions/0/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/fleet-east,"${meter}",${cost}`)].join("\n"),
  receipts: deployments.map((model) => ({ ts: `${day}T10:00:00.000Z`, step: "implement.done", provider: "cash", model, billing_mode: "api",
    tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheCreation: 0 } })),
});

// Copied from Azure Cost Management on 2026-12-30. The mixed "Opt" and "opt" is Azure's.
const recorded: Record<string, string[]> = {
  "gpt-6.1-sol": ["6.1-sol ShortCo Inp Std Gl 1M Tokens", "6.1-sol ShortCo Cd Wr Std Gl 1M Tokens",
    "6.1-sol ShortCo Cd Inp Std Gl 1M Tokens", "6.1-sol ShortCo Opt Std Gl 1M Tokens"],
  "gpt-6.2-sol": ["6.2-sol ShCo Inp Std Gl 1M Tokens", "6.2-sol ShCo Cd Wr Std Gl 1M Tokens",
    "6.2-sol ShCo Cd Inp Std Gl 1M Tokens", "6.2-sol ShCo Opt Std Gl 1M Tokens"],
  "gpt-6.1-terra": ["61 terra ShortCo Inp Std Gl 1M Tokens", "61 terra ShortCo Cd Wr Std Gl 1M Tokens",
    "61 terra ShortCo Cd Inp Std Gl 1M Tokens", "61 terra ShortCo Opt std Gl 1M Tokens"],
};

test("W1-T20057 every recorded sol and terra meter bills its own deployment, on its own meter", () => {
  const names = Object.entries(recorded);
  // Powers of two: a row on another deployment or meter changes a sum.
  const result = reconcile(Object.keys(recorded), names.flatMap(([, meters], d) => meters.map((name, m): Row => [name, 2 ** (4 * d + m)])));
  for (const [d, [deployment]] of names.entries()) {
    const figures = [...result.controls, ...result.verdicts].find((f) => f.deployment === deployment)!;
    const billed = Object.fromEntries(figures.meters.map((m) => [m.meter, m.billedUsd]));
    assert.deepEqual(billed, { input: 3 * 16 ** d, "cached input": 4 * 16 ** d, output: 8 * 16 ** d }, deployment);
    assert.equal(figures.unclassifiedUsd, 0, deployment);
  }
  assert.equal(result.unattributedExportRows, 0);
});

// Luna is billed at its list price; DeepSeek is billed well above its own, which the check exists to catch.
const flashOff: Row[] = [["V4 Flash Inp glbl Tokens", 0.3], ["V4 Flash Outp glbl Tokens", 0.8]];
const luna = (output: string): Row[] => [["6-luna LongCo Inp Std Gl 1M Tokens", 0.2], [output, 0.75]];
const flashVerdict = (rows: readonly Row[]) => {
  const result = reconcile(["gpt-6-luna", "DeepSeek-V4-Flash"], rows);
  return { band: result.band, verdict: result.verdicts.find((v) => v.deployment === "DeepSeek-V4-Flash")! };
};

test("W1-T20057 a control with a meter nobody can name sets no band, so an overbilled deployment never reads reconciled", () => {
  const { band, verdict } = flashVerdict([...luna("6-luna LongCo Zzz Std Gl 1M Tokens"), ...flashOff]);
  assert.equal(band, null);
  assert.ok(verdict.verdict === "unreconcilable" && verdict.reason === "no control", JSON.stringify(verdict));
});

test("W1-T20057 a control billed under Azure's own output spelling still sets the band", () => {
  const { band, verdict } = flashVerdict([...luna("6-luna LongCo Opt Std Gl 1M Tokens"), ...flashOff]);
  assert.equal(band, 0);
  assert.equal(verdict.verdict, "diverged");
});
