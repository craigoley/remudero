import assert from "node:assert/strict";
import { test } from "node:test";
import { defectEventsOf, fixLaneInventoryOf, type OperatorIntervention } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";

const NOW = Date.UTC(2026, 11, 26, 2);
const at = (minute: number) => new Date(NOW + minute * 60_000).toISOString();
const PR = 24120;
const standDown = (reason: string, minute: number): LedgerRecord =>
  ({ step: "fix.stood_down", pr_number: PR, ts: at(minute), site: "rung.strike", strike: 1, reason });
// The text a row of 2026-12-25 holds: the rows already in the ledger must read the same way as new ones.
const SUPERSEDED = "the only red required check(s) this strike would target (test-slow-shard (2/9)) now show a later attempt " +
  "already in flight or green on this head — standing down rather than spending a strike on an already-superseded reading";
const UNCHANGED = "the worktree is unchanged since the last failed strike";
const waiting: LedgerRecord = { step: "sweep.disposed", pr_number: PR, ts: at(-200), blocker: "awaiting-ci", blocker_owner: "ci",
  reason: "checks are running" };
const pushes = [-72, -39, -37].map((minute): OperatorIntervention =>
  ({ pr: PR, at: at(minute), kind: "push", actor: "cao825", detail: "hand push", ref: `ref${minute}` }));

const chargedTo = (records: readonly LedgerRecord[]) =>
  [...fixLaneInventoryOf(records, [], new Map(), { ok: true, interventions: pushes }, NOW).interventions.byClass];

test("a strike left to a newer attempt of its red check is no defect, so later hand pushes are not charged to it", () => {
  const rows = [standDown(SUPERSEDED, -201), waiting];
  assert.deepEqual(defectEventsOf(rows, NOW), []);
  assert.deepEqual(chargedTo(rows), [["awaiting-ci:ci:checks-are-running", 3]]);
});

test("a strike that stands down for any other reason is still a defect, and still charged", () => {
  const rows = [standDown(UNCHANGED, -201), waiting];
  const [event, ...others] = defectEventsOf(rows, NOW);
  assert.deepEqual(others, []);
  assert.match(event!.key, /^stood-down:rung\.strike:/);
  assert.deepEqual(chargedTo(rows), [[event!.key, 3]]);
});
