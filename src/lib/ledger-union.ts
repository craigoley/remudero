import { closeSync as nodeCloseSync, createReadStream as nodeCreateReadStream, existsSync as nodeExistsSync, fstatSync, mkdirSync as nodeMkdirSync, openSync as nodeOpenSync, readFileSync as nodeReadFileSync, readSync as nodeReadSync, readdirSync as nodeReaddirSync, renameSync as nodeRenameSync, statSync as nodeStatSync, unlinkSync as nodeUnlinkSync, writeFileSync as nodeWriteFileSync } from "node:fs";
import { createHash, hash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isMainThread, parentPort, threadId, Worker, workerData, type MessagePort } from "node:worker_threads";
import { addAbortSignal, Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { pipeline } from "node:stream/promises";
import { mkdir as nodeMkdir, readFile as nodeReadFile, readdir as nodeReaddir, rename as nodeRename, stat as nodeStat, unlink as nodeUnlink, writeFile as nodeWriteFile } from "node:fs/promises";
import { promisify } from "node:util";
import { constants as zlibConstants, createGunzip, gunzip as nodeGunzip, gunzipSync as nodeGunzipSync, zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from "node:zlib";
import {
  LEDGER_CARRIED_PREFIX_SUFFIX,
  LEDGER_FILENAME,
  LEDGER_RETAINED_STEPS_SUFFIX,
  LEDGER_ROTATION_LOCK_SUFFIX,
  LEDGER_SECURITY_PRODUCER_LOCK_SUFFIX,
  LEDGER_STAGE_TAGS,
} from "./ledger-path.js";
import { NEVER_ROTATE_FILENAME } from "./log-rotation.js";
import { LEDGER_COLD_DIRNAME, noteLedgerColdReach, readLedgerColdIndex, type LedgerColdExcluded, type LedgerColdIndexRead } from "./ledger-cold-index.js";
import { LINE_SEARCH_PIECE_BYTES, lineNeedles, linesHolding, streamLinesHolding } from "./ledger-line-search.js";
import {
  LEDGER_KEY_MANIFEST_HOLDER,
  LEDGER_KEY_MANIFEST_VERSION,
  ledgerKeyManifestDirectory,
  ledgerArchiveMayHold,
  ledgerArchiveMayHoldSync,
  ledgerRowMatchesKeys,
  pruneLedgerKeyManifests,
  readLedgerKeyManifest,
  rememberedArchiveSpan,
  streamLedgerKeyManifest,
  type LedgerKeyQuery,
} from "./ledger-key-manifest.js";

const ROTATION_READ_SPAN_START = stackFrames()[1];

function rotationReadSpanHead(): NodeJS.CallSite | undefined {
  return stackFrames()[1];
}

type LedgerExactDedupeOptions = import("./ledger-exact-dedupe.js").LedgerExactDedupeOptions & {
  createLedgerExactDedupe: typeof import("./ledger-exact-dedupe.js").createLedgerExactDedupe;
};
type LedgerExactIndex = ReturnType<typeof import("./ledger-exact-dedupe.js").createLedgerExactDedupe>;

export interface MemoSize { entries: number; approx_bytes: number }

/** Serialized payload bytes, including nested Maps/Sets; an estimate, not a V8 heap measurement. */
export function approximateMemoBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, (_key, item) =>
    item instanceof Map ? [...item] : item instanceof Set ? [...item] : item) ?? "");
}

/** V8 on 64-bit with full pointers: an object's header and its 8-byte slots, and a one-byte string's header. */
const OBJECT_HEADER_BYTES = 24, SLOT_BYTES = 8, STRING_HEADER_BYTES = 16;
const aligned = (bytes: number): number => Math.ceil(bytes / SLOT_BYTES) * SLOT_BYTES;

/** The texts one reader's kept rows hold: {@link createKeptTexts}. */
export interface KeptTexts {
  /** Point every text in `rows` at the one already held, in place, and answer what the rows take without their texts. */
  share: (rows: ReadonlyArray<Record<string, unknown>>) => number;
  /** What the texts take, with the table that finds them. */
  bytes: () => number;
}

/** Every character counts: texts that differ in one place only are common in a ledger, and must not share a place. */
function textHash(text: string): number {
  let hash = text.length;
  for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return (hash ^ (hash >>> 15)) >>> 0;
}

/**
 * W1-T18941: ROWS THAT ARE KEPT HOLD EACH EQUAL TEXT ONCE. `JSON.parse` and a message from a worker thread build a new
 * string for every value, so a history of 90,000 rows held the same step name, commit id and provenance 90,000 times.
 * A reader keeps its texts as long as its rows: a row that arrives later finds the text an older row holds, and an
 * archive that leaves takes only its rows' own bytes off the count, since its texts stay here for the rows that share
 * them ({@link keptTextsAreStale} says when to start again). The table is an array and a list of 4-byte places,
 * about 18 bytes a text where a Map takes 28 to 56. A frozen row is left as it is. A BigInt, which no digest can store,
 * is refused as `JSON.stringify` refuses it.
 */
export function createKeptTexts(): KeptTexts {
  const texts: string[] = [];
  let places = new Int32Array(0);
  let textBytes = 0, bytes = 0;
  const placeOf = (text: string): number => {
    let place = textHash(text) & (places.length - 1);
    for (let at = places[place]; at !== 0 && texts[at - 1] !== text; at = places[place]) place = (place + 1) & (places.length - 1);
    return place;
  };
  const held = (text: string): string => {
    if (texts.length * 4 >= places.length * 3) {
      places = new Int32Array(Math.max(16, places.length * 2));
      texts.forEach((known, at) => { places[placeOf(known)] = at + 1; });
    }
    const place = placeOf(text);
    if (places[place] !== 0) return texts[places[place] - 1];
    places[place] = texts.push(text);
    textBytes += STRING_HEADER_BYTES + aligned(/[\u0100-\uffff]/.test(text) ? text.length * 2 : text.length);
    return text;
  };
  const shared = (value: unknown): unknown => {
    if (typeof value === "string") return held(value);
    if (typeof value === "bigint") throw new TypeError("a kept ledger row holds a BigInt, which JSON cannot store");
    if (typeof value === "number") {
      if (!Number.isInteger(value) || Math.abs(value) > 0x3fffffff) bytes += STRING_HEADER_BYTES;
    } else if (Array.isArray(value)) {
      bytes += 2 * OBJECT_HEADER_BYTES + value.length * SLOT_BYTES;
      const open = !Object.isFrozen(value);
      for (let at = 0; at < value.length; at++) {
        const item = shared(value[at]);
        if (open) value[at] = item;
      }
    } else if (value !== null && typeof value === "object") {
      const fields = value as Record<string, unknown>;
      const open = !Object.isFrozen(fields);
      bytes += OBJECT_HEADER_BYTES;
      for (const name of Object.keys(fields)) {
        bytes += SLOT_BYTES;
        const item = shared(fields[name]);
        if (open) fields[name] = item;
      }
    }
    return value;
  };
  return {
    share: (rows) => {
      bytes = rows.length * SLOT_BYTES;
      for (const row of rows) shared(row);
      return bytes;
    },
    bytes: () => textBytes + texts.length * SLOT_BYTES + places.byteLength,
  };
}

/** Whether a reader's {@link KeptTexts} may hold too many texts no row uses any more: the rows that left since it was
 *  started are over half of those still kept. Starting again walks every kept row, so it waits for that. */
const keptTextsAreStale = (left: number, kept: number): boolean => left * 2 > kept;

/** Account at insertion/replacement/deletion, so the heartbeat never walks retained history. */
export function createSizedMemo<K, V>(measure: (key: K, value: V) => MemoSize = (key, value) =>
  ({ entries: 1, approx_bytes: approximateMemoBytes([key, value]) + 64 })) {
  const stored = new Map<K, { value: V; size: MemoSize }>();
  let entries = 0;
  let bytes = 0;
  const remove = (key: K): boolean => {
    const prior = stored.get(key);
    if (!prior) return false;
    entries -= prior.size.entries;
    bytes -= prior.size.approx_bytes;
    return stored.delete(key);
  };
  return {
    get: (key: K): V | undefined => stored.get(key)?.value,
    set(key: K, value: V): void {
      const size = measure(key, value);
      remove(key);
      stored.set(key, { value, size });
      entries += size.entries;
      bytes += size.approx_bytes;
    },
    delete: remove,
    clear(): void {
      stored.clear();
      entries = 0;
      bytes = 0;
    },
    keys: () => stored.keys(),
    size: (): MemoSize => ({ entries, approx_bytes: bytes }),
  };
}

const gunzipAsync = promisify(nodeGunzip);

export interface LedgerArchiveTruncation {
  step: "ledger.archive_truncated";
  archive: string;
  rows_read: number;
  decompressed_offset: number;
  compressed_bytes: number;
  error: string;
}

export interface LedgerArchiveTruncationSource {
  archivePath: string;
  stateDir: string;
}

type LedgerArchiveTruncationSink = (row: LedgerArchiveTruncation, source: LedgerArchiveTruncationSource) => void;
let archiveTruncationSink: LedgerArchiveTruncationSink | undefined;
const reportedArchiveTruncations = new Set<string>();

export function installLedgerArchiveTruncationSink(sink: LedgerArchiveTruncationSink): () => void {
  const previous = archiveTruncationSink;
  archiveTruncationSink = sink;
  return () => { archiveTruncationSink = previous; };
}

function reportArchiveTruncation(stateDir: string, archivePath: string, row: LedgerArchiveTruncation): void {
  const sink = archiveTruncationSink;
  if (sink === undefined) return;
  const key = `${archivePath}\0${row.compressed_bytes}`;
  if (reportedArchiveTruncations.has(key)) return;
  reportedArchiveTruncations.add(key);
  try {
    sink(row, { archivePath, stateDir });
  } catch (error) {
    // A throwing sink costs this report (re-armed for a later read), never the read it follows.
    reportedArchiveTruncations.delete(key);
    process.stderr.write(`ledger.archive_truncated: ${row.archive} lost rows after ${row.rows_read}; the report failed: ${
      error instanceof Error ? error.message : String(error)}\n`);
  }
}

export const LEDGER_ROTATION_READS_STEP = "ledger.rotation_reads";
export const LEDGER_ROTATION_READS_WINDOW_MS = 10 * 60_000;

export interface LedgerRotationReadSite { site: string; inflates: number; gzBytes: number; bytes: number }
export interface LedgerRotationReads { window: [number, number]; sites: LedgerRotationReadSite[] }
type LedgerRotationReadSink = (reads: LedgerRotationReads) => void;

let rotationReadSink: LedgerRotationReadSink | undefined;
let rotationReadClock: () => number = Date.now;
let rotationReadBook = new Map<string, LedgerRotationReadSite>();
let rotationReadFrom = 0;

export function installLedgerRotationReadSink(sink: LedgerRotationReadSink, clock: () => number = Date.now): () => void {
  const previous = { sink: rotationReadSink, clock: rotationReadClock, book: rotationReadBook, from: rotationReadFrom };
  rotationReadSink = sink;
  rotationReadClock = clock;
  rotationReadBook = new Map();
  rotationReadFrom = clock();
  return () => {
    rotationReadSink = previous.sink;
    rotationReadClock = previous.clock;
    rotationReadBook = previous.book;
    rotationReadFrom = previous.from;
  };
}

function stackFrames(): NodeJS.CallSite[] {
  const priorPrepare = Error.prepareStackTrace;
  const priorLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 32;
    Error.prepareStackTrace = (_error, sites) => sites;
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace(holder);
    return (holder.stack as NodeJS.CallSite[] | undefined) ?? [];
  } finally {
    Error.prepareStackTrace = priorPrepare;
    Error.stackTraceLimit = priorLimit;
  }
}

function insideLedgerUnion(site: NodeJS.CallSite): boolean {
  const line = site.getLineNumber() ?? 0;
  return site.getFileName() === ROTATION_READ_SPAN.file && line >= ROTATION_READ_SPAN.first && line <= ROTATION_READ_SPAN.last;
}

function rotationReadSite(): string | undefined {
  if (rotationReadSink === undefined) return undefined;
  const caller = stackFrames().find((site) => {
    const file = site.getFileName();
    return typeof file === "string" && !file.startsWith("node:") && !insideLedgerUnion(site);
  });
  const file = caller?.getFileName();
  if (!file) return "unknown";
  const fn = caller?.getFunctionName();
  return `${basename(file)}${fn ? `#${fn}` : ""}`;
}

function bookRotationRead(site: string | undefined, gzBytes: number, bytes: number): void {
  const sink = rotationReadSink;
  if (site === undefined || sink === undefined) return;
  const booked = rotationReadBook.get(site) ?? { site, inflates: 0, gzBytes: 0, bytes: 0 };
  booked.inflates += 1;
  booked.gzBytes += gzBytes;
  booked.bytes += bytes;
  rotationReadBook.set(site, booked);
  const now = rotationReadClock();
  if (now - rotationReadFrom < LEDGER_ROTATION_READS_WINDOW_MS) return;
  const reads: LedgerRotationReads = { window: [rotationReadFrom, now], sites: [...rotationReadBook.values()].sort((a, b) => b.bytes - a.bytes) };
  rotationReadBook = new Map();
  rotationReadFrom = now;
  try {
    sink(reads);
  } catch (error) {
    process.stderr.write(`${LEDGER_ROTATION_READS_STEP}: the row for ${reads.sites.length} site(s) was not written: ${
      error instanceof Error ? error.message : String(error)}\n`);
  }
}

function inflateBooked(gunzip: (buf: Buffer) => Buffer, buf: Buffer, site: string | undefined): Buffer {
  const out = gunzip(buf);
  bookRotationRead(site, buf.length, out.length);
  return out;
}

async function* countedBytes(input: AsyncIterable<Buffer>, onChunk: (bytes: number) => void): AsyncGenerator<Buffer> {
  for await (const chunk of input) {
    onChunk(chunk.length);
    yield chunk;
  }
}

/**
 * NDJSON rows from a byte stream, split on LF only (a CR before it is dropped): `node:readline` also
 * breaks on U+2028/U+2029 (Node 24), splitting a valid row into two damaged ones.
 */
const detachLine = (text: string): string => (text.length < 13 ? text : JSON.parse(JSON.stringify(text)) as string);

export async function* ndjsonLines(input: AsyncIterable<Buffer | string>, maxRowBytes = Infinity,
  rowLimitError: () => Error = () => new RangeError("ledger-row-byte-bound"),
  /** W1-T14473: given, a row over `maxRowBytes` (up to its LF) is dropped and reported, not the end of the stream. */
  onOversizedRow?: () => void): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let carry: Buffer[] = [];
  let carried = 0;
  const joinCarry = (): Buffer => (carry.length === 1 ? carry[0]! : Buffer.concat(carry, carried));
  const carriedChars = (): number => {
    const partial = new StringDecoder("utf8");
    return carry.reduce((chars, part) => chars + partial.write(part).length, 0);
  };
  let pending: string | undefined;
  let discarding = false;
  const line = (text: string): string => (text.endsWith("\r") ? text.slice(0, -1) : text);
  const oversized = (): void => {
    if (!onOversizedRow) throw rowLimitError();
    onOversizedRow();
  };
  for await (const chunk of input) {
    if (pending === undefined && typeof chunk !== "string") {
      let start = 0;
      let newline = chunk.indexOf(0x0a);
      if (carried > 0 && newline < 0) {
        carry.push(chunk);
        carried += chunk.length;
        start = chunk.length;
      } else if (carried > 0) {
        const text = Buffer.concat([...carry, chunk.subarray(0, newline)], carried + newline).toString("utf8");
        carry = [];
        carried = 0;
        if (text.length * 2 > maxRowBytes) oversized();
        else yield line(text);
        start = newline + 1;
        newline = chunk.indexOf(0x0a, start);
      }
      for (; newline >= 0; newline = chunk.indexOf(0x0a, start)) {
        if (discarding) discarding = false;
        else {
          const text = chunk.toString("utf8", start, newline);
          if (text.length * 2 > maxRowBytes) oversized();
          else yield line(text);
        }
        start = newline + 1;
      }
      if (!discarding && start < chunk.length) {
        carry = [chunk.subarray(start)];
        carried = chunk.length - start;
      }
      if (carried * 2 > maxRowBytes && carriedChars() * 2 > maxRowBytes) {
        oversized();
        discarding = true;
        carry = [];
        carried = 0;
      }
      continue;
    }
    if (pending === undefined) {
      pending = carried === 0 ? "" : decoder.write(joinCarry());
      carry = [];
      carried = 0;
    }
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let start = 0;
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n", start)) {
      if (discarding) discarding = false;
      else if ((newline - start) * 2 > maxRowBytes) oversized();
      else yield detachLine(line(pending.slice(start, newline)));
      start = newline + 1;
    }
    pending = pending.slice(start);
    if (!discarding && pending.length * 2 > maxRowBytes) { oversized(); discarding = true; }
    if (discarding) pending = "";
  }
  const tail = pending === undefined ? (carried === 0 ? "" : decoder.write(joinCarry())) + decoder.end() : pending + decoder.end();
  if (discarding) return;
  if (tail.length * 2 > maxRowBytes) { oversized(); return; }
  if (tail) yield pending === undefined ? line(tail) : detachLine(line(tail));
}

export interface LedgerGrepFsDeps {
  readdirSync: (dir: string) => string[];
  existsSync: (path: string) => boolean;
  readFileSync: (path: string) => Buffer;
  gunzipSync: (buf: Buffer) => Buffer;
  /** Only {@link createIncrementalLedgerUnion} reads these; omitted, it uses the real file system. */
  statSync?: (path: string) => { ino: number; size: number; mtimeMs: number; ctimeMs?: number; dev?: number };
  /** Bytes `[start, end)` of `path`, or fewer when the file is shorter. */
  readRangeSync?: (path: string, start: number, end: number) => Buffer;
}

function readRangeSync(path: string, start: number, end: number): Buffer {
  const fd = nodeOpenSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.max(0, end - start));
    let at = 0;
    while (at < buf.length) {
      const read = nodeReadSync(fd, buf, at, buf.length - at, start + at);
      if (read === 0) break;
      at += read;
    }
    return buf.subarray(0, at);
  } finally {
    nodeCloseSync(fd);
  }
}

export const realLedgerFs: Required<LedgerGrepFsDeps> = {
  readdirSync: (dir) => nodeReaddirSync(dir),
  existsSync: (path) => nodeExistsSync(path),
  readFileSync: (path) => nodeReadFileSync(path),
  gunzipSync: (buf) => nodeGunzipSync(buf),
  statSync: (path) => nodeStatSync(path),
  readRangeSync,
};

export function rotationStatKey(stat: ReturnType<typeof realLedgerFs.statSync>, strict = false): string {
  const key = `${stat.size}:${stat.mtimeMs}`;
  return strict ? `${key}:${stat.dev}:${stat.ino}:${stat.ctimeMs}` : key;
}

export interface LedgerUnionResult {
  stateDir: string;
  archiveFiles: string[];
  archiveCount: number;
  liveFileRead: boolean;
  unread: string[];
  unclassified?: string[];
  /** Valid producer metadata the corpus excluded by name; never counted in `archiveCount`. */
  auxiliary?: LedgerAuxiliaryFile[];
  ok: boolean;
  matches: string[];
  coldExcluded?: LedgerColdExcluded;
}

export interface LedgerUnionOptions {
  /** Record readers drop rows stamped earlier; the raw-line readers only skip rotations cut earlier. */
  since?: string;
  sinceTs?: string;
  /** Exact match on the row's `step` field ({@link stepMatches}), honoured by EVERY union reader (W1-T4710). */
  step?: string | readonly string[];
}

export type LedgerFileForm = "gzip" | "plain";

export interface LedgerMalformedRowFinding {
  path: string;
  form: LedgerFileForm | "live";
  rowOrdinal: number;
  kind: "invalid-json" | "non-object" | "live-torn-tail";
  resumeOffset?: number;
  /** Canonical leading ledger timestamp, when even a damaged row preserves it. Never raw text. */
  timestamp?: string;
  /** The damaged row's first readable `task_id`/`run_id` values: bounded id tokens, never raw text. */
  taskId?: string;
  runId?: string;
  /** Every distinct plan-task id (`W<n>-T<n>`) the damaged text names. */
  namedTaskIds?: string[];
}

export const ledgerRunBelongsToTask = (taskId: string, runId: unknown): runId is string =>
  typeof runId === "string" && (runId === taskId || runId.startsWith(`${taskId}-`));

/** A damaged row could be this task's when it names the task or a run of it, or names no identity and its time is unreadable or in the window. */
export function malformedRowCouldBelong(finding: LedgerMalformedRowFinding, taskId: string, windowStart: string): boolean {
  if (finding.taskId === taskId || ledgerRunBelongsToTask(taskId, finding.runId) || (finding.namedTaskIds ?? []).includes(taskId)) return true;
  if (finding.taskId !== undefined || finding.runId !== undefined) return false;
  const at = finding.timestamp === undefined ? Number.NaN : Date.parse(finding.timestamp);
  return Number.isNaN(at) || at >= Date.parse(windowStart);
}

export interface LedgerMalformedSource {
  path: string;
  form: LedgerFileForm;
  count: number;
  firstRowOrdinal: number;
  lastRowOrdinal: number;
}

export interface LedgerCorpusEntry {
  path: string;
  form: LedgerFileForm;
}

export function ledgerLivePath(stateDir: string): string {
  return join(stateDir, LEDGER_FILENAME);
}

export function ledgerRotationEntries(names: string[], stateDir: string): LedgerCorpusEntry[] {
  return names
    .filter((n) => n.startsWith("ledger.") && n !== NEVER_ROTATE_FILENAME)
    .map((n): LedgerCorpusEntry | undefined => {
      if (n.endsWith(".ndjson.gz")) return { path: join(stateDir, n), form: "gzip" };
      if (n.endsWith(".ndjson")) return { path: join(stateDir, n), form: "plain" };
      return undefined;
    })
    .filter((e): e is LedgerCorpusEntry => e !== undefined)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function rotationStampIso(name: string): string | undefined {
  const m = /^ledger\.(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.ndjson(?:\.gz)?$/.exec(name);
  return m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : undefined;
}

/** Exclusive cursor that keeps the first rotation cut at or after a row's earliest possible time. */
export function rotationBeforeTime(names: readonly string[], timestamp: string): string {
  const bound = Date.parse(timestamp);
  if (!Number.isFinite(bound)) throw new Error(`invalid ledger rotation bound: ${timestamp}`);
  return names.filter(name => {
    const stamp = rotationStampIso(name);
    return stamp !== undefined && Date.parse(stamp) < bound;
  }).sort().at(-1) ?? "";
}

const MAX_PATTERN_LENGTH = 200;

function sanitizeRegExp(pattern: string): string {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`rmd ledger-grep: pattern too long (${pattern.length} chars, max ${MAX_PATTERN_LENGTH})`);
  }
  if (/\([^()]*[+*][^()]*\)[+*]/.test(pattern)) {
    throw new Error(
      "rmd ledger-grep: pattern rejected — nested quantifiers like (a+)+ can cause catastrophic backtracking",
    );
  }
  return pattern;
}

const LEDGER_STAGE_SUFFIX = new RegExp(`\\.(?:${LEDGER_STAGE_TAGS.join("|")})-\\d+-[0-9a-f-]{36}$`);

// W1-T14314: the ledger's own SQLite locks, by exact name: the security producer's lock and the rollback
// journal SQLite writes beside it during a transaction. Never a wildcard: another `*.lock.sqlite` stays unclassified.
const LEDGER_OWN_SQLITE_LOCK_NAMES: ReadonlySet<string> = new Set([
  `${LEDGER_FILENAME}${LEDGER_SECURITY_PRODUCER_LOCK_SUFFIX}`,
  `${LEDGER_FILENAME}${LEDGER_SECURITY_PRODUCER_LOCK_SUFFIX}-journal`,
]);

