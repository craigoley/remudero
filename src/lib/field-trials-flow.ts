import { deriveFixLineageInput } from "./field-trials-fix-lineage.js";
import { readFixLineageLedger } from "./fix-lineage-replay.js";
import type { SiteFixLineageSource } from "./field-trials-site-import.js";
/**
 * lib/field-trials-flow.ts — W1-T4574: FIELD TRIALS FROM OUR OWN FLOW.
 *
 * An operator-invoked, resumable snapshot joining each opted-in repository's audited three-form
 * ledger union with its GitHub history (field-trials-github.ts) into five OBSERVATIONAL families —
 * model adoption, the automation funnel, PR repair/correctness signals, censored flow/recovery
 * times and learning-loop yield — by source x week x task class. The families, their denominators
 * and what is deferred are specified in docs/research/model-evidence-program.md ("Field trials
 * from our own flow"). No family estimates a causal effect; `causalClaims` says so.
 *
 * INVARIANTS. A merge is never a deployment (only a successful GitHub deployment or a daemon boot
 * at or after the merge commit is); a green check never moves a PR into a correctness bucket;
 * unknown, censored and missing-join are counted, never zero. Partitions carry an input hash, so a
 * late page or a ledger repair rebuilds only what it touches.
 *
 * PRIVACY. The snapshot is private. {@link buildFieldTrialsRelease} is the only export: consent
 * checked per repository, salted pseudonyms, small cells withheld, and REFUSED if any private join
 * key appears. Falsifier: test/field-trials-flow.test.ts (merge-as-deployment reddens it).
 */
import { ciRemedyExecutionOf, ciRemedyExecutionReport, type CiRemedyExecution } from "./ci-remedy-execution.js";
import { importedModuleOf, preventionRegistrationsOf, preventionAdoption, type ImportedModuleEvidence, type PreventionSourceRegistration } from "./prevention-source-evidence.js";
import { servedTrialCohorts, trialRevisionPins, type TrialRevisionPins } from "./field-trials-cohorts.js";
import { JUDGE_SETTLEMENT_STEPS, JUDGE_TRIAL_CELL_VERSION, JUDGE_TRIAL_STEPS, judgeReplayAges, judgeSettlementEvidence, projectJudgeSettlementRow, judgeTrialCellKey, judgeTrialCells, judgeTrialRows, projectJudgeTrialRow,
  type JudgeReplayAge, type JudgeSettlementProjection, type JudgeTrialCell, type JudgeTrialProjection, type JudgeTrialRow } from "./field-trials-judges.js";
import { buildControlledFieldTrialsRelease, deriveRegisteredEpoch, SITE_SECONDARY_COMMIT, type ControlledReleaseInput,
  type ControlledReleaseResult, type LedgerEpochFacts } from "./field-trials-controlled-release.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { projectRepairCostContext, repairCostCells, repairCostsByPull, type RepairCostContext, type RepairCostReport } from "./repair-cost-evidence.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { buildModelFieldNoteCandidate, FIELD_NOTE_WINDOWS_VERSION, LEDGER_LINES_FULL_REASON, LEDGER_NOT_PROVIDED_REASON, parseFieldNoteWindows,
  parseSiteConsentRegistry, PINNED_SITE_CONSENT_REGISTRY, sourceEndsAt, type AdoptionSelectedCell, type FieldNoteSnapshot, type FieldNoteWindow, type FieldNoteWindows } from "./field-trials-field-note.js";
export type { AdoptionSelectedCell } from "./field-trials-field-note.js";
import { joinVerifiedTaskOutcomes, type VerifiedAssignment } from "./benchmark-verified-outcome.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { quarantinedLedgerFingerprints } from "./field-trials-ledger-quarantine.js";
import { enabledWorkerProviders, loadConfig } from "./config.js";
import { ghInteractiveRead } from "./github-transport.js";
import { startInstallationTokenRefresh } from "./github-app.js";
import { buildGuidanceFromSite, coreVerifiedOutcomeReceipts, syncFieldNoteSiteImport, VERIFIED_OUTCOME_SOURCE_REPO, type FieldNoteExport, type SiteCrossLabReviewSource,
  type SiteDecisionModelsSource, type SiteImportOutcome, type SiteModelTrialsSource, type SiteRelease } from "./field-trials-site-import.js";
import { decisionModelsTriageRequests, deriveDecisionModelsInput } from "./field-trials-decision-models.js";
import { deriveCrossLabReviewInput, readCrossLabReviewLines } from "./field-trials-cross-lab-review.js";
import { deriveModelTrialsInput, readModelTrialRows } from "./field-trials-model-trials.js";
import { modelTrialActive, readCodexModelTrials, readModelTrialResult, readModelTrials, type ModelTrial } from "./model-trial.js";
import { buildModelGuidance, guidanceCopyDrafter, type GuidanceArm, type GuidanceCopyDrafter, type GuidanceGuardrails, type GuidanceUnit,
  type ModelGuidanceInput, type ModelGuidanceResult } from "./field-trials-model-guidance.js";
import { BAKEOFF_CANDIDATES } from "./inbox-bakeoff.js";
import { loadMounts, mountsPath, validateMounts } from "./mounts.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { renderWorkerSettings } from "./worker.js";
import { parse as parseYaml } from "yaml";
import { readReviewTriageLines, REVIEW_TRIAGE_ROLE, reviewTriageScores } from "./review-triage.js";
import { BENCHMARK_PAID_PILOT_VERSION, loadPaidPilotProtocol } from "./benchmark-paid-pilot.js";
import { parseRefreshSteps, recordFieldTrialsRefresh, refreshSection, type FieldTrialsRefresh, type IncompleteSource, type RefreshStep } from "./field-trials-refresh.js";
import type { IssueGateway } from "./escalate.js";
import { ingestFieldTrialsGithub, pacedGhApiFetch, observedCurrentHeadGreen, parseGithubStore, RUN_BRANCH_RE,
  type FieldTrialsGithubPass, type FieldTrialsGithubStore, type GithubCursor, type GithubPageFetch,
  type GithubPull, type GithubRepoStore } from "./field-trials-github.js";
import { fingerprintLedgerLine, isCollectionLimit, ledgerLivePath, ledgerRotationEntries, openLedgerUnion, readLedgerUnionRecords } from "./ledger-union.js";
import { deriveLearningChain, reviewFindingClassKey, type LearningChainPull, type LearningChainReport, type LearningChainRow,
  type LearningChainTask } from "./learning-chain.js";
import { interventionFromLedgerRow, mostChangedFile, OPERATOR_INTERVENTION_STEP } from "./operator-interventions.js";
import { loadPlanForLayout } from "./plan.js";
import { planDestinationRepository } from "./plan-destination.js";
import { readLastGoodOpsCatalogSnapshot } from "./ops-catalog-source.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { deriveReviewFindingOutcomes, findingAnswerFacts, type FindingAnswerFacts, type FindingOutcomeReport, type VerifiedFindingEvidence } from "./review-finding-outcomes.js";
import { deriveVerifiedReviewFindingEvidence, readReviewFindingEvidence, type FindingEvidenceInput, type FindingEvidenceReport } from "./review-finding-evidence.js";
import type { TaskCaseFile } from "./task-case-file.js";
import { MINTED_TASK_ID_RE } from "./task-linter.js";
import { attributeAttemptOutcome } from "./attempt-outcome-attribution.js";
import { publicCategoryOfLane, publicGuardrailClassOf, type GuardrailSignal, type PublicCategory,
  type PublicGuardrailClass } from "./public-model-vocabulary.js";
import { probeHostSecondaryUse, verifySecondaryUseReceipt, type HostSecondaryUse } from "./secondary-use-receipt.js";
import { resolvePrivateOfflineEval, type OfflineEvalResult } from "./offline-eval-resolver.js";
import { OPENWEIGHT_API_KEY_ENV, OpenWeightTruncatedReplyError } from "./worker-provider.js";

export const FIELD_TRIALS_FLOW_VERSION = "field-trials-flow-v1" as const;
export const FIELD_TRIALS_RELEASE_VERSION = "field-trials-release-v1" as const;
export const FIELD_TRIALS_CONSENT_VERSION = "field-trials-consent-v1" as const;
export const FIELD_TRIALS_MANIFEST_VERSION = "field-trials-release-manifest-v1" as const;

/** PRIMARY CONTROL: days after a merge in which a revert or a same-task follow-up merge is an adverse
 *  signal. Until the window elapses the PR reads window-immature (censored), never correct. */
export const FOLLOW_UP_WINDOW_DAYS = 14;
/** PRIMARY CONTROL: the smallest count a released cell may show. A cell below it is withheld whole;
 *  a count below it inside a larger cell is withheld, with a complementary withholding when a sum
 *  would otherwise reveal it. */
export const SMALL_CELL_MIN = 5;

export const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;
/** A task class or other stratum label allowed into a release verbatim; anything else reads `other`. */
export const SAFE_LABEL_RE = /^[a-z][a-z0-9_-]{0,39}$/;
/** A model name allowed into a release verbatim; anything else reads `other`. */
export const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const DAY_MS = 86_400_000;
const FLOW_STEPS = new Set(["run.start", "worker.assignment", "worker.attempt", "verdict", "pr.opened", "review.posted", "review.reviewer", "review.finding", "fix.finding_disposition",
  "fix.dispatch", "fix.remedy_path_execution", "escalation.issue_opened", "daemon.boot", "evidence_coverage.filed"]);
