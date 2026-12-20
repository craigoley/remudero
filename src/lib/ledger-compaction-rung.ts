/**
 * W1-T3368 — THE FLEET COMPACTS ITS OWN LEDGER, so the archive corpus never reaches the size that
 * kills the daemon.
 *
 * THE INCIDENT THIS REMOVES RATHER THAN DETECTS. On 2026-09-10 the fleet daemon OOM-crash-looped
 * for eight hours — 66 restarts, exit 134, zero builds dispatched — because `resolveLedgerUnion`
 * decompressed a 4.0 GB corpus (959 gzip rotations) against an 8 GB heap. The cure shipped SIX
 * MINUTES after the first abort: `db5d5f0ba feat(ledger): expose bounded archive compaction (#4950)`
 * merged 13:28:45Z against a first OOM at 13:22:36Z. Nothing ran it. A human eventually ran 14
 * bounded passes by hand — 959 rotations to 347, 4.02 GB to 1.73 GB, ~4.2 MILLION duplicate rows
 * collapsed — and the daemon came back.
 *
 * An incident whose cure was already written and merged should never have reached a human at all.
 */

/**
 * PRESSURE, NOT A TIMER, AND THAT IS THE WHOLE DESIGN. A timer compacts a healthy corpus for
 * nothing and still arrives late on a bad day. This rung fires on the quantity that actually
 * predicts the abort — how many archives a union read must open — so it is SILENT on a small corpus
 * and self-regulating on a growing one. MEASURED: 959 archives was fatal, 347 is the post-compaction
 * healthy state, and the host accrues 8-14 NEW archives PER HOUR (~240/day) because the live ledger
 * hits its 4 MiB rotation ceiling roughly every six minutes. One bounded pass retires 49 archives
 * (50 sources merged into 1), so holding the corpus near the trigger needs about five fires a day —
 * far inside any plausible daemon cadence.
 *
 * IT MEASURES COMPRESSED BYTES AND FILE COUNT, NEVER THE EXPANDED SIZE. Expanding 1.73 GB to learn
 * whether expanding it is expensive is the defect, not the measurement. `stat` per file is free.
 *
 * THE CONTRACT IT CHANGES, NAMED. `rmd ledger-compact`'s own help said it "never runs from
 * rotateLedger or a daemon cadence". Operator-only was the right posture for a NEW primitive with a
 * destructive-looking step; it is the wrong steady state for a corpus growing 240 archives a day,
 * and the eight-hour outage is what the wrong steady state cost. That help text is updated in the
 * same diff — a contract whose code disagrees with its own description is the exact defect class
 * this session kept finding. STILL NOT A ROTATION DEPENDENCY: `rotateLedger` does not call this, so
 * a compaction fault can never block a write.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";

import { fixedClock } from "./clock.js";

import {
  compactionStamp,
  LEDGER_COMPACT_MAX_ARCHIVE_BYTES,
  LEDGER_COMPACTION_ARCHIVE_BOUND,
  selectLedgerCompactionSources,
} from "./ledger-compact.js";

const DAY_MS = 24 * 60 * 60 * 1_000;

/** What a union read would have to open. Both are cheap: a `readdir` and a `stat` per archive. */
export interface LedgerCorpusPressure {
  /** Number of `ledger.*.ndjson[.gz]` rotations on disk. The driver — every one is a file to open. */
  archiveCount: number;
  /** Their total size ON DISK (compressed), never expanded. */
  archiveBytes: number;
}

/** When to fire. Both bounds are OR-ed: either a corpus too wide to open cheaply or too large to
 *  hold is reason enough. */
export interface LedgerCompactionTrigger {
  maxArchives: number;
  maxArchiveBytes: number;
  /** Minimum gap between fires, so a tick loop cannot spend the whole cycle compacting. */
  minIntervalMs: number;
}

