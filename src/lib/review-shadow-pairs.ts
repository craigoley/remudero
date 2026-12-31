/**
 * lib/review-shadow-pairs.ts — W1-T15448: a live review is paired with a shadow review on the other provider.
 *
 * W1-T12145 scores reviewer models against known answers, but only on historical cases and only while the fleet reads
 * idle, which it rarely does: by 2026-11-30 it had measured nothing. This module pairs LIVE reviews instead. After a
 * live review posts at a head, one shadow review of that head runs on the other provider (the W1-T12145 runner shape:
 * `rmd review --reviewer-shadow --reviewer-model <provider>:<model>`), which posts no status, comment or label. Each
 * pair is one `review.shadow_pair` row; once the pull request's later history decides which verdict was right, the
 * pair gets one `review.shadow_pair.scored` row, and {@link pairScores} turns those into the per-model false-FAIL and
 * detection scores {@link scoreCalibrationModel} reports.
 *
 * ADMISSION is the shadow provider's measured headroom ({@link comparisonEligibility}, which stops before live work does). A pair
 * without headroom is skipped, and its row names the short resource. W1-T20384: a shadow on Codex also needs a place in the
 * fleet's budget (review-shadow-budget.ts), asked last, so a head that gives way for another reason takes no place.
 * W1-T17811: a pair also gives way while another green pull request waits for its review ({@link comparisonReviewHold}),
 * and never starts on a pull request that is no longer open. W1-T19296: nor while a container restart waits, and a running
 * one ends itself then (`comparisonRestartSignal` in review.ts); either way its row is `skipped` with `restart`.
 *
 * This module never changes which verdict gates a merge: the shadow publishes nothing, and nothing here reads a pair
 * back into a live decision (W1-T15449 will read the scores).
 */
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { systemClock, type Clock } from "./clock.js";
import { isWorkerProviderId, type Config } from "./config.js";
import { otherWorkerProviders, type WorkerProviderId } from "./config-schema.js";
import { appendLedger } from "./ledger.js";
import { createLedgerRotationMemo, readLedgerUnionRecordsMemoized, type LedgerRotationMemo } from "./ledger-union.js";
import { ghJsonAsync } from "./github-transport.js";
import { resolveProviderRoutingPolicy } from "./provider-routing-policy.js";
import { recyclePauseDetail } from "./recycle-yield.js";
import { comparisonReviewHold } from "./review-precedence.js";
import { liveShadowBudget, sampleShadowHead, type BudgetPlace, type ShadowBudgetPort } from "./review-shadow-budget.js";
import {
  CALIBRATION_HEAD_FLAG, calibrationCaseResult, readCalibrationAttemptRows, REVIEWER_MODEL_PIN_FLAG, reviewedByModel, scoreCalibrationModel,
  type CalibrationModel, type CalibrationModelScore, type CalibrationOutcomeInput, type CalibrationRun,
} from "./reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG, REVIEWER_SHADOW_STEP_PREFIX, REVIEWER_SHADOW_VERDICT_STEP } from "./reviewer-health.js";
import { settledVerdict, VERDICT_OUTCOME_STEP, verdictOutcomeOf } from "./verdict-calibration.js";
import { readClaudeProviderCapacity } from "./worker.js";
import { comparisonEligibility, comparisonReservePercent, readCodexCapacity, type ProviderCapacity } from "./worker-provider.js";

/** One pair: both providers, models, verdicts and per-criterion disagreements, or a skip naming the short resource. */
export const REVIEW_SHADOW_PAIR_STEP = "review.shadow_pair" as const;
/** One decided pair: which verdict the pull request's later history showed right, and on what basis. */
export const REVIEW_SHADOW_PAIR_SCORED_STEP = "review.shadow_pair.scored" as const;

/** The providers a pair compares: each live review on one is shadowed on the other. */
const PAIRED_PROVIDER: Partial<Record<WorkerProviderId, WorkerProviderId>> = { claude: "codex", codex: "claude" };

/** The shadow's own verdict row (W1-T10269), which this task's review.ts change gives per-criterion met values. */
const SHADOW_VERDICT_STEP = `${REVIEWER_SHADOW_STEP_PREFIX}${REVIEWER_SHADOW_VERDICT_STEP}`;
/** `rmd review`'s row when a shadow pinned to a head finds its open pull request moved on. `judged` says whether it
 *  judged the pinned head all the same (W1-T18708); a record-only review judges nothing. */
export const REVIEW_SHADOW_HEAD_MOVED_STEP = "review.shadow_head_moved";
const SHADOW_HEAD_MOVED_STEP = `${REVIEWER_SHADOW_STEP_PREFIX}${REVIEW_SHADOW_HEAD_MOVED_STEP}`;
/** `rmd review`'s row when its reviewer threw: its `error` says why a shadow gave no verdict. */
const SHADOW_REVIEWER_ERROR_STEP = `${REVIEWER_SHADOW_STEP_PREFIX}review.reviewer.error`;

export type PairVerdict = "PASS" | "FAIL";

export interface PairCriterion {
  claim: string;
  met: boolean;
}

/** A posted live review, as its `review.posted` row names it. */
export interface PostedLiveReview {
  prUrl: string;
  headSha: string;
  provider: WorkerProviderId;
  model: string;
  verdict: PairVerdict;
  criteria: PairCriterion[];
  ts: string;
  reviewAttemptId?: string;
  /** The task's declared risk, when the review names one: half of the head's stratum in the shadow budget. */
  taskRisk?: string;
}