// A rotation's own transient files: its lock, and `<ledger file>.<known tag>-<pid>-<uuid>` stages.
function isRotationOwnFile(name: string): boolean {
  if (name === `${LEDGER_FILENAME}${LEDGER_ROTATION_LOCK_SUFFIX}`) return true;
  const m = LEDGER_STAGE_SUFFIX.exec(name);
  if (!m) return false;
  const base = name.slice(0, m.index);
  return base === LEDGER_FILENAME || rotationStampIso(base) !== undefined;
}

/** A producer-owned metadata file beside the ledger, classified only because it was read and is valid. */
export interface LedgerAuxiliaryFile {
  path: string;
  kind: "carried-prefix" | "retained-steps";
}

/** The shape `ledger.ts` writes to `ledger.ndjson.carried.json` (`bytes`, `sha256`, optional rate/ceiling). */
export function isValidCarriedPrefixMetadata(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  const finiteWhenPresent = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isFinite(v));
  return typeof r.bytes === "number" && Number.isSafeInteger(r.bytes) && r.bytes >= 0 &&
    typeof r.sha256 === "string" && /^[0-9a-f]{64}$/.test(r.sha256) &&
    finiteWhenPresent(r.rateBytesPerHour) && finiteWhenPresent(r.effectiveCeilingBytes);
}

/** The shape `ledger.ts` writes to `ledger.ndjson.retained-steps.json`: a `steps` list of strings. */
export function isValidRetainedStepsMetadata(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const steps = (raw as Record<string, unknown>).steps;
  return Array.isArray(steps) && steps.every((x) => typeof x === "string");
}

const LEDGER_METADATA_FILES: ReadonlyArray<{ name: string; kind: LedgerAuxiliaryFile["kind"]; valid: (raw: unknown) => boolean }> = [
  { name: `${LEDGER_FILENAME}${LEDGER_CARRIED_PREFIX_SUFFIX}`, kind: "carried-prefix", valid: isValidCarriedPrefixMetadata },
  { name: `${LEDGER_FILENAME}${LEDGER_RETAINED_STEPS_SUFFIX}`, kind: "retained-steps", valid: isValidRetainedStepsMetadata },
];

function readsAsValidMetadata(path: string, valid: (raw: unknown) => boolean, readFileSync: LedgerGrepFsDeps["readFileSync"] | undefined): boolean {
  if (readFileSync === undefined) return false;
  try {
    return valid(JSON.parse(Buffer.from(readFileSync(path)).toString("utf8")));
  } catch {
    // deliberate: unreadable or malformed metadata is not classified, so it stays named in `unclassified`.
    return false;
  }
}

/**
 * The single corpus classifier. Rotations are archives; the two canonical producer metadata files are
 * `auxiliary` only when they read as valid under their producer shape; the rotation's and the security producer's
 * named locks are the ledger's own files and are never read; anything else `ledger.*` stays `unclassified`. Callers that pass no `readFileSync` cannot validate, so metadata stays unclassified for them.
 */
export function listedLedgerFiles(
  stateDir: string,
  fsDeps: Pick<LedgerGrepFsDeps, "readdirSync"> & Partial<Pick<LedgerGrepFsDeps, "readFileSync">>,
  onUnreadDirectory?: (path: string, error: unknown) => void,
): { rotations: LedgerCorpusEntry[]; unclassified: string[]; auxiliary: LedgerAuxiliaryFile[]; cold?: LedgerColdIndexRead } {
  let names: string[];
  try {
    names = fsDeps.readdirSync(stateDir);
  } catch (error) {
    onUnreadDirectory?.(stateDir, error);
    // deliberate: an absent or unreadable state directory is an empty corpus for best-effort readers.
    names = [];
  }
  const rotations = ledgerRotationEntries(names, stateDir);
  const rotationPaths = new Set(rotations.map((e) => e.path));
  const auxiliary: LedgerAuxiliaryFile[] = [];
  const auxiliaryNames = new Set<string>();
  for (const meta of LEDGER_METADATA_FILES) {
    if (!names.includes(meta.name)) continue;
    const path = join(stateDir, meta.name);
    if (!readsAsValidMetadata(path, meta.valid, fsDeps.readFileSync)) continue;
    auxiliary.push({ path, kind: meta.kind });
    auxiliaryNames.add(meta.name);
  }
  const unclassified = names
    .filter((n) => n.startsWith("ledger.") && n !== NEVER_ROTATE_FILENAME)
    .filter((n) => !auxiliaryNames.has(n))
    .filter((n) => !isRotationOwnFile(n))
    .filter((n) => !LEDGER_OWN_SQLITE_LOCK_NAMES.has(n))
    .map((n) => join(stateDir, n))
    .filter((p) => !rotationPaths.has(p));
  if (!names.includes(LEDGER_COLD_DIRNAME)) return { rotations, unclassified, auxiliary };
  const cold = readLedgerColdIndex(stateDir, { readFileSync: fsDeps.readFileSync ?? ((path) => nodeReadFileSync(path)) });
  return { rotations, unclassified, auxiliary, cold };
}

type LedgerCorpusSnapshot = ReturnType<typeof listedLedgerFiles>;

function sinceMs(opts: LedgerUnionOptions): number | undefined {
  const raw = opts.sinceTs ?? opts.since;
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function rotationBeforeWindow(entry: LedgerCorpusEntry, minimumTs: number | undefined): boolean {
  if (minimumTs === undefined) return false;
  const stamp = rotationStampIso(basename(entry.path));
  if (stamp === undefined) return false;
  const stampMs = Date.parse(stamp);
  return !Number.isNaN(stampMs) && stampMs < minimumTs;
}

function stepMatches(row: Record<string, unknown>, want: LedgerUnionOptions["step"]): boolean {
  if (want === undefined) return true;
  const step = row.step;
  if (typeof step !== "string") return false;
  return typeof want === "string" ? step === want : want.includes(step);
}

/** W1-T19001: whether a step's last word, after a dot or an underscore, is one of `ends`. */
export const stepEndsIn = (step: unknown, ends: readonly string[]): step is string =>
  typeof step === "string" && ends.some((end) => step.endsWith(`.${end}`) || step.endsWith(`_${end}`));

function recordMatchesFilters(row: Record<string, unknown>, opts: LedgerUnionOptions, minimumTs: number | undefined): boolean {
  if (!stepMatches(row, opts.step)) return false;
  if (minimumTs === undefined) return true;
  const ts = row.ts;
  return typeof ts === "string" && !(Date.parse(ts) < minimumTs);
}

/** W1-T4710 — the raw-line form of {@link stepMatches}: a substring pre-check on the JSON-encoded
 *  step name rejects most lines unparsed, then the exact match decides. A torn line has no
 *  verifiable step, so it never survives a step filter. */
/** True when every step a read asks for is one `store` keeps; a read of every step never is. */
function storeCoversSteps(store: LedgerRotationLineStore, want: LedgerUnionOptions["step"]): boolean {
  const wanted = want === undefined ? [] : typeof want === "string" ? [want] : want;
  return wanted.length > 0 && wanted.every((step) => store.steps.includes(step));
}

const stepNeedlesOf = (want: string | readonly string[]): string[] => (typeof want === "string" ? [want] : want).map((step) => JSON.stringify(step));

function rawLineStepFilter(want: LedgerUnionOptions["step"]): ((line: string) => boolean) | undefined {
  if (want === undefined) return undefined;
  const needles = stepNeedlesOf(want);
  return (line) => {
    if (!needles.some((needle) => line.includes(needle))) return false;
    try {
      const row = parseObject(line);
      return row !== undefined && stepMatches(row, want);
    } catch {
      // deliberate: an unparseable line cannot prove its step, so a step-filtered read excludes it.
      return false;
    }
  };
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  const parsed: unknown = JSON.parse(raw);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}

/** A damaged archive row can still carry a bounded timestamp if its canonical leading field
 * survived. Keep only this scalar, never the offending line. */
function damagedRowIdentity(line: string): Pick<LedgerMalformedRowFinding, "taskId" | "runId" | "namedTaskIds"> {
  const taskId = /"task_id":"([A-Za-z0-9._:-]{1,160})"/.exec(line)?.[1];
  const runId = /"run_id":"([A-Za-z0-9._:-]{1,160})"/.exec(line)?.[1];
  const named = [...new Set(line.match(/(?<![A-Za-z0-9])W\d+-T\d+/g) ?? [])].sort();
  return { ...(taskId ? { taskId } : {}), ...(runId ? { runId } : {}), ...(named.length ? { namedTaskIds: named } : {}) };
}

function leadingTimestamp(line: string): { timestamp?: string } {
  const match = /^\{"ts":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/.exec(line);
  if (!match || !Number.isFinite(Date.parse(match[1])) || new Date(match[1]).toISOString() !== match[1]) return {};
  return { timestamp: match[1] };
}

/** Parses `buf`'s NDJSON lines from byte `start`, at most `maxLines` of them; `next` is where to resume. */
function scanLedgerBuffer(
  buf: Buffer,
  pattern: RegExp | undefined,
  onRow: (row: Record<string, unknown>, line: string) => void,
  start = 0,
  maxLines = Number.POSITIVE_INFINITY,
  onBad?: (line: string) => void,
  /** A line this answers true for is never parsed: an exact replay costs a Set lookup, not a JSON.parse. */
  skip?: (line: string) => boolean,
  requireObjects = false,
): { bad: number; next: number } {
  let bad = 0;
  let lines = 0;
  while (start < buf.length && lines < maxLines) {
    let end = buf.indexOf(0x0a, start);
    if (end === -1) end = buf.length;
    if (end > start) {
      lines += 1;
      const line = buf.toString("utf8", start, end).trim();
      if (line && (!pattern || pattern.test(line)) && !skip?.(line)) {
        try {
          const parsed = parseObject(line);
          if (parsed !== undefined) onRow(parsed, line);
          else if (requireObjects) { bad += 1; onBad?.(line); }
        } catch {
          // deliberate: a malformed row increments torn and the remaining corpus still parses.
          bad += 1;
          onBad?.(line);
        }
      }
    }
    start = end + 1;
  }
  return { bad, next: start };
}

export const RETRO_LEDGER_READ_STEP = "retro.ledger_read";
export const RETRO_LEDGER_TRUNCATED_STEP = "retro.ledger_read.truncated";

/** Project the latest available scan measurement from the already loaded retro window. */
export function latestRetroLedgerRead(records: readonly Record<string, unknown>[]): Record<string, unknown> | undefined {
  return records.findLast((row) => row.step === RETRO_LEDGER_READ_STEP);
}

/** Source boundaries for a bounded suffix read. Rows within a source still stream in file order. */
interface LedgerSuffixTraversal {
  onOrder(fallbackRotation: string | undefined): void;
  onSourceEnd(source: { rotation: boolean; rows: number; bytes: number }): void;
  stopBeforeRotation(): boolean;
  onSkippedRotation(size: number | undefined): void;
  onOrderLost(rotation: string): void;
  forceOldestFirst?: boolean;
}

export interface OpenLedgerUnionOptions extends LedgerUnionOptions {
  suffixTraversal?: LedgerSuffixTraversal;
  /** Reuse one directory listing when a keyed reader selects archives from that same snapshot. */
  corpusSnapshot?: LedgerCorpusSnapshot;
  /** W1-T11423: false skips a ROTATION unopened (the live file is never skipped). {@link ledgerRowsFor} passes
   *  the archives its key manifests say hold a requested key. */
  selectRotation?: (entry: LedgerCorpusEntry) => boolean;
  /** W1-T18449: the only times the caller asks about. A rotation whose stored coverage meets none of them is skipped
   *  unopened; one with no stored coverage is read. Rows are not cut here: the caller still filters them. */
  windows?: ReadonlyArray<{ sinceMs: number; untilMs: number }>;
  /** W1-T11423: a parsed-row predicate applied with the union's own filters, BEFORE dedupe, so the replay
   *  Set holds only the rows this read keeps. */
  where?: (row: Record<string, unknown>) => boolean;
  exactDedupe?: LedgerExactDedupeOptions;
  /** W1-T14473: false keeps a row out of the exact-dedupe index; the row is still filtered and yielded. */
  exactDedupeWhere?: (row: Record<string, unknown>) => boolean;
  /** W1-T14473: given, a row over the exact-dedupe row bound is reported here and skipped, not the end of the read. */
  onOversizedRow?: (finding: { path: string; form: LedgerFileForm | "live"; rowOrdinal: number }) => void;
  onExactDedupeStats?: (stats: ReturnType<LedgerExactIndex["stats"]>) => void;
  onSourceRead?: (source: { path: string; form: LedgerFileForm | "live" }) => void;
  /** Controls replay Sets; an explicit exact index owns dedupe independently. */
  dedupe?: boolean;
  /** W1-T19001: with `step`, a row whose step ends in one of these words ({@link stepEndsIn}) is wanted too. */
  stepEnds?: readonly string[];
  /** Excludes the mutable live ledger from this scan, so archive-only callers can overlay it later. */
  includeLive?: boolean;
  /** Reports an unread ARCHIVE to an audit caller; the stream stays best-effort and the caller decides
   * whether partial history is safe. An unreadable live file is not reported here. */
  onUnreadArchive?: (path: string) => void;
  /** A live read failure is not an empty corpus to an audited projection. Ordinary readers may omit this. */
  onUnreadLive?: (path: string) => void;
  /** An unlisted directory cannot prove absence; a strict caller may rethrow the read error. */
  onUnreadDirectory?: (path: string, error: unknown) => void;
  onColdExcluded?: (cold: LedgerColdExcluded) => void;
  /** Metadata only: never pass the offending NDJSON text to an audit or public projection. */
  onMalformedRow?: (finding: LedgerMalformedRowFinding) => void;
  /** Called only for a row that survived the exact replay dedupe, with its normalized raw line. Under a
   * per-step window `fingerprint` is the line's {@link fingerprintLedgerLine}: keep that, not the line,
   * which pins the whole decoded chunk it was sliced from. */
  onAcceptedRecord?: (row: Record<string, unknown>, raw: string, fingerprint?: string) => void;
  /** Cancels the active source and refuses a later rotation; never swallowed by the corrupt-file boundary. */
  signal?: AbortSignal;
  /** Bound exact-line replay dedupe to the newest N distinct rows per `step`, mirroring `rotateLedger`'s
   * per-step retention: callers must pass the producer's exact retention width. */
  dedupeWindowPerStep?: number;
  /** Resume after an immutable rotation already represented by a checkpoint. */
  afterRotation?: string;
  /** Inclusive upper bound for archive enumeration; pair with afterRotation for one-source batches. */
  throughRotation?: string;
  /** Resume the mutable live ledger at a byte offset when it has only grown. */
  liveStartOffset?: number;
  /** Start one rotation at a DECOMPRESSED byte offset: the archive holding a rotated live file's unread tail. */
  rotationStartOffset?: { name: string; offset: number };
  /** After the live file is read whole: the inode read and the absolute offset its read ended at. */
  onLiveRead?: (read: { ino?: number; endOffset: number }) => void;
  /** Seed the bounded replay window without persisting raw ledger lines. */
  dedupeSeed?: readonly { step: string; fingerprint: string }[];
  /** Asked after each ROTATION is fully read (never the live file): true ends the stream there, so
   *  a caller with a time budget stops on a rotation boundary it can resume from via `afterRotation`. */
  stopAfterRotation?: (path: string) => boolean;
  /** W1-T15628: answer a stored ROTATION unopened, store a missed one; its steps must cover `step`. */
  rotationLines?: LedgerRotationLineStore;
  /** What earlier passes of this same read accepted: an archive in it is answered from here, and one read whole is added. */
  keptRows?: KeptUnionRows;
}

/** The rows of one read's passes, by the digest of their line, and the digests each archive held, in its order. */
interface KeptUnionRows { rows: Map<string, Record<string, unknown>>; archives: Map<string, string[]> }

/** Bytes of `input` from `offset` on. */
async function* skipBytes(input: AsyncIterable<Buffer | string>, offset: number): AsyncGenerator<Buffer> {
  let skip = offset;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (skip >= bytes.length) {
      skip -= bytes.length;
      continue;
    }
    yield skip > 0 ? bytes.subarray(skip) : bytes;
    skip = 0;
  }
}

/** The sha256 of each DECOMPRESSED byte range of one ledger file, streamed; undefined where the file is shorter. */
export async function ledgerFileRangeDigests(
  path: string,
  form: LedgerFileForm,
  ranges: ReadonlyArray<{ start: number; end: number }>,
): Promise<Array<string | undefined>> {
  const readSite = rotationReadSite();
  const hashes = ranges.map(() => createHash("sha256"));
  const last = Math.max(0, ...ranges.map((range) => range.end));
  let at = 0;
  const source = nodeCreateReadStream(path);
  const input: Readable = form === "gzip" ? source.pipe(createGunzip()) : source;
  // W1-T20369: `pipe` passes no error on, so an archive that is gone by now has to end the read below.
  if (input !== source) source.once("error", (error) => input.destroy(error));
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      ranges.forEach((range, index) => {
        const from = Math.max(range.start, at);
        const to = Math.min(range.end, at + chunk.length);
        if (from < to) hashes[index]!.update(chunk.subarray(from - at, to - at));
      });
      at += chunk.length;
      if (at >= last) break;
    }
  } finally {
    if (form === "gzip") bookRotationRead(readSite, source.bytesRead, at);
    input.destroy();
    source.destroy();
  }
  return ranges.map((range, index) => (range.end <= at ? hashes[index]!.digest("hex") : undefined));
}

export function fingerprintLedgerLine(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

const LEDGER_LINE_FINGERPRINT = "_ledger_line_fingerprint";
type LedgerLineProjection = (row: Record<string, unknown>, line: string) => Record<string, unknown>;

/** Keep replay identity across compaction, including differences in fields the caller drops. */
export function ledgerRawLineProjection(project: (row: Record<string, unknown>) => Record<string, unknown>): LedgerLineProjection {
  return (row, line) => ({ ...project(row), [LEDGER_LINE_FINGERPRINT]: fingerprintLedgerLine(line) });
}

/** Stream-opening I/O. The third argument to {@link openLedgerUnion} exists so its cancellation
 * contract can prove the active readable was destroyed and no later file opened. */
export interface LedgerUnionStreamIO {
  readdirSync: (dir: string) => string[];
  existsSync: (path: string) => boolean;
  createReadStream: (path: string, options?: { start?: number; end?: number }) => Readable;
  statSync?: (path: string) => { size: number };
  /** Reads the two small producer metadata files; omitted, they stay unclassified (never silently excluded). */
  readFileSync?: (path: string) => Buffer;
}

/** W1-T18832: V8 refuses a Set's or Map's 16,777,217th entry with this RangeError. */
export function isCollectionLimit(error: unknown): boolean {
  return error instanceof RangeError && (error.message === "Set maximum size exceeded" || error.message === "Map maximum size exceeded");
}

const realLedgerUnionStreamIO: LedgerUnionStreamIO = {
  readdirSync: (dir) => nodeReaddirSync(dir),
  existsSync: (path) => nodeExistsSync(path),
  createReadStream: (path, options) => nodeCreateReadStream(path, options),
  statSync: (path) => nodeStatSync(path),
  readFileSync: (path) => nodeReadFileSync(path),
};

/** The archives one read opens, in order. {@link ArchiveQueue.movedAway} answers for one that could not be read. */
interface ArchiveQueue {
  next(): LedgerCorpusEntry | undefined;
  /** Notes which file was read at a path, so that another one put there later is read as well. */
  opened(path: string, ino: number | undefined): void;
  /** Whether `path` is gone and every archive that took its place is now in the queue. False: the file is unread. */
  movedAway(path: string): boolean;
}

/**
 * W1-T19763: a read lists the archives once, and compaction can merge some of them into a new file before the read
 * reaches them. A listed archive that is gone was merged or renamed, never lost, so the files are listed again and the
 * ones this read has not opened are queued in name order. Rows it already read come again with a merged archive, as
 * any replayed row does. `chosen` is the read's own choice of archives; `undefined` means it cannot place a new one.
 */
function archiveQueue(entries: readonly LedgerCorpusEntry[], list: () => LedgerCorpusEntry[],
  chosen: (added: LedgerCorpusEntry[]) => LedgerCorpusEntry[] | undefined,
  inoAt: (path: string) => number | undefined, newestFirst = false): ArchiveQueue {
  let queue = [...entries];
  const known = new Set(entries.map((entry) => entry.path));
  const inodes = new Map<string, number>();
  return {
    next: () => queue.shift(),
    opened: (path, ino) => { if (ino !== undefined) inodes.set(path, ino); },
    movedAway: (path) => {
      const now = list();
      if (now.some((entry) => entry.path === path)) return false;
      const replaced = (entry: LedgerCorpusEntry): boolean => {
        const read = inodes.get(entry.path);
        return read !== undefined && read !== (inoAt(entry.path) ?? read);
      };
      const added = chosen(now.filter((entry) => !known.has(entry.path) || replaced(entry)));
      if (added === undefined || now.length === 0) return false;
      for (const entry of added) { known.add(entry.path); inodes.delete(entry.path); }
      queue = [...queue, ...added].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) * (newestFirst ? -1 : 1));
      return true;
    },
  };
}

function inodeAt(path: string): number | undefined {
  return nodeStatSync(path, { throwIfNoEntry: false })?.ino;
}

/** W1-T19763: the live file as it stood before the archives were listed, held open: a rotation during the read moves
 *  the file away, and its rows are still read from here. Listed again if a rotation fell between the two steps. */
function listedWithLive(stateDir: string, list: () => LedgerCorpusSnapshot): { corpus: LedgerCorpusSnapshot; live?: { fd: number; ino: number; size: number } } {
  const livePath = ledgerLivePath(stateDir);
  for (;;) {
    let fd: number | undefined;
    try {
      fd = nodeOpenSync(livePath, "r");
    } catch {
      // deliberate: with no live file to hold, the read finds it absent or unreadable itself, and reports that.
      return { corpus: list() };
    }
    try {
      const corpus = list();
      const { ino, size } = fstatSync(fd);
      if (inodeAt(livePath) === ino) return { corpus, live: { fd, ino, size } };
    } catch (error) {
      nodeCloseSync(fd);
      throw error;
    }
    nodeCloseSync(fd);
  }
}

