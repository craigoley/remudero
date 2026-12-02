/**
 * Open-PR build backoff: new implement builds slow down as the open-PR board grows, so review and
 * fix lanes get the host back.
 *
 * Operator ruling 2026-12-01: full admission at or under `startOpenPrs` open PRs, a smooth backoff
 * between `startOpenPrs` and `stopOpenPrs`, and no new builders at or over `stopOpenPrs`. Every
 * number and the curve's shape are policy (plan/policy.yaml `sweep.buildBackoff*`).
 *
 * The count is the WHOLE open board the daemon dispatches for (fleet-owned plus foreign, drafts
 * included), not the fleet-owned count the WIP budget reads (W1-T5046): every open PR waits on the
 * same review and fix lanes, whoever opened it. On 2026-12-01 core had 55 open PRs and only 6 were
 * fleet-owned, so an owned-only count would never have backed off.
 *
 * This is a CEILING on build lanes, applied inside {@link "./drain.js".laneDispatchBudget}. It only
 * lowers what the other governors already allow. Review and fix admission are untouched, and they
 * count every live run child against the host worker budget (worker.ts `activeWorkerCount`), so a
 * build that does not start leaves its slot to them.
 */

/** The backoff's policy: thresholds and curve shape. */
export interface OpenPrBuildBackoffPolicy {
  /** At or under this many open PRs every build lane is admitted. */
  startOpenPrs: number;
  /** At or over this many open PRs no new build is admitted. Must be greater than `startOpenPrs`. */
  stopOpenPrs: number;
  /** The curve's shape between the two thresholds: 1 is linear; above 1 backs off faster early;
   *  below 1 keeps more lanes until near the stop. */
  curveExponent: number;
}

export type OpenPrBuildBackoffTier = "full" | "backoff" | "stopped";

/** One reading of the backoff for a given board count and lane pool. */
export interface OpenPrBuildBackoffReading {
  tier: OpenPrBuildBackoffTier;
  /** The share of the lane pool admitted, from 1 (full) to 0 (stopped). */
  fraction: number;
  /** Build lanes admitted: `ceil(laneCount * fraction)`, so the last lane closes exactly at the stop. */
  laneCeiling: number;
  openPrCount: number;
  laneCount: number;
}

/** The backoff for `openPrCount` open PRs over a pool of `laneCount` build lanes. Pure. */
export function openPrBuildBackoff(openPrCount: number, laneCount: number, policy: OpenPrBuildBackoffPolicy): OpenPrBuildBackoffReading {
  const lanes = Math.max(0, Math.trunc(laneCount));
  const open = Math.max(0, openPrCount);
  const fraction = backoffFraction(open, policy);
  const tier: OpenPrBuildBackoffTier = fraction >= 1 ? "full" : fraction <= 0 ? "stopped" : "backoff";
  return { tier, fraction, laneCeiling: Math.ceil(lanes * fraction), openPrCount: open, laneCount: lanes };
}

function backoffFraction(open: number, { startOpenPrs, stopOpenPrs, curveExponent }: OpenPrBuildBackoffPolicy): number {
  if (open <= startOpenPrs) return 1;
  if (open >= stopOpenPrs) return 0;
  const remaining = (stopOpenPrs - open) / (stopOpenPrs - startOpenPrs);
  return Math.pow(remaining, curveExponent);
}

/** The ledger fields one backoff reading writes. */
export function openPrBuildBackoffFields(reading: OpenPrBuildBackoffReading, policy: OpenPrBuildBackoffPolicy): Record<string, unknown> {
  return {
    tier: reading.tier,
    open_pr_count: reading.openPrCount,
    lane_count: reading.laneCount,
    lane_ceiling: reading.laneCeiling,
    fraction: Math.round(reading.fraction * 1000) / 1000,
    start_open_prs: policy.startOpenPrs,
    stop_open_prs: policy.stopOpenPrs,
    curve_exponent: policy.curveExponent,
  };
}

export const OPEN_PR_BUILD_BACKOFF_STEP = "dispatch.open_pr_backoff";

/** Logs one {@link OPEN_PR_BUILD_BACKOFF_STEP} row each time the lane ceiling changes, so the ledger
 *  shows when backoff starts, moves and ends without a row on every tick. */
export function createOpenPrBuildBackoffLogger(log: (step: string, payload: Record<string, unknown>) => void):
  (reading: OpenPrBuildBackoffReading | undefined, policy: OpenPrBuildBackoffPolicy | undefined) => void {
  let last: string | undefined;
  return (reading, policy) => {
    if (!reading || !policy) return;
    const key = `${reading.tier}:${reading.laneCeiling}:${reading.laneCount}`;
    if (key === last) return;
    last = key;
    log(OPEN_PR_BUILD_BACKOFF_STEP, openPrBuildBackoffFields(reading, policy));
  };
}
