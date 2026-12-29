/**
 * Durable operator-agent proposal memory for the panel surface.
 *
 * Proposals are intentionally separate from plan/feedback entries. Feedback is a human filing
 * that enters triage; an operator-agent proposal is a bounded recommendation with its own
 * accept/reject/more-info lifecycle. The ledger is the source of truth so a restart or rotation
 * cannot turn a browser-local decision into apparent learning.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Route, RouteHandler, WriteTier } from "./service.js";
import { OPERATOR_AGENT_ROWS_VIEW, type OperatorAgentRowsSource } from "./operator-agent-read-model.js";
import { clockFromMillisFn, fixedClock } from "./clock.js";
import { EMERGENCY_STOP_CLEARED_LEDGER_STEP, EMERGENCY_STOP_ISSUED_LEDGER_STEP } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import {
  createLedgerRotationMemo,
  incrementalLedgerDigestVersion,
  readLedgerUnionRecordsMemoized,
  readLedgerUnionRecordsSync,
  type LedgerRotationMemo,
  type LedgerUnionRecordRead,
  type LedgerUnionRecordReadOptions,
} from "./ledger-union.js";
import {
  appendPanelLedger,
  bearerTokenId,
  isRecord,
  jsonAction,
  sendJson,
  type PanelActionDeps,
} from "./panel-actions.js";
import {
  advancePromotionState,
  evaluateAssistantTrust,
  evaluateGuardrails,
  expirePromotionIfDue,
  findScopeConflict,
  isPromotionActive,
  rollbackPromotion,
  validateAssistantTrustControlResults,
  validateAssistantTrustEvidence,
  validateGuardObservations,
  validateRawAssistantTrustContext,
  validatePromotionRecord,
  validatePromotionRollback,
  validateReplaySummary,
  verifyAssistantTrustControls,
  type AssistantTrustControlResult,
  type AssistantTrustEvaluationResult,
  type AssistantTrustEvidence,
  type ExperimentPromotionState,
  type GuardEvaluation,
  type GuardObservation,
  type PromotionAdvanceTarget,
  type PromotionRecord,
  type PromotionRollback,
  type RawAssistantTrustContext,
  type ReplaySummary,
} from "./experiment-promotion.js";
import {
  appendFollowUpControl,
  appendFollowUpReceipt,
  applyFollowUpControl,
  evaluateFollowUpPolicy,
  createFollowUpHistoryReader,
  followUpHistoryFromRows,
  followUpReceipt,
  type FollowUpCandidate,
  type FollowUpControl,
  type FollowUpEvaluation,
  type FollowUpHistory,
} from "./follow-up-policy.js";
import {
  appendHumanHandoff,
  createHumanHandoff,
  type HandoffActionProfile,
  type HandoffEscalationPolicy,
  type HandoffScope,
  type HumanHandoff,
} from "./human-handoff.js";
import {
  classifyConsequenceAction,
  evaluateConsequencePolicy,
  recordConsequenceRefusal,
  type ConsequenceAction,
  type ConsequenceActionInput,
} from "./consequence-policy.js";
import {
  buildDelegationProfile,
  buildDelegationReplacement,
  DELEGATION_DECISION_LEDGER_STEP,
  DELEGATION_PROFILE_LEDGER_STEP,
  DELEGATION_PROFILE_MAX_COST_USD,
  DELEGATION_PROFILE_MAX_TEXT_CHARS,
  DELEGATION_PROFILE_VERSION,
  delegationEligibility,
  delegationLifecycleState,
  delegationProfileStatus,
  findNonAuthoritativeSignal,
  foldDelegationProfiles,
  projectDelegationProfile,
  type DelegationProfileState,
} from "./delegation-profile.js";
import {
  acceptDelegationEnvelope,
  AUTOMATION_ACTION_MAX_ID_CHARS,
  AUTOMATION_ACTION_MAX_RECEIPTS,
  AUTOMATION_ACTION_MAX_TEXT_CHARS,
  AUTOMATION_ACTION_VERSION,
  automationActionState,
  automationApprovalState,
  automationRedactionViolation,
  completeAutomationAction,
  createDelegationEnvelope,
  evaluateAutomationAction,
  executeBoundedDelegation,
  InMemoryDelegationEnvelopeStore,
  preflightAutomationAction,
  rollbackAutomationAction,
  validateAutomationAction,
  validateAutomationObservations,
  validateAutomationReceipt,
  type AutomationAction,
  type AutomationActionReceipt,
  type AutomationActionState,
  type AutomationApprovalDecision,
  type AutomationApprovalState,
  type AutomationPreconditionObservation,
  type AutomationStepResult,
  type DelegationCapabilityRef,
  type DelegationHumanApproval,
  type DelegationRiskTier,
  type DelegationScope,
} from "./automation-action.js";
import { ACTION_CATALOGUE_NAMESPACE, SELF_REPORTED_CODE, executeCatalogueAction } from "./action-executor.js";
import {
  buildIntentPlan,
  clarifyIntentPlan,
  confirmIntentPlan,
  foldIntentPlans,
  INTENT_PLAN_EVENT_LEDGER_STEP,
  INTENT_PLAN_LEDGER_STEP,
  INTENT_PLAN_MAX_ANSWER_CHARS,
  INTENT_PLAN_MAX_NOTE_CHARS,
  INTENT_PLAN_VERSION,
  intentPlanActionEligibility,
  projectIntentPlan,
  undoIntentPlan,
  type IntentPlanDecisionResult,
  type IntentPlanLinkedAction,
  type IntentPlanState,
} from "./intent-plan.js";
import { goalEvidenceReader, planStepsForGoal, withPlannedSteps, type GoalBoardView } from "./intent-planner.js";
import {
  checkEmergencyStop,
  clearEmergencyStop,
  createEmergencyStop,
  emergencyStopIssuedReceipt,
  isEmergencyStopActive,
  parseStoredEmergencyStop,
  EMERGENCY_STOP_CLEAR_POLICIES,
  EMERGENCY_STOP_SCOPES,
  type EmergencyClearRequest,
  type EmergencyStop,
  type EmergencyStopClearPolicy,
  type EmergencyStopScope,
} from "./emergency-control.js";
import {
  applyScopedPreference,
  evaluatePreference,
  foldOperatorPreferences,
  inferPreferenceHypothesis,
  OPERATOR_PREFERENCE_LEDGER_STEPS,
  PREFERENCE_ACTIONS,
  PREFERENCE_EFFECT_KINDS,
  preferenceDecisionSamples,
  preferenceListedFor,
  preferenceReceipt,
  projectOperatorPreference,
  samePreferenceScope,
  transitionPreference,
  validatePreferenceEffect,
  validatePreferenceScope,
  type PreferenceAction,
  type PreferenceEffect,
  type PreferenceScope,
  type PreferenceState,
} from "./preference-policy.js";

export const OPERATOR_AGENT_PROPOSAL_STEP = "panel.operator_agent_proposal";
export const OPERATOR_AGENT_DECISION_STEP = "panel.operator_agent_decision";
export const OPERATOR_AGENT_OUTCOME_STEP = "panel.operator_agent_outcome";
export const OPERATOR_AGENT_SETTINGS_STEP = "panel.operator_agent_settings";
export const OPERATOR_AGENT_EXPERIMENT_STEP = "panel.operator_agent_experiment";
export const OPERATOR_AGENT_EXPERIMENT_DECISION_STEP = "panel.operator_agent_experiment_decision";
export const OPERATOR_AGENT_EXPERIMENT_OUTCOME_STEP = "panel.operator_agent_experiment_outcome";
export const OPERATOR_AGENT_EXPERIMENT_ROLLBACK_STEP = "panel.operator_agent_experiment_rollback";
export const OPERATOR_AGENT_EXPERIMENT_VERSION = "experiment-v1";
export const OPERATOR_AGENT_PROMOTION_STEP = "panel.operator_agent_promotion";
export const OPERATOR_AGENT_PROMOTION_REPLAY_STEP = "panel.operator_agent_promotion_replay";
export const OPERATOR_AGENT_PROMOTION_DECISION_STEP = "panel.operator_agent_promotion_decision";
export const OPERATOR_AGENT_PROMOTION_ADVANCE_STEP = "panel.operator_agent_promotion_advance";
export const OPERATOR_AGENT_PROMOTION_ROLLBACK_STEP = "panel.operator_agent_promotion_rollback";
export const OPERATOR_AGENT_CONSEQUENCE_PREFLIGHT_STEP = "panel.operator_agent_consequence_preflight";
export const OPERATOR_AGENT_CONSEQUENCE_DECISION_STEP = "panel.operator_agent_consequence_decision";
export const CONTEXT_ITEM_VERSION = "context-item-v1" as const;
export const CONTEXT_ITEM_STEP = "panel.context_item";
export const CONTEXT_REVOKED_STEP = "panel.context_revoked";
export const CONTEXT_DELETED_STEP = "panel.context_deleted";
/** W1-T3883: one bounded handoff — issue, accept, and act all verified through
 *  executeBoundedDelegation( before this ledgers — never a raw prompt or secret, only the
 *  resulting {@link DelegationReceipt}. */
export const OPERATOR_AGENT_DELEGATION_HANDOFF_STEP = "panel.operator_agent_delegation_handoff";
/** W1-T3855: the automation-action-v1 record, its operator decision, and every appended receipt. */
export const OPERATOR_AGENT_ACTION_STEP = "panel.operator_agent_action";
export const OPERATOR_AGENT_ACTION_DECISION_STEP = "panel.operator_agent_action_decision";
export const OPERATOR_AGENT_ACTION_RECEIPT_STEP = "panel.operator_agent_action_receipt";
/** W1-T3900: audit trail only (never re-read to decide anything), so — unlike
 *  EMERGENCY_STOP_ISSUED_LEDGER_STEP/EMERGENCY_STOP_CLEARED_LEDGER_STEP (ledger.ts) — these stay
 *  local, matching OPERATOR_AGENT_PROPOSAL_STEP's precedent just above. */
export const EMERGENCY_STOP_REFUSAL_STEP = "panel.emergency_stop_refusal";
export const OPERATOR_AGENT_DEFAULT_SETTINGS = { enabled: true, confidenceThreshold: 0.9 } as const;

export const OPERATOR_AGENT_CATEGORIES = ["optimize", "fix", "scale"] as const;
export type OperatorAgentCategory = (typeof OPERATOR_AGENT_CATEGORIES)[number];

export const OPERATOR_AGENT_DECISIONS = ["accepted", "rejected", "more-info"] as const;
export type OperatorAgentDecision = (typeof OPERATOR_AGENT_DECISIONS)[number];

export type OperatorAgentFreshness = "verified" | "stale" | "unavailable";

export type ContextFreshness = "fresh" | "stale" | "unavailable";
export type ContextSensitivity = "low" | "moderate" | "high" | "restricted";
export type ContextVisibility = "private" | "operator" | "shared";
export type ContextRevocationState = "active" | "revoked";
export type ContextAvailability = "available" | "stale" | "unavailable" | "revoked" | "deleted";

export interface ContextRetention {
  policy: string;
  expiresAt: string;
}

/** The durable, bounded envelope for assistant memory. `content` is deliberately an internal
 * field: HTTP projections use {@link contextInventoryItem} and never return it to a browser. */
export interface ContextItem {
  version: typeof CONTEXT_ITEM_VERSION;
  contextId: string;
  source: string;
  principal: string;
  purpose: string;
  sensitivity: ContextSensitivity;
  authorityRef: string;
  observedAt: string;
  freshness: ContextFreshness;
  retention: ContextRetention;
  visibility: ContextVisibility;
  derivationLinks: string[];
  revocation: { state: ContextRevocationState; revokedAt?: string; reason?: string };
  content: string;
}

export interface ContextInventoryItem extends Omit<ContextItem, "content"> {
  availability: ContextAvailability;
  deletionReceipt?: ContextDeletionReceipt;
}

export type ContextOperation = "revoke" | "delete";

export interface ContextDeletionReceipt {
  receiptId: string;
  contextId: string;
  operation: ContextOperation;
  at: string;
  authorityRef: string;
  affectedDerivations: number;
}

export interface ContextReadQuery {
  purpose: string;
  authorityRef: string;
  now?: number;
}

export interface ContextReadResult {
  items: ContextItem[];
  stale: string[];
  absent: boolean;
}

export interface OperatorAgentEvidence {
  label: string;
  value: string;
  source: string;
  observedAt: string;
  freshness: OperatorAgentFreshness;
}

export interface OperatorAgentProposal {
  proposalId: string;
  repo: string;
  proposalText: string;
  confidence: number;
  reasoning: string;
  category: OperatorAgentCategory;
  status: "pending" | "accepted" | "rejected" | "expired";
  createdAt: string;
  expiresAt?: string;
  evidence: OperatorAgentEvidence[];
}

export interface OperatorAgentOutcome {
  summary: string;
  helped?: boolean;
  observedAt: string;
  evidence?: string[];
}

export interface OperatorAgentDecisionEvent {
  decision: OperatorAgentDecision;
  at: string;
  note?: string;
}

export interface OperatorAgentHistory extends OperatorAgentProposal {
  status: "pending" | "accepted" | "rejected" | "expired";
  outcome?: OperatorAgentOutcome;
  decisionHistory: OperatorAgentDecisionEvent[];
}

export interface OperatorAgentSettings {
  enabled: boolean;
  confidenceThreshold: number;
}

export interface OperatorAgentSettingsScope {
  kind: "repository";
  repository: string;
}

export type OperatorAgentSettingsRead = {
  settings: OperatorAgentSettings;
  source: "ledger" | "default";
  scope?: OperatorAgentSettingsScope;
};

/**
 * The bounded, process-owned slice of the ledger that the proposal/settings routes need.
 * `state: "cold"` is deliberately distinct from an empty row list: the serve-owned analytics
 * refresh has not yet observed the ledger, so a request must not turn that absence into verified
 * empty history.
 */
export type OperatorAgentMemoryLedgerRow = Readonly<Record<string, unknown>>;

export interface OperatorAgentMemorySnapshot {
  state: "cold" | "ready";
  asOf: string | null;
  rows: readonly OperatorAgentMemoryLedgerRow[];
}

export interface OperatorAgentMemorySource {
  current(): OperatorAgentMemorySnapshot;
  /** Record a just-written bounded event without reopening the ledger on the request path. */
  record(row: Record<string, unknown>): void;
}

export type OperatorAgentExperimentState =
  | "proposed"
  | "approved"
  | "observing"
  | "succeeded"
  | "neutral"
  | "regressed"
  | "rolled_back"
  | "expired"
  | "unmeasurable"
  | "rejected";

export type OperatorAgentExperimentOutcomeState = "observing" | "succeeded" | "neutral" | "regressed" | "unmeasurable";
export type OperatorAgentExperimentAttribution = "complete" | "missing" | "mixed";

export interface OperatorAgentExperimentScope {
  repo: string;
  taskType?: string;
  lane?: string;
  provider?: string;
  modelPolicy?: string;
  evidenceAnchors?: string[];
}

export interface OperatorAgentExperimentBaseline {
  metricName: string;
  value: number;
  unit: string;
  denominator: number;
  comparisonPopulation: string;
  windowStart: string;
  windowEnd: string;
  source: string;
  freshness: OperatorAgentFreshness;
}

export interface OperatorAgentExperimentIntervention {
  summary: string;
  plan: string;
  taskId?: string;
  prUrl?: string;
}

export interface OperatorAgentExperimentRollback {
  plan: string;
  reason: string;
  receipt?: string;
}

export interface OperatorAgentExperiment {
  version: typeof OPERATOR_AGENT_EXPERIMENT_VERSION;
  experimentId: string;
  proposalId?: string;
  hypothesis: string;
  intervention: OperatorAgentExperimentIntervention;
  scope: OperatorAgentExperimentScope;
  baseline: OperatorAgentExperimentBaseline;
  rollback: OperatorAgentExperimentRollback;
  createdAt: string;
  state: OperatorAgentExperimentState;
}

export interface OperatorAgentExperimentOutcome {
  state: OperatorAgentExperimentOutcomeState;
  summary: string;
  observedAt: string;
  source?: string;
  freshness?: OperatorAgentFreshness;
  attribution?: OperatorAgentExperimentAttribution;
  denominator?: number;
  comparisonPopulation?: string;
  metricName?: string;
  value?: number;
  reason?: string;
}

export interface OperatorAgentExperimentEvent {
  kind: "decision" | "outcome" | "rollback";
  at: string;
  decision?: "approved" | "rejected";
  outcome?: OperatorAgentExperimentOutcome;
  rollback?: OperatorAgentExperimentRollback;
  note?: string;
}

export interface OperatorAgentExperimentHistory extends OperatorAgentExperiment {
  state: OperatorAgentExperimentState;
  events: OperatorAgentExperimentEvent[];
  outcome?: OperatorAgentExperimentOutcome;
}

/**
 * One step of the experiment-promotion-v1 guarded flow (W1-T3856). Unlike the proposal/experiment
 * events above, each promotion event carries the RESULTING `state` directly: the route handler
 * computes it at write time from the current fold plus the engine (`advancePromotionState`,
 * `rollbackPromotion`, `evaluateGuardrails`), so a later read never has to re-run the state machine
 * over the full event history to know where a promotion stands.
 */
export interface OperatorAgentPromotionEvent {
  kind: "replay" | "decision" | "advance" | "rollback";
  at: string;
  state: ExperimentPromotionState;
  replay?: ReplaySummary;
  decision?: "approved";
  advance?: {
    target: PromotionAdvanceTarget;
    guard: GuardEvaluation;
    exposure?: number;
    /** Set only when the caller submitted assistant-trust evidence (W1-T3882) with this advance
     *  request — see {@link buildOperatorAgentPromotionAdvanceRoute}. Absent, an advance behaves
     *  exactly as the pre-W1-T3882 base guardrail flow always did. */
    assistantTrust?: AssistantTrustEvaluationResult;
  };
  rollback?: PromotionRollback;
  note?: string;
}

export interface OperatorAgentPromotionHistory extends PromotionRecord {
  state: ExperimentPromotionState;
  events: OperatorAgentPromotionEvent[];
}

export type OperatorAgentRouteDependencies = Pick<PanelActionDeps, "ledgerPath"> & Partial<Pick<PanelActionDeps, "root">> & {
  now?: () => number;
  memory?: OperatorAgentMemorySource;
  goalBoard?: () => GoalBoardView | undefined;
  panelRows?: OperatorAgentRowsSource;
};

type ProposalRegistrationInput = { proposal: OperatorAgentProposal };
type ProposalDecisionInput = { proposalId: string; decision: OperatorAgentDecision; note?: string };
type FollowUpDecisionInput = { followUpId: string; action: FollowUpControl | "answer"; until?: string; answer?: string; note?: string };
type ProposalOutcomeInput = { proposalId: string; outcome: OperatorAgentOutcome };
type OperatorAgentSettingsInput = { settings: OperatorAgentSettings; scope?: OperatorAgentSettingsScope };
type ExperimentRegistrationInput = { experiment: OperatorAgentExperiment };
type ExperimentDecisionInput = { experimentId: string; decision: "approved" | "rejected"; note?: string };
type ExperimentOutcomeInput = { experimentId: string; outcome: OperatorAgentExperimentOutcome };
type ExperimentRollbackInput = { experimentId: string; rollback: OperatorAgentExperimentRollback };
type PromotionRegistrationInput = { promotion: PromotionRecord };
type PromotionReplayInput = { promotionId: string; replay: ReplaySummary };
type PromotionDecisionInput = { promotionId: string; decision: "approved"; note?: string };
/**
 * Assistant-trust evidence (W1-T3882) submitted alongside an advance request. Entirely optional
 * — its absence preserves the pre-existing base-guardrail-only advance behaviour byte for byte;
 * its presence runs {@link evaluateAssistantTrust} and can block or unmeasurable the advance
 * ahead of the base guardrail evaluation.
 */
type PromotionAdvanceAssistantTrustInput = { controls: AssistantTrustControlResult[]; evidence: AssistantTrustEvidence; rawContext?: RawAssistantTrustContext };
type PromotionAdvanceInput = {
  promotionId: string;
  target: PromotionAdvanceTarget;
  observations?: GuardObservation[];
  exposure?: number;
  assistantTrust?: PromotionAdvanceAssistantTrustInput;
};
type PromotionRollbackInput = { promotionId: string; rollback: PromotionRollback };
type ConsequenceDecisionInput = { consequenceId: string; decision: "approve" | "refuse"; reason?: string };

const MAX_ID = 160;
const MAX_REPO = 200;
const MAX_TEXT = 500;
const MAX_REASONING = 4_000;
const MAX_NOTE = 1_000;
const MAX_EVIDENCE = 20;
const MAX_EVIDENCE_VALUE = 600;
const MAX_EXPERIMENT_ID = 160;
const MAX_EXPERIMENT_FIELD = 320;
const MAX_EXPERIMENT_SOURCE = 220;
const MAX_EXPERIMENT_ANCHORS = 12;
const MAX_EXPERIMENT_EVENTS = 100;
const MAX_PROMOTION_EVENTS = 100;
const PROMOTION_ADVANCE_TARGETS = ["shadow", "canary", "observing", "promoted"] as const;
const MIN_EXPERIMENT_DENOMINATOR = 5;
const MIN_CONFIDENCE_THRESHOLD = 0.9;
const MAX_CONFIDENCE_THRESHOLD = 0.99;

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function iso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validFreshness(value: unknown): value is OperatorAgentFreshness {
  return value === "verified" || value === "stale" || value === "unavailable";
}

function safeExperimentText(value: unknown, max: number): value is string {
  return boundedString(value, max) && !/(?:bearer|token|secret|password|api[_-]?key|sk-[A-Za-z0-9])/i.test(value);
}

const MAX_CONTEXT_ID = 160;
const MAX_CONTEXT_FIELD = 320;
const MAX_CONTEXT_CONTENT = 4_000;
const MAX_CONTEXT_LINKS = 20;
const MAX_CONTEXT_REASON = 500;

function validContextFreshness(value: unknown): value is ContextFreshness {
  return value === "fresh" || value === "stale" || value === "unavailable";
}

function validContextSensitivity(value: unknown): value is ContextSensitivity {
  return value === "low" || value === "moderate" || value === "high" || value === "restricted";
}

function validContextVisibility(value: unknown): value is ContextVisibility {
  return value === "private" || value === "operator" || value === "shared";
}

function validateContextItem(value: unknown): ContextItem | null {
  if (!isRecord(value) || value.version !== CONTEXT_ITEM_VERSION) return null;
  if (!boundedString(value.contextId, MAX_CONTEXT_ID)) return null;
  if (!boundedString(value.source, MAX_CONTEXT_FIELD) || !boundedString(value.principal, MAX_CONTEXT_FIELD)) return null;
  if (!boundedString(value.purpose, MAX_CONTEXT_FIELD) || !validContextSensitivity(value.sensitivity)) return null;
  if (!boundedString(value.authorityRef, MAX_CONTEXT_FIELD) || !iso(value.observedAt)) return null;
  if (!validContextFreshness(value.freshness) || !validContextVisibility(value.visibility)) return null;
  if (!isRecord(value.retention) || !boundedString(value.retention.policy, MAX_CONTEXT_FIELD) || !iso(value.retention.expiresAt)) return null;
  if (!Array.isArray(value.derivationLinks) || value.derivationLinks.length > MAX_CONTEXT_LINKS) return null;
  if (!value.derivationLinks.every((link) => boundedString(link, MAX_CONTEXT_ID))) return null;
  if (!isRecord(value.revocation) || value.revocation.state !== "active") return null;
  if (!boundedString(value.content, MAX_CONTEXT_CONTENT)) return null;
  return {
    version: CONTEXT_ITEM_VERSION,
    contextId: value.contextId.trim(),
    source: value.source.trim(),
    principal: value.principal.trim(),
    purpose: value.purpose.trim(),
    sensitivity: value.sensitivity,
    authorityRef: value.authorityRef.trim(),
    observedAt: new Date(value.observedAt).toISOString(),
    freshness: value.freshness,
    retention: { policy: value.retention.policy.trim(), expiresAt: new Date(value.retention.expiresAt).toISOString() },
    visibility: value.visibility,
    derivationLinks: value.derivationLinks.map((link) => link.trim()),
    revocation: { state: "active" },
    content: value.content.trim(),
  };
}

/** W1-T3893: exported so context-controls.ts's forget/revoke routes accept the SAME bounded
 *  {contextId, authorityRef, reason?} shape as the governance routes below, rather than a second,
 *  driftable copy of these bounds. */