const LEARNING_CHECKS_STEP = "gate.fire_rates";
const REVIEW_GATE = "remudero-review";
/** W1-T10877: rows read only by the guardrails family; they stay out of every per-task family. */
const GUARDRAIL_STEPS = new Set(["inbox.drafted", "fix.done", "fix.exhausted", "fix.commit_refused", "fix.stood_down"]);
/** W1-T12423: rows read only by the judge family (lib/field-trials-judges.ts); they stay out of every other family and figure. */
const JUDGE_STEPS = new Set<string>(JUDGE_TRIAL_STEPS);
/** W1-T15908: the steps whose rows settle a live judge answer; review.posted is a flow step already. */
const JUDGE_SETTLEMENT_STEP_SET = new Set<string>(JUDGE_SETTLEMENT_STEPS);
const STAGES = ["eligible", "assigned", "worker", "pr", "review", "merge", "deployment", "verified"] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function iso(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? fixedClock(Date.parse(value)).iso() : null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** The Monday (UTC) that starts the ISO week holding `at`; the time stratum of every family. */
export function periodOf(at: string | null): string {
  if (at === null) return "unknown";
  const days = Math.floor(Date.parse(at) / DAY_MS);
  // 1970-01-01 was a Thursday: three days after the Monday that starts its ISO week.
  return fixedClock((days - (days + 3) % 7) * DAY_MS).iso().slice(0, 10);
}

export interface FlowRow {
  fingerprint: string;
  ts: string | null;
  step: string;
  host: string | null;
  actor: string | null;
  taskId: string | null;
  runId: string | null;
  assignmentId: string | null;
  requestedModel: string | null;
  selectedModel: string | null;
  selectedEffort?: string | null;
  provider?: string | null;
  servedModel: string | null;
  servedModelReason?: string | null;
  /** Bounded attempt and fix-terminal attribution fields (see projectOutcomeSignals). */
  outcomeSignals?: Readonly<Record<string, unknown>>;
  /** W1-T10877: a non-dispatch worker.attempt's own `lane`, and an inbox draft's lint verdict. */
  lane?: string;
  /** W1-T10878: how long a worker.attempt's call took; absent when the row reports none. */
  durationMs?: number;
  lintClean?: boolean;
  fixRoundId?: string;
  /** W1-T12423: a judge row's answers, latency and dollars; present only on a JUDGE_STEPS row. */
  judge?: JudgeTrialProjection;
  /** W1-T15908: a main.health.observed or review.posted row's settlement fields. Private: only a class leaves it. */
  settlement?: JudgeSettlementProjection;
  notionalCostUsd?: number | null;
  notionalCostReported?: boolean;
  repair?: RepairCostContext;
  importedModule?: ImportedModuleEvidence;
  remedyExecution?: CiRemedyExecution;
  preventions?: PreventionSourceRegistration[];
  taskClass: string | null;
  risk: string | null;
  workLane: string | null;
  stackPinned: { harness: boolean; prompt: boolean; tool: boolean; scorer: boolean; environment: boolean } | null;
  stackRevisions?: TrialRevisionPins;
  costUsd: number | null;
  billingMode: "api" | "subscription" | null;
  success: boolean | null;
  prRepo: string | null;
  prNumber: number | null;
  headSha: string | null;
  verdict: string | null;
  action: string | null;
  reviewModel: string | null;
  findingId: string | null;
  /** Round-independent finding identity from the receipt; null when the receipt predates it. */
  lineageKey: string | null;
  findingCategory: string | null;
  findingAnchorStatus: "verified" | "unsupported" | null;
  findingCaptureState: "unavailable" | "zero" | "captured" | "partial" | null;
  findingInvalidCount: number | null;
  findingDroppedCount: number | null;
  findingVerifiedCount: number | null;
  findingUnverifiedCount: number | null;
  /** W1-T15383: a review.finding's task-free class digest (category, path, normalized mechanism); its prose never leaves. */
  findingClassKey?: string | null;
  findingDecisionDigest?: string | null;
  /** W1-T17143: what a dispute label is judged from. Private: digests, a path and verdict booleans, never prose. */
  answerFacts?: FindingAnswerFacts;
  /** W1-T15383: the check names a fix.dispatch row's `ci_failures` carried. */
  ciFailureChecks?: string[];
  reviewGateState?: "success" | "failure";
  lessonChecks?: { gate: string; failedRuns: [number, number][]; observedRuns: [number, number][] }[];
  handFix?: { prNumber: number; classKey: string };
}

function flowRelevant(row: Record<string, unknown>): boolean {
  const step = String(row.step);
  return FLOW_STEPS.has(step) || GUARDRAIL_STEPS.has(step) || JUDGE_STEPS.has(step) || JUDGE_SETTLEMENT_STEP_SET.has(step) || step.endsWith(".scorecard") || step.endsWith(".gardener_judged")
    || (step === LEARNING_CHECKS_STEP && Array.isArray(row.lesson_checks))
    || step === OPERATOR_INTERVENTION_STEP
    || (row.actor === "operator" && typeof row.task_id === "string");
}

function projectHandFix(row: Record<string, unknown>): FlowRow["handFix"] {
  const intervention = interventionFromLedgerRow(row);
  if (!intervention) return undefined;
  const file = mostChangedFile(intervention);
  const prNumber = Number(/^pr#(\d+)/.exec(intervention.target)?.[1]);
  return file && Number.isSafeInteger(prNumber) && prNumber > 0
    ? { prNumber, classKey: `${intervention.cause_class}@${file}` } : undefined;
}

function projectLessonChecks(value: unknown[]): NonNullable<FlowRow["lessonChecks"]> {
  const runs = (raw: unknown): [number, number][] => Array.isArray(raw)
    ? raw.filter((run): run is [number, number] => Array.isArray(run) && run.length === 2
      && Number.isSafeInteger(run[0]) && run[0] > 0 && Number.isSafeInteger(run[1])) : [];
  return value.flatMap((raw) => {
    const entry = record(raw);
    const gate = text(entry?.gate);
    return entry && gate ? [{ gate, failedRuns: runs(entry.failed_runs), observedRuns: runs(entry.observed_runs) }] : [];
  });
}

/** Bounded attribution fields and output-retention states; prompts, bodies and file reasons stay out. */
function projectOutcomeSignals(row: Record<string, unknown>): Readonly<Record<string, unknown>> | undefined {
  if (row.step !== "worker.attempt" && !GUARDRAIL_STEPS.has(String(row.step))) return undefined;
  const cell = (value: unknown) => {
    const observed = record(value);
    return observed && typeof observed.state === "string"
      ? { state: observed.state, ...(typeof observed.value === "string" || typeof observed.value === "boolean"
        || (typeof observed.value === "number" && Number.isFinite(observed.value)) ? { value: observed.value } : {}) }
      : undefined;
  };
  const evidence = record(row.terminal_evidence);
  const terminal = evidence ? Object.fromEntries(["invocation", "allowanceRefused", "reservedUsd", "settledUsd"]
    .flatMap((key) => { const projected = cell(evidence[key]); return projected ? [[key, projected]] : []; })) : undefined;
  const tokens = record(row.tokens);
  const counted = tokens ? Object.fromEntries(Object.entries(tokens)
    .filter(([, value]) => typeof value === "number" && Number.isFinite(value))) : undefined;
  const retention = record(row.output_retention);
  const retained = retention ? Object.fromEntries(["text", "blocks", "stdout", "stderr", "completion"].flatMap((channel) => {
    const state = record(retention[channel])?.state;
    return typeof state === "string" && ["complete", "truncated", "unreadable", "malformed", "absent"].includes(state)
      ? [[channel, { state }]] : [];
  })) : undefined;
  const retry = record(row.guardrail_attempt);
  const guardrailAttempt = retry && (retry.signal === "relint-used" || retry.signal === "judge-retry")
    && Number.isSafeInteger(retry.attempt) && Number(retry.attempt) >= 1
    ? { signal: retry.signal, attempt: retry.attempt as number } : undefined;
  const pin = record(row.sampling_pin);
  const samplingPin = pin && text(pin.deployment) && (pin.temperature === null || Number.isFinite(pin.temperature))
    ? { deployment: pin.deployment as string, temperature: pin.temperature as number | null } : undefined;
  const signals: Record<string, unknown> = {
    ...(text(row.worker_failure) ? { worker_failure: row.worker_failure } : {}),
    ...(text(row.error_class) ? { error_class: row.error_class } : {}),
    ...(text(row.worker_exit) ? { worker_exit: row.worker_exit } : {}),
    ...(text(row.worker_exit_signal) ? { worker_exit_signal: row.worker_exit_signal } : {}),
    ...(text(row.selection_assignment_unavailable_reason)
      ? { selection_assignment_unavailable_reason: row.selection_assignment_unavailable_reason } : {}),
    ...(terminal && Object.keys(terminal).length > 0 ? { terminal_evidence: terminal } : {}),
    ...(counted && Object.keys(counted).length > 0 ? { tokens: counted } : {}),
    ...(retained && Object.keys(retained).length > 0 ? { output_retention: retained } : {}),
    ...(guardrailAttempt ? { guardrail_attempt: guardrailAttempt } : {}),
    ...(samplingPin ? { sampling_pin: samplingPin } : {}),
    ...(row.capacity_shortfall === true ? { capacity_shortfall: true } : {}),
  };
  return Object.keys(signals).length > 0 ? signals : undefined;
}

/** Only these fields leave the raw row; prompts, bodies and free text never enter the snapshot. */
export function projectFlowRow(row: Record<string, unknown>, fingerprint: string): FlowRow {
  const handFix = row.step === OPERATOR_INTERVENTION_STEP ? projectHandFix(row) : undefined;
  const assignment = record(row.worker_assignment);
  const benchmark = record(row.benchmark_run);
  const work = record(benchmark?.work);
  const taskClass = record(work?.taskClass);
  const risk = record(work?.risk);
  const lane = record(record(work?.shape)?.lane);
  const stack = record(benchmark?.stack);
  const evaluator = record(row.evaluator_provenance);
  const nonnegativeInteger = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? value as number : null;
  const pinned = (field: string) => record(stack?.[field])?.state === "observed";
  const url = PR_URL_RE.exec(String(row.pr_url ?? "")) ?? PR_URL_RE.exec(String(row.repair_pr_url ?? ""));
  const judge = JUDGE_STEPS.has(String(row.step)) ? projectJudgeTrialRow(row) : undefined;
  const settlement = JUDGE_SETTLEMENT_STEP_SET.has(String(row.step)) ? projectJudgeSettlementRow(row) : undefined;
  return {
    ...(judge ? { judge } : {}),
    ...(settlement ? { settlement } : {}),
    fingerprint, ts: iso(row.ts), step: String(row.step), host: text(row.host), actor: text(row.actor),
    taskId: text(row.task_id), runId: text(row.run_id),
    assignmentId: text(assignment?.id) ?? text(row.selection_assignment_id),
    requestedModel: text(record(assignment?.requested)?.model) ?? (GUARDRAIL_STEPS.has(String(row.step)) ? text(row.requested_model) : null),
    selectedModel: text(record(assignment?.selected)?.model),
    selectedEffort: text(record(assignment?.selected)?.effort), stackRevisions: trialRevisionPins(stack),
    provider: text(row.provider) ?? text(record(assignment?.selected)?.provider),
    servedModel: text(row.served_model),
    servedModelReason: text(row.served_model_reason),
    ...(projectOutcomeSignals(row) ? { outcomeSignals: projectOutcomeSignals(row) } : {}),
    ...(row.step === "worker.attempt" && (text(row.guardrail_lane) ?? text(row.lane)) ? { lane: (text(row.guardrail_lane) ?? text(row.lane))! } : {}),
    ...(row.step === "worker.attempt" && typeof row.worker_duration_ms === "number" && Number.isFinite(row.worker_duration_ms) && row.worker_duration_ms >= 0
      ? { durationMs: row.worker_duration_ms } : {}),
    ...(row.step === "inbox.drafted" && typeof row.lint_clean === "boolean" ? { lintClean: row.lint_clean } : {}),
    ...(text(row.round_id) ? { fixRoundId: row.round_id as string } : {}),
    notionalCostReported: Object.hasOwn(row, "notional_cost_usd"),
    repair: projectRepairCostContext(row),
    importedModule: importedModuleOf(benchmark?.loadedModule),
    remedyExecution: ciRemedyExecutionOf(row.prevention_execution),
    preventions: preventionRegistrationsOf(row.prevention_sources),
    notionalCostUsd: typeof row.notional_cost_usd === "number" && Number.isFinite(row.notional_cost_usd) && row.notional_cost_usd >= 0
      ? row.notional_cost_usd : null,
    taskClass: taskClass?.state === "observed" ? text(taskClass.value) : text(row.task_class),
    risk: risk?.state === "observed" ? text(risk.value) : text(row.risk),
    workLane: lane?.state === "observed" ? text(lane.value) : text(row.worker_rung),
    stackPinned: assignment ? { harness: pinned("harnessRevision"), prompt: pinned("promptRevision"),
      tool: pinned("toolRevision"), scorer: pinned("scorerRevision"), environment: pinned("environmentRevision") } : null,
    costUsd: typeof row.total_cost_usd === "number" && Number.isFinite(row.total_cost_usd) && row.total_cost_usd >= 0
      ? row.total_cost_usd : typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd) && row.cost_usd >= 0
        ? row.cost_usd : null,
    billingMode: row.billing_mode === "api" || row.billing_mode === "subscription" ? row.billing_mode : null,
    success: typeof row.success === "boolean" ? row.success : null,
    prRepo: url?.[1] ?? null, prNumber: url ? Number(url[2]) : Number.isSafeInteger(row.pr_number) ? row.pr_number as number : null,
    headSha: text(row.head_sha), verdict: text(row.verdict), action: text(row.action),
    reviewModel: text(evaluator?.servedModel) ?? text(evaluator?.requestedModel) ?? (row.step === "review.finding" ? text(row.served_model) : null),
    findingId: text(row.finding_id), lineageKey: text(row.lineage_key), findingCategory: text(row.category),
    findingAnchorStatus: row.capture_state === "verified" || row.capture_state === "unsupported" ? row.capture_state : null,
    findingCaptureState: ["unavailable", "zero", "captured", "partial"].includes(String(row.finding_capture_state))
      ? row.finding_capture_state as FlowRow["findingCaptureState"] : null,
    findingInvalidCount: nonnegativeInteger(row.finding_invalid_count), findingDroppedCount: nonnegativeInteger(row.finding_dropped_count),
    findingVerifiedCount: nonnegativeInteger(row.finding_verified_count), findingUnverifiedCount: nonnegativeInteger(row.finding_unverified_count),
    ...(row.step === "review.finding"
      ? { findingClassKey: reviewFindingClassKey({ category: row.category, path: record(row.anchor)?.path, mechanism: row.mechanism }) } : {}),
    ...(row.step === "review.posted" && row.context === REVIEW_GATE && (row.state === "success" || row.state === "failure")
      ? { reviewGateState: row.state } : {}),
    ...(row.step === "review.finding" || row.step === "review.posted" ? { findingDecisionDigest: text(row.review_decision_digest) } : {}),
    ...findingAnswerFacts(row),
    ...(row.step === "fix.dispatch" && Array.isArray(row.ci_failures)
      ? { ciFailureChecks: row.ci_failures.flatMap((failure) => text(record(failure)?.check) ?? []) } : {}),
    ...(row.step === LEARNING_CHECKS_STEP && Array.isArray(row.lesson_checks)
      ? { lessonChecks: projectLessonChecks(row.lesson_checks) } : {}),
    ...(handFix === undefined ? {} : { handFix }),
  };
}

export interface FieldTrialsLedgerRead {
  state: "observed" | "observed-partial" | "unavailable";
  reason: string | null;
  forms: { gzip: number; plain: number; live: number };
  malformedRows: number;
  duplicateRows: number;
  futureRows: number;
  /** W1-T14781: rows skipped by name from the reviewed quarantine; present only when one matched. */
  quarantinedRows?: number;
  quarantinedFingerprints?: string[];
  /** Absent in historical v1 snapshots; absence is not a measured zero. */
  invalidTimestampRows?: number;
  unreadSources: number;
  /** W1-T16361: the file names a read left unread, so a partial source says which. */
  unreadArchives?: string[];
  newestTs: string | null;
  rows: FlowRow[];
}

export function unavailableLedger(reason: string): FieldTrialsLedgerRead {
  return { state: "unavailable", reason, forms: { gzip: 0, plain: 0, live: 0 }, malformedRows: 0, duplicateRows: 0, futureRows: 0,
    invalidTimestampRows: 0, unreadSources: 0, newestTs: null, rows: [] };
}

const REPEATED_TEXTS = ["step", "host", "actor", "taskId", "runId", "requestedModel", "selectedModel", "selectedEffort", "provider",
  "servedModel", "servedModelReason", "taskClass", "risk", "workLane", "prRepo", "headSha", "verdict", "action", "reviewModel"] as const;
const OFTEN_EMPTY_PARTS = ["stackRevisions", "repair", "importedModule", "remedyExecution", "preventions"] as const;

/** W1-T18832: holds each repeated text, and each part that says "nothing recorded", once per read. The rows read the same. */
function sharedRows(): (row: FlowRow) => FlowRow {
  const texts = new Map<string, string>();
  const empty = projectFlowRow({}, "");
  const emptyParts = OFTEN_EMPTY_PARTS.map((field) => [field, empty[field], JSON.stringify(empty[field])] as const);
  return (row) => {
    const shared = row as unknown as Record<string, unknown>;
    for (const field of REPEATED_TEXTS) {
      const value = row[field];
      if (typeof value !== "string") continue;
      const held = texts.get(value);
      if (held === undefined) texts.set(value, value);
      else shared[field] = held;
    }
    for (const [field, part, printed] of emptyParts) if (JSON.stringify(row[field]) === printed) shared[field] = part;
    return row;
  };
}

/** Milliseconds since `start` on the monotonic clock. */
const monotonicSince = (start: number) => (): number => performance.now() - start;

/**
 * The audited three-form union: every form counted, exact replays of a line this read uses counted as duplicates once.
 *
 * W1-T18832: only a used line's fingerprint is remembered (a kept row, or one counted as quarantined, undated or
 * future-dated). Remembering every line reached the Set's limit on 2026-12-04; the union took each refusal for an
 * unreadable file, so 20 days of newer files went missing. A read that still reaches the limit stops there and says so.
 *
 * W1-T16361: a rotation during the read can list an archive and remove it before it is opened. The read is retried once
 * from a fresh listing; only a source the retry also leaves unread is partial, and it names the archives it could not read.
 *
 * W1-T18979: compaction can merge an archive away during the retry too, and its rows are then in a file the retry did not
 * list. So the read starts over as long as an unread archive is gone from the directory, for up to an hour in all.
 */
export async function readFieldTrialsLedger(stateDir: string, nowMs = systemClock.now(),
  quarantine: ReadonlySet<string> = quarantinedLedgerFingerprints(),
  /** W1-T14837: time since the read began, so a row the daemon appended during a long read is not future-dated. */
  elapsedMs: () => number = monotonicSince(performance.now()),
  /** W1-T16361: called after each attempt with its number and result. */
  onAttempt: (attempt: number, read: FieldTrialsLedgerRead) => void = () => {},
  attempt = 1,
  newSeen: () => Set<string> = () => new Set()): Promise<FieldTrialsLedgerRead> {
  let names: string[];
  try { names = readdirSync(stateDir); }
  catch {
    const reason = "ledger-source-unreadable";
    return unavailableLedger(reason);
  }
  const rotations = ledgerRotationEntries(names, stateDir);
  const forms = { gzip: rotations.filter((entry) => entry.form === "gzip").length,
    plain: rotations.filter((entry) => entry.form === "plain").length,
    live: names.includes(basename(ledgerLivePath(stateDir))) ? 1 : 0 };
  if (rotations.length + forms.live === 0) return { ...unavailableLedger("ledger-source-missing"), forms };
  const seen = newSeen();
  const share = sharedRows();
  const rows: FlowRow[] = [];
  let limitReached = false;
  let raw = "";
  let malformedRows = 0;
  let duplicateRows = 0;
  let futureRows = 0;
  const quarantined: string[] = [];
  let invalidTimestampRows = 0;
  let unreadSources = 0;
  const unreadArchives: string[] = [];
  let newestTs: string | null = null;
  for await (const accepted of openLedgerUnion(stateDir, {
    dedupe: false,
    onUnreadArchive: (path) => { unreadSources += 1; unreadArchives.push(basename(path)); },
    onUnreadLive: (path) => { unreadSources += 1; unreadArchives.push(basename(path)); },
    onMalformedRow: () => { malformedRows += 1; },
    onAcceptedRecord: (_accepted, line) => { raw = line; },
  })) {
    // Judged here, not in the callback: the union takes an error thrown there for an unreadable file.
    const ts = iso(accepted.ts);
    const fingerprint = fingerprintLedgerLine(raw);
    const quarantinedRow = quarantine.has(fingerprint);
    // A stray clock-forward row cannot create a future cohort or advance the source watermark.
    const future = ts !== null && Date.parse(ts) > nowMs + 5 * 60_000 + elapsedMs();
    const relevant = flowRelevant(accepted);
    if (quarantinedRow || ts === null || future || relevant) {
      if (seen.has(fingerprint)) { duplicateRows += 1; continue; }
      try { seen.add(fingerprint); } catch (error) {
        if (!isCollectionLimit(error)) throw error;
        limitReached = true;
        break;
      }
    }
    // A quarantined line is skipped by name and never marks the read partial (W1-T14781).
    if (quarantinedRow) { quarantined.push(fingerprint); continue; }
    if (ts === null) { invalidTimestampRows += 1; continue; }
    if (future) { futureRows += 1; continue; }
    if (newestTs === null || ts > newestTs) newestTs = ts;
    if (relevant) rows.push(share(projectFlowRow(accepted, fingerprint)));
  }
  const partial = limitReached ? LEDGER_LINES_FULL_REASON : unreadSources > 0 ? "ledger-source-unreadable" : malformedRows > 0 ? "ledger-source-malformed"
    : invalidTimestampRows > 0 ? "ledger-source-invalid-timestamp" : futureRows > 0 ? "ledger-source-future-dated" : null;
  const read: FieldTrialsLedgerRead = { state: partial ? "observed-partial" : "observed", reason: partial, forms, malformedRows, duplicateRows,
    futureRows, invalidTimestampRows, unreadSources, newestTs, rows,
    ...(unreadArchives.length > 0 ? { unreadArchives } : {}),
    ...(quarantined.length > 0 ? { quarantinedRows: quarantined.length, quarantinedFingerprints: quarantined } : {}) };
  onAttempt(attempt, read);
  const again = unreadSources > 0 && (attempt === 1 || (elapsedMs() < MERGED_AWAY_WINDOW_MS && mergedAway(stateDir, unreadArchives)));
  return again ? readFieldTrialsLedger(stateDir, nowMs, quarantine, elapsedMs, onAttempt, attempt + 1, newSeen) : read;
}

/** How long after its start a read may still start over. Past it the source is partial, so the field note waits a day. */
const MERGED_AWAY_WINDOW_MS = 60 * 60_000;

/** Whether an archive this read could not open is gone from the directory, which is what a merge leaves behind. */
function mergedAway(stateDir: string, unreadArchives: readonly string[]): boolean {
  return unreadArchives.some((name) => !existsSync(join(stateDir, name)));
}

/** W1-T18980: the sources this host holds a ledger for but could not read to the end. One it never had is no fault. */
export function incompleteSources(sources: FieldNoteSnapshot["provenance"]["sources"]): IncompleteSource[] {
  return sources.flatMap(({ label, ledger }) => {
    const endsAt = ledger?.reason === LEDGER_NOT_PROVIDED_REASON ? null : sourceEndsAt(ledger, 0);
    return endsAt === null ? [] : [{ source: label, reason: ledger!.reason, completeThrough: endsAt === 0 ? null : fixedClock(endsAt).iso() }];
  });
}

export interface FieldTrialsSource {
  label: string;
  repo: string;
  ledger: FieldTrialsLedgerRead;
}

type StageState =
  | { state: "reached"; at: string | null; humanReviewed: boolean }
  | { state: "missing-join"; reason: string }
  | { state: "censored" }
  | { state: "not-reached" };

/** Kaplan-Meier: the time by which a share `q` of units reached the event, open work censored. `null` = not reached. */
export function kaplanMeierQuantile(events: ReadonlyArray<{ ms: number; observed: boolean }>, q: number): number | null {
  const sorted = [...events].sort((a, b) => a.ms - b.ms || Number(b.observed) - Number(a.observed));
  let survival = 1;
  let atRisk = sorted.length;
  for (let i = 0; i < sorted.length;) {
    const at = sorted[i]!.ms;
    let observed = 0;
    let leaving = 0;
    for (; i < sorted.length && sorted[i]!.ms === at; i += 1) { leaving += 1; if (sorted[i]!.observed) observed += 1; }
    survival *= 1 - observed / atRisk;
    if (observed > 0 && survival <= 1 - q + 1e-12) return at;
    atRisk -= leaving;
  }
  return null;
}

type Unit = { key: string; digest: string };
type Partition<C> = { inputHash: string; cells: C };

type FunnelUnit = Unit & { stages: Record<(typeof STAGES)[number], StageState> };

export interface FunnelStageCell {
  denominator: number;
  reached: number;
  missingJoin: number;
  censored: number;
  /** Reached tasks whose pull request a person reviewed on GitHub, as far as its reviews were read. */
  humanReviewed: number;
  /** Always null, which means not recorded. No ledger row says that a person ran a command: hand commands and host jobs
   *  both log the actor `unknown`, so a count would read as 0 for a task that a person did touch. */
  humanTouched: null;
  missingReasons: Record<string, number>;
}

/** Each stage's denominator is the tasks that reached the stage it follows. The PR follows the
 *  assignment and review and merge both follow the PR, so a PR with no recorded worker call, or a
 *  merge with no observed review, stays visible rather than falling out of the funnel. */
const STAGE_FOLLOWS: Record<(typeof STAGES)[number], (typeof STAGES)[number] | null> = { eligible: null, assigned: "eligible",
  worker: "assigned", pr: "assigned", review: "pr", merge: "pr", deployment: "merge", verified: "merge" };

function funnelCells(units: FunnelUnit[]): { tasks: number; stages: Record<string, FunnelStageCell> } {
  const stages: Record<string, FunnelStageCell> = {};
  for (const stage of STAGES) {
    const follows = STAGE_FOLLOWS[stage];
    const entering = follows === null ? units : units.filter((unit) => unit.stages[follows].state === "reached");
    const cell: FunnelStageCell = { denominator: entering.length, reached: 0, missingJoin: 0, censored: 0, humanReviewed: 0, humanTouched: null, missingReasons: {} };
    for (const unit of entering) {
      const state = unit.stages[stage];
      if (state.state === "reached") { cell.reached += 1; if (state.humanReviewed) cell.humanReviewed += 1; }
      else if (state.state === "missing-join") { cell.missingJoin += 1; cell.missingReasons[state.reason] = (cell.missingReasons[state.reason] ?? 0) + 1; }
      else if (state.state === "censored") cell.censored += 1;
    }
    stages[stage] = cell;
  }
  return { tasks: units.length, stages };
}

type Duration = { ms: number; observed: boolean } | { excluded: "stopped" | "missing-join" | "no-start" };
type FlowUnit = Unit & { toPr: Duration; toMerge: Duration; toDeploy: Duration; commitToDeploy: Duration;
  retries: number; selfRepair: boolean; escalated: boolean };

export interface DurationCell {
  observed: number;
  censored: number;
  excluded: Record<string, number>;
  p50Ms: number | null;
  p90Ms: number | null;
}

function durationCell(values: Duration[]): DurationCell {
  const events = values.flatMap((value) => "ms" in value ? [value] : []);
  const excluded: Record<string, number> = {};
  for (const value of values) if ("excluded" in value) excluded[value.excluded] = (excluded[value.excluded] ?? 0) + 1;
  return { observed: events.filter((event) => event.observed).length, censored: events.filter((event) => !event.observed).length,
    excluded, p50Ms: kaplanMeierQuantile(events, 0.5), p90Ms: kaplanMeierQuantile(events, 0.9) };
}

function flowCells(units: FlowUnit[]) {
  return { tasks: units.length, toPr: durationCell(units.map((unit) => unit.toPr)),
    toMerge: durationCell(units.map((unit) => unit.toMerge)), toDeploy: durationCell(units.map((unit) => unit.toDeploy)),
    commitToDeploy: durationCell(units.map((unit) => unit.commitToDeploy)),
    retries: { none: units.filter((unit) => unit.retries === 0).length, one: units.filter((unit) => unit.retries === 1).length,
      twoOrMore: units.filter((unit) => unit.retries >= 2).length },
    selfRepair: units.filter((unit) => unit.selfRepair).length, escalated: units.filter((unit) => unit.escalated).length };
}

type RepairBucket = "adverse-signal" | "no-adverse-signal-in-window" | "window-immature" | "unknown";
type RepairUnit = Unit & { firstPass: string; reviewRounds: number | null; repairCommits: number | null; fixDispatches: number; reworkCost: RepairCostReport;
  toFirstObservedCurrentHeadGreen: Duration; reverted: boolean; followUp: boolean; bucket: RepairBucket };

function repairCells(units: RepairUnit[]) {
  const count = (predicate: (unit: RepairUnit) => boolean) => units.filter(predicate).length;
  const firstPass: Record<string, number> = {};
  for (const unit of units) firstPass[unit.firstPass] = (firstPass[unit.firstPass] ?? 0) + 1;
  const observed = units.filter((unit) => unit.reviewRounds !== null);
  return { mergedPrs: units.length, firstPass,
    reworkCost: repairCostCells(units.map((unit) => unit.reworkCost)),
    toFirstObservedCurrentHeadGreen: { ...durationCell(units.map((unit) => unit.toFirstObservedCurrentHeadGreen)),
      basis: "pr-created-to-observed-current-head-gate-success" as const, firstEver: "unavailable-retention-uncertified" as const },
    reviewRounds: { observed: observed.length, total: observed.reduce((sum, unit) => sum + unit.reviewRounds!, 0) },
    repairCommits: { observed: observed.length, total: observed.reduce((sum, unit) => sum + unit.repairCommits!, 0) },
    fixDispatches: units.reduce((sum, unit) => sum + unit.fixDispatches, 0),
    reverted: count((unit) => unit.reverted), followUp: count((unit) => unit.followUp),
    correctness: { "adverse-signal": count((unit) => unit.bucket === "adverse-signal"),
      "no-adverse-signal-in-window": count((unit) => unit.bucket === "no-adverse-signal-in-window"),
      "window-immature": count((unit) => unit.bucket === "window-immature"), unknown: count((unit) => unit.bucket === "unknown") },
    incidents: { state: "unavailable" as const, reason: "no-incident-source" } };
}

type AdoptionUnit = Unit & { requested: string | null; selected: string | null; served: string | null; servedMissing: string | null;
  /** W1-T10831: a joined boolean worker outcome, regardless of which component caused a failure. */
  callOutcomeKnown: boolean; verifiedOutcome: boolean | null };

function adoptionCells(units: AdoptionUnit[]) {
  const tally = (values: (string | null)[]) => {
    const out: Record<string, number> = {};
    for (const value of values) if (value !== null) out[value] = (out[value] ?? 0) + 1;
    return out;
  };
  return { assignments: units.length, requested: tally(units.map((unit) => unit.requested)),
    selected: tally(units.map((unit) => unit.selected)), served: tally(units.map((unit) => unit.served)),
    servedUnavailable: tally(units.map((unit) => unit.servedMissing)), bySelected: selectedCrossTab(units) };
}

function selectedCrossTab(units: AdoptionUnit[]): Record<string, AdoptionSelectedCell> {
  const out: Record<string, AdoptionSelectedCell> = {};
  for (const unit of units) {
    if (unit.selected === null) continue;
    const cell = Object.hasOwn(out, unit.selected) ? out[unit.selected]!
      : { assigned: 0, servedKnown: 0, callOutcomeKnown: 0, verifiedOutcomes: 0, verifiedSuccesses: 0 };
    cell.assigned += 1;
    cell.servedKnown += Number(unit.served !== null);
    cell.callOutcomeKnown += Number(unit.callOutcomeKnown);
    cell.verifiedOutcomes += Number(unit.verifiedOutcome !== null);
    cell.verifiedSuccesses += Number(unit.verifiedOutcome === true);
    Object.defineProperty(out, unit.selected, { value: cell, enumerable: true, configurable: true, writable: true });
  }
  return out;
}

type LearningUnit = Unit & { kind: "gardener-pr" | "evidence-followup" | "judgement";
  outcome: "accepted" | "declined" | "open" | "unknown" | "credit" | "debit"; reverted: boolean };

function learningCells(units: LearningUnit[]) {
  const count = (outcome: LearningUnit["outcome"]) => units.filter((unit) => unit.outcome === outcome).length;
  return { proposals: units.filter((unit) => unit.kind !== "judgement").length, accepted: count("accepted"),
    declined: count("declined"), open: count("open"), unknown: count("unknown"), credits: count("credit"), debits: count("debit"),
    followUpDefects: units.filter((unit) => unit.reverted).length,
    humanEffort: { state: "unavailable" as const, reason: "no-independent-human-effort-estimate" } };
}

type JudgeUnit = Unit & { row: JudgeTrialRow; cellVersion: typeof JUDGE_TRIAL_CELL_VERSION };

type GuardrailUnit = Unit & { modelId: string; category: PublicCategory; guardrailClass: PublicGuardrailClass; fired: boolean; row: string };

function guardrailCells(units: GuardrailUnit[]) {
  const [first] = units;
  return { modelId: first!.modelId, category: first!.category, guardrailClass: first!.guardrailClass,
    opportunities: units.length, fires: units.filter((unit) => unit.fired).length };
}

/** W1-T13866: append in place. A `push(...items)` passes every item as an argument and overflows the stack on a large fleet. */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

/** W1-T13866: group in place. Copying the bucket on every insert is quadratic in the bucket's size. */
function appendTo<K, T>(groups: Map<K, T[]>, key: K, item: T): void {
  const bucket = groups.get(key);
  if (bucket === undefined) groups.set(key, [item]);
  else bucket.push(item);
}

function withDigest<U extends Omit<Unit, "digest">>(unit: U): U & Unit {
  return { ...unit, digest: sha256(JSON.stringify(unit)) };
}

/** Recompute a partition only when the hash of its units changed; count what was rebuilt and reused. */
function rebuildFamily<U extends Unit, C>(family: string, units: U[], prior: Record<string, Partition<C>> | undefined,
  compute: (units: U[]) => C, rebuilt: string[], reused: { count: number }): Record<string, Partition<C>> {
  const groups = new Map<string, U[]>();
  for (const unit of units) appendTo(groups, unit.key, unit);
  const out: Record<string, Partition<C>> = {};
  for (const key of [...groups.keys()].sort()) {
    const inputHash = sha256(groups.get(key)!.map((unit) => unit.digest).sort().join("\n"));
    const before = prior?.[key];
    if (before?.inputHash === inputHash) { out[key] = before; reused.count += 1; continue; }
    out[key] = { inputHash, cells: compute(groups.get(key)!) };
    rebuilt.push(`${family}:${key}`);
  }
  return out;
}

export interface ModelTransition {
  source: string;
  host: string;
  model: string;
  firstRequestedAt: string | null;
  firstSelectedAt: string | null;
  firstServedAt: string | null;
  /** Assignments that selected this model but were served another one (a fallback), kept visible. */
  servedOtherwise: number;
  runtimeBoot: { state: "observed"; at: string; headSha: string } | { state: "unavailable"; reason: string };
  sourceMerge: { state: "observed"; at: string } | { state: "unavailable"; reason: string };
}

export interface FieldTrialsFlowSnapshot {
  version: typeof FIELD_TRIALS_FLOW_VERSION;
  asOf: string;
  state: "observed" | "observed-partial" | "unavailable";
  reasons: string[];
  refresh?: FieldTrialsRefresh;
  observational: true;
  causalClaims: "none";
  followUpWindowDays: number;
  /** Private assignment metadata coverage by source and selected model; absent revisions stay absent. */
  preventionExecution?: { source: string; repo: string; evidence: ReturnType<typeof ciRemedyExecutionReport> }[];
  preventionAdoption?: { source: string; repo: string; evidence: ReturnType<typeof preventionAdoption> }[];
  servedTrialCohorts?: { source: string; repo: string; evidence: ReturnType<typeof servedTrialCohorts> }[];
  assignmentTelemetry: { source: string; selectedModel: string; assignments: number; taskClass: number; risk: number;
    workLane: number; harnessPinned: number; promptPinned: number; toolPinned: number; scorerPinned: number;
    environmentPinned: number; attemptReceipts: number; nonStarterAssignments: number; costMissingAssignments: number;
    apiCostEstimateUsd: number; subscriptionNotionalUsd: number; servedModelKnownAssignments: number;
    workerOutcomeKnownAssignments: number; servedModelUnavailableReasons: Record<string, number> }[];
  /** Private: adoption assignments that took their class from the task's other assignments, and those left unknown because these disagree. */
  taskClassFill?: { source: string; filled: number; disagreed: number }[];
  /** Private finding-quality evidence. Never copied into the public release. No trusted labels are inferred from GitHub workflow state. */
  reviewFindingOutcomes: FindingOutcomeReport;
  reviewFindingEvidence: FindingEvidenceReport;
  provenance: { sources: { label: string; repo: string; ledger: Omit<FieldTrialsLedgerRead, "rows"> & { rows: number };
    github: { pulls: GithubCursor | null; commits: GithubCursor | null; deployments: GithubCursor | null;
      prs: number; commitsKnown: number; deploymentsKnown: number } }[];
    githubPass: FieldTrialsGithubPass | null };
  /** Private: PR numbers and task ids stay in this local snapshot and never reach a release. */
  links: { prs: number; matched: number; ambiguous: number; unmatched: number;
    byPath: { trailer: number; branch: number; ledger: number; multiplePaths: number };
    ledgerPrNotInGithub: number; githubOnlyTasks: number;
    unmatchedPrs: { source: string; number: number }[]; ambiguousPrs: { source: string; number: number; tasks: string[] }[] };
  families: {
    adoption: Record<string, Partition<ReturnType<typeof adoptionCells>>>;
    transitions: ModelTransition[];
    funnel: Record<string, Partition<ReturnType<typeof funnelCells>>>;
    repair: Record<string, Partition<ReturnType<typeof repairCells>>>;
    flow: Record<string, Partition<ReturnType<typeof flowCells>>>;
    learning: Record<string, Partition<ReturnType<typeof learningCells>>>;
    /** W1-T10877: private fires and opportunities per model|public category|public guardrail class. */
    guardrails: Record<string, Partition<ReturnType<typeof guardrailCells>>>;
    /** W1-T12423: private judge figures per source|week|basis|role|model|model surface|corpus digest. Never released. */
    judges: Record<string, Partition<JudgeTrialCell>>;
    /** W1-T15383: each lesson's finding class, filed task, that task's merge and recurrence after it. Private; never released. */
    learningChain: LearningChainReport;
  };
  /** W1-T14853: each decision-model candidate's newest replay per role and whether it is stale. Private; a record only. */
  judgeReplayAges: JudgeReplayAge[];
  rebuild: { rebuiltPartitions: string[]; reusedPartitions: number };
  /** Every private join key this snapshot saw, so a release can be refused if one leaks. */
  privateKeys: string[];
}

export interface FieldTrialsFlowInput {
  asOf: string;
  sources: FieldTrialsSource[];
  github: FieldTrialsGithubStore;
  githubPass?: FieldTrialsGithubPass;
  /** W1-T15908: this run's own GitHub pass was online with no `--max-pages` bound. Only a repository's pulls sweep that
   *  pass completed settles a cached open pull, whatever its other GitHub work left pending; an offline or bounded run
   *  leaves it to per-pull read evidence (W1-T15996). */
  githubUnbounded?: boolean;
  prior?: FieldTrialsFlowSnapshot;
  caseFiles?: readonly TaskCaseFile[];
  /** Only an independently authenticated caller may supply this; the default ledger/GitHub path supplies none. */
  verifiedFindingEvidence?: readonly VerifiedFindingEvidence[];
  findingEvidence?: FindingEvidenceInput;
  /** W1-T15383: filed task records; a lesson is one whose origin names a finding class. Absent, the chain says so. */
  lessonTasks?: readonly LearningChainTask[];
  lessonCatalogComplete?: boolean;
}

function stratum(value: string | null): string {
  return value ?? "unknown";
}

function earliest(values: (string | null)[]): string | null {
  return values.filter((value): value is string => value !== null).sort()[0] ?? null;
}

function spanMs(from: string | null, to: string | null): number | null {
  if (from === null || to === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return ms >= 0 ? ms : null;
}

type SourceContext = {
  label: string;
  repo: string;
  store: GithubRepoStore | undefined;
  rows: FlowRow[];
  asOf: string;
  boots: FlowRow[];
  mergedByNumber: Map<number, GithubPull>;
  revertedAt: Map<number, string>;
};

/** Deployment is observed only from a successful GitHub deployment or a daemon boot at or after the
 *  merge commit on main. A merge alone never reaches this stage. */
function deploymentOf(ctx: SourceContext, pull: GithubPull): StageState {
  const deployments = Object.values(ctx.store?.deployments ?? {}).filter((item) => item.status.state === "success");
  if (deployments.length === 0 && ctx.boots.length === 0) return { state: "missing-join", reason: "no-deployment-evidence" };
  const mergeAt = pull.mergeCommitSha === null ? undefined : ctx.store?.commits[pull.mergeCommitSha];
  if (mergeAt === undefined) return { state: "missing-join", reason: "merge-commit-not-in-history" };
  const commits = ctx.store!.commits;
  const times = [
    ...deployments.filter((item) => item.sha !== null && (commits[item.sha] ?? "") >= mergeAt)
      .map((item) => "at" in item.status && item.status.at !== null ? item.status.at : item.createdAt),
    ...ctx.boots.filter((boot) => boot.headSha !== null && (commits[boot.headSha] ?? "") >= mergeAt && boot.ts !== null
      && boot.ts >= pull.mergedAt!).map((boot) => boot.ts),
  ];
  const at = earliest(times);
  return at === null ? { state: "censored" } : { state: "reached", at, humanReviewed: false };
}

function evaluateTask(ctx: SourceContext, taskId: string, rows: FlowRow[], pulls: GithubPull[],
  caseFiles: readonly TaskCaseFile[] | undefined, taskClass: string | null): { funnel: FunnelUnit; flow: FlowUnit } {
  const at = (step: string) => earliest(rows.filter((row) => row.step === step).map((row) => row.ts));
  const start = earliest(rows.filter((row) => row.step === "run.start" || row.step === "worker.assignment").map((row) => row.ts))
    ?? earliest(rows.map((row) => row.ts));
  const humanReviewed = pulls.some((pull) => pull.detail.state === "observed" && pull.detail.reviews.human > 0);
  const reached = (when: string | null, reviewed = false): StageState => ({ state: "reached", at: when, humanReviewed: reviewed });
  const assignments = rows.filter((row) => row.step === "worker.assignment");
  const calls = rows.filter((row) => (row.step === "worker.attempt" || row.step === "verdict") && row.success !== null);
  const githubRead = ctx.store !== undefined && ctx.store.cursors.pulls.state !== "never-read" && ctx.store.cursors.pulls.state !== "unavailable";
  const ledgerPr = rows.some((row) => row.step === "pr.opened");
  const merged = pulls.filter((pull) => pull.mergedAt !== null).sort((a, b) => a.mergedAt!.localeCompare(b.mergedAt!));
  const open = pulls.some((pull) => pull.state === "open");
  const stages = {} as FunnelUnit["stages"];
  stages.eligible = reached(start);
  stages.assigned = assignments.length > 0 ? reached(at("worker.assignment")) : { state: "not-reached" };
  stages.worker = calls.length > 0 ? reached(earliest(calls.map((row) => row.ts)))
    : rows.some((row) => row.step === "verdict") ? { state: "not-reached" } : { state: "censored" };
  stages.pr = pulls.length > 0 ? reached(earliest(pulls.map((pull) => pull.createdAt)))
    : !githubRead ? { state: "missing-join", reason: "github-unavailable" }
      : ledgerPr ? { state: "missing-join", reason: "ledger-pr-not-in-github" }
        : rows.some((row) => row.step === "verdict") ? { state: "not-reached" } : { state: "censored" };
  const reviewAt = at("review.posted");
  stages.review = reviewAt !== null || pulls.some((pull) => pull.detail.state === "observed" && pull.detail.reviews.total > 0)
    ? reached(reviewAt, humanReviewed)
    : pulls.every((pull) => pull.detail.state !== "observed") ? { state: "missing-join", reason: "pr-detail-unavailable" }
      : open ? { state: "censored" } : { state: "not-reached" };
  stages.merge = merged.length > 0 ? reached(merged[0]!.mergedAt, humanReviewed) : open ? { state: "censored" } : { state: "not-reached" };
  const deployed = merged.length > 0 ? deploymentOf(ctx, merged[0]!) : { state: "not-reached" as const };
  stages.deployment = deployed.state === "reached" ? reached(deployed.at, humanReviewed) : deployed;
  stages.verified = verifiedStage(taskId, rows, caseFiles, ctx.asOf, humanReviewed);
  const duration = (state: StageState, from: string | null): Duration => {
    if (from === null) return { excluded: "no-start" };
    if (state.state === "reached") return state.at === null ? { excluded: "missing-join" } : { ms: spanMs(from, state.at) ?? 0, observed: true };
    if (state.state === "censored") return { ms: spanMs(from, ctx.asOf) ?? 0, observed: false };
    return { excluded: state.state === "missing-join" ? "missing-join" : "stopped" };
  };
  const lastCommit = merged[0]?.detail.state === "observed" ? merged[0].detail.commits.lastCommittedAt : null;
  const key = `${ctx.label}|${periodOf(start)}|${stratum(taskClass)}`;
  const funnel = withDigest({ key, stages });
  const flow = withDigest({ key, toPr: duration(stages.pr, start), toMerge: duration(stages.merge, start),
    toDeploy: duration(stages.deployment, start),
    commitToDeploy: merged.length === 0 ? { excluded: "stopped" as const } : duration(stages.deployment, lastCommit),
    retries: Math.max(0, new Set(rows.map((row) => row.runId).filter((id) => id !== null)).size - 1),
    selfRepair: rows.some((row) => row.step === "fix.dispatch"), escalated: rows.some((row) => row.step === "escalation.issue_opened") });
  return { funnel, flow };
}

/** Verification is W1-T4608's join over a case-file snapshot. No merge, check or deployment awards it. */
function verifiedStage(taskId: string, rows: FlowRow[], caseFiles: readonly TaskCaseFile[] | undefined, asOf: string,
  humanReviewed: boolean): StageState {
  if (caseFiles === undefined) return { state: "missing-join", reason: "no-case-file-snapshot" };
  const assignments: VerifiedAssignment[] = rows.filter((row) => row.step === "worker.assignment" && row.assignmentId !== null)
    .map((row) => ({ assignmentId: row.assignmentId!, taskId, runId: row.runId, assignedAt: row.ts, taskClass: row.taskClass,
      selectedModel: row.selectedModel, servedModel: null, billingMode: null, costUsd: null, attempted: true }));
  const { coverage } = joinVerifiedTaskOutcomes(assignments, caseFiles.filter((file) => file.taskId === taskId), asOf);
  if (coverage.completed > 0) return { state: "reached", at: null, humanReviewed };
  if (coverage.censored > 0) return { state: "censored" };
  if (coverage.reasons["closed-unmerged-unadjudicated"]) return { state: "not-reached" };
  return { state: "missing-join", reason: Object.keys(coverage.reasons)[0] ?? "no-assignment-to-verify" };
}

function repairUnits(ctx: SourceContext, taskOf: Map<string, string>, classOf: Map<string, string | null>,
  rowsByTask: Map<string, FlowRow[]>): RepairUnit[] {
  const reworkCosts = repairCostsByPull(ctx.rows, ctx.repo);
  const windowMs = FOLLOW_UP_WINDOW_DAYS * DAY_MS;
  const scanComplete = ctx.store?.cursors.pulls.state === "complete";
  const mergedByTask = new Map<string, GithubPull[]>();
  for (const pull of ctx.mergedByNumber.values()) {
    const task = taskOf.get(pull.nodeId);
    if (task !== undefined) appendTo(mergedByTask, task, pull);
  }
  return [...ctx.mergedByNumber.values()].map((pull) => {
    const task = taskOf.get(pull.nodeId);
    const mergedAt = Date.parse(pull.mergedAt!);
    const revertAt = ctx.revertedAt.get(pull.number);
    const reverted = revertAt !== undefined && Date.parse(revertAt) - mergedAt <= windowMs;
    const followUp = task !== undefined && (mergedByTask.get(task) ?? []).some((other) => other.nodeId !== pull.nodeId
      && Date.parse(other.mergedAt!) > mergedAt && Date.parse(other.mergedAt!) - mergedAt <= windowMs);
    const bucket: RepairBucket = reverted || followUp ? "adverse-signal"
      : Date.parse(ctx.asOf) - mergedAt < windowMs ? "window-immature"
        : !scanComplete ? "unknown" : "no-adverse-signal-in-window";
    const detail = pull.detail.state === "observed" ? pull.detail : null;
    const green = observedCurrentHeadGreen(pull, ctx.asOf);
    return withDigest({ key: `${ctx.label}|${periodOf(pull.mergedAt)}|${task === undefined ? "unlinked" : stratum(classOf.get(task) ?? null)}`,
      firstPass: detail === null ? "unavailable" : detail.checks.state, reviewRounds: detail?.reviews.changesRequested ?? null,
      toFirstObservedCurrentHeadGreen: green === null ? { excluded: "missing-join" as const }
        : { ms: Date.parse(green.completedAt) - Date.parse(pull.createdAt!), observed: true },
      repairCommits: detail === null ? null : Math.max(0, detail.commits.count - 1),
      reworkCost: reworkCosts.get(pull.number) ?? repairCostCells([]),
      fixDispatches: (rowsByTask.get(task ?? "") ?? []).filter((row) => row.step === "fix.dispatch").length,
      reverted, followUp, bucket });
  });
}

/**
 * The class of each plan task's assignments, or "disagree" when they name more than one. Only assignments of a plan task
 * count: a lane with no task writes its own name as the task id.
 */
function agreedTaskClasses(assignments: readonly FlowRow[]): Map<string, { taskClass: string } | "disagree"> {
  const classes = new Map<string, { taskClass: string } | "disagree">();
  for (const { taskId, taskClass } of assignments) {
    if (taskId === null || taskClass === null || !MINTED_TASK_ID_RE.test(taskId)) continue;
    const prior = classes.get(taskId);
    classes.set(taskId, prior === undefined || (prior !== "disagree" && prior.taskClass === taskClass) ? { taskClass } : "disagree");
  }
  return classes;
}

function adoptionUnits(ctx: SourceContext, caseFiles: readonly TaskCaseFile[] | undefined): { units: AdoptionUnit[]; transitions: ModelTransition[];
  classFill: { filled: number; disagreed: number } } {
  const recorded = ctx.rows.filter((row) => row.step === "worker.assignment" && row.assignmentId !== null);
  // An assignment that recorded no class takes the one its task's other assignments agree on, and stays unknown when they disagree.
  const classes = agreedTaskClasses(recorded);
  const classFill = { filled: 0, disagreed: 0 };
  const assignments = recorded.map((row) => {
    const agreed = row.taskClass === null && row.taskId !== null ? classes.get(row.taskId) : undefined;
    if (agreed === undefined) return row;
    if (agreed === "disagree") { classFill.disagreed += 1; return row; }
    classFill.filled += 1;
    return { ...row, taskClass: agreed.taskClass };
  });
  const filesByTask = new Map<string, TaskCaseFile[]>();
  for (const file of caseFiles ?? []) appendTo(filesByTask, file.taskId, file);
  const calls = new Map<string, FlowRow>();
  for (const row of ctx.rows) {
    if ((row.step === "worker.attempt" || row.step === "verdict") && row.assignmentId !== null) calls.set(row.assignmentId, row);
  }
  const units: AdoptionUnit[] = [];
  const transitions = new Map<string, ModelTransition>();
  const note = (host: string, model: string | null, field: "firstRequestedAt" | "firstSelectedAt" | "firstServedAt", at: string | null) => {
    if (model === null) return;
    const id = `${host}\n${model}`;
    const entry = transitions.get(id) ?? { source: ctx.label, host, model, firstRequestedAt: null, firstSelectedAt: null,
      firstServedAt: null, servedOtherwise: 0, runtimeBoot: { state: "unavailable", reason: "never-selected" },
      sourceMerge: { state: "unavailable", reason: "never-selected" } } as ModelTransition;
    entry[field] = earliest([entry[field], at]);
    transitions.set(id, entry);
  };
  for (const row of assignments) {
    const call = calls.get(row.assignmentId!);
    const host = stratum(row.host);
    const served = call?.servedModel ?? null;
    const { coverage } = joinVerifiedTaskOutcomes([{ assignmentId: row.assignmentId!, taskId: row.taskId, runId: row.runId,
      assignedAt: row.ts, taskClass: row.taskClass, selectedModel: row.selectedModel, servedModel: served,
      billingMode: null, costUsd: null, attempted: call !== undefined }], filesByTask.get(row.taskId ?? "") ?? [], ctx.asOf);
    units.push(withDigest({ key: `${ctx.label}|${host}|${row.ts?.slice(0, 10) ?? "unknown"}|${stratum(row.taskClass)}`,
      requested: row.requestedModel, selected: row.selectedModel, served,
      servedMissing: served !== null ? null : call === undefined ? "no-attempt" : "not-recorded",
      callOutcomeKnown: typeof call?.success === "boolean",
      verifiedOutcome: coverage.completed > 0 ? true : coverage.endedWithoutCompletion > 0 ? false : null }));
    note(host, row.requestedModel, "firstRequestedAt", row.ts);
    note(host, row.selectedModel, "firstSelectedAt", row.ts);
    note(host, served, "firstServedAt", call?.ts ?? null);
    if (served !== null && row.selectedModel !== null && served !== row.selectedModel) transitions.get(`${host}\n${row.selectedModel}`)!.servedOtherwise += 1;
  }
  for (const entry of transitions.values()) {
    if (entry.firstSelectedAt === null) continue;
    const boot = ctx.boots.filter((row) => stratum(row.host) === entry.host && row.headSha !== null && row.ts !== null
      && row.ts <= entry.firstSelectedAt!).sort((a, b) => b.ts!.localeCompare(a.ts!))[0];
    entry.runtimeBoot = boot === undefined ? { state: "unavailable", reason: "no-boot-before-first-selection" }
      : { state: "observed", at: boot.ts!, headSha: boot.headSha! };
    const committed = boot === undefined ? undefined : ctx.store?.commits[boot.headSha!];
    entry.sourceMerge = boot === undefined ? { state: "unavailable", reason: "no-runtime-boot" }
      : committed === undefined ? { state: "unavailable", reason: "boot-head-not-in-commit-history" } : { state: "observed", at: committed };
  }
  return { units, classFill, transitions: [...transitions.values()].sort((a, b) => `${a.host}\n${a.model}`.localeCompare(`${b.host}\n${b.model}`)) };
}

/** Draft validation uses inbox.drafted; bounded retry checks use each attributable producing call. */
const DRAFT_UNIT_LANES = new Set(["inbox-draft"]);

function guardrailAttribution(row: FlowRow) {
  return attributeAttemptOutcome({ ...row.outcomeSignals, success: row.success, served_model: row.servedModel,
    ...(row.servedModelReason != null ? { served_model_reason: row.servedModelReason } : {}),
    ...(row.costUsd != null ? { total_cost_usd: row.costUsd } : {}) });
}

/** Join terminal fix events to the final worker attempt in their round, within the caller's run.
 * Exhaustion has no round id in production; it belongs to the latest preceding round in that run. */
function guardrailFixRounds(rows: FlowRow[]) {
  const rounds = new Map<string, { attempt: FlowRow; events: FlowRow[] }>();
  const aliases = new Map<string, string>();
  const latest = new Map<string, string>();
  const context = (row: FlowRow) => JSON.stringify([row.host, row.taskId, row.runId]);
  const identities = (row: FlowRow) => [
    ["round", row.fixRoundId ?? row.repair?.roundId], ["worker", row.repair?.workerRunId], ["assignment", row.assignmentId],
  ].flatMap(([kind, id]) => id ? [JSON.stringify([context(row), kind, id])] : []);
  const ordered = [...rows].sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? "")
    || Number(b.step === "worker.attempt") - Number(a.step === "worker.attempt"));
  for (const row of ordered) {
    const ids = identities(row);
    if (row.step === "worker.attempt" && (row.repair?.rung === "fix" || row.lane === "fix" || row.workLane === "fix")) {
      if (ids.length === 0) continue;
      const key = ids[0]!;
      const round = rounds.get(key) ?? { attempt: row, events: [] };
      round.attempt = row;
      rounds.set(key, round);
      for (const id of ids) aliases.set(id, key);
      latest.set(context(row), key);
    } else if (GUARDRAIL_STEPS.has(row.step) && row.step !== "inbox.drafted") {
      if (ids.length === 0 && (row.taskId === null || row.runId === null)) continue;
      // An explicit but unjoined round must never borrow an earlier round's attribution.
      const key = ids.length > 0 ? aliases.get(ids[0]!) : latest.get(context(row));
      if (ids.length > 0) {
        if (key === undefined) latest.delete(context(row));
        else latest.set(context(row), key);
      }
      if (key !== undefined) rounds.get(key)!.events.push(row);
    }
  }
  return [...rounds.values()].filter(({ attempt, events }) => {
    const { outcome } = guardrailAttribution(attempt);
    const signalled = events.some((row) => {
      const signals = row.outcomeSignals;
      if (signals === undefined) return false;
      return signals.worker_exit === "signal" || text(signals.worker_exit_signal) !== null;
    });
    return (outcome === "success" || outcome === "model") && events.length > 0
      && signalled === false;
  });
}

