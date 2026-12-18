import { systemClock, type Clock } from "./clock.js";
import { recycleYieldDetail } from "./recycle-yield.js";

export interface SkillEvalControlInput {
  /** Fixed approved finish boundary; progress and retries cannot renew it. */
  finishByMs?: number;
  shutdownReserveMs?: number;
  signal?: AbortSignal;
  clock?: Clock;
}
export interface SkillEvalControl {
  readonly signal: AbortSignal;
  checkpoint(): boolean;
  cancel(reason: string): void;
  dispose(): void;
}
/** BACKSTOP: cooperative polling of a fixed deadline, not proof of descendant termination. */
export const SKILL_EVAL_CONTROL_POLL_MS = 100;

/** Absent input is inert. This cancels the entire attempt loop, not an inactivity clock.
 * It is NOT a process-tree boundary. No caller may release capacity on this signal alone. */
export function createSkillEvalControl(input?: SkillEvalControlInput): SkillEvalControl | undefined {
  if (input === undefined) return undefined;
  const { finishByMs, shutdownReserveMs, signal } = input, clock = input.clock ?? systemClock;
  let shutdownAtMs: number | undefined;
  if (finishByMs !== undefined || shutdownReserveMs !== undefined) {
    if (finishByMs === undefined || shutdownReserveMs === undefined || !Number.isSafeInteger(finishByMs) ||
        !Number.isSafeInteger(shutdownReserveMs) || shutdownReserveMs <= 0 || finishByMs < shutdownReserveMs) {
      throw new Error("invalid fixed eval deadline/shutdown reserve");
    }
    shutdownAtMs = finishByMs - shutdownReserveMs;
  } else if (signal === undefined) return undefined;

  const controller = new AbortController();
  const cancel = (): void => { controller.abort(shutdownAtMs === undefined ? signal?.reason : "operator-cancellation"); };
  const checkpoint = (): boolean => {
    if (shutdownAtMs === undefined) {
      // Poll a live recycle signal at the boundary even when synchronous work delayed its interval.
      if (signal?.aborted === false) recycleYieldDetail(signal);
      return !controller.signal.aborted;
    }
    try {
      const now = clock.now();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error("eval clock unavailable");
      if (now >= shutdownAtMs) controller.abort("fixed-eval-shutdown-deadline");
    } catch (error) {
      const reason = `eval-deadline-observation-unavailable: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
      controller.abort(reason);
    }
    return !controller.signal.aborted;
  };
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  checkpoint();
  const timer = shutdownAtMs === undefined ? undefined : setInterval(checkpoint, SKILL_EVAL_CONTROL_POLL_MS);
  timer?.unref();
  return { signal: controller.signal, checkpoint, cancel: reason => controller.abort(reason),
    dispose: () => { clearInterval(timer); signal?.removeEventListener("abort", cancel); } };
}
