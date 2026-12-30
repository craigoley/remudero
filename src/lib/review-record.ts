/**
 * W1-T15438: a review judged on one host and posted from another. `rmd review --record-only <path>` judges a PR exactly
 * as the reviewer-health shadow does (W1-T10269: no claim, status, comment or arm) and writes this record. The App key
 * never leaves the posting host: its `--post-record` (W1-T15439) re-checks the head and the reviewer code, re-applies
 * the guards that read its own ledger, and only then posts. This file holds the record's shape, writer and reader.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { writeAtomic } from "./fs-race-safe.js";
import { advanceIsMaterial } from "./self-sync.js";
import type { ProofExecOutcome, ReviewEvaluatorProvenance, ReviewState, ReviewVerdict } from "./review.js";

export const REVIEW_DECISION_RECORD_VERSION = 1;
export const REVIEW_RECORD_ONLY_FLAG = "--record-only";
/** W1-T15439: `rmd review <pr> --post-record <path>` posts a record judged elsewhere, after this host's own guards. */
export const REVIEW_POST_RECORD_FLAG = "--post-record";
export const REVIEW_RECORDED_STEP = "review.recorded";

/** The withhold text the shadow puts on every verdict it returns: not a reason, only "this run publishes nothing". */
export const SHADOW_NO_PUBLICATION = "reviewer-health shadow: no publication";

/**
 * W1-T15438 A: the withhold the shadow returns. An unreadable task-id reservation (judgeReview's
 * `taskIdOwnershipWithheld`) is a real withhold the publishing path holds on; the shadow stops before that hold, so it
 * carries the reason itself. Only a verdict nothing withheld takes the no-publication label.
 */
export function shadowVerdictWithheld(verdict: Pick<ReviewVerdict, "taskIdOwnershipWithheld">): string {
  return verdict.taskIdOwnershipWithheld ?? SHADOW_NO_PUBLICATION;
}

/** The record's real withhold reason, or null when the verdict is postable. The no-publication label is no reason, but
 *  it never masks one: a verdict that still carries `taskIdOwnershipWithheld` is withheld for it. */
export function recordWithheldReason(result: Pick<ShadowReviewResult, "verdictWithheld" | "taskIdOwnershipWithheld">): string | null {
  if (result.verdictWithheld !== undefined && result.verdictWithheld !== SHADOW_NO_PUBLICATION) return result.verdictWithheld;
  return result.taskIdOwnershipWithheld ?? null;
}

/** The judging code's freshness when the verdict was reached. A stale reading names the code that judged and why it
 *  is stale; an unreadable one, why. Only `fresh` may be posted. */
export type ReviewerCodeReading =
  | { status: "fresh"; codeSha: string }
  | { status: "stale"; codeSha: string; reason: string }
  | { status: "unreadable"; reason: string };

/**
 * W1-T15438 C5: the request a record answers: the PR, the head the review input was hashed over, and that input's
 * digest. A record is bound to it, so a reader serving another request (a later head, an edited body, another PR)
 * refuses it: an earlier decision left at a path can never be posted for a new request.
 */
export interface ReviewDecisionRequest {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  inputDigest: string;
}

export interface ReviewerSteering {
  author_labs: readonly string[];
  sources: readonly string[];
  exclude_providers: readonly string[];
  reviewer_exclude_providers: readonly string[];
  reviewer_credits_lane: boolean;
  reason: string;
}

export interface ReviewDecisionRecord {
  version: typeof REVIEW_DECISION_RECORD_VERSION;
  pr_url: string;
  owner: string;
  repo: string;
  pr_number: number;
  /** The head the judge read. */
  head_sha: string;
  /** The head the review input was hashed over: with owner, repo, pr_number and review_input_digest, the request. */
  request_head_sha: string;
  task_id: string;
  review_input_digest: string;
  review_decision_digest: string | null;
  reviewer_code: ReviewerCodeReading;
  reviewer_outcome: string;
  evaluator_provenance: ReviewEvaluatorProvenance | null;
  reviewer_steering?: ReviewerSteering | null;
  /** A real withhold reason (the judge never reached a postable verdict), or null when the verdict is postable. */
  withheld: string | null;
  verdict: ReviewVerdict;
  /** W1-T15439: the reviewer's own text, so the posting host keeps its findings and follow-ups. Absent in older records. */
  reviewer_finding_text?: string | null;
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
  reviewerFindingText?: string;
};

