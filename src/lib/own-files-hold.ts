/**
 * A PASSED PR REFRESHED FOR MAIN'S CHANGE TO ITS OWN FILES HOLDS THOSE FILES UNTIL ITS REFRESHED HEAD SETTLES.
 *
 * The merge preflight refreshes a passed PR whose own file main changed (W1-T9536). Its new head then
 * re-runs ci-gate (p50 45 min) and its review, and on a busy file another PR merges a change to the same
 * file inside that window, so the refresh is wasted and taken again. Over 7 days to 2026-12-15, 31 of
 * 45 own-file code refreshes on merged PRs lost their lap that way (main changed the file before the new
 * head's CI was green): #22352 took three. A hold changes no gate: while it lasts, another PR whose files
 * meet the holder's waits to merge (retry later), so the holder's next lap finds main unchanged.
 *
 * A hold ends on the holder's own state, never on a chosen clock: it merges or closes, is armed, is
 * refreshed again (a newer hold replaces it), or its refreshed head reports a blocker that is not
 * progress (red CI, a red main, a failed review, a conflict, a hold). A red main ends every hold at once:
 * the newest `main.health.observed` row reading red lifts them all, before any holder's head is swept,
 * so a fix for main is never kept waiting by a hold. A holder that never reports
 * expires at the {@link OWN_FILES_HOLD_QUANTILE} quantile of the lap time the ledger has measured
 * (refresh to settle, any refresh reason); with fewer laps than that quantile can tell from their
 * maximum, no hold applies. Rotation carries each settled lap whose rows it drops as one
 * {@link OWN_FILES_LAP_STEP} row, so the sample survives the live file's rotation.
 */
import { PR_TERMINAL_STEP } from "./ledger-carry.js";
import { quantile } from "./model-canary-metrics.js";

export const OWN_FILES_HOLD_STEP = "automerge.direct_merge_updated";
/** The quantile of measured laps past which a silent hold expires. */
export const OWN_FILES_HOLD_QUANTILE = 0.95;
/** The fewest settled laps whose nearest-rank quantile is not simply their maximum: derived, never chosen. */
export const OWN_FILES_HOLD_MIN_LAPS = Math.ceil(1 / (1 - OWN_FILES_HOLD_QUANTILE));

/** Blockers a refreshed head reports while it is still on its way to merge; any other blocker ends its hold. */
const PROGRESS_BLOCKERS: ReadonlySet<string> = new Set(["awaiting-ci", "awaiting-review", "awaiting-arm", "armed-idle"]);
const SETTLING_STEPS: ReadonlySet<string> = new Set([
  PR_TERMINAL_STEP, "automerge.armed", "automerge.clean_status_direct_merge", OWN_FILES_HOLD_STEP,
]);

const MAIN_HEALTH_STEP = "main.health.observed";

type Row = Record<string, unknown>;

/** Whether the newest main-health observation the rows hold reads red. */
function mainIsRed(rows: readonly Row[]): boolean {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.step === MAIN_HEALTH_STEP && typeof row.state === "string") return row.state === "red";
  }
  return false;
}

export interface OwnFilesHold {
  prUrl: string;
  /** The head the refresh replaced. */
  priorHeadSha?: string;
  since: string;
  files: string[];
}

export interface OwnFilesHoldVerdict {
  /** The earliest live hold, older than any hold of the asking PR's own, whose files meet its files. */
  heldBy?: OwnFilesHold;
  /** The files both PRs touch. */
  files: string[];
  /** The expiry the measured laps give, or undefined when too few laps were measured (no hold applies). */
  expiryMs?: number;
  laps: number;
  /** True when main reads red, which lifts every hold. */
  mainRed?: boolean;
}

const prNumberOf = (url: string): number | undefined => {
  const n = Number(url.split("/").pop());
  return Number.isSafeInteger(n) ? n : undefined;
};

function rowIsFor(row: Row, prUrl: string): boolean {
  if (row.pr_url === prUrl) return true;
  return row.pr_url === undefined && typeof row.pr_number === "number" && row.pr_number === prNumberOf(prUrl);
}

function isOwnFilesHoldRow(row: Row): boolean {
  return row.step === OWN_FILES_HOLD_STEP && row.reason === "main_changed_own_files" && row.own_files_cause === "overlap" &&
    typeof row.pr_url === "string" && Array.isArray(row.own_files) && typeof row.ts === "string";
}

/** The first later row that ends a refresh's lap, or undefined while it is still unsettled. */
function settledAt(rows: readonly Row[], from: number, prUrl: string, priorHeadSha: unknown): string | undefined {
  for (let i = from + 1; i < rows.length; i++) {
    const row = rows[i]!;
    if (!rowIsFor(row, prUrl) || typeof row.ts !== "string") continue;
    if (SETTLING_STEPS.has(String(row.step))) return row.ts;
    if (row.step === "sweep.disposed" && row.head_sha !== priorHeadSha && typeof row.blocker === "string" &&
      !PROGRESS_BLOCKERS.has(row.blocker)) return row.ts;
  }
  return undefined;
}

/**
 * The row rotation writes for a settled lap whose refresh or settling row it drops (a merged PR's refresh rows
 * leave the live file, W1-T17015), so the measured sample the expiry reads survives rotation. Rotation's
 * per-step cap keeps the newest of them, as it does every decision-relevant step.
 */
export const OWN_FILES_LAP_STEP = "automerge.refresh_lap_settled";

/** A lap row names its PR as `lap_pr_url`, so no PR-keyed reader or prune takes a rotation row for PR activity. */
export function settledLapRow(lap: SettledRefreshLap): Record<string, unknown> {
  return { lap_pr_url: lap.pr_url, refreshed_at: lap.refreshed_at, lap_ms: lap.lap_ms };
}