type Row = Record<string, unknown>;

/** The criteria a verdict carries, or undefined when any entry lacks a claim or a boolean met. */
function criteriaOf(value: unknown): PairCriterion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PairCriterion[] = [];
  for (const c of value) {
    if (c === null || typeof c !== "object") return undefined;
    const { claim, met } = c as Row;
    if (typeof claim !== "string" || typeof met !== "boolean") return undefined;
    out.push({ claim, met });
  }
  return out;
}

/** A live `review.posted` row as a review a shadow can pair with, or undefined: a non-terminal state, a row naming no
 *  worker provider and model, or a verdict without readable criteria is no live review to pair. */
export function postedLiveReviewOf(row: Row): PostedLiveReview | undefined {
  if (row.step !== "review.posted" || (row.state !== "success" && row.state !== "failure")) return undefined;
  if (typeof row.pr_url !== "string" || typeof row.head_sha !== "string" || typeof row.ts !== "string") return undefined;
  const model = reviewedByModel(row);
  if (model === undefined || !isWorkerProviderId(model.provider)) return undefined;
  const verdict = row.decision_verdict;
  const criteria = verdict !== null && typeof verdict === "object" ? criteriaOf((verdict as Row).criteria) : undefined;
  if (criteria === undefined) return undefined;
  return {
    prUrl: row.pr_url, headSha: row.head_sha, provider: model.provider, model: model.model,
    verdict: row.state === "success" ? "PASS" : "FAIL", criteria, ts: row.ts,
    ...(typeof row.review_attempt_id === "string" ? { reviewAttemptId: row.review_attempt_id } : {}),
    ...(typeof row.task_risk === "string" ? { taskRisk: row.task_risk } : {}),
  };
}

/** The provider a live review on `provider` is shadowed on, or undefined when no pairing covers it. */
export const shadowProviderOf = (provider: WorkerProviderId): WorkerProviderId | undefined => PAIRED_PROVIDER[provider];

/** The model that served the newest live review on `provider` (routed, else served, else requested): a shadow's pin.
 *  A live Codex review's requested model is its mount's Claude alias, which Codex cannot run. */
export function latestModelOf(provider: WorkerProviderId, rows: readonly Row[]): string | undefined {
  let newest: { ts: string; model: string } | undefined;
  for (const row of rows) {
    if (row.step !== "review.posted" || typeof row.ts !== "string") continue;
    const provenance = (row.evaluator_provenance ?? {}) as Row;
    const model = [provenance.routedModel, provenance.servedModel, provenance.requestedModel]
      .find((m): m is string => typeof m === "string" && m !== "");
    if (provenance.provider === provider && model !== undefined && (newest === undefined || row.ts > newest.ts)) newest = { ts: row.ts, model };
  }
  return newest?.model;
}

/** Whether a shadow of a live review starts: admitted on the shadow provider's measured headroom, or skipped with why. */
export type ShadowPairAdmission =
  | { admitted: true; provider: WorkerProviderId; model: string; headroomPercent: number | null }
  | { admitted: false; provider?: WorkerProviderId; short: "no-paired-provider" | "no-shadow-model" | "capacity-unread" | "headroom" | "no-pr-number" |
    "reviews-waiting" | "pull-request-not-open" | "restart" | "budget-sample" | "budget-spent" | "budget-duplicate" | "budget-unread";
    reason: string; headroomPercent: number | null };

/**
 * The capacity half of one live review's admission: the shadow provider's measured headroom, by
 * {@link comparisonEligibility} over its capacity reading and reserve, so real work outlasts it.
 */
export function shadowPairAdmission(
  live: Pick<PostedLiveReview, "provider">,
  shadowModel: string | undefined,
  capacity: ProviderCapacity | undefined,
  reservePercent: number,
): ShadowPairAdmission {
  const provider = shadowProviderOf(live.provider);
  if (provider === undefined) {
    return { admitted: false, short: "no-paired-provider", reason: `no pairing shadows a live review on ${live.provider}`, headroomPercent: null };
  }
  if (shadowModel === undefined) {
    return { admitted: false, provider, short: "no-shadow-model", reason: `no live review names a ${provider} model to pin`, headroomPercent: null };
  }
  if (capacity === undefined) {
    return { admitted: false, provider, short: "capacity-unread", reason: `${provider} capacity could not be read`, headroomPercent: null };
  }
  const eligibility = comparisonEligibility(capacity, reservePercent);
  const needed = comparisonReservePercent(reservePercent);
  if (!eligibility.eligible) {
    const short = eligibility.reason === "unreadable" ? "capacity-unread" : "headroom";
    const where = eligibility.headroomPercent === null ? "no readable window" : `${eligibility.headroomPercent}% remaining`;
    return { admitted: false, provider, short, reason: `${provider} is ${eligibility.reason ?? "ineligible"} (${where}, reserve ${needed}%)`,
      headroomPercent: eligibility.headroomPercent };
  }
  // A shadow runs on subscription headroom only: the auction's credits lane is spend past the reserve, and a measurement
  // that publishes nothing never spends what a build would need. No subscription headroom is a headroom skip.
  if (eligibility.lane !== undefined) {
    return { admitted: false, provider, short: "headroom",
      reason: `${provider} has no subscription headroom above the reserve (${eligibility.headroomPercent ?? "no"}% remaining, reserve ${needed}%); ` +
        `the ${eligibility.lane} lane is not spent on a shadow`, headroomPercent: eligibility.headroomPercent };
  }
  return { admitted: true, provider, model: shadowModel, headroomPercent: eligibility.headroomPercent };
}

