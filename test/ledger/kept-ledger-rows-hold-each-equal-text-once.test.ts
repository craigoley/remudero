// OBSERVED on the core daemon, 2026-12-25: 698 MiB of a 1,615 MiB heap sample was data received from its own worker
// threads, mostly kept ledger rows. Every message, like every JSON.parse, builds a new string for each equal text.
import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  createIncrementalLedgerUnion, createKeptTexts, createLedgerRotationMemo, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync,
} from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const MIB = 1024 * 1024;

/** The heap once it is at rest: what an earlier read held can go away some turns later, and must not count as this one's. */
async function heapUsed(): Promise<number> {
  let lowest = Infinity;
  for (let still = 0; still < 5;) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const used = process.memoryUsage().heapUsed;
    still = used < lowest - 32 * 1024 ? 0 : still + 1;
    lowest = Math.min(lowest, used);
  }
  return lowest;
}

const COMMIT = "c".repeat(40);
const provenance = { model: "a-reviewer-model", contract: "the same contract in every row ".repeat(20), policy: "the same policy ".repeat(40) };
const row = (n: number): Record<string, unknown> => ({
  ts: new Date(Date.UTC(2026, 9, 1) + n).toISOString(), step: "verdict", run_id: `run-${n}`, head_sha: COMMIT, provenance: { ...provenance }, turns: [n, 0.5],
});
const ROWS_PER_ARCHIVE = 5000;

/** Two archives, 13 MiB of row text, of which about 1 MiB differs from row to row. */
function fixture(t: TestContext): string {
  const rows = (from: number) => Array.from({ length: ROWS_PER_ARCHIVE }, (_, i) => row(from + i));
  return writeLedger([row(2 * ROWS_PER_ARCHIVE)], { scope: t, rotations: [
    { at: "2026-10-02T00:00:00.000Z", rows: rows(0), gz: true },
    { at: "2026-10-03T00:00:00.000Z", rows: rows(ROWS_PER_ARCHIVE), gz: true },
  ] }).dir;
}
const TEXT_BYTES = 2 * ROWS_PER_ARCHIVE * JSON.stringify(row(1)).length;

/** Each reader loads the whole fixture and answers its rows, and what the memory census is told they take. */
const readers: Record<string, (dir: string) => Promise<{ rows: Array<Record<string, unknown>>; bytes: () => number }>> = {
  "rotation memo": async (dir) => {
    const memo = createLedgerRotationMemo((rows) => rows, { holder: "text-sharing", durableDigest: { reducerVersion: "1" } });
    const { rows } = await readLedgerUnionRecordsMemoized(dir, memo);
    return { rows, bytes: () => memo.approxBytes() };
  },
  "incremental union": async (dir) => {
    const read = createIncrementalLedgerUnion({ holder: "text-sharing-incremental", reducerVersion: "1" });
    return { rows: read(dir, { step: "verdict" }).rows as Array<Record<string, unknown>>, bytes: () => read.size().approx_bytes };
  },
};

for (const [name, load] of Object.entries(readers)) {
  test(`W1-T18941 criterion 1: kept rows hold each equal text once, from the archives and from their digests (${name})`, async (t) => {
    const warm = await load(fixture(t)); // the first load of a process also keeps the code it compiles
    const dir = fixture(t);
    const expected = readLedgerUnionRecordsSync(dir, { step: "verdict" }).rows;
    assert.equal(expected.length, 2 * ROWS_PER_ARCHIVE + 1);
    for (const source of ["archives", "digests"]) {
      const before = await heapUsed();
      const kept = await load(dir);
      const held = (await heapUsed()) - before;
      assert.ok(held < TEXT_BYTES / 2, `${source}: ${(held / MIB).toFixed(1)} MiB held for ${(TEXT_BYTES / MIB).toFixed(1)} MiB of row text`);
      assert.deepEqual(kept.rows, expected, `${source}: the same rows`);
    }
    assert.equal(warm.rows.length, expected.length); // held to here, so its rows never go away inside a measurement
  });

  test(`W1-T18941 criterion 3: the census is told what the kept rows take, not how long their text is (${name})`, async (t) => {
    const dir = fixture(t);
    const warm = await load(dir);
    const before = await heapUsed();
    const kept = await load(dir);
    const held = (await heapUsed()) - before;
    const told = kept.bytes();
    assert.ok(told > held / 2 && told < held * 2, `told ${(told / MIB).toFixed(1)} MiB, held ${(held / MIB).toFixed(1)} MiB`);
    assert.equal(kept.rows.length, warm.rows.length); // both held to here
  });
}

