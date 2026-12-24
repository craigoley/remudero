import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error -- plain .mjs script without declarations
import { classifyCoverage, steersCoverage } from "#scripts/diff-class.mjs";

test("W1-T17907: check:coverage-ledger is prevented, not retried", () => {
  assert.equal(steersCoverage("src/lib/notes.md"), false);
  const got = classifyCoverage(["src/lib/notes.md", "scripts/other.mjs"]);
  assert.equal(got.class, "NO_SRC");
});

test("W1-T17907: a failure the remedy does not heal still gets its fix round", () => {
  assert.equal(steersCoverage("src/lib/ledger.ts"), true);
  assert.equal(classifyCoverage(["src/lib/ledger.ts", "src/lib/notes.md"]).class, "SOURCE");
  assert.equal(classifyCoverage([]).class, "SOURCE");
});
