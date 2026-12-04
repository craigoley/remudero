import { median, MIN_POINTS, SIGNAL_SIGMAS } from "./host-resource-gardener.js";

export const REVIEWER_DURATION_TAIL = "reviewer-duration-tail";

/** W1-T15942: a call that served no model (a swallowed sign-in failure logged as a "success") never trains the bound.
 *  It is marked by all three at once: OBSERVED usage of 0 input and 0 output tokens, and no served model. A reply whose
 *  usage was unavailable (counters default to 0), or that names its served model, or that carries real tokens with
 *  `served_model` null (adapters that report none), still counts. */
function servedNoModel(row: Record<string, unknown>): boolean {
  const tokens = row.tokens;
  if (typeof tokens !== "object" || tokens === null) return false;
  const { input, output } = tokens as Record<string, unknown>;
  const usageObserved = row.token_usage_state === undefined || row.token_usage_state === "observed";
  return input === 0 && output === 0 && usageObserved && row.served_model == null;
}

/** The gardener's three-sigma noise rule for a constant fit to one model's successful durations. */
export function reviewerDurationTail(rows: readonly Record<string, unknown>[], model: string): number | undefined {
  const durations = rows.flatMap((row) => {
    const ms = row.worker_duration_ms;
    return row.step === "review.reviewer" && row.routed_model === model && row.subtype === "success" &&
      (row.verdict === undefined || row.verdict === "success") && row.worker_exit !== "signal" && !servedNoModel(row) &&
      typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? [ms] : [];
  });
  if (durations.length < MIN_POINTS) return undefined;
  const center = median(durations);
  const noise = 1.4826 * median(durations.map((ms) => Math.abs(ms - center)));
  return center + SIGNAL_SIGMAS * noise;
}

/** PR-21708: the tail is blind to how large the reviewed change is, so a large PR overran it on every provider and held
 *  until a new head was pushed (remudero-ops #2668, #2669, #2702, #2784). Each duration-tail stop already withheld at
 *  this input doubles the bound. Once the doubled bound reaches the reviewer's own clock bound, no tail stop is armed
 *  and the clock bound alone governs, so a repeat review of the same input always gets the room to finish. */
export function escalatedReviewerTailBound(
  tailMs: number | undefined, priorTailStops: number, clockBoundMs: number,
): number | undefined {
  if (tailMs === undefined) return undefined;
  const boundMs = tailMs * 2 ** Math.max(0, priorTailStops);
  return boundMs >= clockBoundMs ? undefined : boundMs;
}

/** Whether every withheld attempt at an input was a duration-tail stop: nothing a fix round or another provider can
 *  change, only a longer bound, which the next review of that input arms itself. */
export function onlyDurationTailStops(attempts: readonly { cause: string }[]): boolean {
  return attempts.length > 0 && attempts.every((attempt) => attempt.cause === REVIEWER_DURATION_TAIL);
}
