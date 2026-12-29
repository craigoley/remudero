import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { fixedClock } from "./clock.js";
import {
  approximateMemoBytes, createIncrementalLedgerUnion, fingerprintLedgerLine, ledgerLivePath, ledgerRotationDigests,
  listedLedgerFiles, realLedgerFs, rotationStampIso, rotationStatKey,
  type LedgerCorpusEntry, type LedgerGrepFsDeps, type LedgerRotationRecords, type MemoSize,
} from "./ledger-union.js";
import { spendRoleOf } from "./spend-rows.js";
import { utcDayWindowMs, utcWeekWindowMs } from "./time-window.js";

/**
 * W1-T14632: today's cost rows from EVERY ledger file that can hold one: each rotation cut after the UTC day began,
 * and the live file. The cost governor, the skill-eval spend fit and the board's glance read the live file alone,
 * so a rotation cut during the day took its spend out of "today".
 *
 * A row is kept when a day reduction reads it: a `verdict` row (windowCostRows prefers a run's verdict line, priced
 * or not), a row with a numeric `cost_usd`, or a produced-spend row (priced or not). Only the fields those
 * reductions read are kept. The step is not a filter: a row naming a model under an unlisted step is produced spend.
 *
 * The read is incremental, keyed by state dir: an unchanged ledger (listing, each in-day rotation's size and mtime,
 * the live file's inode, size and mtime) returns the last answer and reads nothing; a rotation is loaded once (from
 * its durable digest, else parsed) and kept while it is in the day; the live file is read from where the last call
 * stopped while its inode holds and the 64 bytes before that point are unchanged. The union itself (order, replay
 * dedupe by exact line, `unread`) is createIncrementalLedgerUnion's pass-through read, handed these two hooks.
 * An unreadable rotation is named in `read.unread` and its rows are missing; an unreadable live file throws, as
 * readLedgerLines does.
 *
 * W1-T14650: the window is the reader's own, the UTC day by default. A week reader (createLedgerWeekRowsReader,
 * readLedgerWeekRows) reads the same rows from utcWeekWindowMs's start, under a holder of its own, so the board's
 * week-to-date spend sums every rotation of the week while the daemon's per-tick day read never holds a week of rows.
 */

/** The fields the day reductions read (deriveDayCostUsd, deriveDayUnpricedRows, deriveDayUnpricedSpendBound). */
export const LEDGER_DAY_ROW_FIELDS = ["ts", "run_id", "task_id", "step", "verdict", "cost_usd", "total_cost_usd",
  "notional_cost_usd", "model", "provider", "spend_role", "token_usage_state"] as const;

/** Bump whenever the kept rows or fields change: it keys the durable rotation digests. */
const REDUCER_VERSION = "1";
const LINE_KEY = "_day_row_line_sha256";
const ANCHOR_BYTES = 64;
const NEWLINE = 0x0a;
const DROPPED: Record<string, unknown> = Object.freeze({});
const UNOPENED: LedgerRotationRecords = Object.freeze({ rows: [], torn: 0, tornLines: [] }) as LedgerRotationRecords;

/** True for a row a day reduction reads. */
export function isLedgerDayCostRow(row: Record<string, unknown>): boolean {
  return row.step === "verdict" || typeof row.cost_usd === "number" || spendRoleOf(row) === "produced";
}

function projectDayRow(row: Record<string, unknown>, line: string): Record<string, unknown> {
  if (!isLedgerDayCostRow(row)) return DROPPED;
  const out: Record<string, unknown> = {};
  for (const field of LEDGER_DAY_ROW_FIELDS) if (Object.hasOwn(row, field)) out[field] = row[field];
  out[LINE_KEY] = fingerprintLedgerLine(line);
  return out;
}

const reduceDayRows = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> => rows.filter((row) => row !== DROPPED);

/** What one call read. `dayStart`: the window's start (the UTC day's, or the week's for a week reader).
 *  `rotations`: the in-window rotations the answer covers; `rotationsLoaded`: those loaded on this
 *  call (from a digest or parsed) rather than held; `liveBytesRead`: live bytes past the last read point (the whole
 *  file on a first or reset read); `anchorBytesRead`: the bytes re-read to prove that point unchanged. */