/**
 * DEFAULTS, DERIVED FROM THE OUTAGE RATHER THAN PICKED.
 *
 * `maxArchives: 400` sits between the 347 the corpus holds when healthy and the 959 that aborted
 * the daemon — comfortably clear of fatal, close enough to healthy that the rung actually runs
 * instead of waiting for a crisis. `maxArchiveBytes: 700 MiB` is the second axis for a corpus that
 * is few-but-huge, sized above the 508 MB the fatal 959 archives occupied on disk so it is a
 * backstop rather than the primary trigger. `minIntervalMs: 30 min` yields up to ~48 fires a day
 * against the ~5 needed to hold steady at +240 archives/day, so the bound is headroom, not a brake.
 */
export const DEFAULT_LEDGER_COMPACTION_TRIGGER: LedgerCompactionTrigger = {
  maxArchives: LEDGER_COMPACTION_ARCHIVE_BOUND,
  maxArchiveBytes: 700 * 1024 * 1024,
  minIntervalMs: 30 * 60_000,
};

export interface LedgerCompactionDecision {
  fire: boolean;
  /** True whenever the corpus exceeds either compaction trigger, including while the bounded compactor
   * is cooling down. It is a MEASUREMENT for the ledger line, not a deferral: no reader consults it.
   * MEASURED 2026-11-18..12-02 (W1-T15786): archive bytes on disk grew 927 MB to 1,438 MB while the
   * daemon's daily max heap stayed 3.4-4.25 GiB with zero heap aborts, because union reads stream one
   * buffer at a time (W1-T3335), so bytes on disk no longer predict the 2026-09-10 abort. A reader whose
   * window reaches history the host no longer holds learns it from the cold index (W1-T15785), not here.
   * `fire` alone means only that THIS tick may run one bounded compaction window. */
  overBound: boolean;
  /** Why, in the words the ledger line will carry. ALWAYS populated — a decision with no reason is
   *  the self-contradictory ledger row this repo has already been bitten by. */
  reason: string;
}

/**
 * Pure. Decide whether to compact on this tick.
 *
 * THE INTERVAL IS CHECKED FIRST AND DELIBERATELY, so a corpus that is over the bound and cannot yet
 * be worked says so — "over bound, waiting out the interval" is a different state from "under
 * bound", and collapsing them would make a rung that looks idle while it is actually throttled.
 */
export function decideLedgerCompaction(
  pressure: LedgerCorpusPressure,
  lastFiredAtMs: number | undefined,
  nowMs: number,
  trigger: LedgerCompactionTrigger = DEFAULT_LEDGER_COMPACTION_TRIGGER,
  /** W1-T16870: the corpus as this tick sees it, and what the last pass found when it found nothing. */
  outcome?: {
    corpusKey: string;
    lastNothingEligible: LedgerCompactionNothingEligible | undefined;
    /** W1-T17059: the sources a pass at this tick would select, and the last pass its pricing declined. */
    selectionKey?: string | undefined;
    lastDeclined?: LedgerCompactionDeclined | undefined;
  },
): LedgerCompactionDecision {
  const overCount = pressure.archiveCount > trigger.maxArchives;
  const overBytes = pressure.archiveBytes > trigger.maxArchiveBytes;
  if (!overCount && !overBytes) {
    return {
      fire: false,
      overBound: false,
      reason:
        `corpus under bound — ${pressure.archiveCount} archive(s) (max ${trigger.maxArchives}), ` +
        `${pressure.archiveBytes} bytes on disk (max ${trigger.maxArchiveBytes})`,
    };
  }

  const over = [
    overCount ? `${pressure.archiveCount} archive(s) > ${trigger.maxArchives}` : undefined,
    overBytes ? `${pressure.archiveBytes} bytes on disk > ${trigger.maxArchiveBytes}` : undefined,
  ]
    .filter((s): s is string => s !== undefined)
    .join(" and ");

  if (lastFiredAtMs !== undefined) {
    const sinceMs = nowMs - lastFiredAtMs;
    const intervalMs = ledgerCompactionIntervalMs(pressure, trigger);
    // A marker stamped in the FUTURE is a clock problem, not a reason to compact in a loop. Treat it
    // as "just fired" — the conservative direction, since the cost of waiting is one interval and
    // the cost of looping is a daemon that compacts instead of building.
    if (sinceMs < intervalMs) {
      return {
        fire: false,
        overBound: true,
        reason:
          `over bound (${over}) but throttled — last compaction ${Math.max(0, Math.floor(sinceMs / 1000))}s ago, ` +
          `interval ${Math.floor(intervalMs / 1000)}s`,
      };
    }
  }

  // W1-T16870: a pass over this exact corpus already found nothing to compact, and the same corpus gives the same
  // selection, so another pass would find nothing again. Any change to the corpus key fires as before.
  const last = outcome?.lastNothingEligible;
  if (last !== undefined && last.corpusKey === outcome?.corpusKey) {
    return {
      fire: false,
      overBound: true,
      reason:
        `over bound (${over}) but unchanged since a pass found nothing to compact — eligibleCount ${last.eligibleCount}, ` +
        `sizeSkippedCount ${last.sizeSkippedCount}, unparseableAgeCount ${last.unparseableAgeCount}` +
        (last.reason === undefined ? "" : `, ${last.reason}`),
    };
  }

  // W1-T17059: a pass over exactly these sources was priced and declined as unprofitable, and the same sources price
  // the same, however many unselected rotations have arrived since. A different selection fires as before.
  const declined = outcome?.lastDeclined;
  if (declined !== undefined && outcome?.selectionKey !== undefined && declined.selectionKey === outcome.selectionKey) {
    return {
      fire: false,
      overBound: true,
      reason: `over bound (${over}) but the sources a pass would select are unchanged since its pricing declined them — ${declined.reason}`,
    };
  }

  return { fire: true, overBound: true, reason: `over bound — ${over}` };
}