/** What one shadow review gave: its verdict and criteria, or null with the reason it gave none. */
export interface ShadowReviewOutcome {
  verdict: PairVerdict | null;
  criteria: PairCriterion[] | null;
  costUsd: number | null;
  reason?: string;
  /** The pull request held a newer head when this review started; it judged the paired head all the same. */
  headMoved?: true;
}

/** The shadow's outcome from the rows it wrote under its attempt id: the W1-T12145 case result (the right head, the
 *  pinned model, a finished reviewer) plus the per-criterion met values its verdict row names. */
export function shadowReviewOutcome(
  live: Pick<PostedLiveReview, "headSha" | "criteria">,
  model: CalibrationModel,
  rows: readonly Row[],
  exit: { code: number | undefined; failure?: string },
): ShadowReviewOutcome {
  const moved = rows.findLast((r) => r.step === SHADOW_HEAD_MOVED_STEP);
  if (moved !== undefined && moved.judged !== true) {
    return { verdict: null, criteria: null, costUsd: null,
      reason: `the pull request moved to ${String(moved.current_head_sha)} before the shadow started; no shadow judged the paired head` };
  }
  const result = calibrationCaseResult({ headSha: live.headSha }, model, rows, exit);
  if (result.verdict === null) return { verdict: null, criteria: null, costUsd: result.costUsd, ...(result.reason === undefined ? {} : { reason: result.reason }) };
  const criteria = criteriaOf(rows.findLast((r) => r.step === SHADOW_VERDICT_STEP)?.criteria);
  if (criteria === undefined) return { verdict: null, criteria: null, costUsd: result.costUsd, reason: "the shadow verdict row names no per-criterion verdicts" };
  if (moved === undefined) return { verdict: result.verdict, criteria, costUsd: result.costUsd };
  // The criteria of a pull request without a task are in its text, which can change with the head.
  const claims = (side: readonly PairCriterion[]): string => JSON.stringify(side.map(({ claim }) => claim).sort());
  if (claims(criteria) !== claims(live.criteria)) {
    return { verdict: null, criteria: null, costUsd: result.costUsd, headMoved: true, reason: "the pull request's criteria changed after the live review" };
  }
  return { verdict: result.verdict, criteria, costUsd: result.costUsd, headMoved: true };
}

/** One criterion the two reviews read differently. */
export interface CriterionDisagreement {
  criterion: number;
  claim: string;
  live_met: boolean;
  shadow_met: boolean;
}

/** Every criterion the live and shadow reviews disagree on, matched by claim text (a criterion's number is its live
 *  position, from 1). A claim only one side judged is no disagreement: there is nothing to compare. */
export function criterionDisagreements(live: readonly PairCriterion[], shadow: readonly PairCriterion[]): CriterionDisagreement[] {
  const shadowByClaim = new Map(shadow.map((c) => [c.claim, c.met]));
  const out: CriterionDisagreement[] = [];
  live.forEach((c, i) => {
    const shadowMet = shadowByClaim.get(c.claim);
    if (shadowMet !== undefined && shadowMet !== c.met) out.push({ criterion: i + 1, claim: c.claim, live_met: c.met, shadow_met: shadowMet });
  });
  return out;
}

const liveFields = (live: PostedLiveReview): Row => ({
  provider: live.provider, model: live.model, verdict: live.verdict, criteria: live.criteria,
  ...(live.reviewAttemptId === undefined ? {} : { review_attempt_id: live.reviewAttemptId }),
});

/** The pair row for a skipped shadow: no review ran, and the row names the short resource. */
export function skippedPairRow(live: PostedLiveReview, admission: Extract<ShadowPairAdmission, { admitted: false }>, at: string): Row {
  return {
    step: REVIEW_SHADOW_PAIR_STEP, outcome: "skipped", at, pr_url: live.prUrl, head_sha: live.headSha, live: liveFields(live),
    ...(admission.provider === undefined ? {} : { shadow_provider: admission.provider }),
    short_resource: admission.short, reason: admission.reason, headroom_percent: admission.headroomPercent,
  };
}

/** The pair row for a shadow that ran: both providers, models and verdicts, and every criterion they disagree on. */
export function shadowPairRow(
  live: PostedLiveReview,
  admission: Extract<ShadowPairAdmission, { admitted: true }>,
  outcome: ShadowReviewOutcome,
  shadowAttemptId: string,
  at: string,
  startedAt: string = at,
): Row {
  return {
    step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at, started_at: startedAt, pr_url: live.prUrl, head_sha: live.headSha, live: liveFields(live),
    shadow: {
      provider: admission.provider, model: admission.model, verdict: outcome.verdict, criteria: outcome.criteria,
      review_attempt_id: shadowAttemptId, cost_usd: outcome.costUsd, ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(outcome.headMoved ? { head_moved: true } : {}),
    },
    headroom_percent: admission.headroomPercent,
    disagreements: outcome.criteria === null ? null : criterionDisagreements(live.criteria, outcome.criteria),
  };
}

// ── Scoring ────────────────────────────────────────────────────────────────────────────────────

/** One side of a decided-or-pending pair. */
export interface PairSide {
  provider: string;
  model: string;
  verdict: PairVerdict;
  criteria: PairCriterion[];
}