export interface SettledRefreshLap {
  pr_url: string;
  refreshed_at: string;
  lap_ms: number;
}

const lapKey = (lap: SettledRefreshLap): string => `${lap.pr_url}\u0000${lap.refreshed_at}`;

/** Settled laps derived from the raw refresh rows the rows hold, any reason. */
function rawSettledLaps(rows: readonly Row[]): SettledRefreshLap[] {
  const laps: SettledRefreshLap[] = [];
  rows.forEach((row, i) => {
    if (row.step !== OWN_FILES_HOLD_STEP || typeof row.pr_url !== "string" || typeof row.ts !== "string") return;
    const end = settledAt(rows, i, row.pr_url, row.prior_head_sha);
    const ms = end === undefined ? NaN : Date.parse(end) - Date.parse(row.ts);
    if (Number.isFinite(ms) && ms >= 0) laps.push({ pr_url: row.pr_url, refreshed_at: row.ts, lap_ms: ms });
  });
  return laps;
}

/** Every settled lap the rows hold: derived from raw refresh rows, or carried by a rotation's lap row. One per refresh. */
export function settledRefreshLaps(rows: readonly Row[]): SettledRefreshLap[] {
  const byKey = new Map<string, SettledRefreshLap>();
  for (const row of rows) {
    if (row.step !== OWN_FILES_LAP_STEP || typeof row.lap_pr_url !== "string" || typeof row.refreshed_at !== "string" ||
      typeof row.lap_ms !== "number" || !Number.isFinite(row.lap_ms) || row.lap_ms < 0) continue;
    const lap = { pr_url: row.lap_pr_url, refreshed_at: row.refreshed_at, lap_ms: row.lap_ms };
    byKey.set(lapKey(lap), lap);
  }
  for (const lap of rawSettledLaps(rows)) byKey.set(lapKey(lap), lap);
  return [...byKey.values()];
}

/** Settled lap times (ms) of every merge-preflight refresh the rows hold, any reason. */
export function measuredRefreshLapsMs(rows: readonly Row[]): number[] {
  return settledRefreshLaps(rows).map((lap) => lap.lap_ms);
}

/**
 * The laps a rotation must write as {@link OWN_FILES_LAP_STEP} rows: each lap the raw rows `before` it settle
 * and the rows it keeps no longer hold. A lap only a carried lap row held is never written again, so the
 * step's cap ages those out.
 */
export function droppedSettledLaps(before: readonly Row[], kept: readonly Row[]): SettledRefreshLap[] {
  const still = new Set(settledRefreshLaps(kept).map(lapKey));
  return rawSettledLaps(before).filter((lap) => !still.has(lapKey(lap)));
}

/** The silent-hold expiry the measured laps give, or undefined below {@link OWN_FILES_HOLD_MIN_LAPS}. */
export function ownFilesHoldExpiryMs(laps: readonly number[]): number | undefined {
  if (laps.length < OWN_FILES_HOLD_MIN_LAPS) return undefined;
  return quantile(laps, OWN_FILES_HOLD_QUANTILE) ?? undefined;
}

/** Each PR's newest own-file hold that is still live at `nowMs`. */
export function liveOwnFilesHolds(rows: readonly Row[], nowMs: number, expiryMs: number): OwnFilesHold[] {
  const newest = new Map<string, number>();
  rows.forEach((row, i) => {
    if (row.step === OWN_FILES_HOLD_STEP && typeof row.pr_url === "string") newest.set(row.pr_url, i);
  });
  const holds: OwnFilesHold[] = [];
  for (const [prUrl, i] of newest) {
    const row = rows[i]!;
    if (!isOwnFilesHoldRow(row)) continue;
    const since = Date.parse(String(row.ts));
    if (!Number.isFinite(since) || nowMs - since > expiryMs) continue;
    if (settledAt(rows, i, prUrl, row.prior_head_sha) !== undefined) continue;
    holds.push({ prUrl, ...(typeof row.prior_head_sha === "string" ? { priorHeadSha: row.prior_head_sha } : {}),
      since: String(row.ts), files: (row.own_files as unknown[]).filter((f): f is string => typeof f === "string") });
  }
  return holds.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

/**
 * Whether `prUrl`, about to merge or arm with `prFiles`, waits for another PR's hold. Only a hold older
 * than the asking PR's own live hold counts, so holds queue first come, first served and never wait on
 * each other. `prFiles` undefined (unread) meets every hold. Rows are read in ledger order.
 */
export function ownFilesHoldFor(
  rows: readonly Row[], prUrl: string, prFiles: readonly string[] | undefined, nowMs: number,
): OwnFilesHoldVerdict {
  const laps = measuredRefreshLapsMs(rows);
  const expiryMs = ownFilesHoldExpiryMs(laps);
  if (expiryMs === undefined) return { files: [], laps: laps.length };
  if (mainIsRed(rows)) return { files: [], expiryMs, laps: laps.length, mainRed: true };
  const holds = liveOwnFilesHolds(rows, nowMs, expiryMs);
  const own = holds.find((h) => h.prUrl === prUrl);
  const mine = prFiles === undefined ? undefined : new Set(prFiles);
  for (const hold of holds) {
    if (hold.prUrl === prUrl) continue;
    if (own !== undefined && Date.parse(hold.since) >= Date.parse(own.since)) continue;
    const shared = mine === undefined ? hold.files : hold.files.filter((f) => mine.has(f));
    if (shared.length > 0) return { heldBy: hold, files: shared, expiryMs, laps: laps.length };
  }
  return { files: [], expiryMs, laps: laps.length };
}
