/**
 * W1-T16850. ndjsonLines split each decoded chunk with `pending.slice`, and V8 keeps a sliced string's whole
 * parent alive: a kept line pinned the 64 KB chunk it came from. The union read's default dedupe keeps every
 * line it yields for the whole read, so a filtered read pinned every chunk that held a match (a 192 MiB fixture
 * read for 1 row in 50 held 202 MiB, 8 MiB with dedupe off). The same pinning in the dedupe windows is
 * test/a-ledger-dedupe-window-holds-fingerprints-not-lines.test.ts. Each yielded line now owns its bytes.
 */
import assert from "node:assert/strict";
import { createReadStream, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { ndjsonLines, openLedgerUnion } from "#src/lib/ledger-union.js";
import { makeTempDir } from "#src/lib/tmp.js";

const KEEP_EVERY = 50;

/** Production-shaped rows: one archived rotation and a live file, one row in KEEP_EVERY a wanted step. */
function corpus(lines: number): { dir: string; bytes: number; rows: string[] } {
  const dir = makeTempDir("rmd-line-pins");
  const pad = "x".repeat(400);
  const rows: string[] = [];
  for (let k = 0; k < lines; k++) {
    rows.push(JSON.stringify({ ts: "2026-12-13T00:00:00.000Z", run_id: `R-${k}`, task_id: "DAEMON",
      step: k % KEEP_EVERY === 0 ? "wanted.step" : "other.step", seq: k, pad }));
  }
  const half = lines / 2;
  writeFileSync(join(dir, "ledger.2026-12-12T00-00-00-000Z.ndjson.gz"), gzipSync(`${rows.slice(0, half).join("\n")}\n`));
  writeFileSync(join(dir, "ledger.ndjson"), `${rows.slice(half).join("\n")}\n`);
  return { dir, bytes: rows.reduce((sum, row) => sum + row.length + 1, 0), rows };
}

function collector(): () => number {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  return () => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };
}

const mib = (bytes: number): string => `${(bytes / 2 ** 20).toFixed(1)} MiB`;

test("W1-T16850 criterion 1: a filtered union read with its default dedupe holds its kept rows, not the chunks they came from", async (t) => {
  const lines = 65_536;
  const { dir, bytes, rows } = corpus(lines);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heap = collector();
  const keptText = rows.filter((_, k) => k % KEEP_EVERY === 0).reduce((sum, row) => sum + row.length, 0);
  const held = async (dedupe: boolean): Promise<number> => {
    const read = openLedgerUnion(dir, { where: (row) => row.step === "wanted.step", ...(dedupe ? {} : { dedupe: false }) })[Symbol.asyncIterator]();
    assert.equal((await read.next()).done, false, "the first kept row was read");
    const before = heap();
    let kept = 1;
    // Stopped on the last kept row, the read still holds every line its dedupe saw.
    while (kept < lines / KEEP_EVERY) {
      assert.equal((await read.next()).done, false, `kept row ${kept} was read`);
      kept++;
    }
    const after = heap();
    await read.return(undefined);
    return after - before;
  };
  const withDedupe = await held(true);
  const withoutDedupe = await held(false);
  t.diagnostic(`dedupe on ${mib(withDedupe)}, off ${mib(withoutDedupe)}, kept text ${mib(keptText)}, corpus ${mib(bytes)}`);
  // The read without dedupe is the baseline; a GC that lands below the start reads as zero, not as credit.
  const dedupeHeld = withDedupe - Math.max(0, withoutDedupe);
  assert.ok(dedupeHeld <= 4 * keptText, `the dedupe holds ${mib(dedupeHeld)} for ${mib(keptText)} of kept rows out of a ${mib(bytes)} corpus`);
});

test("W1-T16850 criterion 2: a line ndjsonLines yields and a caller keeps outlives the stream with only its own text", async (t) => {
  const { dir, bytes, rows } = corpus(65_536);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heap = collector();
  const before = heap();
  const kept: string[] = [];
  for await (const line of ndjsonLines(createReadStream(join(dir, "ledger.ndjson")))) if (line.includes("wanted.step")) kept.push(line);
  const held = heap() - before;
  const keptText = kept.reduce((sum, line) => sum + line.length, 0);
  t.diagnostic(`kept ${kept.length} lines (${mib(keptText)}) hold ${mib(held)} of a ${mib(bytes / 2)} file`);
  assert.equal(kept.length, rows.slice(rows.length / 2).filter((row) => row.includes("wanted.step")).length, "every wanted live row was kept");
  assert.ok(held <= 4 * keptText, `${kept.length} kept lines (${mib(keptText)}) hold ${mib(held)}`);
});

test("W1-T16850 criterion 3: ndjsonLines yields the same lines across chunk boundaries, multi-byte characters, CRs, bounds and tails", async () => {
  const collect = async (chunks: Array<string | Buffer>, ...rest: [number?, (() => Error)?, (() => void)?]): Promise<string[]> => {
    const out: string[] = [];
    for await (const line of ndjsonLines(Readable.from(chunks, { objectMode: true }), ...rest)) out.push(line);
    return out;
  };
  const text = 'a\r\n{"é":"ü€😀"}\n\nlast-without-lf';
  const bytes = Buffer.from(text, "utf8");
  const expected = ["a", '{"é":"ü€😀"}', "", "last-without-lf"];
  // Every split point, including inside each multi-byte character and between CR and LF.
  for (let at = 0; at <= bytes.length; at++) {
    assert.deepEqual(await collect([bytes.subarray(0, at), bytes.subarray(at)]), expected, `split at byte ${at}`);
  }
  assert.deepEqual(await collect([...bytes].map((b) => Buffer.from([b]))), expected, "one byte per chunk");
  assert.deepEqual(await collect(["a\r\n", '{"é":"ü€😀"}\n', "\nlast-without-lf"]), expected, "string chunks");
  assert.deepEqual(await collect([Buffer.from("x\n"), Buffer.from([0xe2])]), ["x", "�"], "a torn multi-byte tail decodes to U+FFFD");
  const seen: number[] = [];
  assert.deepEqual(await collect([Buffer.from(`a\n${"y".repeat(30)}\nb\n`)], 20, undefined, () => seen.push(1)), ["a", "b"], "an oversized row is dropped and reported");
  assert.deepEqual(await collect([Buffer.from(`a\n${"y".repeat(15)}`), Buffer.from(`${"y".repeat(15)}\nb\n`)], 20, undefined, () => seen.push(2)),
    ["a", "b"], "an oversized row split across chunks is dropped once");
  assert.deepEqual(seen, [1, 2]);
  await assert.rejects(collect([Buffer.from(`${"y".repeat(30)}\n`)], 20), /ledger-row-byte-bound/, "with no handler an oversized row ends the read");
  await assert.rejects(collect([Buffer.from([0xe2])], 1), /ledger-row-byte-bound/, "a torn tail is measured as its replacement character");
});
