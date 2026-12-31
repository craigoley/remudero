import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { BoardIssueRest, BoardPrRest } from "./open-prs-rest.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { isTestRunner } from "./live-write-guard.js";

const SNAPSHOT_SCHEMA = 1;
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 100_000;
const DEFAULT_MAX_LINE_BYTES = 512 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const WRITE_CHUNK_BYTES = 16 * 1024 * 1024;
const OPEN_SNAPSHOT_SCHEMA = 1;
export const OPEN_SNAPSHOT_RESAVE_MS = 60_000;
/** W1-T18789: a write takes seconds, so a stage file that nothing wrote to for a day has lost its writer. The process id in
 *  its name proves nothing, because each container numbers its own processes. */
export const STALE_STAGE_MS = 24 * 60 * 60_000;
export const STALE_STAGES_REMOVED_STEP = "board_snapshot.stale_stages_removed";
const OBSERVATION_SCHEMA = 1;
/** BACKSTOP: an observation is one small record; a larger sidecar is not one this module wrote. */
const OBSERVATION_MAX_BYTES = 4096;

/** What follows a repository's own file name in a stage file: the kind, the writer's process id and a random id. */
const STAGE_NAME = /^(?:ndjson|open\.json|observed\.json|collection\.json)\.tmp-\d+-[0-9a-f-]{36}$/;

/** CADENCE: successful board reads are rolled up every five minutes (W1-T4480). */
export const BOARD_REFRESH_ROLLUP_MS = 5 * 60_000;
type BoardLog = (event: string, extra?: Record<string, unknown>) => void;
type BoardRefreshCounts = {
  fetch_ok: Record<string, number>;
  fetch: Record<string, { n: number; rest_calls: number; bytes: number; truncated: number }>;
  snapshot_unchanged: Record<string, number>;
};
const emptyRefreshCounts = (): BoardRefreshCounts => ({ fetch_ok: {}, fetch: {}, snapshot_unchanged: {} });
const pendingRefreshRollups = new Set<{ flush(): void }>();
process.once("exit", () => { for (const rollup of pendingRefreshRollups) rollup.flush(); });
const refreshRollups = new WeakMap<BoardLog, ReturnType<typeof createBoardRefreshRollup>>();

/** Share one window across the gateways and snapshot caches writing to the same ledger. */
export function boardRefreshRollup(log?: BoardLog): ReturnType<typeof createBoardRefreshRollup> | undefined {
  if (!log) return undefined;
  let rollup = refreshRollups.get(log);
  if (!rollup) {
    rollup = createBoardRefreshRollup(log);
    refreshRollups.set(log, rollup);
  }
  return rollup;
}

function createBoardRefreshRollup(log: BoardLog) {
  let counts = emptyRefreshCounts();
  let start: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    timer ??= setTimeout(() => {
      timer = undefined;
      flush();
      if (start !== undefined) arm();
    }, BOARD_REFRESH_ROLLUP_MS);
    timer.unref();
  };
  const begin = (): void => {
    start ??= systemClock.now();
    pendingRefreshRollups.add(rollup);
    arm();
  };
  const flush = (): void => {
    if (start === undefined) return;
    try {
      log("board_gateway.rollup", { window_start: fixedClock(start).iso(), window_end: fixedClock(systemClock.now()).iso(), ...counts });
    } catch (error) {
      console.error(`board_gateway.rollup: flush failed, counts retained: ${String(error)}`);
      return;
    }
    counts = emptyRefreshCounts();
    start = undefined;
    if (timer) clearTimeout(timer);
    timer = undefined;
    pendingRefreshRollups.delete(rollup);
  };
  const rollup = {
    flush,
    fetchOk(channel: string): void {
      begin();
      counts.fetch_ok[channel] = (counts.fetch_ok[channel] ?? 0) + 1;
    },
    fetch(half: string, mode: string, restCalls: number, bytes: number, truncated: boolean): void {
      begin();
      const row = counts.fetch[`${half}/${mode}`] ??= { n: 0, rest_calls: 0, bytes: 0, truncated: 0 };
      row.n++;
      row.rest_calls += restCalls;
      row.bytes += bytes;
      row.truncated += Number(truncated);
    },
    snapshotUnchanged(channel: string): void {
      begin();
      counts.snapshot_unchanged[channel] = (counts.snapshot_unchanged[channel] ?? 0) + 1;
    },
  };
  return rollup;
}

const defaultIo: BoardSnapshotIo = {
  stat(path) {
    const st = fs.statSync(path);
    return { size: st.size, isFile: st.isFile(), mtimeMs: st.mtimeMs, ino: st.ino };
  },
  mkdir(path, mode) {
    fs.mkdirSync(path, { recursive: true, mode });
  },
  openRead(path) {
    return fs.openSync(path, "r");
  },
  openWrite(path, mode) {
    return fs.openSync(path, "wx", mode);
  },
  read(fd, buffer, offset, length) {
    return fs.readSync(fd, buffer, offset, length, null);
  },
  write(fd, buffer, offset, length) {
    return fs.writeSync(fd, buffer, offset, length);
  },
  fsync(fd) {
    fs.fsyncSync(fd);
  },
  close(fd) {
    fs.closeSync(fd);
  },
  rename(from, to) {
    fs.renameSync(from, to);
  },
  unlink(path) {
    fs.unlinkSync(path);
  },
};

function sameVersions<K, T extends { updatedAt: string; createdAt?: string; mergedAt?: string; authorLogin?: string; authorType?: string }>(current: ReadonlyMap<K, T> | undefined, rows: readonly T[], keyOf: (row: T) => K): boolean {
  return current?.size === rows.length && rows.every((row) => {
    const held = current.get(keyOf(row));
    return held?.updatedAt === row.updatedAt && held.createdAt === row.createdAt && held.mergedAt === row.mergedAt && held.authorLogin === row.authorLogin && held.authorType === row.authorType;
  });
}

class SnapshotRefusal extends Error {
  constructor(readonly reason: keyof SnapshotReasons) {
    super(reason);
  }
}

function safeClose(io: BoardSnapshotIo, fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    io.close(fd);
  } catch {
    // The original read/write refusal remains authoritative.
  }
}

function safeUnlink(io: BoardSnapshotIo, path: string): void {
  try {
    io.unlink(path);
  } catch {
    // A never-renamed stage is disposable. The next write uses a fresh UUID.
  }
}

function boundedString(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= maxBytes;
}

function boundedInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isClosedDiskRow(value: unknown, maxStringBytes: number): value is ClosedDiskRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    boundedInteger(row.number) &&
    boundedString(row.url, maxStringBytes) &&
    boundedString(row.state, maxStringBytes) &&
    row.state !== "OPEN" &&
    boundedString(row.headRefName, maxStringBytes) &&
    boundedString(row.headRefOid, maxStringBytes) &&
    boundedString(row.body, maxStringBytes) &&
    boundedString(row.title, maxStringBytes) &&
    boundedString(row.updatedAt, maxStringBytes) &&
    (row.createdAt === undefined || boundedString(row.createdAt, maxStringBytes)) &&
    (row.mergedAt === undefined || boundedString(row.mergedAt, maxStringBytes)) &&
    (row.authorLogin === undefined || boundedString(row.authorLogin, maxStringBytes)) &&
    (row.authorType === undefined || boundedString(row.authorType, maxStringBytes))
  );
}

function isIssueRow(value: unknown, maxStringBytes: number): value is BoardIssueRest {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    boundedInteger(row.number) &&
    boundedString(row.url, maxStringBytes) &&
    boundedString(row.state, maxStringBytes) &&
    (row.title === undefined || boundedString(row.title, maxStringBytes)) &&
    boundedString(row.updatedAt, maxStringBytes)
  );
}

function closedForDisk(row: BoardPrRest): ClosedDiskRow {
  return {
    number: row.number,
    url: row.url,
    state: row.state,
    headRefName: row.headRefName,
    headRefOid: row.headRefOid,
    body: row.body,
    title: row.title,
    updatedAt: row.updatedAt,
    ...(row.createdAt === undefined ? {} : { createdAt: row.createdAt }),
    ...(row.mergedAt === undefined ? {} : { mergedAt: row.mergedAt }),
    ...(row.authorLogin === undefined ? {} : { authorLogin: row.authorLogin }),
    ...(row.authorType === undefined ? {} : { authorType: row.authorType }),
  };
}

