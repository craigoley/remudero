import { REVIEWER_DURATION_TAIL } from "./reviewer-duration-tail.js";

const HOUR_MS = 3_600_000;
const WINDOW_MS = 7 * 24 * HOUR_MS;

export interface ReviewerTailWindowCounts {
  attempts: number;
  tailWithheld: number;
  unreadable: number;
}

export type ReviewerTailWindowOutcome =
  | { state: "unknown"; reason: "ledger-unavailable" | "invalid-anchor" }
  | { state: "pending"; hoursFilled: number }
  | { state: "verdict"; before: ReviewerTailWindowCounts; after: ReviewerTailWindowCounts };

/** Compare complete seven-day windows without turning missing evidence into zero attempts. */
export function reviewerTailWindowOutcome({ rows, anchorMs, nowMs }: {
  rows: readonly unknown[] | undefined;
  anchorMs: number;
  nowMs: number;
}): ReviewerTailWindowOutcome {
  if (rows === undefined) return { state: "unknown", reason: "ledger-unavailable" };
  if (!Number.isFinite(anchorMs) || !Number.isFinite(nowMs)) return { state: "unknown", reason: "invalid-anchor" };
  if (nowMs < anchorMs + WINDOW_MS) {
    return { state: "pending", hoursFilled: Math.max(0, Math.floor((nowMs - anchorMs) / HOUR_MS)) };
  }

  const before: ReviewerTailWindowCounts = { attempts: 0, tailWithheld: 0, unreadable: 0 };
  const after: ReviewerTailWindowCounts = { attempts: 0, tailWithheld: 0, unreadable: 0 };
  for (const value of rows) {
    const row = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
    const ts = typeof row?.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    if (!Number.isFinite(ts) || ts > nowMs) {
      // Unplaceable evidence affects both windows; it cannot safely be assigned to either one.
      before.unreadable++;
      after.unreadable++;
      continue;
    }
    if (row?.step !== "review.reviewer" || typeof row.verdict !== "string") continue;
    const window = ts >= anchorMs - WINDOW_MS && ts < anchorMs ? before
      : ts >= anchorMs && ts < anchorMs + WINDOW_MS ? after : undefined;
    if (window === undefined) continue;
    window.attempts++;
    if (row.verdict === REVIEWER_DURATION_TAIL) window.tailWithheld++;
  }
  return { state: "verdict", before, after };
}