/** W1-T17059: a pass whose pricing declined its selection, and the selection it declined. */
export interface LedgerCompactionDeclined {
  selectionKey: string;
  /** The report's reason, which names the retired and re-read bytes. */
  reason: string;
}

/**
 * W1-T17059: what to remember from one pass. Only an exit-0 pass whose report is valid, compacted nothing, and gives
 * the `unprofitable` reason `rmd ledger-compact` writes when it prices a rewrite and declines it is remembered, under
 * the selection key the firing check computed; every other outcome returns undefined.
 */
export function ledgerCompactionDeclined(
  selectionKey: string | undefined,
  code: number,
  report: string | undefined,
): LedgerCompactionDeclined | undefined {
  if (selectionKey === undefined || code !== 0 || report === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch {
    // An unreadable report says nothing about what the pricing found; the caller reports it, and the next decision fires.
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const r = parsed as Record<string, unknown>;
  if (r.sourceCount !== 0 || typeof r.reason !== "string" || !r.reason.startsWith("unprofitable")) return undefined;
  return { selectionKey, reason: r.reason };
}

/** The gzip trailer's inflated size, as `rmd ledger-compact` reads it; undefined when the file is too short for one. */
function gzipTrailerSize(path: string): number | undefined {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size < 20) return undefined;
    const tail = Buffer.alloc(4);
    readSync(fd, tail, 0, 4, size - 4);
    return tail.readUInt32LE(0);
  } finally {
    closeSync(fd);
  }
}

/** What the selection key reads from the state directory: names, sizes and gzip trailers. */
export interface LedgerSelectionIo {
  readdir: (dir: string) => string[];
  sizeOf: (path: string) => number;
  gzipTrailerSizeOf?: (path: string) => number | undefined;
}

/**
 * W1-T17059: identifies the sources a pass at `nowMs` would select, by name and compressed size, computed as the pass
 * computes them (`selectLedgerCompactionSources`, with the age `daemonLedgerCompactArgs` passes) from names, sizes and
 * gzip trailers alone; no archive is opened. Undefined when the selection cannot be computed or is empty, so nothing
 * is skipped on a guess.
 */
