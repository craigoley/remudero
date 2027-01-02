import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { createKeptTexts, offerKeptLiveRows } from "./ledger-union.js";

/**
 * W1-T11210: the live ledger's rows as `readLedgerLines` would return them, kept across calls so each call
 * parses only the bytes appended since the last one.
 *
 * Serve's minute-tick incident-invariants monitor re-read and re-parsed the whole live ledger on its main
 * thread every minute (`parseLedgerContent` under `readLedgerLines`). The parse rules are the same: split on
 * newlines, skip blank lines, drop and report an unparseable complete line. A file whose identity (dev:ino)
 * changed, as a rotation's rename does, that shrank below what was read, or whose first or last-read bytes
 * differ from what was read (a rewrite in place), is read again from its start.
 * W1-T13367: a call whose fstat shows the same identity, size, mtime and ctime as the last full read reads no
 * byte. Any other call reads once, from the 64-byte anchor before `offset` to the end, and takes the next head and
 * anchor from those bytes; it reads the head again only when the file did not grow.
 * A trailing line with no newline yet is parsed for this call but not consumed; while its bytes are unchanged,
 * later calls reuse that parse, including when the newline arrives. A missing file reads as no
 * rows. Any other read error clears the state and is rethrown, so the next call starts over.
 * Rows timed before `nowMs - retainMs`, or with no parseable `ts`, are dropped: no window can reach them.
 * W1-T11260: `keepUntimed` keeps a row with no parseable `ts`, so a tail with an infinite `retainMs` returns
 * every row `readLedgerLines` returns. The sweep's light pass folds rows such as `fix.dispatch` written without one.
 * A returned array is never changed afterwards: a call over no new bytes returns the same array, and new rows
 * yield a new one, so a caller holds a stable snapshot without copying.
 * W1-T18978: `onKeep` is given each row once, before any caller sees it as kept, and `undefined` when the tail starts over.
 * `keepAcrossRotation`: a rotation archives most rows, so a tail that starts over forgets a window it had already read.
 * With this set, the tail holds the file it last read open. When a rotation puts another file in its place, it reads the
 * old file to its end, then the new one, and drops from the new one the rows the rotation carried over.
 */
export type LiveLedgerTail = (nowMs: number) => ReadonlyArray<Record<string, unknown>>;

const NEWLINE = 0x0a;
const ANCHOR_BYTES = 64;

/** W1-T13828: each retained row's parsed time, so the retention pass parses a row's time once, not once a call. */
const rowTimes = new WeakMap<object, number | null>();
function rowMs(row: unknown): number | undefined {
  if (row === null || typeof row !== "object") return undefined;
  const held = rowTimes.get(row);
  if (held !== undefined) return held ?? undefined;
  const { ts } = row as { ts?: unknown };
  const parsed = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  const ms = Number.isFinite(parsed) ? parsed : null;
  rowTimes.set(row, ms);
  return ms ?? undefined;
}

function retained(row: unknown, cutoff: number, keepUntimed: boolean): boolean {
  const t = rowMs(row);
  return t === undefined ? keepUntimed : t > cutoff;
}

function lineFilter(pattern: RegExp): (line: string) => boolean {
  if (!pattern.global && !pattern.sticky) return (line) => pattern.test(line);
  return (line) => {
    const lastIndex = pattern.lastIndex;
    try {
      pattern.lastIndex = 0;
      return pattern.test(line);
    } finally {
      pattern.lastIndex = lastIndex;
    }
  };
}

/** What a tail keeps of one complete line, and of a last line whose newline has not landed yet. */
interface LineReader<T> {
  complete: (line: string) => T;
  unfinished: (line: string) => T | undefined;
}

const PARSED_ROWS: LineReader<Record<string, unknown>> = {
  complete: (line) => JSON.parse(line) as Record<string, unknown>,
  unfinished: (line) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      // A line still being written is not torn yet: it is skipped this call and parsed once its newline lands.
      return undefined;
    }
  },
};

