/**
 * A PASSED PR REFRESHED FOR MAIN'S CHANGE TO ITS OWN FILES HOLDS THOSE FILES UNTIL ITS REFRESHED HEAD SETTLES.
 *
 * The merge preflight refreshes a passed PR whose own file main changed (W1-T9536). Its new head then
 * re-runs ci-gate (p50 45 min) and its review, and on a busy file another PR merges a change to the same
 * file inside that window, so the refresh is wasted and taken again. Over 7 days to 2026-12-15, 31 of
 * 45 own-file code refreshes on merged PRs lost their lap that way (main changed the file before the new
 * head's CI was green): #22352 took three. A hold changes no gate: while it lasts, another PR whose files
 * meet the holder's waits to merge (retry later), so the holder's next lap finds main unchanged.
 * One ready passed PR may go ahead before the refreshed review passes; its arm receipt consumes that turn.
 *
 * A hold ends on the holder's own state, never on a chosen clock: it merges or closes, is armed, is
 * refreshed again (a newer hold replaces it), or its refreshed head reports a blocker that is not
 * progress (red CI, a red main, a failed review, a conflict, a hold). A red main ends every hold at once:
 * the newest `main.health.observed` row reading red lifts them all, before any holder's head is swept,
 * so a fix for main is never kept waiting by a hold. The row for a merge made outside the fleet comes late, so the arm
 * asks GitHub before it waits and leaves out a holder that is closed (`closedHolders`). A holder that never reports
 * expires at the {@link OWN_FILES_HOLD_QUANTILE} quantile of the lap time the ledger has measured
 * (refresh to settle, any refresh reason); with fewer laps than that quantile can tell from their
 * maximum, no hold applies. Rotation carries each settled lap whose rows it drops as one
 * {@link OWN_FILES_LAP_STEP} row, so the sample survives the live file's rotation.
 *
 * W1-T17030: a refresh made before any reviewer ran (its row's `before_review` field) holds nothing: no PASS
 * is at stake, so a PR nobody has passed never makes a passed one wait. It still settles a lap, is a lap
 * sample and counts toward the refresh bound; as the PR's newest refresh it replaces an earlier hold.
 */
import { OWN_FILE_REFRESH_STEP, PR_TERMINAL_STEP, settledRefreshLaps } from "./ledger-carry.js";
import { quantile } from "./model-canary-metrics.js";

export { droppedSettledLaps, OWN_FILES_LAP_STEP, settledLapRow, settledRefreshLaps, type SettledRefreshLap } from "./ledger-carry.js";
export const OWN_FILES_HOLD_STEP = OWN_FILE_REFRESH_STEP;
/** The quantile of measured laps past which a silent hold expires. */
export const OWN_FILES_HOLD_QUANTILE = 0.95;
/** The fewest settled laps whose nearest-rank quantile is not simply their maximum: derived, never chosen. */
export const OWN_FILES_HOLD_MIN_LAPS = Math.ceil(1 / (1 - OWN_FILES_HOLD_QUANTILE));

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
  /** Live holders this ready PR may go ahead of; consumed only by a successful arm or merge. */
  passedHolders?: string[];
}

function holderMayBePassed(rows: readonly Row[], hold: OwnFilesHold): boolean {
  const closed = rows.findLastIndex(row => row.step === PR_TERMINAL_STEP && row.pr_url === hold.prUrl);
  rows = rows.slice(closed + 1);
  if (rows.some(row => row.step === "automerge.armed" && Array.isArray(row.own_files_passed_holders) &&
    row.own_files_passed_holders.includes(hold.prUrl))) return false;
  // Refresh receipts survive for the holder's open life; arm rows keep only their newest tail.
  // Without an arm preceding that life, an absent pass receipt could have aged out. Keep waiting.
  const firstRefresh = rows.findIndex(row => isOwnFilesHoldRow(row) && row.pr_url === hold.prUrl);
  if (!rows.slice(0, firstRefresh).some(row => row.step === "automerge.armed")) return false;
  if (rows.slice(firstRefresh).some(row => row.step === "ledger.rotation_shed")) return false;
  const refreshed = rows.findLastIndex(row => row.step === OWN_FILES_HOLD_STEP && row.pr_url === hold.prUrl && row.ts === hold.since);
  // A retained refresh alone cannot prove its prior head passed; incomplete review history keeps the hold.
  const priorReview = rows.slice(0, refreshed).findLast(row => row.step === "review.posted" && row.pr_url === hold.prUrl &&
    typeof row.head_sha === "string" && row.head_sha === hold.priorHeadSha && (row.state === "success" || row.state === "failure"));
  if (priorReview === undefined || priorReview.state !== "success") return false;
  const review = rows.slice(refreshed + 1).findLast(row => row.step === "review.posted" && row.pr_url === hold.prUrl &&
    typeof row.head_sha === "string" && row.head_sha !== hold.priorHeadSha && (row.state === "success" || row.state === "failure"));
  return review?.state !== "success";
}