/** A pair both of whose reviews gave a verdict: the only pairs a later history can score. */
export interface ShadowPair {
  prUrl: string;
  headSha: string;
  at: string;
  /** When the shadow started: a review of a later head after this, even one posted while the shadow ran, is later history. */
  startedAt: string;
  live: PairSide;
  shadow: PairSide;
}

function sideOf(value: unknown): PairSide | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { provider, model, verdict, criteria } = value as Row;
  const parsed = criteriaOf(criteria);
  if (typeof provider !== "string" || typeof model !== "string" || (verdict !== "PASS" && verdict !== "FAIL") || parsed === undefined) return undefined;
  return { provider, model, verdict, criteria: parsed };
}

/** A paired row as a scorable pair, or undefined: a skip, or a pair one of whose reviews gave no verdict. */
export function shadowPairFromRow(row: Row): ShadowPair | undefined {
  if (row.step !== REVIEW_SHADOW_PAIR_STEP || row.outcome !== "paired") return undefined;
  if (typeof row.pr_url !== "string" || typeof row.head_sha !== "string" || typeof row.at !== "string") return undefined;
  const live = sideOf(row.live);
  const shadow = sideOf(row.shadow);
  const startedAt = typeof row.started_at === "string" ? row.started_at : row.at;
  return live && shadow ? { prUrl: row.pr_url, headSha: row.head_sha, at: row.at, startedAt, live, shadow } : undefined;
}

/** What the pull request's later history says about a pair. */
export type PairDecision =
  | { decided: false; reason: string }
  | { decided: true; right: PairVerdict; basis: "reverted" | "followup_fixed" | "merged-clean" | "later-head-fixed"; claim?: string };

/** The history a pair is scored against: the outcome rows of merged heads and the live reviews of later heads. */
export interface PairHistory {
  outcomes: readonly CalibrationOutcomeInput[];
  laterReviews: readonly PostedLiveReview[];
}

/**
 * Which verdict a pair's later history shows right. The paired head merged and was reverted, or a fix named its task
 * (W1-T12425's `verdict_calibration.outcome`, read by {@link settledVerdict}): FAIL. It merged and stayed clean: PASS. It merged
 * and a later fix only changed the same files: undecided. It did not merge, and a later
 * head of the same pull request was reviewed with a criterion met that a side failed at the paired head: the later
 * head fixed it, so FAIL. Anything else is undecided, and an undecided pair is never scored.
 */
export function scorePair(pair: ShadowPair, history: PairHistory): PairDecision {
  const outcomes = history.outcomes.filter((o) => o.head_sha === pair.headSha);
  if (outcomes.length > 0) {
    const settled = settledVerdict(outcomes);
    if (settled === "sound") return { decided: true, right: "PASS", basis: "merged-clean" };
    if (settled === "unsettled") return { decided: false, reason: "a later fix changed the same files and does not name the task, so it shows no fault" };
    return { decided: true, right: "FAIL", basis: outcomes.some((o) => o.outcome === "reverted") ? "reverted" : "followup_fixed" };
  }
  const failed = bothSidesFailedClaims(pair);
  for (const later of history.laterReviews) {
    if (later.prUrl !== pair.prUrl || later.headSha === pair.headSha || later.ts <= pair.startedAt) continue;
    const fixed = later.criteria.find((c) => c.met && failed.has(c.claim));
    if (fixed !== undefined) return { decided: true, right: "FAIL", basis: "later-head-fixed", claim: fixed.claim };
  }
  const anyFailed = [...pair.live.criteria, ...pair.shadow.criteria].some((c) => !c.met);
  if (!anyFailed) return { decided: false, reason: "both reviews passed and the head has no merge outcome yet" };
  return {
    decided: false,
    reason: failed.size === 0
      ? "the reviews disagree on every failed criterion, so only the head's merge outcome decides it, and it has none yet"
      : "no later head fixed a criterion both reviews failed and the head has no merge outcome yet",
  };
}

/** The claims the live and shadow reviews BOTH failed at the paired head: a later head meeting one of these fixed what
 *  both saw. A claim only one side failed is a disagreement, which a later head's merge cannot settle. */
function bothSidesFailedClaims(pair: ShadowPair): Set<string> {
  const shadowFailed = new Set(pair.shadow.criteria.filter((c) => !c.met).map((c) => c.claim));
  return new Set(pair.live.criteria.filter((c) => !c.met && shadowFailed.has(c.claim)).map((c) => c.claim));
}

/** The scored row for a decided pair. */
export function scoredPairRow(pair: ShadowPair, decision: Extract<PairDecision, { decided: true }>, at: string): Row {
  const side = (s: PairSide): Row => ({ provider: s.provider, model: s.model, verdict: s.verdict, right: s.verdict === decision.right });
  return {
    step: REVIEW_SHADOW_PAIR_SCORED_STEP, at, pr_url: pair.prUrl, head_sha: pair.headSha, right: decision.right, basis: decision.basis,
    ...(decision.claim === undefined ? {} : { claim: decision.claim }), ...(decision.basis === "followup_fixed" ? { fix_cites_task: true } : {}), live: side(pair.live), shadow: side(pair.shadow),
  };
}

/** Whether a scored row still counts. One written on a follow-up fix that is not known to name the task settled nothing. */
const scoreStands = (row: Row): boolean => row.basis !== "followup_fixed" || row.fix_cites_task === true;