/**
 * W1-T10877: one unit per (attributable call, draft or fix round) x guardrail class it could fire. Only a
 * worker.attempt attributeAttemptOutcome reads as success or model counts, so a pre-request refusal or an
 * infrastructure kill is neither a fire nor an opportunity; a lane that maps to no public category is excluded.
 */
function guardrailUnits(rows: FlowRow[]): GuardrailUnit[] {
  const assignments = new Map(rows.filter((row) => row.step === "worker.assignment" && row.assignmentId !== null)
    .map((row) => [row.assignmentId!, row]));
  const units: GuardrailUnit[] = [];
  const add = (row: FlowRow, modelId: string, lane: string | null, signals: Partial<Record<GuardrailSignal, boolean>>) => {
    const category = publicCategoryOfLane(lane);
    if (category === null) return;
    const classes = new Map<PublicGuardrailClass, boolean>();
    for (const [signal, fired] of Object.entries(signals)) {
      const guardrailClass = publicGuardrailClassOf(signal)!;
      classes.set(guardrailClass, classes.get(guardrailClass) === true || fired === true);
    }
    for (const [guardrailClass, fired] of classes) {
      units.push(withDigest({ key: `${modelId}|${category}|${guardrailClass}`, modelId, category, guardrailClass,
        fired: fired === true, row: row.fingerprint }));
    }
  };
  for (const row of rows) {
    if (row.step === "worker.attempt") {
      const assignment = row.assignmentId === null ? undefined : assignments.get(row.assignmentId);
      const lane = row.lane ?? row.workLane ?? assignment?.workLane ?? null;
      if (lane === null) continue;
      const { outcome, signal } = guardrailAttribution(row);
      if (outcome !== "success" && outcome !== "model") continue;
      const named = row.servedModel ?? assignment?.selectedModel ?? row.selectedModel;
      const modelId = named ?? "unknown";
      const retry = record(row.outcomeSignals?.guardrail_attempt);
      if (retry) add(row, modelId, lane, { [retry.signal as GuardrailSignal]: Number(retry.attempt) > 1 });
      // A pinned deployment is an opportunity; the pin fires when the request carried a deterministic temperature.
      const pin = record(row.outcomeSignals?.sampling_pin);
      if (pin) add(row, modelId, lane, { "temperature-pin": pin.temperature !== null });
      const truncation = {
        "truncated-reply": signal === `reply-${OpenWeightTruncatedReplyError.name}`,
        "output-retention": Object.values(record(row.outcomeSignals?.output_retention) ?? {})
          .some((evidence) => record(evidence)?.state !== "complete") };
      // A cash call is metered: it passed the budget cap and the per-minute fit check, and fires either when refused.
      const allowance = record(record(row.outcomeSignals?.terminal_evidence)?.allowanceRefused);
      const metered = allowance?.state === "observed" && typeof allowance.value === "boolean" ? {
        "budget-refusal": allowance.value === true,
        "per-minute-shortfall": row.outcomeSignals?.capacity_shortfall === true || row.outcomeSignals?.worker_failure === "capacity_shortfall",
      } : {};
      if (DRAFT_UNIT_LANES.has(lane)) {
        if (named !== null && named !== undefined) add(row, modelId, lane, { ...truncation, ...metered });
        continue;
      }
      add(row, modelId, lane, { "draft-contract-dirty": signal === "draft-contract", ...truncation, ...metered,
        "served-model-unnamed": row.servedModel === null });
    } else if (row.step === "inbox.drafted") {
      const modelId = row.servedModel ?? row.requestedModel;
      if (modelId !== null) add(row, modelId, "inbox-draft", { "draft-contract-dirty": row.lintClean === false,
        "served-model-unnamed": row.servedModel === null });
    }
  }
  for (const { attempt, events } of guardrailFixRounds(rows)) {
    const row = events.findLast((event) => event.servedModel !== null || event.requestedModel !== null);
    const lane = attempt.lane ?? attempt.workLane ?? "fix";
    if (row === undefined) continue;
    const fingerprint = sha256([attempt.fingerprint, ...events.map((event) => event.fingerprint)].sort().join("\n"));
    add({ ...row, fingerprint }, (row.servedModel ?? row.requestedModel)!, lane,
      { "fix-rounds-exhausted": events.some((event) => event.step === "fix.exhausted") });
  }
  return units;
}

