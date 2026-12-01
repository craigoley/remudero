/**
 * W1-T15438: a review judged on one host and posted from another. `rmd review --record-only <path>` judges a PR exactly
 * as the reviewer-health shadow does (W1-T10269: no claim, status, comment or arm) and writes this record. The App key
 * never leaves the posting host: its `--post-record` (W1-T15439) re-checks the head and the reviewer code, re-applies
 * the guards that read its own ledger, and only then posts. This file holds the record's shape, writer and reader.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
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

type FieldKind = "string" | "text" | "boolean";
/** W1-T15438: every field `ReviewVerdict` and `CriterionVerdict` (src/lib/review.ts) declare required, nested ones
 *  included. A record whose verdict lacks one is an edited or truncated record, and the posting host refuses it. */
const VERDICT_REQUIRED: Readonly<Record<string, FieldKind>> = {
  state: "string", summary: "text", testTheater: "boolean", floorDegraded: "boolean", capped: "boolean",
  keywordOnly: "boolean", planOnly: "boolean",
};
const CRITERION_REQUIRED: Readonly<Record<string, FieldKind>> = {
  claim: "string", proof: "text", met: "boolean", reason: "text", proof_exec: "string",
};
const REVIEW_STATES: readonly string[] = ["success", "failure", "pending"];

/** The first field of `fields` that `value` lacks or carries with the wrong type. `text` may be empty; `string` not. */
function fieldGap(value: Record<string, unknown>, fields: Readonly<Record<string, FieldKind>>, at: string): string | undefined {
  for (const [key, kind] of Object.entries(fields)) {
    if (!(key in value)) return `missing ${at}.${key}`;
    const v = value[key];
    const ok = kind === "boolean" ? typeof v === "boolean" : typeof v === "string" && (kind === "text" || v !== "");
    if (!ok) return `${at}.${key} is not a ${kind === "boolean" ? "boolean" : "string"}`;
  }
  return undefined;
}

function verdictSchemaGap(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "missing verdict";
  const verdict = value as Record<string, unknown>;
  const gap = fieldGap(verdict, VERDICT_REQUIRED, "verdict");
  if (gap !== undefined) return gap;
  if (!REVIEW_STATES.includes(verdict.state as string)) return `verdict.state ${JSON.stringify(verdict.state)} is not a review state`;
  if (!Array.isArray(verdict.criteria)) return "missing verdict.criteria";
  for (const [i, criterion] of verdict.criteria.entries()) {
    if (typeof criterion !== "object" || criterion === null || Array.isArray(criterion)) return `verdict.criteria[${i}] is not an object`;
    const criterionGap = fieldGap(criterion as Record<string, unknown>, CRITERION_REQUIRED, `verdict.criteria[${i}]`);
    if (criterionGap !== undefined) return criterionGap;
  }
  return undefined;
}

/** Every field the posting host relies on is checked here; anything else refuses, naming the first gap. */
export function parseReviewDecisionRecord(text: string): ReviewDecisionRecordRead {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { return { ok: false, reason: `not JSON: ${String((error as Error)?.message ?? error)}` }; }
  if (typeof value !== "object" || value === null) return { ok: false, reason: "not an object" };
  const r = value as Record<string, unknown>;
  if (r.version !== REVIEW_DECISION_RECORD_VERSION) return { ok: false, reason: `unknown version ${JSON.stringify(r.version)}` };
  for (const key of ["pr_url", "owner", "repo", "task_id", "reviewer_outcome", "recorded_at", "recorded_host"] as const) {
    if (typeof r[key] !== "string" || r[key] === "") return { ok: false, reason: `missing ${key}` };
  }
  if (!Number.isInteger(r.pr_number) || (r.pr_number as number) <= 0) return { ok: false, reason: "missing pr_number" };
  if (typeof r.head_sha !== "string" || !SHA.test(r.head_sha)) return { ok: false, reason: "head_sha is not a full sha" };
  // Both digests are always written, as a string or null: a missing key or another type is an edited record.
  for (const key of ["review_input_digest", "review_decision_digest"] as const) {
    if (!(key in r)) return { ok: false, reason: `missing ${key}` };
    if (r[key] !== null && (typeof r[key] !== "string" || r[key] === "")) return { ok: false, reason: `${key} is neither null nor a digest` };
  }
  if (!("evaluator_provenance" in r)) return { ok: false, reason: "missing evaluator_provenance" };
  if (r.evaluator_provenance !== null && (typeof r.evaluator_provenance !== "object" || Array.isArray(r.evaluator_provenance))) {
    return { ok: false, reason: "evaluator_provenance is neither null nor an object" };
  }
  const code = r.reviewer_code as Record<string, unknown> | undefined;
  if (typeof code !== "object" || code === null || !["fresh", "stale", "unreadable"].includes(String(code.status))) {
    return { ok: false, reason: "missing reviewer_code" };
  }
  if (code.status === "fresh" && (typeof code.codeSha !== "string" || !SHA.test(code.codeSha))) {
    return { ok: false, reason: "a fresh reviewer_code names no full sha" };
  }
  if (code.codeSha !== undefined && (typeof code.codeSha !== "string" || !SHA.test(code.codeSha))) {
    return { ok: false, reason: "reviewer_code.codeSha is not a full sha" };
  }
  if (code.reason !== undefined && typeof code.reason !== "string") return { ok: false, reason: "reviewer_code.reason is not text" };
  const verdictGap = verdictSchemaGap(r.verdict);
  if (verdictGap !== undefined) return { ok: false, reason: verdictGap };
  if (!("withheld" in r)) return { ok: false, reason: "missing withheld" };
  if (r.withheld !== null && (typeof r.withheld !== "string" || r.withheld === "")) return { ok: false, reason: "withheld is neither null nor a reason" };
  return { ok: true, record: value as ReviewDecisionRecord };
}

export function readReviewDecisionRecord(path: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): ReviewDecisionRecordRead {
  let text: string;
  try { text = read(path); } catch (error) { return { ok: false, reason: `unreadable: ${String((error as Error)?.message ?? error)}` }; }
  return parseReviewDecisionRecord(text);
}

/** W1-T15438 C5: whether the ledger holds the `review.recorded` row stamped `rowId`, whole. `appendLedger` only logs a
 *  short write, so the record row's caller checks it landed: the row is searched for in the ledger's tail (it was just
 *  appended; later appends by other writers only push it back) and must parse as a complete JSON line. */
export function recordRowLanded(ledgerPath: string, rowId: string, tailBytes = 1 << 20): boolean {
  const fd = openSync(ledgerPath, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, tailBytes);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf.toString("utf8").split("\n").some((line) => {
      if (!line.includes(rowId)) return false;
      try { return (JSON.parse(line) as { record_row_id?: unknown }).record_row_id === rowId; } catch {
        // A line that does not parse (a torn tail, or the cut at the window's start) cannot be the row: this one is not it.
        return false;
      }
    });
  } finally {
    closeSync(fd);
  }
}
