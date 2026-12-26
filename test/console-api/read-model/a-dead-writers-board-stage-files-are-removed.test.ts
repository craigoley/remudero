/**
 * W1-T18789: a writer that dies between writing a stage file and renaming it leaves the stage behind for good. Core's board
 * folder held 49 of them, 2.3 GB. The first commit of the next writer removes those that nothing wrote to for a day.
 */
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { boardClosedCollectionPath, boardObservationPath, boardOpenSnapshotPath, boardSnapshotPath, createBoardSnapshotCache, STALE_STAGE_MS, STALE_STAGES_REMOVED_STEP } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-24T23:30:00.000Z");
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
type Row = Record<string, unknown>;

function world(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}stale-stages-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = boardSnapshotPath(root, "o", "r");
  mkdirSync(dirname(data), { recursive: true });
  /** A file of ten bytes that was last written `ageMs` before NOW. */
  const leave = (path: string, ageMs: number): string => {
    writeFileSync(path, "0123456789");
    utimesSync(path, (NOW - ageMs) / 1_000, (NOW - ageMs) / 1_000);
    return path;
  };
  const rows: Row[] = [];
  const cache = createBoardSnapshotCache(root, "o", "r", { clock: fixedClock(NOW), log: (step, extra) => void (step === STALE_STAGES_REMOVED_STEP && rows.push(extra ?? {})) });
  return { root, data, leave, rows, cache };
}

const pr: BoardPrRest = { number: 1, url: "https://github.com/o/r/pull/1", state: "MERGED", headRefName: "run-W1-T1-1700000000000", headRefOid: "sha-1", body: "", autoMergeRequest: null, title: "merged 1", updatedAt: "2026-12-24T00:00:00Z" };

async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await sleep(10);
  assert.ok(done(), what);
}

test("W1-T18789 criterion 1: the first commit removes this repository's stage files that nothing wrote to for a day", async (t) => {
  const { root, data, leave, rows, cache } = world(t);
  const kinds = [data, boardOpenSnapshotPath(root, "o", "r"), boardObservationPath(root, "o", "r"), boardClosedCollectionPath(root, "o", "r")];
  const stale = kinds.map((path) => leave(`${path}.tmp-7-${ID}`, STALE_STAGE_MS));
  // The id of a process that runs here: another container's writer can carry the same number.
  stale.push(leave(`${data}.tmp-${process.pid}-${ID}`, 7 * STALE_STAGE_MS));
  assert.equal(cache.commitClosed([pr]), true);
  await until(() => rows.length > 0, "the sweep logged its row");
  assert.deepEqual(stale.filter((path) => existsSync(path)), []);
  assert.deepEqual(rows, [{ repository: "o/r", removed: 5, bytes: 50, failed: 0 }]);
  assert.ok(existsSync(data), "control: the commit published its own file");

  const later = leave(`${data}.tmp-8-${ID}`, STALE_STAGE_MS);
  cache.commitIssues([]);
  await sleep(100);
  assert.ok(existsSync(later), "a cache sweeps once, not at each commit");
});

test("W1-T18789 criterion 2: a stage file younger than a day and every other file stay", async (t) => {
  const { root, data, leave, rows, cache } = world(t);
  const other = boardSnapshotPath(root, "o", "r2");
  const kept = [
    leave(`${data}.tmp-7-${ID}`, STALE_STAGE_MS - 1_000),
    leave(boardOpenSnapshotPath(root, "o", "r"), 9 * STALE_STAGE_MS),
    leave(`${other}.tmp-7-${ID}`, 9 * STALE_STAGE_MS),
    leave(`${data}.tmp-notes`, 9 * STALE_STAGE_MS),
    leave(`${data}.bak`, 9 * STALE_STAGE_MS),
  ];
  const folder = `${data}.tmp-9-${ID}`;
  mkdirSync(folder);
  utimesSync(folder, 1, 1);
  const control = leave(`${data}.tmp-8-${ID}`, STALE_STAGE_MS);
  cache.commitClosed([pr]);
  await until(() => rows.length > 0, "the sweep logged its row");
  assert.equal(existsSync(control), false, "control: the sweep ran");
  assert.deepEqual([...kept, folder].filter((path) => !existsSync(path)), []);
  assert.deepEqual(rows.map((row) => row.removed), [1]);
});

test("W1-T18789 criterion 3: a reader that commits nothing removes nothing", async (t) => {
  const { data, leave, rows, cache } = world(t);
  const stale = leave(`${data}.tmp-7-${ID}`, 9 * STALE_STAGE_MS);
  assert.ok(cache.rows?.(), "control: the cache reads");
  cache.closedSeed?.();
  await sleep(100);
  assert.ok(existsSync(stale));
  assert.deepEqual(rows, []);
});

/** Makes one call of node:fs/promises fail with EPERM for the rest of the test. */
function refuse(t: { after: (fn: () => void) => void }, name: "unlink" | "readdir"): void {
  const real = fs.promises[name];
  t.after(() => void Object.assign(fs.promises, { [name]: real }));
  Object.assign(fs.promises, { [name]: () => Promise.reject(Object.assign(new Error("refused"), { code: "EPERM" })) });
}

for (const [name, what] of [["unlink", "stage file that cannot be removed"], ["readdir", "folder that cannot be listed"]] as const) {
  test(`W1-T18789 criterion 4: a ${what} is counted, and the commit still succeeds`, async (t) => {
    const { data, leave, rows, cache } = world(t);
    const stale = leave(`${data}.tmp-7-${ID}`, STALE_STAGE_MS);
    refuse(t, name);
    assert.equal(cache.commitClosed([pr]), true);
    await until(() => rows.length > 0, "the sweep logged its row");
    assert.deepEqual(rows, [{ repository: "o/r", removed: 0, bytes: 0, failed: 1 }]);
    assert.ok(existsSync(stale) && existsSync(data));
  });
}
