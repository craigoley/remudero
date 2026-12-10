import assert from "node:assert/strict";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { inboxDraftExampleFragmentYaml, lintDraftedFragment, lintDraftedFragmentWithRepair } from "#src/lib/inbox.js";
import { callFormGrepProof, wordBoundedGrepProof } from "#src/lib/draft-repair.js";

// Measured 2026-12-07..08 in the beat's draft_quality window: grep-proof-bare-identifier (added 2026-12-05) was the top
// redraft cause, 13 checks over 43 proposals, and the redrafts that cleared it appended `(` to the name. These pin that
// a script makes that edit when the draft itself writes the call. 2026-12-10: over 57 proposals drafted with that repair
// live it still caused 14 redrafts, about half of all, so a name the draft never calls is word-bounded instead.

const STAMP = "- P9 (tighten the guard) — RATIFIED 2026-01-01 -> NEW-1.";
const BASE = inboxDraftExampleFragmentYaml();
const OLD_PROOF = 'proof: "unit test: parseTasksFromYaml parses a non-empty input to the same tasks"';
const draft = (proof: string, design?: string): string => {
  const withProof = BASE.replace(OLD_PROOF, `proof: ${JSON.stringify(proof)}`);
  return design === undefined ? withProof
    : withProof.replace("every non-empty input parses as before.\n", `every non-empty input parses as before.\n    ${design}\n`);
};
const proofOf = (yaml: string): unknown =>
  ((parseYaml(yaml) as Record<string, unknown>[])[0].acceptance as Record<string, unknown>[])[1].proof;

test("a bare-identifier grep proof whose name the draft calls gets the call form, so no redraft is spent", () => {
  const dirty = draft("grep: emptyInputGuard in src/lib/plan.ts", "Add emptyInputGuard(text) and call it before the parse.");
  assert.deepEqual(lintDraftedFragment(dirty, "P9", STAMP).map((v) => v.check), ["grep-proof-bare-identifier"], "fixture");
  const result = lintDraftedFragmentWithRepair(dirty, "P9", STAMP);
  assert.deepEqual(result.violations, [], "the repaired draft lints clean");
  assert.deepEqual(result.repaired, ["grep-call-form:NEW-1"]);
  assert.equal(proofOf(result.fragmentYaml), "grep: emptyInputGuard( in src/lib/plan.ts");
  assert.ok(result.fragmentYaml.includes("Add emptyInputGuard(text) and call it"), "bytes outside the proof are kept");
});

test("a bare-identifier grep proof the draft never calls is word-bounded, so no redraft is spent", () => {
  // A constant, a type or a heading word: the call form would be a guess that fails after the build, a word boundary is not.
  for (const design of [undefined, "Add const emptyInputGuard = true.", "Name the guard emptyInputGuardFor(text)."]) {
    const dirty = draft("grep: emptyInputGuard in src/lib/plan.ts", design);
    const result = lintDraftedFragmentWithRepair(dirty, "P9", STAMP);
    assert.deepEqual(result.violations, [], String(design));
    assert.deepEqual(result.repaired, ["grep-word-bound:NEW-1"], String(design));
    assert.equal(proofOf(result.fragmentYaml), "grep: \\bemptyInputGuard\\b in src/lib/plan.ts", String(design));
  }
  assert.equal(callFormGrepProof("grep: emptyInputGuard( in src/lib/plan.ts", "emptyInputGuard(x)"), undefined, "already a call");
  assert.equal(callFormGrepProof("grep: empty input guard in docs/x.md", "empty(x)"), undefined, "not one identifier");
  assert.equal(callFormGrepProof("grep: $guard in src/lib/plan.ts", "a $guard(x) call"), "grep: $guard( in src/lib/plan.ts");
  assert.equal(callFormGrepProof("grep: guard in src/lib/plan.ts", "a $guard(x) call"), undefined, "$guard is another name");
});

test("a bare identifier with a dollar sign, or a pattern that is not one identifier, is not word-bounded", () => {
  assert.equal(wordBoundedGrepProof("grep: UNKNOWN in src/lib/plan.ts"), "grep: \\bUNKNOWN\\b in src/lib/plan.ts");
  assert.equal(wordBoundedGrepProof("grep: $guard in src/lib/plan.ts"), undefined, "$ is no word character and anchors a BRE");
  assert.equal(wordBoundedGrepProof("grep: emptyInputGuard( in src/lib/plan.ts"), undefined, "already a call");
  assert.equal(wordBoundedGrepProof("grep: empty input guard in docs/x.md"), undefined, "not one identifier");
  const dirty = draft("grep: $guard in src/lib/plan.ts");
  const result = lintDraftedFragmentWithRepair(dirty, "P9", STAMP);
  assert.ok(result.violations.some((v) => v.check === "grep-proof-bare-identifier"), "left for the redraft");
  assert.ok(!result.repaired.some((fix) => fix.startsWith("grep-word-bound")), "never word-bounded");
});
