/**
 * W1-T16865. W1-T16850 framed ndjsonLines' Buffer input on LF bytes, but joined each chunk to the carried partial line
 * with Buffer.concat and copied the torn tail with Buffer.from: a streamed union read copied more bytes than it read.
 * A line that spans chunks is now joined from its own bytes only, and the rest of each chunk is framed in place.
 */
import assert from "node:assert/strict";
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { createGunzip, gunzipSync } from "node:zlib";
import { ndjsonLines, openLedgerUnion, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

/** Deterministic PRNG, so every run reads the same corpus. */
function prng(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

const WORDS = ["queue", "governor", "admission", "held", "review", "lane", "sweep", "rotation", "ledger", "memo", "stall", "fix",
  "dispatch", "claim", "retry", "budget"];
const MARKS = ["—", "…", "→", "’", "“", "”", "≥", "·", "§", "✔", "✖", "ℹ", "é", "😀"];

/**
 * Rows in the live ledger's shape (the daemon's own writers: spawn.routed, incident.event, sweep.fix.prepare_timing,
 * review.replay_input, runtime.loop_stall_profile, daemon.admission_held), about 200 B to 6 KB each, some carrying
 * multi-byte text as PR titles, verdict lines and admission details do.
 */
function productionShapedRows(count: number, seed = 16865): Array<Record<string, unknown>> {
  const pick = prng(seed);
  const words = (n: number): string => Array.from({ length: n }, (_, k) =>
    (k % 7 === 6 ? MARKS[pick(MARKS.length)]! : WORDS[pick(WORDS.length)]!)).join(" ");
  const sha = (): string => Array.from({ length: 40 }, () => "0123456789abcdef"[pick(16)]).join("");
  const frame = (): Record<string, unknown> => ({ function: `${WORDS[pick(WORDS.length)]}Rows`, url: `file:///app/dist/lib/${WORDS[pick(WORDS.length)]}.js`,
    line: pick(20000), self_ms: pick(900), caller: { function: "ndjsonLines", url: "file:///app/dist/lib/ledger-union.js", line: 141 } });
  const rows: Array<Record<string, unknown>> = [];
  for (let k = 0; k < count; k++) {
    const task = `W1-T${16000 + pick(900)}`;
    const base = { ts: new Date(Date.UTC(2026, 11, 13, 19, 35) + k * 997).toISOString(), host: "remudero-host", actor_pid: 4100 + pick(50),
      run_id: `run-${task}-${1797200000000 + k}`, task_id: task };
    const kind = pick(10);
    const row = kind < 3 ? { ...base, step: "spawn.routed", lane: "build", via: "queue", sync_ms: pick(40), command: "node --import tsx bin/rmd.ts review", actor: "daemon" }
      : kind < 5 ? { ...base, step: "incident.event", kind: "stall", source: "loop", name: "loop_stall", message: words(12 + pick(30)), actor: "daemon" }
      : kind < 6 ? { ...base, step: "sweep.fix.prepare_timing", lane: "fix", pr_number: 22000 + pick(300), head_sha: sha(), stage: "preflight", elapsed_ms: pick(90000), actor: "daemon" }
      : kind < 8 ? { ...base, step: "review.replay_input", lane: "review", review_attempt_id: `ra-${k}`, review_input_digest: sha(), pr_url: `https://github.com/o/r/pull/${22000 + k}`,
        head_sha: sha(), reviewer_code_sha: sha(), input: { stage: "verdict", plan_only: false, required_semantic: true, criteria_count: 1 + pick(5), risk_present: true,
          budget_present: false, untasked: false, head_task_resolved: true, own_task_record_missing: false, reviewer_outcome: "pass",
          verdict_lines: Array.from({ length: 1 + pick(4) }, (_, n) => `REVIEW_VERDICT ${n + 1}: PASS — ${words(10 + pick(20))}`) },
        input_digest: sha(), recorded_class: "pass", reason: words(8), actor: "daemon" }
      : kind < 9 ? { ...base, step: "runtime.loop_stall_profile", lag_ms: pick(4000), sync_spawn_ms: 0, unattributed_ms: pick(300), bound_ms: 250, unprofiled_ms: 0,
        profiled_ms: pick(4000), chunks: 1 + pick(8), top_frames: Array.from({ length: 5 + pick(12) }, frame),
        top_inclusive: Array.from({ length: 5 }, frame), top_callers: Array.from({ length: 5 }, frame), sync_spawn_profiled_ms: 0, sync_spawn_callers: [], actor: "daemon" }
      : { ...base, step: "daemon.admission_held", lane: "build", surface: "dispatch", control: "queue-governor", detail: words(60 + pick(900)), reason: words(6), actor: "daemon" };
    rows.push({ ...row, seq: k });
  }
  return rows;
}

const bytesOf = (rows: string[], tail = ""): Buffer => Buffer.from(`${rows.join("\n")}\n${tail}`, "utf8");

function cut(buf: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 0; at < buf.length; at += size) out.push(buf.subarray(at, at + size));
  return out;
}

async function* source(chunks: ReadonlyArray<Buffer | string>): AsyncGenerator<Buffer | string> {
  for (const chunk of chunks) yield chunk;
}

/**
 * The bytes of each line (up to its LF) that the chunk boundaries split, plus the torn tail: the most a reader that
 * frames lines inside their own chunk has to copy. `lengths` are the chunk lengths in order.
 */
function crossingBytes(buf: Buffer, lengths: number[]): { bytes: number; lines: number } {
  const chunkOf = new Int32Array(buf.length + 1);
  let at = 0;
  lengths.forEach((length, index) => { chunkOf.fill(index, at, at + length); at += length; });
  assert.equal(at, buf.length, "the chunk lengths cover the whole input");
  let bytes = 0;
  let lines = 0;
  let start = 0;
  for (let newline = buf.indexOf(0x0a); newline >= 0; newline = buf.indexOf(0x0a, start)) {
    if (chunkOf[start] !== chunkOf[newline]) { bytes += newline - start; lines++; }
    start = newline + 1;
  }
  return { bytes: bytes + (buf.length - start), lines };
}

type BufferStatic = "concat" | "from" | "alloc" | "allocUnsafe" | "allocUnsafeSlow" | "copyBytesFrom";

/** Spies that call the real Buffer statics through and sum the bytes each returned. */
function spyCopies(t: TestContext, names: BufferStatic[]): { bytes: () => number; calls: () => number; restore: () => void } {
  const mocks = names.map((name) => t.mock.method(Buffer as unknown as Record<string, (...args: unknown[]) => unknown>, name));
  const results = (): Buffer[] => mocks.flatMap((m) => m.mock.calls.map((call) => call.result as Buffer | undefined))
    .filter((r): r is Buffer => r !== undefined);
  return {
    bytes: () => results().reduce((sum, r) => sum + r.length, 0),
    calls: () => results().length,
    restore: () => { for (const m of mocks) m.mock.restore(); },
  };
}

const kib = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`;

test("W1-T16865 criterion 1: ndjsonLines copies through the Buffer statics no more than twice the bytes of the lines that cross a chunk boundary plus the torn tail", async (t) => {
  const rows = productionShapedRows(2400).map((row) => JSON.stringify(row));
  const tornTail = `{"ts":"2026-12-13T22:03:00.000Z","step":"incident.event","message":"torn — mid-write`;
  const input = bytesOf(rows, tornTail);
  const expected = [...rows, tornTail];
  // 64 KiB is fs.createReadStream's chunk; 16 KiB is createGunzip's.
  for (const size of [64 * 1024, 16 * 1024]) {
    const chunks = cut(input, size);
    const crossing = crossingBytes(input, chunks.map((chunk) => chunk.length));
    const spy = spyCopies(t, ["concat", "from", "alloc", "allocUnsafe", "allocUnsafeSlow", "copyBytesFrom"]);
    const lines: string[] = [];
    try {
      for await (const line of ndjsonLines(source(chunks))) lines.push(line);
    } finally {
      spy.restore();
    }
    t.diagnostic(`${kib(size)} chunks: ${kib(input.length)} read, ${crossing.lines} lines cross a boundary (${kib(crossing.bytes)} with the tail), ` +
      `${kib(spy.bytes())} copied in ${spy.calls()} calls`);
    assert.deepEqual(lines, expected, `every row and the torn tail are read whole at ${kib(size)} chunks`);
    assert.ok(crossing.lines > 0 && spy.calls() > 0, "positive control: lines cross a boundary and the spies saw their copies");
    assert.ok(spy.bytes() <= 2 * crossing.bytes,
      `${kib(size)} chunks copied ${kib(spy.bytes())} for ${kib(crossing.bytes)} of boundary-crossing lines in a ${kib(input.length)} input`);
  }
});