export interface LedgerDayRead {
  dayStart: string;
  rotations: string[];
  rotationsLoaded: string[];
  liveBytesRead: number;
  anchorBytesRead: number;
  unread: string[];
  /** True when the ledger was unchanged and the last answer was returned without a read. */
  unchanged: boolean;
}

export interface LedgerDayRows {
  /** Every row stamped in the reader's window (the UTC day of `nowMs` by default), once, in ledger order (rotations by cut, then the live file). */
  rows: ReadonlyArray<Record<string, unknown>>;
  read: LedgerDayRead;
}

interface DayRotationPart { key: string; read: LedgerRotationRecords; size: MemoSize }
interface DayLiveState { ino: number; committed: number; anchor: Buffer; rows: Array<Record<string, unknown>>; size: MemoSize }
interface DayState {
  rotations: Map<string, DayRotationPart>;
  live?: DayLiveState;
  last?: { signature: string; answer: LedgerDayRows };
}

export type LedgerDayRowsReader = ((stateDir: string, nowMs: number) => LedgerDayRows) & {
  size(): MemoSize;
  lastRead(): LedgerDayRead | undefined;
};

function rowsSize(rows: ReadonlyArray<Record<string, unknown>>): MemoSize {
  return { entries: rows.length, approx_bytes: approximateMemoBytes(rows) + rows.length * 64 };
}

function readAt(fd: number, from: number, length: number): Buffer {
  const buf = Buffer.alloc(Math.max(0, length));
  let at = 0;
  while (at < buf.length) {
    const read = readSync(fd, buf, at, buf.length - at, from + at);
    if (read === 0) break;
    at += read;
  }
  return buf.subarray(0, at);
}

