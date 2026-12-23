/**
 * lib/tick-steps.ts — W1-T18104: the daemon's heartbeat starts its helpers and waits for none of them.
 *
 * MEASURED 2026-12-23, core: `daemon.alive` fell silent for 1,182 s, 821 s, 384 s and 317 s while the event loop ran,
 * because one tick awaited one helper. Each helper is now a STEP: started by a tick, at most one of a kind at a time,
 * and named in the ledger while it runs longer than a poll interval.
 *
 * A slow step must stay visible, because the heartbeat no longer goes silent for it: the progress watchdog and
 * `rmd doctor` both read {@link stuckTickStep}.
 */
import type { Clock } from "./clock.js";

/** A step that has run longer than one poll interval: one row per interval while it runs. */
export const TICK_STEP_SLOW = "daemon.tick_step.slow";
/** The end of a step that wrote a slow row. */
export const TICK_STEP_SETTLED = "daemon.tick_step.settled";
/** The step that reads code freshness, reloads the plan and grows the lanes. A restart decision waits on it. */
export const DISPATCH_TICK_STEP = "dispatch";

export type TickStepStage = (stage: string) => void;
type StepLog = (step: string, extra?: Record<string, unknown>) => void;

interface RunningStep { owner: unknown; startedAtMs: number; stage?: string; reportedAtMs?: number }

export interface TickSteps {
  /** Start `work` unless one of this name and owner still runs. Returns a promise that never rejects, or undefined when
   *  the step was not started. A new owner (the next dispatch) never waits for the last one's step. */
  start(name: string, owner: unknown, work: (stage: TickStepStage) => unknown): Promise<void> | undefined;
  /** Write the slow row of each step that has run a whole interval since it started or was last reported. */
  report(): void;
}

export function createTickSteps(clock: Pick<Clock, "now">, intervalMs: number, phase: () => string, log: StepLog): TickSteps {
  const steps = new Map<string, RunningStep>();
  return {
    start(name, owner, work) {
      if (steps.get(name)?.owner === owner) return undefined;
      const step: RunningStep = { owner, startedAtMs: clock.now() };
      steps.set(name, step);
      return (async () => {
        let error: string | undefined;
        try {
          await work((stage) => { step.stage = stage; });
        } catch (e) {
          error = String((e as Error)?.message ?? e).slice(0, 300);
          log("daemon.in_flight_ticker.failed", { phase: phase(), surface: name, error });
        }
        if (steps.get(name) !== step) return; // a later owner's step took the name
        steps.delete(name);
        if (step.reportedAtMs !== undefined) {
          log(TICK_STEP_SETTLED, { phase: phase(), tick_step: name, took_ms: clock.now() - step.startedAtMs, ...(error === undefined ? {} : { error }) });
        }
      })();
    },
    report() {
      const nowMs = clock.now();
      for (const [name, step] of steps) {
        if (nowMs - (step.reportedAtMs ?? step.startedAtMs) < intervalMs) continue;
        step.reportedAtMs = nowMs;
        log(TICK_STEP_SLOW, { phase: phase(), tick_step: name, ...(step.stage === undefined ? {} : { stage: step.stage }),
          age_ms: nowMs - step.startedAtMs, poll_interval_ms: intervalMs });
      }
    },
  };
}

export interface StuckTickStep { name: string; stage?: string; ageMs: number; reportedMs: number }

/** The oldest step the newest daemon run last reported as running: no settled row or boot after it. `name` narrows it. */
export function stuckTickStep(rows: ReadonlyArray<Record<string, unknown>>, nowMs: number, freshMs: number, name?: string): StuckTickStep | undefined {
  const at = (row: Record<string, unknown>): number => (typeof row.ts === "string" ? Date.parse(row.ts) : NaN);
  let bootMs = -Infinity;
  const slow = new Map<string, StuckTickStep>();
  const settled = new Map<string, number>();
  for (const row of rows) {
    const ms = at(row);
    if (!Number.isFinite(ms) || ms > nowMs) continue;
    if (row.step === "daemon.boot") bootMs = Math.max(bootMs, ms);
    const step = row.tick_step;
    if (typeof step !== "string" || (name !== undefined && step !== name)) continue;
    if (row.step === TICK_STEP_SETTLED) settled.set(step, Math.max(settled.get(step) ?? -Infinity, ms));
    if (row.step !== TICK_STEP_SLOW || typeof row.age_ms !== "number" || ms < (slow.get(step)?.reportedMs ?? -Infinity)) continue;
    slow.set(step, { name: step, ageMs: row.age_ms, reportedMs: ms, ...(typeof row.stage === "string" ? { stage: row.stage } : {}) });
  }
  return [...slow.values()]
    .filter((s) => s.reportedMs >= bootMs && s.reportedMs > (settled.get(s.name) ?? -Infinity) && nowMs - s.reportedMs <= freshMs)
    .sort((a, b) => b.ageMs - a.ageMs)[0];
}
