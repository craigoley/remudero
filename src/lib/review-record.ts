/**
 * W1-T15438: a review judged on one host and posted from another. `rmd review --record-only <path>` judges a PR exactly
 * as the reviewer-health shadow does (W1-T10269: no claim, status, comment or arm) and writes this record. The App key
 * never leaves the posting host: its `--post-record` (W1-T15439) re-checks the head and the reviewer code, re-applies
 * the guards that read its own ledger, and only then posts. This file holds the record's shape, writer and reader.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { writeAtomic } from "./fs-race-safe.js";
import type { ReviewEvaluatorProvenance, ReviewVerdict } from "./review.js";

export const REVIEW_DECISION_RECORD_VERSION = 1;
export const REVIEW_RECORD_ONLY_FLAG = "--record-only";
export const REVIEW_RECORDED_STEP = "review.recorded";

/** The withhold text the shadow puts on every verdict it returns: not a reason, only "this run publishes nothing". */
export const SHADOW_NO_PUBLICATION = "reviewer-health shadow: no publication";

export type ReviewerCodeReading =
  | { status: "fresh"; codeSha: string }
  | { status: "stale" | "unreadable"; codeSha?: string; reason?: string };

export interface ReviewDecisionRecord {
  version: typeof REVIEW_DECISION_RECORD_VERSION;
  pr_url: string;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
  task_id: string;
  review_input_digest: string | null;
  review_decision_digest: string | null;
  /** The judging code's freshness when the verdict was reached. Only `fresh` with a sha may be posted. */
  reviewer_code: ReviewerCodeReading;
  reviewer_outcome: string;
  evaluator_provenance: ReviewEvaluatorProvenance | null;
  /** A real withhold reason (the judge never reached a postable verdict), or null when the verdict is postable. */
  withheld: string | null;
  verdict: ReviewVerdict;
  recorded_at: string;
  recorded_host: string;
}

/** The shadow's result, as `runReview` returns it (`ReviewRunResult`). */
export type ShadowReviewResult = ReviewVerdict & {
  headSha: string;
  reviewerOutcome: string;
  verdictWithheld?: string;
  reviewDecisionDigest?: string;
  evaluatorProvenance?: ReviewEvaluatorProvenance;
};

export function reviewDecisionRecord(input: {
  result: ShadowReviewResult;
  prUrl: string;
  owner: string;
  repo: string;
  prNumber: number;
  taskId: string;
  inputDigest: string | undefined;
  reviewerCode: ReviewerCodeReading;
  now: Date;
  host?: string;
}): ReviewDecisionRecord {
  const { headSha, reviewerOutcome, verdictWithheld, reviewDecisionDigest, evaluatorProvenance, ...rest } = input.result;
  const verdict = { ...rest } as ReviewVerdict & { decisionDisposition?: unknown };
  delete verdict.decisionDisposition;
  return {
    version: REVIEW_DECISION_RECORD_VERSION,
    pr_url: input.prUrl,
    owner: input.owner,
    repo: input.repo,
    pr_number: input.prNumber,
    head_sha: headSha,
    task_id: input.taskId,
    review_input_digest: input.inputDigest ?? null,
    review_decision_digest: reviewDecisionDigest ?? null,
    reviewer_code: input.reviewerCode,
    reviewer_outcome: reviewerOutcome,
    evaluator_provenance: evaluatorProvenance ?? null,
    withheld: verdictWithheld === undefined || verdictWithheld === SHADOW_NO_PUBLICATION ? null : verdictWithheld,
    verdict,
    recorded_at: input.now.toISOString(),
    recorded_host: input.host ?? hostname(),
  };
}

/** Written whole or not at all, owner-readable only: the record is what the posting host will act on. */
export function writeReviewDecisionRecord(path: string, record: ReviewDecisionRecord): void {
  writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, tmpTag: "record" });
}

export type ReviewDecisionRecordRead = { ok: true; record: ReviewDecisionRecord } | { ok: false; reason: string };

const SHA = /^[0-9a-f]{40}$/;

/**
 * W1-T15438 C6: the whole record's schema, in one place, nested required fields included. A field the posting host
 * relies on that a record lacks, or carries with the wrong type, marks an edited or truncated record: refused, naming
 * the first gap. `text` may be empty; `string` may not. Keys a type declares optional are absent here, so an older
 * writer's record still parses.
 */
type Kind =
  | "string" | "text" | "boolean" | "sha" | "positive integer"
  | { readonly nullable: Kind; readonly what: string }
  | { readonly oneOf: readonly string[]; readonly what: string }
  | { readonly object: Schema }
  | { readonly array: Schema }
  | { readonly variants: Readonly<Record<string, Schema>>; readonly by: string };
type Schema = Readonly<Record<string, Kind>>;

/** `ReviewEvaluatorProvenance` (src/lib/review.ts): every key it declares required, each a string or null. */
const PROVENANCE: Schema = Object.fromEntries(["provider", "requestedModel", "servedModel", "effort", "sessionId"]
  .map((key) => [key, { nullable: "string", what: "a string" }]));
