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
import { decisionModelsSiteId } from "./field-trials-decision-models.js";
import { fingerprintLedgerLine, openLedgerUnion } from "./ledger-union.js";
import { CROSS_LAB_REVIEWER_STEP, labOfProvider, type ModelLab } from "./review-cross-lab.js";
import { namesWithheldModel } from "./withheld-models.js";

/** The site withholds a row under this many first reviews (remudero-site lib/cross-lab-review.ts MIN_FIRST_REVIEWS). */
export const CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS = 10;
/** The preference's first live instant: the core daemon booted onto #21630 then. No earlier review is counted. */
export const CROSS_LAB_PREFERENCE_LIVE_AT = "2026-12-03T18:04:46.000Z";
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
  /** The first reviews' dollars, subscription work at notional cost; null when none was priced. */
  costUsd: number | null;
}

/** A writer cohort: one lab, or both (`mixed`), or none known (`unknown`). */
export type CrossLabWriterCohort = ModelLab | "mixed" | "unknown";
/** A core-side cohort row; mixed and unknown writers are kept here, never published as a lab. */
export type CrossLabCohortInput = Omit<CrossLabReviewRowInput, "writerLab"> & { writerLab: CrossLabWriterCohort };

/** Why each `review.cross_lab_reviewer` row added an exclusion or none (src/lib/review-cross-lab.ts reasons). */
export interface CrossLabSteeringByReason { steered: number; callerExclusion: number; mixedWriters: number; unknownWriter: number; fallback: number }

export interface CrossLabReviewInput {
  asOf: string;
  windowStart: typeof CROSS_LAB_PREFERENCE_LIVE_AT;
  /** The site's steering: preference applied, reached the other lab, fell back to the writer's lab. */
  steering: { preferred: number; crossLab: number; sameLabFallback: number };
  /** Core-side detail the site does not publish: every preference row by the class of its reason. */
  steeringByReason: CrossLabSteeringByReason;
  rows: CrossLabReviewRowInput[];
  /** Core-side detail the site does not publish: mixed and unknown writer cohorts, under the same minimum. */
  cohorts: CrossLabCohortInput[];
}

export type CrossLabReviewDerivation =
  | { state: "derived"; input: CrossLabReviewInput; withheldRows: number }
  | { state: "withheld"; reason: string };

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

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
 * a published row; mixed and unknown writers form their own core-side cohorts under the same minimum. Its dollars are the
 * reviewer session's `review.reviewer` rows. Steering counts EVERY in-window preference row, a same-head re-review
 * included, each joined to its own review run (`run_id`); a fallback is a decision (steered or the caller's own
 * exclusion) whose run's reviewer row records `exclusion_unhonoured`. The window the input reports is the live instant
 * the evidence filter uses. One evidence cutoff, the newest counted first review, bounds
 * the steering and is reported as asOf, so the same evidence derives the same bytes.
 */
