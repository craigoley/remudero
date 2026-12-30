import { basename, dirname } from "node:path";
import { median, MIN_POINTS, SIGNAL_SIGMAS } from "./host-resource-gardener.js";
import { ledgerLineDigests, readLedgerUnionRecords, rotationStampIso } from "./ledger-union.js";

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

/** How many of a model's latest calls the bound is fit to. MEASURED on the fleet's review status timelines: from the
 *  merge of W1-T14038 (Dec 2 12:20 UTC) to Dec 5 14:00 UTC, 139 of 679 review runs (20%) were taken over as "owner
 *  proven dead", against 19 of 915 (2%) in the four days before, and those runs held 24% of review lane time. The
 *  remudero-ops withheld-verdict holds (#2668, #2702, #3032) name every withheld attempt in those chains
 *  reviewer-duration-tail. A fit to the whole live ledger is fixed at what a quiet host takes, so when a burst slows
 *  every review, the slow ones are stopped and rerun from the start, on the host that is already short of lanes.
 *  A fit to the latest calls judges a run against what reviews take now. MEASURED, the durations are right-skewed and
 *  their spread is a multiple, not a fixed number of ms: the log sd is 1.34 for sonnet and 0.40 for gpt-6.2-sol. A
 *  three-sigma rule on raw ms puts a heavy-tailed model's bound near its median and stops its healthy slow reviews, so
 *  the bound is fit to log durations, where that spread is symmetric. */
export const REVIEWER_TAIL_RECENT_CALLS = 50;

/** The row each duration-tail stop writes (src/cli/commands/review.ts) when it aborts the reviewer. */
export const REVIEWER_TAIL_STOPPED_STEP = "review.reviewer.tail_stopped";

/** Names a record-only judge's rows: they carry the shadow step name (W1-T15438), marked `record_only: true`, or, for a row
 *  written before that mark, known by its run's own receipt row. A comparison shadow's rows are a diagnostic and are not
 *  a review call of the model, so they never train the bound. */
export type ReviewerTailRecordOnlyNames = { shadowStep: (step: string) => string; receiptStep: string };

/** The gardener's three-sigma noise rule for a constant fit to one model's latest calls, taken on log durations: the
 *  median times exp(three sigmas of the logs' MAD), never below the same rule on raw durations. A window with no spread
 *  keeps exactly its median, since the plain median is scaled rather than exp of the median log. A call the tail stopped is
 *  counted at the time it had run when stopped: it needed at least that long, and leaving it out fits the bound only to
 *  the calls that already fit under it, so it could never move up while it stops runs. A record-only judge's calls count
 *  like the posting host's. Stops older than the model's oldest completion still in the ledger are left out: rotation
 *  keeps the newest rows of each step across every model, so once another model's completions push this model's out,
 *  only its older stops would be left, and a fit to stops alone says nothing about what its reviews take now. */
export function reviewerDurationTail(
  rows: readonly Record<string, unknown>[], model: string, recordOnly?: ReviewerTailRecordOnlyNames,
): number | undefined {
  const window = recentReviewerCalls(rows, model, recordOnly);
  const durations = window.map((call) => call.ms);
  if (durations.length < MIN_POINTS) return undefined;
  // W1-T16963: never below the window's second-longest completion (none with fewer than two), so a run is stopped only
  // once it has outlasted all but one healthy review the bound was fit to. A stopped call never raises this floor.
  const completions = window.flatMap((call) => call.stopped ? [] : [call.ms]).sort((a, b) => b - a);
  const healthyFloor = completions.length < 2 ? 0 : completions[1]!;
  const center = median(durations);
  const noise = 1.4826 * median(durations.map((ms) => Math.abs(ms - center)));
  const logs = durations.map((ms) => Math.log(ms));
  const logCenter = median(logs);
  const logNoise = 1.4826 * median(logs.map((ln) => Math.abs(ln - logCenter)));
  return Math.max(center + SIGNAL_SIGMAS * noise, center * Math.exp(SIGNAL_SIGMAS * logNoise), healthyFloor);
}