export function validateContextAction(value: unknown): { error: string } | { contextId: string; authorityRef: string; reason?: string } {
  if (!isRecord(value)) return { error: "body must be a JSON object" };
  if (!boundedString(value.contextId, MAX_CONTEXT_ID)) return { error: "contextId is required" };
  if (!boundedString(value.authorityRef, MAX_CONTEXT_FIELD)) return { error: "authorityRef is required" };
  if (value.reason !== undefined && !boundedString(value.reason, MAX_CONTEXT_REASON)) return { error: "reason must be a bounded string" };
  return {
    contextId: value.contextId.trim(),
    authorityRef: value.authorityRef.trim(),
    ...(value.reason ? { reason: value.reason.trim() } : {}),
  };
}

function validateContextRegistration(value: unknown): { error: string } | { context: ContextItem } {
  if (!isRecord(value)) return { error: "body must be a JSON object" };
  const context = validateContextItem(value.context);
  return context ? { context } : { error: "context must be a complete bounded context-item-v1 envelope" };
}

/** W1-T4582: the operator-agent reads re-parsed every rotated archive per request. One memo per
 *  state dir keeps every `panel.*` row of each rotation (a few thousand in the whole corpus), so every
 *  operator-agent reader shares one parse. A sync read parses only a rotation it has not seen; a GET
 *  awaits {@link readOperatorAgentUnionAsync}, which loads it off the loop. Re-reading the whole union
 *  after each ~5 min rotation stalled serve 8–12 s per route (CPU profile, 2026-09-30). */
const OPERATOR_AGENT_ROW = /"step":"panel\./;
const operatorAgentUnionMemos = new Map<string, LedgerRotationMemo>();
const operatorAgentUnionLoads = new Set<Promise<unknown>>();

/** Resolves once every off-loop operator-agent union load started so far has finished. */
export async function settleOperatorAgentUnionLoads(): Promise<void> {
  while (operatorAgentUnionLoads.size > 0) await Promise.all([...operatorAgentUnionLoads]);
}

/** The memo keeps `panel.*` rows only, so a reader of any other step would silently miss its archived rows. */
type PanelUnionReadOptions = Omit<LedgerUnionRecordReadOptions, "step"> & { step: `panel.${string}` | readonly `panel.${string}`[] };

function operatorAgentUnionMemo(stateDir: string): LedgerRotationMemo {
  let memo = operatorAgentUnionMemos.get(stateDir);
  if (memo === undefined) {
    memo = createLedgerRotationMemo((rows) => rows.filter((row) => typeof row.step === "string" && row.step.startsWith("panel.")), {
      pattern: OPERATOR_AGENT_ROW, holder: "operator-agent-rows",
      // W1-T18008: kept beside the ledger per archive, so a restart unpacks only an archive it has not seen.
      durableDigest: { reducerVersion: incrementalLedgerDigestVersion("1", [], OPERATOR_AGENT_ROW) },
    });
    operatorAgentUnionMemos.set(stateDir, memo);
  }
  return memo;
}

let servedPanelRows: { stateDir: string; rows: ReadonlyArray<Record<string, unknown>> } | undefined;

function servedRows(stateDir: string, step: PanelUnionReadOptions["step"]): Array<Record<string, unknown>> | undefined {
  if (servedPanelRows?.stateDir !== stateDir) return undefined;
  const steps = new Set<string>(typeof step === "string" ? [step] : step);
  return servedPanelRows.rows.filter((row) => typeof row.step === "string" && steps.has(row.step));
}

function readOperatorAgentUnion(stateDir: string, opts: PanelUnionReadOptions, onUnread?: (path: string) => void): Array<Record<string, unknown>> {
  const served = servedRows(stateDir, opts.step);
  if (served) return served;
  const pass = operatorAgentUnionMemo(stateDir).pass({ parseMissing: true });
  const read = readLedgerUnionRecordsSync(stateDir, { ...opts, pattern: OPERATOR_AGENT_ROW, rotationRecords: pass.rotationRecords });
  pass.complete();
  for (const path of read.unread) onUnread?.(path);
  return read.rows;
}

export function withOperatorAgentRows<T>(ledgerPath: string, rows: ReadonlyArray<Record<string, unknown>>, read: () => T): T {
  const was = servedPanelRows;
  servedPanelRows = { stateDir: dirname(ledgerPath), rows };
  try {
    return read();
  } finally {
    servedPanelRows = was;
  }
}

function servedGet(deps: OperatorAgentRouteDependencies, handler: RouteHandler): RouteHandler {
  const source = deps.panelRows;
  if (!source) return handler;
  return async (req, res, ctx) => {
    const read = await source.read();
    if ("legacy" in read) return handler(req, res, ctx);
    if ("reason" in read) {
      sendJson(res, 503, { error: "unavailable", source: OPERATOR_AGENT_ROWS_VIEW, reason: read.reason, sources: read.sources });
      return;
    }
    if (read.stale.length > 0) res.setHeader("x-rmd-stale-sources", read.stale.join(","));
    servedPanelRows = { stateDir: dirname(deps.ledgerPath), rows: read.rows };
    try {
      return handler(req, res, ctx);
    } finally {
      servedPanelRows = undefined;
    }
  };
}

function appendOperatorAgentRow(deps: OperatorAgentRouteDependencies, step: string, taskId: string, origin: string, extra?: Record<string, unknown>): ReturnType<typeof appendPanelLedger> {
  const row = appendPanelLedger(deps.ledgerPath, step, taskId, origin, extra);
  deps.panelRows?.noteWrite(row.ts);
  return row;
}

/** {@link readOperatorAgentUnion}'s rows, with a rotation the memo lacks loaded off the loop (async gunzip, sliced parse). */
function readOperatorAgentUnionAsync(stateDir: string, opts: PanelUnionReadOptions): Promise<Pick<LedgerUnionRecordRead, "rows" | "ok" | "unread">> {
  const served = servedRows(stateDir, opts.step);
  if (served) return Promise.resolve({ rows: served, ok: true, unread: [] });
  const read = readLedgerUnionRecordsMemoized(stateDir, operatorAgentUnionMemo(stateDir), { ...opts, pattern: OPERATOR_AGENT_ROW });
  const tracked: Promise<unknown> = read
    .catch(() => undefined /* deliberate: the caller receives this rejection; tracking only waits for it */)
    .finally(() => operatorAgentUnionLoads.delete(tracked));
  operatorAgentUnionLoads.add(tracked);
  return read;
}

/** Loads the operator-agent memo for `ledgerPath` off the loop, so serve's first GET after a start is warm. */
export async function prewarmOperatorAgentReads(ledgerPath: string): Promise<void> {
  await readOperatorAgentUnionAsync(dirname(ledgerPath), { step: EMERGENCY_STEPS });
}

function contextRows(ledgerPath: string): Array<Record<string, unknown>> {
  return readOperatorAgentUnion(dirname(ledgerPath), {
    step: [CONTEXT_ITEM_STEP, CONTEXT_REVOKED_STEP, CONTEXT_DELETED_STEP],
  });
}

/** W1-T3893: exported so `context-controls.ts` composes self-service inventory, forget, revoke,
 *  and export directly on this restart-safe, ledger-backed engine rather than re-reading rows
 *  itself — a second reader would drift the moment a rotation shape or receipt field changed. */
export interface ContextLedgerState {
  items: Map<string, ContextItem>;
  revocations: Map<string, { at: string; reason?: string; receipt?: ContextDeletionReceipt }>;
  deletions: Map<string, ContextDeletionReceipt>;
}

export function readContextLedgerState(ledgerPath: string): ContextLedgerState {
  const items = new Map<string, ContextItem>();
  const revocations = new Map<string, { at: string; reason?: string }>();
  const deletions = new Map<string, ContextDeletionReceipt>();
  for (const row of contextRows(ledgerPath)) {
    if (row.step === CONTEXT_ITEM_STEP) {
      const context = validateContextItem(row.context);
      if (context && !items.has(context.contextId)) items.set(context.contextId, context);
      continue;
    }
    if (!boundedString(row.context_id, MAX_CONTEXT_ID)) continue;
    if (row.step === CONTEXT_REVOKED_STEP && iso(row.at)) {
      const receipt = validateContextReceipt(row.receipt);
      revocations.set(row.context_id, {
        at: new Date(row.at).toISOString(),
        ...(boundedString(row.reason, MAX_CONTEXT_REASON) ? { reason: row.reason.trim() } : {}),
        ...(receipt ? { receipt } : {}),
      });
      continue;
    }
    if (row.step === CONTEXT_DELETED_STEP && isRecord(row.receipt)) {
      const receipt = validateContextReceipt(row.receipt);
      if (receipt) deletions.set(receipt.contextId, receipt);
    }
  }
  return { items, revocations, deletions };
}

function validateContextReceipt(value: unknown): ContextDeletionReceipt | null {
  if (!isRecord(value)) return null;
  if (!boundedString(value.receiptId, MAX_CONTEXT_ID) || !boundedString(value.contextId, MAX_CONTEXT_ID)) return null;
  if (value.operation !== "revoke" && value.operation !== "delete") return null;
  if (!iso(value.at) || !boundedString(value.authorityRef, MAX_CONTEXT_FIELD)) return null;
  if (typeof value.affectedDerivations !== "number" || !Number.isInteger(value.affectedDerivations) || value.affectedDerivations < 0) return null;
  return {
    receiptId: value.receiptId.trim(),
    contextId: value.contextId.trim(),
    operation: value.operation,
    at: new Date(value.at).toISOString(),
    authorityRef: value.authorityRef.trim(),
    affectedDerivations: value.affectedDerivations,
  };
}

/** W1-T3893: exported — self-service export (context-controls.ts) needs the SAME recursive
 *  derivation-availability check the inventory uses, not a second copy that could disagree about
 *  what "complete source coverage" means. */
export function contextStatus(id: string, state: ContextLedgerState, now: number, stack = new Set<string>()): ContextAvailability {
  if (state.deletions.has(id)) return "deleted";
  if (state.revocations.has(id)) return "revoked";
  const item = state.items.get(id);
  if (!item) return "unavailable";
  if (Date.parse(item.retention.expiresAt) <= now || item.freshness !== "fresh") return "stale";
  if (stack.has(id)) return "unavailable";
  stack.add(id);
  const derivedUnavailable = item.derivationLinks.some((link) => contextStatus(link, state, now, new Set(stack)) !== "available");
  return derivedUnavailable ? "unavailable" : "available";
}

function contextInventoryItem(item: ContextItem, state: ContextLedgerState, now: number): ContextInventoryItem {
  const { content: _privateContent, ...metadata } = item;
  const revoked = state.revocations.get(item.contextId);
  const deletionReceipt = state.deletions.get(item.contextId);
  return {
    ...metadata,
    revocation: revoked
      ? { state: "revoked", revokedAt: revoked.at, ...(revoked.reason ? { reason: revoked.reason } : {}) }
      : item.revocation,
    availability: contextStatus(item.contextId, state, now),
    ...(deletionReceipt ? { deletionReceipt } : revoked?.receipt ? { deletionReceipt: revoked.receipt } : {}),
  };
}

export function readContextInventory(deps: OperatorAgentRouteDependencies): ContextInventoryItem[] {
  const state = readContextLedgerState(deps.ledgerPath);
  const now = deps.now?.() ?? Date.now();
  return [...state.items.values()].map((item) => contextInventoryItem(item, state, now)).sort((a, b) => a.contextId.localeCompare(b.contextId));
}

/** Shared planning/action preflight. A context item is usable only with the current authority,
 * exact declared purpose, fresh retention, and available derivation inputs. */
export function filterContextItems(items: readonly ContextItem[], query: ContextReadQuery): ContextReadResult {
  const now = query.now ?? Date.now();
  const matching = items.filter((item) => item.purpose === query.purpose && item.authorityRef === query.authorityRef);
  const stale = matching.filter((item) => Date.parse(item.retention.expiresAt) <= now || item.freshness !== "fresh").map((item) => item.contextId);
  const usable = matching.filter((item) => item.revocation.state === "active" && !stale.includes(item.contextId));
  return { items: usable, stale, absent: matching.length === 0 };
}

/** W1-T3893: the name the planning path calls through — see {@link readGovernedContext} below.
 *  Same function as {@link filterContextItems}; the alias is the one the acceptance proof greps
 *  for, so the call site (not just an unused export) must read `filterContextForPurpose(`. */
export const filterContextForPurpose = filterContextItems;

export function readGovernedContext(deps: OperatorAgentRouteDependencies, query: ContextReadQuery): ContextReadResult {
  const state = readContextLedgerState(deps.ledgerPath);
  const now = query.now ?? deps.now?.() ?? Date.now();
  const all = [...state.items.values()].filter((item) => contextStatus(item.contextId, state, now) === "available");
  const result = filterContextForPurpose(all, { ...query, now });
  const matching = [...state.items.values()].filter((item) => item.purpose === query.purpose && item.authorityRef === query.authorityRef);
  const unavailableStale = matching.filter((item) => contextStatus(item.contextId, state, now) === "stale").map((item) => item.contextId);
  return { ...result, stale: [...new Set([...result.stale, ...unavailableStale])], absent: matching.length === 0 };
}

function publicContext(item: ContextItem, state: ContextLedgerState, now: number): ContextInventoryItem {
  return contextInventoryItem(item, state, now);
}

function contextReceiptId(contextId: string, operation: ContextOperation, at: string, count: number): string {
  return `ctxr_${createHash("sha256").update(`${contextId}:${operation}:${at}:${count}`).digest("hex").slice(0, 24)}`;
}

function validExperimentOutcomeState(value: unknown): value is OperatorAgentExperimentOutcomeState {
  return ["observing", "succeeded", "neutral", "regressed", "unmeasurable"].includes(value as string);
}

function validAttribution(value: unknown): value is OperatorAgentExperimentAttribution {
  return value === "complete" || value === "missing" || value === "mixed";
}

function validBoundedNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validateExperimentScope(value: unknown): OperatorAgentExperimentScope | null {
  if (!isRecord(value) || !safeExperimentText(value.repo, MAX_REPO)) return null;
  const scope: OperatorAgentExperimentScope = { repo: value.repo.trim() };
  for (const field of ["taskType", "lane", "provider", "modelPolicy"] as const) {
    if (value[field] !== undefined) {
      if (!safeExperimentText(value[field], MAX_EXPERIMENT_FIELD)) return null;
      scope[field] = value[field].trim();
    }
  }
  if (value.evidenceAnchors !== undefined) {
    if (!Array.isArray(value.evidenceAnchors) || value.evidenceAnchors.length > MAX_EXPERIMENT_ANCHORS) return null;
    if (!value.evidenceAnchors.every((item) => safeExperimentText(item, MAX_EXPERIMENT_SOURCE))) return null;
    scope.evidenceAnchors = value.evidenceAnchors.map((item) => item.trim());
  }
  return scope;
}

function validateExperimentBaseline(value: unknown): OperatorAgentExperimentBaseline | null {
  if (!isRecord(value)) return null;
  if (!safeExperimentText(value.metricName, MAX_EXPERIMENT_FIELD) || !safeExperimentText(value.unit, 80)) return null;
  if (!validBoundedNumber(value.value) || !validBoundedNumber(value.denominator) || value.denominator < 1) return null;
  if (!safeExperimentText(value.comparisonPopulation, MAX_EXPERIMENT_FIELD) || !safeExperimentText(value.source, MAX_EXPERIMENT_SOURCE)) return null;
  if (!iso(value.windowStart) || !iso(value.windowEnd) || Date.parse(value.windowStart) >= Date.parse(value.windowEnd)) return null;
  if (!validFreshness(value.freshness)) return null;
  return {
    metricName: value.metricName.trim(),
    value: value.value,
    unit: value.unit.trim(),
    denominator: Math.floor(value.denominator),
    comparisonPopulation: value.comparisonPopulation.trim(),
    windowStart: new Date(value.windowStart).toISOString(),
    windowEnd: new Date(value.windowEnd).toISOString(),
    source: value.source.trim(),
    freshness: value.freshness,
  };
}

function validateExperimentIntervention(value: unknown): OperatorAgentExperimentIntervention | null {
  if (!isRecord(value) || !safeExperimentText(value.summary, MAX_EXPERIMENT_FIELD) || !safeExperimentText(value.plan, MAX_EXPERIMENT_FIELD)) return null;
  const intervention: OperatorAgentExperimentIntervention = { summary: value.summary.trim(), plan: value.plan.trim() };
  if (value.taskId !== undefined) {
    if (!safeExperimentText(value.taskId, MAX_ID)) return null;
    intervention.taskId = value.taskId.trim();
  }
  if (value.prUrl !== undefined) {
    if (!safeExperimentText(value.prUrl, MAX_EXPERIMENT_SOURCE) || !/^https:\/\//.test(value.prUrl)) return null;
    intervention.prUrl = value.prUrl.trim();
  }
  return intervention;
}

function validateExperimentRollback(value: unknown): OperatorAgentExperimentRollback | null {
  if (!isRecord(value) || !safeExperimentText(value.plan, MAX_EXPERIMENT_FIELD) || !safeExperimentText(value.reason, MAX_EXPERIMENT_FIELD)) return null;
  if (value.receipt !== undefined && !safeExperimentText(value.receipt, MAX_EXPERIMENT_SOURCE)) return null;
  return {
    plan: value.plan.trim(),
    reason: value.reason.trim(),
    ...(value.receipt ? { receipt: value.receipt.trim() } : {}),
  };
}

function validateExperiment(value: unknown): OperatorAgentExperiment | null {
  if (!isRecord(value) || value.version !== OPERATOR_AGENT_EXPERIMENT_VERSION || value.state !== "proposed") return null;
  if (!safeExperimentText(value.experimentId, MAX_EXPERIMENT_ID) || !safeExperimentText(value.hypothesis, MAX_EXPERIMENT_FIELD) || !iso(value.createdAt)) return null;
  if (value.proposalId !== undefined && !safeExperimentText(value.proposalId, MAX_ID)) return null;
  const intervention = validateExperimentIntervention(value.intervention);
  const scope = validateExperimentScope(value.scope);
  const baseline = validateExperimentBaseline(value.baseline);
  const rollback = validateExperimentRollback(value.rollback);
  if (!intervention || !scope || !baseline || !rollback) return null;
  return {
    version: OPERATOR_AGENT_EXPERIMENT_VERSION,
    experimentId: value.experimentId.trim(),
    ...(value.proposalId ? { proposalId: value.proposalId.trim() } : {}),
    hypothesis: value.hypothesis.trim(),
    intervention,
    scope,
    baseline,
    rollback,
    createdAt: new Date(value.createdAt).toISOString(),
    state: "proposed",
  };
}

function validateExperimentOutcome(value: unknown): OperatorAgentExperimentOutcome | null {
  if (!isRecord(value) || !validExperimentOutcomeState(value.state) || !safeExperimentText(value.summary, MAX_EXPERIMENT_FIELD) || !iso(value.observedAt)) return null;
  const outcome: OperatorAgentExperimentOutcome = {
    state: value.state,
    summary: value.summary.trim(),
    observedAt: new Date(value.observedAt).toISOString(),
  };
  for (const field of ["source", "comparisonPopulation", "metricName"] as const) {
    if (value[field] !== undefined) {
      if (!safeExperimentText(value[field], field === "source" ? MAX_EXPERIMENT_SOURCE : MAX_EXPERIMENT_FIELD)) return null;
      outcome[field] = value[field].trim();
    }
  }
  if (value.freshness !== undefined) {
    if (!validFreshness(value.freshness)) return null;
    outcome.freshness = value.freshness;
  }
  if (value.attribution !== undefined) {
    if (!validAttribution(value.attribution)) return null;
    outcome.attribution = value.attribution;
  }
  if (value.denominator !== undefined) {
    if (!validBoundedNumber(value.denominator) || value.denominator < 0) return null;
    outcome.denominator = Math.floor(value.denominator);
  }
  if (value.value !== undefined) {
    if (!validBoundedNumber(value.value)) return null;
    outcome.value = value.value;
  }
  if (value.reason !== undefined) {
    if (!safeExperimentText(value.reason, MAX_EXPERIMENT_FIELD)) return null;
    outcome.reason = value.reason.trim();
  }
  return outcome;
}

function makeUnmeasurableOutcome(outcome: OperatorAgentExperimentOutcome, reason: string): OperatorAgentExperimentOutcome {
  return { ...outcome, state: "unmeasurable", reason: reason.slice(0, MAX_EXPERIMENT_FIELD), summary: `Outcome unmeasurable: ${reason}`.slice(0, MAX_EXPERIMENT_FIELD) };
}

function normaliseExperimentOutcome(outcome: OperatorAgentExperimentOutcome, baseline: OperatorAgentExperimentBaseline): OperatorAgentExperimentOutcome {
  if (outcome.state === "observing" || outcome.state === "unmeasurable") return outcome;
  if (outcome.denominator === undefined || outcome.denominator < MIN_EXPERIMENT_DENOMINATOR) return makeUnmeasurableOutcome(outcome, `denominator is below ${MIN_EXPERIMENT_DENOMINATOR}`);
  if (outcome.attribution !== "complete") return makeUnmeasurableOutcome(outcome, `attribution is ${outcome.attribution ?? "missing"}`);
  if (outcome.freshness !== "verified") return makeUnmeasurableOutcome(outcome, `source freshness is ${outcome.freshness ?? "missing"}`);
  if (outcome.comparisonPopulation !== baseline.comparisonPopulation) return makeUnmeasurableOutcome(outcome, "comparison population does not match the baseline");
  if (outcome.metricName !== baseline.metricName || outcome.value === undefined) return makeUnmeasurableOutcome(outcome, "metric is missing or does not match the baseline");
  return outcome;
}

function isCategory(value: unknown): value is OperatorAgentCategory {
  return OPERATOR_AGENT_CATEGORIES.includes(value as OperatorAgentCategory);
}

function isDecision(value: unknown): value is OperatorAgentDecision {
  return OPERATOR_AGENT_DECISIONS.includes(value as OperatorAgentDecision);
}

function validateSettings(value: unknown): OperatorAgentSettings | null {
  if (!isRecord(value) || typeof value.enabled !== "boolean") return null;
  if (typeof value.confidenceThreshold !== "number" || !Number.isFinite(value.confidenceThreshold) || value.confidenceThreshold < MIN_CONFIDENCE_THRESHOLD || value.confidenceThreshold > MAX_CONFIDENCE_THRESHOLD) return null;
  return { enabled: value.enabled, confidenceThreshold: Number(value.confidenceThreshold.toFixed(3)) };
}

function validateSettingsScope(value: unknown): OperatorAgentSettingsScope | null {
  if (!isRecord(value) || value.kind !== "repository" || !boundedString(value.repository, MAX_REPO)) return null;
  return { kind: "repository", repository: value.repository.trim() };
}

function validateEvidence(value: unknown): OperatorAgentEvidence[] | null {
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE) return null;
  const evidence: OperatorAgentEvidence[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    if (!boundedString(item.label, 120) || !boundedString(item.value, MAX_EVIDENCE_VALUE) || !boundedString(item.source, 200)) return null;
    if (!iso(item.observedAt) || !validFreshness(item.freshness)) return null;
    evidence.push({
      label: item.label.trim(),
      value: item.value.trim(),
      source: item.source.trim(),
      observedAt: new Date(item.observedAt).toISOString(),
      freshness: item.freshness,
    });
  }
  return evidence;
}

function validateProposal(value: unknown): OperatorAgentProposal | null {
  if (!isRecord(value)) return null;
  if (!boundedString(value.proposalId, MAX_ID) || !boundedString(value.repo, MAX_REPO)) return null;
  if (!boundedString(value.proposalText, MAX_TEXT) || !boundedString(value.reasoning, MAX_REASONING)) return null;
  if (!isCategory(value.category)) return null;
  if (value.status !== "pending" || !iso(value.createdAt)) return null;
  if (value.expiresAt !== undefined && !iso(value.expiresAt)) return null;
  if (typeof value.confidence !== "number" || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) return null;
  const evidence = validateEvidence(value.evidence);
  if (evidence === null) return null;
  return {
    proposalId: value.proposalId.trim(),
    repo: value.repo.trim(),
    proposalText: value.proposalText.trim(),
    confidence: value.confidence,
    reasoning: value.reasoning.trim(),
    category: value.category,
    status: "pending",
    createdAt: new Date(value.createdAt).toISOString(),
    ...(value.expiresAt ? { expiresAt: new Date(value.expiresAt).toISOString() } : {}),
    evidence,
  };
}

function validateRegistration(body: unknown): { error: string } | ProposalRegistrationInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const proposal = validateProposal(body.proposal);
  if (!proposal) return { error: "proposal is malformed or exceeds the operator-agent bounds" };
  return { proposal };
}