/** One text of 1 MiB, written anew for each row that holds it, so a second copy cannot hide in the measurement. */
const LONG = MIB;
const longRow = (n: number, text = "long "): Record<string, unknown> => ({ ...row(n), detail: text.repeat(LONG / text.length) });
const at = (day: number, rows: Array<Record<string, unknown>>) => ({ at: `2026-10-0${day}T00:00:00.000Z`, rows, gz: true });
const memoOver = () => createLedgerRotationMemo((rows) => rows, { holder: "text-sharing-late", durableDigest: { reducerVersion: "1" } });
const incrementalOver = () => createIncrementalLedgerUnion({ holder: "text-sharing-late-incremental", reducerVersion: "1" });

test("W1-T18941 criterion 1: a row that is appended later finds the text an older row holds (incremental union)", async (t) => {
  const { dir, path } = writeLedger([row(1)], { scope: t, rotations: [at(2, [longRow(0)])] });
  const read = incrementalOver();
  read(dir, { step: "verdict" });
  const append = (n: number): void => {
    appendFileSync(path, `${JSON.stringify(longRow(n))}\n`);
    const { rows } = read(dir, { step: "verdict" });
    assert.deepEqual(rows.at(-1), longRow(n));
    assert.equal(rows.length, n + 1);
  };
  append(2); // V8 keeps the last line a pattern was tried on, so the measurement starts with one already kept
  const before = await heapUsed();
  for (let n = 3; n < 6; n++) append(n);
  const held = (await heapUsed()) - before;
  assert.ok(held < LONG / 2, `${(held / MIB).toFixed(1)} MiB held for three more rows with a text that was already held`);
  assert.equal(read(dir, { step: "verdict" }).rows.length, 6); // held to here
});

test("W1-T18941 criterion 1: an archive that is loaded later finds the text an older archive holds (rotation memo)", async (t) => {
  const { dir } = writeLedger([row(9)], { scope: t, rotations: [at(2, [longRow(0)]), at(3, [longRow(1)]), at(4, [longRow(2)])] });
  const archives = [2, 3, 4].map((day) => ({ path: join(dir, `ledger.2026-10-0${day}T00-00-00-000Z.ndjson.gz`), form: "gzip" as const }));
  const memo = memoOver();
  await memo.load(archives.slice(0, 1));
  const before = await heapUsed();
  await memo.load(archives.slice(1, 2));
  await memo.load(archives.slice(2));
  const held = (await heapUsed()) - before;
  assert.equal(memo.retention().rows, 3);
  assert.ok(held < LONG / 2, `${(held / MIB).toFixed(1)} MiB held for two more rows with a text that was already held`);
});

test("W1-T18941 criterion 3: a text stays counted while a kept row holds it, and not after its last row left (rotation memo)", async (t) => {
  const others = Array.from({ length: 3 }, (_, n) => row(100 + n));
  const { dir } = writeLedger([row(9)], { scope: t, rotations: [at(2, [longRow(0)]), at(3, [longRow(1), ...others]), at(4, [row(2)]), at(5, [row(3)])] });
  const archives = [2, 3, 4, 5].map((day) => ({ path: join(dir, `ledger.2026-10-0${day}T00-00-00-000Z.ndjson.gz`), form: "gzip" as const }));
  const memo = memoOver();
  /** A pass that reaches only these archives: the others leave the memo. */
  const reach = (reached: typeof archives): void => {
    const pass = memo.pass();
    for (const entry of reached) pass.rotationRecords(entry, () => assert.fail("a kept archive is not read again"));
    assert.equal(pass.complete(), true);
  };
  await memo.load(archives);
  const all = memo.approxBytes();
  assert.ok(all > LONG && all < 1.5 * LONG, `told ${all}`);
  reach(archives.slice(1));
  assert.ok(memo.approxBytes() > LONG && memo.approxBytes() < all, "the archive that left takes its rows off, not the text another row holds");
  reach(archives.slice(2));
  await memo.load([]);
  assert.ok(memo.approxBytes() < LONG / 100, `told ${memo.approxBytes()} for two short rows`);
  assert.equal(memo.retention().rows, 2);
  reach([]);
  assert.equal(memo.approxBytes(), 0);
  await memo.load(archives.slice(0, 1));
  assert.ok(memo.approxBytes() > LONG);
  memo.forget();
  assert.equal(memo.approxBytes(), 0, "a memo that forgets its rows forgets their texts");
});