export async function* openLedgerUnion(
  stateDir: string,
  opts: OpenLedgerUnionOptions = {},
  io: LedgerUnionStreamIO = realLedgerUnionStreamIO,
): AsyncGenerator<Record<string, unknown>> {
  const readSite = rotationReadSite();
  if (
    opts.dedupeWindowPerStep !== undefined &&
    (!Number.isInteger(opts.dedupeWindowPerStep) || opts.dedupeWindowPerStep < 1)
  ) {
    throw new TypeError(`openLedgerUnion: dedupeWindowPerStep must be a positive integer, got ${String(opts.dedupeWindowPerStep)}`);
  }
  if (opts.dedupe === false && opts.dedupeWindowPerStep !== undefined) {
    throw new TypeError("openLedgerUnion: dedupe=false and dedupeWindowPerStep are contradictory");
  }
  if (opts.exactDedupe && opts.dedupeWindowPerStep !== undefined) {
    throw new TypeError("openLedgerUnion: exactDedupe requires whole-corpus dedupe");
  }
  const lineStore = opts.rotationLines;
  if (lineStore !== undefined) {
    if (!storeCoversSteps(lineStore, opts.step)) {
      throw new TypeError("openLedgerUnion: rotationLines must hold every step the read asks for");
    }
    if (opts.onMalformedRow || opts.onOversizedRow || opts.exactDedupe || opts.rotationStartOffset) {
      throw new TypeError("openLedgerUnion: rotationLines cannot serve onMalformedRow, onOversizedRow, exactDedupe or rotationStartOffset");
    }
  }
  const list = (): LedgerCorpusSnapshot => opts.corpusSnapshot ?? listedLedgerFiles(stateDir, io, opts.onUnreadDirectory);
  const { corpus, live: held } = io === realLedgerUnionStreamIO && opts.includeLive !== false ? listedWithLive(stateDir, list) : { corpus: list() };
  let unusedLiveFd = held?.fd;
  try {
  const rotations = corpus.rotations;
  const coldExcluded = noteLedgerColdReach(stateDir, corpus.cold, sinceMs(opts));
  if (coldExcluded !== undefined) opts.onColdExcluded?.(coldExcluded);
  const livePath = ledgerLivePath(stateDir);
  const liveInitiallyExists = held !== undefined || (opts.includeLive !== false && io.existsSync(livePath));
  const liveSnapshotSize = held?.size ?? (liveInitiallyExists ? io.statSync?.(livePath).size : undefined);
  const resumedRotations = opts.afterRotation === undefined
    ? rotations
    : rotations.filter((entry) => basename(entry.path) > opts.afterRotation!);
  const selectedRotations = opts.throughRotation === undefined
    ? resumedRotations
    : resumedRotations.filter((entry) => basename(entry.path) <= opts.throughRotation!);
  const chosenRotations = opts.selectRotation === undefined ? selectedRotations : selectedRotations.filter(opts.selectRotation);
  // A read that keeps a place in the list of archives, or only a window of each step's rows, cannot take a merged
  // archive in: such a caller hears that the file is unread and reads again itself.
  const placesNewArchives = opts.corpusSnapshot === undefined && opts.throughRotation === undefined && opts.stopAfterRotation === undefined &&
    opts.rotationStartOffset === undefined && opts.dedupeWindowPerStep === undefined;
  const suffix = opts.suffixTraversal;
  const unorderable = suffix && chosenRotations.find((entry) => !Number.isFinite(stampMsOf(entry)));
  const newestFirst = suffix !== undefined && !suffix.forceOldestFirst && unorderable === undefined;
  suffix?.onOrder(unorderable && basename(unorderable.path));
  const archives = archiveQueue(newestFirst ? [...chosenRotations].reverse() : chosenRotations, () => listedLedgerFiles(stateDir, io).rotations, (added) => {
    const after = opts.afterRotation;
    const wanted = after === undefined ? added : added.filter((entry) => basename(entry.path) > after);
    return !placesNewArchives || (opts.selectRotation !== undefined && !wanted.every(opts.selectRotation)) ? undefined : wanted;
  }, inodeAt, newestFirst);
  let liveLeft = opts.includeLive !== false;
  const nextEntry = (): LedgerCorpusEntry | undefined => {
    if (!newestFirst || !liveLeft) {
      const archive = archives.next();
      if (archive !== undefined || !liveLeft) return archive;
    }
    liveLeft = false;
    return { path: livePath, form: "plain" };
  };
  const seen = new Set<string>();
  const kept = opts.keptRows;
  const recentByStep = new Map<string, { order: string[]; next: number; seen: Set<string> }>();
  if (opts.dedupeSeed !== undefined) {
    for (const seed of opts.dedupeSeed) {
      const recent = recentByStep.get(seed.step) ?? { order: [], next: 0, seen: new Set<string>() };
      if (recent.seen.has(seed.fingerprint)) continue;
      recent.seen.add(seed.fingerprint);
      if (recent.order.length < (opts.dedupeWindowPerStep ?? Number.MAX_SAFE_INTEGER)) recent.order.push(seed.fingerprint);
      else recent.order[recent.next] = seed.fingerprint;
      recentByStep.set(seed.step, recent);
    }
  }
  const minimumTs = sinceMs(opts);
  const stepNeedles = lineStore !== undefined ? lineStore.steps.map((step) => JSON.stringify(step))
    : opts.step === undefined || opts.onMalformedRow !== undefined ? undefined
    : stepNeedlesOf(opts.step);
  // A line holding none of these can neither be yielded nor (with no malformed-row audit) be reported, so a file is
  // searched for them and its other lines are never decoded. A bound on row size must see every row.
  const wantedLines = stepNeedles === undefined || opts.exactDedupe !== undefined || opts.onOversizedRow !== undefined ? undefined
    : lineNeedles([...stepNeedles, ...(opts.stepEnds ?? []).map((end) => `${end}"`)]);

  const replayedInsideWindow = (step: string, line: string): boolean => {
    const limit = opts.dedupeWindowPerStep;
    if (limit === undefined) return false;
    const recent = recentByStep.get(step) ?? { order: [], next: 0, seen: new Set<string>() };
    if (recent.seen.has(line)) return true;
    recent.seen.add(line);
    if (recent.order.length < limit) {
      recent.order.push(line);
    } else {
      const evicted = recent.order[recent.next];
      if (evicted !== undefined) recent.seen.delete(evicted);
      recent.order[recent.next] = line;
      recent.next = (recent.next + 1) % limit;
    }
    recentByStep.set(step, recent);
    return false;
  };

  const exact = opts.exactDedupe ? opts.exactDedupe.createLedgerExactDedupe(opts.exactDedupe) : undefined;
  const truncations: Array<{ path: string; row: LedgerArchiveTruncation }> = []; // reported once the scan ends
  try {
  for (let entry = nextEntry(); entry !== undefined; entry = nextEntry()) {
    const { path: entryPath } = entry;
    opts.signal?.throwIfAborted();
    if (entry.path === livePath && !liveInitiallyExists) continue;
    if (rotationBeforeWindow(entry, minimumTs)) continue;
    if (newestFirst && entryPath !== livePath && suffix!.stopBeforeRotation()) {
      let size: number | undefined;
      try {
        size = io.statSync?.(entryPath).size;
      } catch {
        // A rotation can move after enumeration. Its size is unknown, but it was still skipped.
      }
      suffix!.onSkippedRotation(size);
      continue;
    }
    if (opts.windows !== undefined && entry.path !== livePath && await coveredOutside(stateDir, entry, opts.windows)) continue;
    const already = kept?.archives.get(entry.path);
    if (already !== undefined) {
      for (const identity of already) {
        if (seen.has(identity)) continue;
        seen.add(identity);
        yield kept!.rows.get(identity)!;
      }
      continue;
    }
    const identities: string[] | undefined = kept === undefined || entry.path === livePath ? undefined : [];
    let source: Readable | undefined;
    let gunzip: ReturnType<typeof createGunzip> | undefined;
    let input: Readable | undefined;
    let archiveUnread = false;
    let orderLost = false;
    let rowOrdinal = 0;
    let pendingLiveBad: LedgerMalformedRowFinding | undefined;
    let liveBytes = Math.max(0, opts.liveStartOffset ?? 0);
    let lastLineStartOffset = liveBytes;
    let lastLiveByte: number | undefined;
    let liveIno = entry.path === livePath ? held?.ino : undefined;
    let zlibCode: string | undefined;
    let compressedBytes = 0;
    let decompressedBytes = 0;
    const stored = lineStore !== undefined && entry.path !== livePath ? await lineStore.get(entry) : undefined;
    const captured: string[] | undefined = lineStore !== undefined && entry.path !== livePath && stored === undefined ? [] : undefined;
    try {
      let lines: AsyncIterable<string | Buffer> | Iterable<string>;
      if (stored !== undefined) {
        lines = stored;
      } else {
        const liveStartOffset = entry.path === livePath && opts.liveStartOffset !== undefined
          ? Math.max(0, opts.liveStartOffset)
          : undefined;
        const liveStart = liveStartOffset ?? 0;
        const liveHasSnapshotBytes = entry.path !== livePath || liveSnapshotSize === undefined || liveStart < liveSnapshotSize;
        source = entry.path === livePath && !liveHasSnapshotBytes
          ? Readable.from([])
          : entry.path === livePath && held !== undefined
          ? nodeCreateReadStream(livePath, { fd: held.fd, start: liveStart, end: held.size - 1 })
          : io.createReadStream(
            entry.path,
            liveStartOffset === undefined
              ? entry.path === livePath && liveSnapshotSize !== undefined ? { end: liveSnapshotSize - 1 } : undefined
              : { start: liveStartOffset, ...(liveSnapshotSize === undefined ? {} : { end: liveSnapshotSize - 1 }) },
          );
        if (entry.path === livePath && liveHasSnapshotBytes) unusedLiveFd = undefined; // The stream closes it.
        source.once("open", (fd: number) => {
          const { ino } = fstatSync(fd);
          if (entryPath === livePath) liveIno = ino;
          else archives.opened(entryPath, ino);
        });
        if (entry.path === livePath) source.on("data", (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const newline = bytes.lastIndexOf(0x0a);
          if (newline >= 0) lastLineStartOffset = liveBytes + newline + 1;
          liveBytes += bytes.length;
          if (bytes.length > 0) lastLiveByte = bytes[bytes.length - 1];
        });
        // `error` is otherwise only observable through readline's async iterator. Keep this
        // explicit so an audited reader can refuse a partial archive corpus rather than treating
        // a silently skipped rotation as proof that old attempts never happened.
        source.once("error", (error) => {
          archiveUnread = true;
          gunzip?.destroy(error);
        });
        gunzip = entry.form === "gzip" ? createGunzip() : undefined;
        if (gunzip) gunzip.once("error", (error: NodeJS.ErrnoException) => {
          archiveUnread = true;
          if (typeof error?.code === "string" && error.code.startsWith("Z_")) zlibCode = error.code;
        });
        if (gunzip) source.on("data", (chunk: Buffer | string) => { compressedBytes += chunk.length; });
        input = gunzip ? source.pipe(gunzip) : source;
        if (opts.signal) {
          addAbortSignal(opts.signal, source);
          if (gunzip) addAbortSignal(opts.signal, gunzip);
        }
        const skip = opts.rotationStartOffset?.name === basename(entry.path) ? opts.rotationStartOffset.offset : 0;
        const decoded: AsyncIterable<Buffer> = gunzip || suffix
          ? countedBytes(input as AsyncIterable<Buffer>, (bytes) => { decompressedBytes += bytes; })
          : input as AsyncIterable<Buffer>;
        const bytes = skip > 0 ? skipBytes(decoded, skip) : decoded;
        lines = wantedLines !== undefined ? streamLinesHolding(bytes, wantedLines, gunzip && ((count) => { rowOrdinal += count; }))
          : ndjsonLines(bytes, opts.exactDedupe?.maxRowBytes ?? Infinity, exact?.rowLimitError,
          opts.onOversizedRow && (() => {
            rowOrdinal += 1;
            opts.onOversizedRow!({ path: entry.path, form: entry.path === livePath ? "live" : entry.form, rowOrdinal });
          }));
      }
      for await (const raw of lines) {
        opts.signal?.throwIfAborted();
        if (wantedLines === undefined || stored !== undefined) rowOrdinal += 1;
        if (pendingLiveBad) {
          opts.onMalformedRow?.(pendingLiveBad);
          pendingLiveBad = undefined;
        }
        const line = String(raw).trim();
        if (!line) continue;
        // A line naming no wanted step can neither be yielded nor (with no malformed-row audit) be reported,
        // so it is never parsed: a step-filtered stream parses its own rows, not the corpus.
        if (stepNeedles !== undefined && !stepNeedles.some((needle) => line.includes(needle)) && opts.stepEnds?.some((end) => line.includes(`${end}"`)) !== true) continue;
        let parsed: Record<string, unknown> | undefined;
        let badKind: LedgerMalformedRowFinding["kind"] | undefined;
        try {
          parsed = parseObject(line);
        } catch {
          // The malformed-row callback below carries this failure as source-quality evidence;
          // later valid rows still need to be read from the same archive.
          badKind = "invalid-json";
        }
        if (parsed === undefined) {
          const finding: LedgerMalformedRowFinding = {
            path: entry.path,
            form: entry.path === livePath ? "live" : entry.form,
            rowOrdinal,
            kind: badKind ?? "non-object",
            ...(entry.path === livePath ? {} : leadingTimestamp(line)),
            ...damagedRowIdentity(line),
          };
          if (entry.path === livePath) pendingLiveBad = finding;
          else opts.onMalformedRow?.(finding);
          continue;
        }
        captured?.push(line);
        // Filter BEFORE dedupe: identical lines filter identically, so a row the filter drops never needs a
        // sighting, and the Set holds the stream's own rows rather than every line of the corpus.
        const byEnd = opts.stepEnds !== undefined && stepEndsIn(parsed.step, opts.stepEnds);
        if (!recordMatchesFilters(parsed, byEnd ? { ...opts, step: undefined } : opts, minimumTs)) continue;
        if (opts.where !== undefined && !opts.where(parsed)) continue;
        if (exact) {
          if ((opts.exactDedupeWhere === undefined || opts.exactDedupeWhere(parsed)) && !exact.add(line)) continue;
        } else if (opts.dedupe !== false && opts.dedupeWindowPerStep === undefined) {
          // The line's digest, not the line: a kept line is as long as the row it holds, so the caller's rows would be held twice.
          const identity = hash("sha256", line, "binary");
          identities?.push(identity);
          if (seen.has(identity)) continue;
          seen.add(identity);
          const earlier = kept?.rows.get(identity);
          if (earlier !== undefined) { // A merged archive repeats a row an earlier pass kept: hand on that one, not its copy.
            yield earlier;
            continue;
          }
          kept?.rows.set(identity, parsed);
        }
        const step = typeof parsed.step === "string" ? parsed.step : "";
        const fingerprint = opts.dedupeWindowPerStep === undefined ? undefined : fingerprintLedgerLine(line);
        if (fingerprint !== undefined && replayedInsideWindow(step, fingerprint)) continue;
        opts.onAcceptedRecord?.(parsed, line, fingerprint);
        yield parsed;
      }
      if (pendingLiveBad) opts.onMalformedRow?.(lastLiveByte !== 0x0a
        ? { ...pendingLiveBad, kind: "live-torn-tail", resumeOffset: lastLineStartOffset }
        : pendingLiveBad);
      if (entry.path === livePath && !archiveUnread) opts.onLiveRead?.({ ino: liveIno, endOffset: liveBytes });
      if (!archiveUnread) opts.onSourceRead?.({ path: entry.path, form: entry.path === livePath ? "live" : entry.form });
      // Only a rotation read to its end is stored: a torn or cancelled read would answer every later read short.
      if (captured !== undefined && !archiveUnread) await lineStore!.put(entry, captured);
      if (identities !== undefined && !archiveUnread) kept!.archives.set(entry.path, identities);
    } catch (error) {
      if (exact?.isError(error)) throw error;
      if (opts.signal?.aborted) throw opts.signal.reason ?? error;
      // W1-T18832: a full Set or Map is the reader's limit, not this file's fault; every later file would fail the same way.
      if (isCollectionLimit(error)) throw error;
      // deliberate: an unreadable file costs that file, not the stream; resolveLedgerUnion refuses for audits.
      archiveUnread = true;
    } finally {
      if (entry.path !== livePath && archiveUnread) {
        const moved = archives.movedAway(entry.path);
        if (!moved) opts.onUnreadArchive?.(entry.path);
        orderLost = moved && newestFirst;
      }
      if (zlibCode !== undefined && (opts.signal === undefined || !opts.signal.aborted)) {
        truncations.push({ path: entry.path, row: { step: "ledger.archive_truncated", archive: basename(entry.path),
          rows_read: rowOrdinal, decompressed_offset: decompressedBytes, compressed_bytes: compressedBytes, error: zlibCode } });
      }
      if (entry.path === livePath && archiveUnread) opts.onUnreadLive?.(entry.path);
      if (gunzip) bookRotationRead(readSite, compressedBytes, decompressedBytes);
      // Explicit ownership rather than relying only on async-iterator return semantics: timeout,
      // server close and stale-code exit all need the active descriptor and gunzip released before
      // this generator can settle and before another rotation can open.
      input?.destroy();
      gunzip?.destroy();
      source?.destroy();
    }
    suffix?.onSourceEnd({ rotation: entry.path !== livePath, rows: rowOrdinal, bytes: decompressedBytes });
    if (orderLost) {
      suffix!.onOrderLost(basename(entry.path));
      return;
    }
    if (entry.path !== livePath && opts.stopAfterRotation?.(entry.path)) return;
  }
  } finally {
    try { if (exact) opts.onExactDedupeStats?.(exact.stats()); }
    finally {
      exact?.close();
      for (const { path, row } of truncations) reportArchiveTruncation(stateDir, path, row);
    }
  }
  } finally {
    if (unusedLiveFd !== undefined) nodeCloseSync(unusedLiveFd);
  }
}

/** Result of {@link auditLedgerUnion}. Unlike {@link openLedgerUnion}, this names every unread
 * archive and retains no corpus rows. It is for a decision that may only use rotated history when
 * the whole archive side was readable; its callback is the bounded projection. */
export interface AuditedLedgerUnionResult {
  stateDir: string;
  archiveFiles: string[];
  archiveCount: number;
  unread: string[];
  malformed: LedgerMalformedSource[];
  unclassified: string[];
  auxiliary?: LedgerAuxiliaryFile[];
  records: number;
  coldExcluded?: LedgerColdExcluded;
  ok: boolean;
}

export interface AuditedLedgerUnionOptions extends LedgerUnionOptions {
  /** Required: exact replay dedupe must remain bounded to the producer retention width. */
  dedupeWindowPerStep: number;
  /** Opt in only for benchmark/public completeness. Operational history keeps its prior posture. */
  strictMalformed?: boolean;
  onRecord: (row: Record<string, unknown>, raw: string) => void;
}

/**
 * Stream every archive through a caller-owned bounded projection. The live file is intentionally
 * excluded: a long-lived decision gate overlays it freshly for each consultation, while the
 * immutable archive scan happens once at boot. An unread archive makes `ok` false even though
 * readable earlier files were offered to `onRecord`; callers MUST discard that partial projection.
 */
export async function auditLedgerUnion(
  stateDir: string,
  opts: AuditedLedgerUnionOptions,
  io: LedgerUnionStreamIO = realLedgerUnionStreamIO,
): Promise<AuditedLedgerUnionResult> {
  const { rotations, unclassified, auxiliary } = listedLedgerFiles(stateDir, io);
  const unread: string[] = [];
  const malformedByPath = new Map<string, LedgerMalformedSource>();
  let records = 0;
  let coldExcluded: LedgerColdExcluded | undefined;
  if (rotations.length === 0) {
    return { stateDir, archiveFiles: [], archiveCount: 0, unread, malformed: [], unclassified, auxiliary, records, ok: false };
  }
  for await (const row of openLedgerUnion(
    stateDir,
    {
      ...opts,
      includeLive: false,
      onColdExcluded: (cold) => { coldExcluded = cold; },
      onUnreadArchive: (path) => unread.push(path),
      onMalformedRow: (finding) => {
        if (finding.form === "live") return;
        const previous = malformedByPath.get(finding.path);
        if (previous) {
          previous.count += 1;
          previous.lastRowOrdinal = finding.rowOrdinal;
        } else {
          malformedByPath.set(finding.path, { path: finding.path, form: finding.form,
            count: 1, firstRowOrdinal: finding.rowOrdinal, lastRowOrdinal: finding.rowOrdinal });
        }
      },
      onAcceptedRecord: (accepted, raw) => {
        records += 1;
        opts.onRecord(accepted, raw);
      },
    },
    io,
  )) {
    // The callback above receives raw identity only after the union's dedupe accepts this row.
    // Keep consuming so its stream owns all file descriptors until the audit settles.
    void row;
  }
  return {
    stateDir,
    archiveFiles: rotations.map((entry) => entry.path),
    archiveCount: rotations.length,
    unread,
    malformed: [...malformedByPath.values()],
    unclassified,
    auxiliary,
    records,
    ...(coldExcluded === undefined ? {} : { coldExcluded }),
    ok: unread.length === 0 && coldExcluded === undefined && (!opts.strictMalformed || malformedByPath.size === 0),
  };
}

/** Every matching row of the ledger as an array. An archive that compaction moves away during the read is not unread:
 *  the read lists the files again and starts over. */
export async function readLedgerUnionRecords(
  stateDir: string,
  opts: OpenLedgerUnionOptions = {},
): Promise<Array<Record<string, unknown>>> {
  // A caller that is told about rows or files as they stream, or that fixed its own file list, cannot take a second pass.
  if (UNREPEATABLE_READ_OPTIONS.some((name) => opts[name] !== undefined)) return collectLedgerUnion(stateDir, opts);
  // Compaction can come round again before a long read ends, so a repeat opens only the archives no earlier pass read whole.
  // The rows kept are the ones the read returns; a read without the whole-corpus dedupe, or with `where`, keeps none.
  const keepsRows = opts.step !== undefined && [opts.step].flat().length > 0 && opts.dedupe !== false && opts.dedupeWindowPerStep === undefined && opts.where === undefined &&
    opts.rotationLines === undefined && opts.rotationStartOffset === undefined;
  const keptRows: KeptUnionRows | undefined = keepsRows ? { rows: new Map(), archives: new Map() } : undefined;
  for (;;) {
    const archives: string[] = [], live: string[] = [], directories: Array<[string, unknown]> = [];
    const rows = await collectLedgerUnion(stateDir, { ...opts, keptRows, onUnreadArchive: (path) => archives.push(path),
      onUnreadLive: (path) => live.push(path), onUnreadDirectory: (path, error) => directories.push([path, error]) });
    if (archives.length > 0 && mergedAwaySinceListed(stateDir, archives)) continue;
    for (const path of archives) opts.onUnreadArchive?.(path);
    for (const path of live) opts.onUnreadLive?.(path);
    for (const [path, error] of directories) opts.onUnreadDirectory?.(path, error);
    return rows;
  }
}

/**
 * Whether a read must start over: an archive it could not read is no longer listed. Compaction merges old archives into
 * one and moves the originals away, so a file listed before it is gone when a long read reaches it, and its rows are in
 * a file that pass did not list. Each pass lists the files anew, and compaction only ever lowers their number, so the
 * passes end. A file still listed is reported as unread.
 */
function mergedAwaySinceListed(stateDir: string, unreadArchives: readonly string[]): boolean {
  const listed = new Set(listedLedgerFiles(stateDir, realLedgerUnionStreamIO).rotations.map((entry) => entry.path));
  return unreadArchives.some((path) => !listed.has(path));
}

const UNREPEATABLE_READ_OPTIONS = ["corpusSnapshot", "onAcceptedRecord", "onSourceRead", "onLiveRead", "onMalformedRow", "onOversizedRow",
  "onColdExcluded", "exactDedupe", "stopAfterRotation", "suffixTraversal"] as const satisfies ReadonlyArray<keyof OpenLedgerUnionOptions>;

async function collectLedgerUnion(stateDir: string, opts: OpenLedgerUnionOptions): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  for await (const row of openLedgerUnion(stateDir, opts)) rows.push(row);
  return rows;
}

export interface LedgerUnionRawReadOptions extends LedgerUnionOptions {
  order?: "oldest-first" | "newest-first";
  liveFirst?: boolean;
  maxRotations?: number;
  /** Open only rotations stamped within this many ms of the NEWEST rotation's stamp. A rotation's
   *  stamp is when it was cut, so every row it holds is at or before it, and one stamped before the
   *  window holds nothing inside it. Anchored on the corpus, not the wall clock, so an idle host still
   *  reads its last week. Rows are NOT filtered: a retained row older than the window stays. */
  rotationWindowMs?: number;
  /** With {@link rotationWindowMs}: the newest this-many rotations are read even when stamped before the
   *  window — a FLOOR that only ever adds files, so a host rotating once a week keeps its last month. */
  minRotations?: number;
  pattern?: RegExp;
  /** Keeps only the lines it accepts, tested before dedupe, so a narrow caller retains only its own rows. */
  keep?: (line: string) => boolean;
  dedupe?: boolean;
  requireArchives?: boolean;
  /** Refuse unread archives or an unenumerated directory; `unread` names the directory when listing fails. */
  refuseIncomplete?: boolean;
}

export interface LedgerUnionRawRead {
  stateDir: string;
  archiveFiles: string[];
  archiveCount: number;
  liveFileRead: boolean;
  unread: string[];
  unclassified: string[];
  auxiliary?: LedgerAuxiliaryFile[];
  ok: boolean;
  rawLines: string[];
  filesRead: number;
  coldExcluded?: LedgerColdExcluded;
}

function orderedEntries(rotations: LedgerCorpusEntry[], opts: LedgerUnionRawReadOptions): LedgerCorpusEntry[] {
  const ordered = opts.order === "newest-first"
    ? [...rotations].sort((a, b) => (a.path < b.path ? 1 : a.path > b.path ? -1 : 0))
    : rotations;
  const windowed = opts.rotationWindowMs === undefined ? ordered : withinRotationWindow(ordered, opts.rotationWindowMs, opts.minRotations ?? 0);
  return opts.maxRotations === undefined ? windowed : windowed.slice(0, opts.maxRotations);
}