/** The line's own copy: a line cut from the text just read would keep that whole text in memory. */
const RAW_LINES: LineReader<string> = {
  complete: (line) => Buffer.from(line, "utf8").toString("utf8"),
  unfinished: () => undefined,
};

function takeLines<T>(path: string, text: string, out: T[], reader: LineReader<T>, keepLine?: (line: string) => boolean, onTorn?: () => void): void {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    // W1-T13828: a caller that reads only some steps skips every other line before it is parsed.
    if (keepLine && !keepLine(line)) continue;
    try {
      out.push(reader.complete(line));
    } catch {
      onTorn?.();
      console.error(`ledger: dropping unparseable line in ${path}: ${line}`);
    }
  }
}

/** W1-T18962: rows parsed from a last line that has no newline yet; a reader that counts each row once waits for it. */
const unterminatedRows = new WeakSet<object>();
export function isUnterminatedLedgerRow(row: Readonly<Record<string, unknown>>): boolean {
  return row !== null && typeof row === "object" && unterminatedRows.has(row);
}

function tentative<T>(text: string, reader: LineReader<T>, keepLine?: (line: string) => boolean): T | undefined {
  const line = text.trim();
  return !line || (keepLine && !keepLine(line)) ? undefined : reader.unfinished(line);
}

interface TailOptions<T> {
  keepUntimed?: boolean; keepLine?: RegExp; onTorn?: () => void; onKeep?: (rows: readonly T[] | undefined) => void; keepAcrossRotation?: boolean;
  /** Told, at each change, whether the file ends in text with no newline that is not a whole row. */
  onUnfinished?: (unfinished: boolean) => void;
}

export function createLiveLedgerTail(path: string, retainMs: number, opts: TailOptions<Record<string, unknown>> = {}): LiveLedgerTail {
  return createTail(path, retainMs, opts, PARSED_ROWS);
}

/**
 * The live file's lines that match `keepLine`, as written, kept across calls so each call reads only the appended bytes.
 * A complete line that does not parse is kept too, for a caller that counts torn lines; one still being written waits.
 */
export function createLiveLedgerLineTail(path: string, keepLine: RegExp): () => readonly string[] {
  const tail = createTail(path, Number.POSITIVE_INFINITY, { keepUntimed: true, keepLine }, RAW_LINES);
  return () => tail(0);
}

