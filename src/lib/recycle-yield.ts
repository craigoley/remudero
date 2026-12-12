/**
 * W1-T5127: a fleet PAUSE engaged by deploy/recycle-container.sh is a pending restart, not an operator
 * hold. A build run that is only waiting on CI hands that wait off when one is engaged, so the recycle's
 * drain is not held by work the sweep resumes after any restart. Read through fleet-control's own PAUSE
 * reader (`pauseDetail`), never a second parser; any other PAUSE reason still means hold.
 */
import { isRecyclePauseDetail, pauseDetail } from "./fleet-control.js";
import { appendLedger, type LedgerLine } from "./ledger.js";

/** The PAUSE detail when the local PAUSE was engaged for a container recycle, else `undefined`. */
export function recyclePauseDetail(root: string, readDetail: (root: string) => string | undefined = pauseDetail): string | undefined {
  const detail = readDetail(root);
  return isRecyclePauseDetail(detail) ? detail : undefined;
}

/**
 * W1-T13946: the recycle's own poll interval. deploy/recycle-container.sh polls its worker wait every
 * `RMD_RECYCLE_POLL_S` seconds, default 5 (`POLL_INTERVAL_S`), so a yield read at the same cadence ends within one of
 * the drain's own polls. Not a new number: the script's default, in milliseconds.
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
 * WHY A LANE-LESS RUN AND NOTHING ELSE. The recycle's drain waits for a lane-less worker for as long as it lives, and
 * the retro, which gates nothing, held whole recycles to their refusal. Lane-holding implement work, fix rounds and
 * review workers keep their own handling: nothing here is wired to them.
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
