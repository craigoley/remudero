/**
 * W1-T18903: a thread that only reads a board snapshot kept each row's raw line beside the parsed row, for a commit it
 * never makes, and parsed a full second copy of every row when the file changed. MEASURED 2026-12-25 on 24,892 rows of
 * the size core has: 182 MiB per thread at rest and 355 MiB while the old and the new copy were both held.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createBoardSnapshotCache, createBoardSnapshotReader, type SharedBoardSnapshotRows } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import { snapshotGithub } from "#src/lib/now-view.js";
import type { BoardIssueRest, BoardPrRest } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const STAMP = new Date(Date.now() - 60_000).toISOString();
const MIB = 2 ** 20;
const pr = (number: number, title = `pr ${number}`): BoardPrRest => ({
  number, url: `https://github.com/o/r/pull/${number}`, state: "MERGED", headRefName: `run-W1-T${number}-1`, headRefOid: `sha-${number}`,
  body: `Remudero-Task: W1-T${number}\n${`line of ${number} `.repeat(200)}`, title, autoMergeRequest: null, updatedAt: STAMP,
});
const issue = (number: number, state = "OPEN"): BoardIssueRest => ({ number, url: `https://github.com/o/r/issues/${number}`, state, title: `issue ${number}`, updatedAt: STAMP });
const prs = (count: number): BoardPrRest[] => Array.from({ length: count }, (_, i) => pr(i + 1));

function root(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-reader-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(dir: string, closed: BoardPrRest[], issues: BoardIssueRest[]): void {
  const cache = createBoardSnapshotCache(dir, "o", "r");
  assert.equal(cache.commitClosed(closed), true);
  assert.equal(cache.commitIssues(issues), true);
}
/** Turns first, so a finished commit's own promises let go; then a full collection. */
async function collect(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
}
/** Bytes that buffers outside the V8 heap hold because of what `make` returns. */
async function bufferBytes(make: () => unknown): Promise<number> {
  await collect();
  const before = process.memoryUsage().arrayBuffers;
  const held = make();
  await collect();
  const after = process.memoryUsage().arrayBuffers;
  assert.ok(held);
  return after - before;
}

test("W1-T18903 criterion 1: a reader holds the rows and none of the file's bytes", async (t) => {
  const dir = root(t);
  write(dir, prs(3_000), [issue(1)]);
  const writer = await bufferBytes(() => createBoardSnapshotCache(dir, "o", "r", { writeBehind: true }));
  assert.ok(writer > 5 * MIB, `positive control: a cache that writes behind its caller holds its lines (${writer} bytes)`);
  const read = createBoardSnapshotReader();
  let rows: SharedBoardSnapshotRows | undefined;
  const reader = await bufferBytes(() => (rows = read(dir, "o", "r")));
  assert.equal(rows!.closed!.size, 3_000);
  assert.ok(reader < MIB, `the reader holds no lines (${reader} bytes)`);
});

test("W1-T18903 criterion 2: after a change of the file the reader keeps each unchanged row's object and takes the changed ones", (t) => {
  const dir = root(t);
  write(dir, prs(5), [issue(1), issue(2)]);
  const read = createBoardSnapshotReader();
  const first = read(dir, "o", "r");
  write(dir, [pr(1), pr(2, "renamed"), pr(3), { ...pr(4), mergedAt: STAMP }, pr(6)], [issue(1), issue(2, "CLOSED"), issue(3)]);
  const second = read(dir, "o", "r");
  assert.notEqual(second, first, "the change was read");
  for (const n of [1, 3]) assert.equal(second.closed!.get(n), first.closed!.get(n), `row ${n} did not change`);
  assert.equal(second.issues!.get(issue(1).url), first.issues!.get(issue(1).url));
  assert.equal(second.closed!.get(2)!.title, "renamed");
  assert.equal(second.closed!.get(4)!.mergedAt, STAMP);
  assert.equal(second.closed!.has(5), false, "a row that left the file is gone");
  assert.equal(second.issues!.get(issue(2).url)!.state, "CLOSED");
  assert.deepEqual(second, createBoardSnapshotReader()(dir, "o", "r"), "the answer is the one a first read gives");
  assert.equal(first.closed!.get(2)!.title, "pr 2", "the earlier answer did not change");
});

