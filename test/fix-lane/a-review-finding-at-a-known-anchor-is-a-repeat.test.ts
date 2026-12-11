import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildFixProgressInput } from "#src/lib/fix-progress-judge.js";

// A reviewer that files the same anchor under another category changes the finding's lineage_key, not its anchor.

const TASK = "W1-T16625";
const PR = 16625;
const PR_URL = `https://github.com/o/r/pull/${PR}`;
type Row = Record<string, unknown>;

const finding = (head: string, key: string, category: string, anchor: Row | undefined, criterion = 1): Row => ({
  step: "review.finding", task_id: TASK, pr_url: PR_URL, head_sha: head, finding_id: `${key}@${head}`,
  lineage_key: key, category, criterion_index: criterion, severity: "high", ...(anchor ? { anchor } : {}),
});
const verified = (path: string, evidenceDigest: string): Row => ({ status: "verified", path, line: 3, evidenceDigest });

/** One fix round head-0 -> head-1, with `first` reviewed at head-0 and `second` at head-1. */
function history(first: Row, second: Row): Row[] {
  return [
    first,
    { task_id: TASK, step: "fix.dispatch", round_id: "round-0", head_sha: "head-0", unmet_claims: ["claim"] },
    { task_id: TASK, step: "fix.done", round_id: "round-0", head_sha: "head-0", pushed_head_sha: "head-1", fix_outcome: "FIXED", subtype: "success" },
    second,
  ];
}
const signalsOf = (ledger: Row[]) => buildFixProgressInput({ taskId: TASK, prNumber: PR, headSha: "head-1", strikesSpent: 1,
  currentRed: ["review:claim"], ledger }).signals;

describe("a review finding at an anchor an earlier round already raised is a repeat", () => {
  test("W1-T16625 criterion 1: the same criterion, path and evidence digest under another category is a repeated finding", () => {
    const digest = "a".repeat(64);
    const signals = signalsOf(history(
      finding("head-0", "key-race", "race", verified("src/a.ts", digest)),
      finding("head-1", "key-logic", "logic", verified("src/a.ts", digest))));
    assert.equal(signals.repeatedFindingRounds, 1);
    assert.equal(signals.newFindingRounds, undefined);
  });

  test("W1-T16625 criterion 2: a new anchor is still new, and an unanchored row is judged by lineage_key alone", () => {
    const digest = "a".repeat(64);
    const base = finding("head-0", "key-race", "race", verified("src/a.ts", digest));
    // A different evidence digest, path, or criterion is a new anchor.
    for (const other of [verified("src/a.ts", "b".repeat(64)), verified("src/b.ts", digest)]) {
      const signals = signalsOf(history(base, finding("head-1", "key-logic", "logic", other)));
      assert.equal(signals.newFindingRounds, 1);
      assert.equal(signals.repeatedFindingRounds, undefined);
    }
    const otherCriterion = signalsOf(history(base, finding("head-1", "key-logic", "logic", verified("src/a.ts", digest), 2)));
    assert.equal(otherCriterion.newFindingRounds, 1);
    // An unsupported anchor carries no identity, so another lineage_key is new even at the same path and digest.
    const unsupported = { status: "unsupported", path: "src/a.ts", line: 3, evidenceDigest: digest };
    const unanchored = signalsOf(history(finding("head-0", "key-race", "race", unsupported),
      finding("head-1", "key-logic", "logic", unsupported)));
    assert.equal(unanchored.newFindingRounds, 1);
    const none = signalsOf(history(finding("head-0", "key-race", "race", undefined), finding("head-1", "key-logic", "logic", undefined)));
    assert.equal(none.newFindingRounds, 1);
    // The same lineage_key stays a repeat with no anchor at all.
    const sameKey = signalsOf(history(finding("head-0", "key-race", "race", undefined), finding("head-1", "key-race", "race", undefined)));
    assert.equal(sameKey.repeatedFindingRounds, 1);
  });
});