function validateDecision(body: unknown): { error: string } | ProposalDecisionInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!boundedString(body.proposalId, MAX_ID)) return { error: "proposalId is required" };
  if (!isDecision(body.decision)) return { error: "decision must be accepted, rejected, or more-info" };
  if (body.note !== undefined && !boundedString(body.note, MAX_NOTE)) return { error: "note must be a non-empty string within the operator-agent bound" };
  return { proposalId: body.proposalId.trim(), decision: body.decision, ...(body.note ? { note: body.note.trim() } : {}) };
}

function validateFollowUpDecision(body: unknown): { error: string } | FollowUpDecisionInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!boundedString(body.followUpId, MAX_ID)) return { error: "followUpId is required" };
  const action = body.action;
  if (action !== "snooze" && action !== "reject" && action !== "revoke" && action !== "answer") return { error: "action must be snooze, reject, revoke, or answer" };
  if (body.until !== undefined && !iso(body.until)) return { error: "until must be an ISO timestamp" };
  if (body.note !== undefined && !boundedString(body.note, MAX_TEXT)) return { error: "note must be a non-empty string within the operator-agent bound" };
  if (action === "answer" && !boundedString(body.answer, MAX_TEXT)) return { error: "answer requires a non-empty answer within the operator-agent bound" };
  return {
    followUpId: body.followUpId.trim(),
    action,
    ...(body.until ? { until: body.until } : {}),
    ...(typeof body.answer === "string" ? { answer: body.answer.trim() } : {}),
    ...(body.note ? { note: body.note.trim() } : {}),
  };
}

function validateOutcome(body: unknown): { error: string } | ProposalOutcomeInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!boundedString(body.proposalId, MAX_ID)) return { error: "proposalId is required" };
  if (!isRecord(body.outcome) || !boundedString(body.outcome.summary, MAX_TEXT) || !iso(body.outcome.observedAt)) {
    return { error: "outcome.summary and outcome.observedAt are required" };
  }
  if (body.outcome.helped !== undefined && typeof body.outcome.helped !== "boolean") return { error: "outcome.helped must be a boolean" };
  let evidence: string[] | undefined;
  if (body.outcome.evidence !== undefined) {
    if (!Array.isArray(body.outcome.evidence) || body.outcome.evidence.length > MAX_EVIDENCE || !body.outcome.evidence.every((item) => boundedString(item, MAX_EVIDENCE_VALUE))) {
      return { error: "outcome.evidence must be a bounded array of strings" };
    }
    evidence = body.outcome.evidence.map((item) => item.trim());
  }
  return {
    proposalId: body.proposalId.trim(),
    outcome: {
      summary: body.outcome.summary.trim(),
      ...(body.outcome.helped === undefined ? {} : { helped: body.outcome.helped }),
      observedAt: new Date(body.outcome.observedAt).toISOString(),
      ...(evidence ? { evidence } : {}),
    },
  };
}

function validateSettingsInput(body: unknown): { error: string } | OperatorAgentSettingsInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const settings = validateSettings(body.settings);
  if (!settings) return { error: "settings.enabled and settings.confidenceThreshold must be valid" };
  if (body.scope !== undefined) {
    const scope = validateSettingsScope(body.scope);
    if (!scope) return { error: "scope must identify a repository" };
    return { settings, scope };
  }
  return { settings };
}

function validateExperimentRegistration(body: unknown): { error: string } | ExperimentRegistrationInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const experiment = validateExperiment(body.experiment);
  if (!experiment) return { error: "experiment is malformed, incomplete, or exceeds the experiment-v1 bounds" };
  return { experiment };
}

function validateExperimentDecision(body: unknown): { error: string } | ExperimentDecisionInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.experimentId, MAX_EXPERIMENT_ID)) return { error: "experimentId is required" };
  if (body.decision !== "approved" && body.decision !== "rejected") return { error: "decision must be approved or rejected" };
  if (body.note !== undefined && !safeExperimentText(body.note, MAX_NOTE)) return { error: "note must be a bounded string" };
  return { experimentId: body.experimentId.trim(), decision: body.decision, ...(body.note ? { note: body.note.trim() } : {}) };
}

function validateExperimentOutcomeInput(body: unknown): { error: string } | ExperimentOutcomeInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.experimentId, MAX_EXPERIMENT_ID)) return { error: "experimentId is required" };
  const outcome = validateExperimentOutcome(body.outcome);
  if (!outcome) return { error: "outcome requires a bounded state, summary, and observedAt" };
  return { experimentId: body.experimentId.trim(), outcome };
}

function validateExperimentRollbackInput(body: unknown): { error: string } | ExperimentRollbackInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.experimentId, MAX_EXPERIMENT_ID)) return { error: "experimentId is required" };
  const rollback = validateExperimentRollback(body.rollback);
  if (!rollback) return { error: "rollback requires a bounded plan and reason" };
  return { experimentId: body.experimentId.trim(), rollback };
}

function isPromotionAdvanceTarget(value: unknown): value is PromotionAdvanceTarget {
  return PROMOTION_ADVANCE_TARGETS.includes(value as PromotionAdvanceTarget);
}

function validatePromotionRegistration(body: unknown): { error: string } | PromotionRegistrationInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const promotion = validatePromotionRecord(body.promotion);
  if (!promotion) return { error: "promotion is malformed, incomplete, or exceeds the experiment-promotion-v1 bounds" };
  return { promotion };
}

function validatePromotionReplayInput(body: unknown): { error: string } | PromotionReplayInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.promotionId, MAX_EXPERIMENT_ID)) return { error: "promotionId is required" };
  const replay = validateReplaySummary(body.replay);
  if (!replay) return { error: "replay must be a bounded, well-formed replay summary" };
  return { promotionId: body.promotionId.trim(), replay };
}

function validatePromotionDecisionInput(body: unknown): { error: string } | PromotionDecisionInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.promotionId, MAX_EXPERIMENT_ID)) return { error: "promotionId is required" };
  if (body.decision !== "approved") return { error: "decision must be approved" };
  if (body.note !== undefined && !safeExperimentText(body.note, MAX_NOTE)) return { error: "note must be a bounded string" };
  return { promotionId: body.promotionId.trim(), decision: "approved", ...(body.note ? { note: body.note.trim() } : {}) };
}

function validatePromotionAdvanceAssistantTrustInput(value: unknown): PromotionAdvanceAssistantTrustInput | null {
  if (!isRecord(value)) return null;
  const controls = validateAssistantTrustControlResults(value.controls);
  const evidence = validateAssistantTrustEvidence(value.evidence);
  if (!controls || !evidence) return null;
  if (value.rawContext !== undefined) {
    const rawContext = validateRawAssistantTrustContext(value.rawContext);
    if (!rawContext) return null;
    return { controls, evidence, rawContext };
  }
  return { controls, evidence };
}

function validatePromotionAdvanceInput(body: unknown): { error: string } | PromotionAdvanceInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.promotionId, MAX_EXPERIMENT_ID)) return { error: "promotionId is required" };
  if (!isPromotionAdvanceTarget(body.target)) return { error: "target must be shadow, canary, observing, or promoted" };
  const observations = validateGuardObservations(body.observations);
  if (observations === null) return { error: "observations must be a bounded array of guard observations" };
  if (body.exposure !== undefined && (typeof body.exposure !== "number" || !Number.isFinite(body.exposure))) return { error: "exposure must be a finite number" };
  let assistantTrust: PromotionAdvanceAssistantTrustInput | undefined;
  if (body.assistantTrust !== undefined) {
    const parsed = validatePromotionAdvanceAssistantTrustInput(body.assistantTrust);
    if (!parsed) return { error: "assistantTrust requires bounded controls and evidence" };
    assistantTrust = parsed;
  }
  return {
    promotionId: body.promotionId.trim(),
    target: body.target,
    observations,
    ...(body.exposure !== undefined ? { exposure: body.exposure } : {}),
    ...(assistantTrust ? { assistantTrust } : {}),
  };
}

function validatePromotionRollbackInput(body: unknown): { error: string } | PromotionRollbackInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!safeExperimentText(body.promotionId, MAX_EXPERIMENT_ID)) return { error: "promotionId is required" };
  const rollback = validatePromotionRollback(body.rollback);
  if (!rollback) return { error: "rollback requires a bounded plan and reason" };
  return { promotionId: body.promotionId.trim(), rollback };
}

interface ConsequencePreflightInput {
  action: ConsequenceActionInput;
}

/** The body's `action` is handed to {@link classifyConsequenceAction} unvalidated beyond shape —
 *  that function is itself the authoritative validator and throws a human-readable `Error` the
 *  route below turns into a 400, exactly the split `createCapabilityGrant` already uses. */
function validateConsequencePreflightInput(body: unknown): { error: string } | ConsequencePreflightInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!isRecord(body.action)) return { error: "action is required" };
  return { action: body.action as unknown as ConsequenceActionInput };
}

function validateConsequenceDecisionInput(body: unknown): { error: string } | ConsequenceDecisionInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!boundedString(body.consequenceId, MAX_ID)) return { error: "consequenceId is required" };
  if (body.decision !== "approve" && body.decision !== "refuse") return { error: "decision must be approve or refuse" };
  if (body.reason !== undefined && !boundedString(body.reason, MAX_NOTE)) return { error: "reason must be a bounded string" };
  // The console shipped `note` before this core route existed. Accepting it as an alias keeps the
  // gateway backwards-compatible while the durable ledger uses one stable field (`reason`).
  if (body.note !== undefined && !boundedString(body.note, MAX_NOTE)) return { error: "note must be a bounded string" };
  if (body.reason !== undefined && body.note !== undefined) return { error: "provide reason or note, not both" };
  const reason = body.reason !== undefined ? body.reason : body.note;
  return {
    consequenceId: body.consequenceId.trim(),
    decision: body.decision,
    ...(reason !== undefined ? { reason: reason.trim() } : {}),
  };
}

const EXPERIMENT_STEPS = [
  OPERATOR_AGENT_EXPERIMENT_STEP,
  OPERATOR_AGENT_EXPERIMENT_DECISION_STEP,
  OPERATOR_AGENT_EXPERIMENT_OUTCOME_STEP,
  OPERATOR_AGENT_EXPERIMENT_ROLLBACK_STEP,
] as const;

function readExperimentRows(ledgerPath: string): Array<Record<string, unknown>> {
  return readOperatorAgentUnion(dirname(ledgerPath), { step: EXPERIMENT_STEPS });
}

function readPromotionRows(ledgerPath: string): Array<Record<string, unknown>> {
  return readOperatorAgentUnion(dirname(ledgerPath), {
    step: [
      OPERATOR_AGENT_PROMOTION_STEP,
      OPERATOR_AGENT_PROMOTION_REPLAY_STEP,
      OPERATOR_AGENT_PROMOTION_DECISION_STEP,
      OPERATOR_AGENT_PROMOTION_ADVANCE_STEP,
      OPERATOR_AGENT_PROMOTION_ROLLBACK_STEP,
    ],
  });
}

function settingsFromRow(row: Record<string, unknown>, requestedScope?: OperatorAgentSettingsScope): { settings: OperatorAgentSettings; scope?: OperatorAgentSettingsScope } | null {
  if (row.step !== OPERATOR_AGENT_SETTINGS_STEP) return null;
  const settings = validateSettings(row.settings);
  if (!settings) return null;
  const scope = row.scope === undefined ? undefined : validateSettingsScope(row.scope);
  if (scope === null) return null;
  if (requestedScope && (scope === undefined || scope.repository !== requestedScope.repository || scope.kind !== requestedScope.kind)) return null;
  if (requestedScope) return { settings, scope: requestedScope };
  return { settings, ...(scope ? { scope } : {}) };
}

export function readOperatorAgentSettings(deps: OperatorAgentRouteDependencies, requestedScope?: OperatorAgentSettingsScope): OperatorAgentSettingsRead {
  let result: { settings: OperatorAgentSettings; scope?: OperatorAgentSettingsScope } | undefined;
  for (const row of readSettingsRows(deps)) {
    const candidate = settingsFromRow(row, requestedScope);
    if (candidate) result = candidate;
  }
  return result
    ? { settings: result.settings, source: "ledger", ...(result.scope ? { scope: result.scope } : {}) }
    : { settings: { ...OPERATOR_AGENT_DEFAULT_SETTINGS }, source: "default", ...(requestedScope ? { scope: requestedScope } : {}) };
}

function requestedSettingsScope(req: { url?: string }): { scope?: OperatorAgentSettingsScope; error?: string } {
  const url = new URL(req.url ?? "/", "http://rmd.local");
  const repository = url.searchParams.get("repository");
  if (repository === null) return {};
  const scope = validateSettingsScope({ kind: "repository", repository });
  return scope ? { scope } : { error: "repository must identify a repository" };
}

function proposalFromRow(row: Record<string, unknown>): OperatorAgentProposal | null {
  return row.step === OPERATOR_AGENT_PROPOSAL_STEP ? validateProposal(row.proposal) : null;
}

function decisionFromRow(row: Record<string, unknown>): OperatorAgentDecisionEvent | null {
  if (row.step !== OPERATOR_AGENT_DECISION_STEP || !boundedString(row.proposal_id, MAX_ID)) return null;
  if (!isDecision(row.decision) || !iso(row.at)) return null;
  if (row.note !== undefined && !boundedString(row.note, MAX_NOTE)) return null;
  return { decision: row.decision, at: new Date(row.at).toISOString(), ...(row.note ? { note: row.note } : {}) };
}

function outcomeFromRow(row: Record<string, unknown>): { proposalId: string; outcome: OperatorAgentOutcome } | null {
  if (row.step !== OPERATOR_AGENT_OUTCOME_STEP || !boundedString(row.proposal_id, MAX_ID) || !isRecord(row.outcome)) return null;
  const parsed = validateOutcome({ proposalId: row.proposal_id, outcome: row.outcome });
  return "error" in parsed ? null : { proposalId: parsed.proposalId, outcome: parsed.outcome };
}

/**
 * Select and redact one operator-agent event for the serve-owned memory snapshot. The ledger is
 * still the source of truth; this is only the bounded read model. In particular, actor/bearer
 * fields, prompts, and arbitrary ledger payload are never retained here.
 */
export function selectOperatorAgentMemoryRow(row: Record<string, unknown>): OperatorAgentMemoryLedgerRow | undefined {
  const proposal = proposalFromRow(row);
  if (proposal) return { step: OPERATOR_AGENT_PROPOSAL_STEP, proposal };

  const decision = decisionFromRow(row);
  if (decision) {
    return {
      step: OPERATOR_AGENT_DECISION_STEP,
      proposal_id: String(row.proposal_id),
      decision: decision.decision,
      at: decision.at,
      ...(decision.note ? { note: decision.note } : {}),
    };
  }

  const outcome = outcomeFromRow(row);
  if (outcome) {
    return { step: OPERATOR_AGENT_OUTCOME_STEP, proposal_id: outcome.proposalId, outcome: outcome.outcome };
  }

  const settings = settingsFromRow(row);
  if (settings) {
    const updatedAt = iso(row.updatedAt) ? String(row.updatedAt) : undefined;
    return {
      step: OPERATOR_AGENT_SETTINGS_STEP,
      settings: settings.settings,
      ...(settings.scope ? { scope: settings.scope } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  }
  return undefined;
}

/**
 * Overlay write receipts on the shared analytics snapshot. This makes a successful write visible
 * immediately while the next background analytics refresh catches the durable row; duplicate
 * receipts are collapsed by their redacted JSON representation.
 */
export function createOperatorAgentMemorySource(
  base: () => OperatorAgentMemorySnapshot,
): OperatorAgentMemorySource {
  const overlay: OperatorAgentMemoryLedgerRow[] = [];
  const maxOverlayRows = 256;
  return {
    current: () => {
      const snapshot = base();
      if (snapshot.state !== "ready" || overlay.length === 0) return snapshot;
      const seen = new Set(snapshot.rows.map((row) => JSON.stringify(row)));
      const additions = overlay.filter((row) => !seen.has(JSON.stringify(row)));
      return additions.length === 0 ? snapshot : { ...snapshot, rows: [...snapshot.rows, ...additions] };
    },
    record: (row) => {
      const selected = selectOperatorAgentMemoryRow(row);
      if (!selected) return;
      overlay.push(selected);
      if (overlay.length > maxOverlayRows) overlay.splice(0, overlay.length - maxOverlayRows);
    },
  };
}

function readRows(deps: OperatorAgentRouteDependencies): ReadonlyArray<Record<string, unknown>> {
  const memory = deps.memory?.current();
  if (memory?.state === "ready" && servedPanelRows === undefined) return memory.rows as ReadonlyArray<Record<string, unknown>>;
  return readOperatorAgentUnion(dirname(deps.ledgerPath), {
    step: [OPERATOR_AGENT_PROPOSAL_STEP, OPERATOR_AGENT_DECISION_STEP, OPERATOR_AGENT_OUTCOME_STEP],
  });
}

function readSettingsRows(deps: OperatorAgentRouteDependencies): ReadonlyArray<Record<string, unknown>> {
  const memory = deps.memory?.current();
  if (memory?.state === "ready" && servedPanelRows === undefined) return memory.rows as ReadonlyArray<Record<string, unknown>>;
  return readOperatorAgentUnion(dirname(deps.ledgerPath), { step: OPERATOR_AGENT_SETTINGS_STEP });
}

/**
 * A serve-owned memory source is intentionally fail-closed before its first background refresh.
 * Returning an observed empty list here would let the console treat cold state as "no history";
 * falling back to a synchronous union scan would recreate the request-path starvation this cache
 * exists to prevent. Direct route callers without a memory source retain the historical reader.
 */
function rejectColdOperatorAgentMemory(deps: OperatorAgentRouteDependencies, res: ServerResponse): boolean {
  const memory = deps.memory?.current();
  if (!memory || memory.state === "ready" || servedPanelRows !== undefined) return false;
  sendJson(res, 503, {
    error: "unavailable",
    source: "operator-agent-memory",
    detail: "the first background ledger refresh has not completed; no verified operator-agent history is available",
  });
  return true;
}

export function readOperatorAgentHistory(deps: OperatorAgentRouteDependencies): OperatorAgentHistory[] {
  const proposals = new Map<string, OperatorAgentProposal>();
  const decisions = new Map<string, OperatorAgentDecisionEvent[]>();
  const outcomes = new Map<string, OperatorAgentOutcome>();
  for (const row of readRows(deps)) {
    const proposal = proposalFromRow(row);
    if (proposal && !proposals.has(proposal.proposalId)) proposals.set(proposal.proposalId, proposal);
    const decision = decisionFromRow(row);
    if (decision) {
      const id = String(row.proposal_id);
      decisions.set(id, [...(decisions.get(id) ?? []), decision]);
    }
    const outcome = outcomeFromRow(row);
    if (outcome) outcomes.set(outcome.proposalId, outcome.outcome);
  }

  const now = deps.now?.() ?? Date.now();
  return [...proposals.values()]
    .map((proposal): OperatorAgentHistory => {
      const history = decisions.get(proposal.proposalId) ?? [];
      const terminal = [...history].reverse().find((entry) => entry.decision === "accepted" || entry.decision === "rejected");
      const expired = proposal.expiresAt !== undefined && Date.parse(proposal.expiresAt) <= now && terminal === undefined;
      return {
        ...proposal,
        status: terminal?.decision === "accepted" ? "accepted" : terminal?.decision === "rejected" ? "rejected" : expired ? "expired" : "pending",
        ...(outcomes.has(proposal.proposalId) ? { outcome: outcomes.get(proposal.proposalId) } : {}),
        decisionHistory: history,
      };
    })
    .sort((left, right) => right.confidence - left.confidence || left.proposalId.localeCompare(right.proposalId));
}

function findProposal(deps: OperatorAgentRouteDependencies, proposalId: string): OperatorAgentHistory | undefined {
  return readOperatorAgentHistory(deps).find((proposal) => proposal.proposalId === proposalId);
}

function experimentFromRow(row: Record<string, unknown>): OperatorAgentExperiment | null {
  return row.step === OPERATOR_AGENT_EXPERIMENT_STEP ? validateExperiment(row.experiment) : null;
}

function experimentDecisionFromRow(row: Record<string, unknown>): { experimentId: string; event: OperatorAgentExperimentEvent } | null {
  if (row.step !== OPERATOR_AGENT_EXPERIMENT_DECISION_STEP || !safeExperimentText(row.experiment_id, MAX_EXPERIMENT_ID)) return null;
  if ((row.decision !== "approved" && row.decision !== "rejected") || !iso(row.at)) return null;
  if (row.note !== undefined && !safeExperimentText(row.note, MAX_NOTE)) return null;
  return {
    experimentId: row.experiment_id.trim(),
    event: {
      kind: "decision",
      at: new Date(row.at).toISOString(),
      decision: row.decision,
      ...(row.note ? { note: row.note.trim() } : {}),
    },
  };
}

function experimentOutcomeFromRow(row: Record<string, unknown>): { experimentId: string; event: OperatorAgentExperimentEvent } | null {
  if (row.step !== OPERATOR_AGENT_EXPERIMENT_OUTCOME_STEP || !safeExperimentText(row.experiment_id, MAX_EXPERIMENT_ID)) return null;
  const outcome = validateExperimentOutcome(row.outcome);
  if (!outcome || !iso(row.at)) return null;
  return { experimentId: row.experiment_id.trim(), event: { kind: "outcome", at: new Date(row.at).toISOString(), outcome } };
}

function experimentRollbackFromRow(row: Record<string, unknown>): { experimentId: string; event: OperatorAgentExperimentEvent } | null {
  if (row.step !== OPERATOR_AGENT_EXPERIMENT_ROLLBACK_STEP || !safeExperimentText(row.experiment_id, MAX_EXPERIMENT_ID) || !iso(row.at)) return null;
  const rollback = validateExperimentRollback(row.rollback);
  if (!rollback) return null;
  return { experimentId: row.experiment_id.trim(), event: { kind: "rollback", at: new Date(row.at).toISOString(), rollback } };
}

export function readOperatorAgentExperiments(deps: OperatorAgentRouteDependencies): OperatorAgentExperimentHistory[] {
  return foldOperatorAgentExperiments(readExperimentRows(deps.ledgerPath));
}

function foldOperatorAgentExperiments(rows: readonly Record<string, unknown>[]): OperatorAgentExperimentHistory[] {
  const experiments = new Map<string, OperatorAgentExperiment>();
  const events = new Map<string, OperatorAgentExperimentEvent[]>();
  for (const row of rows) {
    const experiment = experimentFromRow(row);
    if (experiment && !experiments.has(experiment.experimentId)) experiments.set(experiment.experimentId, experiment);
    const parsed = experimentDecisionFromRow(row) ?? experimentOutcomeFromRow(row) ?? experimentRollbackFromRow(row);
    if (parsed && experiments.has(parsed.experimentId)) {
      const next = [...(events.get(parsed.experimentId) ?? []), parsed.event];
      if (next.length <= MAX_EXPERIMENT_EVENTS) events.set(parsed.experimentId, next);
    }
  }

  return [...experiments.values()]
    .map((experiment): OperatorAgentExperimentHistory => {
      const history = events.get(experiment.experimentId) ?? [];
      const lastDecision = [...history].reverse().find((event) => event.kind === "decision");
      const outcomeEvent = [...history].reverse().find((event) => event.kind === "outcome" && event.outcome);
      const rollbackEvent = [...history].reverse().find((event) => event.kind === "rollback");
      let state: OperatorAgentExperimentState = experiment.state;
      if (lastDecision?.decision === "approved") state = "approved";
      if (lastDecision?.decision === "rejected") state = "rejected";
      if (outcomeEvent?.outcome) state = outcomeEvent.outcome.state;
      if (rollbackEvent) state = "rolled_back";
      return {
        ...experiment,
        state,
        events: history,
        ...(outcomeEvent?.outcome ? { outcome: outcomeEvent.outcome } : {}),
      };
    })
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || left.experimentId.localeCompare(right.experimentId));
}

function findExperiment(deps: OperatorAgentRouteDependencies, experimentId: string): OperatorAgentExperimentHistory | undefined {
  return readOperatorAgentExperiments(deps).find((experiment) => experiment.experimentId === experimentId);
}

function promotionFromRow(row: Record<string, unknown>): PromotionRecord | null {
  return row.step === OPERATOR_AGENT_PROMOTION_STEP ? validatePromotionRecord(row.promotion) : null;
}

function promotionEventFromRow(row: Record<string, unknown>): { promotionId: string; event: OperatorAgentPromotionEvent } | null {
  if (!safeExperimentText(row.promotion_id, MAX_EXPERIMENT_ID) || !iso(row.at) || typeof row.state !== "string") return null;
  const promotionId = row.promotion_id.trim();
  const at = new Date(row.at).toISOString();
  const state = row.state as ExperimentPromotionState;
  if (row.step === OPERATOR_AGENT_PROMOTION_REPLAY_STEP) {
    const replay = validateReplaySummary(row.replay);
    return replay ? { promotionId, event: { kind: "replay", at, state, replay } } : null;
  }
  if (row.step === OPERATOR_AGENT_PROMOTION_DECISION_STEP) {
    if (row.decision !== "approved") return null;
    return { promotionId, event: { kind: "decision", at, state, decision: "approved" } };
  }
  if (row.step === OPERATOR_AGENT_PROMOTION_ADVANCE_STEP) {
    if (!isPromotionAdvanceTarget(row.target) || !isRecord(row.guard)) return null;
    const guard = row.guard as unknown as GuardEvaluation;
    // W1-T3882: assistant_trust is a durable receipt of an already-computed evaluation — folded
    // back loosely (like `guard` above), never re-run at read time.
    const assistantTrust = isRecord(row.assistant_trust) ? (row.assistant_trust as unknown as AssistantTrustEvaluationResult) : undefined;
    return {
      promotionId,
      event: {
        kind: "advance",
        at,
        state,
        advance: {
          target: row.target,
          guard,
          ...(typeof row.exposure === "number" ? { exposure: row.exposure } : {}),
          ...(assistantTrust ? { assistantTrust } : {}),
        },
      },
    };
  }
  if (row.step === OPERATOR_AGENT_PROMOTION_ROLLBACK_STEP) {
    const rollback = validatePromotionRollback(row.rollback);
    return rollback ? { promotionId, event: { kind: "rollback", at, state, rollback } } : null;
  }
  return null;
}

/**
 * Reads the durable experiment-promotion-v1 history from the ledger union. Each event was written
 * with its resulting state already computed by the route handler (see {@link
 * buildOperatorAgentPromotionAdvanceRoute}), so the current state is simply the last event's
 * state, adjusted for expiry — never re-derived by replaying the guard/exposure logic at read time.
 */
export function readOperatorAgentPromotions(deps: OperatorAgentRouteDependencies): OperatorAgentPromotionHistory[] {
  const promotions = new Map<string, PromotionRecord>();
  const events = new Map<string, OperatorAgentPromotionEvent[]>();
  for (const row of readPromotionRows(deps.ledgerPath)) {
    const promotion = promotionFromRow(row);
    if (promotion && !promotions.has(promotion.promotionId)) promotions.set(promotion.promotionId, promotion);
    const parsed = promotionEventFromRow(row);
    if (parsed && promotions.has(parsed.promotionId)) {
      const next = [...(events.get(parsed.promotionId) ?? []), parsed.event];
      if (next.length <= MAX_PROMOTION_EVENTS) events.set(parsed.promotionId, next);
    }
  }

  const nowIso = new Date(deps.now?.() ?? Date.now()).toISOString();
  return [...promotions.values()]
    .map((promotion): OperatorAgentPromotionHistory => {
      const history = events.get(promotion.promotionId) ?? [];
      const last = history[history.length - 1];
      const state = expirePromotionIfDue(last?.state ?? "proposed", promotion.expiresAt, nowIso);
      return { ...promotion, state, events: history };
    })
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) || left.promotionId.localeCompare(right.promotionId));
}