export function ledgerCompactionSelectionKey(
  stateDir: string,
  pressure: LedgerCorpusPressure,
  nowMs: number,
  io: LedgerSelectionIo,
  trigger: LedgerCompactionTrigger = DEFAULT_LEDGER_COMPACTION_TRIGGER,
): string | undefined {
  const trailerOf = io.gzipTrailerSizeOf ?? gzipTrailerSize;
  try {
    const selection = selectLedgerCompactionSources(
      io.readdir(stateDir), stateDir, ledgerCompactionProtectedHours(pressure, trigger) / 24, undefined, fixedClock(nowMs).date(),
      io.sizeOf,
      (entry) => {
        if (entry.form === "plain") return io.sizeOf(entry.path);
        const size = trailerOf(entry.path);
        // The pass would inflate this archive to learn its size; the key will not, and declines to name a selection.
        if (size === undefined) throw new Error(`no gzip trailer for ${entry.path}`);
        return size;
      },
      LEDGER_COMPACT_MAX_ARCHIVE_BYTES,
    );
    if (selection.sources.length === 0) return undefined;
    return JSON.stringify(selection.sources.map(({ path }) => `${basename(path)}:${io.sizeOf(path)}`).sort());
  } catch {
    // A selection that cannot be computed (a rotation gone between listing and sizing) names no key, so the next
    // decision is the one it would have been with no memory.
    return undefined;
  }
}

/** W1-T16870: what a pass that compacted nothing reported, and the corpus it judged. */
export interface LedgerCompactionNothingEligible {
  corpusKey: string;
  eligibleCount: number;
  sizeSkippedCount: number;
  unparseableAgeCount: number;
  /** The report's no-reduction reason, when it had one. */
  reason?: string;
}

/**
 * W1-T16870: identifies the corpus a pass would judge. Each rotation's name and size on disk, plus how many filename
 * stamps fall before the age cutoff a pass at `nowMs` uses, so a rotation that ages into eligibility changes the key
 * with no new file. The cutoff is computed as `rmd ledger-compact --older-than-hours` computes it.
 */
export function ledgerCorpusKey(
  pressure: LedgerCorpusPressure,
  rotations: ReadonlyArray<{ name: string; bytes: number }>,
  nowMs: number,
  trigger: LedgerCompactionTrigger = DEFAULT_LEDGER_COMPACTION_TRIGGER,
): string {
  const cutoffMs = nowMs - (ledgerCompactionProtectedHours(pressure, trigger) / 24) * DAY_MS;
  let aged = 0;
  for (const { name } of rotations) {
    const stamp = compactionStamp(name);
    if (stamp !== undefined && Date.parse(stamp) < cutoffMs) aged += 1;
  }
  const sized = rotations.map(({ name, bytes }) => `${name}:${bytes}`).sort();
  return JSON.stringify([aged, sized]);
}

/**
 * W1-T16870: what to remember from one pass. Only an exit-0 pass whose report is valid and compacted nothing
 * (`sourceCount` 0) is remembered, under the key the firing check computed; every other outcome returns undefined,
 * so the next decision is the one it would have been with no memory.
 */
