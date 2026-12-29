import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readStandingRetroDebt } from "#src/lib/retro.js";

const debt = `**(j) THE STANDING DEBT LINE — EACH ENTRY WITH ITS AGE IN CYCLES (R51-5's arm).**
**(1)** repair the mapping reader — **AGE: 3 cycles**.
**(2)** struck by R69 (retired).
**(3)** repair the credit reader (P70) — **AGE: 2 cycles**.
**Two entries are open, with a combined dwell of 5 cycles** (**P71**).
`;

test("the parser reads the shipped standing corpus and refuses duplicated headers", () => {
  const actual = readStandingRetroDebt(readFileSync(new URL("../MASTER-PLAN.md", import.meta.url), "utf8"));
  assert.ok(actual.openCount > 0);
  assert.equal(actual.openCount, actual.entries.length);
  assert.equal(actual.dwellCycles, actual.entries.reduce((sum, entry) => sum + entry.ageCycles, 0));
  assert.throws(() => readStandingRetroDebt(debt + debt), /ambiguous/);
  assert.throws(() => readStandingRetroDebt(debt.replace("**(1)**", "")), /identity/);
  assert.throws(() => readStandingRetroDebt(debt.replace("**(1)**", "(1)").replace("**(2)**", "(2)").replace("**(3)**", "(3)")), /corpus missing/);
});