/**
 * W1-T10878: the model-attributable units the public guidance is measured on, over [start, end). A CALL is a unit of its own
 * lane's category. For repository-change the unit is the TASK: the model of its last run-task handoff, a success when a pull
 * request naming the task in its trailer merged on main, its cost every run-task call the task made. A task whose pull request
 * is still open has no outcome yet, and without a complete GitHub sweep no merge can be ruled out, so neither is a unit.
 */
export function guidanceUnits(rows: readonly FlowRow[], store: GithubRepoStore | undefined, window: { start: string; end: string }): GuidanceUnit[] {
  const assignments = new Map(rows.filter((row) => row.step === "worker.assignment" && row.assignmentId !== null).map((row) => [row.assignmentId!, row]));
  const units: GuidanceUnit[] = [];
  const handoffs = new Map<string, { last: FlowRow; costUsd: number | null }>();
  const modelOf = (row: FlowRow) => row.servedModel ?? assignments.get(row.assignmentId ?? "")?.selectedModel ?? row.selectedModel;
  const observedCost = (row: FlowRow) => row.billingMode === "api" ? row.costUsd : null;
  const attributable = (row: FlowRow) => { const { outcome } = guardrailAttribution(row); return outcome === "success" || outcome === "model" ? outcome : null; };
  for (const row of rows) {
    if (row.step !== "worker.attempt" || row.ts === null || row.ts < window.start || row.ts >= window.end) continue;
    const category = publicCategoryOfLane(row.lane ?? row.workLane ?? assignments.get(row.assignmentId ?? "")?.workLane);
    if (category === null) continue;
    const costUsd = observedCost(row);
    if (category === "repository-change") {
      // A fix round writes the same lane and names its own rung; it is no handoff.
      if (row.lane !== "run-task" || row.workLane === "fix" || row.taskId === null) continue;
      const prior = handoffs.get(row.taskId);
      handoffs.set(row.taskId, { last: prior === undefined || row.ts >= prior.last.ts! ? row : prior.last,
        costUsd: prior === undefined ? costUsd : prior.costUsd === null || costUsd === null ? null : prior.costUsd + costUsd });
      continue;
    }
    const outcome = attributable(row), modelId = modelOf(row);
    if (outcome !== null && modelId !== null) units.push({ modelId, category, success: outcome === "success", latencyMs: row.durationMs ?? null, costUsd });
  }
  if (store?.cursors.pulls.state !== "complete" || store.cursors.commits.state !== "complete") return units;
  const merged = new Set<string>(), open = new Set<string>();
  for (const pull of Object.values(store.pulls)) for (const task of pull.trailerTaskIds) {
    if (pull.mergedAt !== null && pull.mergeCommitSha !== null && store.commits[pull.mergeCommitSha] !== undefined) merged.add(task);
    else if (pull.state === "open") open.add(task);
  }
  for (const [task, { last, costUsd }] of handoffs) {
    const modelId = modelOf(last);
    if (modelId === null || attributable(last) === null || (open.has(task) && !merged.has(task))) continue;
    units.push({ modelId, category: "repository-change", success: merged.has(task), latencyMs: last.durationMs ?? null, costUsd });
  }
  return units;
}

type GuidanceEvidence = { state: "observed" } & Pick<ModelGuidanceInput, "windowStart" | "windowEnd" | "units" | "guardrails" | "sourceRepos"
  | "consentRegistryRevision" | "sourceDigest"> | { state: "withheld"; reason: string };

/** W1-T10878: the whole UTC days a guidance release looks back over. */
const GUIDANCE_WINDOW_DAYS = 30;

/**
 * W1-T10878: what the guidance is measured on, from the sources that pass the field note's consent rules (W1-T10831): a live
 * aggregate grant, an active aggregate-public entry in the site registry, and a ledger here that was read to its end. It is
 * taken while the snapshot's rows are still held; the snapshot's own guardrail family has no source, so it is rebuilt here.
 */
export function modelGuidanceEvidence(args: { sources: readonly FieldTrialsSource[]; github: FieldTrialsGithubStore; consent: FieldTrialsConsent | string | null;
  nowIso: string; salt: string }): GuidanceEvidence {
  const { consent } = args;
  if (consent === null) return { state: "withheld", reason: "no-consent-receipt" };
  if (typeof consent === "string") return { state: "withheld", reason: consent };
  const active = new Set(PINNED_SITE_CONSENT_REGISTRY.entries.filter((entry) => entry.state === "active" && entry.scope === "aggregate-public")
    .map((entry) => entry.repository));
  const bareName = (repo: string) => repo.split("/").at(-1)!.toLowerCase();
  const included = args.sources.filter((source) => active.has(bareName(source.repo)) && source.ledger.reason !== LEDGER_NOT_PROVIDED_REASON
    && consent.repos.some((entry) => entry.repo.toLowerCase() === source.repo.toLowerCase() && entry.revoked !== true && entry.rights === "aggregate-opt-in"));
  if (included.length === 0) return { state: "withheld", reason: "no-aggregate-consent" };
  const endMs = Math.floor(Date.parse(args.nowIso) / DAY_MS) * DAY_MS, startMs = endMs - GUIDANCE_WINDOW_DAYS * DAY_MS;
  if (included.some((source) => (sourceEndsAt(source.ledger, startMs) ?? endMs) < endMs)) return { state: "withheld", reason: "source-incomplete-in-window" };
  const window = { start: fixedClock(startMs).iso(), end: fixedClock(endMs).iso() };
  const units: GuidanceUnit[] = [], guardrails: GuardrailUnit[] = [];
  for (const { repo, ledger } of included) {
    appendAll(units, guidanceUnits(ledger.rows, args.github.repos[repo], window));
    appendAll(guardrails, guardrailUnits(ledger.rows.filter((row) => row.step === "worker.assignment"
      || (row.ts !== null && row.ts >= window.start && row.ts < window.end))));
  }
  const family: GuidanceGuardrails = rebuildFamily("guardrails", guardrails, undefined, guardrailCells, [], { count: 0 });
  // Keyed, because an open hash over exact counts would let a reader test guesses against it.
  const digest = createHmac("sha256", args.salt).update(JSON.stringify([window, family]));
  for (const line of units.map((unit) => JSON.stringify(unit)).sort()) digest.update(`\n${line}`);
  const sourceDigest = digest.digest("hex");
  return { state: "observed", windowStart: window.start, windowEnd: window.end, units, guardrails: family, sourceDigest,
    sourceRepos: [...new Set(included.map((source) => bareName(source.repo)))].sort(), consentRegistryRevision: PINNED_SITE_CONSENT_REGISTRY.revision };
}

/** The evidence, or why there is none: a fault here withholds the guidance and never costs the pass its other figures. */
function guidanceEvidenceOrReason(args: Parameters<typeof modelGuidanceEvidence>[0]): GuidanceEvidence {
  try { return modelGuidanceEvidence(args); }
  catch (error) { return { state: "withheld", reason: `guidance-evidence-failed: ${error instanceof Error ? error.message : String(error)}` }; }
}

/** W1-T10878: the routing table of this checkout, the digest of its bytes, and each version of it since the window opened. */
export async function guidanceRouting(repoRoot: string, windowStart: string): Promise<Pick<ModelGuidanceInput, "mounts" | "routerRevision" | "history">> {
  const path = mountsPath(repoRoot), file = relative(repoRoot, path);
  const log = async (...args: string[]) => (await hostWorktreeGitAsync(repoRoot, ["log", ...args, "--format=%H %cI", "HEAD", "--", file])).split("\n").filter(Boolean);
  const history: { at: string; mounts: ModelGuidanceInput["mounts"] }[] = [];
  for (const line of [...await log(`--since=${windowStart}`), ...await log("-1", `--before=${windowStart}`)].reverse()) {
    const [sha, at] = line.split(" ") as [string, string];
    const text = await hostWorktreeGitAsync(repoRoot, ["show", `${sha}:${file}`]);
    try { history.push({ at: iso(at)!, mounts: validateMounts(parseYaml(text)) }); }
    catch (error) {
      // An old version today's reader refuses names no leads; the next readable one is compared with the one before it.
      console.error(JSON.stringify({ event: "field_trials.guidance_routing_version_unreadable", sha, reason: String(error) }));
    }
  }
  return { mounts: loadMounts(path), routerRevision: createHash("sha256").update(readFileSync(path)).digest("hex"), history };
}

/** W1-T10878: the models a registered, undecided trial or the inbox bake-off is measuring, with the work it measures them on. */
export function guidanceArms(repoRoot: string, stateDir: string, today: string): GuidanceArm[] {
  const trials = [...readModelTrials(repoRoot), ...readCodexModelTrials(repoRoot)].filter((trial) => modelTrialActive(trial, readModelTrialResult(stateDir, trial.id), today));
  return [...trials.flatMap((trial) => [trial.arms.baseline, trial.arms.candidate].flatMap(({ modelId }) =>
    (trial.reviews === true ? ["repository-change", "code-review"] as const : ["repository-change"] as const)
      .map((category): GuidanceArm => ({ modelId, category, provider: trial.provider ?? "claude" })))),
  ...BAKEOFF_CANDIDATES.map(({ model, billing }): GuidanceArm => ({ modelId: model, category: "long-context-drafting", provider: billing === "cash" ? "cash" : "claude" }))];
}

/** W1-T15908: when a completed GitHub sweep vouched for the store's pulls. A partial/page-bounded sweep and its
 *  page-one head observation do not establish that a particular cached pull was reached. */
function pullsReadAtOf(store: GithubRepoStore | undefined, unboundedReadAt: string | undefined): string | null {
  const cursor = store?.cursors.pulls;
  const readAt = cursor?.state === "complete" && unboundedReadAt !== undefined && cursor.asOf === unboundedReadAt ? cursor.asOf : null;
  return readAt !== null && Number.isFinite(Date.parse(readAt)) ? readAt : null;
}

function learningUnits(ctx: SourceContext, pullsByRepo: (repo: string) => GithubRepoStore | undefined): LearningUnit[] {
  const units: LearningUnit[] = [];
  for (const row of ctx.rows) {
    const key = (kind: string) => `${ctx.label}|${periodOf(row.ts)}|${kind}`;
    if (row.step.endsWith(".gardener_judged") && (row.verdict === "credit" || row.verdict === "debit")) {
      units.push(withDigest({ key: key("judgement"), kind: "judgement" as const, outcome: row.verdict as "credit" | "debit", reverted: false, row: row.fingerprint }));
    } else if (row.step === "evidence_coverage.filed" && row.action === "filed") {
      units.push(withDigest({ key: key("evidence-followup"), kind: "evidence-followup" as const, outcome: "unknown" as const, reverted: false, row: row.fingerprint }));
    } else if (row.step.endsWith(".scorecard") && row.prRepo !== null && row.prNumber !== null) {
      const store = pullsByRepo(row.prRepo);
      const pull = Object.values(store?.pulls ?? {}).find((candidate) => candidate.number === row.prNumber);
      const reverted = pull !== undefined && Object.values(store!.pulls).some((other) => other.revertsPr === pull.number && other.mergedAt !== null);
      units.push(withDigest({ key: key("gardener-pr"), kind: "gardener-pr" as const, reverted, row: row.fingerprint,
        outcome: pull === undefined ? "unknown" as const : pull.mergedAt !== null ? "accepted" as const : pull.state === "open" ? "open" as const : "declined" as const }));
    }
  }
  return units;
}

/**
 * Join every source's ledger with its repository's GitHub history and derive the five families.
 * Pure: the caller does all I/O. `prior` lets unchanged partitions be reused verbatim.
 */