function isOwnFilesHoldRow(row: Row): boolean {
  return row.step === OWN_FILES_HOLD_STEP && row.reason === "main_changed_own_files" && row.own_files_cause === "overlap" &&
    row.before_review !== true && typeof row.pr_url === "string" && Array.isArray(row.own_files) && typeof row.ts === "string";
}

/** Settled lap times (ms) of every merge-preflight refresh the rows hold, any reason. */
export function measuredRefreshLapsMs(rows: readonly Row[]): number[] {
  return settledRefreshLaps(rows).map((lap) => lap.lap_ms);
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
  // A lap a rotation carried as a lap row has settled even when rotation dropped the row that settled it.
  const carried = new Set(settledRefreshLaps(rows).map((lap) => `${lap.pr_url}\u0000${lap.refreshed_at}`));
  const holds: OwnFilesHold[] = [];
  for (const [prUrl, i] of newest) {
    const row = rows[i]!;
    if (!isOwnFilesHoldRow(row)) continue;
    const since = Date.parse(String(row.ts));
    if (!Number.isFinite(since) || nowMs - since > expiryMs) continue;
    if (carried.has(`${prUrl}\u0000${String(row.ts)}`)) continue;
    holds.push({ prUrl, ...(typeof row.prior_head_sha === "string" ? { priorHeadSha: row.prior_head_sha } : {}),
      since: String(row.ts), files: (row.own_files as unknown[]).filter((f): f is string => typeof f === "string") });
  }
  return holds.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

/**
 * Whether `prUrl`, about to merge or arm with `prFiles`, waits for another PR's hold. Only a hold older
 * than the asking PR's own live hold counts, so holds queue first come, first served and never wait on
 * each other. `prFiles` undefined (unread) meets every hold. A ready, passed asking PR may go ahead
 * once per holder that has no passing review of its refreshed head. A holder in `closedHolders` holds nothing. Rows are read in ledger order.
 */
export function ownFilesHoldFor(
  rows: readonly Row[], prUrl: string, prFiles: readonly string[] | undefined, nowMs: number,
  readyPassed = false,
  passingHolders?: ReadonlySet<string>,
  closedHolders?: ReadonlySet<string>,
): OwnFilesHoldVerdict {
  const laps = measuredRefreshLapsMs(rows);
  const expiryMs = ownFilesHoldExpiryMs(laps);
  if (expiryMs === undefined) return { files: [], laps: laps.length };
  if (mainIsRed(rows)) return { files: [], expiryMs, laps: laps.length, mainRed: true };
  const holds = liveOwnFilesHolds(rows, nowMs, expiryMs);
  const own = holds.find((h) => h.prUrl === prUrl);
  const mine = prFiles === undefined ? undefined : new Set(prFiles);
  const passedHolders: string[] = [];
  for (const hold of holds) {
    if (hold.prUrl === prUrl || closedHolders?.has(hold.prUrl) === true) continue;
    if (own !== undefined && Date.parse(hold.since) >= Date.parse(own.since)) continue;
    const shared = mine === undefined ? hold.files : hold.files.filter((f) => mine.has(f));
    if (shared.length === 0) continue;
    if (readyPassed && mine !== undefined && (passingHolders === undefined || !passingHolders.has(hold.prUrl)) && holderMayBePassed(rows, hold)) {
      passedHolders.push(hold.prUrl);
      continue;
    }
    return { heldBy: hold, files: shared, expiryMs, laps: laps.length };
  }
  return { files: [], expiryMs, laps: laps.length, ...(passedHolders.length > 0 ? { passedHolders } : {}) };
}
