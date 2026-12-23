// The async union reader copied every unpacked chunk to join it to the row the chunk before had cut. Beside the
// daemon's heap V8 answered those copies with full collections: 80 CPU s per GiB of archives where 8 are enough.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const row = (i: number, chars: number): string =>
  JSON.stringify({ ts: `2026-12-05T00:00:${String(i % 60).padStart(2, "0")}.000Z`, step: `s${i}`, pad: "é✓a".repeat(Math.ceil(chars / 3)) });

/** A state directory whose one archive holds `bytes`, removed when the test ends. */
function archived(t: TestContext, bytes: Buffer): string {
  const fx = writeLedger([], { rotations: [{ at: "2026-12-05T01:00:00.000Z", gz: true, rows: [] }] });
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  writeFileSync(join(fx.dir, readdirSync(fx.dir).find((name) => name.endsWith(".gz"))!), bytes);
  return fx.dir;
}

test("W1-T18458 criterion 1: reading an archive copies less than a tenth of the bytes it unpacks", async (t) => {
  const text = `${Array.from({ length: 20_000 }, (_, i) => row(i, 900)).join("\n")}\n`;
  const unpacked = Buffer.byteLength(text);
  const dir = archived(t, gzipSync(text));
  const real = Buffer.concat;
  let joined = 0;
  let joins = 0;
  t.mock.method(Buffer, "concat", (...args: Parameters<typeof Buffer.concat>) => {
    const out = real(...args);
    joined += out.length;
    joins += 1;
    return out;
  });
  const read = await readLedgerUnionRawLinesAsync(dir, { keep: (line) => line.includes('"step":"s7"') });
  assert.equal(read.rawLines.length, 1, "positive control: the archive was scanned");
  assert.ok(joins > 100, `positive control: the rows its chunks cut were joined (${joins})`);
  assert.ok(joined < unpacked / 10, `${joined} bytes were joined to read ${unpacked}`);
});

test("W1-T18458 criterion 2: rows of any length come back whole, in order, wherever a chunk cuts them", async (t) => {
  // From a few bytes to several chunks each, with characters of two and three bytes, blank lines and no last newline.
  const lengths = [1, 65_400, 3, 700_000, 21_800, 21_845, 21_850, 12, 200_000, 2];
  const rows = Array.from({ length: 200 }, (_, i) => row(i, lengths[i % lengths.length]! + i));
  const read = await readLedgerUnionRawLinesAsync(archived(t, gzipSync(rows.join("\n\n"))));
  assert.equal(read.ok, true);
  assert.deepEqual(read.rawLines, rows);
});

test("W1-T18458 criterion 3: a damaged archive still gives no rows and is named unread", async (t) => {
  const whole = gzipSync(Array.from({ length: 5_000 }, (_, i) => row(i, 300)).join("\n"));
  const flipped = Buffer.from(whole);
  flipped[whole.length - 6]! ^= 1; // the checksum: every row unpacks before the damage shows
  for (const damaged of [whole.subarray(0, whole.length >> 1), whole.subarray(0, whole.length - 8), flipped, Buffer.alloc(0)]) {
    const dir = archived(t, damaged);
    const read = await readLedgerUnionRawLinesAsync(dir);
    assert.deepEqual(read.rawLines, []);
    assert.equal(read.unread.length, 1);
    assert.deepEqual(readFileSync(read.unread[0]!), damaged, "the unread file is the damaged archive");
  }
});