export function buildFieldTrialsFlowSnapshot(input: FieldTrialsFlowInput): FieldTrialsFlowSnapshot {
  const units = { adoption: [] as AdoptionUnit[], funnel: [] as FunnelUnit[], flow: [] as FlowUnit[], repair: [] as RepairUnit[],
    learning: [] as LearningUnit[], guardrails: [] as GuardrailUnit[], judges: [] as JudgeUnit[] };
  const transitions: ModelTransition[] = [];
  const preventionExecutions: NonNullable<FieldTrialsFlowSnapshot["preventionExecution"]> = [];
  const preventionSources: NonNullable<FieldTrialsFlowSnapshot["preventionAdoption"]> = [];
  const trialCohorts: NonNullable<FieldTrialsFlowSnapshot["servedTrialCohorts"]> = [];
  const reasons: string[] = [];
  const privateKeys = new Set<string>();
  const assignmentTelemetry = new Map<string, FieldTrialsFlowSnapshot["assignmentTelemetry"][number]>();
  const findingRows: FlowRow[] = [];
  const chainRows: LearningChainRow[] = [];
  const chainPulls: LearningChainPull[] = [];
  const links: FieldTrialsFlowSnapshot["links"] = { prs: 0, matched: 0, ambiguous: 0, unmatched: 0,
    byPath: { trailer: 0, branch: 0, ledger: 0, multiplePaths: 0 }, ledgerPrNotInGithub: 0, githubOnlyTasks: 0,
    unmatchedPrs: [], ambiguousPrs: [] };
  const provenance: FieldTrialsFlowSnapshot["provenance"]["sources"] = [];
  const taskClassFill: NonNullable<FieldTrialsFlowSnapshot["taskClassFill"]> = [];
  // W1-T15908: the time of this run's own unbounded, online pass, whether or not its other reads all finished.
  const pass = input.githubUnbounded === true ? input.githubPass : undefined;
  const unboundedReadAt = pass !== undefined && pass.state !== "skipped" ? pass.asOf : undefined;
  const storeOf = (repo: string) => Object.entries(input.github.repos).find(([name]) => name.toLowerCase() === repo.toLowerCase())?.[1];
  for (const source of input.sources) {
    const store = storeOf(source.repo);
    const { rows: readRows, ...ledger } = source.ledger;
    // W1-T12423: judge rows enter only the judge family. Every other family and figure reads the rows without them.
    const judgeRows = readRows.filter((row) => JUDGE_STEPS.has(row.step));
    const ledgerRows = readRows.filter((row) => !JUDGE_STEPS.has(row.step) && row.step !== LEARNING_CHECKS_STEP
      && (row.step !== OPERATOR_INTERVENTION_STEP || row.actor === "operator"));
    // W1-T15908: live answers settle against this source's pulls, post-merge main CI and reviews.
    const judged = judgeTrialRows(source.label, judgeRows, judgeSettlementEvidence(input.asOf, Object.values(store?.pulls ?? {}), readRows, source.repo, pullsReadAtOf(store, unboundedReadAt)));
    for (const key of judged.privateKeys) privateKeys.add(key);
    for (const { settlement } of readRows) if (settlement !== undefined)
      for (const key of settlement.kind === "main-ci" ? [settlement.sha] : [settlement.head]) if (key !== null) privateKeys.add(key);
    for (const row of judgeRows) for (const key of [row.taskId, row.host, row.headSha]) if (key !== null) privateKeys.add(key);
    for (const row of judged.rows) units.judges.push(withDigest({ key: judgeTrialCellKey(row, periodOf), row, cellVersion: JUDGE_TRIAL_CELL_VERSION }));
    // Only these four bounded schemas feed the private finding fold. Avoid a second copy
    // of the entire fleet ledger and an unbounded spread-argument list on large rotations.
    for (const row of ledgerRows) if (row.step === "review.posted" || row.step === "review.reviewer" || row.step === "review.finding"
      || row.step === "fix.finding_disposition")
      findingRows.push(row);
    if (ledger.state !== "observed") reasons.push(`${source.label}:ledger:${ledger.reason}`);
    const pullsCursor = store?.cursors.pulls ?? null;
    if (pullsCursor?.state !== "complete") reasons.push(`${source.label}:github:${pullsCursor?.reason ?? pullsCursor?.state ?? "never-read"}`);
    provenance.push({ label: source.label, repo: source.repo, ledger: { ...ledger, rows: readRows.length },
      github: { pulls: pullsCursor, commits: store?.cursors.commits ?? null, deployments: store?.cursors.deployments ?? null,
        prs: Object.keys(store?.pulls ?? {}).length, commitsKnown: Object.keys(store?.commits ?? {}).length,
        deploymentsKnown: Object.keys(store?.deployments ?? {}).length } });
    privateKeys.add(source.repo);
    const pulls = Object.values(store?.pulls ?? {});
    const openedAt = new Map(pulls.map((pull) => [pull.number, Date.parse(pull.createdAt ?? "")]));
    // A partial read can still prove a recurrence. Only observed outcomes on this gate or a complete
    // review finding capture can establish exposure without a recurrence.
    const ledgerComplete = ledger.state === "observed";
    for (const row of readRows) if (row.handFix) chainRows.push({ repo: source.repo, step: row.step, taskId: null,
      prNumber: row.handFix.prNumber, handFixClassKey: row.handFix.classKey });
    for (const row of readRows) for (const check of row.lessonChecks ?? []) {
      for (const [prNumber, started] of check.failedRuns) {
        if (started >= (openedAt.get(prNumber) ?? Infinity)) chainRows.push({ repo: source.repo, step: row.step,
          taskId: null, prNumber, ciFailureChecks: [check.gate] });
      }
      if (ledgerComplete) for (const [prNumber, started] of check.observedRuns) {
        if (started >= (openedAt.get(prNumber) ?? Infinity)) chainRows.push({ repo: source.repo, step: row.step,
          taskId: null, prNumber, observedClasses: [`ci:${check.gate}`] });
      }
    }
    const reviewCaptureKey = (row: FlowRow) => JSON.stringify([row.prRepo ?? source.repo, row.prNumber, row.headSha, row.findingDecisionDigest]);
    const captures = new Map<string, Set<string>>();
    for (const row of ledgerRows) {
      if (row.step !== "review.finding" || !row.findingDecisionDigest || !row.findingId || !row.findingClassKey) continue;
      const key = reviewCaptureKey(row);
      let ids = captures.get(key);
      if (!ids) captures.set(key, ids = new Set());
      ids.add(row.findingId);
    }
    for (const row of ledgerRows) {
      if (row.step !== "review.finding" && row.step !== "review.posted" && row.step !== "fix.dispatch") continue;
      // A commit status lacks PR provenance. The publisher's receipt identifies which PR the review ran for.
      if (row.reviewGateState && row.prRepo === source.repo && row.prNumber !== null && row.headSha && row.ts
        && Date.parse(row.ts) >= (openedAt.get(row.prNumber) ?? Infinity)) {
        if (row.reviewGateState === "failure") chainRows.push({ repo: source.repo, step: row.step, taskId: null,
          prNumber: row.prNumber, ciFailureChecks: [REVIEW_GATE] });
        else if (ledgerComplete) chainRows.push({ repo: source.repo, step: row.step, taskId: null,
          prNumber: row.prNumber, observedClasses: [`ci:${REVIEW_GATE}`] });
      }
      const declaredFindings = (row.findingVerifiedCount ?? 0) + (row.findingUnverifiedCount ?? 0);
      const completeReview = ledgerComplete && row.step === "review.posted"
        && (row.findingCaptureState === "zero" || (row.findingCaptureState === "captured" && declaredFindings > 0
          && !!row.findingDecisionDigest && captures.get(reviewCaptureKey(row))?.size === declaredFindings));
      chainRows.push({ repo: row.prRepo ?? source.repo, step: row.step, taskId: row.taskId, prNumber: row.prNumber,
        findingClassKey: row.findingClassKey, ciFailureChecks: row.ciFailureChecks, ...(completeReview ? { observedClasses: ["review"] } : {}) });
    }
    for (const pull of pulls) chainPulls.push({ repo: source.repo, number: pull.number, createdAt: pull.createdAt,
      mergedAt: pull.mergedAt, trailerTaskIds: pull.trailerTaskIds, headRef: pull.headRef });
    preventionSources.push({ source: source.label, repo: source.repo, evidence: preventionAdoption(ledgerRows, input.asOf) });
    preventionExecutions.push({ source: source.label, repo: source.repo, evidence: ciRemedyExecutionReport(ledgerRows, input.asOf) });
    trialCohorts.push({ source: source.label, repo: source.repo, evidence: servedTrialCohorts(ledgerRows, input.asOf, periodOf) });
    const ctx: SourceContext = { label: source.label, repo: source.repo, store, rows: ledgerRows, asOf: input.asOf,
      boots: ledgerRows.filter((row) => row.step === "daemon.boot"),
      mergedByNumber: new Map(pulls.filter((pull) => pull.mergedAt !== null).map((pull) => [pull.number, pull])),
      revertedAt: new Map(pulls.filter((pull) => pull.revertsPr !== null && pull.mergedAt !== null).map((pull) => [pull.revertsPr!, pull.mergedAt!])) };
    const rowsByTask = new Map<string, FlowRow[]>();
    const attemptByAssignment = new Map<string, FlowRow>();
    for (const row of ledgerRows) {
      if (row.step !== "worker.attempt" || row.assignmentId === null) continue;
      const prior = attemptByAssignment.get(row.assignmentId);
      if (prior === undefined || (row.ts ?? "") >= (prior.ts ?? "")) attemptByAssignment.set(row.assignmentId, row);
    }
    for (const row of ledgerRows) {
      if (row.step === "worker.assignment") {
        const selectedModel = row.selectedModel ?? "unknown";
        const key = JSON.stringify([source.label, selectedModel]);
        const counts = assignmentTelemetry.get(key) ?? { source: source.label, selectedModel, assignments: 0,
          taskClass: 0, risk: 0, workLane: 0, harnessPinned: 0, promptPinned: 0, toolPinned: 0,
          scorerPinned: 0, environmentPinned: 0, attemptReceipts: 0, nonStarterAssignments: 0,
          costMissingAssignments: 0, apiCostEstimateUsd: 0, subscriptionNotionalUsd: 0,
          servedModelKnownAssignments: 0, workerOutcomeKnownAssignments: 0, servedModelUnavailableReasons: {} };
        counts.assignments += 1;
        counts.taskClass += Number(row.taskClass !== null);
        counts.risk += Number(row.risk !== null);
        counts.workLane += Number(row.workLane !== null);
        counts.harnessPinned += Number(row.stackPinned?.harness === true);
        counts.promptPinned += Number(row.stackPinned?.prompt === true);
        counts.toolPinned += Number(row.stackPinned?.tool === true);
        counts.scorerPinned += Number(row.stackPinned?.scorer === true);
        counts.environmentPinned += Number(row.stackPinned?.environment === true);
        const attempt = row.assignmentId === null ? undefined : attemptByAssignment.get(row.assignmentId);
        if (attempt === undefined) counts.nonStarterAssignments += 1;
        else counts.attemptReceipts += 1;
        counts.servedModelKnownAssignments += Number(attempt?.servedModel != null);
        counts.workerOutcomeKnownAssignments += Number(attempt?.success != null);
        if (attempt !== undefined && attempt.servedModel === null) {
          const reason = (attempt.servedModelReason ?? "provider-did-not-report-served-model").slice(0, 256);
          const bucket = Object.hasOwn(counts.servedModelUnavailableReasons, reason) || Object.keys(counts.servedModelUnavailableReasons).length < 20
            ? reason : "other-unavailable-reason";
          const hits = Object.hasOwn(counts.servedModelUnavailableReasons, bucket) ? counts.servedModelUnavailableReasons[bucket] : 0;
          Object.defineProperty(counts.servedModelUnavailableReasons, bucket, { value: hits + 1, enumerable: true, configurable: true });
        }
        const cost = attempt?.billingMode === "subscription"
          ? attempt.notionalCostReported ? attempt.notionalCostUsd
            : (attempt.provider ?? row.provider) === "codex" ? null : attempt.costUsd
          : attempt?.costUsd;
        if (cost === null || cost === undefined || attempt?.billingMode == null)
          counts.costMissingAssignments += 1;
        else if (attempt.billingMode === "api") counts.apiCostEstimateUsd += cost;
        else counts.subscriptionNotionalUsd += cost;
        assignmentTelemetry.set(key, counts);
      }
      for (const key of [row.taskId, row.runId, row.assignmentId, row.host, row.headSha]) if (key !== null) privateKeys.add(key);
      if (GUARDRAIL_STEPS.has(row.step)) continue;
      if (row.remedyExecution?.state === "observed") for (const key of [row.remedyExecution.invocationId,
        row.remedyExecution.processInstanceId, row.remedyExecution.callerRunId]) privateKeys.add(key);
      if (row.taskId !== null) {
        const taskRows = rowsByTask.get(row.taskId);
        if (taskRows) taskRows.push(row);
        else rowsByTask.set(row.taskId, [row]);
      }
    }
    const ledgerTasksOfPr = new Map<number, Set<string>>();
    for (const row of ledgerRows) {
      if (row.step !== "pr.opened" || row.taskId === null || row.prNumber === null || row.prRepo?.toLowerCase() !== source.repo.toLowerCase()) continue;
      const tasks = ledgerTasksOfPr.get(row.prNumber);
      if (tasks === undefined) ledgerTasksOfPr.set(row.prNumber, new Set([row.taskId]));
      else tasks.add(row.taskId);
    }
    const taskOf = new Map<string, string>();
    const pullsOfTask = new Map<string, GithubPull[]>();
    for (const pull of pulls) {
      for (const key of [pull.nodeId, pull.headRef, pull.headSha, pull.mergeCommitSha, ...pull.trailerTaskIds]) if (key !== null) privateKeys.add(key);
      const branch = RUN_BRANCH_RE.exec(pull.headRef ?? "")?.[1];
      const ledgerTasks = [...(ledgerTasksOfPr.get(pull.number) ?? [])];
      const paths = [pull.trailerTaskIds.length > 0, branch !== undefined, ledgerTasks.length > 0];
      const candidates = new Set([...pull.trailerTaskIds, ...(branch === undefined ? [] : [branch]), ...ledgerTasks]);
      links.prs += 1;
      links.byPath.trailer += Number(paths[0]);
      links.byPath.branch += Number(paths[1]);
      links.byPath.ledger += Number(paths[2]);
      if (candidates.size === 0) { links.unmatched += 1; links.unmatchedPrs.push({ source: source.label, number: pull.number }); continue; }
      if (candidates.size > 1) {
        links.ambiguous += 1;
        links.ambiguousPrs.push({ source: source.label, number: pull.number, tasks: [...candidates].sort() });
        continue;
      }
      links.matched += 1;
      if (paths.filter(Boolean).length > 1) links.byPath.multiplePaths += 1;
      const task = [...candidates][0]!;
      taskOf.set(pull.nodeId, task);
      appendTo(pullsOfTask, task, pull);
    }
    for (const number of ledgerTasksOfPr.keys()) if (!pulls.some((pull) => pull.number === number)) links.ledgerPrNotInGithub += 1;
    links.githubOnlyTasks += [...pullsOfTask.keys()].filter((task) => !rowsByTask.has(task)).length;
    for (const key of [...ctx.boots.map((boot) => boot.headSha)]) if (key !== null) privateKeys.add(key);
    const classOf = new Map<string, string | null>();
    for (const [taskId, rows] of rowsByTask) {
      const taskClass = rows.find((row) => row.taskClass !== null)?.taskClass ?? null;
      classOf.set(taskId, taskClass);
      const { funnel, flow } = evaluateTask(ctx, taskId, rows, pullsOfTask.get(taskId) ?? [], input.caseFiles, taskClass);
      units.funnel.push(funnel);
      units.flow.push(flow);
    }
    appendAll(units.repair, repairUnits(ctx, taskOf, classOf, rowsByTask));
    const adoption = adoptionUnits(ctx, input.caseFiles);
    appendAll(units.adoption, adoption.units);
    appendAll(transitions, adoption.transitions);
    if (adoption.classFill.filled + adoption.classFill.disagreed > 0) taskClassFill.push({ source: source.label, ...adoption.classFill });
    appendAll(units.learning, learningUnits(ctx, storeOf));
    appendAll(units.guardrails, guardrailUnits(ledgerRows));
  }
  const rebuilt: string[] = [];
  const reused = { count: 0 };
  const prior = input.prior?.version === FIELD_TRIALS_FLOW_VERSION ? input.prior.families : undefined;
  const families: FieldTrialsFlowSnapshot["families"] = {
    adoption: rebuildFamily("adoption", units.adoption, prior?.adoption, adoptionCells, rebuilt, reused),
    transitions,
    funnel: rebuildFamily("funnel", units.funnel, prior?.funnel, funnelCells, rebuilt, reused),
    repair: rebuildFamily("repair", units.repair, prior?.repair, repairCells, rebuilt, reused),
    flow: rebuildFamily("flow", units.flow, prior?.flow, flowCells, rebuilt, reused),
    learning: rebuildFamily("learning", units.learning, prior?.learning, learningCells, rebuilt, reused),
    guardrails: rebuildFamily("guardrails", units.guardrails, prior?.guardrails, guardrailCells, rebuilt, reused),
    // One partition is one cell, so a late row rebuilds only the cell of its own week.
    judges: rebuildFamily("judges", units.judges, prior?.judges, (members) => judgeTrialCells(members.map((unit) => unit.row), periodOf)[0]!,
      rebuilt, reused),
    learningChain: deriveLearningChain({ rows: chainRows, pulls: chainPulls,
      tasks: input.lessonTasks, catalogComplete: input.lessonCatalogComplete }),
  };
  const githubFresh = (input.githubPass?.pagesRead ?? 0) > 0;
  const anyObserved = githubFresh || provenance.some((source) => source.ledger.state !== "unavailable");
  const { evidence: producedFindingEvidence, ...reviewFindingEvidence } = deriveVerifiedReviewFindingEvidence(
    findingRows, input.findingEvidence, input.asOf);
  const reviewFindingOutcomes = deriveReviewFindingOutcomes(findingRows,
    [...producedFindingEvidence, ...(input.verifiedFindingEvidence ?? [])]);
  for (const finding of reviewFindingOutcomes.findings) privateKeys.add(finding.findingId);
  for (const proof of reviewFindingEvidence.records) for (const key of [proof.receiptDigest, proof.findingDigest,
    proof.authorityDigest, proof.sourceDigest, proof.beforeHead, proof.afterHead, proof.scorerRevision,
    proof.caseDigest, proof.mechanismDigest]) if (key !== undefined) privateKeys.add(key);
  return { version: FIELD_TRIALS_FLOW_VERSION, asOf: input.asOf,
    state: !anyObserved ? "unavailable" : reasons.length > 0 ? "observed-partial" : "observed", reasons,
    observational: true, causalClaims: "none", followUpWindowDays: FOLLOW_UP_WINDOW_DAYS,
    reviewFindingOutcomes, reviewFindingEvidence, preventionAdoption: preventionSources, preventionExecution: preventionExecutions, servedTrialCohorts: trialCohorts,
    assignmentTelemetry: [...assignmentTelemetry.values()].sort((a, b) => a.source.localeCompare(b.source)
      || a.selectedModel.localeCompare(b.selectedModel)),
    ...(taskClassFill.length > 0 ? { taskClassFill } : {}),
    provenance: { sources: provenance, githubPass: input.githubPass ?? null }, links, families,
    judgeReplayAges: judgeReplayAges(Object.values(families.judges).map((partition) => partition.cells), input.asOf),
    rebuild: { rebuiltPartitions: rebuilt, reusedPartitions: reused.count }, privateKeys: [...privateKeys].sort() };
}

export interface FieldTrialsConsent {
  version: typeof FIELD_TRIALS_CONSENT_VERSION;
  consentRegistryRevision?: string;
  repos: { repo: string; rights: "private" | "aggregate-opt-in" | "public-benchmark"; receipt: string; revoked?: boolean;
    publicSourceUrl?: string; sourceId?: string }[];
}

export function parseFieldTrialsConsent(value: unknown): FieldTrialsConsent | string {
  const consent = record(value);
  if (consent?.version !== FIELD_TRIALS_CONSENT_VERSION || !Array.isArray(consent.repos)) return "consent-invalid";
  const valid = consent.repos.every((entry) => {
    const repo = record(entry);
    return text(repo?.repo) !== null && ["private", "aggregate-opt-in", "public-benchmark"].includes(String(repo?.rights))
      && text(repo?.receipt) !== null;
  });
  return valid ? consent as unknown as FieldTrialsConsent : "consent-invalid";
}

export interface ReleaseCell {
  family: string;
  source: string;
  stratum: Record<string, string>;
  n: number | null;
  counts: Record<string, number | null>;
  measures: Record<string, number | null>;
  reasons: string[];
  suppressed: string[];
}