/** The model's latest calls the bound is fit to, oldest first. */
function recentReviewerCalls(
  rows: readonly Record<string, unknown>[], model: string, recordOnly?: ReviewerTailRecordOnlyNames,
): Array<{ ms: number; stopped: boolean }> {
  const recordedRuns = new Set(recordOnly === undefined ? [] : rows.flatMap((row) =>
    row.step === recordOnly.receiptStep && typeof row.run_id === "string" ? [row.run_id] : []));
  const judged = (row: Record<string, unknown>) => row.record_only === true ||
    (typeof row.run_id === "string" && recordedRuns.has(row.run_id));
  const isStep = (row: Record<string, unknown>, step: string) => row.step === step ||
    (recordOnly !== undefined && row.step === recordOnly.shadowStep(step) && judged(row));
  const calls = rows.flatMap((row) => {
    if (row.routed_model !== model) return [];
    if (isStep(row, REVIEWER_TAIL_STOPPED_STEP)) {
      const stopped = row.observed_duration_ms;
      return typeof stopped === "number" && Number.isFinite(stopped) && stopped > 0 ? [{ ms: stopped, stopped: true }] : [];
    }
    const ms = row.worker_duration_ms;
    return isStep(row, "review.reviewer") && row.subtype === "success" &&
      (row.verdict === undefined || row.verdict === "success") && row.worker_exit !== "signal" && !servedNoModel(row) &&
      typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? [{ ms, stopped: false }] : [];
  });
  const firstCompletion = calls.findIndex((call) => !call.stopped);
  return (firstCompletion < 0 ? [] : calls.slice(firstCompletion)).slice(-REVIEWER_TAIL_RECENT_CALLS);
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

/** W1-T19981: how long one shell command of a reviewer may run: the review's bound less the median healthy review of the
 *  model, so a command that hangs still leaves an ordinary review's time for the verdict. Undefined, so the worker's own
 *  limit applies, without a bound, a healthy review to measure, or any time beside the median; never above `maxMs`. */
export function reviewerCommandLimitMs(
  rows: readonly Record<string, unknown>[], model: string, boundMs: number | undefined, maxMs: number,
  recordOnly?: ReviewerTailRecordOnlyNames,
): number | undefined {
  const healthy = recentReviewerCalls(rows, model, recordOnly).flatMap((call) => call.stopped ? [] : [call.ms]);
  if (boundMs === undefined || healthy.length === 0) return undefined;
  const limitMs = Math.floor(boundMs - median(healthy));
  return limitMs > 0 ? Math.min(limitMs, maxMs) : undefined;
}

/** How many withheld attempts at an input were real evaluations: every one but the duration-tail stops. Nothing a fix
 *  round or another provider can do ends such a stop, only a longer bound, which the next review of that input arms itself. */
export function withheldBesideTailStops(attempts: readonly { cause: string }[]): number {
  return attempts.filter((attempt) => attempt.cause !== REVIEWER_DURATION_TAIL).length;
}

/** The steps a review reads to count its prior duration-tail stops: the posting host's withheld row, a record-only judge's
 *  shadow row, that judge's run receipt, and the posted verdict that ends a withheld streak. */
export function reviewerTailHistorySteps(shadowStep: string, receiptStep: string): string[] {
  return ["review.posted", "review.semantic_incomplete", shadowStep, receiptStep];
}

/** PR-21708: a rotation can leave a withheld stop and its run receipt only in an archive (a host that rotated on a
 *  retention list without them, before upgrading). Read this PR's rows of {@link reviewerTailHistorySteps} from the
 *  archives cut within the PR's lifetime, drop any copy that live history still holds, and merge the rest into live by
 *  time, so the count sees the PR's whole history in order. W1-T20002: each archive's rows of these steps are kept beside
 *  it, for every PR, so a review opens only an archive that no review has read. */
export async function reviewerTailHistory(
  ledgerPath: string,
  liveRows: readonly Record<string, unknown>[],
  prUrl: string,
  steps: readonly string[],
  opts: { prCreatedAt?: string; signal?: AbortSignal } = {},
): Promise<Array<Record<string, unknown>>> {
  const created = Date.parse(opts.prCreatedAt ?? "");
  const wanted = new Set(steps);
  const stateDir = dirname(ledgerPath);
  const archived = await readLedgerUnionRecords(stateDir, {
    step: [...wanted], includeLive: false, signal: opts.signal,
    rotationLines: ledgerLineDigests(stateDir, { holder: "reviewer-tail-history", version: "1", steps }),
    where: (row) => row.pr_url === prUrl && !(typeof row.ts === "string" && Date.parse(row.ts) < created),
    selectRotation: (entry) => !(Date.parse(rotationStampIso(basename(entry.path)) ?? "") < created),
  });
  const live = new Set(liveRows.flatMap((row) => typeof row.step === "string" && wanted.has(row.step) ? [JSON.stringify(row)] : []));
  return mergedByTime(archived.filter((row) => !live.has(JSON.stringify(row))), liveRows);
}

/** Merges two histories, each already oldest first, by each row's `ts`, so a verdict that rotation retained in live keeps
 *  its place before a newer stop that only an archive holds. A row with no readable `ts` from the archive goes first: the
 *  archive holds what was cut before live began. */
function mergedByTime(
  archived: readonly Record<string, unknown>[], live: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const at = (row: Record<string, unknown>): number => typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
  const older = archived.every((row) => Number.isFinite(at(row)))
    ? archived.map((row, index) => ({ row, index })).sort((a, b) => at(a.row) - at(b.row) || a.index - b.index).map(({ row }) => row)
    : [...archived];
  const merged: Array<Record<string, unknown>> = [];
  let a = 0;
  let l = 0;
  while (a < older.length || l < live.length) {
    const archivedAt = a < older.length ? at(older[a]!) : Number.NaN;
    const liveAt = l < live.length ? at(live[l]!) : Number.NaN;
    const takeArchived = l >= live.length ||
      (a < older.length && (!Number.isFinite(archivedAt) || !Number.isFinite(liveAt) || archivedAt <= liveAt));
    merged.push(takeArchived ? older[a++]! : live[l++]!);
  }
  return merged;
}

/** PR-21708: the rows that count as withheld at a review input. A record-only judge writes its withheld row under the
 *  shadow name (W1-T15438), so that row counts too, unless the posting host's own row for the same review attempt is
 *  already there. A comparison shadow's row is a diagnostic run and never widens the real review's bound: a judge's row
 *  carries `record_only`, and one written before that mark existed is known by its run's own receipt row, which a
 *  comparison run never writes. */
export function withheldReviewRows(
  rows: readonly Record<string, unknown>[], shadowStep: string, receiptStep: string,
): Array<Record<string, unknown>> {
  const recordedRuns = new Set(rows.flatMap((row) =>
    row.step === receiptStep && typeof row.run_id === "string" ? [row.run_id] : []));
  const postedAttempts = new Set(rows.flatMap((row) =>
    row.step === "review.semantic_incomplete" && typeof row.review_attempt_id === "string" ? [row.review_attempt_id] : []));
  return rows.flatMap((row) => row.step !== shadowStep ? [row]
    : row.record_only !== true && !(typeof row.run_id === "string" && recordedRuns.has(row.run_id)) ? []
    : typeof row.review_attempt_id === "string" && postedAttempts.has(row.review_attempt_id) ? []
    : [{ ...row, step: "review.semantic_incomplete" }]);
}