/** {@link archiveQueue} in {@link orderedEntries}' order. A read of only so many archives cannot take a new one in. */
function orderedArchiveQueue(stateDir: string, rotations: LedgerCorpusEntry[], opts: LedgerUnionRawReadOptions,
  fsDeps: LedgerGrepFsDeps, places: (added: LedgerCorpusEntry[]) => boolean = () => true): ArchiveQueue {
  return archiveQueue(orderedEntries(rotations, opts), () => listedLedgerFiles(stateDir, fsDeps).rotations,
    (added) => opts.maxRotations === undefined && places(added) ? added : undefined,
    (path) => inodeOf(path, fsDeps), opts.order === "newest-first");
}

/** The inode at `path`; undefined with no file there, or for a file system that has none to give. */
function inodeOf(path: string, fsDeps: LedgerGrepFsDeps): number | undefined {
  try {
    return fsDeps.statSync?.(path).ino;
  } catch {
    // deliberate: a file that is gone has no inode, which is what the caller compares.
    return undefined;
  }
}

function stampMsOf(entry: LedgerCorpusEntry): number {
  const stamp = rotationStampIso(basename(entry.path));
  return stamp === undefined ? Number.NaN : Date.parse(stamp);
}

export function withinRotationWindow(entries: LedgerCorpusEntry[], windowMs: number, minRotations: number): LedgerCorpusEntry[] {
  const stamps = entries.map(stampMsOf).filter((ms) => !Number.isNaN(ms));
  if (stamps.length === 0) return entries;
  const start = stamps.reduce((a, b) => Math.max(a, b)) - windowMs;
  const newest = new Set(entries.map((e) => e.path).sort().reverse().slice(0, minRotations));
  // An unparseable name cannot be placed in time, so it is read rather than guessed old.
  return entries.filter((entry) => newest.has(entry.path) || !(stampMsOf(entry) < start));
}

/**
 * The newest stamp among the rotations a {@link LedgerUnionRawReadOptions.rotationWindowMs} read of `stateDir`
 * leaves out, or -Infinity when it reads them all. A row of a step no rotation retains sits in one file, at or
 * before that file's stamp, so the window's rows of such a step are exactly those stamped after this.
 */
export function rotationWindowExcludedThroughMs(stateDir: string, windowMs: number, minRotations: number, fsDeps: Pick<LedgerGrepFsDeps, "readdirSync"> = realLedgerFs): number {
  const { rotations } = listedLedgerFiles(stateDir, fsDeps);
  const read = new Set(withinRotationWindow(rotations, windowMs, minRotations).map((entry) => entry.path));
  return Math.max(Number.NEGATIVE_INFINITY, ...rotations.filter((entry) => !read.has(entry.path)).map(stampMsOf));
}

/** The line-matching half every raw union read shares: the pattern, step and keep filters and the exact-line dedupe,
 *  accumulated into `rawLines` one buffer (or one slice of one) at a time. */
function rawLineCollector(opts: LedgerUnionRawReadOptions, site: string): { rawLines: string[]; scan: (buf: Buffer, start?: number, maxLines?: number) => number; checkpoint: () => () => void } {
  const stepFilter = rawLineStepFilter(opts.step);
  // A kept line passes every filter given, so one that names no wanted step need not be decoded. Only a global or sticky
  // pattern must see every line: it starts each test where its last match ended.
  const wantedLines = opts.step === undefined || opts.pattern?.global || opts.pattern?.sticky ? undefined : lineNeedles(stepNeedlesOf(opts.step));
  const seen = new Set<string>();
  const rawLines: string[] = [];
  const kept = { bytes: 0 };
  unionReadBytes.set(rawLines, kept);
  enterLedgerMemoBook(site, "union-read", rawLines, measureUnionRead);
  // W1-T3335 — SCANNED, NOT SPLIT. Decoding each file to one string and `split("\n")` it cost +585 MB to keep 323
  // lines and +5,470 MB for the authority table (919 files, 3.84 GB; ~13.7 GB over four callers against an 8 GB
  // heap cap: the daemon's abort). The driver is the per-file string plus array, not what is kept; scanning holds
  // one decompressed buffer at a time. `buf.toString("utf8", start, end)` already yields an owned string.
  const take = (line: string): void => {
    if (!line || (opts.pattern && !opts.pattern.test(line)) || (stepFilter && !stepFilter(line)) || (opts.keep && !opts.keep(line))) return;
    if (opts.dedupe !== false) {
      if (seen.has(line)) return;
      seen.add(line);
    }
    rawLines.push(line);
    kept.bytes += line.length;
  };
  const scan = (buf: Buffer, start = 0, maxLines = Number.POSITIVE_INFINITY): number => {
    if (wantedLines !== undefined) {
      // A search costs by the byte, not by the line, so a bounded call takes one piece of the buffer.
      const cut = Number.isFinite(maxLines) ? buf.indexOf(0x0a, Math.min(start + LINE_SEARCH_PIECE_BYTES, buf.length)) : -1;
      const end = cut < 0 ? buf.length : cut + 1;
      for (const line of linesHolding(buf.subarray(0, end), wantedLines, start)) take(line.trim());
      return end;
    }
    let lines = 0;
    while (start < buf.length && lines < maxLines) {
      let end = buf.indexOf(0x0a, start);
      if (end === -1) end = buf.length;
      lines += 1;
      if (end > start) take(buf.toString("utf8", start, end).trim());
      start = end + 1;
    }
    return start;
  };
  const checkpoint = (): (() => void) => {
    const length = rawLines.length;
    const bytes = kept.bytes;
    return () => {
      for (const line of rawLines.splice(length)) seen.delete(line);
      kept.bytes = bytes;
    };
  };
  return { rawLines, scan, checkpoint };
}

export function readLedgerUnionRawLinesSync(
  stateDir: string,
  opts: LedgerUnionRawReadOptions = {},
  fsDeps: LedgerGrepFsDeps = realLedgerFs,
): LedgerUnionRawRead {
  const unread: string[] = [];
  const liveIno = inodeOf(ledgerLivePath(stateDir), fsDeps);
  const { rotations, unclassified, auxiliary, cold } = listedLedgerFiles(stateDir, fsDeps, (path) => {
    if (opts.refuseIncomplete) unread.push(path);
  });
  const coldExcluded = noteLedgerColdReach(stateDir, cold, sinceMs(opts));
  const archiveFiles = rotations.map((e) => e.path);
  const livePath = ledgerLivePath(stateDir);
  const liveFileRead = fsDeps.existsSync(livePath);
  const minimumTs = sinceMs(opts);
  const { rawLines, scan } = rawLineCollector(opts, memoCreationSite());
  const readSite = rotationReadSite();
  const archives = orderedArchiveQueue(stateDir, rotations, opts, fsDeps);
  let filesRead = 0;

  const readEntry = (entry: LedgerCorpusEntry): void => {
    if (rotationBeforeWindow(entry, minimumTs)) return;
    try {
      const buf = fsDeps.readFileSync(entry.path);
      filesRead += 1;
      scan(entry.form === "gzip" ? inflateBooked(fsDeps.gunzipSync, buf, readSite) : buf);
    } catch {
      // deliberate: archive read failures are reported through unread rather than thrown.
      if (!archives.movedAway(entry.path)) unread.push(entry.path);
    }
  };
  const drainArchives = (): void => {
    for (let entry = archives.next(); entry !== undefined; entry = archives.next()) readEntry(entry);
  };

  const readLive = (): void => {
    if (!liveFileRead) return;
    try {
      filesRead += 1;
      scan(fsDeps.readFileSync(livePath));
    } catch {
      // deliberate: an unreadable live file is not an unread rotation and does not make the archive corpus partial.
      // Best-effort live read, matching the prior union readers' behavior.
    }
  };

  if (opts.requireArchives && archiveFiles.length === 0) {
    return { stateDir, archiveFiles, archiveCount: 0, liveFileRead, unread, unclassified, auxiliary, ok: false, rawLines: [], filesRead, ...(coldExcluded === undefined ? {} : { coldExcluded }) };
  }

  if (opts.liveFirst) readLive();
  drainArchives();
  if (!opts.liveFirst) {
    if (inodeOf(livePath, fsDeps) !== liveIno) archives.movedAway(livePath);
    drainArchives();
    readLive();
  }

  const ok = !(opts.refuseIncomplete && unread.length > 0);
  return {
    stateDir,
    archiveFiles,
    archiveCount: archiveFiles.length,
    liveFileRead,
    unread,
    unclassified,
    auxiliary,
    ok,
    rawLines: ok ? rawLines : [],
    filesRead,
    ...(coldExcluded === undefined ? {} : { coldExcluded }),
  };
}

/** Whether a ledger row is stamped inside [minimumTs, maximumTs]; a row with no readable stamp is outside any window. */
function lineStampedWithin(line: string, minimumTs: number | undefined, maximumTs: number): boolean {
  let ts: unknown;
  try { ts = (JSON.parse(line) as { ts?: unknown } | null)?.ts; } catch { return false; /* deliberate: a torn line is no evidence */ }
  const at = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
  return !Number.isNaN(at) && at <= maximumTs && (minimumTs === undefined || at >= minimumTs);
}

/**
 * The time range of one rotated archive from a manifest already stored and current for it, or undefined when there is
 * none: unlike {@link readLedgerKeyManifest} this never builds one, so a window read streams no archive it will not read.
 */
async function cachedArchiveCoverage(stateDir: string, entry: LedgerCorpusEntry): Promise<{ minTs?: string; maxTs?: string } | undefined> {
  try {
    const remembered = rememberedArchiveSpan(stateDir, entry);
    if (remembered !== undefined) return remembered;
    const archive = basename(entry.path);
    const stat = nodeStatSync(entry.path);
    const stored = JSON.parse(await nodeReadFile(join(ledgerKeyManifestDirectory(stateDir), `${archive}.json`), "utf8")) as Record<string, unknown> | null;
    if (stored === null || typeof stored !== "object" || stored.schema !== 1 || stored.holder !== LEDGER_KEY_MANIFEST_HOLDER ||
      stored.archive !== archive || stored.reducerVersion !== LEDGER_KEY_MANIFEST_VERSION || stored.key !== `${stat.size}:${stat.mtimeMs}`) return undefined;
    const manifest = stored.manifest as { minTs?: unknown; maxTs?: unknown } | null;
    if (manifest === null || typeof manifest !== "object" ||
      (manifest.minTs !== undefined && typeof manifest.minTs !== "string") || (manifest.maxTs !== undefined && typeof manifest.maxTs !== "string")) return undefined;
    return { minTs: manifest.minTs, maxTs: manifest.maxTs };
  } catch {
    // deliberate: no current manifest (or an unreadable one) means the archive is read, never skipped.
    return undefined;
  }
}

/** Whether stored coverage proves that an archive holds no row of any window; false when it has none. */
async function coveredOutside(stateDir: string, entry: LedgerCorpusEntry, windows: ReadonlyArray<{ sinceMs: number; untilMs: number }>): Promise<boolean> {
  const coverage = await cachedArchiveCoverage(stateDir, entry);
  if (coverage === undefined) return false;
  const [from, to] = [Date.parse(coverage.minTs ?? ""), Date.parse(coverage.maxTs ?? "")];
  return windows.every((window) => from > window.untilMs || to < window.sinceMs);
}

/** Whether the live ledger's first row is stamped after `maximumTs`; false whenever that cannot be told. */
function liveOpensAfter(livePath: string, maximumTs: number): boolean {
  let fd: number | undefined;
  try {
    fd = nodeOpenSync(livePath, "r");
    const head = Buffer.alloc(65_536);
    const length = nodeReadSync(fd, head, 0, head.length, 0);
    const end = head.indexOf(0x0a);
    if (end === -1 && length === head.length) return false;
    const first = head.toString("utf8", 0, end === -1 ? length : end).trim();
    if (first === "") return false;
    const ts = (JSON.parse(first) as { ts?: unknown } | null)?.ts;
    const at = typeof ts === "string" ? Date.parse(ts) : Number.NaN;
    return !Number.isNaN(at) && at > maximumTs;
  } catch {
    // deliberate: an unreadable or unparsable first row cannot place the file after the window, so it is read.
    return false;
  } finally {
    if (fd !== undefined) try { nodeCloseSync(fd); } catch { /* deliberate: nothing further to release */ }
  }
}

/** Yields the event loop between slices of one file's lines. */
const yieldTurn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * {@link readLedgerUnionRawLinesSync} off the event loop: the same files in the same order, the same filters and
 * dedupe ({@link rawLineCollector}) and the same `unread`/`ok` contract. Each file is read and decompressed by
 * libuv's pool, and its lines are scanned {@link LEDGER_ROTATION_LOAD_LINES_PER_TURN} at a time with the loop
 * yielded between slices, so a corpus of hundreds of rotations never holds the loop for one whole file.
 * `untilTs` selects archives by verified row coverage for a closed window. Callers still filter individual rows.
 */
export async function readLedgerUnionRawLinesAsync(
  stateDir: string,
  /** W1-T18008: `rotationLines` is {@link openLedgerUnion}'s, for a read by `step`; its steps must cover the read's.
   *  `heldLines` is asked once for each archive, in reading order, before it is opened: the lines it returns are read
   *  in the archive's place, through the same filters and dedupe, and `undefined` has the archive read as usual. */
  opts: LedgerUnionRawReadOptions & { untilTs?: string; rotationLines?: LedgerRotationLineStore;
    heldLines?: (entry: LedgerCorpusEntry) => Promise<string[] | undefined> } = {},
): Promise<LedgerUnionRawRead> {
  const lineStore = opts.rotationLines;
  if (lineStore !== undefined && !storeCoversSteps(lineStore, opts.step)) {
    throw new TypeError("readLedgerUnionRawLinesAsync: rotationLines must hold every step the read asks for");
  }
  if (lineStore !== undefined && opts.pattern !== undefined) {
    throw new TypeError("readLedgerUnionRawLinesAsync: rotationLines cannot serve a pattern");
  }
  const unread: string[] = [];
  const { corpus, live: held } = listedWithLive(stateDir, () => listedLedgerFiles(stateDir, realLedgerFs, (path) => {
    if (opts.refuseIncomplete) unread.push(path);
  }));
  let unusedLiveFd = held?.fd;
  try {
  const { rotations, unclassified, auxiliary, cold } = corpus;
  const coldExcluded = noteLedgerColdReach(stateDir, cold, sinceMs(opts));
  const archiveFiles = rotations.map((e) => e.path);
  const livePath = ledgerLivePath(stateDir);
  const liveFileRead = held !== undefined || nodeExistsSync(livePath);
  const minimumTs = sinceMs(opts);
  const maximumTs = opts.untilTs === undefined ? undefined : Date.parse(opts.untilTs);
  // A closed window answers rows inside it and nothing else, whichever file they came from: a row stamped outside
  // the window (or with no readable stamp) is dropped here, so a post-window row in the live file or in an archive
  // read for want of a manifest never reaches the caller.
  // With a store, a rotation read here is captured whole for the store's steps, and only then cut to what this read asks.
  let captured: string[] | undefined;
  const asksStep = lineStore === undefined ? undefined : rawLineStepFilter(opts.step);
  const keepInWindow = asksStep === undefined ? opts.keep : (line: string): boolean => {
    captured?.push(line);
    return asksStep(line) && (opts.keep?.(line) ?? true);
  };
  const lineOpts = lineStore === undefined ? opts : { ...opts, step: lineStore.steps, keep: keepInWindow };
  const site = memoCreationSite();
  const readSite = rotationReadSite();
  const { rawLines, scan, checkpoint } = rawLineCollector(maximumTs === undefined ? lineOpts : {
    ...lineOpts,
    keep: (line: string) => (keepInWindow?.(line) ?? true) && lineStampedWithin(line, minimumTs, maximumTs),
  }, site);
  let filesRead = 0;
  const archives = orderedArchiveQueue(stateDir, rotations, opts, realLedgerFs);

  const scanInSlices = async (buf: Buffer): Promise<void> => {
    for (let at = 0; at < buf.length; ) {
      at = scan(buf, at, LEDGER_ROTATION_LOAD_LINES_PER_TURN);
      await yieldTurn();
    }
  };

  /** Joins only the row a chunk cuts, never the whole chunk: a copy of each one made V8 collect the whole heap again
   *  and again, 80 CPU s per GiB of archives beside a 2 GB heap against 8 (W1-T18458). */
  const scanStream = async (input: AsyncIterable<Buffer>): Promise<void> => {
    let carry: Buffer[] = [];
    for await (const chunk of input) {
      const first = chunk.indexOf(10);
      if (first < 0) { carry.push(chunk); continue; }
      let from = 0;
      if (carry.length > 0) {
        await scanInSlices(Buffer.concat([...carry, chunk.subarray(0, first + 1)]));
        carry = [];
        from = first + 1;
      }
      const end = chunk.lastIndexOf(10) + 1;
      if (end > from) await scanInSlices(chunk.subarray(from, end));
      if (end < chunk.length) carry.push(Buffer.from(chunk.subarray(end)));
    }
    if (carry.length > 0) await scanInSlices(Buffer.concat(carry));
  };

  const readEntry = async (entry: LedgerCorpusEntry): Promise<void> => {
    if (maximumTs === undefined) {
      if (rotationBeforeWindow(entry, minimumTs)) return;
    } else {
      // A rotation cut before the window opened holds no row of it (the name is the cut's time, as for the open read).
      if (rotationBeforeWindow(entry, minimumTs)) return;
      // Compaction combines nonadjacent rotations, so a later-stamped archive can hold earlier rows: only verified row
      // coverage can exclude one from the window's far side. Coverage already built is used; none is built here.
      // An archive with no current manifest is read once (rows filtered above), never streamed whole to build one first.
      if (await coveredOutside(stateDir, entry, [{ sinceMs: minimumTs ?? -Infinity, untilMs: maximumTs }])) return;
    }
    const stored = (await opts.heldLines?.(entry)) ?? await lineStore?.get(entry);
    if (stored !== undefined) {
      await scanInSlices(Buffer.from(stored.join("\n")));
      return;
    }
    let buf: Buffer | undefined;
    const restore = checkpoint();
    if (lineStore !== undefined) captured = [];
    try {
      if (entry.form === "gzip") filesRead += 1;
      if (entry.form === "gzip") {
        const source = nodeCreateReadStream(entry.path);
        source.once("open", (fd: number) => { archives.opened(entry.path, fstatSync(fd).ino); });
        let inflated = 0;
        await pipeline(source, createGunzip({ chunkSize: 1 << 16 }),
          (input: AsyncIterable<Buffer>) => scanStream(countedBytes(input, (bytes) => { inflated += bytes; })));
        bookRotationRead(readSite, source.bytesRead, inflated);
      }
      else buf = await nodeReadFile(entry.path);
      if (buf !== undefined) filesRead += 1;
    } catch {
      // deliberate: archive read failures are reported through unread rather than thrown, as the sync read does.
      restore();
      captured = undefined;
      if (!archives.movedAway(entry.path)) unread.push(entry.path);
      return;
    }
    if (buf !== undefined) await scanInSlices(buf);
    // Only a rotation read to its end is stored, so a torn read never answers a later one short.
    const whole = captured;
    captured = undefined;
    if (whole !== undefined) await lineStore!.put(entry, whole);
  };

  const readLive = async (): Promise<void> => {
    if (!liveFileRead) return;
    // The live file is append-ordered: one that opens after the window closed holds nothing of it.
    if (maximumTs !== undefined && inodeAt(livePath) === held?.ino && liveOpensAfter(livePath, maximumTs)) return;
    let buf: Buffer;
    try {
      filesRead += 1;
      if (held === undefined) buf = await nodeReadFile(livePath);
      else {
        const source = nodeCreateReadStream(livePath, { fd: held.fd, start: 0 });
        unusedLiveFd = undefined; // The stream closes it.
        buf = Buffer.concat(await source.toArray() as Buffer[]);
      }
    } catch {
      // Strict authority readers must not accept archived grants when newer live evidence is unreadable.
      if (opts.refuseIncomplete) unread.push(livePath);
      return;
    }
    await scanInSlices(buf);
  };

  if (opts.requireArchives && archiveFiles.length === 0) {
    return { stateDir, archiveFiles, archiveCount: 0, liveFileRead, unread, unclassified, auxiliary, ok: false, rawLines: [], filesRead, ...(coldExcluded === undefined ? {} : { coldExcluded }) };
  }

  if (opts.liveFirst) await readLive();
  for (let entry = archives.next(); entry !== undefined; entry = archives.next()) await readEntry(entry);
  if (!opts.liveFirst) await readLive();

  const ok = !(opts.refuseIncomplete && unread.length > 0);
  return {
    stateDir,
    archiveFiles,
    archiveCount: archiveFiles.length,
    liveFileRead,
    unread,
    unclassified,
    auxiliary,
    ok,
    rawLines: ok ? rawLines : [],
    filesRead,
    ...(coldExcluded === undefined ? {} : { coldExcluded }),
  };
  } finally {
    if (unusedLiveFd !== undefined) nodeCloseSync(unusedLiveFd);
  }
}

export interface LedgerUnionRecordReadOptions extends LedgerUnionRawReadOptions {
  /** Project rows supplied to `rotationRecords`'s parser while the original text is available. */
  projectRotationLine?: LedgerLineProjection;
  /** Reuse one directory listing when a keyed reader selects archives from that same snapshot. */
  corpusSnapshot?: LedgerCorpusSnapshot;
  /** W1-T11423: see {@link OpenLedgerUnionOptions.selectRotation}. */
  selectRotation?: (entry: LedgerCorpusEntry) => boolean;
  /** W1-T11423: see {@link OpenLedgerUnionOptions.where}. */
  where?: (row: Record<string, unknown>) => boolean;
  readLiveRecords?: (path: string) => Iterable<Record<string, unknown>>;
  /** The caller changes no row it is given, so a read of named steps may hand it the live rows this process keeps parsed. */
  sharedRows?: boolean;
  onRecord?: (row: Record<string, unknown>) => void;
  satisfied?: (stepsSeen: ReadonlySet<string>) => boolean;
  /** Supplies a rotation's records in place of parsing it here; see {@link createLedgerRotationMemo}. */
  rotationRecords?: LedgerRotationHook;
  /** Supplies the live file's records and torn lines in place of reading it whole here, under the same
   *  failure contract (a throw is an unread live file); see {@link createIncrementalLedgerUnion}. */
  liveRecords?: (path: string) => LedgerRotationRecords;
  /** Receives the raw text of each unparseable row counted in `torn`, so a caller can judge what it lost. */
  onTorn?: (raw: string) => void;
}

/** One rotation's parsed rows, in file order, and its unparseable-line count. */
export interface LedgerRotationRecords {
  rows: Array<Record<string, unknown>>;
  torn: number;
  /** The raw text of each torn line, replayed to a union read's `onTorn`. */
  tornLines: string[];
  /** Hash of the source bytes (compressed for gzip) when the reader verifies cache hits. */
  archiveFingerprint?: string;
}

/** `parse` is the union's own read of `entry`; the hook may call it, or answer without reading. */
export type LedgerRotationHook = (entry: LedgerCorpusEntry, parse: () => LedgerRotationRecords) => LedgerRotationRecords;

/** One union read's view of a {@link createLedgerRotationMemo}. */
export interface LedgerRotationMemoPass {
  rotationRecords: LedgerRotationHook;
  /** Rotations this pass found unmemoized and read as EMPTY; hand them to `load`, then read again. */
  missing: () => LedgerCorpusEntry[];
  /** True when no rotation was missing — the pass's rows are the union's — and prunes every memoized
   *  rotation this pass did not touch, except one still listed in `retain`. False means this pass's rows
   *  must be discarded. A read that stopped early (`satisfied`) passes its listing as `retain`: the
   *  rotations it never reached are still on disk, and the next deeper read would otherwise reload them all. */
  complete: (retain?: readonly string[]) => boolean;
}

