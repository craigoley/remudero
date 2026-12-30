// @not-a-rule-suite: the W1-T20053 proofs exercise the clock-signature scanner's counting rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  growthRows,
  scanClockSignaturesFromText,
  // @ts-ignore the executable .mjs module is exercised directly by the ratchet and has no declaration file.
} from "#scripts/clock-signature-ratchet.mjs";

test("W1-T20053 criterion 1: a bare Date.now reference that is not called scores one dateNow", () => {
  assert.equal(scanClockSignaturesFromText("const now = deps.now ?? Date.now;").dateNow, 1);
});

test("W1-T20053 criterion 2: a parenthesised Date.now default that is then called scores one dateNow", () => {
  assert.equal(scanClockSignaturesFromText("const nowMs = (deps.now ?? Date.now)();").dateNow, 1);
});

test("W1-T20053 criterion 3: a bare Date.now reference above its recorded dateNow row is refused as growth", () => {
  const key = "src/clock.ts";
  const old = scanClockSignaturesFromText("const observed = Date.now();");
  const row = scanClockSignaturesFromText("const observed = Date.now(); const now = deps.now ?? Date.now;");
  assert.deepEqual(growthRows({ [key]: row }, { [key]: old }), [{ key, row, old }]);
});

test("W1-T20053 criterion 5: a bare Date.now reference inside a comment scores zero", () => {
  assert.equal(scanClockSignaturesFromText("// Date.now\n/** Date.now */").dateNow, 0);
});

test("W1-T20053 criterion 6: a called Date.now() still scores one dateNow, not two", () => {
  assert.equal(scanClockSignaturesFromText("const observed = Date.now();").dateNow, 1);
});

test("W1-T20053 criterion 7: a comparison against an injected nowMs value scores zero", () => {
  assert.deepEqual(scanClockSignaturesFromText("Date.parse(snooze.until) > context.nowMs"), {
    legacy: 0, dateNow: 0, newDate: 0,
  });
});

test("W1-T20053 criterion 8: a legacy now-shape and a bare new Date( each still count one", () => {
  assert.deepEqual(scanClockSignaturesFromText("interface Deps { now: () => number }\nconst date = new Date(0);"), {
    legacy: 1, dateNow: 0, newDate: 1,
  });
});

test("W1-T20053 criterion 9: a called Date.now() count that grows above its recorded row is still refused", () => {
  const key = "src/clock.ts";
  const old = scanClockSignaturesFromText("const first = Date.now();");
  const row = scanClockSignaturesFromText("const first = Date.now(); const second = Date.now();");
  assert.deepEqual(growthRows({ [key]: row }, { [key]: old }), [{ key, row, old }]);
});
