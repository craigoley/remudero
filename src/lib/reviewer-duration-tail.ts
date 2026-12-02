import { median, MIN_POINTS, SIGNAL_SIGMAS } from "./host-resource-gardener.js";

export const REVIEWER_DURATION_TAIL = "reviewer-duration-tail";

/** The gardener's three-sigma noise rule for a constant fit to one model's successful durations. */
export function reviewerDurationTail(rows: readonly Record<string, unknown>[], model: string): number | undefined {
  const durations = rows.flatMap((row) => {
    const ms = row.worker_duration_ms;
    return row.step === "review.reviewer" && row.routed_model === model && row.subtype === "success" &&
      (row.verdict === undefined || row.verdict === "success") && row.worker_exit !== "signal" &&
      typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? [ms] : [];
  });
  if (durations.length < MIN_POINTS) return undefined;
  const center = median(durations);
  const noise = 1.4826 * median(durations.map((ms) => Math.abs(ms - center)));
  return center + SIGNAL_SIGMAS * noise;
}
