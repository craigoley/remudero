import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { COST_EXPORTS_DIR, newestCostExport, newestCostExportAsync, reconcileCashInvoice } from "#src/lib/cash-invoice-reconcile.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const resource = "/subscriptions/0000/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/fleet-east";
const exportOf = (days: readonly string[]): string => ["Date,ResourceId,MeterName,CostInUsd",
  ...days.map((day) => `${day},${resource},V4 Flash Inp glbl Tokens,1`)].join("\n");

/** The day each reader picks from an export with these days, read on `today`. */
async function picked(t: TestContext, days: readonly string[], today: string): Promise<Array<string | undefined>> {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}export-day-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  mkdirSync(join(stateDir, COST_EXPORTS_DIR));
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  writeFileSync(join(stateDir, COST_EXPORTS_DIR, "export.csv"), exportOf(days));
  const dayOf = (found: object | undefined) => found === undefined ? undefined : (found as { day?: string }).day;
  return [dayOf(await newestCostExport(stateDir, today, () => exportOf(days))), dayOf(await newestCostExportAsync(stateDir, today))];
}

test("W1-T20065 the day a cost export was written is not judged after midnight", async (t) => {
  // Azure wrote this file at 16:00 on 30 December, so it holds only part of that day.
  const days = ["12/30/2026", "12/28/2026", "12/29/2026"];
  assert.deepEqual(await picked(t, days, "2026-12-31"), ["2026-12-29", "2026-12-29"], "read after midnight");
  assert.deepEqual(await picked(t, days, "2026-12-30"), ["2026-12-29", "2026-12-29"], "read on the day it was written");
});

test("W1-T20065 a file that holds only the day it was written has no day to judge", async (t) => {
  // The first export of a month.
  assert.deepEqual(await picked(t, ["01/01/2027", "01/01/2027"], "2027-01-02"), [undefined, undefined]);
});

test("W1-T20065 the GPT-5 Nano meter names read from Azure bill their own meters", () => {
  const day = "2026-12-29";
  for (const [name, meter] of [["GPT 5 Nano Inpt Glbl 1M Tokens", "input"], ["GPT 5 Nano cchd Inpt Glbl 1M Tokens", "cached input"],
    ["GPT 5 Nano outpt Glbl 1M Tokens", "output"]] as const) {
    const result = reconcileCashInvoice({ day, exportCsv: `Date,ResourceId,MeterName,CostInUsd\n${day},${resource},${name},7`,
      receipts: [{ ts: `${day}T10:00:00.000Z`, step: "implement.done", provider: "cash", model: "gpt-5-nano", billing_mode: "api",
        tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheCreation: 0 } }] });
    const nano = result.controls.find((figures) => figures.deployment === "gpt-5-nano");
    assert.deepEqual(nano?.meters.filter((figure) => figure.billedUsd > 0).map((figure) => [figure.meter, figure.billedUsd]), [[meter, 7]], name);
    assert.equal(result.unattributedExportRows, 0, name);
  }
});
