import assert from "node:assert/strict";
import { test } from "node:test";
import { GREP_PROOF_RE, unwrapGrepPattern } from "#src/lib/body-repair.js";

test("W1-T15679 criterion 1: GREP_PROOF_RE captures the minimum match count as a third group", () => {
  const m = GREP_PROOF_RE.exec("grep: foo in src/a.ts >= 3");
  assert.ok(m);
  assert.equal(m[1], "foo");
  assert.equal(m[2], "src/a.ts");
  assert.equal(m[3], "3");
});

test("W1-T15679 criterion 2: a repaired counted grep proof keeps its minimum match count", () => {
  const r = unwrapGrepPattern("grep: `foo` in src/a.ts >= 2");
  assert.ok(r);
  assert.equal(r.bare, "grep: foo in src/a.ts >= 2");
});

test("W1-T15679 criterion 3: a clause-free grep proof repairs exactly as before the clause", () => {
  const m = GREP_PROOF_RE.exec("grep: foo in src/a.ts");
  assert.ok(m);
  assert.equal(m[2], "src/a.ts");
  assert.equal(m[3], undefined);
  const r = unwrapGrepPattern('grep: "foo" in src/a.ts');
  assert.ok(r);
  assert.equal(r.bare, "grep: foo in src/a.ts");
  assert.equal(unwrapGrepPattern("grep: foo in src/a.ts"), undefined);
});
