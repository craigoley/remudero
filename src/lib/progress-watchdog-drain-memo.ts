/**
 * lib/progress-watchdog-drain-memo.ts — W1-T14920: THE WATCHDOG'S DRAIN READ PARSES EACH ROTATION ONCE.
 *
 * `rmd progress-watchdog --json` derives drainWaitS (W1-T11320) from every implement.done, fix.done, verdict,
 * run.freshness_handoff and worker.recycle_yield row the ledger holds. Read with no `since` bound, the union
 * gunzipped every rotation on every 5-minute host watchdog tick: 275 rotations (1.2 GB compressed) on core,
 * about 110 s of CPU per tick (measured 2026-11-26). A rotation is written once, so its matching rows never
 * change: this file keeps them, per rotation path, with the rotation's size and mtime, and answers a matching
 * rotation without reading it. The live ledger is still read every time, and the union's own filters and dedupe
 * apply to the remembered rows, so the rows returned equal a whole read.
 *
 * W1-T18334: A PASS THAT IS STOPPED KEEPS WHAT IT READ. The launcher ends the verb after 120 s and the memo was
 * written only at the end, so on 2026-12-23 a new memo version left core with no verdict from 10:24Z: every tick
 * read the same archives and was stopped. The memo is now saved every {@link DRAIN_MEMO_SAVE_EVERY_MS} of a pass,
 * and a caller with a deadline gets its rows with the count of archives still unread.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  readLedgerUnionRecordsSync,
  realLedgerFs,
  type LedgerCorpusEntry,
  type LedgerGrepFsDeps,
  type LedgerRotationRecords,
} from "./ledger-union.js";
import { writeAtomic } from "./fs-race-safe.js";

/** The steps the drain wait reads (src/lib/deployer.ts readImplementDurationsMs, readFixRoundDurationsMs and readDrainWaitLanes). */
export const PROGRESS_WATCHDOG_DRAIN_STEPS = Object.freeze(["implement.done", "fix.done", "verdict", "run.freshness_handoff", "worker.recycle_yield"]);
/** The memo file, beside the ledger. Bump {@link DRAIN_MEMO_VERSION} when the steps or the row shape change. */
export const DRAIN_MEMO_FILENAME = "progress-watchdog-drain-rotations.json";
export const DRAIN_MEMO_VERSION = "w1-t18169.1";

/** bound kind: physical — a stopped pass repeats at most this much reading; one save of core's 25 MB memo takes about 0.3 s. */
export const DRAIN_MEMO_SAVE_EVERY_MS = 5_000;
/** bound kind: physical — the launcher ends `rmd progress-watchdog` 120 s after it starts (install-host-units.sh
 *  read_progress_verdict). From half of that on, a pass takes no more than one unread archive, so the verdict is printed. */
export const DRAIN_READ_STOP_AFTER_MS = 60_000;

/** When a pass stops taking on unread archives. `nowMs` and `stopAtMs` share one clock. */
export interface DrainReadDeadline { nowMs: () => number; stopAtMs: number }
export interface ProgressWatchdogDrainRead {
  rows: Array<Record<string, unknown>>;
  /** Archives left for the next pass because the deadline came first. Above 0, `rows` is not the whole history. */
  unreadArchives: number;
}

interface DrainMemoEntry { size: number; mtimeMs: number; torn: number; rows: Array<Record<string, unknown>> }
interface DrainMemoFile { version: string; steps: string[]; entries: Record<string, DrainMemoEntry> }

function loadMemo(path: string, read: (path: string) => string): Record<string, DrainMemoEntry> {
  try {
    const parsed = JSON.parse(read(path)) as Partial<DrainMemoFile>;
    if (parsed.version !== DRAIN_MEMO_VERSION || JSON.stringify(parsed.steps) !== JSON.stringify(PROGRESS_WATCHDOG_DRAIN_STEPS)) return {};
    return parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {};
  } catch {
    return {}; // missing, unreadable or foreign: every rotation is parsed, and the file is rewritten
  }
}

/** Every drain row of one rotation, read on its own: no line is skipped for having been seen in another file. */
function rotationDrainRows(entry: LedgerCorpusEntry, fs: LedgerGrepFsDeps, steps: ReadonlySet<string>): { rows: Array<Record<string, unknown>>; torn: number; tornLines: string[] } {
  const raw = fs.readFileSync(entry.path);
  const text = (entry.form === "gzip" ? fs.gunzipSync(raw) : raw).toString("utf8");
  const rows: Array<Record<string, unknown>> = [];
  const tornLines: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      tornLines.push(line); // deliberate: a torn line is counted, as the union counts it
      continue;
    }
    if (row && typeof row === "object" && !Array.isArray(row) && steps.has(String((row as Record<string, unknown>).step))) rows.push(row as Record<string, unknown>);
  }
  return { rows, torn: tornLines.length, tornLines };
}

