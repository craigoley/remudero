// On 2026-12-04 the core daemon's sampling heap profile named the ledger union reader's line scan as its steadily
// growing live heap (0 to 612 MiB over 75 min). An async read's stack ends at its own continuation, so the profile could
// not say whose read it was. Each read's kept lines now enter the memo book under the function that asked for them.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { ledgerMemoBookHolders } from "#src/lib/daemon-memory-census.js";
import { ledgerMemoHolders, readLedgerUnionRawLinesAsync, readLedgerUnionRawLinesSync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ROW_OBJECTS = Array.from({ length: 40 }, (_, i) => ({ ts: "2026-12-04T08:00:00.000Z", step: i % 2 ? "kept.row" : "other.row", i }));
const ROWS = ROW_OBJECTS.map((row) => JSON.stringify(row));

const seededStateDir = (): string => writeLedger(ROW_OBJECTS).dir;

const held: string[][] = [];
async function holdUnionLinesForTheBook(dir: string): Promise<void> {
  held.push((await readLedgerUnionRawLinesAsync(dir, { step: "kept.row" })).rawLines);
}
function holdUnionLinesSyncForTheBook(dir: string): void {
  held.push(readLedgerUnionRawLinesSync(dir, { step: "kept.row" }).rawLines);
}

const unionReads = (caller: string) => ledgerMemoHolders().filter((m) => m.kind === "union-read" && m.name.endsWith(`#${caller}`));

async function collect(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  // A WeakRef's target is kept to the end of the job that created or read it, so collect on a later turn.
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

test("union read book criterion 1: a read's kept lines are booked under the function that asked for them, sized as kept", async () => {
  const dir = seededStateDir();
  try {
    await holdUnionLinesForTheBook(dir);
    await holdUnionLinesForTheBook(dir);
    const kept = ROWS.filter((row) => row.includes('"kept.row"'));
    const [reading] = unionReads("holdUnionLinesForTheBook");
    assert.ok(reading, `the caller is named: ${JSON.stringify(ledgerMemoHolders().filter((m) => m.kind === "union-read"))}`);
    assert.deepEqual({ instances: reading.instances, entries: reading.entries, approx_bytes: reading.approx_bytes },
      { instances: 2, entries: 2 * kept.length, approx_bytes: 2 * kept.reduce((sum, row) => sum + row.length, 0) });
    holdUnionLinesSyncForTheBook(dir);
    assert.equal(unionReads("holdUnionLinesSyncForTheBook")[0]?.entries, kept.length, "the synchronous read is booked too");
    const census = ledgerMemoBookHolders(ledgerMemoHolders).find((h) => h.name === `union-read:${reading.name}`);
    assert.deepEqual(census?.size?.(), { entries: 2 * kept.length, bytes: reading.approx_bytes, basis: "accounted", parts: { instances: 2 } },
      "the census writes it as an accounted holder");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("union read book criterion 2: lines no caller holds leave the book once collected", async () => {
  const dir = seededStateDir();
  try {
    await holdUnionLinesForTheBook(dir);
    assert.ok(unionReads("holdUnionLinesForTheBook").length > 0, "positive control: the held read is booked");
    held.length = 0;
    await collect();
    assert.deepEqual(unionReads("holdUnionLinesForTheBook"), [], "a dropped read is no holder");
    assert.deepEqual(unionReads("holdUnionLinesSyncForTheBook"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