function parseHeader(value: unknown, repository: string): SnapshotHeader {
  if (!value || typeof value !== "object") throw new SnapshotRefusal("invalid_schema");
  const v = value as Partial<SnapshotHeader>;
  if (typeof v.schema === "number" && v.schema > SNAPSHOT_SCHEMA) throw new SnapshotRefusal("future_version");
  if (v.type !== "board-snapshot" || v.schema !== SNAPSHOT_SCHEMA || !v.channels) throw new SnapshotRefusal("invalid_schema");
  if (v.repository !== repository) throw new SnapshotRefusal("wrong_repository");
  for (const channel of [v.channels.closed, v.channels.issues]) {
    if (!channel || typeof channel.complete !== "boolean" || !boundedInteger(channel.count)) {
      throw new SnapshotRefusal("invalid_schema");
    }
    if (!channel.complete && channel.count !== 0) throw new SnapshotRefusal("invalid_schema");
  }
  return v as SnapshotHeader;
}

function parseFooter(value: unknown, repository: string): SnapshotFooter {
  if (!value || typeof value !== "object") throw new SnapshotRefusal("partial");
  const v = value as Partial<SnapshotFooter>;
  if (
    v.type !== "complete" ||
    v.schema !== SNAPSHOT_SCHEMA ||
    v.repository !== repository ||
    !v.counts ||
    !boundedInteger(v.counts.closed) ||
    !boundedInteger(v.counts.issues)
  ) {
    throw new SnapshotRefusal("partial");
  }
  return v as SnapshotFooter;
}

function writeFully(io: BoardSnapshotIo, fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = io.write(fd, buffer, offset, buffer.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0) throw new SnapshotRefusal("write_failed");
    offset += written;
  }
}

function* snapshotChunks(buffer: Buffer): Generator<Buffer> {
  for (let offset = 0; offset < buffer.length; offset += WRITE_CHUNK_BYTES) {
    yield buffer.subarray(offset, offset + WRITE_CHUNK_BYTES);
  }
}

/** What the readers of a closed pull request's text look for besides a task id, each at the start of a line. */
const TEXT_MARKERS = /^Remudero-Task:\s*.*$|(?<![^\n])Resolves feedback\b[^\n]*/gm;

/**
 * W1-T18934: a closed pull request's row for a thread that reads the board: of its text only the marker lines and the task
 * ids. MEASURED 2026-12-25 on 700 of core's pull requests: the text of 24,892 takes 103 MiB per thread, this part under 1.
 * The ids come first, so that none of them can follow a marker that has no value and be taken for it. A row that lost text
 * says so. {@link TEXT_MARKERS} must name what a new reader looks for; the collectors' own cache keeps the whole text.
 */
export function boardReaderRow(row: BoardPrRest): BoardPrRest {
  const kept = [...new Set(row.body.match(/W1-T[0-9]+/g) ?? []), ...(row.body.match(TEXT_MARKERS) ?? [])].join("\n");
  // A match is a slice that keeps the whole text in memory; a round trip through JSON is a copy of its own.
  return kept.length >= row.body.length ? row : { ...row, body: JSON.parse(JSON.stringify(kept)) as string, bodyCut: true };
}

/** W1-T13665: a row's line as read, copied out of the read buffer, with its newline. */
function lineCopy(raw: Buffer): Buffer {
  const line = Buffer.allocUnsafe(raw.length + 1);
  raw.copy(line);
  line[raw.length] = 0x0a;
  return line;
}

function lineBuffer(value: unknown, maxLineBytes: number): Buffer {
  const buffer = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  if (buffer.length > maxLineBytes) throw new SnapshotRefusal("line_too_large");
  return buffer;
}

/** W1-T11266: two flat rows that serialize to the same bytes: the same keys, in order, with equal primitive values. */
/**
 * W1-T17584: whether two rows hold the same own keys with the same primitive values, without allocating: an object value
 * (an auto-merge request) never counts as the same, so such a row takes the full check.
 */
function sameScalarFields(a: object, b: object): boolean {
  let count = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key)) continue;
    const value = (a as Record<string, unknown>)[key];
    if (!Object.hasOwn(b, key) || value !== (b as Record<string, unknown>)[key] || (value !== null && typeof value === "object")) return false;
    count++;
  }
  for (const key in b) if (Object.hasOwn(b, key)) count--;
  return count === 0;
}

function sameFlatRow(a: object, b: object): boolean {
  const keys = Object.keys(a);
  const other = Object.keys(b);
  if (keys.length !== other.length) return false;
  for (let i = 0; i < keys.length; i++) {
    const value = (a as Record<string, unknown>)[keys[i]];
    if (keys[i] !== other[i] || value !== (b as Record<string, unknown>)[keys[i]] || (value !== null && typeof value === "object")) return false;
  }
  return true;
}

type DiskRow = ClosedDiskRow | BoardIssueRest;
/** A closed PR row's key is its number; an issue row's is its URL (W1-T14998: escalation issues come from more than one
 *  repository, and equal numbers in two repositories are two issues). */
type RowKey = number | string;
/** `line` is held only by a cache that writes behind its caller (W1-T18935). W1-T19578: a closed row's entry keeps no `row`:
 *  its disk row is {@link closedForDisk} of the row the cache holds under the same number, so it is projected when needed. */
type RowLines = Map<RowKey, { row?: DiskRow; line?: Buffer }>;
/** The entry of every closed row whose line is not kept: one shared object, since it holds nothing of its own. */
const CLOSED_ENTRY: { row?: DiskRow; line?: Buffer } = Object.freeze({});
const closedEntry = (line: Buffer | undefined): { line?: Buffer } => line === undefined ? CLOSED_ENTRY : { line };
const prKey = (row: { number: number }): number => row.number;
const issueKey = (row: { url: string }): string => row.url;
const diskKey = (channel: keyof SnapshotRows, row: DiskRow): RowKey => channel === "issues" ? (row as BoardIssueRest).url : row.number;

export function boardSnapshotPath(root: string, owner: string, repo: string): string {
  const repository = `${owner}/${repo}`;
  const safe = repository.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
  const digest = createHash("sha256").update(repository).digest("hex").slice(0, 16);
  return join(root, "state", "cache", "board", `${safe}-${digest}.ndjson`);
}

export function boardOpenSnapshotPath(root: string, owner: string, repo: string): string {
  return boardSnapshotPath(root, owner, repo).replace(/\.ndjson$/, ".open.json");
}

/** W1-T8912: the closed channel's last successful unchanged source read, bound to one data file's content. */
export function boardObservationPath(root: string, owner: string, repo: string): string {
  return boardSnapshotPath(root, owner, repo).replace(/\.ndjson$/, ".observed.json");
}

export function boardClosedCollectionPath(root: string, owner: string, repo: string): string {
  return boardSnapshotPath(root, owner, repo).replace(/\.ndjson$/, ".collection.json");
}

export interface BoardClosedCollectionReceipt {
  version: 1 | 2; repository: string; lastAttemptAt: string; lastSuccessAt: string | null;
  state: "complete" | "partial" | "unavailable"; reason: "fetch_failed" | "truncated" | "snapshot_unavailable" | null;
  rowsDigest: string | null;
}

/**
 * A closed-row identity survives unrelated issue updates in the shared snapshot file. W1-T13665: a version 2 receipt
 * hashes each row's number and the sha256 of its disk JSON, so a digest after a few changed rows hashes only those
 * rows' text, not all ~50 MB of it again. W1-T19578: the memo keeps the row it hashed and no disk copy of it; a row
 * that is another object projects the one it replaced to compare.
 */
export function boardClosedRowsDigest(rows: Iterable<BoardPrRest>, memo?: Map<number, { hash: string; source: BoardPrRest }>): string {
  const digest = createHash("sha256");
  for (const row of [...rows].sort((a, b) => a.number - b.number)) {
    const held = memo?.get(row.number);
    // W1-T17584: the very row object the last digest took (a commit keeps each unchanged row's object) reuses its hash
    // without projecting the row again.
    if (held !== undefined && held.source === row) {
      digest.update(`${row.number}:${held.hash}\n`);
      continue;
    }
    const disk = closedForDisk(row);
    // W1-T13616: a row unchanged since the last digest reuses its hash; the row's JSON text is the same.
    const hash = held && sameFlatRow(closedForDisk(held.source), disk) ? held.hash : createHash("sha256").update(JSON.stringify(disk)).digest("hex");
    memo?.set(row.number, { hash, source: row });
    digest.update(`${row.number}:${hash}\n`);
  }
  return digest.digest("hex");
}

/** The version 1 receipt's digest: every row's whole disk JSON, in number order. Read only, for receipts written before W1-T13665. */
function boardClosedRowsDigestV1(rows: Iterable<BoardPrRest>): string {
  const digest = createHash("sha256");
  for (const row of [...rows].sort((a, b) => a.number - b.number)) digest.update(JSON.stringify(closedForDisk(row)) + "\n");
  return digest.digest("hex");
}

