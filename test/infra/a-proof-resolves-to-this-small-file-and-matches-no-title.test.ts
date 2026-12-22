import assert from "node:assert/strict";
import { test } from "node:test";

// W1-T17894: the fixture test/check-proof-executor-parity.test.ts runs a proof against. The variable below puts its name in
// this file's source, so a name-filtered proof resolves here; no test title holds that name, so the proof must read no-match.
// Import nothing from src/: the proof loads this file under a time limit, on hosts where loading src/ alone has taken 168 s.
const symbolNoTitleHolds = 1;

test("a proof fixture file is loaded and runs", () => {
  assert.equal(symbolNoTitleHolds, 1);
});
