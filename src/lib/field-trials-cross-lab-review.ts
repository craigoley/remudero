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
import { openLedgerUnion } from "./ledger-union.js";
import { CROSS_LAB_REVIEWER_STEP, labOfProvider, type ModelLab } from "./review-cross-lab.js";

/** The site withholds a row under this many first reviews (remudero-site lib/cross-lab-review.ts MIN_FIRST_REVIEWS). */
export const CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS = 10;
/** The site's fixed window start (CROSS_LAB_REVIEW_WINDOW_START): the day the preference shipped. */
export const CROSS_LAB_REVIEW_WINDOW_START = "2026-12-03T00:00:00.000Z";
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

/** Why each `review.cross_lab_reviewer` row added an exclusion or none (src/lib/review-cross-lab.ts reasons). */
export interface CrossLabSteeringByReason { steered: number; callerExclusion: number; mixedWriters: number; unknownWriter: number; fallback: number }

export interface CrossLabReviewInput {
  asOf: string;
  windowStart: typeof CROSS_LAB_REVIEW_WINDOW_START;
  /** The site's steering: preference applied, reached the other lab, fell back to the writer's lab. */
  steering: { preferred: number; crossLab: number; sameLabFallback: number };
  /** Core-side detail the site does not publish: every preference row by the class of its reason. */
  steeringByReason: CrossLabSteeringByReason;
  rows: CrossLabReviewRowInput[];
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

/** The single lab a preference row named as the writer, or undefined for none or both. */
function singleWriterLab(row: Record<string, unknown>): ModelLab | undefined {
  const labs = Array.isArray(row.author_labs) ? row.author_labs.filter((lab): lab is ModelLab => lab === "anthropic" || lab === "openai") : [];
  return new Set(labs).size === 1 ? labs[0] : undefined;
}

/** A posted review that judged the head: a fresh verdict, never a reused or re-discriminated one. */
function isJudgedReview(row: Record<string, unknown>): boolean {
  return row.step === "review.posted" && (row.state === "success" || row.state === "failure")
    && row.review_reused !== true && row.review_discriminated !== true && str(row.pr_url) !== undefined && str(row.ts) !== undefined;
}

/**
 * W1-T16225: the site's input from the review rows of the consenting ledgers. Pure: the caller reads the ledgers.
 * A first review is the earliest judged `review.posted` of a pull request, over its whole history; only first reviews from
 * the window start count. Its writer lab is the single author lab its head's preference row named; a pull request whose
 * writers are unknown or span both labs forms no row. Its dollars are the reviewer session's `review.reviewer` rows.
 */
export function deriveCrossLabReviewInput(lines: readonly Record<string, unknown>[]): CrossLabReviewDerivation {
  const posted = lines.filter(isJudgedReview).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const firstByPr = new Map<string, Record<string, unknown>>();
  for (const row of posted) if (!firstByPr.has(String(row.pr_url))) firstByPr.set(String(row.pr_url), row);
  const preference = new Map<string, Record<string, unknown>>();
  const writerByPr = new Map<string, ModelLab | undefined>();
  const steeringByReason: CrossLabSteeringByReason = { steered: 0, callerExclusion: 0, mixedWriters: 0, unknownWriter: 0, fallback: 0 };
  const sessionUsd = new Map<string, number>();
  for (const row of lines) {
    if (row.step === CROSS_LAB_REVIEWER_STEP && str(row.ts) !== undefined && String(row.ts) >= CROSS_LAB_REVIEW_WINDOW_START) {
      const cls = reasonClass(row);
      if (cls !== undefined) steeringByReason[cls] += 1;
      preference.set(`${String(row.pr_url)} ${String(row.head_sha)}`, row);
      writerByPr.set(String(row.pr_url), singleWriterLab(row));
    } else if (row.step === "review.reviewer") {
      const session = str(row.session_id);
      if (session === undefined) continue;
      // A subscription reviewer is priced at its notional cost, so no reviewer reads as free.
      const usd = num(row.total_cost_usd) || num(row.notional_cost_usd);
      sessionUsd.set(session, (sessionUsd.get(session) ?? 0) + usd);
    }
  }
  const steering = { preferred: 0, crossLab: 0, sameLabFallback: 0 };
  const judgedHead = new Map<string, Record<string, unknown>>();
  // The review that answered a preference is the head's first judged review; a later re-review is another choice.
  for (const row of posted) {
    const key = `${String(row.pr_url)} ${String(row.head_sha)}`;
    if (!judgedHead.has(key)) judgedHead.set(key, row);
  }
  for (const [key, row] of preference) {
    const excluded = Array.isArray(row.exclude_providers) ? row.exclude_providers : [];
    if (excluded.length === 0) continue;
    steering.preferred += 1;
    const writer = singleWriterLab(row);
    const review = judgedHead.get(key);
    const provenance = review?.evaluator_provenance as Record<string, unknown> | undefined;
    const reviewerLab = labOfProvider(provenance?.provider);
    if (writer === undefined || reviewerLab === undefined) continue;
    // The router honoured the exclusion only while the other lab had an eligible reviewer; a same-lab reviewer is the fallback.
    if (reviewerLab === writer) {
      steering.sameLabFallback += 1;
      steeringByReason.fallback += 1;
    } else steering.crossLab += 1;
  }
  const pools = new Map<string, CrossLabReviewRowInput>();
  const newest = new Map<string, string>();
  for (const [prUrl, row] of firstByPr) {
    if (String(row.ts) < CROSS_LAB_REVIEW_WINDOW_START) continue;
    const writerLab = writerByPr.get(prUrl);
    if (writerLab === undefined) continue;
    const provenance = (row.evaluator_provenance ?? {}) as Record<string, unknown>;
    const served = str(provenance.servedModel) ?? str(provenance.routedModel) ?? str(provenance.requestedModel);
    if (served === undefined) continue;
    const reviewerModel = decisionModelsSiteId(served);
    const key = `${writerLab}|${reviewerModel}`;
    const pool = pools.get(key) ?? { writerLab, reviewerLab: reviewerLabOf(provenance.provider), reviewerModel, firstReviews: 0,
      firstPasses: 0, costUsd: null };
    pool.firstReviews += 1;
    if (row.state === "success") pool.firstPasses += 1;
    const usd = sessionUsd.get(String(provenance.sessionId ?? ""));
    if (usd !== undefined && usd > 0) pool.costUsd = (pool.costUsd ?? 0) + usd;
    pools.set(key, pool);
    if (String(row.ts) > (newest.get(key) ?? "")) newest.set(key, String(row.ts));
  }
  let withheldRows = 0;
  const rows: CrossLabReviewRowInput[] = [];
  const times: string[] = [];
  for (const [key, pool] of pools) {
    if (pool.firstReviews < CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS) { withheldRows += 1; continue; }
    rows.push(pool);
    times.push(newest.get(key)!);
  }
  rows.sort((a, b) => a.writerLab.localeCompare(b.writerLab) || b.firstReviews - a.firstReviews || a.reviewerModel.localeCompare(b.reviewerModel));
  if (rows.length === 0) return { state: "withheld", reason: "no-row-reaches-the-first-review-minimum" };
  // asOf is the newest published first review, never the clock, so a refresh of the same evidence derives the same bytes.
  const asOf = times.sort().at(-1)!;
  return { state: "derived", input: { asOf, windowStart: CROSS_LAB_REVIEW_WINDOW_START, steering, steeringByReason, rows }, withheldRows };
}

/** The review rows one state directory's ledger union holds for {@link deriveCrossLabReviewInput}. */
export async function readCrossLabReviewLines(stateDir: string): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  for await (const line of openLedgerUnion(stateDir, { step: [...CROSS_LAB_REVIEW_STEPS] })) lines.push(line);
  return lines;
}
