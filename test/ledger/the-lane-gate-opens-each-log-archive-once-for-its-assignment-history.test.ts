/**
 * The lane gate opens each log archive once for its history of provider assignments.
 *
 * It asks again at each look at the lanes. Every ask unpacked all the archives of its window, though an archive never
 * changes once it is cut.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { createAssignmentHistoryReader } from "#src/lib/expiring-budget.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-11-19T16:00:00.000Z");
const SINCE = Date.parse("2026-11-19T15:00:00.000Z");
const STAMP = new Date(NOW);
const CUT = "2026-11-19T15:40:00.000Z";
const assigned = (run_id: string) => ({ step: "worker.assignment", ts: "2026-11-19T15:30:00.000Z", run_id, task_id: "W1-T1" });
const other = { step: "ci.polling", ts: "2026-11-19T15:31:00.000Z", run_id: "noise", task_id: "W1-T1" };

function cut(dir: string, run: string): void {
  writeLedger([], { dir, rotations: [{ at: CUT, gz: true, rows: [assigned(run), other] }] });
  utimesSync(archive(dir), STAMP, STAMP);
}
const archive = (dir: string): string => join(dir, readdirSync(dir).find((name) => /^ledger\..+\.ndjson\.gz$/.test(name))!);

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "assignment-history");
  cut(dir, "archived");
  /** What a gate that starts now learns: a new reader holds nothing in memory. */
  const runs = async () => {
    const reader = createAssignmentHistoryReader(dir, { clock: fixedClock(NOW) });
    reader.rowsFor([], SINCE);
    await reader.settled();
    const rows = reader.rowsFor([], SINCE)?.map((row) => row.run_id);
    await reader.settled();
    return rows;
  };
  return { dir, runs };
}

test("the lane gate opens a log archive once for the assignments it holds", async (t) => {
  const { dir, runs } = fixture(t);
  assert.deepEqual(await runs(), ["archived"]);
  // Same size and time, but bytes that no longer unpack: only a read that opens the archive again can tell.
  writeFileSync(archive(dir), Buffer.alloc(statSync(archive(dir)).size, 0x2a));
  utimesSync(archive(dir), STAMP, STAMP);
  assert.deepEqual(await runs(), ["archived"]);
});

test("an archive that changed is read again, and one that cannot be read still leaves the history unread", async (t) => {
  const { dir, runs } = fixture(t);
  assert.deepEqual(await runs(), ["archived"]);
  cut(dir, "written again");
  assert.deepEqual(await runs(), ["written again"]);
  writeFileSync(archive(dir), Buffer.alloc(statSync(archive(dir)).size + 1, 0x2a));
  assert.equal(await runs(), undefined);
});
