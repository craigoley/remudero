import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnoseUnrunnableProofs, GREP_PROOF_RE } from "#src/lib/body-repair.js";
import { parseWhitelistedProof } from "#src/lib/review.js";

const countedProofs = [
  { proof: "grep: needle in evidence.txt >= 3", pattern: "needle", path: "evidence.txt", minimum: "3" },
  { proof: "grep: needle in a haystack in src/evidence.ts >= 2", pattern: "needle in a haystack", path: "src/evidence.ts", minimum: "2" },
  { proof: "  grep: needle in evidence.txt\t>=12  ", pattern: "needle", path: "evidence.txt", minimum: "12" },
];

function assertCountedGrammar(grammar: RegExp): void {
  for (const { proof, pattern, path, minimum } of countedProofs) {
    const match = grammar.exec(proof);
    assert.ok(match, proof);
    assert.deepEqual(match.slice(1), [pattern, path, minimum], proof);
    const parsed = parseWhitelistedProof(proof);
    assert.ok(parsed, proof);
    assert.equal(parsed.kind, "grep");
    assert.deepEqual(parsed.args, ["-arn", "--", match[1], match[2]]);
    assert.equal(parsed.minMatches, Number(match[3]));
  }
}

test("W1-T19020 criterion 1: a counted grep proof yields its pattern, path and minimum count", () => {
  assertCountedGrammar(GREP_PROOF_RE);
});

test("W1-T19020 criterion 2: a counted proof the runner settles produces no body defect", () => {
  for (const { proof } of countedProofs) {
    for (const hits of [0, 2, 12]) {
      const calls: string[] = [];
      const defects = diagnoseUnrunnableProofs([{ claim: "counted evidence", proof }], {
        execProof: (actual) => {
          calls.push(actual);
          return { hits };
        },
      });
      assert.deepEqual(calls, [proof.trim()]);
      assert.deepEqual(defects, []);
    }
  }
});

test("W1-T19020 criterion 3: a non-numeric minimum suffix is flagged, never read as a count", () => {
  const proof = "grep: needle in evidence.txt >= two";
  assert.equal(GREP_PROOF_RE.exec(proof), null);
  assert.equal(parseWhitelistedProof(proof), null);
  const calls: string[] = [];
  const defects = diagnoseUnrunnableProofs([{ claim: "counted evidence", proof }], {
    execProof: (actual) => {
      calls.push(actual);
      return { hits: 12 };
    },
  });
  assert.deepEqual(calls, []);
  assert.equal(defects.length, 1);
  assert.equal(defects[0].kind, "exec-error");
  assert.equal(defects[0].criterion, 1);
  assert.equal(defects[0].repair, undefined);
});

test("W1-T19020 criterion 4: the pin test fails when the >= N minimum is no longer captured from a counted proof", () => {
  assertCountedGrammar(GREP_PROOF_RE);
  for (const source of [
    GREP_PROOF_RE.source.replace(String.raw`(\d+)`, String.raw`(?:\d+)`),
    GREP_PROOF_RE.source.replace(String.raw`(?:\s+>=\s*(\d+))?`, ""),
  ]) {
    assert.notEqual(source, GREP_PROOF_RE.source);
    assert.throws(() => assertCountedGrammar(new RegExp(source, GREP_PROOF_RE.flags)), {
      code: "ERR_ASSERTION",
    });
  }
});
