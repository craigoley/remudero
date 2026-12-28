/**
 * W1-T10269 — A REVIEWER REGRESSION HEALS ITSELF.
 *
 * On 2026-10-20 #12954 merged green and broke production review: every all-PASS review was withheld
 * and every shard without budget_usd was refused, for hours, and the two fix PRs could only be passed
 * by the broken reviewer. Main-health watches CI reds on main; a reviewer that WITHHOLDS is not red.
 *
 * This module measures the reviewer's own outcome mix per REVIEWER CODE SHA (the HEAD the judging
 * process loaded: the boot head in-process, the tree's sha in a fresh-tree child) and judges a
 * departure from its own history: the current sha's interval against the pooled interval of the shas
 * before it, at a family alpha split over every sha judged. No count, rate or time constant decides; a
 * thin sample reads `insufficient`, never healthy.
 *
 * W1-T13392 — THE STATISTICAL CONTRACT. Both intervals are EXACT binomial (Clopper-Pearson) bounds, each
 * side at the one-sided family tail REVIEWER_HEALTH_FAMILY_ALPHA / (2 * family); `z` is that tail's normal
 * quantile, reported only. Regressed: the sha's lower bound lies above the baseline's upper bound. Healthy:
 * not regressed, and an all-failing sample of the same size would have read regressed. The Wilson bound
 * this replaced puts ONE failure in one unit at 0.0455 against a clean baseline's 0.00397 (0 of 5267 at a
 * family of 2152), so a single unposted review opened an incident, and the same refused PR head re-read
 * regressed at every main commit; the exact lower bound of 1 of n is about tail / n (2.3e-6 at 1 of 1
 * against the exact upper 0.00246), which no lone failure crosses. For OPENING, a sha that does not read
 * regressed on its own sample is also judged on its RUN OF UNPROVEN SHAS: it is pooled with every
 * non-healed, non-regressed sha after the newest one whose own sample reads healthy, against the history
 * before that run, so a total outage spread thinly over a fast-moving main adds up. The replay numbers
 * this record's acceptance pins: 30 shas of 2 refused units each open at k=3 n=3 on the run and never per
 * sha; 200 shas of 7 posted reviews with one head refused at each, or one new head refused every 25 shas,
 * open nothing, where the Wilson bound judged 200 and 8 regressed; the 10-20 storm still opens at k=3 n=3.
 * Closing is not redesigned here (W1-T13393): returnedToBaseline and blameCleared judge
 * the current or healed pool through judgeCounts, so by the exact bound, and still compare it against the
 * regressed level's Wilson interval at the same tail's z, as before.
 *
 * A departure opens ONE incident naming the boot head at onset, the regressed reviewer code sha (they
 * differ: the 10-20 onset rows came from a fresh tree at the offending sha while the boot head predated
 * it), the last healthy sha, and the offending merge: the first first-parent commit in healthy..regressed
 * whose diff reaches a failure signature. While it is open the review runs from a HEALED tree, origin/main with
 * that merge reverted on top, so W1-T228 reads it fresh with no exemption; a revert PR is opened through
 * the main-repair path; and the incident closes when the current reviewer's outcomes return to baseline.
 *
 * Counts are kept incrementally in state/reviewer-health.json as ledger rows are read past a cursor,
 * never by re-scanning the ledger (core memory ruling 10-10). The first boot seeds them with one
 * streaming, step-filtered read of the ledger union.
 *
 * W1-T13850: a posted verdict is a healthy outcome for the sha judgment, so a reviewer MODEL that fails
 * nearly everything read healthy (2026-11-19: gpt-6.2-sol failed 29 of 31 fleet code PRs). Each posted
 * verdict also counts as a pass or a FAIL for its evaluator model, and {@link judgeEvaluatorModels} judges
 * each model's FAIL rate against the other models' the same Wilson way. It is observe-only: it opens one
 * incident per diverged model and changes no route, verdict or sha judgment.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createRequire, SourceMap, stripTypeScriptTypes } from "node:module";
import { basename, dirname, join, posix, resolve } from "node:path";
import { setImmediate as yieldReviewTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parse, tokenizer, type AnyNode, type Expression, type ExpressionStatement, type Node, type Pattern, type PrivateIdentifier, type SpreadElement } from "acorn";
import type { Clock } from "./clock.js";
import { escalationTaskId, NEEDS_HUMAN_LABEL, renderIssueBody, tryEscalateAsync, type AsyncIssueGateway, type EscalateDeps, type Escalation, type OpenIssue } from "./escalate.js";
import { writeAtomic } from "./fs-race-safe.js";
import { ghJsonAsync, type GhJsonReadOptions } from "./github-transport.js";
import { ledgerLivePath, ledgerRotationEntries, openLedgerUnion } from "./ledger-union.js";
import type { MainRepairLane, MainRepairRevertOutcome, MainRepairRevertRequest } from "./main-health-rung.js";
import { upperNormalQuantile, wilsonInterval } from "./model-drift.js";
import { parseOwnerRepoFromRemoteUrl } from "./onboard/inventory.js";
import { openPrsRestArgs, type RestPullRow } from "./open-prs-rest.js";
import { NO_CRITERIA_REVIEWER_OUTCOME, RECORD_NOTES_REVIEWER_OUTCOME } from "./required-semantic-review.js";
import { REVIEWER_IDENTITY_ENV } from "./review.js";
import { DOWNGRADE_UNCLASSIFIED } from "./review-outcome-class.js";
import { reviewPathSpans, topLevelUnits } from "./self-sync.js";
import { runtimeSpecifiers } from "./source-text-readers.js";
import { maskLiterals, stripComments } from "./test-impact-map.js";
import { isFleetAppAuthor } from "./sweep.js";
import { extractTaskTrailerId } from "./untasked-review.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const REVIEWER_HEALTH_VERSION = "reviewer-health-v1" as const;
export const REVIEWER_HEALTH_FILENAME = "reviewer-health.json";
/** PRIMARY CONTROL: the family-wise false-alarm rate, split evenly (Bonferroni) over every reviewer
 *  code sha that has outcomes, so a long history cannot inflate the alarm rate. Same value as
 *  model-drift's DRIFT_FAMILY_ALPHA. */
export const REVIEWER_HEALTH_FAMILY_ALPHA = 0.01;
/** BACKSTOP: per-sha unit maps kept in the state file; older shas pool into `pooled` (counts only),
 *  which still joins every later baseline and the Bonferroni family. */
export const MAX_TRACKED_REVIEWER_SHAS = 512;
/** BACKSTOP: closed incidents remembered for re-opening on the same failure signature. */
export const MAX_CLOSED_REVIEWER_INCIDENTS = 16;

/** BACKSTOP: GitHub refuses an issue body longer than this. It is the platform's bound on how much of
 *  a model's latest FAILs a model-divergence incident can quote, not a tuning choice. */
export const GITHUB_ISSUE_BODY_LIMIT = 65_536;
/** W1-T13850 — room a model-divergence incident leaves in its body for the footers tryEscalateAsync appends
 *  after rendering (the degraded-label note, the non-conforming-message note), so the body it DELIVERS stays
 *  within {@link GITHUB_ISSUE_BODY_LIMIT}. Both footers are a few hundred characters; this is their ceiling. */
export const ESCALATION_FOOTER_RESERVE = 4_096;
/** review.ts's note on a criterion the reviewer downgraded though its proof passed; the clause follows it. */
const SEMANTIC_DOWNGRADE_MARK = "(semantic downgrade):";
const SETUP_REFUSAL_EVENT = "review.semantic_setup_refused";
const SKIPPED_REVIEW_EVENT = "review.reviewer.skipped";

/** The terminal review rows that record the judging process's code sha. */
export const REVIEWER_HEALTH_STEPS = [
  "review.posted",
  "review.semantic_incomplete",
  SETUP_REFUSAL_EVENT,
  SKIPPED_REVIEW_EVENT,
] as const;
/** A shadow review's rows are renamed under this prefix, so no other ledger reader can mistake one
 *  for a published review; only this module reads them. */
export const REVIEWER_SHADOW_STEP_PREFIX = "shadow.";
/** The shadow review's would-be terminal: it reached publication and published nothing. */
export const REVIEWER_SHADOW_VERDICT_STEP = "review.shadow_verdict";
export const REVIEWER_SHADOW_FLAG = "--reviewer-shadow";
/** Passed by the daemon to a healed review child; every terminal row it writes carries the id. */
export const REVIEWER_INCIDENT_FLAG = "--reviewer-incident";

const ATTRIBUTION_STEPS = ["review.ran_from_fresh_tree", "daemon.boot"] as const;
/** Every step the health reader streams: terminal rows, their shadow twins, and attribution rows. */
export const REVIEWER_HEALTH_READ_STEPS: readonly string[] = [
  ...REVIEWER_HEALTH_STEPS,
  ...REVIEWER_HEALTH_STEPS.map((step) => `${REVIEWER_SHADOW_STEP_PREFIX}${step}`),
  `${REVIEWER_SHADOW_STEP_PREFIX}${REVIEWER_SHADOW_VERDICT_STEP}`,
  ...ATTRIBUTION_STEPS,
];

/** posted; withheld after the reviewer ran (success) or failed (provider health); refused at setup;
 *  withheld-pending: the first downgrade-unclassified hold for its head and input, which re-asks (W1-T13849);
 *  carried: a failure whose head and reason were already recorded at an earlier sha, with no post since (W1-T14321);
 *  repeated: a failure for a reason the healed reviewer was shown to repeat ({@link pairedRefusals}), so not the code's (W1-T17692). */
export type ReviewerOutcomeClass = "posted" | "withheld-success" | "withheld-failure" | "setup-refused" | "withheld-pending" | "carried" | "repeated";

export interface ReviewerShaRecord {
  sha: string;
  seq: number;
  firstSeen: string;
  /** Every row came from a healed tree (it carries an incident id and is not a shadow). */
  healed: boolean;
  /** `<pr_url>#<head_sha>` → class. One unit per PR head, so a PR retried 146 times counts once. */
  units: Record<string, ReviewerOutcomeClass>;
  /** Completion time of the counted outcome for each unit. Older state files lack these times. */
  unitOutcomeAt?: Record<string, string>;
  /** First counted outcome on this SHA. Retries can establish recovery but cannot replace a rated trial. */
  unitFirstCounted?: Record<string, { at: string; failed: boolean }>;
  /** Refusals still interrupt a clean stretch when the aggregate carries them to another SHA. */
  lastRefusalAt?: string;
  /** Keeps an unrated interruption even after a different head supplies a later rated refusal. */
  lastUnratedRefusalAt?: string;
  /** Saved state without enough retained ledger rows to recover the original affected cases. */
  historyIncomplete?: true;
  /** Most recent counted failure time for each unit, retained when the same SHA later posts. */
  unitFailureAt?: Record<string, string>;
  /** Reasons of the failing units, the incident's failure signature. */
  reasons: Record<string, number>;
  /** Host of the first failing unit: whose boot head was current at onset. */
  firstFailHost?: string;
  /** A regression judgment is final once made. */
  regressedAt?: string;
  /** W1-T13393: the run of unproven shas this sha read regressed on (its judgment's `run`), whose level a close is
   *  measured against; absent when its own sample read regressed, or in a file written before it. */
  regressedRun?: { k: number; n: number; shas: number; since: string | null; pooled?: string[] };
  /** W1-T13850: per evaluator model, each posted code-PR decision and whether it passed or failed. Keyed by
   *  the PR head and the posted review's own identity (its decision digest, else its attempt id), so a
   *  replayed row counts once and a FAIL and a later PASS at one head both count. Absent in a file written
   *  before it. */
  models?: EvaluatorModelUnits;
}

type EvaluatorModelUnits = Record<string, { provider: string | null; units: Record<string, "pass" | "fail">; counts?: { pass: number; fail: number } }>;
type EvaluatorModelCounts = Record<string, { provider: string | null; pass: number; fail: number }>;

/** W1-T13850: what an ops-catalog review publishes in place of its reasons (src/cli/commands/review.ts). */
export const REVIEW_EVIDENCE_RETAINED_ON_HOST = "detailed evidence retained on host";
/** W1-T13850: a FAIL whose own evidence record is not readable on its PR yet. The review lane posts the status
 *  and the evidence comment as separate writes, so the record can follow the verdict; the open incident adds
 *  the clauses once it appears. */
export const REVIEW_EVIDENCE_PENDING_PUBLICATION = "evidence pending publication on the PR; its clauses follow on this issue once published";

/** The evaluator a posted verdict names: evaluator_provenance's routed, else served, else requested model. */
export interface ReviewerEvaluator { provider: string | null; model: string }

/** One of a model's FAILs, with the clauses its review row carries. `key` is its decision's identity
 *  (absent in a file written before it: the unit). `published` marks a review whose reasons its own
 *  publication already made public; any other FAIL's clauses stay on the host. */
export interface EvaluatorModelFail { unit: string; key?: string; sha: string; at: string; clauses: string[]; published?: true; inputDigest?: string;
  /** Delivery only: its own evidence record is not readable yet, so its clauses may still publish. */
  pending?: true }

/** One model's FAIL rate against the other models' pooled, over one population of reviewer code shas. */
export interface EvaluatorModelJudgment {
  model: string;
  provider: string | null;
  state: "diverged" | "healthy" | "insufficient";
  reason: string | null;
  /** Its interval lies wholly BELOW the baseline's: reported, never escalated (divergence is one-sided). */
  below: boolean;
  fail: number;
  n: number;
  baseline: { fail: number; n: number; models: string[] };
  interval: { lower: number; upper: number } | null;
  baselineInterval: { lower: number; upper: number } | null;
  z: number | null;
  /** shared-shas: the shas this model and another both carry, tracked (`shas`) and pooled away
   *  (`pooledShas`); healthy-shas: every never-regressed, never-healed sha, with the pooled-away ones' counts. */
  population: { kind: "shared-shas" | "healthy-shas"; shas: number; pooledShas: number };
}

/** One incident per model. An absent issue URL means delivery is pending. */
export interface EvaluatorModelIncident {
  id: string;
  model: string;
  provider: string | null;
  openedAt: string;
  evidence: EvaluatorModelJudgment;
  issueUrl?: string | null;
  /** The FAILs the issue named as pending publication. A later evaluation adds each one's clauses once its
   *  own record publishes them, then drops it, so each clause is added once. */
  pendingPublication?: EvaluatorModelFail[];
}

export interface ReviewerIncident {
  id: string;
  openedAt: string;
  regressedSha: string;
  regressedSeq: number;
  /** First SHA sequence contributing outcomes to the opening judgment, which can span several SHAs. */
  openingRunFrom?: number;
  bootHeadSha: string | null;
  lastHealthySha: string | null;
  offending: { sha: string; subject: string; pr: number | null; reason: string } | null;
  offendingUnavailable?: string;
  signature: string[];
  evidence: ReviewerShaJudgment;
  issueUrl?: string | null;
  revertPrUrl?: string;
  revertRefused?: { reason: string; paths: string[] };
  reopenedFrom?: string;
  /** W1-T13393: the healed tree could not be built for THIS incident — its patch conflicts on origin/main, or main has
   *  already reverted the blamed merge — as the review route last met it ({@link noteHealedTreeOutcome}); cleared when
   *  the healed tree builds again. With no revert PR open and no operator heal, no heal is in effect. */
  healedTree?: { state: "conflict" | "empty"; originMainSha: string; reason: string; paths: string[]; at: string };
  /** W1-T13393: when this incident's healed-tree conflict was escalated: once per incident, across main advances and restarts. */
  conflictEscalatedAt?: string;
  /** W1-T14427: the issue that escalation landed on when it is not `issueUrl` (a first issue closed by hand makes it open
   *  another). The incident's close closes it with its own comment. */
  conflictIssueUrl?: string;
  /** The offending sha whose healed child's death before judging was escalated for THIS incident
   *  ({@link claimHealedDeathEscalation}): once per incident and blamed merge, across main advances and restarts. */
  healedDeathEscalatedFor?: string;
  /** W1-T16400: why the baseline route could not close this open incident at its last live evaluation
   *  ({@link closeBlockedReason}); absent when nothing blocks it. No close, reopen or raise reads it. */
  closeBlockedReason?: ReviewerCloseBlockedReason;
}

export type ReviewerCloseBlockedReason = "no-counted-outcomes";

/** Why an incident closed. `no-heal-not-regressed` (W1-T13393): no heal was in effect and today's reviewer did not read
 *  regressed on its run. Absent on a record written before W1-T13902: returned to baseline. */
export type ReviewerIncidentCloseReason = "returned-to-baseline" | "blame-cleared" | "no-heal-not-regressed";

export interface ReviewerHealthCursor {
  /** The newest rotation already read whole. */
  afterRotation?: string;
  /** Where the live ledger's next unread line starts, and the inode that offset belongs to. */
  liveOffset: number;
  liveIno?: number;
}

export interface ReviewerHealthState {
  version: typeof REVIEWER_HEALTH_VERSION;
  sequentialHistory?: 1;
  seededAt: string | null;
  seq: number;
  cursor: ReviewerHealthCursor | null;
  shas: Record<string, ReviewerShaRecord>;
  pooled: { k: number; n: number; shas: number };
  bootHeads: Record<string, string>;
  /** Legacy rows with no reviewer_code_sha, waiting for their fresh-tree row or the next boot. */
  pending: Record<string, Array<{ unit: string; cls: ReviewerOutcomeClass; reason: string | null; at: string; hold?: string } & VerdictFields>>;
  /** `<unit>\u0000<input digest>` → the first downgrade-unclassified hold: its sha and row time. A later hold
   *  on the same key is a second hold, which the review gate never writes while its ledger read works. */
  holds: Record<string, { sha: string; at: string }>;
  /** W1-T14321: unit (a healed tree's under `healed\u0000<unit>`) → failure reason → where that failure was first
   *  recorded (its sha and row time), and the newest time the unit posted after it. Pooled away with its sha, like a
   *  hold. Absent in a file written before it. */
  carriedFailures?: Record<string, Record<string, { sha: string; at: string; postedAt?: string }>>;
  incident: ReviewerIncident | null;
  /** `repeatedReasons` (W1-T17692): the signature reasons the healed reviewer repeated head for head. While the record
   *  stands, a refusal for one is `repeated` and counts against no reviewer code. */
  closed: Array<ReviewerIncident & { closedAt: string; closedReason?: ReviewerIncidentCloseReason; repeatedReasons?: string[] }>;
  /** The operator's explicit choice of a fix PR to heal with (reviewerHealCommand --with-pr <n>). */
  operatorHeal: { withPr: number; at: string } | null;
  coverage: { rows: number; unattributed: number };
  /** Eviction keeps model decisions keyed by sha so cursor re-reads dedupe and late verdicts can join. */
  pooledModelShas: Record<string, { models: EvaluatorModelUnits; healed: boolean; regressed: boolean }>;
  /** Aggregate counts from a state written before model pooling retained sha identities. */
  pooledModels?: EvaluatorModelCounts;
  pooledSharedModels?: Record<string, { shas: number; models: EvaluatorModelCounts }>;
  /** W1-T13850: model-divergence incidents pending delivery or open, by model. */
  modelIncidents: Record<string, EvaluatorModelIncident>;
  /** W1-T13850: each model's newest FAILs, newest last, no more than an issue body can quote. */
  modelFails: Record<string, EvaluatorModelFail[]>;
}

