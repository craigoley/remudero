// @not-a-rule-suite: a unit test of one lease's failed refresh and release; it walks no repository population
/**
 * W1-T18367: a living process gives its test slot back although a refresh or a release failed for another reason than a
 * busy guard. W1-T18338 covers the busy guard. Both leave a living owner's record in place, and no sweep may free that.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireTestSlot } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** A held slot whose ownership check can be made to fail, as a failed read of its record does. */
function heldSlot(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "slot-retry");
  const record = join(dir, "slot-1.json"), rows: { step: string; error?: string }[] = [];
  const disk = { failing: false, checks: 0 };
  const lease = acquireTestSlot("review-vitest-proof", { dir, slots: 1, log: line => rows.push(JSON.parse(line)), hostname: () => {
    if (disk.failing) { disk.checks += 1; throw new Error("EIO: i/o error, read"); }
    return hostname();
  } });
  assert.equal(lease.outcome, "acquired", lease.note);
  return { record, lease, disk, rows, steps: () => rows.map(row => row.step) };
}

async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 500 && !done(); turn++) await sleep(20);
}

test("W1-T18367 a release that fails is tried again until the slot is given back", async t => {
  const listeners = process.listenerCount("exit");
  const { record, lease, disk, rows } = heldSlot(t);
  disk.failing = true;
  lease.release();
  assert.equal(existsSync(record), true);
  await until(() => disk.checks > 3); // The first call makes three tries; a fourth is a later turn's.
  disk.failing = false;
  await until(() => !existsSync(record));
  assert.equal(existsSync(record), false, "no record is left for a waiter to queue behind");
  assert.deepEqual(rows.map(row => [row.step, row.error]), [["test_slot.cleanup_incomplete", "Error: EIO: i/o error, read"]],
    "a failure that lasts is reported once");
  assert.equal(process.listenerCount("exit"), listeners);
});

test("W1-T18367 a release that keeps failing asks less and less often", async t => {
  const { record, lease, disk } = heldSlot(t);
  disk.failing = true;
  lease.release();
  const at: number[] = [Date.now()];
  for (const tries of [6, 9]) { await until(() => disk.checks >= tries); at.push(Date.now()); }
  assert.ok(at[1]! - at[0]! >= 450, `first wait ${at[1]! - at[0]!} ms`);
  assert.ok(at[2]! - at[1]! >= 900, `second wait ${at[2]! - at[1]!} ms`);
  disk.failing = false;
  lease.release();
  assert.equal(existsSync(record), false, "a caller's own release needs no wait");
});

test("W1-T18367 a slot whose refresh failed is still refreshed and given back", t => {
  const { record, lease, disk, steps } = heldSlot(t);
  disk.failing = true;
  lease.refresh();
  lease.refresh();
  assert.deepEqual(steps(), ["test_slot.refresh_failed"], "a failure that lasts is reported once");
  disk.failing = false;
  lease.refresh();
  assert.equal(JSON.parse(readFileSync(record, "utf8")).pid, process.pid);
  lease.release();
  assert.equal(existsSync(record), false);
  assert.deepEqual(steps(), ["test_slot.refresh_failed"]);
});

test("W1-T18367 invariant:a-record-that-is-gone-ends-the-hold", async t => {
  const listeners = process.listenerCount("exit");
  const { record, lease, rows } = heldSlot(t);
  renameSync(record, `${record}.moved`);
  lease.release();
  assert.equal(process.listenerCount("exit"), listeners, "nothing is left to give back, so nothing waits");
  assert.match(String(rows.at(-1)?.error), /ENOENT/);
  await sleep(600);
  assert.equal(rows.length, 1);
});
