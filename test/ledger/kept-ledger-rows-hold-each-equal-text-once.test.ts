// OBSERVED on the core daemon, 2026-12-25: 698 MiB of a 1,615 MiB heap sample was data received from its own worker
// threads, mostly kept ledger rows. Every message, like every JSON.parse, builds a new string for each equal text.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  createIncrementalLedgerUnion, createLedgerRotationMemo, createTextSharing, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync,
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

test("W1-T18941: sharing changes no value, leaves a frozen row as it is, and counts only what is new", () => {
  const share = createTextSharing();
  const rows = () => [{ a: "one text", b: ["one text", null, true, 1.5, 7], c: { d: "wörld 🙂" } }, Object.freeze({ a: "one text", e: undefined })];
  const kept = rows();
  const first = share(kept);
  assert.deepEqual(kept, rows());
  const again = share(rows());
  assert.ok(again > 0 && again < first, "texts that are already held count nothing the second time");
  assert.equal(share([]), 0);
  assert.throws(() => share([{ n: 1n }]), /BigInt/);
});