export function emptyReviewerHealthState(): ReviewerHealthState {
  return { version: REVIEWER_HEALTH_VERSION, sequentialHistory: 1, seededAt: null, seq: 0, cursor: null, shas: {},
    pooled: { k: 0, n: 0, shas: 0 }, bootHeads: {}, pending: {}, holds: {}, incident: null, closed: [],
    operatorHeal: null, coverage: { rows: 0, unattributed: 0 }, pooledModelShas: {}, modelIncidents: {}, modelFails: {} };
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
const SHA = /^[0-9a-f]{40,64}$/i;

/** A posted code-PR verdict's evaluator, its row state, the posted review's identity, a FAIL's clauses and
 *  whether its review published them (W1-T13850). */
type VerdictFields = { evaluator?: ReviewerEvaluator; state?: string; decision?: string; clauses?: string[]; published?: true; inputDigest?: string };

type Classified =
  | ({ kind: "outcome"; sha?: string; unit: string; cls: ReviewerOutcomeClass; reason: string | null;
    host: string; pr: string | null; at: string; healed: boolean; hold?: string } & VerdictFields)
  | { kind: "boot"; host: string; sha: string }
  | { kind: "fresh-tree"; host: string; pr: string; sha: string };

function prNumberOf(row: Record<string, unknown>): string | null {
  const url = str(row.pr_url);
  const match = url === undefined ? null : /\/pull\/(\d+)$/.exec(url);
  return match ? match[1]! : null;
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : []);

/** The clauses a FAIL row carries: each downgraded criterion's own clause, else its unmet criteria, else
 *  the failure line. */
function failClauses(row: Record<string, unknown>): string[] {
  const downgraded = strings(row.reasons).flatMap((reason) => {
    const at = reason.indexOf(SEMANTIC_DOWNGRADE_MARK);
    return at < 0 ? [] : [reason.slice(at + SEMANTIC_DOWNGRADE_MARK.length).trim()];
  });
  if (downgraded.length > 0) return downgraded;
  const unmet = strings(row.unmet_criteria).map((claim) => `unmet: ${claim}`);
  if (unmet.length > 0) return unmet;
  const line = str(row.failure_reason);
  return line === undefined ? [] : [line];
}

/** A published verdict's evaluator and state; a shadow published nothing, so it names no model. */
function verdictFields(row: Record<string, unknown>, shadow: boolean): VerdictFields {
  if (shadow) return {};
  const state = str(row.state);
  const posted = state === undefined ? {} : { state };
  const provenance = row.evaluator_provenance as Record<string, unknown> | undefined;
  const model = str(provenance?.routedModel) ?? str(provenance?.servedModel) ?? str(provenance?.requestedModel);
  if (model === undefined) return posted;
  // The posted review's own identity: W1-T2722 gives one decision one digest (a second terminal on it is a
  // replay or a conflict hold), so two digests are two decisions; the attempt id stands in for a row without one.
  const decision = str(row.review_decision_digest) ?? str(row.review_attempt_id);
  const inputDigest = str(row.review_input_digest);
  const published = /^PR-\d+$/.test(str(row.task_id) ?? "");
  return { ...posted, evaluator: { provider: str(provenance?.provider) ?? null, model },
    ...(decision === undefined ? {} : { decision }),
    ...(state === "failure" ? { clauses: failClauses(row), ...(published ? { published: true as const } : {}),
      ...(inputDigest === undefined ? {} : { inputDigest }) } : {}) };
}

/** One ledger row as this module sees it, or undefined for a row it does not count. */
export function classifyReviewerHealthRow(row: Record<string, unknown>): Classified | undefined {
  const rawStep = str(row.step) ?? "";
  const host = str(row.host) ?? "unknown";
  if (rawStep === "daemon.boot") {
    const sha = str(row.head_sha);
    return sha && SHA.test(sha) ? { kind: "boot", host, sha } : undefined;
  }
  if (rawStep === "review.ran_from_fresh_tree") {
    const sha = str(row.origin_main_sha);
    const pr = row.pr === undefined ? undefined : String(row.pr);
    return sha && SHA.test(sha) && pr ? { kind: "fresh-tree", host, pr, sha } : undefined;
  }
  const shadow = rawStep.startsWith(REVIEWER_SHADOW_STEP_PREFIX);
  const step = shadow ? rawStep.slice(REVIEWER_SHADOW_STEP_PREFIX.length) : rawStep;
  let cls: ReviewerOutcomeClass;
  let reason: string | null = null;
  let verdict: VerdictFields = {};
  let hold: string | undefined;
  if (step === "review.posted" || (shadow && step === REVIEWER_SHADOW_VERDICT_STEP)) {
    // Code PRs only, and only a judgment: a plan-only PR, a records-only pass, a reused or replayed verdict judged nothing.
    if (row.plan_only === true || row.reviewer_outcome === RECORD_NOTES_REVIEWER_OUTCOME || row.review_reused === true || row.review_discriminated === true
      || row.status_recovered === true || row.status_confirmed === true) return undefined;
    cls = "posted";
    verdict = verdictFields(row, shadow);
  } else if (step === "review.semantic_incomplete") {
    cls = row.reviewer_outcome === "success" ? "withheld-success" : "withheld-failure";
    reason = str(row.reason) ?? null;
    // W1-T13849's hold re-asks once per head and input: pending until its unit and digest are seen twice.
    hold = cls === "withheld-success" && reason === DOWNGRADE_UNCLASSIFIED
      ? str(row.review_input_digest) ?? str(row.review_decision_digest) : undefined;
    if (hold !== undefined) cls = "withheld-pending";
  } else if (step === SETUP_REFUSAL_EVENT) {
    cls = "setup-refused";
    reason = str(row.reason) ?? null;
  } else {
    return undefined;
  }
  const head = str(row.head_sha);
  const prUrl = str(row.pr_url);
  if (head === undefined || prUrl === undefined) return undefined;
  const provenance = row.reviewer_code_provenance as { codeSha?: unknown } | undefined;
  const sha = str(row.reviewer_code_sha) ?? str(provenance?.codeSha);
  return { kind: "outcome", ...(sha && SHA.test(sha) ? { sha } : {}), unit: `${prUrl}#${head}`, cls, reason, host,
    pr: prNumberOf(row), at: str(row.ts) ?? "", healed: !shadow && str(row.incident_id) !== undefined,
    ...(hold === undefined ? {} : { hold }), ...verdict };
}

const failChars = (f: EvaluatorModelFail): number => f.unit.length + f.at.length + f.clauses.reduce((sum, clause) => sum + clause.length, 0);
const modelValue = <T>(entries: Record<string, T> | undefined, model: string): T | undefined =>
  entries !== undefined && Object.hasOwn(entries, model) ? entries[model] : undefined;

function countModelUnits(units: Record<string, "pass" | "fail">): { pass: number; fail: number } {
  const counts = { pass: 0, fail: 0 };
  for (const verdict of Object.values(units)) counts[verdict] += 1;
  return counts;
}

/** Count a posted verdict for its evaluator model under `rec`, and remember a FAIL's clauses. */
function recordVerdict(state: ReviewerHealthState, rec: ReviewerShaRecord, outcome: Extract<Classified, { kind: "outcome" }>): void {
  if (outcome.cls !== "posted" || outcome.evaluator === undefined || (outcome.state !== "success" && outcome.state !== "failure")) return;
  const { model, provider } = outcome.evaluator;
  const owner = state.pooledModelShas?.[rec.sha] ?? rec;
  let entry = modelValue(owner.models, model);
  if (entry === undefined) {
    entry = { provider, units: {} };
    owner.models = { ...owner.models, [model]: entry };
  }
  const verdict = outcome.state === "failure" ? "fail" : "pass";
  const key = outcome.decision === undefined ? outcome.unit : `${outcome.unit}@${outcome.decision}`;
  const prior = entry.units[key];
  if (prior === verdict) return;
  const counts = entry.counts ??= countModelUnits(entry.units);
  if (prior !== undefined) counts[prior] -= 1;
  counts[verdict] += 1;
  entry.provider = provider;
  entry.units[key] = verdict;
  const fails = (modelValue(state.modelFails, model) ?? []).filter((f) => f.sha !== rec.sha || (f.key ?? f.unit) !== key);
  if (verdict === "fail") {
    fails.push({ unit: outcome.unit, key, sha: rec.sha, at: outcome.at, clauses: outcome.clauses ?? [],
      ...(outcome.published ? { published: true as const } : {}), ...(outcome.inputDigest === undefined ? {} : { inputDigest: outcome.inputDigest }) });
    fails.sort((a, b) => a.at.localeCompare(b.at));
  }
  // Never more than an issue body could quote: the oldest FAIL goes first.
  let chars = fails.reduce((sum, fail) => sum + failChars(fail), 0);
  while (fails.length > 1 && chars > GITHUB_ISSUE_BODY_LIMIT) chars -= failChars(fails.shift()!);
  state.modelFails = { ...state.modelFails, [model]: fails };
}

type ReviewerHealthLog = (step: string, extra?: Record<string, unknown>) => void;

function reportModelHealthFailure(error: unknown, log?: ReviewerHealthLog): void {
  const step = "reviewer.model_divergence_failed";
  const failure = { error: String((error as Error)?.message ?? error) };
  try {
    if (log !== undefined) { log(step, failure); return; }
  } catch (logError) {
    console.error(JSON.stringify({ step, ...failure, log_error: String((logError as Error)?.message ?? logError) }));
    return;
  }
  console.error(JSON.stringify({ step, ...failure }));
}

const isFailure = (cls: ReviewerOutcomeClass | undefined): boolean => cls === "withheld-success" || cls === "setup-refused";
const isCountedOutcome = (cls: ReviewerOutcomeClass): boolean => cls === "posted" || isFailure(cls);

/**
 * W1-T14321 — is this failure of `unit` for `reason` at `sha` new evidence about `sha`? One PR head refused at every
 * main commit is one failure, not one per reviewer sha: a (unit, reason) first recorded at an earlier sha, with no post
 * of the unit since, is a `repeat` and joins neither k nor n here. `new` counts as on origin/main (the first record, a
 * failure at the recording sha itself, or one after the unit posted, which becomes the new record). `stale` is a row
 * older than the record at another sha: a re-read, which leaves any class the unit already has here as it was.
 * A healed tree's failures are carried among healed shas only: blameCleared compares the healed pool with the regressed
 * one, so each counts a head once on its own side.
 */
function carryOf(state: ReviewerHealthState, sha: string, unit: string, reason: string, at: string, healed: boolean): "new" | "repeat" | "stale" {
  const byReason = (state.carriedFailures ??= {})[carryKey(unit, healed)] ??= {};
  const first = byReason[reason];
  if (first === undefined) {
    byReason[reason] = { sha, at };
    return "new";
  }
  if (first.sha === sha) return "new";
  if (at < first.at) return "stale";
  if (first.postedAt !== undefined && at > first.postedAt) {
    byReason[reason] = { sha, at };
    return "new";
  }
  return "repeat";
}

const carryKey = (unit: string, healed: boolean): string => (healed ? `healed\u0000${unit}` : unit);

/** W1-T14321 — `unit` posted at `at`, healed or not: a failure recorded before it is no longer carried at a later sha. */
function notePosted(state: ReviewerHealthState, unit: string, at: string): void {
  for (const key of [carryKey(unit, false), carryKey(unit, true)]) {
    for (const first of Object.values(state.carriedFailures?.[key] ?? {})) {
      if (at >= first.at && (first.postedAt === undefined || at > first.postedAt)) first.postedAt = at;
    }
  }
}

/**
 * W1-T17692 — the incident's failures compared HEAD FOR HEAD: each PR head that main's reviewer refused for a reason in
 * the incident's signature, against what the healed tree did with the same head. `helped`: the healed tree posted one of
 * them without ever refusing it for that reason, so the revert changed an outcome. `repeated`: it refused every head both
 * judged, for the same reason, so the cause is not the blamed merge. `no-pairs`: no head was judged by both. The pools
 * {@link blameCleared} compares cannot show this: the healed pool also holds heads main's reviewer never refused.
 */
export interface ReviewerPairedRefusals { answer: "repeated" | "helped" | "no-pairs"; pairs: number; reasons: string[] }

export function pairedRefusals(state: ReviewerHealthState, incident: ReviewerIncident): ReviewerPairedRefusals {
  const from = incident.openingRunFrom ?? incident.regressedSeq;
  const healedPosts = new Set(Object.values(state.shas).filter((rec) => rec.healed)
    .flatMap((rec) => Object.entries(rec.units).filter(([, cls]) => cls === "posted").map(([unit]) => unit)));
  const reasons = new Set<string>();
  let pairs = 0;
  for (const [unit, byReason] of Object.entries(state.carriedFailures ?? {})) {
    if (unit.startsWith(carryKey("", true))) continue;
    for (const [reason, first] of Object.entries(byReason)) {
      if (!incident.signature.includes(reason) || (state.shas[first.sha]?.seq ?? -Infinity) < from) continue;
      if (state.carriedFailures?.[carryKey(unit, true)]?.[reason] !== undefined) {
        pairs += 1;
        reasons.add(reason);
      } else if (healedPosts.has(unit)) return { answer: "helped", pairs, reasons: [] };
    }
  }
  return { answer: pairs > 0 ? "repeated" : "no-pairs", pairs, reasons: [...reasons].sort() };
}

/** Counts the refusals `reasons` names against no reviewer code: an incident they made opens on none of them again. */
function markRepeated(state: ReviewerHealthState, reasons: readonly string[]): void {
  for (const rec of Object.values(state.shas)) {
    if (rec.healed) continue;
    for (const [unit, cls] of Object.entries(rec.units)) {
      if (isFailure(cls) && reasons.some((reason) => state.carriedFailures?.[unit]?.[reason]?.sha === rec.sha)) rec.units[unit] = "repeated";
    }
  }
}

/** The healed tree posted `unit`. A reason main's reviewer refused it for, and the healed tree never did, is the code's. */
function withdrawRepeatedReasons(state: ReviewerHealthState, unit: string): void {
  for (const closed of state.closed) {
    if (closed.repeatedReasons === undefined) continue;
    closed.repeatedReasons = closed.repeatedReasons.filter((reason) => state.carriedFailures?.[unit]?.[reason] === undefined
      || state.carriedFailures[carryKey(unit, true)]?.[reason] !== undefined);
    if (closed.repeatedReasons.length === 0) delete closed.repeatedReasons;
  }
}

function recordOutcome(state: ReviewerHealthState, sha: string, outcome: Extract<Classified, { kind: "outcome" }>, log?: ReviewerHealthLog): void {
  let rec = state.shas[sha];
  if (rec === undefined) {
    state.seq += 1;
    rec = { sha, seq: state.seq, firstSeen: outcome.at, healed: outcome.healed, units: {}, reasons: {} };
    state.shas[sha] = rec;
  } else if (!outcome.healed) {
    rec.healed = false;
  }
  try {
    recordVerdict(state, rec, outcome);
  } catch (error) {
    // SHA ingestion still owns this PR head even if its model record is unreadable.
    reportModelHealthFailure(error, log);
  }
  let cls = outcome.cls;
  if (outcome.hold !== undefined) {
    // The first hold per unit and digest is pending; another (not this row replayed) fails as any hold does.
    const key = `${outcome.unit}\u0000${outcome.hold}`;
    const first = state.holds[key];
    if (first === undefined) state.holds[key] = { sha, at: outcome.at };
    else if (first.sha !== sha || first.at !== outcome.at) cls = "withheld-success";
  }
  const prior = rec.units[outcome.unit];
  if (isFailure(cls) && !outcome.healed && state.closed.some((c) => c.repeatedReasons?.includes(outcome.reason ?? cls))) {
    // Still recorded per head, so a healed post on this head can show that the reason is the code's after all.
    if (prior !== "posted") carryOf(state, sha, outcome.unit, outcome.reason ?? cls, outcome.at, false);
    cls = "repeated";
  }
  if (isFailure(cls)) {
    if (outcome.at > (rec.lastRefusalAt ?? "")) rec.lastRefusalAt = outcome.at;
    const first = rec.unitFirstCounted?.[outcome.unit];
    if ((prior === "posted" || (first !== undefined && first.at !== outcome.at))
      && outcome.at > (rec.lastUnratedRefusalAt ?? "")) rec.lastUnratedRefusalAt = outcome.at;
  }
  // Freeze the trial before the health counters can carry a refusal or let a retry overwrite it.
  if (isCountedOutcome(cls) && (prior === undefined || (!isCountedOutcome(prior) && prior !== "carried"))) {
    (rec.unitFirstCounted ??= {})[outcome.unit] ??= { at: outcome.at, failed: isFailure(cls) };
  }
  if (cls === "posted") {
    if (outcome.healed) withdrawRepeatedReasons(state, outcome.unit);
    notePosted(state, outcome.unit, outcome.at);
    // Keep the newest post: a retest that follows a later refusal elsewhere must not be judged by an earlier post.
    if (prior === "posted" && outcome.at > (rec.unitOutcomeAt?.[outcome.unit] ?? "")) {
      (rec.unitOutcomeAt ??= {})[outcome.unit] = outcome.at;
    }
  } else if (isFailure(cls) && prior !== "posted") {
    // A failure that posted wins over at this sha is no record to carry: the next sha's failure counts.
    const carry = carryOf(state, sha, outcome.unit, outcome.reason ?? cls, outcome.at, outcome.healed);
    if (carry === "repeat") {
      cls = "carried";
      if (outcome.at > (rec.lastUnratedRefusalAt ?? "")) rec.lastUnratedRefusalAt = outcome.at;
    }
    else if (carry === "stale" && prior !== undefined) return;
  }
  // A unit that ever posted at this sha is posted; otherwise its newest class stands. A pending hold, a carried
  // failure or a repeated one never displaces a class the unit already has.
  if (prior === "posted" || ((cls === "withheld-pending" || cls === "carried" || cls === "repeated") && prior !== undefined)) return;
  rec.units[outcome.unit] = cls;
  if (isCountedOutcome(cls) && (prior === undefined || !isCountedOutcome(prior) || isFailure(prior) !== isFailure(cls))) {
    (rec.unitOutcomeAt ??= {})[outcome.unit] = outcome.at;
  }
  if (isFailure(cls)) {
    const failures = rec.unitFailureAt ??= {};
    if (outcome.at > (failures[outcome.unit] ?? "")) failures[outcome.unit] = outcome.at;
  }
  if (isFailure(cls) && (prior === undefined || prior === "withheld-pending" || prior === "carried" || prior === "repeated")) {
    const reason = outcome.reason ?? cls;
    rec.reasons[reason] = (rec.reasons[reason] ?? 0) + 1;
    rec.firstFailHost ??= outcome.host;
  }
}

function pool(state: ReviewerHealthState, log?: ReviewerHealthLog): void {
  const live = Object.values(state.shas).sort((a, b) => a.seq - b.seq);
  // Keep the whole opening sample for affected-head revalidation, including SHAs before the trigger.
  const incident = state.incident;
  const keepFrom = incident === null ? Infinity : incident.openingRunFrom
    ?? openingRunFrom(state, incident.regressedSeq, incident.evidence.run) ?? incident.regressedSeq;
  for (const rec of live.slice(0, Math.max(0, live.length - MAX_TRACKED_REVIEWER_SHAS))) {
    if (rec.seq >= keepFrom) continue;
    if (!rec.healed && rec.regressedAt === undefined) {
      const { k, n } = shaCounts(rec);
      state.pooled.k += k;
      state.pooled.n += n;
    }
    if (shaCounts(rec).n > 0) state.pooled.shas += 1;
    try {
      const archived = state.pooledModelShas?.[rec.sha];
      if (archived !== undefined) {
        archived.healed &&= rec.healed;
        archived.regressed ||= rec.regressedAt !== undefined;
      } else if (rec.models !== undefined) {
        (state.pooledModelShas ??= {})[rec.sha] = { models: rec.models, healed: rec.healed, regressed: rec.regressedAt !== undefined };
      }
    } catch (error) {
      // A failed model archive write does not keep this SHA in the tracked SHA window.
      reportModelHealthFailure(error, log);
    }
    delete state.shas[rec.sha];
    for (const [key, first] of Object.entries(state.holds)) if (first.sha === rec.sha) delete state.holds[key];
    for (const [unit, byReason] of Object.entries(state.carriedFailures ?? {})) {
      for (const [reason, first] of Object.entries(byReason)) if (first.sha === rec.sha) delete byReason[reason];
      if (Object.keys(byReason).length === 0) delete state.carriedFailures![unit];
    }
  }
}

/** Fold rows into the state. Pure apart from the state object; replaying a row changes nothing. */
export function ingestReviewerHealthRows(state: ReviewerHealthState, rows: Iterable<Record<string, unknown>>, log?: ReviewerHealthLog): string[] {
  const touched = new Set<string>();
  for (const row of rows) {
    const c = classifyReviewerHealthRow(row);
    if (c === undefined) continue;
    state.coverage.rows += 1;
    if (c.kind === "boot") {
      // A legacy row the tree never claimed was judged in-process, by the head booted before this one.
      const prior = state.bootHeads[c.host];
      for (const key of Object.keys(state.pending).filter((k) => k.startsWith(`${c.host}\u0000`))) {
        for (const p of state.pending[key]!) {
          if (prior === undefined) { state.coverage.unattributed += 1; continue; }
          recordOutcome(state, prior, { ...p, kind: "outcome", host: c.host, pr: null, healed: false }, log);
          touched.add(prior);
        }
        delete state.pending[key];
      }
      state.bootHeads[c.host] = c.sha;
      continue;
    }
    if (c.kind === "fresh-tree") {
      const key = `${c.host}\u0000${c.pr}`;
      for (const p of state.pending[key] ?? []) {
        recordOutcome(state, c.sha, { ...p, kind: "outcome", host: c.host, pr: c.pr, healed: false }, log);
        touched.add(c.sha);
      }
      delete state.pending[key];
      continue;
    }
    if (c.sha !== undefined) {
      recordOutcome(state, c.sha, c, log);
      touched.add(c.sha);
      continue;
    }
    // A row written before reviewer_code_sha existed: its fresh-tree row (logged by the parent after the
    // child exits) or the host's next boot says which code judged it.
    const key = `${c.host}\u0000${c.pr ?? ""}`;
    (state.pending[key] ??= []).push({ unit: c.unit, cls: c.cls, reason: c.reason, at: c.at,
      ...(c.hold === undefined ? {} : { hold: c.hold }),
      ...(c.evaluator === undefined ? {} : { evaluator: c.evaluator }), ...(c.state === undefined ? {} : { state: c.state }),
      ...(c.decision === undefined ? {} : { decision: c.decision }),
      ...(c.clauses === undefined ? {} : { clauses: c.clauses }), ...(c.published ? { published: c.published } : {}),
      ...(c.inputDigest === undefined ? {} : { inputDigest: c.inputDigest }) });
  }
  pool(state, log);
  return [...touched];
}

export interface ReviewerShaJudgment {
  sha: string;
  state: "regressed" | "healthy" | "insufficient";
  reason: string | null;
  k: number;
  n: number;
  baseline: { k: number; n: number };
  interval: { lower: number; upper: number } | null;
  baselineInterval: { lower: number; upper: number } | null;
  /** The normal quantile of the family tail the exact bounds were read at: reported, it decides nothing. */
  z: number | null;
  /** W1-T13392: present when the sha read regressed on its run of unproven shas rather than its own sample: k and n
   *  pool `shas` shas, and `since` is the newest earlier sha whose own sample read healthy (null: none tracked).
   *  `pooled` names the earlier shas that supplied counted outcomes when it was judged (absent in older files): a later
   *  retry or post cannot change which shas fed the run. */
  run?: { shas: number; since: string | null; pooled?: string[] };
}

/** k = units not posted though the reviewer ran or was refused by setup; n adds the posted units.
 *  Withheld after a reviewer FAILURE is provider health, not reviewer code: in neither. A first
 *  downgrade-unclassified hold has no outcome yet, its re-ask will: in neither. A carried failure was counted at the
 *  sha that first recorded it (W1-T14321): in neither. */
export function shaCounts(rec: ReviewerShaRecord): { k: number; n: number } {
  let k = 0, n = 0;
  for (const cls of Object.values(rec.units)) {
    if (!isCountedOutcome(cls)) continue;
    n += 1;
    if (isFailure(cls)) k += 1;
  }
  return { k, n };
}

/** The one-sided tail each bound is read at: the family alpha split (Bonferroni) over every sha with outcomes. */
function familyTail(state: ReviewerHealthState): number {
  const family = Object.values(state.shas).filter((rec) => shaCounts(rec).n > 0).length + state.pooled.shas;
  return REVIEWER_HEALTH_FAMILY_ALPHA / (2 * Math.max(1, family));
}

/** P(X <= k) for X ~ Binomial(n, p). Each term is carried in log space, so a large n cannot underflow the sum. */
function binomialAtMost(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n || p <= 0) return 1;
  if (p >= 1) return 0;
  const ratio = Math.log(p) - Math.log1p(-p);
  let term = n * Math.log1p(-p);
  let sum = Math.exp(term);
  for (let i = 1; i <= k; i += 1) {
    term += Math.log((n - i + 1) / i) + ratio;
    sum += Math.exp(term);
  }
  return Math.min(1, sum);
}

/** P(X >= k), summed over the shorter side: past the middle, the upper tail by symmetry. */
const binomialAtLeast = (k: number, n: number, p: number): number =>
  (k - 1 <= n - k ? 1 - binomialAtMost(k - 1, n, p) : binomialAtMost(n - k, n, 1 - p));

/** The p in (0, 1) at which a monotone `f` crosses `target`; `rising` says which way `f` runs. */
function solveProbability(f: (p: number) => number, target: number, rising: boolean): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2;
    if ((f(mid) < target) === rising) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * W1-T13392 — the exact (Clopper-Pearson) interval of `k` in `n`, each side at the one-sided `tail`: the lower bound
 * is the p at which P(X >= k) = tail, the upper the p at which P(X <= k) = tail. Unlike Wilson's, its lower bound
 * for one failure is about tail / n whatever n is, so a lone failure cannot read far above a clean baseline.
 */
export function clopperPearsonInterval(k: number, n: number, tail: number): { lower: number; upper: number } {
  const lower = k <= 0 ? 0 : k >= n ? Math.exp(Math.log(tail) / n) : solveProbability((p) => binomialAtLeast(k, n, p), tail, true);
  const upper = k >= n ? 1 : k <= 0 ? -Math.expm1(Math.log(tail) / n) : solveProbability((p) => binomialAtMost(k, n, p), tail, false);
  return { lower, upper };
}

/** The pooled outcomes of the non-healed shas before `rec` that were never judged regressed, and
 *  never inside the open incident. */
function baselineFor(state: ReviewerHealthState, rec: ReviewerShaRecord): { k: number; n: number } {
  let { k, n } = state.pooled;
  const incidentFrom = state.incident?.regressedSeq ?? Number.POSITIVE_INFINITY;
  for (const other of Object.values(state.shas)) {
    if (other.seq >= rec.seq || other.healed || other.regressedAt !== undefined || other.seq >= incidentFrom) continue;
    const c = shaCounts(other);
    k += c.k;
    n += c.n;
  }
  return { k, n };
}

/** Judge outcomes {k, n} against a baseline, both by the exact bound at the family tail. Regressed: the
 *  interval lies wholly above the baseline's. Healthy: not regressed, AND the sample could have shown a
 *  regression — had every unit failed, that interval would lie above the baseline's. Anything else is
 *  insufficient. */
function judgeCounts(state: ReviewerHealthState, sha: string, k: number, n: number, baseline: { k: number; n: number }, regressedAt?: string): ReviewerShaJudgment {
  return judgeAtTail(familyTail(state), sha, k, n, baseline, regressedAt);
}

function judgeAtTail(tail: number, sha: string, k: number, n: number, baseline: { k: number; n: number }, regressedAt?: string): ReviewerShaJudgment {
  const counted = { sha, k, n, baseline, interval: null, baselineInterval: null, z: null };
  if (n === 0) return { ...counted, state: regressedAt ? "regressed" : "insufficient", reason: "no-outcomes" };
  if (baseline.n === 0) return { ...counted, state: regressedAt ? "regressed" : "insufficient", reason: "no-baseline" };
  const interval = clopperPearsonInterval(k, n, tail);
  const baselineInterval = clopperPearsonInterval(baseline.k, baseline.n, tail);
  const judged = { ...counted, interval, baselineInterval, z: upperNormalQuantile(tail) };
  if (regressedAt !== undefined || interval.lower > baselineInterval.upper) return { ...judged, state: "regressed", reason: null };
  if (clopperPearsonInterval(n, n, tail).lower <= baselineInterval.upper) return { ...judged, state: "insufficient", reason: "thin-sample" };
  return { ...judged, state: "healthy", reason: null };
}

/** Judge one sha against the pooled history before it. */
export function judgeReviewerSha(state: ReviewerHealthState, sha: string): ReviewerShaJudgment {
  const rec = state.shas[sha];
  if (rec === undefined) {
    return { sha, k: 0, n: 0, baseline: { k: 0, n: 0 }, interval: null, baselineInterval: null, z: null, state: "insufficient", reason: "no-outcomes" };
  }
  const { k, n } = shaCounts(rec);
  return judgeCounts(state, sha, k, n, baselineFor(state, rec), rec.regressedAt);
}

/**
 * W1-T13392 — the judgment that opens or extends an incident: `sha`'s own sample, and when that does not read
 * regressed, its RUN OF UNPROVEN SHAS — it is pooled with every non-healed, non-regressed sha after the newest earlier
 * one whose own sample reads healthy, judged against the history before that run. Many thin shas of a total outage
 * add up; a sha whose own sample already reads regressed is never diluted by the thin clean shas before it.
 */
function judgeForOpening(state: ReviewerHealthState, sha: string): ReviewerShaJudgment {
  return judgeRun(state, sha, false);
}

/**
 * W1-T13393 — the judgment that keeps an unhealed incident open: `sha`'s run as {@link judgeForOpening} reads it, except
 * that the incident's regressed shas stay IN the run (pooled, never a stop), so a storm that moves main on every
 * failure is not judged on one fresh sha's single outcome.
 */
function judgeForClosing(state: ReviewerHealthState, sha: string): ReviewerShaJudgment {
  return judgeRun(state, sha, true);
}

function judgeRun(state: ReviewerHealthState, sha: string, keepRegressed: boolean): ReviewerShaJudgment {
  const own = judgeReviewerSha(state, sha);
  const rec = state.shas[sha];
  if (rec === undefined || rec.healed || own.state === "regressed") return own;
  const tail = familyTail(state);
  const incidentFrom = state.incident?.regressedSeq ?? Number.POSITIVE_INFINITY;
  const earlier = Object.values(state.shas).filter((other) => other.seq < rec.seq && !other.healed).sort((a, b) => a.seq - b.seq);
  // baselineFor(other) for each earlier sha, in one forward pass.
  const before: Array<{ k: number; n: number }> = [];
  const pooled = { k: state.pooled.k, n: state.pooled.n };
  for (const other of earlier) {
    before.push({ ...pooled });
    if (other.regressedAt !== undefined || other.seq >= incidentFrom) continue;
    const c = shaCounts(other);
    pooled.k += c.k;
    pooled.n += c.n;
  }
  let { k, n } = shaCounts(rec);
  let shas = 1;
  let baseline = own.baseline;
  let since: string | null = null;
  const contributors: string[] = [];
  for (let i = earlier.length - 1; i >= 0; i -= 1) {
    const other = earlier[i]!;
    if (other.regressedAt !== undefined && !keepRegressed) continue;
    const c = shaCounts(other);
    if (other.regressedAt === undefined && judgeAtTail(tail, other.sha, c.k, c.n, before[i]!).state === "healthy") {
      since = other.sha;
      break;
    }
    k += c.k;
    n += c.n;
    if (c.n > 0) {
      shas += 1;
      contributors.push(other.sha);
    }
    baseline = before[i]!;
  }
  if (shas === 1) return own;
  const run = judgeAtTail(tail, sha, k, n, baseline);
  return run.state === "regressed" || keepRegressed ? { ...run, run: { shas, since, pooled: contributors.reverse() } } : own;
}

/** The incident's regressed shas, newest last. */
function incidentRegressed(state: ReviewerHealthState, incident: ReviewerIncident): ReviewerShaRecord[] {
  return Object.values(state.shas).filter((rec) => rec.regressedAt !== undefined && !rec.healed && rec.seq >= incident.regressedSeq)
    .sort((a, b) => a.seq - b.seq);
}

/** Every SHA this incident regressed, in record order. A SHA recorded before the opening can still regress after it
 *  opened: a review that spans a main advance records its refusal late, and its run extends this incident. A SHA that
 *  regressed before this incident opened belongs to an earlier one. */
function regressedDuring(state: ReviewerHealthState, incident: ReviewerIncident): ReviewerShaRecord[] {
  return Object.values(state.shas).filter((rec) => rec.regressedAt !== undefined && !rec.healed
    && (rec.seq >= incident.regressedSeq || rec.regressedAt >= incident.openedAt)).sort((a, b) => a.seq - b.seq);
}

/** Find the first SHA that contributed to the opening sample. Older checkpoints may have already pooled it away. */
function openingRunFrom(state: ReviewerHealthState, trigger: number, run: ReviewerShaJudgment["run"]): number | undefined {
  if (run === undefined) return trigger;
  const since = run.since === null ? -Infinity : (state.shas[run.since]?.seq ?? -Infinity);
  const contributing = Object.values(state.shas).filter((rec) => !rec.healed && rec.seq > since && rec.seq <= trigger
    && (rec.seq === trigger || (rec.regressedAt === undefined && shaCounts(rec).n > 0)))
    .sort((a, b) => b.seq - a.seq);
  return contributing[run.shas - 1]?.seq;
}

/** The carry records of unhealed units, by the sha their failure was first counted at. A carry record outlives the
 *  unit's class: a same-sha retry that posted overwrites the class, and a checkpoint from before failure times were
 *  kept has no other record that the unit ever failed there. */
type CarriedFailures = ReadonlyMap<string, ReadonlyMap<string, { at: string; postedAt?: string }>>;
function carriedFailuresBySha(state: ReviewerHealthState): CarriedFailures {
  const bySha = new Map<string, Map<string, { at: string; postedAt?: string }>>();
  for (const [unit, byReason] of Object.entries(state.carriedFailures ?? {})) {
    if (unit.startsWith(carryKey("", true))) continue;
    for (const first of Object.values(byReason)) {
      const units = bySha.get(first.sha) ?? new Map<string, { at: string; postedAt?: string }>();
      const seen = units.get(unit);
      if (seen === undefined || first.at > seen.at) units.set(unit, first);
      bySha.set(first.sha, units);
    }
  }
  return bySha;
}

function failureTimes(rec: ReviewerShaRecord, carried: CarriedFailures): Record<string, string> {
  const failures = { ...rec.unitFailureAt };
  for (const [unit, cls] of Object.entries(rec.units)) {
    if (isFailure(cls)) failures[unit] ??= rec.unitOutcomeAt?.[unit] ?? "";
  }
  for (const [unit, first] of carried.get(rec.sha) ?? []) {
    if (first.at > (failures[unit] ?? "")) failures[unit] = first.at;
  }
  return failures;
}

/** Which close test showed the current reviewer back below the regressed level: the fixed interval, or the always-valid
 *  sequential test, with that test's evidence. */
export type ReviewerCloseTest =
  | { kind: "interval" }
  | { kind: "sequential"; logEvidence: number; logThreshold: number; levelLower: number };

/**
 * Has the CURRENT reviewer returned to baseline? Its evidence is every non-healed sha since the
 * incident's newest regressed one (none of them regressed, or that one would be newest), pooled:
 * one sha rarely gathers enough outcomes alone before main moves on. It must read healthy against
 * the pre-incident baseline AND lie below the newest regressed sha's level, by either test: its interval wholly below
 * that level's, or the always-valid sequential test ({@link sequentialCloseEvidence}).
 */
export function returnedToBaseline(state: ReviewerHealthState, incident: ReviewerIncident, sha: string,
  orderedShas?: readonly string[]): { returned: boolean; judgment: ReviewerShaJudgment; test?: ReviewerCloseTest } {
  const regressed = incidentRegressed(state, incident);
  const current = state.shas[sha];
  const since = regressed.at(-1)?.seq ?? incident.regressedSeq;
  if (current === undefined || current.healed || current.regressedAt !== undefined || (current.seq <= since && orderedShas === undefined)) {
    return { returned: false, judgment: judgeReviewerSha(state, sha) };
  }
  let k = 0, n = 0;
  for (const rec of Object.values(state.shas)) {
    if (rec.seq <= since || rec.healed || rec.regressedAt !== undefined) continue;
    const c = shaCounts(rec);
    k += c.k;
    n += c.n;
  }
  const baseline = baselineFor(state, current);
  const judgment = judgeCounts(state, sha, k, n, baseline);
  // Against the NEWEST regressed sha, the reviewer's most recent failure level: a total outage closes
  // on a few clean reviews after its fix; a partial one (one PR refused in a handful) needs more.
  // W1-T13393: a sha that read regressed on its RUN is measured at that run's level, never its own thin sample (2 of 2
  // would set a bar a thin outage's fix never clears). The level keeps its Wilson interval at the family tail's z: the
  // exact one moves the W1-T11448 reopened incident's close from 22 clean reviews to 31, past the 30 it must close on.
  const intervalLevel = regressedLevel(incident, regressed.at(-1));
  const intervalReady = current.seq > since && judgment.state === "healthy" && judgment.z !== null && judgment.interval !== null;
  if (intervalReady && intervalLevel.n > 0 && judgment.interval!.upper < wilsonInterval(intervalLevel.k, intervalLevel.n, judgment.z!).lower) {
    return { returned: true, judgment, test: { kind: "interval" } };
  }
  if (!intervalReady && orderedShas === undefined) return { returned: false, judgment };

  // Discovery order is retained for the interval. Sequential recovery uses the path of reviewer code that
  // the caller proved from Git, including intermediate commits whose first review finished late.
  const from = incident.openingRunFrom ?? openingRunFrom(state, incident.regressedSeq, incident.evidence.run);
  if (from === undefined) return { returned: false, judgment };
  const ordered = orderedShas?.map((key) => state.shas[key]).filter((rec): rec is ReviewerShaRecord => rec !== undefined)
    ?? Object.values(state.shas).filter((rec) => rec.seq >= from).sort((a, b) => a.seq - b.seq);
  const incidentRegressions = ordered.filter((rec) => !rec.healed && rec.regressedAt !== undefined);
  const newestRegressed = incidentRegressions.at(-1);
  if (newestRegressed === undefined) return { returned: false, judgment };
  const newestIndex = ordered.indexOf(newestRegressed);
  const level = regressedLevel(incident, newestRegressed);
  const affected = new Map<string, number>();
  const carried = carriedFailuresBySha(state);
  let wk = 0, wn = 0;
  for (const rec of ordered.slice(0, newestIndex + 1)) {
    if (rec.healed) continue;
    if (rec.historyIncomplete) return { returned: false, judgment };
    const c = shaCounts(rec);
    wk += c.k;
    wn += c.n;
    for (const [unit, time] of Object.entries(failureTimes(rec, carried))) {
      const at = Date.parse(time);
      affected.set(unit, Math.max(affected.get(unit) ?? -Infinity, Number.isFinite(at) ? at : -Infinity));
    }
  }
  const newer = new Set(ordered.slice(newestIndex + 1).map((rec) => rec.sha));
  if (!newer.has(sha)) return { returned: false, judgment };
  const postFix = revalidatedPostFix(state, newer, affected, carried);
  const minimum = Math.max(level.n, affected.size);
  if (postFix === null || postFix.stretch < minimum) return { returned: false, judgment };
  const sequentialJudgment = judgeCounts(state, sha, postFix.k, postFix.n, baseline);
  if (sequentialJudgment.state !== "healthy") return { returned: false, judgment };

  // Reserve the clean observations in a multi-burst incident. Count posts on both burst SHAs and between them:
  // another lull always adds a required observation, even when two evidence bounds cross on the same integer look.
  const newest = sequentialLevelLower(level);
  const lower = Math.min(newest, sequentialLevelLower({ k: wk, n: wn }));
  if (lower <= 0) return { returned: false, judgment };
  const reserve = incidentRegressions.length > 1 ? wn - wk : 0;
  const requiredStretch = minimum + reserve;
  const sequential = evidenceAtLowerBound(postFix.k, postFix.n - reserve, lower);
  return sequential.closes && postFix.stretch >= requiredStretch
    ? { returned: true, judgment: sequentialJudgment, test: { kind: "sequential", logEvidence: sequential.logEvidence, logThreshold: sequential.logThreshold, levelLower: lower } }
    : { returned: false, judgment };
}

/** Whether `rec` had a counted outcome (a post or a counted failure) by `at`, when a run that pooled it was judged. Only
 *  the unit's frozen first trial dates it: a later retry on the same SHA moves its completion and failure times. An
 *  outcome with no first trial (an older checkpoint), or a run without a judgment time, is taken as counted. */
