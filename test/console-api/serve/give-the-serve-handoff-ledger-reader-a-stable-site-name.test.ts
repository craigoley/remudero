// @source-text-subject: the handoff union call's enclosing name and its cold-reader registry declaration.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { findLedgerColdReaderSites, LEDGER_COLD_READER_REGISTRY } from "#src/lib/ledger-cold-readers.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const file = "src/lib/serve-policy-convergence.ts";
const site = "readServeHandoffLedgerUnion";

test("W1-T20673 criterion 1: the serve handoff reader and registry use the stable site", () => {
  const readers = findLedgerColdReaderSites(REPO_ROOT).filter((row) => row.file === file && row.site === site);
  assert.equal(readers.length, 1, "the union read belongs to the named private reader");
  const registered = LEDGER_COLD_READER_REGISTRY.filter((row) => row.file === file && row.site === site);
  assert.equal(registered.length, 1, "the reader has exactly one matching registry row");
  assert.match(readFileSync(join(REPO_ROOT, file), "utf8"), /const union = readServeHandoffLedgerUnion\(stateDir\);/,
    "the production handoffRows path calls the named reader with its ledger directory");
});

test("W1-T20673 criterion 3: the serve handoff registry row remains full-history", () => {
  const registered = LEDGER_COLD_READER_REGISTRY.find((row) => row.file === file && row.site === site);
  assert.ok(registered, "the stable handoff site is registered");
  assert.equal(registered.cold, "full-history");
});