export function readBoardClosedCollectionReceipt(root: string, owner: string, repo: string, rows: Iterable<BoardPrRest>):
  { ok: true; receipt: BoardClosedCollectionReceipt } | { ok: false; reason: string } {
  let fd: number | undefined;
  try {
    fd = fs.openSync(boardClosedCollectionPath(root, owner, repo), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > OBSERVATION_MAX_BYTES) return { ok: false, reason: "collection receipt is not a bounded regular file" };
    const value = JSON.parse(fs.readFileSync(fd, "utf8")) as BoardClosedCollectionReceipt;
    if (!value || (value.version !== 1 && value.version !== 2) || value.repository !== `${owner}/${repo}` || stampMs(value.lastAttemptAt) === undefined ||
        !(value.lastSuccessAt === null || stampMs(value.lastSuccessAt) !== undefined && value.lastSuccessAt <= value.lastAttemptAt) ||
        !["complete", "partial", "unavailable"].includes(value.state) || ![null, "fetch_failed", "truncated", "snapshot_unavailable"].includes(value.reason) ||
        value.rowsDigest !== (value.version === 1 ? boardClosedRowsDigestV1(rows) : boardClosedRowsDigest(rows)) || value.state === "complete" && (value.lastSuccessAt === null || value.reason !== null)) return { ok: false, reason: "collection receipt does not certify these saved rows" };
    return { ok: true, receipt: value };
  } catch (error) {
    return { ok: false, reason: `collection receipt unavailable (${(error as NodeJS.ErrnoException).code ?? "invalid data"})` };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function stampMs(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && fixedClock(ms).iso() === value ? ms : undefined;
}

const reobservers = new WeakMap<BoardSnapshotCache, () => SharedBoardSnapshotRows>();

export interface OpenBoardSnapshot {
  repository: string;
  savedAt: string;
  rows: BoardPrRest[];
}

function isOpenDiskRow(value: unknown, maxStringBytes: number): value is BoardPrRest {
  const row = value as Record<string, unknown> | null;
  return !!row && typeof row === "object" && boundedInteger(row.number) && row.state === "OPEN" &&
    ["url", "headRefName", "headRefOid", "body", "title", "updatedAt"].every((k) => boundedString(row[k], maxStringBytes)) &&
    ["authorLogin", "authorType"].every(k => row[k] === undefined || boundedString(row[k], maxStringBytes));
}

export function readOpenBoardSnapshot(
  root: string,
  owner: string,
  repo: string,
  read: (path: string) => string = (path) => {
    const fd = fs.openSync(path, "r");
    try {
      // Check and read the same opened object; a renamed/replaced path cannot change the input.
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new SnapshotRefusal("invalid_schema");
      if (stat.size > DEFAULT_MAX_BYTES) throw new SnapshotRefusal("oversized");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        // BACKSTOP: include one sentinel byte to refuse growth after fstat, without unbounded allocation.
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, DEFAULT_MAX_BYTES - bytes + 1));
        const n = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (n === 0) return Buffer.concat(chunks, bytes).toString("utf8");
        bytes += n;
        if (bytes > DEFAULT_MAX_BYTES) throw new SnapshotRefusal("oversized");
        chunks.push(chunk.subarray(0, n));
      }
    } finally {
      fs.closeSync(fd);
    }
  },
): { ok: true; snapshot: OpenBoardSnapshot } | { ok: false; reason: string } {
  const repository = `${owner}/${repo}`;
  let parsed: Partial<OpenBoardSnapshot> & { type?: unknown; schema?: unknown };
  try {
    parsed = JSON.parse(read(boardOpenSnapshotPath(root, owner, repo))) as typeof parsed;
  } catch (error) {
    return { ok: false, reason: `open snapshot unreadable: ${(error as Error).message}` };
  }
  if (parsed.type !== "board-open-snapshot" || parsed.schema !== OPEN_SNAPSHOT_SCHEMA || parsed.repository !== repository) {
    return { ok: false, reason: "open snapshot has another schema or repository" };
  }
  if (!Array.isArray(parsed.rows)) return { ok: false, reason: "open snapshot is incomplete" };
  if (parsed.rows.length > DEFAULT_MAX_ROWS) return { ok: false, reason: "open snapshot exceeds row bound" };
  const rows = parsed.rows;
  if (typeof parsed.savedAt !== "string" || !rows.every((row) => isOpenDiskRow(row, DEFAULT_MAX_LINE_BYTES))) {
    return { ok: false, reason: "open snapshot holds an invalid row" };
  }
  return { ok: true, snapshot: { repository, savedAt: parsed.savedAt, rows } };
}

/** The instance root as loadConfig resolves it (the config file's `root`, else `~/Remudero`), read only:
 *  the config is never created. Undefined with no config file or no `<root>/state`, and, under the test
 *  runner, for a root outside the temp directory, so a test never reads or writes a real snapshot. */
function instanceRoot(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.HOME || homedir();
  try {
    const parsed = JSON.parse(fs.readFileSync(join(home, ".config", "remudero", "config.json"), "utf8")) as { root?: unknown } | null;
    const root = typeof parsed?.root === "string" && parsed.root !== "" ? parsed.root : join(home, "Remudero");
    if (!fs.statSync(join(root, "state")).isDirectory()) return undefined;
    if (isTestRunner(env) && !fs.realpathSync(root).startsWith(fs.realpathSync(tmpdir()) + sep)) return undefined;
    return root;
  } catch {
    // deliberate: no readable config or state directory means no instance; the gateway walks GitHub as before.
    return undefined;
  }
}

/** W1-T12893: the instance's board snapshot, for a board gateway whose caller passed none. */
export function instanceBoardSnapshotCache(owner: string, repo: string, env: NodeJS.ProcessEnv = process.env,
  options: SnapshotOptions = {}): BoardSnapshotCache | undefined {
  const root = instanceRoot(env);
  return root === undefined ? undefined : createBoardSnapshotCache(root, owner, repo, options);
}

/**
 * W1-T18482: the instance's closed rows as a seed only, for a reader that checks the board and must not share its copy or
 * write its file. The cache that read them goes with this call, and its line buffers with it; the reader's own walk
 * brings the rows up to date. Undefined where {@link instanceBoardSnapshotCache} is.
 */
export function instanceBoardSnapshotSeed(owner: string, repo: string, env: NodeJS.ProcessEnv = process.env,
  options: SnapshotOptions = {}): BoardSnapshotCache | undefined {
  const cache = instanceBoardSnapshotCache(owner, repo, env, options);
  if (cache === undefined) return undefined;
  let closed = cache.closedSeed();
  let issues = cache.issueSeed();
  return {
    closedSeed: () => {
      const rows = closed;
      closed = undefined;
      return rows;
    },
    issueSeed: () => {
      const rows = issues;
      issues = undefined;
      return rows;
    },
    commitClosed: () => false,
    commitIssues: () => false,
  };
}

