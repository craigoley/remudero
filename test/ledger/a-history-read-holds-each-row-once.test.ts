/**
 * W1-T19184: a read of the whole log drops a row it has already seen. It knew such a row by its full text, so each row
 * was held twice: as the text and as the row the caller asked for. The two daily routing reads of core's measurement
 * run brought that child to 4.3 GiB (OBSERVED 2026-12-25). The read now knows a row by its line's digest.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs, { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { openLedgerUnion, readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { makeTempDir } from "#src/lib/tmp.js";

type Row = { ts: string; step: string; seq: number; text: string };
const ROWS = 3_000;
const name = (hour: number): string => `ledger.2026-12-26T0${hour}-00-00-000Z.ndjson.gz`;
const lines = (rows: readonly Row[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function gc(): number {
  setFlagsFromString("--expose-gc");
  (runInNewContext("gc") as () => void)();
  return process.memoryUsage().heapUsed;
}

/** Three archives of unlike rows. Each later one repeats the last 100 rows of the one before it, as a rotation does. */
function corpus(t: TestContext): { dir: string; bytes: number; part: (from: number) => Row[]; row: (seq: number) => Row } {
  const dir = makeTempDir("rmd-history-read-once");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const texts = Array.from({ length: ROWS }, () => randomBytes(3_000).toString("base64"));
  const row = (seq: number): Row => ({ ts: "2026-12-26T00:00:00.000Z", step: "worker.assignment", seq, text: texts[seq]! });
  const part = (from: number): Row[] => Array.from({ length: Math.min(1_100, ROWS - from) }, (_, at) => row(from + at));
  let bytes = 0;
  [0, 1_000, 2_000].forEach((from, at) => {
    writeFileSync(join(dir, name(at + 1)), gzipSync(lines(part(from)), { level: 1 }));
  });
  for (const text of texts) bytes += text.length;
  writeFileSync(join(dir, "ledger.ndjson"), lines([row(ROWS - 1)]));
  return { dir, bytes, part, row };
}

const mib = (bytes: number): string => `${(bytes / 2 ** 20).toFixed(1)} MiB`;

test("W1-T19184: a stream over the whole log keeps no row it has handed on", async (t) => {
  const { dir, bytes } = corpus(t);
  const rows = openLedgerUnion(dir, { step: "worker.assignment" })[Symbol.asyncIterator]();
  assert.equal((await rows.next()).done, false);
  const before = gc();
  for (let seq = 1; seq < ROWS; seq++) assert.equal(((await rows.next()).value as Row).seq, seq, "each row once, in the order of the log");
  const held = gc() - before;
  assert.equal((await rows.next()).done, true, "the rows a later archive repeats are dropped");
  t.diagnostic(`held ${mib(held)} of ${mib(bytes)}`);
  assert.ok(held < bytes / 4, `the stream holds ${mib(held)} of ${mib(bytes)} of text`);
});

/** Reads the whole log while compaction merges the archives of `hours` into one as the read reaches its second archive. */
async function readThroughMerge(t: TestContext, hours: readonly number[], mergedName: string): Promise<{ archives: string[]; held: number; bytes: number }> {
  const { dir, bytes, part, row } = corpus(t);
  const opened: string[] = [];
  let held = 0;
  let before = 0;
  const open = fs.createReadStream;
  const mocked = t.mock.method(fs, "createReadStream", ((path: string, options?: Parameters<typeof open>[1]) => {
    opened.push(basename(path));
    if (opened.length === 2) {
      writeFileSync(join(dir, mergedName), gzipSync(lines(hours.flatMap((hour) => part((hour - 1) * 1_000))), { level: 1 }));
      mkdirSync(join(dir, "ledger-superseded"));
      for (const hour of hours) renameSync(join(dir, name(hour)), join(dir, "ledger-superseded", name(hour)));
    }
    if (path.endsWith("ledger.ndjson")) held = gc() - before; // The live file comes last: every archive of this pass is read.
    return open(path, options);
  }) as typeof open);
  syncBuiltinESMExports();
  try {
    before = gc();
    const read = await readLedgerUnionRecords(dir, { step: "worker.assignment" });
    assert.equal(read.length, ROWS);
    read.forEach((got, seq) => assert.deepEqual(got, row(seq)));
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  return { archives: opened.filter((file) => file !== "ledger.ndjson"), held, bytes };
}

test("W1-T19184: a read that returns the whole log holds each row once, also after it starts over", async (t) => {
  const early = "ledger.2026-12-26T01-30-00-000Z.ndjson.gz";
  for (const [what, hours, mergedName, order] of [
    ["the merge takes two archives this read has not read yet", [2, 3], name(4), [name(1), name(2), name(3), name(4)]],
    ["the merge takes an archive this read has read, and the next one", [1, 2], early, [name(1), name(2), early, name(3)]],
  ] as const) {
    const { archives, held, bytes } = await readThroughMerge(t, hours, mergedName);
    assert.deepEqual(archives, order, `${what}: the read starts over, and no archive is opened twice`);
    t.diagnostic(`${what}: held ${mib(held)} of ${mib(bytes)}`);
    assert.ok(held > bytes * 0.9 && held < bytes * 1.3, `${what}: the read holds ${mib(held)} for ${mib(bytes)} of text`);
  }
});
