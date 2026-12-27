import assert from "node:assert/strict";
import { test } from "node:test";

import {
  computeMeaningHash,
  resolveCanonicalRuleId,
  slugifyRuleId,
  verifyDoctrineReword,
  type DoctrineFreezeRow,
  type MergedRuleGroup,
} from "../src/lib/doctrine-lifecycle.js";

// W1-T4097: a doctrine body may be reworded with a reason and unchanged meaning.
// A merged rule keeps every old id resolving.

function frozenRow(overrides: Partial<DoctrineFreezeRow> = {}): DoctrineFreezeRow {
  const headline = overrides.headline ?? "A bound must never fire on a healthy condition.";
  return {
    id: overrides.id ?? slugifyRuleId(headline),
    headline,
    bodyBytes: overrides.bodyBytes ?? 100,
    bodySha256: overrides.bodySha256 ?? "original-sha",
    meaningHash: overrides.meaningHash ?? computeMeaningHash(headline),
    ...(overrides.refrozenAt !== undefined ? { refrozenAt: overrides.refrozenAt } : {}),
    ...(overrides.refrozenReason !== undefined ? { refrozenReason: overrides.refrozenReason } : {}),
    ...(overrides.aliases !== undefined ? { aliases: overrides.aliases } : {}),
  };
}

// ── (1) a doctrine body may be reworded when its meaning hash is updated with a reason ─────────

test("W1-T4097: a doctrine body may be reworded when its meaning hash is updated with a reason", () => {
  // HEALTHY ARM: the body's bytes moved, but the row records why and its own meaningHash still
  // matches its own headline — the reword is permitted.
  const row = frozenRow({ bodySha256: "old-sha", refrozenReason: "W1-T4099: named the carve-out's hole and its fix" });
  const permitted = verifyDoctrineReword(row, "new-sha");
  assert.deepEqual(permitted, { ok: true });

  // UNHEALTHY ARM: the same bytes moved, but NO reason was recorded — refused, by name.
  const noReason = frozenRow({ bodySha256: "old-sha" });
  const refused = verifyDoctrineReword(noReason, "new-sha");
  assert.equal(refused.ok, false);
  assert.match((refused as { ok: false; reason: string }).reason, /no refrozenReason recorded/);

  // A row that RECORDS a reason but whose meaningHash was never actually updated to match its own
  // headline (hand-edited, or the headline itself silently changed) is refused too — a reason
  // alone is not proof the edit was reviewed against what the rule means.
  const inconsistentMeaning = frozenRow({ bodySha256: "old-sha", meaningHash: "stale-hash-from-a-different-headline", refrozenReason: "renamed it" });
  const inconsistent = verifyDoctrineReword(inconsistentMeaning, "new-sha");
  assert.equal(inconsistent.ok, false);
  assert.match((inconsistent as { ok: false; reason: string }).reason, /meaningHash does not match its own headline/);

  // CONTROL: untouched bytes need no reason at all — the mechanism only fires on real drift.
  assert.deepEqual(verifyDoctrineReword(frozenRow({ bodySha256: "same-sha" }), "same-sha"), { ok: true });

  // CONTROL: computeMeaningHash is a real function of the headline, not a constant — two
  // different headlines produce two different hashes, which is what makes the "meaning intact"
  // check above discriminate anything at all.
  assert.notEqual(computeMeaningHash("Headline one."), computeMeaningHash("Headline two, unrelated."));
  // …and re-wording WITHOUT changing meaning (punctuation/case only) still normalizes the same.
  assert.equal(computeMeaningHash("A Rule, Restated."), computeMeaningHash("a rule restated"));
});

// ── (3) a merged rule keeps every old id resolving ──────────────────────────────────────────────

test("W1-T4097: a merged rule keeps every old id resolving", () => {
  // Models folding investigation-discipline's (a)-(k) into one canonical rule with sub-cases:
  // every absorbed id must still resolve to the same canonical id a pointer or an operator's
  // memory carries it under.
  const groups: MergedRuleGroup[] = [
    {
      canonicalId: "investigation-discipline-corpus-blind-spots",
      aliasIds: [
        "a-a-posix-regex-engine",
        "b-the-grep-in-this-harness",
        "c-a-glob-that-names-one-file-form",
        "d-a-query-can-answer-the-wrong-question",
        "e-a-control-proves-the-query",
        "f-the-two-sides-of-a-comparison",
        "g-a-change-that-removes-an-access-path",
        "h-a-gate-run-from-a-checkout",
        "i-a-positive-control-proves-the-query",
        "j-a-census-test-names-none",
        "k-a-rule-21-protocol-run",
      ],
    },
  ];

  // HEALTHY ARM: the canonical id resolves to itself, and every one of the eleven old ids
  // resolves to the SAME canonical id.
  assert.equal(resolveCanonicalRuleId(groups, "investigation-discipline-corpus-blind-spots"), "investigation-discipline-corpus-blind-spots");
  for (const alias of groups[0].aliasIds) {
    assert.equal(resolveCanonicalRuleId(groups, alias), "investigation-discipline-corpus-blind-spots");
  }

  // UNHEALTHY/CONTROL ARM: an id that was never part of any merge resolves to itself — merging
  // must never become a trap for an unrelated pointer.
  assert.equal(resolveCanonicalRuleId(groups, "some-unrelated-rule-id"), "some-unrelated-rule-id");
  assert.equal(resolveCanonicalRuleId([], "any-id"), "any-id");
});

test("W1-T4097: slugifyRuleId produces stable, distinct, path-safe ids for real headlines", () => {
  const a = slugifyRuleId("(a) A POSIX REGEX ENGINE HERE SILENTLY DROPS `\\s`/`\\b` INSTEAD OF ERRORING.");
  const b = slugifyRuleId("(b) THE `grep` IN THIS HARNESS IS A ugrep WRAPPER WITH `-I` INJECTED.");
  assert.notEqual(a, b);
  assert.match(a, /^[a-z0-9-]+$/);
  assert.equal(slugifyRuleId("Run the shipped local gate before your FIRST push, not every commit."), slugifyRuleId("Run the shipped local gate before your FIRST push, not every commit."));
});