export function createBoardSnapshotCache(root: string, owner: string, repo: string, options: SnapshotOptions = {}): BoardSnapshotCache {
  const io = options.io ?? defaultIo;
  const emit = options.log ?? (() => {});
  const rollup = boardRefreshRollup(options.log);
  const unchangedWritten = new Set<string>();
  const readerOnly = options.readerOnly;
  const repository = `${owner}/${repo}`;
  const path = boardSnapshotPath(root, owner, repo);
  const maxBytes = options.bounds?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRows = options.bounds?.maxRows ?? DEFAULT_MAX_ROWS;
  const maxLineBytes = options.bounds?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const maxStringBytes = Math.max(1, maxLineBytes - 256);
  const clock = options.clock ?? systemClock;
  const observationPath = boardObservationPath(root, owner, repo);
  let state: SnapshotState = {};
  let released = false;
  // W1-T8912: the content identity of the data file this instance last read or wrote, and that file's own clock.
  let dataIdentity: SnapshotIdentity | undefined;
  let headerObservedAt: string | undefined;
  const fileVersion = (st: ReturnType<BoardSnapshotIo["stat"]>): string | undefined =>
    st.ino === undefined || st.mtimeMs === undefined ? undefined : `${st.ino}:${st.mtimeMs}:${st.size}`;
  let heldFileVersion: string | undefined;

  const log = (
    event: string,
    channel: keyof SnapshotRows | "snapshot" | "open",
    rows: number,
    bytes: number,
    reason?: keyof SnapshotReasons,
  ): void => {
    if (event === "board_snapshot.committed" || event.endsWith("_refused")) unchangedWritten.delete(channel);
    emit(event, {
      schema: SNAPSHOT_SCHEMA,
      repository,
      channel,
      rows,
      bytes,
      ...(reason ? { reason } : {}),
    });
  };

  // W1-T18935: only a cache that writes behind its caller keeps each row's line, because its commit runs on serve's request
  // loop. The copies are the whole file again, outside the heap: 60 MiB for 24,892 rows. Every other commit serializes the
  // rows as it writes them.
  const keepLines = Boolean(options.writeBehind);
  // W1-T13665: each row's line as the load read it, so the first commit after a boot reuses unchanged rows' bytes.
  const loadedLines: Record<keyof SnapshotRows, RowLines> = { closed: new Map(), issues: new Map() };
  /**
   * W1-T19113: a repository with neither a data file nor a collection receipt has had no closed collection yet, so there is
   * no snapshot to refuse. A receipt without its data file is a lost snapshot; a path that cannot be examined proves nothing.
   */
  const neverWritten = (dataError: unknown): boolean => {
    if ((dataError as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
    try {
      io.stat(boardClosedCollectionPath(root, owner, repo));
      return false;
    } catch (receiptError) {
      // deliberate: only an absent receipt proves nothing was ever collected; the caller logs every other case as a refusal.
      return (receiptError as NodeJS.ErrnoException)?.code === "ENOENT";
    }
  };
  const load = (): SnapshotState => {
    let size = 0;
    try {
      const st = io.stat(path);
      heldFileVersion = fileVersion(st);
      size = st.size;
      if (!st.isFile) throw new SnapshotRefusal("not_file");
      if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new SnapshotRefusal("oversized");
    } catch (error) {
      if (neverWritten(error)) return {};
      const reason = error instanceof SnapshotRefusal ? error.reason : "missing";
      log("board_snapshot.load_refused", "snapshot", 0, size, reason);
      return {};
    }

    let fd: number | undefined;
    let bytes = 0;
    const digest = createHash("sha256");
    let pending = Buffer.alloc(0);
    let header: SnapshotHeader | undefined;
    let footer: SnapshotFooter | undefined;
    const closed = new Map<number, BoardPrRest>();
    const issues = new Map<string, BoardIssueRest>();
    let sawFooter = false;

    const consume = (raw: Buffer): void => {
      if (raw.length > maxLineBytes) throw new SnapshotRefusal("line_too_large");
      let value: unknown;
      try {
        value = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new SnapshotRefusal("invalid_json");
      }
      if (!header) {
        header = parseHeader(value, repository);
        if (header.channels.closed.count + header.channels.issues.count > maxRows) throw new SnapshotRefusal("row_limit");
        return;
      }
      if (sawFooter) throw new SnapshotRefusal("partial");
      if ((value as { type?: unknown })?.type === "complete") {
        footer = parseFooter(value, repository);
        sawFooter = true;
        return;
      }
      const record = value as { type?: unknown; row?: unknown };
      if (record.type === "closed") {
        if (!header.channels.closed.complete || !isClosedDiskRow(record.row, maxStringBytes)) {
          throw new SnapshotRefusal("invalid_row");
        }
        if (closed.has(record.row.number)) throw new SnapshotRefusal("duplicate_row");
        const whole: BoardPrRest = { ...record.row, autoMergeRequest: null };
        const held = readerOnly ? boardReaderRow(whole) : whole;
        const prior = readerOnly?.prior?.closed?.get(record.row.number);
        closed.set(record.row.number, prior && sameScalarFields(held, prior) ? prior : held);
        // Held only when the parsed row is the commit's own disk form, so a reused line is byte-for-byte the fresh one.
        if (!readerOnly && sameFlatRow(record.row, closedForDisk(held))) loadedLines.closed.set(record.row.number, closedEntry(keepLines ? lineCopy(raw) : undefined));
      } else if (record.type === "issues") {
        if (!header.channels.issues.complete || !isIssueRow(record.row, maxStringBytes)) {
          throw new SnapshotRefusal("invalid_row");
        }
        if (issues.has(record.row.url)) throw new SnapshotRefusal("duplicate_row");
        const prior = readerOnly?.prior?.issues?.get(record.row.url);
        issues.set(record.row.url, prior && sameScalarFields(record.row, prior) ? prior : { ...record.row });
        if (!readerOnly) loadedLines.issues.set(record.row.url, { row: record.row, ...(keepLines ? { line: lineCopy(raw) } : {}) });
      } else {
        throw new SnapshotRefusal("invalid_row");
      }
      if (closed.size + issues.size > maxRows) throw new SnapshotRefusal("row_limit");
    };

    try {
      fd = io.openRead(path);
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxLineBytes)));
      for (;;) {
        const n = io.read(fd, chunk, 0, chunk.length);
        if (!Number.isSafeInteger(n) || n < 0 || n > chunk.length) throw new SnapshotRefusal("read_failed");
        if (n === 0) break;
        bytes += n;
        if (bytes > maxBytes) throw new SnapshotRefusal("oversized");
        digest.update(chunk.subarray(0, n));
        pending = pending.length === 0 ? Buffer.from(chunk.subarray(0, n)) : Buffer.concat([pending, chunk.subarray(0, n)]);
        if (pending.length > maxLineBytes && pending.indexOf(0x0a) < 0) throw new SnapshotRefusal("line_too_large");
        let newline = pending.indexOf(0x0a);
        while (newline >= 0) {
          consume(pending.subarray(0, newline));
          pending = pending.subarray(newline + 1);
          newline = pending.indexOf(0x0a);
        }
      }
      if (pending.length !== 0 || !header || !footer) throw new SnapshotRefusal("partial");
      if (footer.counts.closed !== closed.size || footer.counts.issues !== issues.size ||
          header.channels.closed.count !== closed.size || header.channels.issues.count !== issues.size) {
        throw new SnapshotRefusal("count_mismatch");
      }
      const loaded: SnapshotState = {
        ...(header.channels.closed.complete ? { closed } : {}),
        ...(typeof header.channels.closed.observedAt === "string" ? { closedObservedAt: header.channels.closed.observedAt } : {}),
        ...(header.channels.issues.complete ? { issues } : {}),
      };
      dataIdentity = { sha256: digest.digest("hex"), bytes };
      headerObservedAt = loaded.closedObservedAt;
      if (!header.channels.closed.complete) loadedLines.closed.clear();
      if (!header.channels.issues.complete) loadedLines.issues.clear();
      log("board_snapshot.loaded", "snapshot", closed.size + issues.size, bytes);
      return loaded;
    } catch (error) {
      const reason = error instanceof SnapshotRefusal ? error.reason : fd === undefined ? "open_failed" : "read_failed";
      log("board_snapshot.load_refused", "snapshot", 0, bytes, reason);
      return {};
    } finally {
      safeClose(io, fd);
    }
  };

  /** Certify the held data with its sidecar, or fall back to the data's own clock: never a later or foreign one. */
  const readObservation = (): string | undefined => {
    if (!dataIdentity || !state.closed) return headerObservedAt;
    let size: number;
    let isFile: boolean;
    try {
      ({ size, isFile } = io.stat(observationPath));
    } catch {
      // deliberate: no sidecar is the ordinary uncertified state of a legacy or freshly written snapshot.
      return headerObservedAt;
    }
    let fd: number | undefined;
    let bytes = 0;
    try {
      if (!isFile) throw new SnapshotRefusal("not_file");
      if (!Number.isSafeInteger(size) || size > OBSERVATION_MAX_BYTES) throw new SnapshotRefusal("oversized");
      fd = io.openRead(observationPath);
      // BACKSTOP: one sentinel byte past the bound refuses growth after the stat.
      const buffer = Buffer.alloc(OBSERVATION_MAX_BYTES + 1);
      for (;;) {
        const n = io.read(fd, buffer, bytes, buffer.length - bytes);
        if (!Number.isSafeInteger(n) || n < 0 || n > buffer.length - bytes) throw new SnapshotRefusal("read_failed");
        if (n === 0) break;
        bytes += n;
        if (bytes > OBSERVATION_MAX_BYTES) throw new SnapshotRefusal("oversized");
      }
      let value: Partial<ObservationRecord> & { schema?: unknown };
      try {
        value = JSON.parse(buffer.subarray(0, bytes).toString("utf8")) as typeof value;
      } catch {
        throw new SnapshotRefusal("invalid_json");
      }
      if (!value || typeof value !== "object") throw new SnapshotRefusal("invalid_schema");
      if (typeof value.schema === "number" && value.schema > OBSERVATION_SCHEMA) throw new SnapshotRefusal("future_version");
      if (value.type !== "board-snapshot-observation" || value.schema !== OBSERVATION_SCHEMA) throw new SnapshotRefusal("invalid_schema");
      if (value.repository !== repository) throw new SnapshotRefusal("wrong_repository");
      if (value.channel !== "closed") throw new SnapshotRefusal("wrong_channel");
      if (value.snapshot?.sha256 !== dataIdentity.sha256 || value.snapshot?.bytes !== dataIdentity.bytes) {
        throw new SnapshotRefusal("foreign_snapshot");
      }
      const observedMs = stampMs(value.observedAt);
      if (observedMs === undefined) throw new SnapshotRefusal("invalid_schema");
      if (observedMs > clock.now()) throw new SnapshotRefusal("future_observation");
      const floor = stampMs(headerObservedAt);
      if (floor !== undefined && observedMs < floor) throw new SnapshotRefusal("stale_observation");
      return value.observedAt;
    } catch (error) {
      const reason = error instanceof SnapshotRefusal ? error.reason : fd === undefined ? "open_failed" : "read_failed";
      log("board_snapshot.observation_refused", "closed", 0, bytes, reason);
      return headerObservedAt;
    } finally {
      safeClose(io, fd);
    }
  };

  const reobserve = (): SnapshotState => {
    const observedAt = readObservation();
    const { closedObservedAt: _previous, ...rest } = state;
    state = observedAt === undefined ? rest : { ...rest, closedObservedAt: observedAt };
    return state;
  };

  state = load();
  // The options live as long as this cache, so a `prior` left in them would keep every earlier copy of the board.
  if (readerOnly) readerOnly.prior = undefined;
  reobserve();

  /**
   * W1-T18789: remove the stage files of this repository that a dead writer left, once, at this cache's first commit.
   * OBSERVED 2026-12-24: 49 files, 2,319 MiB. Each writer removes only its own stage, and only if it lives to see the
   * failure. A writer that is still alive after a day loses nothing: its rename fails and its next commit writes again.
   */
  let stagesSwept = false;
  const sweepStaleStages = async (): Promise<void> => {
    if (stagesSwept) return;
    stagesSwept = true;
    const dir = dirname(path), prefix = `${basename(path, ".ndjson")}.`;
    let removed = 0, bytes = 0, failed = 0;
    const names = await fs.promises.readdir(dir).catch((error: unknown) => {
      // Before the first write there is no folder; any other failure is counted in the row.
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") failed += 1;
      return [] as string[];
    });
    for (const name of names) {
      if (!name.startsWith(prefix) || !STAGE_NAME.test(name.slice(prefix.length))) continue;
      const stage = join(dir, name);
      try {
        const st = await fs.promises.lstat(stage);
        if (!st.isFile() || clock.now() - st.mtimeMs < STALE_STAGE_MS) continue;
        await fs.promises.unlink(stage);
        removed += 1;
        bytes += st.size;
      } catch (error) {
        // Another cache of this repository may have removed or published it first; anything else is counted in the row.
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") failed += 1;
      }
    }
    if (removed > 0 || failed > 0) emit(STALE_STAGES_REMOVED_STEP, { repository, removed, bytes, failed });
  };

  /** A successful complete read that matched the held rows: persist WHEN it was seen, never the rows again. */
  const observeUnchangedClosed = (): void => {
    // W1-T13332: while a write is in flight or queued, the file on disk is not yet the held rows: certify nothing.
    if (!dataIdentity || !state.closed || writing || queued !== undefined) return;
    const rows = state.closed.size;
    const nowMs = clock.now();
    const prior = stampMs(state.closedObservedAt);
    // CADENCE: coalesced on the open snapshot's resave interval; a rolled-back clock never moves it backwards.
    if (prior !== undefined && !(nowMs - prior >= OPEN_SNAPSHOT_RESAVE_MS)) return;
    const observedAt = fixedClock(nowMs).iso();
    const record: ObservationRecord = { type: "board-snapshot-observation", schema: OBSERVATION_SCHEMA, repository,
      channel: "closed", snapshot: dataIdentity, observedAt };
    const body = Buffer.from(JSON.stringify(record), "utf8");
    const stage = `${observationPath}.tmp-${process.pid}-${randomUUID()}`;
    let fd: number | undefined;
    try {
      if (body.length > OBSERVATION_MAX_BYTES) throw new SnapshotRefusal("oversized");
      // Another collector can replace this file while this cache keeps its old rows. Do not publish an old certificate
      // over that collector's current one. The default IO supplies inode and mtime on every load and publication.
      if (heldFileVersion !== undefined && fileVersion(io.stat(path)) !== heldFileVersion) {
        state = { ...state, closedObservedAt: observedAt };
        return;
      }
      io.mkdir(dirname(observationPath), 0o700);
      fd = io.openWrite(stage, 0o600);
      writeFully(io, fd, body);
      io.fsync(fd);
      io.close(fd);
      fd = undefined;
      if (heldFileVersion !== undefined && fileVersion(io.stat(path)) !== heldFileVersion) {
        safeUnlink(io, stage);
        state = { ...state, closedObservedAt: observedAt };
        return;
      }
      io.rename(stage, observationPath);
      state = { ...state, closedObservedAt: observedAt };
    } catch (error) {
      safeClose(io, fd);
      safeUnlink(io, stage);
      const reason = error instanceof SnapshotRefusal ? error.reason : "write_failed";
      log("board_snapshot.observation_refused", "closed", rows, body.length, reason);
    }
  };

  // W1-T11266: each row's serialized line from the last commit, keyed by PR number or issue URL. Serve rewrote the
  // 43 MB file about 23 times an hour and stringified every row twice per rewrite, including the channel that did
  // not change. A row whose disk form is unchanged reuses its line; the bytes written are the same.
  const rowLines: Record<keyof SnapshotRows, RowLines> = loadedLines;
  // W1-T13665: the row maps rowLines describe. A channel the commit does not touch keeps its map, so its lines carry over.
  let linesState: Pick<SnapshotState, "closed" | "issues"> = { closed: state.closed, issues: state.issues };
  // W1-T13332: the write-behind queue: the one write in flight and the latest commit waiting behind it.
  const writeBehind = options.writeBehind ? (options.writeBehind === true ? writeSnapshotFileAsync : options.writeBehind.write ?? writeSnapshotFileAsync) : undefined;
  let writing = false;
  let queued: { lines: Buffer[]; bytes: number; channel: keyof SnapshotRows; rows: number; observedAt?: string } | undefined;
  // A write that failed: the next commit retries it, even an unchanged one, so the file cannot stay behind memory.
  let failed: typeof queued;
  const rowLine = (channel: keyof SnapshotRows, disk: DiskRow, next: RowLines): Buffer => {
    const key = diskKey(channel, disk);
    const held = rowLines[channel].get(key);
    // A closed row reaches here only when its disk row changed or no line was held, so its held line is never reused.
    const line = (held?.row !== undefined && sameFlatRow(held.row, disk) ? held.line : undefined) ?? lineBuffer({ type: channel, row: disk }, maxLineBytes);
    next.set(key, channel === "closed" ? closedEntry(keepLines ? line : undefined) : { row: disk, ...(keepLines ? { line } : {}) });
    return line;
  };

  /** W1-T13332: write queued commits one at a time until none waits; each publishes the latest committed rows. */
  const drainWrites = async (): Promise<void> => {
    writing = true;
    try {
      // Let the committing turn finish first: no write, fsync or rename runs on the caller's turn.
      await new Promise<void>((resolve) => setImmediate(resolve));
      for (let next = queued; next !== undefined; next = queued) {
        queued = undefined;
        const stage = `${path}.tmp-${process.pid}-${randomUUID()}`;
        const { bytes } = next;
        let sha256: string;
        try {
          const buffer = Buffer.concat(next.lines, bytes);
          sha256 = createHash("sha256").update(buffer).digest("hex");
          await writeBehind!(stage, path, [...snapshotChunks(buffer)]);
          heldFileVersion = fileVersion(io.stat(path));
        } catch (writeError) {
          // Carried, not erased: the refusal row below records it, and the next commit retries the write.
          void writeError;
          // A failed write never publishes: its stage file goes, and the earlier file stays as it was.
          await fs.promises.unlink(stage).catch((unlinkError: unknown) => {
            // Carried, not erased: a stage left by a failed write is best-effort cleanup; the refusal is logged below.
            void unlinkError;
          });
          log("board_snapshot.commit_refused", next.channel, next.rows, bytes, "write_failed");
          if (queued === undefined) failed = next;
          continue;
        }
        failed = undefined;
        // A replaced data file is a new identity: no earlier sidecar can certify it.
        dataIdentity = { sha256, bytes };
        headerObservedAt = next.observedAt;
        try {
          io.unlink(observationPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") log("board_snapshot.observation_refused", "closed", next.rows, 0, "write_failed");
        }
        log("board_snapshot.committed", next.channel, next.rows, bytes);
      }
    } finally {
      writing = false;
    }
  };

  const commit = (channel: keyof SnapshotRows, rows: readonly (BoardPrRest | BoardIssueRest)[]): boolean => {
    if (released) return false;
    let nextRows: Map<number, BoardPrRest> | Map<string, BoardIssueRest>;
    // W1-T13665: what the checks below learned, so the lines pass neither re-derives nor re-compares a row.
    const kept = new Set<RowKey>();
    const changed = new Map<number, ClosedDiskRow>();
    try {
      const retained = channel === "closed" ? state.issues : state.closed;
      if (rows.length + (retained?.size ?? 0) > maxRows) throw new SnapshotRefusal("row_limit");
      if (channel === "closed") {
        const closed = rows as readonly BoardPrRest[];
        const heldRows = state.closed;
        const next = new Map<number, BoardPrRest>();
        for (const row of closed) {
          // W1-T17584: a row equal, field for field, to the row this cache holds keeps the held object and its line, so an
          // unchanged row is neither projected, compared on disk, nor copied again.
          const current = heldRows?.get(row.number);
          if (current !== undefined && sameScalarFields(current, row) && rowLines.closed.has(row.number)) {
            kept.add(row.number);
            next.set(row.number, current);
            continue;
          }
          next.set(row.number, { ...row });
          const disk = closedForDisk(row);
          // W1-T13616: a row whose disk form equals the one last committed was validated then; check only what changed.
          if (current !== undefined && rowLines.closed.has(row.number) && sameFlatRow(closedForDisk(current), disk)) { kept.add(row.number); continue; }
          if (!isClosedDiskRow(disk, maxStringBytes)) throw new SnapshotRefusal("invalid_row");
          changed.set(row.number, disk);
        }
        nextRows = next;
      } else {
        const issues = rows as readonly BoardIssueRest[];
        for (const row of issues) {
          const held = rowLines.issues.get(row.url);
          if (held?.row !== undefined && sameFlatRow(held.row, row)) { kept.add(row.url); continue; }
          if (!isIssueRow(row, maxStringBytes)) throw new SnapshotRefusal("invalid_row");
        }
        nextRows = new Map(issues.map((row) => [row.url, { ...row }]));
      }
      if (nextRows.size !== rows.length) throw new SnapshotRefusal("duplicate_row");
    } catch (error) {
      const reason = error instanceof SnapshotRefusal ? error.reason : "invalid_row";
      log("board_snapshot.commit_refused", channel, rows.length, 0, reason);
      return false;
    }

    if (channel === "closed" ? sameVersions(state.closed, rows as readonly BoardPrRest[], prKey) : sameVersions(state.issues, rows as readonly BoardIssueRest[], issueKey)) {
      if (failed && !writing && queued === undefined) {
        queued = failed;
        failed = undefined;
        void drainWrites();
      }
      rollup?.snapshotUnchanged(channel);
      if (!unchangedWritten.has(channel)) {
        log("board_snapshot.unchanged", channel, rows.length, 0);
        unchangedWritten.add(channel);
      }
      if (channel === "closed") observeUnchangedClosed();
      return true;
    }

    const nextState: SnapshotState =
      channel === "closed"
        ? { ...state, closed: nextRows as Map<number, BoardPrRest>, closedObservedAt: clock.iso() }
        : { ...state, issues: nextRows as Map<string, BoardIssueRest> };
    const header: SnapshotHeader = {
      type: "board-snapshot",
      schema: SNAPSHOT_SCHEMA,
      repository,
      channels: {
        closed: { complete: nextState.closed !== undefined, count: nextState.closed?.size ?? 0,
          ...(nextState.closedObservedAt === undefined ? {} : { observedAt: nextState.closedObservedAt }) },
        issues: { complete: nextState.issues !== undefined, count: nextState.issues?.size ?? 0 },
      },
    };
    const footer: SnapshotFooter = {
      type: "complete",
      schema: SNAPSHOT_SCHEMA,
      repository,
      counts: { closed: nextState.closed?.size ?? 0, issues: nextState.issues?.size ?? 0 },
    };

    const nextLines: Record<keyof SnapshotRows, RowLines> = { closed: new Map(), issues: new Map() };
    /** The held line of a row known unchanged: one this commit checked, or one of a channel it does not touch. */
    const carriedLine = (lineChannel: keyof SnapshotRows, row: BoardPrRest | BoardIssueRest, rowsOf: ReadonlyMap<RowKey, unknown> | undefined,
      next: RowLines): Buffer | undefined => {
      const key = lineChannel === "issues" ? (row as BoardIssueRest).url : row.number;
      const known = lineChannel === channel ? kept.has(key) : rowsOf !== undefined && rowsOf === linesState[lineChannel];
      const held = known ? rowLines[lineChannel].get(key) : undefined;
      if (held === undefined) return undefined;
      next.set(key, held);
      return held.line ?? lineBuffer({ type: lineChannel, row: held.row ?? closedForDisk(row as BoardPrRest) }, maxLineBytes);
    };
    const records = function* (): Generator<Buffer> {
      yield lineBuffer(header, maxLineBytes);
      for (const row of nextState.closed?.values() ?? []) yield carriedLine("closed", row, nextState.closed, nextLines.closed) ??
        rowLine("closed", changed.get(row.number) ?? closedForDisk(row), nextLines.closed);
      for (const row of nextState.issues?.values() ?? []) yield carriedLine("issues", row, nextState.issues, nextLines.issues) ??
        rowLine("issues", row, nextLines.issues);
      yield lineBuffer(footer, maxLineBytes);
    };

    let expectedBytes = 0;
    const boundedRecords = function* (): Generator<Buffer> {
      for (const line of records()) {
        expectedBytes += line.length;
        if (expectedBytes > maxBytes) throw new SnapshotRefusal("oversized");
        yield line;
      }
    };

    if (writeBehind) {
      let lines: Buffer[];
      try {
        lines = [...boundedRecords()];
      } catch (error) {
        const reason = error instanceof SnapshotRefusal ? error.reason : "invalid_row";
        log("board_snapshot.commit_refused", channel, rows.length, expectedBytes, reason);
        return false;
      }
      // INVARIANT atomic-and-ordered: memory moves now; the file follows, latest commit last, via stage and rename.
      state = nextState;
      rowLines.closed = nextLines.closed;
      rowLines.issues = nextLines.issues;
      linesState = { closed: nextState.closed, issues: nextState.issues };
      queued = { lines, bytes: expectedBytes, channel, rows: rows.length, ...(nextState.closedObservedAt === undefined ? {} : { observedAt: nextState.closedObservedAt }) };
      if (!writing) void drainWrites();
      return true;
    }

    const stage = `${path}.tmp-${process.pid}-${randomUUID()}`;
    let fd: number | undefined;
    let writtenBytes = 0;
    try {
      const lines = [...boundedRecords()];
      const buffer = Buffer.concat(lines, expectedBytes);
      io.mkdir(dirname(path), 0o700);
      fd = io.openWrite(stage, 0o600);
      for (const chunk of snapshotChunks(buffer)) {
        writeFully(io, fd, chunk);
        writtenBytes += chunk.length;
      }
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      io.fsync(fd);
      io.close(fd);
      fd = undefined;
      const publishedVersion = fileVersion(io.stat(stage));
      io.rename(stage, path);
      heldFileVersion = publishedVersion;
      state = nextState;
      rowLines.closed = nextLines.closed;
      rowLines.issues = nextLines.issues;
      linesState = { closed: nextState.closed, issues: nextState.issues };
      // A replaced data file is a new identity: no earlier sidecar can certify it.
      dataIdentity = { sha256, bytes: writtenBytes };
      headerObservedAt = nextState.closedObservedAt;
      // Retire the stale sidecar only after the replacement is published; a failed publication keeps it.
      try {
        io.unlink(observationPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          log("board_snapshot.observation_refused", "closed", rows.length, 0, "write_failed");
        }
      }
      log("board_snapshot.committed", channel, rows.length, writtenBytes);
      return true;
    } catch (error) {
      safeClose(io, fd);
      safeUnlink(io, stage);
      const reason = error instanceof SnapshotRefusal ? error.reason : "write_failed";
      log("board_snapshot.commit_refused", channel, rows.length, reason === "write_failed" ? writtenBytes : expectedBytes, reason);
      return false;
    }
  };

  let openSaved: { key: string; atMs: number } | undefined;
  const commitOpen = (rows: readonly BoardPrRest[], fetchedAtMs: number): boolean => {
    if (released) return false;
    const key = rows.map((row) => `${row.number}:${row.updatedAt}:${row.headRefOid}`).sort().join(",");
    if (openSaved?.key === key && fetchedAtMs - openSaved.atMs < OPEN_SNAPSHOT_RESAVE_MS) return true;
    const openRows = rows.filter((row) => row.state === "OPEN");
    const body = Buffer.from(JSON.stringify({ type: "board-open-snapshot", schema: OPEN_SNAPSHOT_SCHEMA, repository,
      savedAt: fixedClock(fetchedAtMs).iso(), rows: openRows }), "utf8");
    const openPath = boardOpenSnapshotPath(root, owner, repo);
    if (body.length > maxBytes || !openRows.every((row) => isOpenDiskRow(row, maxStringBytes))) {
      log("board_snapshot.commit_refused", "open", rows.length, body.length, body.length > maxBytes ? "oversized" : "invalid_row");
      return false;
    }
    const stage = `${openPath}.tmp-${process.pid}-${randomUUID()}`;
    let fd: number | undefined;
    try {
      io.mkdir(dirname(openPath), 0o700);
      fd = io.openWrite(stage, 0o600);
      writeFully(io, fd, body);
      io.fsync(fd);
      io.close(fd);
      fd = undefined;
      io.rename(stage, openPath);
      openSaved = { key, atMs: fetchedAtMs };
      log("board_snapshot.committed", "open", openRows.length, body.length);
      return true;
    } catch {
      safeClose(io, fd);
      safeUnlink(io, stage);
      log("board_snapshot.commit_refused", "open", rows.length, 0, "write_failed");
      return false;
    }
  };

  let collectionSuccessAt = state.closedObservedAt ?? null;
  let digestRows: ReadonlyMap<number, BoardPrRest> | undefined;
  let rowsDigest: string | null = null;
  // W1-T13616/W1-T13665: each closed row's hash as the last digest took it, so a digest after a few changed rows hashes only those.
  const digestJson = new Map<number, { hash: string; source: BoardPrRest }>();
  const cache: BoardSnapshotCache = {
    recordClosedAttempt(outcome) {
      if (released) return;
      const at = clock.iso(), complete = outcome.ok && outcome.truncated !== true && outcome.persisted === true && state.closed !== undefined;
      if (complete) collectionSuccessAt = at;
      const current = state.closed;
      if (current && current !== digestRows) {
        const prior = digestRows;
        const rows = [...current.values()];
        // A row can disappear and return with changed disk fields within a timestamp's precision.
        if (!prior || !sameVersions(prior, rows, prKey) || rows.some((row) => {
          const held = prior.get(row.number)!;
          return held !== row && !sameFlatRow(closedForDisk(held), closedForDisk(row));
        })) {
          rowsDigest = boardClosedRowsDigest(rows, digestJson);
          for (const number of digestJson.keys()) if (!current.has(number)) digestJson.delete(number);
        }
        digestRows = current;
      }
      const receipt: BoardClosedCollectionReceipt = { version: 2, repository, lastAttemptAt: at, lastSuccessAt: collectionSuccessAt,
        state: complete ? "complete" : outcome.ok && outcome.truncated ? "partial" : "unavailable",
        reason: complete ? null : !outcome.ok ? "fetch_failed" : outcome.truncated ? "truncated" : "snapshot_unavailable", rowsDigest };
      const target = boardClosedCollectionPath(root, owner, repo), stage = `${target}.tmp-${process.pid}-${randomUUID()}`;
      let fd: number | undefined;
      try {
        io.mkdir(dirname(target), 0o700); fd = io.openWrite(stage, 0o600);
        writeFully(io, fd, Buffer.from(JSON.stringify(receipt))); io.fsync(fd); io.close(fd); fd = undefined;
        io.rename(stage, target);
      } catch {
        safeClose(io, fd); safeUnlink(io, stage);
        emit("board_snapshot.collection_receipt_failed", { repository, channel: "closed", reason: "write_failed" });
      }
    },
    commitOpen,
    release() {
      if (writing || queued !== undefined || failed !== undefined) return false;
      released = true;
      state = {};
      linesState = {};
      rowLines.closed.clear();
      rowLines.issues.clear();
      digestRows = undefined;
      digestJson.clear();
      rowsDigest = null;
      reobservers.delete(cache);
      return true;
    },
    rows: () => state,
    closedSeed() {
      return state.closed ? new Map([...state.closed].map(([number, row]) => [number, { ...row }])) : undefined;
    },
    issueSeed() {
      return state.issues ? new Map([...state.issues].map(([url, row]) => [url, { ...row }])) : undefined;
    },
    commitClosed(rows) {
      if (released) return false;
      void sweepStaleStages();
      return commit("closed", rows);
    },
    commitIssues(rows) {
      if (released) return false;
      void sweepStaleStages();
      return commit("issues", rows);
    },
  };
  reobservers.set(cache, reobserve);
  return cache;
}

