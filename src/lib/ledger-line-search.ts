/**
 * lib/ledger-line-search.ts — finds the ledger lines that name a wanted step without decoding the other lines.
 *
 * WHY: OBSERVED 2026-12-26 on core, in the daemon's `daemon.main_thread_cpu` row: `openLedgerUnion` took 130 s of the main
 * thread in half an hour. Cutting the file into strings was 45 s of it, and the nameless functions of that file, the check
 * of every string for every step's name among them, took 50 s. A read by step keeps a few lines in a thousand. MEASURED on
 * a 60 MB file: one search for all the names takes about 22 ms for one step or for twenty; line by line it took 45 ms for
 * one and 387 ms for twenty.
 *
 * The search runs over the bytes as Latin-1, one character a byte, so an index in the text is an index in the buffer.
 */
const LF = 10;
/** Text is searched in pieces of this size, so one call never makes a string near V8's limit. */
export const LINE_SEARCH_PIECE_BYTES = 1 << 20;

/** Finds the first of some byte strings, from its `lastIndex` on. */
export type LineNeedles = RegExp;

/** One search for every string in `needles`, each matched as its UTF-8 bytes. No needles find nothing. */
export function lineNeedles(needles: readonly string[]): LineNeedles {
  if (needles.length === 0) return /(?!)/g;
  return new RegExp(needles.map((needle) => Buffer.from(needle, "utf8").toString("latin1").replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join("|"), "g");
}

/** The lines of `buf` from `start` that hold a needle, in order. `start` begins a line; a last line needs no line feed. */
export function* linesHolding(buf: Buffer, needles: LineNeedles, start = 0): Generator<string> {
  while (start < buf.length) {
    const cut = buf.indexOf(LF, Math.min(start + LINE_SEARCH_PIECE_BYTES, buf.length) - 1);
    const end = cut < 0 ? buf.length : cut + 1;
    const text = buf.toString("latin1", start, end);
    let from = 0;
    for (;;) {
      // Set at every step: a caller may run another search with the same needles between two lines.
      needles.lastIndex = from;
      const hit = needles.exec(text);
      if (hit === null) break;
      const feed = text.indexOf("\n", hit.index);
      const lineEnd = feed < 0 ? text.length : feed;
      yield buf.toString("utf8", start + text.lastIndexOf("\n", hit.index) + 1, start + lineEnd);
      from = lineEnd;
    }
    start = end;
  }
}

/** How many lines `buf` holds, counted by their line feeds. */
function lineFeeds(buf: Buffer): number {
  let feeds = 0;
  for (let at = buf.indexOf(LF); at >= 0; at = buf.indexOf(LF, at + 1)) feeds += 1;
  return feeds;
}

/**
 * {@link linesHolding} over a byte stream. A row cut by a chunk is joined, never the whole chunk. `onLines` hears how many
 * lines were passed over or yielded so far, for a caller that reports how far a read got.
 */
export async function* streamLinesHolding(input: AsyncIterable<Buffer | string>, needles: LineNeedles, onLines?: (lines: number) => void): AsyncGenerator<string> {
  let carry: Buffer[] = [];
  for await (const read of input) {
    const chunk = typeof read === "string" ? Buffer.from(read) : read;
    const first = chunk.indexOf(LF);
    if (first < 0) {
      carry.push(chunk);
      continue;
    }
    let from = 0;
    if (carry.length > 0) {
      from = first + 1;
      const joined = Buffer.concat([...carry, chunk.subarray(0, first)]);
      carry = [];
      yield* linesHolding(joined, needles);
    }
    const end = chunk.lastIndexOf(LF) + 1;
    if (end > from) yield* linesHolding(chunk.subarray(from, end), needles);
    onLines?.(lineFeeds(chunk));
    if (end < chunk.length) carry.push(chunk.subarray(end));
  }
  if (carry.length === 0) return;
  yield* linesHolding(Buffer.concat(carry), needles);
  onLines?.(1);
}
