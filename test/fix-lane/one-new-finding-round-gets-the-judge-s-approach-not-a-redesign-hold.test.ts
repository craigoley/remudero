import assert from "node:assert/strict";
import { test } from "node:test";
import { newFindingsRedesignReason, NEW_FINDINGS_REDESIGN_REASON, REDESIGN_NEW_FINDING_ROUNDS } from "#src/lib/fix-progress-judge.js";

// W1-T17639: in the 7 days to 2026-12-21 all 22 "fix needs design (new findings each round)" holds fired after ONE round
// raised a new finding, about 4,860 PR-minutes; 12 of the judge's approaches were a scope fix or a re-run.
const change = { verdict: "change-approach", approach: "revert the undeclared file and stay in the declared files", reason: "scope" };

test("W1-T17639 criterion 1: one new-finding round dispatches the judge's approach instead of the redesign hold", () => {
  assert.equal(REDESIGN_NEW_FINDING_ROUNDS, 2);
  assert.equal(newFindingsRedesignReason(change, { newFindingRounds: 1 }), undefined);
});

test("W1-T17639 criterion 2: two or more new-finding rounds still go to the redesign hold; other verdicts never do", () => {
  for (const rounds of [2, 3]) {
    const reason = newFindingsRedesignReason(change, { newFindingRounds: rounds });
    assert.ok(reason?.startsWith(NEW_FINDINGS_REDESIGN_REASON), `${rounds} rounds hold for redesign`);
    assert.match(reason!, new RegExp(`${rounds} round\\(s\\) each raised`));
  }
  assert.equal(newFindingsRedesignReason({ verdict: "continue", reason: "x" }, { newFindingRounds: 3 }), undefined);
  assert.equal(newFindingsRedesignReason(change, {}), undefined);
  assert.equal(newFindingsRedesignReason(change, { newFindingRounds: 3, recordAmendedAfterRounds: 2 }), undefined);
});