function createTail<T>(path: string, retainMs: number, opts: TailOptions<T>, reader: LineReader<T>): (nowMs: number) => readonly T[] {
  const keepUntimed = opts.keepUntimed === true;
  const keepLine = opts.keepLine && lineFilter(opts.keepLine);
  let identity: string | undefined;
  // W1-T13367: the size and times of the last fstat whose bytes were all read; undefined after a short read or a reset.
  let seenStat: { size: number; mtimeMs: number; ctimeMs: number } | undefined;
  let offset = 0;
  let head: Buffer = Buffer.alloc(0);
  let anchor: Buffer = Buffer.alloc(0);
  let rows: readonly T[] = [];
  // W1-T11260: the last unterminated trailing line, its parse, and the array returned with it.
  let pendingBytes: Buffer = Buffer.alloc(0);
  let pendingRow: T | undefined;
  let withPending: readonly T[] | undefined;
  let held: number | undefined; // the file last read, kept open under `keepAcrossRotation`
  const release = (): void => {
    const fd = held;
    held = undefined;
    if (fd !== undefined) closeSync(fd);
  };
  const reset = (): void => {
    identity = undefined;
    seenStat = undefined;
    offset = 0;
    head = Buffer.alloc(0);
    anchor = Buffer.alloc(0);
    rows = [];
    pendingBytes = Buffer.alloc(0);
    pendingRow = undefined;
    withPending = undefined;
    opts.onKeep?.(undefined);
    opts.onUnfinished?.(false);
  };
  const bytesAt = (fd: number, from: number, length: number): Buffer => {
    const out = Buffer.alloc(length);
    return out.subarray(0, length === 0 ? 0 : readSync(fd, out, 0, length, from));
  };
  /** Every row of the file a rotation replaced: those already read, and those written to it since. */
  const finishReplaced = (fd: number): readonly T[] => {
    const appended: T[] = [];
    takeLines(path, bytesAt(fd, offset, Math.max(0, fstatSync(fd).size - offset)).toString("utf8"), appended, reader, keepLine, opts.onTorn);
    return appended.length > 0 ? rows.concat(appended) : rows;
  };
  return (nowMs) => {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (error) {
      reset();
      release();
      // A missing live ledger reads as no rows, as readLedgerLines' existsSync check returns; anything else is rethrown.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      const seen = `${stat.dev}:${stat.ino}`;
      // The bytes after `offset`: complete lines not yet parsed, then the pending line.
      let chunk: Buffer;
      let replaced: readonly T[] = [];
      const unchanged = seen === identity && seenStat !== undefined && stat.size === seenStat.size &&
        stat.mtimeMs === seenStat.mtimeMs && stat.ctimeMs === seenStat.ctimeMs && stat.size === offset + pendingBytes.length;
      if (unchanged) {
        // W1-T13367: the same file, size and times as the last full read: no byte is read again.
        chunk = pendingBytes;
      } else {
        let from = 0;
        let read: Buffer | undefined;
        if (seen === identity && stat.size >= offset) {
          // One read from the anchor to the end. The anchor's bytes must be unchanged; the head is read again only
          // when the file did not grow, as a rewrite in place of the same or a smaller size can leave it so.
          from = offset - anchor.length;
          read = bytesAt(fd, from, stat.size - from);
          const grew = stat.size > offset + pendingBytes.length;
          const sameHead = from === 0 || grew || bytesAt(fd, 0, head.length).equals(head);
          if (read.length < anchor.length || !read.subarray(0, anchor.length).equals(anchor) || !sameHead) read = undefined;
        }
        if (read === undefined) {
          if (held !== undefined && identity !== undefined && seen !== identity) replaced = finishReplaced(held);
          reset();
          identity = seen;
          from = 0;
          read = bytesAt(fd, 0, stat.size);
        }
        chunk = read.subarray(offset - from);
        const next = offset + chunk.lastIndexOf(NEWLINE) + 1;
        // The new head and anchor come from the bytes just read: the read starts at most ANCHOR_BYTES before `offset`.
        const guard = Math.min(ANCHOR_BYTES, next);
        if (from === 0) head = Buffer.from(read.subarray(0, guard));
        anchor = Buffer.from(read.subarray(next - from - guard, next - from));
        seenStat = from + read.length === stat.size ? { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } : undefined;
      }
      const end = chunk.lastIndexOf(NEWLINE) + 1;
      const appended: T[] = [];
      let start = 0;
      if (pendingRow && chunk[pendingBytes.length] === NEWLINE &&
          chunk.subarray(0, pendingBytes.length).equals(pendingBytes)) {
        if (typeof pendingRow === "object") unterminatedRows.delete(pendingRow);
        appended.push(pendingRow);
        start = pendingBytes.length + 1;
      }
      takeLines(path, chunk.subarray(start, end).toString("utf8"), appended, reader, keepLine, opts.onTorn);
      if (replaced.length > 0) {
        const known = new Set(replaced.map((row) => JSON.stringify(row)));
        appended.splice(0, appended.length, ...replaced, ...appended.filter((row) => !known.has(JSON.stringify(row))));
      }
      offset += end;
      if (appended.length > 0) opts.onKeep?.(appended);
      const cutoff = nowMs - retainMs;
      // Nothing can age out of an unbounded tail that keeps untimed rows, so an unchanged read allocates nothing.
      const dropsNone = cutoff === Number.NEGATIVE_INFINITY && keepUntimed;
      const before = rows;
      if (appended.length > 0) rows = rows.concat(appended);
      if (!dropsNone) {
        const kept = rows.filter((row) => retained(row, cutoff, keepUntimed));
        if (kept.length !== rows.length) rows = kept;
      }
      const tailBytes = chunk.subarray(end);
      if (end > 0 || !tailBytes.equals(pendingBytes)) {
        pendingBytes = Buffer.from(tailBytes);
        pendingRow = tentative(tailBytes.toString("utf8"), reader, keepLine);
        if (pendingRow && typeof pendingRow === "object") unterminatedRows.add(pendingRow);
        opts.onUnfinished?.(pendingRow === undefined && tailBytes.toString("utf8").trim() !== "");
        withPending = undefined;
      }
      if (!pendingRow || !retained(pendingRow, cutoff, keepUntimed)) return rows;
      if (!withPending || rows !== before) withPending = [...rows, pendingRow];
      return withPending;
    } catch (error) {
      reset();
      throw error;
    } finally {
      if (opts.keepAcrossRotation && identity !== undefined) {
        release();
        held = fd;
      } else {
        closeSync(fd);
      }
    }
  };
}