/**
 * Per-model scores from scored pair rows, in {@link scoreCalibrationModel}'s shapes: a pair whose right verdict is
 * PASS is a control (a FAIL there is a false FAIL), one whose right verdict is FAIL is an escaped defect (a FAIL there
 * is a detection). Each rate carries its case count.
 */
export function pairScores(rows: readonly Row[]): CalibrationModelScore[] {
  const runs: CalibrationRun[] = [];
  const models = new Map<string, CalibrationModel>();
  const pairsByHead = new Map<string, ShadowPair>();
  for (const row of rows) {
    const pair = shadowPairFromRow(row);
    if (pair !== undefined) pairsByHead.set(`${pair.prUrl}\0${pair.headSha}`, pair);
  }
  for (const row of rows) {
    if (row.step !== REVIEW_SHADOW_PAIR_SCORED_STEP || (row.right !== "PASS" && row.right !== "FAIL") || !scoreStands(row)) continue;
    if (row.basis === "later-head-fixed") {
      // A later-head-fixed row written while one side met the claim decided a disagreement the head's merge outcome
      // alone decides: it counts for neither model. A row with no matching pair row is counted as before.
      const pair = pairsByHead.get(`${String(row.pr_url)}\0${String(row.head_sha)}`);
      if (pair !== undefined && !(typeof row.claim === "string" && bothSidesFailedClaims(pair).has(row.claim))) continue;
    }
    for (const s of [row.live, row.shadow]) {
      if (s === null || typeof s !== "object") continue;
      const { provider, model, verdict } = s as Row;
      if (typeof provider !== "string" || typeof model !== "string" || (verdict !== "PASS" && verdict !== "FAIL")) continue;
      models.set(`${provider}:${model}`, { provider, model });
      runs.push({
        epoch: 0, caseId: `${String(row.pr_url)}@${String(row.head_sha)}`, kind: row.right === "PASS" ? "control" : "escaped-defect",
        provider, model, verdict, costUsd: null, durationMs: 0, at: typeof row.at === "string" ? row.at : "", incumbent: false,
      });
    }
  }
  return [...models.values()].sort((a, b) => `${a.provider}:${a.model}`.localeCompare(`${b.provider}:${b.model}`))
    .map((m) => scoreCalibrationModel(m, runs));
}

/** The rows' history by what a pair looks it up by, so scoring a pair reads its own head's outcomes and its own pull request's
 *  reviews, not every one there is. Each list keeps the rows' order. */
export function pairHistoryOf(rows: readonly Row[]): (pair: Pick<ShadowPair, "prUrl" | "headSha">) => PairHistory {
  const outcomes = new Map<string, CalibrationOutcomeInput[]>();
  const reviews = new Map<string, PostedLiveReview[]>();
  const add = <T>(lists: Map<string, T[]>, key: string, value: T): void => {
    const list = lists.get(key);
    if (list === undefined) lists.set(key, [value]);
    else list.push(value);
  };
  for (const row of rows) {
    const outcome = verdictOutcomeOf(row);
    if (outcome !== undefined) add(outcomes, outcome.head_sha, outcome);
    const live = postedLiveReviewOf(row);
    if (live !== undefined) add(reviews, live.prUrl, live);
  }
  return (pair) => ({ outcomes: outcomes.get(pair.headSha) ?? [], laterReviews: reviews.get(pair.prUrl) ?? [] });
}

/** Every pair the rows hold that later history now decides and no scored row covers yet, as its scored row. */
export function newlyScoredPairRows(rows: readonly Row[], at: string): Row[] {
  const scored = new Set(rows.filter((r) => r.step === REVIEW_SHADOW_PAIR_SCORED_STEP && scoreStands(r)).map((r) => `${String(r.pr_url)}\0${String(r.head_sha)}`));
  const historyOf = pairHistoryOf(rows);
  const out: Row[] = [];
  for (const row of rows) {
    const pair = shadowPairFromRow(row);
    if (pair === undefined) continue;
    const key = `${pair.prUrl}\0${pair.headSha}`;
    if (scored.has(key)) continue;
    const decision = scorePair(pair, historyOf(pair));
    if (!decision.decided) continue;
    scored.add(key);
    out.push(scoredPairRow(pair, decision, at));
  }
  return out;
}

// ── The pass ───────────────────────────────────────────────────────────────────────────────────

/** What a pairing call needs. Every leaf is injected, so a fixture starts no reviewer and reads no capacity. */
export interface ShadowPairPorts {
  /** Every row the pairing reads (review.posted, pair, scored and outcome rows) off the WHOLE ledger union. */
  readRows: () => Promise<Row[]>;
  capacity: (provider: WorkerProviderId) => Promise<ProviderCapacity | undefined>;
  reservePercent: number;
  /** Runs one shadow review of the live review's pull request with `model` pinned on `provider`; never publishes. */
  runShadow: (live: PostedLiveReview, model: CalibrationModel, attemptId: string) => Promise<ShadowReviewOutcome>;
  log: (row: Row) => void;
  clock: Clock;
  /** The shadow's review attempt id for a pull request number: `review-PR<n>-<uuid>`, the only shape `rmd review` accepts. */
  attemptId?: (prNumber: number) => string;
  /** W1-T17811: GitHub's state of the pull request now (`open` or `closed`); a throw or undefined is unread, and starts none. */
  prState: (prNumber: number) => Promise<string | undefined>;
  /** W1-T19296: the pause of a container restart that waits now, or undefined. An operator's own pause is not one. */
  restartWaiting?: () => string | undefined;
  /** W1-T20384: the fleet's budget for shadows on Codex now, or undefined when none applies. */
  budget?: () => ShadowBudgetPort | undefined;
}

