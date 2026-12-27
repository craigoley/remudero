// @source-text-subject: src/lib/ledger-compaction-rung.ts — the measured heap evidence in the overBound field doc.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("pin the overBound doc measured heap evidence", () => {
  const source = readFileSync(join(REPO_ROOT, "src/lib/ledger-compaction-rung.ts"), "utf8");
  const decision = /^export interface LedgerCompactionDecision\s*\{([\s\S]*?)^\}/m.exec(source)?.[1];
  assert.ok(decision, "expected the LedgerCompactionDecision interface");

  const doc = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s+overBound\s*:/.exec(decision)?.[1];
  assert.ok(doc, "expected a doc comment immediately before LedgerCompactionDecision.overBound");
  const text = doc.replace(/^\s*\*\s?/gm, "").replace(/\s+/g, " ").trim();

  const evidence = "MEASURED 2026-11-18..12-02 (W1-T15786): archive bytes on disk grew 927 MB to 1,438 MB while the " +
    "daemon's daily max heap stayed 3.4-4.25 GiB with zero heap aborts, because union reads stream one " +
    "buffer at a time (W1-T3335), so bytes on disk no longer predict the 2026-09-10 abort.";
  assert.ok(text.includes(evidence), "expected the measured heap evidence in the overBound doc comment");
});