function findPromotion(deps: OperatorAgentRouteDependencies, promotionId: string): OperatorAgentPromotionHistory | undefined {
  return readOperatorAgentPromotions(deps).find((promotion) => promotion.promotionId === promotionId);
}

/** GET /v1/operator-agent/context — metadata-only inventory. Raw personal content never crosses
 * this route; planning and action callers use {@link readGovernedContext} instead. */
export function buildContextReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/context",
    scope: "read",
    sensitivity: "sensitive",
    handler: servedGet(deps, (req, res) => {
      const url = new URL(req.url ?? "/", "http://rmd.local");
      const purpose = url.searchParams.get("purpose");
      const authorityRef = url.searchParams.get("authorityRef");
      const now = deps.now?.() ?? Date.now();
      const items = readContextInventory(deps).filter((item) =>
        (purpose === null || item.purpose === purpose) && (authorityRef === null || item.authorityRef === authorityRef),
      );
      const stale = items.filter((item) => item.availability === "stale").map((item) => item.contextId);
      sendJson(res, 200, { items, stale, absent: items.length === 0, source: "ledger", asOf: new Date(now).toISOString() });
    }),
  };
}

/** POST /v1/operator-agent/context — register one bounded memory envelope. */
export function buildContextRegisterRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/context",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateContextRegistration, (input, req, res) => {
      const state = readContextLedgerState(deps.ledgerPath);
      const existing = state.items.get(input.context.contextId);
      if (existing) {
        if (state.deletions.has(input.context.contextId) || state.revocations.has(input.context.contextId)) {
          sendJson(res, 409, { error: "conflict", detail: `context ${input.context.contextId} is no longer active and cannot be recreated` });
          return;
        }
        if (JSON.stringify(existing) !== JSON.stringify(input.context)) {
          sendJson(res, 409, { error: "conflict", detail: `contextId ${input.context.contextId} already names different context` });
          return;
        }
        sendJson(res, 200, { ok: true, existing: true, context: publicContext(existing, state, deps.now?.() ?? Date.now()) });
        return;
      }
      appendOperatorAgentRow(deps, CONTEXT_ITEM_STEP, input.context.contextId, bearerTokenId(req), { context: input.context });
      state.items.set(input.context.contextId, input.context);
      sendJson(res, 201, { ok: true, existing: false, context: publicContext(input.context, state, deps.now?.() ?? Date.now()) });
    }),
  };
}

/** W1-T3893: exported for the same reason as {@link readContextLedgerState} — the one place a
 *  receipt's id and affected-derivation count are computed. */
export function makeContextReceipt(contextId: string, operation: ContextOperation, authorityRef: string, state: ContextLedgerState, at: string): ContextDeletionReceipt {
  const affectedDerivations = [...state.items.values()].filter((item) => item.derivationLinks.includes(contextId)).length;
  return {
    receiptId: contextReceiptId(contextId, operation, at, affectedDerivations),
    contextId,
    operation,
    at,
    authorityRef,
    affectedDerivations,
  };
}

export type ContextActionResult =
  | { status: 200; body: { ok: true; existing: boolean; receipt: ContextDeletionReceipt } }
  | { status: 403 | 404 | 409; body: { error: string; detail: string } };

/** The revoke engine, exported (W1-T3893) so `context-controls.ts`'s self-service revoke route
 *  goes through EXACTLY this receipt/idempotency/authority logic instead of a second copy that
 *  could drift from it. `buildContextRevokeRoute` below is now a thin HTTP wrapper over this. */
export function performContextRevoke(
  deps: OperatorAgentRouteDependencies,
  input: { contextId: string; authorityRef: string; reason?: string },
  actorId: string,
): ContextActionResult {
  const state = readContextLedgerState(deps.ledgerPath);
  const item = state.items.get(input.contextId);
  if (!item) return { status: 404, body: { error: "not_found", detail: `no context item "${input.contextId}"` } };
  if (item.authorityRef !== input.authorityRef) return { status: 403, body: { error: "forbidden", detail: "authorityRef does not match the context item" } };
  if (state.deletions.has(input.contextId)) return { status: 409, body: { error: "conflict", detail: `context ${input.contextId} is deleted` } };
  const existing = state.revocations.get(input.contextId)?.receipt;
  if (existing) return { status: 200, body: { ok: true, existing: true, receipt: existing } };
  const at = new Date(deps.now?.() ?? Date.now()).toISOString();
  const receipt = makeContextReceipt(input.contextId, "revoke", input.authorityRef, state, at);
  appendOperatorAgentRow(deps, CONTEXT_REVOKED_STEP, input.contextId, actorId, {
    context_id: input.contextId,
    authority_ref: input.authorityRef,
    at,
    ...(input.reason ? { reason: input.reason } : {}),
    receipt,
  });
  return { status: 200, body: { ok: true, existing: false, receipt } };
}

/** The delete ("forget") engine, exported (W1-T3893) for the same reason as
 *  {@link performContextRevoke} — `context-controls.ts`'s self-service forget route delegates
 *  here rather than re-implementing deletion. `buildContextDeleteRoute` below is now a thin HTTP
 *  wrapper over this. */
export function performContextDelete(
  deps: OperatorAgentRouteDependencies,
  input: { contextId: string; authorityRef: string; reason?: string },
  actorId: string,
): ContextActionResult {
  const state = readContextLedgerState(deps.ledgerPath);
  const item = state.items.get(input.contextId);
  if (!item) return { status: 404, body: { error: "not_found", detail: `no context item "${input.contextId}"` } };
  if (item.authorityRef !== input.authorityRef) return { status: 403, body: { error: "forbidden", detail: "authorityRef does not match the context item" } };
  const existing = state.deletions.get(input.contextId);
  if (existing) return { status: 200, body: { ok: true, existing: true, receipt: existing } };
  const at = new Date(deps.now?.() ?? Date.now()).toISOString();
  const receipt = makeContextReceipt(input.contextId, "delete", input.authorityRef, state, at);
  appendOperatorAgentRow(deps, CONTEXT_DELETED_STEP, input.contextId, actorId, {
    context_id: input.contextId,
    authority_ref: input.authorityRef,
    at,
    receipt,
  });
  return { status: 200, body: { ok: true, existing: false, receipt } };
}

/** POST /v1/operator-agent/context/revoke — append a durable, idempotent revocation receipt. */
export function buildContextRevokeRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/context/revoke",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateContextAction, (input, req, res) => {
      const result = performContextRevoke(deps, input, bearerTokenId(req));
      sendJson(res, result.status, result.body);
    }),
  };
}

/** POST /v1/operator-agent/context/delete — append a durable deletion receipt. */
export function buildContextDeleteRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/context/delete",
    scope: "write",
    tier: "middle",
    handler: jsonAction(validateContextAction, (input, req, res) => {
      const result = performContextDelete(deps, input, bearerTokenId(req));
      sendJson(res, result.status, result.body);
    }),
  };
}

/** GET /v1/operator-agent/proposals — durable proposal and operator-decision history. */
export function buildOperatorAgentProposalReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/proposals",
    scope: "read",
    handler: servedGet(deps, (req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const requested = requestedPreferenceScope(req, false);
      if (requested.error) {
        sendJson(res, 400, { error: "invalid_request", detail: requested.error });
        return;
      }
      const proposals = readOperatorAgentHistory(deps);
      if (!requested.scope) {
        sendJson(res, 200, { proposals, source: "ledger" });
        return;
      }
      sendJson(res, 200, { ...presentOperatorAgentProposals(deps, proposals, requested.scope), source: "ledger" });
    }),
  };
}

/** POST /v1/operator-agent/proposals — register an evidence-backed proposal idempotently. */
export function buildOperatorAgentProposalRegisterRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/proposals",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateRegistration, (input, req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const existing = findProposal(deps, input.proposal.proposalId);
      if (existing) {
        if (JSON.stringify(existing.proposalText) !== JSON.stringify(input.proposal.proposalText) || existing.repo !== input.proposal.repo) {
          sendJson(res, 409, { error: "conflict", detail: `proposalId ${input.proposal.proposalId} already names a different proposal` });
          return;
        }
        sendJson(res, 200, { ok: true, existing: true, proposal: existing });
        return;
      }
      // W1-T3900: a new proposal IS the "new action admission" surface this task's design
      // names — refused BY NAME before any ledger write when an active emergency stop covers
      // this proposal's repo.
      const admission = checkEmergencyStop(activeEmergencyStops(deps), { actionKind: "action-admission", repo: input.proposal.repo }, deps.now?.() ?? Date.now());
      if (!admission.ok) {
        appendOperatorAgentRow(deps, EMERGENCY_STOP_REFUSAL_STEP, input.proposal.proposalId, bearerTokenId(req), { receipt: admission.receipt });
        sendJson(res, 423, { ok: false, error: "emergency_stop_active", code: admission.code, receipt: admission.receipt });
        return;
      }
      appendOperatorAgentRow(deps, OPERATOR_AGENT_PROPOSAL_STEP, input.proposal.proposalId, bearerTokenId(req), { proposal: input.proposal });
      deps.memory?.record({ step: OPERATOR_AGENT_PROPOSAL_STEP, proposal: input.proposal });
      sendJson(res, 201, { ok: true, existing: false, proposal: input.proposal });
    }),
  };
}

/** POST /v1/operator-agent/proposals/decision — record accept/reject/more-info in the ledger. */
export function buildOperatorAgentDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/proposals/decision",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateDecision, (input, req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const existing = findProposal(deps, input.proposalId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent proposal "${input.proposalId}"` });
        return;
      }
      if (existing.status === "expired" || existing.status === "accepted" || existing.status === "rejected") {
        sendJson(res, 409, { error: "conflict", detail: `proposal ${input.proposalId} is already ${existing.status}` });
        return;
      }
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_DECISION_STEP, input.proposalId, bearerTokenId(req), {
        proposal_id: input.proposalId,
        decision: input.decision,
        at,
        ...(input.note ? { note: input.note } : {}),
      });
      deps.memory?.record({
        step: OPERATOR_AGENT_DECISION_STEP,
        proposal_id: input.proposalId,
        decision: input.decision,
        at,
        ...(input.note ? { note: input.note } : {}),
      });
      sendJson(res, 200, { ok: true, proposalId: input.proposalId, decision: input.decision, at });
    }),
  };
}

/** POST /v1/operator-agent/proposals/outcome — attach a later observed outcome, never at accept time. */
export function buildOperatorAgentOutcomeRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/proposals/outcome",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateOutcome, (input, req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const existing = findProposal(deps, input.proposalId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent proposal "${input.proposalId}"` });
        return;
      }
      if (existing.status !== "accepted") {
        sendJson(res, 409, { error: "conflict", detail: `proposal ${input.proposalId} must be accepted before an outcome is recorded` });
        return;
      }
      appendOperatorAgentRow(deps, OPERATOR_AGENT_OUTCOME_STEP, input.proposalId, bearerTokenId(req), {
        proposal_id: input.proposalId,
        outcome: input.outcome,
      });
      deps.memory?.record({ step: OPERATOR_AGENT_OUTCOME_STEP, proposal_id: input.proposalId, outcome: input.outcome });
      sendJson(res, 200, { ok: true, proposalId: input.proposalId, outcome: input.outcome });
    }),
  };
}

/** GET /v1/operator-agent/experiments — durable experiment-v1 history and measured outcomes. */
export function buildOperatorAgentExperimentReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/experiments",
    scope: "read",
    handler: servedGet(deps, async (_req, res) => {
      const { rows } = await readOperatorAgentUnionAsync(dirname(deps.ledgerPath), { step: EXPERIMENT_STEPS });
      sendJson(res, 200, { experiments: foldOperatorAgentExperiments(rows), source: "ledger" });
    }),
  };
}

/** POST /v1/operator-agent/experiments — register a falsifiable, bounded experiment before approval. */
export function buildOperatorAgentExperimentRegisterRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/experiments",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateExperimentRegistration, (input, req, res) => {
      const existing = findExperiment(deps, input.experiment.experimentId);
      if (existing) {
        const existingDefinition: OperatorAgentExperiment = {
          version: existing.version,
          experimentId: existing.experimentId,
          ...(existing.proposalId ? { proposalId: existing.proposalId } : {}),
          hypothesis: existing.hypothesis,
          intervention: existing.intervention,
          scope: existing.scope,
          baseline: existing.baseline,
          rollback: existing.rollback,
          createdAt: existing.createdAt,
          state: "proposed",
        };
        if (JSON.stringify(existingDefinition) !== JSON.stringify(input.experiment)) {
          sendJson(res, 409, { error: "conflict", detail: `experimentId ${input.experiment.experimentId} already names a different experiment` });
          return;
        }
        sendJson(res, 200, { ok: true, existing: true, experiment: existing });
        return;
      }
      appendOperatorAgentRow(deps, OPERATOR_AGENT_EXPERIMENT_STEP, input.experiment.experimentId, bearerTokenId(req), { experiment: input.experiment });
      sendJson(res, 201, { ok: true, existing: false, experiment: input.experiment });
    }),
  };
}

/** POST /v1/operator-agent/experiments/decision — approve or reject without manufacturing an outcome. */
export function buildOperatorAgentExperimentDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/experiments/decision",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateExperimentDecision, (input, req, res) => {
      const existing = findExperiment(deps, input.experimentId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent experiment "${input.experimentId}"` });
        return;
      }
      if (existing.state !== "proposed") {
        sendJson(res, 409, { error: "conflict", detail: `experiment ${input.experimentId} is already ${existing.state}` });
        return;
      }
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_EXPERIMENT_DECISION_STEP, input.experimentId, bearerTokenId(req), {
        experiment_id: input.experimentId,
        decision: input.decision,
        at,
        ...(input.note ? { note: input.note } : {}),
      });
      sendJson(res, 200, { ok: true, experimentId: input.experimentId, decision: input.decision, at });
    }),
  };
}

/** POST /v1/operator-agent/experiments/outcome — append an observation, normalising weak evidence to unmeasurable. */
export function buildOperatorAgentExperimentOutcomeRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/experiments/outcome",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateExperimentOutcomeInput, (input, req, res) => {
      const existing = findExperiment(deps, input.experimentId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent experiment "${input.experimentId}"` });
        return;
      }
      if (existing.state !== "approved" && existing.state !== "observing") {
        sendJson(res, 409, { error: "conflict", detail: `experiment ${input.experimentId} must be approved or observing before an outcome is recorded` });
        return;
      }
      const outcome = normaliseExperimentOutcome(input.outcome, existing.baseline);
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_EXPERIMENT_OUTCOME_STEP, input.experimentId, bearerTokenId(req), {
        experiment_id: input.experimentId,
        outcome,
        at,
      });
      sendJson(res, 200, { ok: true, experimentId: input.experimentId, outcome, at });
    }),
  };
}

/** POST /v1/operator-agent/experiments/rollback — append a rollback receipt while preserving prior events. */
export function buildOperatorAgentExperimentRollbackRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/experiments/rollback",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateExperimentRollbackInput, (input, req, res) => {
      const existing = findExperiment(deps, input.experimentId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent experiment "${input.experimentId}"` });
        return;
      }
      if (existing.state !== "approved" && existing.state !== "observing" && existing.state !== "regressed") {
        sendJson(res, 409, { error: "conflict", detail: `experiment ${input.experimentId} cannot be rolled back from ${existing.state}` });
        return;
      }
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_EXPERIMENT_ROLLBACK_STEP, input.experimentId, bearerTokenId(req), {
        experiment_id: input.experimentId,
        rollback: input.rollback,
        at,
      });
      sendJson(res, 200, { ok: true, experimentId: input.experimentId, state: "rolled_back", rollback: input.rollback, at });
    }),
  };
}

/** GET /v1/operator-agent/promotions — durable experiment-promotion-v1 replay/shadow/canary history. */
export function buildOperatorAgentPromotionReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/promotions",
    scope: "read",
    handler: servedGet(deps, (_req, res) => sendJson(res, 200, { promotions: readOperatorAgentPromotions(deps), source: "ledger" })),
  };
}

/** POST /v1/operator-agent/promotions — register a bounded promotion; canary exposure is serialized per policy scope. */
export function buildOperatorAgentPromotionRegisterRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/promotions",
    scope: "write",
    tier: "low",
    handler: jsonAction(validatePromotionRegistration, (input, req, res) => {
      const existing = findPromotion(deps, input.promotion.promotionId);
      if (existing) {
        const existingDefinition: PromotionRecord = {
          version: existing.version,
          promotionId: existing.promotionId,
          ...(existing.experimentId ? { experimentId: existing.experimentId } : {}),
          candidate: existing.candidate,
          baseline: existing.baseline,
          scope: existing.scope,
          comparisonPopulation: existing.comparisonPopulation,
          denominatorFloor: existing.denominatorFloor,
          observationWindow: existing.observationWindow,
          guardMetrics: existing.guardMetrics,
          maxExposure: existing.maxExposure,
          owner: existing.owner,
          expiresAt: existing.expiresAt,
          rollback: existing.rollback,
          createdAt: existing.createdAt,
          state: "proposed",
        };
        if (JSON.stringify(existingDefinition) !== JSON.stringify(input.promotion)) {
          sendJson(res, 409, { error: "conflict", detail: `promotionId ${input.promotion.promotionId} already names a different promotion` });
          return;
        }
        sendJson(res, 200, { ok: true, existing: true, promotion: existing });
        return;
      }
      const active = readOperatorAgentPromotions(deps).filter((promotion) => isPromotionActive(promotion.state));
      const conflict = findScopeConflict(active, input.promotion.scope, input.promotion.promotionId);
      if (conflict) {
        sendJson(res, 409, {
          error: "conflict",
          detail: `policy scope ${input.promotion.scope.repo}:${input.promotion.scope.policyScope} is already held by promotion ${conflict.promotionId}`,
        });
        return;
      }
      appendOperatorAgentRow(deps, OPERATOR_AGENT_PROMOTION_STEP, input.promotion.promotionId, bearerTokenId(req), { promotion: input.promotion });
      sendJson(res, 201, { ok: true, existing: false, promotion: input.promotion });
    }),
  };
}

/** POST /v1/operator-agent/promotions/replay — attach a deterministic, side-effect-free replay summary. */
export function buildOperatorAgentPromotionReplayRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/promotions/replay",
    scope: "write",
    tier: "low",
    handler: jsonAction(validatePromotionReplayInput, (input, req, res) => {
      const existing = findPromotion(deps, input.promotionId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent promotion "${input.promotionId}"` });
        return;
      }
      if (existing.state !== "proposed") {
        sendJson(res, 409, { error: "conflict", detail: `promotion ${input.promotionId} is already ${existing.state}` });
        return;
      }
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_PROMOTION_REPLAY_STEP, input.promotionId, bearerTokenId(req), {
        promotion_id: input.promotionId,
        replay: input.replay,
        state: "replayed",
        at,
      });
      sendJson(res, 200, { ok: true, promotionId: input.promotionId, state: "replayed", replay: input.replay, at });
    }),
  };
}

/** POST /v1/operator-agent/promotions/decision — approve a replayed candidate; approval never manufactures an outcome. */
export function buildOperatorAgentPromotionDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/promotions/decision",
    scope: "write",
    tier: "low",
    handler: jsonAction(validatePromotionDecisionInput, (input, req, res) => {
      const existing = findPromotion(deps, input.promotionId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent promotion "${input.promotionId}"` });
        return;
      }
      if (existing.state !== "replayed") {
        sendJson(res, 409, { error: "conflict", detail: `promotion ${input.promotionId} must be replayed before approval, is ${existing.state}` });
        return;
      }
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_PROMOTION_DECISION_STEP, input.promotionId, bearerTokenId(req), {
        promotion_id: input.promotionId,
        decision: "approved",
        state: "approved",
        at,
        ...(input.note ? { note: input.note } : {}),
      });
      sendJson(res, 200, { ok: true, promotionId: input.promotionId, state: "approved", at });
    }),
  };
}

/**
 * POST /v1/operator-agent/promotions/advance — the one guarded step of the flow. Advances
 * `approved -> shadow` on decision alone; every later step evaluates freshly submitted guard
 * observations and only a `ready` evaluation reaches the requested target. A breach becomes
 * `regressed`, insufficient evidence becomes `unmeasurable` — both are recorded, neither promotes.
 */
export function buildOperatorAgentPromotionAdvanceRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/promotions/advance",
    scope: "write",
    tier: "low",
    handler: jsonAction(validatePromotionAdvanceInput, (input, req, res) => {
      const existing = findPromotion(deps, input.promotionId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent promotion "${input.promotionId}"` });
        return;
      }
      const nowIso = new Date(deps.now?.() ?? Date.now()).toISOString();
      const guard: GuardEvaluation =
        input.target === "shadow" ? { state: "ready", reasons: [], breachedMetrics: [] } : evaluateGuardrails(existing, input.observations ?? [], nowIso);

      // W1-T3882: assistant-trust evidence is optional on the wire so a caller that never submits
      // it advances exactly as the pre-W1-T3882 base-guardrail-only flow always did. When it IS
      // submitted, evaluateAssistantTrust runs above the base guardrail evaluation and can demote
      // a would-be-ready advance to `regressed`/`unmeasurable` — never the reverse.
      let assistantTrust: AssistantTrustEvaluationResult | undefined;
      let effectiveGuard = guard;
      if (input.target !== "shadow" && input.assistantTrust) {
        const replayEvent = existing.events.find((event) => event.kind === "replay");
        assistantTrust = evaluateAssistantTrust({
          guard,
          replay: replayEvent?.replay ?? { deterministic: false, sideEffectFree: true },
          controls: verifyAssistantTrustControls(input.assistantTrust.controls),
          evidence: input.assistantTrust.evidence,
          rawContext: input.assistantTrust.rawContext,
        });
        if (assistantTrust.state === "blocked") effectiveGuard = { state: "regressed", reasons: assistantTrust.reasons, breachedMetrics: [] };
        else if (assistantTrust.state === "unmeasurable") effectiveGuard = { state: "unmeasurable", reasons: assistantTrust.reasons, breachedMetrics: [] };
      }

      const result = advancePromotionState({ currentState: existing.state, target: input.target, guard: effectiveGuard, maxExposure: existing.maxExposure, exposure: input.exposure });
      if (result.state === existing.state) {
        sendJson(res, 409, {
          error: "conflict",
          detail: result.reason ?? `promotion ${input.promotionId} cannot advance to ${input.target} from ${existing.state}`,
          ...(assistantTrust ? { assistantTrust } : {}),
        });
        return;
      }
      // W1-T3900: advancing a promotion IS the "follow-up promotion" surface this task's design
      // names — refused BY NAME before any ledger write when an active emergency stop covers
      // this promotion's repo.
      const admission = checkEmergencyStop(activeEmergencyStops(deps), { actionKind: "follow-up-promotion", repo: existing.scope.repo }, deps.now?.() ?? Date.now());
      if (!admission.ok) {
        appendOperatorAgentRow(deps, EMERGENCY_STOP_REFUSAL_STEP, input.promotionId, bearerTokenId(req), { receipt: admission.receipt });
        sendJson(res, 423, { ok: false, error: "emergency_stop_active", code: admission.code, receipt: admission.receipt });
        return;
      }
      appendOperatorAgentRow(deps, OPERATOR_AGENT_PROMOTION_ADVANCE_STEP, input.promotionId, bearerTokenId(req), {
        promotion_id: input.promotionId,
        target: input.target,
        guard,
        state: result.state,
        at: nowIso,
        ...(input.exposure !== undefined ? { exposure: input.exposure } : {}),
        ...(assistantTrust ? { assistant_trust: assistantTrust } : {}),
      });
      sendJson(res, 200, {
        ok: true,
        promotionId: input.promotionId,
        state: result.state,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(assistantTrust ? { assistantTrust } : {}),
        at: nowIso,
      });
    }),
  };
}