export type ShadowPairResult = "paired" | "skipped" | "no-live-review" | "already-paired" | "in-flight";

/** Heads this process is pairing now: a second call for one head before its pair row lands starts no second shadow. */
const inFlight = new Set<string>();

/**
 * One live review's pairing, called after the review lane's live post settles. It finds the newest posted live
 * review of the pull request's head, starts exactly one shadow of it on the other provider when that provider's
 * measured headroom admits it (else writes a skipped row naming why), writes the pair row, and then scores every
 * pair the history now decides.
 */
export async function pairLiveReview(pr: { prUrl: string; headSha: string }, ports: ShadowPairPorts): Promise<ShadowPairResult> {
  const key = `${pr.prUrl}\0${pr.headSha}`;
  if (inFlight.has(key)) return "in-flight";
  inFlight.add(key);
  try {
    const rows = await ports.readRows();
    const result = await pairFromRows(pr, rows, ports);
    await scoreShadowPairs(ports);
    return result;
  } finally {
    inFlight.delete(key);
  }
}

async function pairFromRows(pr: { prUrl: string; headSha: string }, rows: readonly Row[], ports: ShadowPairPorts): Promise<ShadowPairResult> {
  // One shadow per head: a paired or skipped row settles the head; an `unread` row (no rows read) settles nothing.
  if (rows.some((r) => r.step === REVIEW_SHADOW_PAIR_STEP && (r.outcome === "paired" || r.outcome === "skipped") &&
    r.pr_url === pr.prUrl && r.head_sha === pr.headSha)) return "already-paired";
  const live = rows.map(postedLiveReviewOf).filter((r): r is PostedLiveReview => r !== undefined && r.prUrl === pr.prUrl && r.headSha === pr.headSha)
    .sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  if (live === undefined) return "no-live-review";
  const provider = shadowProviderOf(live.provider);
  const skip = (short: Extract<ShadowPairAdmission, { admitted: false }>["short"], reason: string): "skipped" => {
    ports.log(skippedPairRow(live, { admitted: false, provider, short, reason, headroomPercent: null }, ports.clock.iso()));
    return "skipped";
  };
  const held = comparisonReviewHold(prNumberOf(live.prUrl), ports.clock.now());
  if (held !== undefined) return skip("reviews-waiting", held);
  const restart = ports.restartWaiting?.();
  if (restart !== undefined) return skip("restart", restart);
  const budget = provider === "codex" ? ports.budget?.() : undefined;
  const enforced = budget?.policy.mode === "enforce";
  const sample = budget && sampleShadowHead(budget.policy, live);
  // Every row from here on says what the budget decided, or would have decided.
  const budgetFields: Row = { ...(budget && sample ? { review_budget: { mode: budget.policy.mode, ...sample, limit: budget.policy.maxPer24h } } : {}) };
  const log = (row: Row): void => ports.log({ ...row, ...budgetFields });
  const budgetSkip = (short: Extract<ShadowPairAdmission, { admitted: false }>["short"], reason: string, headroomPercent: number | null = null): "skipped" => {
    log(skippedPairRow(live, { admitted: false, provider, short, reason, headroomPercent }, ports.clock.iso()));
    return "skipped";
  };
  if (enforced && sample && !sample.sampled) {
    return budgetSkip("budget-sample", `the shadow budget samples ${sample.share} of ${sample.risk}-risk heads that ${sample.live_model} reviewed, and not this one`);
  }
  const model = provider === undefined ? undefined : latestModelOf(provider, rows);
  let capacity: ProviderCapacity | undefined;
  try {
    capacity = provider === undefined || model === undefined ? undefined : await ports.capacity(provider);
  } catch {
    // An unread capacity admits nothing: the skipped row says `capacity-unread`, never a guessed headroom.
    capacity = undefined;
  }
  const admission = shadowPairAdmission(live, model, capacity, ports.reservePercent);
  if (!admission.admitted) {
    log(skippedPairRow(live, admission, ports.clock.iso()));
    return "skipped";
  }
  const prNumber = prNumberOf(live.prUrl);
  if (prNumber === undefined) {
    log(skippedPairRow(live, { admitted: false, provider: admission.provider, short: "no-pr-number",
      reason: `the pull request URL ${live.prUrl} names no number`, headroomPercent: admission.headroomPercent }, ports.clock.iso()));
    return "skipped";
  }
  let state: string;
  try {
    state = await ports.prState(prNumber) ?? "unread";
  } catch (error) {
    // Unread is not open: the skipped row carries why, and no reviewer is spent on a pull request that may be gone.
    state = `unread (${String((error as Error)?.message ?? error)})`;
  }
  if (state !== "open") return budgetSkip("pull-request-not-open", `the pull request's state is ${state}, not open`);
  if (budget && sample?.sampled) {
    // The reads above take time: a review that began to wait meanwhile still goes first, and no place is taken for a head that gives way.
    const heldNow = enforced ? comparisonReviewHold(prNumber, ports.clock.now()) : undefined;
    if (heldNow !== undefined) return budgetSkip("reviews-waiting", heldNow, admission.headroomPercent);
    let place: BudgetPlace | { decision: "unread"; error: string };
    try {
      place = budget.take(live, ports.clock.now());
    } catch (error) {
      place = { decision: "unread", error: String((error as Error)?.message ?? error) };
    }
    budgetFields.review_budget = { ...(budgetFields.review_budget as Row), ...place };
    if (enforced && place.decision !== "admitted") {
      return budgetSkip(`budget-${place.decision}`, place.decision === "unread" ? `the fleet's shadow budget could not be read: ${place.error}`
        : place.decision === "duplicate" ? "another process already took this head's place in the shadow budget"
        : `the fleet's shadow budget is spent: ${place.used} of ${budget.policy.maxPer24h} in 24 hours`, admission.headroomPercent);
    }
  }
  const attemptId = (ports.attemptId ?? shadowAttemptIdFor)(prNumber);
  const startedAt = ports.clock.iso();
  let outcome: ShadowReviewOutcome;
  try {
    outcome = await ports.runShadow(live, { provider: admission.provider, model: admission.model }, attemptId);
  } catch (error) {
    // A shadow that could not run gave no verdict: the pair row records why and the pair is never scored.
    outcome = { verdict: null, criteria: null, costUsd: null, reason: `the shadow review could not run: ${String((error as Error)?.message ?? error)}` };
  }
  const gaveWay = outcome.verdict === null ? ports.restartWaiting?.() : undefined;
  if (gaveWay !== undefined) {
    log({ ...skippedPairRow(live, { admitted: false, provider: admission.provider, short: "restart", reason: gaveWay,
      headroomPercent: admission.headroomPercent }, ports.clock.iso()), started_at: startedAt, review_attempt_id: attemptId, cost_usd: outcome.costUsd });
    return "skipped";
  }
  log(shadowPairRow(live, admission, outcome, attemptId, ports.clock.iso(), startedAt));
  return "paired";
}