/** `CriterionVerdict` and `ReviewVerdict` (src/lib/review.ts): every key they declare required. */
const CRITERION: Schema = { claim: "string", proof: "text", met: "boolean", reason: "text", proof_exec: "string" };
const VERDICT: Schema = {
  state: { oneOf: ["success", "failure", "pending"], what: "a review state" }, summary: "text", testTheater: "boolean",
  floorDegraded: "boolean", capped: "boolean", keywordOnly: "boolean", planOnly: "boolean", criteria: { array: CRITERION },
};
/** `ReviewerCodeReading`: only a fresh sha may be posted, so a fresh reading must name one. */
const REVIEWER_CODE = { by: "status", variants: { fresh: { codeSha: "sha" }, stale: {}, unreadable: {} } } as const;
const RECORD: Schema = {
  pr_url: "string", owner: "string", repo: "string", pr_number: "positive integer", head_sha: "sha", ["task_id"]: "string",
  review_input_digest: { nullable: "string", what: "a digest" },
  review_decision_digest: { nullable: "string", what: "a digest" },
  reviewer_code: REVIEWER_CODE, reviewer_outcome: "string",
  evaluator_provenance: { nullable: { object: PROVENANCE }, what: "an object" },
  withheld: { nullable: "string", what: "a reason" }, verdict: { object: VERDICT },
  recorded_at: "string", recorded_host: "string",
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The first gap between `value` (at `at`) and `kind`, or undefined when it conforms. */
function kindGap(value: unknown, kind: Kind, at: string): string | undefined {
  if (kind === "string") return typeof value === "string" && value !== "" ? undefined : `${at} is not a non-empty string`;
  if (kind === "text") return typeof value === "string" ? undefined : `${at} is not text`;
  if (kind === "boolean") return typeof value === "boolean" ? undefined : `${at} is not a boolean`;
  if (kind === "sha") return typeof value === "string" && SHA.test(value) ? undefined : `${at} is not a full sha`;
  if (kind === "positive integer") return Number.isInteger(value) && (value as number) > 0 ? undefined : `${at} is not a positive integer`;
  if ("nullable" in kind) {
    if (value === null) return undefined;
    const inner = kindGap(value, kind.nullable, at);
    // A present object names its own first gap; any other wrong value is neither null nor the kind.
    return inner === undefined || (typeof kind.nullable === "object" && "object" in kind.nullable && isObject(value)) ? inner
      : `${at} is neither null nor ${kind.what}`;
  }
  if ("oneOf" in kind) return kind.oneOf.includes(value as string) ? undefined : `${at} ${JSON.stringify(value)} is not ${kind.what}`;
  if ("array" in kind) {
    if (!Array.isArray(value)) return `${at} is not a list`;
    for (const [i, item] of value.entries()) {
      const gap = isObject(item) ? schemaGap(item, kind.array, `${at}[${i}]`) : `${at}[${i}] is not an object`;
      if (gap !== undefined) return gap;
    }
    return undefined;
  }
  if (!isObject(value)) return `${at} is not an object`;
  if ("object" in kind) return schemaGap(value, kind.object, at);
  const variant = kind.variants[String(value[kind.by])];
  if (variant === undefined) return `${at}.${kind.by} ${JSON.stringify(value[kind.by])} is not one of ${Object.keys(kind.variants).join(", ")}`;
  // Keys every variant may carry: a sha and a reason, checked whenever present.
  if (value.codeSha !== undefined && kindGap(value.codeSha, "sha", `${at}.codeSha`) !== undefined) return `${at}.codeSha is not a full sha`;
  if (value.reason !== undefined && typeof value.reason !== "string") return `${at}.reason is not text`;
  const gap = schemaGap(value, variant, at);
  return gap === undefined ? undefined : `a ${String(value[kind.by])} ${at}: ${gap}`;
}

function schemaGap(value: Record<string, unknown>, schema: Schema, at: string): string | undefined {
  for (const [key, kind] of Object.entries(schema)) {
    const path = at === "" ? key : `${at}.${key}`;
    if (!(key in value)) return `missing ${path}`;
    const gap = kindGap(value[key], kind, path);
    if (gap !== undefined) return gap;
  }
  return undefined;
}

/** Every field the posting host relies on is checked here, against {@link RECORD}; anything else refuses, naming the
 *  first gap. */
export function parseReviewDecisionRecord(text: string): ReviewDecisionRecordRead {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { return { ok: false, reason: `not JSON: ${String((error as Error)?.message ?? error)}` }; }
  if (!isObject(value)) return { ok: false, reason: "not an object" };
  if (value.version !== REVIEW_DECISION_RECORD_VERSION) return { ok: false, reason: `unknown version ${JSON.stringify(value.version)}` };
  const gap = schemaGap(value, RECORD, "");
  return gap === undefined ? { ok: true, record: value as unknown as ReviewDecisionRecord } : { ok: false, reason: gap };
}

export function readReviewDecisionRecord(path: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): ReviewDecisionRecordRead {
  let text: string;
  try { text = read(path); } catch (error) { return { ok: false, reason: `unreadable: ${String((error as Error)?.message ?? error)}` }; }
  return parseReviewDecisionRecord(text);
}