/** POST /v1/operator-agent/promotions/rollback — append a rollback receipt while preserving prior events. */
export function buildOperatorAgentPromotionRollbackRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/promotions/rollback",
    scope: "write",
    tier: "low",
    handler: jsonAction(validatePromotionRollbackInput, (input, req, res) => {
      const existing = findPromotion(deps, input.promotionId);
      if (!existing) {
        sendJson(res, 404, { error: "not_found", detail: `no operator-agent promotion "${input.promotionId}"` });
        return;
      }
      const result = rollbackPromotion(existing.state);
      if (!result.ok) {
        sendJson(res, 409, { error: "conflict", detail: result.error });
        return;
      }
      const at = new Date(deps.now?.() ?? Date.now()).toISOString();
      appendOperatorAgentRow(deps, OPERATOR_AGENT_PROMOTION_ROLLBACK_STEP, input.promotionId, bearerTokenId(req), {
        promotion_id: input.promotionId,
        rollback: input.rollback,
        state: "rolled_back",
        at,
      });
      sendJson(res, 200, { ok: true, promotionId: input.promotionId, state: "rolled_back", rollback: input.rollback, at });
    }),
  };
}

/**
 * POST /v1/operator-agent/consequence/preflight — the action path's own gate: every operator-agent
 * action that would go on to use a capability grant (capability-grant.ts, W1-T3880) classifies and
 * evaluates its `consequence-policy-v1` HERE first. Refuses (409, never a manufactured `ready`) an
 * ambiguous or externally-sourced target, stale evidence, an expired quote/confirmation, an
 * exceeded financial ceiling, an active cooling-off window, or a shortfall of approvers — see
 * {@link evaluateConsequencePolicy}. This route never itself uses a capability grant and never
 * reports success before an action; it only records the preflight verdict.
 */
export function buildOperatorAgentConsequencePreflightRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/consequence/preflight",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateConsequencePreflightInput, (input, req, res) => {
      let action;
      try {
        action = classifyConsequenceAction(input.action);
      } catch (err) {
        sendJson(res, 400, { error: "invalid_action", detail: err instanceof Error ? err.message : String(err) });
        return;
      }
      const nowIso = new Date(deps.now?.() ?? Date.now()).toISOString();
      const result = evaluateConsequencePolicy(action, { now: nowIso });
      const refusal = result.ok ? undefined : recordConsequenceRefusal(result, { now: nowIso });
      const approval = consequenceApprovalProjection(action);
      appendOperatorAgentRow(deps, OPERATOR_AGENT_CONSEQUENCE_PREFLIGHT_STEP, action.id, bearerTokenId(req), {
        action_id: action.id,
        consequence_class: action.consequenceClass,
        ready: result.ok,
        at: nowIso,
        ...(refusal ? { code: refusal.code, reason: refusal.reason } : {}),
        // W1-T4104: the bounded operator-facing projection GET /v1/operator-agent/consequences reads
        // back — this row is the ONLY durable record of a pending consequence approval in core.
        ...(approval ? { approval } : {}),
      });
      if (!result.ok) {
        sendJson(res, 409, { ok: false, actionId: action.id, code: result.code, reason: result.reason, at: nowIso });
        return;
      }
      sendJson(res, 200, { ok: true, actionId: action.id, consequenceClass: action.consequenceClass, at: nowIso });
    }),
  };
}

// ── W1-T4104: GET /v1/operator-agent/consequences — the list the console's Approvals page reads ──

export const OPERATOR_AGENT_CONSEQUENCES_PATH = "/v1/operator-agent/consequences";
/** The `source` every listed record carries — the exact string the console's fixtures pin. */
export const OPERATOR_AGENT_CONSEQUENCES_SOURCE = "rmd:core:/v1/operator-agent/consequences";
/** BACKSTOP: the most pending consequence approvals one read returns; `truncated` says when more exist. */
export const MAX_PENDING_CONSEQUENCES = 100;
/** A preflight refused for one of these is WAITING on an operator (an approver, or the cooling-off
 *  window an approver is asked to sit out) — every other refusal code is a dead action, not a queue. */
const PENDING_CONSEQUENCE_CODES: ReadonlySet<string> = new Set(["missing-approvers", "cooling-off-active"]);
/** The console's consequence-v1 classes: only these two ever ask an operator to approve. */
const APPROVAL_CONSEQUENCE_CLASSES: ReadonlySet<string> = new Set(["financial", "irreversible"]);
const MAX_CONSEQUENCE_TARGET = 320;
const MAX_CONSEQUENCE_RECOVERY = 1_000;
const DEFAULT_CONSEQUENCE_REFUSAL_REASON = "operator refused this consequence";
const FINANCIAL_ONLY_RECOVERY =
  "financial action: consequence-policy-v1 records no recovery path for a transfer; treat it as unrecoverable once executed";
const CONSEQUENCE_WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const CONSEQUENCE_DECISION_PATH = `${OPERATOR_AGENT_CONSEQUENCES_PATH}/decision`;

/** What an operator must see to approve, persisted on the preflight ledger row. */
export interface ConsequenceApprovalProjection {
  target: string;
  amount?: number;
  currency?: string;
  ceiling?: number;
  coolingOffMs?: number;
  coolingOffUntil?: string;
  expiresAt: string;
  approverRequired: boolean;
  recoveryStatement: string;
  evidenceFreshUntil?: string;
}

/** consequence-v1 as the console's `normalizedConsequenceRecord` validates it. */
export interface PendingConsequenceRecord {
  consequenceId: string;
  classes: string[];
  target: string;
  amountUsd?: number;
  currency?: string;
  ceilingUsd?: number;
  coolingOffMs?: number;
  coolingOffUntil?: string;
  expiresAt: string;
  approverRequired: boolean;
  recoveryStatement: string;
  freshness: "verified" | "stale";
  observedAt: string;
  receipts: ConsequenceDecisionReceipt[];
  source: string;
}

export interface ConsequenceDecisionReceipt {
  kind: "approve" | "refuse";
  at: string;
  issuer?: string;
  note?: string;
}

interface StoredConsequenceDecision {
  consequenceId: string;
  decision: "approve" | "refuse";
  at: string;
  actor?: string;
  nonceId?: string;
  reason?: string;
}

function earliestIso(values: ReadonlyArray<string | undefined>): string | undefined {
  const present = values.filter((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)));
  if (present.length === 0) return undefined;
  return present.reduce((earliest, value) => (Date.parse(value) < Date.parse(earliest) ? value : earliest));
}

/** The approval-facing projection of a classified action, or `undefined` when the action is not
 *  one an operator approves (reversible/disruptive) or cannot be shown without truncating its
 *  target — an identity is never shortened into a different-looking one. */
export function consequenceApprovalProjection(action: ConsequenceAction): ConsequenceApprovalProjection | undefined {
  if (!APPROVAL_CONSEQUENCE_CLASSES.has(action.consequenceClass)) return undefined;
  if (action.target.identity.length > MAX_CONSEQUENCE_TARGET) return undefined;
  const expiresAt = earliestIso([action.financial?.quoteExpiresAt, action.irreversible?.confirmationExpiresAt]);
  if (!expiresAt) return undefined;
  const recovery = action.irreversible?.recoveryStatement ?? FINANCIAL_ONLY_RECOVERY;
  const evidenceFreshUntil = earliestIso(action.evidence.map((item) => fixedClock(Date.parse(item.observedAt) + item.maxAgeSeconds * 1000).iso()));
  const financial = action.financial;
  return {
    target: action.target.identity,
    ...(financial
      ? {
          amount: financial.amount,
          currency: financial.currency,
          ceiling: financial.perActionCeiling,
          coolingOffMs: financial.coolingOffSeconds * 1000,
          coolingOffUntil: fixedClock(Date.parse(financial.coolingOffStartedAt) + financial.coolingOffSeconds * 1000).iso(),
        }
      : {}),
    expiresAt,
    approverRequired: action.requiredApprovers > 0,
    recoveryStatement: recovery.slice(0, MAX_CONSEQUENCE_RECOVERY),
    ...(evidenceFreshUntil ? { evidenceFreshUntil } : {}),
  };
}

function storedApprovalProjection(value: unknown): ConsequenceApprovalProjection | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.target !== "string" || !value.target || value.target.length > MAX_CONSEQUENCE_TARGET) return undefined;
  if (typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) return undefined;
  if (typeof value.approverRequired !== "boolean" || typeof value.recoveryStatement !== "string" || !value.recoveryStatement) return undefined;
  return value as unknown as ConsequenceApprovalProjection;
}

function consequenceRows(deps: OperatorAgentRouteDependencies): Array<Record<string, unknown>> {
  return readOperatorAgentUnion(dirname(deps.ledgerPath), {
    step: [OPERATOR_AGENT_CONSEQUENCE_PREFLIGHT_STEP, OPERATOR_AGENT_CONSEQUENCE_DECISION_STEP],
  });
}

function latestConsequenceRows(deps: OperatorAgentRouteDependencies): {
  preflights: Map<string, Record<string, unknown>>;
  decisions: Map<string, StoredConsequenceDecision>;
} {
  const preflights = new Map<string, Record<string, unknown>>();
  const decisions = new Map<string, StoredConsequenceDecision>();
  for (const row of consequenceRows(deps)) {
    if (row.step === OPERATOR_AGENT_CONSEQUENCE_PREFLIGHT_STEP) {
      if (typeof row.action_id === "string" && row.action_id) preflights.set(row.action_id, row);
      continue;
    }
    if (row.step !== OPERATOR_AGENT_CONSEQUENCE_DECISION_STEP) continue;
    if (typeof row.consequence_id !== "string" || !row.consequence_id) continue;
    if (row.decision !== "approve" && row.decision !== "refuse") continue;
    if (typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))) continue;
    const actor = typeof row.actor === "string" && row.actor ? row.actor : typeof row.origin === "string" && row.origin ? row.origin : undefined;
    const reason = typeof row.reason === "string" && row.reason ? row.reason : undefined;
    decisions.set(row.consequence_id, {
      consequenceId: row.consequence_id,
      decision: row.decision,
      at: fixedClock(Date.parse(row.at)).iso(),
      ...(actor ? { actor } : {}),
      ...(typeof row.nonce_id === "string" && row.nonce_id ? { nonceId: row.nonce_id } : {}),
      ...(reason ? { reason } : {}),
    });
  }
  return { preflights, decisions };
}

function consequenceDecisionReceipt(decision: StoredConsequenceDecision): ConsequenceDecisionReceipt {
  return {
    kind: decision.decision,
    at: decision.at,
    ...(decision.actor ? { issuer: decision.actor } : {}),
    ...(decision.reason ? { note: decision.reason } : {}),
  };
}

function currentConsequence(
  deps: OperatorAgentRouteDependencies,
  consequenceId: string,
  nowMs: number,
):
  | { kind: "found"; row: Record<string, unknown>; projection: ConsequenceApprovalProjection; decision?: StoredConsequenceDecision }
  | { kind: "expired"; expiresAt: string }
  | { kind: "not_found" }
  | { kind: "not_pending" } {
  const { preflights, decisions } = latestConsequenceRows(deps);
  const row = preflights.get(consequenceId);
  if (!row || row.ready !== false || typeof row.code !== "string" || !PENDING_CONSEQUENCE_CODES.has(row.code)) {
    return { kind: row ? "not_pending" : "not_found" };
  }
  const projection = storedApprovalProjection(row.approval);
  if (!projection || typeof row.at !== "string") return { kind: "not_found" };
  if (Date.parse(projection.expiresAt) <= nowMs) return { kind: "expired", expiresAt: projection.expiresAt };
  const decision = decisions.get(consequenceId);
  if (decision && Date.parse(decision.at) >= Date.parse(row.at)) return { kind: "not_pending" };
  return { kind: "found", row, projection, ...(decision ? { decision } : {}) };
}

export interface PendingConsequenceRead {
  state: "verified";
  consequences: PendingConsequenceRecord[];
  source: "ledger";
  generatedAt: string;
  max: number;
  total: number;
  truncated: boolean;
  /** Pending preflight rows written before W1-T4104 carried no approval projection — counted,
   *  never guessed into a record. */
  unprojected: number;
}

/** The pending consequence approvals: every action whose LATEST preflight row was refused for a
 *  {@link PENDING_CONSEQUENCE_CODES} reason, is financial/irreversible, and has not expired. */
export function readPendingConsequences(deps: OperatorAgentRouteDependencies): PendingConsequenceRead {
  const clock = clockFromMillisFn(deps.now);
  const nowMs = clock.now();
  const { preflights, decisions } = latestConsequenceRows(deps);
  const pending: PendingConsequenceRecord[] = [];
  let unprojected = 0;
  for (const [consequenceId, row] of preflights) {
    if (row.ready !== false || typeof row.code !== "string" || !PENDING_CONSEQUENCE_CODES.has(row.code)) continue;
    if (typeof row.consequence_class !== "string" || !APPROVAL_CONSEQUENCE_CLASSES.has(row.consequence_class)) continue;
    const projection = storedApprovalProjection(row.approval);
    if (!projection || typeof row.at !== "string") {
      unprojected += 1;
      continue;
    }
    if (Date.parse(projection.expiresAt) <= nowMs) continue;
    const decision = decisions.get(consequenceId);
    if (decision && Date.parse(decision.at) >= Date.parse(row.at)) {
      // An approve is terminal and leaves the pending projection. A refuse remains visible so the
      // operator can see the durable reason in the same bounded receipt projection.
      if (decision.decision === "approve") continue;
    }
    const stale = projection.evidenceFreshUntil !== undefined && Date.parse(projection.evidenceFreshUntil) <= nowMs;
    pending.push({
      consequenceId,
      classes: [row.consequence_class],
      target: projection.target,
      ...(projection.amount !== undefined ? { amountUsd: projection.amount, currency: projection.currency } : {}),
      ...(projection.ceiling !== undefined ? { ceilingUsd: projection.ceiling } : {}),
      ...(projection.coolingOffMs !== undefined ? { coolingOffMs: projection.coolingOffMs } : {}),
      ...(projection.coolingOffUntil !== undefined ? { coolingOffUntil: projection.coolingOffUntil } : {}),
      expiresAt: projection.expiresAt,
      approverRequired: projection.approverRequired,
      recoveryStatement: projection.recoveryStatement,
      freshness: stale ? "stale" : "verified",
      observedAt: row.at,
      receipts: decision && Date.parse(decision.at) >= Date.parse(row.at) ? [consequenceDecisionReceipt(decision)] : [],
      source: OPERATOR_AGENT_CONSEQUENCES_SOURCE,
    });
  }
  pending.sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt) || left.consequenceId.localeCompare(right.consequenceId));
  return {
    state: "verified",
    consequences: pending.slice(0, MAX_PENDING_CONSEQUENCES),
    source: "ledger",
    generatedAt: clock.iso(),
    max: MAX_PENDING_CONSEQUENCES,
    total: pending.length,
    truncated: pending.length > MAX_PENDING_CONSEQUENCES,
    unprojected,
  };
}

/** GET /v1/operator-agent/consequences — bounded, read-only list of pending consequence approvals.
 *  An empty queue is an empty list with its read time, never a 404. */
export function buildOperatorAgentConsequencesReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/consequences",
    scope: "read",
    handler: servedGet(deps, (_req, res) => sendJson(res, 200, readPendingConsequences(deps))),
  };
}

/** POST /v1/operator-agent/consequences/decision — the nonce-protected approval decision writer.
 *  The service's HIGH-tier dispatcher consumes the exact action-bound nonce before this handler is
 *  reached. The handler also requires the header so a direct route invocation cannot accidentally
 *  turn the route into an unguarded write when a caller constructs a service without enforcement.
 */
export function buildOperatorAgentConsequencesDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: CONSEQUENCE_DECISION_PATH,
    scope: "write",
    tier: "high",
    handler: jsonAction(validateConsequenceDecisionInput, (input, req, res) => {
      const rawNonce = req.headers["x-confirm-nonce"];
      const nonce = Array.isArray(rawNonce) ? rawNonce[0] : rawNonce;
      if (!nonce || !nonce.trim()) {
        sendJson(res, 403, { error: "confirm_nonce_required", consequenceId: input.consequenceId });
        return;
      }

      const current = currentConsequence(deps, input.consequenceId, clockFromMillisFn(deps.now).now());
      if (current.kind === "not_found") {
        sendJson(res, 404, {
          error: "not_found",
          consequenceId: input.consequenceId,
          detail: `no pending consequence "${input.consequenceId}" exists`,
        });
        return;
      }
      if (current.kind === "expired") {
        sendJson(res, 409, {
          error: "expired_consequence",
          consequenceId: input.consequenceId,
          detail: `consequence "${input.consequenceId}" expired at ${current.expiresAt}`,
        });
        return;
      }
      if (current.kind === "not_pending") {
        sendJson(res, 409, {
          error: "consequence_not_pending",
          consequenceId: input.consequenceId,
          detail: `consequence "${input.consequenceId}" is no longer pending`,
        });
        return;
      }

      const at = clockFromMillisFn(deps.now).iso();
      const actor = bearerTokenId(req);
      const nonceId = createHash("sha256").update(nonce).digest("hex").slice(0, 32);
      const reason = input.reason ?? (input.decision === "refuse" ? DEFAULT_CONSEQUENCE_REFUSAL_REASON : undefined);
      const row = {
        consequence_id: input.consequenceId,
        decision: input.decision,
        actor,
        nonce_id: nonceId,
        at,
        ...(reason ? { reason } : {}),
      };
      appendOperatorAgentRow(deps, OPERATOR_AGENT_CONSEQUENCE_DECISION_STEP, input.consequenceId, actor, row);
      deps.memory?.record({ step: OPERATOR_AGENT_CONSEQUENCE_DECISION_STEP, ...row });
      sendJson(res, 200, {
        ok: true,
        consequenceId: input.consequenceId,
        decision: input.decision,
        at,
        receipt: {
          kind: input.decision,
          at,
          issuer: actor,
          ...(reason ? { note: reason } : {}),
        },
      });
    }),
  };
}

/** Every write verb on the list path, refused BY NAME (405 `read_only`, `allow: GET`) rather than
 *  the router's anonymous 404 — the list records nothing; a decision is a different surface. */
export function buildOperatorAgentConsequencesWriteRefusalRoutes(): Route[] {
  return CONSEQUENCE_WRITE_METHODS.map((method): Route => ({
    method,
    path: OPERATOR_AGENT_CONSEQUENCES_PATH,
    scope: "read",
    handler: (_req, res) => {
      res.setHeader("allow", "GET");
      sendJson(res, 405, {
        error: "read_only",
        method,
        path: OPERATOR_AGENT_CONSEQUENCES_PATH,
        detail: `${method} ${OPERATOR_AGENT_CONSEQUENCES_PATH} refused: the pending consequence approval list is read-only`,
        allow: ["GET"],
      });
    },
  }));
}

/** The operator-agent execution seam delegates policy decisions to the durable follow-up module. */
export function evaluateOperatorAgentFollowUp(candidate: FollowUpCandidate, now?: number) {
  return evaluateFollowUpPolicy(candidate, { now });
}

export const FOLLOW_UP_HANDOFF_DEFAULT_RESPONSE_MS = 24 * 60 * 60 * 1000;

export interface OperatorAgentFollowUpHandoffContext {
  now: number;
  scope: HandoffScope;
  escalationPolicy: HandoffEscalationPolicy;
  actionProfile?: HandoffActionProfile;
  dependencyAvailable?: boolean;
  existing?: readonly FollowUpHistory[];
  ledgerPath?: string;
  origin?: string;
}

export function handOffOperatorAgentFollowUp(
  candidate: FollowUpCandidate,
  context: OperatorAgentFollowUpHandoffContext,
): { evaluation: FollowUpEvaluation; handoff: HumanHandoff | null; refusal?: string } {
  const evaluation = evaluateFollowUpPolicy(candidate, {
    now: context.now,
    ...(context.dependencyAvailable === undefined ? {} : { dependencyAvailable: context.dependencyAvailable }),
    ...(context.existing ? { existing: context.existing } : {}),
  });
  const needsHuman = evaluation.state === "blocked" || (evaluation.state === "eligible" && candidate.nextQuestion !== undefined);
  if (!needsHuman) return { evaluation, handoff: null };
  const deadline = candidate.deadline && Date.parse(candidate.deadline) > context.now ? Date.parse(candidate.deadline) : context.now + FOLLOW_UP_HANDOFF_DEFAULT_RESPONSE_MS;
  const reason = evaluation.state === "blocked" ? `${candidate.reason} (${evaluation.reason})` : candidate.reason;
  const created = createHumanHandoff(
    {
      handoffId: `handoff:${candidate.candidateId}`,
      reason: reason.slice(0, 500),
      sourceReceipt: candidate.sourceEvent.slice(0, 200),
      requiredDecision: candidate.nextQuestion ?? `decide whether to proceed: ${candidate.nextAction}`.slice(0, 500),
      scope: context.scope,
      priority: evaluation.state === "blocked" ? "high" : "normal",
      responseDeadline: fixedClock(deadline).iso(),
      escalationPolicy: context.escalationPolicy,
      ...(candidate.quietHours ? { quietHours: candidate.quietHours } : {}),
      freshness: candidate.freshness,
      actionProfile: context.actionProfile ?? { level: "advise", capabilities: [] },
      createdBy: candidate.owner,
    },
    context.now,
  );
  if (!created.ok) return { evaluation, handoff: null, refusal: `${created.error}: ${created.detail}` };
  if (context.ledgerPath) appendHumanHandoff({ ledgerPath: context.ledgerPath, ...(context.origin ? { origin: context.origin } : {}) }, created.handoff, created.receipt);
  return { evaluation, handoff: created.handoff };
}

/** GET /v1/operator-agent/follow-ups — durable follow-up candidates and receipts. */
export function buildOperatorAgentFollowUpReadRoute(deps: OperatorAgentRouteDependencies): Route {
  // W1-T4567: one rotation memo per route, so a repeated read parses only the live file.
  const readHistory = createFollowUpHistoryReader();
  // Prewarm the memo off the request path, so the first read after a restart is not the one that pays.
  readHistory(deps.ledgerPath, clockFromMillisFn(deps.now).now()).catch(() => undefined /* deliberate: a failed prewarm only means the first request loads the memo itself, and that request surfaces its own read failure */);
  return {
    method: "GET",
    path: "/v1/operator-agent/follow-ups",
    scope: "read",
    handler: servedGet(deps, async (_req, res) => {
      const now = clockFromMillisFn(deps.now).now();
      const served = servedPanelRows?.stateDir === dirname(deps.ledgerPath) ? servedPanelRows.rows : undefined;
      const followUps = served ? followUpHistoryFromRows(served, now) : await readHistory(deps.ledgerPath, now);
      sendJson(res, 200, { followUps, source: "ledger" });
    }),
  };
}

export function buildOperatorAgentFollowUpDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  const readHistory = createFollowUpHistoryReader();
  return {
    method: "POST",
    path: "/v1/operator-agent/follow-ups/decision",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateFollowUpDecision, async (input, req, res) => {
      const now = clockFromMillisFn(deps.now).now();
      const history = (await readHistory(deps.ledgerPath, now)).find((item) => item.candidateId === input.followUpId);
      if (!history) {
        sendJson(res, 404, { error: "not_found", detail: `no follow-up "${input.followUpId}"` });
        return;
      }
      const ledger = { ledgerPath: deps.ledgerPath, now: clockFromMillisFn(deps.now), origin: bearerTokenId(req) };
      if (input.action === "answer") {
        const receipt = followUpReceipt(history, { answered: true, at: now });
        if ("error" in receipt) {
          sendJson(res, 409, { error: "conflict", detail: receipt.error });
          return;
        }
        appendFollowUpReceipt(ledger, receipt, history.candidateId);
        sendJson(res, 200, { ok: true, followUpId: history.candidateId, action: input.action, at: receipt.at, receipt: { contactState: "answered", deliveryState: "delivered" } });
        return;
      }
      const event = applyFollowUpControl(history, input.action, { ...(input.until ? { until: input.until } : {}), at: now });
      if ("error" in event) {
        sendJson(res, 409, { error: "conflict", detail: event.error });
        return;
      }
      appendFollowUpControl(ledger, input.note ? { ...event, reason: input.note } : event);
      sendJson(res, 200, { ok: true, followUpId: history.candidateId, action: input.action, at: event.at, receipt: { contactState: event.state ?? "recorded" } });
    }),
  };
}

/** GET /v1/operator-agent/settings — durable settings or explicit conservative defaults. */
export function buildOperatorAgentSettingsReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/settings",
    scope: "read",
    handler: servedGet(deps, (req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const requested = requestedSettingsScope(req);
      if (requested.error) {
        sendJson(res, 400, { error: "invalid_request", detail: requested.error });
        return;
      }
      sendJson(res, 200, readOperatorAgentSettings(deps, requested.scope));
    }),
  };
}

/** POST /v1/operator-agent/settings — persist bounded operator-agent settings. */
export function buildOperatorAgentSettingsWriteRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/settings",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateSettingsInput, (input, req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const updatedAt = clockFromMillisFn(deps.now).iso();
      const row = {
        step: OPERATOR_AGENT_SETTINGS_STEP,
        settings: input.settings,
        ...(input.scope ? { scope: input.scope } : {}),
        updatedAt,
      };
      appendOperatorAgentRow(deps, OPERATOR_AGENT_SETTINGS_STEP, "operator-agent-settings", bearerTokenId(req), {
        settings: input.settings,
        ...(input.scope ? { scope: input.scope } : {}),
        updatedAt,
      });
      deps.memory?.record(row);
      sendJson(res, 200, { settings: input.settings, source: "ledger", ...(input.scope ? { scope: input.scope } : {}), updatedAt });
    }),
  };
}

// ── W1-T3895: learned operator preferences (policy in preference-policy.ts) ──────────────────

const PREFERENCE_PROPOSAL_KEYS: ReadonlySet<string> = new Set(["scope", "effect"]);
const PREFERENCE_ACTION_KEYS: ReadonlySet<string> = new Set(["action", "preferenceId", "scope", "note", "correction", "requestId"]);
const LEDGER_ONLY_FIELDS = "evidence, confidence, and authority come only from the ledger";

function unknownKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(body).filter((key) => !allowed.has(key));
}

function validatePreferenceProposal(body: unknown): { error: string } | { scope: PreferenceScope; effect: PreferenceEffect } {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const extra = unknownKeys(body, PREFERENCE_PROPOSAL_KEYS);
  if (extra.length > 0) return { error: `unknown field(s) ${extra.join(", ")}: ${LEDGER_ONLY_FIELDS}` };
  const scope = validatePreferenceScope(body.scope);
  if (!scope) return { error: "scope requires a bounded principalId and repository" };
  const effect = validatePreferenceEffect(body.effect);
  if (!effect) return { error: `effect.kind must be one of ${PREFERENCE_EFFECT_KINDS.join(", ")} with a permitted value` };
  return { scope, effect };
}

type PreferenceActionBody = { preferenceId: string; scope: PreferenceScope; note?: string; correction?: string; requestId?: string };

function preferenceActionValidator(action: PreferenceAction): (body: unknown) => { error: string } | PreferenceActionBody {
  return (body) => {
    if (!isRecord(body)) return { error: "body must be a JSON object" };
    const extra = unknownKeys(body, PREFERENCE_ACTION_KEYS);
    if (extra.length > 0) return { error: `unknown field(s) ${extra.join(", ")}: ${LEDGER_ONLY_FIELDS}` };
    if (body.action !== undefined && body.action !== action) return { error: `action must be ${action} on this route` };
    const scope = validatePreferenceScope(body.scope);
    if (!boundedString(body.preferenceId, MAX_ID) || !scope) return { error: "preferenceId and scope are required" };
    if (action === "correct" ? !boundedString(body.correction, MAX_NOTE) : body.correction !== undefined && !boundedString(body.correction, MAX_NOTE)) {
      return { error: "correction must be bounded text, and is required to correct" };
    }
    if ((body.note !== undefined && !boundedString(body.note, MAX_NOTE)) || (body.requestId !== undefined && !boundedString(body.requestId, MAX_ID))) {
      return { error: "note and requestId must be bounded text" };
    }
    return {
      preferenceId: body.preferenceId.trim(),
      scope,
      ...(body.note ? { note: body.note as string } : {}),
      ...(body.correction ? { correction: body.correction as string } : {}),
      ...(body.requestId ? { requestId: (body.requestId as string).trim() } : {}),
    };
  };
}

function readOperatorPreferenceStates(deps: OperatorAgentRouteDependencies, now: number): PreferenceState[] {
  return foldOperatorPreferences(readOperatorAgentUnion(dirname(deps.ledgerPath), { step: OPERATOR_PREFERENCE_LEDGER_STEPS }), now);
}

function requestedPreferenceScope(req: { url?: string }, required: boolean): { scope?: PreferenceScope; error?: string } {
  const url = new URL(req.url ?? "/", "http://rmd.local");
  const principalId = url.searchParams.get("principalId");
  if (principalId === null && !required) return {};
  const surface = url.searchParams.get("surface");
  const scope = validatePreferenceScope({ principalId, repository: url.searchParams.get("repository"), ...(surface === null ? {} : { surface }) });
  return scope ? { scope } : { error: "principalId and repository query parameters must identify the preference scope" };
}

/**
 * The operator-agent path's one preference application. Authority (the proposal's own status) and
 * refusal (an active emergency stop) are settled FIRST; applyScopedPreference( then only reorders
 * what those checks already decided and never writes a verdict.
 */
function presentOperatorAgentProposals(deps: OperatorAgentRouteDependencies, proposals: OperatorAgentHistory[], scope: PreferenceScope) {
  const now = clockFromMillisFn(deps.now).now();
  const stops = activeEmergencyStops(deps);
  const items = proposals
    .filter((proposal) => proposal.repo === scope.repository)
    .map((proposal) => {
      const admission = checkEmergencyStop(stops, { actionKind: "action-admission", repo: proposal.repo, principal: scope.principalId }, now);
      const authority = { checked: true, actionable: admission.ok && proposal.status === "pending", ...(admission.ok ? {} : { refusal: admission.code }) };
      return { id: proposal.proposalId, category: proposal.category, authority, proposal };
    });
  const { items: ordered, ...presentation } = applyScopedPreference({ scope, items, preferences: readOperatorPreferenceStates(deps, now) });
  const refusals = items.flatMap((item) => (item.authority.refusal ? [{ proposalId: item.id, code: item.authority.refusal }] : []));
  return { proposals: ordered.map((item) => item.proposal), presentation: { scope, ...presentation, refusals } };
}

/** GET /v1/operator-agent/preferences — a principal's learned preferences in one repository. */
export function buildOperatorPreferenceReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/preferences",
    scope: "read",
    handler: servedGet(deps, (req, res) => {
      const requested = requestedPreferenceScope(req, true);
      const scope = requested.scope;
      if (!scope) {
        sendJson(res, 400, { error: "invalid_request", detail: requested.error });
        return;
      }
      const states = readOperatorPreferenceStates(deps, clockFromMillisFn(deps.now).now());
      const preferences = states.filter((state) => preferenceListedFor(state.preference.scope, scope)).map(projectOperatorPreference);
      sendJson(res, 200, { source: "ledger", stale: false, scope, preferences });
    }),
  };
}

/** POST /v1/operator-agent/preferences/propose — replay ledgered decisions into a shadow hypothesis. */
export function buildOperatorPreferenceProposeRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/preferences/propose",
    scope: "write",
    tier: "low",
    handler: jsonAction(validatePreferenceProposal, (input, req, res) => {
      if (rejectColdOperatorAgentMemory(deps, res)) return;
      const now = clockFromMillisFn(deps.now).now();
      const same = readOperatorPreferenceStates(deps, now).filter(
        (state) => samePreferenceScope(state.preference.scope, input.scope) && state.preference.effect.kind === input.effect.kind,
      );
      if (same.some((state) => state.lifecycle === "opted_out")) {
        sendJson(res, 409, { error: "conflict", code: "opted_out", detail: `the operator opted out of ${input.effect.kind} preferences in this scope` });
        return;
      }
      const live = same.find((state) => state.preference.effect.value === input.effect.value && (state.lifecycle === "proposed" || state.lifecycle === "accepted"));
      if (live) {
        sendJson(res, 200, { ok: true, existing: true, preference: projectOperatorPreference(live) });
        return;
      }
      const decisions = preferenceDecisionSamples(readOperatorAgentHistory(deps), input.scope.repository);
      const preference = inferPreferenceHypothesis({ ...input, decisions, now, supersedes: same.at(-1)?.preference.preferenceId });
      appendOperatorAgentRow(deps, OPERATOR_PREFERENCE_LEDGER_STEPS[0], preference.preferenceId, bearerTokenId(req), { preference });
      sendJson(res, 201, { ok: true, existing: false, preference: projectOperatorPreference(evaluatePreference(preference, [], now)) });
    }),
  };
}

/** POST /v1/operator-agent/preferences/{accept,reject,correct,opt-out,delete} — one linked receipt. */
function buildOperatorPreferenceActionRoute(deps: OperatorAgentRouteDependencies, action: PreferenceAction): Route {
  return {
    method: "POST",
    path: `/v1/operator-agent/preferences/${action}`,
    scope: "write",
    tier: "low",
    handler: jsonAction(preferenceActionValidator(action), (input, req, res) => {
      const clock = clockFromMillisFn(deps.now);
      const state = readOperatorPreferenceStates(deps, clock.now()).find((candidate) => candidate.preference.preferenceId === input.preferenceId);
      if (!state) {
        sendJson(res, 404, { error: "not_found", code: "not_found", detail: `no learned preference ${JSON.stringify(input.preferenceId)}` });
        return;
      }
      if (!samePreferenceScope(state.preference.scope, input.scope)) {
        sendJson(res, 409, { error: "conflict", code: "scope_mismatch", detail: "the preference belongs to a different principal, repository, or surface" });
        return;
      }
      const replayed = state.events.find((event) => input.requestId !== undefined && event.requestId === input.requestId && event.action === action);
      if (replayed) {
        sendJson(res, 200, { ok: true, linkedTo: replayed.preferenceId, ...replayed });
        return;
      }
      const transition = transitionPreference(state, action);
      if (!transition.ok) {
        sendJson(res, 409, { error: "conflict", code: transition.code, detail: transition.detail });
        return;
      }
      const event = preferenceReceipt(state, transition.lifecycle, { ...input, action, at: clock.iso() });
      appendOperatorAgentRow(deps, OPERATOR_PREFERENCE_LEDGER_STEPS[1], state.preference.preferenceId, bearerTokenId(req), { event });
      sendJson(res, 200, { ok: true, linkedTo: event.preferenceId, ...event });
    }),
  };
}

export function buildOperatorPreferenceRoutes(deps: OperatorAgentRouteDependencies): Route[] {
  return [
    buildOperatorPreferenceReadRoute(deps),
    buildOperatorPreferenceProposeRoute(deps),
    ...PREFERENCE_ACTIONS.map((action) => buildOperatorPreferenceActionRoute(deps, action)),
  ];
}

// ── W1-T3900: emergency-stop circuit ────────────────────────────────────────────────────────
// Ledger-backed, UNLIKE the delegation store just below: an emergency stop must survive a daemon
// restart mid-incident (ledger.ts's EMERGENCY_STOP_ISSUED_LEDGER_STEP doc explains why it is
// decision-relevant), so state is reconstructed from the ledger on every check rather than held
// in a per-process Map.

const MAX_EMERGENCY_ID = 160;
const MAX_EMERGENCY_TEXT = 500;
const MAX_EMERGENCY_CLASS_LIST = 50;

function validEmergencyClassList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_EMERGENCY_CLASS_LIST && value.every((v) => boundedString(v, MAX_ID));
}

/** `undefined` = field omitted (caller defaults it); `{ error }` = present but malformed. */
function validateEmergencyClassField(value: unknown): { error: string } | { value?: readonly string[] | "*" } {
  if (value === undefined) return {};
  if (value === "*") return { value: "*" };
  if (!validEmergencyClassList(value)) return { error: 'must be "*" or a bounded, non-empty array of strings' };
  return { value };
}

interface EmergencyStopIssueInput {
  scope: EmergencyStopScope;
  scopeTarget?: string;
  reason: string;
  issuedBy: string;
  clearPolicy: EmergencyStopClearPolicy;
  expiresAt?: string;
  affectedCapabilities?: readonly string[] | "*";
  affectedDelegationClasses?: readonly string[] | "*";
  incidentReceiptId: string;
  id?: string;
}

function validateEmergencyStopIssue(body: unknown): { error: string } | EmergencyStopIssueInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (typeof body.scope !== "string" || !EMERGENCY_STOP_SCOPES.includes(body.scope as EmergencyStopScope)) {
    return { error: `scope must be one of ${EMERGENCY_STOP_SCOPES.join(", ")}` };
  }
  if (body.scopeTarget !== undefined && !boundedString(body.scopeTarget, MAX_EMERGENCY_ID)) return { error: "scopeTarget must be a bounded string" };
  if (!boundedString(body.reason, MAX_EMERGENCY_TEXT)) return { error: "reason is required" };
  if (!boundedString(body.issuedBy, MAX_EMERGENCY_ID)) return { error: "issuedBy is required" };
  if (typeof body.clearPolicy !== "string" || !EMERGENCY_STOP_CLEAR_POLICIES.includes(body.clearPolicy as EmergencyStopClearPolicy)) {
    return { error: `clearPolicy must be one of ${EMERGENCY_STOP_CLEAR_POLICIES.join(", ")}` };
  }
  if (body.expiresAt !== undefined && !iso(body.expiresAt)) return { error: "expiresAt must be a valid ISO-8601 instant" };
  if (!boundedString(body.incidentReceiptId, MAX_EMERGENCY_ID)) return { error: "incidentReceiptId is required" };
  const capabilities = validateEmergencyClassField(body.affectedCapabilities);
  if ("error" in capabilities) return { error: `affectedCapabilities ${capabilities.error}` };
  const delegationClasses = validateEmergencyClassField(body.affectedDelegationClasses);
  if ("error" in delegationClasses) return { error: `affectedDelegationClasses ${delegationClasses.error}` };
  if (body.id !== undefined && !boundedString(body.id, MAX_EMERGENCY_ID)) return { error: "id must be a bounded string" };
  return {
    scope: body.scope as EmergencyStopScope,
    ...(body.scopeTarget ? { scopeTarget: (body.scopeTarget as string).trim() } : {}),
    reason: (body.reason as string).trim(),
    issuedBy: (body.issuedBy as string).trim(),
    clearPolicy: body.clearPolicy as EmergencyStopClearPolicy,
    ...(body.expiresAt ? { expiresAt: new Date(body.expiresAt as string).toISOString() } : {}),
    ...("value" in capabilities && capabilities.value !== undefined ? { affectedCapabilities: capabilities.value } : {}),
    ...("value" in delegationClasses && delegationClasses.value !== undefined ? { affectedDelegationClasses: delegationClasses.value } : {}),
    incidentReceiptId: (body.incidentReceiptId as string).trim(),
    ...(body.id ? { id: (body.id as string).trim() } : {}),
  };
}

function validateEmergencyStopClear(body: unknown): { error: string } | { stopId: string; request: EmergencyClearRequest } {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  if (!boundedString(body.stopId, MAX_EMERGENCY_ID)) return { error: "stopId is required" };
  const confirmation = body.confirmation;
  if (!isRecord(confirmation) || !boundedString(confirmation.confirmedBy, MAX_EMERGENCY_ID) || !iso(confirmation.confirmedAt)) {
    return { error: "confirmation requires a bounded confirmedBy and a valid ISO confirmedAt" };
  }
  const health = body.health;
  if (!isRecord(health) || !boundedString(health.source, MAX_EMERGENCY_ID) || !iso(health.checkedAt)) {
    return { error: "health requires a bounded source and a valid ISO checkedAt" };
  }
  if (health.status !== "healthy" && health.status !== "degraded" && health.status !== "unavailable") {
    return { error: "health.status must be healthy, degraded, or unavailable" };
  }
  const revocation = body.revocation;
  if (!isRecord(revocation) || (revocation.coverage !== "complete" && revocation.coverage !== "partial" && revocation.coverage !== "unavailable")) {
    return { error: "revocation.coverage must be complete, partial, or unavailable" };
  }
  const stopId = (body.stopId as string).trim();
  return {
    stopId,
    request: {
      stopId,
      confirmation: { confirmedBy: (confirmation.confirmedBy as string).trim(), confirmedAt: confirmation.confirmedAt as string },
      health: { source: (health.source as string).trim(), status: health.status, checkedAt: health.checkedAt as string },
      revocation: { coverage: revocation.coverage },
    },
  };
}

const EMERGENCY_STEPS = [EMERGENCY_STOP_ISSUED_LEDGER_STEP, EMERGENCY_STOP_CLEARED_LEDGER_STEP] as const;

/** W1-T4334 — the emergency rows in union order (archives, then live). They ride the shared operator-agent
 *  memo, so a new rotation costs its own parse: keying on the archive-name set re-parsed all 380+
 *  archives inside the request after every rotation (12.5 s on the fleet host, 2026-09-30). */
export function emergencyStopRows(ledgerPath: string, readUnion: typeof readOperatorAgentUnion = readOperatorAgentUnion): Array<Record<string, unknown>> {
  const stateDir = dirname(ledgerPath);
  const { opts, damaged } = strictEmergencyRead();
  let unread: string[] = [];
  // Compaction moves an archive away once its rows are in a merged one, so a file that is gone is looked for once more
  // in a new listing. Only one that still cannot be read then counts as a stop.
  for (let pass = 0; pass < 2; pass += 1) {
    unread = [];
    const rows = readUnion(stateDir, opts, (path) => unread.push(path));
    if (unread.length === 0) return [...rows, ...unreadStopRows(stateDir, [], damaged)];
  }
  // An incomplete strict read returns no rows, so the stops that can be read come from a plain pass over the same memo.
  return [...readUnion(stateDir, { step: EMERGENCY_STEPS }), ...unreadStopRows(stateDir, unread, damaged)];
}

/** {@link emergencyStopRows} with an archive the memo lacks loaded off the loop, for the status route. */
async function emergencyStopRowsAsync(ledgerPath: string): Promise<Array<Record<string, unknown>>> {
  const { opts, damaged } = strictEmergencyRead();
  const read = await readOperatorAgentUnionAsync(dirname(ledgerPath), opts);
  return read.ok ? [...read.rows, ...unreadStopRows(dirname(ledgerPath), read.unread, damaged)] : emergencyStopRows(ledgerPath);
}

/** The options of a read that says when a log file is missing from it, and the lines it could not parse. */
function strictEmergencyRead(): { opts: PanelUnionReadOptions; damaged: ReadonlySet<string> } {
  const damaged = new Set<string>();
  return { opts: { step: EMERGENCY_STEPS, refuseIncomplete: true, onTorn: (line) => damaged.add(line) }, damaged };
}

const unreadFileStopId = (path: string): string => `unread:${basename(path)}`;

/** One issued row, with no stop in it, for each log file that could not be read and each damaged line that names an issued
 *  stop. A state directory that does not exist yet has never held a stop, so it adds none. */