function countedBy(rec: ReviewerShaRecord, at: string | undefined): boolean {
  return Object.entries(rec.units).some(([unit, cls]) => {
    if (!isCountedOutcome(cls)) return false;
    const completed = rec.unitFirstCounted?.[unit]?.at;
    return at === undefined || completed === undefined || completed <= at;
  });
}

/**
 * The reviewer SHAs on the code path from the incident's opening to `current`, in code order, for
 * {@link returnedToBaseline}'s sequential close; undefined when Git cannot prove that order. First results finish out of
 * code order (a parent's refusals can arrive after its descendant's, and a commit between bursts can post before the
 * opening SHA's first result), so neither end of the window is read from the record order. The path starts at the
 * common ancestor of the opening run, every SHA the incident regressed (one recorded before the opening included) and
 * every SHA pooled into a regressed SHA's run, and every recorded SHA on its first-parent ancestry path belongs to it,
 * whenever its first result was recorded.
 */
export async function sequentialCodeOrder(state: ReviewerHealthState, incident: ReviewerIncident, current: string, git: GitText,
  cache: Map<string, string> = new Map()): Promise<string[] | undefined> {
  const from = incident.openingRunFrom ?? openingRunFrom(state, incident.regressedSeq, incident.evidence.run);
  if (from === undefined) return undefined;
  // A later regressed SHA's run pools every unproven SHA recorded after the healthy SHA before it (judgeRun), so a SHA
  // whose own sample never read regressed still supplied refusals to the incident. Its code is a root too. A SHA in that
  // range with no counted outcome when the run was judged (a carried refusal counts 0 of 0) supplied nothing, so it is
  // not a root: it would start the window early and pull healthy pre-incident posts into the window's bound.
  // A run judged with its contributors named is read from that list, which no later outcome can change. An older run
  // falls back to the outcomes it could have counted by its judgment time.
  const onset = state.shas[incident.regressedSha];
  const named = (list: string[] | undefined): Set<string> | null | undefined => {
    if (list === undefined) return undefined;
    // A contributor the checkpoint already pooled away cannot be placed in code order.
    return list.every((sha) => state.shas[sha] !== undefined) ? new Set(list) : null;
  };
  const opening = named(incident.evidence.run?.pooled);
  if (opening === null) return undefined;
  const pooled: Array<(rec: ReviewerShaRecord) => boolean> = [(rec) => rec.seq >= from && rec.seq <= incident.regressedSeq
    && (rec.seq === incident.regressedSeq || rec.regressedAt !== undefined
      || (opening === undefined ? countedBy(rec, onset?.regressedAt) : opening.has(rec.sha)))];
  for (const regressed of regressedDuring(state, incident)) {
    const run = regressed.regressedRun;
    if (run === undefined || run.shas <= 1) {
      pooled.push((rec) => rec.seq === regressed.seq);
      continue;
    }
    const contributors = named(run.pooled);
    if (contributors === null) return undefined;
    if (contributors !== undefined) {
      pooled.push((rec) => rec.seq === regressed.seq || contributors.has(rec.sha));
      continue;
    }
    const since = run.since === null ? undefined : state.shas[run.since];
    let after = since?.seq ?? Number.NEGATIVE_INFINITY;
    if (run.since !== null && since === undefined) {
      // The healthy SHA before the run was pruned; count the run's contributors back instead.
      const start = openingRunFrom(state, regressed.seq, run);
      if (start === undefined) return undefined;
      after = start - 1;
    }
    pooled.push((rec) => rec.seq === regressed.seq || (rec.seq > after && rec.seq < regressed.seq
      && rec.regressedAt === undefined && countedBy(rec, regressed.regressedAt)));
  }
  const roots = Object.values(state.shas)
    .filter((rec) => !rec.healed && pooled.some((within) => within(rec)))
    .sort((a, b) => a.seq - b.seq).map((rec) => rec.sha);
  if (roots.length === 0) return undefined;
  const start = (await git(["merge-base", "--octopus", ...roots]).catch(() => {
    // An unreadable ancestry proves no order; a later evaluation can try again.
    return "";
  })).trim();
  if (!SHA.test(start)) return undefined;
  // Read the whole path. Using only the descendants of the last burst could lose an intermediate SHA.
  const range = `${start}..${current}`;
  let ancestry = cache.get(range);
  if (ancestry === undefined) {
    ancestry = await git(["rev-list", "--ancestry-path", "--first-parent", "--reverse", range]).catch(() => {
      // A failed ancestry read confirms no path; a later evaluation can try again.
      return "";
    });
    if (ancestry.length > 0) cache.set(range, ancestry);
  }
  const ordered = [start, ...ancestry.trim().split(/\s+/).filter((value) => SHA.test(value))]
    .filter((sha) => state.shas[sha] !== undefined && !state.shas[sha]!.healed);
  return ordered.at(-1) === current ? ordered : undefined;
}

/** Use the timestamped outcomes recorded since upgrade. Known failures across older SHAs can interrupt the clean
 *  stretch without entering the newer reviewer's rate. Simultaneous posts and refusals cannot establish an order. */
function revalidatedPostFix(state: ReviewerHealthState, newer: ReadonlySet<string>, affected: ReadonlyMap<string, number>,
  carried: CarriedFailures): { k: number; n: number; stretch: number } | null {
  if (affected.size === 0) return null;
  const outcomes: { unit: string; at: number; failed: boolean }[] = [];
  const latestAffected = new Map<string, { at: number; failed: boolean }>();
  let startAfter = -Infinity;
  // A post on post-fix code saved before completion times were kept still retests its head: it is on later code, and
  // its head's newest failure came before it when that failure is undated too, or when its carry record shows the head
  // posting after that failure. It joins no stretch.
  const legacyRetested = new Set<string>();
  for (const rec of Object.values(state.shas)) {
    if (rec.healed) continue;
    const current = newer.has(rec.sha) && rec.regressedAt === undefined;
    const unrated = Date.parse(rec.lastUnratedRefusalAt ?? "");
    if (Number.isFinite(unrated)) startAfter = Math.max(startAfter, unrated);
    if (rec.lastRefusalAt !== undefined) {
      const last = Date.parse(rec.lastRefusalAt);
      const inSample = current && Object.values(rec.unitFirstCounted ?? {}).some((first) => first.failed && first.at === rec.lastRefusalAt);
      if (!inSample && Number.isFinite(last)) startAfter = Math.max(startAfter, last);
    }
    if (current) {
      for (const [unit, first] of Object.entries(rec.unitFirstCounted ?? {})) {
        const at = Date.parse(first.at);
        if (!Number.isFinite(at)) return null;
        outcomes.push({ unit, at, failed: first.failed });
      }
      for (const [unit, cls] of Object.entries(rec.units)) {
        if (!affected.has(unit) || !isCountedOutcome(cls)) continue;
        const time = rec.unitOutcomeAt?.[unit];
        if (time === undefined) {
          if (cls === "posted") legacyRetested.add(unit);
          continue;
        }
        const at = Date.parse(time);
        if (!Number.isFinite(at)) return null;
        const failed = isFailure(cls);
        const latest = latestAffected.get(unit);
        if (latest === undefined || at > latest.at || (at === latest.at && failed)) latestAffected.set(unit, { at, failed });
      }
    }
    for (const [unit, time] of Object.entries(failureTimes(rec, carried))) {
      // A refusal outside the rated sample still breaks a stretch.
      const first = rec.unitFirstCounted?.[unit];
      if (current && first?.failed && first.at === time) continue;
      const at = Date.parse(time);
      if (Number.isFinite(at)) startAfter = Math.max(startAfter, at);
    }
  }
  for (const [unit, refusedAt] of affected) {
    const latest = latestAffected.get(unit);
    if (latest === undefined && legacyRetested.has(unit) && (refusedAt === -Infinity || postedAfter(state, unit) > refusedAt)) continue;
    if (latest === undefined || latest.failed || latest.at <= refusedAt) return null;
  }

  // A head supplies one trial across the newer SHAs. If its post and refusal tie, count the refusal first.
  outcomes.sort((a, b) => a.at - b.at || Number(b.failed) - Number(a.failed));
  const rated = new Set<string>();
  let k = 0, run = 0, stretch = 0;
  for (let i = 0; i < outcomes.length;) {
    const at = outcomes[i]!.at;
    let clean = 0, failed = false;
    do {
      const outcome = outcomes[i++]!;
      failed ||= outcome.failed;
      if (rated.has(outcome.unit)) continue;
      rated.add(outcome.unit);
      if (outcome.failed) k += 1;
      else clean += 1;
    } while (outcomes[i]?.at === at);
    if (at <= startAfter) continue;
    run = failed ? 0 : run + clean;
    stretch = Math.max(stretch, run);
  }
  return { k, n: rated.size, stretch };
}

/** When the unit last posted after a counted failure, by its carry records; -Infinity with none. */
function postedAfter(state: ReviewerHealthState, unit: string): number {
  let latest = -Infinity;
  for (const first of Object.values(state.carriedFailures?.[carryKey(unit, false)] ?? {})) {
    const at = Date.parse(first.postedAt ?? "");
    if (Number.isFinite(at)) latest = Math.max(latest, at);
  }
  return latest;
}

/** The error a sequential close may make: half bounds the regressed level from below, half the post-fix evidence. One
 *  test per incident, so the family split that guards the opening of an incident among thousands of shas is not owed. */
export const REVIEWER_CLOSE_ALPHA = REVIEWER_HEALTH_FAMILY_ALPHA;

/** ln P(X >= k) for X ~ Binomial(n, p). Above the mean the tail is summed upward from k in log space, so a tail far
 *  smaller than one is never read as one minus the rest, where it would be rounding noise; at or below the mean the tail
 *  is not small, and the complement is exact enough. */
function logBinomialAtLeast(k: number, n: number, p: number): number {
  if (k <= 0) return 0;
  if (k > n || p <= 0) return -Infinity;
  if (p >= 1) return 0;
  if (k <= n * p) return Math.log(binomialAtLeast(k, n, p));
  const ratio = Math.log(p) - Math.log1p(-p);
  let term = logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log1p(-p);
  const first = term;
  let sum = 1; // the terms relative to the first, which is the largest past the mean
  for (let i = k + 1; i <= n; i += 1) {
    term += Math.log((n - i + 1) / i) + ratio;
    const rel = Math.exp(term - first);
    sum += rel;
    if (rel < sum * 1e-17) break;
  }
  return first + Math.log(sum);
}

/** ln C(n, k), summed over the shorter side. */
function logChoose(n: number, k: number): number {
  const m = Math.min(k, n - k);
  let sum = 0;
  for (let i = 1; i <= m; i += 1) sum += Math.log((n - m + i) / i);
  return sum;
}

/**
 * Always-valid evidence that the current reviewer fails LESS often than the incident's regressed level. The null is
 * "the fix did not work": the post-fix failure rate p is at least p0, the regressed level's exact lower bound at
 * REVIEWER_CLOSE_ALPHA / 2. Against it, the likelihood ratio of k failures in n for any q < p0 is a supermartingale for
 * every p >= p0 conditional on the previous outcomes. A marginal failure rate with clustered outcomes is insufficient.
 * Mixing q uniformly over (0, p0) keeps it a supermartingale and has the closed form
 *   E = k! (n - k)! / (n + 1)! * P(Binomial(n + 1, p0) >= k + 1) / (p0^(k + 1) (1 - p0)^(n - k)).
 * By Ville's inequality the chance that E ever reaches 2 / REVIEWER_CLOSE_ALPHA while the fix did not work is at most
 * REVIEWER_CLOSE_ALPHA / 2 under that conditional null, at any number of looks (Wald's SPRT, made composite by the
 * mixture; Johari, Pekelis and Walsh, "Always Valid Inference", arXiv 1512.04922). A level with no failure, or no
 * post-fix outcome, is no evidence.
 */
export function sequentialCloseEvidence(k: number, n: number, level: { k: number; n: number }): { closes: boolean; logEvidence: number; logThreshold: number; levelLower: number } {
  return evidenceAtLowerBound(k, n, sequentialLevelLower(level));
}

function sequentialLevelLower(level: { k: number; n: number }): number {
  return level.k <= 0 || level.n <= 0 ? 0 : clopperPearsonInterval(level.k, level.n, REVIEWER_CLOSE_ALPHA / 2).lower;
}

function evidenceAtLowerBound(k: number, n: number, levelLower: number) {
  const logThreshold = Math.log(2 / REVIEWER_CLOSE_ALPHA);
  if (n <= 0 || k < 0 || k > n || levelLower <= 0 || levelLower >= 1) return { closes: false, logEvidence: 0, logThreshold, levelLower };
  const logEvidence = -Math.log(n + 1) - logChoose(n, k) + logBinomialAtLeast(k + 1, n + 1, levelLower)
    - (k + 1) * Math.log(levelLower) - (n - k) * Math.log1p(-levelLower);
  return { closes: logEvidence >= logThreshold, logEvidence, logThreshold, levelLower };
}

/** W1-T13393 — the failure level a close is measured against: the newest regressed sha's run when it read regressed on
 *  one, else its own sample; with none tracked, the incident's opening evidence (its run's, when it opened on one). */
function regressedLevel(incident: ReviewerIncident, newest: ReviewerShaRecord | undefined): { k: number; n: number } {
  if (newest === undefined) return { k: incident.evidence.k, n: incident.evidence.n };
  if (newest.regressedRun !== undefined) return { k: newest.regressedRun.k, n: newest.regressedRun.n };
  if (newest.sha === incident.regressedSha && incident.evidence.run !== undefined) return { k: incident.evidence.k, n: incident.evidence.n };
  return shaCounts(newest);
}

/**
 * W1-T13393 — no heal is in effect for `incident`: no revert PR is open (`revertPr` is its read state, null with none),
 * no operator heal is chosen, and the review route recorded that its healed tree cannot be built (a conflicting or
 * empty revert). Such an incident is not healing anything, so it closes once today's reviewer is not regressed.
 * INVARIANT a-healed-incident-keeps-its-route: an incident whose blamed merge still reverts cleanly never is.
 */
export function noHealInEffect(state: ReviewerHealthState, incident: ReviewerIncident, revertPr: "open" | "closed" | "merged" | "unread" | null): boolean {
  return incident.healedTree !== undefined && state.operatorHeal === null && (revertPr === null || revertPr === "closed" || revertPr === "merged");
}

/**
 * W1-T13393 — has today's reviewer stopped reading regressed? Its run judgment ({@link judgeForClosing}: W1-T13392's run,
 * with the incident's regressed shas kept in it) is anything but regressed. A sha with no outcomes, a healed sha or one
 * itself judged regressed is no evidence of today's reviewer.
 */
export function todaysReviewerNotRegressed(state: ReviewerHealthState, sha: string): { notRegressed: boolean; judgment: ReviewerShaJudgment } {
  const rec = state.shas[sha];
  if (rec === undefined || rec.healed || rec.regressedAt !== undefined || shaCounts(rec).n === 0) return { notRegressed: false, judgment: judgeReviewerSha(state, sha) };
  const judgment = judgeForClosing(state, sha);
  return { notRegressed: judgment.state !== "regressed", judgment };
}

/** W1-T16400 — `no-counted-outcomes` when `sha`, today's reviewer, has no record, a healed one or no counted outcome:
 *  it has shown nothing the baseline route can close `_incident` on. Null otherwise. */
export function closeBlockedReason(state: ReviewerHealthState, _incident: ReviewerIncident, sha: string): ReviewerCloseBlockedReason | null {
  const rec = state.shas[sha];
  return rec === undefined || rec.healed || shaCounts(rec).n === 0 ? "no-counted-outcomes" : null;
}

/** The pooled outcomes of every healed sha recorded since the incident opened, and of its regressed shas. */
export interface ReviewerBlameEvidence {
  healed: { k: number; n: number; shas: number };
  regressed: { k: number; n: number };
  judgment: ReviewerShaJudgment;
  regressedInterval: { lower: number; upper: number } | null;
  /** Set when the heads both reviewers judged cleared the blame, not the pools (W1-T17692). */
  repeated?: ReviewerPairedRefusals;
}

/**
 * W1-T13902 — INVARIANT healing-keeps-its-incident: has the healed tree failed no less often than the
 * code it was healed from? The healed pool is judged against the incident's pre-onset baseline with
 * judgeCounts (the exact bound at the family tail since W1-T13392; the regressed pool keeps its Wilson interval
 * at that tail's z), and is `insufficient` too when even all-posted healed reviews could not
 * have read clearly better than the regressed pool: `insufficient` never clears. When it is sufficient and its
 * interval's upper bound is not below the regressed pool's lower bound, reverting the blamed merge did
 * not help, so the blame was wrong and the incident closes. A healed reviewer clearly better than the
 * regressed shas keeps the incident open: the revert is working.
 */
export function blameCleared(state: ReviewerHealthState, incident: ReviewerIncident): { cleared: boolean; evidence: ReviewerBlameEvidence } {
  const healed = { k: 0, n: 0, shas: 0 };
  for (const rec of Object.values(state.shas)) {
    if (!rec.healed || rec.seq <= incident.regressedSeq) continue;
    const c = shaCounts(rec);
    healed.k += c.k;
    healed.n += c.n;
    if (c.n > 0) healed.shas += 1;
  }
  const regressedShas = incidentRegressed(state, incident);
  const regressed = regressedShas.length === 0 ? { k: incident.evidence.k, n: incident.evidence.n }
    : regressedShas.reduce((acc, rec) => { const c = shaCounts(rec); return { k: acc.k + c.k, n: acc.n + c.n }; }, { k: 0, n: 0 });
  let judgment = judgeCounts(state, incident.offending?.sha ?? incident.regressedSha, healed.k, healed.n, incident.evidence.baseline);
  const regressedInterval = judgment.z === null || regressed.n === 0 ? null : wilsonInterval(regressed.k, regressed.n, judgment.z);
  // judgeCounts' thin-sample rule, mirrored against the regressed pool: had every healed unit posted, the
  // healed interval must lie wholly below the regressed one, or the sample could not have shown recovery.
  if (judgment.state !== "insufficient" && judgment.z !== null && regressedInterval !== null
    && wilsonInterval(0, healed.n, judgment.z).upper >= regressedInterval.lower) judgment = { ...judgment, state: "insufficient", reason: "thin-against-regressed" };
  const evidence = { healed, regressed, judgment, regressedInterval };
  if (judgment.state === "insufficient" || judgment.interval === null || regressedInterval === null) return { cleared: false, evidence };
  return { cleared: judgment.interval.upper >= regressedInterval.lower, evidence };
}

/** Each evaluator model's posted verdicts under one sha: pass and fail counts, by model. */
export function evaluatorModelCounts(state: ReviewerHealthState, sha: string): EvaluatorModelCounts {
  const models = state.pooledModelShas?.[sha]?.models ?? state.shas[sha]?.models ?? {};
  return Object.fromEntries(Object.entries(models).map(([model, entry]) =>
    [model, { provider: entry.provider, ...(entry.counts ?? countModelUnits(entry.units)) }]));
}

/**
 * Judge each evaluator model's FAIL rate against the pooled FAIL rate of every other model. The
 * population is the shas this model and another both carry when any exist, tracked or pooled away (the
 * same reviewer code judged by both), else every healthy sha (never regressed, never healed) with the
 * pooled-away ones, and the judgment names which. Diverged: the model's Wilson interval, at the family alpha split over every model
 * judged, lies wholly above the baseline's. Insufficient: no baseline, or a sample that could not show a
 * divergence even had every review failed. No count, rate or time decides. Observe-only: it reads the
 * state and writes nothing.
 */
export function judgeEvaluatorModels(state: ReviewerHealthState): EvaluatorModelJudgment[] {
  const archived = state.pooledModelShas ?? {};
  const countedModels = (counts: EvaluatorModelCounts) => Object.entries(counts).filter(([, c]) => c.pass + c.fail > 0);
  const live = Object.values(state.shas).filter((rec) => archived[rec.sha] === undefined && rec.models !== undefined)
    .map((rec) => ({ models: countedModels(evaluatorModelCounts(state, rec.sha)), healthy: !rec.healed && rec.regressedAt === undefined, shas: 1 }));
  const pooled = Object.entries(archived).map(([sha, rec]) => ({
    models: countedModels(evaluatorModelCounts(state, sha)), shas: 1,
    healthy: !rec.regressed && state.shas[sha]?.regressedAt === undefined && !(rec.healed && (state.shas[sha]?.healed ?? true)),
  }));
  const legacy = countedModels(state.pooledModels ?? {});
  const legacyShared = Object.values(state.pooledSharedModels ?? {}).map((group) => ({ shas: group.shas, models: countedModels(group.models) }));
  const models = [...new Set([...live, ...pooled, ...legacyShared, { models: legacy }].flatMap((s) => s.models.map(([model]) => model)))].sort();
  const z = upperNormalQuantile(REVIEWER_HEALTH_FAMILY_ALPHA / (2 * Math.max(1, models.length)));
  return models.map((model) => {
    const shared = (s: { models: typeof legacy }) => s.models.length > 1 && s.models.some(([name]) => name === model);
    const sharedLive = live.filter(shared);
    const sharedPooled = [...pooled, ...legacyShared].filter(shared);
    const kind = sharedLive.length > 0 || sharedPooled.length > 0 ? "shared-shas" : "healthy-shas";
    const livePopulation = kind === "shared-shas" ? sharedLive : live.filter((s) => s.healthy);
    const pooledPopulation = kind === "shared-shas" ? sharedPooled : pooled.filter((s) => s.healthy);
    const own = { fail: 0, n: 0 };
    const base = { fail: 0, n: 0, models: new Set<string>() };
    let provider: string | null = null;
    const add = (name: string, c: { provider: string | null; pass: number; fail: number }) => {
      if (c.pass + c.fail === 0) return;
      if (name === model) {
        provider = c.provider ?? provider;
        own.fail += c.fail;
        own.n += c.pass + c.fail;
        return;
      }
      base.fail += c.fail;
      base.n += c.pass + c.fail;
      base.models.add(name);
    };
    for (const group of [...livePopulation, ...pooledPopulation]) for (const [name, c] of group.models) add(name, c);
    if (kind === "healthy-shas") for (const [name, c] of legacy) add(name, c);
    const pooledShas = kind === "healthy-shas" && legacy.length > 0
      ? state.pooled.shas : pooledPopulation.reduce((sum, group) => sum + group.shas, 0);
    const population: EvaluatorModelJudgment["population"] = { kind, shas: livePopulation.length, pooledShas };
    const counted = { model, provider, fail: own.fail, n: own.n, baseline: { fail: base.fail, n: base.n, models: [...base.models].sort() }, population };
    if (own.n === 0) return { ...counted, state: "insufficient", reason: "no-outcomes", below: false, interval: null, baselineInterval: null, z: null };
    if (base.n === 0) return { ...counted, state: "insufficient", reason: "no-baseline", below: false, interval: null, baselineInterval: null, z: null };
    const interval = wilsonInterval(own.fail, own.n, z);
    const baselineInterval = wilsonInterval(base.fail, base.n, z);
    const judged = { ...counted, interval, baselineInterval, z, below: interval.upper < baselineInterval.lower };
    if (interval.lower > baselineInterval.upper) return { ...judged, state: "diverged", reason: null };
    if (wilsonInterval(own.n, own.n, z).lower <= baselineInterval.upper) return { ...judged, state: "insufficient", reason: "thin-sample" };
    return { ...judged, state: "healthy", reason: null };
  });
}

/** A model judgment as the reviewer.model_divergence row carries it. */
function evaluatorModelFields(j: EvaluatorModelJudgment): Record<string, unknown> {
  return { model: j.model, provider: j.provider, state: j.state, reason: j.reason, below: j.below, fail: j.fail, n: j.n,
    baseline_fail: j.baseline.fail, baseline_n: j.baseline.n, baseline_models: j.baseline.models, interval: j.interval,
    baseline_interval: j.baselineInterval, z: j.z, population: j.population.kind, population_shas: j.population.shas,
    pooled_shas: j.population.pooledShas };
}

/** Two intervals overlap when each starts at or before the other ends: both bounds intersect. */
const intervalsOverlap = (a: { lower: number; upper: number }, b: { lower: number; upper: number }): boolean =>
  a.lower <= b.upper && b.lower <= a.upper;

const pctRange = (i: { lower: number; upper: number } | null): string => (i === null ? "n/a" : `[${(100 * i.lower).toFixed(1)}%, ${(100 * i.upper).toFixed(1)}%]`);

/** The divergence's counts and intervals, as the issue and its closing comment name them. */
function evaluatorModelEvidenceText(j: EvaluatorModelJudgment): string {
  const population = j.population.kind === "shared-shas"
    ? `the ${j.population.shas + j.population.pooledShas} reviewer code sha(s) it shares with another model${j.population.pooledShas > 0 ? ` (${j.population.pooledShas} pooled)` : ""}`
    : `${j.population.shas} healthy reviewer code sha(s)${j.population.pooledShas > 0 ? ` and ${j.population.pooledShas} pooled` : ""} (no sha carried it beside another model)`;
  return `Evaluator model ${j.model}${j.provider === null ? "" : ` (${j.provider})`} failed ${j.fail} of ${j.n} posted code-PR verdicts ` +
    `(Wilson ${pctRange(j.interval)} at z=${j.z === null ? "n/a" : j.z.toFixed(2)}), against ${j.baseline.fail} of ${j.baseline.n} ` +
    `for ${j.baseline.models.join(", ") || "no other model"} (${pctRange(j.baselineInterval)}), over ${population}.`;
}

/** One FAIL as the issue lists it: its PR reference, then its clauses, or where its evidence is. */
function evaluatorModelFailLines(f: EvaluatorModelFail): string[] {
  const reference = f.unit.replace(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)#/, "$1#$2 at ");
  const clauses = f.published ? f.clauses : [f.pending ? REVIEW_EVIDENCE_PENDING_PUBLICATION : REVIEW_EVIDENCE_RETAINED_ON_HOST];
  return [`- ${reference} (reviewer code ${f.sha.slice(0, 12)}, ${f.at})`, ...clauses.map((c) => `  - ${c}`)];
}

/** The sweep treats a raw /pull/<number> anywhere in the issue as its closure referent. */
const escapePullPaths = (text: string): string => text.replace(/\/pull\/(?=\d)/g, "/pull&#47;");

function buildEvaluatorModelDivergenceEscalation(incident: EvaluatorModelIncident, fails: readonly EvaluatorModelFail[],
  shown: readonly EvaluatorModelFail[]): Escalation {
  return {
    class: "MANUAL",
    taskId: incident.id,
    summary: `Reviewer model divergence: ${incident.model} fails code PRs far above the other reviewer models`,
    detail: escapePullPaths([
      evaluatorModelEvidenceText(incident.evidence),
      "",
      `Its latest FAILs, newest first (${shown.length} of ${fails.length} remembered), with the clauses the review rows carry:`,
      ...[...shown].reverse().flatMap(evaluatorModelFailLines),
      "",
      "Observe-only (W1-T13850): routing, verdicts, the reviewer-sha judgment and the healed tree are unchanged.",
    ].join("\n")),
    options: [{ label: "File a calibration task", detail: `File a task to calibrate ${incident.model}'s review against the known-answer set (W1-T12145) and the replay (W1-T13448).`, kind: { type: "operator-only" } }],
    recommendation: "File a calibration task",
    consequence: `Reviews keep running on ${incident.model} as routed, and its FAILs keep holding PRs.`,
  };
}

/** The newest FAILs the issue body holds. */
function shownModelFails(incident: EvaluatorModelIncident, fails: readonly EvaluatorModelFail[]): EvaluatorModelFail[] {
  let shown = [...fails];
  while (shown.length > 0 &&
      renderIssueBody(buildEvaluatorModelDivergenceEscalation(incident, fails, shown)).length > GITHUB_ISSUE_BODY_LIMIT - ESCALATION_FOOTER_RESERVE) shown = shown.slice(1);
  return shown;
}

/** The divergence as an escalation: the evidence, the model's latest FAILs with their clauses (newest
 *  first, as many as the issue body holds; a FAIL whose review kept its reasons on the host is named with
 *  {@link REVIEW_EVIDENCE_RETAINED_ON_HOST}, and one whose record is not readable yet with
 *  {@link REVIEW_EVIDENCE_PENDING_PUBLICATION}), and the action. It asks for no ruling and changes no route.
 *  Use GitHub PR references for the FAILs and escape raw PR paths in quoted clauses so recovery owns closure. */
export function evaluatorModelDivergenceEscalation(incident: EvaluatorModelIncident, fails: readonly EvaluatorModelFail[]): Escalation {
  return buildEvaluatorModelDivergenceEscalation(incident, fails, shownModelFails(incident, fails));
}

/** The comment that adds the clauses of FAILs the open issue named as pending publication. */
function evaluatorModelPublishedEvidenceComment(incident: EvaluatorModelIncident, fails: readonly EvaluatorModelFail[]): string {
  return escapePullPaths([
    `Evidence published since this issue opened (W1-T13850): these ${incident.model} FAILs were pending publication, ` +
      "and their own records now show these clauses:",
    ...fails.flatMap(evaluatorModelFailLines),
  ].join("\n"));
}

/** `gh api` JSON, read as src/lib/review-evidence-record.ts reads a PR's evidence comments. */
type EvidenceJsonReader = (args: string[], options: GhJsonReadOptions) => Promise<unknown>;

const EVIDENCE_HEADER = "<!-- remudero-review-evidence:v1\n";
const EVIDENCE_END = "\n-->";

/** The clauses the fleet's own evidence records for exactly this FAIL (PR, head, review input, state failure)
 *  put on its PR. Publication is a fact about those records alone. Nothing posted after them (a status, a
 *  head, a review input or a verdict) can unpublish what they show, so no later state is read: whether the
 *  FAIL is still the PR's CURRENT verdict is readReviewEvidenceRecord's question, not this one. A record
 *  counts only as the publisher posted it: unedited, by the reviewer login, with its checksum intact.
 *  An ops review's record carries no reasons, so it publishes no clause. `recorded` is false while no such
 *  record is on the PR: that FAIL is pending publication, since its comment can follow its status. */