export function deriveCrossLabReviewInput(lines: readonly Record<string, unknown>[],
  withheld: (model: string) => boolean = namesWithheldModel): CrossLabReviewDerivation {
  const posted = lines.filter(isJudgedReview).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const firstByPr = new Map<string, Record<string, unknown>>();
  for (const row of posted) {
    if (!firstByPr.has(String(row.pr_url))) firstByPr.set(String(row.pr_url), row);
  }
  // Every in-window preference row is one steering decision: a same-head re-review logs a new one.
  const decisions = lines.filter((row) => row.step === CROSS_LAB_REVIEWER_STEP && str(row.ts) !== undefined
    && String(row.ts) >= CROSS_LAB_PREFERENCE_LIVE_AT).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  // The first-review aggregation reads the head's first preference row: the one its first review answered.
  const preference = new Map<string, Record<string, unknown>>();
  for (const row of decisions) if (!preference.has(headKey(row))) preference.set(headKey(row), row);
  // A decision joins its own review run: that run's posted verdict and its reviewer rows.
  const postedByRun = new Map<string, Record<string, unknown>>();
  for (const row of posted) if (str(row.run_id) !== undefined && !postedByRun.has(String(row.run_id))) postedByRun.set(String(row.run_id), row);
  const runUnhonoured = new Set<string>();
  const runReviewerLab = new Map<string, ModelLab>();
  for (const row of lines) {
    if (row.step !== "review.reviewer" || str(row.run_id) === undefined) continue;
    if (row.exclusion_unhonoured !== undefined && row.exclusion_unhonoured !== null) runUnhonoured.add(String(row.run_id));
    const lab = labOfProvider(row.provider);
    if (lab !== undefined) runReviewerLab.set(String(row.run_id), lab);
  }
  const sessionUsd = new Map<string, number>();
  for (const row of lines) {
    if (row.step !== "review.reviewer") continue;
    const session = str(row.session_id);
    if (session === undefined) continue;
    // A subscription reviewer is priced at its notional cost, so no reviewer reads as free.
    sessionUsd.set(session, (sessionUsd.get(session) ?? 0) + (num(row.total_cost_usd) || num(row.notional_cost_usd)));
  }
  const pools = new Map<string, CrossLabCohortInput>();
  const newest = new Map<string, string>();
  for (const row of firstByPr.values()) {
    if (String(row.ts) < CROSS_LAB_PREFERENCE_LIVE_AT) continue;
    const pref = preference.get(headKey(row));
    if (pref === undefined) continue;
    const writerLab = writerCohort(pref);
    const provenance = (row.evaluator_provenance ?? {}) as Record<string, unknown>;
    const served = str(provenance.servedModel) ?? str(provenance.routedModel) ?? str(provenance.requestedModel);
    if (served === undefined) continue;
    // Any of the three names counts: a served alias must not publish a withheld model the route named.
    if ([provenance.servedModel, provenance.routedModel, provenance.requestedModel].some((name) => withheld(str(name) ?? ""))) continue;
    const reviewerModel = decisionModelsSiteId(served);
    const key = `${writerLab}|${reviewerModel}`;
    const pool = pools.get(key) ?? { writerLab, reviewerLab: reviewerLabOf(provenance.provider), reviewerModel, firstReviews: 0,
      firstPasses: 0, costUsd: null };
    pool.firstReviews += 1;
    if (row.state === "success") pool.firstPasses += 1;
    const usd = sessionUsd.get(sessionOf(row) ?? "");
    if (usd !== undefined && usd > 0) pool.costUsd = (pool.costUsd ?? 0) + usd;
    pools.set(key, pool);
    if (String(row.ts) > (newest.get(key) ?? "")) newest.set(key, String(row.ts));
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
  // The evidence cutoff: the newest counted first review. Every row is at or before it by construction, and the
  // steering counts only preference rows at or before it, so one instant bounds both and is the asOf.
  const asOf = [...newest.values()].sort().at(-1)!;
  const steering = { preferred: 0, crossLab: 0, sameLabFallback: 0 };
  const steeringByReason: CrossLabSteeringByReason = { steered: 0, callerExclusion: 0, mixedWriters: 0, unknownWriter: 0, fallback: 0 };
  for (const decision of decisions) {
    if (String(decision.ts) > asOf) continue;
    const cls = reasonClass(decision);
    if (cls !== undefined) steeringByReason[cls] += 1;
    const run = str(decision.run_id);
    const fellBack = run !== undefined && runUnhonoured.has(run);
    if (fellBack) steeringByReason.fallback += 1;
    if (cls !== "steered") continue;
    steering.preferred += 1;
    const review = run === undefined ? undefined : postedByRun.get(run);
    const reviewerLab = labOfProvider((review?.evaluator_provenance as Record<string, unknown> | undefined)?.provider)
      ?? (run === undefined ? undefined : runReviewerLab.get(run));
    if (!fellBack && reviewerLab === undefined) continue;
    // The router honoured the exclusion only while the other lab had an eligible reviewer; the fallback is recorded.
    if (fellBack || reviewerLab === writerCohort(decision)) steering.sameLabFallback += 1;
    else steering.crossLab += 1;
  }
  return { state: "derived", input: { asOf, windowStart: CROSS_LAB_PREFERENCE_LIVE_AT, steering, steeringByReason, rows, cohorts }, withheldRows };
}

/** Every field {@link deriveCrossLabReviewInput} reads; the rest of a review row is prose. */
const READ_FIELDS = ["step", "ts", "run_id", "pr_url", "head_sha", "state", "review_reused", "review_discriminated", "reason",
  "exclude_providers", "author_labs", "exclusion_unhonoured", "provider", "session_id", "total_cost_usd", "notional_cost_usd"] as const;
const READ_PROVENANCE = ["sessionId", "provider", "servedModel", "routedModel", "requestedModel"] as const;

const cut = (row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.flatMap((field) => (row[field] === undefined ? [] : [[field, row[field]]])));

/**
 * The review rows one state directory's ledger union holds for {@link deriveCrossLabReviewInput}. W1-T18832: each is cut
 * to the fields read there, and a replayed line is known by its digest, so no row's prose stays in memory.
 */
export async function readCrossLabReviewLines(stateDir: string): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let digest = "";
  for await (const row of openLedgerUnion(stateDir, { step: [...CROSS_LAB_REVIEW_STEPS], dedupe: false,
    onAcceptedRecord: (_row, raw) => { digest = fingerprintLedgerLine(raw); } })) {
    if (seen.has(digest)) continue;
    seen.add(digest);
    const provenance = row.evaluator_provenance;
    lines.push({ ...cut(row, READ_FIELDS), ...(typeof provenance === "object" && provenance !== null
      ? { evaluator_provenance: cut(provenance as Record<string, unknown>, READ_PROVENANCE) } : {}) });
  }
  return lines;
}
