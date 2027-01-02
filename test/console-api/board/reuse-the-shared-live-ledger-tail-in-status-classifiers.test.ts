import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import { createLedgerLinesReader } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T20703 criterion 1: classifier reads the shared live-ledger rows without opening a private tail", (t) => {
  const ledger = writeLedger([{ n: 1, nested: { value: "original" } }], { scope: t });
  const read = createLedgerLinesReader(ledger.path);
  // A classifier can start before another daemon consumer establishes the shared tail.
  read();
  const shared = readLiveLedgerRows(ledger.path);
  const realRead = fs.readSync;
  let bytesRead = 0;
  const watched = t.mock.method(fs, "readSync", (...args: Parameters<typeof realRead>) => {
    const bytes = Reflect.apply(realRead, fs, args);
    bytesRead += bytes;
    return bytes;
  });
  syncBuiltinESMExports();
  const iterate = Array.prototype[Symbol.iterator];
  Array.prototype[Symbol.iterator] = function () {
    assert.notEqual(this, shared, "constructing a classifier snapshot must not copy shared rows");
    return iterate.call(this);
  };
  let first: ReturnType<typeof read>;
  try {
    first = read();
    assert.equal(first[0], shared[0], "the classifier uses the shared parse, even after starting privately");
    assert.equal(read()[0], shared[0]);
    assert.equal(createLedgerLinesReader(ledger.path)()[0], shared[0], "a fresh classifier opens no private tail");
    assert.equal(bytesRead, 0, "the warmed shared tail needs no bytes; a private tail would read the file");
  } finally {
    Array.prototype[Symbol.iterator] = iterate;
    watched.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(Reflect.set(first[0]!.nested as object, "value", "changed"), false);
  first.splice(0, 1, { n: 99 });
  assert.equal(shared[0]!.n, 1, "editing a snapshot leaves shared storage intact");
  const beforeAppend = read();
  ledger.append([{ n: 2 }]);
  const appended = readLiveLedgerRows(ledger.path);
  const second = createLedgerLinesReader(ledger.path)();
  assert.equal(second[0], shared[0]);
  assert.equal(second[1], appended[1], "another classifier also uses the shared appended parse");
  assert.deepEqual(beforeAppend.map(row => row.n), [1], "earlier snapshots remain stable");
  assert.deepEqual(second.map(row => row.n), [1, 2]);
  assert.deepEqual([second.torn, second.present], [0, true]);
  ledger.append([{ n: 3 }]);
  const third = read();
  assert.equal(third[2], readLiveLedgerRows(ledger.path)[2], "a classifier advances the shared tail itself");
  assert.deepEqual(third.map(row => row.n), [1, 2, 3]);
});
