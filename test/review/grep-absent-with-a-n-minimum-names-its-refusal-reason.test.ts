import assert from "node:assert/strict";
import { test } from "node:test";
import { explainGrepProofRefusal, parseWhitelistedProof } from "#src/lib/review.js";

const countedAbsenceProofs = [
  "grep-absent: removedSymbol in src/lib/review.ts >= 2",
  "`GREP-ABSENT: removedSymbol in src/lib/review.ts >=0`",
];

test("W1-T19142 criterion 1: grep-absent with a >= N minimum names its refusal reason", () => {
  for (const proof of countedAbsenceProofs) {
    const reason = explainGrepProofRefusal(proof);
    assert.ok(reason, proof);
    assert.match(reason, /`grep-absent:` proof passes only on zero matches/);
    assert.match(reason, /`>= N` minimum is a presence claim/);
    assert.match(reason, /Drop the clause or write `grep:`/);
  }
});

test("W1-T19142 criterion 2: a grep-absent proof with a minimum still parses to null", () => {
  for (const proof of countedAbsenceProofs) {
    assert.equal(parseWhitelistedProof(proof), null, proof);
  }
});

test("W1-T19142 criterion 3: a grep proof's refusal reason is unchanged by the absent branch", () => {
  assert.equal(explainGrepProofRefusal("grep: needle in evidence.txt >= 2"), undefined);
  assert.equal(
    explainGrepProofRefusal("grep: needle in evidence.txt >= 0"),
    "the minimum match count must be a positive integer",
  );
  assert.equal(
    explainGrepProofRefusal("grep: needle >= 2"),
    "no `in <path>` clause — a `grep:` proof needs an explicit file target (W1-T219)",
  );
});