// ── The production leaves ──────────────────────────────────────────────────────────────────────

/** The steps the pairing reads. */
export const SHADOW_PAIR_READ_STEPS = ["review.posted", REVIEW_SHADOW_PAIR_STEP, REVIEW_SHADOW_PAIR_SCORED_STEP, VERDICT_OUTCOME_STEP];

const SHADOW_PAIR_STEPS = new Set(SHADOW_PAIR_READ_STEPS);
let shadowPairRotations: LedgerRotationMemo | undefined;

/** A `review.posted` row cut to the fields the pairing reads ({@link postedLiveReviewOf}, {@link latestModelOf}); every other
 *  row is returned as it is. On 2026-12-05 the 15,662 posted rows of the union were 96% of the 85 MB the memo kept. */
export function pairingRowOf(row: Row): Row {
  if (row.step !== "review.posted") return row;
  const out: Row = {};
  for (const key of ["ts", "step", "state", "pr_url", "head_sha", "review_attempt_id", "task_risk"]) if (key in row) out[key] = row[key];
  const provenance = row.evaluator_provenance;
  if (provenance !== null && typeof provenance === "object") {
    const kept: Row = {};
    for (const key of ["provider", "requestedModel", "routedModel", "servedModel"]) if (key in provenance) kept[key] = (provenance as Row)[key];
    out.evaluator_provenance = kept;
  } else if ("evaluator_provenance" in row) out.evaluator_provenance = provenance;
  const verdict = row.decision_verdict;
  if (verdict !== null && typeof verdict === "object") {
    const criteria = (verdict as Row).criteria;
    out.decision_verdict = { criteria: Array.isArray(criteria)
      ? criteria.map((c) => (c !== null && typeof c === "object" ? { claim: (c as Row).claim, met: (c as Row).met } : c)) : criteria };
  } else if ("decision_verdict" in row) out.decision_verdict = verdict;
  return out;
}

/** Every pairing row of the whole ledger union, archives included. An incomplete union throws: a pairing over a short
 *  history would start a second shadow of a head already paired, or score a pair twice.
 *  A rotation never changes once cut, so its pairing rows are kept from the first read and each later read parses only
 *  the live file. On 2026-12-04 each live review started two whole-union reads of 1.5 GB of archives, and three were
 *  in flight at once holding 96 MB of kept lines between them. */
export async function readShadowPairRows(stateDir: string): Promise<Row[]> {
  shadowPairRotations ??= createLedgerRotationMemo((rows) => rows.flatMap((row) => typeof row.step === "string" && SHADOW_PAIR_STEPS.has(row.step) ? [pairingRowOf(row)] : []),
    { holder: "review-shadow-pairs", durableDigest: { reducerVersion: "4" }, writeRetention: appendLedger });
  const read = await readLedgerUnionRecordsMemoized(stateDir, shadowPairRotations, { step: SHADOW_PAIR_READ_STEPS, refuseIncomplete: true });
  if (!read.ok) throw new Error(`the ledger union under ${stateDir} is incomplete; unread: ${read.unread.join(", ")}`);
  return read.rows.flatMap((row) => Array.isArray(row) ? [] : [pairingRowOf(row)]);
}

/** The `rmd review` arguments of one shadow: the live review's pull request, shadow mode, the model pinned. Every other
 *  provider is excluded by the caller's option flags, so the shadow runs only on the paired provider. */
