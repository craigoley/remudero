import assert from "node:assert/strict";
import { test } from "node:test";
import { settledRefreshLaps } from "#src/lib/ledger-carry.js";

// Rotation measures the laps on the daemon's main loop. It scanned the rest of the ledger again for every refresh still
// waiting to settle, so its cost grew with the open pull requests times the rows.

const START = Date.parse("2026-12-27T00:00:00.000Z");
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const url = (n: number, repo = "core"): string => `https://github.com/o/${repo}/pull/${n}`;
const refresh = (minute: number, prUrl: string, prior = "h0") =>
  ({ step: "automerge.direct_merge_updated", ts: at(minute), pr_url: prUrl, prior_head_sha: prior });

/** How often one unrelated row is looked at when `waiting` refreshes before it have not settled. */
function looksAt(waiting: number): number {
  let looks = 0;
  const unrelated = { step: "ci.polling", ts: at(500), get pr_number() { looks++; return 9; } };
  settledRefreshLaps([...Array.from({ length: waiting }, (_, i) => refresh(i, url(100 + i))), unrelated]);
  return looks;
}

test("a row is looked at no more often when more refreshes are waiting to settle", () => {
  assert.ok(looksAt(1) > 0, "the row is looked at");
  assert.equal(looksAt(40), looksAt(1));
});

test("a refresh lap ends at the first row that settles it", () => {
  assert.deepEqual(settledRefreshLaps([
    refresh(0, url(1)),
    { step: "sweep.disposed", ts: at(1), pr_url: url(1), head_sha: "h0", blocker: "conflict" }, // still the old head
    { step: "sweep.disposed", ts: at(2), pr_url: url(1), head_sha: "h1", blocker: "awaiting-ci" }, // on its way
    { step: "sweep.disposed", ts: at(3), pr_url: url(1), head_sha: "h1", blocker: "conflict" },
    { step: "pr.terminal", ts: at(4), pr_url: url(1), state: "merged" },
  ]), [{ pr_url: url(1), refreshed_at: at(0), lap_ms: 3 * 60_000 }]);
});

test("a pull request's next refresh ends the lap before it and starts its own", () => {
  assert.deepEqual(settledRefreshLaps([
    refresh(0, url(1)), refresh(5, url(1), "h1"), { step: "automerge.armed", ts: at(7), pr_url: url(1) },
  ]).map((lap) => [lap.refreshed_at, lap.lap_ms / 60_000]), [[at(0), 5], [at(5), 2]]);
});

test("a row that carries only a number settles every waiting pull request with that number", () => {
  assert.deepEqual(settledRefreshLaps([
    refresh(0, url(1)), refresh(1, url(1, "ops")), refresh(2, url(2)),
    { step: "automerge.armed", ts: at(4), pr_number: 1 },
    { step: "automerge.armed", ts: at(9), pr_url: null, pr_number: 2 }, // names no pull request
  ]).map((lap) => [lap.pr_url, lap.lap_ms / 60_000]), [[url(1), 4], [url(1, "ops"), 3]]);
});

test("a refresh or a settling row without a time measures nothing", () => {
  assert.deepEqual(settledRefreshLaps([
    { ...refresh(0, url(1)), ts: undefined }, { step: "automerge.armed", ts: at(1), pr_url: url(1) },
    refresh(2, url(2)), { step: "automerge.armed", pr_url: url(2) },
  ]), []);
});
