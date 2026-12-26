/**
 * A ledger read by step finds its lines in the bytes and decodes no other line.
 *
 * OBSERVED 2026-12-26 on core: cutting ledger files into strings and checking each one for every wanted step took most of the
 * 130 s that `openLedgerUnion` cost the daemon's main thread in half an hour.
 */
import assert from "node:assert/strict";
import { truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { LINE_SEARCH_PIECE_BYTES, lineNeedles, linesHolding, streamLinesHolding } from "#src/lib/ledger-line-search.js";
import { installLedgerArchiveTruncationSink, openLedgerUnion, readLedgerUnionRawLinesAsync, readLedgerUnionRawLinesSync } from "#src/lib/ledger-union.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const at = (i: number): string => new Date(Date.UTC(2026, 0, 1) + i * 1_000).toISOString();
const row = (i: number): Row => ({ ts: at(i), step: i % 100 === 0 ? "review.posted" : `daemon.step_${i % 7}`, i, note: i % 5 === 0 ? "naïve – \u2028 ligne" : "plain" });
const linesOf = (rows: Row[]): string => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

/** One archive of 1,000 rows and a live file of 1,000 more. */
function corpus(t: TestContext): string {
  const { dir } = ownedFixtureDir(t, "read-by-step");
  const rows = Array.from({ length: 2_000 }, (_, i) => row(i));
  writeFileSync(join(dir, "ledger.2026-01-01T01-00-00-000Z.ndjson.gz"), gzipSync(linesOf(rows.slice(0, 1_000))));
  writeFileSync(join(dir, "ledger.ndjson"), linesOf(rows.slice(1_000)));
  return dir;
}

/** The strings `read` decodes from ledger bytes, a line at a time. */
async function linesDecoded(t: TestContext, read: () => Promise<number[]> | number[]): Promise<{ kept: number[]; decoded: number }> {
  let decoded = 0;
  const real = Buffer.prototype.toString;
  const spy = t.mock.method(Buffer.prototype, "toString", function (this: Buffer, ...args: [BufferEncoding?, number?, number?]) {
    const text = real.apply(this, args);
    if (args[0] === "utf8" && text.startsWith('{"ts"')) decoded += 1;
    return text;
  });
  try {
    return { kept: await read(), decoded };
  } finally {
    spy.mock.restore();
  }
}

const WANTED = Array.from({ length: 20 }, (_, i) => i * 100);
const numbers = (lines: string[]): number[] => lines.map((line) => (JSON.parse(line) as { i: number }).i);

test("a streamed read by step decodes only the lines that name its steps", async (t) => {
  const dir = corpus(t);
  const { kept, decoded } = await linesDecoded(t, async () => {
    const seen: number[] = [];
    for await (const r of openLedgerUnion(dir, { step: ["review.posted", "never.written"] })) seen.push(r.i as number);
    return seen;
  });
  assert.deepEqual(kept, WANTED);
  assert.ok(decoded <= WANTED.length, `${decoded} lines decoded for ${WANTED.length} rows out of 2,000`);
});

test("a raw-line read by step decodes only the lines that name its steps, on the loop and off it", async (t) => {
  const dir = corpus(t);
  for (const read of [async () => numbers((await readLedgerUnionRawLinesAsync(dir, { step: "review.posted" })).rawLines),
    () => numbers(readLedgerUnionRawLinesSync(dir, { step: "review.posted" }).rawLines)]) {
    const { kept, decoded } = await linesDecoded(t, read);
    assert.deepEqual(kept, WANTED);
    assert.ok(decoded <= WANTED.length, `${decoded} lines decoded for ${WANTED.length} rows out of 2,000`);
  }
});

test("a raw-line read by step and pattern decodes only the lines that name its steps, on the loop and off it", async (t) => {
  const dir = corpus(t);
  const both = { step: "review.posted", pattern: /"i":\d*5\d\d\b/ };
  const wanted = WANTED.filter((i) => Math.floor(i / 100) % 10 === 5);
  assert.ok(wanted.length > 0);
  for (const read of [async () => numbers((await readLedgerUnionRawLinesAsync(dir, both)).rawLines),
    () => numbers(readLedgerUnionRawLinesSync(dir, both).rawLines)]) {
    const { kept, decoded } = await linesDecoded(t, read);
    assert.deepEqual(kept, wanted);
    assert.ok(decoded <= WANTED.length, `${decoded} lines decoded, of which ${WANTED.length} name the step`);
  }
  // A global pattern resumes where its last match ended, so it still sees every line, as it did before.
  const resuming = /"i":/g;
  const everyLine = linesOf(Array.from({ length: 2_000 }, (_, i) => row(i))).trimEnd().split("\n");
  const expected = numbers(everyLine.filter((line) => resuming.test(line) && line.includes('"review.posted"')));
  assert.deepEqual(numbers(readLedgerUnionRawLinesSync(dir, { step: "review.posted", pattern: /"i":/g }).rawLines), expected);
});

test("the search finds the same lines as reading every line, wherever a chunk is cut", async () => {
  const names = ['"a.b"', '"é.ü"', 'failed"', '"a+b.(c)"'];
  const texts = ['{"step":"a.b"}', '{"step":"é.ü","x":"\u2028"}', '{"step":"aXb"}', "", '{"step":"push_failed"}', '{"step":"a+b.(c)"}\r', '{"x":"a.b","step":"a.b"}', "naïve"];
  const body = Buffer.from(Array.from({ length: 60 }, (_, i) => texts[(i * 7 + (i >> 2)) % texts.length]).join("\n"));
  for (const tail of ["", "\n", '\n{"step":"a.b"}']) {
    const bytes = Buffer.concat([body, Buffer.from(tail)]);
    const all = bytes.toString("utf8").split("\n");
    const expected = all.filter((line) => names.some((name) => line.includes(name)));
    assert.ok(expected.length > 20);
    assert.deepEqual([...linesHolding(bytes, lineNeedles(names))], expected);
    for (const size of [1, 2, 7, 64, 1_000, bytes.length]) {
      let counted = 0;
      const found: string[] = [];
      const chunks = (async function* () { for (let i = 0; i < bytes.length; i += size) yield i % 2 === 0 ? bytes.subarray(i, i + size) : Buffer.from(bytes.subarray(i, i + size)); })();
      for await (const line of streamLinesHolding(chunks, lineNeedles(names), (lines) => { counted += lines; })) found.push(line);
      assert.deepEqual(found, expected, `chunks of ${size}`);
      assert.equal(counted, all.length - (all.at(-1) === "" ? 1 : 0), `lines counted with chunks of ${size}`);
    }
  }
  assert.deepEqual([...linesHolding(body, lineNeedles([]))], [], "no steps find no lines");
  const text: string[] = [];
  for await (const line of streamLinesHolding((async function* () { yield '{"step":"a.b"}\n{"st'; yield 'ep":"a.b"}'; })(), lineNeedles(names))) text.push(line);
  assert.deepEqual(text, ['{"step":"a.b"}', '{"step":"a.b"}'], "a source of text is searched too");
});

test("a line longer than one searched piece is found whole", async (t) => {
  const { dir } = ownedFixtureDir(t, "read-by-step-long");
  const long = { ts: at(1), step: "review.posted", i: 1, body: "x".repeat(LINE_SEARCH_PIECE_BYTES + 5_000) };
  writeFileSync(join(dir, "ledger.ndjson"), linesOf([row(1), long, row(2), { ...row(3), step: "review.posted", i: 3 }]));
  assert.deepEqual(numbers((await readLedgerUnionRawLinesAsync(dir, { step: "review.posted" })).rawLines), [1, 3]);
  assert.deepEqual(numbers(readLedgerUnionRawLinesSync(dir, { step: "review.posted" }).rawLines), [1, 3]);
});

test("a cut-off archive still reports every row read before the cut", async (t) => {
  const packed = gzipSync(linesOf(Array.from({ length: 40_000 }, (_, i) => row(i))));
  const readWith = async (step?: string[]): Promise<number> => {
    // Each cut archive is reported once a process, so each read has its own.
    const { dir } = ownedFixtureDir(t, "read-by-step-cut");
    const path = join(dir, "ledger.2026-01-01T01-00-00-000Z.ndjson.gz");
    writeFileSync(path, packed);
    truncateSync(path, Math.floor(packed.length / 2));
    let rows = 0;
    const restore = installLedgerArchiveTruncationSink((cut) => { rows = cut.rows_read; });
    try { for await (const _row of openLedgerUnion(dir, step === undefined ? {} : { step })) void _row; } finally { restore(); }
    return rows;
  };
  const everyRow = await readWith();
  assert.ok(everyRow > 1_000);
  assert.equal(await readWith(["review.posted"]), everyRow);
});