export function shadowReviewArgs(repo: string, model: CalibrationModel, headSha: string): string[] {
  return ["--repo", repo, REVIEWER_SHADOW_FLAG, CALIBRATION_HEAD_FLAG, headSha, REVIEWER_MODEL_PIN_FLAG, `${model.provider}:${model.model}`];
}

/** A shadow's review attempt id, in the one shape `rmd review` accepts: `review-PR<n>-<uuid>`. */
export const shadowAttemptIdFor = (prNumber: number): string => `review-PR${prNumber}-${randomUUID()}`;

/** The review command the shadow runs through: the review lane's own (`rmd review` in process). */
export type ShadowReviewCommand = (
  pr: string,
  args: string[],
  opts: { executionMode: "semantic"; reviewAttemptId?: string; excludeProviders?: readonly WorkerProviderId[] },
) => Promise<number>;

/** The pull request number a pull request URL names, or undefined. */
const prNumberOf = (url: string): number | undefined => {
  const m = /\/pull\/([1-9][0-9]*)$/.exec(url);
  return m ? Number(m[1]) : undefined;
};

/**
 * The live pairing ports of a review lane: the whole-union read beside its ledger, each provider's live capacity read
 * (the auction's own readers), the routing policy's reserve, and the lane's own review command run in shadow mode
 * with the model pinned and every other provider excluded. The shadow publishes nothing (W1-T10269).
 */
export function liveShadowPairPorts(w: { config: Config; ledgerPath: string; owner: string; repo: string; runId: string; reviewCommand: ShadowReviewCommand;
  readPull?: (args: string[]) => Promise<unknown> }): ShadowPairPorts {
  const stateDir = dirname(w.ledgerPath);
  const reservePercent = resolveProviderRoutingPolicy(w.config.root, w.config).reservePercent;
  return {
    readRows: () => readShadowPairRows(stateDir),
    capacity: (provider) => provider === "codex" ? readCodexCapacity(w.config, { reservePercent })
      : provider === "claude" ? readClaudeProviderCapacity(w.config) : Promise.resolve(undefined),
    reservePercent,
    restartWaiting: () => recyclePauseDetail(w.config.root),
    budget: () => liveShadowBudget(w.config),
    prState: async (prNumber) => {
      const pull = await (w.readPull ?? ((args) => ghJsonAsync(args)))(["api", `repos/${w.owner}/${w.repo}/pulls/${prNumber}`]) as { state?: unknown } | undefined;
      return typeof pull?.state === "string" ? pull.state : undefined;
    },
    runShadow: async (live, model, attemptId) => {
      const prNumber = prNumberOf(live.prUrl);
      if (prNumber === undefined) return { verdict: null, criteria: null, costUsd: null, reason: `the pull request URL ${live.prUrl} names no number` };
      const sinceIso = systemClock.iso();
      const code = await w.reviewCommand(String(prNumber), shadowReviewArgs(w.repo, model, live.headSha), {
        executionMode: "semantic", reviewAttemptId: attemptId, excludeProviders: otherWorkerProviders(model.provider),
      });
      const rows = await readCalibrationAttemptRows(stateDir, attemptId, sinceIso);
      const failure = rows.findLast((r) => r.step === SHADOW_REVIEWER_ERROR_STEP)?.error;
      return shadowReviewOutcome(live, model, rows, { code, ...(typeof failure === "string" ? { failure } : {}) });
    },
    log: (row) => appendLedger(w.ledgerPath, { run_id: w.runId, task_id: "REVIEWER-CALIBRATION", lane: "review", ...row, step: String(row.step) }),
    clock: systemClock,
  };
}

/**
 * The review lane's hook: start one pairing and never reject into the lane. A pairing that throws past its own
 * handling (an unreadable ledger union) writes an `unread` row naming why, so a missing pair is never silent.
 */
export function shadowPairHook(ports: ShadowPairPorts): (pr: { prUrl: string; headSha: string }) => void {
  return (pr) => {
    void pairLiveReview(pr, ports).catch((e: unknown) =>
      ports.log({ step: REVIEW_SHADOW_PAIR_STEP, outcome: "unread", at: ports.clock.iso(), pr_url: pr.prUrl, head_sha: pr.headSha,
        reason: String((e as Error)?.message ?? e) }));
  };
}

/** Score every pair the ledger now decides and no scored row covers yet; returns how many it scored. */
export async function scoreShadowPairs(ports: Pick<ShadowPairPorts, "readRows" | "log" | "clock">): Promise<number> {
  const rows = newlyScoredPairRows(await ports.readRows(), ports.clock.iso());
  for (const row of rows) ports.log(row);
  return rows.length;
}

/**
 * The measurement cadence's scoring: it writes the `verdict_calibration.outcome` rows that decide most pairs, so it
 * scores them in the same fire rather than leaving them until another full review settles. A history that cannot be
 * read in full writes an `unread` row naming why and scores nothing.
 */
export async function scoreShadowPairsFromLedger(ledgerPath: string, runId: string, clock: Clock): Promise<number> {
  const log = (row: Row): void =>
    appendLedger(ledgerPath, { run_id: runId, task_id: "REVIEWER-CALIBRATION", lane: "measurement-cadence", ...row, step: String(row.step) });
  try {
    return await scoreShadowPairs({ readRows: () => readShadowPairRows(dirname(ledgerPath)), log, clock });
  } catch (e) {
    log({ step: REVIEW_SHADOW_PAIR_STEP, outcome: "unread", at: clock.iso(), reason: String((e as Error)?.message ?? e) });
    return 0;
  }
}
