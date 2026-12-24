/**
 * W1-T18132 — THE STANDING-DEBT COUNT GOES PAST TWENTY. OBSERVED 2026-12-21..23: three of nine retros failed their own check
 * on "standing-debt count or format changed". The plan held twenty open entries, a retro adds one and writes "Twenty-one", and
 * the reader knew no number above twenty, so neither the retro nor the opportunity intake could read the plan again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readStandingRetroDebt } from "#src/lib/retro.js";

const corpus = (open: number, written: string, dwell = String(open)): string => [
  "**(j) THE STANDING DEBT LINE — EACH ENTRY WITH ITS AGE IN CYCLES (R51-5's arm).**",
  ...Array.from({ length: open }, (_, i) => `**(${i + 1})** repair reader ${i + 1} — **AGE: 1 cycle; new**.`),
  `**${written} ${open === 1 ? "entry is" : "entries are"} open, with a combined dwell of ${dwell} cycles** (**P71**).`,
].join("\n");

test("W1-T18132 criterion 1: a count above twenty is read, in words or digits", () => {
  for (const [open, written] of [[1, "One"], [19, "Nineteen"], [20, "Twenty"], [21, "Twenty-one"], [21, "twenty one"], [21, "21"], [30, "Thirty"],
    [42, "Forty-two"], [99, "Ninety-nine"], [120, "120"]] as const) {
    assert.equal(readStandingRetroDebt(corpus(open, written)).openCount, open, written);
  }
});

test("W1-T18132 criterion 2: a combined dwell above a thousand is read with or without its comma", () => {
  const old = (written: string) => corpus(2, "Two", written).replaceAll("AGE: 1 cycle;", "AGE: 502 cycles;");
  for (const written of ["1004", "1,004"]) assert.equal(readStandingRetroDebt(old(written)).dwellCycles, 1004);
});

test("W1-T18132 criterion 3: a count above twenty that does not match its entries is refused", () => {
  for (const written of ["Twenty-two", "Twenty-zero", "Twenty-eleven", "One-twenty"]) {
    assert.throws(() => readStandingRetroDebt(corpus(21, written)), /do not match declared count/, written);
  }
  assert.throws(() => readStandingRetroDebt(corpus(21, "Twenty-one", "22")), /do not match declared count/);
});

test("W1-T18132 guard: a wrong count, a wrong dwell and an unknown wording are still refused", () => {
  for (const written of ["Twenty", "Many", "22"]) assert.throws(() => readStandingRetroDebt(corpus(21, written)), /do not match declared count/, written);
  assert.throws(() => readStandingRetroDebt(corpus(20, "Twenty", "21")), /do not match declared count/);
  assert.throws(() => readStandingRetroDebt(corpus(21, "Twenty-one-ish more")), /count or format changed/);
});