interface SnapshotRows {
  closed: BoardPrRest;
  issues: BoardIssueRest;
}
interface SnapshotReasons {
  missing: never;
  not_file: never;
  oversized: never;
  open_failed: never;
  read_failed: never;
  line_too_large: never;
  invalid_json: never;
  invalid_schema: never;
  future_version: never;
  wrong_repository: never;
  partial: never;
  row_limit: never;
  invalid_row: never;
  duplicate_row: never;
  count_mismatch: never;
  write_failed: never;
  wrong_channel: never;
  foreign_snapshot: never;
  future_observation: never;
  stale_observation: never;
}

export interface BoardSnapshotIo {
  stat(path: string): { size: number; isFile: boolean; mtimeMs?: number; ino?: number };
  mkdir(path: string, mode: number): void;
  openRead(path: string): number;
  openWrite(path: string, mode: number): number;
  read(fd: number, buffer: Buffer, offset: number, length: number): number;
  write(fd: number, buffer: Buffer, offset: number, length: number): number;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
}

export interface BoardSnapshotCache {
  /** Retire this cache and release its row references, preserving maps already returned to callers.
   * Returns false while a write is in flight, queued or awaiting retry; after success no further writes are accepted. */
  release?(): boolean;
  recordClosedAttempt?(outcome: { ok: boolean; truncated?: boolean; persisted?: boolean }): void;
  closedSeed(): Map<number, BoardPrRest> | undefined;
  /** W1-T14998: keyed by issue URL — the rows span every repository escalations are filed in. */
  issueSeed(): Map<string, BoardIssueRest> | undefined;
  commitClosed(rows: readonly BoardPrRest[]): boolean;
  commitIssues(rows: readonly BoardIssueRest[]): boolean;
  commitOpen?(rows: readonly BoardPrRest[], fetchedAtMs: number): boolean;
  rows?(): SharedBoardSnapshotRows;
}

