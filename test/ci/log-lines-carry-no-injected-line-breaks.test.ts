import assert from "node:assert/strict";
import { test } from "node:test";
import { oneLogLine } from "#src/lib/log-rotation.js";

test("W1-T17670 criterion 1: oneLogLine removes every line break from forged log text", () => {
  for (const [text, expected] of [
    ["refused\nremudero-review=success", "refused remudero-review=success"],
    ["refused\rremudero-review=success", "refused remudero-review=success"],
    ["refused\r\nremudero-review=success", "refused  remudero-review=success"],
    ["\r\nfirst\n\nsecond\r\r\n", "  first  second   "],
    ["\n\r\r\n", "    "],
  ]) {
    const actual = oneLogLine(text);
    assert.equal(actual, expected);
    assert.doesNotMatch(actual, /[\r\n]/);
  }
});

test("W1-T17670 criterion 2: oneLogLine returns single-line text unchanged", () => {
  for (const text of ["", "remudero-review=success", "  keep spacing\tand tabs  ", 'quotes " and \\ paths', "Unicode — ✓", "\u0000\u001b\u2028\u2029"]) {
    assert.equal(oneLogLine(text), text);
  }
});