test("W1-T18941 criterion 3: a reader that parses inline drops the texts of the archives that left", (t) => {
  const { dir } = writeLedger([row(9)], { scope: t });
  const archive = (day: number, rows: Array<Record<string, unknown>>) => {
    const path = join(dir, `ledger.2026-10-0${day}T00-00-00-000Z.ndjson`);
    writeFileSync(path, "");
    return { entry: { path, form: "plain" as const }, rows };
  };
  const long = archive(2, [longRow(0)]), short = archive(3, [row(1)]);
  const memo = createLedgerRotationMemo((rows) => rows, { holder: "text-sharing-inline" });
  const reach = (reached: Array<typeof long>): void => {
    const pass = memo.pass({ parseMissing: true });
    for (const { entry, rows } of reached) pass.rotationRecords(entry, () => ({ rows, torn: 0, tornLines: [] }));
    assert.equal(pass.complete(), true);
  };
  reach([long, short]);
  assert.ok(memo.approxBytes() > LONG);
  reach([short]);
  assert.ok(memo.approxBytes() > 0 && memo.approxBytes() < LONG / 100, `told ${memo.approxBytes()} for one short row`);
});

test("W1-T18941 criterion 3: a text stays counted while a kept row holds it, and not after its last row left (incremental union)", (t) => {
  const { dir, path } = writeLedger([longRow(5), row(6), row(7), row(8)], { scope: t, rotations: [at(2, [longRow(0)]), at(3, [row(1)])] });
  const read = incrementalOver();
  const told = (): number => (read(dir, { step: "verdict" }), read.size().approx_bytes);
  const all = told();
  assert.ok(all > LONG && all < 1.5 * LONG, `told ${all}`);
  rmSync(join(dir, "ledger.2026-10-02T00-00-00-000Z.ndjson.gz"));
  const left = told();
  assert.ok(left > LONG && left < all, `told ${left} once one of two rows with the text left`);
  writeFileSync(path, `${JSON.stringify(row(9))}\n`);
  assert.ok(told() < LONG / 100, "the last row with the text left");
  rmSync(path);
  assert.ok(told() < LONG / 100);
  assert.equal(read(dir, { step: "verdict" }).rows.length, 1);
});

test("W1-T18941: sharing changes no value, leaves a frozen row as it is, and counts a text once", () => {
  const texts = createKeptTexts();
  const rows = () => [{ a: "one text", b: ["one text", null, true, 1.5, 7], c: { d: "wörld 🙂" } }, Object.freeze({ a: "one text", e: undefined })];
  const kept = rows();
  const first = texts.share(kept), held = texts.bytes();
  assert.deepEqual(kept, rows());
  assert.equal(texts.share(rows()), first, "the rows' own bytes are the same each time");
  assert.equal(texts.bytes(), held, "texts that are already held count nothing the second time");
  assert.equal(texts.share([]), 0);
  assert.throws(() => texts.share([{ n: 1n }]), /BigInt/);
});

test("W1-T18941: long texts that differ in one place only stay apart", () => {
  const texts = createKeptTexts();
  const base = "x".repeat(6400);
  const near = Array.from({ length: 200 }, (_, n) => ({ a: `${base.slice(0, 32 + n)}y${base.slice(33 + n)}`, b: `text ${n}` }));
  const kept = structuredClone(near);
  texts.share(kept);
  assert.deepEqual(kept, near);
  const held = texts.bytes();
  const again = structuredClone(near);
  texts.share(again);
  assert.deepEqual(again, near);
  assert.equal(texts.bytes(), held);
});