/** A rotation memo: `pass` answers one union read from it, and `load` fills what a pass found missing. */
export interface LedgerRotationMemo {
  /** `parseMissing` parses an unmemoized rotation inline and keeps it, so a pass after a rotation costs that rotation, not the union. */
  pass: (opts?: { parseMissing?: boolean }) => LedgerRotationMemoPass;
  load: (entries: readonly LedgerCorpusEntry[]) => Promise<void>;
  /** W1-T9710: the rows kept for `path` while it is still keyed `key`, so a load can seed another reader. */
  kept: (path: string, key: string) => LedgerRotationRecords | undefined;
  size: () => number;
  /** W1-T9647: what the retained rows and their {@link KeptTexts} take, accounted when each rotation is kept, a slice
   *  per turn, so the daemon's memory row never walks it. */
  approxBytes: () => number;
  /** The JSON text, unpacked, of every digest this memo's loads read or wrote. */
  digestBytes: () => number;
  retention: () => { archives: number; rows: number; tornRows: number; failedArchives: number;
    digestHits?: number; digestMisses?: number; digestBytes?: number; archiveBytes?: number;
    digestOutcomes?: Record<string, number>; digestErrors?: Record<string, string> };
  reportRetention: (stateDir: string, instance?: string, log?: MemoRetentionLog) => void;
  /** Drops the kept rows if a digest on disk can give them back and no load is running. Returns the milliseconds this memo
   *  spent loading since it was last dropped, or undefined when it keeps its rows. */
  forget: () => number | undefined;
}

type MemoRetentionLog = (step: string, extra: Record<string, unknown>) => void;
type MemoRetentionContext = { thread: string; lane?: "fast" | "heavy"; log: MemoRetentionLog; instances: readonly { name: string; ledgerDir: string }[] };
let memoRetentionContext: MemoRetentionContext | undefined;

export function setLedgerMemoRetentionContext(context: MemoRetentionContext | undefined): void {
  memoRetentionContext = context;
}

/** Lines one turn of the event loop parses while {@link createLedgerRotationMemo} loads a rotation. */
export const LEDGER_ROTATION_LOAD_LINES_PER_TURN = 10_000;

type MemoEntry = { key: string; read?: LedgerRotationRecords; bytes?: number };

/**
 * W1-T9647: EVERY LEDGER MEMO THIS ISOLATE BUILT, BY HOLDER NAME, held weakly. The daemon's `daemon.memory` row
 * (daemon-memory-census.ts) sizes them from here, so a memo built deep in a detector or the sweep is named on the
 * row without its owner registering it. A memo built with no `holder` is named by the file that built it.
 */
export type LedgerMemoKind = "rotation-memo" | "incremental-union" | "union-read";
interface LedgerMemoBookEntry { name: string; kind: LedgerMemoKind; ref: WeakRef<object>; measure: (target: object) => MemoSize;
  forget?: (target: object) => number | undefined }
const ledgerMemoBook = new Set<LedgerMemoBookEntry>();
const ledgerMemoFinalizer = new FinalizationRegistry<LedgerMemoBookEntry>((entry) => ledgerMemoBook.delete(entry));

function enterLedgerMemoBook<T extends object>(name: string, kind: LedgerMemoKind, target: T, measure: (target: T) => MemoSize,
  forget?: (target: T) => number | undefined): void {
  // `measure` and `forget` take the target, never close over it: the book must not keep a dropped memo alive.
  const entry: LedgerMemoBookEntry = { name, kind, ref: new WeakRef(target), measure: measure as (target: object) => MemoSize,
    forget: forget as ((target: object) => number | undefined) | undefined };
  ledgerMemoBook.add(entry);
  ledgerMemoFinalizer.register(target, entry);
}

// The book's measures live at module scope ON PURPOSE: an arrow written inside a memo's constructor shares that
// constructor's closure context, which holds the memo itself, and the book would then keep every memo alive.
const measureRotationMemo = (memo: LedgerRotationMemo): MemoSize => ({ entries: memo.retention().rows, approx_bytes: memo.approxBytes() });
const measureIncrementalUnion = (union: { size(): MemoSize }): MemoSize => union.size();
const forgetLedgerMemo = (memo: { forget(): number | undefined }): number | undefined => memo.forget();
const unionReadBytes = new WeakMap<readonly string[], { bytes: number }>();
const measureUnionRead = (lines: readonly string[]): MemoSize => ({ entries: lines.length, approx_bytes: unionReadBytes.get(lines)?.bytes ?? 0 });

/** The file (and function, when named) that called a memo constructor, read from raw call sites: a stack is never
 *  formatted, so no source map is decoded for it. */
export function memoCreationSite(skip: number = 2): string {
  const priorPrepare = Error.prepareStackTrace;
  const priorLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = skip + 1;
    Error.prepareStackTrace = (_error, sites) => sites;
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace(holder);
    const site = (holder.stack as NodeJS.CallSite[] | undefined)?.[skip];
    const file = site?.getFileName();
    if (!file) return "unknown";
    const fn = site?.getFunctionName();
    return `${basename(file)}${fn ? `#${fn}` : ""}`;
  } finally {
    Error.prepareStackTrace = priorPrepare;
    Error.stackTraceLimit = priorLimit;
  }
}

/** One holder name's memos in this isolate, summed: how many are alive, their entries and their accounted bytes. */
export interface LedgerMemoHolderReading { name: string; kind: LedgerMemoKind; instances: number; entries: number; approx_bytes: number }

/** W1-T9647: every live memo in {@link ledgerMemoBook}, summed per kind and name. A collected memo has left the book. */
export function ledgerMemoHolders(): LedgerMemoHolderReading[] {
  const byName = new Map<string, LedgerMemoHolderReading>();
  for (const entry of ledgerMemoBook) {
    const target = entry.ref.deref();
    if (target === undefined) continue;
    const size = entry.measure(target);
    const key = `${entry.kind}:${entry.name}`;
    const prior = byName.get(key) ?? { name: entry.name, kind: entry.kind, instances: 0, entries: 0, approx_bytes: 0 };
    prior.instances += 1;
    prior.entries += size.entries;
    prior.approx_bytes += size.approx_bytes;
    byName.set(key, prior);
  }
  return [...byName.values()];
}

/** W1-T18930: every live ledger memo that a digest on disk can rebuild lets go of its rows. A raw-line read belongs to its
 *  caller, and a memo without a digest would unpack every archive again, so both stay. `load_ms` is wall time, on and off
 *  the event loop; loads that run side by side are each counted in full. */
export function forgetLedgerMemos(): { name: string; approx_bytes: number; load_ms: number }[] {
  const forgotten: { name: string; approx_bytes: number; load_ms: number }[] = [];
  for (const entry of ledgerMemoBook) {
    const target = entry.ref.deref();
    if (target === undefined || entry.forget === undefined) continue;
    const { approx_bytes } = entry.measure(target);
    const load_ms = entry.forget(target);
    if (load_ms !== undefined && (approx_bytes > 0 || load_ms > 0)) forgotten.push({ name: entry.name, approx_bytes, load_ms });
  }
  return forgotten;
}

/** W1-T18675: a digest text this long is stored packed. OBSERVED 2026-12-24: files this large held 96.8% of a 7.3 GiB store. */
export const PACKED_DIGEST_MIN_BYTES = 64 * 1024;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
// The checksum makes a damaged file fail to unpack, so it is a miss like a digest that does not parse.
const PACK_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } };
const packAsync = promisify<Buffer, typeof PACK_OPTIONS, Buffer>(zstdCompress);
const unpackAsync = promisify<Buffer, Buffer>(zstdDecompress);

/** JSON text never starts with the zstd magic number, so the first bytes alone tell the two stored forms apart. */
function isPackedDigest(stored: Buffer): boolean {
  return stored.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC);
}

/** A large digest that an earlier version stored as plain JSON. Its archive never changes, so only a read can pack it. */
function isUnpackedLargeDigest(stored: Buffer): boolean {
  return stored.length >= PACKED_DIGEST_MIN_BYTES && !isPackedDigest(stored);
}

const ROTATION_DIGEST_CODEC = "rotation-digest-codec";
type DigestCodecRequest = { id: number; operation: "parse" | "stringify"; value: unknown };
type DigestCodecReply = { id: number; value?: unknown; error?: string };

export function replyToRotationDigestRequest(
  { id, operation, value }: DigestCodecRequest,
  port: Pick<MessagePort, "postMessage"> = parentPort!,
): void {
  try {
    let result: unknown;
    if (operation === "stringify") result = JSON.stringify(value);
    else {
      const digest = JSON.parse(value as string);
      const read = digest?.read;
      if (digest?.schema === 1 && read && Array.isArray(read.rows) &&
          read.rows.every((row: unknown) => row !== null && typeof row === "object" && !Array.isArray(row)) &&
          Number.isSafeInteger(read.torn) && read.torn >= 0 && Array.isArray(read.tornLines) &&
          read.tornLines.length === read.torn && read.tornLines.every((line: unknown) => typeof line === "string")) {
        result = digest;
      }
    }
    port.postMessage({ id, value: result } satisfies DigestCodecReply);
  } catch (error) {
    port.postMessage({ id, error: (error as Error).name } satisfies DigestCodecReply);
  }
}

export function registerRotationDigestCodec(
  port: Pick<MessagePort, "on" | "postMessage"> | null,
  kind: unknown,
): void {
  if (port && kind === ROTATION_DIGEST_CODEC) {
    port.on("message", (request: DigestCodecRequest) => replyToRotationDigestRequest(request, port));
  }
}

registerRotationDigestCodec(parentPort, workerData?.kind);

let digestCodecWorker: Worker | undefined;
let digestCodecId = 0;
const digestCodecPending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

/** Starts the codec thread. On its own, because the thread's listeners live as long as it does and keep the scope they were
 *  made in: made beside a request, they kept the first one's rows until the process ended (OBSERVED 2026-12-25, W1-T18925). */
function startDigestCodecWorker(): Worker {
  const spawned = new Worker(new URL(import.meta.url), {
    // A literal, not threadName(): this module is in the baked supervisor's closure, and thread-names.ts is not.
    // The census in serve-names-every-worker-thread-and-reads-every-os-thread.test.ts holds it to THREAD_NAMES.
    name: "rmd-ledger-dgst", execArgv: ["--import", "tsx"], workerData: { kind: ROTATION_DIGEST_CODEC },
  });
  const failed = (error: Error): void => {
    if (digestCodecWorker !== spawned) return;
    digestCodecWorker = undefined;
    for (const pending of digestCodecPending.values()) pending.reject(error);
    digestCodecPending.clear();
  };
  spawned.on("message", (reply: DigestCodecReply) => {
    const pending = digestCodecPending.get(reply.id)!;
    digestCodecPending.delete(reply.id);
    if (digestCodecPending.size === 0) spawned.unref();
    if (reply.error) pending.reject(Object.assign(new Error("rotation digest codec failed"), { name: reply.error }));
    else pending.resolve(reply.value);
  });
  spawned.on("error", failed);
  spawned.on("exit", (code) => failed(new Error(`rotation digest codec exited: ${code}`)));
  return spawned;
}

function rotationDigestCodec<T>(operation: DigestCodecRequest["operation"], value: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    digestCodecWorker ??= startDigestCodecWorker();
    const id = ++digestCodecId;
    const target = digestCodecWorker;
    digestCodecPending.set(id, { resolve: (result) => resolve(result as T), reject });
    target.ref();
    try {
      target.postMessage({ id, operation, value } satisfies DigestCodecRequest);
    } catch (error) {
      const reason = error;
      digestCodecPending.delete(id);
      if (digestCodecPending.size === 0) target.unref();
      reject(reason);
    }
  });
}

export type ValidatedRotationDigest =
  /** `bytes` is the JSON text's length; `storedBytes` counts the file read; `unpacked` is large text stored plain. */
  | { kind: "hit"; read: LedgerRotationRecords; bytes: number; storedBytes: number; unpacked?: Buffer }
  | { kind: "missing" | "unreadable" | "corrupt" | "identity" | "version"; error?: string };

/** The async reader's ONE digest validator, also used by cost admission. Parsing stays in its existing worker. */
export async function readValidatedRotationDigest(
  path: string,
  identity: { holder: string; archive: string; key: string; reducerVersion: string },
): Promise<ValidatedRotationDigest> {
  let raw: Buffer;
  try {
    raw = await nodeReadFile(path);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
    return { kind: reason === "ENOENT" ? "missing" : "unreadable", error: reason };
  }
  const storedBytes = raw.length;
  const unpacked = isUnpackedLargeDigest(raw) ? raw : undefined;
  let digest: Record<string, unknown> | undefined;
  try {
    if (isPackedDigest(raw)) raw = await unpackAsync(raw);
    digest = await rotationDigestCodec<Record<string, unknown> | undefined>("parse", raw.toString("utf8"));
  } catch (error) {
    return { kind: "corrupt", error: (error as Error).name };
  }
  if (!digest) return { kind: "corrupt" };
  if (digest.holder !== identity.holder || digest.archive !== identity.archive || digest.key !== identity.key) return { kind: "identity" };
  if (digest.reducerVersion !== identity.reducerVersion) return { kind: "version" };
  return { kind: "hit", read: digest.read as LedgerRotationRecords, bytes: raw.length, storedBytes, ...(unpacked ? { unpacked } : {}) };
}

/**
 * Memoizes each rotation's `reduce`d records by path, size and mtime. A rotation is written once, so a
 * repeated union read parses only the live file: re-parsing ~150 immutable archives per request held
 * `rmd serve`'s event loop for 4.6 s, one 34 MB archive alone for 3.7 s (2026-09-24). A pass never parses a
 * rotation: it reports it `missing`, and `load` decompresses off the loop and parses in bounded slices.
 * `reduce` must satisfy reduce(a ++ b) = reduce(reduce(a) ++ b), since a rotation is reduced slice by slice.
 * Rows are read with no `pattern`. A rotation whose load failed is parsed inline, as an unmemoized read is.
 */
