/**
 * lib/model-trial-reviews.ts — how the two models of a registered trial did as reviewers of the same pull request heads.
 *
 * review-trial-pairs.ts has both models review a head whose live review has posted; neither review publishes anything. This
 * module scores those pairs once the pull request's later history says what the right verdict was:
 *
 *  - DETECTION: the live review failed the head and a later head met a criterion it had failed, so the defect was real. A model
 *    is right when it fails one of those criteria at the paired head. A merged head that was reverted counts too.
 *  - CLEAN PASS: the head merged, and no revert or follow-up fix is recorded `horizonHours` later. A model is right when it passes.
 *
 * The truth comes from the live reviewer and the history, never from either model's shadow. Where the live reviewer is the
 * baseline model, only defects the baseline caught once can count, which favours the baseline. A model that gave no verdict on
 * a head the other judged is wrong there; a head neither judged is not scored. A pair one of whose models was never asked about the
 * head ({@link neverAsked}) compares nothing, whichever model it was: it leaves the score, and `notAsked` counts it.
 */
import { isMergedLedgerRow } from "./ledger-carry.js";

/** verdict-calibration.ts's step. Importing it from there would close a module cycle through worker.ts. */
const VERDICT_OUTCOME_STEP = "verdict_calibration.outcome";

/** One head both models of a trial reviewed. */
export const MODEL_TRIAL_REVIEW_STEP = "model_trial.review_pair" as const;
/** The rows {@link scoreTrialReviews} reads. */
export const MODEL_TRIAL_REVIEW_STEPS: readonly string[] = [MODEL_TRIAL_REVIEW_STEP, "review.posted", "verdict.merged", "verdict", "pr.terminal", VERDICT_OUTCOME_STEP];

const HOUR_MS = 3_600_000;
type Row = Record<string, unknown>;
type Arm = "baseline" | "candidate";

export const REVIEW_METRICS = ["detection", "cleanPass"] as const;
export type ReviewMetric = (typeof REVIEW_METRICS)[number];

export interface TrialReviewCounts {
  bothRight: number;
  onlyBaseline: number;
  onlyCandidate: number;
  neither: number;
  noVerdict: Record<Arm, number>;
  /** Decided heads left out of the score because this model was never asked about them. */
  notAsked: Record<Arm, number>;
  /** The billed or notional cost of the scored reviews that name one. */
  costUsd: Record<Arm, number>;
  costReviews: Record<Arm, number>;
}

const record = (value: unknown): Row => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {});

/** The claims a verdict judged `met` or not. */
const claims = (value: unknown, met: boolean): string[] => (Array.isArray(value) ? value : [])
  .flatMap((entry) => { const { claim, met: judged } = record(entry); return typeof claim === "string" && judged === met ? [claim] : []; });

const emptyCounts = (): TrialReviewCounts => ({ bothRight: 0, onlyBaseline: 0, onlyCandidate: 0, neither: 0,
  noVerdict: { baseline: 0, candidate: 0 }, notAsked: { baseline: 0, candidate: 0 }, costUsd: { baseline: 0, candidate: 0 }, costReviews: { baseline: 0, candidate: 0 } });

/** What review-shadow-pairs.ts's `shadowReviewOutcome` says when the pull request, not the model, left a head without a verdict: it moved
 *  before the review started, or its criteria changed. The reason is all that the rows since 2026-12-22 carry. A test holds both texts
 *  to that function, so a reworded reason fails there. */
