/**
 * W1-T15785 — Phase 0 of moving old ledger archives to Azure Blob cold storage. NOTHING MOVES HERE.
 *
 * `<stateDir>/ledger-cold/index.ndjson` holds one row per archive moved off the host. This module reads it,
 * decides whether a union read's window reaches the archives it names, and records shadow evidence: which
 * call sites a move WOULD reach, before any archive leaves the host. It imports only `node:fs`, `node:path` and
 * the Clock port, so no read it serves can spawn a process or open a socket.
 */
import { appendFileSync, readFileSync as nodeReadFileSync } from "node:fs";
import { basename, join } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";

export const LEDGER_COLD_DIRNAME = "ledger-cold";
/** W1-T16507: an index row for a compaction source copy from `ledger-superseded/`, which no union read reads. */
export const LEDGER_COLD_SUPERSEDED_KIND = "superseded";

export interface LedgerColdIndexEntry {
  archive: string;
  last_ts: string;
  bytes?: number;
  sha256?: string;
  first_ts?: string;
  blob?: string;
  tier?: string;
  moved_at?: string;
  kind?: string;
}

/** Exactly one of three answers: no index, a parsed index, or an index no reader may trust. */
export type LedgerColdIndexRead =
  | { state: "absent" }
  | { state: "read"; entries: LedgerColdIndexEntry[]; throughTs?: string }
  | { state: "unreadable"; reason: string };

/** What a reaching read is told: how many archives it skipped and through when, or why the index is untrusted.
 *  `openLedgerUnion` passes it to `onColdExcluded` at most once per read, `auditLedgerUnion` then refuses (`ok`
 *  false, as for an unread archive), and the raw, record and resolve reads carry it as `coldExcluded`. A state
 *  directory with no `ledger-cold` entry leaves `cold` unset, so its readers never touch a cold path. */
export interface LedgerColdExcluded {
  count: number;
  throughTs?: string;
  unreadable?: string;
}

export function ledgerColdIndexPath(stateDir: string): string {
  return join(stateDir, LEDGER_COLD_DIRNAME, "index.ndjson");
}

export function ledgerColdShadowCutoffPath(stateDir: string): string {
  return join(stateDir, LEDGER_COLD_DIRNAME, "shadow-cutoff.json");
}

