/**
 * lib/field-trials-cross-lab-review.ts — W1-T16225: THE CROSS-LAB REVIEW FIELD TRIAL, KEPT CURRENT BY THE DAILY PASS.
 *
 * Since #21630 (live 2026-12-03 18:04Z) `rmd review` prefers a reviewer from a different lab than the pull request's
 * writer and ledgers the choice as `review.cross_lab_reviewer`. This module pools the consenting ledgers' review rows into
 * the public input of the site's own derivation (remudero-site scripts/derive-cross-lab-review.mjs, PORTAL-T73): per
 * writer lab and reviewer model, the first reviews, how many passed and their dollars; and how often the preference
 * applied, reached the other lab or fell back to the writer's own.
 *
 * AGGREGATES ONLY. A row carries a lab, a model id and counts. No pull request number, head, task id, branch, review
 * reason or prompt text enters it; a model name the site would refuse is published under {@link decisionModelsSiteId};
 * a row with fewer than {@link CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS} first reviews is withheld here as well as by the site.
 * A NEW REVIEWER MODEL NEEDS NO HAND STEP: every served model with a first review is a row, whatever its name.
 */
import { fixedClock } from "./clock.js";
import { decisionModelsSiteId } from "./field-trials-decision-models.js";
import { openLedgerUnion } from "./ledger-union.js";
import { CROSS_LAB_REVIEWER_STEP, labOfProvider, type ModelLab } from "./review-cross-lab.js";

/** The site withholds a row under this many first reviews (remudero-site lib/cross-lab-review.ts MIN_FIRST_REVIEWS). */
export const CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS = 10;
/** The preference's first live instant: the core daemon booted onto #21630 then. No earlier review is counted. */
export const CROSS_LAB_PREFERENCE_LIVE_AT = "2026-12-03T18:04:46.000Z";
export const CROSS_LAB_REVIEW_WINDOW_START = CROSS_LAB_PREFERENCE_LIVE_AT;
/** The ledger steps the derivation reads; the union reader skips every other step. */
export const CROSS_LAB_REVIEW_STEPS = ["review.posted", "review.reviewer", CROSS_LAB_REVIEWER_STEP] as const;

/** The reviewer's lab as the site names it: a subscription lab, `other` for a provider of no single lab, else null. */
export type CrossLabReviewerLab = ModelLab | "other" | null;

export interface CrossLabReviewRowInput {
  writerLab: ModelLab;
  reviewerLab: CrossLabReviewerLab;
  reviewerModel: string;
  firstReviews: number;
  firstPasses: number;
  /** The site reads the first reviews' dollars under costUsd. Subscription work is priced at notional cost. */
  costUsd: number | null;
  settledUsd: number | null;
}

/** A writer cohort: one lab, or both (`mixed`), or none known (`unknown`). */
export type CrossLabWriterCohort = ModelLab | "mixed" | "unknown";
/** A core-side cohort row; mixed and unknown writers are kept here, never published as a lab. */
export type CrossLabCohortInput = Omit<CrossLabReviewRowInput, "writerLab"> & { writerLab: CrossLabWriterCohort };

/** Each preference row by reason class (review-cross-lab.ts); `fallback` counts runs with an unhonoured exclusion. */
export interface CrossLabSteeringByReason { steered: number; callerExclusion: number; mixedWriters: number; unknownWriter: number; fallback: number }

const STEERING_REASONS = {
  steered: "steered", callerExclusion: "caller-exclusion", mixedWriters: "mixed-writers",
  unknownWriter: "unknown-writer", fallback: "fallback",
} as const;

export interface CrossLabReviewInput {
  asOf: string;
  windowStart: typeof CROSS_LAB_REVIEW_WINDOW_START;
  /** The site's steering: preference applied, reached the other lab, fell back to the writer's lab. */
  steering: { preferred: number; crossLab: number; sameLabFallback: number };
  /** Core-side detail the site does not publish: every preference row by the class of its reason. */
  steeringByReason: CrossLabSteeringByReason;
  steeringRows: { reason: typeof STEERING_REASONS[keyof typeof STEERING_REASONS]; count: number }[];
  rows: CrossLabReviewRowInput[];
  /** Core-side detail the site does not publish: mixed and unknown writer cohorts, under the same minimum. */
  cohorts: CrossLabCohortInput[];
}

export type CrossLabReviewDerivation =
  | { state: "derived"; input: CrossLabReviewInput; withheldRows: number }
  | { state: "withheld"; reason: string };

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const timeOf = (row: Record<string, unknown>): number => Date.parse(str(row.ts) ?? "");
const WINDOW_START_MS = Date.parse(CROSS_LAB_REVIEW_WINDOW_START);

function reviewerLabOf(provider: unknown): CrossLabReviewerLab {
  const lab = labOfProvider(provider);
  if (lab !== undefined) return lab;
  return provider === "cash" ? "other" : null;
}

