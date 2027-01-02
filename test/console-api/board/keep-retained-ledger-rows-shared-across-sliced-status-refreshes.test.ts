import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import { createLedgerLinesReader, readLedgerLines, type LedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T20695 criterion 1: an append refresh shares the retained prefix and returns the full-read rows", (t) => {
  const prefix = Array.from({ length: 4096 }, (_, n) => ({ n }));
  const ledger = writeLedger(prefix, { scope: t });
  const read = createLedgerLinesReader(ledger.path);
  const before = read();
  assert.equal(before.length, prefix.length);

  const retained = before[0];
  const appends: Array<{ storage: unknown[]; rows: unknown[] }> = [];
  const push = Array.prototype.push;
  const iterate = Array.prototype[Symbol.iterator];
  let sweptPrefix = false;
  Array.prototype.push = function (this: unknown[], ...values: unknown[]) {
    if (this[0] === retained) appends[appends.length] = { storage: this, rows: values };
    return Reflect.apply(push, this, values);
  };
  Array.prototype[Symbol.iterator] = function (this: unknown[]) {
    if (this[0] === retained) sweptPrefix = true;
    return iterate.call(this);
  };
  let first: LedgerLines, second: LedgerLines;
  try {
    ledger.append([{ n: prefix.length }]);
    first = read();
    ledger.append([{ n: prefix.length + 1 }]);
    second = read();
  } finally {
    Array.prototype.push = push;
    Array.prototype[Symbol.iterator] = iterate;
  }

  assert.equal(sweptPrefix, false, "refresh construction leaves the prefix unvisited");
  assert.deepEqual(appends.map(append => append.rows), [[{ n: prefix.length }], [{ n: prefix.length + 1 }]]);
  assert.equal(appends[1]!.storage, appends[0]!.storage, "both appends reuse the same retained storage");
  assert.equal(first[0], retained);
  assert.equal(second[0], retained);
  assert.deepEqual(before, prefix, "an earlier snapshot keeps its length and rows");
  assert.deepEqual(first, [...prefix, { n: prefix.length }]);
  // ledger-read-intent: live
  assert.deepEqual(second, readLedgerLines(ledger.path));
});

// The compiler checks this function. The test never executes the attempted writes.
type Row = ReturnType<ReturnType<typeof createLedgerLinesReader>>[number];
type Detail = Extract<Row["detail"], Record<string, unknown>>;
function rejectedMutations(detail: Detail, items: Extract<Detail["items"], readonly unknown[]>) {
  const original = detail.items;
  const [first] = items;
  // @ts-expect-error A nested row object has a readonly index signature.
  detail.items = original;
  // @ts-expect-error A nested row array has a readonly index signature.
  items[0] = first;
}

test("W1-T20740 criterion 1: nested ledger row values are typed readonly", () => {
  const compiler = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
  const checked = spawnSync(process.execPath, [
    compiler, "--ignoreConfig", "--noEmit", "--strict", "--skipLibCheck", "--esModuleInterop", "--resolveJsonModule",
    "--module", "nodenext", "--target", "ES2022", "--lib", "ES2023,DOM", fileURLToPath(import.meta.url),
  ], { encoding: "utf8", timeout: 60_000 });
  assert.ifError(checked.error);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
});