export function createLedgerRotationMemo(
  reduce: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  io: {
    statKey?: (path: string) => string;
    readFile?: (path: string) => Promise<Buffer>;
    yieldTurn?: () => Promise<void>;
    /** Only lines matching this are parsed by `load`; `reduce` must drop every row it would reject. */
    pattern?: RegExp;
    projectLine?: LedgerLineProjection;
    /** Strict authoritative history preserves valid JSON non-objects as unattributed torn evidence. */
    requireObjects?: boolean;
    holder?: string;
    /** Bump the version whenever the reducer or its input pattern changes. W1-T6263. */
    durableDigest?: { reducerVersion: string };
    writeRetention?: (path: string, row: { run_id: string; task_id: string; step: string; [key: string]: unknown }) => void;
  } = {},
): LedgerRotationMemo {
  if (io.durableDigest && (!io.holder || !io.durableDigest.reducerVersion)) {
    throw new Error("rotation digests require a holder and reducer version");
  }
  const memoName = io.holder ?? memoCreationSite();
  const memoReadSite = `memo:${memoName}`;
  const statKey = io.statKey ?? ((path: string) => {
    const stat = nodeStatSync(path);
    return `${stat.size}:${stat.mtimeMs}`;
  });
  const readFile = io.readFile ?? ((path: string) => nodeReadFile(path));
  const yieldTurn = io.yieldTurn ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
  let memo = new Map<string, MemoEntry>();
  const loading = new Map<string, Promise<void>>();
  const reported = new Map<string, string>();
  let digestHits = 0, digestMisses = 0, digestBytes = 0;
  let digestReadBytes = 0, archiveBytes = 0;
  let activeLoads = 0;
  let loadMs = 0;
  const digestOutcomes: Record<string, number> = {};
  const digestErrors: Record<string, string> = {};
  const digestStateDirs = new Set<string>();
  const outcome = (kind: string, error?: unknown): void => {
    digestOutcomes[kind] = (digestOutcomes[kind] ?? 0) + 1;
    if (error !== undefined) digestErrors[kind] = String(error);
  };
  const digestDirectory = (stateDir: string): string => join(stateDir, "cache", "rotation-digests", encodeURIComponent(io.holder!).replaceAll(".", "%2E"));
  const digestPath = (entry: LedgerCorpusEntry): string => join(digestDirectory(dirname(entry.path)), `${basename(entry.path)}.json`);
  const readDigest = async (entry: LedgerCorpusEntry, key: string): Promise<{ read: LedgerRotationRecords; bytes: number } | undefined> => {
    const digest = await readValidatedRotationDigest(digestPath(entry), {
      holder: io.holder!, archive: basename(entry.path), key, reducerVersion: io.durableDigest!.reducerVersion,
    });
    if (digest.kind !== "hit") {
      outcome(digest.kind, digest.error);
      return undefined;
    }
    digestHits++;
    digestReadBytes += digest.storedBytes;
    if (digest.unpacked) await storeDigest(entry, async () => digest.unpacked!, "packed");
    return { read: digest.read, bytes: digest.bytes };
  };
  /** Resolves to the digest text's length once it is serialized (whether or not it then lands), else undefined. */
  const writeDigest = async (entry: LedgerCorpusEntry, key: string, read: LedgerRotationRecords): Promise<number | undefined> => {
    let serialized: number | undefined;
    await storeDigest(entry, async () => {
      const text = await rotationDigestCodec<string>("stringify", { schema: 1, holder: io.holder,
        reducerVersion: io.durableDigest!.reducerVersion, archive: basename(entry.path), key, read });
      serialized = text.length;
      return Buffer.from(text);
    }, "written");
    return serialized;
  };
  /** Never throws: a digest that cannot be stored costs the next read a parse, or leaves the plain file as it was. */
  const storeDigest = async (entry: LedgerCorpusEntry, textOf: () => Promise<Buffer>, stored: string): Promise<void> => {
    const path = digestPath(entry);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await nodeMkdir(dirname(path), { recursive: true, mode: 0o700 });
      const text = await textOf();
      await nodeWriteFile(temp, text.length >= PACKED_DIGEST_MIN_BYTES ? await packAsync(text, PACK_OPTIONS) : text,
      { flag: "wx", mode: 0o600, flush: true });
      await nodeRename(temp, path);
      outcome(stored);
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
      outcome("writeFailed", reason);
    } finally {
      try {
        await nodeUnlink(temp);
      } catch (error) {
        const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
        if (reason !== "ENOENT") outcome("cleanupFailed", reason);
      }
    }
  };
  let texts = createKeptTexts(), leftRows = 0;
  let renewing: Promise<void> | undefined;
  /** {@link KeptTexts.share} over the kept rows, or undefined for rows it refuses (a BigInt): such a rotation stays
   *  kept and is reported unsized, never failed. */
  const sharedBytes = (rows: ReadonlyArray<Record<string, unknown>>): number | undefined => {
    try {
      return texts.share(rows);
    } catch {
      // deliberate: the only throw is the BigInt refusal; undefined is the caller's `unsized`.
      return undefined;
    }
  };
  /** {@link sharedBytes} a slice per turn, like the load that kept them. Its yields are its
   *  own, never `io.yieldTurn`: that seam counts the load's parse slices (test/ledger-rotation-memo.test.ts). */
  const shareRows = async (rows: ReadonlyArray<Record<string, unknown>>): Promise<number | undefined> => {
    let bytes = 0;
    for (let at = 0; at < rows.length; at += LEDGER_ROTATION_LOAD_LINES_PER_TURN) {
      if (at > 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const slice = sharedBytes(rows.slice(at, at + LEDGER_ROTATION_LOAD_LINES_PER_TURN));
      if (slice === undefined) return undefined;
      bytes += slice;
    }
    return bytes;
  };
  const pruneDigests = async (stateDir: string): Promise<void> => {
    try {
      const names = await nodeReaddir(stateDir);
      const archives = new Set(ledgerRotationEntries(names, stateDir).map((entry) => `${basename(entry.path)}.json`));
      for (const name of await nodeReaddir(digestDirectory(stateDir))) {
        if (!name.endsWith(".json") || archives.has(name)) continue;
        await nodeUnlink(join(digestDirectory(stateDir), name));
        outcome("pruned");
      }
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
      outcome(reason === "ENOENT" ? "pruneAbsent" : "pruneFailed", reason);
    }
  };

  const keptRows = (): number => [...memo.values()].reduce((sum, entry) => sum + (entry.read?.rows.length ?? 0), 0);
  /** Start the texts again from the rows still kept, a slice per turn. No load is running, and one that arrives waits. */
  const renewTexts = async (): Promise<void> => {
    texts = createKeptTexts();
    leftRows = 0;
    for (const entry of [...memo.values()]) {
      if (!entry.read) continue;
      entry.bytes = await shareRows(entry.read.rows);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  /** The same for a reader that parses inline: its pass has just read an archive on this turn. */
  const renewTextsNow = (): void => {
    texts = createKeptTexts();
    leftRows = 0;
    for (const entry of memo.values()) if (entry.read) entry.bytes = sharedBytes(entry.read.rows);
  };
  const keep = (path: string, entry: MemoEntry): void => {
    leftRows += memo.get(path)?.read?.rows.length ?? 0;
    memo.set(path, entry);
  };

  const loadOne = async (entry: LedgerCorpusEntry): Promise<void> => {
    let key = "";
    try {
      key = statKey(entry.path);
      if (io.durableDigest) {
        const digest = await readDigest(entry, key);
        if (digest) {
          digestBytes += digest.bytes;
          keep(entry.path, { key, read: digest.read, bytes: await shareRows(digest.read.rows) });
          return;
        }
        digestMisses++;
      }
      let rows: Array<Record<string, unknown>> = [];
      let torn = 0;
      const tornLines: string[] = [];
      if (io.readFile) {
        // Preserve the existing injected-buffer seam; real files use bounded streaming below.
        const raw = await readFile(entry.path);
        archiveBytes += raw.length;
        const buf = entry.form === "gzip" ? await gunzipAsync(raw) : raw;
        if (entry.form === "gzip") bookRotationRead(memoReadSite, raw.length, buf.length);
        for (let at = 0; at < buf.length; ) {
          const slice: Array<Record<string, unknown>> = [];
          const scanned = scanLedgerBuffer(buf, io.pattern, (row, line) => slice.push(io.projectLine?.(row, line) ?? row),
            at, LEDGER_ROTATION_LOAD_LINES_PER_TURN, (line) => tornLines.push(line), undefined, io.requireObjects);
          torn += scanned.bad;
          at = scanned.next;
          rows = reduce([...rows, ...slice]);
          await yieldTurn();
        }
      } else {
        const consume = async (input: AsyncIterable<Buffer | string>): Promise<void> => {
          let slice: Array<Record<string, unknown>> = [];
          let lines = 0;
          const flush = async (): Promise<void> => {
            rows = reduce([...rows, ...slice]);
            slice = [];
            lines = 0;
            await yieldTurn();
          };
          for await (const raw of ndjsonLines(input)) {
            // Match scanLedgerBuffer's LF framing, whitespace, non-object and pattern semantics.
            if (raw.length === 0) continue;
            lines++;
            const line = raw.trim();
            if (line && (!io.pattern || io.pattern.test(line))) {
              try {
                const parsed = parseObject(line);
                if (parsed !== undefined) slice.push(io.projectLine?.(parsed, line) ?? parsed);
                else if (io.requireObjects) { torn++; tornLines.push(line); }
              } catch {
                // deliberate: malformed JSON remains torn evidence, not a missing or valid row;
                // retain its exact text for the union caller's onTorn provenance check.
                torn++;
                tornLines.push(line);
              }
            }
            if (lines === LEDGER_ROTATION_LOAD_LINES_PER_TURN) await flush();
          }
          if (lines > 0) await flush();
        };
        const source = nodeCreateReadStream(entry.path);
        // pipeline propagates source/decompressor errors and closes both on failure; no partial
        // memo is installed. Keep the existing failed-marker/inline-retry behavior below.
        try {
          if (entry.form === "gzip") {
            let inflated = 0;
            await pipeline(source, createGunzip(), (input: AsyncIterable<Buffer>) => consume(countedBytes(input, (bytes) => { inflated += bytes; })));
            bookRotationRead(memoReadSite, source.bytesRead, inflated);
          }
          else await pipeline(source, consume);
        } finally {
          archiveBytes += source.bytesRead;
        }
      }
      const read = { rows, torn, tornLines };
      const kept: MemoEntry = { key, read };
      keep(entry.path, kept);
      kept.bytes = await shareRows(rows);
      if (kept.bytes === undefined) outcome("unsized");
      if (io.durableDigest) digestBytes += await writeDigest(entry, key, read) ?? 0;
    } catch {
      // deliberate: a failed load leaves a keyed marker, so the next pass parses this rotation inline and a
      // corrupt archive still lands in the union's `unread` exactly as it would without a memo.
      keep(entry.path, { key });
    }
  };

  const result: LedgerRotationMemo = {
    size: () => memo.size,
    digestBytes: () => digestBytes,
    kept: (path, key) => {
      const entry = memo.get(path);
      return entry?.key === key ? entry.read : undefined;
    },
    approxBytes: () => {
      let bytes = texts.bytes();
      for (const entry of memo.values()) bytes += entry.bytes ?? 0;
      return bytes;
    },
    reportRetention: (stateDir, instance, log) => {
      if (!io.holder) return;
      const context = memoRetentionContext;
      const identity = {
        thread: context?.thread ?? (isMainThread ? "main" : `worker-${threadId}`),
        ...(context?.lane ? { lane: context.lane } : {}),
        holder: io.holder,
        instance: instance ?? context?.instances.find((i) => i.ledgerDir === stateDir)?.name ?? (basename(stateDir) === "state" ? basename(dirname(stateDir)) : basename(stateDir)),
      };
      const emit = log ?? context?.log;
      if (!emit && !io.writeRetention) return;
      const counts = result.retention();
      const key = JSON.stringify([identity.thread, identity.lane, identity.holder, identity.instance]);
      const signature = JSON.stringify(counts);
      if (reported.get(key) === signature) return;
      // An empty first observation is the baseline, not a retention change worth a ledger write.
      // If a previously non-empty memo later drains to zero, its changed signature is still emitted.
      const emptyBaseline = reported.get(key) === undefined && counts.archives === 0 && counts.rows === 0 &&
        counts.tornRows === 0 && counts.failedArchives === 0;
      if (emptyBaseline) {
        reported.set(key, signature);
        return;
      }
      const extra = { ...identity, ...counts };
      if (emit) emit("read_model.memo_retention", extra);
      else io.writeRetention!(join(stateDir, LEDGER_FILENAME), { run_id: "memo-retention", task_id: "SERVE", step: "read_model.memo_retention", ...extra });
      reported.set(key, signature);
    },
    retention: () => {
      let rows = 0, tornRows = 0, failedArchives = 0;
      for (const entry of memo.values()) {
        if (!entry.read) { failedArchives++; continue; }
        rows += entry.read.rows.length;
        tornRows += entry.read.torn;
      }
      return { archives: memo.size, rows, tornRows, failedArchives,
        ...(io.durableDigest ? { digestHits, digestMisses, digestBytes: digestReadBytes, archiveBytes,
          digestOutcomes: { ...digestOutcomes }, digestErrors: { ...digestErrors } } : {}) };
    },
    forget: () => {
      if (!io.durableDigest || activeLoads > 0) return undefined;
      memo = new Map();
      texts = createKeptTexts();
      leftRows = 0;
      const spent = loadMs;
      loadMs = 0;
      return spent;
    },
    load: async (entries) => {
      const started = performance.now();
      activeLoads++;
      try {
        if (io.durableDigest) {
          for (const entry of entries) digestStateDirs.add(dirname(entry.path));
          for (const stateDir of digestStateDirs) await pruneDigests(stateDir);
        }
        if (renewing === undefined && loading.size === 0 && keptTextsAreStale(leftRows, keptRows())) {
          renewing = renewTexts().finally(() => { renewing = undefined; });
        }
        await renewing;
        for (const entry of entries) {
          const pending = loading.get(entry.path) ?? loadOne(entry).finally(() => loading.delete(entry.path));
          loading.set(entry.path, pending);
          await pending;
        }
      } finally {
        activeLoads--;
        loadMs += performance.now() - started;
      }
    },
    pass: (passOpts = {}) => {
      const touched = new Map<string, MemoEntry>();
      const missing: LedgerCorpusEntry[] = [];
      const rotationRecords: LedgerRotationHook = (entry, parse) => {
        let key: string;
        try {
          key = statKey(entry.path);
        } catch {
          // deliberate: an unstattable rotation is read uncached, so its own read failure still reaches `unread`.
          return parse();
        }
        const hit = memo.get(entry.path);
        if (hit?.key === key && hit.read) {
          touched.set(entry.path, hit);
          return hit.read;
        }
        if (hit?.key !== key && !passOpts.parseMissing) {
          missing.push(entry);
          return { rows: [], torn: 0, tornLines: [] };
        }
        const parsed = parse();
        const rows = reduce(parsed.rows);
        const fresh = { key, read: { rows, torn: parsed.torn, tornLines: parsed.tornLines }, bytes: sharedBytes(rows) };
        keep(entry.path, fresh);
        touched.set(entry.path, fresh);
        return fresh.read;
      };
      return {
        rotationRecords,
        missing: () => [...missing],
        complete: (retain) => {
          if (missing.length === 0) {
            if (retain !== undefined) {
              const listed = new Set(retain);
              for (const [path, entry] of memo) if (!touched.has(path) && listed.has(path)) touched.set(path, entry);
            }
            for (const [path, entry] of memo) if (touched.get(path) !== entry) leftRows += entry.read?.rows.length ?? 0;
            memo = touched;
            if (loading.size === 0 && renewing === undefined && (memo.size === 0 || (passOpts.parseMissing && keptTextsAreStale(leftRows, keptRows())))) renewTextsNow();
          }
          return missing.length === 0;
        },
      };
    },
  };
  enterLedgerMemoBook(memoName, "rotation-memo", result, measureRotationMemo, forgetLedgerMemo);
  return result;
}

type LedgerSighting = string | Record<string, unknown>;

/**
 * W1-T4820 — EXACT REPLAY DEDUPE THAT COSTS LESS THAN THE PARSE IT SAVES. A replayed row is a byte
 * copy, so it shares its original's `ts`; sightings are bucketed on that short key and compared as
 * whole lines only inside a bucket. A parsed row is serialised only when its bucket is non-empty.
 * MEASURED on a copy of the fleet host's seven-day window (1,087,846 archived lines, 725,963
 * distinct): no dedupe 2.3–3.0 s, a Set of whole lines 2.9–4.5 s, this 2.0–2.2 s.
 */
function firstKey(row: Record<string, unknown>): string | undefined {
  for (const key in row) return key;
  return undefined;
}

/** The rows of `added` that a whole read would keep after `kept`, its deduplicated rows before them. */
function newRowsAfter(kept: ReadonlyArray<Record<string, unknown>>, added: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (added.some((row) => LEDGER_LINE_FINGERPRINT in row)) {
    const fingerprintOf = (row: Record<string, unknown>): unknown => row[LEDGER_LINE_FINGERPRINT];
    const asked = new Set(added.map(fingerprintOf));
    const held = new Set(kept.map(fingerprintOf).filter((fingerprint) => asked.has(fingerprint)));
    return added.filter((row) => !held.has(fingerprintOf(row)) && held.add(fingerprintOf(row)));
  }
  // A replay has its original's `ts`, so no other kept row is written out to be compared.
  const tsOf = ({ ts }: Record<string, unknown>): string | undefined => typeof ts === "string" ? ts : undefined;
  const times = new Set(added.map(tsOf));
  const seen = createLedgerLineSeen();
  for (const row of kept) if (times.has(tsOf(row))) seen.add(row);
  return added.filter((row) => seen.add(row));
}

function createLedgerLineSeen(): { has: (line: string) => boolean; add: (sighting: LedgerSighting) => boolean } {
  const byTs = new Map<string, LedgerSighting[]>();
  const untimed = new Set<string>();
  const text = (bucket: LedgerSighting[], i: number): string => {
    const entry = bucket[i];
    if (typeof entry === "string") return entry;
    const line = JSON.stringify(entry);
    bucket[i] = line;
    return line;
  };
  const tsOf = (sighting: LedgerSighting): string | undefined => {
    // A parsed row keys like the line it serialises to: on `ts` only when `ts` is its first field.
    if (typeof sighting !== "string") return firstKey(sighting) === "ts" && typeof sighting.ts === "string" ? sighting.ts : undefined;
    if (!sighting.startsWith('{"ts":"')) return undefined;
    const end = sighting.indexOf('"', 7);
    return end > 7 ? sighting.slice(7, end) : undefined;
  };
  const find = (sighting: LedgerSighting): { bucket?: LedgerSighting[]; hit: boolean; line?: string; ts?: string } => {
    const ts = tsOf(sighting);
    if (ts === undefined) {
      const line = typeof sighting === "string" ? sighting : JSON.stringify(sighting);
      return { hit: untimed.has(line), line };
    }
    const bucket = byTs.get(ts);
    if (bucket === undefined) return { hit: false, ts };
    const line = typeof sighting === "string" ? sighting : JSON.stringify(sighting);
    for (let i = 0; i < bucket.length; i++) if (text(bucket, i) === line) return { bucket, hit: true, line, ts };
    return { bucket, hit: false, line, ts };
  };
  return {
    has: (line) => find(line).hit,
    add: (sighting) => {
      const found = find(sighting);
      if (found.hit) return false;
      if (found.ts === undefined) untimed.add(found.line as string);
      else if (found.bucket) found.bucket.push(sighting);
      else byTs.set(found.ts, [sighting]);
      return true;
    },
  };
}

export interface LedgerUnionRecordRead extends Omit<LedgerUnionRawRead, "rawLines"> {
  rows: Array<Record<string, unknown>>;
  torn: number;
  /** W1-T13185: the raw text of each line counted in `torn`, where the reader kept it ({@link createIncrementalLedgerUnion}).
   *  Not enumerable, so the result still compares equal to a whole read's. Absent: the lines are unknown. */
  readonly tornLines?: readonly string[];
}

/** The live file's rows this process already keeps parsed, or undefined where it keeps none or a line of them is damaged. */
type KeptLiveRows = (livePath: string) => ReadonlyArray<Record<string, unknown>> | undefined;
let keptLiveRows: KeptLiveRows | undefined;
/** Called by the module that keeps the rows, which imports this one. */
export function offerKeptLiveRows(kept: KeptLiveRows): void {
  keptLiveRows = kept;
}

/** W1-T18932: where the record reads below are booked. The host supervisor bundles this file and books nothing. */
let bookedRecordRead = <T extends object>(rows: T, _size: { entries: number; bytes: number }): T => rows;
export function bookRecordReadsWith(book: typeof bookedRecordRead): void {
  bookedRecordRead = book;
}

export function readLedgerUnionRecordsSync(
  stateDir: string,
  opts: LedgerUnionRecordReadOptions = {},
  fsDeps: LedgerGrepFsDeps = realLedgerFs,
): LedgerUnionRecordRead {
  const unread: string[] = [];
  const liveIno = inodeOf(ledgerLivePath(stateDir), fsDeps);
  const corpus = opts.corpusSnapshot ?? listedLedgerFiles(stateDir, fsDeps, (path) => { if (opts.refuseIncomplete) unread.push(path); });
  const { rotations, unclassified, auxiliary } = corpus;
  const coldExcluded = noteLedgerColdReach(stateDir, corpus.cold, sinceMs(opts));
  const archiveFiles = rotations.map((e) => e.path);
  const livePath = ledgerLivePath(stateDir);
  const liveFileRead = opts.readLiveRecords !== undefined ? true : fsDeps.existsSync(livePath);
  const minimumTs = sinceMs(opts);
  const readSite = rotationReadSite();
  const seen = createLedgerLineSeen();
  const rows: Array<Record<string, unknown>> = [];
  const stepsSeen = new Set<string>();
  let torn = 0;
  let filesRead = 0;
  let scannedBytes = 0;
  const archives = orderedArchiveQueue(stateDir, rotations, opts, fsDeps,
    (added) => opts.corpusSnapshot === undefined && (opts.selectRotation === undefined || added.every(opts.selectRotation)));

  // A buffer row arrives with its raw line; a live or memoized row arrives parsed, and is serialised only
  // if another row shares its `ts`.
  const addRecord = (row: Record<string, unknown>, raw?: string): void => {
    if (!recordMatchesFilters(row, opts, minimumTs)) return;
    if (opts.where !== undefined && !opts.where(row)) return;
    if (opts.dedupe !== false && !seen.add(raw ?? row)) return;
    opts.onRecord?.(row);
    rows.push(row);
    scannedBytes += raw?.length ?? 0;
    if (typeof row.step === "string") stepsSeen.add(row.step);
  };

  // W1-T3335: scanned, not split (see rawLineCollector): one file's buffer at a time, never a line array.
  // W1-T4820: a replayed archive line is skipped BEFORE its parse, so dedupe makes the union cheaper, not dearer.
  const skipSeen = opts.dedupe === false ? undefined : (line: string): boolean => seen.has(line);
  // W1-T9981: `keep` was typed but never applied here. It filters the lines this reader scans; a memo's rows,
  // already parsed and shared, pass unfiltered.
  const keep = opts.keep;
  const skipUnkept = keep === undefined ? skipSeen : (line: string): boolean => !keep(line) || (skipSeen?.(line) ?? false);
  const scanBuffer = (buf: Buffer, onRow: (row: Record<string, unknown>, line: string) => void, onBad = opts.onTorn, skip = skipUnkept): number =>
    scanLedgerBuffer(buf, opts.pattern, onRow, 0, Number.POSITIVE_INFINITY, onBad, skip).bad;
  const addBuffer = (buf: Buffer): void => { torn += scanBuffer(buf, addRecord); };

  const readLive = (): boolean => {
    if (opts.readLiveRecords !== undefined) {
      filesRead += 1;
      for (const row of opts.readLiveRecords(livePath)) addRecord(row);
      return opts.satisfied?.(stepsSeen) ?? false;
    }
    if (!liveFileRead) return false;
    try {
      filesRead += 1;
      if (opts.liveRecords) {
        const read = opts.liveRecords(livePath);
        torn += read.torn;
        for (const line of read.tornLines) opts.onTorn?.(line);
        for (const row of read.rows) addRecord(row);
      } else {
        // The daemon keeps every live row parsed for its sweeps, and parsing the file again for each read held its loop.
        const kept = opts.sharedRows !== true || opts.step === undefined || opts.pattern !== undefined || opts.keep !== undefined ||
          fsDeps !== realLedgerFs ? undefined : keptLiveRows?.(livePath);
        if (kept === undefined) addBuffer(fsDeps.readFileSync(livePath));
        else for (const row of kept) if (row !== null) addRecord(row);
      }
      return opts.satisfied?.(stepsSeen) ?? false;
    } catch {
      // Best-effort readers retain rotations; strict readers must not call a failed live read
      // a complete corpus. The final `ok` decision below uses this same unread list.
      if (opts.refuseIncomplete) unread.push(livePath);
      return false;
    }
  };

  const parseEntry = (entry: LedgerCorpusEntry): LedgerRotationRecords => {
    const buf = fsDeps.readFileSync(entry.path);
    const rows: Array<Record<string, unknown>> = [];
    const tornLines: string[] = [];
    const bad = scanBuffer(entry.form === "gzip" ? inflateBooked(fsDeps.gunzipSync, buf, readSite) : buf,
      (row, line) => rows.push(opts.projectRotationLine?.(row, line) ?? row), (line) => tornLines.push(line), skipSeen);
    return { rows, torn: bad, tornLines };
  };

  const readEntry = (entry: LedgerCorpusEntry): boolean => {
    if (rotationBeforeWindow(entry, minimumTs)) return false;
    if (opts.selectRotation !== undefined && !opts.selectRotation(entry)) return false;
    try {
      if (opts.rotationRecords) {
        const read = opts.rotationRecords(entry, () => parseEntry(entry));
        filesRead += 1;
        torn += read.torn;
        for (const line of read.tornLines) opts.onTorn?.(line);
        for (const row of read.rows) addRecord(row);
        return opts.satisfied?.(stepsSeen) ?? false;
      }
      const buf = fsDeps.readFileSync(entry.path);
      filesRead += 1;
      addBuffer(entry.form === "gzip" ? inflateBooked(fsDeps.gunzipSync, buf, readSite) : buf);
      return opts.satisfied?.(stepsSeen) ?? false;
    } catch {
      // deliberate: archive read failures are surfaced in unread for callers that refuse partial coverage.
      if (!archives.movedAway(entry.path)) unread.push(entry.path);
      return false;
    }
  };

  if (opts.requireArchives && archiveFiles.length === 0) {
    return { stateDir, archiveFiles, archiveCount: 0, liveFileRead, unread, unclassified, auxiliary, ok: false, rows: [], torn, filesRead, ...(coldExcluded === undefined ? {} : { coldExcluded }) };
  }

  let stopped = opts.liveFirst ? readLive() : false;
  const drainArchives = (): void => {
    for (let entry = stopped ? undefined : archives.next(); entry !== undefined; entry = stopped ? undefined : archives.next()) stopped = readEntry(entry);
  };
  drainArchives();
  if (!opts.liveFirst && !stopped) {
    if (inodeOf(livePath, fsDeps) !== liveIno) archives.movedAway(livePath);
    drainArchives();
    if (!stopped) readLive();
  }

  const ok = !(opts.refuseIncomplete && unread.length > 0);
  return {
    stateDir,
    archiveFiles,
    archiveCount: archiveFiles.length,
    liveFileRead,
    unread,
    unclassified,
    auxiliary,
    ok,
    // W1-T18932: a row a memo answered is the memo's own, so only the text scanned here counts.
    rows: ok ? bookedRecordRead(rows, { entries: rows.length, bytes: scannedBytes }) : [],
    torn,
    filesRead,
    ...(coldExcluded === undefined ? {} : { coldExcluded }),
  };
}

/**
 * W1-T4567 — {@link readLedgerUnionRecordsSync} over EVERY rotation, answered from a
 * {@link createLedgerRotationMemo}: a repeated request parses only the live file, because a rotation is
 * written once. The first request, and any request after a new rotation lands, loads what the memo is
 * missing off the event loop (`load`) and reads again. `status.ts`'s `readLedgerUnionMemoized` is the
 * same loop for the capped board window; this one keeps the full corpus a durable history needs.
 */
export async function readLedgerUnionRecordsMemoized(
  stateDir: string,
  memo: LedgerRotationMemo,
  opts: LedgerUnionRecordReadOptions = {},
  fsDeps: LedgerGrepFsDeps = realLedgerFs,
): Promise<LedgerUnionRecordRead> {
  // An early stop never reaches the older rotations, so it must not prune them: on 2026-10-14 the credit
  // scan stopped on the live file at 11:37:33Z and emptied its memo, so the next pass reloaded all 393
  // rotations, inside the 12:04-12:34Z core loop freeze.
  let stoppedEarly = false;
  const satisfied = opts.satisfied && ((stepsSeen: ReadonlySet<string>) => (stoppedEarly = opts.satisfied!(stepsSeen)));
  const readLedgerUnionMemoPass = (pass: LedgerRotationMemoPass): LedgerUnionRecordRead => {
    stoppedEarly = false;
    return readLedgerUnionRecordsSync(stateDir, { ...opts, satisfied, rotationRecords: pass.rotationRecords, sharedRows: true }, fsDeps);
  };
  let pass = memo.pass();
  let read = readLedgerUnionMemoPass(pass);
  while (!pass.complete(stoppedEarly ? read.archiveFiles : undefined)) {
    await memo.load(pass.missing());
    pass = memo.pass();
    read = readLedgerUnionMemoPass(pass);
  }
  memo.reportRetention(stateDir);
  return read;
}

/** What one {@link ledgerRotationDigests} hook did, so a caller can prove a repeat read decompressed nothing. */
export interface LedgerRotationDigestCounts {
  /** Rotations answered from a digest written by an earlier read. */
  hits: number;
  /** Rotations read, decompressed and parsed here (and digested for the next read). */
  parsed: number;
  /** Digests that could not be written; the rows were still returned. */
  writeFailed: number;
  /** Digests of rotations that no longer exist, removed. */
  pruned: number;
}

/** A SYNCHRONOUS, DURABLE {@link LedgerRotationHook}: a garden pass is a fresh child (W1-T5114), so each archive's `reduce`d
 *  rows are kept at cache/rotation-digests/<holder>/<rotation>.json, keyed by name, size and mtime (OBSERVED 2026-10-09:
 *  423 archives re-parsed per ci-friction pass). `reduce` must keep every row the read's `step`/`since` keep; bump
 *  `reducerVersion` when it changes. A damaged, foreign or stale digest is re-parsed. */
export function ledgerRotationDigests(
  stateDir: string,
  reduce: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  opts: { holder: string; reducerVersion: string; rawPattern?: RegExp; projectLine?: LedgerLineProjection;
    statKey?: (path: string) => string; verifyRotationContents?: boolean },
  fsDeps: LedgerGrepFsDeps = realLedgerFs,
): { rotationRecords: LedgerRotationHook; counts: () => LedgerRotationDigestCounts } {
  if (!opts.holder || !opts.reducerVersion) throw new Error("rotation digests require a holder and reducer version");
  const counts: LedgerRotationDigestCounts = { hits: 0, parsed: 0, writeFailed: 0, pruned: 0 };
  const readSite = `digest:${opts.holder}`;
  const directory = join(stateDir, "cache", "rotation-digests", encodeURIComponent(opts.holder).replaceAll(".", "%2E"));
  const pathOf = (entry: LedgerCorpusEntry): string => join(directory, `${basename(entry.path)}.json`);
  try {
    const live = new Set(ledgerRotationEntries(fsDeps.readdirSync(stateDir), stateDir).map((entry) => `${basename(entry.path)}.json`));
    for (const name of fsDeps.readdirSync(directory)) {
      if (!name.endsWith(".json") || live.has(name)) continue;
      nodeUnlinkSync(join(directory, name));
      counts.pruned += 1;
    }
  } catch {
    // deliberate: no digest directory yet (or an unlistable one) leaves nothing to prune; reads still work.
  }
  /** False when it could not be stored; a plain file already there stays as it was. */
  const store = (entry: LedgerCorpusEntry, text: Buffer): boolean => {
    const path = pathOf(entry);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      nodeMkdirSync(directory, { recursive: true, mode: 0o700 });
      nodeWriteFileSync(temp, text.length >= PACKED_DIGEST_MIN_BYTES ? zstdCompressSync(text, PACK_OPTIONS) : text, { flag: "wx", mode: 0o600 });
      nodeRenameSync(temp, path);
      return true;
    } catch {
      // deliberate: an unwritable digest costs the next read a parse, never this read its rows.
      try { nodeUnlinkSync(temp); } catch { /* deliberate: no temp file was left */ }
      return false;
    }
  };
  const cached = (entry: LedgerCorpusEntry, key: string): LedgerRotationRecords | undefined => {
    let stored: Buffer;
    let digest: Record<string, unknown>;
    try {
      stored = fsDeps.readFileSync(pathOf(entry));
      digest = JSON.parse((isPackedDigest(stored) ? zstdDecompressSync(stored) : stored).toString("utf8")) as Record<string, unknown>;
    } catch {
      // deliberate: an absent or unparseable digest is a miss, and the rotation itself is read.
      return undefined;
    }
    const read = digest?.read as LedgerRotationRecords | undefined;
    const valid = digest?.schema === 1 && digest.holder === opts.holder && digest.reducerVersion === opts.reducerVersion &&
      digest.archive === basename(entry.path) && digest.key === key && read !== undefined && Array.isArray(read.rows) &&
      (!opts.verifyRotationContents || typeof read.archiveFingerprint === "string") &&
      read.rows.every((row) => row !== null && typeof row === "object" && !Array.isArray(row)) &&
      Number.isSafeInteger(read.torn) && Array.isArray(read.tornLines) && read.tornLines.length === read.torn &&
      read.tornLines.every((line) => typeof line === "string");
    if (valid && isUnpackedLargeDigest(stored)) store(entry, stored);
    return valid ? read : undefined;
  };
  const rotationRecords: LedgerRotationHook = (entry) => {
    const key = opts.statKey?.(entry.path) ?? rotationStatKey(nodeStatSync(entry.path));
    const hit = cached(entry, key);
    if (hit) {
      counts.hits += 1;
      return hit;
    }
    const buf = fsDeps.readFileSync(entry.path);
    const rows: Array<Record<string, unknown>> = [];
    const tornLines: string[] = [];
    const torn = scanLedgerBuffer(entry.form === "gzip" ? inflateBooked(fsDeps.gunzipSync, buf, readSite) : buf, opts.rawPattern,
      (row, line) => rows.push(opts.projectLine?.(row, line) ?? row), 0, Number.POSITIVE_INFINITY, (line) => tornLines.push(line)).bad;
    const read: LedgerRotationRecords = { rows: reduce(rows), torn, tornLines };
    if (opts.verifyRotationContents) read.archiveFingerprint = hash("sha256", buf);
    counts.parsed += 1;
    if (!store(entry, Buffer.from(JSON.stringify({ schema: 1, holder: opts.holder, reducerVersion: opts.reducerVersion,
      archive: basename(entry.path), key, read })))) counts.writeFailed += 1;
    return read;
  };
  return { rotationRecords, counts: () => ({ ...counts }) };
}

/** W1-T15628: {@link openLedgerUnion}'s `rotationLines`; `get` and `put` never throw. */
export interface LedgerRotationLineStore {
  readonly steps: readonly string[];
  get(entry: LedgerCorpusEntry): Promise<string[] | undefined>;
  put(entry: LedgerCorpusEntry, lines: string[]): Promise<void>;
  /** Removes what is stored of archives that no longer exist. The first `get` does so too. */
  prune(): Promise<void>;
  counts(): LedgerRotationDigestCounts;
}

/** W1-T15628 — {@link ledgerRotationDigests} for the async stream: each rotation's `steps` lines, keyed by size:mtime,
 *  so a garden child streams only rotations it has not seen. Bump `version` when the stored form changes. W1-T19333: a
 *  long one is stored packed, and `sum` turns damaged lines into a miss; a file from before has no sum and still answers. */
export function ledgerLineDigests(
  stateDir: string,
  opts: { holder: string; version: string; steps: readonly string[] },
): LedgerRotationLineStore {
  if (!opts.holder || !opts.version || opts.steps.length === 0) {
    throw new Error("line digests require a holder, a version and at least one step");
  }
  const steps = [...new Set(opts.steps)].sort();
  const counts: LedgerRotationDigestCounts = { hits: 0, parsed: 0, writeFailed: 0, pruned: 0 };
  const directory = join(stateDir, "cache", "rotation-digests", encodeURIComponent(opts.holder).replaceAll(".", "%2E"));
  const pathOf = (entry: LedgerCorpusEntry): string => join(directory, `${basename(entry.path)}.lines.json`);
  const lineSum = (lines: readonly string[]): string => hash("sha256", lines.join("\n"));
  const keys = new Map<string, string>();
  let pruning: Promise<void> | undefined;
  const prune = async (): Promise<void> => {
    try {
      const live = new Set(ledgerRotationEntries(await nodeReaddir(stateDir), stateDir).map((entry) => `${basename(entry.path)}.lines.json`));
      for (const name of await nodeReaddir(directory)) {
        if (!name.endsWith(".lines.json") || live.has(name)) continue;
        await nodeUnlink(join(directory, name));
        counts.pruned += 1;
      }
    } catch {
      // deliberate: no store directory yet (or an unlistable one) leaves nothing to prune; reads still work.
    }
  };
  return {
    steps,
    prune,
    async get(entry) {
      pruning ??= prune();
      await pruning;
      let key: string;
      try {
        key = rotationStatKey(await nodeStat(entry.path));
      } catch {
        // deliberate: an unstattable rotation is a miss; the union's own read then reports it unread.
        return undefined;
      }
      keys.set(entry.path, key);
      let digest: Record<string, unknown>;
      try {
        const stored = await nodeReadFile(pathOf(entry));
        digest = JSON.parse((isPackedDigest(stored) ? await unpackAsync(stored) : stored).toString("utf8")) as Record<string, unknown>;
      } catch {
        // deliberate: an absent or unparseable store file is a miss, and the rotation itself is streamed.
        return undefined;
      }
      const lines = digest?.lines;
      const valid = digest?.schema === 1 && digest.holder === opts.holder && digest.version === opts.version &&
        digest.archive === basename(entry.path) && digest.key === key &&
        Array.isArray(digest.steps) && digest.steps.join("\n") === steps.join("\n") &&
        Array.isArray(lines) && lines.every((line) => typeof line === "string") &&
        (digest.sum === undefined || digest.sum === lineSum(lines as string[]));
      if (!valid) return undefined;
      counts.hits += 1;
      return lines as string[];
    },
    async put(entry, lines) {
      counts.parsed += 1;
      const key = keys.get(entry.path);
      keys.delete(entry.path);
      if (key === undefined) {
        counts.writeFailed += 1;
        return;
      }
      const path = pathOf(entry);
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await nodeMkdir(directory, { recursive: true, mode: 0o700 });
        const text = Buffer.from(JSON.stringify({ schema: 1, holder: opts.holder, version: opts.version,
          archive: basename(entry.path), key, steps, sum: lineSum(lines), lines }));
        await nodeWriteFile(temp, text.length >= PACKED_DIGEST_MIN_BYTES ? await packAsync(text, PACK_OPTIONS) : text, { flag: "wx", mode: 0o600 });
        await nodeRename(temp, path);
      } catch {
        // deliberate: an unwritable store costs the next read a stream, never this read its rows.
        counts.writeFailed += 1;
        try { await nodeUnlink(temp); } catch { /* deliberate: no temp file was left */ }
      }
    },
    counts: () => ({ ...counts }),
  };
}