function publishedFailClauses(comments: readonly unknown[], fail: { prUrl: string; headSha: string; inputDigest: string }): { recorded: boolean; clauses: Set<string> } {
  const publisher = process.env[REVIEWER_IDENTITY_ENV]?.trim().toLowerCase() || "remudero-fleet[bot]";
  const approved = new Set<string>();
  let recorded = false;
  for (const raw of comments) {
    const comment = raw as { body?: unknown; created_at?: unknown; updated_at?: unknown; user?: { login?: unknown } | null } | null;
    const body = comment?.body;
    if (typeof body !== "string" || !body.startsWith(EVIDENCE_HEADER) || !body.endsWith(EVIDENCE_END) ||
        typeof comment?.user?.login !== "string" || comment.user.login.toLowerCase() !== publisher ||
        typeof comment.created_at !== "string" || comment.updated_at !== comment.created_at) continue;
    let envelope: { sha256?: unknown; evidence?: Record<string, unknown> | null } | null;
    try {
      envelope = JSON.parse(body.slice(EVIDENCE_HEADER.length, -EVIDENCE_END.length)) as typeof envelope;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue; // a malformed envelope identifies no publication
    }
    const evidence = envelope?.evidence;
    if (evidence == null || envelope!.sha256 !== createHash("sha256").update(JSON.stringify(evidence)).digest("hex") ||
        evidence.pr_url !== fail.prUrl || evidence.head_sha !== fail.headSha ||
        evidence.review_input_digest !== fail.inputDigest || evidence.state !== "failure") continue;
    recorded = true;
    if (strings(evidence.reasons).length === 0) continue;
    for (const clause of failClauses(evidence)) approved.add(clause);
  }
  return { recorded, clauses: approved };
}

/** Filed reviews can supply their own published reasons. The ops producer removes those reasons. A FAIL whose
 *  own record is not readable yet (absent, or its PR's comments unread) is marked `pending`: it is pending
 *  publication, not unpublished, and the open incident adds its clauses once the record shows them. */
async function publishedModelFails(fails: readonly EvaluatorModelFail[], readJson: EvidenceJsonReader, log: ReviewerHealthLog): Promise<EvaluatorModelFail[]> {
  const published: EvaluatorModelFail[] = [];
  const commentsOf = new Map<string, Promise<unknown[]>>();
  for (const fail of fails) {
    if (fail.published || fail.inputDigest === undefined || fail.clauses.length === 0) {
      published.push(fail);
      continue;
    }
    const delimiter = fail.unit.lastIndexOf("#");
    const prUrl = fail.unit.slice(0, delimiter);
    const headSha = fail.unit.slice(delimiter + 1);
    let clauses: string[] = [];
    const target = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(prUrl);
    // Unread until its PR's comments are read: a failed read leaves the FAIL pending, never unpublished.
    let pending = target !== null;
    try {
      if (target) {
        // One read per PR per delivery; a PR's FAILs share its comments.
        if (!commentsOf.has(prUrl)) commentsOf.set(prUrl, readJson(["api", `repos/${target[1]}/${target[2]}/issues/${target[3]}/comments?per_page=100`,
          "--paginate", "--slurp"], { fresh: true }).then((pages) => (pages as unknown[][]).flat()));
        const record = publishedFailClauses(await commentsOf.get(prUrl)!, { prUrl, headSha, inputDigest: fail.inputDigest });
        clauses = fail.clauses.filter((clause) => record.clauses.has(clause));
        pending = !record.recorded;
      }
    } catch (error) {
      log("reviewer.model_divergence_evidence_unavailable", { review_unit: fail.unit, error: String((error as Error)?.message ?? error) });
    }
    published.push(clauses.length > 0 ? { ...fail, clauses, published: true } : pending ? { ...fail, pending: true } : fail);
  }
  return published;
}

export interface OffendingMerge { sha: string; subject: string; pr: number | null; reason: string }
/** git in one checkout, off the event loop (the daemon review path must not block it). */
export type GitText = ((args: string[]) => Promise<string>) & { readOrigin?: () => Promise<string> };

async function reviewerSourceAt(git: GitText, sha: string, path: string): Promise<string | undefined> {
  try {
    return await git(["show", `${sha}:${path}`]);
  } catch {
    return undefined; // an unread blob supplies no source evidence
  }
}

function relativeReviewModules(path: string, source: string): string[] {
  return runtimeSpecifiers(source)
    .filter((specifier) => /^\.{1,2}\/.*\.js$/.test(specifier))
    .map((specifier) => posix.join(posix.dirname(path), specifier.slice(0, -3) + ".ts"));
}

/** The src/lib modules the review path imports: src/lib/review.ts's own relative imports, and the
 *  import lines run-task.ts's review path reaches. #12954 added required-semantic-review.ts, which
 *  REVIEW_MATERIAL_ADVANCE_PATHS does not list. */
export async function reviewPathImportedModules(git: GitText, sha: string): Promise<string[]> {
  const review = "src/lib/review.ts";
  const found = new Set(relativeReviewModules(review, (await reviewerSourceAt(git, sha, review)) ?? ""));
  const runTask = await reviewerSourceAt(git, sha, "src/run-task.ts");
  const spans = runTask === undefined ? undefined : reviewPathSpans(runTask);
  if (runTask !== undefined && spans !== undefined && "spans" in spans) {
    const reached = runTask.split("\n").filter((_line, index) => spans.spans.some(([from, to]) => index + 1 >= from && index + 1 <= to));
    for (const path of relativeReviewModules("src/run-task.ts", reached.join("\n"))) {
      if (path.startsWith("src/lib/")) found.add(path);
    }
  }
  return [...found].sort();
}

const REVIEW_OUTCOME_CLASSIFIER = "src/lib/review-outcome-class.ts";
const REVIEW_HELPERS = "src/lib/review.ts";
const REVIEW_COMMAND = "src/cli/commands/review.ts";
const REVIEW_RUN_TASK = "src/run-task.ts";
const REQUIRED_SEMANTIC_POLICY = "src/lib/required-semantic-review.ts";

type ReviewSignatureKind = "literal" | "template" | "either";

