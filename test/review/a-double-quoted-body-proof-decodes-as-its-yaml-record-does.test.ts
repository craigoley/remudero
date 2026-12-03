import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import { markUnbackedBodyGuards, parseAcceptanceBlock } from "#src/lib/review.js";

test("W1-T14908 criterion 1: an escaped driftCeiling proof decodes like its YAML record", () => {
  const expected = 'grep: "driftCeiling": 11 in scripts/clock-sweep-baseline.json';
  const quotedProofs = [
    String.raw`"grep: \"driftCeiling\": 11 in scripts/clock-sweep-baseline.json"`,
    String.raw`"grep: \"driftCeiling\x22: 11 in scripts/clock-sweep-baseline.json"`,
  ];
  for (const proof of quotedProofs) {
    const record: { proof: string } = parse(`proof: ${proof}`);
    const [criterion] = parseAcceptanceBlock(`## Acceptance\n- claim: the drift ceiling holds\n  proof: ${proof}`);
    assert.equal(record.proof, expected);
    assert.equal(criterion?.proof, record.proof);
  }
});

test("W1-T14908 criterion 2: a copied YAML acceptance list preserves its criteria and backs its guard", () => {
  const list = String.raw`- claim: "the \"artifact\" in C:\\logs is retained"
  proof: "grep: ^artifact\\.\u006ason$ in artifacts/index.txt"
  kind: guard
- claim: "the lookup\x20returns a match"
  proof: "unit test: artifact lookup returns a match"
`;
  const record: AcceptanceCriterion[] = parse(list);
  const body = parseAcceptanceBlock(`## Acceptance\n${list}`);
  assert.deepEqual(body, record);
  assert.deepEqual(markUnbackedBodyGuards(record, body, false), { criteria: record, unbacked: [] });
});

test("W1-T14908 criterion 3: bare, single-quoted and escape-free double-quoted values keep their reading", () => {
  const bareClaim = String.raw`keep \"quotes\" and \\backslashes`;
  const bareProof = String.raw`grep: a\"b\\c\.d in f`;
  const singleClaim = "keep ''doubled'' apostrophes";
  const body = `## Acceptance
- claim: ${bareClaim}
  proof: ${bareProof}
- claim: '${singleClaim}'
  proof: '${bareProof}'
- claim: "the ceiling holds"
  proof: "unit test: ceiling stays at 11"
`;
  assert.deepEqual(parseAcceptanceBlock(body), [
    { claim: bareClaim, proof: bareProof },
    { claim: singleClaim, proof: bareProof },
    { claim: "the ceiling holds", proof: "unit test: ceiling stays at 11" },
  ]);
});

test("a hand-quoted proof keeps text that YAML would read as a trailing comment", () => {
  const proof = String.raw`"grep: a\\b" # "in f"`;
  const [criterion] = parseAcceptanceBlock(`## Acceptance\n- claim: keep the full proof\n  proof: ${proof}`);
  assert.equal(criterion?.proof, String.raw`grep: a\b" # "in f`);
});
