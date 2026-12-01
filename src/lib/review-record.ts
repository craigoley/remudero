/**
 * W1-T15438: a review judged on one host and posted from another. `rmd review --record-only <path>` judges a PR exactly
 * as the reviewer-health shadow does (W1-T10269: no claim, status, comment or arm) and writes this record. The App key
 * never leaves the posting host: its `--post-record` (W1-T15439) re-checks the head and the reviewer code, re-applies
 * the guards that read its own ledger, and only then posts. This file holds the record's shape, writer and reader.
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fixedClock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import type { CriterionVerdict, ProofExecOutcome, ProofSkipReason, ReviewEvaluatorProvenance, ReviewVerdict } from "./review.js";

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

/** Self-sync can start a new process directly, retaining a launch witness from its parent. */
export function reviewLaunchRevision(env: NodeJS.ProcessEnv = process.env): { root: string; sha: string } | undefined {
  const root = env.RMD_REVIEW_START_ROOT;
  const sha = env.RMD_REVIEW_START_SHA;
  if (root && sha && SHA.test(sha) && env.RMD_REVIEW_START_SYNC === (env.RMD_SELF_SYNC_DONE ?? "")) return { root, sha };
  return undefined;
}

/**
 * W1-T15438 C6: the whole record's schema, in one place, nested required fields included. A field the posting host
 * relies on that a record lacks, or carries with the wrong type, marks an edited or truncated record: refused, naming
 * the first gap. `text` may be empty; `string` may not. Optional fields are checked when present.
 */
type Kind =
  | "string" | "text" | "boolean" | "true" | "sha" | "integer" | "number" | "positive integer" | "timestamp"
  | { readonly nullable: Kind; readonly what: string }
  | { readonly oneOf: readonly string[]; readonly what: string }
  | { readonly object: Schema }
  | { readonly array: Kind }
  | { readonly optional: Kind }
  | { readonly variants: Readonly<Record<string, Schema>>; readonly by: string; readonly booleanTag?: true };
type Schema = Readonly<Record<string, Kind>>;