function textEmitsReviewSignature(source: string, signature: readonly string[], kind: ReviewSignatureKind): boolean {
  // The policy uses literal reasons, named constants and a template for reviewer outcomes.
  for (const [, , value] of source.matchAll(/(?:\breason\s*:|\breturn\b|\bconst\s+\w+(?:\s*:[^=\r\n]+)?\s*=|=>)[ \t]*(?:\([ \t]*)*(["'`])([^"'`\r\n]+)\1/g)) {
    const prefix = /^([\w-]+)\$\{[\w.]+\}$/.exec(value)?.[1];
    if ((kind !== "template" && signature.includes(value)) || (kind !== "literal" && prefix !== undefined &&
        signature.some((reason) => reason.startsWith(prefix) && reason.length > prefix.length))) return true;
  }
  return false;
}

function emitsReviewSignature(source: string, signature: readonly string[], kind: ReviewSignatureKind = "either"): boolean {
  return textEmitsReviewSignature(source, signature, kind) ||
    reviewReturnSpans(source, signature, { expandGuard: false, kind }).length > 0;
}

type ReviewSourceSpan = { start: number; end: number };
type SemanticClassifierScope = "outcome" | "verdicts";

/** Find the reason and its immediate guard. The review command is large enough that even
 * another change in the same function can belong to a completely different review stage. */
function reviewSignatureSpans(
  source: string, signature: readonly string[], expandGuard = true, kind: ReviewSignatureKind = "either",
): ReviewSourceSpan[] {
  const clean = stripComments(source, { keepLines: true });
  const lines = clean.split("\n");
  const records = recordedReviewReasonSpans(clean, lines);
  const constants = new Set([...clean.matchAll(/^[ \t]*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)(?:\s*:[^=\r\n]+)?\s*=[ \t]*(?:\([ \t]*)*["']([\w-]+)["']/gm)]
    .filter((match) => signature.includes(match[2])).map((match) => match[1]));
  const indentation = (line: string) => line.length - line.trimStart().length;
  const spans: ReviewSourceSpan[] = [];
  for (const [index, line] of lines.entries()) {
    const named = constants.size === 0 || kind === "template" ? undefined
      : /(?:\breason\s*:|\breturn\b)[ \t]*(?:\([ \t]*)*([A-Za-z_$][\w$]*)\s*(?=[;,)\s}]|$)/.exec(maskLiterals(line))?.[1];
    if (!textEmitsReviewSignature(line, signature, kind) && (named === undefined || !constants.has(named))) continue;
    const record = expandGuard ? records.find(({ start, end }) => start <= index + 1 && index + 1 <= end) : undefined;
    let start = (record?.start ?? index + 1) - 1;
    let end = (record?.end ?? index + 1) - 1;
    const indent = indentation(lines[start]!);
    for (let before = start - 1; before >= 0; before--) {
      const previous = lines[before];
      if (previous.trim() === "" || indentation(previous) >= indent) continue;
      if (/^\s*if\s*\(/.test(previous)) {
        if (expandGuard) {
          start = before;
          // Publication and diagnostics after the recorded reason cannot change it.
          while (record === undefined && lines[end + 1]?.trim() && indentation(lines[end + 1]) > indentation(previous)) end++;
        }
      }
      break;
    }
    if (record !== undefined) spans.push(...record.guards);
    spans.push({ start: start + 1, end: end + 1 });
  }
  spans.push(...reviewReturnSpans(clean, signature, { expandGuard, kind }));
  return spans.sort((left, right) => left.end - right.end || left.start - right.start);
}

type ReviewToken = { text: string; lineBreak?: true };

function unreadableReviewSyntax(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return error instanceof SyntaxError || code === "ERR_INVALID_TYPESCRIPT_SYNTAX" || code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX";
}

/** Use source lines to select tokens without making formatting part of the evidence. */
function runtimeReviewLines(source: string): ReviewToken[][] {
  try {
    const erased = stripTypeScriptTypes(source, { mode: "strip" });
    const lines: ReviewToken[][] = erased.split(/\r\n|[\n\r\u2028\u2029]/).map(() => []);
    let previous = "";
    let previousEnd = 0;
    for (const token of tokenizer(erased, { ecmaVersion: "latest", sourceType: "module", locations: true })) {
      const { start, end } = token.loc!;
      const text = erased.slice(token.start, token.end);
      // These tokens participate in newline-sensitive productions such as `return` and postfix `++`.
      const restricted = /^(?:return|throw|break|continue|yield)$/.test(previous) || /^(?:\+\+|--|=>)$/.test(text);
      const evidence: ReviewToken = restricted && start.line > previousEnd ? { text, lineBreak: true } : { text };
      for (let line = start.line; line <= end.line; line++) lines[line - 1]!.push(evidence);
      previous = text;
      previousEnd = end.line;
    }
    return lines;
  } catch (error) {
    if (!unreadableReviewSyntax(error)) throw error;
    return stripComments(source, { keepLines: true }).split("\n").map((line) => line.trim() === "" ? [] : [{ text: line.trimEnd() }]);
  }
}

const reviewSyntaxCache = new AsyncLocalStorage<Map<string, ReturnType<typeof parseReviewWithSourceMap>>>();

function parseMappedReview(source: string) {
  const cache = reviewSyntaxCache.getStore();
  if (cache?.has(source)) return cache.get(source);
  const parsed = parseReviewWithSourceMap(source);
  // A blame scan revisits the same blobs; keep its most recent sources only.
  if (cache !== undefined) {
    if (cache.size >= 6) cache.delete(cache.keys().next().value!);
    cache.set(source, parsed);
  }
  return parsed;
}

function parseReviewWithSourceMap(source: string) {
  try {
    const transformed = stripTypeScriptTypes(source, { mode: "transform", sourceMap: true });
    const marker = "//# sourceMappingURL=data:application/json;base64,";
    const offset = transformed.lastIndexOf(marker);
    if (offset < 0) return undefined;
    const code = transformed.slice(0, offset);
    const map = new SourceMap(JSON.parse(Buffer.from(transformed.slice(offset + marker.length).trim(), "base64").toString("utf8")));
    return { code, map, tree: parse(code, { ecmaVersion: "latest", sourceType: "module", locations: true }) };
  } catch (error) {
    if (!unreadableReviewSyntax(error)) throw error;
    return undefined;
  }
}

function mappedReviewSpan(map: SourceMap, node: Node): ReviewSourceSpan | undefined {
  const { start, end } = node.loc!;
  const first = map.findEntry(start.line - 1, start.column);
  const last = map.findEntry(end.line - 1, Math.max(0, end.column - 1));
  if (!("originalLine" in first) || !("originalLine" in last) || first.originalLine > last.originalLine) return undefined;
  return { start: first.originalLine + 1, end: last.originalLine + 1 };
}

function reviewAstChildren(node: AnyNode): AnyNode[];
function reviewAstChildren(node: Node): Node[];
function reviewAstChildren(node: Node): Node[] {
  return Object.values(node).flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value): value is Node => value !== null && typeof value === "object" && "type" in value);
}

function staticReviewString(expression: Expression | PrivateIdentifier | SpreadElement | null | undefined): string | undefined {
  if (expression?.type === "Literal" && typeof expression.value === "string") return expression.value;
  if (expression?.type === "TemplateLiteral" && expression.expressions.length === 0) return expression.quasis[0]?.value.cooked ?? undefined;
  if (expression?.type !== "BinaryExpression" || expression.operator !== "+") return undefined;
  const left = staticReviewString(expression.left);
  const right = staticReviewString(expression.right);
  return left === undefined || right === undefined ? undefined : left + right;
}

function reviewLogEvent(expression: Expression, scope: ReviewReturnScope, bindings: Set<Expression>): string | undefined {
  if (expression.type === "CallExpression" && expression.callee.type === "Identifier" && expression.callee.name === "log") {
    const value = reviewConstantValue(expression.arguments[0], scope, bindings);
    if (typeof value === "string") return value;
  }
  return undefined;
}

function reviewFunction(node: AnyNode) {
  return node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
}

/** Preserve line and column offsets for counted events sharing a line with a skipped-review log. */
function maskReviewDiagnostic(lines: string[], map: SourceMap, node: Node): void {
  const { start, end } = node.loc!;
  const first = map.findEntry(start.line - 1, start.column);
  const last = map.findEntry(end.line - 1, Math.max(0, end.column - 1));
  if (!("originalLine" in first) || !("originalLine" in last)) return;
  for (let line = first.originalLine; line <= last.originalLine; line++) {
    const text = lines[line]!;
    const from = line === first.originalLine ? first.originalColumn : 0;
    const to = line === last.originalLine ? last.originalColumn + 1 : text.length;
    lines[line] = text.slice(0, from) + text.slice(from, to).replace(/\S/g, " ") + text.slice(to);
  }
}

function reviewLogStatements(tree: AnyNode, map: SourceMap) {
  const logs: { node: ExpressionStatement; event: string; guards: readonly ReviewSourceSpan[]; bindings: Set<Expression> }[] = [];
  const visit = (node: AnyNode, scope: ReviewReturnScope, guards: readonly ReviewSourceSpan[]) => {
    const nested = reviewReturnScope(node, scope);
    if (node.type === "ExpressionStatement") {
      const expression = discardedReviewExpression(node.expression);
      const bindings = new Set<Expression>();
      const event = reviewLogEvent(expression, nested, bindings);
      if (event !== undefined) logs.push({ node, event, guards, bindings });
    }
    const guard = node.type === "IfStatement" ? mappedReviewSpan(map, node.test) : undefined;
    const condition = guard !== undefined ? [...guards, guard] : reviewFunction(node) ? [] : guards;
    for (const child of reviewAstChildren(node)) visit(child, nested, condition);
  };
  visit(tree, { bindings: new Map() }, []);
  return logs;
}

/** Keep the guards of counted refusals and mask skipped-review logs during reason discovery. */
function recordedReviewReasonSpans(source: string, lines: string[]) {
  if (!/\blog\s*\(/.test(source)) return [];
  const parsed = parseMappedReview(source);
  if (parsed === undefined) return [];
  const spans: (ReviewSourceSpan & { guards: readonly ReviewSourceSpan[] })[] = [];
  for (const { node, event, guards } of reviewLogStatements(parsed.tree, parsed.map)) {
    if (event === SETUP_REFUSAL_EVENT) {
      const span = mappedReviewSpan(parsed.map, node);
      if (span !== undefined) spans.push({ ...span, guards });
    }
    if (event === SKIPPED_REVIEW_EVENT) maskReviewDiagnostic(lines, parsed.map, node);
  }
  return spans;
}

type ReviewReturnScope = { parent?: ReviewReturnScope; bindings: Map<string, Expression | undefined> };

function reviewBindingNames(pattern: Pattern): string[] {
  switch (pattern.type) {
    case "Identifier": return [pattern.name];
    case "AssignmentPattern": return reviewBindingNames(pattern.left);
    case "RestElement": return reviewBindingNames(pattern.argument);
    case "ArrayPattern": return pattern.elements.flatMap((item) => item === null ? [] : reviewBindingNames(item));
    case "ObjectPattern": return pattern.properties.flatMap((item) => reviewBindingNames(item.type === "RestElement" ? item.argument : item.value));
    default: return [];
  }
}

function reviewReturnScope(node: AnyNode, scope: ReviewReturnScope): ReviewReturnScope {
  if (reviewFunction(node) || node.type === "CatchClause") {
    const params = node.type === "CatchClause" ? (node.param == null ? [] : [node.param]) : node.params;
    return { parent: scope, bindings: new Map(params.flatMap(reviewBindingNames).map((name) => [name, undefined])) };
  }
  if (node.type !== "Program" && node.type !== "BlockStatement") return scope;
  const bindings = new Map<string, Expression | undefined>();
  for (const statement of node.body) {
    const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "VariableDeclaration") {
      for (const { id, init } of declaration.declarations) {
        for (const name of reviewBindingNames(id)) {
          bindings.set(name, declaration.kind === "const" && id.type === "Identifier" ? init ?? undefined : undefined);
        }
      }
    } else if (declaration?.type === "FunctionDeclaration" || declaration?.type === "ClassDeclaration") {
      if (declaration.id) bindings.set(declaration.id.name, undefined);
    } else if (declaration?.type === "ImportDeclaration") {
      for (const { local } of declaration.specifiers) bindings.set(local.name, undefined);
    }
  }
  return bindings.size === 0 ? scope : { parent: scope, bindings };
}

function reviewBindingOwner(scope: ReviewReturnScope, name: string) {
  let owner: ReviewReturnScope | undefined = scope;
  while (owner !== undefined && !owner.bindings.has(name)) owner = owner.parent;
  return owner;
}

function reviewReturnBinding(scope: ReviewReturnScope, name: string) {
  const owner = reviewBindingOwner(scope, name);
  const value = owner?.bindings.get(name);
  return owner === undefined || value === undefined ? undefined : { owner, value };
}

type ReviewConstantValue = string | number | bigint | boolean | null;

function reviewConstantValue(
  expression: Expression | PrivateIdentifier | SpreadElement | undefined, scope: ReviewReturnScope,
  bindings?: Set<Expression>, seen = new Set<Expression>(),
): ReviewConstantValue | undefined {
  if (expression?.type === "Identifier") {
    const binding = reviewReturnBinding(scope, expression.name);
    if (binding === undefined || seen.has(binding.value)) return undefined;
    bindings?.add(binding.value);
    return reviewConstantValue(binding.value, binding.owner, bindings, new Set([...seen, binding.value]));
  }
  if (expression?.type === "Literal" && !(expression.value instanceof RegExp)) return expression.value;
  if (expression?.type === "BinaryExpression" && expression.operator === "+") {
    const left = reviewConstantValue(expression.left, scope, bindings, seen);
    const right = reviewConstantValue(expression.right, scope, bindings, seen);
    if (left !== undefined && right !== undefined && (typeof left === "string" || typeof right === "string")) return String(left) + String(right);
  }
  return staticReviewString(expression);
}

function reviewPropertyKey(
  key: Expression | PrivateIdentifier, computed: boolean, scope: ReviewReturnScope, seen = new Set<Expression>(),
): string | undefined {
  if (!computed && key.type === "Identifier") return key.name;
  if (key.type === "Identifier") {
    const binding = reviewReturnBinding(scope, key.name);
    if (binding === undefined || seen.has(binding.value)) return undefined;
    return reviewPropertyKey(binding.value, true, binding.owner, new Set([...seen, binding.value]));
  }
  if (key.type === "Literal" && (typeof key.value === "number" || typeof key.value === "bigint")) return String(key.value);
  return staticReviewString(key);
}

/** A dynamic lookup can select any entry, while a fixed key selects only that entry. */
function reviewTableValues(table: Expression, key: string | undefined, scope: ReviewReturnScope): Expression[] {
  if (table.type === "ArrayExpression") return table.elements.flatMap((value, index) =>
    value !== null && value.type !== "SpreadElement" && (key === undefined || key === String(index)) ? [value] : []);
  if (table.type !== "ObjectExpression") return [];
  const entries = new Map<string, Expression>();
  for (const property of table.properties) {
    if (property.type !== "Property") continue;
    const name = reviewPropertyKey(property.key, property.computed, scope);
    if (name === undefined) continue;
    if (property.kind === "init" && !property.method) entries.set(name, property.value);
    else entries.delete(name);
  }
  if (key === undefined) return [...entries.values()];
  const value = entries.get(key);
  return value === undefined ? [] : [value];
}

type ReviewLookup = { kind: "property"; key: string | undefined } | { kind: "map"; key: ReviewConstantValue | undefined };

/** Resolve entries of a native Map literal without coercing keys to object property names. */
function reviewMapValues(table: Expression, key: ReviewConstantValue | undefined, scope: ReviewReturnScope) {
  if (table.type !== "NewExpression" || table.callee.type !== "Identifier" || table.callee.name !== "Map" ||
      reviewBindingOwner(scope, "Map") !== undefined) return undefined;
  let [rows] = table.arguments;
  let owner = scope;
  const seen = new Set<Expression>();
  while (rows?.type === "Identifier") {
    const binding = reviewReturnBinding(owner, rows.name);
    if (binding === undefined || seen.has(binding.value)) return undefined;
    seen.add(binding.value);
    rows = binding.value;
    owner = binding.owner;
  }
  if (rows?.type !== "ArrayExpression") return undefined;
  const entries = new Map<ReviewConstantValue, Expression>();
  const dynamic: Expression[] = [];
  for (const row of rows.elements) {
    if (row?.type !== "ArrayExpression") continue;
    const [entryKey, value] = row.elements;
    if (value == null || value.type === "SpreadElement") continue;
    const selected = reviewConstantValue(entryKey ?? undefined, owner);
    if (selected === undefined) dynamic.push(value);
    else entries.set(selected, value);
  }
  const value = key === undefined ? undefined : entries.get(key);
  return { owner, values: key === undefined ? [...entries.values(), ...dynamic] : [...dynamic, ...(value === undefined ? [] : [value])] };
}

/** Follow grouped and conditional returns, including values selected from const reason tables. */
function reviewReturnSpans(
  source: string,
  signature: readonly string[],
  { expandGuard, kind = "either" }: {
    expandGuard: boolean;
    kind?: ReviewSignatureKind;
  },
): ReviewSourceSpan[] {
  if (!/\breturn\b|=>/.test(source)) return [];
  const parsed = parseMappedReview(source);
  if (parsed === undefined) return [];
  const spans: ReviewSourceSpan[] = [];
  const matches = (expression: Expression | null | undefined, scope: ReviewReturnScope,
    keys: readonly ReviewLookup[] = [], seen = new Set<Expression>()): boolean => {
    if (expression == null) return false;
    if (expression.type === "Identifier") {
      const binding = reviewReturnBinding(scope, expression.name);
      if (binding === undefined || seen.has(binding.value)) return false;
      return matches(binding.value, binding.owner, keys, new Set([...seen, binding.value]));
    }
    if (expression.type === "ChainExpression") return matches(expression.expression, scope, keys, seen);
    if (expression.type === "MemberExpression" && expression.object.type !== "Super") {
      const key = reviewPropertyKey(expression.property, expression.computed, scope);
      return matches(expression.object, scope, [{ kind: "property", key }, ...keys], seen);
    }
    if (expression.type === "CallExpression" && expression.callee.type === "MemberExpression" &&
        expression.callee.object.type !== "Super" && expression.arguments.length === 1 &&
        reviewPropertyKey(expression.callee.property, expression.callee.computed, scope) === "get") {
      const key = reviewConstantValue(expression.arguments[0], scope);
      return matches(expression.callee.object, scope, [{ kind: "map", key }, ...keys], seen);
    }
    if (expression.type === "ConditionalExpression") {
      const { test, consequent, alternate } = expression;
      if (test.type === "Literal" && typeof test.value === "boolean") return matches(test.value ? consequent : alternate, scope, keys, seen);
      return matches(consequent, scope, keys, seen) || matches(alternate, scope, keys, seen);
    }
    if (expression.type === "LogicalExpression" && (expression.operator === "??" || expression.operator === "||")) {
      const left = staticReviewString(expression.left);
      return matches(expression.left, scope, keys, seen) ||
        ((left === undefined || (expression.operator === "||" && left === "")) && matches(expression.right, scope, keys, seen));
    }
    const lookup = keys[0];
    if (lookup?.kind === "property") return reviewTableValues(expression, lookup.key, scope)
      .some((value) => matches(value, scope, keys.slice(1), seen));
    if (lookup?.kind === "map") {
      const entries = reviewMapValues(expression, lookup.key, scope);
      return entries !== undefined && entries.values.some((value) => matches(value, entries.owner, keys.slice(1), seen));
    }
    const value = staticReviewString(expression);
    const literal = value !== undefined && signature.includes(value);
    const template = expression.type === "TemplateLiteral" && expression.expressions.length === 1
      ? /^([\w-]+)\$\{[\w.]+\}$/.exec(parsed.code.slice(expression.start + 1, expression.end - 1))?.[1]
      : undefined;
    const matchesTemplate = template !== undefined &&
      signature.some((reason) => reason.startsWith(template) && reason.length > template.length);
    return (kind !== "template" && literal) || (kind !== "literal" && matchesTemplate);
  };
  const visit = (node: AnyNode, scope: ReviewReturnScope, guard?: Node) => {
    const nested = reviewReturnScope(node, scope);
    const condition = node.type === "IfStatement" ? node.test : reviewFunction(node) ? undefined : guard;
    if (node.type === "ReturnStatement") {
      if (!matches(node.argument, nested)) return;
    } else if (node.type !== "ArrowFunctionExpression" || node.body.type === "BlockStatement" || !matches(node.body, nested)) {
      for (const child of reviewAstChildren(node)) visit(child, nested, condition);
      return;
    }
    const span = mappedReviewSpan(parsed.map, node);
    const guardSpan = expandGuard && node.type === "ReturnStatement" && guard !== undefined ? mappedReviewSpan(parsed.map, guard) : undefined;
    if (span !== undefined) spans.push({ start: guardSpan?.start ?? span.start, end: span.end });
  };
  visit(parsed.tree, { bindings: new Map() });
  return spans;
}

/** An expression statement discards its result either way. Keep the operand's effects. */
function discardedReviewExpression(expression: Expression): Expression {
  while (expression.type === "UnaryExpression" && expression.operator === "void") expression = expression.argument;
  return expression;
}

/** A replay-only edit can change the audit record without changing the refusal.
 *  Preserve argument evaluation that could call into the policy or mutate its inputs. */
function replayOnlyArgument(argument: Expression | SpreadElement): boolean {
  if (argument.type === "Identifier" || argument.type === "Literal") return true;
  return argument.type === "ObjectExpression" && argument.properties.every((property) => {
    if (property.type === "SpreadElement") {
      return property.argument.type === "Identifier" && /^(?:setupDecision|decision|replayInput|replaySetupInput)$/.test(property.argument.name);
    }
    return !property.computed && property.kind === "init" &&
      (property.value.type === "Identifier" || property.value.type === "Literal");
  });
}

/** Project payload construction onto expressions that might affect execution before the refusal. */
function diagnosticReviewEffects(argument: AnyNode): AnyNode[] {
  if (argument.type === "Identifier" || argument.type === "Literal" || reviewFunction(argument)) return [];
  if (argument.type === "ArrayExpression") return argument.elements.flatMap((item) => item === null ? [] : diagnosticReviewEffects(item));
  if (argument.type === "ObjectExpression") return argument.properties.flatMap((property) => {
    if (property.type !== "Property") return [property];
    if (property.computed && property.key.type !== "Literal" && staticReviewString(property.key) === undefined) return [property];
    return diagnosticReviewEffects(property.value);
  });
  if ((argument.type === "TemplateLiteral" || argument.type === "BinaryExpression") && staticReviewString(argument) !== undefined) return [];
  return [argument];
}

function skippedReviewArgumentEffects(expression: Extract<Expression, { type: "CallExpression" }>): AnyNode[] {
  return expression.arguments.slice(1).flatMap(diagnosticReviewEffects);
}

function nonPolicyReviewStatement(
  value: unknown, diagnostics: ReadonlyMap<Expression, AnyNode[]>, unused: ReadonlySet<Expression>,
): boolean {
  if (value === null || typeof value !== "object" || !("type" in value)) return false;
  const node = value as AnyNode;
  if (node.type === "VariableDeclaration") return node.declarations.every((declaration) => nonPolicyReviewStatement(declaration, diagnostics, unused));
  if (node.type === "VariableDeclarator") return node.init != null && unused.has(node.init);
  if (node.type !== "ExpressionStatement") return false;
  const expression = discardedReviewExpression((value as ExpressionStatement).expression);
  if (expression.type !== "CallExpression") return false;
  if (diagnostics.get(expression)?.length === 0) return true;
  if (expression.callee.type === "Identifier" && /^(?:recordReplay|recordSetupReplay)$/.test(expression.callee.name)) {
    return expression.arguments.every(replayOnlyArgument);
  }
  if (expression.callee.type !== "MemberExpression") return false;
  const { object, property, computed } = expression.callee;
  const [message] = expression.arguments;
  return !computed && object.type === "Identifier" && object.name === "console" && property.type === "Identifier" &&
    /^(?:error|warn|info|log|debug)$/.test(property.name) && expression.arguments.length === 1 &&
    staticReviewString(message) !== undefined;
}

/** A static event-name binding disappears only when all of its uses disappear with the diagnostic. */
function diagnosticEventBindings(tree: AnyNode, uses: Map<Expression, Node[]>, names: Node[]): Set<Expression> {
  const unused = new Set<Expression>();
  if (uses.size === 0) return unused;
  const visit = (node: AnyNode, scope: ReviewReturnScope, parent?: AnyNode) => {
    const nested = reviewReturnScope(node, scope);
    if (node.type === "Identifier" && !(parent?.type === "VariableDeclarator" && parent.id === node)) {
      const binding = reviewReturnBinding(nested, node.name);
      if (binding !== undefined) uses.get(binding.value)?.push(node);
    }
    for (const child of reviewAstChildren(node)) visit(child, nested, node);
  };
  visit(tree, { bindings: new Map() });
  for (let previous = -1; previous !== unused.size;) {
    previous = unused.size;
    for (const [value, references] of uses) {
      if (unused.has(value)) continue;
      if (references.every((ref) => names.some((event) => event.start <= ref.start && ref.end <= event.end))) {
        unused.add(value);
        names.push(value);
      }
    }
  }
  return unused;
}

/** Compare the AST nodes inside the evidence spans. Parsing makes optional punctuation
 *  invisible, while projecting the spans keeps edits elsewhere in the file out. */
function runtimeReviewShape(source: string, spans: ReviewSourceSpan[]): string | undefined {
  const parsed = parseMappedReview(source);
  if (parsed === undefined) return undefined;
  const diagnostics = new Map<Expression, AnyNode[]>();
  const eventNames: Node[] = [];
  const eventUses = new Map<Expression, Node[]>();
  for (const { node, event, bindings } of reviewLogStatements(parsed.tree, parsed.map)) {
    if (event !== SKIPPED_REVIEW_EVENT) continue;
    const expression = discardedReviewExpression(node.expression);
    if (expression.type !== "CallExpression") continue;
    const [name] = expression.arguments;
    if (name !== undefined) eventNames.push(name);
    for (const binding of bindings) eventUses.set(binding, []);
    diagnostics.set(expression, skippedReviewArgumentEffects(expression));
  }
  const unused = diagnosticEventBindings(parsed.tree, eventUses, eventNames);
  const selected = new Set<number>();
  for (const { start, end } of spans) for (let line = start; line <= end; line++) selected.add(line);
  const nodes: Node[] = [];
  const visit = (node: Node) => {
    if (nonPolicyReviewStatement(node, diagnostics, unused)) return;
    const span = mappedReviewSpan(parsed.map, node);
    if (span === undefined || !spans.some(({ start, end }) => span.start <= end && start <= span.end)) return;
    let covered = true;
    for (let line = span.start; line <= span.end; line++) covered &&= selected.has(line);
    if (covered) { nodes.push(node); return; }
    for (const child of reviewAstChildren(node)) visit(child);
  };
  for (const node of parsed.tree.body) visit(node);
  return JSON.stringify(nodes, function (key, value: unknown) {
    if (key === "start" || key === "end" || key === "loc" || (key === "raw" && this.type === "Literal")) return undefined;
    if (key === "expression" && this.type === "ExpressionStatement") {
      const expression = discardedReviewExpression(value as Expression);
      return diagnostics.get(expression) ?? expression;
    }
    if (Array.isArray(value)) return value.filter((item) => !nonPolicyReviewStatement(item, diagnostics, unused));
    if (nonPolicyReviewStatement(value, diagnostics, unused)) return { type: "EmptyStatement" };
    return typeof value === "bigint" ? { bigint: value.toString() } : value;
  });
}

function changedReviewSpans(diff: string, before: string, after: string, spans: (source: string) => ReviewSourceSpan[]): boolean {
  const oldSpans = spans(before);
  const newSpans = spans(after);
  const intersects = (selected: ReviewSourceSpan[], start: number, count: number) =>
    count > 0 && selected.some((span) => span.start < start + count && start <= span.end);
  const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].filter((hunk) =>
    intersects(oldSpans, Number(hunk[1]), Number(hunk[2] ?? "1")) ||
    intersects(newSpans, Number(hunk[3]), Number(hunk[4] ?? "1")));
  if (hunks.length === 0) return false;
  const oldLines = runtimeReviewLines(before);
  const newLines = runtimeReviewLines(after);
  const inHunk = (lines: ReviewToken[][], selected: ReviewSourceSpan[], start: number, count: number) => {
    const tokens = new Set(lines.slice(start - 1, start - 1 + count).flatMap((line, offset) => {
      const at = start + offset;
      return selected.some((span) => span.start <= at && at <= span.end) ? line : [];
    }));
    return JSON.stringify([...tokens]);
  };
  for (const hunk of hunks) {
    const oldCode = inHunk(oldLines, oldSpans, Number(hunk[1]), Number(hunk[2] ?? "1"));
    const newCode = inHunk(newLines, newSpans, Number(hunk[3]), Number(hunk[4] ?? "1"));
    if (oldCode !== newCode) {
      const oldShape = runtimeReviewShape(before, oldSpans);
      return oldShape === undefined || oldShape !== runtimeReviewShape(after, newSpans);
    }
  }
  return false;
}

type ReviewDependency = { path: string; symbol: string };

function reviewImportedBindings(path: string, source: string, used: ReadonlySet<string>): ReviewDependency[] {
  const lines = source.split("\n");
  const dependencies: ReviewDependency[] = [];
  for (const unit of topLevelUnits(source) ?? mappedReviewUnits(source)) {
    if (!unit.imports) continue;
    const statement = stripComments(lines.slice(unit.start - 1, unit.end).join("\n"));
    const [importedPath] = relativeReviewModules(path, statement);
    if (importedPath === undefined) continue;
    const named = /^\s*import\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]+)\}/.exec(statement)?.[1];
    for (const specifier of named?.split(",") ?? []) {
      const binding = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(specifier.trim());
      if (binding && used.has(binding[2] ?? binding[1])) {
        dependencies.push({ path: importedPath, symbol: binding[1] });
      }
    }
  }
  return dependencies;
}

function signatureImports(path: string, source: string, signature: readonly string[]): ReviewDependency[] {
  const lines = source.split("\n");
  const reasonCode = reviewSignatureSpans(source, signature)
    .map(({ start, end }) => lines.slice(start - 1, end).join("\n")).join("\n");
  const reasonWords = new Set(maskLiterals(stripComments(reasonCode)).match(/[A-Za-z_$][\w$]*/g) ?? []);
  return reviewImportedBindings(path, source, reasonWords);
}

/** A setup refusal is logged in the catch, while the failing calls are in the try. */
function setupSignatureAttempts(source: string, signature: readonly string[]) {
  const clean = stripComments(source, { keepLines: true });
  const lines = clean.split("\n");
  recordedReviewReasonSpans(clean, lines);
  const contexts = new Map<number, { start: number; catchStart: number; end: number }>();
  for (const [index, line] of lines.entries()) {
    if (!textEmitsReviewSignature(line, signature, "either")) continue;
    let start = -1;
    for (let before = index - 1; before >= 0; before--) {
      if (/^\s*try\s*\{\s*$/.test(lines[before]!)) { start = before; break; }
    }
    if (start < 0) continue;
    const catchIndex = lines.findIndex((candidate, candidateIndex) => candidateIndex > start &&
      /^\s*}\s*catch\s*\(/.test(candidate));
    if (catchIndex < 0) continue;
    let end = catchIndex;
    const catchIndent = lines[catchIndex]!.length - lines[catchIndex]!.trimStart().length;
    for (let after = catchIndex + 1; after < lines.length; after++) {
      end = after;
      if (lines[after]!.trim() === "}" && lines[after]!.length - lines[after]!.trimStart().length === catchIndent) break;
    }
    if (index >= catchIndex && index <= end) contexts.set(start, { start: start + 1, catchStart: catchIndex + 1, end: end + 1 });
  }
  return [...contexts.values()];
}

function setupSignatureImports(path: string, source: string, signature: readonly string[]): ReviewDependency[] {
  const lines = source.split("\n");
  const contexts = setupSignatureAttempts(source, signature).map(({ start, end }) => lines.slice(start - 1, end).join("\n"));
  const words = new Set(maskLiterals(stripComments(contexts.join("\n"))).match(/[A-Za-z_$][\w$]*/g) ?? []);
  return reviewImportedBindings(path, source, words);
}

function runTaskClassifierSpans(source: string): ReviewSourceSpan[] {
  const reviewPath = reviewPathSpans(source);
  if (!("spans" in reviewPath)) return [];
  const units = topLevelUnits(source) ?? [];
  const clean = stripComments(source, { keepLines: true });
  const lines = clean.split("\n");
  const bindings = new Set<string>();
  for (const unit of units) {
    if (!unit.imports) continue;
    const statement = lines.slice(unit.start - 1, unit.end).join("\n");
    if (!relativeReviewModules(REVIEW_RUN_TASK, statement).includes(REVIEW_OUTCOME_CLASSIFIER)) continue;
    // Select the runtime classifier binding itself. Type imports and other replay helpers
    // can be referenced by review code without ever calling the outcome classifier.
    const named = /^\s*import\s*\{([^}]+)\}/.exec(statement)?.[1];
    for (const specifier of named?.split(",") ?? []) {
      const binding = /^classifyReviewOutcome(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(specifier.trim());
      if (binding) bindings.add(binding[1] ?? "classifyReviewOutcome");
    }
  }
  if (bindings.size === 0) return [];
  const code = maskLiterals(clean).split("\n");
  return units.filter((unit) => {
    if (unit.imports || !reviewPath.spans.some(([from, to]) => unit.start <= to && unit.end >= from)) return false;
    const body = code.slice(unit.start - 1, unit.end).join("\n");
    return [...body.matchAll(/(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*\(/g)].some((call) => bindings.has(call[1]));
  });
}

async function reviewSignaturePaths(git: GitText, sha: string, signature: readonly string[]) {
  // The installed policy also recognizes ledger reasons from trees that predate the classifier's extraction.
  const historical = await reviewerSourceAt(git, sha, REVIEW_OUTCOME_CLASSIFIER);
  const policy = historical ?? readOptional(fileURLToPath(import.meta.resolve(`#${REVIEW_OUTCOME_CLASSIFIER}`)));
  const paths = new Set<string>();
  const emitters = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  let classifierScope: SemanticClassifierScope | undefined;
  const pending: ReviewDependency[] = [];
  const addDependency = ({ path, symbol }: ReviewDependency) => {
    const roots = dependencies.get(path) ?? new Set<string>();
    if (roots.has(symbol)) return;
    roots.add(symbol);
    dependencies.set(path, roots);
    pending.push({ path, symbol });
  };
  if (policy === undefined) return { paths, emitters, dependencies, classifierScope };
  const sources = [[REVIEW_OUTCOME_CLASSIFIER, policy] as const, ...await Promise.all(
    relativeReviewModules(REVIEW_OUTCOME_CLASSIFIER, policy).map(async (path) => [path, await reviewerSourceAt(git, sha, path)] as const),
  )];
  let importedEmitter = false;
  for (const [path, raw] of sources) {
    if (raw === undefined) continue;
    await yieldReviewTurn();
    const source = stripComments(raw);
    if (!emitsReviewSignature(source, signature)) continue;
    (historical === undefined ? paths : emitters).add(path);
    const imports = signatureImports(path, raw, signature);
    for (const imported of imports) addDependency(imported);
    if (path === REVIEW_OUTCOME_CLASSIFIER) continue;
    importedEmitter = true;
    if (path === REQUIRED_SEMANTIC_POLICY && historical !== undefined) {
      classifierScope = emitsReviewSignature(source, signature, "literal") ? "verdicts" : "outcome";
    }
    // The interpolated outcome reason is selected before the policy examines the verdicts.
    if (emitsReviewSignature(source, signature, "literal")) {
      addDependency({ path: REVIEW_HELPERS, symbol: "parseReviewerVerdicts" });
      addDependency({ path: REVIEW_HELPERS, symbol: "parseReviewerUnable" });
    }
    // Templated refusals use the worker outcome before the policy looks at verdicts.
    if (emitsReviewSignature(source, signature, "template")) addDependency({ path: REVIEW_HELPERS, symbol: "reviewerOutcome" });
  }
  if (classifierScope !== undefined) emitters.add(REVIEW_OUTCOME_CLASSIFIER);
  else if (importedEmitter) paths.add(REVIEW_OUTCOME_CLASSIFIER);
  if (signature.includes(DOWNGRADE_UNCLASSIFIED)) addDependency({ path: REVIEW_HELPERS, symbol: "classifyDowngrade" });
  if (paths.has(REVIEW_OUTCOME_CLASSIFIER) || emitters.has(REVIEW_OUTCOME_CLASSIFIER) || signature.includes(DOWNGRADE_UNCLASSIFIED)) {
    // The classifier imports a large review library, but a registry edit there cannot change
    // setup admission or verdict parsing. Require evidence at the actual call or emitting site.
    paths.delete(REVIEW_HELPERS);
    const command = await reviewerSourceAt(git, sha, REVIEW_COMMAND);
    if (command !== undefined && classifierScope !== undefined) {
      emitters.add(REVIEW_COMMAND);
      const { inputs } = commandPolicyEvidence(command, classifierScope);
      for (const imported of reviewImportedBindings(REVIEW_COMMAND, command, inputs)) addDependency(imported);
    }
    if (command !== undefined) {
      const { spans, inputs } = commandFailureEvidence(command, signature);
      if (spans.length > 0) emitters.add(REVIEW_COMMAND);
      for (const imported of reviewImportedBindings(REVIEW_COMMAND, command, inputs)) addDependency(imported);
    }
    if (command !== undefined && emitsReviewSignature(stripComments(command), signature)) {
      emitters.add(REVIEW_COMMAND);
      for (const imported of setupSignatureImports(REVIEW_COMMAND, command, signature)) addDependency(imported);
    }
    // The outcome table is also consumed directly by run-task's review path. A signature in that
    // table can be emitted there even when its source spelling is only the table's returned reason.
    // Keep run-task scoped to code its own review-path scanner can reach; unrelated declarations
    // and imports in this large file must not become blame candidates.
    const runTask = await reviewerSourceAt(git, sha, REVIEW_RUN_TASK);
    if (runTask !== undefined && (runTaskClassifierSpans(runTask).length > 0 ||
        emitsReviewSignature(stripComments(runTask), signature))) emitters.add(REVIEW_RUN_TASK);
  }
  const sourcesByPath = new Map<string, string | undefined>(sources);
  for (const { path, symbol } of pending) {
    if (!sourcesByPath.has(path)) sourcesByPath.set(path, await reviewerSourceAt(git, sha, path));
    const source = sourcesByPath.get(path);
    if (source === undefined) continue;
    await yieldReviewTurn();
    const reached = reviewDeclarationUnits(source, new Set([symbol]));
    const used = new Set(reached.filter((unit) => !unit.imports).flatMap((unit) => [...unit.refs]));
    for (const imported of reviewImportedBindings(path, source, used)) addDependency(imported);
  }
  return { paths, emitters, dependencies, classifierScope };
}

/** The lexical splitter can reject valid TypeScript. Recover the original declaration
 * ranges through the compiler's source map so an unrelated construct can't hide a binding. */
function mappedReviewUnits(source: string): NonNullable<ReturnType<typeof topLevelUnits>> {
  const parsed = parseMappedReview(source);
  if (parsed === undefined) return [];
  return parsed.tree.body.flatMap((node) => {
    const span = mappedReviewSpan(parsed.map, node);
    if (span === undefined) return [];
    const declarations = topLevelUnits(parsed.code.slice(node.start, node.end)) ?? [];
    return declarations.map((unit) => ({ ...unit, ...span }));
  });
}

function reviewDeclarationUnits(source: string, roots: ReadonlySet<string>) {
  const units = topLevelUnits(source) ?? mappedReviewUnits(source);
  const reached = new Set(roots);
  const selected = new Set<(typeof units)[number]>();
  for (let size = -1; size !== reached.size;) {
    size = reached.size;
    for (const unit of units) {
      if (selected.has(unit) || unit.names === undefined || !unit.names.some((name) => reached.has(name))) continue;
      selected.add(unit);
      if (!unit.imports) for (const ref of unit.refs) reached.add(ref);
    }
  }
  return [...selected];
}

/** The classifier has a dedicated policy call between setup refusal and publication. A
 *  worker failure is decided before the policy uses the verdict-parser arguments. */
function classifierPolicySpans(source: string, scope: SemanticClassifierScope): ReviewSourceSpan[] {
  const lines = stripComments(source, { keepLines: true }).split("\n");
  const units = topLevelUnits(source) ?? [];
  const imports = units.filter((unit) => unit.imports && unit.names?.some((name) => name === "requiredSemanticRefusal" ||
    (scope === "verdicts" && (name === "parseReviewerVerdicts" || name === "parseReviewerUnable"))));
  const inputs = scope === "verdicts" ? [...imports, ...reviewDeclarationUnits(source, new Set(["recordedReviewVerdictLines"]))] : imports;
  const classifier = units.find((unit) => !unit.imports && unit.names?.includes("classifyReviewOutcome"));
  if (classifier === undefined) return inputs;
  const body = lines.slice(classifier.start - 1, classifier.end);
  const call = body.findIndex((line) => /\brequiredSemanticRefusal\s*\(\s*\{/.test(line));
  if (call < 0) return [...inputs, classifier];
  const guard = body.slice(0, call).findLastIndex((line) => /^\s*if\s*\(/.test(line));
  const output = body.findIndex((line, index) => index > call && /\breturn\s*\{[^}]*\breason\b/.test(line));
  if (output < 0) return [...inputs, classifier];
  const first = guard < 0 ? call : guard;
  return [...inputs, ...body.slice(first, output + 1).flatMap((line, offset) => {
    if (scope === "outcome" && /^\s*(?:verdicts|unable):/.test(line)) return [];
    const at = classifier.start + first + offset;
    return [{ start: at, end: at }];
  })];
}

type CommandFailureEvidence = { spans: ReviewSourceSpan[]; inputs: Set<string> };

function reviewExpressionNames(source: string, node: Node): string[] {
  return maskLiterals(source.slice(node.start, node.end)).match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? [];
}

function reviewCommandMetadataEvidence(
  parsed: NonNullable<ReturnType<typeof parseMappedReview>>, evidence: CommandFailureEvidence, reason: string,
): void {
  const refusal = reviewLogStatements(parsed.tree, parsed.map).find(({ node, event }) => event === SETUP_REFUSAL_EVENT &&
    textEmitsReviewSignature(parsed.code.slice(node.start, node.end), [reason], "literal"));
  if (refusal === undefined) return;
  const owner = parsed.tree.body.find((node) => node.start <= refusal.node.start && node.end >= refusal.node.end);
  if (owner === undefined) return;
  const assignments = new Map<string, { node: Node; value: AnyNode; guards: readonly Node[] }[]>();
  const needed = new Set(["taskRisk", "taskBudgetUsd", "headTaskResolved", "resolverDivergence"]);
  const record = (name: string, node: Node, value: AnyNode, guards: readonly Node[]) => {
    const writes = assignments.get(name) ?? [];
    writes.push({ node, value, guards });
    assignments.set(name, writes);
  };
  const visit = (node: AnyNode, guards: readonly Node[]) => {
    if (node.start >= refusal.node.start) return;
    if (node.type === "IfStatement" && node.end >= refusal.node.end) {
      for (const name of reviewExpressionNames(parsed.code, node.test)) needed.add(name);
    }
    const branch = node.type === "IfStatement" ? [...guards, node.test] : guards;
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init != null) {
      record(node.id.name, node, node.init, guards);
    }
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier") record(node.left.name, node, node.right, guards);
    for (const child of reviewAstChildren(node)) visit(child, branch);
  };
  visit(owner, []);
  // Follow the refusal guard to the classifier input. Its shared replay object
  // also holds verdict fields that the metadata decision never reads.
  const metadataFields = new Set(["required_semantic", "plan_only", "untasked", "head_task_resolved",
    "own_task_record_missing", "risk_present", "budget_present"]);
  const add = (node: Node, value: Node) => {
    const span = mappedReviewSpan(parsed.map, node);
    if (span !== undefined) evidence.spans.push(span);
    for (const binding of reviewExpressionNames(parsed.code, value)) {
      needed.add(binding);
      evidence.inputs.add(binding);
    }
  };
  const recordedGuards = new Set<Node>();
  for (const name of needed) {
    for (const { node, value, guards } of assignments.get(name) ?? []) {
      // A write and the control flow that admits it both determine the classifier input.
      for (const guard of guards) {
        if (recordedGuards.has(guard)) continue;
        recordedGuards.add(guard);
        add(guard, guard);
      }
      const fields = value.type === "ObjectExpression" ? value.properties
        .filter((property) => property.type === "Property")
        .filter((property) => metadataFields.has(
          reviewPropertyKey(property.key, property.computed, { bindings: new Map() }) ?? "")) : [];
      if (value.type !== "ObjectExpression" || fields.length === 0) {
        add(node, value);
        continue;
      }
      for (const field of fields) add(field, field.value);
      for (const property of value.properties) {
        if (property.type === "SpreadElement") add(property, property.argument);
      }
    }
  }
}

function reviewCommandSpawnEvidence(
  parsed: NonNullable<ReturnType<typeof parseMappedReview>>, evidence: CommandFailureEvidence,
): void {
  const marksSpawnFailure = (node: AnyNode): boolean =>
    (node.type === "AssignmentExpression" && node.left.type === "Identifier" && node.left.name === "reviewerSpawnFailed") ||
    (!reviewFunction(node) && reviewAstChildren(node).some(marksSpawnFailure));
  // Verdict parsing runs after a worker starts. Inspect the acquisition calls so
  // changing how the completed worker's text is interpreted cannot explain a spawn error.
  const acquisitionCalls = new Set(["withTempDir", "materializeReviewerSnapshot", "reviewerSpawnWorker", "spawnWorker", "assertReviewerSnapshotIntegrity"]);
  const collectCalls = (node: AnyNode) => {
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && acquisitionCalls.has(node.callee.name)) {
      evidence.inputs.add(node.callee.name);
      const affected = node.callee.name === "withTempDir"
        ? [node.callee, ...node.arguments.filter((argument) => !reviewFunction(argument))]
        : [node];
      for (const part of affected) {
        const span = mappedReviewSpan(parsed.map, part);
        if (span !== undefined) evidence.spans.push(span);
      }
    }
    for (const child of reviewAstChildren(node)) collectCalls(child);
  };
  const firstSpawn = (node: AnyNode): Node | undefined => {
    if (node.type === "CallExpression" && node.callee.type === "Identifier" &&
        /^(?:reviewerSpawnWorker|spawnWorker)$/.test(node.callee.name)) return node.callee;
    for (const child of reviewAstChildren(node)) {
      const spawn = firstSpawn(child);
      if (spawn !== undefined) return spawn;
    }
    return undefined;
  };
  const visit = (node: AnyNode) => {
    if (node.type === "TryStatement" && node.handler != null && marksSpawnFailure(node.handler.body)) {
      const scope = mappedReviewSpan(parsed.map, node.block);
      const spawn = firstSpawn(node.block);
      const boundary = spawn === undefined ? undefined : mappedReviewSpan(parsed.map, spawn)?.start;
      const last = boundary === undefined ? scope?.end : boundary - 1;
      if (scope !== undefined && last !== undefined && scope.start <= last) evidence.spans.push({ start: scope.start, end: last });
      collectCalls(node.block);
    }
    for (const child of reviewAstChildren(node)) visit(child);
  };
  visit(parsed.tree);
}

function reviewCommandDowngradeEvidence(
  parsed: NonNullable<ReturnType<typeof parseMappedReview>>, evidence: CommandFailureEvidence,
): void {
  const add = (node: Node) => {
    const span = mappedReviewSpan(parsed.map, node);
    if (span !== undefined) evidence.spans.push(span);
    for (const name of reviewExpressionNames(parsed.code, node)) evidence.inputs.add(name);
  };
  const visit = (node: AnyNode, guard?: Node) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.id.name === "downgradeUnclassified") add(node);
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier" && node.left.name === "replayInput" &&
        node.right.type === "ObjectExpression" && node.right.properties.some((property) =>
          property.type === "Property" && (property.key.type === "Identifier" || property.key.type === "Literal") &&
          /^(?:downgrade_unclassified|downgrade_unclassified_withheld)$/.test(property.key.type === "Identifier" ? property.key.name : String(property.key.value)))) {
      add(node);
      if (guard !== undefined) add(guard);
    }
    const condition = node.type === "IfStatement" ? node.test : reviewFunction(node) ? undefined : guard;
    for (const child of reviewAstChildren(node)) visit(child, condition);
  };
  visit(parsed.tree);
}

function commandFailureEvidence(source: string, signature: readonly string[]): CommandFailureEvidence {
  const metadataReason = "head-task-metadata-unavailable";
  const metadata = signature.includes(metadataReason);
  const spawn = signature.includes("required-semantic-spawn_error");
  const downgrade = signature.includes(DOWNGRADE_UNCLASSIFIED);
  const evidence: CommandFailureEvidence = { spans: [], inputs: new Set() };
  if (!metadata && !spawn && !downgrade) return evidence;
  const parsed = parseMappedReview(source);
  if (parsed === undefined) return evidence;
  if (metadata) reviewCommandMetadataEvidence(parsed, evidence, metadataReason);
  if (spawn) reviewCommandSpawnEvidence(parsed, evidence);
  if (downgrade) reviewCommandDowngradeEvidence(parsed, evidence);
  if (evidence.spans.length === 0) return evidence;
  const declarations = (topLevelUnits(source) ?? mappedReviewUnits(source))
    .filter((unit) => !unit.imports && unit.names?.some((name) => evidence.inputs.has(name)));
  for (const unit of declarations) {
    evidence.spans.push(unit);
    for (const reference of unit.refs) evidence.inputs.add(reference);
  }
  return evidence;
}

/** A verdict depends on the prompt passed to the worker that produced its transcript. */
function commandVerdictPromptEvidence(source: string, evidence: CommandFailureEvidence): void {
  const parsed = parseMappedReview(source);
  if (parsed === undefined) return;
  const { tree, map } = parsed;
  const reached = [...evidence.spans];
  const root: ReviewReturnScope = { bindings: new Map() };
  const seen = new Set<Node>();
  const trace = (node: AnyNode, scope: ReviewReturnScope): void => {
    if (seen.has(node)) return;
    seen.add(node);
    if (node.type === "Identifier") {
      const binding = reviewReturnBinding(scope, node.name);
      if (binding === undefined) {
        const owner = reviewBindingOwner(scope, node.name);
        if (owner?.parent === root) evidence.inputs.add(node.name);
        return;
      }
      const span = mappedReviewSpan(map, binding.value);
      if (span !== undefined) evidence.spans.push(span);
      trace(binding.value, binding.owner);
      return;
    }
    // The prompt expression covers the arguments at the call site. Follow the
    // builder itself without treating its entire input object as imported roots.
    if (node.type === "CallExpression") {
      trace(node.callee, scope);
      return;
    }
    for (const child of reviewAstChildren(node)) trace(child, scope);
  };
  const visit = (node: AnyNode, scope: ReviewReturnScope): void => {
    const nested = reviewReturnScope(node, scope);
    if (node.type === "CallExpression" && node.callee.type === "Identifier" &&
        /^(?:reviewerSpawnWorker|spawnWorker)$/.test(node.callee.name) && node.arguments[0]?.type === "ObjectExpression") {
      const span = mappedReviewSpan(map, node.callee);
      if (span !== undefined && reached.some(({ start, end }) => start <= span.start && span.start <= end)) {
        for (const property of node.arguments[0].properties) {
          if (property.type === "Property" && reviewPropertyKey(property.key, property.computed, nested) === "prompt") {
            trace(property.value, nested);
          }
        }
      }
    }
    for (const child of reviewAstChildren(node)) visit(child, nested);
  };
  visit(tree, root);
}

/** The command records the classifier's dynamic reason after enriching the worker input. */
function commandPolicyEvidence(source: string, scope: SemanticClassifierScope): { spans: ReviewSourceSpan[]; inputs: Set<string> } {
  const lines = stripComments(source, { keepLines: true }).split("\n");
  const importedInputs = new Set<string>();
  const empty = { spans: [], inputs: importedInputs };
  const inputs = lines.findIndex((line) => /\breplayInput\s*=\s*\{.*\bstage:\s*["']semantic["']/.test(line));
  if (inputs < 0) return empty;
  const classifier = lines.findIndex((line, index) => index > inputs && /\bclassifyReviewOutcome\s*\(\s*replayInput\s*\)/.test(line));
  if (classifier < 0) return empty;
  const recorded = lines.findIndex((line, index) => index > classifier && /\blog\s*\(\s*["']review\.semantic_incomplete["']/.test(line));
  if (recorded < 0) return empty;
  const spans = lines.slice(inputs, recorded + 1).flatMap((line, offset) => {
    if (scope === "outcome" && /^\s*verdict_lines:/.test(line)) return [];
    const at = inputs + offset + 1;
    return [{ start: at, end: at }];
  });
  const inputFields = lines.slice(inputs, classifier).join("\n");
  const verdictInputs = scope === "verdicts"
    ? /\bverdict_lines:\s*(?:([A-Za-z_$][\w$]*)\s*\?\?\s*)?recordedReviewVerdictLines\s*\(\s*([A-Za-z_$][\w$]*)/.exec(inputFields)
    : null;
  const inputBinding = scope === "outcome" ? /\breviewer_outcome:\s*([A-Za-z_$][\w$]*)/.exec(inputFields)?.[1] : verdictInputs?.[2];
  if (inputBinding === undefined) return { spans, inputs: importedInputs };
  const owner = (topLevelUnits(source) ?? []).find((unit) => unit.start <= inputs + 1 && unit.end >= classifier + 1);
  if (owner === undefined) return { spans, inputs: importedInputs };
  const code = maskLiterals(lines.slice(owner.start - 1, inputs).join("\n")).split("\n");
  const used = new Set([inputBinding]);
  // Follow the settled lines when present and the original transcript used by the fallback.
  const settledLinesBinding = verdictInputs?.[1];
  if (settledLinesBinding !== undefined) used.add(settledLinesBinding);
  const transcriptValues = scope === "verdicts" ? new Set([inputBinding]) : new Set<string>();
  for (let index = code.length - 1; index >= 0; index--) {
    const assignment = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=(?!=|>)(.*)$/.exec(code[index]!);
    if (assignment === null || !used.has(assignment[1])) continue;
    // The no-criteria override applies before a worker is attempted. The call's arguments
    // still determine the outcome of a worker that was launched.
    const workerCall = scope === "outcome" && assignment[1] === inputBinding && /^\s*(?:\w+\s*\?\s*NO_CRITERIA_REVIEWER_OUTCOME\s*:\s*)?reviewerOutcome\s*\(\s*\{\s*$/.test(assignment[2]);
    let end = index;
    let expression = assignment[2];
    let depth = 0;
    for (;;) {
      const part = end === index ? expression : code[end]!;
      depth += (part.match(/[({\[]/g)?.length ?? 0) - (part.match(/[)}\]]/g)?.length ?? 0);
      if (depth <= 0 && !/(?:&&|\|\||\?|:)\s*$/.test(part)) break;
      if (++end >= code.length) break;
      expression += "\n" + code[end];
    }
    const first = workerCall && end > index ? index + 1 : index;
    const input = first === index ? expression : expression.slice(expression.indexOf("\n") + 1);
    if (transcriptValues.has(assignment[1])) {
      for (const [, producer] of input.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) importedInputs.add(producer);
      const alias = /^\s*([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(input)?.[1];
      if (alias !== undefined) { transcriptValues.add(alias); importedInputs.add(alias); }
    }
    for (const word of input.match(/[A-Za-z_$][\w$]*/g) ?? []) used.add(word);
    spans.push({ start: owner.start + first, end: owner.start + Math.min(end, code.length - 1) });
  }
  const evidence = { spans, inputs: importedInputs };
  if (scope === "verdicts") commandVerdictPromptEvidence(source, evidence);
  return evidence;
}

/** A fixed return for another outcome still controls reachability. Its predicate matters,
 *  as do computed returns, but changing one unrelated return literal to another does not. */
function reviewerOutcomeEvidence(source: string, signature: readonly string[]): string | undefined {
  const unit = (topLevelUnits(source) ?? []).find((candidate) => !candidate.imports && candidate.names?.includes("reviewerOutcome"));
  if (unit === undefined) return undefined;
  const outcomes = signature.map((reason) => reason === "required-semantic-incomplete-verdicts" ? "success"
    : reason.replace(/^required-semantic-/, ""));
  const body = stripComments(source, { keepLines: true }).split("\n").slice(unit.start - 1, unit.end);
  return body.map((line) => line.trim().replace(/\breturn\s+["']([\w-]+)["'];?\s*$/, (statement, value: string) =>
    outcomes.includes(value) ? statement : "return")).filter(Boolean).join("\n");
}

function policyBodyBindings(source: string): string[] {
  const first = parseMappedReview(source)?.tree.body[0];
  const statement = first?.type === "ExportNamedDeclaration" ? first.declaration : first;
  const declaration = statement?.type === "VariableDeclaration" ? statement.declarations[0]?.init : statement;
  if (declaration == null || !reviewFunction(declaration)) return [];
  const parameters = declaration.params.flatMap(reviewBindingNames);
  if (declaration.body.type !== "BlockStatement") return parameters;
  const locals = reviewReturnScope(declaration.body, { bindings: new Map() });
  return [...parameters, ...locals.bindings.keys()];
}

function semanticPolicyEmitterSpans(source: string, signature: readonly string[]): ReviewSourceSpan[] {
  const lines = stripComments(source, { keepLines: true }).split("\n");
  const constants = new Map(lines.flatMap((line, index) => {
    const constant = /^(?:export\s+)?const\s+(\w+)\s*=\s*["']([\w-]+)["'];/.exec(line);
    return constant === null ? [] : [[constant[1], { value: constant[2], start: index + 1, end: index + 1 }] as const];
  }));
  const spans: ReviewSourceSpan[] = [];
  const references = new Set<string>();
  const emitters = new Set<number>();
  const refusals = reviewSignatureSpans(source, signature);
  const literalRefusals = signature.map((reason) => [reason, reviewSignatureSpans(source, [reason], false, "literal")] as const);
  for (const unit of topLevelUnits(source) ?? mappedReviewUnits(source)) {
    if (unit.imports) continue;
    const body = lines.slice(unit.start - 1, unit.end);
    const code = body.join("\n");
    const contains = ({ start, end }: ReviewSourceSpan) => unit.start <= start && unit.end >= end;
    const endOfRefusal = refusals.findLast(contains)?.end;
    if (endOfRefusal === undefined) continue;
    emitters.add(unit.start);
    const end = endOfRefusal - unit.start + 1;
    // Include earlier input preparation and gates. A branch that returns only for a
    // different outcome cannot affect the requested interpolated refusal.
    const template = code.match(/\breturn\s+`([\w-]+)\$\{([\w.]+)\}`/);
    const literalSpans = literalRefusals.flatMap(([reason, matches]) => {
      const first = matches.find(contains);
      return first === undefined ? [] : [{ reason, start: first.start }];
    });
    const literals = literalSpans.map(({ reason }) => reason);
    const outcomes = new Set(template === null ? [] : signature.filter((reason) => reason.startsWith(template[1]) &&
      reason.length > template[1].length && !literals.includes(reason)).map((reason) => reason.slice(template[1].length)));
    // Zero-criteria reviews were split out of the unattempted outcome at the calling site.
    if (outcomes.has("not_attempted")) outcomes.add(NO_CRITERIA_REVIEWER_OUTCOME);
    if (template !== null && literals.length > 0) {
      // The outcome filter before the literal rule leaves one outcome that can reach it.
      // If the guard is absent or its shape has changed, keep the earlier branches as evidence.
      const literal = Math.min(...literalSpans.map(({ start }) => start));
      const prior = body.slice(0, literal - unit.start).join("\n");
      const gate = [...prior.matchAll(/^  if \(([\w.]+) !== ["']([\w-]+)["']\) return `([\w-]+)\$\{([\w.]+)\}`;$/gm)]
        .find((match) => match[1] === template[2] && match[4] === template[2]);
      if (gate === undefined) outcomes.clear();
      else outcomes.add(gate[2]);
    }
    const localNames = new Set([...(unit.names ?? []), ...policyBodyBindings(code)]);
    for (const [offset, line] of body.slice(0, end).entries()) {
      if (line.trim() === "") continue;
      if (literals.length === 0 && /^\s*(?:verdicts|unable)\??:/.test(line)) continue;
      const bypass = /^\s*if\s*\(\s*([\w.]+)\s*===\s*(?:(\w+)|["']([\w-]+)["'])(?:\s*&&[^|;]*)?\)\s*return\s+undefined;\s*$/.exec(line);
      if (outcomes.size > 0 && bypass !== null && bypass[1] === template?.[2]) {
        const constant = constants.get(bypass[2]);
        const value = bypass[3] ?? constant?.value;
        if (value !== undefined && !outcomes.has(value)) continue;
        if (constant !== undefined) spans.push(constant);
      }
      for (const reference of maskLiterals(line).match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? []) {
        if (!localNames.has(reference)) references.add(reference);
      }
      const at = unit.start + offset;
      spans.push({ start: at, end: at });
    }
  }
  // Follow module-level inputs from the relevant lines, after excluding bypasses
  // that return only for different outcomes.
  return [...spans, ...reviewDeclarationUnits(source, references).filter((unit) => !emitters.has(unit.start))];
}

function directReviewEmitterSpans(path: string, source: string, signature: readonly string[]): ReviewSourceSpan[] {
  if (path === REVIEW_RUN_TASK) return [
    ...runTaskClassifierSpans(source),
    ...runTaskLiteralEmitterSpans(source, signature),
  ];
  if (path === REQUIRED_SEMANTIC_POLICY) return semanticPolicyEmitterSpans(source, signature);
  const spans = reviewSignatureSpans(source, signature, path !== REVIEW_HELPERS);
  if (path === REVIEW_COMMAND) {
    spans.push(...commandFailureEvidence(source, signature).spans);
    for (const { start, catchStart } of setupSignatureAttempts(source, signature)) spans.push({ start, end: catchStart - 1 });
  }
  return spans;
}

/** A legacy run-task refusal can be emitted directly from a guard over metadata defaults. Include
 *  only the local declarations feeding that guard so a change to those inputs reaches the refusal. */
function runTaskLiteralEmitterSpans(source: string, signature: readonly string[]): ReviewSourceSpan[] {
  const lines = stripComments(source, { keepLines: true }).split("\n");
  const units = topLevelUnits(source) ?? [];
  const spans = reviewSignatureSpans(source, signature);
  const result = [...spans];
  for (const span of spans) {
    const owner = units.find((unit) => !unit.imports && unit.start <= span.start && unit.end >= span.end);
    if (owner === undefined) continue;
    const names = new Set(maskLiterals(lines.slice(span.start - 1, span.end).join("\n"))
      .match(/[A-Za-z_$][\w$]*/g) ?? []);
    for (let changed = true; changed;) {
      changed = false;
      for (let index = owner.end - 1; index >= owner.start - 1; index--) {
        const assignment = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(lines[index]!);
        if (!assignment || !names.has(assignment[1]!)) continue;
        const lineSpan = { start: index + 1, end: index + 1 };
        if (!result.some((candidate) => candidate.start === lineSpan.start && candidate.end === lineSpan.end)) {
          result.push(lineSpan);
          changed = true;
        }
        const rhs = lines[index]!.slice(assignment[0].length);
        for (const word of maskLiterals(rhs).match(/[A-Za-z_$][\w$]*/g) ?? []) names.add(word);
      }
    }
  }
  return result;
}

/** The first first-parent commit whose diff reaches an emitter of the regression's signature. */
export async function findOffendingMerge(
  git: GitText, healthySha: string, regressedSha: string, signature: readonly string[],
): Promise<OffendingMerge | undefined> {
  return reviewSyntaxCache.run(new Map(), () => scanOffendingMerges(git, healthySha, regressedSha, signature));
}

async function scanOffendingMerges(
  git: GitText, healthySha: string, regressedSha: string, signature: readonly string[],
): Promise<OffendingMerge | undefined> {
  const commits = (await git(["rev-list", "--first-parent", "--reverse", `${healthySha}..${regressedSha}`])).split("\n").map((s) => s.trim()).filter(Boolean);
  if (commits.length === 0 || signature.length === 0) return undefined;
  const { paths: reached, emitters, dependencies, classifierScope } = await reviewSignaturePaths(git, regressedSha, signature);
  for (const sha of commits) {
    const parent = `${sha}^1`;
    const paths = (await git(["diff", "--name-only", parent, sha])).split("\n").map((s) => s.trim()).filter(Boolean);
    const material = paths.filter((path) => path !== "src/run-task.ts" && reached.has(path));
    for (const path of paths.filter((candidate) => (emitters.has(candidate) || dependencies.has(candidate)) &&
      (!reached.has(candidate) || candidate === REVIEW_RUN_TASK))) {
      const [diff, before, after] = await Promise.all([
        git(["diff", "-U0", parent, sha, "--", path]),
        reviewerSourceAt(git, parent, path),
        reviewerSourceAt(git, sha, path),
      ]);
      await yieldReviewTurn();
      const roots = new Set(dependencies.get(path));
      if (path === REVIEW_HELPERS && roots.delete("reviewerOutcome") &&
          reviewerOutcomeEvidence(before ?? "", signature) !== reviewerOutcomeEvidence(after ?? "", signature)) {
        material.push(path);
        continue;
      }
      const spans = (source: string): ReviewSourceSpan[] => {
        const direct = emitters.has(path) ? directReviewEmitterSpans(path, source, signature) : [];
        if (path === REVIEW_OUTCOME_CLASSIFIER && classifierScope !== undefined) {
          direct.push(...classifierPolicySpans(source, classifierScope));
        }
        if (path === REVIEW_COMMAND && classifierScope !== undefined) {
          direct.push(...commandPolicyEvidence(source, classifierScope).spans);
        }
        return roots.size === 0 ? direct : [...direct, ...reviewDeclarationUnits(source, roots)];
      };
      if (changedReviewSpans(diff, before ?? "", after ?? "", spans)) {
        material.push(path);
      }
    }
    const reason = material.length > 0 ? `touches ${material.join(", ")}` : undefined;
    if (reason === undefined) continue;
    const subject = (await git(["log", "-1", "--format=%s", sha])).trim();
    const pr = /\(#(\d+)\)\s*$/.exec(subject)?.[1] ?? /^Merge pull request #(\d+)/.exec(subject)?.[1];
    return { sha, subject, pr: pr === undefined ? null : Number(pr), reason };
  }
  return undefined;
}

/** A healed reviewer tree: origin/main with the offending merge reverted (or an operator-named fix PR
 *  merged) on top, so its merge-base with origin/main IS origin/main. */
export type HealedTree =
  | { state: "ready"; path: string; sha: string; originMainSha: string; patch: "revert" | "with-pr"; withPr?: number }
  | { state: "empty"; originMainSha: string }
  | { state: "conflict"; originMainSha: string; reason: string; paths: string[]; remembered?: true }
  | { state: "unavailable"; originMainSha: string | null; reason: string };

/** Project a failed healed-tree result into the route's stable ledger/log fields. */
export function reviewerHealedTreeUnavailableFields(healed: Exclude<HealedTree, { state: "ready" | "empty" }>): Record<string, unknown> {
  return {
    state: healed.state,
    reason: healed.reason,
    ...(healed.state === "conflict" ? { conflict_paths: healed.paths, ...(healed.remembered ? { remembered: true } : {}) } : {}),
    origin_main_sha: healed.originMainSha,
  };
}

const HEAL_IDENTITY = ["-c", "user.name=remudero reviewer-heal", "-c", "user.email=reviewer-heal@remudero.invalid"];
const healedMemo = new Map<string, { path: string; sha: string }>();
const healedConflictMemo = new Map<string, { reason: string; paths: string[] }>();

async function healedTreeIsDirectory(path: string): Promise<boolean> {
  // Missing, unreadable and symlink paths all fail the proof required to borrow a healed tree.
  return lstat(path).then((entry) => entry.isDirectory(), () => false);
}

/** Build (or reuse) the healed tree for `offendingSha` at origin/main. Never an old head, never an
 *  engine tree: every route here starts from origin/main. */
export async function buildHealedReviewerTree(
  repoDir: string,
  offendingSha: string,
  /** Cuts (or proves) a clean detached tree at `sha` under `prefix`: the fresh-tree helper. */
  cut: (prefix: string, sha: string) => string | Promise<string>,
  /** Removes a tree this builder cut and could not finish. */
  remove: (tree: string) => void | Promise<void>,
  opts: { withPr?: number } = {},
): Promise<HealedTree> {
  // Every git here is the hardened leaf, off the event loop: the daemon checkout's, and the tree's own.
  const git = gitIn(repoDir);
  const treeGit = (tree: string, args: string[]) => hostWorktreeGitAsync(tree, args);
  let originMainSha: string;
  try {
    await git(["fetch", "--quiet", "origin", "main"]);
    originMainSha = (await git(["rev-parse", "origin/main"])).trim();
  } catch (error) {
    return { state: "unavailable", originMainSha: null, reason: `origin/main unreadable: ${String((error as Error)?.message ?? error)}` };
  }
  const patch = opts.withPr === undefined ? "revert" as const : "with-pr" as const;
  const key = `${patch}:${opts.withPr ?? offendingSha}:${originMainSha}`;
  const knownConflict = healedConflictMemo.get(key);
  if (knownConflict !== undefined) return { state: "conflict", originMainSha, ...knownConflict, remembered: true };
  const known = healedMemo.get(key);
  if (known !== undefined) {
    try {
      const head = (await treeGit(known.path, ["rev-parse", "HEAD"])).trim();
      const parent = (await treeGit(known.path, ["rev-parse", "HEAD^1"])).trim();
      const dirty = (await treeGit(known.path, ["status", "--porcelain", "-uno"])).trim();
      if (head === known.sha && parent === originMainSha && dirty === "" && await healedTreeIsDirectory(known.path)) {
        return { state: "ready", path: known.path, sha: known.sha, originMainSha, patch, ...(opts.withPr === undefined ? {} : { withPr: opts.withPr }) };
      }
    } catch {
      // deliberate: an unreadable cached tree is rebuilt below
    }
    healedMemo.delete(key);
    await Promise.resolve(remove(known.path)).catch(() => undefined /* deliberate: an unremoved tree is reaped with the reviewer's other trees */);
  }
  // A merge commit reverts against its first parent, as findOffendingMerge diffed it; a squash merge has one parent.
  let mainline: string[] = [];
  if (opts.withPr === undefined) {
    try {
      await git(["merge-base", "--is-ancestor", offendingSha, originMainSha]);
      mainline = (await git(["rev-list", "--parents", "-n", "1", offendingSha])).trim().split(/\s+/).length > 2 ? ["-m", "1"] : [];
    } catch {
      return { state: "unavailable", originMainSha, reason: `${offendingSha.slice(0, 12)} is not on origin/main ${originMainSha.slice(0, 12)}` };
    }
  }
  let tree: string;
  try {
    tree = await cut(`healed-${(opts.withPr === undefined ? offendingSha : `pr${opts.withPr}`).slice(0, 12)}`, originMainSha);
  } catch (error) {
    return { state: "unavailable", originMainSha, reason: `healed tree could not be cut: ${String((error as Error)?.message ?? error)}` };
  }
  const missingAfterCut = async (): Promise<HealedTree> => {
    await Promise.resolve().then(() => remove(tree)).catch(() => undefined /* deliberate: the reaper can retry cleanup */);
    return { state: "unavailable", originMainSha, reason: "healed tree missing after cut" };
  };
  if (!await healedTreeIsDirectory(tree)) return missingAfterCut();
  try {
    if (opts.withPr === undefined) {
      await treeGit(tree, [...HEAL_IDENTITY, "revert", "--no-commit", ...mainline, offendingSha]);
      // Already undone on main (a revert PR merged): reverting again stages nothing, so the healed tree IS origin/main.
      const staged = (await treeGit(tree, ["diff", "--cached", "--name-only"])).trim();
      if (staged === "") {
        await treeGit(tree, ["revert", "--abort"]);
        await remove(tree);
        return { state: "empty", originMainSha };
      }
      await treeGit(tree, [...HEAL_IDENTITY, "commit", "--quiet", "--no-verify", "-m", `Revert ${offendingSha.slice(0, 12)} (reviewer-heal, W1-T10269)`]);
    } else {
      await treeGit(tree, ["fetch", "--quiet", "origin", `refs/pull/${opts.withPr}/head`]);
      await treeGit(tree, [...HEAL_IDENTITY, "merge", "--no-ff", "--no-edit", "--no-verify", "FETCH_HEAD"]);
    }
  } catch (error) {
    let paths: string[] = [];
    try {
      paths = (await treeGit(tree, ["diff", "--name-only", "--diff-filter=U"])).split("\n").map((s) => s.trim()).filter(Boolean);
    } catch {
      // deliberate: the conflict stands without its path list
    }
    try {
      await treeGit(tree, opts.withPr === undefined ? ["revert", "--abort"] : ["merge", "--abort"]);
    } catch {
      // deliberate: the tree is removed next either way
    }
    try {
      await remove(tree);
    } catch {
      // deliberate: an unremoved tree is reaped with the reviewer's other trees
    }
    const what = opts.withPr === undefined ? `the revert of ${offendingSha.slice(0, 12)}` : `PR #${opts.withPr}`;
    const reason = `${what} does not apply cleanly on origin/main ${originMainSha.slice(0, 12)}: ${String((error as Error)?.message ?? error).split("\n")[0]}`;
    healedConflictMemo.set(key, { reason, paths });
    return { state: "conflict", originMainSha, paths, reason };
  }
  const sha = (await treeGit(tree, ["rev-parse", "HEAD"])).trim();
  if (!await healedTreeIsDirectory(tree)) return missingAfterCut();
  healedMemo.set(key, { path: tree, sha });
  return { state: "ready", path: tree, sha, originMainSha, patch, ...(opts.withPr === undefined ? {} : { withPr: opts.withPr }) };
}

/** Test seam: forget every healed tree this process built. */
export function resetHealedReviewerTrees(): void {
  healedMemo.clear();
  healedConflictMemo.clear();
  escalatedHealedDeaths.clear();
  unrecordedConflictEscalations.clear();
  orphanSweptStarts.clear();
}

/** W1-T13393 — incidents whose conflict this process escalated while the state file could not record it. */
const unrecordedConflictEscalations = new Set<string>();

/** W1-T14427 — state files this process has swept for closed incidents' open issues since it started. */
const orphanSweptStarts = new Set<string>();

/**
 * W1-T13393 — the review route's record of a healed tree it built, or could not. A conflict or an empty patch is recorded
 * on `state.incident` (its reason, paths and origin/main sha) when that is still this incident, and a ready tree clears
 * it. The first conflict of an incident is escalated, and never again for it: not on a main advance, not after a restart,
 * since the claim is on the state file. When the file cannot be written the claim falls back to this process.
 */
export async function noteHealedTreeOutcome(statePath: string, incident: ReviewerIncident, healed: HealedTree,
  escalation: EscalateDeps<AsyncIssueGateway>, log: ReviewerHealthLog, clock: Pick<Clock, "iso">): Promise<void> {
  if (healed.state === "unavailable") return;
  let escalate = false;
  let recordable = true;
  try {
    escalate = withReviewerHealthStateLock(statePath, () => {
      const state = loadReviewerHealthState(statePath);
      const open = state.incident;
      if (open === null || open.id !== incident.id) return false;
      const before = JSON.stringify([open.healedTree?.state, open.healedTree?.originMainSha, open.conflictEscalatedAt]);
      const at = clock.iso();
      if (healed.state === "ready") delete open.healedTree;
      else open.healedTree = { state: healed.state, originMainSha: healed.originMainSha,
        reason: healed.state === "conflict" ? healed.reason : "origin/main already reverts the blamed merge",
        paths: healed.state === "conflict" ? [...healed.paths] : [], at };
      const claim = healed.state === "conflict" && open.conflictEscalatedAt === undefined;
      if (claim) open.conflictEscalatedAt = at;
      if (JSON.stringify([open.healedTree?.state, open.healedTree?.originMainSha, open.conflictEscalatedAt]) !== before) saveReviewerHealthState(statePath, state);
      return claim;
    });
  } catch (error) {
    log("reviewer.health_unavailable", { phase: "healed-tree-record", incident_id: incident.id, state: healed.state, error: String((error as Error)?.message ?? error) });
    escalate = healed.state === "conflict" && !unrecordedConflictEscalations.has(incident.id);
    if (escalate) unrecordedConflictEscalations.add(incident.id);
    recordable = false;
  }
  if (!escalate || healed.state !== "conflict") return;
  // tryEscalateAsync never rejects; a failed filing is ledgered as escalation.failed.
  const url = await tryEscalateAsync(reviewerRegressionEscalation(incident, healed), escalation);
  // W1-T14427: an issue other than the incident's own is recorded on it, so the incident's close closes that issue too. A
  // file this call could not write is not tried again; the sweep after the incident's close finds the issue by its Task line.
  if (url === null || !recordable) return;
  try {
    withReviewerHealthStateLock(statePath, () => {
      const state = loadReviewerHealthState(statePath);
      const open = state.incident;
      if (open === null || open.id !== incident.id || open.issueUrl === url || open.conflictIssueUrl === url) return;
      open.conflictIssueUrl = url;
      saveReviewerHealthState(statePath, state);
    });
  } catch (error) {
    log("reviewer.health_unavailable", { phase: "conflict-issue-record", incident_id: incident.id, issue_url: url, error: String((error as Error)?.message ?? error) });
  }
}

/**
 * W1-T14427 — close each open reviewer-regression issue whose incident the state file records as closed, with a comment
 * naming that close. One read of the escalation label; a failed read closes nothing and is ledgered (as an unavailable
 * health phase: the write-only ledger step ratchet admits no new step that nothing reads).
 * INVARIANT an-open-incidents-issue-stays-open: the open incident's own issue, and every issue that is not a
 * reviewer-regression escalation, is never closed here. Only a recorded close counts: a new incident's issue is open
 * before the state file names the incident.
 */
async function closeClosedIncidentIssues(issues: AsyncIssueGateway, openId: string | undefined,
  closed: ReadonlyMap<string, ReviewerHealthState["closed"][number]>, closedHere: ReadonlySet<string>, log: ReviewerHealthLog): Promise<void> {
  if (!issues.listOpen || !issues.closeWithComment) return;
  let open: OpenIssue[];
  try {
    open = await issues.listOpen(NEEDS_HUMAN_LABEL);
  } catch (error) {
    log("reviewer.health_unavailable", { phase: "closed-incident-issue-sweep", label: NEEDS_HUMAN_LABEL, error: String((error as Error)?.message ?? error) });
    return;
  }
  for (const issue of open) {
    const id = escalationTaskId(issue.body);
    const incident = id === undefined ? undefined : closed.get(id);
    if (id === undefined || incident === undefined || id === openId || !id.startsWith("reviewer-regression-") || closedHere.has(issue.url)) continue;
    // The close comment is the record of a close; a failed one is ledgered as the incident's own close failure.
    try {
      await issues.closeWithComment(issue.url, `Reviewer-regression incident ${id} closed at ${incident.closedAt} ` +
        `(${incident.closedReason ?? "returned-to-baseline"}) and left this issue open, so it closes with the incident (W1-T14427).`);
    } catch (error) {
      log("reviewer.regression_issue_close_failed", { incident_id: id, issue_url: issue.url, phase: "closed-incident-issue-sweep",
        error: String((error as Error)?.message ?? error) });
    }
  }
}

// The first line emitted by reviewerRegressionRevertText identifies the merge and the incident.
const REVIEWER_REVERT_LEAD = /^Reverts `([0-9a-f]{40,64})` \((?:#\d+|an unnamed PR)\), the first review-material merge before reviewer incident `(reviewer-regression-[0-9a-f]{12})`\./i;

async function closeOrphanedReviewerReverts(statePath: string, readOrigin: () => Promise<string>, readJson: EvidenceJsonReader,
  closePr: NonNullable<MainRepairLane["closePr"]>, log: ReviewerHealthLog): Promise<void> {
  const phase = "orphaned-reviewer-revert-sweep";
  let open: RestPullRow[];
  let repoUrl: string;
  try {
    const origin = await readOrigin();
    if (!/^(?:(?:https?|ssh):\/\/(?:[^/@]+@)?|git@)github\.com[/:]/i.test(origin)) return;
    const target = parseOwnerRepoFromRemoteUrl(origin);
    if (!target) return;
    repoUrl = `https://github.com/${target.owner}/${target.repo}/pull/`.toLowerCase();
    const pages = await readJson([...openPrsRestArgs(target.owner, target.repo), "--paginate", "--slurp"], { fresh: true });
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("GitHub returned no open PR list");
    open = pages.flat();
  } catch (error) {
    log("reviewer.health_unavailable", { phase, error: String((error as Error)?.message ?? error) });
    return;
  }
  for (const pr of open) {
    const { html_url: url, body, number, user } = pr ?? {};
    if (typeof url !== "string" || !Number.isSafeInteger(number) || url.toLowerCase() !== `${repoUrl}${number}` ||
        typeof body !== "string") continue;
    const login = user?.login;
    const task = extractTaskTrailerId(body);
    if (!isFleetAppAuthor(login) || task === undefined || !task.startsWith("main-repair-revert-")) continue;
    const lead = REVIEWER_REVERT_LEAD.exec(body);
    if (!lead) continue;
    // A checkpoint written during the listing or a previous close can name this PR.
    try {
      const saved = loadReviewerHealthState(statePath);
      if (saved.cursor === null) throw new Error("no saved reviewer-health checkpoint");
      const named = [saved.incident, ...saved.closed].some((incident) => incident?.revertPrUrl?.toLowerCase() === url.toLowerCase());
      if (named) continue;
    } catch (error) {
      log("reviewer.health_unavailable", { phase, pr_url: url, error: String((error as Error)?.message ?? error) });
      return;
    }
    const [, offendingSha, incidentId] = lead;
    const reason = `Closing the revert for reviewer-regression incident ${incidentId} because no saved reviewer-health incident names this revert PR.`;
    try {
      await closePr(url, reason);
    } catch (error) {
      log("reviewer.regression_revert_close_failed", { phase, incident_id: incidentId, revert_pr: url, error: String((error as Error)?.message ?? error) });
      continue;
    }
    log("reviewer.regression_revert_orphan_closed", { incident_id: incidentId, offending_sha: offendingSha, pr_url: url, reason });
  }
}

/** The outcome-mix evidence, as the revert PR body and the issue name it. */
export function reviewerRegressionEvidenceText(incident: ReviewerIncident): string {
  const e = incident.evidence;
  const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
  const range = (i: { lower: number; upper: number } | null) => (i === null ? "n/a" : `[${pct(i.lower)}, ${pct(i.upper)}]`);
  return [
    `Reviewer code ${incident.regressedSha.slice(0, 12)} ended ${e.k} of ${e.n} code-PR reviews not posted though the reviewer ran or setup refused it ` +
      `${e.run === undefined ? "" : `over its run of ${e.run.shas} unproven reviewer code shas `}` +
      `(exact ${range(e.interval)} at the family tail, z=${e.z === null ? "n/a" : e.z.toFixed(2)}), against ${e.baseline.k} of ${e.baseline.n} ` +
      `for the reviewer code before it (${range(e.baselineInterval)}).`,
    `Failure signature: ${incident.signature.join(", ") || "(none named)"}.`,
    `Boot head at onset: ${incident.bootHeadSha?.slice(0, 12) ?? "unknown"}; last healthy reviewer code: ${incident.lastHealthySha?.slice(0, 12) ?? "none judged"}.`,
    incident.offending ? `Offending merge: ${incident.offending.sha.slice(0, 12)} ${incident.offending.subject} (${incident.offending.reason}).`
      : `Offending merge: not found (${incident.offendingUnavailable ?? "no review-material merge in range"}).`,
  ].join("\n");
}

/** The incident as an escalation (an assigned issue: Remudero Issues are the alert channel). A
 *  healed tree that could not be built adds `conflict`: then reviews run as before the incident. */
export function reviewerRegressionEscalation(incident: ReviewerIncident, conflict?: { reason: string; paths: readonly string[] }): Escalation {
  const pr = incident.offending?.pr ?? null;
  return {
    class: "BLOCKED",
    taskId: incident.id,
    summary: conflict
      ? `Reviewer regression ${incident.id}: the healed reviewer cannot be built`
      : `Reviewer regression: reviewer code ${incident.regressedSha.slice(0, 12)} departed from its own history`,
    detail: [
      reviewerRegressionEvidenceText(incident),
      "",
      conflict
        ? `The healed tree (origin/main with the offending merge reverted) does not apply: ${conflict.reason}` +
          (conflict.paths.length > 0 ? ` (conflicting: ${conflict.paths.join(", ")})` : "") + ". Reviews run from today's path, unchanged."
        : "Reviews now run from origin/main with the offending merge reverted on top (W1-T228 reads that tree fresh), and a revert PR goes through ordinary CI, review and branch protection.",
    ].join("\n"),
    options: [
      { label: "Let the revert PR merge", detail: "Its review runs on the healed tree; the incident closes once the reviewer's outcomes return to baseline.", kind: { type: "operator-only" } },
      conflict
        ? { label: "Let the incident close itself", detail: "Nothing is healing it: no revert PR is open and no fix PR is chosen, so reviews already run from today's path. The incident and this issue close on the next evaluation once today's reviewer is not regressed on its own run (W1-T13393).", kind: { type: "operator-only" } }
        : { label: "Heal with a fix PR", detail: `Record the fix PR as \`operatorHeal\` in state/reviewer-health.json (reviewerHealCommand) to review from origin/main merged with it instead of the revert${pr === null ? "" : ` of #${pr}`}.`, kind: { type: "operator-only" } },
      { label: "Close as a false alarm", detail: "Close this issue and the revert PR; the detector keeps measuring and closes the incident itself once the reviewer reads healthy.", kind: { type: "operator-only" } },
    ],
    recommendation: conflict ? "Let the incident close itself" : "Let the revert PR merge",
    headDedup: "independent",
    consequence: conflict
      ? "Reviews keep running from today's path, as before this incident, until the incident closes itself or a fix merges."
      : "Reviews keep running from the healed tree until the incident closes; nothing merges without review.",
  };
}

/** W1-T14283 — the live ledger before a healed review child spawns: its inode, or null when absent, and its size. */
export type HealedChildLedgerMark = { ino: number | null; size: number };

/** W1-T14283 — PRIMARY CONTROL on how much ledger a healed child's death reads to prove it never started judging. A child that
 *  dies at module load appends nothing of its own; a tail longer than this reads as started, so it never falls back. */
export const HEALED_CHILD_TAIL_MAX_BYTES = 8 * 1024 * 1024;

/** W1-T14283 — mark the live ledger before a healed child spawns. Null when it cannot be read: then nothing proves the child
 *  never started, and {@link healedChildStartedJudging} reads it as started. */
export function healedChildLedgerMark(ledgerPath: string): HealedChildLedgerMark | null {
  try {
    const { ino, size } = statSync(ledgerPath);
    return { ino, size };
  } catch (error) {
    // No ledger yet is a real empty mark; any other read error is null, which reads as started, never as a death.
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { ino: null, size: 0 } : null;
  }
}

/**
 * W1-T14283 — the record that a healed review child started judging: the `review.start_phases` row `rmd review` writes for its
 * pull request before it judges, appended after `mark`. Absence is proved only by a readable, unrotated, bounded tail; an
 * unknown pull request, an unreadable or rotated ledger or a longer tail reads as started, the answer that never falls back.
 */
export function healedChildStartedJudging(ledgerPath: string, mark: HealedChildLedgerMark | null, prNumber: number | undefined): boolean {
  if (mark === null || prNumber === undefined) return true;
  let fd: number;
  try {
    fd = openSync(ledgerPath, "r");
  } catch (error) {
    // Still absent: the child wrote nothing. Gone since the mark (rotated) or unreadable: unknown, so started.
    return !((error as NodeJS.ErrnoException)?.code === "ENOENT" && mark.ino === null);
  }
  try {
    const { ino, size } = fstatSync(fd);
    if ((mark.ino !== null && ino !== mark.ino) || size < mark.size || size - mark.size > HEALED_CHILD_TAIL_MAX_BYTES) return true;
    const tail = Buffer.alloc(size - mark.size);
    if (readSync(fd, tail, 0, tail.length, mark.size) < tail.length) return true;
    const runPrefix = `review-PR${prNumber}-`;
    return tail.toString("utf8").split("\n").some((line) => {
      if (!line.includes("review.start_phases")) return false;
      try {
        const row = JSON.parse(line) as { step?: unknown; run_id?: unknown };
        return row.step === "review.start_phases" && typeof row.run_id === "string" && row.run_id.startsWith(runPrefix);
      } catch {
        return false; // a torn or foreign line is no record of this child
      }
    });
  } catch {
    return true; // an unreadable tail proves nothing, so the child may have judged
  } finally {
    closeSync(fd);
  }
}

/**
 * W1-T14283 — a healed child died before it could judge, on positive evidence only: a non-zero exit with no signal, an exit
 * cause the child never reported (it died before `rmd review` could name one: an import crash), and no record that it started
 * judging. A FAIL verdict, a withheld post and a setup refusal each name their cause, and a signal is its own cause, so
 * INVARIANT a-judgement-never-falls-back: none of them is ever this.
 */
export function healedChildDiedBeforeJudging(code: number, exit: { cause: string; signal?: string } | undefined, started: () => boolean): boolean {
  return code !== 0 && exit !== undefined && exit.cause === "not-reported" && exit.signal === undefined && !started();
}

/** W1-T14283 — the incidents and offending shas whose healed child's death was escalated in this process: the route is rebuilt
 *  every poll, and a main advance or a later pull request must not escalate the same death again. */
const escalatedHealedDeaths = new Set<string>();

/**
 * W1-T14283 — true once for each incident and offending sha: the caller escalates only on true. With `statePath` the claim is
 * also recorded on the open incident (`healedDeathEscalatedFor`), as the conflict escalation's is, so a daemon restart does not
 * escalate the same death again; the issue would otherwise take one more observation of unchanged evidence per restart. When
 * the state file cannot be read or written, or no longer holds this incident, the claim falls back to this process.
 */
export function claimHealedDeathEscalation(incident: ReviewerIncident, statePath?: string): boolean {
  const offending = incident.offending?.sha ?? "";
  const key = `${incident.id}:${offending}`;
  if (escalatedHealedDeaths.has(key)) return false;
  escalatedHealedDeaths.add(key);
  if (statePath === undefined) return true;
  try {
    return withReviewerHealthStateLock(statePath, () => {
      const state = loadReviewerHealthState(statePath);
      const open = state.incident;
      if (open === null || open.id !== incident.id) return true;
      if (open.healedDeathEscalatedFor === offending) return false;
      open.healedDeathEscalatedFor = offending;
      saveReviewerHealthState(statePath, state);
      return true;
    });
  } catch {
    // An unreadable or unwritable state file: the death still escalates, claimed by this process alone (as before).
    return true;
  }
}

/** W1-T14283 — the incident as an escalation when its healed child dies before it can judge: reviews then run from today's path. */
export function reviewerHealedChildDiedEscalation(incident: ReviewerIncident, failure: string): Escalation {
  const base = reviewerRegressionEscalation(incident, { reason: failure, paths: [] });
  // A ready healed tree clears the record W1-T13393's close reads, so no self-close is promised here, and the heal verb is not offered.
  return {
    ...base,
    options: reviewerRegressionEscalation(incident).options.filter((o) => o.label !== "Heal with a fix PR"),
    recommendation: "Let the revert PR merge",
    consequence: "Reviews keep running on the regressed reviewer, as before this incident, until a fix merges.",
    summary: `Reviewer regression ${incident.id}: the healed reviewer dies before it can judge`,
    detail: [
      reviewerRegressionEvidenceText(incident),
      "",
      `The healed reviewer (origin/main with the offending merge reverted) exits before it judges, reporting no cause: ${failure}. ` +
        "Reviews run from today's path, unchanged.",
    ].join("\n"),
  };
}

export type ReviewerHealthDecision =
  | { route: "normal"; reason: string; current: ReviewerShaJudgment | null }
  | { route: "healed"; incident: ReviewerIncident; shadow: boolean; withPr: number | null; current: ReviewerShaJudgment | null };

/** An absent, unparseable or older-version file reads as empty, so the next evaluation re-seeds
 *  from the ledger union rather than judging on counts it cannot trust. */
export function loadReviewerHealthState(path: string): ReviewerHealthState {
  const text = readOptional(path);
  if (text === undefined) return emptyReviewerHealthState();
  let parsed: Partial<ReviewerHealthState>;
  try {
    parsed = JSON.parse(text) as Partial<ReviewerHealthState>;
  } catch {
    return emptyReviewerHealthState(); // deliberate: a torn state file re-seeds; the ledger is the record
  }
  if (parsed?.version !== REVIEWER_HEALTH_VERSION) return emptyReviewerHealthState();
  return { ...emptyReviewerHealthState(), ...parsed, sequentialHistory: parsed.sequentialHistory } as ReviewerHealthState;
}

export function saveReviewerHealthState(path: string, state: ReviewerHealthState): void {
  writeAtomic(path, `${JSON.stringify(state)}\n`, { tmpTag: "reviewer-health" });
}

const requireBuiltin = createRequire(import.meta.url);

/**
 * W1-T13850 — the daemon and an `rmd sweep` process evaluate one state file at once. Each write re-reads
 * the file and writes it while this lock is held, so no process writes a copy it read before another
 * process's write. SQLite's BEGIN IMMEDIATE on a sidecar file is the process boundary, as in
 * src/lib/cash-allowance-lock.ts: a crashed holder releases its OS lock. The holder only reads and
 * writes the one file, so the wait is short.
 */
export function withReviewerHealthStateLock<T>(statePath: string, action: () => T): T {
  const { DatabaseSync } = requireBuiltin("node:sqlite") as typeof import("node:sqlite");
  mkdirSync(dirname(statePath), { recursive: true });
  const db = new DatabaseSync(`${statePath}.lock.sqlite`, { timeout: 10_000 });
  let begun = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    begun = true;
    const result = action();
    db.exec("COMMIT");
    begun = false;
    return result;
  } finally {
    if (begun) {
      try { db.exec("ROLLBACK"); } catch { /* deliberate: keep the action's own error */ }
    }
    db.close();
  }
}

/** True when `disk` has read the same ledger file further than `ours`: writing ours would move the cursor back. */
function cursorIsAhead(disk: ReviewerHealthState, ours: ReviewerHealthState): boolean {
  const a = disk.cursor;
  const b = ours.cursor;
  return a !== null && b !== null && disk.seededAt === ours.seededAt && a.afterRotation === b.afterRotation &&
    a.liveIno === b.liveIno && a.liveOffset > b.liveOffset;
}

// A full model payload can fail to fit on disk even when the SHA checkpoint fits. Retain it for
// the next write in this process, keyed to the checkpoint that actually made it to disk.
const unsavedModelStates = new Map<string, ReviewerHealthState>();

function loadReviewerHealthForEvaluation(path: string): ReviewerHealthState {
  const state = loadReviewerHealthState(path);
  const unsaved = unsavedModelStates.get(path);
  if (unsaved === undefined) return state;
  if (state.seededAt !== unsaved.seededAt || state.seq !== unsaved.seq || state.cursor?.liveOffset !== unsaved.cursor?.liveOffset ||
      state.cursor?.liveIno !== unsaved.cursor?.liveIno || state.cursor?.afterRotation !== unsaved.cursor?.afterRotation) {
    unsavedModelStates.delete(path);
    return state;
  }
  const retained = structuredClone(unsaved);
  for (const rec of Object.values(state.shas)) {
    const models = retained.shas[rec.sha]?.models;
    if (models !== undefined) rec.models = models;
  }
  const { pending, pooledModelShas, pooledModels, pooledSharedModels, modelIncidents, modelFails } = retained;
  return { ...state, pending, pooledModelShas, modelIncidents, modelFails,
    ...(pooledModels === undefined ? {} : { pooledModels }), ...(pooledSharedModels === undefined ? {} : { pooledSharedModels }) };
}

function saveReviewerShaCheckpoint(path: string, state: ReviewerHealthState): void {
  const { pooledModelShas: _archive, pooledModels: _pooled, pooledSharedModels: _shared, modelIncidents: _incidents,
    modelFails: _fails, shas, pending, ...shaState } = state;
  writeAtomic(path, `${JSON.stringify({ ...shaState,
    shas: Object.fromEntries(Object.entries(shas).map(([sha, { models: _models, ...rec }]) => [sha, rec])),
    pending: Object.fromEntries(Object.entries(pending).map(([key, rows]) =>
      [key, rows.map(({ unit, cls, reason, at, hold }) => ({ unit, cls, reason, at, hold }))])),
  })}\n`, { tmpTag: "reviewer-health" });
}

function signatureOf(rec: ReviewerShaRecord): string[] {
  return Object.keys(rec.reasons).sort();
}

/** Recover overwritten refusals from the retained ledger without changing the saved units, cursor or incident. */
function recoverSequentialHistory(state: ReviewerHealthState, legacyShas: ReadonlySet<string>, rows: Iterable<Record<string, unknown>>): void {
  const replay = emptyReviewerHealthState();
  const legacyUnits = new Set([...legacyShas].flatMap((sha) => Object.keys(state.shas[sha]?.units ?? {})));
  for (const row of rows) {
    const outcome = classifyReviewerHealthRow(row);
    if (outcome?.kind !== "outcome" || outcome.sha === undefined || outcome.healed || !legacyUnits.has(outcome.unit)) continue;
    // Read older SHAs too: the original counted refusal may own a carry that crossed into the incident.
    recordOutcome(replay, outcome.sha, outcome);
  }
  for (const sha of legacyShas) {
    const rec = state.shas[sha];
    if (rec === undefined || rec.healed || Object.keys(rec.units).length === 0) continue;
    const archived = replay.shas[sha];
    if (archived?.firstSeen !== rec.firstSeen || Object.keys(rec.units).some((unit) => archived.units[unit] === undefined)) {
      rec.historyIncomplete = true;
      continue;
    }
    for (const [unit, at] of Object.entries(archived.unitFailureAt ?? {})) {
      // The checkpoint classified this unit as carried from the carry's first SHA. Rotation can prune that row while
      // this SHA's rows remain, and the replay then reads the repeat as a new failure. A counted failure here would
      // have replaced the carried class, so the checkpoint's class is the better record.
      if (rec.units[unit] === "carried") continue;
      const times = rec.unitFailureAt ??= {};
      if (at > (times[unit] ?? "")) times[unit] = at;
    }
    for (const [unit, at] of Object.entries(archived.unitOutcomeAt ?? {})) {
      if (archived.units[unit] !== rec.units[unit]) continue;
      const times = rec.unitOutcomeAt ??= {};
      if (at > (times[unit] ?? "")) times[unit] = at;
    }
    if ((archived.lastRefusalAt ?? "") > (rec.lastRefusalAt ?? "")) rec.lastRefusalAt = archived.lastRefusalAt;
    if ((archived.lastUnratedRefusalAt ?? "") > (rec.lastUnratedRefusalAt ?? "")) rec.lastUnratedRefusalAt = archived.lastUnratedRefusalAt;
  }
  state.sequentialHistory = 1;
}

/**
 * Read the reviewer's new outcomes, judge them, open or close the incident, and say how THIS review
 * routes. `originMainSha` is the current reviewer: origin/main's code. The incident's effects reuse
 * the shapes their lanes already have — the escalation's {@link EscalateDeps} (its issue gateway also
 * closes the issue), the red-main {@link MainRepairLane} (the revert PR, its read and its close), the
 * {@link Clock} port — and git, the ledger reader and the log are plain functions.
 */
export async function evaluateReviewerHealthNow(
  input: { originMainSha: string | null; readEvidenceJson?: EvidenceJsonReader },
  statePath: string,
  readRows: (cursor: ReviewerHealthCursor | null) => Promise<{ rows: Iterable<Record<string, unknown>>; cursor: ReviewerHealthCursor }>,
  git: GitText,
  escalation: EscalateDeps<AsyncIssueGateway>,
  lane: MainRepairLane,
  log: ReviewerHealthLog,
  clock: Pick<Clock, "iso">,
): Promise<ReviewerHealthDecision> {
  const state = loadReviewerHealthForEvaluation(statePath);
  const legacyShas = new Set(state.sequentialHistory === 1 ? [] : Object.keys(state.shas));
  const read = await readRows(state.cursor);
  const isAncestor = (ancestor: string, descendant: string): Promise<boolean> =>
    git(["merge-base", "--is-ancestor", ancestor, descendant]).then(() => true, () => false);
  const ancestryPaths = new Map<string, string>();

  const newestHealthyAncestor = async (rec: ReviewerShaRecord): Promise<ReviewerShaRecord | undefined> => {
    const earlier = Object.values(state.shas)
      .filter((other) => other.seq < rec.seq && !other.healed && other.regressedAt === undefined)
      .sort((a, b) => b.seq - a.seq);
    for (const other of earlier) {
      // An unknown sha (a PR head, a pruned tree) is never an ancestor, so never the healthy side.
      if (judgeReviewerSha(state, other.sha).state === "healthy" && await isAncestor(other.sha, rec.sha)) return other;
    }
    return undefined;
  };

  const findBlame = async (rec: ReviewerShaRecord, signature: readonly string[]) => {
    const lastHealthy = await newestHealthyAncestor(rec);
    let offending: OffendingMerge | undefined;
    let offendingUnavailable: string | undefined;
    if (lastHealthy === undefined) offendingUnavailable = "no healthy reviewer code sha precedes the regression";
    else {
      try {
        offending = await findOffendingMerge(git, lastHealthy.sha, rec.sha, signature);
        if (offending === undefined) offendingUnavailable = `no merge in range reaches ${signature.join(", ") || "(unnamed signature)"}`;
      } catch (error) {
        offendingUnavailable = `merge history unreadable: ${String((error as Error)?.message ?? error)}`;
      }
    }
    return { lastHealthy, offending, offendingUnavailable };
  };
  const openIncident = async (rec: ReviewerShaRecord, judgment: ReviewerShaJudgment, live: boolean): Promise<void> => {
    const signature = signatureOf(rec);
    const bootHeadSha = rec.firstFailHost === undefined ? null : state.bootHeads[rec.firstFailHost] ?? null;
    const prior = [...state.closed].reverse().find((c) => c.signature.some((s) => signature.includes(s)));
    const blame = await findBlame(rec, signature);
    const attribution = {
      lastHealthySha: blame.lastHealthy?.sha ?? null,
      offending: blame.offending ?? null,
      ...(blame.offendingUnavailable === undefined ? {} : { offendingUnavailable: blame.offendingUnavailable }),
    };
    const runFrom = openingRunFrom(state, rec.seq, judgment.run);
    let incident: ReviewerIncident;
    if (prior !== undefined) {
      // W1-T13393: the healed-tree record and its escalation belong to the closed incident, never its reopening.
      const { closedAt: _closedAt, closedReason: _closedReason, revertPrUrl: _url, revertRefused: _refused,
        offendingUnavailable: _oldUnavailable, healedTree: _healedTree, conflictEscalatedAt: _escalated, conflictIssueUrl: _conflictIssue,
        healedDeathEscalatedFor: _deathEscalated, repeatedReasons: _repeated, ...rest } = prior;
      void [_closedAt, _closedReason, _url, _refused, _oldUnavailable, _healedTree, _escalated, _conflictIssue, _deathEscalated, _repeated];
      incident = { ...rest, id: `reviewer-regression-${rec.sha.slice(0, 12)}`, openedAt: clock.iso(),
        regressedSha: rec.sha, regressedSeq: rec.seq, openingRunFrom: runFrom, bootHeadSha, ...attribution,
        signature: [...new Set([...rest.signature, ...signature])].sort(), evidence: judgment, reopenedFrom: prior.id };
      state.closed = state.closed.filter((c) => c.id !== prior.id);
    } else {
      incident = { id: `reviewer-regression-${rec.sha.slice(0, 12)}`, openedAt: clock.iso(), regressedSha: rec.sha, regressedSeq: rec.seq,
        openingRunFrom: runFrom, bootHeadSha, ...attribution, signature, evidence: judgment };
    }
    state.incident = incident;
    if (!live) return;
    log("reviewer.regression_opened", {
      incident_id: incident.id, regressed_reviewer_code_sha: rec.sha, boot_head_sha: bootHeadSha,
      last_healthy_reviewer_code_sha: incident.lastHealthySha, offending_sha: incident.offending?.sha ?? null,
      offending_pr: incident.offending?.pr ?? null, offending_reason: incident.offending?.reason ?? incident.offendingUnavailable ?? null,
      signature: incident.signature, k: judgment.k, n: judgment.n, baseline_k: judgment.baseline.k, baseline_n: judgment.baseline.n,
      interval: judgment.interval, baseline_interval: judgment.baselineInterval, z: judgment.z,
      ...(incident.reopenedFrom ? { reopened_from: incident.reopenedFrom } : {}),
    });
  };

  /** The incident's outward effects: the assigned issue, then one revert PR of the offending merge. */
  const raiseIncident = async (incident: ReviewerIncident): Promise<void> => {
    // tryEscalateAsync never rejects: a failed filing is ledgered as escalation.failed and reads null.
    incident.issueUrl = await tryEscalateAsync(reviewerRegressionEscalation(incident), escalation);
    if (incident.offending === null || incident.revertPrUrl !== undefined) return;
    let outcome: MainRepairRevertOutcome;
    try {
      outcome = await lane.openRevertPr(reviewerRegressionRevertRequest(incident as ReviewerIncident & { offending: OffendingMerge }));
    } catch (error) {
      outcome = { refused: String((error as Error)?.message ?? error) };
    }
    if ("prUrl" in outcome) {
      incident.revertPrUrl = outcome.prUrl;
      log("main-repair.revert_opened", { incident_id: incident.id, offending_sha: incident.offending.sha, pr_url: outcome.prUrl });
      return;
    }
    incident.revertRefused = { reason: outcome.refused, paths: [...(outcome.conflictPaths ?? [])] };
    // A conflicting revert is ledgered with its paths; the healed reviewer (or the escalation) still covers it.
    log("main-repair.revert_refused", { incident_id: incident.id, offending_sha: incident.offending.sha,
      reason: incident.revertRefused.reason, conflict_paths: incident.revertRefused.paths });
  };

  /** W1-T16400: record a change of `incident`'s close blocker, a clear included, and log it once. */
  const recordCloseBlocker = (incident: ReviewerIncident, blocked: ReviewerCloseBlockedReason | null, current: string | null): void => {
    if (blocked === (incident.closeBlockedReason ?? null)) return;
    if (blocked === null) delete incident.closeBlockedReason;
    else incident.closeBlockedReason = blocked;
    log("reviewer.regression_close_blocked", { incident_id: incident.id, reason: blocked, current_reviewer_code_sha: current });
  };

  // W1-T14427: whether this evaluation closed an incident live, and the issues its close closed.
  let closedLive = false;
  const issuesClosedHere = new Set<string>();
  const closeIncident = async (judgment: ReviewerShaJudgment, live: boolean, cleared?: ReviewerBlameEvidence, unhealed?: true,
    test?: ReviewerCloseTest): Promise<void> => {
    const incident = state.incident!;
    // A closed incident is blocked on nothing. The check after the close passes no longer sees it, so clear it here.
    recordCloseBlocker(incident, null, input.originMainSha);
    const closedReason: ReviewerIncidentCloseReason | undefined = cleared !== undefined ? "blame-cleared" : unhealed ? "no-heal-not-regressed" : undefined;
    // The closed record keeps its signature either way, so a recurrence is matched as before.
    state.closed = [...state.closed, { ...incident, closedAt: clock.iso(),
      ...(closedReason === undefined ? {} : { closedReason }),
      ...(cleared?.repeated === undefined ? {} : { repeatedReasons: cleared.repeated.reasons }) }].slice(-MAX_CLOSED_REVIEWER_INCIDENTS);
    if (cleared?.repeated !== undefined) markRepeated(state, cleared.repeated.reasons);
    state.incident = null;
    if (!live) return;
    closedLive = true;
    let revertPr: "open" | "closed" | "merged" | "unread" | null = null;
    if (incident.revertPrUrl !== undefined) {
      try {
        revertPr = lane.readPr ? (await lane.readPr(incident.revertPrUrl)).state : "unread";
      } catch {
        revertPr = "unread"; // deliberate: an unread PR is left open, never closed blind
      }
    }
    const comment = cleared?.repeated !== undefined
      ? `The healed reviewer (origin/main with ${incident.offending?.sha.slice(0, 12) ?? "the blamed merge"} reverted) refused the same pull request ` +
        `heads as today's reviewer for the same reason (${cleared.repeated.reasons.join(", ")}): ${cleared.repeated.pairs} of ${cleared.repeated.pairs} ` +
        "heads both judged. So the blamed merge is not the cause and the blame is cleared. A refusal for that reason no longer counts against reviewer code (W1-T17692)."
      : cleared !== undefined
      ? `The healed reviewer (origin/main with ${incident.offending?.sha.slice(0, 12) ?? "the blamed merge"} reverted) failed no less often than ` +
        `the regressed reviewer code: ${cleared.healed.k} of ${cleared.healed.n} not posted against ${cleared.regressed.k} of ${cleared.regressed.n}, ` +
        "so the blamed merge is not the cause and the blame is cleared (W1-T13902)."
      : unhealed
        ? `No heal is in effect: the healed reviewer cannot be built (${incident.healedTree?.reason ?? "no healed tree"}), and no revert PR or ` +
          `operator heal is open. Reviewer code ${judgment.sha.slice(0, 12)} (origin/main) no longer reads regressed: ${judgment.k} of ${judgment.n} ` +
          `not posted${judgment.run === undefined ? "" : ` over its run of ${judgment.run.shas} reviewer code shas`} against ${judgment.baseline.k} of ` +
          `${judgment.baseline.n} before, so the incident closes and the detector keeps measuring (W1-T13393).`
      : `Reviewer code ${judgment.sha.slice(0, 12)} (origin/main) is back inside its baseline: ${judgment.k} of ${judgment.n} ` +
        `not posted against ${judgment.baseline.k} of ${judgment.baseline.n} before (W1-T10269)` +
        (test?.kind === "sequential"
          ? `, and the always-valid sequential test shows it below the regressed level's lower bound of ${(100 * test.levelLower).toFixed(2)}% ` +
            `(evidence e^${test.logEvidence.toFixed(1)} past e^${test.logThreshold.toFixed(1)}).`
          : ".");
    if (incident.revertPrUrl !== undefined && revertPr === "open" && lane.closePr) {
      try {
        await lane.closePr(incident.revertPrUrl, `${comment} A fix made this revert unnecessary.`);
      } catch (error) {
        log("reviewer.regression_revert_close_failed", { incident_id: incident.id, revert_pr: incident.revertPrUrl, error: String((error as Error)?.message ?? error) });
      }
    }
    // W1-T14427: every issue the incident recorded, its conflict escalation's included.
    for (const url of new Set([incident.issueUrl, incident.conflictIssueUrl])) {
      if (!url || !escalation.issues.closeWithComment) continue;
      try {
        await escalation.issues.closeWithComment(url, comment);
        issuesClosedHere.add(url);
      } catch (error) {
        log("reviewer.regression_issue_close_failed", { incident_id: incident.id, issue_url: url, error: String((error as Error)?.message ?? error) });
      }
    }
    log("reviewer.regression_closed", { incident_id: incident.id, current_reviewer_code_sha: judgment.sha, k: judgment.k, n: judgment.n,
      baseline_k: judgment.baseline.k, baseline_n: judgment.baseline.n, revert_pr: incident.revertPrUrl ?? null, revert_pr_state: revertPr,
      closed_reason: closedReason ?? "returned-to-baseline",
      ...(test === undefined ? {} : { close_test: test.kind }),
      ...(test?.kind === "sequential" ? { close_log_evidence: test.logEvidence, close_log_threshold: test.logThreshold, close_level_lower: test.levelLower } : {}) });
  };

  /** W1-T13393 — the incident's revert PR as the no-heal close reads it: null with none; one it cannot read may be open. */
  const revertPrState = async (incident: ReviewerIncident): Promise<"open" | "closed" | "merged" | "unread" | null> => {
    if (!incident.revertPrUrl) return null;
    if (!lane.readPr) return "unread";
    try {
      return (await lane.readPr(incident.revertPrUrl)).state;
    } catch {
      return "unread"; // deliberate: an unread revert PR may be open, so the incident stays
    }
  };

  const readJson: EvidenceJsonReader = input.readEvidenceJson ?? ((args, options) => ghJsonAsync(args, undefined, undefined, options));
  const withoutPendingMark = ({ pending: _pending, ...fail }: EvaluatorModelFail): EvaluatorModelFail => fail;

  /** An open issue that named FAILs as pending publication gains the clauses their own records have since
   *  published, in one comment on that issue, and drops each FAIL whose record is now on its PR. A FAIL still
   *  unread stays for the next evaluation; a failed comment keeps them all, so nothing is added twice. */
  const catchUpPublishedEvidence = async (incident: EvaluatorModelIncident & { issueUrl: string }): Promise<EvaluatorModelIncident | undefined> => {
    const waiting = incident.pendingPublication ?? [];
    if (waiting.length === 0 || !escalation.issues.comment) return undefined;
    const settled = await publishedModelFails(waiting, readJson, log);
    const nowPublished = settled.filter((f) => f.published);
    const stillPending = settled.filter((f) => f.pending).map(withoutPendingMark);
    if (stillPending.length === waiting.length) return undefined;
    if (nowPublished.length > 0) {
      try {
        await escalation.issues.comment(incident.issueUrl, evaluatorModelPublishedEvidenceComment(incident, nowPublished));
      } catch (error) {
        log("reviewer.model_divergence_evidence_comment_failed", { incident_id: incident.id, issue_url: incident.issueUrl,
          error: String((error as Error)?.message ?? error) });
        return undefined;
      }
      try {
        log("reviewer.model_divergence_evidence_added", { incident_id: incident.id, issue_url: incident.issueUrl,
          review_units: nowPublished.map((f) => f.unit) });
      } catch (error) {
        // The comment is posted: report the lost row, and still drop these FAILs so no clause is added twice.
        reportModelHealthFailure(error, log);
      }
    }
    const { pendingPublication: _settled, ...rest } = incident;
    return stillPending.length === 0 ? rest : { ...rest, pendingPublication: stillPending };
  };

  /** Reconcile this evaluation's evidence with the incidents left by earlier evaluations. */
  const reconcileModels = async (judged: EvaluatorModelJudgment[], failsByModel: ReviewerHealthState["modelFails"]): Promise<void> => {
    const previous = loadReviewerHealthForEvaluation(statePath).modelIncidents ?? {};
    const before = new Map(Object.entries(previous).map(([model, incident]) => [model, JSON.stringify(incident)]));
    let modelIncidents = previous;
    for (const j of judged) {
      const pending = modelValue(modelIncidents, j.model);
      const diverged = j.state === "diverged";
      const overlap = j.interval !== null && j.baselineInterval !== null && intervalsOverlap(j.interval, j.baselineInterval);
      if (pending?.issueUrl) {
        // Whether the issue stays open or closes below, its quoted evidence first catches up with what has
        // since published: a FAIL logged before its evidence comment still has its clauses on the issue.
        const caughtUp = await catchUpPublishedEvidence(pending as EvaluatorModelIncident & { issueUrl: string });
        if (caughtUp !== undefined) modelIncidents = { ...modelIncidents, [j.model]: caughtUp };
      }
      if (diverged && pending?.issueUrl) continue;
      if (!diverged && (pending === undefined || !overlap)) continue;
      const incident: EvaluatorModelIncident = modelValue(modelIncidents, j.model) ?? { id: `reviewer-model-divergence-${j.model}`, model: j.model,
        provider: j.provider, openedAt: clock.iso(), evidence: j };
      modelIncidents = { ...modelIncidents, [j.model]: incident };

      if (!incident.issueUrl) {
        try {
          const open = await escalation.issues.listOpen?.(NEEDS_HUMAN_LABEL) ?? [];
          // The incident's task ID follows the model even if the issue is retitled or the latest FAIL changes.
          incident.issueUrl = open.find((issue) => escalationTaskId(issue.body) === incident.id)?.url ?? null;
          if (diverged && !incident.issueUrl) {
            const fails = await publishedModelFails(modelValue(failsByModel, j.model) ?? [], readJson, log);
            const waiting = shownModelFails(incident, fails).filter((f) => f.pending).map(withoutPendingMark);
            if (waiting.length > 0) incident.pendingPublication = waiting;
            else delete incident.pendingPublication;
            incident.issueUrl = await tryEscalateAsync(evaluatorModelDivergenceEscalation(incident, fails), {
              ...escalation, issues: { ...escalation.issues, listOpen: async () => open },
            });
          }
        } catch (error) {
          // Leave the issue pending when the lookup or delivery fails so the next evaluation can retry.
          reportModelHealthFailure(error, log);
          continue;
        }
      }
      if (diverged) {
        if (incident.issueUrl) log("reviewer.model_divergence_opened", { incident_id: incident.id, ...evaluatorModelFields(j), issue_url: incident.issueUrl });
        continue;
      }
      const { issueUrl } = incident;
      if (issueUrl) {
        if (!escalation.issues.closeWithComment) continue;
        try {
          await escalation.issues.closeWithComment(issueUrl, `Back inside its baseline (W1-T13850). ${evaluatorModelEvidenceText(j)}`);
        } catch (error) {
          log("reviewer.model_divergence_issue_close_failed", { incident_id: incident.id, issue_url: issueUrl, error: String((error as Error)?.message ?? error) });
          continue;
        }
      }
      delete modelIncidents[j.model];
      if (issueUrl) log("reviewer.model_divergence_closed", { incident_id: incident.id, ...evaluatorModelFields(j), issue_url: issueUrl });
    }
    const changed = [...new Set([...Object.keys(previous), ...Object.keys(modelIncidents)])]
      .filter((model) => JSON.stringify(modelValue(modelIncidents, model)) !== before.get(model));
    if (changed.length === 0) return;
    // Another process (the daemon, or rmd sweep) may have written the file since this job began. Re-read it
    // under the state file's lock and change only the incidents this job changed: the cursor, the sha
    // judgments and the other models' incidents stay as that process wrote them.
    withReviewerHealthStateLock(statePath, () => {
      const latest = loadReviewerHealthForEvaluation(statePath);
      const incidents = new Map(Object.entries(latest.modelIncidents ?? {}));
      for (const model of changed) {
        const next = modelValue(modelIncidents, model);
        if (next === undefined) incidents.delete(model);
        else incidents.set(model, next);
      }
      latest.modelIncidents = Object.fromEntries(incidents);
      try {
        saveReviewerHealthState(statePath, latest);
        unsavedModelStates.delete(statePath);
      } catch (error) {
        // The SHA checkpoint is already committed. Retain the delivery receipt or closure for retry.
        unsavedModelStates.set(statePath, latest);
        throw error;
      }
    });
  };

  /** Ingest `rows`, judge the shas they touched (oldest first, so the onset departs first), then test the
   *  open incident's close against `current`. `live` false is the seed: history replayed, effects off. */
  const step = async (rows: Iterable<Record<string, unknown>>, current: string | null, live: boolean): Promise<void> => {
    const touched = ingestReviewerHealthRows(state, rows, log);
    const candidates = touched.map((sha) => state.shas[sha])
      .filter((rec): rec is ReviewerShaRecord => rec !== undefined && !rec.healed && rec.regressedAt === undefined)
      .sort((a, b) => a.seq - b.seq);
    for (const rec of candidates) {
      // W1-T13392: its own sample, else its run of unproven shas, by the exact bound.
      const judgment = judgeForOpening(state, rec.sha);
      if (judgment.state !== "regressed") continue;
      rec.regressedAt = clock.iso();
      if (judgment.run !== undefined) rec.regressedRun = { k: judgment.k, n: judgment.n, ...judgment.run };
      if (state.incident === null) {
        await openIncident(rec, judgment, live);
        if (live) await raiseIncident(state.incident!);
        continue;
      }
      // A later sha extends the signature used to recognize a recurrence after closing.
      state.incident.signature = [...new Set([...state.incident.signature, ...signatureOf(rec)])].sort();
      if (live) log("reviewer.regression_extended", { incident_id: state.incident.id, reviewer_code_sha: rec.sha,
        k: judgment.k, n: judgment.n, signature: state.incident.signature });
    }
    // A sequential close waits behind W1-T13393's no-heal close, so an incident that close takes keeps its reason.
    let sequentialClose: ReturnType<typeof returnedToBaseline> | undefined;
    if (state.incident !== null && current !== null) {
      let back = returnedToBaseline(state, state.incident, current);
      if (back.test?.kind !== "interval" && state.sequentialHistory !== 1) {
        // A saved checkpoint loses the original class when a retry posts. Only the ledger can recover those cases.
        const history = await readRows(null).catch((error: unknown) => {
          // An unreadable ledger is not a missing one: keep the checkpoint unrecovered, so this evaluation closes nothing
          // sequentially and the next one reads the ledger again.
          log("reviewer.sequential_history_unreadable", { error: String((error as Error)?.message ?? error) });
          return { unreadable: true as const };
        });
        if ("rows" in history) {
          recoverSequentialHistory(state, legacyShas, history.rows);
          back = returnedToBaseline(state, state.incident, current);
        } else {
          back = { returned: false, judgment: back.judgment };
        }
      }
      if (back.returned && back.test?.kind !== "sequential") await closeIncident(back.judgment, live, undefined, undefined, back.test);
      else if (back.judgment.state === "healthy" && state.sequentialHistory === 1) {
        const incident = state.incident;
        const ordered = await sequentialCodeOrder(state, incident, current, git, ancestryPaths);
        if (ordered !== undefined) {
          const checked = returnedToBaseline(state, incident, current, ordered);
          if (checked.test?.kind === "sequential") sequentialClose = checked;
        }
      }
    }
    // W1-T13393: an incident with no heal in effect closes once today's reviewer is not regressed on its run.
    if (state.incident !== null && current !== null && state.incident.healedTree !== undefined && state.operatorHeal === null) {
      const today = todaysReviewerNotRegressed(state, current);
      if (today.notRegressed && noHealInEffect(state, state.incident, await revertPrState(state.incident))) {
        await closeIncident(today.judgment, live, undefined, true);
      }
    }
    if (state.incident !== null && sequentialClose !== undefined) await closeIncident(sequentialClose.judgment, live, undefined, undefined, sequentialClose.test);
    if (state.incident !== null) {
      const pooled = blameCleared(state, state.incident);
      const paired = pairedRefusals(state, state.incident);
      const repeated = paired.answer === "repeated";
      const blame = { cleared: pooled.cleared || repeated, evidence: repeated ? { ...pooled.evidence, repeated: paired } : pooled.evidence };
      if (blame.cleared) {
        const incident = state.incident;
        if (live) log("reviewer.regression_blame_cleared", { incident_id: incident.id, offending_sha: incident.offending?.sha ?? null,
          offending_pr: incident.offending?.pr ?? null, healed_k: blame.evidence.healed.k, healed_n: blame.evidence.healed.n,
          healed_shas: blame.evidence.healed.shas, regressed_k: blame.evidence.regressed.k, regressed_n: blame.evidence.regressed.n,
          healed_interval: blame.evidence.judgment.interval, regressed_interval: blame.evidence.regressedInterval, z: blame.evidence.judgment.z,
          ...(repeated ? { paired_units: paired.pairs, paired_reasons: paired.reasons } : {}),
          reason: repeated ? "the healed reviewer refused every pull request head both judged for the same reason"
            : "healed reviews fail no less often than the regressed reviewer code" });
        await closeIncident(blame.evidence.judgment, live, blame.evidence);
      }
    }
    // W1-T16400: judged after every close pass, so only an incident left open is named blocked. The seed has effects
    // off: it records nothing, so the first live evaluation still logs.
    if (!live || state.incident === null || current === null) return;
    recordCloseBlocker(state.incident, closeBlockedReason(state, state.incident, current), current);
  };

  const seedRun = state.cursor === null;
  if (seedRun) {
    // THE SEED replays history row by row with effects off, so a deploy mid-outage inherits the
    // outage's incident (and its blame) rather than judging today against a poisoned baseline.
    for (const row of read.rows) await step([row], newestReviewerSha(state), false);
    state.seededAt = clock.iso();
    log("reviewer.health_seeded", { shas: Object.keys(state.shas).length, pooled_shas: state.pooled.shas,
      rows: state.coverage.rows, unattributed: state.coverage.unattributed, open_incident: state.incident?.id ?? null,
      closed_incidents: state.closed.map((c) => c.id) });
    // History's incident is raised only when today's reviewer is itself regressed; otherwise it is
    // carried as closed, so a recurrence can reopen it and attribute the new range.
    if (state.incident !== null && (input.originMainSha === null || judgeReviewerSha(state, input.originMainSha).state !== "regressed")) {
      log("reviewer.regression_carried", { incident_id: state.incident.id, offending_sha: state.incident.offending?.sha ?? null,
        signature: state.incident.signature, reason: "today's reviewer code is not judged regressed" });
      await closeIncident(judgeReviewerSha(state, input.originMainSha ?? state.incident.regressedSha), false);
    }
    if (state.incident !== null) {
      const incident = state.incident;
      log("reviewer.regression_opened", { incident_id: incident.id, regressed_reviewer_code_sha: incident.regressedSha,
        boot_head_sha: incident.bootHeadSha, last_healthy_reviewer_code_sha: incident.lastHealthySha,
        offending_sha: incident.offending?.sha ?? null, offending_pr: incident.offending?.pr ?? null,
        offending_reason: incident.offending?.reason ?? incident.offendingUnavailable ?? null, signature: incident.signature,
        k: incident.evidence.k, n: incident.evidence.n, baseline_k: incident.evidence.baseline.k, baseline_n: incident.evidence.baseline.n,
        from_seed: true });
      await raiseIncident(incident);
    }
  } else {
    await step(read.rows, input.originMainSha, true);
  }
  state.cursor = read.cursor;
  const commit = (): void => {
    // An earlier model job, in this process or another, may have saved an incident while this evaluation
    // was reading rows; and another process may have read the ledger further and saved first.
    let disk: ReviewerHealthState | undefined;
    try {
      disk = loadReviewerHealthForEvaluation(statePath);
      state.modelIncidents = disk.modelIncidents;
      // W1-T13393: the review route owns the incident's healed-tree record (noteHealedTreeOutcome) and may have written
      // it since this evaluation loaded the file; the file's copy stands, so a restart still knows it escalated.
      if (state.incident !== null && disk.incident?.id === state.incident.id) {
        const { healedTree, conflictEscalatedAt, conflictIssueUrl, healedDeathEscalatedFor } = disk.incident;
        delete state.incident.healedTree;
        delete state.incident.conflictEscalatedAt;
        delete state.incident.conflictIssueUrl;
        delete state.incident.healedDeathEscalatedFor;
        Object.assign(state.incident, healedTree === undefined ? {} : { healedTree },
          conflictEscalatedAt === undefined ? {} : { conflictEscalatedAt }, conflictIssueUrl === undefined ? {} : { conflictIssueUrl },
          healedDeathEscalatedFor === undefined ? {} : { healedDeathEscalatedFor });
      }
    } catch (error) {
      // Keep the initially loaded incidents and save the SHA decision even if that refresh fails.
      reportModelHealthFailure(error, log);
    }
    if (disk !== undefined && cursorIsAhead(disk, state)) {
      // That file already holds every row this evaluation read, and more: writing this copy would move
      // the cursor back and replace a newer sha judgment.
      try {
        log("reviewer.health_save_superseded", { cursor: state.cursor, saved_cursor: disk.cursor });
      } catch (error) {
        // The superseded-save row is lost: report it, and still return, since the newer file already stands.
        reportModelHealthFailure(error, log);
      }
      return;
    }
    try {
      saveReviewerHealthState(statePath, state);
      unsavedModelStates.delete(statePath);
    } catch (error) {
      // Commit the cursor and SHA judgment at their original size, then report and retain the model write.
      saveReviewerShaCheckpoint(statePath, state);
      unsavedModelStates.set(statePath, state);
      reportModelHealthFailure(error, log);
    }
  };
  let entered = false;
  let saved = false;
  try {
    withReviewerHealthStateLock(statePath, () => { entered = true; commit(); saved = true; });
  } catch (error) {
    if (entered && !saved) throw error;
    // The lock failed (its sidecar cannot be opened or released): report it, and when it never held,
    // save as before the lock existed, so the route and the sha judgment stand.
    reportModelHealthFailure(error, log);
    if (!entered) commit();
  }
  if (git.readOrigin && lane.closePr) {
    await closeOrphanedReviewerReverts(statePath, git.readOrigin, readJson, lane.closePr.bind(lane), log);
  }
  const current = input.originMainSha === null ? null : judgeReviewerSha(state, input.originMainSha);
  const incident = state.incident;
  const decision: ReviewerHealthDecision = incident === null
    ? { route: "normal", reason: "no open reviewer-regression incident", current }
    : incident.offending === null
      ? { route: "normal", reason: `incident ${incident.id} names no offending merge to revert`, current }
      // Shadow the current reviewer only while its own sha has no judgment yet: judged regressed, it stops;
      // returned to baseline, the incident has closed above.
      : { route: "healed", incident, shadow: input.originMainSha !== null && current?.state !== "regressed",
        withPr: state.operatorHeal?.withPr ?? null, current };
  try {
    // Capture before another evaluation can replace the counts or the FAIL evidence on disk.
    const judged = judgeEvaluatorModels(state);
    const { modelFails } = state;
    log("reviewer.model_divergence", { models: judged.map(evaluatorModelFields), diverged: judged.filter((j) => j.state === "diverged").map((j) => j.model) });
    queueModelJudgment(statePath, () => reconcileModels(judged, modelFails), log);
  } catch (error) {
    // Report observation failures and return the decision from the saved SHA state.
    reportModelHealthFailure(error, log);
  }
  // W1-T14427: once per evaluator start (the seed has effects off) and once after each close, queued off the route.
  if (!seedRun && (closedLive || !orphanSweptStarts.has(statePath))) {
    orphanSweptStarts.add(statePath);
    const openId = state.incident?.id;
    const closed = new Map(state.closed.map((c) => [c.id, c]));
    queueModelJudgment(statePath, () => closeClosedIncidentIssues(escalation.issues, openId, closed, issuesClosedHere, log), log);
  }
  return decision;
}

/** W1-T13850 — model incident reconciliation runs serially for each state file. */
const modelJudgments = new Map<string, Promise<void>>();

function queueModelJudgment(statePath: string, job: () => Promise<void>, log: ReviewerHealthLog): void {
  const prior = modelJudgments.get(statePath) ?? Promise.resolve();
  // The judgment's own failure (a ledger append, a lookup) is ledgered, and when even that append fails it goes to
  // stderr; it never reaches the route already returned.
  const run = prior.then(job).catch((error: unknown) => reportModelHealthFailure(error, log) /* records reviewer.model_divergence_failed through log, or stderr when log throws */);
  modelJudgments.set(statePath, run);
  void run.finally(() => { if (modelJudgments.get(statePath) === run) modelJudgments.delete(statePath); });
}

/** Test seam and shutdown hook: wait for the queued model incident effects of `statePath`. */
export async function settleReviewerModelJudgment(statePath: string): Promise<void> {
  for (let pending = modelJudgments.get(statePath); pending !== undefined; pending = modelJudgments.get(statePath)) {
    await pending;
    if (modelJudgments.get(statePath) === pending) break;
  }
}

/** The revert PR request for the main-repair lane: the outcome-mix evidence, not failing checks. */
export function reviewerRegressionRevertRequest(incident: ReviewerIncident & { offending: OffendingMerge }): MainRepairRevertRequest {
  return {
    branch: "main", headSha: incident.regressedSha, offendingSha: incident.offending.sha,
    ...(incident.offending.pr === null ? {} : { offendingPr: incident.offending.pr }),
    failingChecks: [], whyFixInsufficient: "no fix had returned the reviewer to its baseline",
    reason: { kind: "reviewer-regression", incidentId: incident.id, evidence: reviewerRegressionEvidenceText(incident) },
  };
}

/** The newest non-healed sha the history names: the seed's stand-in for "origin/main then". */
function newestReviewerSha(state: ReviewerHealthState): string | null {
  const newest = Object.values(state.shas).filter((rec) => !rec.healed).sort((a, b) => b.seq - a.seq)[0];
  return newest?.sha ?? null;
}

const chains = new Map<string, Promise<unknown>>();
const seeding = new Map<string, Promise<unknown>>();

/**
 * The daemon's entry: evaluations of one state file run one at a time (reviews run in parallel),
 * and the first boot's seed — a whole-union read — runs in the background while reviews route as
 * today. Any failure routes normally and is ledgered; it never blocks a review.
 */
export async function evaluateReviewerHealth(
  ...args: Parameters<typeof evaluateReviewerHealthNow>
): Promise<ReviewerHealthDecision> {
  const [, statePath, , , , , log] = args;
  if (seeding.has(statePath)) return { route: "normal", reason: "reviewer health is seeding from the ledger union", current: null };
  if (loadReviewerHealthState(statePath).cursor === null) {
    const seed = evaluateReviewerHealthNow(...args).catch((error: unknown) => {
      log("reviewer.health_unavailable", { phase: "seed", error: String((error as Error)?.message ?? error) });
    }).finally(() => seeding.delete(statePath));
    seeding.set(statePath, seed);
    return { route: "normal", reason: "reviewer health is seeding from the ledger union", current: null };
  }
  const prior = chains.get(statePath) ?? Promise.resolve();
  const run = prior.then(() => evaluateReviewerHealthNow(...args), () => evaluateReviewerHealthNow(...args));
  // The chain only orders the next evaluation; this caller awaits `run` below and ledgers its failure.
  chains.set(statePath, run.catch(() => undefined /* deliberate: ordered, not swallowed; see the await below */));
  try {
    return await run;
  } catch (error) {
    log("reviewer.health_unavailable", { phase: "evaluate", error: String((error as Error)?.message ?? error) });
    return { route: "normal", reason: `reviewer health unavailable: ${String((error as Error)?.message ?? error)}`, current: null };
  }
}

/** Test seam: wait for a background seed of `statePath` to settle. */
export async function settleReviewerHealthSeed(statePath: string): Promise<void> {
  await seeding.get(statePath);
}

/** The live ledger's inode and where its last complete line ends, from ONE open descriptor, so the
 *  size and the bytes read belong to the same file. An absent live ledger has no prefix. */
function liveLedgerPrefix(path: string): { live: { ino: number } | undefined; prefix: number } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { live: undefined, prefix: 0 };
    throw error;
  }
  const chunk = Buffer.allocUnsafe(64 * 1024);
  try {
    const { ino, size } = fstatSync(fd);
    let end = size;
    let newline = -1;
    let start = 0;
    while (end > 0 && newline < 0) {
      start = Math.max(0, end - chunk.length);
      newline = chunk.subarray(0, readSync(fd, chunk, 0, end - start, start)).lastIndexOf(0x0a);
      end = start;
    }
    return { live: { ino }, prefix: newline < 0 ? 0 : start + newline + 1 };
  } finally {
    closeSync(fd);
  }
}

/**
 * The incremental reader: rotations newer than the cursor whole, then the live ledger from the
 * cursor's offset while its inode holds (else from its start). A re-read row is harmless: counts are
 * sets of PR heads. With no cursor this is the seed: one streaming, step-filtered pass of the union.
 */
export async function readReviewerHealthRows(stateDir: string, cursor: ReviewerHealthCursor | null): Promise<{ rows: Array<Record<string, unknown>>; cursor: ReviewerHealthCursor }> {
  let names: string[] = [];
  try {
    names = readdirSync(stateDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error; // an absent state dir is an empty ledger
  }
  const rotations = ledgerRotationEntries(names, stateDir).map((e) => basename(e.path)).sort();
  const newest = rotations.at(-1);
  const livePath = ledgerLivePath(stateDir);
  const { live, prefix } = liveLedgerPrefix(livePath);
  const rotated = cursor === null || (newest !== undefined && (cursor.afterRotation === undefined || newest > cursor.afterRotation));
  const sameLive = cursor !== null && !rotated && live !== undefined && cursor.liveIno === live.ino && prefix >= cursor.liveOffset;
  const rows: Array<Record<string, unknown>> = [];
  const nothingNew = sameLive && prefix === cursor.liveOffset;
  if (!nothingNew) {
    const io = {
      readdirSync, existsSync,
      // The live file is read only to its last complete line; the next read resumes there.
      createReadStream: (path: string, options?: { start?: number }) =>
        createReadStream(path, path === livePath ? { ...options, end: Math.max(0, prefix - 1) } : options),
    };
    const stream = openLedgerUnion(stateDir, {
      step: REVIEWER_HEALTH_READ_STEPS, dedupe: false, includeLive: prefix > 0,
      ...(cursor === null ? {} : { afterRotation: rotated ? cursor.afterRotation : newest }),
      ...(sameLive ? { liveStartOffset: cursor.liveOffset } : {}),
    }, io);
    for await (const row of stream) rows.push(row);
  }
  return { rows, cursor: { ...(newest === undefined ? {} : { afterRotation: newest }), liveOffset: prefix, ...(live === undefined ? {} : { liveIno: live.ino }) } };
}

/** The operator's explicit choice of a fix PR the healed reviewer merges instead of the revert, when the
 *  revert no longer applies (`--with-pr <n>`, or `--clear`). Its `rmd reviewer-heal` verb is not registered
 *  yet: a new CLI-only verb needs a row in the console-parity baseline, the operator's call, so a conflict's
 *  escalation no longer offers it (W1-T14351); it recommends letting the incident close itself. */
export function reviewerHealCommand(rest: readonly string[], statePath: string, clock: Pick<Clock, "iso">,
  out: (line: string) => void, err: (line: string) => void): number {
  const state = loadReviewerHealthState(statePath);
  if (rest.includes("--clear")) {
    state.operatorHeal = null;
    saveReviewerHealthState(statePath, state);
    out("reviewer-heal: cleared; the healed reviewer reverts the offending merge");
    return 0;
  }
  const at = rest.indexOf("--with-pr");
  const value = at < 0 ? undefined : rest[at + 1];
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) {
    err("usage: reviewer-heal --with-pr <n> | --clear");
    return 2;
  }
  state.operatorHeal = { withPr: Number(value), at: clock.iso() };
  saveReviewerHealthState(statePath, state);
  out(`reviewer-heal: the healed reviewer merges PR #${value} on origin/main${state.incident ? ` for ${state.incident.id}` : " once an incident opens"}`);
  return 0;
}

let loadedSha: { value: string | null } | undefined;

/** The HEAD of the checkout this module was loaded from: the boot head in the daemon, the tree's sha
 *  in a fresh-tree or healed child. Read once per process; nothing moves a reviewer checkout (W1-T445). */
export function loadedReviewerCodeSha(read: () => string = () => checkoutHeadSha(fileURLToPath(new URL("../../", import.meta.url)))): string | null {
  if (loadedSha === undefined) {
    try {
      const sha = read().trim();
      loadedSha = { value: SHA.test(sha) ? sha : null };
    } catch {
      loadedSha = { value: null }; // deliberate: an unreadable checkout records no sha; the row stays legacy-attributable
    }
  }
  return loadedSha.value;
}

/** A checkout's HEAD sha read from its git files, spawning nothing: `.git` (a dir, or a worktree's
 *  `gitdir:` pointer file), HEAD, then the ref it names in the worktree or common dir or packed-refs. */
export function checkoutHeadSha(root: string): string {
  // Each file is read once and its absence classified from the read's own error: no check-then-read.
  const dotGit = join(root, ".git");
  const pointer = readOptional(dotGit);
  let gitDir = dotGit;
  if (pointer !== undefined) {
    const named = /^gitdir:\s*(.+)$/m.exec(pointer);
    if (!named) throw new Error(`${dotGit} names no gitdir`);
    gitDir = resolve(root, named[1]!.trim());
  }
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (SHA.test(head)) return head;
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
  if (ref === undefined) throw new Error(`${gitDir}/HEAD names neither a sha nor a ref`);
  const commonDir = readOptional(join(gitDir, "commondir"));
  const common = commonDir === undefined ? gitDir : resolve(gitDir, commonDir.trim());
  for (const dir of [gitDir, common]) {
    const loose = readOptional(join(dir, ref));
    if (loose !== undefined) return loose.trim();
  }
  const line = (readOptional(join(common, "packed-refs")) ?? "").split("\n").find((l) => l.endsWith(` ${ref}`));
  if (line === undefined) throw new Error(`${ref} is not resolvable in ${common}`);
  return line.split(" ")[0]!;
}

/** A file's text, or undefined when there is no FILE there (absent, or a directory). Any other
 *  failure — permissions, I/O — is thrown: it is not an absence. */
function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Test seam: forget the memoized loaded sha. */
export function resetLoadedReviewerCodeSha(): void {
  loadedSha = undefined;
}

/** The fields a review row adds so its outcome is attributable: the judging code's sha on every
 *  terminal row, and a healed child's incident id. Nothing on any other step. */
export function reviewerHealthRowFields(step: string, incidentId: string | undefined, codeSha: () => string | null = loadedReviewerCodeSha): Record<string, unknown> {
  if (!(REVIEWER_HEALTH_STEPS as readonly string[]).includes(step) && step !== REVIEWER_SHADOW_VERDICT_STEP) return {};
  const sha = codeSha();
  const incident = str(incidentId);
  return { ...(sha === null ? {} : { reviewer_code_sha: sha }), ...(incident === undefined ? {} : { incident_id: incident }) };
}

/** A shadow review's step: renamed so no other ledger reader can take it for a real one. */
export function reviewerShadowStep(step: string, shadow: boolean): string {
  return shadow ? `${REVIEWER_SHADOW_STEP_PREFIX}${step}` : step;
}

/** The state file beside the ledger. */
export function reviewerHealthStatePath(stateDir: string): string {
  return join(stateDir, REVIEWER_HEALTH_FILENAME);
}

/** Read the existing checkpoint as evidence only; never evaluate incidents or select a review route. */
export function reviewerHealthEvidence(stateDir: string, codeSha: string | null = loadedReviewerCodeSha()) {
  const identity = { observe_only: true as const, reviewer_code_sha: codeSha };
  try {
    const text = readOptional(reviewerHealthStatePath(stateDir));
    if (text === undefined) return { ...identity, status: "unavailable" as const, reason: "reviewer-health checkpoint absent" };
    const saved = JSON.parse(text) as Partial<ReviewerHealthState> | null;
    if (saved?.version !== REVIEWER_HEALTH_VERSION) throw new Error("unsupported reviewer-health checkpoint version");
    const state = { ...emptyReviewerHealthState(), ...saved };
    return {
      ...identity, status: "available" as const, seeded_at: state.seededAt,
      current: codeSha === null ? null : judgeReviewerSha(state, codeSha),
      incident_id: state.incident?.id ?? null,
      model_incidents: Object.values(state.modelIncidents).map(({ id, model }) => ({ id, model })),
    };
  } catch (error) {
    return { ...identity, status: "unavailable" as const,
      reason: `reviewer-health evidence unreadable (${String((error as Error)?.message ?? error)})` };
  }
}

/** git in a directory, for the default seams: the hardened leaf, off the event loop. */
export function gitIn(dir: string): GitText {
  const git = (args: string[]) => hostWorktreeGitAsync(dir, args, { maxBuffer: 256 * 1024 * 1024 });
  return Object.assign(git, { readOrigin: () => git(["config", "--get", "--default", "", "remote.origin.url"]) });
}
