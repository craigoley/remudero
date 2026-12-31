import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runDigestCadenceReport } from "#src/lib/digest.js";

type Row = Record<string, unknown>;

function fixture(t: TestContext, rows: Row[]): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-gardener-digest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length === 0 ? "" : "\n"));
  return ledgerPath;
}

function digest(ledgerPath: string): string {
  return runDigestCadenceReport({
    ledgerPath,
    sinceIso: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST", taskId: "DIGEST" },
  }).text;
}

test("W1-T19766 criterion 4: the weekly digest section says which gardener fixes helped", (t) => {
  const ts = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const text = digest(fixture(t, [
    { ts, step: "gardener_overseer.effect_verdict", gardener: "scout", verdict: "credit", task_id: "S1" },
    { ts, step: "gardener_overseer.effect_verdict", gardener: "fix-lane", verdict: "debit", task_id: "F1" },
    { ts, step: "gardener_overseer.effect_verdict", gardener: "fix-lane", verdict: "credit", task_id: "F2" },
    { ts, step: "gardener_overseer.effect_verdict", gardener: "scout", verdict: "debit", task_id: "S2" },
    { ts, step: "gardener_overseer.effect_verdict", gardener: "scout", verdict: "credit", task_id: "S3" },
  ]));
  assert.ok(text.split("\n").includes("gardener fixes measured this week: fix-lane 1 helped, 1 did not; scout 2 helped, 1 did not"), text);

  const noMeasuredFix = digest(fixture(t, [{ ts, step: "run.start", run_id: "R1", task_class: "src" }]));
  assert.ok(noMeasuredFix.split("\n").includes("gardener fixes measured this week: none"), noMeasuredFix);

  const emptyWeek = digest(fixture(t, []));
  assert.doesNotMatch(emptyWeek, /gardener fixes measured this week:/);
});
