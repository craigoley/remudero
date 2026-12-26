/**
 * lib/liveness-pulse.ts — E32: a busy daemon must not read "silent" while its event loop is free.
 *
 * Every liveness reader (`deriveLastPoll`) takes the newest `daemon.*` row, but those rows come from
 * per-phase tickers and tick boundaries, so a phase with no ticker writes none for as long as it runs.
 * MEASURED 2026-10-02, 48 h of the core ledger deduplicated by row: 119 gaps over 5 min. In 93 the
 * same process kept writing its own work rows with no gap over 5 min (a free loop, falsely "silent");
 * 10 were loop stalls (`daemon.loop_lag` > 30 s past interval), 4 recycles, 12 unattributable.
 *
 * THE PULSE: one timer for the daemon's life. A timer fires only on a free loop, so a dead process or
 * a blocked loop still reads silent. It writes after one poll interval with no other `daemon.*` row,
 * and at least every PULSE_MAX_GAP_MS however busy the daemon is, or slow its poll. It is not progress:
 * `quiet_ms` grows while no work row lands, so a wedged await stays visible.
 * Each tick also reports its own lateness as `daemon.loop_lag` (phase `pulse`), naming stalls in
 * phases that had no sampler — the 12 unattributable gaps.
 */

import type { Clock } from "./clock.js";

/** The pulse row. It keeps the `daemon.` prefix every liveness reader selects on. */
export const LIVENESS_PULSE_STEP = "daemon.pulse";

/**
 * W1-T15983: the stage a dispatch iteration is awaiting, written while it is held. `daemon.cycle_phases` names each
 * stage's time only at the NEXT tick, so an iteration that never reaches one names nothing: on 2026-12-03 one held
 * from 16:20:50Z for over 70 minutes, RESTART_REQUESTED sat unread, and a recycle would have erased the only record.
 */
export const CYCLE_STAGE_HELD_STEP = "daemon.cycle_stage_held";

/**
 * W1-T17790: the longest a free loop goes between pulses while its other `daemon.*` rows keep landing. MEASURED
 * 2026-12-21 23:34Z to 00:34Z: a daemon wrote 1,232 `daemon.*` rows and no pulse, because no poll interval passed without
 * one. The progress watchdog trusts only a pulse or `daemon.loop_lag` as proof of a live loop (other rows may come from a
 * helper process), so it read that daemon as frozen and paused the fleet for a recycle.
 */
/** PRIMARY CONTROL. bound kind: calibrated — a third of the watchdog's own STALL_DIAGNOSE_AFTER_MS, so two late pulses still leave one inside it. */
export const PULSE_MAX_GAP_MS = 5 * 60_000;

/** Rows that report on the loop rather than on work, so they never reset `quiet_ms`. */
const OBSERVABILITY_STEPS: ReadonlySet<string> = new Set([LIVENESS_PULSE_STEP, "daemon.loop_lag", CYCLE_STAGE_HELD_STEP]);

/** The dispatch iteration's current stage, as the daemon's `cycleStage` cursor holds it. */
export interface HeldCycleStage { stage: string; stageEnteredAtMs: number; iterationStartedAtMs: number }

/**
 * The cursor the pulse reads. `tick` restarts it the moment daemon.tick is written, before the new iteration awaits
 * anything, so a pulse during the tick head never names the previous iteration's last stage; `enter` moves it to each
 * stage the iteration then awaits. Nothing is read before the first tick.
 */
export function createCycleStageCursor(): {
  tick: (atMs: number) => void; enter: (stage: string, atMs: number) => void; read: () => HeldCycleStage | undefined;
  /** The stage the iteration last marked, under any await named over it. */
  marked: () => string | undefined;
  /** Name an await the iteration makes (daemon.ts's `held` wraps every one) for as long as it is pending, so the pulse
   *  never reports a finished stage, aged by a later wait, as the one held. */
  during: <T>(stage: string, atMs: number, work: () => Promise<T>) => Promise<T>;
} {
  let current: HeldCycleStage | undefined;
  let overlay: { stage: HeldCycleStage; token: object } | undefined;
  return {
    tick: (atMs) => { overlay = undefined; current = { stage: "tick_head", stageEnteredAtMs: atMs, iterationStartedAtMs: atMs }; },
    enter: (stage, atMs) => {
      overlay = undefined;
      if (current) current = { stage, stageEnteredAtMs: atMs, iterationStartedAtMs: current.iterationStartedAtMs };
    },
    read: () => overlay?.stage ?? current,
    marked: () => current?.stage,
    during: (stage, atMs, work) => {
      if (!current) return work();
      const outer = overlay;
      const mine = { stage: { stage, stageEnteredAtMs: atMs, iterationStartedAtMs: current.iterationStartedAtMs }, token: {} };
      overlay = mine;
      const restore = (): void => { if (overlay === mine) overlay = outer; };
      // The caller awaits the very promise it handed over, with no wrapper: an await here adds no microtask turn, so the
      // iteration's interleaving with its concurrent ticker is exactly what it was unnamed. The restore rides beside it.
      const pending = work();
      pending.then(restore, restore);
      return pending;
    },
  };
}