test("W1-T16865 criterion 2: a union read over a gzip rotation and the live ledger copies only the lines that cross a chunk boundary and yields the sync reader's rows", async (t) => {
  const rows = productionShapedRows(3600);
  const half = rows.length / 2;
  const { dir, path: livePath } = writeLedger(rows.slice(half), { rotations: [{ at: "2026-12-13T19:35:00.000Z", gz: true, rows: rows.slice(0, half) }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archives = readdirSync(dir).filter((name) => name.endsWith(".ndjson.gz"));
  assert.equal(archives.length, 1, "the fixture holds one gzip rotation");
  const archivePath = join(dir, archives[0]!);
  const archived = gunzipSync(readFileSync(archivePath));
  const live = readFileSync(livePath);
  assert.equal(archived.length + live.length, bytesOf(rows.map((row) => JSON.stringify(row))).length, "the two files hold every row");
  const highWaterMark = 16 * 1024;
  const liveChunks: number[] = [];
  const io = {
    readdirSync: (path: string) => readdirSync(path),
    existsSync: (path: string) => existsSync(path),
    statSync: (path: string) => statSync(path),
    createReadStream: (path: string, options?: { start?: number; end?: number }): Readable => {
      const stream = createReadStream(path, { ...options, highWaterMark });
      if (path === livePath) stream.on("data", (chunk: Buffer | string) => { liveChunks.push(chunk.length); });
      return stream;
    },
  };
  // The decompressed chunks createGunzip yields for this archive read at this highWaterMark.
  const archiveChunks: number[] = [];
  for await (const chunk of createReadStream(archivePath, { highWaterMark }).pipe(createGunzip())) archiveChunks.push((chunk as Buffer).length);

  const spy = spyCopies(t, ["concat", "from"]);
  const read: Array<Record<string, unknown>> = [];
  try {
    for await (const row of openLedgerUnion(dir, {}, io)) read.push(row);
  } finally {
    spy.restore();
  }
  const crossingArchive = crossingBytes(archived, archiveChunks);
  const crossingLive = crossingBytes(live, liveChunks);
  const crossing = crossingArchive.bytes + crossingLive.bytes;
  const decompressed = archived.length + live.length;
  t.diagnostic(`${kib(decompressed)} read in ${archiveChunks.length} + ${liveChunks.length} chunks; ${crossingArchive.lines + crossingLive.lines} lines ` +
    `cross a boundary (${kib(crossing)}); ${kib(spy.bytes())} copied in ${spy.calls()} calls`);
  assert.equal(read.length, rows.length, "positive control: the union read every row");
  assert.ok(archiveChunks.length > 1 && liveChunks.length > 1 && crossingArchive.lines > 0 && crossingLive.lines > 0,
    "positive control: both files were read in many chunks with lines across their boundaries");
  assert.deepEqual(read, readLedgerUnionRecordsSync(dir).rows, "the streamed union yields the sync reader's rows");
  assert.ok(spy.bytes() <= 2 * crossing,
    `the union read copied ${kib(spy.bytes())} through Buffer.concat and Buffer.from for ${kib(crossing)} of boundary-crossing lines in ${kib(decompressed)}`);
});

const RANGE_ERROR = "ledger-row-byte-bound";

/** The lines, oversized callbacks and error a reader yields: the shape both sides of criterion 3 compare. */
async function events(chunks: ReadonlyArray<Buffer | string>, maxRowBytes: number, withCallback: boolean): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const line of ndjsonLines(source(chunks), maxRowBytes, undefined, withCallback ? () => { out.push("<oversized>"); } : undefined)) out.push(line);
  } catch (error) {
    out.push(`<error ${(error as Error).message}>`);
  }
  return out;
}