export interface SharedBoardSnapshotRows {
  readonly closed?: ReadonlyMap<number, BoardPrRest>;
  readonly closedObservedAt?: string;
  readonly issues?: ReadonlyMap<string, BoardIssueRest>;
}

/** One parse per file identity (inode, mtime, size; no mtime, no reuse), shared read-only by every caller in the thread (E33).
 *  W1-T8912: a changed observation sidecar alone is re-validated against the held content identity; history is not re-parsed. */
export interface BoardSnapshotReader {
  (root: string, owner: string, repo: string): SharedBoardSnapshotRows;
  /** W1-T18665: gives back every file's rows that no reader keeps; rows still kept are answered again, not parsed again. */
  release(): void;
}

export function createBoardSnapshotReader(options: SnapshotOptions = {}): BoardSnapshotReader {
  const io = options.io ?? defaultIo;
  type Held = { identity: string; observation: string | undefined; cache: BoardSnapshotCache; rows: SharedBoardSnapshotRows };
  const held = new Map<string, Held>();
  const idle = new Map<string, WeakRef<Held>>();
  /** The rows keep their entry, and with it the file's identity, for as long as a reader keeps the rows. */
  const entryOf = new WeakMap<SharedBoardSnapshotRows, Held>();
  const identityOf = (path: string): string | undefined => {
    try {
      const st = io.stat(path);
      return st.mtimeMs === undefined ? undefined : `${st.ino ?? "-"}:${st.mtimeMs}:${st.size}`;
    } catch {
      // deliberate: an absent file is an identity of its own; the load below logs a lost file's refusal with its reason.
      return "missing";
    }
  };
  const read = (root: string, owner: string, repo: string): SharedBoardSnapshotRows => {
    const path = boardSnapshotPath(root, owner, repo);
    const identity = identityOf(path);
    const observation = identityOf(boardObservationPath(root, owner, repo));
    const hit = held.get(path) ?? idle.get(path)?.deref();
    if (idle.delete(path) && hit) held.set(path, hit);
    if (hit && hit.identity === identity) {
      if (observation === undefined || hit.observation !== observation) {
        hit.rows = reobservers.get(hit.cache)!();
        hit.observation = observation;
      }
      return hit.rows;
    }
    const cache = createBoardSnapshotCache(root, owner, repo, { ...options, readerOnly: { prior: hit?.rows } });
    const rows = cache.rows!();
    if (identity === undefined) held.delete(path);
    else held.set(path, { identity, observation, cache, rows });
    return rows;
  };
  const release = (): void => {
    for (const [path, entry] of held) {
      entryOf.set(entry.rows, entry);
      idle.set(path, new WeakRef(entry));
    }
    held.clear();
  };
  return Object.assign(read, { release });
}

