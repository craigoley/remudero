/**
 * W1-T17584: on 2026-12-20 serve ran at 0.88 cores against a 0.3 budget, and the board snapshot's closed-row path led the
 * named code in its loop-stall profiles (commitClosed and recordClosedAttempt, then GC). Every closed fetch projected, compared
 * and copied each of the thousands of closed rows, though almost none change between fetches.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boardClosedRowsDigest, boardSnapshotPath, createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";

const clock = fixedClock(Date.parse("2026-12-20T22:00:00.000Z"));
const pr = (n: number, title = `pr ${n}`): BoardPrRest => ({
  number: n, url: `https://github.com/o/r/pull/${n}`, state: "MERGED", headRefName: `run-W1-T${n}-1`, headRefOid: "a".repeat(40),
  body: `body of ${n} `.repeat(20), title, autoMergeRequest: null, updatedAt: `2026-12-1${n % 8}T00:00:00Z`, mergedAt: `2026-12-1${n % 8}T00:00:00Z`,
}) as BoardPrRest;
const prs = (count: number) => Array.from({ length: count }, (_, i) => pr(i + 1));

function cache(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-board-reuse-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, c: createBoardSnapshotCache(root, "o", "r", { clock }) };
}

test("W1-T17584 criterion 1: a closed commit keeps each unchanged row's held object and builds only the changed row", (t) => {
  const { c } = cache(t);
  assert.equal(c.commitClosed(prs(300)), true);
  const before = c.rows!().closed!;
  const rows = prs(300);
  rows[150] = pr(151, "a renamed pull request");
  rows[150].updatedAt = "2026-12-20T21:00:00Z";
  assert.equal(c.commitClosed(rows), true);
  const after = c.rows!().closed!;
  assert.notEqual(after, before, "positive control: a changed row replaces the held map");
  let reused = 0;
  for (const [number, row] of after) if (row === before.get(number)) reused++;
  assert.equal(reused, 299, "every unchanged row is the object the cache already held");
  assert.equal(after.get(151)?.title, "a renamed pull request");
  assert.notEqual(after.get(151), rows[150], "the changed row is a copy, not the caller's object");
});

test("W1-T17584 criterion 1: a digest after a commit reads only the changed row, not the rows the commit kept", (t) => {
  const { c } = cache(t);
  assert.equal(c.commitClosed(prs(200)), true);
  const memo = new Map();
  boardClosedRowsDigest(c.rows!().closed!.values(), memo);
  const rows = prs(200);
  rows[20] = pr(21, "changed");
  rows[20].updatedAt = "2026-12-20T21:00:00Z";
  assert.equal(c.commitClosed(rows), true);
  const held = c.rows!().closed!;
  let reads = 0;
  for (const row of held.values()) {
    const body = row.body;
    Object.defineProperty(row, "body", { enumerable: true, configurable: true, get: () => (reads++, body) });
  }
  const memoized = boardClosedRowsDigest(held.values(), memo);
  assert.equal(reads, 1, `only the changed row was read (${reads} body reads)`);
  reads = 0;
  boardClosedRowsDigest(held.values());
  assert.equal(reads, 200, "positive control: a digest with no memo reads every row");
  assert.equal(memoized, boardClosedRowsDigest(rows), "the memoized digest equals a fresh one");
});

test("W1-T17584 criterion 2: invariant:a-changed-field-is-never-kept: a row whose title changed under the same updatedAt is rewritten when the commit writes", (t) => {
  const { root, c } = cache(t);
  assert.equal(c.commitClosed(prs(50)), true);
  const rows = prs(50);
  rows[9] = pr(10, "renamed without a version bump");
  rows[30] = pr(31, "a versioned change");
  rows[30].updatedAt = "2026-12-20T21:00:00Z";
  assert.equal(c.commitClosed(rows), true);
  assert.equal(c.rows!().closed!.get(10)?.title, "renamed without a version bump", "memory holds the new title");
  const disk = readFileSync(boardSnapshotPath(root, "o", "r"), "utf8");
  assert.match(disk, /renamed without a version bump/, "the file holds the new title");
});
