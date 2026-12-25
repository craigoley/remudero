/**
 * W1-T10373 — `String.prototype.replace` expands `$&`, `$'`, `` $` `` and `$$` in a string replacement, so the
 * proof-amendment writer must insert the new proof as written. Each case reads the shard back with the plan reader.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { replaceProofScalar } from "#src/lib/proof-amendment.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";

const CLAIM = "the anchor holds";
const DOLLARS = "grep: a$& b$' c$` d$$ e$1 act$ in src/f.ts";
const shard = (criterion: readonly string[]): string => [
  "- id: ZZ-T1", "  title: fixture", "  repo: remudero", "  type: implement", "  verify: auto", "  depends_on: []",
  "  acceptance:", ...criterion, "",
].join("\n");
const criterion = (proof: string): string => shard([`    - claim: "${CLAIM}"`, `      proof: ${proof}`, "      kind: guard"]);
const proofOf = (text: string): string => parseTasksFromYaml(text, "fixture")[0]!.acceptance![0]!.proof;

/** Amend the fixture's one proof and return the shard text, after checking that the old proof was readable. */
function amend(text: string, oldProof: string, newProof: string): string {
  assert.equal(proofOf(text), oldProof, "the fixture reads as the old proof");
  const written = replaceProofScalar(text, CLAIM, oldProof, newProof);
  assert.notEqual(written, undefined, "the old proof is found");
  return written!;
}

test("W1-T10373: a new proof with dollar sequences is written verbatim", () => {
  const plain = criterion("old-proof");
  assert.equal(amend(plain, "old-proof", "a$& b$' c$` d$$ e$1 act$"), criterion("a$& b$' c$` d$$ e$1 act$"));
  for (const scalar of ["old-proof", "'old-proof'", '"old-proof"', "'old-proof' # why", '"old-proof" # why']) {
    assert.equal(proofOf(amend(criterion(scalar), "old-proof", DOLLARS)), DOLLARS, scalar);
  }
  // A line YAML cannot read has no parsed value; it still gets the literal text, dollars and all.
  const unreadable = replaceProofScalar(criterion("grep: old in f"), CLAIM, "grep: old in f", DOLLARS);
  assert.equal(unreadable, criterion(DOLLARS));
});

test("W1-T10373: a new proof that a plain scalar cannot hold is quoted so the shard still reads as that proof", () => {
  const unsafe = ["grep: a in f", "a #b", "- a", "[a", "*a", "'a' b", '"a" b', "@a", "%a", "true", "12", "null", " a ", "proof: a"];
  for (const newProof of unsafe) {
    const written = amend(criterion("old-proof"), "old-proof", newProof);
    assert.equal(proofOf(written), newProof, newProof);
    assert.equal(written, criterion(JSON.stringify(newProof)), "only the proof scalar changes");
  }
  // The rest of the line stays.
  const commented = amend(criterion("'old-proof' # why"), "old-proof", "grep: it's in f");
  assert.equal(commented, criterion(`"grep: it's in f" # why`));
});

test("W1-T10373: a safe plain replacement keeps the plain style", () => {
  assert.equal(amend(criterion("old-proof"), "old-proof", "new-proof"), criterion("new-proof"));
});