/** One saved board file's rows merged at or after an instant, or why the file could not be read. */
export type RecentMergedRows =
  | { ok: true; rows: ClosedDiskRow[]; content: SnapshotIdentity; savedAt?: string }
  | { ok: false; reason: string };

const MERGED_AT_KEY = Buffer.from('"mergedAt":"');
const ISO_STAMP_BYTES = 24;

/** What {@link readRecentMergedRows} depends on besides `sinceIso`: the data file's identity and its sidecar's. */
export function recentMergedRowsIdentity(root: string, owner: string, repo: string): { rows: string; observation: string } {
  const of = (path: string): string => {
    const st = fs.statSync(path, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.mtimeMs}:${st.size}` : "missing";
  };
  return { rows: of(boardSnapshotPath(root, owner, repo)), observation: of(boardObservationPath(root, owner, repo)) };
}

/**
 * W1-T19199: the pull requests merged at or after `sinceIso`, whole text included, for a reader that keeps a few fields of a
 * few days. It passes over the file one chunk at a time and parses only the lines it returns, so the thread never holds the
 * other rows (24,892 of them, 103 MiB of text, on 2026-12-25). An unescaped `"mergedAt":"` cannot occur inside a JSON
 * string, so the row's own stamp is the only match. A file whose header, footer or counts do not agree is refused whole.
 */
export function readRecentMergedRows(root: string, owner: string, repo: string, sinceIso: string): RecentMergedRows {
  const repository = `${owner}/${repo}`;
  const rows: ClosedDiskRow[] = [];
  const digest = createHash("sha256");
  let fd: number | undefined;
  let header: SnapshotHeader | undefined;
  let footer: SnapshotFooter | undefined;
  let bytes = 0;
  let lines = 0;
  const consume = (line: Buffer): void => {
    if (line.length > DEFAULT_MAX_LINE_BYTES) throw new SnapshotRefusal("line_too_large");
    if (!header) {
      header = parseHeader(JSON.parse(line.toString("utf8")), repository);
      return;
    }
    if (footer) throw new SnapshotRefusal("partial");
    if (line.indexOf('{"type":"complete"') === 0) {
      footer = parseFooter(JSON.parse(line.toString("utf8")), repository);
      return;
    }
    lines += 1;
    const at = line.indexOf(MERGED_AT_KEY);
    if (at < 0 || line.toString("latin1", at + MERGED_AT_KEY.length, at + MERGED_AT_KEY.length + ISO_STAMP_BYTES) < sinceIso) return;
    const record = JSON.parse(line.toString("utf8")) as { type?: unknown; row?: unknown };
    if (record.type !== "closed") return;
    if (!isClosedDiskRow(record.row, DEFAULT_MAX_LINE_BYTES)) throw new SnapshotRefusal("invalid_row");
    if (record.row.state === "MERGED") rows.push(record.row);
  };
  try {
    fd = fs.openSync(boardSnapshotPath(root, owner, repo), "r");
    // One buffer for the whole pass: a line cut by a chunk's end moves to the front, so the pass leaves no garbage per chunk.
    const buffer = Buffer.allocUnsafe(DEFAULT_MAX_LINE_BYTES + READ_CHUNK_BYTES);
    let held = 0;
    for (let n = fs.readSync(fd, buffer, held, READ_CHUNK_BYTES, null); n > 0; n = fs.readSync(fd, buffer, held, READ_CHUNK_BYTES, null)) {
      bytes += n;
      if (bytes > DEFAULT_MAX_BYTES) throw new SnapshotRefusal("oversized");
      const filled = buffer.subarray(0, held + n);
      digest.update(filled.subarray(held));
      let start = 0;
      for (let end = filled.indexOf(0x0a, held); end >= 0; end = filled.indexOf(0x0a, start)) {
        consume(filled.subarray(start, end));
        start = end + 1;
      }
      held = filled.length - start;
      if (held > DEFAULT_MAX_LINE_BYTES) throw new SnapshotRefusal("line_too_large");
      buffer.copyWithin(0, start, filled.length);
    }
    if (held > 0 || !header || !footer) throw new SnapshotRefusal("partial");
    if (!header.channels.closed.complete) return { ok: false, reason: "the saved pull requests hold no complete closed list" };
    if (footer.counts.closed + footer.counts.issues !== lines || header.channels.closed.count !== footer.counts.closed) throw new SnapshotRefusal("count_mismatch");
    const savedAt = header.channels.closed.observedAt;
    return { ok: true, rows, content: { sha256: digest.digest("hex"), bytes }, ...(stampMs(savedAt) === undefined ? {} : { savedAt }) };
  } catch (error) {
    const code = error instanceof SnapshotRefusal ? error.reason : (error as NodeJS.ErrnoException).code ?? "invalid data";
    return { ok: false, reason: `the saved pull requests cannot be read (${code})` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** When the closed list with exactly this content was last seen unchanged, by its sidecar; undefined when none says so. */
export function recentMergedRowsObservedAt(root: string, owner: string, repo: string, data: SnapshotIdentity): string | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(boardObservationPath(root, owner, repo), "utf8")) as Partial<ObservationRecord>;
    return value.repository === `${owner}/${repo}` && value.channel === "closed" && value.snapshot?.sha256 === data.sha256 &&
      value.snapshot.bytes === data.bytes && stampMs(value.observedAt) !== undefined ? value.observedAt : undefined;
  } catch {
    // deliberate: no sidecar, or one mid-write, leaves the data file's own clock, which is never later than the truth.
    return undefined;
  }
}

interface SnapshotOptions {
  clock?: Clock;
  io?: BoardSnapshotIo;
  log?: (event: string, extra?: Record<string, unknown>) => void;
  bounds?: { maxBytes?: number; maxRows?: number; maxLineBytes?: number };
  /**
   * W1-T13332: write a committed collection behind the caller. The rows are committed in memory at once and the
   * file write, fsync and rename run later through {@link writeSnapshotFileAsync} (libuv's thread pool), one in flight
   * per cache, the latest commit replacing any queued one. Serve sets it: its board pass runs on the request loop.
   */
  writeBehind?: boolean | { write?: (stage: string, path: string, buffers: readonly Buffer[]) => Promise<void> };
  /**
   * W1-T18903: the load is for a thread that reads the board and never commits. It keeps no line bytes, which only a commit
   * reuses, and a row that is the same as in `prior` stays the object the thread already holds, so a changed file adds
   * its changed rows and not a second copy of every row. A closed row keeps part of its text ({@link boardReaderRow}). The load takes `prior` out again.
   */
  readerOnly?: { prior?: SharedBoardSnapshotRows };
}

/**
 * W1-T13332: the asynchronous stage-write-fsync-rename of one snapshot file: `stage` is created exclusively (0o600),
 * every buffer is written in order, the file is fsynced and closed, then renamed over `path`. A failure removes the
 * stage file and rejects, leaving `path` as it was.
 */
export async function writeSnapshotFileAsync(stage: string, path: string, buffers: readonly Buffer[]): Promise<void> {
  await fs.promises.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const handle = await fs.promises.open(stage, "wx", 0o600);
  try {
    for (const buffer of buffers) {
      let offset = 0;
      while (offset < buffer.length) offset += (await handle.write(buffer, offset, buffer.length - offset)).bytesWritten;
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch((closeError: unknown) => {
      // Carried, not erased: the write's own error is rethrown below; a close failure after it adds nothing.
      void closeError;
    });
    await fs.promises.unlink(stage).catch((unlinkError: unknown) => {
      // Carried, not erased: the stage file is best-effort cleanup; the write's error is rethrown below.
      void unlinkError;
    });
    throw error;
  }
  await handle.close();
  try {
    await fs.promises.rename(stage, path);
  } catch (error) {
    await fs.promises.unlink(stage).catch((unlinkError: unknown) => {
      // Carried, not erased: the stage file is best-effort cleanup; the rename's error is rethrown below.
      void unlinkError;
    });
    throw error;
  }
}

interface SnapshotHeader {
  type: "board-snapshot";
  schema: number;
  repository: string;
  channels: {
    closed: { complete: boolean; count: number; observedAt?: string };
    issues: { complete: boolean; count: number };
  };
}

interface SnapshotFooter {
  type: "complete";
  schema: number;
  repository: string;
  counts: { closed: number; issues: number };
}

interface ClosedDiskRow {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  body: string;
  title: string;
  updatedAt: string;
  createdAt?: string;
  mergedAt?: string;
  authorLogin?: string;
  authorType?: string;
}

interface SnapshotIdentity {
  sha256: string;
  bytes: number;
}

interface ObservationRecord {
  type: "board-snapshot-observation";
  schema: number;
  repository: string;
  channel: "closed";
  snapshot: SnapshotIdentity;
  observedAt: string;
}

interface SnapshotState {
  closed?: Map<number, BoardPrRest>;
  closedObservedAt?: string;
  issues?: Map<string, BoardIssueRest>;
}
