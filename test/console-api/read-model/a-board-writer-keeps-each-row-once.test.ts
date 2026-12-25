/**
 * W1-T18935: a board cache that commits kept every row's serialized line beside the row, for its next write. MEASURED
 * 2026-12-25 on 24,892 rows of the size core has: 60 MiB outside the heap for each cache, and core's daemon has two.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { boardSnapshotPath, createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardIssueRest, BoardPrRest } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const STAMP = new Date(Date.now() - 60_000).toISOString();
const clock = fixedClock(Date.now());
const MIB = 2 ** 20;
const pr = (number: number, title = `pr ${number}`, updatedAt = STAMP): BoardPrRest => ({
  number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: `run-W1-T${number}-1`, headRefOid: `sha-${number}`,
  body: `Remudero-Task: W1-T${number}\n${`line of ${number} `.repeat(200)}`, title, autoMergeRequest: null, updatedAt,
});
const issue: BoardIssueRest = { number: 1, url: "https://github.com/o/r/issues/1", state: "OPEN", title: "issue 1", updatedAt: STAMP };
const prs = (count: number): BoardPrRest[] => Array.from({ length: count }, (_, i) => pr(i + 1));

function root(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-writer-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Bytes that buffers outside the V8 heap hold, after a full collection. */
async function bufferBytes(): Promise<number> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
  return process.memoryUsage().arrayBuffers;
}

test("W1-T18935: a cache that writes on its caller's turn keeps no copy of the file, after a load and after a write", async (t) => {
  const dir = root(t);
  createBoardSnapshotCache(dir, "o", "r", { clock }).commitClosed(prs(3_000));
  const before = await bufferBytes();
  const cache = createBoardSnapshotCache(dir, "o", "r", { clock });
  const loaded = (await bufferBytes()) - before;
  assert.ok(loaded < MIB, `the load leaves no lines (${loaded} bytes)`);
  const rows = prs(3_000);
  rows[7] = pr(8, "renamed", clock.iso());
  assert.equal(cache.commitClosed(rows), true);
  const written = (await bufferBytes()) - before;
  assert.ok(written < MIB, `the write leaves no lines (${written} bytes)`);
  assert.equal(cache.closedSeed()?.get(8)?.title, "renamed", "and the rows are still held");
  const behind = createBoardSnapshotCache(dir, "o", "r", { clock, writeBehind: true });
  const kept = (await bufferBytes()) - before;
  assert.ok(kept > 5 * MIB, `positive control: serve's cache still holds its lines (${kept} bytes)`);
  assert.equal(behind.closedSeed()?.size, 3_000);
});

test("W1-T18935: the file has the same bytes whether the lines were kept or made again", async (t) => {
  const plain = root(t), behind = root(t);
  let settle = (): void => {};
  const written = new Promise<void>((resolve) => { settle = resolve; });
  let blocks: readonly Buffer[] = [];
  const keeps = createBoardSnapshotCache(behind, "o", "r", { clock, writeBehind: { write: async (_stage, _path, lines) => { blocks = lines; settle(); } } });
  const makes = createBoardSnapshotCache(plain, "o", "r", { clock });
  const changed = prs(50);
  changed[7] = pr(8, "renamed", clock.iso());
  for (const cache of [keeps, makes]) {
    assert.equal(cache.commitClosed(prs(50)), true);
    assert.equal(cache.commitIssues([issue]), true);
    assert.equal(cache.commitClosed(changed), true);
  }
  await written;
  assert.deepEqual(readFileSync(boardSnapshotPath(plain, "o", "r")), Buffer.concat(blocks));
});

test("W1-T18935: a row refused while the file is written leaves the earlier file and no stage file", (t) => {
  const dir = root(t);
  const reasons: unknown[] = [];
  assert.equal(createBoardSnapshotCache(dir, "o", "r", { clock }).commitClosed(prs(3)), true);
  const path = boardSnapshotPath(dir, "o", "r");
  const earlier = readFileSync(path);
  const small = createBoardSnapshotCache(dir, "o", "r", { clock, bounds: { maxBytes: earlier.length + 100 },
    log: (event, extra) => { if (event === "board_snapshot.commit_refused") reasons.push(extra?.reason); } });
  assert.equal(small.commitClosed(prs(4)), false);
  assert.deepEqual(reasons, ["oversized"]);
  assert.deepEqual(readFileSync(path), earlier);
  assert.deepEqual(readdirSync(dirname(path)).filter((name) => name.includes(".tmp-")), []);
  assert.equal(small.closedSeed()?.size, 3, "memory keeps what the file has");
});
