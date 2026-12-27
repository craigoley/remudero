import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  boardOpenSnapshotPath, boardSnapshotPath, createBoardSnapshotCache, createBoardSnapshotReader, STALE_STAGES_REMOVED_STEP,
} from "#src/lib/board-snapshot-cache.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-superseded-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = boardSnapshotPath(root, "o", "r");
  const dir = dirname(path);
  const sweepRows: Record<string, unknown>[] = [];
  const log = (event: string, extra?: Record<string, unknown>) => {
    if (event === STALE_STAGES_REMOVED_STEP && extra) sweepRows.push(extra);
  };
  mkdirSync(dir, { recursive: true });
  return { root, path, dir, log, sweepRows };
}

function leaveStage(path: string, mtime: number, body = "partial") {
  const stage = `${path}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(stage, body);
  utimesSync(stage, mtime, mtime);
  return stage;
}

async function waitFor(done: () => boolean) {
  for (let attempt = 0; attempt < 200 && !done(); attempt++) await sleep(10);
  assert.ok(done(), "the first publish started cleanup");
}

test("W1-T17787 criterion 1: a first publish sweeps every earlier stage in both write modes", async (t) => {
  for (const writeBehind of [false, true]) {
    await t.test(writeBehind ? "write behind" : "synchronous", async (t) => {
      const { root, path, log, sweepRows } = fixture(t);
      const old = Date.now() / 1_000 - 60;
      const stages = [leaveStage(path, old), leaveStage(path, old - 10)];
      const cache = createBoardSnapshotCache(root, "o", "r", { log, writeBehind });
      assert.equal(cache.commitClosed([]), true);
      await waitFor(() => sweepRows.length === 1);
      assert.ok(statSync(path).mtimeMs > old * 1_000);
      assert.deepEqual(stages.filter(existsSync), []);
    });
  }
});

test("W1-T17787 criterion 2: newer and equal stages, a peer's stage, and live files stay", async (t) => {
  const { root, path, log, sweepRows } = fixture(t);
  const publishedAt = Math.floor(Date.now() / 1_000) - 60;
  const oldStage = leaveStage(path, publishedAt - 1);
  const newer = leaveStage(path, publishedAt + 1);
  const equal = leaveStage(path, publishedAt);
  const other = boardSnapshotPath(root, "o", "peer");
  const otherStage = leaveStage(other, publishedAt - 1);
  const liveOpen = boardOpenSnapshotPath(root, "o", "r");
  const cache = createBoardSnapshotCache(root, "o", "r", { log });
  assert.equal(cache.commitOpen!([], Date.now()), true);
  const openContents = fs.readFileSync(liveOpen);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    utimesSync(from, publishedAt, publishedAt);
    rename(from, to);
  });

  assert.equal(cache.commitIssues([]), true);
  await waitFor(() => sweepRows.length === 1);
  assert.equal(statSync(path).mtimeMs, publishedAt * 1_000);
  assert.equal(existsSync(oldStage), false);
  assert.ok([newer, equal, otherStage].every(existsSync));
  assert.deepEqual(fs.readFileSync(liveOpen), openContents);
  const reader = createBoardSnapshotReader();
  const leftAfterSweep = leaveStage(path, publishedAt - 2);
  assert.equal(reader(root, "o", "r").issues?.size, 0);
  assert.ok(existsSync(leftAfterSweep));
});

test("W1-T17787 criterion 3: the completed publish survives a removal failure and reports cleanup totals", async (t) => {
  const { root, path, dir, log, sweepRows } = fixture(t);
  const old = Date.now() / 1_000 - 60;
  const removed = leaveStage(path, old, "first");
  const alsoRemoved = leaveStage(path, old, "second");
  const refused = leaveStage(path, old);
  const unlink = fs.promises.unlink;
  const denied = Object.assign(new Error("permission denied"), { code: "EPERM" });
  t.mock.method(fs.promises, "unlink", async (candidate: string) => {
    if (candidate === refused) throw denied;
    await unlink(candidate);
  });

  const readdir = fs.promises.readdir;
  let continueListing!: () => void;
  const listingGate = new Promise<void>((resolve) => { continueListing = resolve; });
  let closedAtListing: number | undefined;
  let listingStarted = false;
  t.mock.method(fs.promises, "readdir", async (candidate: string) => {
    if (candidate === dir) {
      closedAtListing = createBoardSnapshotReader()(root, "o", "r").closed?.size;
      listingStarted = true;
      await listingGate;
    }
    return readdir(candidate);
  });
  const cache = createBoardSnapshotCache(root, "o", "r", { log, writeBehind: true });
  try {
    assert.equal(cache.commitClosed([]), true);
    await waitFor(() => listingStarted);
    assert.equal(closedAtListing, 0, "listing began after publishing the snapshot");
    assert.deepEqual(sweepRows, []);
    assert.ok(existsSync(removed));
  } finally {
    continueListing();
  }
  await waitFor(() => sweepRows.length === 1);
  assert.deepEqual(sweepRows, [{ repository: "o/r", removed: 2, bytes: 11, failed: 1,
    failures: [{ path: refused, reason: String(denied) }] }]);
  assert.ok(existsSync(path) && existsSync(refused));
  assert.equal([removed, alsoRemoved].some(existsSync), false);
});

test("a failed rename leaves the first sweep for the successful retry, even if listing then fails", async (t) => {
  const { root, path, dir, log, sweepRows } = fixture(t);
  const stale = leaveStage(path, Date.now() / 1_000 - 60);
  const renameMock = t.mock.method(fs, "renameSync", () => { throw new Error("rename failed"); });
  const denied = Object.assign(new Error("listing failed"), { path: dir, code: "EACCES" });
  const list = t.mock.method(fs.promises, "readdir", async () => { throw denied; });
  const stderr = t.mock.method(console, "error", () => {});
  const cache = createBoardSnapshotCache(root, "o", "r", { log(event, extra) {
    log(event, extra);
    if (event === STALE_STAGES_REMOVED_STEP) throw new Error("ledger unavailable");
  } });

  assert.equal(cache.commitClosed([]), false);
  assert.equal(list.mock.callCount(), 0);
  assert.ok(existsSync(stale));
  renameMock.mock.restore();
  assert.equal(cache.commitClosed([]), true);
  assert.equal(createBoardSnapshotReader()(root, "o", "r").closed?.size, 0);
  await waitFor(() => sweepRows.length === 1);
  assert.deepEqual(sweepRows, [{ repository: "o/r", removed: 0, bytes: 0, failed: 1,
    failures: [{ path: dir, reason: String(denied) }] }]);
  assert.deepEqual(stderr.mock.calls[0]?.arguments, [`${STALE_STAGES_REMOVED_STEP}: logging failed: Error: ledger unavailable`, sweepRows[0]]);
  assert.equal(cache.commitIssues([]), true);
  assert.equal(list.mock.callCount(), 1);
  assert.ok(existsSync(stale));
});
