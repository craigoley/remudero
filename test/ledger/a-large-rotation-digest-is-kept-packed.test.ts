// OBSERVED on the fleet host, 2026-12-24: the rotation digests took 7.3 GiB as plain JSON, for archives of 2.3 GiB.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
  createLedgerRotationMemo, ledgerRotationDigests, ledgerRotationEntries, PACKED_DIGEST_MIN_BYTES, readLedgerUnionRecordsMemoized,
  readLedgerUnionRecordsSync, realLedgerFs, type LedgerGrepFsDeps,
} from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Read = { rows: Array<Record<string, unknown>>; archiveOpened: boolean; bytes?: number };

/** Each read is a fresh reader, as in a new process: nothing in memory, only the digests on disk. */
const readers: Record<string, (dir: string) => Promise<Read>> = {
  sync: async (dir) => {
    let archiveOpened = false;
    const fs: LedgerGrepFsDeps = { ...realLedgerFs, gunzipSync: (buf) => (archiveOpened = true, realLedgerFs.gunzipSync(buf)) };
    const digests = ledgerRotationDigests(dir, (rows) => rows, { holder: "packed", reducerVersion: "1" }, fs);
    return { rows: readLedgerUnionRecordsSync(dir, { rotationRecords: digests.rotationRecords }, fs).rows, archiveOpened };
  },
  memo: async (dir) => {
    const memo = createLedgerRotationMemo((rows) => rows, { holder: "packed", durableDigest: { reducerVersion: "1" } });
    const { rows } = await readLedgerUnionRecordsMemoized(dir, memo);
    return { rows, archiveOpened: memo.retention().digestMisses !== 0, bytes: memo.digestBytes() };
  },
};

const text = "the same words in every row, as a real ledger has ".repeat(20);
function fixture(t: TestContext, count: number) {
  const rows = Array.from({ length: count }, (_, i) => ({ ts: "2026-12-24T00:00:00Z", step: "probe", run_id: `run-${i}`, text }));
  const { dir } = writeLedger([], { rotations: [{ at: "2026-12-24T01:00:00.000Z", gz: true, rows }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [archive] = ledgerRotationEntries(readdirSync(dir), dir);
  const file = join(dir, "cache", "rotation-digests", "packed", `${basename(archive!.path)}.json`);
  return { dir, rows, file, stored: () => readFileSync(file) };
}
const isPacked = (stored: Buffer) => stored.subarray(0, 4).toString("hex") === "28b52ffd";

for (const [name, read] of Object.entries(readers)) {
  test(`W1-T18675 criterion 1: a large digest is stored packed and answers the same rows without its archive (${name})`, async (t) => {
    const large = fixture(t, 200);
    const first = await read(large.dir);
    assert.equal(first.archiveOpened, true, "nothing is digested yet");
    const stored = large.stored();
    assert.ok(isPacked(stored), "the digest is packed");
    const plain = zstdDecompressSync(stored);
    assert.ok(plain.length >= PACKED_DIGEST_MIN_BYTES && stored.length * 5 < plain.length, `${plain.length} bytes became ${stored.length}`);
    const second = await read(large.dir);
    assert.equal(second.archiveOpened, false);
    assert.deepEqual(second.rows, large.rows);
    assert.deepEqual(first.rows, large.rows);

    const small = fixture(t, 2);
    await read(small.dir);
    assert.equal(small.stored().toString("utf8", 0, 1), "{", "a small digest stays plain JSON");
    assert.equal((await read(small.dir)).archiveOpened, false);
  });

  test(`W1-T18675 criterion 2: a large plain digest is answered without its archive and packed by the read (${name})`, async (t) => {
    const { dir, rows, file, stored } = fixture(t, 200);
    await read(dir);
    const plain = isPacked(stored()) ? zstdDecompressSync(stored()) : stored();
    writeFileSync(file, plain);
    const answered = await read(dir);
    assert.equal(answered.archiveOpened, false);
    assert.deepEqual(answered.rows, rows);
    assert.ok(isPacked(stored()), "the read packed the plain digest");
    assert.deepEqual(zstdDecompressSync(stored()), plain);
    assert.deepEqual(readdirSync(join(file, "..")), [basename(file)], "no temporary file is left");
    assert.equal((await read(dir)).archiveOpened, false);
  });

  test(`W1-T18675 criterion 3: a packed digest that is cut short is a miss and is written anew (${name})`, async (t) => {
    const { dir, rows, file, stored } = fixture(t, 200);
    await read(dir);
    const whole = stored();
    writeFileSync(file, whole.subarray(0, Math.floor(whole.length / 2)));
    const again = await read(dir);
    assert.equal(again.archiveOpened, true);
    assert.deepEqual(again.rows, rows);
    assert.deepEqual(stored(), whole);
  });
}

test("W1-T18675 criterion 4: the memo reports the unpacked size, whether it wrote the digest or read it", async (t) => {
  const { dir, stored } = fixture(t, 200);
  const wrote = await readers.memo!(dir);
  const read = await readers.memo!(dir);
  const length = isPacked(stored()) ? zstdDecompressSync(stored()).length : stored().length;
  assert.deepEqual([wrote.bytes, read.bytes], [length, length]);
});