export function ledgerColdWouldExcludePath(stateDir: string): string {
  return join(stateDir, LEDGER_COLD_DIRNAME, "would-exclude.ndjson");
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Each index's last bytes and the answer they gave. Every ledger listing reads the index, and it changes only when an archive
 *  moves, so equal bytes give the same answer without a parse. Callers share the answer and change nothing in it. */
const keptIndexes = new Map<string, { bytes: Buffer; read: LedgerColdIndexRead }>();

/** A row missing `archive` or a parseable `last_ts` makes the WHOLE index unreadable: never skipped silently. */
export function readLedgerColdIndex(
  stateDir: string,
  fs: { readFileSync: (path: string) => Buffer } = { readFileSync: (path) => nodeReadFileSync(path) },
): LedgerColdIndexRead {
  const path = ledgerColdIndexPath(stateDir);
  let bytes: Buffer;
  try {
    bytes = Buffer.from(fs.readFileSync(path));
  } catch (error) {
    if (isEnoent(error)) return { state: "absent" };
    return { state: "unreadable", reason: `index read failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  const kept = keptIndexes.get(path);
  if (kept?.bytes.equals(bytes)) return kept.read;
  const read = parseLedgerColdIndex(bytes.toString("utf8"));
  keptIndexes.set(path, { bytes, read });
  return read;
}

function parseLedgerColdIndex(text: string): LedgerColdIndexRead {
  const entries: LedgerColdIndexEntry[] = [];
  let throughMs = Number.NEGATIVE_INFINITY;
  let throughTs: string | undefined;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      // deliberate: a torn index row is reported as an unreadable index, which every reaching read then names.
      return { state: "unreadable", reason: `index row ${i + 1} is not JSON` };
    }
    const r = row as Record<string, unknown> | null;
    const lastMs = typeof r?.last_ts === "string" ? Date.parse(r.last_ts) : Number.NaN;
    if (r === null || typeof r !== "object" || Array.isArray(r) || typeof r.archive !== "string" || r.archive === "" ||
      !Number.isFinite(lastMs)) {
      return { state: "unreadable", reason: `index row ${i + 1} lacks archive or last_ts` };
    }
    entries.push(r as unknown as LedgerColdIndexEntry);
    if (r.kind === LEDGER_COLD_SUPERSEDED_KIND) continue;
    if (lastMs > throughMs) { throughMs = lastMs; throughTs = r.last_ts as string; }
  }
  return throughTs === undefined ? { state: "read", entries } : { state: "read", entries, throughTs };
}

/** The archives a read with window start `minimumTs` (undefined: full history) would miss, or undefined. */
export function ledgerColdReach(cold: LedgerColdIndexRead | undefined, minimumTs: number | undefined): LedgerColdExcluded | undefined {
  if (cold === undefined || cold.state === "absent") return undefined;
  if (cold.state === "unreadable") return { count: 0, unreadable: cold.reason };
  const archives = coldArchiveEntries(cold);
  if (archives.length === 0 || cold.throughTs === undefined) return undefined;
  if (minimumTs !== undefined && minimumTs > Date.parse(cold.throughTs)) return undefined;
  return { count: archives.length, throughTs: cold.throughTs };
}

/** The index rows a union read could miss: every row but a superseded copy's. */
function coldArchiveEntries(cold: { entries: LedgerColdIndexEntry[] }): LedgerColdIndexEntry[] {
  return cold.entries.filter((e) => e.kind !== LEDGER_COLD_SUPERSEDED_KIND);
}

/** The superseded copies the index holds off the host, by file name; empty when it holds none or cannot be read. */
export function readLedgerColdSupersededNames(
  stateDir: string,
  fs: { readFileSync: (path: string) => Buffer } = { readFileSync: (path) => nodeReadFileSync(path) },
): Set<string> {
  const cold = readLedgerColdIndex(stateDir, fs);
  if (cold.state !== "read") return new Set();
  return new Set(cold.entries.filter((e) => e.kind === LEDGER_COLD_SUPERSEDED_KIND).map((e) => e.archive));
}

/** A rotation's cut time from its name, as `rotationStampIso` in ledger-union.ts reads it (no import: no cycle). */
function rotationStamp(name: string): string | undefined {
  const m = /^ledger\.(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.ndjson(?:\.gz)?$/.exec(name);
  return m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z` : undefined;
}

/**
 * The stamp of the newest archive in the SHORTEST oldest-first prefix whose removal brings the summed bytes to or
 * under `maxArchiveBytes`; undefined when the corpus is already under.
 */
export function shadowColdCutoff(
  rotations: ReadonlyArray<{ name: string; bytes: number }>,
  maxArchiveBytes: number,
  stampOf: (name: string) => string | undefined = rotationStamp,
): string | undefined {
  const ordered = [...rotations].filter((r) => stampOf(r.name) !== undefined)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  let total = rotations.reduce((sum, r) => sum + r.bytes, 0);
  if (total <= maxArchiveBytes) return undefined;
  for (const r of ordered) {
    total -= r.bytes;
    if (total <= maxArchiveBytes) return stampOf(r.name);
  }
  return undefined;
}

/** The hypothetical cutoff, written on each compaction check through the caller's atomic `write`. Shadow only:
 *  nothing moves. False when the write failed, which never fails the check that called it. */
export function writeLedgerColdShadowCutoff(
  stateDir: string,
  rotations: ReadonlyArray<{ name: string; bytes: number }>,
  maxArchiveBytes: number,
  clock: Clock,
  write: (path: string, content: string) => void,
): boolean {
  const cutoff = shadowColdCutoff(rotations, maxArchiveBytes);
  try {
    write(ledgerColdShadowCutoffPath(stateDir), `${JSON.stringify({ cutoff_ts: cutoff ?? null, computed_at: clock.iso() })}\n`);
    return true;
  } catch {
    // deliberate: shadow evidence never fails the compaction check; false tells the caller the write did not land.
    return false;
  }
}

/** In-process shadow counters: `appendFailures` counts would-exclude lines that could not be written. */
export const ledgerColdShadowStats = { appendFailures: 0 };
const recordedSiteHours = new Set<string>();

/** The union reader's own frames, by function name: in a bundled child (keepNames) every module shares one file, so
 *  the file filter alone stops at `noteLedgerColdReach` itself (host, 2026-12-03: 96 of 627 shadow lines). */
const UNION_FRAME_NAME = /^(?:async )?(?:Object\.)?(?:noteLedgerColdReach|openLedgerUnion|auditLedgerUnion|readLedgerUnion\w*|resolveLedgerUnion\w*|ledgerRowsFor\w*|reader|readOnce)(?:\.next)?$/;

/** The first stack frame outside the union reader and this module, as `function file:line`. An `async ` prefix is
 *  dropped: a caller's synchronous first pass and its resumed later passes are one site. */
export function ledgerColdCallSite(stack: string | undefined): string {
  for (const frame of (stack ?? "").split("\n").slice(1)) {
    const text = frame.trim().replace(/^at /, "");
    if (/ledger-union\.[cm]?[jt]s|ledger-cold-index\.[cm]?[jt]s|node:internal|^new Promise|<anonymous>\)?$/.test(text)) continue;
    const located = /^(?:(.*?) \()?(?:file:\/\/)?([^()]*?):(\d+):\d+\)?$/.exec(text);
    if (!located) return text;
    if (located[1] !== undefined && UNION_FRAME_NAME.test(located[1])) continue;
    const fn = located[1] ? `${located[1].replace(/^async /, "")} ` : "";
    return `${fn}${basename(located[2]!)}:${located[3]}`;
  }
  return "unknown";
}

function shadowCutoffTs(stateDir: string, readFileSync: (path: string) => Buffer): string | undefined {
  try {
    const raw: unknown = JSON.parse(Buffer.from(readFileSync(ledgerColdShadowCutoffPath(stateDir))).toString("utf8"));
    const cutoff = (raw as { cutoff_ts?: unknown } | null)?.cutoff_ts;
    return typeof cutoff === "string" && Number.isFinite(Date.parse(cutoff)) ? cutoff : undefined;
  } catch {
    // deliberate: shadow evidence is advisory; no readable cutoff means no shadow line, never a reader failure.
    return undefined;
  }
}

/**
 * The one entry point every union reader calls after listing its corpus. Returns what the read must be told about
 * cold archives, and — while no archive is cold — appends one shadow line per call site per hour per process when
 * the read's window reaches the hypothetical cutoff the compaction check last wrote. Never throws into the reader.
 */
export function noteLedgerColdReach(
  stateDir: string,
  cold: LedgerColdIndexRead | undefined,
  minimumTs: number | undefined,
  clock: Clock = systemClock,
): LedgerColdExcluded | undefined {
  const reach = ledgerColdReach(cold, minimumTs);
  if (cold === undefined || reach !== undefined) return reach;
  if (cold.state === "read" && coldArchiveEntries(cold).length > 0) return undefined;
  // The shadow file is the host's own advisory state, read with the real file system, never a reader's fake.
  const cutoffTs = shadowCutoffTs(stateDir, (path) => nodeReadFileSync(path));
  if (cutoffTs === undefined || (minimumTs !== undefined && minimumTs > Date.parse(cutoffTs))) return undefined;
  const site = ledgerColdCallSite(new Error().stack);
  const hour = clock.iso().slice(0, 13);
  const key = `${stateDir}\u0000${site}\u0000${hour}`;
  if (recordedSiteHours.has(key)) return undefined;
  recordedSiteHours.add(key);
  const line = JSON.stringify({
    site, since_ts: minimumTs === undefined ? null : fixedClock(minimumTs).iso(), cutoff_ts: cutoffTs, pid: process.pid, hour,
  });
  try {
    appendFileSync(ledgerColdWouldExcludePath(stateDir), `${line}\n`);
  } catch {
    // deliberate: a failed shadow append is counted for the test and the operator, never thrown into the reader.
    ledgerColdShadowStats.appendFailures += 1;
  }
  return undefined;
}

/** For a test only: forget which (site, hour) pairs this process already recorded. */
export function resetLedgerColdShadowForTest(): void {
  recordedSiteHours.clear();
  ledgerColdShadowStats.appendFailures = 0;
}