export interface FieldTrialsRelease {
  version: typeof FIELD_TRIALS_RELEASE_VERSION;
  releaseId: string;
  asOf: string;
  snapshotVersion: typeof FIELD_TRIALS_FLOW_VERSION;
  status: "candidate-unreviewed";
  observational: true;
  causalClaims: "none";
  followUpWindowDays: number;
  sources: { source: string; rights: string; receiptHash: string; publicSourceUrl: string | null;
    ledger: { state: string; reason: string | null; forms: Record<string, number>; malformedRows: number;
      futureRows: number; invalidTimestampRows?: number; unreadSources: number };
    github: Record<string, { state: string; reason: string | null; asOf: string | null; pagesRead: number } | null> }[];
  withheld: { reason: string; sources: number }[];
  links: { prs: number; matched: number; ambiguous: number; unmatched: number; ledgerPrNotInGithub: number } | null;
  disclosure: { smallCellMin: number; suppressedCells: number; suppressedValues: number; complementary: number };
  funnelStageFollows: Record<string, string | null>;
  cells: ReleaseCell[];
  transitions: { source: string; instance: string; model: string; firstRequestedDay: string | null; firstSelectedDay: string | null;
    firstServedDay: string | null; runtimeBootDay: string | null; sourceMergeDay: string | null; unavailable: string[] }[];
  unavailable: Record<string, string>;
}

export type FieldTrialsReleaseResult =
  | { state: "candidate"; release: FieldTrialsRelease; consentReceipts: string[] }
  | { state: "withheld" | "refused"; reason: string };

function safeLabel(value: string): string {
  return SAFE_LABEL_RE.test(value) ? value : "other";
}

function safeModel(value: string): string {
  return SAFE_MODEL_RE.test(value) ? value : "other";
}

/** Withhold small cells and small counts; when one member of a sum group is withheld, withhold the next smallest. */
export function suppressCell(cell: ReleaseCell, groups: string[][], min: number = SMALL_CELL_MIN): { values: number; complementary: number } {
  if (cell.n !== null && cell.n < min) {
    const values = Object.keys(cell.counts).length + Object.keys(cell.measures).length;
    cell.n = null;
    for (const key of Object.keys(cell.counts)) cell.counts[key] = null;
    for (const key of Object.keys(cell.measures)) cell.measures[key] = null;
    cell.suppressed.push("cell:small-n");
    return { values, complementary: 0 };
  }
  let values = 0;
  for (const [key, value] of Object.entries(cell.counts)) {
    if (value !== null && value > 0 && value < min) { cell.counts[key] = null; cell.suppressed.push(key); values += 1; }
  }
  let complementary = 0;
  for (const group of groups) {
    if (group.filter((key) => cell.counts[key] === null).length !== 1) continue;
    const next = group.filter((key) => (cell.counts[key] ?? 0) > 0).sort((a, b) => cell.counts[a]! - cell.counts[b]!)[0];
    if (next === undefined) continue;
    cell.counts[next] = null;
    cell.suppressed.push(`${next}:complementary`);
    complementary += 1;
  }
  return { values: values + complementary, complementary };
}

function releaseCells(snapshot: FieldTrialsFlowSnapshot, included: Set<string>, pseudonym: (value: string) => string): { cells: ReleaseCell[]; groups: string[][][] } {
  const cells: ReleaseCell[] = [];
  const groups: string[][][] = [];
  const add = (cell: ReleaseCell, cellGroups: string[][]) => { cells.push(cell); groups.push(cellGroups); };
  const split = (key: string) => key.split("|");
  for (const [key, { cells: value }] of Object.entries(snapshot.families.funnel)) {
    const [label, period, taskClass] = split(key);
    if (!included.has(label!)) continue;
    const counts: Record<string, number | null> = {};
    const reasons = new Set<string>();
    // A stage's denominator IS the reached count of the stage it follows, so releasing it would
    // reveal a withheld count; readers take it from `funnelStageFollows` instead.
    for (const [stage, stageCell] of Object.entries(value.stages)) {
      for (const field of ["reached", "missingJoin", "censored", "humanReviewed"] as const) counts[`${stage}.${field}`] = stageCell[field];
      for (const reason of Object.keys(stageCell.missingReasons)) reasons.add(`${stage}:${reason}`);
    }
    add({ family: "funnel", source: pseudonym(label!), stratum: { period: period!, taskClass: safeLabel(taskClass!) }, n: value.tasks,
      counts, measures: {}, reasons: [...reasons].sort(), suppressed: [] }, []);
  }
  for (const [key, { cells: value }] of Object.entries(snapshot.families.repair)) {
    const [label, period, taskClass] = split(key);
    if (!included.has(label!)) continue;
    const counts: Record<string, number | null> = { reverted: value.reverted, followUp: value.followUp, fixDispatches: value.fixDispatches,
      "reviewRounds.observed": value.reviewRounds.observed, "reviewRounds.total": value.reviewRounds.total,
      "repairCommits.total": value.repairCommits.total };
    for (const [state, n] of Object.entries(value.firstPass)) counts[`firstPass.${safeLabel(state)}`] = n;
    for (const [bucket, n] of Object.entries(value.correctness)) counts[`correctness.${bucket}`] = n;
    add({ family: "repair", source: pseudonym(label!), stratum: { period: period!, taskClass: safeLabel(taskClass!) }, n: value.mergedPrs,
      counts, measures: {}, reasons: [`incidents:${value.incidents.reason}`], suppressed: [] },
    [Object.keys(counts).filter((name) => name.startsWith("firstPass.")), Object.keys(counts).filter((name) => name.startsWith("correctness."))]);
  }
  for (const [key, { cells: value }] of Object.entries(snapshot.families.flow)) {
    const [label, period, taskClass] = split(key);
    if (!included.has(label!)) continue;
    const counts: Record<string, number | null> = { "retries.none": value.retries.none, "retries.one": value.retries.one,
      "retries.twoOrMore": value.retries.twoOrMore, selfRepair: value.selfRepair, escalated: value.escalated };
    const measures: Record<string, number | null> = {};
    for (const endpoint of ["toPr", "toMerge", "toDeploy", "commitToDeploy"] as const) {
      const duration = value[endpoint];
      counts[`${endpoint}.observed`] = duration.observed;
      counts[`${endpoint}.censored`] = duration.censored;
      const enough = duration.observed >= SMALL_CELL_MIN;
      measures[`${endpoint}.p50Ms`] = enough ? duration.p50Ms : null;
      measures[`${endpoint}.p90Ms`] = enough ? duration.p90Ms : null;
    }
    add({ family: "flow", source: pseudonym(label!), stratum: { period: period!, taskClass: safeLabel(taskClass!) }, n: value.tasks,
      counts, measures, reasons: ["censoring:kaplan-meier"], suppressed: [] }, [["retries.none", "retries.one", "retries.twoOrMore"]]);
  }
  for (const [key, { cells: value }] of Object.entries(snapshot.families.adoption)) {
    const [label, host, day, taskClass] = split(key);
    if (!included.has(label!)) continue;
    const counts: Record<string, number | null> = {};
    for (const [field, tally] of [["requested", value.requested], ["selected", value.selected], ["served", value.served]] as const) {
      for (const [model, n] of Object.entries(tally)) counts[`${field}:${safeModel(model)}`] = (counts[`${field}:${safeModel(model)}`] ?? 0) + n;
    }
    for (const [reason, n] of Object.entries(value.servedUnavailable)) counts[`served-unavailable:${reason}`] = n;
    add({ family: "adoption", source: pseudonym(label!), stratum: { instance: pseudonym(`${label}\n${host}`), day: day!, taskClass: safeLabel(taskClass!) },
      n: value.assignments, counts, measures: {}, reasons: [], suppressed: [] },
    [Object.keys(counts).filter((name) => name.startsWith("served"))]);
  }
  for (const [key, { cells: value }] of Object.entries(snapshot.families.learning)) {
    const [label, period, kind] = split(key);
    if (!included.has(label!)) continue;
    const { humanEffort, proposals, ...counts } = value;
    add({ family: "learning", source: pseudonym(label!), stratum: { period: period!, kind: kind! }, n: kind === "judgement" ? counts.credits + counts.debits : proposals,
      counts: { ...counts }, measures: {}, reasons: [`humanEffort:${humanEffort.reason}`], suppressed: [] }, []);
  }
  return { cells, groups };
}

/** Every string a release carries, keys included, for the private-key scan. */
function releaseStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) releaseStrings(item, out);
  else if (record(value)) for (const [key, item] of Object.entries(value as Record<string, unknown>)) { out.push(key); releaseStrings(item, out); }
  return out;
}

/** Index each distinct text once; matching end runs only admit a key to the full substring check. */
export function findPrivateReleaseKey(keys: readonly string[], texts: readonly string[]): string | undefined {
  const uniqueTexts = new Set(texts);
  const runs = new Set<string>();
  for (const value of uniqueTexts) {
    for (let i = 0; i <= value.length - 6; i += 1) runs.add(value.slice(i, i + 6));
  }
  for (const key of keys) {
    if (key.length < 6) continue;
    if (uniqueTexts.has(key)) return key;
    if (!runs.has(key.slice(0, 6)) || !runs.has(key.slice(-6))) continue;
    for (const value of uniqueTexts) if (value.length >= key.length && value.includes(key)) return key;
  }
  return undefined;
}

/**
 * The only export path. Includes a source only while its repository carries a live aggregate or
 * public-benchmark consent; pseudonymises sources and instances with the local salt; withholds small
 * cells; and REFUSES the whole release if any private join key the snapshot saw appears in it.
 */
export function buildFieldTrialsRelease(snapshot: FieldTrialsFlowSnapshot, consent: FieldTrialsConsent | string | null,
  salt: string): FieldTrialsReleaseResult {
  if (consent === null) return { state: "withheld", reason: "no-consent-receipt" };
  if (typeof consent === "string") return { state: "withheld", reason: consent };
  if (snapshot.state === "unavailable") return { state: "refused", reason: "snapshot-unavailable" };
  const pseudonym = (value: string) => `src-${createHmac("sha256", salt).update(value).digest("hex").slice(0, 12)}`;
  const included = new Set<string>();
  const sources: FieldTrialsRelease["sources"] = [];
  const receipts: string[] = [];
  let withheld = 0;
  for (const source of snapshot.provenance.sources) {
    const grant = consent.repos.find((entry) => entry.repo.toLowerCase() === source.repo.toLowerCase() && entry.revoked !== true
      && (entry.rights === "aggregate-opt-in" || entry.rights === "public-benchmark"));
    if (grant === undefined) { withheld += 1; continue; }
    included.add(source.label);
    const receiptHash = sha256(grant.receipt);
    receipts.push(receiptHash);
    const cursor = (value: GithubCursor | null) => value === null ? null
      : { state: value.state, reason: value.reason, asOf: value.asOf, pagesRead: value.pagesRead };
    sources.push({ source: pseudonym(source.label), rights: grant.rights, receiptHash, publicSourceUrl: grant.publicSourceUrl ?? null,
      ledger: { state: source.ledger.state, reason: source.ledger.reason, forms: source.ledger.forms,
        malformedRows: source.ledger.malformedRows, futureRows: source.ledger.futureRows,
        invalidTimestampRows: source.ledger.invalidTimestampRows,
        unreadSources: source.ledger.unreadSources },
      github: { pulls: cursor(source.github.pulls), commits: cursor(source.github.commits), deployments: cursor(source.github.deployments) } });
  }
  if (included.size === 0) return { state: "withheld", reason: "no-aggregate-consent" };
  const { cells, groups } = releaseCells(snapshot, included, pseudonym);
  const disclosure = { smallCellMin: SMALL_CELL_MIN, suppressedCells: 0, suppressedValues: 0, complementary: 0 };
  cells.forEach((cell, index) => {
    const result = suppressCell(cell, groups[index]!);
    if (cell.n === null) disclosure.suppressedCells += 1;
    disclosure.suppressedValues += result.values;
    disclosure.complementary += result.complementary;
  });
  const day = (value: string | null) => value?.slice(0, 10) ?? null;
  const transitions = snapshot.families.transitions.filter((entry) => included.has(entry.source)).map((entry) => ({
    source: pseudonym(entry.source), instance: pseudonym(`${entry.source}\n${entry.host}`), model: safeModel(entry.model),
    firstRequestedDay: day(entry.firstRequestedAt), firstSelectedDay: day(entry.firstSelectedAt), firstServedDay: day(entry.firstServedAt),
    runtimeBootDay: entry.runtimeBoot.state === "observed" ? day(entry.runtimeBoot.at) : null,
    sourceMergeDay: entry.sourceMerge.state === "observed" ? day(entry.sourceMerge.at) : null,
    unavailable: [entry.runtimeBoot, entry.sourceMerge].flatMap((item) => item.state === "unavailable" ? [item.reason] : []) }));
  const body = { version: FIELD_TRIALS_RELEASE_VERSION, releaseId: "", asOf: snapshot.asOf, snapshotVersion: FIELD_TRIALS_FLOW_VERSION,
    status: "candidate-unreviewed" as const, observational: true as const, causalClaims: "none" as const,
    followUpWindowDays: snapshot.followUpWindowDays, sources,
    withheld: withheld > 0 ? [{ reason: "no-aggregate-consent", sources: withheld }] : [],
    links: withheld === 0 ? { prs: snapshot.links.prs, matched: snapshot.links.matched, ambiguous: snapshot.links.ambiguous,
      unmatched: snapshot.links.unmatched, ledgerPrNotInGithub: snapshot.links.ledgerPrNotInGithub } : null,
    disclosure, funnelStageFollows: STAGE_FOLLOWS, cells, transitions,
    unavailable: { incidents: "no-incident-source", humanEffort: "no-independent-human-effort-estimate",
      causalEffect: "observational-only-no-randomized-allocation" } };
  body.releaseId = sha256(JSON.stringify(body)).slice(0, 16);
  const strings = releaseStrings({ ...body, sources: body.sources.map(({ publicSourceUrl, ...scanned }) => (void publicSourceUrl, scanned)) });
  const leak = findPrivateReleaseKey(snapshot.privateKeys, strings);
  if (leak !== undefined) return { state: "refused", reason: "private-join-key-in-release" };
  return { state: "candidate", release: body, consentReceipts: receipts };
}

export interface FieldTrialsManifestEntry {
  releaseId: string;
  asOf: string;
  createdAt: string;
  file: string;
  sha256: string;
  consentReceipts: string[];
  status: "candidate-unreviewed" | "superseded" | "revoked";
  revokedAt?: string;
  revokeReason?: string;
}

export interface FieldTrialsReleaseManifest {
  version: typeof FIELD_TRIALS_MANIFEST_VERSION;
  releases: FieldTrialsManifestEntry[];
  lastKnownGood: { releaseId: string; asOf: string } | null;
  lastRefresh: { at: string; state: "released" | "withheld" | "failed"; reason: string | null } | null;
}

export function parseReleaseManifest(value: unknown): FieldTrialsReleaseManifest {
  const manifest = record(value);
  return manifest?.version === FIELD_TRIALS_MANIFEST_VERSION && Array.isArray(manifest.releases)
    ? manifest as unknown as FieldTrialsReleaseManifest
    : { version: FIELD_TRIALS_MANIFEST_VERSION, releases: [], lastKnownGood: null, lastRefresh: null };
}

function refreshLastKnownGood(manifest: FieldTrialsReleaseManifest): void {
  const live = manifest.releases.filter((entry) => entry.status !== "revoked").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  manifest.lastKnownGood = live === undefined ? null : { releaseId: live.releaseId, asOf: live.asOf };
}

/** Withdraw one release: its manifest row says revoked and why; the returned file is for the caller to delete. */
export function revokeRelease(manifest: FieldTrialsReleaseManifest, releaseId: string, at: string, reason: string): string | null {
  const entry = manifest.releases.find((item) => item.releaseId === releaseId && item.status !== "revoked");
  if (entry === undefined) return null;
  Object.assign(entry, { status: "revoked", revokedAt: at, revokeReason: reason });
  refreshLastKnownGood(manifest);
  return entry.file;
}

/** Revoke every unrevoked release whose consent receipts are no longer all live. */
export function revokeWithdrawnConsent(manifest: FieldTrialsReleaseManifest, consent: FieldTrialsConsent | string | null,
  at: string): string[] {
  const live = new Set(typeof consent === "object" && consent !== null
    ? consent.repos.filter((entry) => entry.revoked !== true && entry.rights !== "private").map((entry) => sha256(entry.receipt)) : []);
  return manifest.releases.filter((entry) => entry.status !== "revoked" && entry.consentReceipts.some((receipt) => !live.has(receipt)))
    .map((entry) => revokeRelease(manifest, entry.releaseId, at, "consent-withdrawn")!);
}

/** Record a new candidate; earlier candidates stay dated on disk as superseded. */
export function recordRelease(manifest: FieldTrialsReleaseManifest, entry: FieldTrialsManifestEntry): void {
  for (const item of manifest.releases) if (item.status === "candidate-unreviewed") item.status = "superseded";
  manifest.releases.push(entry);
  refreshLastKnownGood(manifest);
  manifest.lastRefresh = { at: entry.createdAt, state: "released", reason: null };
}

function writeJsonAtomically(path: string, value: unknown): string {
  const encoded = `${JSON.stringify(value, null, 2)}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  // The container starts with a 022 umask. These snapshots and release candidates stay private
  // even when that process default differs from the host wrapper's 077 umask.
  writeFileSync(temporary, encoded, { mode: 0o600 });
  renameSync(temporary, path);
  return sha256(encoded);
}

function readJson(path: string, missing?: unknown): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && missing !== undefined) return missing;
    const reason = "absent-or-unreadable";
    return { unreadable: reason };
  }
}

/** The local, rotatable pseudonym salt. Deleting the file rotates every pseudonym on the next release. */
function pseudonymSalt(outDir: string): string {
  const path = join(outDir, "field-trials-pseudonym-salt");
  const salt = randomBytes(32).toString("hex");
  try {
    writeFileSync(path, salt, { mode: 0o600, flag: "wx" });
    return salt;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return readFileSync(path, "utf8").trim();
  }
}

/**
 * W1-T10843: build the CONTROLLED release for one registered epoch beside the observational one. The epoch
 * file carries `{ epoch, assignments, outcomes, stack }`. A candidate and its private sidecar land under
 * `<outDir>/controlled/` for the reviewed import flow; nothing is published, no manifest entry is made.
 */
export function writeControlledCandidate(outDir: string, epochFile: unknown, consent: FieldTrialsConsent | string | null, nowIso: string,
  siteAcceptsSecondary?: boolean, siteParserCommit?: string): { state: "candidate"; file: string } | { state: "refused"; reason: string } {
  const body = record(epochFile);
  if (body === undefined || record(body.epoch) === undefined || !Array.isArray(body.assignments) || !Array.isArray(body.outcomes)) {
    return { state: "refused", reason: "controlled-epoch-invalid" };
  }
  return persistControlled(outDir, buildControlledFieldTrialsRelease({ epoch: body.epoch, assignments: body.assignments, outcomes: body.outcomes,
    pins: trialRevisionPins(record(body.stack)), consent, asOf: nowIso,
    ...(siteAcceptsSecondary === undefined ? {} : { siteAcceptsSecondary }),
    ...(siteParserCommit === undefined ? {} : { siteParserCommit }) } as ControlledReleaseInput));
}

function persistControlled(outDir: string, result: ControlledReleaseResult): { state: "candidate"; file: string } | { state: "refused"; reason: string } {
  if (result.state === "refused") return { state: "refused", reason: `${result.reason}: ${result.detail}` };
  const file = join("controlled", `${result.release.releaseId}.candidate.json`);
  writeJsonAtomically(join(outDir, file), result.release);
  writeJsonAtomically(join(outDir, "controlled", `${result.release.releaseId}.sidecar.private.json`), result.sidecar);
  return { state: "candidate", file };
}

/**
 * PRODUCTION SOURCE of a registered epoch (W1-T10843): derive assignments and outcomes from the ledger,
 * merged `Remudero-Task` pulls and fix rows; take revisions from the registered protocol, then build.
 * The command reads the existing paid-pilot protocol (or --controlled-protocol envelope), never receipt pins.
 */
export function writeRegisteredControlledCandidate(outDir: string, epochId: string, facts: LedgerEpochFacts,
  consent: FieldTrialsConsent | string | null, nowIso: string, siteAcceptsSecondary: boolean,
  siteParserCommit?: string): { state: "candidate"; file: string } | { state: "refused"; reason: string } {
  const derived = deriveRegisteredEpoch(epochId, facts);
  if (derived === null) return { state: "refused", reason: `controlled-epoch-unregistered: ${epochId}` };
  return persistControlled(outDir, buildControlledFieldTrialsRelease({ ...derived, consent, asOf: nowIso, siteAcceptsSecondary,
    ...(siteParserCommit === undefined ? {} : { siteParserCommit }) }));
}

async function readControlledLedgerRows(stateDir: string): Promise<Record<string, unknown>[]> {
  const problems: string[] = [];
  const rows = await readLedgerUnionRecords(stateDir, {
    onUnreadDirectory: (path) => { problems.push(`unread-directory: ${path}`); },
    onUnreadArchive: (path) => { problems.push(`unread-archive: ${path}`); },
    onUnreadLive: (path) => { problems.push(`unread-live: ${path}`); },
    onMalformedRow: (finding) => { problems.push(`malformed-${finding.kind}: ${finding.path}:${finding.rowOrdinal}`); },
  });
  if (problems.length > 0) throw new Error(problems.join("; "));
  return rows;
}

/** The ledger rows and merged pulls of every source that has a ledger, or a named source refusal. */
async function controlledEpochFacts(repos: readonly (readonly [string, string])[], ledgers: ReadonlyMap<string, string>, github: FieldTrialsGithubStore,
  readRows: (stateDir: string) => Promise<Record<string, unknown>[]>): Promise<LedgerEpochFacts | string> {
  const rows: Record<string, unknown>[] = [];
  const merged: LedgerEpochFacts["merged"][number][] = [];
  const sourceRepos: string[] = [];
  let observedThrough: string | null = null;
  let complete = true;
  for (const [label, repo] of repos) {
    const dir = ledgers.get(label);
    if (dir === undefined) continue;
    try { for (const row of await readRows(dir)) rows.push(row); }
    catch (error) {
      return `controlled-ledger-read-failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    sourceRepos.push(repo);
    const store = github.repos[repo];
    const cursor = store?.cursors.pulls;
    const commits = store?.cursors.commits;
    if (store === undefined || cursor?.state !== "complete" || cursor.asOf === null
      || commits?.state !== "complete" || commits.asOf === null) complete = false;
    else {
      const through = cursor.asOf < commits.asOf ? cursor.asOf : commits.asOf;
      if (observedThrough === null || through < observedThrough) observedThrough = through;
    }
    for (const pull of Object.values(store?.pulls ?? {})) merged.push({ trailerTaskIds: pull.trailerTaskIds, mergedAt: pull.mergedAt,
      mergedOnMain: pull.mergeCommitSha !== null && typeof store?.commits[pull.mergeCommitSha] === "string" });
  }
  if (sourceRepos.length === 0) return "controlled-ledger-unavailable";
  return { rows, merged, mergesObservedThrough: complete ? observedThrough : null, sourceRepos };
}