test("W1-T18903 criterion 3: the reader lets go of earlier versions of the board", async (t) => {
  const dir = root(t);
  write(dir, prs(3), []);
  const read = createBoardSnapshotReader();
  // A function of its own, so no row stays in this test's frame.
  const versionNow = (): WeakRef<object> => new WeakRef(read(dir, "o", "r").closed!.get(2)!);
  const earlier: WeakRef<object>[] = [];
  for (let i = 0; i < 3; i++) {
    earlier.push(versionNow());
    // A commit takes a changed row by its newer updatedAt.
    write(dir, [pr(1), { ...pr(2, `title ${i}`), updatedAt: new Date(Date.parse(STAMP) + (i + 1) * 1_000).toISOString() }, pr(3)], []);
  }
  const newest = versionNow();
  assert.equal(read(dir, "o", "r").closed!.get(2)!.title, "title 2", "every version was written and read");
  await collect();
  assert.notEqual(newest.deref(), undefined, "positive control: the row the reader holds is still there");
  assert.deepEqual(earlier.map((ref) => ref.deref() === undefined), [true, true, true]);
});

/** The rows of the fixture that `fn` turns into text: a pull request by its number, an issue by its address. */
function textedRows(t: { mock: { method: typeof import("node:test").mock.method } }, fn: () => void): Array<number | string> {
  const spy = t.mock.method(JSON, "stringify");
  try {
    fn();
    return spy.mock.calls.flatMap((call) => {
      const value = call.arguments[0] as { number?: unknown; headRefOid?: unknown; url?: unknown } | null;
      if (typeof value?.number !== "number" || typeof value.url !== "string") return [];
      return [typeof value.headRefOid === "string" ? value.number : value.url];
    });
  } finally {
    spy.mock.restore();
  }
}

test("W1-T18903 criterion 4: a new observation time alone rebuilds nothing, and a changed file hashes only its changed rows", (t) => {
  const dir = root(t);
  write(dir, prs(50), [issue(1), issue(2)]);
  const read = createBoardSnapshotReader({ clock: fixedClock(Date.now() + 20 * 60_000) });
  const gateway = () => snapshotGithub(dir, "o", "r", undefined, { read });
  let first: ReturnType<typeof gateway> | undefined;
  assert.equal(textedRows(t as never, () => (first = gateway())).length, 52, "positive control: the first read hashes every row");

  const seenBefore = read(dir, "o", "r").closedObservedAt;
  // An unchanged complete read in serve, minutes later: only the observation beside the file moves.
  assert.equal(createBoardSnapshotCache(dir, "o", "r", { clock: fixedClock(Date.now() + 10 * 60_000) }).commitClosed(prs(50)), true);
  assert.notEqual(read(dir, "o", "r").closedObservedAt, seenBefore, "positive control: the observation moved");
  let observed: ReturnType<typeof gateway> | undefined;
  assert.deepEqual(textedRows(t as never, () => (observed = gateway())), []);
  assert.equal(observed!.github, first!.github, "the gateway and its index are kept");
  assert.equal(observed!.content, first!.content);

  write(dir, [...prs(50), pr(51)], [issue(1), { ...issue(2, "CLOSED"), updatedAt: new Date(Date.parse(STAMP) + 1_000).toISOString() }]);
  let changed: ReturnType<typeof gateway> | undefined;
  assert.deepEqual(textedRows(t as never, () => (changed = gateway())), [51, issue(2).url]);
  assert.notEqual(changed!.content, first!.content);
  assert.notEqual(changed!.github, first!.github);
  assert.equal(changed!.content, snapshotGithub(dir, "o", "r", undefined, { read: createBoardSnapshotReader() }).content, "a first read of the same file gives the same content");
});

test("W1-T18903: a thread that gave its snapshots back reads no file again while a view keeps the gateway", async (t) => {
  const dir = root(t);
  write(dir, prs(3), [issue(1)]);
  const loads: string[] = [];
  const read = createBoardSnapshotReader({ log: (event) => { if (event === "board_snapshot.loaded") loads.push(event); } });
  const gateway = () => snapshotGithub(dir, "o", "r", undefined, { read }).github;
  const first = gateway();
  assert.equal(createBoardSnapshotCache(dir, "o", "r", { clock: fixedClock(Date.now() + 10 * 60_000) }).commitClosed(prs(3)), true);
  assert.equal(gateway(), first, "the observation alone moved");
  read.release();
  await collect();
  assert.equal(gateway(), first);
  assert.equal(loads.length, 1);
});