/** W1-T11260: one tail per live ledger path, so a pass parses only bytes appended since the last read. */
const shared = new Map<string, { read: LiveLedgerTail; torn: () => number; unfinished: () => boolean; size: () => { entries: number; approx_bytes: number } }>();

function createSharedTail(path: string) {
  let texts = createKeptTexts(), entries = 0, bytes = 0, torn = 0, unfinished = false;
  const read = createLiveLedgerTail(path, Number.POSITIVE_INFINITY, { keepUntimed: true, onTorn: () => { torn++; }, onUnfinished: (now) => { unfinished = now; }, onKeep: (rows) => {
    if (rows === undefined) {
      texts = createKeptTexts();
      entries = bytes = torn = 0;
    } else {
      bytes += texts.share(rows);
      entries += rows.length;
    }
  } });
  return { read, torn: () => torn, unfinished: () => unfinished, size: () => ({ entries, approx_bytes: entries === 0 ? 0 : bytes + texts.bytes() }) };
}

/**
 * W1-T11260: the live file's rows, as `readLedgerLines` returns them, without re-reading and re-parsing
 * the whole 15 MB file on the daemon's thread for each pass and each PR. A rotation renames the file, which
 * resets its tail, so every row is kept. The array is shared between calls and read-only: a read over no new
 * bytes returns the same array, and an append yields a new one. A caller that mutates it copies it first.
 * W1-T18978: the rows hold each equal text once.
 */
export function readLiveLedgerRows(path: string): ReadonlyArray<Readonly<Record<string, unknown>>> {
  let tail = shared.get(path);
  if (!tail) shared.set(path, tail = createSharedTail(path));
  return tail.read(0);
}

/**
 * W1-T18978: the same rows for a step that runs in the daemon and in short-lived processes alike. Where this process
 * already keeps the shared rows, they are read; where it does not, the file is read for this call and nothing is kept.
 * Either way the answer holds every row written before the call, and a row written later is only in a later answer.
 */
export function liveLedgerRowsNow(path: string): ReadonlyArray<Readonly<Record<string, unknown>>> {
  return shared.has(path) ? readLiveLedgerRows(path)
    : createLiveLedgerTail(path, Number.POSITIVE_INFINITY, { keepUntimed: true })(0);
}

/** The shared rows and torn line count, including an in-flight partial line, if this process already keeps the tail. */
export function keptLiveLedgerRows(path: string): { rows: ReadonlyArray<Record<string, unknown>>; torn: number } | undefined {
  const tail = shared.get(path);
  return tail && { rows: tail.read(0), torn: tail.torn() + Number(tail.unfinished()) };
}

/** A union read of named steps takes these rows instead of parsing the live file again. A damaged or unfinished line is one the
 *  union counts and names, so a file that holds one is read from disk. */
offerKeptLiveRows((path) => {
  const tail = shared.get(path);
  if (tail === undefined) return undefined;
  const rows = tail.read(0);
  return tail.torn() > 0 || tail.unfinished() ? undefined : rows;
});

/** What the shared rows take in the heap, over every file, for the memory census. */
export function sharedLiveLedgerRowsSize(): { entries: number; approx_bytes: number } {
  let entries = 0, approx_bytes = 0;
  for (const { size } of shared.values()) {
    const held = size();
    entries += held.entries;
    approx_bytes += held.approx_bytes;
  }
  return { entries, approx_bytes };
}