/** The oracle: the joined input split on LF bytes, each line decoded whole and its CR dropped. */
function expectedEvents(whole: Buffer, maxRowBytes: number, withCallback: boolean): string[] {
  const out: string[] = [];
  const emit = (text: string): boolean => {
    if (text.length * 2 > maxRowBytes) {
      if (!withCallback) { out.push(`<error ${RANGE_ERROR}>`); return false; }
      out.push("<oversized>");
    } else out.push(text.endsWith("\r") ? text.slice(0, -1) : text);
    return true;
  };
  let start = 0;
  for (let newline = whole.indexOf(0x0a); newline >= 0; newline = whole.indexOf(0x0a, start)) {
    if (!emit(whole.toString("utf8", start, newline))) return out;
    start = newline + 1;
  }
  const tail = whole.toString("utf8", start);
  if (tail) emit(tail);
  return out;
}

/** The chunking with the first all-ASCII chunk after two Buffer chunks turned into a string (a decoded stream's chunk). */
function withStringChunk(chunks: Buffer[]): Array<Buffer | string> | undefined {
  const at = chunks.findIndex((chunk, index) => index >= 2 && chunk.every((byte) => byte < 0x80));
  if (at < 0) return undefined;
  return chunks.map((chunk, index) => (index === at ? chunk.toString("latin1") : chunk));
}