export function reviewDecisionRecord(input: {
  result: ShadowReviewResult;
  prUrl: string;
  request: ReviewDecisionRequest;
  taskId: string;
  reviewerCode: ReviewerCodeReading;
  reviewerSteering?: ReviewerSteering;
  now: Date;
  host?: string;
}): ReviewDecisionRecord {
  const { headSha, reviewerOutcome, verdictWithheld, reviewDecisionDigest, evaluatorProvenance, reviewerFindingText, ...rest } = input.result;
  const verdict = { ...rest } as ReviewVerdict & { decisionDisposition?: unknown };
  delete verdict.decisionDisposition;
  return {
    version: REVIEW_DECISION_RECORD_VERSION,
    pr_url: input.prUrl,
    owner: input.request.owner,
    repo: input.request.repo,
    pr_number: input.request.prNumber,
    head_sha: headSha,
    request_head_sha: input.request.headSha,
    task_id: input.taskId,
    review_input_digest: input.request.inputDigest,
    review_decision_digest: reviewDecisionDigest ?? null,
    reviewer_code: input.reviewerCode,
    reviewer_outcome: reviewerOutcome,
    evaluator_provenance: evaluatorProvenance ?? null,
    ...(input.reviewerSteering === undefined ? {} : { reviewer_steering: input.reviewerSteering }),
    withheld: recordWithheldReason({ verdictWithheld, taskIdOwnershipWithheld: rest.taskIdOwnershipWithheld }),
    verdict,
    reviewer_finding_text: reviewerFindingText ?? null,
    recorded_at: input.now.toISOString(),
    recorded_host: input.host ?? hostname(),
  };
}

/** Written whole or not at all, owner-readable only: the record is what the posting host will act on. */
export function writeReviewDecisionRecord(path: string, record: ReviewDecisionRecord): void {
  writeAtomic(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, tmpTag: "record" });
}

export type ReviewDecisionRecordRead = { ok: true; record: ReviewDecisionRecord } | { ok: false; reason: string };

/**
 * W1-T15438 C6: the record's ONE schema. Every field has an exact type: a JSON type is never coerced (a list is not
 * a string), an enum names its values, a sha is 40 hex, a digest is a versioned sha-256 hex. The record and its
 * reviewer_code and evaluator_provenance are closed: an unknown key is refused. A verdict and its criteria carry
 * fields this schema does not list (they are the judge's evidence, posted as written), but each field listed is
 * checked, required or optional. The first gap is named.
 */
type Kind =
  | "string" | "text" | "boolean" | "sha" | "digest" | "decision digest" | "timestamp" | "positive integer" | "count"
  | { readonly nullable: Kind; readonly what: string }
  | { readonly oneOf: readonly string[]; readonly what: string }
  | { readonly optional: Kind }
  | { readonly object: Schema; readonly closed?: boolean }
  | { readonly array: Kind }
  | { readonly variants: Readonly<Record<string, Schema>>; readonly by: string };
type Schema = Readonly<Record<string, Kind>>;

const SHA = /^[0-9a-f]{40}$/;
/** A versioned sha-256 digest, as reviewInputDigest ("v2:") and requiredSemanticDecisionDigest write them. */
const DIGEST = /^[a-z][a-z0-9-]*:[0-9a-f]{64}$/;
/** W1-T15438 B: a decision digest is versioned, or the bare sha-256 hex runReview writes when a hosted-proof receipt
 *  binds it (`createHash("sha256")...digest("hex")`). Nothing else. */
const DECISION_DIGEST = /^(?:[a-z][a-z0-9-]*:)?[0-9a-f]{64}$/;
/** `Date#toISOString`'s own form, as the writer stamps `recorded_at`. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** `ReviewState` (src/lib/review.ts), every value. */
const REVIEW_STATES = Object.keys({ success: true, failure: true, pending: true } satisfies Record<ReviewState, true>);
/** `ProofExecOutcome` (src/lib/review.ts), every value: the `satisfies` fails the build when the type gains one. */
const PROOF_EXEC_OUTCOMES = Object.keys({
  executed_pass: true, executed_fail: true, not_executable: true, exec_error: true, cannot_evaluate: true,
  inconclusive_load: true, sandbox_start_failed: true, executed_stale: true, base_unreadable: true, not_yet_built: true,
  stale_self_path: true,
} satisfies Record<ProofExecOutcome, true>);