/** W1-T9710: what one {@link createIncrementalLedgerUnion} call did on the loop. `parsedLines` counts lines handed
 *  to JSON.parse (live candidates, and every row of a rotation parsed inline); `seededRotations` counts rotations
 *  answered from a {@link IncrementalLedgerUnionHandle.seed} instead of their digest. */
export interface IncrementalUnionPass { readBytes: number; parsedLines: number; seededRotations: number }

export interface IncrementalLedgerUnionHandle {
  size(): MemoSize;
  /** Hand the union a rotation another reader just loaded under the same size:mtime `key`; the next call keeps it
   *  rather than reading its digest. Seeds the next call does not consume are dropped. */
  seed(path: string, key: string, read: LedgerRotationRecords): void;
  /** With `verifyRotationContents`: another reader hashed the rotation's bytes to `fingerprint` while its strict stat key
   *  was `key`. The next call then does not read them again, unless the key or the kept rows' fingerprint differs. */
  hashed(path: string, key: string, fingerprint: string): void;
  /** Whether a call already checked the rotation's bytes under this strict stat key, or {@link hashed} did for the next. */
  vouchesFor(path: string, key: string): boolean;
  lastPass(): IncrementalUnionPass;
  /** Drops every kept rotation, live tail and answer; the next call reads the digests again: each rotation it keeps by
   *  key has one. Returns the milliseconds its reads, and its owner's loads for it, took since it was last dropped. */
  forget(): number;
}

/** Bytes before the live file's read watermark that must still match before only its tail is read. */
const LIVE_ANCHOR_BYTES = 64;

interface IncrementalReadPart {
  /** For a packed rotation, only its rows without a key; `packed` holds every row. */
  read: LedgerRotationRecords;
  size: MemoSize;
  packed?: PackedRotationRows;
}

/** W1-T19044: one rotation's rows as compressed JSON, with the keys a caller can ask for them by. */
interface PackedRotationRows { bytes: Uint8Array; keys: ReadonlySet<string>; rows: number }

const PACKED_ROWS_OPTIONS = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } };

type RowKeys = (row: Record<string, unknown>) => readonly string[];

function packedPart(read: LedgerRotationRecords, packBy: RowKeys | undefined): Omit<IncrementalReadPart, "size"> {
  if (packBy === undefined) return { read };
  const keys = new Set<string>();
  const open = read.rows.filter((row) => {
    const own = packBy(row);
    for (const key of own) keys.add(key);
    return own.length === 0;
  });
  if (keys.size === 0) return { read };
  // A short zlib result is a view of a larger buffer, so the copy holds only the packed bytes.
  const bytes = new Uint8Array(zstdCompressSync(JSON.stringify(read.rows), PACKED_ROWS_OPTIONS));
  return { read: { ...read, rows: open }, packed: { bytes, keys, rows: read.rows.length } };
}

function everyRow({ read, packed }: Omit<IncrementalReadPart, "size">): LedgerRotationRecords["rows"] {
  return packed === undefined ? read.rows : JSON.parse(zstdDecompressSync(packed.bytes).toString("utf8")) as LedgerRotationRecords["rows"];
}

/** A packed piece of the live file takes new rows until it holds this many, so each new row packs only a short piece again. */
const LIVE_PIECE_ROWS = 256;

type IncrementalUnionReadOptions = LedgerUnionRecordReadOptions & {
  /** With `packBy`: give only the rows that have one of these keys, and those that have none. Left out, every row. */
  onlyKeys?: ReadonlySet<string>;
  onKeptRotations?: (rotations: ReadonlyMap<string, { key: string; read: LedgerRotationRecords }>) => void;
};

interface IncrementalLiveState extends IncrementalReadPart {
  ino: number;
  strictKey?: string;
  /** End of the last complete line read; a line still being written is re-read on the next call. */
  committed: number;
  anchor: Buffer;
  /** With `packBy`, the rows in order, packed; `read` then has only the torn lines. */
  pieces: IncrementalReadPart[];
}
const openLiveRows = (live: IncrementalLiveState | undefined): number =>
  live === undefined ? 0 : live.pieces.reduce((sum, piece) => sum + piece.read.rows.length, live.read.rows.length);

interface RotationPlace { path: string; key: string | undefined; rowsBefore: number }

interface IncrementalUnionState {
  rotations: Map<string, IncrementalReadPart & { key: string }>;
  live?: IncrementalLiveState;
  /** Normally aliases the parts; only an uncommitted fragment or an unstattable part adds rows. */
  last?: { signature: string; result: LedgerUnionRecordRead; extraSizes: MemoSize[];
    archives: string;
    liveCommitted: boolean;
    /** Each rotation in the order read, then the live file: how many of `result.rows` came before its own. Absent with `packBy`. */
    places?: readonly RotationPlace[] };
  /** W1-T18941: the texts of every row above, and how many rows left since they were started. */
  texts: KeptTexts;
  leftRows: number;
  /** With `keepOnlyAsked`: the keys whose rows the parts above hold. They hold no other row that has a key. */
  ownKeys?: ReadonlySet<string>;
  /** Rotation path to the strict stat key at which this reader last hashed its bytes and found them unchanged. */
  verified?: Map<string, string>;
}

/** Share and size only newly parsed/projected rows (W1-T18941), so an ignored append adds zero. */
function incrementalReadSize(read: LedgerRotationRecords, texts: KeptTexts, packed?: PackedRotationRows): MemoSize {
  let packedBytes = packed?.bytes.length ?? 0;
  for (const key of packed?.keys ?? []) packedBytes += PACKED_KEY_BYTES + STRING_HEADER_BYTES + aligned(key.length);
  return { entries: packed?.rows ?? read.rows.length, approx_bytes: packedBytes + texts.share(read.rows) +
    read.tornLines.reduce((sum, line) => sum + STRING_HEADER_BYTES + aligned(line.length), 0) };
}
/** What a Set takes for one string beside the string itself. */
const PACKED_KEY_BYTES = 24;

/** What a whole read would answer after `prior` when the live file only gained `added`: the live file is read last, so its new
 *  rows go at the end. A long history is then not filtered and compared again for each row the ledger gains. */
function answerGrownBy(prior: LedgerUnionRecordRead, added: LedgerRotationRecords, wanted: (row: Record<string, unknown>) => boolean): LedgerUnionRecordRead {
  const rows = [...prior.rows, ...newRowsAfter(prior.rows, added.rows.filter(wanted))];
  const result = { ...prior, rows: bookedRecordRead(rows, { entries: rows.length, bytes: 0 }), torn: prior.torn + added.torn };
  Object.defineProperty(result, "tornLines", { value: [...(prior.tornLines ?? []), ...added.tornLines], enumerable: false });
  Object.freeze(result.rows);
  return result;
}

/** What a whole read answers when its oldest `reads` stand as the last answer read them: `later` holds what every other file gave,
 *  and `settled` the last answer's rows from those. A rotation adds one archive to hundreds, and the rows of all the others were
 *  compared with each other again each time. `later`'s own `places` then count from the start of the rows put together. */
function answerAfterSettled(settled: ReadonlyArray<Record<string, unknown>>, reads: readonly LedgerRotationRecords[], later: LedgerUnionRecordRead,
  places: readonly RotationPlace[]): LedgerUnionRecordRead {
  const added = newRowsAfter(settled, later.rows);
  const isAdded = new Set(added);
  const before = [settled.length]; // how many rows stand before each of `later`'s, and after its last
  for (const row of later.rows) before.push(before.at(-1)! + (isAdded.has(row) ? 1 : 0));
  for (const place of places) place.rowsBefore = before[place.rowsBefore]!;
  const rows = [...settled, ...added];
  const result = { ...later, rows: bookedRecordRead(rows, { entries: rows.length, bytes: 0 }), torn: reads.reduce((sum, read) => sum + read.torn, later.torn) };
  Object.defineProperty(result, "tornLines", { value: [...reads.flatMap((read) => read.tornLines), ...(later.tornLines ?? [])], enumerable: false });
  return result;
}

/** Shared by incremental reads, rotation preloads, and their snapshots. */
export function incrementalLedgerDigestVersion(version: string, steps: readonly string[], rawPattern?: RegExp): string {
  const pattern = rawPattern === undefined ? "" : `:${rawPattern.source}/${rawPattern.flags}`;
  return `${version}${pattern}:${steps.join(",")}`;
}

/**
 * {@link readLedgerUnionRecordsSync} for a LONG-LIVED reader that asks the same step-filtered question again and
 * again, with the same answer. OBSERVED 2026-10-10 on the fleet host: the daemon's dispatch selection read the
 * whole corpus (446 rotations, 3.97 M lines, 1.78 GB decompressed) and parsed every line, on every tick and
 * every lane refill, to keep 61,803 rows. Here:
 *  - an unchanged ledger (every rotation's size and mtime, the live file's inode, size and mtime) returns the
 *    previous result and reads nothing;
 *  - a rotation is parsed at most once, reduced to the wanted steps, and kept in memory and as a durable
 *    {@link ledgerRotationDigests} digest, so a restarted process reads digests rather than archives;
 *  - the live file is read from where the last call stopped, while its inode holds and the bytes just before
 *    that point are unchanged. A strict read rescans whenever the live file's stat key changes,
 *    since growth can accompany an edit before the anchor.
 * The union itself (order, replay dedupe, `ok` and `unread`) is still {@link readLedgerUnionRecordsSync}'s.
 * Only `step`, `refuseIncomplete` and `requireArchives` are cached; any other option reads uncached. The
 * returned `rows` array is frozen and shared between calls: a caller must not mutate it or its rows.
 * `project` declares the fields this consumer reads; change `reducerVersion` whenever it changes.
 */