test("W1-T16865 criterion 3: ndjsonLines yields the lines, oversized callbacks and errors of splitting the joined input on LF, for every chunking", async () => {
  const rows = productionShapedRows(60, 7).map((row) => JSON.stringify(row)).filter((row) => Buffer.byteLength(row) < 1200).slice(0, 8);
  const four = "\u{1d11e}"; // a 4-byte character (U+1D11E)
  const longest = Math.max(...rows.map((row) => row.length));
  const oversized = JSON.stringify({ ts: "2026-12-13T20:00:00.000Z", step: "daemon.admission_held", detail: `held — ${"é·".repeat(longest)} ${four}` });
  const middle = Buffer.from([
    `{"ts":"2026-12-13T20:00:01.000Z","step":"incident.event","message":"é § — ’ ${four} ✔"}\r`,
    "",
    rows[0],
    oversized,
    `{"ts":"2026-12-13T20:00:02.000Z","step":"spawn.routed","command":"rmd review"}\r`,
    ...rows.slice(1),
  ].join("\n"), "utf8");
  const inputs: Record<string, Buffer> = {
    "a torn last line": Buffer.concat([middle, Buffer.from(`\n{"ts":"2026-12-13T20:00:03.000Z","message":"torn —`, "utf8")]),
    "a torn last line ending mid-character": Buffer.concat([middle, Buffer.from(`\n{"message":"torn ${four}`, "utf8").subarray(0, -2)]),
    "an LF-terminated input": Buffer.concat([middle, Buffer.from("\n\n")]),
  };
  const oversizedBytes = Buffer.byteLength(oversized);
  // Unbounded; a bound only the oversized row breaks; one it breaks by one character; one it passes by its
  // characters though its bytes are over (the bound counts UTF-16 units, so the byte pre-check must not decide).
  const bounds = [Number.POSITIVE_INFINITY, 2 * longest + 4, 2 * oversized.length - 1, 2 * oversized.length];
  const oracle = new Map<string, string[]>();
  for (const [name, input] of Object.entries(inputs)) {
    for (const bound of bounds) for (const withCallback of [false, true]) oracle.set(`${name}|${bound}|${withCallback}`, expectedEvents(input, bound, withCallback));
  }
  let cases = 0;
  let stringCases = 0;
  for (const [name, input] of Object.entries(inputs)) {
    for (let size = 1; size <= oversizedBytes + 64; size++) {
      const chunks = cut(input, size);
      const variants: Array<[string, Array<Buffer | string>]> = [["buffers", chunks]];
      const mixed = withStringChunk(chunks);
      if (mixed !== undefined) variants.push(["a string chunk after Buffer chunks", mixed]);
      for (const [shape, sequence] of variants) {
        for (const bound of bounds) {
          for (const withCallback of bound === Number.POSITIVE_INFINITY ? [false] : [false, true]) {
            const got = await events(sequence, bound, withCallback);
            const want = oracle.get(`${name}|${bound}|${withCallback}`)!;
            if (got.length !== want.length || got.some((line, index) => line !== want[index])) {
              assert.deepEqual(got, want, `${name}, ${size}-byte chunks, ${shape}, bound ${bound}, ${withCallback ? "with" : "without"} onOversizedRow`);
            }
            cases++;
            if (shape !== "buffers") stringCases++;
          }
        }
      }
    }
  }
  assert.ok(cases > 10_000 && stringCases > 1000, `positive control: ${cases} chunkings compared, ${stringCases} with a string chunk`);
  // The oracle sees what it guards: each bound drops the oversized row or passes it as designed, and a torn character decodes.
  const lf = inputs["an LF-terminated input"]!;
  assert.equal(expectedEvents(lf, bounds[1]!, true).filter((event) => event === "<oversized>").length, 1, "positive control: one row breaks the row bound");
  assert.equal(expectedEvents(lf, bounds[2]!, true).filter((event) => event === "<oversized>").length, 1, "positive control: the row breaks it by one character");
  assert.equal(expectedEvents(lf, bounds[3]!, true).includes("<oversized>"), false, "positive control: by its characters the row passes");
  assert.ok(2 * oversizedBytes > bounds[3]!, "positive control: by its bytes the row is over");
  assert.equal(expectedEvents(lf, bounds[1]!, false).at(-1), `<error ${RANGE_ERROR}>`, "positive control: without a callback the bound ends the read");
  assert.equal(expectedEvents(inputs["a torn last line ending mid-character"]!, Infinity, false).at(-1)!.endsWith("\ufffd"), true,
    "positive control: the torn character decodes to U+FFFD");

  // Every split point of lines holding a 2-, 3- and 4-byte character, in two and three chunks.
  const split = Buffer.from(`{"a":"é"}\n{"b":"—"}\r\n{"c":"${four}"}\n\n{"d":"é—${four}`, "utf8");
  const whole = expectedEvents(split, Infinity, false);
  assert.deepEqual(whole, ['{"a":"é"}', '{"b":"—"}', `{"c":"${four}"}`, "", `{"d":"é—${four}`]);
  for (let i = 0; i <= split.length; i++) {
    for (let j = i; j <= split.length; j++) {
      assert.deepEqual(await events([split.subarray(0, i), split.subarray(i, j), split.subarray(j)], Infinity, false), whole, `split at bytes ${i} and ${j}`);
    }
  }
});
