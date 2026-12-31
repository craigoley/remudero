import assert from "node:assert/strict";
import { createHash, Hash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  boardClosedCollectionPath,
  boardClosedRowsDigest,
  boardObservationPath,
  boardSnapshotPath,
  createBoardSnapshotCache,
  createBoardSnapshotReader,
  OPEN_SNAPSHOT_RESAVE_MS,
  type BoardSnapshotIo,
} from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardIssueRest, BoardPrRest } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const clock = fixedClock(Date.UTC(2026, 10, 16));
const chunkBytes = 16 * 1024 * 1024;

function root(t: TestContext): string {
  const dir = fs.mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-snapshot-buffer-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function issue(number: number, title = `issue ${number}`): BoardIssueRest {
  return { number, url: `https://github.com/o/r/issues/${number}`, state: "open", title, updatedAt: clock.iso() };
}

function closed(number: number): BoardPrRest {
  return { number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: `run-W1-T${number}-1`,
    headRefOid: `sha-${number}`, body: `Remudero-Task: W1-T${number}`, title: `pr ${number}`, updatedAt: clock.iso(),
    autoMergeRequest: null };
}

test("W1-T13206 criterion 1: a 4,000-row snapshot is written in bounded chunks with the original bytes", async (t) => {
  const rows = Array.from({ length: 4_000 }, (_, i) => issue(i + 1, `issue ${i + 1} ${"界".repeat(1_400)}`));
  const dir = root(t);
  const lengths: number[] = [];
  const buffers = new Set<ArrayBufferLike>();
  let syncs = 0;
  const io: BoardSnapshotIo = {
    stat(path) {
      const st = fs.statSync(path);
      return { size: st.size, isFile: st.isFile(), mtimeMs: st.mtimeMs, ino: st.ino };
    },
    mkdir: (path, mode) => fs.mkdirSync(path, { recursive: true, mode }),
    openRead: (path) => fs.openSync(path, "r"),
    openWrite: (path, mode) => fs.openSync(path, "wx", mode),
    read: (fd, buffer, offset, length) => fs.readSync(fd, buffer, offset, length, null),
    write(fd, buffer, offset, length) {
      lengths.push(length);
      buffers.add(buffer.buffer);
      return fs.writeSync(fd, buffer, offset, length);
    },
    fsync(fd) { syncs++; fs.fsyncSync(fd); },
    close: fs.closeSync,
    rename: fs.renameSync,
    unlink: fs.unlinkSync,
  };
  assert.equal(createBoardSnapshotCache(dir, "o", "r", { clock, io }).commitIssues(rows), true);

  // The original per-record writer serialized these records in this order, with a newline after each one.
  const records = [
    { type: "board-snapshot", schema: 1, repository: "o/r", channels: {
      closed: { complete: false, count: 0 }, issues: { complete: true, count: rows.length },
    } },
    ...rows.map((row) => ({ type: "issues", row })),
    { type: "complete", schema: 1, repository: "o/r", counts: { closed: 0, issues: rows.length } },
  ];
  const original = Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  assert.ok(original.length > chunkBytes, "fixture crosses a chunk boundary");
  assert.deepEqual(fs.readFileSync(boardSnapshotPath(dir, "o", "r")), original);
  assert.ok(lengths.length <= 4, `expected at most four writes, got ${lengths.length}`);
  assert.ok(lengths.every((length) => length <= chunkBytes));
  assert.equal(buffers.size, 1);
  assert.equal(syncs, 1);

  const behind = root(t);
  const open = fs.promises.open.bind(fs.promises);
  let written!: () => void;
  const committed = new Promise<void>((resolve) => { written = resolve; });
  const asyncLengths: number[] = [];
  t.mock.method(fs.promises, "open", async (...args: Parameters<typeof fs.promises.open>) => {
    const handle = await open(...args);
    const write = handle.write.bind(handle);
    t.mock.method(handle, "write", async (buffer: Buffer, offset: number, length: number) => {
      asyncLengths.push(length);
      return write(buffer, offset, length);
    });
    return handle;
  });
  const cache = createBoardSnapshotCache(behind, "o", "r", { clock, writeBehind: true, log(event) {
    if (event === "board_snapshot.committed" || event === "board_snapshot.commit_refused") written();
  } });
  assert.equal(cache.commitIssues(rows), true);
  assert.deepEqual(asyncLengths, []);
  await committed;
  assert.deepEqual(fs.readFileSync(boardSnapshotPath(behind, "o", "r")), original);
  assert.deepEqual(asyncLengths, lengths);
});

test("W1-T13206 criterion 2: a version-matched closed map reuses the digest and a changed commit hashes once", (t) => {
  const dir = root(t);
  const cache = createBoardSnapshotCache(dir, "o", "r", { clock });
  const rows = [closed(1), closed(2)];
  const receiptPath = boardClosedCollectionPath(dir, "o", "r");
  const record = (): string => {
    cache.recordClosedAttempt?.({ ok: true, persisted: true });
    return JSON.parse(fs.readFileSync(receiptPath, "utf8")).rowsDigest;
  };
  const hashUpdate = t.mock.method(Hash.prototype, "update");
  const digestPasses = () => hashUpdate.mock.calls.filter(({ arguments: [data] }) =>
    typeof data === "string" && /^1:[a-f0-9]{64}\n$/.test(data)).length;

  assert.equal(cache.commitClosed(rows), true);
  const original = record();
  assert.equal(digestPasses(), 1);
  assert.equal(cache.commitClosed(rows.map((row) => ({ ...row }))), true);
  assert.equal(record(), original);
  assert.equal(digestPasses(), 1);

  const held = cache.rows?.().closed;
  assert.equal(cache.commitClosed([...rows, closed(3)]), true);
  assert.equal(cache.commitClosed(rows), true);
  assert.notEqual(cache.rows?.().closed, held);
  assert.equal(record(), original);
  assert.equal(digestPasses(), 1, "a replacement map with the original versions and rows reused the digest");

  const changed = [{ ...rows[0]!, updatedAt: fixedClock(clock.now() + 1_000).iso(), title: "edited" }, rows[1]!];
  assert.equal(cache.commitClosed(changed), true);
  const next = record();
  assert.notEqual(next, original);
  assert.equal(record(), next);
  assert.equal(digestPasses(), 2);
  assert.equal(next, boardClosedRowsDigest(changed));

  // A row can return after an omitted fetch with a different title within the same timestamp second.
  const retitled = [{ ...changed[0]!, title: "edited again" }, changed[1]!];
  assert.equal(cache.commitClosed(changed.slice(1)), true);
  assert.equal(cache.commitClosed(retitled), true);
  assert.equal(record(), boardClosedRowsDigest(retitled));
});

test("W1-T13206 criterion 3: the observation identity matches the file and the reader recovers every row", (t) => {
  const dir = root(t);
  let now = clock.now();
  const cache = createBoardSnapshotCache(dir, "o", "r", { clock: {
    now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString(),
  } });
  const closedRows = [closed(3), closed(1), closed(2)];
  const issueRows = [issue(5), issue(4, "résumé")];
  assert.equal(cache.commitClosed(closedRows), true);
  assert.equal(cache.commitIssues(issueRows), true);
  now += OPEN_SNAPSHOT_RESAVE_MS;
  assert.equal(cache.commitClosed(closedRows), true);
  const path = boardSnapshotPath(dir, "o", "r");
  const observation = JSON.parse(fs.readFileSync(boardObservationPath(dir, "o", "r"), "utf8"));
  assert.deepEqual(observation.snapshot, { sha256: createHash("sha256").update(fs.readFileSync(path)).digest("hex"),
    bytes: fs.statSync(path).size });
  const reader = createBoardSnapshotReader({ clock: fixedClock(now) });
  const read = reader(dir, "o", "r");
  assert.deepEqual([...read.closed!.values()], closedRows);
  assert.deepEqual([...read.issues!.values()], issueRows);
  assert.equal(read.closedObservedAt, observation.observedAt);
});
