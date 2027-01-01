// Every listing of the ledger's archives reads the index of the archives that left the host, and parsed every row of it again.
// The index changes only when an archive moves, so the same bytes now give the same answer without a parse.
import assert from "node:assert/strict";
import { test } from "node:test";

import { readLedgerColdIndex } from "#src/lib/ledger-cold-index.js";

const row = (day: number): string => `${JSON.stringify({ archive: `ledger.2026-01-0${day}.gz`, last_ts: `2026-01-0${day}T00:00:00.000Z` })}\n`;

test("an unchanged cold index is parsed once, and a changed one is read as it now stands", () => {
  let text = row(1);
  let failure: Error | undefined;
  const read = (stateDir = "/state") => readLedgerColdIndex(stateDir, { readFileSync: () => {
    if (failure) throw failure;
    return Buffer.from(text);
  } });
  const first = read();
  assert.deepEqual(first, { state: "read", entries: [JSON.parse(row(1))], throughTs: "2026-01-01T00:00:00.000Z" });
  assert.equal(read(), first, "the same bytes give the answer already made");

  text = row(2); // as long as the first row
  const second = read();
  assert.equal(second.state === "read" && second.throughTs, "2026-01-02T00:00:00.000Z");
  assert.equal(read("/other").state, "read", "control: another directory has its own answer");
  text = row(2) + row(3);
  assert.equal(((grown) => grown.state === "read" && grown.entries.length)(read()), 2);

  text = "{torn\n";
  assert.deepEqual([read(), read()], Array(2).fill({ state: "unreadable", reason: "index row 1 is not JSON" }));
  failure = Object.assign(new Error("denied"), { code: "EACCES" });
  assert.deepEqual(read(), { state: "unreadable", reason: "index read failed: denied" }, "a failed read is never answered from the kept one");
  failure = Object.assign(new Error("gone"), { code: "ENOENT" });
  assert.deepEqual(read(), { state: "absent" });
  failure = undefined;
  text = row(2);
  assert.deepEqual(read(), second);
});