export function createIncrementalLedgerUnion(
  opts: { holder: string; reducerVersion: string; rawPattern?: RegExp;
    project?: (row: Record<string, unknown>) => Record<string, unknown>; strictFileIdentity?: boolean;
    verifyRotationContents?: boolean;
    /** W1-T19044: the keys a caller can ask for a row by (`onlyKeys`). Each rotation's rows are then kept compressed, and
     *  a read opens only the rotations that hold an asked key. Rows without a key stay open and go to every caller. */
    packBy?: RowKeys;
    /** With `packBy`: whether this process asks about one or two subjects and then ends. Packing a rotation costs more than the
     *  rows of those subjects take, so only the rows that a caller asked for are kept, open. A key not asked for before reads the
     *  rotations again. */
    keepOnlyAsked?: () => boolean;
    /** Runs as the union forgets, so that an owner that tracks what the union holds starts over with it. Returns the
     *  milliseconds the owner spent loading for the union since the last time. */
    onForget?: () => number },
  baseFs: LedgerGrepFsDeps = realLedgerFs,
): ((stateDir: string, readOpts?: IncrementalUnionReadOptions) => LedgerUnionRecordRead) & IncrementalLedgerUnionHandle {
  // W1-T9710: every byte a pass reads, digests and inline rotations included, is counted for `lastPass`.
  let pass: IncrementalUnionPass = { readBytes: 0, parsedLines: 0, seededRotations: 0 };
  const counted = (buf: Buffer): Buffer => ((pass.readBytes += buf.length), buf);
  const baseRange = baseFs.readRangeSync ?? realLedgerFs.readRangeSync;
  const fsDeps: LedgerGrepFsDeps = { ...baseFs, readFileSync: (path) => counted(baseFs.readFileSync(path)),
    readRangeSync: (path, start, end) => counted(baseRange(path, start, end)) };
  const statSync = fsDeps.statSync ?? realLedgerFs.statSync;
  const statKey = (path: string): string => rotationStatKey(statSync(path), opts.strictFileIdentity);
  const readRange = fsDeps.readRangeSync as NonNullable<LedgerGrepFsDeps["readRangeSync"]>;
  const seeds = new Map<string, { key: string; read: LedgerRotationRecords }>();
  const hashes = new Map<string, { key: string; fingerprint: string }>();
  const states = createSizedMemo<string, IncrementalUnionState>((key, state) => {
    let entries = 0;
    let approx_bytes = Buffer.byteLength(key) + state.texts.bytes();
    for (const [path, part] of state.rotations) {
      entries += part.size.entries;
      approx_bytes += part.size.approx_bytes + Buffer.byteLength(path) + Buffer.byteLength(part.key);
    }
    if (state.live) {
      approx_bytes += state.live.anchor.length;
      for (const { size } of [state.live, ...state.live.pieces]) { entries += size.entries; approx_bytes += size.approx_bytes; }
    }
    if (state.last) {
      approx_bytes += Buffer.byteLength(state.last.signature);
      for (const size of state.last.extraSizes) { entries += size.entries; approx_bytes += size.approx_bytes; }
    }
    return { entries, approx_bytes };
  });
  const project = opts.project ?? ((row: Record<string, unknown>) => row);
  const projectLine = opts.rawPattern === undefined ? undefined : ledgerRawLineProjection(project);
  let loadMs = 0;
  const reader = (stateDir: string, readOpts: IncrementalUnionReadOptions = {}): LedgerUnionRecordRead => {
    pass = { readBytes: 0, parsedLines: 0, seededRotations: 0 };
    const started = performance.now();
    try {
      return readOnce(stateDir, readOpts);
    } finally {
      seeds.clear();
      hashes.clear();
      loadMs += performance.now() - started;
    }
  };
  const readOnce = (stateDir: string, readOpts: IncrementalUnionReadOptions): LedgerUnionRecordRead => {
    const { step, refuseIncomplete, requireArchives, onKeptRotations, rotationWindowMs, minRotations, onlyKeys, ...rest } = readOpts;
    if (step === undefined || Object.values(rest).some((value) => value !== undefined)) {
      return readLedgerUnionRecordsSync(stateDir, readOpts, fsDeps);
    }
    const steps = typeof step === "string" ? [step] : [...step];
    // W1-T9710: the live file parses only a line naming an asked step (JSON-quoted, anywhere in the line), and
    // `stepMatches` still decides. A line not framed as `{...}` is parsed too, so `torn` matches a whole read.
    const candidate = new RegExp([...steps.map((name) => JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "^[^{]", "[^}]$"].join("|"));
    const stateKey = JSON.stringify([stateDir, steps, refuseIncomplete === true, requireArchives === true, rotationWindowMs ?? null, minRotations ?? null]);
    // The keys whose rows alone are kept, unpacked: every key asked for so far. Undefined where rotations are packed.
    let state: IncrementalUnionState = states.get(stateKey) ?? { rotations: new Map(), texts: createKeptTexts(), leftRows: 0 };
    const ownKeys = opts.packBy === undefined || onlyKeys === undefined || opts.keepOnlyAsked?.() !== true ? undefined
      : new Set([...(state.ownKeys ?? []), ...onlyKeys]);
    if (ownKeys?.size !== state.ownKeys?.size) state = { rotations: new Map(), texts: createKeptTexts(), leftRows: 0, ownKeys };
    const packBy = ownKeys === undefined ? opts.packBy : undefined;
    const finish = (result: LedgerUnionRecordRead): LedgerUnionRecordRead => {
      if (result.ok && opts.verifyRotationContents) {
        // Check the source bytes after cache lookup. A successful read can still return corrupt gzip.
        const verified = new Map<string, string>();
        const unread = result.archiveFiles.filter((path) => {
          const part = state.rotations.get(path);
          if (part === undefined) return false; // The union read this rotation uncached.
          const key = opts.strictFileIdentity && part.key === keys.get(path) ? part.key : undefined;
          const ahead = hashes.get(path);
          if (key !== undefined && (state.verified?.get(path) === key ||
              (ahead?.key === key && ahead.fingerprint === part.read.archiveFingerprint))) {
            verified.set(path, key);
            return false;
          }
          try {
            if (hash("sha256", fsDeps.readFileSync(path)) !== part.read.archiveFingerprint) return true;
          } catch {
            // A failed verification read makes this rotation unread even when its cached rows are available.
            return true;
          }
          if (key !== undefined) verified.set(path, key);
          return false;
        });
        state.verified = verified;
        if (unread.length > 0) return { ...result, unread, ok: false, rows: [] };
      }
      if (opts.packBy === undefined && result.ok && state.rotations.size === result.archiveCount) onKeptRotations?.(state.rotations);
      return result;
    };
    const pendingSizes: Array<{ lastOnly: boolean; measure: () => void }> = [];
    const extraSizes: MemoSize[] = [];
    const partSize = (read: LedgerRotationRecords, prior?: MemoSize, lastOnly = false, packed?: PackedRotationRows): MemoSize => {
      const size = { entries: prior?.entries ?? 0, approx_bytes: prior?.approx_bytes ?? 0 };
      pendingSizes.push({ lastOnly, measure: () => {
        if (lastOnly && !state.last) return;
        const added = incrementalReadSize(read, state.texts, packed);
        size.entries += added.entries; size.approx_bytes += added.approx_bytes;
      } });
      return size;
    };
    const measureSizes = (): void => {
      const parts: IncrementalReadPart[] = [...state.rotations.values(), ...(state.live ? [state.live, ...state.live.pieces] : [])];
      const renew = keptTextsAreStale(state.leftRows, parts.reduce((sum, part) => sum + part.read.rows.length, 0));
      if (renew) {
        state.texts = createKeptTexts();
        state.leftRows = 0;
        for (const part of parts) part.size = incrementalReadSize(part.read, state.texts, part.packed);
      }
      for (const { lastOnly, measure } of pendingSizes) if (lastOnly || !renew) measure();
    };

    let directoryUnread = false;
    const listed = listedLedgerFiles(stateDir, fsDeps, () => { directoryUnread = true; });
    const { unclassified, auxiliary } = listed;
    const rotations = rotationWindowMs === undefined ? listed.rotations : withinRotationWindow(listed.rotations, rotationWindowMs, minRotations ?? 0);
    const keys = new Map<string, string>();
    for (const entry of rotations) {
      try {
        keys.set(entry.path, statKey(entry.path));
      } catch {
        // deliberate: an unstattable rotation is never memoized; the union's own read reports it unread.
      }
    }
    const livePath = ledgerLivePath(stateDir);
    let liveKey: string | undefined = "absent";
    try {
      if (fsDeps.existsSync(livePath)) {
        const stat = statSync(livePath);
        liveKey = `${stat.ino}:${rotationStatKey(stat, opts.strictFileIdentity)}`;
      }
    } catch {
      // deliberate: an unstattable live file is never a cache hit; the union's own read decides what it costs.
      liveKey = undefined;
    }
    const asked = opts.packBy === undefined || onlyKeys === undefined ? null : [...onlyKeys].sort();
    const archives = JSON.stringify([asked, unclassified, auxiliary, rotations.map((entry) => [entry.path, keys.get(entry.path) ?? null])]);
    const signature = JSON.stringify([archives, liveKey ?? null]);
    const cacheable = !(refuseIncomplete && directoryUnread) && liveKey !== undefined &&
      (!opts.strictFileIdentity || keys.size === rotations.length);
    if (cacheable && state.last?.signature === signature) return finish(state.last.result);
    if (liveKey === "absent") {
      state.leftRows += openLiveRows(state.live);
      state.live = undefined;
    }

    const reduce = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> => {
      pass.parsedLines += rows.length;
      const matching = rows.filter((row) => stepMatches(row, steps));
      return projectLine === undefined ? matching.map(project) : matching;
    };
    let digests: ReturnType<typeof ledgerRotationDigests> | undefined;
    const kept = new Map<string, IncrementalReadPart & { key: string }>();
    const keep = (path: string, key: string, read: LedgerRotationRecords): LedgerRotationRecords => {
      const part = packedPart(ownOf(read), packBy);
      kept.set(path, { ...part, key, size: partSize(part.read, undefined, false, part.packed) });
      return askedOf(read);
    };
    const rowsOf = (read: LedgerRotationRecords, wanted: ReadonlySet<string> | undefined): LedgerRotationRecords => ({ ...read, rows: read.rows.filter((row) => {
      const keys = opts.packBy?.(row) ?? [];
      return keys.length === 0 || keys.some((key) => wanted?.has(key));
    }) });
    const askedOf = (read: LedgerRotationRecords): LedgerRotationRecords => asked === null ? read : rowsOf(read, onlyKeys);
    const ownOf = (read: LedgerRotationRecords): LedgerRotationRecords => ownKeys === undefined ? read : rowsOf(read, ownKeys);
    // The rows opened for this answer share their texts with each other only, and leave with it.
    const opened = createKeptTexts();
    const openedSize: MemoSize = { entries: 0, approx_bytes: 0 };
    const given = (part: IncrementalReadPart): LedgerRotationRecords => {
      const { read, packed } = part;
      if (ownKeys !== undefined) return askedOf(read);
      if (packed === undefined || (asked !== null && !asked.some((key) => packed.keys.has(key)))) return read;
      const own = askedOf({ ...read, rows: everyRow(part) });
      openedSize.approx_bytes += opened.share(own.rows);
      return own;
    };
    const rotationRecords: LedgerRotationHook = (entry, parse) => {
      const key = keys.get(entry.path);
      if (key === undefined) {
        const parsed = parse();
        const read = { ...parsed, rows: reduce(parsed.rows) };
        extraSizes.push(partSize(read, undefined, true));
        return askedOf(read);
      }
      const hit = state.rotations.get(entry.path);
      if (hit?.key === key) {
        kept.set(entry.path, hit);
        return given(hit);
      }
      const seeded = seeds.get(entry.path);
      if (seeded?.key === key && (!opts.verifyRotationContents || typeof seeded.read.archiveFingerprint === "string")) {
        pass.seededRotations += 1;
        return keep(entry.path, key, seeded.read);
      }
      digests ??= ledgerRotationDigests(stateDir, reduce, {
        holder: opts.holder, reducerVersion: incrementalLedgerDigestVersion(opts.reducerVersion, steps, opts.rawPattern),
        rawPattern: opts.rawPattern,
        projectLine, statKey: opts.strictFileIdentity ? statKey : undefined, verifyRotationContents: opts.verifyRotationContents,
      }, fsDeps);
      return keep(entry.path, key, digests.rotationRecords(entry, parse));
    };

    const scan = (buf: Buffer): LedgerRotationRecords => {
      const rows: Array<Record<string, unknown>> = [];
      const tornLines: string[] = [];
      const torn = scanLedgerBuffer(buf, opts.rawPattern ?? candidate, (row, line) => {
        pass.parsedLines += 1;
        if (stepMatches(row, steps)) rows.push(projectLine?.(row, line) ?? project(row));
      }, 0, Number.POSITIVE_INFINITY, (line) => tornLines.push(line)).bad;
      pass.parsedLines += torn;
      return { rows, torn, tornLines };
    };
    let liveDelta: { rescanned: boolean; added: LedgerRotationRecords; fragment: number } | undefined;
    /** Reads what the live file gained; its rows are opened only when the answer is put together. */
    const liveRecords = (path: string): (() => LedgerRotationRecords) => {
      const stat = statSync(path);
      const strictKey = opts.strictFileIdentity ? rotationStatKey(stat, true) : undefined;
      const previous = state.live;
      const prior = previous?.ino === stat.ino && stat.size >= previous.committed &&
        previous.strictKey === strictKey ? previous : undefined;
      let start = prior ? prior.committed - prior.anchor.length : 0;
      let buf = readRange(path, start, stat.size);
      let base = prior;
      if (prior && !buf.subarray(0, prior.anchor.length).equals(prior.anchor)) {
        base = undefined;
        start = 0;
        buf = readRange(path, 0, stat.size);
      }
      if (base === undefined) state.leftRows += openLiveRows(previous);
      const body = base ? buf.subarray(base.anchor.length) : buf;
      const complete = body.subarray(0, body.lastIndexOf(0x0a) + 1);
      const added = ownOf(scan(complete));
      const pieces = base ? [...base.pieces] : [];
      let whole = added;
      if (packBy !== undefined) {
        whole = { ...added, rows: [] };
        const newest = pieces.at(-1);
        const isShort = newest !== undefined && (newest.packed?.rows ?? newest.read.rows.length) < LIVE_PIECE_ROWS;
        const short = isShort && added.rows.length > 0 ? pieces.pop() : undefined;
        state.leftRows += short?.read.rows.length ?? 0;
        const rows = [...(short === undefined ? [] : everyRow(short)), ...added.rows];
        const piece = packedPart({ rows, torn: 0, tornLines: [] }, packBy);
        if (rows.length > 0) pieces.push({ ...piece, size: partSize(piece.read, undefined, false, piece.packed) });
      }
      const read: LedgerRotationRecords = base
        ? { rows: [...base.read.rows, ...whole.rows], torn: base.read.torn + whole.torn, tornLines: [...base.read.tornLines, ...whole.tornLines] }
        : whole;
      const committed = (base ? base.committed : 0) + complete.length;
      const anchorFrom = Math.max(0, committed - LIVE_ANCHOR_BYTES) - start;
      state.live = { ino: stat.ino, strictKey, committed,
        anchor: Buffer.from(buf.subarray(Math.max(0, anchorFrom), committed - start)), read, pieces,
        size: partSize(whole, base?.size) };
      // A final line with no newline yet is read, exactly as a whole-file read reads it, but never committed.
      const fragment = askedOf(scan(body.subarray(complete.length)));
      liveDelta = { rescanned: base === undefined, added, fragment: fragment.rows.length + fragment.torn };
      const committedRows = () => pieces.length === 0 ? read : { ...read, rows: pieces.flatMap((piece) => given(piece).rows) };
      if (fragment.rows.length === 0 && fragment.torn === 0) return committedRows;
      extraSizes.push(partSize(fragment, undefined, true));
      return () => {
        const own = committedRows();
        return { rows: [...own.rows, ...fragment.rows], torn: own.torn + fragment.torn, tornLines: [...own.tornLines, ...fragment.tornLines] };
      };
    };

    let liveAhead: { read: () => LedgerRotationRecords } | { error: unknown } | undefined;
    const prior = state.last;
    if (cacheable && prior !== undefined && prior.archives === archives && prior.liveCommitted && liveKey !== "absent" &&
        state.live !== undefined && keys.size === rotations.length && state.rotations.size === rotations.length &&
        rotations.every((entry) => state.rotations.get(entry.path)?.key === keys.get(entry.path))) {
      try {
        liveAhead = { read: liveRecords(livePath) };
      } catch (thrown) {
        liveAhead = { error: thrown };
      }
      if ("read" in liveAhead && liveDelta !== undefined && !liveDelta.rescanned && liveDelta.fragment === 0) {
        const { added } = liveDelta;
        const unchanged = added.rows.length + added.torn === 0;
        if (unchanged || opts.packBy === undefined) {
          const result = unchanged ? prior.result : answerGrownBy(prior.result, added, (row) => recordMatchesFilters(row, { step }, undefined));
          state.last = { ...prior, signature, result };
          measureSizes();
          if (!unchanged) states.set(stateKey, state);
          return finish(result);
        }
      }
    }
    let liveInResult = false;
    const places: RotationPlace[] = [];
    let rowsRead = 0;
    const placeAt = (path: string): void => void places.push({ path, key: keys.get(path), rowsBefore: rowsRead });
    const liveOnce = (path: string): LedgerRotationRecords => {
      const ahead = liveAhead;
      liveAhead = undefined;
      if (ahead !== undefined && "error" in ahead) throw ahead.error;
      const read = ahead === undefined ? liveRecords(path) : ahead.read;
      liveInResult = true;
      placeAt(path);
      return askedOf(read());
    };

    // The oldest rotations that stand as the last answer read them: their rows are taken from it, in the order they had.
    const lastPlaces = cacheable ? prior?.places ?? [] : [];
    const changedAt = lastPlaces.findIndex(({ path, key }, i) => key === undefined || rotations[i]?.path !== path || keys.get(path) !== key);
    const settled = new Map(lastPlaces.slice(0, Math.max(0, changedAt)).map((place) => [place.path, place]));
    const placedRecords: LedgerRotationHook = (entry, parse) => {
      placeAt(entry.path);
      const read = rotationRecords(entry, parse);
      return settled.has(entry.path) ? { ...read, rows: [], torn: 0, tornLines: [] } : read;
    };

    const tornLines: string[] = [];
    const fingerprints = new Set<unknown>();
    const later = readLedgerUnionRecordsSync(stateDir, { step, refuseIncomplete, requireArchives, rotationWindowMs, minRotations, liveRecords: liveOnce,
      rotationRecords: opts.packBy === undefined ? placedRecords : rotationRecords, onRecord: () => { rowsRead += 1; },
      pattern: opts.rawPattern, projectRotationLine: projectLine, onTorn: (line) => void tornLines.push(line),
      ...(projectLine === undefined ? {} : { dedupe: false, where: (row) => {
        const fingerprint = row[LEDGER_LINE_FINGERPRINT];
        if (fingerprints.has(fingerprint)) return false;
        fingerprints.add(fingerprint);
        return true;
      } }),
    }, fsDeps);
    // W1-T13185: a caller that judges what each torn line could have been reads them here, with no second read.
    Object.defineProperty(later, "tornLines", { value: tornLines, enumerable: false });
    // The read lists the directory itself, so an archive replaced since may stand among the settled ones: its rows are read like
    // any other's, and the next read starts over.
    const inOrder = [...settled.keys()].every((path, i) => places[i]?.path === path);
    const result = settled.size === 0 ? later
      : answerAfterSettled(later.ok ? prior!.result.rows.slice(0, lastPlaces[changedAt]!.rowsBefore) : [],
        [...settled.keys()].map((path) => state.rotations.get(path)!.read), later, places);
    places.splice(0, settled.size, ...settled.values());
    Object.freeze(result.rows);
    for (const [path, part] of state.rotations) if (kept.get(path) !== part) state.leftRows += part.read.rows.length;
    state.rotations = kept;
    openedSize.approx_bytes += opened.bytes();
    extraSizes.push(openedSize);
    // Every packed row at once is never kept open.
    state.last = cacheable && result.unread.length === 0 && (opts.packBy === undefined || asked !== null)
      ? { signature, result, extraSizes, archives, liveCommitted: liveInResult && liveDelta?.fragment === 0,
        ...(opts.packBy === undefined && inOrder && liveInResult ? { places } : {}) }
      : undefined;
    // Outside the union's read catches, just as the old set-time measurement was: a size error must
    // not turn a successful read into an unread archive. Only new parts/tails are visited here.
    measureSizes();
    states.set(stateKey, state);
    return finish(result);
  };
  const sized = Object.assign(reader, {
    size: states.size,
    seed: (path: string, key: string, read: LedgerRotationRecords): void => void seeds.set(path, { key, read }),
    hashed: (path: string, key: string, fingerprint: string): void => void hashes.set(path, { key, fingerprint }),
    vouchesFor: (path: string, key: string): boolean =>
      hashes.get(path)?.key === key || [...states.keys()].some((name) => states.get(name)?.verified?.get(path) === key),
    lastPass: (): IncrementalUnionPass => ({ ...pass }),
    forget: (): number => {
      states.clear();
      const spent = loadMs + (opts.onForget?.() ?? 0);
      loadMs = 0;
      return spent;
    },
  });
  enterLedgerMemoBook(opts.holder, "incremental-union", sized, measureIncrementalUnion, forgetLedgerMemo);
  return sized;
}

export function resolveLedgerUnion(
  stateDir: string,
  pattern: string | RegExp,
  fsDeps: LedgerGrepFsDeps = realLedgerFs,
  opts: LedgerUnionOptions = {},
): LedgerUnionResult {
  return ledgerUnionResultOf(readLedgerUnionRawLinesSync(stateDir, resolveUnionReadOptions(pattern, opts), fsDeps));
}

/** {@link resolveLedgerUnion} off the event loop ({@link readLedgerUnionRawLinesAsync}): the same answer. */
export async function resolveLedgerUnionAsync(stateDir: string, pattern: string | RegExp, opts: LedgerUnionOptions = {}): Promise<LedgerUnionResult> {
  return ledgerUnionResultOf(await readLedgerUnionRawLinesAsync(stateDir, resolveUnionReadOptions(pattern, opts)));
}

function resolveUnionReadOptions(pattern: string | RegExp, opts: LedgerUnionOptions): LedgerUnionRawReadOptions {
  const re = pattern instanceof RegExp ? pattern : new RegExp(sanitizeRegExp(pattern));
  return { ...opts, pattern: re, requireArchives: true, refuseIncomplete: true };
}

function ledgerUnionResultOf(read: LedgerUnionRawRead): LedgerUnionResult {
  return {
    stateDir: read.stateDir,
    archiveFiles: read.archiveFiles,
    archiveCount: read.archiveCount,
    liveFileRead: read.liveFileRead,
    unread: read.unread,
    unclassified: read.unclassified,
    auxiliary: read.auxiliary,
    ok: read.ok,
    matches: read.rawLines,
    ...(read.coldExcluded === undefined ? {} : { coldExcluded: read.coldExcluded }),
  };
}

/** W1-T11423: a keyed ledger question's answer, and which archives it had to open to get it. */
export interface LedgerRowsForResult {
  rows: Array<Record<string, unknown>>;
  /** Rotations actually opened, oldest first (the live file is always read and never listed here). */
  archivesOpened: string[];
  /** Rotations whose manifest proved they hold no requested key, so were never opened. */
  archivesSkipped: number;
  /** Rotations with no readable manifest: read in full rather than skipped. */
  unindexed: string[];
  /** Manifests this lookup had to build (a first sight, or a stale, damaged, foreign or old-version one). */
  manifestsBuilt: number;
  /** Archives (or the live file, or the directory) that could not be read. */
  unread: string[];
  /** False when `refuseIncomplete` was asked for and something was unread; `rows` is then empty. */
  ok: boolean;
}

export interface LedgerRowsForOptions {
  /** As the union readers: an unread archive, live file or directory empties the answer and sets `ok` false. */
  refuseIncomplete?: boolean;
  signal?: AbortSignal;
  /** W1-T15628: {@link ledgerRowsFor} only; its steps must cover the query's. */
  rotationLines?: LedgerRotationLineStore;
}

export interface LedgerRowsForSyncOptions extends Pick<LedgerRowsForOptions, "refuseIncomplete"> {
  requireArchives?: boolean;
  rotationRecords?: LedgerRotationHook;
}

export interface LedgerRowsForSyncResult extends LedgerRowsForResult {
  torn: number;
}

function keyedUnionOptions(query: LedgerKeyQuery): Pick<OpenLedgerUnionOptions, "since" | "step" | "where"> {
  return {
    ...(query.since !== undefined ? { since: query.since } : {}),
    ...(query.steps?.length ? { step: [...query.steps] } : {}),
    where: (row) => ledgerRowMatchesKeys(row, query),
  };
}

/**
 * W1-T11423 — the rows a union read filtered to `query` would return, opening only the rotations whose key
 * manifest ({@link readLedgerKeyManifest}) holds a requested task id, PR number, run id or step inside the
 * since window, plus the live file. A task lookup needs ~14 rows of ~9 million; it no longer decompresses
 * every archive to find them, and it never retains a row the query does not keep. Rows, order and replay
 * dedupe are the union's own: a skipped archive holds no matching row, so it can hold no duplicate of one.
 * An archive merged away during the read starts it over ({@link mergedAwaySinceListed}); the counts are the last pass's.
 */
export async function ledgerRowsFor(
  stateDir: string,
  query: LedgerKeyQuery,
  opts: LedgerRowsForOptions = {},
): Promise<LedgerRowsForResult> {
  for (;;) {
    const { answer, unreadArchives } = await ledgerRowsForPass(stateDir, query, opts);
    if (unreadArchives.length === 0 || !mergedAwaySinceListed(stateDir, unreadArchives)) return answer;
  }
}

/** One pass of {@link ledgerRowsFor} over the files listed when it starts. */
async function ledgerRowsForPass(
  stateDir: string,
  query: LedgerKeyQuery,
  opts: LedgerRowsForOptions,
): Promise<{ answer: LedgerRowsForResult; unreadArchives: string[] }> {
  const unread: string[] = [];
  const unreadArchives: string[] = [];
  const corpus = listedLedgerFiles(stateDir, realLedgerUnionStreamIO, (path) => { unread.push(path); });
  const { rotations } = corpus;
  if (unread.length === 0) pruneLedgerKeyManifests(stateDir, new Set(rotations.map((entry) => basename(entry.path))));
  const open = new Set<string>();
  const unindexed: string[] = [];
  let skipped = 0;
  let built = 0;
  for (const entry of rotations) {
    opts.signal?.throwIfAborted();
    const read = await ledgerArchiveMayHold(stateDir, entry, query);
    if (read.kind === "built") built += 1;
    if (read.kind === "unbuildable") {
      unindexed.push(entry.path);
      open.add(entry.path);
    } else if (read.mayHold) open.add(entry.path);
    else skipped += 1;
  }
  const archivesOpened: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  for await (const row of openLedgerUnion(stateDir, {
    ...keyedUnionOptions(query),
    corpusSnapshot: corpus,
    selectRotation: (entry) => open.has(entry.path),
    onSourceRead: (source) => { if (source.form !== "live") archivesOpened.push(source.path); },
    onUnreadArchive: (path) => { unread.push(path); unreadArchives.push(path); },
    onUnreadLive: (path) => { unread.push(path); },
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.rotationLines ? { rotationLines: opts.rotationLines } : {}),
  })) rows.push(row);
  const ok = !(opts.refuseIncomplete && unread.length > 0);
  return { answer: { rows: ok ? rows : [], archivesOpened, archivesSkipped: skipped, unindexed, manifestsBuilt: built, unread, ok }, unreadArchives };
}

/** Every step the ledger holds, or `ok: false` when a part of it could not be read. */
export interface LedgerStepsSeen {
  stateDir: string;
  steps: ReadonlySet<string>;
  archiveCount: number;
  unread: string[];
  ok: boolean;
}

/**
 * W1-T18682: which steps were ever written, from the key manifests and the live file, so no archive is opened that has a
 * manifest. The live file is read before the archives are listed: a rotation in between then shows its rows twice, never
 * not at all. A torn row names no step. An archive no manifest can be built from is read as {@link ledgerRowsFor} reads it.
 * Like a complete union read, it refuses an unread file and a corpus with no archive.
 */
export async function ledgerStepsSeen(stateDir: string): Promise<LedgerStepsSeen> {
  const steps = new Set<string>();
  const unread: string[] = [];
  const unindexed = new Set<string>();
  const live = ledgerLivePath(stateDir);
  try {
    for (const step of (await streamLedgerKeyManifest({ path: live, form: "plain" })).steps) steps.add(step);
  } catch (error) {
    // deliberate: no live file (one just rotated) holds no step; any other failure is an unread file and refuses.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread.push(live);
  }
  const { rotations } = listedLedgerFiles(stateDir, realLedgerUnionStreamIO, (path) => { unread.push(path); });
  for (const entry of rotations) {
    const read = await readLedgerKeyManifest(stateDir, entry);
    if (read.kind === "unbuildable") unindexed.add(entry.path);
    else for (const step of read.manifest.steps) steps.add(step);
    await new Promise<void>((resolve) => setImmediate(resolve)); // a stored manifest is read synchronously
  }
  if (unindexed.size > 0) {
    for await (const row of openLedgerUnion(stateDir, {
      selectRotation: (entry) => unindexed.has(entry.path),
      onUnreadArchive: (path) => { unread.push(path); },
    })) if (typeof row.step === "string") steps.add(row.step);
  }
  return { stateDir, steps, archiveCount: rotations.length, unread, ok: unread.length === 0 && rotations.length > 0 };
}

/** Synchronous {@link ledgerRowsFor} with a corpus-wide torn count and optional rotation requirement. */
export function ledgerRowsForSync(
  stateDir: string,
  query: LedgerKeyQuery,
  opts: LedgerRowsForSyncOptions = {},
  fsDeps: LedgerGrepFsDeps = realLedgerFs,
): LedgerRowsForSyncResult {
  const unreadDirectory: string[] = [];
  const corpus = listedLedgerFiles(stateDir, fsDeps, (path) => { unreadDirectory.push(path); });
  const { rotations } = corpus;
  if (unreadDirectory.length === 0) pruneLedgerKeyManifests(stateDir, new Set(rotations.map((entry) => basename(entry.path))));
  const open = new Set<string>();
  const unscannedTorn = new Map<string, number>();
  const unindexed: string[] = [];
  let skipped = 0;
  let built = 0;
  for (const entry of rotations) {
    const read = ledgerArchiveMayHoldSync(stateDir, entry, query);
    if (read.kind === "built") built += 1;
    if (read.kind === "unbuildable") {
      unindexed.push(entry.path);
      open.add(entry.path);
    } else {
      unscannedTorn.set(entry.path, read.torn);
      if (read.mayHold) open.add(entry.path);
      else skipped += 1;
    }
  }
  const archivesOpened: string[] = [];
  const read = readLedgerUnionRecordsSync(stateDir, {
    ...keyedUnionOptions(query),
    corpusSnapshot: corpus,
    refuseIncomplete: opts.refuseIncomplete ?? false,
    rotationRecords: opts.rotationRecords,
    selectRotation: (entry) => {
      if (!open.has(entry.path)) return false;
      archivesOpened.push(entry.path);
      return true;
    },
  }, fsDeps);
  const unread = new Set([...unreadDirectory, ...read.unread]);
  for (const path of archivesOpened) {
    if (!unread.has(path)) unscannedTorn.delete(path);
  }
  let torn = read.torn;
  for (const count of unscannedTorn.values()) torn += count;
  const ok = read.ok && !(opts.refuseIncomplete && unreadDirectory.length > 0) &&
    !(opts.requireArchives && rotations.length === 0);
  return { rows: ok ? read.rows : [], archivesOpened, archivesSkipped: skipped, unindexed, manifestsBuilt: built, unread: [...unread], ok, torn };
}

function rotationReadSpanTail(): NodeJS.CallSite | undefined {
  return stackFrames()[1];
}

const ROTATION_READ_SPAN = ((marks: Array<NodeJS.CallSite | undefined>) => {
  const lines = marks.map((mark) => mark?.getLineNumber() ?? 0);
  return { file: ROTATION_READ_SPAN_START?.getFileName(), first: Math.min(...lines), last: Math.max(...lines) };
})([ROTATION_READ_SPAN_START, rotationReadSpanHead(), rotationReadSpanTail(), stackFrames()[1]]);