const optional = (kind: Kind): Kind => ({ optional: kind });
const TEXTS = { array: "text" } as const;
const NULLABLE_TEXT = { nullable: "text", what: "a string" } as const;
const PROVENANCE: Schema = {
  provider: NULLABLE_TEXT, requestedModel: NULLABLE_TEXT, servedModel: NULLABLE_TEXT, effort: NULLABLE_TEXT,
  sessionId: NULLABLE_TEXT, routedModel: optional(NULLABLE_TEXT), selectionAssignmentId: optional(NULLABLE_TEXT),
} satisfies Record<keyof ReviewEvaluatorProvenance, Kind>;
const PROOF_EXEC_OUTCOMES = Object.keys({
  executed_pass: true, executed_fail: true, not_executable: true, exec_error: true, cannot_evaluate: true,
  inconclusive_load: true, sandbox_start_failed: true, executed_stale: true, base_unreadable: true,
  not_yet_built: true, stale_self_path: true,
} satisfies Record<ProofExecOutcome, true>);
const PROOF_SKIP_REASONS = Object.keys({
  "no-dialect": true, "dialect-parse-error": true, "prose-no-match": true, "exec-error": true, "runtime-broken": true,
  "cannot-load": true, "incomplete-run": true, "runner-absent": true, "cwd-missing": true, "no-exec-context": true,
  "forward-reference": true, "proof-form": true,
} satisfies Record<ProofSkipReason, true>);
const PROOF_LOAD_SAMPLE = { object: {
  load1: optional("number"), cpuPsiSomeAvg10Pct: optional("number"), unreadable: optional(TEXTS),
} } as const;
const REFUSAL_CLASS = {
  oneOf: ["premise-rotted", "outside-declared-files", "needs-operator-input", "proof-unexecutable-at-head", "contradicts-another-criterion"],
  what: "a refusal class",
} as const;
const CRITERION: Schema = {
  claim: "string", proof: "text", met: "boolean", reason: "text",
  proof_exec: { oneOf: PROOF_EXEC_OUTCOMES, what: "a proof execution outcome" },
  proof_skip: optional({ oneOf: PROOF_SKIP_REASONS, what: "a proof skip reason" }),
  floorMet: optional("boolean"), holdout: optional("boolean"),
  preProofVerdict: optional({ oneOf: ["met", "unmet", "none"], what: "a pre-proof verdict" }),
  loadError: optional("text"), reviewerUnavailable: optional("text"), proofFailureOutput: optional("text"),
  failureTail: optional("text"), followUp: optional("text"), clauseChars: optional("integer"),
  cause: optional({ oneOf: ["promise-harvest-incomplete"], what: "a proof cause" }),
  downgrade_class: optional({ oneOf: ["a", "b", "c", "unclassified"], what: "a downgrade class" }),
  load: optional({ object: { start: PROOF_LOAD_SAMPLE, end: PROOF_LOAD_SAMPLE } }),
  refusal: optional({ object: { class: REFUSAL_CLASS, detail: "text" } }),
  sandboxStartFailure: optional({ object: { stderr: "text", exitCode: { nullable: "integer", what: "an exit code" },
    signal: NULLABLE_TEXT, bindSources: { array: { object: { path: "string", existed: "boolean" } } } } }),
} satisfies Record<keyof CriterionVerdict, Kind>;
const REVIEW_STATE = { oneOf: ["success", "failure", "pending"], what: "a review state" } as const;
const CHANGESET_CLAIMS = { array: { object: { claim: "text", files: TEXTS } } } as const;
const VERDICT: Schema = {
  state: REVIEW_STATE, floorState: optional(REVIEW_STATE), summary: "text", testTheater: "boolean",
  floorDegraded: "boolean", capped: "boolean", keywordOnly: "boolean", planOnly: "boolean",
  criteria: { array: { object: CRITERION } },
  cannotEvaluate: optional("boolean"), proofSandboxDegraded: optional("text"), proofCpuWaitMs: optional("number"),
  proofUniqueRuns: optional("integer"), proofReuses: optional("integer"), overturnedToUnmet: optional("integer"),
  overturnedToMet: optional("integer"), unexecutableCount: optional("integer"), partiallyExecuted: optional("boolean"),
  executedProofCount: optional("integer"), executableProofCount: optional("integer"), unexecutableProofs: optional(TEXTS),
  criteriaTampered: optional("boolean"), changesetContradictions: optional(CHANGESET_CLAIMS),
  changesetStaleCountClaims: optional(CHANGESET_CLAIMS), changesetClaimsRecognised: optional("integer"),
  changesetFenceUnbalancedAtEof: optional("boolean"),
  refusalContradictions: optional({ array: { object: { criterionIndex: "integer", refusalClass: REFUSAL_CLASS } } }),
  instrumentEntangled: optional("boolean"),
  instrumentEntanglementPolicy: optional({ oneOf: ["advisory"], what: "an instrument entanglement policy" }),
  instrumentEntanglementPaths: optional({ object: { instrumentPaths: TEXTS, srcPaths: TEXTS } }),
  unwiredAdvisories: optional({ array: { object: {
    reasonCode: { oneOf: ["unwired_export", "inverse_scope", "scope_violation", "net_state_claim", "unresolved_task_scope"],
      what: "an advisory reason" }, symbols: TEXTS, detail: "text",
  } } }),
  reachabilityScanned: optional({ nullable: "integer", what: "a count" }),
  unprovenancedDecisionsEntries: optional(TEXTS),
  taskIdCollisions: optional({ array: { object: { id: "string", addedFile: "string", baseFile: "string" } } }),
  taskIdOwnership: optional({ array: { by: "kind", variants: { unreserved: { id: "string", file: "string" },
    foreign: { id: "string", file: "string", holder: "string" }, unknown: { id: "string", file: "string", reason: "text" } } } }),
  taskIdOwnershipWithheld: optional("text"), rewardHackingGap: optional({ nullable: "number", what: "a number" }),
  planLint: optional({ by: "ran", booleanTag: true, variants: {
    true: { label: "text", checked: "integer", violations: TEXTS, skipped: optional("text") },
    false: { reason: "text", aborted: optional("true") },
  } }),
  ownDiffDigest: optional("string"), mergeBaseSha: optional("sha"), reviewContractDigest: optional("string"),
  reproducedFailureIdsAddressed: optional(TEXTS), reproducedFailuresAddressedAtHead: optional("sha"),
  promisedFollowUpObservation: optional({ by: "state", variants: {
    unknown: { reason: "text", cause: optional({ oneOf: ["promise-harvest-incomplete"], what: "an observation cause" }) },
    complete: { headSha: optional("sha"), baseSha: optional("sha"),
      promised: { array: { object: { path: "string", text: "text", taskId: optional("string") } } },
      planRecords: { array: { object: { id: "string", title: "text", plan_refs: optional(TEXTS),
        rationale: optional("text"), prompt: optional("text") } } },
      harvested: optional({ array: { object: { type: { oneOf: ["research", "task", "action"], what: "a follow-up type" },
        text: "text" } } }), harvestCorpusComplete: optional("boolean") },
  } }),
} satisfies Record<keyof ReviewVerdict, Kind>;
/** `ReviewerCodeReading`: only a fresh sha may be posted, so a fresh reading must name one. */
const SHA_REASON = { codeSha: optional("sha"), reason: optional("text") };
const REVIEWER_CODE = { by: "status", variants: {
  fresh: { ...SHA_REASON, codeSha: "sha" }, stale: SHA_REASON, unreadable: SHA_REASON,
} } as const;
const RECORD: Schema = {
  pr_url: "string", owner: "string", repo: "string", pr_number: "positive integer", head_sha: "sha", ["task_id"]: "string",
  review_input_digest: { nullable: "string", what: "a digest" },
  review_decision_digest: { nullable: "string", what: "a digest" },
  reviewer_code: REVIEWER_CODE, reviewer_outcome: "string",
  evaluator_provenance: { nullable: { object: PROVENANCE }, what: "an object" },
  withheld: { nullable: "string", what: "a reason" }, verdict: { object: VERDICT },
  recorded_at: "timestamp", recorded_host: "string",
} satisfies Record<Exclude<keyof ReviewDecisionRecord, "version">, Kind>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The first gap between `value` (at `at`) and `kind`, or undefined when it conforms. */
function kindGap(value: unknown, kind: Kind, at: string): string | undefined {
  if (kind === "string") return typeof value === "string" && value !== "" ? undefined : `${at} is not a non-empty string`;
  if (kind === "text") return typeof value === "string" ? undefined : `${at} is not text`;
  if (kind === "boolean") return typeof value === "boolean" ? undefined : `${at} is not a boolean`;
  if (kind === "true") return value === true ? undefined : `${at} is not true`;
  if (kind === "sha") return typeof value === "string" && SHA.test(value) ? undefined : `${at} is not a full sha`;
  if (kind === "number") return Number.isFinite(value) ? undefined : `${at} is not a finite number`;
  if (kind === "integer" || kind === "positive integer") {
    if (typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER &&
        (kind === "integer" || value > 0)) return undefined;
    return `${at} is not ${kind === "integer" ? "an" : "a"} ${kind}`;
  }
  if (kind === "timestamp") {
    const ms = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(ms) && fixedClock(ms).iso() === value ? undefined : `${at} is not an ISO timestamp`;
  }
  if ("optional" in kind) return kindGap(value, kind.optional, at);
  if ("nullable" in kind) {
    if (value === null) return undefined;
    const inner = kindGap(value, kind.nullable, at);
    // A present object names its own first gap; any other wrong value is neither null nor the kind.
    return inner === undefined || (typeof kind.nullable === "object" && "object" in kind.nullable && isObject(value)) ? inner
      : `${at} is neither null nor ${kind.what}`;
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
  if ("object" in kind) return schemaGap(value, kind.object, at);
  const tag = value[kind.by];
  if (!Object.hasOwn(value, kind.by)) return `missing ${at}.${kind.by}`;
  const tagType = kind.booleanTag ? "boolean" : "string";
  if (typeof tag !== tagType || !Object.hasOwn(kind.variants, String(tag))) {
    return `${at}.${kind.by} ${JSON.stringify(tag)} is not one of ${Object.keys(kind.variants).join(", ")}`;
  }
  const key = String(tag);
  const gap = schemaGap(value, kind.variants[key]!, at);
  return gap === undefined ? undefined : `a ${key} ${at}: ${gap}`;
}

function schemaGap(value: Record<string, unknown>, schema: Schema, at: string): string | undefined {
  for (const [key, kind] of Object.entries(schema)) {
    const path = at === "" ? key : `${at}.${key}`;
    if (!Object.hasOwn(value, key)) {
      if (typeof kind === "object" && "optional" in kind) continue;
      return `missing ${path}`;
    }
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
  if (!Object.hasOwn(value, "version")) return { ok: false, reason: "missing version" };
  if (value.version !== REVIEW_DECISION_RECORD_VERSION) return { ok: false, reason: `unknown version ${JSON.stringify(value.version)}` };
  const gap = schemaGap(value, RECORD, "");
  return gap === undefined ? { ok: true, record: value as unknown as ReviewDecisionRecord } : { ok: false, reason: gap };
}

export function readReviewDecisionRecord(path: string, read: (path: string) => string = (p) => readFileSync(p, "utf8")): ReviewDecisionRecordRead {
  let text: string;
  try { text = read(path); } catch (error) { return { ok: false, reason: `unreadable: ${String((error as Error)?.message ?? error)}` }; }
  return parseReviewDecisionRecord(text);
}