/** A full 40-hex git commit id (case-insensitive); a function, not a module-scope regex constant. */
function isFullCommitSha(value: string): boolean {
  return value.length === 40 && /^[0-9a-f]+$/i.test(value);
}

export interface FieldTrialsCommandInput {
  repoRoot?: string;
  refreshIssues?: IssueGateway;
  nowIso?: string;
  print?: (line: string) => void;
  printError?: (line: string) => void;
  fetch?: GithubPageFetch;
  /** W1-T14855: the App token refresh loop a GitHub pass holds; absent, {@link startInstallationTokenRefresh}. */
  startTokenRefresh?: typeof startInstallationTokenRefresh;
  readLedger?: (stateDir: string) => Promise<FieldTrialsLedgerRead>;
  resolveConfig?: () => { root: string; fleetRepos?: string[] };
  /** Read the GitHub comparison proving that the vendored accepting parser commit is on site main. */
  readSiteEvidence?: (path: string) => Promise<unknown>;
  /** W1-T10843: the raw ledger-union rows of one state dir, read for a registered controlled epoch. */
  readRows?: (stateDir: string) => Promise<Record<string, unknown>[]>;
  /** W1-T10832: the site import's git, stage and REST seams. */
  siteImport?: Parameters<typeof syncFieldNoteSiteImport>[1];
  /** W1-T10878: drafts the text of a guidance card whose routing moved; absent, {@link guidanceCopyDrafter}. */
  draftGuidanceCopy?: GuidanceCopyDrafter;
}

/**
 * W1-T11682: the private offline evaluation opt-in. The public `field-trials-consent-v1` never authorizes it;
 * only a native receipt the host's own secondary-use authority verifies does. Without that host capability —
 * none is provisioned — it is NOT_RUN before the receipt or any private input is resolved or read.
 */
export async function privateOfflineEvalOptIn(receiptPath: string, nowIso: string,
  deps: { host?: () => HostSecondaryUse; readReceipt?: (path: string) => unknown } = {}):
  Promise<OfflineEvalResult | { state: "NOT_RUN"; reason: string }> {
  const host = (deps.host ?? probeHostSecondaryUse)();
  if (host.state !== "provisioned") return { state: "NOT_RUN", reason: host.reason };
  const verdict = await verifySecondaryUseReceipt((deps.readReceipt ?? readJson)(receiptPath), host.authority, nowIso);
  if (verdict.state !== "verified") return verdict;
  return resolvePrivateOfflineEval(verdict.grant, host.resolver);
}

/** Use the same local plan and verified ops catalog snapshot the fleet has available offline. */
async function readLearningCatalog(repoRoot: string, stateDir: string): Promise<Pick<FieldTrialsFlowInput, "lessonTasks" | "lessonCatalogComplete">> {
  let publicTasks: readonly LearningChainTask[] | undefined;
  try { publicTasks = loadPlanForLayout(resolveRepoLayout(repoRoot)).tasks; }
  catch { /* An unreadable plan leaves the inventory incomplete. */ }
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome !== "named") {
    return { lessonTasks: publicTasks, lessonCatalogComplete: publicTasks !== undefined && destination.outcome === "off" };
  }
  const saved = await readLastGoodOpsCatalogSnapshot({ repository: `${destination.owner}/${destination.repo}` }, undefined, { stateDir });
  if (saved.outcome !== "ok" || saved.plan === undefined) return { lessonTasks: publicTasks, lessonCatalogComplete: false };
  const tasks = new Map((publicTasks ?? []).map((task) => [task.id, task]));
  for (const task of saved.plan.tasks) if (!tasks.has(task.id)) tasks.set(task.id, task);
  return { lessonTasks: [...tasks.values()], lessonCatalogComplete: publicTasks !== undefined };
}

/** W1-T14778: a long pass persists its GitHub store at most this often, so a killed pass resumes near where it stopped. */
const GITHUB_CHECKPOINT_MS = 30_000;
function checkpointEvery(intervalMs: number, write: () => void, clock: Clock = systemClock): () => void {
  let last = clock.now();
  return () => { if (clock.now() - last >= intervalMs) { last = clock.now(); write(); } };
}

const USAGE = "usage: rmd field-trials [--source <label>=<owner/repo>]... [--ledger <label>=<state-dir>]... [--out-dir <dir>] "
  + "[--consent <file>] [--case-files <file>] [--finding-evidence <file>] [--finding-evidence-keys <file>] "
  + "[--controlled-registered <epoch-id> | --controlled-epoch <file>] [--controlled-protocol <file>] [--site-parser-commit <sha>] "
  + "[--max-pages <n>] [--offline] [--offline-eval <receipt>] [--revoke <release-id>] [--field-note <out> [--site-registry <file>]] [--daily-field-note] [--guidance] [--json] "
  + "[--refresh-step <name>=<exit-code|skipped>]... [--refresh-script-blob <sha1>] [--refresh-record-only]";

/**
 * W1-T10831: read the latest private snapshot (no refresh), and write a candidate-unreviewed site field
 * note plus the private record of the window it covered. W1-T10832: with `released` (the site's history
 * read from site main) only windows the site released count, and the site's own windows bound the start,
 * so a replacement for an unmerged import PR covers one window from the last RELEASED end.
 */
function exportFieldNoteCandidate(args: { outDir: string; out: string; nowIso: string;
  consent: FieldTrialsConsent | string | null; registryPath: string | undefined; released?: readonly SiteRelease[] }) {
  const snapshotValue = record(readJson(join(args.outDir, "field-trials-flow-v1.json")));
  const windowsPath = join(args.outDir, "field-trials-field-note-windows.json");
  const parsed = parseFieldNoteWindows(readJson(windowsPath, { version: FIELD_NOTE_WINDOWS_VERSION, windows: [] }));
  const releasedIds = new Set(args.released?.map((entry) => entry.releaseId));
  const recorded = typeof parsed === "string" || args.released === undefined ? parsed
    : { ...parsed, windows: parsed.windows.filter((entry) => releasedIds.has(entry.releaseId)) };
  const known = new Set(typeof recorded === "string" ? [] : recorded.windows.map((entry) => entry.releaseId));
  const siteOnly = (args.released ?? []).filter((entry) => !known.has(entry.releaseId)).map((entry): FieldNoteWindow => ({
    releaseId: entry.releaseId, windowStart: entry.windowStart, windowEnd: entry.windowEnd, sourceRepos: entry.sourceRepos,
    sourceDigest: "", consentReceipts: [], createdAt: entry.windowEnd }));
  const registry = args.registryPath === undefined ? PINNED_SITE_CONSENT_REGISTRY : parseSiteConsentRegistry(readJson(args.registryPath));
  const result = snapshotValue?.version !== FIELD_TRIALS_FLOW_VERSION ? { state: "refused" as const, reason: "no-snapshot" }
    : typeof recorded === "string" ? { state: "refused" as const, reason: recorded }
    : buildModelFieldNoteCandidate({ snapshot: snapshotValue as unknown as FieldTrialsFlowSnapshot, consent: args.consent, registry,
      windows: { ...recorded, windows: [...recorded.windows, ...siteOnly] }, salt: pseudonymSalt(args.outDir), nowIso: args.nowIso });
  if (result.state === "candidate") {
    writeJsonAtomically(args.out, result.candidate);
    writeJsonAtomically(windowsPath, { ...(recorded as FieldNoteWindows), windows: [...(recorded as FieldNoteWindows).windows, result.window] });
  }
  return result;
}

/** `--field-note <out>`: a withheld result writes nothing and exits 0; a refusal exits 1. */
function fieldNoteMode(args: { outDir: string; out: string; nowIso: string; json: boolean; print: (line: string) => void;
  consentPath: string | undefined; registryPath: string | undefined }): number {
  const consent = typeof args.consentPath === "string" ? parseFieldTrialsConsent(readJson(args.consentPath)) : null;
  const result = exportFieldNoteCandidate({ ...args, consent });
  if (args.json) args.print(JSON.stringify(result.state === "candidate"
    ? { state: "candidate", releaseId: result.window.releaseId, windowStart: result.window.windowStart, windowEnd: result.window.windowEnd,
      rows: result.candidate.note.rows.length, withheld: result.candidate.withheld.cells } : result));
  else args.print(result.state === "candidate"
    ? `field-trials: field note candidate-unreviewed ${result.window.releaseId} ${result.window.windowStart}..${result.window.windowEnd}: `
      + `${result.candidate.note.rows.length} rows, ${result.candidate.withheld.cells} cells withheld; written to ${args.out}`
    : `field-trials: field note ${result.state} (${result.reason})`);
  return result.state === "refused" ? 1 : 0;
}

/** W1-T19424: the owner dropped the daily field note on 2026-12-27; `--daily-field-note` brings it back. */
const DAILY_FIELD_NOTE_DROPPED = "daily-field-note-dropped";

