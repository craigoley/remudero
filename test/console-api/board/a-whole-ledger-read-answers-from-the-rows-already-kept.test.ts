// The daemon keeps the live ledger's rows and reads only what was appended, while dozens of its steps still read and
// parsed the whole file for one answer: about 64 seconds of its main loop's CPU in an hour on 2026-12-27.
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const row = (n: number): string => `${JSON.stringify({ ts: new Date(1_798_000_000_000 + n).toISOString(), step: "run.start", run_id: `r${n}`, nested: { n } })}\n`;
/** What a process that keeps no rows reads: given its own file system, the reader always opens the file. */
const ownRead = (path: string) => readLedgerLines(path, { existsSync: fs.existsSync, readFileSync: (file) => readFileSync(file, "utf8") });

/** The times `work` read the whole of `path`. */
function wholeReads(t: TestContext, path: string, work: () => void): number {
  const real = fs.readFileSync;
  let whole = 0;
  const watched = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof real>) => {
    if (args[0] === path) whole++;
    return Reflect.apply(real, fs, args);
  });
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    watched.mock.restore();
    syncBuiltinESMExports();
  }
  return whole;
}

test("a whole-ledger read answers from the rows this process already keeps", (t) => {
  const path = join(ownedFixtureDir(t, "kept-rows").dir, "ledger.ndjson");
  writeFileSync(path, row(1) + row(2));
  assert.equal(wholeReads(t, path, () => { assert.equal(readLedgerLines(path).length, 2); }), 1, "control: with no kept rows the file is read");

  const kept = readLiveLedgerRows(path);
  appendFileSync(path, row(3));
  let lines: ReturnType<typeof readLedgerLines> | undefined;
  assert.equal(wholeReads(t, path, () => { lines = readLedgerLines(path); }), 0);
  assert.deepEqual([...lines!], [...ownRead(path)], "the row appended since is in the answer");
  assert.equal(lines![0], kept[0], "the rows are the kept ones");

  lines!.length = 0;
  assert.equal(readLedgerLines(path).length, 3, "the list is the caller's own");
});

test("an answer from kept rows says what a read of the file says of torn lines, a rotation and a missing file", (t) => {
  t.mock.method(console, "error", () => {});
  const { dir } = ownedFixtureDir(t, "kept-rows-meta");
  const path = join(dir, "ledger.ndjson");
  writeFileSync(path, row(1));
  readLiveLedgerRows(path);
  const same = (label: string, torn: number, present: boolean): void => {
    const [got, want] = [readLedgerLines(path), ownRead(path)];
    assert.deepEqual([...got], [...want], label);
    assert.deepEqual([got.torn, got.present], [want.torn, want.present], label);
    assert.deepEqual([got.torn, got.present], [torn, present], label);
  };
  same("no torn line", 0, true);
  appendFileSync(path, `{"torn\n${row(2)}{"torn again\n`);
  same("two torn lines", 2, true);
  appendFileSync(path, row(3).trimEnd());
  same("a last line without its newline", 2, true);
  renameSync(path, join(dir, "ledger.old.ndjson"));
  same("rotated away", 0, false);
  writeFileSync(path, row(4));
  same("the new file has no torn line", 0, true);
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => readLedgerLines(path), /EISDIR/, "an unreadable ledger is still an error");
});

test("a read that names its torn lines or filters its text still reads the file", (t) => {
  t.mock.method(console, "error", () => {});
  const path = join(ownedFixtureDir(t, "kept-rows-options").dir, "ledger.ndjson");
  writeFileSync(path, `${row(1)}{"torn\n${row(2)}`);
  readLiveLedgerRows(path);
  const torn: string[] = [];
  assert.equal(readLedgerLines(path, undefined, (raw) => torn.push(raw)).length, 2);
  assert.deepEqual(torn, ['{"torn']);
  assert.deepEqual(readLedgerLines(path, undefined, undefined, (line) => line.includes('"r2"')).map((line) => line.run_id), ["r2"]);
});