export function ledgerCompactionNothingEligible(
  corpusKey: string | undefined,
  code: number,
  report: string | undefined,
): LedgerCompactionNothingEligible | undefined {
  if (corpusKey === undefined || code !== 0 || report === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch {
    // An unreadable report says nothing about what the pass found, so nothing is remembered and the next
    // decision fires as it would have; the caller reports the unreadable report itself.
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const r = parsed as Record<string, unknown>;
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  const valid =
    count(r.sourceCount) && count(r.rowsWritten) && count(r.duplicatesCollapsed) && typeof r.archiveName === "string" &&
    count(r.eligibleCount) && count(r.unparseableAgeCount) &&
    (r.sizeSkippedCount === undefined || count(r.sizeSkippedCount)) &&
    (r.reason === undefined || typeof r.reason === "string");
  if (!valid || r.sourceCount !== 0) return undefined;
  return {
    corpusKey,
    eligibleCount: r.eligibleCount as number,
    sizeSkippedCount: (r.sizeSkippedCount as number | undefined) ?? 0,
    unparseableAgeCount: r.unparseableAgeCount as number,
    ...(r.reason === undefined ? {} : { reason: r.reason as string }),
  };
}

/** How far over the bound the corpus is: 1 at or under it, rising with whichever axis is worse. */
export function ledgerPressureRatio(pressure: LedgerCorpusPressure, trigger: LedgerCompactionTrigger = DEFAULT_LEDGER_COMPACTION_TRIGGER): number {
  return Math.max(1, pressure.archiveCount / trigger.maxArchives, pressure.archiveBytes / trigger.maxArchiveBytes);
}

/** W1-T4262: the wait between passes SHRINKS as the corpus grows past its bound, so compaction runs
 *  sooner when arrivals outpace what a pass retires (2026-09-23: 967 archives against 400, up to 135
 *  new an hour, one pass per 30 minutes). */
export function ledgerCompactionIntervalMs(pressure: LedgerCorpusPressure, trigger: LedgerCompactionTrigger = DEFAULT_LEDGER_COMPACTION_TRIGGER): number {
  return Math.round(trigger.minIntervalMs / ledgerPressureRatio(pressure, trigger));
}

/** W1-T4262: how much recent history a pass leaves alone. A day at the bound, shrinking with the
 *  square of the pressure (about 4 hours at 967 archives), and never under an hour, so a rotation a
 *  reader may still be opening is never merged away under it. */
export function ledgerCompactionProtectedHours(pressure: LedgerCorpusPressure, trigger: LedgerCompactionTrigger = DEFAULT_LEDGER_COMPACTION_TRIGGER): number {
  return Math.max(1, Math.floor(24 / ledgerPressureRatio(pressure, trigger) ** 2));
}

/** What one bounded pass did, as the ledger should record it. */
export interface LedgerCompactionOutcome {
  sourceCount: number;
  rowsWritten: number;
  duplicatesCollapsed: number;
  archiveName: string;
}

/**
 * Read the corpus pressure from a state directory. Injected `readdir`/`sizeOf` so the decision above
 * is provable with no files on disk, and so a host whose state dir is unreadable yields a pressure
 * of ZERO — which reads as "under bound" and fires nothing. That direction is deliberate: an
 * unreadable corpus is a reason to stay out of the way, not to start deleting.
 */
export function readLedgerCorpusPressure(
  stateDir: string,
  deps: {
    readdir: (dir: string) => string[];
    sizeOf: (path: string) => number;
    /** W1-T15785: each sized rotation, by name, for the cold-storage shadow cutoff. The result is unchanged. */
    onRotation?: (name: string, bytes: number) => void;
  },
): LedgerCorpusPressure {
  let names: string[];
  try {
    names = deps.readdir(stateDir);
  } catch {
    // DELIBERATE, AND THE ZERO IS THE POINT: an unreadable state dir means the corpus cannot be
    // MEASURED, not that it is small. Reporting zero keeps the rung SILENT rather than firing a
    // compaction pass against a directory it cannot even list — the trigger is pressure it has
    // observed, never pressure it has assumed. A caller that needs "healthy" must ask for a
    // successful read, not for a low number.
    return { archiveCount: 0, archiveBytes: 0 };
  }
  // The rotation forms are BOTH shapes, plain and gzip — a glob naming one answers from the other
  // without saying so, which CLAUDE.md records as a measured zero this repo has already shipped.
  const rotations = names.filter((n) => /^ledger\..+\.ndjson(\.gz)?$/.test(n));
  let bytes = 0;
  for (const n of rotations) {
    try {
      const size = deps.sizeOf(`${stateDir}/${n}`);
      bytes += size;
      deps.onRotation?.(n, size);
    } catch {
      // An archive that cannot be stat'd still COUNTS — it is a file a union read would try to open.
    }
  }
  return { archiveCount: rotations.length, archiveBytes: bytes };
}