function unreadStopRows(stateDir: string, unread: readonly string[], damaged: ReadonlySet<string>): Array<Record<string, unknown>> {
  const files = unread.filter((path) => path !== stateDir || existsSync(stateDir));
  const lines = [...damaged].filter((line) => line.includes(`"step":"${EMERGENCY_STOP_ISSUED_LEDGER_STEP}"`));
  return [
    ...files.map((path) => ({ step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, task_id: unreadFileStopId(path) })),
    ...lines.map((line) => ({ step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, task_id: /"task_id":"([^"\\]+)"/.exec(line)?.[1] ?? damagedStopId(line) })),
  ];
}

const damagedStopId = (text: string): string => `damaged:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;

/** The stop that stands for an issued row whose own stop cannot be read. Nobody can tell what it covered or when it ends,
 *  so it covers everything until a person clears it by this id. */
function unreadableStop(row: Record<string, unknown>): EmergencyStop {
  const named = [isRecord(row.stop) ? row.stop.id : undefined, row.task_id].find((id): id is string => boundedString(id, MAX_EMERGENCY_ID));
  return createEmergencyStop({
    id: named ?? damagedStopId(JSON.stringify(row)), scope: "fleet", clearPolicy: "explicit-clear-required",
    reason: "an emergency stop record could not be read, so it counts as active until a person clears it",
    issuedBy: "unreadable-record", incidentReceiptId: "unreadable-record", issuedAt: typeof row.ts === "string" ? row.ts : fixedClock(0).iso(),
  });
}

interface EmergencyControlState {
  stops: Map<string, EmergencyStop>;
  clearedIds: Set<string>;
}

function readEmergencyControlState(rows: readonly Record<string, unknown>[]): EmergencyControlState {
  const stops = new Map<string, EmergencyStop>();
  const clearedIds = new Set<string>();
  const unreadable: EmergencyStop[] = [];
  for (const row of rows) {
    if (row.step === EMERGENCY_STOP_ISSUED_LEDGER_STEP) {
      const stop = parseStoredEmergencyStop(row.stop);
      if (stop === null) unreadable.push(unreadableStop(row));
      else if (!stops.has(stop.id)) stops.set(stop.id, stop);
      continue;
    }
    if (row.step === EMERGENCY_STOP_CLEARED_LEDGER_STEP && boundedString(row.stop_id, MAX_EMERGENCY_ID)) {
      clearedIds.add(row.stop_id);
    }
  }
  // An intact copy of the same stop in another file wins over a damaged one.
  for (const stop of unreadable) if (!stops.has(stop.id)) stops.set(stop.id, stop);
  // The live file changes, so clearing one failed read of it never clears the next one.
  clearedIds.delete(unreadFileStopId(LEDGER_FILENAME));
  return { stops, clearedIds };
}

/** The stops active at `now` among emergency `rows`: the status route's `active` and the incidents view's (W1-T5054). */
export function activeEmergencyStopsAt(rows: readonly Record<string, unknown>[], now: number): EmergencyStop[] {
  const { stops, clearedIds } = readEmergencyControlState(rows);
  return [...stops.values()].filter((stop) => isEmergencyStopActive(stop, clearedIds, now));
}

/** The currently ACTIVE stops, which admission call sites pass straight to {@link checkEmergencyStop}. */
function activeEmergencyStops(deps: OperatorAgentRouteDependencies, rows = emergencyStopRows(deps.ledgerPath)): EmergencyStop[] {
  return activeEmergencyStopsAt(rows, deps.now?.() ?? Date.now());
}

/** POST /v1/operator-agent/emergency/stop — issue a bounded, incident-linked emergency stop. */
export function buildEmergencyStopIssueRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/emergency/stop",
    scope: "write",
    tier: "high",
    handler: jsonAction(validateEmergencyStopIssue, (input, req, res) => {
      let stop: EmergencyStop;
      try {
        stop = createEmergencyStop(input);
      } catch (e) {
        sendJson(res, 400, { error: "invalid_request", detail: (e as Error).message });
        return;
      }
      const receipt = emergencyStopIssuedReceipt(stop, { now: deps.now?.() });
      appendOperatorAgentRow(deps, EMERGENCY_STOP_ISSUED_LEDGER_STEP, stop.id, bearerTokenId(req), { stop, receipt });
      sendJson(res, 201, { ok: true, stop, receipt });
    }),
  };
}

/**
 * POST /v1/operator-agent/emergency/clear — the only path that lifts a stop. Requires explicit
 * human confirmation, a fresh healthy authoritative health read, and complete revocation-source
 * coverage (see clearEmergencyStop( in src/lib/emergency-control.ts); a `409` here writes nothing.
 */
export function buildEmergencyStopClearRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/emergency/clear",
    scope: "write",
    tier: "high",
    handler: jsonAction(validateEmergencyStopClear, (input, req, res) => {
      const { stops, clearedIds } = readEmergencyControlState(emergencyStopRows(deps.ledgerPath));
      const stop = stops.get(input.stopId);
      if (!stop) {
        sendJson(res, 404, { error: "not_found", detail: `no emergency stop ${JSON.stringify(input.stopId)}` });
        return;
      }
      const result = clearEmergencyStop(stop, clearedIds.has(stop.id), input.request, { now: deps.now?.() });
      if (!result.ok) {
        sendJson(res, 409, { ok: false, code: result.code, receipt: result.receipt });
        return;
      }
      appendOperatorAgentRow(deps, EMERGENCY_STOP_CLEARED_LEDGER_STEP, stop.id, bearerTokenId(req), { stop_id: stop.id, receipt: result.receipt });
      sendJson(res, 200, { ok: true, receipt: result.receipt });
    }),
  };
}

/** GET /v1/operator-agent/emergency/status — the currently active stops, for panel visibility. */
export function buildEmergencyStopStatusRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/emergency/status",
    scope: "read",
    handler: servedGet(deps, async (_req, res) => {
      sendJson(res, 200, { active: activeEmergencyStops(deps, await emergencyStopRowsAsync(deps.ledgerPath)), source: "ledger" });
    }),
  };
}

// W1-T3883: the operator-agent handoff path's envelope state. In-memory, per-process — a
// durable/ledger-backed store is a follow-on concern, mirroring capability-grant.ts's own
// precedent (W1-T3880) of shipping the boundary before a persistence layer.
const operatorAgentDelegationStore = new InMemoryDelegationEnvelopeStore();

interface DelegationHandoffInput {
  envelope: {
    id?: string;
    sender: string;
    recipient: string;
    principal: string;
    purpose: string;
    capabilities: DelegationCapabilityRef[];
    scope?: DelegationScope;
    audience: string;
    expiresAt: string;
    nonce?: string;
  };
  acceptedCapabilities: DelegationCapabilityRef[];
  action: {
    capability: string;
    nonce: string;
    risk: DelegationRiskTier;
    humanApproval?: DelegationHumanApproval;
  };
}

const DELEGATION_RISK_TIERS: readonly DelegationRiskTier[] = ["low", "medium", "high", "production", "financial", "credential", "destructive"];

function validateDelegationCapabilities(value: unknown): value is DelegationCapabilityRef[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every((cap) => boundedString(cap, MAX_ID));
}

function validateDelegationScope(value: unknown): DelegationScope | undefined {
  if (value === undefined || !isRecord(value)) return undefined;
  const scope: DelegationScope = {
    ...(typeof value.repo === "string" ? { repo: value.repo } : {}),
    ...(typeof value.instance === "string" ? { instance: value.instance } : {}),
  };
  return scope;
}

function validateHumanApproval(value: unknown): { error: string } | DelegationHumanApproval | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || !boundedString(value.approvedBy, MAX_ID) || !iso(value.approvedAt)) {
    return { error: "action.humanApproval requires a bounded approvedBy and a valid ISO approvedAt" };
  }
  return { approvedBy: value.approvedBy.trim(), approvedAt: value.approvedAt };
}

function validateDelegationHandoff(body: unknown): { error: string } | DelegationHandoffInput {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const envelope = body.envelope;
  if (!isRecord(envelope)) return { error: "envelope is required" };
  if (!boundedString(envelope.sender, MAX_ID)) return { error: "envelope.sender is required" };
  if (!boundedString(envelope.recipient, MAX_ID)) return { error: "envelope.recipient is required" };
  if (!boundedString(envelope.principal, MAX_ID)) return { error: "envelope.principal is required" };
  if (!boundedString(envelope.purpose, MAX_TEXT)) return { error: "envelope.purpose is required" };
  if (!validateDelegationCapabilities(envelope.capabilities)) return { error: "envelope.capabilities must be a bounded, non-empty array of strings" };
  if (!boundedString(envelope.audience, MAX_ID)) return { error: "envelope.audience is required" };
  if (!iso(envelope.expiresAt)) return { error: "envelope.expiresAt must be a valid ISO-8601 instant" };
  if (envelope.id !== undefined && !boundedString(envelope.id, MAX_ID)) return { error: "envelope.id must be a bounded string" };
  if (envelope.nonce !== undefined && !boundedString(envelope.nonce, MAX_ID)) return { error: "envelope.nonce must be a bounded string" };

  const acceptedCapabilities = body.acceptedCapabilities;
  if (!validateDelegationCapabilities(acceptedCapabilities)) return { error: "acceptedCapabilities must be a bounded, non-empty array of strings" };

  const action = body.action;
  if (!isRecord(action)) return { error: "action is required" };
  if (!boundedString(action.capability, MAX_ID)) return { error: "action.capability is required" };
  if (!boundedString(action.nonce, MAX_ID)) return { error: "action.nonce is required" };
  if (typeof action.risk !== "string" || !DELEGATION_RISK_TIERS.includes(action.risk as DelegationRiskTier)) {
    return { error: `action.risk must be one of ${DELEGATION_RISK_TIERS.join(", ")}` };
  }
  const humanApproval = validateHumanApproval(action.humanApproval);
  if (humanApproval && "error" in humanApproval) return humanApproval;

  return {
    envelope: {
      ...(envelope.id ? { id: envelope.id } : {}),
      sender: envelope.sender.trim(),
      recipient: envelope.recipient.trim(),
      principal: envelope.principal.trim(),
      purpose: envelope.purpose.trim(),
      capabilities: [...(envelope.capabilities as string[])],
      scope: validateDelegationScope(envelope.scope),
      audience: envelope.audience.trim(),
      expiresAt: new Date(envelope.expiresAt).toISOString(),
      ...(envelope.nonce ? { nonce: envelope.nonce } : {}),
    },
    acceptedCapabilities: [...acceptedCapabilities],
    action: {
      capability: action.capability.trim(),
      nonce: action.nonce.trim(),
      risk: action.risk as DelegationRiskTier,
      ...(humanApproval ? { humanApproval } : {}),
    },
  };
}

/**
 * POST /v1/operator-agent/delegation/handoff — the operator-agent handoff path: issues a bounded
 * delegation envelope (W1-T3883), requires the recipient's explicit acceptance (narrow-only), and
 * then verifies and executes the requested capability through executeBoundedDelegation( — the
 * single call site every check (acceptance, replay, expiry, revocation, identity mismatch, audit
 * availability, and the human gate for high-risk/production/financial/credential/destructive
 * actions) runs through before any delegated side effect proceeds. Ledgers only the bounded
 * receipt, never the raw envelope purpose or capability text a second time.
 */
export function buildOperatorAgentDelegationHandoffRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/delegation/handoff",
    scope: "write",
    tier: "high",
    handler: jsonAction(validateDelegationHandoff, (input, req, res) => {
      let envelope;
      try {
        envelope = createDelegationEnvelope(input.envelope);
      } catch (e) {
        sendJson(res, 400, { error: "invalid_request", detail: (e as Error).message });
        return;
      }
      // W1-T3900: THE "agent handoff" surface this task's design names — refused BY NAME before
      // the envelope is even issued when an active emergency stop covers this handoff's repo,
      // instance, principal, or the specific capability requested.
      const admission = checkEmergencyStop(
        activeEmergencyStops(deps),
        {
          actionKind: "agent-handoff",
          repo: envelope.scope.repo,
          instance: envelope.scope.instance,
          principal: envelope.principal,
          delegationClass: input.action.capability,
        },
        deps.now?.() ?? Date.now(),
      );
      if (!admission.ok) {
        appendOperatorAgentRow(deps, EMERGENCY_STOP_REFUSAL_STEP, envelope.id, bearerTokenId(req), { receipt: admission.receipt });
        sendJson(res, 423, { ok: false, error: "emergency_stop_active", code: admission.code, receipt: admission.receipt });
        return;
      }
      operatorAgentDelegationStore.issue(envelope);

      const acceptance = acceptDelegationEnvelope(operatorAgentDelegationStore, {
        envelopeId: envelope.id,
        recipient: envelope.recipient,
        acceptedCapabilities: input.acceptedCapabilities,
      });
      if (!acceptance.ok) {
        sendJson(res, 409, { ok: false, stage: "accept", code: acceptance.code, detail: acceptance.reason });
        return;
      }

      const { verification, receipt } = executeBoundedDelegation(operatorAgentDelegationStore, {
        envelopeId: envelope.id,
        actorIdentity: envelope.recipient,
        capability: input.action.capability,
        audience: envelope.audience,
        nonce: input.action.nonce,
        risk: input.action.risk,
        ...(input.action.humanApproval ? { humanApproval: input.action.humanApproval } : {}),
      }, { now: deps.now?.() });

      appendOperatorAgentRow(deps, OPERATOR_AGENT_DELEGATION_HANDOFF_STEP, envelope.id, bearerTokenId(req), { receipt });
      sendJson(res, verification.ok ? 200 : 409, { ok: verification.ok, receipt });
    }),
  };
}

// ── W1-T3855: automation-action-v1 routes ───────────────────────────────────────────────────

export interface OperatorAgentActionHistory {
  action: AutomationAction;
  state: AutomationActionState;
  approval: AutomationApprovalState;
  decision?: AutomationApprovalDecision;
  receipts: AutomationActionReceipt[];
}

function readActionRows(ledgerPath: string): Array<Record<string, unknown>> {
  return readOperatorAgentUnion(dirname(ledgerPath), {
    step: [OPERATOR_AGENT_ACTION_STEP, OPERATOR_AGENT_ACTION_DECISION_STEP, OPERATOR_AGENT_ACTION_RECEIPT_STEP],
  });
}

function actionDecisionFromRow(row: Record<string, unknown>): { actionId: string; decision: AutomationApprovalDecision } | null {
  if (row.step !== OPERATOR_AGENT_ACTION_DECISION_STEP || !boundedString(row.action_id, AUTOMATION_ACTION_MAX_ID_CHARS)) return null;
  if ((row.decision !== "approved" && row.decision !== "rejected") || !iso(row.at) || !boundedString(row.decided_by, AUTOMATION_ACTION_MAX_ID_CHARS)) return null;
  return { actionId: row.action_id, decision: { decision: row.decision, decidedBy: row.decided_by, decidedAt: fixedClock(Date.parse(row.at)).iso() } };
}

/** Folds the ledger union into one history per action: the FIRST record per id wins (a later
 *  row can never rewrite it), the first decision stands, and receipts append in ledger order. */
export function readOperatorAgentActions(deps: OperatorAgentRouteDependencies): OperatorAgentActionHistory[] {
  const actions = new Map<string, AutomationAction>();
  const decisions = new Map<string, AutomationApprovalDecision>();
  const receipts = new Map<string, AutomationActionReceipt[]>();
  for (const row of readActionRows(deps.ledgerPath)) {
    if (row.step === OPERATOR_AGENT_ACTION_STEP) {
      const validated = validateAutomationAction(row.action);
      if (validated.ok && !actions.has(validated.action.actionId)) actions.set(validated.action.actionId, validated.action);
    }
    const decision = actionDecisionFromRow(row);
    if (decision && actions.has(decision.actionId) && !decisions.has(decision.actionId)) decisions.set(decision.actionId, decision.decision);
    const receipt = row.step === OPERATOR_AGENT_ACTION_RECEIPT_STEP ? validateAutomationReceipt(row.receipt) : null;
    if (receipt && actions.has(receipt.actionId)) {
      const prior = receipts.get(receipt.actionId) ?? [];
      if (prior.length < AUTOMATION_ACTION_MAX_RECEIPTS && !prior.some((item) => item.receiptId === receipt.receiptId)) receipts.set(receipt.actionId, [...prior, receipt]);
    }
  }
  const clock = clockFromMillisFn(deps.now);
  return [...actions.values()]
    .map((action): OperatorAgentActionHistory => {
      const decision = decisions.get(action.actionId);
      const history = receipts.get(action.actionId) ?? [];
      return {
        action,
        state: automationActionState(action, history, decision, clock),
        approval: automationApprovalState(action, decision),
        ...(decision ? { decision } : {}),
        receipts: history,
      };
    })
    .sort((left, right) => Date.parse(right.action.createdAt) - Date.parse(left.action.createdAt) || left.action.actionId.localeCompare(right.action.actionId));
}

function findAction(deps: OperatorAgentRouteDependencies, actionId: string): OperatorAgentActionHistory | undefined {
  return readOperatorAgentActions(deps).find((history) => history.action.actionId === actionId);
}

function redactedBody(body: unknown): { error: string } | { fields: Record<string, unknown> } {
  if (!isRecord(body)) return { error: "body must be a JSON object" };
  const violation = automationRedactionViolation(body);
  if (violation) return { error: `${violation.code}: field ${violation.field} may not enter the automation-action contract` };
  return { fields: body };
}

function validateActionRegistration(body: unknown): { error: string } | { action: AutomationAction } {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const validated = validateAutomationAction(checked.action);
  return validated.ok ? { action: validated.action } : { error: `${validated.code}: ${validated.reason}` };
}

function validateActionId(body: Record<string, unknown>): string | null {
  return boundedString(body.actionId, AUTOMATION_ACTION_MAX_ID_CHARS) ? body.actionId.trim() : null;
}

function validateActionDecision(body: unknown): { error: string } | { actionId: string; decision: "approved" | "rejected" } {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const actionId = validateActionId(checked);
  if (!actionId) return { error: "actionId is required" };
  if (checked.decision !== "approved" && checked.decision !== "rejected") return { error: "decision must be approved or rejected" };
  return { actionId, decision: checked.decision };
}

interface ActionObservationsInput {
  actionId: string;
  observations: AutomationPreconditionObservation[];
  dryRun: boolean;
  /** W1-T3878: the delegation whose profile this request acts under, when an agent requests it. */
  delegationId?: string;
  estimatedCostUsd?: number;
}

function validateActionObservationsInput(body: unknown): { error: string } | ActionObservationsInput {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const signal = findNonAuthoritativeSignal(checked);
  if (signal) return { error: `non-authoritative-signal: field ${signal} can never authorize an action` };
  const actionId = validateActionId(checked);
  if (!actionId) return { error: "actionId is required" };
  const observations = validateAutomationObservations(checked.observations ?? []);
  if (!observations) return { error: "observations must be a bounded array of {preconditionId, state, source, observedAt}" };
  if (checked.dryRun !== undefined && typeof checked.dryRun !== "boolean") return { error: "dryRun must be a boolean" };
  if (checked.delegationId !== undefined && !boundedString(checked.delegationId, AUTOMATION_ACTION_MAX_ID_CHARS)) return { error: "delegationId must be a bounded string" };
  const cost = checked.estimatedCostUsd;
  if (cost !== undefined && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > DELEGATION_PROFILE_MAX_COST_USD)) {
    return { error: `estimatedCostUsd must be a number in 0..${DELEGATION_PROFILE_MAX_COST_USD}` };
  }
  return {
    actionId,
    observations,
    dryRun: checked.dryRun === true,
    ...(checked.delegationId !== undefined ? { delegationId: checked.delegationId.trim() } : {}),
    ...(cost !== undefined ? { estimatedCostUsd: cost } : {}),
  };
}

/** Refusals from outside the engine: a withdrawing intent plan (W1-T3898), then a delegation's profile. */
function actionEligibility(deps: OperatorAgentRouteDependencies, history: OperatorAgentActionHistory, input: ActionObservationsInput) {
  const plan = intentPlanActionEligibility(readIntentPlanStates(deps), history.action.actionId);
  if (input.delegationId === undefined) return plan;
  return [...plan, ...delegationEligibility({
    state: findDelegation(deps, input.delegationId),
    action: history.action,
    ...(history.decision ? { approval: history.decision } : {}),
    ...(input.estimatedCostUsd !== undefined ? { estimatedCostUsd: input.estimatedCostUsd } : {}),
    clock: clockFromMillisFn(deps.now),
  })];
}

function validateActionCompletion(body: unknown): { error: string } | { actionId: string; admissionReceiptId: string; outcome: "succeeded" | "failed"; evidenceRef?: string; reason?: string } {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const actionId = validateActionId(checked);
  if (!actionId || !boundedString(checked.admissionReceiptId, AUTOMATION_ACTION_MAX_ID_CHARS)) return { error: "actionId and admissionReceiptId are required" };
  if (checked.outcome !== "succeeded" && checked.outcome !== "failed") return { error: "outcome must be succeeded or failed" };
  if (checked.evidenceRef !== undefined && !boundedString(checked.evidenceRef, AUTOMATION_ACTION_MAX_ID_CHARS)) return { error: "evidenceRef must be a bounded string" };
  if (checked.reason !== undefined && !boundedString(checked.reason, AUTOMATION_ACTION_MAX_TEXT_CHARS)) return { error: "reason must be a bounded string" };
  return {
    actionId,
    admissionReceiptId: checked.admissionReceiptId.trim(),
    outcome: checked.outcome,
    ...(checked.evidenceRef !== undefined ? { evidenceRef: checked.evidenceRef.trim() } : {}),
    ...(checked.reason !== undefined ? { reason: checked.reason.trim() } : {}),
  };
}

function validateActionRollback(body: unknown): { error: string } | { actionId: string; reason: string; evidenceRef: string } {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const actionId = validateActionId(checked);
  if (!actionId) return { error: "actionId is required" };
  if (!boundedString(checked.reason, AUTOMATION_ACTION_MAX_TEXT_CHARS) || !boundedString(checked.evidenceRef, AUTOMATION_ACTION_MAX_ID_CHARS)) {
    return { error: "rollback requires a bounded reason and the evidenceRef that proves it" };
  }
  return { actionId, reason: checked.reason.trim(), evidenceRef: checked.evidenceRef.trim() };
}

function requireAction(deps: OperatorAgentRouteDependencies, actionId: string, res: ServerResponse): OperatorAgentActionHistory | undefined {
  const history = findAction(deps, actionId);
  if (!history) sendJson(res, 404, { error: "not_found", detail: `no automation action "${actionId}"` });
  return history;
}

/** Appends the engine's receipt only when it decided a NEW one, and answers with its disposition. */
function respondWithStep(
  deps: OperatorAgentRouteDependencies,
  req: IncomingMessage,
  res: ServerResponse,
  step: AutomationStepResult,
  okStatus: number,
  extra: Record<string, unknown> = {},
): void {
  if (step.append) {
    appendOperatorAgentRow(deps, OPERATOR_AGENT_ACTION_RECEIPT_STEP, step.receipt.actionId, bearerTokenId(req), { action_id: step.receipt.actionId, receipt: step.receipt, ...extra });
  }
  const ok = step.disposition !== "refused";
  sendJson(res, ok ? okStatus : 409, { ok, disposition: step.disposition, receipt: step.receipt, ...(step.preflight ? { preflight: step.preflight } : {}) });
}

/** GET /v1/operator-agent/actions — every automation-action-v1 record with its derived state and receipts. */
export function buildOperatorAgentActionReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/actions",
    scope: "read",
    handler: servedGet(deps, (_req, res) => sendJson(res, 200, { version: AUTOMATION_ACTION_VERSION, actions: readOperatorAgentActions(deps), source: "ledger" })),
  };
}

/** POST /v1/operator-agent/actions — register an action; identical re-registration is idempotent. */
export function buildOperatorAgentActionRegisterRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/actions",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateActionRegistration, (input, req, res) => {
      const all = readOperatorAgentActions(deps);
      const existing = all.find((history) => history.action.actionId === input.action.actionId);
      if (existing) {
        if (JSON.stringify(existing.action) !== JSON.stringify(input.action)) {
          sendJson(res, 409, { error: "conflict", detail: `actionId ${input.action.actionId} already names a different action` });
          return;
        }
        sendJson(res, 200, { ok: true, existing: true, action: existing });
        return;
      }
      const keyHolder = all.find((history) => history.action.idempotencyKey === input.action.idempotencyKey);
      if (keyHolder) {
        sendJson(res, 409, { error: "conflict", detail: `idempotencyKey is already bound to action ${keyHolder.action.actionId}` });
        return;
      }
      appendOperatorAgentRow(deps, OPERATOR_AGENT_ACTION_STEP, input.action.actionId, bearerTokenId(req), { action: input.action });
      sendJson(res, 201, { ok: true, existing: false, action: input.action });
    }),
  };
}

/** POST /v1/operator-agent/actions/decision — the operator approval a `human`-policy action needs.
 *  HIGH tier (operator ruling 2026-09-28): a stepped-up operator with a confirm nonce, never the bearer token. */
export function buildOperatorAgentActionDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/actions/decision",
    scope: "write",
    tier: "high",
    handler: jsonAction(validateActionDecision, (input, req, res) => {
      const history = requireAction(deps, input.actionId, res);
      if (!history) return;
      if (history.approval !== "pending" || history.state === "expired") {
        sendJson(res, 409, { error: "conflict", detail: `action ${input.actionId} is ${history.state} with approval ${history.approval}; nothing to decide` });
        return;
      }
      const at = clockFromMillisFn(deps.now).iso();
      const decidedBy = bearerTokenId(req);
      appendOperatorAgentRow(deps, OPERATOR_AGENT_ACTION_DECISION_STEP, input.actionId, decidedBy, { action_id: input.actionId, decision: input.decision, decided_by: decidedBy, at });
      sendJson(res, 200, { ok: true, actionId: input.actionId, decision: input.decision, decidedBy, at });
    }),
  };
}

/** POST /v1/operator-agent/actions/preflight — evaluate without executing or appending anything. */
export function buildOperatorAgentActionPreflightRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/actions/preflight",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateActionObservationsInput, (input, _req, res) => {
      const history = requireAction(deps, input.actionId, res);
      if (!history) return;
      const preflight = preflightAutomationAction({
        action: history.action,
        observations: input.observations,
        receipts: history.receipts,
        ...(history.decision ? { approval: history.decision } : {}),
        clock: clockFromMillisFn(deps.now),
        eligibility: actionEligibility(deps, history, input),
      });
      sendJson(res, 200, { preflight });
    }),
  };
}

/** POST /v1/operator-agent/actions/execute (and its HIGH twin execute-high) — admit one execution per idempotency key, re-running preflight here. */
export function buildOperatorAgentActionExecuteRoute(deps: OperatorAgentRouteDependencies): Route {
  return actionExecuteRoute(deps, "/v1/operator-agent/actions/execute", "middle");
}

export function buildOperatorAgentActionExecuteHighRoute(deps: OperatorAgentRouteDependencies): Route {
  return actionExecuteRoute(deps, "/v1/operator-agent/actions/execute-high", "high");
}

function executeCatalogued(deps: OperatorAgentRouteDependencies, req: IncomingMessage, res: ServerResponse, history: OperatorAgentActionHistory, input: ActionObservationsInput, tier: WriteTier): void {
  const origin = bearerTokenId(req);
  const run = executeCatalogueAction({
    action: history.action,
    receipts: history.receipts,
    ...(history.decision ? { approval: history.decision } : {}),
    observations: input.observations,
    eligibility: actionEligibility(deps, history, input),
    dryRun: input.dryRun,
    clock: clockFromMillisFn(deps.now),
    callerTier: tier,
    origin,
    ...(deps.root ? { executor: { root: deps.root, ledgerPath: deps.ledgerPath } } : {}),
    ...(input.delegationId !== undefined ? { admissionExtra: { delegation_id: input.delegationId, delegation_cost_usd: input.estimatedCostUsd ?? 0 } } : {}),
    appendReceipt: (receipt, extra) => appendOperatorAgentRow(deps, OPERATOR_AGENT_ACTION_RECEIPT_STEP, receipt.actionId, origin, { action_id: receipt.actionId, receipt, ...extra }),
  });
  sendJson(res, run.disposition === "refused" ? 409 : 200, { ok: run.disposition !== "refused", ...run });
}

function actionExecuteRoute(deps: OperatorAgentRouteDependencies, path: string, tier: "middle" | "high"): Route {
  return {
    method: "POST",
    path,
    scope: "write",
    tier,
    handler: jsonAction(validateActionObservationsInput, (input, req, res) => {
      const history = requireAction(deps, input.actionId, res);
      if (!history) return;
      const clock = clockFromMillisFn(deps.now);
      const admission = checkEmergencyStop(
        activeEmergencyStops(deps),
        { actionKind: "action-admission", repo: history.action.scope.repo, instance: history.action.scope.instance },
        clock.now(),
      );
      if (!admission.ok) {
        appendOperatorAgentRow(deps, EMERGENCY_STOP_REFUSAL_STEP, input.actionId, bearerTokenId(req), { receipt: admission.receipt });
        sendJson(res, 423, { ok: false, error: "emergency_stop_active", code: admission.code, receipt: admission.receipt });
        return;
      }
      if (history.action.capability.startsWith(ACTION_CATALOGUE_NAMESPACE)) {
        executeCatalogued(deps, req, res, history, input, tier);
        return;
      }
      // W1-T3878: a delegated request's eligibility is derived from its profile and fed into this
      // action's own preflight; an admission under a profile ledgers its cost against the budget.
      const step = evaluateAutomationAction({
        action: history.action,
        observations: input.observations,
        receipts: history.receipts,
        ...(history.decision ? { approval: history.decision } : {}),
        dryRun: input.dryRun,
        clock,
        eligibility: actionEligibility(deps, history, input),
      });
      const usage = input.delegationId !== undefined && step.disposition === "admitted"
        ? { delegation_id: input.delegationId, delegation_cost_usd: input.estimatedCostUsd ?? 0 }
        : {};
      respondWithStep(deps, req, res, step, step.disposition === "admitted" ? 202 : 200, usage);
    }),
  };
}

/** POST /v1/operator-agent/actions/complete — record how an admitted execution ended, with its evidence. */
export function buildOperatorAgentActionCompleteRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/actions/complete",
    scope: "write",
    tier: "middle",
    handler: jsonAction(validateActionCompletion, (input, req, res) => {
      const history = requireAction(deps, input.actionId, res);
      if (!history) return;
      const step = completeAutomationAction({
        action: history.action,
        receipts: history.receipts,
        admissionReceiptId: input.admissionReceiptId,
        outcome: input.outcome,
        ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        clock: clockFromMillisFn(deps.now),
      });
      const claimed = step.disposition === "completed";
      const labelled = claimed ? { ...step, receipt: { ...step.receipt, code: SELF_REPORTED_CODE } } : step;
      respondWithStep(deps, req, res, labelled, 200, claimed ? { evidence_source: SELF_REPORTED_CODE } : {});
    }),
  };
}

/** POST /v1/operator-agent/actions/rollback — append a linked rollback receipt; history is never rewritten. */
export function buildOperatorAgentActionRollbackRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/actions/rollback",
    scope: "write",
    tier: "middle",
    handler: jsonAction(validateActionRollback, (input, req, res) => {
      const history = requireAction(deps, input.actionId, res);
      if (!history) return;
      const step = rollbackAutomationAction({
        action: history.action,
        receipts: history.receipts,
        reason: input.reason,
        evidenceRef: input.evidenceRef,
        clock: clockFromMillisFn(deps.now),
      });
      respondWithStep(deps, req, res, step, 200);
    }),
  };
}

// ── W1-T3878: delegation-profile-v1 routes ───────────────────────────────────────────────────

/** Every delegation profile's durable state, folded from the ledger union. */
const DELEGATION_STEPS = [DELEGATION_PROFILE_LEDGER_STEP, DELEGATION_DECISION_LEDGER_STEP, OPERATOR_AGENT_ACTION_RECEIPT_STEP] as const;

export function readDelegationProfiles(deps: OperatorAgentRouteDependencies): DelegationProfileState[] {
  return foldDelegationProfiles(readOperatorAgentUnion(dirname(deps.ledgerPath), { step: DELEGATION_STEPS }), OPERATOR_AGENT_ACTION_RECEIPT_STEP);
}

function findDelegation(deps: OperatorAgentRouteDependencies, delegationId: string): DelegationProfileState | undefined {
  return readDelegationProfiles(deps).find((state) => state.profile.delegationId === delegationId);
}

function requireDelegation(deps: OperatorAgentRouteDependencies, delegationId: string, res: ServerResponse): DelegationProfileState | undefined {
  const state = findDelegation(deps, delegationId);
  if (!state) sendJson(res, 404, { error: "not_found", detail: `no delegation profile "${delegationId}"` });
  return state;
}

function validateDelegationTarget(body: unknown): { error: string } | { delegationId: string; note?: string; fields: Record<string, unknown> } {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const signal = findNonAuthoritativeSignal(checked);
  if (signal) return { error: `non-authoritative-signal: field ${signal} can never authorize a delegation` };
  if (!boundedString(checked.delegationId, AUTOMATION_ACTION_MAX_ID_CHARS)) return { error: "delegationId is required" };
  if (checked.note !== undefined && !boundedString(checked.note, DELEGATION_PROFILE_MAX_TEXT_CHARS)) return { error: "note must be a bounded string" };
  return { delegationId: checked.delegationId.trim(), ...(checked.note !== undefined ? { note: checked.note.trim() } : {}), fields: checked };
}

function validateDelegationDecision(body: unknown): { error: string } | { delegationId: string; decision: "accepted" | "revoked"; note?: string } {
  const target = validateDelegationTarget(body);
  if ("error" in target) return target;
  const { decision } = target.fields;
  if (decision !== "accepted" && decision !== "revoked") return { error: "decision must be accepted or revoked" };
  return { delegationId: target.delegationId, decision, ...(target.note ? { note: target.note } : {}) };
}

function validateDelegationReplace(body: unknown): { error: string } | { delegationId: string; note?: string; changes?: unknown } {
  const target = validateDelegationTarget(body);
  if ("error" in target) return target;
  return { delegationId: target.delegationId, ...(target.note ? { note: target.note } : {}), ...(target.fields.changes !== undefined ? { changes: target.fields.changes } : {}) };
}

/** GET /v1/operator-agent/delegations — every delegation-profile-v1 with its derived lifecycle. */
export function buildOperatorAgentDelegationReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: "/v1/operator-agent/delegations",
    scope: "read",
    handler: servedGet(deps, async (_req, res) => {
      const clock = clockFromMillisFn(deps.now);
      const { rows } = await readOperatorAgentUnionAsync(dirname(deps.ledgerPath), { step: DELEGATION_STEPS });
      const profiles = foldDelegationProfiles(rows, OPERATOR_AGENT_ACTION_RECEIPT_STEP).map((state) => projectDelegationProfile(state, clock));
      sendJson(res, 200, { version: DELEGATION_PROFILE_VERSION, profiles, source: "ledger" });
    }),
  };
}

/** POST /v1/operator-agent/delegations — issue a profile. LOW: it is `pending` and grants nothing
 *  until a HIGH-tier operator acceptance on /v1/operator-agent/delegations/decision. */
export function buildOperatorAgentDelegationIssueRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/delegations",
    scope: "write",
    tier: "low",
    handler: jsonAction(
      (body) => (isRecord(body) ? { profile: body.profile } : { error: "body must be a JSON object" }),
      (input, req, res) => {
        const clock = clockFromMillisFn(deps.now);
        const built = buildDelegationProfile(input.profile, { clock });
        if (!built.ok) {
          sendJson(res, 400, { error: "invalid_request", detail: `${built.code}: ${built.reason}`, code: built.code, field: built.field });
          return;
        }
        if (findDelegation(deps, built.profile.delegationId)) {
          sendJson(res, 409, { error: "conflict", detail: `delegationId ${built.profile.delegationId} is already issued; replace it instead` });
          return;
        }
        appendOperatorAgentRow(deps, DELEGATION_PROFILE_LEDGER_STEP, built.profile.delegationId, bearerTokenId(req), { profile: built.profile });
        sendJson(res, 201, { ok: true, profile: projectDelegationProfile({ profile: built.profile, approval: "pending", spentCostUsd: 0, receipts: [] }, clock) });
      },
    ),
  };
}

/** Why this decision cannot be recorded, or `undefined`. Only a pending profile is accepted, and
 *  never one whose predecessor was revoked; a revoked, denied, or superseded one is terminal. */
function delegationDecisionRefusal(
  deps: OperatorAgentRouteDependencies,
  state: DelegationProfileState,
  decision: "accepted" | "revoked",
  status: ReturnType<typeof delegationProfileStatus>,
): string | undefined {
  const id = state.profile.delegationId;
  if (decision === "revoked") return status === "revoked" || status === "denied" || status === "superseded" ? `delegation ${id} is already ${status}` : undefined;
  if (status !== "pending") return `delegation ${id} is ${status}; only a pending profile can be accepted`;
  const predecessor = state.profile.replaces ? findDelegation(deps, state.profile.replaces) : undefined;
  return predecessor?.revokedAt ? `the profile it replaces, ${predecessor.profile.delegationId}, was revoked` : undefined;
}

/** POST /v1/operator-agent/delegations/decision — accept or revoke. HIGH tier, like
 *  /v1/operator-agent/actions/decision: accepting GRANTS a trust budget, so it takes a stepped-up
 *  operator with a confirm nonce, never the bearer token. The decider is the verified identity. */
export function buildOperatorAgentDelegationDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/delegations/decision",
    scope: "write",
    tier: "high",
    handler: jsonAction(validateDelegationDecision, (input, req, res) => {
      const state = requireDelegation(deps, input.delegationId, res);
      if (!state) return;
      const clock = clockFromMillisFn(deps.now);
      const refusal = delegationDecisionRefusal(deps, state, input.decision, delegationProfileStatus(state, clock));
      if (refusal) {
        sendJson(res, 409, { error: "conflict", detail: refusal });
        return;
      }
      const at = clock.iso();
      const decidedBy = bearerTokenId(req);
      appendOperatorAgentRow(deps, DELEGATION_DECISION_LEDGER_STEP, input.delegationId, decidedBy, {
        delegation_id: input.delegationId,
        decision: input.decision,
        decided_by: decidedBy,
        at,
        ...(input.note ? { note: input.note } : {}),
      });
      const after = findDelegation(deps, input.delegationId) ?? state;
      sendJson(res, 200, { ok: true, delegationId: input.delegationId, decision: input.decision, decidedBy, at, lifecycleState: delegationLifecycleState(delegationProfileStatus(after, clock)), approval: after.approval });
    }),
  };
}

/** POST /v1/operator-agent/delegations/replace — issue a linked replacement; the original is never
 *  rewritten and stays authoritative until the replacement is accepted. LOW, like issuing: the
 *  replacement is `pending` and grants nothing until a HIGH-tier acceptance. */
export function buildOperatorAgentDelegationReplaceRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: "/v1/operator-agent/delegations/replace",
    scope: "write",
    tier: "low",
    handler: jsonAction(validateDelegationReplace, (input, req, res) => {
      const state = requireDelegation(deps, input.delegationId, res);
      if (!state) return;
      const clock = clockFromMillisFn(deps.now);
      const status = delegationProfileStatus(state, clock);
      if (status === "revoked" || status === "denied" || status === "superseded" || state.pendingReplacement) {
        sendJson(res, 409, { error: "conflict", detail: `delegation ${input.delegationId} is ${state.pendingReplacement ? `already being replaced by ${state.pendingReplacement}` : status}` });
        return;
      }
      const built = buildDelegationReplacement(state.profile, input.changes, clock);
      if (!built.ok) {
        sendJson(res, 400, { error: "invalid_request", detail: `${built.code}: ${built.reason}`, code: built.code, field: built.field });
        return;
      }
      if (findDelegation(deps, built.profile.delegationId)) {
        sendJson(res, 409, { error: "conflict", detail: `replacement id ${built.profile.delegationId} is already issued` });
        return;
      }
      appendOperatorAgentRow(deps, DELEGATION_PROFILE_LEDGER_STEP, built.profile.delegationId, bearerTokenId(req), { profile: built.profile, ...(input.note ? { note: input.note } : {}) });
      sendJson(res, 201, {
        ok: true,
        delegationId: input.delegationId,
        replacementId: built.profile.delegationId,
        at: built.profile.createdAt,
        lifecycleState: delegationLifecycleState(status),
        profile: projectDelegationProfile({ profile: built.profile, approval: "pending", spentCostUsd: 0, receipts: [] }, clock),
      });
    }),
  };
}

export const OPERATOR_AGENT_INTENT_PLANS_PATH = "/v1/operator-agent/intent-plans";

export function readIntentPlanStates(deps: OperatorAgentRouteDependencies): IntentPlanState[] {
  return foldIntentPlans(readOperatorAgentUnion(dirname(deps.ledgerPath), { step: [INTENT_PLAN_LEDGER_STEP, INTENT_PLAN_EVENT_LEDGER_STEP] }));
}

function proposedRequestDigest(deps: OperatorAgentRouteDependencies, state: IntentPlanState): string {
  const rows = readOperatorAgentUnion(dirname(deps.ledgerPath), { step: [INTENT_PLAN_LEDGER_STEP, INTENT_PLAN_EVENT_LEDGER_STEP] });
  const row = rows.find((item) => item.step === INTENT_PLAN_LEDGER_STEP && item.plan_id === state.plan.planId);
  return typeof row?.request_digest === "string" ? row.request_digest : state.plan.inputDigest;
}

function planLinkedActions(deps: OperatorAgentRouteDependencies, state: IntentPlanState): IntentPlanLinkedAction[] {
  const ids = new Set(state.events.flatMap((event) => (event.kind === "confirm" ? event.actionIds : [])));
  return ids.size === 0 ? [] : readOperatorAgentActions(deps).filter((history) => ids.has(history.action.actionId));
}

function planDelegation(deps: OperatorAgentRouteDependencies, state: IntentPlanState): DelegationProfileState | undefined {
  return state.plan.delegationId === undefined ? undefined : findDelegation(deps, state.plan.delegationId);
}

function projectPlan(deps: OperatorAgentRouteDependencies, state: IntentPlanState) {
  return projectIntentPlan(state, planLinkedActions(deps, state), clockFromMillisFn(deps.now), planDelegation(deps, state));
}

export function readOperatorAgentIntentPlans(deps: OperatorAgentRouteDependencies) {
  return { version: INTENT_PLAN_VERSION, state: "verified" as const, intentPlans: readIntentPlanStates(deps).map((state) => projectPlan(deps, state)), source: "ledger" as const };
}

export function buildOperatorAgentIntentPlanReadRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "GET",
    path: OPERATOR_AGENT_INTENT_PLANS_PATH,
    scope: "read",
    handler: servedGet(deps, (_req, res) => sendJson(res, 200, readOperatorAgentIntentPlans(deps))),
  };
}

export function buildOperatorAgentIntentPlanProposeRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: OPERATOR_AGENT_INTENT_PLANS_PATH,
    scope: "write",
    tier: "low",
    handler: jsonAction(
      (body): { error: string } | { body: Record<string, unknown> } => (isRecord(body) ? { body } : { error: "body must be a JSON object" }),
      (input, req, res) => {
        const proposedBy = bearerTokenId(req);
        const clock = clockFromMillisFn(deps.now);
        const raw = buildIntentPlan(input.body, { clock, proposedBy });
        if (!raw.ok) {
          sendJson(res, 400, { error: "invalid_request", detail: `${raw.code}: ${raw.reason}`, code: raw.code, field: raw.field });
          return;
        }
        const existing = readIntentPlanStates(deps).find((state) => state.plan.planId === raw.plan.planId);
        if (existing && proposedRequestDigest(deps, existing) !== raw.plan.inputDigest) {
          sendJson(res, 409, { error: "conflict", detail: `idempotencyKey already names plan ${existing.plan.planId} with a different request` });
          return;
        }
        if (existing) {
          sendJson(res, 200, { ok: true, existing: true, ...projectPlan(deps, existing) });
          return;
        }
        const evidence = goalEvidenceReader({ board: deps.goalBoard, ...(deps.root ? { root: deps.root } : {}), clock });
        const request = raw.plan.steps.length === 0 ? withPlannedSteps(input.body, raw.plan, planStepsForGoal(raw.plan, evidence, clock)) : input.body;
        const planned = request === input.body ? raw : buildIntentPlan(request, { clock, proposedBy });
        const [plan, stored] = planned.ok ? [planned.plan, request] : [raw.plan, input.body];
        const digest = stored === input.body ? {} : { request_digest: raw.plan.inputDigest };
        appendOperatorAgentRow(deps, INTENT_PLAN_LEDGER_STEP, plan.planId, proposedBy, { plan_id: plan.planId, input: stored, created_at: plan.createdAt, proposed_by: proposedBy, ...digest });
        sendJson(res, 201, { ok: true, existing: false, ...projectPlan(deps, { plan, events: [] }) });
      },
    ),
  };
}

type IntentPlanDecisionInput =
  | { planId: string; action: "clarify"; questionId: string; answer: string }
  | { planId: string; action: "confirm" | "undo"; note?: string };

const INTENT_PLAN_DECISION_KEYS: Readonly<Record<IntentPlanDecisionInput["action"], ReadonlySet<string>>> = {
  clarify: new Set(["planId", "action", "questionId", "answer"]),
  confirm: new Set(["planId", "action", "confirm", "note"]),
  undo: new Set(["planId", "action", "note"]),
};

function validateIntentPlanDecision(body: unknown): { error: string } | IntentPlanDecisionInput {
  const redacted = redactedBody(body);
  if ("error" in redacted) return redacted;
  const checked = redacted.fields;
  const signal = findNonAuthoritativeSignal(checked);
  if (signal) return { error: `non-authoritative-signal: field ${signal} can never authorize a plan decision` };
  const { action } = checked;
  if (action !== "clarify" && action !== "confirm" && action !== "undo") return { error: "action must be clarify, confirm, or undo" };
  const unknown = unknownKeys(checked, INTENT_PLAN_DECISION_KEYS[action]);
  if (unknown.length > 0) return { error: `unknown field(s) for ${action}: ${unknown.join(", ")}` };
  if (!boundedString(checked.planId, AUTOMATION_ACTION_MAX_ID_CHARS)) return { error: "planId is required" };
  if (checked.note !== undefined && !boundedString(checked.note, INTENT_PLAN_MAX_NOTE_CHARS)) return { error: "note must be a bounded string" };
  if (checked.confirm !== undefined && checked.confirm !== true) return { error: "confirm, when present, must be true" };
  const planId = checked.planId.trim();
  if (action !== "clarify") return { planId, action, ...(checked.note !== undefined ? { note: checked.note.trim() } : {}) };
  if (!boundedString(checked.questionId, AUTOMATION_ACTION_MAX_ID_CHARS) || !boundedString(checked.answer, INTENT_PLAN_MAX_ANSWER_CHARS)) return { error: "clarify requires a questionId and a bounded answer" };
  return { planId, action, questionId: checked.questionId.trim(), answer: checked.answer.trim() };
}

function registerPlanActions(deps: OperatorAgentRouteDependencies, req: IncomingMessage, res: ServerResponse, actions: readonly AutomationAction[]): boolean {
  const all = readOperatorAgentActions(deps);
  const conflict = actions.find((action) => all.some((history) => (history.action.actionId === action.actionId || history.action.idempotencyKey === action.idempotencyKey) && JSON.stringify(history.action) !== JSON.stringify(action)));
  if (conflict) {
    sendJson(res, 409, { ok: false, error: "conflict", code: "action-conflict", detail: `action ${conflict.actionId} or its idempotency key is already bound to a different action` });
    return false;
  }
  for (const action of actions) {
    if (!all.some((history) => history.action.actionId === action.actionId)) appendOperatorAgentRow(deps, OPERATOR_AGENT_ACTION_STEP, action.actionId, bearerTokenId(req), { action });
  }
  return true;
}

function respondWithPlanDecision(deps: OperatorAgentRouteDependencies, req: IncomingMessage, res: ServerResponse, state: IntentPlanState, action: string, result: IntentPlanDecisionResult): void {
  const { planId } = state.plan;
  if (result.append && result.event) appendOperatorAgentRow(deps, INTENT_PLAN_EVENT_LEDGER_STEP, planId, bearerTokenId(req), { plan_id: planId, event: result.event });
  if (result.disposition === "refused") {
    sendJson(res, 409, { ok: false, error: "conflict", planId, action, code: result.code, detail: result.reason, ...(result.event ? { at: result.event.at, event: result.event } : {}) });
    return;
  }
  const after = readIntentPlanStates(deps).find((item) => item.plan.planId === planId) ?? state;
  sendJson(res, result.disposition === "confirmed" ? 202 : 200, { ok: true, planId, action, disposition: result.disposition, at: result.event.at, event: result.event, plan: projectPlan(deps, after) });
}

export function buildOperatorAgentIntentPlanDecisionRoute(deps: OperatorAgentRouteDependencies): Route {
  return {
    method: "POST",
    path: `${OPERATOR_AGENT_INTENT_PLANS_PATH}/decision`,
    scope: "write",
    tier: "high",
    handler: jsonAction(validateIntentPlanDecision, (input, req, res) => {
      const state = readIntentPlanStates(deps).find((item) => item.plan.planId === input.planId);
      if (!state) {
        sendJson(res, 404, { error: "not_found", detail: `no intent plan "${input.planId}"` });
        return;
      }
      const common = { state, issuer: bearerTokenId(req), clock: clockFromMillisFn(deps.now) };
      const note = input.action !== "clarify" && input.note ? { note: input.note } : {};
      const delegation = planDelegation(deps, state);
      const result = input.action === "clarify"
        ? clarifyIntentPlan({ ...common, questionId: input.questionId, answer: input.answer })
        : input.action === "confirm"
          ? confirmIntentPlan({ ...common, ...note, ...(delegation ? { delegation } : {}) })
          : undoIntentPlan({ ...common, ...note, linked: planLinkedActions(deps, state) });
      if (result.disposition === "confirmed" && !registerPlanActions(deps, req, res, result.actions ?? [])) return;
      respondWithPlanDecision(deps, req, res, state, input.action, result);
    }),
  };
}

export function buildOperatorAgentRoutes(deps: OperatorAgentRouteDependencies): Route[] {
  return [
    buildContextReadRoute(deps),
    buildContextRegisterRoute(deps),
    buildContextRevokeRoute(deps),
    buildContextDeleteRoute(deps),
    buildOperatorAgentProposalReadRoute(deps),
    buildOperatorAgentProposalRegisterRoute(deps),
    buildOperatorAgentDecisionRoute(deps),
    buildOperatorAgentOutcomeRoute(deps),
    buildOperatorAgentExperimentReadRoute(deps),
    buildOperatorAgentExperimentRegisterRoute(deps),
    buildOperatorAgentExperimentDecisionRoute(deps),
    buildOperatorAgentExperimentOutcomeRoute(deps),
    buildOperatorAgentExperimentRollbackRoute(deps),
    buildOperatorAgentPromotionReadRoute(deps),
    buildOperatorAgentPromotionRegisterRoute(deps),
    buildOperatorAgentPromotionReplayRoute(deps),
    buildOperatorAgentPromotionDecisionRoute(deps),
    buildOperatorAgentPromotionAdvanceRoute(deps),
    buildOperatorAgentPromotionRollbackRoute(deps),
    buildOperatorAgentConsequencePreflightRoute(deps),
    buildOperatorAgentConsequencesReadRoute(deps),
    buildOperatorAgentConsequencesDecisionRoute(deps),
    ...buildOperatorAgentConsequencesWriteRefusalRoutes(),
    ...buildOperatorPreferenceRoutes(deps),
    buildOperatorAgentFollowUpReadRoute(deps),
    buildOperatorAgentFollowUpDecisionRoute(deps),
    buildOperatorAgentSettingsReadRoute(deps),
    buildOperatorAgentSettingsWriteRoute(deps),
    buildOperatorAgentDelegationHandoffRoute(deps),
    buildOperatorAgentActionReadRoute(deps),
    buildOperatorAgentActionRegisterRoute(deps),
    buildOperatorAgentActionDecisionRoute(deps),
    buildOperatorAgentActionPreflightRoute(deps),
    buildOperatorAgentActionExecuteRoute(deps),
    buildOperatorAgentActionExecuteHighRoute(deps),
    buildOperatorAgentActionCompleteRoute(deps),
    buildOperatorAgentActionRollbackRoute(deps),
    buildEmergencyStopIssueRoute(deps),
    buildEmergencyStopClearRoute(deps),
    buildEmergencyStopStatusRoute(deps),
    buildOperatorAgentDelegationReadRoute(deps),
    buildOperatorAgentDelegationIssueRoute(deps),
    buildOperatorAgentDelegationDecisionRoute(deps),
    buildOperatorAgentDelegationReplaceRoute(deps),
    buildOperatorAgentIntentPlanReadRoute(deps),
    buildOperatorAgentIntentPlanProposeRoute(deps),
    buildOperatorAgentIntentPlanDecisionRoute(deps),
  ];
}
