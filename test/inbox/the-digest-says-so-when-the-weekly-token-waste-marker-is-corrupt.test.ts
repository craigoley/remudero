import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runDigestCadenceReport } from "#src/lib/digest.js";

function setup(t: TestContext, markerBody: string): { ledgerPath: string; markerPath: string; run: () => string } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-waste-marker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const markerPath = join(dir, "last-token-waste-report.json");
  writeFileSync(ledgerPath, "");
  writeFileSync(markerPath, markerBody);
  const run = () =>
    runDigestCadenceReport({
      ledgerPath,
      sinceIso: new Date().toISOString(),
      deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" },
    }).text;
  return { ledgerPath, markerPath, run };
}

test("W1-T16574 criterion 1: a corrupt weekly token-waste marker is named in the digest, not silently omitted", (t) => {
  const { run } = setup(t, "{not json");
  const text = run();
  assert.match(text, /token waste: WITHHELD — weekly marker last-token-waste-report\.json is corrupt/);
  assert.match(text, /not zero waste/);
});

test("W1-T16574 criterion 2: a readable marker inside its interval omits the token-waste section with no notice", (t) => {
  const { run } = setup(t, JSON.stringify({ fires: [new Date().toISOString()] }));
  const text = run();
  assert.doesNotMatch(text, /token waste/);
});

test("W1-T16574 criterion 3: a corrupt weekly token-waste marker is left byte-identical by the digest", (t) => {
  const { markerPath, run } = setup(t, "{not json");
  run();
  run();
  assert.equal(readFileSync(markerPath, "utf8"), "{not json");
});
