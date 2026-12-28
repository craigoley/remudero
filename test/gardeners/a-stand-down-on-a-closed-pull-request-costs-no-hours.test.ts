import assert from "node:assert/strict";
import { test } from "node:test";
import { fixLaneInventoryOf } from "#src/lib/fix-lane-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";

const START = Date.UTC(2026, 11, 1);
const HOUR = 3_600_000;
const at = (hour: number) => new Date(START + hour * HOUR).toISOString();
const PR_URL = "https://github.com/acme/remudero/pull/7";
const standDown = (hour: number): LedgerRecord => ({
  step: "fix.stood_down", ts: at(hour), pr_number: 7, pr_url: PR_URL, task_id: "W1-T1", site: "rung.strike.pre_push",
  reason: "state is CLOSED (only an OPEN PR carries a live block)",
});
const closed = (hour: number): LedgerRecord => ({ step: "pr.terminal", ts: at(hour), pr_number: 7, pr_url: PR_URL });
const sweep = (hour: number): LedgerRecord => ({
  step: "sweep.disposed", ts: at(hour), pr_number: 7, head_sha: "head", blocker: "own-red", blocker_owner: "fix-lane", reason: "own-red",
});
type Outcomes = Parameters<typeof fixLaneInventoryOf>[2];
type State = Outcomes extends ReadonlyMap<number, infer O> ? O : never;
const prState = (state: "open" | "closed", hour: number): Outcomes => new Map([[7, { state, at: at(hour) } as State]]);
/** The hours charged, before the report weighs older ones down. */
const hours = (rows: LedgerRecord[], outcomes: Outcomes, readAt: number) =>
  fixLaneInventoryOf(rows, [], outcomes, { ok: true, interventions: [] }, START + readAt * HOUR)
    .episodes.filter(e => e.key.startsWith("stood-down:")).flatMap(e => e.charges).reduce((sum, c) => sum + c.hours, 0);

test("a stand-down recorded after its pull request closed costs no hours, however late it is read", () => {
  for (const readAt of [24, 240]) {
    assert.equal(hours([closed(0), standDown(1)], new Map(), readAt), 0, `the ledger's end, read at hour ${readAt}`);
    assert.equal(hours([standDown(1)], prState("closed", 0), readAt), 0, `GitHub's end, read at hour ${readAt}`);
  }
});

test("a sweep pass that still held a pull request GitHub had closed does not reopen it", () => {
  const rows = [standDown(1), sweep(1.1)];
  assert.equal(hours(rows, prState("closed", 0.9), 24), 0, "GitHub closed it before the stand-down");
  assert.equal(hours([closed(0), ...rows], prState("closed", 5), 24), 4, "a pull request reopened and closed again is charged up to its last close");
});

test("a pull request that closes after the stand-down is charged up to the close", () => {
  assert.equal(hours([standDown(1), closed(5)], new Map(), 240), 4);
  assert.equal(hours([standDown(1)], prState("closed", 5), 240), 4);
});

test("a pull request that was reopened is still charged", () => {
  assert.equal(hours([closed(0), standDown(1)], prState("open", 0), 24), 23, "GitHub reads it as open");
  assert.equal(hours([closed(0), standDown(1), sweep(2)], new Map(), 24), 23, "the sweep read it after the stand-down");
});

test("a pull request with no recorded end is still charged up to now", () => {
  assert.equal(hours([standDown(1)], new Map(), 24), 23);
});
