import assert from "node:assert/strict";
import { test } from "node:test";
import { fixLaneInventoryOf } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";

const NOW = Date.UTC(2026, 11, 12, 12);
const ownHead = "a".repeat(40);
const adoptedHead = "b".repeat(40);
const adoption: LedgerRecord = {
  step: "fix.update_merge_adopted", run_id: "fix-7", task_id: "W1-T16679", pr_number: 7,
  ts: "2026-12-12T09:00:00Z", site: "rung.strike",
  own_head_sha: ownHead, adopted_head_sha: adoptedHead, main_parent_sha: "c".repeat(40),
};
const done: LedgerRecord = {
  step: "fix.done", run_id: "fix-7", task_id: "W1-T16679", pr_number: 7,
  ts: "2026-12-12T10:00:00Z", round_id: "round-7", fix_outcome: "NEEDS_DESIGN",
};
const inventory = (rows: LedgerRecord[]) => fixLaneInventoryOf(rows, [], new Map(), { ok: true, interventions: [] }, NOW);
const adoptionPrice = (rows: LedgerRecord[]) => inventory(rows).priced.find((price) => price.key === "adopted-update-merge:not-fixed");

test("W1-T16792 criterion 1: same-run, same-PR non-fixed completion prices the adoption and names both heads", () => {
  const result = inventory([done, adoption]);
  assert.deepEqual(result.priced.map(({ key, hours, prs }) => ({ key, hours, prs })), [
    { key: "adopted-update-merge:not-fixed", hours: 2, prs: 1 },
  ]);
  assert.equal(result.charges.length, 1);
  assert.ok(result.charges[0]!.reason.includes(ownHead));
  assert.ok(result.charges[0]!.reason.includes(adoptedHead));
});

test("W1-T16792 criterion 2: fixed, unrelated, and earlier completions do not price the adoption", () => {
  for (const unrelated of [
    { ...done, fix_outcome: "FIXED" },
    { ...done, run_id: "other-run" },
    { ...done, pr_number: 8 },
    { ...done, ts: "2026-12-12T08:00:00Z" },
  ]) {
    assert.equal(adoptionPrice([adoption, unrelated]), undefined);
  }
});

test("W1-T16792 criterion 3: an unstated outcome without an adoption retains its existing price", () => {
  const priced = inventory([{ ...done, fix_outcome: "unstated" }]).priced;
  assert.deepEqual(priced.map(({ key, hours }) => ({ key, hours })), [{ key: "fix-outcome:unstated", hours: 2 }]);
});