const nullableString: Kind = { nullable: "string", what: "a string" };
/** `ReviewEvaluatorProvenance` (src/lib/review.ts): each key it declares, each a string or null. */
const PROVENANCE: Schema = {
  provider: nullableString, requestedModel: nullableString, servedModel: nullableString, effort: nullableString,
  sessionId: nullableString, routedModel: { optional: nullableString }, selectionAssignmentId: { optional: nullableString },
};
/** `CriterionVerdict` (src/lib/review.ts): its required keys and its scalar optional ones. */
const CRITERION: Schema = {
  claim: "string", proof: "text", met: "boolean", reason: "text",
  proof_exec: { oneOf: PROOF_EXEC_OUTCOMES, what: "a proof outcome" },
  floorMet: { optional: "boolean" }, holdout: { optional: "boolean" }, clauseChars: { optional: "count" },
  loadError: { optional: "text" }, reviewerUnavailable: { optional: "text" }, proofFailureOutput: { optional: "text" },
  failureTail: { optional: "text" }, followUp: { optional: "text" },
};
/** `ReviewVerdict` (src/lib/review.ts): its required keys and its scalar optional ones. */
const VERDICT: Schema = {
  state: { oneOf: REVIEW_STATES, what: "a review state" }, summary: "text", testTheater: "boolean",
  floorDegraded: "boolean", capped: "boolean", keywordOnly: "boolean", planOnly: "boolean",
  criteria: { array: { object: CRITERION } },
  floorState: { optional: { oneOf: REVIEW_STATES, what: "a review state" } }, cannotEvaluate: { optional: "boolean" },
  criteriaTampered: { optional: "boolean" }, proofSandboxDegraded: { optional: "text" }, proofCpuWaitMs: { optional: "count" },
  proofUniqueRuns: { optional: "count" }, proofReuses: { optional: "count" }, overturnedToUnmet: { optional: "count" },
  overturnedToMet: { optional: "count" },
};
/** `ReviewerCodeReading`: each status with exactly its own keys. */
const REVIEWER_CODE: Kind = { by: "status", variants: {
  fresh: { status: "string", codeSha: "sha" },
  stale: { status: "string", codeSha: "sha", reason: "string" },
  unreadable: { status: "string", reason: "string" },
} satisfies Record<ReviewerCodeReading["status"], Schema> };
const REVIEWER_STEERING = {
  author_labs: { array: "string" },
  sources: { array: "string" },
  exclude_providers: { array: "string" },
  reviewer_exclude_providers: { array: "string" },
  reviewer_credits_lane: "boolean",
  reason: "text",
} satisfies Record<keyof ReviewerSteering, Kind>;
const RECORD: Schema = {
  version: "positive integer",
  pr_url: "string", owner: "string", repo: "string", pr_number: "positive integer", head_sha: "sha",
  request_head_sha: "sha", ["task_id"]: "string", review_input_digest: "digest",
  review_decision_digest: { nullable: "decision digest", what: "a digest" },
  reviewer_code: REVIEWER_CODE, reviewer_outcome: "string",
  evaluator_provenance: { nullable: { object: PROVENANCE, closed: true }, what: "an object" },
  reviewer_steering: { optional: { nullable: { object: REVIEWER_STEERING, closed: true }, what: "an object" } },
  withheld: { nullable: "string", what: "a reason" }, verdict: { object: VERDICT },
  reviewer_finding_text: { optional: { nullable: "text", what: "text" } },
  recorded_at: "timestamp", recorded_host: "string",
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const SCALAR: Record<string, [(value: unknown) => boolean, string]> = {
  string: [(v) => typeof v === "string" && v !== "", "a non-empty string"],
  text: [(v) => typeof v === "string", "text"],
  boolean: [(v) => typeof v === "boolean", "a boolean"],
  sha: [(v) => typeof v === "string" && SHA.test(v), "a full sha"],
  digest: [(v) => typeof v === "string" && DIGEST.test(v), "a sha-256 hex digest"],
  "decision digest": [(v) => typeof v === "string" && DECISION_DIGEST.test(v), "a sha-256 hex digest"],
  timestamp: [(v) => typeof v === "string" && ISO_TIMESTAMP.test(v) && !Number.isNaN(Date.parse(v)), "an ISO timestamp"],
  "positive integer": [(v) => Number.isInteger(v) && (v as number) > 0, "a positive integer"],
  count: [(v) => Number.isInteger(v) && (v as number) >= 0, "a count"],
};

/** The first gap between `value` (at `at`) and `kind`, or undefined when it conforms. */
function kindGap(value: unknown, kind: Kind, at: string): string | undefined {
  if (typeof kind === "string") {
    const [ok, what] = SCALAR[kind]!;
    return ok(value) ? undefined : `${at} is not ${what}`;
  }
  if ("optional" in kind) return kindGap(value, kind.optional, at);
  if ("nullable" in kind) {
    if (value === null) return undefined;
    // A present object names its own first gap; any other wrong value is neither null nor the kind.
    if (typeof kind.nullable === "object" && "object" in kind.nullable && isObject(value)) return kindGap(value, kind.nullable, at);
    return kindGap(value, kind.nullable, at) === undefined ? undefined : `${at} is neither null nor ${kind.what}`;
  }
  if ("oneOf" in kind) {
    return typeof value === "string" && kind.oneOf.includes(value) ? undefined : `${at} ${JSON.stringify(value)} is not ${kind.what}`;
  }
  if ("array" in kind) {
    if (!Array.isArray(value)) return `${at} is not a list`;
    for (const [i, item] of value.entries()) {
      const gap = kindGap(item, kind.array, `${at}[${i}]`);
      if (gap !== undefined) return gap;
    }
    return undefined;
  }
  if (!isObject(value)) return `${at} is not an object`;
  if ("object" in kind) return schemaGap(value, kind.object, at, kind.closed === true);
  const tag = value[kind.by];
  const variant = typeof tag === "string" && Object.hasOwn(kind.variants, tag) ? kind.variants[tag] : undefined;
  if (variant === undefined) {
    return `${at}.${kind.by} ${JSON.stringify(tag)} is not one of ${Object.keys(kind.variants).join(", ")}`;
  }
  const gap = schemaGap(value, variant, at, true);
  return gap === undefined ? undefined : `a ${tag} ${at}: ${gap}`;
}

function schemaGap(value: Record<string, unknown>, schema: Schema, at: string, closed: boolean): string | undefined {
  const path = (key: string) => at === "" ? key : `${at}.${key}`;
  for (const [key, kind] of Object.entries(schema)) {
    if (!Object.hasOwn(value, key)) {
      if (typeof kind === "object" && "optional" in kind) continue;
      return `missing ${path(key)}`;
    }
    const gap = kindGap(value[key], kind, path(key));
    if (gap !== undefined) return gap;
  }
  if (closed) {
    const unknown = Object.keys(value).find((key) => !Object.hasOwn(schema, key));
    if (unknown !== undefined) return `unknown field ${path(unknown)}`;
  }
  return undefined;
}

/** W1-T15438 C5: the first way `record` is not bound to `request`, or undefined when it answers it. */
function bindingGap(record: ReviewDecisionRecord, request: ReviewDecisionRequest): string | undefined {
  const pairs: Array<[string, unknown, unknown]> = [
    ["owner", record.owner, request.owner], ["repo", record.repo, request.repo],
    ["pr_number", record.pr_number, request.prNumber], ["request_head_sha", record.request_head_sha, request.headSha],
    ["review_input_digest", record.review_input_digest, request.inputDigest],
  ];
  const differs = pairs.find(([, got, want]) => got !== want);
  if (differs !== undefined) {
    return `the record answers another request: its ${differs[0]} is ${JSON.stringify(differs[1])}, ` +
      `this request's is ${JSON.stringify(differs[2])}`;
  }
  if (!record.pr_url.endsWith(`/${record.owner}/${record.repo}/pull/${record.pr_number}`)) {
    return `the record's pr_url ${record.pr_url} is not PR ${record.owner}/${record.repo}#${record.pr_number}`;
  }
  return undefined;
}

/** Every field the posting host relies on is checked here, against {@link RECORD}, and the record must answer
 *  `request`: anything else refuses, naming the first gap. There is no unbound read. */
export function parseReviewDecisionRecord(text: string, request: ReviewDecisionRequest): ReviewDecisionRecordRead {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { return { ok: false, reason: `not JSON: ${String((error as Error)?.message ?? error)}` }; }
  if (!isObject(value)) return { ok: false, reason: "not an object" };
  if (value.version !== REVIEW_DECISION_RECORD_VERSION) return { ok: false, reason: `unknown version ${JSON.stringify(value.version)}` };
  const gap = schemaGap(value, RECORD, "", true);
  if (gap !== undefined) return { ok: false, reason: gap };
  const record = value as unknown as ReviewDecisionRecord;
  const unbound = bindingGap(record, request);
  return unbound === undefined ? { ok: true, record } : { ok: false, reason: unbound };
}

/** The posting host's read of a record for the request it serves (W1-T15439): refused unless the record answers it. */
export function readReviewDecisionRecord(path: string, request: ReviewDecisionRequest,
  read: (path: string) => string = (p) => readFileSync(p, "utf8")): ReviewDecisionRecordRead {
  let text: string;
  try { text = read(path); } catch (error) { return { ok: false, reason: `unreadable: ${String((error as Error)?.message ?? error)}` }; }
  return parseReviewDecisionRecord(text, request);
}

/**
 * W1-T15439: why a record cannot be posted for this PR head, before any claim: another repository or PR, another head
 * (the PR moved after it was judged), or a decision its judge withheld. Undefined when it may go on to the guards.
 */
export function recordedDecisionRefusal(record: ReviewDecisionRecord, at: { owner: string; repo: string; prUrl: string; headSha: string }):
  string | undefined {
  if (record.owner !== at.owner || record.repo !== at.repo || record.pr_url !== at.prUrl) {
    return `recorded decision is for ${record.pr_url}, not ${at.prUrl}`;
  }
  for (const judged of [record.head_sha, record.request_head_sha]) {
    if (judged !== at.headSha) return `recorded decision judged ${judged.slice(0, 12)}; the PR head is now ${at.headSha.slice(0, 12)}`;
  }
  if (record.withheld !== null) return `recorded decision was withheld where it was judged: ${record.withheld}`;
  return undefined;
}

/**
 * W1-T15439: a record is posted only when the code that judged it judges as this host's would now: both fresh, and
 * either the same sha or two shas whose difference touches no reviewer path (`advanceIsMaterial`, the same test the
 * freshness gate applies to a main advance). Stale or unreadable on either side, or an unreadable diff, refuses.
 */
export async function recordedReviewerCodeRefusal(
  record: ReviewDecisionRecord,
  here: { status: string; codeSha?: string } | undefined,
  changedPaths: (from: string, to: string) => Promise<readonly string[] | undefined>,
): Promise<string | undefined> {
  if (record.reviewer_code.status !== "fresh") return `recorded decision was judged by ${record.reviewer_code.status} reviewer code`;
  if (here === undefined || here.status !== "fresh" || here.codeSha === undefined) {
    return `this host's reviewer code is ${here?.status ?? "unread"}, so a recorded decision cannot be matched to it`;
  }
  const recordedSha = record.reviewer_code.codeSha;
  if (here.codeSha === recordedSha) return undefined;
  // A thrown read and an answer of no paths both refuse; the thrown one names its error.
  let read: { ok: true; paths: readonly string[] | undefined } | { ok: false; reason: string };
  try {
    read = { ok: true, paths: await changedPaths(recordedSha, here.codeSha) };
  } catch (error) {
    read = { ok: false, reason: String((error as Error)?.message ?? error).slice(0, 200) };
  }
  const paths = read.ok ? read.paths : undefined;
  if (paths === undefined) {
    return `the reviewer code diff ${recordedSha.slice(0, 12)}..${here.codeSha.slice(0, 12)} is unreadable` +
      (read.ok ? "" : `: ${read.reason}`);
  }
  if (advanceIsMaterial(paths)) {
    return `recorded decision was judged by reviewer code ${recordedSha.slice(0, 12)}; this host runs ${here.codeSha.slice(0, 12)}, ` +
      `and the change between them touches reviewer code`;
  }
  return undefined;
}