test("W1-T20740 criterion 2: ledger snapshots remain deeply immutable and isolated", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([{ n: 1, detail: { values: ["original"] } }], { scope: t });
  const read = createLedgerLinesReader(ledger.path);
  const same = (torn: number, present = true): LedgerLines => {
    const lines = read();
    // ledger-read-intent: live
    const full = readLedgerLines(ledger.path);
    assert.deepEqual(lines, full);
    assert.deepEqual([lines.torn, lines.present], [full.torn, full.present]);
    assert.deepEqual([lines.torn, lines.present], [torn, present]);
    assert.deepEqual(Object.keys(lines), lines.map((_, i) => String(i)));
    return lines;
  };

  appendFileSync(ledger.path, 'broken\n{"n":');
  const damaged = same(2);
  appendFileSync(ledger.path, "2}");
  const pending = same(1);
  same(1);
  appendFileSync(ledger.path, "\n");
  ledger.append([{ n: 3 }]);
  const appended = same(1);
  assert.equal(appended[1], pending[1], "a parsed final row survives the arrival of its newline");
  assert.deepEqual([damaged.length, damaged.torn, pending.length, pending.torn], [1, 2, 2, 1]);
  assert.deepEqual([...appended].map(row => row.n), [1, 2, 3]);
  assert.deepEqual(appended.filter((row, i, lines) => lines === appended && i > 0 && row.n), [{ n: 2 }, { n: 3 }]);
  assert.deepEqual(appended.flatMap(row => row.n === 2 ? [row.n, row.n] : row.n), [1, 2, 2, 3]);

  assert.equal(Reflect.set(appended[0]!.detail as object, "values", ["changed"]), false);
  assert.equal(Reflect.set((appended[0]!.detail as { values: string[] }).values, "0", "changed"), false);
  appended.splice(0, 1, { n: 9 });
  assert.deepEqual(appended.map(row => row.n), [9, 2, 3]);
  appended.length = 0;
  Object.defineProperty(appended, "torn", { value: 99 });
  assert.deepEqual(same(1).map(row => row.n), [1, 2, 3]);

  const editable = read();
  assert.throws(() => Reflect.apply(editable.filter, editable, [null]), TypeError);
  assert.throws(() => Reflect.apply(editable.flatMap, editable, [null]), TypeError);
  const cursor = editable[Symbol.iterator]();
  assert.equal(cursor.next().value, editable[0]);
  assert.deepEqual(editable.filter((row, i) => {
    if (i === 0) Reflect.deleteProperty(editable, "1");
    return row.n;
  }).map(row => row.n), [1, 3]);
  assert.deepEqual([...cursor], [undefined, editable[2]]);
  assert.equal(Object.freeze(read()).length, 3);
  assert.equal(Object.setPrototypeOf(read(), null).length, 3);

  renameSync(ledger.path, `${ledger.path}.old`);
  same(0, false);
  writeFileSync(ledger.path, "");
  same(0);
  ledger.append([{ n: 4 }]);
  same(0);
  rmSync(ledger.path);
  same(0, false);
  mkdirSync(ledger.path);
  assert.throws(read, { code: "EISDIR" });
  rmSync(ledger.path, { recursive: true });
  const anchoredRows = [{ n: 5 }, { payload: "x".repeat(128) }];
  ledger.append(anchoredRows);
  same(0);
  const stamp = statSync(ledger.path);
  writeFileSync(ledger.path, `${JSON.stringify({ n: 6 })}\n${JSON.stringify(anchoredRows[1])}\n`);
  utimesSync(ledger.path, stamp.atime, new Date(stamp.mtimeMs - 1000));
  same(0);
  assert.deepEqual(pending.map(row => row.n), [1, 2]);
});

function assertTornCount(path: string, read: ReturnType<typeof createLedgerLinesReader>, torn: number) {
  const incremental = read();
  // ledger-read-intent: live
  const shared = readLedgerLines(path);
  // ledger-read-intent: live
  const whole = readLedgerLines(path, undefined, () => {});
  assert.deepEqual([incremental.torn, shared.torn, whole.torn], [torn, torn, torn]);
  return { incremental, shared };
}

test("W1-T20747 criterion 1: a warm shared read counts an in-flight partial line as torn like a whole-file read", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([{ n: 1 }], { scope: t });
  readLiveLedgerRows(ledger.path);
  // ledger-read-intent: live
  const read = createLedgerLinesReader(ledger.path);

  appendFileSync(ledger.path, '{"n":');
  assertTornCount(ledger.path, read, 1);
  assertTornCount(ledger.path, read, 1);
});

test("W1-T20747 criterion 2: a complete torn line is counted once across warm and whole-file reads", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([{ n: 1 }], { scope: t });
  readLiveLedgerRows(ledger.path);
  // ledger-read-intent: live
  const read = createLedgerLinesReader(ledger.path);

  appendFileSync(ledger.path, '{"n":');
  const pending = assertTornCount(ledger.path, read, 1);
  appendFileSync(ledger.path, "\n");
  assertTornCount(ledger.path, read, 1);
  assertTornCount(ledger.path, read, 1);
  ledger.append([{ n: 2 }]);
  assertTornCount(ledger.path, read, 1);
  assert.equal(pending.incremental.torn, 1);
});

test("W1-T20747 criterion 3: completing an in-flight line leaves torn at the complete torn lines alone", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([{ n: 1 }], { scope: t });
  readLiveLedgerRows(ledger.path);
  // ledger-read-intent: live
  const read = createLedgerLinesReader(ledger.path);

  appendFileSync(ledger.path, 'broken\n{"n":');
  const pending = assertTornCount(ledger.path, read, 2);
  appendFileSync(ledger.path, "2}\n");
  const { incremental, shared } = assertTornCount(ledger.path, read, 1);
  assert.deepEqual([...incremental], [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(shared, [{ n: 1 }, { n: 2 }]);
  assertTornCount(ledger.path, read, 1);
  assert.equal(pending.incremental.torn, 2);
});

test("W1-T20747 criterion 4: a warm read over no new bytes returns the shared row objects", (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([{ n: 1 }, { n: 2 }], { scope: t });
  readLiveLedgerRows(ledger.path);
  // ledger-read-intent: live
  const read = createLedgerLinesReader(ledger.path);

  appendFileSync(ledger.path, '{"n":');
  const kept = readLiveLedgerRows(ledger.path);
  const { incremental, shared } = assertTornCount(ledger.path, read, 1);
  assert.equal(incremental.length, kept.length);
  assert.equal(shared.length, kept.length);
  for (const [i, row] of kept.entries()) {
    assert.equal(incremental[i], row);
    assert.equal(shared[i], row);
  }
});