function reasonClass(row: Record<string, unknown>): keyof Omit<CrossLabSteeringByReason, "fallback"> | undefined {
  const reason = String(row.reason ?? "");
  if (Array.isArray(row.exclude_providers) && row.exclude_providers.length > 0) return "steered";
  if (reason.startsWith("keeps the caller's exclusion")) return "callerExclusion";
  if (/both wrote this pull request$/.test(reason)) return "mixedWriters";
  if (reason.startsWith("no writer of this pull request is known")) return "unknownWriter";
  return undefined;
}

/** The writer cohort a preference row named: one lab, `mixed` for both, `unknown` for none. */
function writerCohort(row: Record<string, unknown>): CrossLabWriterCohort {
  const labs = new Set(Array.isArray(row.author_labs) ? row.author_labs.filter((lab): lab is ModelLab => lab === "anthropic" || lab === "openai") : []);
  if (labs.size === 0) return "unknown";
  return labs.size === 1 ? [...labs][0]! : "mixed";
}

/** A posted review that judged the head: a fresh verdict, never a reused or re-discriminated one. */
function isJudgedReview(row: Record<string, unknown>): boolean {
  return row.step === "review.posted" && (row.state === "success" || row.state === "failure")
    && row.review_reused !== true && row.review_discriminated !== true && str(row.pr_url) !== undefined && str(row.ts) !== undefined;
}

const headKey = (row: Record<string, unknown>): string => `${String(row.pr_url)} ${String(row.head_sha)}`;
const sessionOf = (row: Record<string, unknown>): string | undefined =>
  str((row.evaluator_provenance as Record<string, unknown> | undefined)?.sessionId);

/**
 * W1-T16225: the site's input from the review rows of core's ledger. Pure: the caller reads the ledger.
 *
 * A first review is the earliest judged `review.posted` of a pull request over its whole history; only first reviews from
 * the preference's first live instant ({@link CROSS_LAB_PREFERENCE_LIVE_AT}) count. Its writer cohort is the one the
 * preference row of THAT review's head named, so a later head another lab fixed never rewrites it. A cohort of one lab is
 * a published row; mixed and unknown writers form their own core-side cohorts under the same minimum. Its dollars include
 * every reviewer sample of the posting run, with a session join for legacy rows. Each run records its own preference
 * and any unhonoured exclusions, including runs that reuse a verdict or post nothing. The newest counted first
 * review or answered run sets asOf.
 */