/** Each complete line of `buf` that parses to an object, projected; `torn` counts the lines that do not parse. */
function scanDayLines(buf: Buffer, rows: Array<Record<string, unknown>>): number {
  let torn = 0;
  for (const raw of buf.toString("utf8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // deliberate: a torn line cannot be a cost row; it is counted, as the union counts it, and the read goes on.
      torn += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const projected = projectDayRow(parsed as Record<string, unknown>, line);
    if (projected !== DROPPED) rows.push(projected);
  }
  return torn;
}

/** The `[start, end)` window a reader keeps rows from, for a read at `nowMs`. */
export type LedgerRowsWindow = (nowMs: number) => [start: number, end: number];

/** A reader with its own state; {@link readLedgerDayRows} is the process's one instance. `window` defaults to the UTC
 *  day; a rotation cut at or before its start is never opened. */
export function createLedgerDayRowsReader(holder: string, fsDeps: LedgerGrepFsDeps = realLedgerFs,
  window: LedgerRowsWindow = utcDayWindowMs): LedgerDayRowsReader {
  // Census-visible: the union read goes through the incremental union, with this reader's own rotation and live hooks.
  const union = createIncrementalLedgerUnion({ holder, reducerVersion: REDUCER_VERSION }, fsDeps);
  const statSync = fsDeps.statSync ?? realLedgerFs.statSync;
  const states = new Map<string, DayState>();
  let lastRead: LedgerDayRead | undefined;

  const read = (stateDir: string, nowMs: number): LedgerDayRows => {
    const [dayStartMs, dayEndMs] = window(nowMs);
    const dayStart = fixedClock(dayStartMs).iso();
    const state: DayState = states.get(stateDir) ?? { rotations: new Map() };
    states.set(stateDir, state);
    const inDay = (entry: LedgerCorpusEntry): boolean => !(Date.parse(rotationStampIso(basename(entry.path)) ?? "") <= dayStartMs);

    const listingUnread: string[] = [];
    const { rotations } = listedLedgerFiles(stateDir, fsDeps, (path) => { listingUnread.push(path); });
    const keys = new Map<string, string>();
    let stable = listingUnread.length === 0;
    for (const entry of rotations.filter(inDay)) {
      try {
        keys.set(entry.path, rotationStatKey(statSync(entry.path)));
      } catch {
        // deliberate: an unstattable rotation is never memoized; the union's read reports it unread.
        stable = false;
      }
    }
    const livePath = ledgerLivePath(stateDir);
    let liveKey = "absent";
    try {
      if (fsDeps.existsSync(livePath)) {
        const stat = statSync(livePath);
        liveKey = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      }
    } catch (error) {
      // An unstattable live file is never a cache hit; the union's read decides what it costs.
      stable = false;
      liveKey = `unstattable:${(error as Error)?.message ?? error}`;
    }
    if (liveKey === "absent") state.live = undefined;
    const signature = JSON.stringify([dayStartMs, [...keys], liveKey]);
    if (stable && state.last?.signature === signature) {
      const again: LedgerDayRead = { ...state.last.answer.read, rotationsLoaded: [], liveBytesRead: 0, anchorBytesRead: 0, unchanged: true };
      lastRead = again;
      return { rows: state.last.answer.rows, read: again };
    }

    const covered: string[] = [];
    const loaded: string[] = [];
    const kept = new Map<string, DayRotationPart>();
    let liveBytesRead = 0;
    let anchorBytesRead = 0;
    let digests: ReturnType<typeof ledgerRotationDigests> | undefined;
    const rotationRecords = (entry: LedgerCorpusEntry, parse: () => LedgerRotationRecords): LedgerRotationRecords => {
      if (!inDay(entry)) return UNOPENED;
      covered.push(basename(entry.path));
      const key = keys.get(entry.path) ?? rotationStatKey(statSync(entry.path));
      const held = state.rotations.get(entry.path);
      if (held?.key === key) {
        kept.set(entry.path, held);
        return held.read;
      }
      digests ??= ledgerRotationDigests(stateDir, reduceDayRows,
        { holder, reducerVersion: REDUCER_VERSION, projectLine: projectDayRow }, fsDeps);
      const records = digests.rotationRecords(entry, parse);
      loaded.push(basename(entry.path));
      kept.set(entry.path, { key, read: records, size: rowsSize(records.rows) });
      return records;
    };
    let liveError: unknown;
    const liveRecords = (path: string): LedgerRotationRecords => {
      try {
        return readLive(path);
      } catch (error) {
        // The union counts a failed live read as unread and goes on; this reader rethrows it below, as a whole-file
        // read of the live file (readLedgerLines) throws, so a caller never takes a partial day for the whole one.
        liveError = error;
        throw error;
      }
    };
    const readLive = (path: string): LedgerRotationRecords => {
      const fd = openSync(path, "r");
      try {
        const stat = fstatSync(fd);
        let base = state.live?.ino === stat.ino && stat.size >= state.live.committed ? state.live : undefined;
        if (base !== undefined && base.anchor.length > 0) {
          const anchor = readAt(fd, base.committed - base.anchor.length, base.anchor.length);
          anchorBytesRead += anchor.length;
          if (!anchor.equals(base.anchor)) base = undefined;
        }
        const start = base?.committed ?? 0;
        const buf = readAt(fd, start, stat.size - start);
        liveBytesRead += buf.length;
        const complete = buf.lastIndexOf(NEWLINE) + 1;
        const added: Array<Record<string, unknown>> = [];
        const torn = scanDayLines(buf.subarray(0, complete), added);
        const rows = base === undefined ? added : base.rows.concat(added);
        const committed = start + complete;
        const anchor = Buffer.concat([base?.anchor ?? Buffer.alloc(0), buf.subarray(0, complete)]);
        const prior = base?.size ?? { entries: 0, approx_bytes: 0 };
        const grown = rowsSize(added);
        state.live = { ino: stat.ino, committed, anchor: Buffer.from(anchor.subarray(Math.max(0, anchor.length - ANCHOR_BYTES))), rows,
          size: { entries: prior.entries + grown.entries, approx_bytes: prior.approx_bytes + grown.approx_bytes } };
        // A last line with no newline yet is read, as a whole-file read reads it, but never committed.
        const fragment: Array<Record<string, unknown>> = [];
        scanDayLines(buf.subarray(complete), fragment);
        return { rows: fragment.length === 0 ? rows : rows.concat(fragment), torn, tornLines: [] };
      } finally {
        closeSync(fd);
      }
    };

    const lines = new Set<unknown>();
    const result = union(stateDir, {
      rotationRecords, liveRecords, dedupe: false,
      where: (row) => {
        const line = row[LINE_KEY];
        if (lines.has(line)) return false;
        lines.add(line);
        return true;
      },
    });
    if (liveError !== undefined) {
      state.live = undefined;
      throw liveError;
    }
    state.rotations = kept;
    const rows: Array<Record<string, unknown>> = [];
    for (const row of result.rows) {
      const ms = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
      if (!(ms >= dayStartMs && ms < dayEndMs)) continue;
      const { [LINE_KEY]: _line, ...fields } = row;
      rows.push(fields);
    }
    const unread = [...listingUnread, ...result.unread].map((path) => basename(path));
    lastRead = { dayStart, rotations: covered, rotationsLoaded: loaded, liveBytesRead, anchorBytesRead, unread, unchanged: false };
    const answer: LedgerDayRows = { rows: Object.freeze(rows), read: lastRead };
    state.last = stable && unread.length === 0 ? { signature, answer } : undefined;
    return answer;
  };

  return Object.assign(read, {
    size: (): MemoSize => {
      let entries = 0;
      let approx_bytes = 0;
      for (const state of states.values()) {
        for (const part of state.rotations.values()) { entries += part.size.entries; approx_bytes += part.size.approx_bytes; }
        if (state.live) { entries += state.live.size.entries; approx_bytes += state.live.size.approx_bytes + state.live.anchor.length; }
        if (state.last) approx_bytes += rowsSize(state.last.answer.rows).approx_bytes;
      }
      return { entries, approx_bytes };
    },
    lastRead: (): LedgerDayRead | undefined => lastRead,
  });
}

export const LEDGER_DAY_ROWS_HOLDER = "ledger-day-rows";
let processReader: LedgerDayRowsReader | undefined;

/** Today's (the UTC day of `nowMs`) cost rows across every rotation of the day and the live file of `stateDir`,
 *  read through the process's one {@link createLedgerDayRowsReader}. */
export function readLedgerDayRows(stateDir: string, nowMs: number): LedgerDayRows {
  processReader ??= createLedgerDayRowsReader(LEDGER_DAY_ROWS_HOLDER);
  return processReader(stateDir, nowMs);
}

/**
 * W1-T19745: {@link readLedgerDayRows} for a caller that spends against the answer. A ledger file of the day that cannot be
 * read is read once more at once, since a rotation being packed is gone for a moment only. If it still cannot be read, the
 * day's spend is unknown and this throws, naming the file: the caller holds new spend and asks again on its next tick.
 */
export function readWholeLedgerDayRows(stateDir: string, nowMs: number, read: typeof readLedgerDayRows = readLedgerDayRows): LedgerDayRows {
  const first = read(stateDir, nowMs);
  const day = first.read.unread.length === 0 ? first : read(stateDir, nowMs);
  if (day.read.unread.length === 0) return day;
  throw new Error(`the day's spend is incomplete, unread: ${day.read.unread.join(", ")}`);
}

/** The process reader's held rows, for the daemon's `memo_sizes`; zero before its first read. */
export function ledgerDayRowsMemoSize(): MemoSize {
  return processReader?.size() ?? { entries: 0, approx_bytes: 0 };
}

/** What the process reader's last call read; undefined before its first read. */
export function ledgerDayRowsLastRead(): LedgerDayRead | undefined {
  return processReader?.lastRead();
}

/** W1-T14650: a reader of the UTC week to date (utcWeekWindowMs), with its own state and rotation digests. */
export function createLedgerWeekRowsReader(holder: string, fsDeps: LedgerGrepFsDeps = realLedgerFs): LedgerDayRowsReader {
  return createLedgerDayRowsReader(holder, fsDeps, utcWeekWindowMs);
}

export const LEDGER_WEEK_ROWS_HOLDER = "ledger-week-rows";
let processWeekReader: LedgerDayRowsReader | undefined;

/** This UTC week's (to `nowMs`) cost rows across every rotation of the week and the live file of `stateDir`, read
 *  through the process's one week reader: the board's, never the daemon's day reader. */
export function readLedgerWeekRows(stateDir: string, nowMs: number): LedgerDayRows {
  processWeekReader ??= createLedgerWeekRowsReader(LEDGER_WEEK_ROWS_HOLDER);
  return processWeekReader(stateDir, nowMs);
}

/** What the process week reader's last call read; undefined before its first read. */
export function ledgerWeekRowsLastRead(): LedgerDayRead | undefined {
  return processWeekReader?.lastRead();
}