/** One site file's source. A source that throws withholds its own file and names why, so the day's other files still go out. */
export async function siteSourceOrWithheld<S>(read: (consent: FieldTrialsConsent) => Promise<S>, consent: FieldTrialsConsent):
Promise<S | { receipts: readonly string[]; derivation: { state: "withheld"; reason: string } }> {
  try {
    return await read(consent);
  } catch (error) {
    return { receipts: [], derivation: { state: "withheld", reason: `source-failed: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

/**
 * W1-T10832: after a good daily refresh, the day's aggregates and, with `--daily-field-note`, the field-note
 * candidate, in one open site import PR per publication lane. No
 * consent file, an invalid one or an offline pass withholds without touching the site; otherwise
 * {@link syncFieldNoteSiteImport} lets the site's stage mode decide. The outcome is included in
 * the pass's field-trials.refresh row; it never changes the refresh's exit code.
 */
async function siteImportPass(args: { outDir: string; nowIso: string; consent: FieldTrialsConsent | string | null; offline: boolean;
  fieldNote: boolean; cohortIndexPath: string; decisionModels?: (consent: FieldTrialsConsent) => Promise<SiteDecisionModelsSource>;
  fixLineage?: (consent: FieldTrialsConsent) => Promise<SiteFixLineageSource>;
  crossLabReview?: (consent: FieldTrialsConsent) => Promise<SiteCrossLabReviewSource>;
  modelTrials?: (consent: FieldTrialsConsent) => Promise<SiteModelTrialsSource>;
  modelGuidance?: (published: unknown) => Promise<ModelGuidanceResult>; deps: Parameters<typeof syncFieldNoteSiteImport>[1] | undefined }): Promise<SiteImportOutcome> {
  const outcome: SiteImportOutcome = args.consent === null ? { state: "withheld", reason: "no-consent-receipt" }
    : typeof args.consent === "string" ? { state: "withheld", reason: args.consent }
    : args.offline ? { state: "withheld", reason: "offline-pass" }
    : await syncFieldNoteSiteImport({ workRoot: join(args.outDir, "site-import"), nowIso: args.nowIso,
      // W1-T14985: the core ledger's cohort index, authorised only by core's own live aggregate receipt.
      verifiedOutcome: { cohortIndexPath: args.cohortIndexPath, receipts: coreVerifiedOutcomeReceipts(args.consent.repos) },
      // W1-T15907: the Decision models aggregate, from the consenting sources only.
      ...(args.decisionModels === undefined ? {} : { decisionModels: await siteSourceOrWithheld(args.decisionModels, args.consent) }),
      // W1-T16225: the Cross-lab review aggregate, from the consenting sources only.
      ...(args.fixLineage === undefined ? {} : { fixLineage: await siteSourceOrWithheld(args.fixLineage, args.consent) }),
      ...(args.crossLabReview === undefined ? {} : { crossLabReview: await siteSourceOrWithheld(args.crossLabReview, args.consent) }),
      // W1-T17712: the registered model trials, from core's own ledger only.
      ...(args.modelTrials === undefined ? {} : { modelTrials: await siteSourceOrWithheld(args.modelTrials, args.consent) }),
      // W1-T10878: the per-model guidance, built against the copy the owner published on site main.
      ...(args.modelGuidance === undefined ? {} : { modelGuidance: args.modelGuidance }),
      exportCandidate: (released): FieldNoteExport => {
        if (!args.fieldNote) return { state: "withheld", reason: DAILY_FIELD_NOTE_DROPPED };
        const result = exportFieldNoteCandidate({ outDir: args.outDir, out: join(args.outDir, "field-note-candidate-latest.json"),
          nowIso: args.nowIso, consent: args.consent, registryPath: undefined, released });
        return result.state === "candidate" ? { state: "candidate", note: result.candidate.note } : { state: result.state, reason: result.reason };
      } }, args.deps);
  return outcome;
}

/**
 * W1-T15907: the Decision models source of one pass: the judge family's cells and the review-triage answers of the
 * sources whose repository gave a live aggregate consent, and those repositories' receipts. A source without consent
 * contributes nothing, and with no consenting source the derivation is withheld.
 */
export async function decisionModelsSource(args: { snapshot: Pick<FieldTrialsFlowSnapshot, "asOf" | "families"> & { provenance?: FieldNoteSnapshot["provenance"] };
  sources: readonly { label: string; repo: string; dir: string | undefined }[]; consent: FieldTrialsConsent;
  readTriageLines?: (dir: string) => Promise<Record<string, unknown>[]> }): Promise<SiteDecisionModelsSource> {
  const granted = args.consent.repos.filter((entry) => entry.rights === "aggregate-opt-in" && entry.revoked !== true);
  const consenting = args.sources.filter((source) => granted.some((entry) => entry.repo.toLowerCase() === source.repo.toLowerCase()));
  const labels = new Set(consenting.map((source) => source.label));
  const receipts = granted.filter((entry) => consenting.some((source) => source.repo.toLowerCase() === entry.repo.toLowerCase()))
    .map((entry) => entry.receipt);
  const cells = Object.values(args.snapshot.families.judges).map((partition) => partition.cells).filter((cell) => labels.has(cell.source));
  const lines: Record<string, unknown>[] = [];
  for (const source of consenting) if (source.dir !== undefined) lines.push(...await (args.readTriageLines ?? readReviewTriageLines)(source.dir));
  return { receipts, derivation: deriveDecisionModelsInput({ asOf: args.snapshot.asOf, cells, triage: reviewTriageScores(lines).groups,
    triageRequests: decisionModelsTriageRequests(lines, REVIEW_TRIAGE_ROLE),
    endsAt: (fromMs) => {
      const ends = (args.snapshot.provenance?.sources ?? []).filter((source) => labels.has(source.label) && source.ledger?.reason !== LEDGER_NOT_PROVIDED_REASON)
        .flatMap((source) => sourceEndsAt(source.ledger, fromMs) ?? []);
      return ends.length === 0 ? null : Math.min(...ends);
    } }) };
}

/** W1-T10878: the drafter of one pass, with this checkout's worker settings and the cash pin only where a cash key is present. */
export function guidanceDrafterOf(args: { repoRoot: string; root: string; outDir: string; day: string; mount: Parameters<typeof guidanceCopyDrafter>[0]["mount"];
  spawn?: Parameters<typeof guidanceCopyDrafter>[0]["spawn"] }): GuidanceCopyDrafter {
  return guidanceCopyDrafter({ cwd: args.root, mount: args.mount, spawn: args.spawn,
    // Never the release id: a run id is a private join key, and a second pass that day would then find it in its own candidate.
    runId: `guidance-copy-${args.day}`,
    cashReady: Boolean(process.env[OPENWEIGHT_API_KEY_ENV]) && enabledWorkerProviders(loadConfig()).includes("cash"),
    settingsFile: () => renderWorkerSettings({ templatePath: join(args.repoRoot, "settings", "worker.json"), hooksDir: join(args.repoRoot, "hooks"),
      outPath: join(args.outDir, "model-guidance-worker-settings.json") }) });
}

/**
 * W1-T10878: this pass's guidance candidate, from the evidence taken before the snapshot's rows were released. A candidate is
 * kept privately beside the snapshot. A private join key anywhere in it withholds it, as it refuses a release.
 */
async function guidanceCandidate(args: { evidence: GuidanceEvidence; published: unknown; repoRoot: string; root: string; stateDir: string; outDir: string;
  nowIso: string; privateKeys: readonly string[]; draftCopy: GuidanceCopyDrafter | undefined }): Promise<ModelGuidanceResult> {
  if (args.evidence.state !== "observed") return { state: "withheld", reason: args.evidence.reason };
  const { state: _state, ...evidence } = args.evidence;
  const routing = await guidanceRouting(args.repoRoot, evidence.windowStart);
  const releaseId = `model-guidance-${evidence.windowEnd.slice(0, 10)}`;
  const draftCopy = args.draftCopy ?? guidanceDrafterOf({ ...args, mount: routing.mounts.synthesis.inbox_draft, day: evidence.windowEnd.slice(0, 10) });
  const result = await buildModelGuidance({ ...evidence, ...routing, releaseId, nowIso: args.nowIso, published: args.published, draftCopy,
    arms: guidanceArms(args.repoRoot, args.stateDir, args.nowIso.slice(0, 10)) });
  if (result.state !== "candidate") return result;
  if (findPrivateReleaseKey(args.privateKeys, releaseStrings(result.guidance)) !== undefined) return { state: "withheld", reason: "private-join-key-in-guidance" };
  writeJsonAtomically(join(args.outDir, "model-guidance-candidate-latest.json"), result.guidance);
  return result;
}

/** The only ledger steps the Fixes file is made from. */
const FIX_LINEAGE_SITE_STEPS = ["fix.lineage_replay", "fix.lineage_replay.case"];

/**
 * Core's fix replay rows under its own live aggregate grant; without that grant nothing is read. Only the replay's own
 * steps are read: the whole ledger does not fit in memory, and a crash here takes every other number of the pass with it.
 */
export async function fixLineageSource(args: { sources: readonly { label: string; repo: string; dir: string | undefined }[];
  consent: FieldTrialsConsent; readRows?: typeof readFixLineageLedger }): Promise<SiteFixLineageSource> {
  const receipts = coreVerifiedOutcomeReceipts(args.consent.repos);
  const core = args.sources.find(source => source.repo.toLowerCase() === VERIFIED_OUTCOME_SOURCE_REPO);
  if (receipts.length === 0 || core?.dir === undefined) return { receipts, derivation: { state: "withheld", reason: "no-consented-core-ledger" } };
  return { receipts, derivation: deriveFixLineageInput(await (args.readRows ?? readFixLineageLedger)(core.dir, FIX_LINEAGE_SITE_STEPS)) };
}

export async function crossLabReviewSource(args: { sources: readonly { label: string; repo: string; dir: string | undefined }[];
  consent: FieldTrialsConsent; readLines?: (dir: string) => Promise<Record<string, unknown>[]> }): Promise<SiteCrossLabReviewSource> {
  const receipts = coreVerifiedOutcomeReceipts(args.consent.repos);
  const core = args.sources.find((source) => source.repo.toLowerCase() === VERIFIED_OUTCOME_SOURCE_REPO);
  const lines = receipts.length > 0 && core?.dir !== undefined ? await (args.readLines ?? readCrossLabReviewLines)(core.dir) : [];
  return { receipts, derivation: deriveCrossLabReviewInput(lines) };
}

/**
 * W1-T17712: the Model trials source of one pass: core's own result rows, under core's own live aggregate grant, as
 * {@link crossLabReviewSource} reads them. A registration this checkout cannot read withholds the trials and no other file.
 */
export async function modelTrialsSource(args: { sources: readonly { label: string; repo: string; dir: string | undefined }[];
  consent: FieldTrialsConsent; readRows?: (dir: string) => Promise<Record<string, unknown>[]>;
  trials?: () => readonly ModelTrial[] }): Promise<SiteModelTrialsSource> {
  const receipts = coreVerifiedOutcomeReceipts(args.consent.repos);
  const core = args.sources.find((source) => source.repo.toLowerCase() === VERIFIED_OUTCOME_SOURCE_REPO);
  if (receipts.length === 0 || core?.dir === undefined) return { receipts, derivation: { state: "withheld", reason: "no-consented-core-ledger" } };
  try {
    const trials = (args.trials ?? readModelTrials)();
    return { receipts, derivation: deriveModelTrialsInput(trials.length === 0 ? [] : await (args.readRows ?? readModelTrialRows)(core.dir), trials) };
  } catch (error) {
    return { receipts, derivation: { state: "withheld", reason: `trial-unreadable: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

function labelOf(repo: string): string {
  const name = repo.split("/").at(-1)!.toLowerCase();
  return name === "remudero" ? "core" : name.replace(/^remudero-/, "");
}

function pairs(values: string[] | undefined): Map<string, string> | string {
  const out = new Map<string, string>();
  for (const value of values ?? []) {
    const at = value.indexOf("=");
    if (at <= 0 || at === value.length - 1) return value;
    out.set(value.slice(0, at), value.slice(at + 1));
  }
  return out;
}

/** Only the vendored parser revision is supported; its presence on site main is verified at release time. */
export async function verifySiteSecondarySupport(commit: string | undefined, read: (path: string) => Promise<unknown>):
  Promise<{ ok: true } | { ok: false; reason: string }> {
  if (commit !== SITE_SECONDARY_COMMIT) return { ok: false, reason: "parser-commit-not-vendored" };
  try {
    const comparison = record(await read(`repos/craigoley/remudero-site/compare/${commit}...main?per_page=1`));
    const onMain = (comparison?.status === "ahead" || comparison?.status === "identical")
      && record(comparison.base_commit)?.sha === commit && record(comparison.merge_base_commit)?.sha === commit;
    return onMain ? { ok: true } : { ok: false, reason: "parser-commit-not-on-main" };
  } catch (err) {
    return { ok: false, reason: `site-evidence-read-failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * `rmd field-trials`: one resumable snapshot pass. Reads each source's ledger union and a bounded
 * number of GitHub pages, writes the private snapshot, and — only with a consent file — a dated,
 * revocable candidate release. A refresh failure keeps the last known good release and says so.
 * With refresh metadata it records the collector outcome and, W1-T10832, keeps the one owner-reviewed
 * site import PR current; it changes no routing and merges nothing.
 */
export async function fieldTrialsCommand(rest: string[], build: (input: FieldTrialsFlowInput) => FieldTrialsFlowSnapshot,
  input: FieldTrialsCommandInput = {}): Promise<number> {
  const print = input.print ?? ((line: string) => console.log(line));
  const printError = input.printError ?? ((line: string) => console.error(line));
  let values: Record<string, string | boolean | string[] | undefined>;
  try {
    values = parseArgs({ args: rest, strict: true, allowPositionals: false, options: {
      source: { type: "string", multiple: true }, ledger: { type: "string", multiple: true }, "out-dir": { type: "string" },
      consent: { type: "string" }, "case-files": { type: "string" }, "max-pages": { type: "string" },
      "finding-evidence": { type: "string" }, "finding-evidence-keys": { type: "string" }, "controlled-epoch": { type: "string" },
      "controlled-registered": { type: "string" }, "controlled-protocol": { type: "string" }, "site-parser-commit": { type: "string" },
      "refresh-step": { type: "string", multiple: true }, "refresh-script-blob": { type: "string" }, "refresh-record-only": { type: "boolean" },
      offline: { type: "boolean" }, "offline-eval": { type: "string" }, revoke: { type: "string" }, json: { type: "boolean" },
      "field-note": { type: "string" }, "daily-field-note": { type: "boolean" }, guidance: { type: "boolean" }, "site-registry": { type: "string" } } }).values;
  } catch {
    const reason = "arguments-invalid";
    print(`${USAGE} (${reason})`);
    return 2;
  }
  if (typeof values["offline-eval"] === "string") {
    const outcome = await privateOfflineEvalOptIn(values["offline-eval"], input.nowIso ?? systemClock.iso());
    print(JSON.stringify({ offlineEval: outcome }));
    return outcome.state === "evaluated" ? 0 : 1;
  }
  const sourcePairs = pairs(values.source as string[] | undefined);
  const ledgerPairs = pairs(values.ledger as string[] | undefined);
  // W1-T14778: no default page count; an omitted --max-pages reads until the pass's work is done.
  const maxPages = values["max-pages"] === undefined ? undefined : Number(values["max-pages"]);
  if (typeof sourcePairs === "string" || typeof ledgerPairs === "string"
    || (maxPages !== undefined && (!Number.isSafeInteger(maxPages) || maxPages < 1))) {
    print(`${USAGE} (invalid: ${typeof sourcePairs === "string" ? sourcePairs : typeof ledgerPairs === "string" ? ledgerPairs : "--max-pages"})`);
    return 2;
  }
  const siteCommit = typeof values["site-parser-commit"] === "string" ? values["site-parser-commit"] : undefined;
  const registeredEpoch = typeof values["controlled-registered"] === "string" ? values["controlled-registered"] : undefined;
  const siteCommitInvalid = siteCommit !== undefined && !isFullCommitSha(siteCommit);
  if (siteCommitInvalid || (registeredEpoch !== undefined && values["controlled-epoch"] !== undefined)) {
    print(`${USAGE} (invalid: ${siteCommitInvalid ? "--site-parser-commit" : "--controlled-registered with --controlled-epoch"})`);
    return 2;
  }
  const config = (input.resolveConfig ?? loadConfig)();
  const outDir = typeof values["out-dir"] === "string" ? values["out-dir"] : join(config.root, "state", "field-trials");
  const nowIso = input.nowIso ?? systemClock.iso();
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  let refreshSteps: RefreshStep[] | undefined;
  const scriptBlob = values["refresh-script-blob"];
  try {
    if (values["refresh-step"] !== undefined || scriptBlob !== undefined || values["refresh-record-only"] === true) {
      if (typeof scriptBlob !== "string" || !/^[0-9a-f]{40}$/.test(scriptBlob) || values.revoke !== undefined) throw new Error("invalid refresh metadata");
      refreshSteps = parseRefreshSteps(values["refresh-step"] as string[] ?? [], values["refresh-record-only"] === true);
    }
  } catch (error) {
    const reason = String(error);
    print(`${USAGE} (${reason})`);
    return 2;
  }
  const snapshotPath = join(outDir, "field-trials-flow-v1.json");
  const priorValue = record(readJson(snapshotPath));
  const prior = priorValue?.version === FIELD_TRIALS_FLOW_VERSION ? priorValue as unknown as FieldTrialsFlowSnapshot : undefined;
  const refreshInput = { outDir, ledgerPath: ledgerLivePath(ledgerPairs.get("core") ?? join(config.root, "state")),
    asOf: nowIso, scriptBlob: scriptBlob as string, priorSnapshotAsOf: prior?.asOf ?? null,
    caseFilesFallback: (values["case-files"] === undefined ? "none" : "previous") as "none" | "previous",
    ...(input.refreshIssues ? { issues: input.refreshIssues } : {}) };
  if (values["refresh-record-only"] === true) {
    recordFieldTrialsRefresh({ ...refreshInput, steps: refreshSteps!, snapshotAsOf: null });
    return 0;
  }
  const manifestPath = join(outDir, "field-trials-release-manifest.json");
  const manifest = parseReleaseManifest(readJson(manifestPath));
  if (typeof values.revoke === "string") {
    const file = revokeRelease(manifest, values.revoke, nowIso, "operator-revoked");
    if (file === null) { print(`field-trials: no unrevoked release ${values.revoke}`); return 2; }
    rmSync(join(outDir, file), { force: true });
    writeJsonAtomically(manifestPath, manifest);
    print(`field-trials: revoked ${values.revoke}; last known good ${manifest.lastKnownGood?.releaseId ?? "none"}`);
    return 0;
  }
  if (typeof values["field-note"] === "string") {
    return fieldNoteMode({ outDir, out: values["field-note"], nowIso, json: values.json === true, print,
      consentPath: values.consent as string | undefined, registryPath: values["site-registry"] as string | undefined });
  }
  let caseFiles: TaskCaseFile[] | undefined;
  if (typeof values["case-files"] === "string") {
    const parsed = readJson(values["case-files"]);
    if (!Array.isArray(parsed) || parsed.some((file) => record(file)?.version !== "task-case-file-v1")) {
      print("field-trials: refused (case-file-snapshot-invalid)");
      return 2;
    }
    caseFiles = parsed as TaskCaseFile[];
  }
  const repos = sourcePairs.size > 0 ? [...sourcePairs] : (config.fleetRepos ?? ["craigoley/remudero"]).map((repo) => [labelOf(repo), repo] as const);
  const defaultLedgers = sourcePairs.size === 0 && ledgerPairs.size === 0 ? new Map([["core", join(config.root, "state")]]) : ledgerPairs;
  const githubPath = join(outDir, "field-trials-github-v1.json");
  const github = parseGithubStore(readJson(githubPath));
  // W1-T14855: the CLI preamble mints one token per process, and this pass can outlive its hour, so a GitHub pass
  // holds a refreshed token for its whole length; every paced read renews it first when it is near expiry.
  const renewal = values.offline === true ? undefined
    : (input.startTokenRefresh ?? startInstallationTokenRefresh)({ log: (step, extra) => printError(`rmd: ${step} ${extra ? JSON.stringify(extra) : ""}`.trim()) });
  let githubPass: FieldTrialsGithubPass;
  try {
    if (renewal?.armed) await renewal.ready;
    githubPass = values.offline === true ? { state: "skipped" as const, asOf: nowIso, pagesRead: 0, repos: {} }
      : await ingestFieldTrialsGithub(input.fetch ?? pacedGhApiFetch(), repos.map(([, repo]) => repo), github, nowIso, maxPages,
        checkpointEvery(GITHUB_CHECKPOINT_MS, () => writeJsonAtomically(githubPath, github)));
  } finally {
    renewal?.stop?.();
  }
  writeJsonAtomically(githubPath, github);
  const sources: FieldTrialsSource[] = [];
  for (const [label, repo] of repos) {
    const dir = defaultLedgers.get(label);
    let ledger = unavailableLedger(LEDGER_NOT_PROVIDED_REASON);
    if (dir !== undefined) {
      try { ledger = await (input.readLedger ?? readFieldTrialsLedger)(dir); }
      catch {
        const reason = "ledger-read-failed";
        ledger = unavailableLedger(reason);
      }
    }
    sources.push({ label, repo, ledger });
  }
  const findingEvidence = readReviewFindingEvidence(values["finding-evidence"] as string | undefined,
    values["finding-evidence-keys"] as string | undefined);
  const lessonCatalog = input.repoRoot === undefined ? {}
    : await readLearningCatalog(input.repoRoot, defaultLedgers.get("core") ?? join(config.root, "state"));
  const snapshot = build({ asOf: nowIso, sources, github, githubPass, findingEvidence,
    githubUnbounded: values.offline !== true && maxPages === undefined,
    ...lessonCatalog, ...(prior ? { prior } : {}), ...(caseFiles ? { caseFiles } : {}) });
  const consent = typeof values.consent === "string" ? parseFieldTrialsConsent(readJson(values.consent)) : null;
  // W1-T10878: every refresh pass builds the guidance, and `--guidance` builds it with no import. Its evidence needs the rows.
  const repoRoot = input.repoRoot, stateDir = defaultLedgers.get("core") ?? join(config.root, "state");
  const evidence = repoRoot === undefined || values.offline === true || snapshot.state === "unavailable" || (!refreshSteps && values.guidance !== true) ? undefined
    : guidanceEvidenceOrReason({ sources, github, consent, nowIso, salt: pseudonymSalt(outDir) });
  const modelGuidance = repoRoot === undefined || evidence === undefined ? undefined : (published: unknown) => guidanceCandidate({ evidence, published,
    repoRoot, root: config.root, stateDir, outDir, nowIso, privateKeys: snapshot.privateKeys, draftCopy: input.draftGuidanceCopy });
  // W1-T18832: only the snapshot needs the rows; the site import below runs for an hour and reads the ledger again.
  for (const source of sources) source.ledger = { ...source.ledger, rows: [] };
  if (lessonCatalog.lessonCatalogComplete === false) snapshot.reasons.push("learning-chain:lesson-catalog-incomplete");
  if (refreshSteps) {
    snapshot.refresh = refreshSection(refreshSteps, scriptBlob as string, snapshot.state === "unavailable" ? null : snapshot.asOf,
      prior?.refresh ? prior.refresh.lastGoodSnapshotAsOf : prior?.asOf ?? null);
    snapshot.refresh.caseFilesFallback = refreshSteps.some(step => step.name === "case-files" && step.state === "failed")
      ? refreshInput.caseFilesFallback : "none";
    if (snapshot.refresh.state === "ok") snapshot.refresh.lastGoodSnapshotAsOf = snapshot.asOf;
    if (snapshot.refresh.state !== "ok") {
      if (snapshot.state === "observed") snapshot.state = "observed-partial";
      snapshot.reasons.push(...refreshSteps.filter(step => step.state !== "ok").map(step => `refresh-${step.name}-${step.state}`));
    }
  }
  if (snapshot.state !== "unavailable") writeJsonAtomically(snapshotPath, snapshot);
  for (const file of revokeWithdrawnConsent(manifest, consent, nowIso)) rmSync(join(outDir, file), { force: true });
  const result = buildFieldTrialsRelease(snapshot, consent, pseudonymSalt(outDir));
  let failure: string | null = snapshot.state === "unavailable" ? "no-source-observed" : result.state === "refused" ? result.reason : null;
  if (failure === null && result.state === "candidate") {
    const file = join("releases", `${FIELD_TRIALS_RELEASE_VERSION}.${nowIso.slice(0, 10)}.${result.release.releaseId}.json`);
    try {
      const digest = writeJsonAtomically(join(outDir, file), result.release);
      recordRelease(manifest, { releaseId: result.release.releaseId, asOf: snapshot.asOf, createdAt: nowIso, file, sha256: digest,
        consentReceipts: result.consentReceipts, status: "candidate-unreviewed" });
    } catch {
      const reason = "release-not-persisted";
      failure = reason;
    }
  } else if (failure === null) {
    manifest.lastRefresh = { at: nowIso, state: "withheld", reason: (result as { reason: string }).reason };
  }
  if (failure !== null) {
    manifest.lastRefresh = { at: nowIso, state: "failed", reason: failure };
    printError(JSON.stringify({ event: "field_trials.refresh_failed", reason: failure, last_known_good: manifest.lastKnownGood }));
  }
  writeJsonAtomically(manifestPath, manifest);
  let controlled: ReturnType<typeof writeControlledCandidate> | null = null;
  if (typeof values["controlled-epoch"] === "string" || registeredEpoch !== undefined) {
    const siteEvidence = values.offline === true && input.readSiteEvidence === undefined ? { ok: false as const, reason: "site-evidence-unavailable-offline" }
      : await verifySiteSecondarySupport(siteCommit, input.readSiteEvidence ?? (async (path) =>
        JSON.parse(String(await ghInteractiveRead(["api", path], { encoding: "utf8" })))));
    const siteAccepts = siteEvidence.ok;
    if (registeredEpoch === undefined) {
      controlled = writeControlledCandidate(outDir, readJson(values["controlled-epoch"] as string), consent, nowIso, siteAccepts, siteCommit);
    } else {
      const facts = await controlledEpochFacts(repos, defaultLedgers, github, input.readRows ?? readControlledLedgerRows);
      if (typeof facts !== "string") {
        const stateDir = defaultLedgers.values().next().value ?? join(config.root, "state");
        const loaded = typeof values["controlled-protocol"] === "string" ? record(readJson(values["controlled-protocol"]))
          : record(loadPaidPilotProtocol(stateDir, registeredEpoch));
        const protocol = record(loaded?.protocol);
        const revisions = record(protocol?.revisions);
        if (protocol?.version === BENCHMARK_PAID_PILOT_VERSION && protocol.pilotId === registeredEpoch && revisions !== undefined) {
          const stack = Object.fromEntries(Object.entries(revisions).map(([key, value]) => [key, { state: "observed", value }]));
          facts.protocol = { epochId: registeredEpoch, stack };
        }
      }
      controlled = typeof facts === "string" ? { state: "refused", reason: facts }
        : writeRegisteredControlledCandidate(outDir, registeredEpoch, facts, consent, nowIso, siteAccepts, siteCommit);
    }
    if (controlled.state === "refused" && controlled.reason.startsWith("site-secondary-unavailable") && !siteEvidence.ok) {
      controlled.reason += `; ${siteEvidence.reason}`;
    }
    if (values.json !== true) print(controlled.state === "candidate" ? `  controlled candidate: ${controlled.file} (never published; reviewed import only)`
      : `  controlled release refused (${controlled.reason})`);
  }
  if (values.json === true) print(JSON.stringify({ snapshot: { state: snapshot.state, reasons: snapshot.reasons, links: {
    prs: snapshot.links.prs, matched: snapshot.links.matched, ambiguous: snapshot.links.ambiguous, unmatched: snapshot.links.unmatched },
  rebuild: snapshot.rebuild }, github: { state: githubPass.state, pagesRead: githubPass.pagesRead }, manifest, controlled }));
  else {
    print(`field-trials ${snapshot.asOf}: snapshot ${snapshot.state}; github ${githubPass.state} (${githubPass.pagesRead} pages); `
      + `${snapshot.links.matched}/${snapshot.links.prs} PRs linked, ${snapshot.links.ambiguous} ambiguous, ${snapshot.links.unmatched} unmatched`);
    for (const reason of snapshot.reasons) print(`  partial: ${reason}`);
    print(`  release: ${manifest.lastRefresh!.state}${manifest.lastRefresh!.reason ? ` (${manifest.lastRefresh!.reason})` : ""}; `
      + `last known good ${manifest.lastKnownGood ? `${manifest.lastKnownGood.releaseId} as of ${manifest.lastKnownGood.asOf}` : "none"}`);
    print("  observational only: no causal claim, no routing change, nothing published");
  }
  if (refreshSteps && snapshot.state !== "unavailable") {
    const siteImport = await siteImportPass({ outDir, nowIso, consent, offline: values.offline === true, fieldNote: values["daily-field-note"] === true, deps: input.siteImport,
      cohortIndexPath: join(defaultLedgers.get("core") ?? join(config.root, "state"), "benchmark-cohort-index.json"),
      decisionModels: (granted) => decisionModelsSource({ snapshot, consent: granted,
        sources: repos.map(([label, repo]) => ({ label, repo, dir: defaultLedgers.get(label) })) }),
      fixLineage: (granted) => fixLineageSource({ consent: granted,
        sources: repos.map(([label, repo]) => ({ label, repo, dir: defaultLedgers.get(label) })) }),
      crossLabReview: (granted) => crossLabReviewSource({ consent: granted,
        sources: repos.map(([label, repo]) => ({ label, repo, dir: defaultLedgers.get(label) })) }),
      modelTrials: (granted) => modelTrialsSource({ consent: granted,
        sources: repos.map(([label, repo]) => ({ label, repo, dir: defaultLedgers.get(label) })) }),
      ...(modelGuidance === undefined ? {} : { modelGuidance }) });
    if (values.json !== true) print(`  site import: ${siteImport.state}${"reason" in siteImport ? ` (${siteImport.reason})` : ""}`
      + `${"prUrl" in siteImport ? ` ${siteImport.pr} ${siteImport.prUrl}` : ""}`);
    recordFieldTrialsRefresh({ ...refreshInput, steps: refreshSteps, snapshotAsOf: snapshot.asOf, siteImport,
      incompleteSources: incompleteSources(snapshot.provenance.sources) });
    return 0;
  }
  if (values.guidance === true) {
    const built: ModelGuidanceResult = modelGuidance === undefined ? { state: "withheld", reason: "no-online-snapshot" }
      : evidence?.state === "withheld" ? evidence : await buildGuidanceFromSite(join(outDir, "site-import"), modelGuidance, input.siteImport);
    if (values.json !== true) print(built.state === "candidate" ? `  model guidance: ${built.guidance.models.length} cards; written to ${join(outDir, "model-guidance-candidate-latest.json")}`
      : `  model guidance: withheld (${built.reason})`);
  }
  return failure === null && controlled?.state !== "refused" ? 0 : 1;
}