/** What the held-stage report wrote in this iteration: each stage entry it named, and the age it last named it at. A
 *  nested wait that displaces an outer one leaves the outer entry's baseline in place, so restoring it doubles on. */
export interface CycleStageHeldMemo { iterationStartedAtMs?: number; writtenAgeMs?: Map<string, number> }

/**
 * Once the iteration has gone past one poll interval since its daemon.tick, write the stage it awaits: once per stage
 * entry, then again each time that stage's age doubles, so a stage held for hours writes a handful of rows, not one per
 * pulse. Eligibility reads the iteration's age, never the stage's, so short stages that together pass the interval
 * are still named.
 */
export function cycleStageHeldTick(
  memo: CycleStageHeldMemo, held: HeldCycleStage | undefined, nowMs: number, intervalMs: number, log: PulseLog,
): void {
  if (held === undefined) return;
  const iterationAgeMs = nowMs - held.iterationStartedAtMs;
  if (!(iterationAgeMs > intervalMs)) return;
  const stageAgeMs = nowMs - held.stageEnteredAtMs;
  // A new iteration starts with no baselines: the entries it named before are finished.
  if (memo.iterationStartedAtMs !== held.iterationStartedAtMs || memo.writtenAgeMs === undefined) {
    memo.iterationStartedAtMs = held.iterationStartedAtMs;
    memo.writtenAgeMs = new Map();
  }
  const entry = `${held.stage}\u0000${held.stageEnteredAtMs}`;
  const written = memo.writtenAgeMs.get(entry);
  if (written !== undefined && stageAgeMs < 2 * written) return;
  // The age this row names is the doubling baseline for the next, so a young stage repeats once its named age doubles.
  memo.writtenAgeMs.set(entry, Math.max(1, stageAgeMs));
  log(CYCLE_STAGE_HELD_STEP, { stage: held.stage, stage_age_ms: Math.round(stageAgeMs),
    iteration_age_ms: Math.round(iterationAgeMs), poll_interval_ms: intervalMs });
}

export type PulseLog = (step: string, extra?: Record<string, unknown>) => void;
export type PulseLagReport = (sample: { phase: string; dueAtMs: number; observedAtMs: number; intervalMs: number }) => void;

export interface LivenessPulseState {
  /** When the daemon last wrote a `daemon.*` row of its own work. */
  lastWorkRowAtMs: number;
  /** When the previous pulse tick ran, for the lateness report. */
  lastTickAtMs: number;
  /** When the last pulse was written, or when the timer started. Unset: only a quiet interval writes one. */
  lastPulseAtMs?: number;
}

/** Record a row the daemon just wrote. Only `daemon.*` work rows move the clock. */
export function noteDaemonRow(state: LivenessPulseState, step: string, nowMs: number): void {
  if (step.startsWith("daemon.") && !OBSERVABILITY_STEPS.has(step)) state.lastWorkRowAtMs = nowMs;
}

/** One pulse tick: report this tick's lateness, then write a pulse if the prefix has been quiet a full
 *  interval, or if waiting one more tick would leave more than PULSE_MAX_GAP_MS between pulses. */
export function livenessPulseTick(
  state: LivenessPulseState,
  nowMs: number,
  intervalMs: number,
  log: PulseLog,
  reportLag: PulseLagReport,
  tickMs: number = intervalMs,
): void {
  reportLag({ phase: "pulse", dueAtMs: state.lastTickAtMs + tickMs, observedAtMs: nowMs, intervalMs: tickMs });
  state.lastTickAtMs = nowMs;
  const quietMs = nowMs - state.lastWorkRowAtMs;
  const pulseDue = state.lastPulseAtMs !== undefined && nowMs + tickMs - state.lastPulseAtMs > PULSE_MAX_GAP_MS;
  if (quietMs < intervalMs && !pulseDue) return;
  state.lastPulseAtMs = nowMs;
  log(LIVENESS_PULSE_STEP, { poll_interval_ms: intervalMs, quiet_ms: Math.round(quietMs) });
}

/** Start the pulse. `note` must see every row the daemon's own logger writes; `stop` is idempotent. */
export function startLivenessPulse(
  intervalMs: number,
  clock: Clock,
  log: PulseLog,
  reportLag: PulseLagReport,
  heldStage?: () => HeldCycleStage | undefined,
): { note: (step: string) => void; stop: () => void } {
  const startedAtMs = clock.now();
  const state: LivenessPulseState = { lastWorkRowAtMs: startedAtMs, lastTickAtMs: startedAtMs, lastPulseAtMs: startedAtMs };
  const heldMemo: CycleStageHeldMemo = {};
  const interval = Math.max(1, intervalMs);
  // A poll set slower than the limit (`--poll-ms 600000`) must not slow the pulse with it.
  const period = Math.min(interval, PULSE_MAX_GAP_MS);
  const timer = setInterval(() => {
    try {
      livenessPulseTick(state, clock.now(), interval, log, reportLag, period);
      if (heldStage) cycleStageHeldTick(heldMemo, heldStage(), clock.now(), interval, log);
    } catch {
      // Reason: a throwing logger must cost one pulse, never the daemon.
    }
  }, period);
  timer.unref?.();
  return {
    note: (step) => noteDaemonRow(state, step, clock.now()),
    stop: () => clearInterval(timer),
  };
}