export function deriveCrossLabReviewInput(lines: readonly Record<string, unknown>[]): CrossLabReviewDerivation {
  const posted = lines.filter((row) => isJudgedReview(row) && Number.isFinite(timeOf(row)))
    .sort((a, b) => timeOf(a) - timeOf(b));
  const firstByPr = new Map<string, Record<string, unknown>>();
  const firstByHead = new Map<string, Record<string, unknown>>();
  for (const row of posted) {
    if (!firstByPr.has(String(row.pr_url))) firstByPr.set(String(row.pr_url), row);
    if (!firstByHead.has(headKey(row))) firstByHead.set(headKey(row), row);
  }
  const preferences = lines.filter((row) => row.step === CROSS_LAB_REVIEWER_STEP && timeOf(row) >= WINDOW_START_MS)
    .sort((a, b) => timeOf(a) - timeOf(b));
  const preference = new Map<string, Record<string, unknown>>();
  const preferenceByRun = new Map<string, Record<string, unknown>>();
  for (const pref of preferences) {
    const run = str(pref.run_id);
    const index = run === undefined ? preference : preferenceByRun;
    const key = run ?? headKey(pref);
    if (!index.has(key)) index.set(key, pref);
  }
  const reviewersBySession = new Map<string, Record<string, unknown>[]>();
  const reviewersByRun = new Map<string, Record<string, unknown>[]>();
  let newest = WINDOW_START_MS;
  for (const row of lines) {
    const run = str(row.run_id);
    const pref = run === undefined ? undefined : preferenceByRun.get(run);
    const ts = timeOf(row);
    if (pref !== undefined && ts >= timeOf(pref) && (row.step === "review.posted" || row.step === "review.reviewer")) {
      newest = Math.max(newest, ts);
    }
    if (row.step !== "review.reviewer") continue;
    if (run !== undefined && ts >= WINDOW_START_MS) {
      const reviewers = reviewersByRun.get(run) ?? [];
      reviewers.push(row);
      reviewersByRun.set(run, reviewers);
    }
    const session = str(row.session_id);
    if (session === undefined) continue;
    const reviewers = reviewersBySession.get(session) ?? [];
    reviewers.push(row);
    reviewersBySession.set(session, reviewers);
  }
  const pools = new Map<string, CrossLabCohortInput>();
  for (const row of firstByPr.values()) {
    if (timeOf(row) < WINDOW_START_MS) continue;
    const run = str(row.run_id) ?? "";
    const pref = preferenceByRun.get(run) ?? preference.get(headKey(row));
    if (pref === undefined || timeOf(pref) > timeOf(row)) continue;
    const writerLab = writerCohort(pref);
    const reviewers = (reviewersBySession.get(sessionOf(row) ?? "") ?? [])
      .filter((reviewer) => str(reviewer.run_id) === undefined || reviewer.run_id === row.run_id);
    const provenance = (row.evaluator_provenance ?? {}) as Record<string, unknown>;
    const reviewer = reviewers[0];
    const served = str(reviewer?.served_model) ?? str(provenance.servedModel) ?? str(provenance.routedModel) ?? str(provenance.requestedModel);
    if (served === undefined) continue;
    const reviewerModel = decisionModelsSiteId(served);
    const key = `${writerLab}|${reviewerModel}`;
    const pool = pools.get(key) ?? { writerLab, reviewerLab: reviewerLabOf(reviewer?.provider ?? provenance.provider),
      reviewerModel, firstReviews: 0, firstPasses: 0, costUsd: null, settledUsd: null };
    pool.firstReviews += 1;
    if (row.state === "success") pool.firstPasses += 1;
    const samples = reviewersByRun.get(run) ?? reviewers;
    const usd = samples.reduce((sum, sample) => sum + (num(sample.total_cost_usd) || num(sample.notional_cost_usd)), 0);
    if (usd > 0) pool.costUsd = pool.settledUsd = (pool.settledUsd ?? 0) + usd;
    pools.set(key, pool);
    newest = Math.max(newest, timeOf(row));
  }
  let withheldRows = 0;
  const rows: CrossLabReviewRowInput[] = [];
  const cohorts: CrossLabCohortInput[] = [];
  for (const pool of pools.values()) {
    if (pool.firstReviews < CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS) { withheldRows += 1; continue; }
    if (pool.writerLab === "mixed" || pool.writerLab === "unknown") cohorts.push(pool);
    else rows.push(pool as CrossLabReviewRowInput);
  }
  const order = (a: CrossLabCohortInput, b: CrossLabCohortInput) => a.writerLab.localeCompare(b.writerLab) || b.firstReviews - a.firstReviews
    || a.reviewerModel.localeCompare(b.reviewerModel);
  rows.sort(order);
  cohorts.sort(order);
  if (rows.length === 0) return { state: "withheld", reason: "no-row-reaches-the-first-review-minimum" };
  const asOf = fixedClock(newest).iso();
  const steering = { preferred: 0, crossLab: 0, sameLabFallback: 0 };
  const steeringByReason: CrossLabSteeringByReason = { steered: 0, callerExclusion: 0, mixedWriters: 0, unknownWriter: 0, fallback: 0 };
  const fallbacks = new Set<Record<string, unknown>>();
  for (const pref of preferences) {
    if (timeOf(pref) > newest) continue;
    const cls = reasonClass(pref);
    if (cls !== undefined) steeringByReason[cls] += 1;
    const run = str(pref.run_id);
    const legacyPost = run === undefined ? firstByHead.get(headKey(pref)) : undefined;
    const legacySession = legacyPost === undefined ? undefined : sessionOf(legacyPost);
    const reviewers = (run === undefined ? reviewersBySession.get(legacySession ?? "")
      : reviewersByRun.get(run)?.filter((reviewer) => timeOf(reviewer) >= timeOf(pref))) ?? [];
    const unhonoured = reviewers.filter((reviewer) => reviewer.exclusion_unhonoured != null
      && timeOf(reviewer) >= timeOf(pref) && timeOf(reviewer) <= newest);
    if (unhonoured.some((reviewer) => !fallbacks.has(reviewer))) steeringByReason.fallback += 1;
    for (const reviewer of unhonoured) fallbacks.add(reviewer);
    if (cls !== "steered") continue;
    steering.preferred += 1;
    const writer = writerCohort(pref);
    const legacyProvider = (legacyPost?.evaluator_provenance as Record<string, unknown> | undefined)?.provider;
    const reviewerLab = labOfProvider(reviewers.at(-1)?.provider ?? legacyProvider);
    if (unhonoured.length > 0 || (reviewerLab !== undefined && reviewerLab === writer)) steering.sameLabFallback += 1;
    else if (reviewerLab !== undefined) steering.crossLab += 1;
  }
  const steeringRows = (Object.keys(STEERING_REASONS) as (keyof CrossLabSteeringByReason)[])
    .map((key) => ({ reason: STEERING_REASONS[key], count: steeringByReason[key] }));
  return { state: "derived", input: { asOf, windowStart: CROSS_LAB_REVIEW_WINDOW_START, steering, steeringByReason, steeringRows, rows, cohorts },
    withheldRows };
}

/** The review rows one state directory's ledger union holds for {@link deriveCrossLabReviewInput}. */
export async function readCrossLabReviewLines(stateDir: string): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  for await (const line of openLedgerUnion(stateDir, { step: [...CROSS_LAB_REVIEW_STEPS] })) lines.push(line);
  return lines;
}
