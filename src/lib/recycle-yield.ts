/**
 * W1-T5127: a fleet PAUSE engaged by deploy/recycle-container.sh is a pending restart, not an operator
 * hold. A build run that is only waiting on CI hands that wait off when one is engaged, so the recycle's
 * drain is not held by work the sweep resumes after any restart. Read through fleet-control's own PAUSE
 * reader (`pauseDetail`), never a second parser; any other PAUSE reason still means hold.
 */
import { isRecyclePauseDetail, pauseDetail, pauseFilePath } from "./fleet-control.js";
import { readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { appendLedger, type LedgerLine } from "./ledger.js";
import type { RetroAttemptRecord } from "./retro.js";

/** The PAUSE detail when the local PAUSE was engaged for a container recycle, else `undefined`. */
export function recyclePauseDetail(root: string, readDetail: (root: string) => string | undefined = pauseDetail): string | undefined {
  const detail = readDetail(root);
  return isRecyclePauseDetail(detail) ? detail : undefined;
}

/**
 * Whether the recycle that wrote this PAUSE says, in its own file beside it, that it still waits for a fix round or a live
 * review (`let_builds_stay` in deploy/recycle-container.sh). A build that steps aside then only leaves its lane empty.
 */
export function recycleLetsBuildsStay(root: string, clock: Clock = systemClock): boolean {
  try {
    const pausePath = pauseFilePath(root);
    const stay = JSON.parse(readFileSync(join(dirname(pausePath), "recycle-builds-stay.json"), "utf8")) as Record<string, unknown>;
    const pause = JSON.parse(readFileSync(pausePath, "utf8")) as Record<string, unknown>;
    return pause.phase === "waiting" && typeof stay.requestedAt === "string" && stay.requestedAt === pause.requestedAt &&
      typeof stay.pid === "number" && stay.pid === pause.pid && typeof stay.until === "number" && clock.now() < stay.until * 1000;
  } catch {
    return false; // No file, or none that can be read: builds step aside at once, as they do for any recycle PAUSE.
  }
}

/** The PAUSE detail when a BUILD should step aside for a container recycle now. `pending` is the run's own recycle reader. */
export function recycleStepAsideDetail(
  root: string, pending: () => string | undefined = () => recyclePauseDetail(root), clock: Clock = systemClock,
): string | undefined {
  const detail = pending();
  return detail !== undefined && recycleLetsBuildsStay(root, clock) ? undefined : detail;
}

/**
 * W1-T13946: the recycle's own poll interval. deploy/recycle-container.sh polls its worker wait every
 * `POLL_INTERVAL_S` seconds, default 5, so a yield read at the same cadence ends within one of the drain's own polls.
 * Not a new number: the script's default, in milliseconds.
 */
export const RECYCLE_YIELD_POLL_MS = 5_000;

/** The poll's clock: `every` arms a repeating poll and returns its cancel. The default is an unref'd interval timer,
 *  so a poll never holds a process open. */
export interface RecycleYieldClock {
  every(ms: number, poll: () => void): () => void;
}

const intervalClock: RecycleYieldClock = {
  every(ms, poll) {
    const timer = setInterval(poll, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

export interface RecycleYieldSignalOptions {
  /** The PAUSE reader. Default: fleet-control's `pauseDetail`, the reader every other recycle yield uses. */
  readDetail?: (root: string) => string | undefined;
  /** Default {@link RECYCLE_YIELD_POLL_MS}. */
  pollMs?: number;
  clock?: RecycleYieldClock;
  /** The caller's end of the run: once this aborts the poll stops and the returned signal never aborts. */
  release?: AbortSignal;
}

/** Each live yield signal's own poll, so a boundary can read the PAUSE now ({@link recycleYieldDetail}). */
const polls = new WeakMap<AbortSignal, () => void>();
/** Yield signals whose yield is already ledgered, so one run writes one row however many boundaries see it. */
const recorded = new WeakSet<AbortSignal>();

/**
 * W1-T13946: an AbortSignal for a LANE-LESS background run (the automated retro) that aborts, with the PAUSE detail as
 * its reason, on the first poll after {@link recyclePauseDetail} reads a container-recycle PAUSE. No PAUSE, and any
 * other PAUSE reason (an operator's `rmd pause`), never abort it. It stops polling once aborted or released.
 *
 * WHY A LANE-LESS RUN. The recycle's drain waits for a lane-less worker for as long as it lives, and
 * the retro, which gates nothing, held whole recycles to their refusal. W1-T17788 adds one lane-holding reader: a build,
 * only while its pre-open gate runs. W1-T18712 adds a trial's pair, whose sealed copies are lane-less too, and
 * W1-T19296 a comparison review, which publishes nothing. Workers, fix rounds and published reviews keep their own handling.
 */
export function recycleYieldSignal(root: string, opts: RecycleYieldSignalOptions = {}): AbortSignal {
  const controller = new AbortController();
  const signal = controller.signal;
  if (opts.release?.aborted) return signal;
  let cancel: () => void = () => {};
  const stop = (): void => {
    cancel();
    polls.delete(signal);
    opts.release?.removeEventListener("abort", stop);
  };
  const poll = (): void => {
    let detail: string | undefined;
    try {
      detail = recyclePauseDetail(root, opts.readDetail ?? pauseDetail);
    } catch {
      return; // An unreadable PAUSE is no recycle yet; the next poll reads it again.
    }
    if (detail === undefined) return;
    stop();
    controller.abort(detail);
  };
  polls.set(signal, poll);
  opts.release?.addEventListener("abort", stop, { once: true });
  cancel = (opts.clock ?? intervalClock).every(opts.pollMs ?? RECYCLE_YIELD_POLL_MS, poll);
  return signal;
}

/**
 * The PAUSE detail once `signal` has yielded, else `undefined`. A live yield signal is polled NOW first: a boundary
 * reached after long synchronous work gave the interval no turn to read a PAUSE that is already on disk.
 */
export function recycleYieldDetail(signal: AbortSignal | undefined): string | undefined {
  if (signal === undefined) return undefined;
  if (!signal.aborted) polls.get(signal)?.();
  return signal.aborted ? String(signal.reason) : undefined;
}

/**
 * W1-T13946: a yield's one ledger row. When `signal` has yielded (read through {@link recycleYieldDetail}) this appends
 * `row` with the PAUSE `detail` to `ledgerPath` and returns true; a later boundary seeing the same yield returns true
 * and writes nothing more. A signal that has not yielded writes nothing and returns false.
 */
export function recordRecycleYield(signal: AbortSignal | undefined, ledgerPath: string, row: LedgerLine & { phase: string }): boolean {
  const detail = recycleYieldDetail(signal);
  if (signal === undefined || detail === undefined) return false;
  if (recorded.has(signal)) return true;
  recorded.add(signal);
  appendLedger(ledgerPath, { ...row, detail });
  return true;
}

/**
 * W1-T13946: the retro attempt record as the automated trigger persists it. Beside the record the backoff reads, it
 * keeps the record it replaced (`prior`, one level) and the pid of the process that wrote it. That process spawns the
 * retro child directly (node itself, no shell between), so the child finds its OWN attempt by its parent pid.
 */
export interface StampedRetroAttempt extends RetroAttemptRecord {
  prior: RetroAttemptRecord | null;
  recorded_by_pid: number;
}

/** The record to persist for an attempt: `record` stamped with the record it replaces and its writer's pid. */
export function stampRetroAttempt(record: RetroAttemptRecord, prior: RetroAttemptRecord | undefined, recorderPid: number = process.pid): StampedRetroAttempt {
  return { ...record, prior: prior ?? null, recorded_by_pid: recorderPid };
}

/** One automated retro's own attempt: where it lives, which attempt it was, and the record it replaced. */
export interface RetroAttemptClaim {
  path: string;
  retroAttemptAt: string;
  prior: RetroAttemptRecord | null;
}

function readStampedRetroAttempt(path: string): Partial<StampedRetroAttempt> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Absent or damaged: no attempt is on disk to claim or to undo, the same reading the backoff gives it.
    return undefined;
  }
  return parsed !== null && typeof parsed === "object" ? parsed as Partial<StampedRetroAttempt> : undefined;
}

/**
 * The attempt record at `path` when the process that wrote it is `parentPid` (this retro's parent, which records the
 * attempt right before it spawns the retro), else `undefined`: an attempt some other process recorded is never claimed.
 */
export function claimRetroAttempt(path: string, parentPid: number = process.ppid): RetroAttemptClaim | undefined {
  const record = readStampedRetroAttempt(path);
  if (record?.recorded_by_pid !== parentPid || typeof record.retroAttemptAt !== "string") return undefined;
  return { path, retroAttemptAt: record.retroAttemptAt, prior: record.prior ?? null };
}

export type RetroAttemptUndo = "restored" | "removed" | "superseded";

/**
 * Undo a yielded retro's attempt, so the backoff answers as if it never ran: the record it replaced is written back,
 * or, when there was none, the record is removed. Only while the record on disk is still the claimed attempt; a later
 * attempt's record is never undone (`superseded`). `save` is the attempt record's own atomic writer.
 */
export function undoRetroAttempt(claim: RetroAttemptClaim, save: (path: string, record: RetroAttemptRecord) => void): RetroAttemptUndo {
  if (readStampedRetroAttempt(claim.path)?.retroAttemptAt !== claim.retroAttemptAt) return "superseded";
  if (claim.prior === null) {
    unlinkSync(claim.path);
    return "removed";
  }
  save(claim.path, claim.prior);
  return "restored";
}

/** W1-T18445: work a retro queues for after it has ended, so that nothing optional delays its writing. */
export type AfterRetroWork = (() => Promise<void>)[];

/** Run a finished retro's queued work and return the retro's own exit `code`. Work left when the retro, or an earlier
 *  piece, yielded to a container recycle is skipped: the recycle waits for this process, and the next retro queues it again. */
export async function runAfterRetro(code: number, queued: AfterRetroWork, signal: AbortSignal | undefined): Promise<number> {
  for (const work of queued) {
    if (recycleYieldDetail(signal) !== undefined) break;
    await work();
  }
  return code;
}