/** The drain rows of `stateDir`'s whole ledger union. */
export function readProgressWatchdogDrainRows(
  stateDir: string,
  fs: LedgerGrepFsDeps = realLedgerFs,
  memoPath: string = join(stateDir, DRAIN_MEMO_FILENAME),
): Array<Record<string, unknown>> {
  return readProgressWatchdogDrain(stateDir, undefined, fs, memoPath).rows;
}

/** The drain rows of `stateDir`'s ledger union, every rotation answered from the memo when its size and mtime match.
 *  `fs` is the union's own seam (its `statSync` gives each rotation's identity); `memoPath` defaults beside the ledger.
 *  With a `deadline`, a pass past it still reads one unread archive, so every pass moves the memo on. */
export function readProgressWatchdogDrain(
  stateDir: string,
  deadline?: DrainReadDeadline,
  fs: LedgerGrepFsDeps = realLedgerFs,
  memoPath: string = join(stateDir, DRAIN_MEMO_FILENAME),
  nowMs: () => number = deadline?.nowMs ?? (() => performance.now()),
): ProgressWatchdogDrainRead {
  const stat = fs.statSync ?? ((path: string) => statSync(path));
  const load = (): Record<string, DrainMemoEntry> => loadMemo(memoPath, (path) => readFileSync(path, "utf8"));
  const previous = load();
  const next: Record<string, DrainMemoEntry> = {};
  const steps = new Set<string>(PROGRESS_WATCHDOG_DRAIN_STEPS);
  const visited = new Set<string>();
  let parsed = 0;
  let unreadArchives = 0;
  let savedAt = nowMs();
  // `rmd deploy-run` fills the same memo, so a save adds to what is on disk and never drops an archive it did not visit.
  const save = (keep: (path: string) => boolean): void => {
    const entries = Object.fromEntries(Object.entries({ ...load(), ...next }).filter(([path]) => keep(path)));
    const text = JSON.stringify({ version: DRAIN_MEMO_VERSION, steps: [...PROGRESS_WATCHDOG_DRAIN_STEPS], entries } satisfies DrainMemoFile);
    try {
      writeAtomic(memoPath, text);
    } catch {
      // deliberate: an unwritable memo costs the next tick a full read, never this verdict
    }
    savedAt = nowMs();
  };
  const rotationRecords = (entry: LedgerCorpusEntry, parse: () => LedgerRotationRecords): LedgerRotationRecords => {
    let identity: { size: number; mtimeMs: number } | undefined;
    try {
      const s = stat(entry.path);
      identity = { size: s.size, mtimeMs: s.mtimeMs };
    } catch {
      return parse(); // an unstattable rotation is read as the union reads it, and not remembered
    }
    visited.add(entry.path);
    const known = previous[entry.path];
    if (known && known.size === identity.size && known.mtimeMs === identity.mtimeMs) {
      next[entry.path] = known;
      return { rows: known.rows, torn: known.torn, tornLines: [] };
    }
    if (deadline !== undefined && parsed > 0 && deadline.nowMs() >= deadline.stopAtMs) {
      unreadArchives += 1;
      return { rows: [], torn: 0, tornLines: [] };
    }
    // The union's own parse skips lines an earlier rotation already held, so a remembered entry built from it would
    // lose those rows once compaction retires the earlier file. Each entry holds ALL of its rotation's drain rows.
    const own = rotationDrainRows(entry, fs, steps);
    next[entry.path] = { ...identity, torn: own.torn, rows: own.rows };
    parsed += 1;
    if (nowMs() - savedAt >= DRAIN_MEMO_SAVE_EVERY_MS) save(() => true);
    return { rows: own.rows, torn: own.torn, tornLines: own.tornLines };
  };
  const rows = readLedgerUnionRecordsSync(stateDir, { step: [...PROGRESS_WATCHDOG_DRAIN_STEPS], rotationRecords }, fs).rows;
  if (parsed > 0 || Object.keys(previous).some((path) => !(path in next))) save((path) => visited.has(path));
  return { rows, unreadArchives };
}