const NEVER_ASKED = /^the pull request(?: moved to \S+ before the shadow started|'s criteria changed after the live review)/;

/** Whether a model was never asked to judge the paired head. A review that started and then failed was asked, and counts. */
export const neverAsked = (arm: Record<string, unknown>): boolean =>
  arm.verdict === null && typeof arm.reason === "string" && NEVER_ASKED.test(arm.reason);

/** The paired counts of one trial's reviews as of `nowMs`. Pure; a head is scored once, from its first pair. */
export function scoreTrialReviews(rows: readonly Row[], trialId: string, horizonHours: number, nowMs: number): Record<ReviewMetric, TrialReviewCounts> {
  const at = (row: Row): number => Date.parse(String(row.ts));
  const ordered = rows.filter((row) => at(row) <= nowMs).sort((a, b) => at(a) - at(b));
  const reviews = new Map<string, Row[]>();
  const merged = new Map<string, number>();
  const outcomes = new Map<string, Set<unknown>>();
  for (const row of ordered) {
    const url = String(row.pr_url);
    if (row.step === "review.posted" && (row.state === "success" || row.state === "failure")) reviews.set(url, [...(reviews.get(url) ?? []), row]);
    else if (isMergedLedgerRow(row) && !merged.has(url)) merged.set(url, Date.parse(String(row.merged_at ?? row.ts)));
    else if (row.step === VERDICT_OUTCOME_STEP) outcomes.set(String(row.head_sha), (outcomes.get(String(row.head_sha)) ?? new Set()).add(row.outcome));
  }
  const counts = { detection: emptyCounts(), cleanPass: emptyCounts() };
  const seen = new Set<string>();
  for (const pair of ordered) {
    if (pair.step !== MODEL_TRIAL_REVIEW_STEP || pair.trial_id !== trialId || pair.outcome !== "paired") continue;
    const [url, head] = [String(pair.pr_url), String(pair.head_sha)];
    if (seen.has(`${url}\0${head}`)) continue;
    seen.add(`${url}\0${head}`);
    const live = record(pair.live);
    const started = Date.parse(String(pair.started_at));
    const later = (reviews.get(url) ?? []).filter((row) => row.head_sha !== head && at(row) > started);
    const mergedAt = merged.get(url);
    const mergedHead = mergedAt !== undefined && (reviews.get(url) ?? []).filter((row) => at(row) <= mergedAt).at(-1)?.head_sha === head;
    const outcome = outcomes.get(head) ?? new Set();
    const fixed = new Set(later.flatMap((row) => claims(record(row.decision_verdict).criteria, true)));
    const defects = claims(live.criteria, false).filter((claim) => fixed.has(claim));
    const reverted = mergedHead && outcome.has("reverted");
    const clean = mergedHead && live.verdict === "PASS" && nowMs >= mergedAt + horizonHours * HOUR_MS
      && !outcome.has("reverted") && !outcome.has("followup_fixed");
    const metric: ReviewMetric | undefined = defects.length > 0 || reverted ? "detection" : clean ? "cleanPass" : undefined;
    const arms = record(pair.arms);
    const [baseline, candidate] = [record(arms.baseline), record(arms.candidate)];
    const judged = (arm: Row): boolean => arm.verdict === "PASS" || arm.verdict === "FAIL";
    if (metric === undefined) continue;
    if (neverAsked(baseline) || neverAsked(candidate)) {
      if (neverAsked(baseline)) counts[metric].notAsked.baseline += 1;
      if (neverAsked(candidate)) counts[metric].notAsked.candidate += 1;
      continue;
    }
    if (!judged(baseline) && !judged(candidate)) continue;
    const right = (arm: Row): boolean => (metric === "cleanPass" ? arm.verdict === "PASS"
      : defects.length === 0 ? arm.verdict === "FAIL" : claims(arm.criteria, false).some((claim) => defects.includes(claim)));
    const tally = counts[metric];
    tally[right(baseline) ? (right(candidate) ? "bothRight" : "onlyBaseline") : right(candidate) ? "onlyCandidate" : "neither"] += 1;
    for (const [name, arm] of [["baseline", baseline], ["candidate", candidate]] as const) {
      if (!judged(arm)) tally.noVerdict[name] += 1;
      if (typeof arm.cost_usd === "number" && arm.cost_usd > 0) {
        tally.costUsd[name] += arm.cost_usd;
        tally.costReviews[name] += 1;
      }
    }
  }
  return counts;
}
