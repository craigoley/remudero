import { settledSpansByClass } from "./cost-anomaly.js";
import { type IdleStaysUpWatch } from "./idle-stays-up.js";
import {
  BLOCKED_ON_LOADED_CODE_STEP,
  blockedOnLoadedCodeRows,
  pendingIncidentFixes,
  restartCycleLedgerRows,
  restartCycleRow,
  stoppedCycleRow,
  unionIntervals,
} from "./restart-cycle.js";
import { createHash } from "node:crypto";
import { GH_CHECK_IDENTITY_UNREADABLE } from "./poll-read-retry.js";
import { computeFlowAllocation, createFlowAllocationReader, readFlowAllocationMode, type FlowAllocationReading } from "./flow-allocation.js";
import type { DaemonHandoff, HandoffAttempt } from "./daemon-handoff.js";
import { dirname, join } from "node:path";
import { defaultGeneration, defaultInstance, defaultMemoryLedgerLocation, flowWorkerLaunchHold } from "./host-memory-ledger.js";
import { enterKeptRead } from "./kept-reads.js";
import type { LedgerRecord } from "./retro.js";
import type { ReleaseEvidence } from "./operator-release.js";
/** Scheduler core (W1-T12a): headless loop; launchd lives in lib/launchd.ts (W1-T12b).
 * Crash recovery's `reconstructOrphan` is W1-T12c; runRecoverability in src/run-task.ts
 * superseded reconstructState (W1-T361). Live commissioning is W1-T12d.
 * Forensics: docs/forensics/daemon.md. */

import type { AutoTriageDecision } from "./auto-triage.js";
import { startPlainBackfill, type PlainBackfillDeps } from "./inbox-plain.js";
import { startRecommendationBackfill, type RecommendationBackfill } from "./inbox-recommendation.js";
import { startFleetLane, triageFleetLaneAsync, type FleetLaneDeps } from "./fleet-lane.js";
import { escalateAsync, ghIssueGatewayAsync, splitConcatenatedJsonPages, type AsyncIssueGateway, type Escalation } from "./escalate.js";
import {
  CLOSED_DEPENDENCY_CLEARED_STEP, CLOSED_DEPENDENCY_ESCALATED_STEP, CLOSED_DEPENDENCY_UPDATED_STEP,
  closedDependencyPairs, createClosedDependencyNotice, createHostHeadroomPage, DAEMON_PARK_EXIT_CODE, DAEMON_PARK_STEP, DAEMON_PARK_STOP_DETAIL, TARGET_JOB_STALL_BOUND_MS,
  type ClaimStallClearedInfo, type ClaimStallInfo, type ClosedDependencyNoticePorts, type CrashLoopVerdict, type HostHeadroomPagePorts,
  type LearnedCrashLoopSummary, type NoTaskStartedBound, type NoTaskStartedClearedInfo, type NoTaskStartedInfo,
  type StarvationCensus, type StarvationClearedInfo, type TargetJobStallInfo,
} from "./escalation-catalogue.js";
import { OPS_PR_RED_STALLED_STEP, OPS_PR_WATCH_UNREADABLE_STEP, opsPullRequestWatchTick, watchOpsPullRequests, type OpsPullRequestWatch } from "./ops-pr-watch.js";
import { governorIncidentFromLedgerRow, governorTiersFromLedger, sreGovernorVerdict, SRE_GOVERNOR_STEP, type SreGovernorControls, type SreGovernorIncident, type SreGovernorVerdict } from "./sre-governor.js";
import { runSreLanePass, sreLaneOffPath, type SreLaneInput } from "./sre-lane.js";
import { daemonSreGovernorEnforcer, receiptFromLedgerRow, type SreGovernorEnforcer, type SreRunbookReceipt } from "./sre-runbooks.js";
import { startGarden, type GardenerDeps, type PrState } from "./gardener.js";
import { knowledgeGardenSpec, type GardenWorkspace } from "./knowledge-gardener.js";
import { startInboxResponder, type InboxResponderDeps } from "./inbox-responder.js";
import { createCycleStageCursor, startLivenessPulse } from "./liveness-pulse.js";
import { createTickSteps, DISPATCH_TICK_STEP, type TickStepStage } from "./tick-steps.js";
import { DAEMON_LOOP_STALL_STEPS, type StallLog } from "./loop-stall-profiler.js";
import { daemonChildNiceness } from "./daemon-child-priority.js";
import { bootSpawnHelper, SPAWN_HELPER_SWITCH, startSpawnHelper } from "./spawn-helper.js";


import type {
  CiLearningCadenceRunResult,
  MeasurementCadenceChildRunner,
  MeasurementCadenceDecision,
  MeasurementCadenceRunResult,
  WipeTestCadenceChildRunner,
  WipeTestCadenceDecision,
  WipeTestCadenceRunResult,
} from "./measurement-cadence.js";
import { buildMeasurementCadenceRow, wipeTestCadenceEvidenceFields } from "./measurement-cadence.js";
import { runOpportunityIntake, openOpportunityIntakePorts, type OpportunityIntakePorts } from "./opportunity-intake.js";
import { reconcileOpportunityOutcomesAsync, openOpportunityOutcomePorts, type OpportunityOutcomePorts } from "./opportunity-outcomes.js";
import type { BoardReviewCadenceDecision, BoardReviewReport } from "./board-review.js";
import type { ReviewClaimHeartbeats } from "./review.js";
import type { DigestCadenceRunResult } from "./digest.js";
import type { LedgerCompactionDecision, LedgerCompactionOutcome } from "./ledger-compaction-rung.js";
import type { BenchmarkCohortPassResult } from "./benchmark-cohort.js";
import {
  abortRunChild, DETACHED_WORK_KINDS, detachedWorkPlacement, measureDrainCosts, planSha, priorChildPlacements, runChildOutsideKill,
  type AdoptedRunChild, type DetachedWorkEvidence, type DetachedWorkKind, type DetachedWorkMode, type RunChildHandle, type RunChildPending,
  RUN_CHILD_ABORT_STEP, RUN_CHILD_SPAWNED_STEP, type AbortRunChildPorts,
} from "./run-child.js";
import type { RunResult } from "./run-result.js";
import { assertCleanBoot, type BootAssertion } from "./env.js";
import { classifyFailure } from "./classify.js";
import { overdueRestartHold } from "./overdue-restart-hold.js";
import { changesInstallInputs, coalesceFreshnessRestart, decideFreshnessRestart, DEFAULT_RESTART_BOUND_CAPS, freshnessHandover, HANDOVER_DRAINED_BUSY_REASONS, DEPLOY_RESTART_RATE_CEILING_MS, deriveRestartBounds, DEPLOY_RESTART_SCORE_THRESHOLD, EXPEDITE_RELEASE, FRESHNESS_COALESCE_WINDOW_MS, FRESHNESS_DECISION_STEP, FRESHNESS_LIKELY_FRACTION, FRESHNESS_MAX_DRAIN_WAIT_MS, FRESHNESS_MIN_LIFETIME_MS, freshnessMinLifetimeForStall, INSTALL_INPUTS_RELEASE, LOOP_STALL_RELEASE, measuredRestarts, MIN_LIFETIME_HOLD, pendingExpedite, timeToLikelyFreshnessRestart, type DeployRestartPressureState, type DeployWorthChange, type RestartBoundCaps, type RestartBounds } from "./deploy-judge.js";
import { EXTERNAL_DATA_VERDICT, INITIAL_RETRY_STATE, reasonAboutBlock, type RetryState } from "./block-reason.js";
import {
  nextRunnable,
  runnableCandidates,
  runnableCandidateIds,
  passedOverStateKey,
  laneDispatchBudget,
  laneDispatchDecision,
  wipDeferredAdmissionFields,
  type QueueAdmissionReading,
  type MergedSet,
  type NextRunnableOpts,
  parsePushedRunRefs,
  stillBlockedByPushedRunBranch,
  logPlanOnlyRunBranchException,
  type OrphanRunBranchEvidence,
  type PushedRunRef,
  type PlanOnlyRunBranchReceipt,
  type OpenPrCheck,
  prefetchLiveStates,
  type LiveStateReader,
  tallyDispatchFilters,
  type IdleReasonBucket,
  IDLE_REASON_ID_CAP,
  laneCredentialRefusal,
  laneDeliveryFailure,
  type PriorityBackfillEstimates,
  type PriorityDeferral,
  type PriorityReservationRelease,
  applyCuratedSelection,
  type DrainOpts,
  type DrainSummary,
  type StopReason,
  type TargetJobAdmission,
  type TargetJobRead,
  type TargetJobRecord,
  type TargetJobStatus,
  machineShareStarts,
  MACHINE_SHARE_WINDOW_MS,
  MACHINE_SHARE_STEP,
  type MachineShareInput,
  type MachineShareStart,
  EXPEDITED_STEP,
  EXPEDITE_YIELDED_STEP,
  type ExpeditedStart,
  canExpeditePastWip,
  checkExpeditedStart,
  declaredExpediteReason,
  expediteReason,
  logExpeditePastWip,
  logExpeditePastWipSettled,
  operatorBuildRoutedLogger,
  wipOnlyHold,
} from "./drain.js";
import { queueJudgeAvailability } from "./queue-judge-gardener.js";
import { preDispatchContractRevision } from "./dispatch-repair.js";
// Why: drain.ts already owns the overlap partition, so it is reused rather than re-derived (W1-T343).
import {
  NO_OBSERVED_SCOPE,
  partitionByFileOverlap,
  serializedLedgerPayload,
  settledSetPayload,
  type ObservedScopeByTask,
} from "./dispatch-overlap.js";
import { OVERLAP_SHADOW_STEP, observedOverlapShadow, overlapShadowPayload, type ObservedOpenPrScope } from "./observed-overlap.js";
import { DEPLOY_IDLE_DEFER_CEILING_MS, deriveDrainWait, fixRoundClaimLane, readDrainWaitLanes, readImplementDurationsMs, type DerivedDrainWait, type DrainWaitLane } from "./deployer.js";
import { predictRecycleWaitRuns, recycleWaitAdmits, soonestRecycleWaitRun, type RecycleWaitInput } from "./recycle-wait-admission.js";
import { recycleLetsBuildsStay } from "./recycle-yield.js";
import { evaluatePauseTier, isRecyclePauseDetail, type PauseTier, type PauseTierInput } from "./fleet-control.js";
import { createFleetAccountEpisode, redactedAccountLabel, type FleetAccountDivergence, type FleetAccountPair } from "./account-usage.js";
import { buildDefaultHeadroomPolicy, resolveHeadroomLimitPct, RESET_UNKNOWN, UNREADABLE_DEGRADED_LIMIT, UnreadableUsageEpisode } from "./headroom.js";
import type { HeadroomPolicy, UsageSnapshot } from "./headroom.js";
// Type-only: daemon-health.ts imports a value from here; a value edge would cycle (W1-T372).
// This module never shells GitHub itself.
import type { GhRateLimitBuckets } from "./daemon-health.js";
import type {
  CostGovernorResult, LightPassProgress, LightPassScopeName, LightPassWaitStep, MemoryGovernorResult, QueueGovernorResult,
  SweepConflictGarden,
} from "./sweep.js";
// Value imports are cycle-free: sweep.ts imports nothing from here (W1-T3691, W1-T2744).
import {
  DEFAULT_SWEEP_POLICY,
  closeLightPassRefills,
  withLightPassProgress,
  readSweepFlowPlan,
  readPendingSweepFlowClaims,
  countPendingSweepFlowWorkers,
  type SweepFlowWorkerClaim,
  publishPendingSweepFlowWorker,
  withSweepFlowAdmissionLock,
  sweepFlowPeerOverage,
  sweepFlowOccupancy,
  drainInboxDraftBatches,
  detectStaleBody,
  trackStaleReviewerSkipRecurrence,
  renderHeldReviewQueueBlocker,
  createEscalationTriageHistoryReader,
  expeditePastWipActive,
  type StaleBodyFinding,
  type StaleBodyPrView,
  type StaleReviewerRecurrenceAction,
  type StaleReviewerRecurrenceState,
  type StaleReviewerSkipObservation,
} from "./sweep.js";
import { PLAN_TASK_MOVE_ACTION, planTaskMoveTickPhase, runPlanTaskMoveTick, type PlanTaskMover } from "./plan-task-move-janitor.js";
import { writePlanMoveActive } from "./plan-reconcile.js";
// The same cycle-free sweep.ts value edge (W1-T2744).
import {
  adoptChildWork,
  installedDetachedWorkHost,
  childWorkCount,
  childWorkLeftRunning,
  detachSweepAction,
  detachedActionInFlight,
  detachedSweepActionCount,
  restartInterruptibleDetachedActionCount,
  drainDetachedSweepActions,
  abandonDetachedSweepAction,
  drainInFlightReviews,
  holdReviewIntake,
  inFlightPassReviewCount,
  inFlightReviewCount,
  inboxDraftBatchesInFlight,
  inFlightReviewRunsNow,
  inFlightReviewsNow,
  lightPassActionLengthsMs,
  lightReviewLanesNotStarted,
  installReviewLaneTransition,
  runningReviewLaneIds,
  restartDrainInventory,
  directMergeRestartItem,
  markChildWorkShed,
  type RestartDrainInventoryEntry,
} from "./sweep.js";
import {
  cancelUnsubmittedDirectMerges,
  closeDirectMergeAdmissions,
  directMergeOperationsInFlight,
  drainDirectMergeOperations,
  openDirectMergeAdmissions,
  type DirectMergeOperation,
} from "./arm-auto-merge.js";
// Pure shared gate; dispatch-governor.ts explains why drain.ts cannot share it from here (W1-T342).
import { checkDispatchGovernors, checkNewBuildReservation, governorDeferPayload, newBuildReservationPayload, type DispatchGovernorDeps, type DispatchGovernorVerdict, type MemoryReadTracker, type QuietHoursHoldResult } from "./dispatch-governor.js";
import type { ProductNotesReport, ProductNotesTick } from "./product-notes.js";
import type { DrainedQueue, DrainedQueueReport, OpenPullRequests } from "./product-plan-operation.js";
import { assertRunnable, retirementHoldsOrigin, readTaskPrecondition, unmetTaskPrecondition, PlanError, TaskAdmissionError, type MergedResolver, type Plan, type Task, type TaskInputAnswer } from "./plan.js";
import { composeSecondaryPlan, compositionHoldEdge, type CompositionHold, type CompositionRecordFailure } from "./task-lookup.js";
import { resolveReleases, closedUnmergedRunBranchRefs, hasClosedRecordStatus, taskTargetsRepo, type DispatchFilterReason, type ReleaseResolution } from "./drain.js";
import { createOpenPrBuildBackoffLogger, type OpenPrBuildBackoffPolicy } from "./open-pr-build-backoff.js";
import { laneBudgetBackoff } from "./drain.js";
import { readLedgerUnionMemoized, STATUS_BOARD_WINDOW_MS, type ProjectPlanPhases, type StatusProjection } from "./status.js";
import { ENVIRONMENTAL_BLOCK_COOLDOWN_MS, INDEPENDENT_BLOCK_RELEASED_STEP, isEnvironmentalBlock, PRE_RESTORE_RUN_VERDICT_STAGES, type IndependentBlockRelease } from "./status.js";
import { explainDispatchScore, openDependentFanout, type DispatchValueContext } from "./dispatch-value.js";
import {
  DISPATCH_STARVED_STEP, dispatchReadySince, indexStarvationLedger, observeDispatchStarvation, utcDayOf,
} from "./dispatch-starvation.js";
import {
  DISPATCH_FRONTIER_SUMMARY_STEP, indexFrontierSummaryDays, observeDispatchFrontier, RETIRED_STILL_OPEN_REASON, retiredStillOpenIds,
} from "./dispatch-frontier-summary.js";
import { CLAIM_SILENCE_FLOOR_MS, claimSilenceWindow, dispatchClaimRef, type DispatchClaimListing } from "./dispatch-claim.js";
import {
  OPS_CATALOG_OUTCOMES, opsCatalogRefusalStage, readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogOutcome, type OpsCatalogShadowInput,
  type OpsCatalogTarget,
} from "./ops-catalog-source.js";
import { ghJsonAsync, ghTextAsync, GhJsonUnreadableResponseError, takeGhPaceLoopWaits, takeGhReadCadenceTally, type GhReadCadenceTally } from "./github-transport.js";
import { watchReadBrokerHeartbeat, type ReadBrokerWatchState } from "./gh-read-broker-watch.js";
// Type-only: retro.ts owns this shape, so the two hooks below never re-declare it (W1-T160).
import type { RetroTriggerDecision } from "./retro.js";
// Type-only, keeping this module free of a runtime dependency on worker-containment.ts.
import type { OrphanSweepReport } from "./worker-containment.js";
// Type-only — shapes the feedback-landing injection points below (W1-T530).
import type { FeedbackRefusal, LandFeedbackResult, LandingGitMeter } from "./feedback-landing.js";
// Type-only — github-posture.ts owns this shape; the real read lives in run-task.ts (W1-T1040).
import type { GithubPostureFinding } from "./github-posture.js";
// Clock adapters preserve DaemonDeps.now's Date and crashLoopCheck.now's string injection shapes.
// The internal headroom sampler uses Clock directly (W1-T2897).
import { clockFromDateFn, clockFromIsoFn, clockFromMillisFn, fixedClock, loopAvailableDeadline, systemClock, type Clock } from "../lib/clock.js";
import { createNearLimitHeapTelemetry, NEAR_HEAP_FILE, type NearLimitHeapTelemetry, type NearLimitSample } from "./daemon-heap-near-limit.js";
import { createHeapAdmissionHold, type HeapAdmissionHoldLatch, type HeapAdmissionHoldMode, type HeapHoldTrace } from "./daemon-heap-admission-hold.js";
import { bootLedgerDigests } from "./boot-ledger-digests.js";
import { createLedgerRotationMemo, ledgerLineDigests, ledgerRowsFor, readLedgerUnionRecordsMemoized, readLedgerUnionRecordsSync, type LedgerRotationHook } from "./ledger-union.js";
import { CONFLICT_GARDEN_ACT, CONFLICT_GARDEN_TIERS, CONFLICT_GARDEN_VERIFIED,
  conflictGardenGovernorVerdict, type ConflictGardenTier } from "./conflict-gardener-governor.js";
import { conflictGardenPass } from "./garden-registry.js";
import {
  ALERT_SOURCES, alertFeedbackId, alertOriginId, buildAlertEscalation, codeScanningReadFailureKind, newCriticalAlerts,
  normalizeCodeScanningAlert, normalizeDependabotAlert, normalizeSecretScanningAlert, priorEscalatedAlertIds, renderAlertRaw,
  summarizeAlerts, type AlertSource, type RawAlert,
} from "./ops.js";
import { updateProposalRegistryAsync } from "./inbox.js";
import { feedbackCaptured, stageFeedbackCaptureAsync } from "./feedback.js";
import { appendLedger, deriveLedgerActor, DISPATCH_PICK_SCORED_STEP, isDispatchPickWait, queueDispatchRunStarts } from "./ledger.js";
import { LOG_REQUEST_PASS_FAILED_STEP } from "./log-request-answers.js";
import { liveReviewReasonsMirrorPorts, mirrorReviewReasons, REVIEW_REASONS_MIRROR_FAILED_STEP } from "./review-reasons-mirror.js";
import { reportRetirableWorktrees, type WorktreeRetireOptions } from "./worktree-retire.js";
import { createGateObservationState, observeGate } from "./gate-observations.js";
import { isDeepStrictEqual } from "node:util";
import { getHeapStatistics } from "node:v8";
import { clearBuildHeldForHostMemory, defaultLaneGovernorPorts, DISPATCH_LANE_CPU_CLASS, heldByHostMemoryAlone, initialLaneCpuLearner, LANE_TARGET_STEP, laneTarget, laneCpuHistoryChanged, laneCpuPayload, laneTargetPayload, noteBuildHeldForHostMemory, publishLaneCpuBound, publishLaneCpuClasses, readLaneCpu, relabelLaneCpu, REVIEW_LANE_CPU_CLASS, type LaneGovernorPorts, type LaneCpuLearnerSource, type LaneMemoryReading, type LaneTarget, type LaneTargetInputs, type RunningLane } from "./lane-governor.js";
import { loadLaneGovernorMode, type LaneGovernorMode } from "./policy.js";
import {
  createDaemonMemoryGovernor, createHeapShadow, heapSamplePath, installedHeapShadow, installHeapShadow, reclaimBeforeMemoryRestart, reclaimLedgerFields, type DaemonMemoryGovernor, type HeapShadowOptions,
  decideContainerShed, readContainerShedReading, MEMORY_SHED_HELD_STEP, MEMORY_SHED_STEP,
  type ContainerShedDecision, type ContainerShedEndOutcome, type ContainerShedEntry, type ContainerShedEpisode, type ContainerShedReading,
} from "./daemon-memory-policy.js";
import { SWAP_STALL_HISTORY_MS } from "./host-memory-shadow.js";
import {
  IDLE_LANE_SUMMARY_WINDOW_MS,
  accountIdleLaneMinutes,
  chargeRestartGap,
  idleLaneCauseForStep,
  idleLaneCheckpointRow,
  idleLaneOpenWindowRow,
  selectionHoldForStep,
  selectionRefusalReason,
  idleLaneStateChanged,
  lastIdleLaneRecord,
  newIdleLaneAccount,
  rollIdleLaneWindow,
  summarizeIdleLaneAccount,
  type IdleLaneCause,
  type IdleLaneHold,
} from "./idle-lane-accounting.js";
import type { BuildShareBook } from "./product-build-share.js";
import { comparisonBuildHold, greenHeadsWaitingForReview, recordBuildDemandSince, recordDaemonPrecedenceCadence, reviewPrecedenceHold, reviewRoomAtStart, reviewRoomHold } from "./review-precedence.js";
import { OPS_CATALOG_HELD_STEP, OPS_CATALOG_HOLD_CLEARED_STEP, opsPendingHoldSpans, opsPendingWaitDecision } from "./ops-pending-wait.js";

export { OPS_CATALOG_HOLD_CLEARED_STEP } from "./ops-pending-wait.js";

/** W1-T3978: the implement producer's exact refusal, carried as runtime metadata without widening
 * the shared RunResult union used by every other dispatch lane. */
type HarnessCommitRefusalResult = RunResult & {
  harnessCommitRefused?: true;
  harnessCommitRefusalReason?: string;
};

interface ClaimHeldRefusal {
  readonly ref: string;
  readonly refusedAtMs: number;
  readonly holder?: string;
  readonly holderIdentity?: string;
}

const CLAIM_DROP_STEPS: ReadonlySet<string> = new Set(["dispatch.claim_released", "dispatch.claim_reclaimed"]);

function ledgerRow(raw: string): Record<string, unknown> | undefined {
  try { return JSON.parse(raw) as Record<string, unknown>; }
  catch (error) { void error; /* a torn row is no evidence either way */ return undefined; }
}

/** W1-T13242: set only when this run met a `taken` claim and did not drop it (a dropped claim holds nothing). */
function claimHeldRefusalFrom(lines: readonly string[], taskId: string, runId: string): ClaimHeldRefusal | undefined {
  const rows = lines.filter((raw) => raw.includes(runId)).flatMap((raw) => {
    const row = ledgerRow(raw);
    return row && row.run_id === runId && row.task_id === taskId ? [row] : [];
  });
  const taken = rows.find((row) => row.step === "dispatch.claim" && row.outcome === "taken" && typeof row.ref === "string");
  if (taken === undefined || rows.some((row) => CLAIM_DROP_STEPS.has(String(row.step)) && row.dropped === true)) return undefined;
  const holder = /\(held by ([0-9a-f]{7,64})\)/.exec(String(taken.reason ?? ""))?.[1];
  const judged = rows.find((row) => typeof row.holder === "string" && /^\d+@\S+$/.test(row.holder));
  const refusedAtMs = typeof taken.ts === "string" ? Date.parse(taken.ts) : NaN;
  return {
    ref: taken.ref as string,
    refusedAtMs,
    ...(holder !== undefined ? { holder } : {}),
    ...(judged !== undefined ? { holderIdentity: judged.holder as string } : {}),
  };
}

function claimDroppedSince(lines: readonly string[], ref: string, sinceMs: number): boolean {
  return lines.some((raw) => {
    if (!raw.includes(ref) || !raw.includes("dispatch.claim_re")) return false;
    const row = ledgerRow(raw);
    const at = typeof row?.ts === "string" ? Date.parse(row.ts) : NaN;
    return row !== undefined && CLAIM_DROP_STEPS.has(String(row.step)) && row.ref === ref && row.dropped === true &&
      !(at < sinceMs);
  });
}

/** Await the daemon's merge-rate read before handing the SRE lane its synchronous input. */
export function startDaemonSreLane(
  input: (mergedLastDay: number) => SreLaneInput,
  mergedLastDay: () => Promise<number>,
  log: (step: string, extra?: Record<string, unknown>) => void,
): (intervalMs: number) => { stop: () => void; settled: () => Promise<void> } {
  return (intervalMs) => {
    let inFlight: Promise<void> | undefined;
    const tick = () => {
      if (inFlight) return;
      inFlight = Promise.resolve().then(mergedLastDay)
        .then((rate) => runSreLanePass(input(rate)))
        .then(() => undefined)
        .catch((error: unknown) => log("sre_lane.failed", { error: String((error as Error)?.message ?? error) }))
        .finally(() => { inFlight = undefined; });
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    timer.unref?.();
    return { stop: () => clearInterval(timer), settled: async () => inFlight };
  };
}

/** Terminal loop states. Headroom exhaustion and pause idle in process to avoid supervisor relaunch
 * loops (W1-T197; 2026-07-22); stale exits to load newer code through a restart (W1-T126). */

/** W1-T15427: drains in-flight work for a signal stop, then resolves; the caller exits after it. */
export type SignalDrain = (signal: NodeJS.Signals) => Promise<void>;

export type DaemonStopReason = "stopped" | "blocked" | "max_reached" | "error" | "stale" | "heap_pressure" | "idle_starved";

/** Filesystem-free idle fallback; daemonCommand supplies the live policy value (W1-T253).
 * daemon-health.ts uses the leaf poll-interval.ts instead: dependency-cruiser's swc parser counts
 * even the type-only return edge here as a cycle. Keep this export canonical for its other callers
 * rather than re-exporting it (W1-T2895). */
export const DEFAULT_POLL_INTERVAL_MS = 60_000;
/** W1-T14532: the row a cycle writes when it skips the move tick because an earlier one has not settled. */
export const PLAN_TASK_MOVE_IN_FLIGHT_STEP = "plan.move.tick_in_flight";
/** W1-T14532: at most one in-flight row an hour for the same unsettled tick. */
export const PLAN_TASK_MOVE_IN_FLIGHT_ROW_MS = 60 * 60_000;

export type IntakeRungDecision =
  | { rung: string; fire: true; reason: string }
  | { rung: string; fire: false; reason: string };

export interface IntakeRungRunResult {
  rung: string;
  status: string;
  [key: string]: unknown;
}

/** Default cold-start bound on the full reconciliation pass and the review-drain bound, mirroring
 *  `plan/policy.yaml`'s `sweepWallClockBoundMs` row, which carries the derivation. Same fs-free
 *  fallback reasoning as {@link DEFAULT_POLL_INTERVAL_MS} above (W1-T1044, W1-T9563). */
export const DEFAULT_SWEEP_WALL_CLOCK_BOUND_MS = 559_000;

/** PRIMARY CONTROL (W1-T9563): the full pass's bound is learned from passes that SETTLED, abandoned-then-settled
 *  ones included: they are the healthy-slow population a fixed bound misread as hangs (10-14 12-24Z: 21 of 41
 *  passes abandoned at 559 s, p50 16.6 min, none hung). Bound = nearest-rank p90 of the last
 *  {@link SWEEP_BOUND_WINDOW} settled durations x {@link SWEEP_BOUND_HEADROOM}. On 10-14 12-24Z's sample that is 3 x 33.7 = 101.1 min: 2.9x the slowest
 *  settled pass (35.3 min), 0.61x the shortest confirmed hang (165.5 min); on 10-13 00-12Z, 3 x 9.8 = 29.4 min still
 *  clears that window's slowest (15.0 min). Never clamped to the policy row's max: no fixed ceiling. A hang never
 *  settles, so it never widens the sample. Below {@link SWEEP_BOUND_MIN_SAMPLES}, see {@link learnedSweepBound}. */
export const SWEEP_BOUND_QUANTILE = 0.9;
/** PRIMARY CONTROL: headroom over the quantile; the 10-14 12-24Z sample admits 1.05x (slowest settled) to 4.9x (shortest hang). */
export const SWEEP_BOUND_HEADROOM = 3;
/** PRIMARY CONTROL: about one 12 h window of settled passes at 10-14's rate (20-40), so the bound follows a
 *  slowdown within half a day. */
export const SWEEP_BOUND_WINDOW = 40;
/** BACKSTOP: fewest settled passes the quantile is read from; below it nearest-rank p90 is only the newest few maxima. */
export const SWEEP_BOUND_MIN_SAMPLES = 5;

/** The learner's state: the policy cold-start value and the most recent settled full-pass durations, oldest first;
 *  `seededFrom` is the boot seed's source, logged once with the first pass (W1-T9632). */
export interface SweepBoundLearner { fallbackMs: number; settledMs: number[]; seededFrom?: "ledger_union" | "live_ledger" }

export interface LearnedSweepBound { boundMs: number; basis: "observed_passes" | "settled_max_fallback" | "no_history_fallback"; samples: number }

/** The step every settled full pass writes, and the restart-history union read carries for the boot seed (W1-T9632). */
export const SWEEP_SETTLED_STEP = "daemon.sweep.settled";

/** W1-T9632: below {@link SWEEP_BOUND_MIN_SAMPLES} the bound never falls under the longest held pass x the same
 *  headroom (`settled_max_fallback`), else the policy value (`no_history_fallback`). On 10-15 settled passes of
 *  1,384-4,995 s left the learner at 0-2 samples per boot and every pass was abandoned at 559 s. */
export function learnedSweepBound(learner: SweepBoundLearner): LearnedSweepBound {
  const samples = learner.settledMs.length;
  if (samples < SWEEP_BOUND_MIN_SAMPLES) {
    const longest = Math.round(Math.max(0, ...learner.settledMs) * SWEEP_BOUND_HEADROOM);
    return longest > learner.fallbackMs
      ? { boundMs: longest, basis: "settled_max_fallback", samples }
      : { boundMs: learner.fallbackMs, basis: "no_history_fallback", samples };
  }
  const sorted = [...learner.settledMs].sort((a, b) => a - b);
  const p = sorted[Math.min(samples, Math.max(1, Math.ceil(SWEEP_BOUND_QUANTILE * samples))) - 1];
  return { boundMs: Math.round(p * SWEEP_BOUND_HEADROOM), basis: "observed_passes", samples };
}

export function starvationWaitBound(waits: readonly number[]): LearnedSweepBound | undefined {
  return waits.length === 0 ? undefined : learnedSweepBound({ fallbackMs: 0, settledMs: [...waits] });
}

/** Boot seed in ledger timestamp order, including zero waits from tasks picked as soon as they were ready. One pick
 *  (ts, task, site, wait) counts once, so the live file and the rotation union may both be passed. */
export function dispatchPickWaits(lines: readonly string[], window: number): number[] {
  const waits: Array<{ at: number; ms: number }> = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    if (!raw.includes(DISPATCH_PICK_SCORED_STEP) || !raw.includes('"ready_wait_ms"')) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* a torn row supplies no wait */ continue; }
    if (row?.step !== DISPATCH_PICK_SCORED_STEP || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    const ms = row.ready_wait_ms;
    if (!Number.isFinite(at) || !isDispatchPickWait(ms)) continue;
    const key = JSON.stringify([row.ts, row.task, row.site, ms]);
    if (seen.has(key)) continue;
    seen.add(key);
    waits.push({ at, ms });
  }
  return waits.sort((a, b) => a.at - b.at).slice(-window).map(({ ms }) => ms);
}

/** Appends one settled duration, keeping the newest {@link SWEEP_BOUND_WINDOW}; a non-positive one measures nothing. */
export function recordSettledSweep(learner: SweepBoundLearner, elapsedMs: number): void {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  learner.settledMs.push(elapsedMs);
  if (learner.settledMs.length > SWEEP_BOUND_WINDOW) learner.settledMs.splice(0, learner.settledMs.length - SWEEP_BOUND_WINDOW);
}

/** The boot seed: settled durations from the restart-history union's rows, else the live file's (W1-T9632), in `ts`
 *  order when every row has one, so the window keeps the newest whatever order the union read returned. */
export function settledSweepDurations(rawLines: readonly string[]): number[] {
  const out: number[] = [];
  const at: number[] = [];
  for (const raw of rawLines) {
    if (!raw.includes(`"${SWEEP_SETTLED_STEP}"`)) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* a torn ledger row supplies no measurement */ continue; }
    if (row?.step === SWEEP_SETTLED_STEP && typeof row.elapsed_ms === "number" && row.elapsed_ms > 0) {
      out.push(row.elapsed_ms);
      at.push(typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN);
    }
  }
  if (at.every(Number.isFinite)) return out.map((ms, i) => ({ ms, at: at[i] })).sort((a, b) => a.at - b.at).map(({ ms }) => ms);
  return out;
}

/** Default minimum gap between two full passes started by the in-flight ticker's retrigger; it never
 *  throttles the once-per-iteration call. Why: without a retrigger, a boot whose phase held the loop
 *  for its measured mean of 38.5 minutes got one full pass for that whole span (W1-T1272). Trap:
 *  this interval is itself a route into a concurrent pass that the wall-clock bound does not cover,
 *  so {@link SweepLiveness} excludes the duplicate (W1-T2582). Forensics: docs/forensics/daemon.md. */
export const DEFAULT_SWEEP_RETRIGGER_INTERVAL_MS = 20 * 60_000;

/** BACKSTOP: no-history fallback (W1-T5761); measured run lengths govern later phases (W1-T7697). */
export const DISPATCH_PHASE_REFILL_BOUND_MS = 20 * 60_000;

/** One measured run: its task (when the start row names one) and its length. */
export interface MeasuredRun { taskId?: string; ms: number }

/** Pair starts and verdicts by run id; missing, torn or non-positive measurements contribute nothing. Each
 *  measured run is also appended to `runs` when given, so a caller can read per-task lengths (W1-T8514). */
export function dispatchRunHistory(rawLines: readonly string[], runs?: MeasuredRun[]): { totalMs: number; samples: number } {
  const starts = new Map<string, { at: number; taskId?: string }>();
  let totalMs = 0;
  let samples = 0;
  for (const raw of rawLines) {
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* a torn ledger row supplies no measurement */ continue; }
    if (!row || typeof row.run_id !== "string" || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at)) continue;
    if (row.step === "run.start") starts.set(row.run_id, { at, taskId: typeof row.task_id === "string" ? row.task_id : undefined });
    if (row.step !== "verdict") continue;
    const start = starts.get(row.run_id);
    starts.delete(row.run_id);
    if (start === undefined || at <= start.at) continue;
    totalMs += at - start.at;
    samples++;
    runs?.push({ ...(start.taskId !== undefined ? { taskId: start.taskId } : {}), ms: at - start.at });
  }
  return { totalMs, samples };
}

/** W1-T8172: the median review run length (W1-T11148: of the reviews whose `plan_only` matches `planOnly` when given), or
 *  undefined with none measured. Torn rows and unpaired or reversed ends contribute nothing. */
export function medianReviewRunMs(rawLines: readonly string[], planOnly?: boolean): number | undefined {
  return medianOf(reviewRunLengthsMs(rawLines, planOnly));
}

/** A review process names itself after its PR and the time it started. */
const REVIEW_RUN_ID = /^review-PR(\d+)-(\d{13})$/;

/** The review run lengths {@link medianReviewRunMs} takes the median of (W1-T12231: the drain predicts from all of them).
 *  `rawLines` hold the time since the last ledger rotation, often under half an hour, so a pair of rows survives only for a
 *  short review. The end row therefore gives the start by its run id; `sweep.review_started` serves the rows without one. */
function reviewRunLengthsMs(rawLines: readonly string[], planOnly?: boolean): number[] {
  const started = new Map<number, number>();
  const lengths: number[] = [];
  for (const raw of rawLines) {
    if (!raw.includes('"sweep.review_started"') && !raw.includes('"review.posted"')) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* a torn ledger row supplies no measurement */ continue; }
    const at = typeof row?.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(at)) continue;
    if (row.step === "sweep.review_started" && typeof row.pr_number === "number") started.set(row.pr_number, at);
    const pr = row.step === "review.posted" && typeof row.pr_url === "string" ? Number(/\/pull\/(\d+)$/.exec(row.pr_url)?.[1]) : NaN;
    if (Number.isNaN(pr)) continue;
    const own = REVIEW_RUN_ID.exec(String(row.run_id));
    const startedAt = own !== null && Number(own[1]) === pr ? Number(own[2]) : started.get(pr);
    started.delete(pr);
    // A verdict posted again from an earlier review took no review time.
    if (startedAt === undefined || row.review_reused === true) continue;
    if (at > startedAt && (planOnly === undefined || (row.plan_only === true) === planOnly)) lengths.push(at - startedAt);
  }
  return lengths;
}

function medianOf(lengths: number[]): number | undefined {
  if (lengths.length === 0) return undefined;
  lengths.sort((a, b) => a - b);
  const mid = lengths.length >> 1;
  return lengths.length % 2 === 1 ? lengths[mid] : (lengths[mid - 1]! + lengths[mid]!) / 2;
}

/** W1-T9808: the median fix round length, from its start to its `fix.done` row, or undefined with none measured. */
export function medianFixRoundMs(rawLines: readonly string[]): number | undefined {
  return medianOf(fixRoundLengthsMs(rawLines));
}

/** A fix round's id ends in the time the round started. */
const FIX_ROUND_START = /:(\d{13})$/;

/** The fix round lengths {@link medianFixRoundMs} takes the median of. As for reviews ({@link reviewRunLengthsMs}), a pair of
 *  rows survives a ledger rotation only for a short round, so the `fix.done` row gives the start by its round id. A round id
 *  without one is paired with its `fix.dispatch` row, less that spawn's `elapsed_ms`. */
function fixRoundLengthsMs(rawLines: readonly string[]): number[] {
  const started = new Map<string, number>();
  const lengths: number[] = [];
  for (const raw of rawLines) {
    if (!raw.includes('"fix.dispatch"') && !raw.includes('"fix.done"')) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* a torn ledger row supplies no measurement */ continue; }
    const at = typeof row?.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(at) || typeof row.round_id !== "string") continue;
    if (row.step === "fix.dispatch") started.set(row.round_id, at - (typeof row.elapsed_ms === "number" ? row.elapsed_ms : 0));
    if (row.step !== "fix.done") continue;
    const own = FIX_ROUND_START.exec(row.round_id);
    const startedAt = own !== null ? Number(own[1]) : started.get(row.round_id);
    if (startedAt === undefined) continue;
    started.delete(row.round_id);
    if (at > startedAt) lengths.push(at - startedAt);
  }
  return lengths;
}

type RestartEstimate = { ms: number | undefined; samples: number };
export type RestartWorkHistory = { yieldCost: RestartEstimate; remaining: ReadonlyMap<string, RestartEstimate> };
export const RESTART_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** W1-T8927: a seven-day sampling window, not a yield threshold; durations come only from completed observations. */
/** Read the restart comparison's complete recent corpus once at boot, including phases archived out of the live tail;
 *  it carries the settled full passes too, so the sweep-bound seed survives a restart (W1-T9632). */
/** W1-T15427: the rows stoppedCycleRow (restart-cycle.ts) bounds a predecessor's lifetime and its end by. */
const STOPPED_CYCLE_BOUNDARY_STEPS: readonly string[] = ["daemon.boot", "daemon.freshness_exit", "daemon.memory_exit",
  "daemon.signal_exit", "daemon.stop", "daemon.signal_drain.started", "daemon.signal_drain.completed"];
/** The steps {@link readRestartHistoryLines} reads; a standby's rotation cache keys its warm read by the same list (W1-T14635). */
export const RESTART_HISTORY_STEPS: readonly string[] = ["run.start", "verdict", "pr.opened", "run.phase", "recon.done", "implement.done",
  "implement.unfinished", "fallback_push.cause", SWEEP_SETTLED_STEP, EXPEDITED_STEP,
  // W1-T15196: daemon admissions preserve the turn; archived merges preserve the dependency-ready wait.
  "daemon.iteration", "verdict.merged",
  // W1-T15181: an adopted run child's spawn time and a shed signalled before the boot.
  "run_child.spawned", "run_child.abort",
  // W1-T15198: rotation archives the picks' waits, so the starvation bound's boot seed reads them here.
  DISPATCH_PICK_SCORED_STEP,
  OPS_CATALOG_HELD_STEP, OPS_CATALOG_HOLD_CLEARED_STEP,
  // W1-T11139: rotation archives the idle checkpoints, so the boot recovers a killed process's charge from the union.
  "lane.idle_changed", "lane.idle_checkpoint", "lane.idle_summary",
  "dispatch.host_headroom.escalated", "dispatch.host_headroom.cleared",
  // W1-T15427 (#21395 review): a stopped cycle's boundary, which rotation may archive before the successor's boot reads it.
  ...STOPPED_CYCLE_BOUNDARY_STEPS,
  // W1-T18392: rotation archives a park long before the wake that asks how long it lasted.
  "daemon.idle_starved.enter"];
/** W1-T17905: the archives of {@link readRestartHistoryLines}, from the digests earlier starts kept. */
export const restartHistoryDigests = (stateDir: string, extraSteps: readonly string[] = []): LedgerRotationHook =>
  bootLedgerDigests(stateDir, extraSteps.length === 0 ? "boot.restart-history" : "boot.restart-history-ops", [...RESTART_HISTORY_STEPS, ...extraSteps]);

const CLOSED_DEPENDENCY_READ_STEPS: readonly string[] =
  [CLOSED_DEPENDENCY_ESCALATED_STEP, CLOSED_DEPENDENCY_UPDATED_STEP, CLOSED_DEPENDENCY_CLEARED_STEP];
/** W1-T18384: the closed-dependency notice's own rows, however old: its issue can stay open past any window. */
export async function readClosedDependencyRows(stateDir: string): Promise<ReadonlyArray<Record<string, unknown>>> {
  const read = await ledgerRowsFor(stateDir, { steps: [...CLOSED_DEPENDENCY_READ_STEPS] }, { refuseIncomplete: true,
    rotationLines: ledgerLineDigests(stateDir, { holder: "closed-dependency", version: "1", steps: CLOSED_DEPENDENCY_READ_STEPS }) });
  if (!read.ok) throw new Error(`closed dependency history unreadable (${read.unread.length} ledger sources)`);
  return read.rows;
}

/** W1-T14707: `extraSteps` lets a caller add rows it writes and reads back itself, after the daemon's own list. */
export function readRestartHistoryLines(stateDir: string, nowMs = systemClock.now(),
  rotationRecords?: LedgerRotationHook, extraSteps: readonly string[] = []): readonly string[] {
  const sinceTs = fixedClock(nowMs - RESTART_HISTORY_WINDOW_MS).iso();
  const steps = [...RESTART_HISTORY_STEPS, ...extraSteps];
  const read = readLedgerUnionRecordsSync(stateDir, {
    rotationRecords: rotationRecords ?? restartHistoryDigests(stateDir, extraSteps),
    refuseIncomplete: true, sinceTs,
    rotationWindowMs: RESTART_HISTORY_WINDOW_MS,
    step: steps,
  });
  // W1-T15807: the refusal names the window it asked for and the steps it could not read, so it can be attributed to a window.
  if (!read.ok) {
    throw new Error(`restart history unreadable: ${[...read.unread, ...read.unclassified].join(", ")} `
      + `(window start ${sinceTs}; steps ${steps.join(", ")})`);
  }
  const lines = read.rows.map((row) => JSON.stringify(row));
  return enterKeptRead("record-read", lines, { entries: lines.length, bytes: lines.reduce((sum, line) => sum + line.length, 0) });
}

export function restartWorkHistory(rawLines: readonly string[], nowMs: number): RestartWorkHistory {
  const since = nowMs - RESTART_HISTORY_WINDOW_MS;
  const rows: Array<{ row: Record<string, unknown>; at: number }> = [];
  for (const raw of new Set(rawLines)) {
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* a torn row is not a duration */ continue; }
    if (!row || typeof row.ts !== "string" || typeof row.run_id !== "string") continue;
    const at = Date.parse(row.ts);
    if (Number.isFinite(at) && at >= since && at <= nowMs) rows.push({ row, at });
  }
  rows.sort((a, b) => a.at - b.at);
  const yields = new Map<string, { at: number; run: string }>();
  const phases = new Map<string, Map<string, number>>();
  const gaps: number[] = [];
  const durations = new Map<string, number[]>();
  for (const { row, at } of rows) {
    const run = row.run_id as string;
    const task = typeof row.task_id === "string" ? row.task_id : undefined;
    if (row.step === "run.start" && task) {
      const yielded = yields.get(task);
      if (yielded && yielded.run !== run) {
        yields.delete(task);
        if (at > yielded.at) gaps.push(at - yielded.at);
      }
    }
    if (row.step === "verdict" && row.reason === "freshness_yield" && task) yields.set(task, { at, run });
    const phase = row.step === "run.phase" ? row.waiting_on
      : row.step === "recon.done" ? "implementing"
      : row.step === "implement.done" ? "preopen_gate"
      : row.step === "implement.unfinished" ? "checkpointed"
      : row.step === "fallback_push.cause" ? "pushing" : undefined;
    if (typeof phase === "string") {
      const observed = phases.get(run) ?? new Map<string, number>();
      if (!observed.has(phase)) observed.set(phase, at);
      phases.set(run, observed);
    }
    if (row.step === "pr.opened") {
      for (const [phase, startedAt] of phases.get(run) ?? []) {
        if (at <= startedAt) continue;
        const samples = durations.get(phase) ?? [];
        samples.push(at - startedAt);
        durations.set(phase, samples);
      }
      phases.delete(run);
    }
    if (row.step === "verdict") phases.delete(run);
  }
  const estimate = (values: number[]): RestartEstimate => {
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return { ms: values.length === 0 ? undefined : values.length % 2 ? values[middle]
      : (values[middle - 1] + values[middle]) / 2, samples: values.length };
  };
  return { yieldCost: estimate(gaps), remaining: new Map([...durations].map(([phase, values]) => [phase, estimate(values)])) };
}

/** The step a pre-PR handoff writes beside its verdict, and the daemon re-writes for a receipt the live ledger
 *  holds only as a verdict row: verdicts keep the newest 200, so a parked checkpoint aged out of resumption. */
export const HANDOFF_RECEIPT_STEP = "run.freshness_handoff";
/** W1-T10896: `orphaned-by-restart` is the boot sweep's verdict for a run its own daemon restarted under. */
export const CHECKPOINT_HANDOFF_REASONS: ReadonlySet<string> = new Set(["freshness_yield", "quiet_worker_round_ended", "orphaned-by-restart"]);

export interface WorkerBoundaryCheckpoint {
  branch: string;
  headSha: string;
  resumePhase?: "preopen";
}

export const keptRunHeadRef = (branch: string): string => `refs/rmd-kept/${branch}`;

/** W1-T18479: why an unpushed head was kept, and whether its build had reached the pre-open gate. */
export interface UnpushedHeadCause { cause: "push-auth-refused" | "secret-refused"; built: boolean }

export function unpushedRunHeadKeptRow(
  taskId: string, branch: string, headSha: string, stage: string, { cause, built }: UnpushedHeadCause = { cause: "push-auth-refused", built: true },
): Record<string, unknown> {
  return { task_id: taskId, source_branch: branch, head_sha: headSha, failed_stage: stage, failed_cause: cause,
    ...(built ? { resume_at: "push", resume_phase: "preopen" } : { resume_at: "implement" }), pushed: false, kept_ref: keptRunHeadRef(branch) };
}

const checkpointPhase = (row: Record<string, unknown>): { resumePhase?: "preopen" } =>
  row.reason === "orphaned-by-restart" || row.resume_phase === "preopen" ? { resumePhase: "preopen" } : {};

/** A pre-PR handoff's exact pushed head is resumable; any later verdict replaces that receipt, except a failed
 *  restore, which consumed nothing (W1-T7806). A matching checkpoint drop consumes the receipt;
 *  a `run.freshness_handoff` row is a receipt too (W1-T7747). W1-T8676: an `implement.checkpoint_kept` row,
 *  which run-task writes right after a worker-error verdict of the run that restored the checkpoint, re-pends
 *  the exact receipt that verdict consumed. A run refused before it could restore (a stale engine's lockfile,
 *  2026-10-17 W1-T9089) consumed nothing either; its verdict left the P1 run-branch-already-pushed for 5 h. */
export function pendingWorkerBoundaryHandoffs(rawLines: readonly string[]): Map<string, WorkerBoundaryCheckpoint> {
  const pending = new Map<string, WorkerBoundaryCheckpoint>();
  const resumable = (taskId: string, branch: unknown, headSha: unknown): branch is string =>
    typeof branch === "string" && branch.startsWith(`run-${taskId}-`) && /^run-.+-[0-9]+$/.test(branch) &&
    typeof headSha === "string" && /^[a-f0-9]{40}$/.test(headSha);
  for (const raw of rawLines) {
    let row: Record<string, unknown>;
    try { row = JSON.parse(raw); } catch (error) { /* malformed rows establish no ownership */ continue; }
    if (!row || typeof row.task_id !== "string") continue;
    if (row.step === "implement.checkpoint_dropped") {
      const prior = pending.get(row.task_id);
      if (prior && row.source_branch === prior.branch && row.head_sha === prior.headSha) pending.delete(row.task_id);
      continue;
    }
    if (row.step === "implement.checkpoint_kept") {
      if (resumable(row.task_id, row.source_branch, row.head_sha)) pending.set(row.task_id, { branch: row.source_branch, headSha: String(row.head_sha), ...checkpointPhase(row) });
      continue;
    }
    const receipt = row.step === HANDOFF_RECEIPT_STEP ? row.waiting_on !== "pr" && row.waiting_on !== "ci"
      : row.step === "verdict" && row.verdict === "handed_off" && typeof row.reason === "string" &&
        CHECKPOINT_HANDOFF_REASONS.has(row.reason) && !row.pr_url;
    if (row.step !== "verdict" && !receipt) continue;
    if (row.verdict === "no_pr" && row.reason === "restart_checkpoint_restore_failed") continue;
    if (row.step === "verdict" && typeof row.stage === "string" && PRE_RESTORE_RUN_VERDICT_STAGES.has(row.stage)) continue;
    pending.delete(row.task_id);
    if (receipt && resumable(row.task_id, row.branch, row.head_sha)) {
      pending.set(row.task_id, { branch: row.branch, headSha: String(row.head_sha), ...checkpointPhase(row) });
    }
  }
  return pending;
}

/** W1-T9819: fold existing boot/settle rows, never read the ledger in a selection pass. */
export function endedRunBranchEvidence(rawLines: readonly string[]): {
  endedRunIds: Set<string>; longestSettledRunMs?: number;
} {
  const endedRunIds = new Set<string>();
  const records: LedgerRecord[] = [];
  for (const raw of rawLines) {
    let row: LedgerRecord;
    try { row = JSON.parse(raw); } catch (error) { /* a torn row proves no ended run */ continue; }
    if (!row || typeof row.run_id !== "string" || row.run_id === "") continue;
    if (row.step === "verdict") endedRunIds.add(row.run_id);
    if (row.step === "run.start" || row.step === "verdict") records.push(row);
  }
  let longestSettledRunMs: number | undefined;
  for (const { spansMs } of settledSpansByClass(records).values()) {
    for (const ms of spansMs) {
      if (longestSettledRunMs === undefined || ms > longestSettledRunMs) longestSettledRunMs = ms;
    }
  }
  return { endedRunIds, longestSettledRunMs };
}

/** The pending receipts whose only live record is a verdict row — what the daemon re-writes at boot. */
export function handoffReceiptsToCarry(rawLines: readonly string[]): Array<[string, WorkerBoundaryCheckpoint]> {
  const recorded = new Set<string>();
  for (const raw of rawLines) {
    if (!raw.includes(HANDOFF_RECEIPT_STEP)) continue;
    try {
      const row = JSON.parse(raw) as Record<string, unknown>;
      if (row?.step === HANDOFF_RECEIPT_STEP) recorded.add(`${String(row.task_id)}|${String(row.branch)}|${String(row.head_sha)}`);
    } catch (error) { /* a torn row records nothing */ continue; }
  }
  return [...pendingWorkerBoundaryHandoffs(rawLines)].filter(([taskId, r]) => !recorded.has(`${taskId}|${r.branch}|${r.headSha}`));
}

/** W1-T5720 — BACKSTOP: the longest tick 1's cadences and the garden fan-out wait, from boot, for the
 *  first full pass. That pass's own 559 s bound normally opens the gate first, so this fires never. */
export const BOOT_CADENCE_GATE_BOUND_MS = 10 * 60_000;
/** How long a running tick goes before the due timer asks auto-triage again; its policy still decides any fire. */
export const AUTO_TRIAGE_REARM_MS = 15 * 60_000;
/** W1-T18007: how long a running tick goes before the due timer reads GitHub's request limits again. */
export const GH_QUOTA_REARM_MS = 15 * 60_000;

/** W1-T9119: the decompressed bytes the retro check's ledger read would open, and the rotations behind the figure. */
export interface RetroReadProjection { projectedBytes: number; rotations: number; undigested: number; unreadable?: string[] }

/** W1-T9119: the reads a `checkRetroTrigger` may carry as properties (see buildRetroDaemonHooks); `deps` fields win. */
export interface RetroCheckCompanions {
  projectRetroReadCost?: () => Promise<RetroReadProjection>;
  readRetroHistory?: () => Promise<{ retroTriggeredAtMs: number[]; fallbackIntervalMs: number }>;
}

/** W1-T9119: the retro's recent `retro_triggered` gaps considered when learning its expected interval. */
const RETRO_INTERVAL_SAMPLE = 8;

/** W1-T9119: one run of consecutive retro deferrals of one reason class. */
interface RetroDeferralEpisode {
  reasonClass: string;
  firstAtMs: number;
  lastAtMs: number;
  observations: number;
  gapsMs: number[];
  named: boolean;
}

/** W1-T5720: the tick-1 rungs the boot gate holds, by their deps key, each ledgered when deferred. */
const BOOT_GATED_CADENCES = [
  "sweepOrphans", "sweepFeedbackLanding", "checkGithubPosture", "checkMeasurementCadence", "checkDigestCadence",
  "checkLedgerCompaction", "checkBenchmarkCohort", "checkCiLearningCadence", "checkBoardReview", "checkIntakeRungs",
  "checkRetroTrigger", "checkWipeTestCadence", "checkAutoTriage",
] as const satisfies ReadonlyArray<keyof DaemonDeps>;

/** Freshness restart uses EX_TEMPFAIL (75), distinct from crash 1 (W1-T490).
 * Keep deploy/entrypoint.sh's duplicate in sync: test/entrypoint-boot.test.ts is the falsifier.
 * Forensics: docs/forensics/daemon.md. */
export const DAEMON_EXIT_STALE = 75;

/** Blocked passes preserve docker's crash budget; genuine errors keep 1 (W1-T2537).
 * A red board previously exhausted that budget: docs/forensics/daemon.md (2026-08-30). */
export const DAEMON_EXIT_BLOCKED = 76;

/** Environmental refusals use classifyFailure's shared classification, preserving the crash budget
 * (W1-T2546). Forensics: docs/forensics/daemon.md. */
export const DAEMON_EXIT_ENVIRONMENTAL = 77;

/** A positively empty dedicated queue hands control to the zero-token shell supervisor. */
export const DAEMON_EXIT_IDLE_STARVED = DAEMON_PARK_EXIT_CODE;

/** W1-T14546: the daemon handed its run to a standby it started; the entrypoint watches that successor by pid.
 * Keep deploy/entrypoint-supervise.sh's duplicate in sync: test/entrypoint-boot.test.ts is the falsifier. */
export const DAEMON_EXIT_HANDED_OFF = 79;

/** Restart at a fraction of V8's reported limit so NODE_OPTIONS changes cannot stale a byte bound.
 * The remaining quarter lets the detecting tick allocate to log and return (W1-T3335).
 * Forensics: docs/forensics/daemon.md. */
export const HEAP_PRESSURE_RESTART_FRACTION = 0.75;

/** W1-T3335: pure pressure decision; returns detail or undefined without allocating a test heap.
 * Unreadable/non-positive limits are not pressure: treating them as such would restart forever. */
export function heapPressureDetail(
  stats: { used_heap_size: number; heap_size_limit: number },
  fraction: number = HEAP_PRESSURE_RESTART_FRACTION,
): string | undefined {
  const { used_heap_size: used, heap_size_limit: limit } = stats;
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return undefined;
  const usedFraction = used / limit;
  if (usedFraction < fraction) return undefined;
  return (
    `heap at ${Math.round(usedFraction * 100)}% of V8's ${Math.round(limit / 1e6)} MB limit ` +
    `(${Math.round(used / 1e6)} MB used) — restarting at a tick boundary rather than aborting mid-pass`
  );
}

/** Injectable V8 heap accounting without a module mock (Rule 18). */
export function v8HeapStatistics(): { used_heap_size: number; heap_size_limit: number } {
  const s = getHeapStatistics();
  return { used_heap_size: s.used_heap_size, heap_size_limit: s.heap_size_limit };
}

/** Pure exit mapping, testable without spawning (operator 2026-07-21; Rule 18).
 * Deliberate stops use 0; other reasons restart. Pause/headroom must idle instead (DaemonStopReason).
 * Routine restarts once spent docker's crash budget (W1-T490): docs/forensics/daemon.md. */
export function daemonExitCode(stopReason: DaemonStopReason): number {
  if (stopReason === "stopped" || stopReason === "max_reached") return 0;
  if (stopReason === "stale") return DAEMON_EXIT_STALE;
  // W1-T3335: reuse entrypoint's non-crash 75 arm (5s pause, re-sync, budget untouched).
  // It logs "freshness"; the ledger retains the true reason. A new arm needs an image rebuild.
  if (stopReason === "heap_pressure") return DAEMON_EXIT_STALE;
  // Errors fall through to crash exit 1, preserving docker's on-failure budget (W1-T2537).
  if (stopReason === "blocked") return DAEMON_EXIT_BLOCKED;
  if (stopReason === "idle_starved") return DAEMON_EXIT_IDLE_STARVED;
  return 1;
}

/** Match task prefix AND `Command failed: `; a prefix alone includes daemon defects (W1-T2546).
 * Both drain.ts worker-failure sites emit `${taskId}: ${message}`; phase-bearing admission/reporting
 * faults and unprefixed errors keep exit 1 (both-arm negative-reachability fixtures).
 * W1-T3319 replaces W1-T3310's anchored banner match, which missed GitHub read failures. */
export const PER_TASK_FAILURE_RE = /^W\d+-T[0-9A-Za-z]+: Command failed: /;

/** Summary classification keeps stop detail separate from daemonExitCode's point-free callers:
 * a second parameter there would receive an array index (W1-T2546).
 * Transients take 77 before task failures take 76; daemon defects and unknown errors keep 1.
 * Exits 75/76/77 still reach docker after 100 bounded retries: docs/forensics/daemon.md. */
export function daemonExitCodeForSummary(summary: Pick<DaemonSummary, "stopReason" | "stopDetail" | "handedOff">): number {
  if (summary.handedOff) return DAEMON_EXIT_HANDED_OFF;
  if (summary.stopReason !== "error") return daemonExitCode(summary.stopReason);
  const detail = summary.stopDetail;
  if (detail !== undefined && classifyFailure({ text: detail }) === "transient") return DAEMON_EXIT_ENVIRONMENTAL;
  if (detail !== undefined && PER_TASK_FAILURE_RE.test(detail)) return DAEMON_EXIT_BLOCKED;
  return daemonExitCode(summary.stopReason);
}

// W1-T14200: the time-to-reset curve moved to headroom.ts so the provider auction reads it without a
// daemon.ts edge; re-exported here so every existing caller is unchanged.
export { buildDefaultHeadroomPolicy, resolveHeadroomLimitPct, type HeadroomPolicy, type HeadroomPolicyRule } from "./headroom.js";

const MONTH_ABBRS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_ABBRS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** `h` in 1-12 + `ampm` ("am"/"pm") → 24-hour `h`, with the 12am/12pm fix-up. */
function to24Hour(h: number, ampm: string): number {
  const hour = h % 12;
  return /pm/i.test(ampm) ? hour + 12 : hour;
}

/** Best-effort parse of a free-form usage reset string into an absolute instant, resolved as the nearest instant at or
 * after `now`. Returns `null` when the text matches no recognised shape, and callers must treat `null` conservatively
 * and never throw: the numeric percent check stays the real safety gate. Recognised shapes, every one actually
 * observed: month-and-day with a clock time, with or without "at"; a bare clock time; a bare weekday name; and
 * ISO-8601 with an offset. The ISO form is additive — no human shape's regex accepts a `T` separator or an offset
 * suffix, so every shape that matched before still matches (W1-T482). */
const UNRECOGNISED_RESET_MAX_LEN = 200;

/** Every window a previous process already announced an unrecognised reset for. The ledger is the
 *  store, so no new state file exists. Keyed on `window`, not `raw`: a microsecond-precision reset
 *  defeats a raw key outright, so the bound never bound anything — measured 56-for-56 and
 *  335-for-335 fired, zero suppressed, on two independent ledgers (W1-T482). Forensics: docs/forensics/daemon.md. */
export function priorUnrecognisedResetStrings(lines: ReadonlyArray<Record<string, unknown>>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const l of lines) {
    if (l.step === "daemon.usage_reset_unrecognised" && typeof l.window === "string") out.add(l.window);
  }
  return out;
}

/** W1-T3691: rebuild stale-reviewer recurrence after restart from readLedgerLines (W1-T3216).
 * A restart on unchanged code must retain its streak (design v's fourth-test falsifier).
 * Scan the whole ledger like priorUnrecognisedResetStrings; skip torn rows without failing. */
export function priorStaleReviewerRecurrenceState(rawLedgerLines: readonly string[]): StaleReviewerRecurrenceState | undefined {
  let requestedForSha: string | undefined;
  for (const raw of rawLedgerLines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // torn/malformed line — skip it, never take out the whole read (same discipline as
      // readLedgerLines' own "torn" handling, run-task.ts's readQuestionsNdjson).
      continue;
    }
    if (row.step === "review.stale_reviewer_restart_requested" && typeof row.code_sha === "string") {
      requestedForSha = row.code_sha;
    }
  }
  return requestedForSha === undefined ? undefined : { codeSha: requestedForSha, streak: 1, restartRequested: true };
}

/** W1-T9124 — which of a completed pass's open PRs had their body edited with no new head since their last
 *  delivered verdict. Reads the ledger through the SAME `DaemonDeps.readLedgerLines` seam; a torn line is skipped,
 *  as {@link priorStaleReviewerRecurrenceState} does. Empty when the pass reported no PR views. */
export function staleBodyFindingsForTick(
  views: readonly StaleBodyPrView[] | undefined,
  readLedgerLines: (() => readonly string[]) | undefined,
): StaleBodyFinding[] {
  if (!views || views.length === 0 || !readLedgerLines) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const raw of readLedgerLines()) {
    try {
      rows.push(JSON.parse(raw) as Record<string, unknown>);
    } catch (e) {
      // torn/malformed line: skipped so one bad row cannot blind the detector to the rest of the ledger
      void e;
    }
  }
  return detectStaleBody(views, rows);
}

/** W1-T5476 — the terminal verdicts `postReviewStatusGuarded` withheld for stale reviewer code at or after
 *  `sinceMs`, read through `DaemonDeps.readLedgerLines`: review subprocesses write the refusals, so the ledger
 *  is the only place this process sees them. A torn line is counted, and a failed read is its own outcome.
 *  W1-T5530 DECISION: a refusal whose freshness is "unreadable" is counted apart and adds NO restart pressure.
 *  All 12 distinct ones in the live ledger (09-20..09-30) were `git fetch origin failed`: ref-lock races on the
 *  shared .git, or a reflog it could not append to. A restart fixes neither, so `unreadable` stays off the bound. */
export function withheldReviewsSince(
  readLedgerLines: () => readonly string[],
  sinceMs: number,
  /** W1-T15462: handed the lines this one read, so a second reader of the same decision scans nothing again. */
  onRead?: (lines: readonly string[]) => void,
): { kind: "counted"; withheld: number; unreadable: number; unparseable: number } | { kind: "unreadable"; error: string } {
  let rawLedgerLines: readonly string[];
  try {
    rawLedgerLines = readLedgerLines();
  } catch (error) {
    return { kind: "unreadable", error: String((error as Error)?.message ?? error) };
  }
  onRead?.(rawLedgerLines);
  let withheld = 0;
  let unreadable = 0;
  let unparseable = 0;
  for (const raw of rawLedgerLines) {
    if (!raw.includes('"review.post_refused"')) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // A torn refusal line is counted, so the decision row names it instead of reading it as none.
      unparseable++;
      continue;
    }
    if (row.step !== "review.post_refused" || !(typeof row.ts === "string" && Date.parse(row.ts) >= sinceMs)) continue;
    if (row.reviewer_code_freshness === "stale") withheld++;
    else if (row.reviewer_code_freshness === "unreadable") unreadable++;
  }
  return { kind: "counted", withheld, unreadable, unparseable };
}

/** W1-T5344 — the first park after one task's delivery failure. Policy (design): long enough that
 *  the next tick does not re-pick a task whose push a gate just refused, short enough that a fix
 *  merged meanwhile is picked up within the hour. Forensics: docs/forensics/daemon.md. */
export const LANE_DELIVERY_BACKOFF_FLOOR_MS = 30 * 60_000;

/** W1-T5344 — BACKSTOP: the ceiling the doubling park stops at. It binds only once a task has
 *  already failed delivery five times running, so a task that fails every attempt is still
 *  re-offered a few times a day rather than never. */
export const LANE_DELIVERY_BACKOFF_CEILING_MS = 6 * 60 * 60_000;

/** W1-T5344 — the park for the Nth consecutive delivery failure of one task: the floor, doubled per
 *  repeat, held at the ceiling. A non-positive streak is floored to the first rung. */
export function laneDeliveryBackoffMs(consecutive: number): number {
  const rung = Math.max(1, Math.floor(consecutive));
  return Math.min(LANE_DELIVERY_BACKOFF_FLOOR_MS * 2 ** (rung - 1), LANE_DELIVERY_BACKOFF_CEILING_MS);
}

/** W1-T5344 — one task's delivery-failure park: its consecutive streak, the instant it may be
 *  offered again, and the shard revision it failed on (a new revision clears the park). */
export interface LaneDeliveryPark {
  consecutive: number;
  parkedUntilMs: number;
  revision: string | undefined;
}

/** W1-T5344 — rebuilds the per-task delivery parks across a restart from the `daemon.lane_failed`
 *  rows this process family wrote, so a boot neither re-dispatches a parked task at once (the loop
 *  that ended the process four times in a row for W1-T3116) nor resets its streak. A later
 *  `dispatch.settled_set` that FULFILLED the task ends its streak. A torn line or a row missing a
 *  numeric streak/instant is skipped, never guessed at. Same raw-line contract as
 *  {@link priorStaleReviewerRecurrenceState}. */
export function priorLaneDeliveryParks(rawLedgerLines: readonly string[]): Map<string, LaneDeliveryPark> {
  const parks = new Map<string, LaneDeliveryPark>();
  for (const raw of rawLedgerLines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // torn/malformed line — skipped, exactly as priorStaleReviewerRecurrenceState above skips it
      continue;
    }
    if (row.step === "dispatch.settled_set" && Array.isArray(row.tasks)) {
      for (const lane of row.tasks as Array<{ id?: unknown; status?: unknown }>) {
        if (typeof lane?.id === "string" && lane.status === "fulfilled") parks.delete(lane.id);
      }
      continue;
    }
    if (row.step !== "daemon.lane_failed" || typeof row.task !== "string") continue;
    if (typeof row.consecutive !== "number" || typeof row.parked_until_ms !== "number") continue;
    parks.set(row.task, {
      consecutive: row.consecutive,
      parkedUntilMs: row.parked_until_ms,
      revision: typeof row.revision === "string" ? row.revision : undefined,
    });
  }
  return parks;
}

export function parseResetInstant(raw: string, now: Date): Date | null {
  const text = raw.trim();

  const monthDay = /^([A-Za-z]{3,9})\s+(\d{1,2})\s*(?:,|at)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(text);
  if (monthDay) {
    const monthIdx = MONTH_ABBRS.indexOf(monthDay[1].slice(0, 3).toLowerCase());
    if (monthIdx === -1) return null;
    const day = Number(monthDay[2]);
    const hour = to24Hour(Number(monthDay[3]), monthDay[5]);
    const minute = monthDay[4] ? Number(monthDay[4]) : 0;
    const year = now.getFullYear();
    let candidate = new Date(year, monthIdx, day, hour, minute, 0, 0);
    if (candidate.getTime() < now.getTime()) candidate = new Date(year + 1, monthIdx, day, hour, minute, 0, 0);
    return candidate;
  }

  const timeOnly = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(text);
  if (timeOnly) {
    const hour = to24Hour(Number(timeOnly[1]), timeOnly[3]);
    const minute = timeOnly[2] ? Number(timeOnly[2]) : 0;
    let candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
    // Roll to "tomorrow, same wall-clock time" via the LOCAL CALENDAR (day + 1
    // in the Date constructor, which normalizes month/year overflow itself),
    // never by adding 24h in milliseconds: a fixed-ms roll crosses a DST
    // transition an hour off (e.g. spring-forward turns "3pm" into 4pm local
    // the next day). The calendar constructor re-resolves the wall-clock
    // fields against whatever UTC offset the target date actually has.
    if (candidate.getTime() < now.getTime()) {
      candidate = new Date(candidate.getFullYear(), candidate.getMonth(), candidate.getDate() + 1, hour, minute, 0, 0);
    }
    return candidate;
  }

  const weekday = /^(sun(day)?|mon(day)?|tue(s(day)?)?|wed(nesday)?|thu(r(s(day)?)?)?|fri(day)?|sat(urday)?)$/i.exec(text);
  if (weekday) {
    const target = WEEKDAY_ABBRS.indexOf(text.slice(0, 3).toLowerCase());
    if (target === -1) return null;
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    let deltaDays = (target - startOfToday.getDay() + 7) % 7;
    // A bare weekday matching TODAY, with no time of day given, is read as NEXT week's occurrence, not "already
    // underway" — the conservative (larger hours-to-reset, never-relax-on-ambiguity) reading.
    if (deltaDays === 0) deltaDays = 7;
    return new Date(startOfToday.getTime() + deltaDays * 24 * 3_600_000);
  }

  // A strict shape check first, never handing the text straight to `Date.parse`: that accepts a
  // wide, engine-dependent grab-bag of non-ISO strings, and this function's `null` contract is
  // load-bearing for the conservative fallback in `resolveHeadroomLimitPct`.
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(text);
  if (iso) {
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  return null;
}

/** Round an instant to the nearest hour. The upstream has phrased the same intended reset two ways a
 *  minute apart across consecutive boots ("Jul 21 at 12am" versus "Jul 20 at 11:59pm"), and sub-hour
 *  jitter is meaningless for these windows, so rounding it away is what makes the two render alike. */
export function canonicalizeResetInstant(d: Date): Date {
  const hourMs = 3_600_000;
  return new Date(Math.round(d.getTime() / hourMs) * hourMs);
}

/** Canonical rendering of a resolved reset instant as a fixed UTC ISO string, so the same instant
 *  renders identically on every boot however the upstream phrased it. Used for logging and
 *  display; the raw `UsageWindow.resetsAt` is untouched everywhere else. */
export function formatResetInstant(d: Date): string {
  return canonicalizeResetInstant(d).toISOString();
}

/** One window's headroom reading, resolved against the time-aware ceiling. */
interface ResolvedWindow {
  window: string;
  percentUsed: number;
  resetsAt: string;
  /** Canonical rendering of the parsed reset instant, or the raw string when unparseable. */
  resetsAtDisplay: string;
  limitPct: number;
}

/** The daemon's own per-window headroom resolution, applying the time-aware ceiling per window because
 *  a session window and a weekly cap reset on different clocks. Returns every window most-burned
 *  first, so telemetry and enforcement share one resolution. Not `headroom.ts`'s flat predicate. */
function resolveHeadroomWindows(
  snap: UsageSnapshot,
  now: Date,
  policy: HeadroomPolicy,
  /** Called for state (b) only — a reset clause was present and unrecognised. Appended last and optional, so no
   * existing caller shifts. Emission lives at the call site rather than inside `parseResetInstant`, whose purity is
   * why it is testable and why it must not learn about ledgers. */
  onUnrecognisedReset?: (window: string, raw: string) => void,
): ResolvedWindow[] {
  // `resetsAt` is OPTIONAL on a `UsageWindow` (headroom.ts): the CLI emits weekly lines with no
  // `· resets …` clause at all. Carried through as possibly-absent rather than coerced here, so
  // the two distinct cases below stay distinguishable.
  const windows: Array<{ window: string; percentUsed: number; resetsAt?: string }> = [
    ...(snap.session ? [{ window: "session (5h)", percentUsed: snap.session.percentUsed, resetsAt: snap.session.resetsAt }] : []),
    ...snap.weekly.map((w) => ({ window: `weekly (${w.label})`, percentUsed: w.percentUsed, resetsAt: w.resetsAt })),
  ];
  return windows
    .map((w) => {
      // Three states, and the ceiling treats the last two identically on purpose:
      //   (a) reset present and parseable   -> a real hoursToReset; the time-aware curve applies.
      //   (b) reset present but unparseable -> null, per parseResetInstant's own contract.
      const instant = w.resetsAt !== undefined ? parseResetInstant(w.resetsAt, now) : null;
        // State (b) only. An absent clause is the normal shape for a weekly line and must never fire
        // this: recon-FH measured 184 legitimate "unknown" sentinels against 56 raw passthroughs. The two
        // are separable only here — four lines down the distinction collapses into the sentinel.
        if (w.resetsAt !== undefined && instant === null) onUnrecognisedReset?.(w.window, w.resetsAt);
      const hoursToReset = instant ? (instant.getTime() - now.getTime()) / 3_600_000 : null;
      return {
        ...w,
        // The sentinel is applied HERE, at the one render/record boundary, so `resets_at` on the
        // ledger line and the escalation issue read "unknown" rather than the word "undefined".
        resetsAt: w.resetsAt ?? RESET_UNKNOWN,
        resetsAtDisplay: instant ? formatResetInstant(instant) : (w.resetsAt ?? RESET_UNKNOWN),
        limitPct: resolveHeadroomLimitPct(hoursToReset, policy),
      };
    })
    .sort((a, b) => b.percentUsed - a.percentUsed); // most-burned first
}

/** Default: escalate to the same in-process idle heartbeat as a confirmed breach after this many
 *  consecutive unreadable usage reads. Bounded rather than immediate because recon R-7 found the
 *  read unavailable about 78% of the time, so failing closed on the first miss would halt the fleet
 *  most of the time. Resolves to {@link UNREADABLE_DEGRADED_LIMIT} so the drain and the daemon
 *  cannot drift apart (W1-T290). Forensics: docs/forensics/daemon.md. */
export const DEFAULT_UNREADABLE_DEGRADED_LIMIT = UNREADABLE_DEGRADED_LIMIT;

/** The park ceiling. Resolves to {@link DEPLOY_IDLE_DEFER_CEILING_MS} rather than re-spelling the number, because two
 * independent literals drift and one shared export cannot. The deploy supervisor already settled the argument: a
 * fleet that never goes idle still gets through after thirty minutes, ledgered as forced. */
export const HEADROOM_PARK_CEILING_MS = DEPLOY_IDLE_DEFER_CEILING_MS;

/** {@link evaluateHeadroomPark}'s result — deliberately {@link evaluateIdleGate}'s shape. */
export interface HeadroomParkGate {
  /** Parked this tick: unreadable beyond the bounded allowance. */
  parked: boolean;
  /** May the daemon dispatch anyway, because the ceiling fired? */
  forced: boolean;
  /** How long this park episode has run; 0 when not parked or on its first tick. */
  waitedMs: number;
}

/** The park with a ceiling — the counterpart of {@link evaluateIdleGate}, same shape on purpose. Why:
 *  the degraded branch had no ceiling and no exit of its own, so a probe that cannot recover parked
 *  the fleet permanently about four minutes after boot while every liveness indicator stayed
 *  healthy. An undefined `parkedSinceMs` reads as a fresh park, so a caller that does not track the
 *  clock degrades to the old unbounded park. Forensics: docs/forensics/daemon.md. */
export function evaluateHeadroomPark(
  consecutiveUnreadable: number,
  degradedLimit: number,
  parkedSinceMs: number | undefined,
  nowMs: number,
  ceilingMs: number = HEADROOM_PARK_CEILING_MS,
): HeadroomParkGate {
  if (consecutiveUnreadable <= degradedLimit) return { parked: false, forced: false, waitedMs: 0 };
  const waitedMs = parkedSinceMs === undefined ? 0 : Math.max(0, nowMs - parkedSinceMs);
  return { parked: true, forced: waitedMs >= ceilingMs, waitedMs };
}

export interface DaemonOpts {
  /** 
   * Optional iteration cap (a bounded supervised run, or a test). Absent ⇒ unbounded — the real daemon runs until
   * STOP, a block, or headroom. */
  max?: number;
  /** Idle-poll pace in ms when nothing is currently runnable (default {@link DEFAULT_POLL_INTERVAL_MS}). */
  pollIntervalMs?: number;
  /** The headroom governor switch (operator ruling fb-1784894405468-a4153e). When false, headroom is still read and
   * ledgered every cycle but never gates dispatch, and an unreadable read is absent telemetry rather than a hold.
   * Defaults true here and in the live entry's own resolution, so the library and an unconfigured install agree. */
  headroomEnabled?: boolean;
  /** At or above this percent on any window, on a day the ceiling holds, the loop idles in process.
   *  Ignored when `headroomPolicy` is also supplied — that curve wins outright. Threading this still
   *  builds a full {@link HeadroomPolicy} rather than a flat ceiling. */
  headroomLimitPct?: number;
  /** The time-to-reset to ceiling curve (policy data, rule 2). Supply a different curve here to
   *  retune the reserve without a source change. */
  headroomPolicy?: HeadroomPolicy;
  /** Consecutive unreadable usage reads allowed before the daemon escalates to the in-process idle
   *  heartbeat. A single successful read resets the count to zero. */
  unreadableDegradedLimit?: number;
  /** How long the governor may stay parked before dispatching blind for one tick. Injectable so the
   *  park is reachable in a test without a real thirty-minute wait. */
  headroomParkCeilingMs?: number;
  /** The spawn-infra backoff ceiling in ms: consecutive failures double the poll interval up to
   *  this cap. Policy data (rule 2), retunable without a source change (W1-T113). */
  maxSpawnInfraBackoffMs?: number;
  /** The cross-task API-window-hold ceiling in ms — the same doubling-capped shape
   *  `maxSpawnInfraBackoffMs` uses, for a different signal. Policy data (rule 2). See
   *  {@link reasonAboutApiWindow} for why task identity is the discriminator (W1-T2517). */
  maxApiWindowHoldMs?: number;
  /** Shadow-mode width for this tick's dispatch batch — `SweepPolicy.dispatchLanes` (policy data, rule 2),
   *  resolved by the real command, never re-derived here. Enforce mode sizes the build pool from the governor.
   *  Forensics: docs/forensics/daemon.md. */
  laneCount?: number;
  /** Record dispatch selection timings. Defaults on. */
  selectionTiming?: boolean;
  /** `SweepPolicy.wipLimit` (W1-T121), threaded through only to size a batch of two or more lanes, exactly as
   * `runDrainLanes` does. Distinct from `checkQueueGovernor`, which stops new dispatch outright for the whole tick;
   * this is how many lanes still fit under the ceiling right now. Without it a wide batch could overshoot by up to
   * `laneCount - 1` before the next tick caught it. Never consulted at one lane, whose budget is 1 unconditionally. */
  wipLimit?: number;
  /** Open-PR build backoff policy (`SweepPolicy.buildBackoff`, open-pr-build-backoff.ts). With
   *  `DaemonDeps.boardOpenPrCount` it lowers the build-lane ceiling as the open board grows, at every
   *  lane count, including one. Absent, the build lanes are sized as before. */
  buildBackoff?: OpenPrBuildBackoffPolicy;
  /** The wall-clock bound in ms on the full reconciliation pass. Policy data (rule 2): the real entry threads the
   * policy value, never a literal at the call site. A pass still in flight after this many real ms is abandoned — the
   * tick ledgers it and returns control rather than awaiting forever. Why: a fix-rung worker's shell loop with no
   * exit condition parked the daemon up to 165 minutes (W1-T1044). W1-T9563: a full pass uses it only as the cold
   * start; once enough passes settle the bound is learned ({@link learnedSweepBound}). Review drains keep this value. */
  sweepWallClockBoundMs?: number;
  /** The minimum gap in ms between two retriggers fired while an in-flight ticker holds the loop.
   *  Distinct from the bound above, which limits how long any one pass may run; this limits how
   *  often a new one may start. Never consulted by the once-per-iteration call (W1-T1272). */
  sweepRetriggerIntervalMs?: number;
  /** W1-T5720: the boot gate's bound in real ms (default {@link BOOT_CADENCE_GATE_BOUND_MS}). */
  bootCadenceGateBoundMs?: number;
  /** How long a running tick goes before the due timer checks auto-triage again (default {@link AUTO_TRIAGE_REARM_MS}). */
  autoTriageRearmMs?: number;
  /** W1-T17994: the least time between the end of one feedback landing and the start of the next, whichever path asks
   *  for it (default: one poll interval, the pace an idle loop has always landed at). */
  feedbackLandingRearmMs?: number;
  /** W1-T18007: how long a running tick goes before the due timer reads GitHub's request limits again (default
   *  {@link GH_QUOTA_REARM_MS}). A tick's top always reads them. */
  ghQuotaRearmMs?: number;
  /** How long a lifetime runs before a freshness restart may take it (default {@link FRESHNESS_MIN_LIFETIME_MS}, the
   *  operator ruling of 2026-10-17). A test of a different restart mechanic passes 0 to reach it at once. */
  freshnessMinLifetimeMs?: number;
  freshnessScoreLimit?: number;
  freshnessStalenessHorizonMs?: number;
  freshnessQuietWindowMs?: number;
  /** W1-T12231: `freshnessRestart.likelyFraction` (default {@link FRESHNESS_LIKELY_FRACTION}). */
  freshnessLikelyFraction?: number;
  /** W1-T12231: `freshnessRestart.maxDrainWaitMs` (default {@link FRESHNESS_MAX_DRAIN_WAIT_MS}). */
  freshnessMaxDrainWaitMs?: number;
  /** W1-T12230: `freshnessRestart.loopOnlyHorizonMs` (default `freshnessStalenessHorizonMs`, one horizon for both). */
  freshnessLoopOnlyHorizonMs?: number;
  freshnessRestartCaps?: RestartBoundCaps;
}

/** A non-stale freshness verdict must name the decision arm that produced it. `unassessed` deliberately retains the
 * service status: `guarded` and `degraded` both decline a restart, but only the latter means the daemon could not
 * read its own freshness. The optional shape preserves existing injected test seams; the real service adapter always
 * supplies it (W1-T3756). */
export type DaemonFreshnessNotStale =
  | { arm: "unassessed"; serviceStatus: "guarded" | "degraded"; detail?: string }
  | { arm: "dirty"; oldSha?: string; newSha?: string; behind?: boolean; dirty_paths?: readonly string[];
      changes?: readonly DeployWorthChange[] }
  | { arm: "up_to_date" }
  | { arm: "immaterial"; oldSha: string; newSha: string; basis?: "closure" | "prefix"; outsideClosure?: number; closureUnreadable?: string };

/** The result of comparing this process's own boot sha against origin/main (W1-T126). `stale` carries the sha pair, so
 * the caller and the ledger line it drives name exactly what advanced. `installNeeded` means the pull also changed
 * the manifest or lockfile, so the install runs before the loop stops for restart, never after, and a stale
 * dependency tree never survives into the relaunched process (W1-T151). */
export type DaemonFreshness =
  | { stale: false; notStale?: DaemonFreshnessNotStale }
  | { stale: true; oldSha: string; newSha: string; installNeeded?: boolean; changes?: readonly DeployWorthChange[];
      /** The tree was behind before this reading could say so (a live edit held it, live-edit-ladder.ts). */
      staleSinceMs?: number;
      /** W1-T11327: a requested restart in place, whose sha pair is this process's own boot sha twice. */
      restartRequest?: { origin: string; requestedAt: string } };

/** W1-T5282 — the real wiring's reading is awaited, its `git fetch` off the loop; a sync reading stays sync. */
/** W1-T5723: start, adopt, restart or discard the cadence child; only its settle is detached. */
function startMeasurementCadenceChild(
  runner: MeasurementCadenceChildRunner,
  fire: boolean,
  reason: string | undefined,
  log: (step: string, extra?: Record<string, unknown>) => void,
): void {
  let outcome: ReturnType<MeasurementCadenceChildRunner["start"]>;
  try {
    outcome = runner.start({ fire });
  } catch (e) {
    log("measurement_cadence.run_failed", { error: String((e as Error)?.message ?? e), flow: "child" });
    return;
  }
  if (outcome.kind === "none") return;
  log("measurement_cadence.child", {
    outcome: outcome.kind, run_id: outcome.runId, pid: outcome.pid, attempt: outcome.attempt, reason,
    previous_run_id: outcome.previous?.runId, previous_pid: outcome.previous?.pid,
    previous_rule: outcome.previous?.rule, previous_detail: outcome.previous?.detail, previous_cause: outcome.previous?.cause,
  });
  if (!outcome.settled) return;
  detachSweepAction(
    outcome.settled
      .then((result) => log("measurement_cadence.ran", buildMeasurementCadenceRow(result)))
      .catch((e) => log("measurement_cadence.run_failed", { error: String((e as Error)?.message ?? e), run_id: outcome.runId })),
    { actionKind: "measurement-cadence", taskId: "DAEMON" },
  );
}

function isPendingFreshness(read: DaemonFreshness | Promise<DaemonFreshness> | undefined): read is Promise<DaemonFreshness> {
  return read instanceof Promise;
}

/** W1-T3618: sweep reports reviewer-code freshness it alone reads before materializing reviews.
 * A stale pass spends nothing on reviews and returns the sha pair for the tick's pre-admission
 * re-check through stopForFreshness, never a separate restart path. Omitted/void changes nothing. */
export interface SweepCycleOutcome {
  reviewerCodeStale?: { oldSha: string; newSha: string };
  /** W1-T9124 — the review-input identity of each open PR THIS pass read, so the tick can ask
   *  {@link staleBodyFindingsForTick} which of them were edited without a push. Absent changes nothing. */
  reviewInputViews?: readonly StaleBodyPrView[];
  /** W1-T4002: current full-sweep plan-only receipts from the same OpenPrView[]; no extra GitHub read.
   * The tick releases only the exact proven pushed-run tip, avoiding a filing blocking implementation.
   * Without a sweep or receipts, every observed run branch continues blocking. */
  planOnlyRunBranchReceipts?: readonly PlanOnlyRunBranchReceipt[];
}

const NO_START_MIN_GAPS = 8;
const NO_START_MAX_GAPS = 50;
const NO_START_GAP_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** The rows the no-start bound reads: started runs, their claims, and the verdicts the claim-silence window pairs. */
function noStartRows(lines: readonly string[]): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const raw of lines) {
    if (!raw.includes('"run.start"') && !raw.includes('"dispatch.claim"') && !raw.includes('"verdict"')) continue;
    const row = ledgerRow(raw);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

/** Start times of the started tasks (W1-T13249: claim-refused runs excluded), one per run, oldest first. */
function taskStartTimes(rows: readonly Record<string, unknown>[]): number[] {
  const seen = new Set<string>();
  const times: number[] = [];
  for (const row of queueDispatchRunStarts(rows)) {
    const at = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(at)) continue;
    if (typeof row.run_id === "string") {
      if (seen.has(row.run_id)) continue;
      seen.add(row.run_id);
    }
    times.push(at);
  }
  return times.sort((a, b) => a - b);
}

const isParkOrBootLine = (raw: string): boolean => raw.includes(`"${DAEMON_PARK_STEP}"`) || raw.includes('"daemon.boot"');

/**
 * How long the daemon was parked since `lastStartMs`. A daemon parks only when no task can start, so that time is not a stall. The
 * time between the parks still counts, so a daemon that keeps waking and parking beside a waiting task is reported. The lines may
 * come from the archives and the live file, in any order, and one row may be in both.
 */
function parkedMsSince(lines: readonly string[], lastStartMs: number, nowMs: number): number {
  const events = lines.filter(isParkOrBootLine)
    .map((raw) => ({ atMs: Date.parse(String(ledgerRow(raw)?.ts)), parks: raw.includes(`"${DAEMON_PARK_STEP}"`) }))
    .filter(({ atMs }) => atMs >= lastStartMs)
    .sort((a, b) => a.atMs - b.atMs);
  let parkedMs = 0;
  let parkedAtMs: number | undefined;
  for (const { atMs, parks } of events) {
    if (parks) parkedAtMs ??= atMs;
    else if (parkedAtMs !== undefined) {
      parkedMs += atMs - parkedAtMs;
      parkedAtMs = undefined;
    }
  }
  return parkedAtMs === undefined ? parkedMs : parkedMs + nowMs - parkedAtMs;
}

/**
 * PURE (W1-T14608). The bound past which a fleet with a free lane and a dispatchable task has started no task: the p90
 * (nearest rank) of the newest 50 gaps between started tasks within 7 days, when there are at least 8; else the
 * claim-silence window. Never shorter than two poll intervals.
 */
export function noStartBound(rows: readonly Record<string, unknown>[], pollIntervalMs: number): NoTaskStartedBound {
  const floorMs = 2 * pollIntervalMs;
  const starts = taskStartTimes(rows);
  const newest = starts.at(-1) ?? 0;
  const recent = starts.filter((at) => newest - at <= NO_START_GAP_WINDOW_MS);
  const gaps = recent.slice(1).map((at, i) => at - recent[i]!).slice(-NO_START_MAX_GAPS);
  if (gaps.length >= NO_START_MIN_GAPS) {
    gaps.sort((a, b) => a - b);
    return { boundMs: Math.max(gaps[Math.ceil(0.9 * gaps.length) - 1]!, floorMs), source: "pick-gap-p90", samples: gaps.length };
  }
  const window = claimSilenceWindow(rows);
  return { boundMs: Math.max(window.windowMs ?? CLAIM_SILENCE_FLOOR_MS, floorMs), source: "claim-silence-window", samples: window.samples };
}

/** One refused-before-spend run of a tick, with the evidence its own ledger rows carried. */
export interface ClaimRefusedRun {
  taskId: string;
  runId: string;
  refusal?: ClaimHeldRefusal;
}

/** Fewer claim-to-claim gaps than this is no measurement of a cadence, so the fallback bound does not exist. */
export const CLAIM_STALL_MIN_GAPS = 3;

/**
 * PURE (W1-T13248). Whether any refused run's claim has been silent past the bound. The bound is the fleet's own
 * claim-to-verdict window floored as `decideClaimSilence` floors it; with no such sample, the p90 of the gaps between
 * runs that passed their claim (floored the same way). A claim whose holder renewed shows a different held-by sha
 * than the one the silence judge reported on, so a live holder never matches a stale report. Nothing it cannot read
 * is a page: the answer is then `undefined`.
 */
export function decideClaimStall(
  lines: readonly string[],
  refused: readonly ClaimRefusedRun[],
  nowMs: number,
  refusedTicks: number,
): ClaimStallInfo | undefined {
  const rows: Record<string, unknown>[] = [];
  for (const raw of lines) {
    if (!raw.includes('"dispatch.claim') && !raw.includes('"verdict"')) continue;
    const row = ledgerRow(raw);
    if (row !== undefined) rows.push(row);
  }
  const window = claimSilenceWindow(rows);
  let best: ClaimStallInfo | undefined;
  const offer = (info: ClaimStallInfo): void => {
    if (best === undefined || info.claimAgeMs > best.claimAgeMs) best = info;
  };
  let gapBound: { boundMs: number; samples: number } | undefined;
  if (window.windowMs === undefined) {
    const created = rows.flatMap((row) => row.step === "dispatch.claim" && row.outcome === "created" && typeof row.ts === "string"
      ? [Date.parse(row.ts)] : []).filter(Number.isFinite).sort((a, b) => a - b);
    const gaps = created.slice(1).map((at, i) => at - created[i]!);
    if (gaps.length >= CLAIM_STALL_MIN_GAPS) {
      gaps.sort((a, b) => a - b);
      gapBound = { boundMs: Math.max(gaps[Math.ceil(0.9 * gaps.length) - 1]!, CLAIM_SILENCE_FLOOR_MS), samples: gaps.length };
    }
  }
  for (const run of refused) {
    const held = run.refusal;
    if (held === undefined || held.holder === undefined) continue;
    if (window.windowMs !== undefined) {
      const report = rows.findLast((row) => row.step === "dispatch.claim_unrenewed" && row.ref === held.ref && row.sha === held.holder);
      const lastAt = typeof report?.last_sign_of_life === "string" ? Date.parse(report.last_sign_of_life) : NaN;
      if (report === undefined || !Number.isFinite(lastAt)) continue;
      const boundMs = Math.max(window.windowMs, CLAIM_SILENCE_FLOOR_MS);
      const claimAgeMs = Math.max(0, nowMs - lastAt);
      if (claimAgeMs < boundMs) continue;
      const identity = typeof report.holder === "string" && /^\d+@\S+$/.test(report.holder) ? report.holder : held.holderIdentity;
      offer({
        taskId: run.taskId, ref: held.ref, holder: identity ?? held.holder,
        ...(identity !== undefined ? { holderHost: identity.slice(identity.indexOf("@") + 1) } : {}),
        claimAgeMs, boundMs, boundSource: "claim-silence-window", samples: window.samples,
        lastSignOfLife: report.last_sign_of_life as string, refusedTicks,
      });
    } else if (gapBound !== undefined) {
      const first = rows.find((row) => row.step === "dispatch.claim" && row.outcome === "taken" && row.ref === held.ref &&
        typeof row.reason === "string" && row.reason.includes(`(held by ${held.holder})`) && typeof row.ts === "string");
      const firstAt = Date.parse(String(first?.ts));
      if (!Number.isFinite(firstAt)) continue;
      const claimAgeMs = Math.max(0, nowMs - firstAt);
      if (claimAgeMs < gapBound.boundMs) continue;
      offer({
        taskId: run.taskId, ref: held.ref, holder: held.holderIdentity ?? held.holder,
        ...(held.holderIdentity !== undefined ? { holderHost: held.holderIdentity.slice(held.holderIdentity.indexOf("@") + 1) } : {}),
        claimAgeMs, boundMs: gapBound.boundMs, boundSource: "claim-pass-gap-p90", samples: gapBound.samples, refusedTicks,
      });
    }
  }
  return best;
}

/** Same shape/truncation discipline as {@link tallyDispatchFilters}'s own buckets, applied to
 *  the circuit-broken ids collected outside that tally (see {@link StarvationCensus}'s doc). */
function bucketFromIds(ids: readonly string[]): IdleReasonBucket {
  return { count: ids.length, ids: ids.slice(0, IDLE_REASON_ID_CAP), truncated: Math.max(0, ids.length - IDLE_REASON_ID_CAP) };
}

export interface DaemonSummary {
  attempted: string[];
  merged: string[];
  stopReason: DaemonStopReason;
  /** Human detail: the blocked task + verdict, the reset time, the error, etc. */
  stopDetail?: string;
  costUsd: number;
  /** Count of idle polls (no runnable task, so the loop slept and re-checked). */
  ticks: number;
  /** Reporting failures after settlement; not proof that a ledger receipt was delivered. */
  reportingFaults?: Array<{ phase: string; detail: string }>;
  /** W1-T14545: a freshness exit that handed off to a ready standby; the command exits {@link DAEMON_EXIT_HANDED_OFF}. */
  handedOff?: true;
}

/** Injectable dependencies — the real command wires GitHub/run-task/usage/locks. */
/** Should the daemon poll security alerts on this tick (W1-T462)? The gap was cadence, not capability:
 *  the poller already read all three sources, but nothing scheduled it, and its step had two rows in
 *  the entire ledger corpus. Shaped after {@link decideAutoTriage} rather than a fourth clock. An idle-only
 *  poll starved on a busy fleet (2026-12-14), so the daemon now asks on every tick; three API reads per
 *  interval fit the REST budget. Forensics: docs/forensics/daemon.md. */
export interface AlertPollInputs {
  enabled: boolean;
  idle: boolean;
  now: Date;
  /** ISO of the last successful poll, or undefined if it has never run. */
  lastPollIso: string | undefined;
  minIntervalMinutes: number;
}

export interface AlertPollDecision {
  fire: boolean;
  reason: string;
}

export function decideAlertPoll(i: AlertPollInputs): AlertPollDecision {
  if (!i.enabled) return { fire: false, reason: "alert poll disabled (policy.alertPoll.enabled=false)" };
  if (!i.idle) return { fire: false, reason: "daemon is not idle" };
  if (i.lastPollIso === undefined) return { fire: true, reason: "no prior poll recorded — first run" };
  const last = Date.parse(i.lastPollIso);
  // An unparseable marker fails closed, as auto-triage does: firing on an unreadable timestamp
  // would poll every tick, which is the noise this gate exists to prevent.
  if (Number.isNaN(last)) return { fire: false, reason: "last poll timestamp unreadable — failing closed" };
  const sinceMin = (i.now.getTime() - last) / 60_000;
  if (sinceMin < i.minIntervalMinutes) {
    return { fire: false, reason: `polled ${sinceMin.toFixed(1)}m ago — under the ${i.minIntervalMinutes}m interval` };
  }
  return { fire: true, reason: `last poll ${sinceMin.toFixed(1)}m ago — interval elapsed` };
}

export const ALERT_POLL_STEP = "ops.alert_poll";
export const ALERT_POLL_MIN_INTERVAL_MINUTES = 360;
/** PRIMARY CONTROL: a daemon whose next known work is due sooner than this stays up; a boot costs about as much CPU as the wait. */
export const PARK_MIN_WAIT_MS = 10 * 60 * 1000;
/** PRIMARY CONTROL: how long a parked daemon leaves a task held by a fact that no wake event reports: a named precondition, or a leftover run branch. */
export const PARK_RECHECK_MS = 6 * 60 * 60 * 1000;
/** How old the last alert read may be when a product daemon parks. `deploy/idle-starved-probe.sh` looks back further than this. */
export const PARK_ALERT_READ_MINUTES = 10;

/** The daemon's own target, as its inbox responder already binds it. */
export interface AlertPollTarget {
  repository: string;
  ledgerPath: string;
  inboxStateDir: string;
}

/** The `ops.alert_poll` row's fields. `counts` holds only the sources that were read: a failed read is never 0. */
export interface AlertPollReport {
  state: "ok" | "unreadable";
  visibility: "public" | "private" | "unknown";
  counts: Partial<Record<string, number>>;
  unreadable: Array<{ source: string; reason: string }>;
  sources_read: number;
  escalated: number;
  captured: number;
  inbox_added: number;
}

let installedAlertPoll: DaemonDeps["alertPoll"];

/** The composition root's alert poll, used when the deps carry none. Returns the uninstall (W1-T14551). */
export function installDaemonAlertPoll(wiring: Pick<DaemonDeps, "alertPoll">): void {
  installedAlertPoll = wiring.alertPoll;
}

/** The composition root names the engine checkout; a test also fakes GitHub. */
export interface DaemonAlertPollPorts {
  engine: () => { owner: string; repo: string };
  engineRoot: string;
  gh?: (args: string[]) => Promise<string>;
  issues?: (owner: string, repo: string) => AsyncIssueGateway;
}

/** One source's open alerts. Anything but JSON arrays throws, so it is never counted as none. */
async function readOpenAlerts(gh: (args: string[]) => Promise<string>, repository: string, source: AlertSource): Promise<RawAlert[]> {
  const normalize = {
    "code-scanning": normalizeCodeScanningAlert,
    dependabot: normalizeDependabotAlert,
    "secret-scanning": normalizeSecretScanningAlert,
  }[source] as (row: unknown) => RawAlert;
  const pages = splitConcatenatedJsonPages(await gh(["api", `repos/${repository}/${source}/alerts?state=open&per_page=100`, "--paginate"]));
  if (pages.length === 0) throw new Error(`GitHub returned no ${source} response`);
  return pages.flatMap((page) => {
    const rows: unknown = JSON.parse(page);
    if (!Array.isArray(rows)) throw new Error(`GitHub returned a non-array ${source} response`);
    return rows.map(normalize);
  }).filter((alert) => alert.state === "open");
}

const ALERT_INBOX_ADDED_STEP = "ops.alert_inbox";
const ALERT_INBOX_RETIRED_STEP = "ops.alert_inbox_retired";
const ALERT_POLL_HISTORY_STEPS: readonly string[] = ["escalation.issue_opened", ALERT_INBOX_ADDED_STEP, ALERT_INBOX_RETIRED_STEP];

/**
 * The alert poll's ledger history, through a rotation memo that keeps only {@link ALERT_POLL_HISTORY_STEPS}. Two
 * unfiltered synchronous reads of the 7-day board window held the core daemon's loop for 132 s of the 2,906 s of
 * stalls profiled from 18:12 to 21:33 UTC on 2026-12-12 (gunzip buffers and parseObject in ledger-union.ts). Now a
 * rotation is decompressed and filtered off the loop once per daemon process, and a later poll parses only the live
 * file. The memo holds the few matching rows, never the window.
 */
const alertPollHistory = createLedgerRotationMemo(
  (rows) => rows.filter((row) => typeof row.step === "string" && ALERT_POLL_HISTORY_STEPS.includes(row.step)),
  { pattern: /"step"\s*:\s*"(?:escalation\.issue_opened|ops\.alert_inbox(?:_retired)?)"/ },
);
const alertInboxRetirementHistory = createLedgerRotationMemo(
  (rows) => rows.filter((row) => row.step === ALERT_INBOX_RETIRED_STEP),
  { pattern: /"step"\s*:\s*"ops\.alert_inbox_retired"/ },
);

function alertInboxId(owner: string, repo: string, alert: Pick<RawAlert, "source" | "id">): string {
  return `security-alert:${alertFeedbackId(owner, repo, alert).slice("fb-alert-".length)}`;
}

/** An operator-owned Inbox item per new alert, in host state only. The ledger row keeps a settled item from returning. */
async function recordAlertInboxItems(
  target: AlertPollTarget, owner: string, repo: string, alerts: RawAlert[], runId: string, history: ReadonlyArray<Record<string, unknown>>,
  heldOpen: ReadonlySet<string>,
): Promise<number> {
  if (alerts.length === 0) return 0;
  const latest = new Map<string, { step: string; ts: string }>();
  const remember = (row: Record<string, unknown>): void => {
    if ((row.step !== ALERT_INBOX_ADDED_STEP && row.step !== ALERT_INBOX_RETIRED_STEP) || typeof row.proposal_id !== "string") return;
    // The union visits the live file before archives. Compare stamps so an older carried row cannot hide a retirement.
    const ts = typeof row.ts === "string" ? row.ts : "";
    const previous = latest.get(row.proposal_id);
    if (!previous || ts >= previous.ts) latest.set(row.proposal_id, { step: row.step, ts });
  };
  history.forEach(remember);
  const items = alerts.map((alert) => ({ alert, id: alertInboxId(owner, repo, alert) }));

  // Rotation can carry an old add in the live file after its newer retirement leaves the board's archive window.
  const cutoff = fixedClock(systemClock.now() - STATUS_BOARD_WINDOW_MS).iso();
  const missing = new Set<string>();
  let sinceTs = cutoff;
  for (const { id } of items) {
    const last = latest.get(id);
    if (heldOpen.has(id) || last?.step !== ALERT_INBOX_ADDED_STEP || !last.ts || last.ts >= cutoff) continue;
    missing.add(id);
    if (last.ts < sinceTs) sinceTs = last.ts;
  }
  if (missing.size > 0) {
    const archive = await readLedgerUnionRecordsMemoized(dirname(target.ledgerPath), alertInboxRetirementHistory, {
      step: ALERT_INBOX_RETIRED_STEP, sinceTs, readLiveRecords: () => [],
      where: (row) => typeof row.proposal_id === "string" && missing.has(row.proposal_id),
    });
    archive.rows.forEach(remember);
  }
  const fresh = items.filter((item) => latest.get(item.id)?.step !== ALERT_INBOX_ADDED_STEP);
  if (fresh.length === 0) return 0;
  await updateProposalRegistryAsync(join(target.inboxStateDir, "inbox-proposals.json"), (current) => {
    const held = new Set(current.map((proposal) => proposal.id));
    const added = fresh.filter((item) => !held.has(item.id))
      .map((item) => ({ id: item.id, summary: renderAlertRaw(owner, repo, item.alert), evidenceAnchors: [] }));
    return added.length === 0 ? null : [...current, ...added];
  }, { maxWaitMs: 2_000 });
  for (const { alert, id } of fresh) {
    appendLedger(target.ledgerPath, { run_id: runId, task_id: "OPS", step: ALERT_INBOX_ADDED_STEP, proposal_id: id,
      source: alert.source, alert_id: alert.id, severity: alert.severity });
  }
  return fresh.length;
}

async function retireClosedAlertInboxItems(
  target: AlertPollTarget, owner: string, repo: string, open: RawAlert[], counts: AlertPollReport["counts"], runId: string,
): Promise<ReadonlySet<string>> {
  const heldOpen = new Set<string>();
  const readable = new Map(ALERT_SOURCES.filter((source) => counts[source] !== undefined)
    .map((source) => [alertInboxId(owner, repo, { source, id: "" }), source]));
  if (readable.size === 0) return heldOpen;
  const openIds = new Set(open.map((alert) => alertInboxId(owner, repo, alert)));
  const retired: Array<{ proposal_id: string; source: AlertSource; alert_id: string }> = [];
  await updateProposalRegistryAsync(join(target.inboxStateDir, "inbox-proposals.json"), (current) => {
    const remaining = current.filter((proposal) => {
      const numberStart = proposal.id.lastIndexOf("-") + 1;
      const source = readable.get(proposal.id.slice(0, numberStart));
      const alertId = proposal.id.slice(numberStart);
      if (openIds.has(proposal.id)) {
        heldOpen.add(proposal.id);
        return true;
      }
      if (!source || !/^(?:\d+|\?)$/.test(alertId)) return true;
      // Slugging can give two repositories the same prefix. The generated summary retains the original repository.
      const repository = /^(\S+\/\S+) \S+ alert #/.exec(proposal.summary)?.[1];
      if (repository && repository.toLowerCase() !== target.repository.toLowerCase()) return true;
      retired.push({ proposal_id: proposal.id, source, alert_id: alertId });
      return false;
    });
    return retired.length === 0 ? null : remaining;
  }, { maxWaitMs: 2_000 });
  for (const fields of retired) {
    appendLedger(target.ledgerPath, { run_id: runId, task_id: "OPS", step: ALERT_INBOX_RETIRED_STEP, ...fields });
  }
  return heldOpen;
}

/**
 * `rmd ops`'s surface and capture, for the daemon's own target (W1-T14551). Only a repository read as private opens an
 * issue: on a public one, or one whose visibility is unreadable, that would disclose an unfixed vulnerability. Feedback
 * is captured only when the private target is this engine, since any other capture would land another repository's
 * alert in the engine's plan. Nothing is reconciled: `rmd ops`'s reconciler is not scoped to one repository.
 */
export async function runDaemonAlertPoll(target: AlertPollTarget, ports: DaemonAlertPollPorts): Promise<AlertPollReport> {
  const gh = ports.gh ?? ((args: string[]) => ghTextAsync(args, { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 }));
  const [owner, repo] = target.repository.split("/") as [string, string];
  const runId = `OPS-${systemClock.now()}`;
  const counts: AlertPollReport["counts"] = {};
  const unreadable: AlertPollReport["unreadable"] = [];
  const open: RawAlert[] = [];
  for (const source of ALERT_SOURCES) {
    try {
      const alerts = await readOpenAlerts(gh, target.repository, source);
      counts[source] = alerts.length;
      open.push(...alerts);
    } catch (error) {
      unreadable.push({ source, reason: codeScanningReadFailureKind(error) });
    }
  }
  let visibility: AlertPollReport["visibility"] = "unknown";
  try {
    const meta = JSON.parse(await gh(["api", `repos/${target.repository}`])) as { private?: unknown };
    if (typeof meta.private === "boolean") visibility = meta.private ? "private" : "public";
  } catch (error) {
    unreadable.push({ source: "visibility", reason: codeScanningReadFailureKind(error) });
  }
  const history = await readLedgerUnionMemoized(target.ledgerPath, alertPollHistory);
  const heldOpen = await retireClosedAlertInboxItems(target, owner, repo, open, counts, runId);
  const newCritical = newCriticalAlerts(open, priorEscalatedAlertIds(history), owner, repo);
  let escalated = 0;
  let captured = 0;
  let inboxAdded = 0;
  if (visibility !== "private") {
    inboxAdded = await recordAlertInboxItems(target, owner, repo, open, runId, history, heldOpen);
  } else {
    for (const alert of newCritical) {
      await escalateAsync(buildAlertEscalation(alert, owner, repo), {
        issues: (ports.issues ?? ghIssueGatewayAsync)(owner, repo), ledgerPath: target.ledgerPath, runId,
      });
      escalated++;
    }
    const engine = ports.engine();
    if (`${engine.owner}/${engine.repo}`.toLowerCase() !== target.repository.toLowerCase()) {
      inboxAdded = await recordAlertInboxItems(target, owner, repo, open, runId, history, heldOpen);
    } else {
      const stateRoot = dirname(target.inboxStateDir);
      for (const alert of open) {
        const id = alertFeedbackId(owner, repo, alert);
        if (feedbackCaptured(ports.engineRoot, id, stateRoot)) continue;
        await stageFeedbackCaptureAsync(ports.engineRoot, stateRoot, { id, raw: renderAlertRaw(owner, repo, alert), origin: `alert#${alertOriginId(alert)}` });
        captured++;
      }
    }
  }
  // The digest's block, written only for a complete read: a partial one would show the unread source as 0.
  if (ALERT_SOURCES.every((source) => counts[source] !== undefined)) {
    appendLedger(target.ledgerPath, { run_id: runId, task_id: "OPS", step: "ops.alerts_polled", owner, repo,
      alerts: summarizeAlerts(open, systemClock.now()), new_critical_count: newCritical.length,
      feedback_created: captured, feedback_reconciled: 0 });
  }
  return {
    state: unreadable.length === 0 ? "ok" : "unreadable",
    visibility,
    counts,
    unreadable,
    sources_read: Object.keys(counts).length,
    escalated,
    captured,
    inbox_added: inboxAdded,
  };
}

/** The newest poll of `repository` that read at least one source. */
function lastAlertPollIso(lines: readonly string[], repository: string): string | undefined {
  let last: string | undefined;
  for (const raw of lines) {
    if (!raw.includes(ALERT_POLL_STEP)) continue;
    try {
      const row = JSON.parse(raw) as { step?: unknown; repo?: unknown; sources_read?: unknown; ts?: unknown };
      if (row.step === ALERT_POLL_STEP && row.repo === repository && Number(row.sources_read) > 0 && typeof row.ts === "string") last = row.ts;
    } catch (error) {
      void error; // A torn row is no evidence of a poll; the worst case is one early repeat.
    }
  }
  return last;
}

export type ReviewAdmissionGate = ((reviewClass?: "review" | "plan-review") => boolean) & {
  workerAdmissionHold?: (kind?: "review") => string | undefined;
  restartDecided?: () => boolean;
  /** W1-T18194: a due restart is deferred, so the pass starts no draft batch that would hold it longer. */
  restartWaiting?: () => boolean;
  conflictGarden?: SweepConflictGarden;
};

/** One pending "run this task now" kick. `repo` is set for a repo-scoped marker (W1-T429) and absent for a
 *  legacy/unscoped one; the binding hands this daemon only the kicks addressed to its own target (W1-T10615). */
export interface DaemonKick { taskId: string; origin: string; repo?: string }

/** A repo-scoped kick's ledger rows name its repo; an unscoped kick's rows stay byte-identical to before W1-T10615. */
function kickRepoField(kick: DaemonKick): { repo?: string } {
  return kick.repo === undefined ? {} : { repo: kick.repo };
}

export interface BootPhases {
  mark(name: string): void;
  firstTick(log: (step: string, extra?: Record<string, unknown>) => void): void;
}

/** Only the command's explicit host selection may make an observed catalog selectable. */
export type OpsTaskDispatchRead =
  | { outcome: "off" }
  | { outcome: "unavailable"; reason: string; source?: OpsCatalogShadowInput }
  | { outcome: "selected"; source: OpsCatalogShadowInput; publicCommit: string };

interface OpsCatalogPendingAnswer {
  settled: Promise<void>;
  boundMs: number;
}

type OpsCatalogWaitControl =
  | { outcome: "stopped"; detail?: string }
  | { outcome: "paused" }
  | { outcome: "restart_requested"; restart: Extract<DaemonFreshness, { stale: true }> };

async function waitForOpsCatalogAnswer(
  { settled, boundMs }: OpsCatalogPendingAnswer,
  pollIntervalMs: number,
  checkControl: () => OpsCatalogWaitControl | undefined,
): Promise<OpsCatalogWaitControl | { outcome: "settled" | "timed_out" }> {
  if (boundMs === 0) return checkControl() ?? { outcome: "timed_out" };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let controls: ReturnType<typeof setInterval> | undefined;
  const interrupt = new Promise<OpsCatalogWaitControl | "timed_out">((resolve, reject) => {
    deadline = setTimeout(() => resolve("timed_out"), boundMs);
    // Check controls even when the daemon's idle poll is longer than the wait.
    controls = setInterval(() => {
      void Promise.resolve().then(checkControl).then(control => {
        if (control !== undefined) resolve(control);
      }, reject);
    }, Math.min(1_000, pollIntervalMs));
  });
  try {
    const result = await Promise.race([settled.then(() => "settled" as const), interrupt]);
    return typeof result === "string" ? checkControl() ?? { outcome: result } : result;
  } finally {
    clearTimeout(deadline);
    clearInterval(controls);
  }
}

interface OpsDispatchContext {
  publicPlan: Plan;
  publicCommit: string;
  source: OpsCatalogShadowInput;
  opsIds: ReadonlySet<string>;
}

/** W1-T14865: a ledger line the ops pull request watch reads back, its once-per-head memory or its last unreadable row. */
export function isOpsPullRequestWatchRow(line: string): boolean {
  if (!line.includes("\"ops_pr.")) return false;
  try {
    const step = (JSON.parse(line) as { step?: unknown }).step;
    return step === OPS_PR_RED_STALLED_STEP || step === OPS_PR_WATCH_UNREADABLE_STEP;
  } catch (error) { void error; return false; /* a torn line is not the watch's row */ }
}

/**
 * W1-T17058: what `runLedgerCompaction` returns for a pass whose report had `sourceCount` 0. It is a
 * `LedgerCompactionOutcome` (all zero/empty) so existing callers read it unchanged, plus the report's own
 * reason and counts for the `ledger_compaction.nothing_eligible` row. `reportReason` is the REPORT's
 * no-reduction/unprofitable reason, kept apart from the firing `reason` the row already carries.
 */
export interface LedgerCompactionNothingCompacted extends LedgerCompactionOutcome {
  sourceCount: 0;
  reportReason?: string;
  eligibleCount?: number;
  sizeSkippedCount?: number;
  retiredBytes?: number;
  rereadBytes?: number;
  digestHolders?: number;
}

/**
 * W1-T17058: the zero-source outcome for a valid `rmd ledger-compact` report (already checked by the caller to carry
 * integer `rowsWritten`/`duplicatesCollapsed`, a string `archiveName` and `sourceCount` 0). Each optional field is kept
 * only when the report holds it as a valid count, so a report that omits one adds nothing to the row.
 */
export function ledgerCompactionNothingCompacted(report: Record<string, unknown>): LedgerCompactionNothingCompacted {
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  const nothing: LedgerCompactionNothingCompacted = {
    sourceCount: 0,
    rowsWritten: report.rowsWritten as number,
    duplicatesCollapsed: report.duplicatesCollapsed as number,
    archiveName: report.archiveName as string,
    // reportFor omits sizeSkippedCount at 0, exactly as ledgerCompactionNothingEligible reads it.
    sizeSkippedCount: count(report.sizeSkippedCount) ? report.sizeSkippedCount : 0,
  };
  if (count(report.eligibleCount)) nothing.eligibleCount = report.eligibleCount;
  if (typeof report.reason === "string") nothing.reportReason = report.reason;
  if (count(report.retiredBytes)) nothing.retiredBytes = report.retiredBytes;
  if (count(report.rereadBytes)) nothing.rereadBytes = report.rereadBytes;
  if (count(report.digestHolders)) nothing.digestHolders = report.digestHolders;
  return nothing;
}

/** W1-T18726: a compaction refused because the rotation lock is held is tried again this often, this many times. */
export const LEDGER_COMPACTION_LOCK_RETRY_MS = 1_000;
export const LEDGER_COMPACTION_LOCK_ATTEMPTS = 300;

/**
 * W1-T18726: the pass takes the rotation lock without waiting, and a rotation or a complete-ledger read holds it only
 * for a while, so a refusal is waited out. A lock still held at the bound, a daemon that is stopping, and every other
 * failure throw, and the caller records them.
 */
async function compactWhenRotationLockFrees(
  compact: () => Promise<LedgerCompactionOutcome | undefined>,
  stopping: () => boolean,
): Promise<LedgerCompactionOutcome | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await compact();
    } catch (error) {
      const locked = String((error as Error)?.message ?? error).includes("holds the rotation lock");
      if (!locked || attempt >= LEDGER_COMPACTION_LOCK_ATTEMPTS || stopping()) throw error;
      await new Promise<void>((resolve) => void setTimeout(resolve, LEDGER_COMPACTION_LOCK_RETRY_MS));
    }
  }
}

export interface DaemonDeps {
  /** Immutable identity of the code loaded at boot, independent of later checkout changes. */
  loadedCodeSha?: string;
  /** W1-T13286: the selection-timing row's own clock, so timing never consumes a reading of `now` a decision depends on. */
  selectionTimingNow?: () => number;
  /** Absent by default. This reads completed state only; it never awaits a private source on the tick. */
  readOpsTaskDispatch?: (publicPlan: Plan) => OpsTaskDispatchRead;
  /** The active feed's first answer and wait bound, queried after a cycle-top source_pending read. */
  pendingOpsCatalogAnswer?: () => OpsCatalogPendingAnswer | undefined;
  /** W1-T13681: the move janitor, one detached movePlanTask tick per iteration; absent, no tick runs. */
  planTaskMover?: PlanTaskMover;
  /** W1-T14865: the ops catalog repository whose open pull requests the daemon watches for a stalled red required
   *  check, the GET-only api it reads them through, and the operator escalation it writes. Absent, nothing is watched. */
  opsPullRequestWatch?: OpsPullRequestWatch;
  /** W1-T11600: an optional, already-parsed second catalog used only for shadow comparison. No source
   *  reader is installed here; absence preserves the single-plan path exactly, and this snapshot
   *  can never contribute work to the actual dispatch set. */
  secondaryPlanForShadow?: Plan | null;
  /** W1-T11768: an optional internal ops target, absent by default. Only an explicitly injected target causes one
   *  pinned snapshot read whose `ok` Plan feeds the same shadow comparison; no flag or config reaches it. */
  opsCatalogTarget?: OpsCatalogTarget;
  /** The GET-only seam for {@link opsCatalogTarget}; omitted, the reader's paced default is used. */
  opsCatalogApi?: OpsCatalogApi;
  /** W1-T11769: the daemon reads this source once per tick and never awaits it. It returns already-completed state.
   *  When set, it replaces {@link secondaryPlanForShadow} and {@link opsCatalogTarget}. It feeds the shadow row only. */
  secondaryCatalogShadowSource?: () => OpsCatalogShadowInput | undefined;
  /** W1-T11769: the origin/main commit of the primary plan, read once per tick. `undefined` means the commit is unknown. */
  primaryPlanCommit?: () => string | undefined;
  repositoryMaintenance?: (context: { activeLanes: number; disk: "healthy" | "low" | "unknown"; queueBusy: boolean }) => Promise<void>;
  /** W1-T15897: plans the next tasks of a drained target. Absent: a drained daemon idles as before. */
  drainedQueuePlan?: (queue: DrainedQueue) => Promise<DrainedQueueReport>;
  /** W1-T18324: plans the operator's waiting notes on this target, whatever else is queued. */
  planProductNotes?: (tick: ProductNotesTick) => Promise<ProductNotesReport>;
  /** Only a supervised dedicated daemon may exit into the shell's 30-minute zero-token probe. */
  idleStarvedSupervised?: boolean;
  /** W1-T18351: keeps how long an idle daemon has stayed up, across restarts, and reports a stretch that lasts for hours. */
  idleStaysUp?: IdleStaysUpWatch;
  /** True while a Console approval is queued or running in this instance; the daemon stays up for it. */
  approvalJobsWaiting?: () => boolean;
  /** Tell the supervisor which inputs this process already read, so only a later one wakes the parked daemon. */
  recordIdleBoundary?: (readSinceMs: number, wakeAtMs?: number) => void;
  /** W1-T4069: when the earliest held page, or held close of one, comes due. A parked daemon wakes then to act on it. One
   *  that a finished try did not settle comes due again at least `minRetryMs` after that try. */
  heldPageDueAtMs?: (minRetryMs: number) => number | undefined;
  /** W1-T18349: names a process this daemon started that still works (started-processes.ts). Parking would cut it off. */
  startedProcessStillRunning?: () => string | undefined;
  /** When the clock alone may lift the failure block {@link isIndependentFailureBlocked} reports; `undefined` means only new evidence can. */
  independentFailureRetryAtMs?: (taskId: string) => number | undefined;
  /** Complete, readable target-repo PR board count; undefined or throw means unknown, never empty. */
  confirmedOpenPrCount?: () => number | undefined;
  /** That board's open pull requests and the tasks they add, so a plan does not ask for work already in progress. */
  openPrTitles?: OpenPullRequests;
  buildDispatchValueContext?: (plan: Plan, isMerged: MergedSet) => DispatchValueContext | undefined;
  /** W1-T3216 — the ledger's RAW lines, for {@link resolveReleasedIds}: a console KICK for an
   *  operator-released `verify: human` task must be admitted here too, or the release works from
   *  the drain and is refused from the console. Same seam and same contract as `DrainDeps`'s.
   *  ABSENT = today's behaviour exactly, an empty released set. */
  readLedgerLines?: () => readonly string[];
  /** W1-T10348 — the operator releases kept in state/operator-releases.json, which ledger rotation cannot
   *  shed. Read with `readLedgerLines` once per tick by the shared release resolver. Absent = ledger only. */
  readDurableReleases?: () => ReleaseEvidence;
  /** W1-T12715: the operator answer for a held task; absent, a task with needs_input is never dispatched. */
  taskInputAnswer?: TaskInputAnswer;
  hostHeadroomPage?: HostHeadroomPagePorts;
  closedDependencyNotice?: Partial<ClosedDependencyNoticePorts>;
  /** Complete archive union for the boot-time restart estimates and sweep-bound seed (W1-T9632); unreadable disables holdouts. */
  readRestartHistory?: () => readonly string[];
  /** W1-T18594: the running reviews' heartbeats, archives included. Absent, an overdue restart holds no review back. */
  readReviewHeartbeats?: () => Promise<ReviewClaimHeartbeats | undefined>;
  bootPhases?: BootPhases;
  /** Re-read the plan from the same source the boot used, returning the fresh plan or `null` when
   *  nothing changed; omitted means the plan stays frozen at boot. The dep owns change detection
   *  because the cheap signal is caller-specific: a plan tree sha costs ~8ms, the parse ~60ms (impl-FZ). */
  reloadPlan?: () => Plan | null | Promise<Plan | null>;
  /** Fresh merged predicate each call (re-derived from GitHub between iterations). */
  refreshMerged: (plan?: Plan) => MergedSet;
  /** Catalog reselection refreshes dispatch eligibility while preserving the tick's published review generation. */
  refreshMergedAsync?: (plan?: Plan, purpose?: "catalog-reselection") => Promise<MergedSet>;
  /** Discard the supplemental catalog projection when selection returns to public work. */
  restorePublicDispatchProjection?: () => MergedSet | void;
  /** W1-T14893: the lane refill's merged-set read, which may reuse the tick read published moments ago; absent, the refill reads through `refreshMergedAsync`. */
  refreshMergedForRefill?: (plan?: Plan) => Promise<MergedSet>;
  /** W1-T14644: where the last refreshMerged read's projection spent its time, handed over once; undefined when it measured nothing. */
  takeRefreshMergedPhases?: () => ProjectPlanPhases | undefined;
  /** W1-T14883: that read's own stage timings in ms, handed over once beside the phases. */
  takeTickReadStages?: () => Readonly<Record<string, number>> | undefined;
  readLoopTelemetry?: (() => { loop_delay_max_ms: number; loop_delay_p99_ms: number; sync_spawn_ms: number;
    sync_spawn_top?: unknown[] }) & { takeLagInterval?: (consumer?: string) => { top: unknown; sync_spawn_ms: number;
      by_caller?: unknown[]; unnamed_ms?: number; // W1-T9577: the interval's callers by total, and the rest
      async_spawn_sync_ms?: number; async_by_caller?: unknown[] }; // W1-T9754: the async spawns' fork time
    /** W1-T7746: each tick's lag, the history the loop-stall profiler's bound is a quantile of. */
    observeLoopLag?: (reading: { lagMs: number; intervalMs: number }, log: StallLog) => void };
  /** W1-T6782: flat, payload-free memory fields (`sampleDaemonMemory`, daemon-memory-telemetry.ts)
   *  spread into the existing `daemon.alive` row. A throw is carried as `mem_telemetry`, never lost.
   *  W1-T7092: `afterRow` starts the worker-thread heap read once the row is written; the tick never
   *  awaits it, and the NEXT row's fields carry what it found. */
  readMemoryTelemetry?: (() => Record<string, unknown>) & { afterRow?: () => void };
  /** W1-T15181: the container-shed rung each in-flight tick consults; absent, one over this process's own cgroup and the
   *  sweep's run children, ended through abortRunChild under `fleetLane.stateDir`. A test seam. */
  containerShed?: ContainerShedRung;
  /** W1-T15181: the default rung's reader, state directory and abort signals. Test seams; production sets none. */
  containerShedSeams?: { read?: ContainerShedPorts["read"]; stateDir?: string; abort?: ContainerShedAbortPorts };
  /** W1-T8883: the heap-ceiling shadow's heap reading and process id; absent, this process's own. A test seam. */
  heapShadowSeams?: Pick<HeapShadowOptions, "snapshot" | "pid">;
  /** Report-only observer; null disables it. The state directory supplies the production store. */
  nearLimitHeapTelemetry?: NearLimitHeapTelemetry | null;
  /** W1-T11383: `daemonMemory.heapAdmissionHold.mode`; absent, shadow. Only enforce with a READY verdict holds. */
  heapAdmissionHoldMode?: HeapAdmissionHoldMode;
  /** Why a present mode row was read as shadow; it rides each readiness row. */
  heapAdmissionHoldModeError?: string;
  lastStepBeforeBlock?: () => string | undefined;
  /** Rebind daemon-owned sweep/projection closures when the live plan reloads. */
  onPlanReload?: (plan: Plan) => void;
  /** The in-flight guard: the open PR number for a task, re-derived from the same projection `refreshMerged` just
   * built, never a second read path. Optional (W1-T80, the #143/#145 duplicate-build race). */
  isOpenPr?: OpenPrCheck;
  /** The credit-read-failed probe, resolved by the caller from the same projection, exactly as
   *  `isOpenPr` is. See {@link NextRunnableOpts.isCreditIndeterminate} for why an unmerged reading
   *  carrying `indeterminate` must refuse rather than dispatch. Optional (W1-T2675). */
  isCreditIndeterminate?: (taskId: string) => boolean;
  /** The repo this daemon targets, forwarded into the tick's opts so eligibility can refuse a task belonging to
   * another repo. Optional: omitted, the guard does not fire and every existing caller is byte-identical. A guard
   * that defaults to refusing is the shape that stops the fleet (W1-T988). */
  targetRepo?: string;
  /** {@link targetRepo} as `owner/name`: whose private repository takes the review reasons (W1-T18390). */
  targetRepository?: string;
  /** The open-sibling observation's two halves, forwarded into this tick's {@link NextRunnableOpts}; see
   *  those fields' docs in drain.ts. This is the lane that dispatches: measured over the ledger union,
   *  347 boots and 558 run starts against 16 drain starts. Trap: never fold these into `isOpenPr`. */
  openSiblingBuildFor?: NextRunnableOpts["openSiblingBuildFor"];
  onOpenSiblingBuild?: NextRunnableOpts["onOpenSiblingBuild"];
  /** An optional fresh, live re-read of one candidate in-flight PR's state, consulted only when
   *  `isOpenPr` reports a task in-flight. See drain.ts's `readLiveState` for the full contract
   *  (W1-T177, the terminal-state check at every spending site). */
  readLiveState?: LiveStateReader;
  /** W1-T17124: whether a pull request {@link readLiveState} just saw merged holds its task until the merged list is
   *  read again. See drain.ts's field of the same name; omitted, the task is admitted (W1-T177). */
  isLiveMergeCredited?: NextRunnableOpts["isLiveMergeCredited"];
  /** The per-task dispatch circuit breaker: true when a task has been dispatched the policy-capped
   *  number of times with no new owned PR since. Re-derived from the ledger each call, so it persists
   *  across restarts, unlike this loop's in-memory flip below (P29(ii)). */
  isCircuitTripped?: (taskId: string) => boolean;
  /** Raw pushed-run-branch listing, read at the tick's start and again by each lane refill (W1-T5805),
   *  parsed by `runBranchTaskIds`. Injected for the same reason it is on `DrainDeps`: this module reads
   *  its world through deps (W1-T916). A promised read is awaited; a throw or rejection is ledgered. */
  readPushedRunBranches?: () => string | Promise<string>;
  /** W1-T9680: is the fleet's push credential alive? Asked before one lane's credential refusal can stop the
   *  daemon. Absent reads `unreadable`, so the refusal stays fatal as before W1-T9680. */
  probeFleetPushCredential?: () => Promise<FleetCredentialProbe>;
  /** Same contract as `DrainDeps.readOrphanRunBranchEvidence`: read once per tick, absent releases nothing. */
  readOrphanRunBranchEvidence?: () => OrphanRunBranchEvidence | undefined;
  /** Same contract as `DrainDeps.readClosedRunBranchPrs` (W1-T1207): raw `<head-ref>\t<unmerged>` rows, parsed by
   *  `closedUnmergedRunBranchRefs`. W1-T9482: the daemon arm reads it too, lazily, only for a task holding a pushed
   *  ref. W1-T14233: a promise is resolved before selection. Absent, throwing or rejecting keeps every ref blocking. */
  readClosedRunBranchPrs?: () => string | Promise<string>;
  /** The same {@link ObservedScopeByTask} `DrainDeps.observedByTask` takes, threaded to both the
   *  pack step and the partition call below so the two never disagree about a candidate's effective
   *  scope. Optional — omitted, both fall back to the empty union (W1-T2286). */
  observedByTask?: ObservedScopeByTask;
  /** This pass's open-PR observed scope (lib/observed-overlap.ts), read once per tick selection. Absent or
   *  `undefined` (board unreadable) writes no `dispatch.overlap_shadow` row and changes nothing. */
  observedOpenPrScope?: () => ObservedOpenPrScope | undefined;
  /** `sweep.observedOverlap.mode`: `enforce` holds what the shadow names. Absent or throwing reads `shadow`. */
  observedOverlapMode?: () => "shadow" | "enforce";
  /** What the breaker saw for a task, from the same memoised evaluation the predicates answered
   *  from, never a second call. Spread onto the refusal rows so they record the count, the bound and
   *  which outcome was reached. Optional: a caller that omits it logs the bare rows. */
  breakerDetail?: (taskId: string) => Record<string, unknown> | undefined;
  /** 
   * Called once per task whose circuit breaker trips this tick — the real command escalates ONE (deduped) needs-human
   * issue naming the loop, mirroring `escalateBlock` below. */
  onCircuitBreak?: (task: Task) => void;
  /**
   * W1-T4025: repeated attributable lifetime work is an adaptive pressure signal, not a terminal
   * cap. The predicate is consulted by selection and must never itself refuse a task. */
  isLifetimeCapExceeded?: (taskId: string) => boolean;
  /** Legacy observation hook for callers that still record the pressure sensor. */
  onLifetimeCapExceeded?: (task: Task) => void;
  /** Async adaptive judge/follow-up route, flushed after the current selection/dispatch settles. */
  onLifetimePressure?: (tasks: readonly Task[]) => Promise<void>;
  /** The daily cost ceiling, re-derived from the ledger each call. One answer per tick, so it is consulted directly in
   * the loop; a defined return means defer, and the deferral is an in-process idle heartbeat rather than drain.ts's
   * outright stop. Never consulted from the sweep hooks: stranding in-flight work to save money is a worse failure
   * than the spend (W1-T317). It is consulted again immediately before dispatch, because a reading taken before lane
   * 1 was admitted cannot see lane 1's own unledgered spend (W1-T342). Forensics: docs/forensics/daemon.md. */
  checkCostGovernor?: (dailyCostCeilingUsd?: number) => CostGovernorResult | undefined;
  /** Re-reads the live daily-cost-ceiling policy row, mirroring `reloadPlan`'s placement and contract: once at the top
   * of the tick, so everything in this tick sees one ceiling (W1-T331). Trap: a throw is caught by the loop, which
   * holds the last known-good ceiling rather than discarding it — an undefined here reads as "no override, use the
   * shipped default", silently widening an operator-tightened ceiling the moment one read glitches. */
  reloadDailyCostCeilingUsd?: () => number;
  /** The WIP ceiling, re-derived from the current open-PR count each call — same freshness contract and
   *  same in-process-deferral shape as `checkCostGovernor` above, and likewise never consulted from the
   *  sweep hooks (W1-T321, the W1-T121 23-open-PR incident). Wrapped by the same governor seam,
   *  consulted again before dispatch, failing closed on a throw (W1-T342). Forensics: docs/forensics/daemon.md. */
  checkQueueGovernor?: () => QueueGovernorResult | undefined;
  /** W1-T15171: the ledger history of builds admitted past a WIP-only hold, so the tick admits one expedited task at
   *  a time and a restart keeps the count. Absent, a WIP hold defers the tick for every task, as before. */
  readExpeditePastWipHistory?: () => Promise<readonly string[]>;
  /** W1-T5347 (wiring W1-T1038's `memoryGovernorGateFor`): THE HOST MEMORY FLOOR, a fresh
   *  `/proc/meminfo` reading per call. Consulted only through `checkDispatchGovernors`, so it holds
   *  NEW dispatch per lane and a throw fails OPEN there. Never consulted from the sweep. Optional. */
  checkMemoryGovernor?: () => MemoryGovernorResult | undefined;
  /** W1-T7720: the streak tracker the unreadable memory probe / reservation store report to, and the
   *  store read itself. Both are consulted only through `checkDispatchGovernors`. Optional. */
  memoryReadTracker?: MemoryReadTracker;
  readMemoryStoreFailure?: () => string | undefined;
  /** Quiet-hours preference: a defined return defers NEW dispatch only. Routed through the dispatch
   *  governor, never through `checkPause`, so sweep/drainage paths keep running and an unreadable
   *  read fails open in `checkDispatchGovernors` (W1-T2655). */
  checkQuietHours?: () => QuietHoursHoldResult | undefined;
  /** Opt-in heavy READY reservation: checked only at an actual NEW implement start, UNKNOWN holds. */
  checkHeavyNewBuild?: DispatchGovernorDeps["checkHeavyNewBuild"];
  /** True when a task's own read is indeterminate — a genuine read failure rather than a clean
   *  absence of evidence — re-derived from the same projection. Optional (W1-T119). */
  isIndeterminate?: (taskId: string) => boolean;
  /** W1-T8616: release the dispatch claims of tasks this cycle's `isMerged` credits (`releaseLandedDispatchClaims`:
   *  the evidence arm, each drop leased to the sha one `ls-remote` listed, a `--rerun` lane's claim left alone, a failed
   *  listing ledgered and never read as no claims). The sweep itself stays detached. It can publish its listing
   *  separately so selection can reconcile claim-held deferrals before offering work. */
  releaseLandedClaims?: (isMerged: (taskId: string) => boolean) =>
    Promise<unknown> & { listing?: Promise<DispatchClaimListing> };
  claimSweepSettled?: Promise<void>;
  /** True when status.ts derives a durable independent-failure block from the ledger. */
  isIndependentFailureBlocked?: NextRunnableOpts["isIndependentFailureBlocked"];
  /** W1-T8676: every latch release the status projection derives (`independentFailureLatch`), by task id. Each
   *  selection pass ledgers the unrecorded ones, and a `provider_recovered` one lifts this process's own hold. */
  independentBlockReleases?: () => ReadonlyMap<string, IndependentBlockRelease>;
  categorizedRefusalRejoinFor?: (taskId: string) => {
    sourceRunId: string; refusedContractRevision: string; contractRevision: string; receiptRecorded: boolean;
  } | undefined;
  /** W1-T6358: renews the breaker gate's ledger snapshot; forwarded into tick selection and every lane refill. */
  beginSelectionPass?: NextRunnableOpts["beginSelectionPass"];
  /** W1-T3959: bounded durable terminal-refusal records, read once per selection pass by the
   * composition root. Missing/unreadable state returns an empty map and therefore fails open. */
  readTerminalPreDispatchRefusalRevisions?: () => ReadonlyMap<string, string>;
  /** Called once per task excluded because its own read is indeterminate. */
  onIndeterminate?: (task: Task) => void;
  adoptRunChildren?: () => AdoptedRunChild[];
  /** W1-T9114: how detached work (reviews, fix dispatches) is placed. Unwired, it is the installed detached-work host's mode
   *  (src/lib/sweep.ts `installDetachedWorkHost`, installed by the daemon's sweep builder), and `off` when none is installed. */
  detachedWorkMode?: () => DetachedWorkMode;
  /** W1-T9114: the kinds a run-child entry hosts in this process. Unwired, the installed host's kinds, and none without one:
   *  a kind is never moved to an entry that is not there. */
  detachedWorkHosts?: () => ReadonlySet<DetachedWorkKind>;
  /** W1-T9924: will the run-child policy run this refill as an adoptable child? Unwired, it reads false. */
  refillRunsAsChild?: (task: Task) => boolean;
  /** Run ONE task through the existing run-task path (default = runTask). W1-T9089: a restart never reaches into a
   *  run; a child run is left running for the next boot to adopt and an in-process lane is awaited. */
  runOne: (taskId: string, options?: {
    onRunCreated?: (runId: string) => void;
    onChild?: (child: RunChildHandle) => void;
    /** W1-T10000: the run waits for its child's memory admission; no child exists yet. */
    onChildPending?: (pending: RunChildPending) => void;
    /** W1-T10000: asked before a run whose child did not start stays in-process; `false` ends its lane. */
    mayRunInProcess?: (reason: string) => boolean;
    /** W1-T18536: asked by an in-process run at its own boundaries: the advance whose restart follows once this run is
     *  out of the way, else undefined. A run never judges that by itself, because it cannot see what else keeps the daemon. */
    restartAwaitsRun?: () => Extract<DaemonFreshness, { stale: true }> | undefined;
    /** W1-T18702: why no worker is free for this build's comparison copies. Absent, they may start. */
    comparisonHold?: string;
  }) => Promise<RunResult>;
  /** `laneDispatchBudget`'s other input: the same open-PR-count closure the real wiring already
   *  builds for `checkQueueGovernor`, never a second read path. Consulted only at two or more lanes.
   *  Optional — omitted, a wide batch is bounded by `laneCount` alone (W1-T343). */
  openPrCount?: () => number;
  /** The WHOLE open board this daemon builds for (fleet-owned plus foreign, every managed repo the
   *  `openPrCount` reading sums), from the same batch: the open-PR build backoff's input. */
  boardOpenPrCount?: () => number;
  /** The reading behind `checkQueueGovernor`'s most recent ADMISSION; present, it sizes the lane budget
   *  in place of `wipLimit`/`openPrCount` — see `LaneBudgetInput.queueAdmission` (drain.ts). */
  readQueueAdmission?: () => QueueAdmissionReading | undefined;
  /** Read current /usage; `undefined` ⇒ unavailable (headroom check is skipped). */
  /** May return a promise. Widened rather than made async, so every existing synchronous supplier —
   *  the CLI probe and all 60 test fakes — keeps working byte for byte. The contract-supported SDK
   *  reading is a control request on a streaming session, which is inherently async. */
  readUsage?: (onUnreadable?: (stage: string, reason: string) => void) => UsageSnapshot | undefined | Promise<UsageSnapshot | undefined>;
  /** Windows already reported by a previous process, read back off the ledger by whoever builds these deps. The ledger
   * is the dedup — a step written once and read back as the key, never a new state file — which makes the
   * once-per-window bound survive a restart. Keyed on `window`; see {@link priorUnrecognisedResetStrings} (W1-T482). */
  priorUnrecognisedResets?: ReadonlySet<string>;
  /** Called when a window first crosses the operator reserve on a confirmed, readable breach, never on
   *  the unreadable path. Fires at most once per episode, and dispatch is already paused by then, so
   *  the hook is a pure notification. The real command wires an escalation with its own cross-boot
   *  ledger dedup, because this in-process flag resets on every restart (P34 (c), W1-T249). */
  onHeadroomBreach?: (info: {
    window: string;
    percentUsed: number;
    limitPct: number;
    resetsAt: string;
  }) => void | Promise<void>;
  /** W1-T10381: the identities of the fleet credential store and the host login. Present, the
   *  `daemon.headroom` row names the measured (store) account as a redacted `account`, and a store at
   *  or over its reserve beside a different host account with headroom is one divergence episode.
   *  Identity fields only; nothing is copied. A throw is ledgered, never fatal. */
  readFleetAccounts?: () => FleetAccountPair | undefined;
  /** Called at most once per (store uuid, host uuid) episode, on top of the `daemon.fleet_account_diverged`
   *  row. A pure notification: the real command may add its own cross-boot ledger dedup. */
  onFleetAccountDivergence?: (info: FleetAccountDivergence) => void | Promise<void>;
  /** Called at most once per park, on the tick the ceiling forces a blind dispatch — never per tick,
   *  which at a 60s poll would be a pager. Re-armed when the park ends. */
  onHeadroomParkCeiling?: (info: {
    consecutiveUnreadable: number;
    parkedMs: number;
    ceilingMs: number;
  }) => void | Promise<void>;
  /** The two rate-limit buckets, read fresh each tick. An undefined bucket means unreadable, never
   *  an exhaustion — the same fail-soft contract `readUsage` carries. Consulted on the same per-tick
   *  cadence as the headroom block, so no second rate-limit call is made per tick (W1-T372). */
  readGhQuota?: () => GhRateLimitBuckets;
  /** W1-T10271: the gh read cadence since the previous poll, carried on that poll's `daemon.quota` row:
   *  this process's reads stamped by floor mode and by call site (W1-T13182), slots it yielded to a waiting
   *  gated read, and every process's admitted gated reads. Defaults to {@link takeGhReadCadenceTally}. */
  takeGhReadCadence?: () => GhReadCadenceTally;
  /** Called at most once per bucket per exhaustion episode, on the tick a bucket first crosses from
   *  having budget to having none. Trap: a bare zero check would re-fire every tick for up to an hour,
   *  so the loop latches per bucket. Unlike `onHeadroomBreach` this never pauses dispatch: it observes
   *  and surfaces (W1-T372). Forensics: docs/forensics/daemon.md. */
  onQuotaExhausted?: (info: { bucket: "core" | "graphql"; remaining: number; resetsAt: string }) => void | Promise<void>;
  onQuotaRecovered?: (info: { bucket: "core" | "graphql"; remaining: number; resetsAt: string }) => void | Promise<void>;
  /** Real free disk space for this tick, pre-judged against the same thresholds `rmd doctor` reports
   *  against. Judged in the CLI wiring, never here, because a daemon alarming at a different number
   *  than `rmd doctor` is a contradiction an operator must adjudicate mid-incident. An unreadable read
   *  is undefined, never a fake zero, and the loop treats it as unreadable. Optional (W1-T1082). */
  readDiskHeadroom?: () => { freeBytes?: number; verdict: "OK" | "WARN" | "FAIL" };
  /** Called at most once per continuous disk-headroom breach episode, and cleared the instant a later
   *  reading is OK. It escalates at WARN, not only FAIL, because by FAIL the issue body, the dedup marker
   *  and the ledger row are all writes that may lose to the same ENOSPC this reports ahead of. Never
   *  called for an unreadable read (W1-T1082). */
  onDiskHeadroomBreach?: (info: { freeBytes: number; verdict: "WARN" | "FAIL"; ts: string }) => void | Promise<void>;
  /** Reclaim `review-PR*` worktrees a SIGKILL stranded — see {@link
   *  import("./review-worktree-reclaim.js").sweepStrandedReviewWorktrees} (W1-T3378). A zero-arg
   *  closure so the caller binds `config` and its own ledger `log`, matching `readDiskHeadroom`
   *  above. Best-effort: a throw is caught and logged, never allowed to take the tick down.
   *  Optional — omitted, this tick performs no sweep, unchanged behaviour for every existing caller. */
  sweepStrandedReviewWorktrees?: () => void | Promise<void>;
  /** Reclaim regenerable build output inside checkouts that must be KEPT — see {@link
   *  import("./disk-artifact-reclaim.js").sweepReclaimableArtifacts} (W1-T3528). Every shipped
   *  reclaim rung's unit is a whole tree, so none can free a `coverage/` or `node_modules` inside
   *  a tree held by uncommitted work. Same zero-arg, best-effort contract as the sweep above.
   *  Optional — omitted, this tick performs no artifact sweep. */
  sweepReclaimableArtifacts?: () => void;
  worktreeRetire?: WorktreeRetireOptions;
  /** W1-T7093: update this instance's shared host-memory reservation tree on every heartbeat.
   *  Bookkeeping only; a failure is logged and never delays or gates work. */
  sweepHostMemoryReservations?: () => void;
  /** Called on an idle tick whose census names at least one recoverable-class blocker — see
   *  {@link StarvationCensus}. Fires at most once per episode, and dispatch is already idle by then, so
   *  the hook is a pure notification. The real command wires an escalation with its own cross-boot
   *  ledger dedup, because this in-process bound resets on every restart. Optional. */
  onStarvation?: (census: StarvationCensus) => void | Promise<void>;
  /** The cleared half of the transition `onStarvation` only ever opens. Without it the escalation issue
   *  stays open forever, even once a later dispatch has made the condition moot. Mirrors `onStarvation`
   *  exactly: optional, same try/catch, fired from the same two sites, and on the edge rather than per
   *  tick, so a daemon never escalated stays silent and a long quiet stretch closes nothing repeatedly. */
  onStarvationCleared?: (info: StarvationClearedInfo) => void | Promise<void>;
  /** W1-T13248: two consecutive ticks whose every admitted run was refused before spend by a claim silent past the
   *  claim-silence bound. Idle ticks never reach `onStarvation`, so this is the page for a fleet that starts no work
   *  while its slots go to refused runs. Fires once per stall (the catalogue entry dedups across boots). Optional. */
  onClaimStall?: (info: ClaimStallInfo) => void | Promise<void>;
  /** The cleared half: the first run that passes its claim after the page. Optional, edge-triggered. */
  onClaimStallCleared?: (info: ClaimStallClearedInfo) => void | Promise<void>;
  /** W1-T14608: two ticks past the measured pick gap, each with a free lane and a dispatchable task, started no task,
   *  whatever path they took. Fires once per episode. Unwired, the daemon runs no part of the check. Optional. */
  onNoTaskStarted?: (info: NoTaskStartedInfo) => void | Promise<void>;
  /** The cleared half: the first task started after the page. Optional, edge-triggered. */
  onNoTaskStartedCleared?: (info: NoTaskStartedClearedInfo) => void | Promise<void>;
  /** W1-T14600: a managed-target job deferred for capacity past {@link TARGET_JOB_STALL_BOUND_MS}. Fires once per deferral
   *  episode in this process (the catalogue entry dedups across boots); a throw costs one row, never the loop. Optional. */
  onTargetJobStalled?: (info: TargetJobStallInfo) => void | Promise<void>;
  /** W1-T3691 (design v) — called once per stuck sha, the FIRST tick a freshness restart already
   *  requested for this exact code sha reports coming back unchanged: the target looks genuinely
   *  pinned behind origin/main rather than transiently behind it, so this is a "needs a human"
   *  notification, never another restart request. Optional; the real command wires an escalation
   *  the same way `onStarvation` does. Omitted, this stays a ledger line only (`review.stale_
   *  reviewer_needs_human`), never a throw. */
  onStaleReviewerNeedsHuman?: (info: { codeSha: string; originMainSha: string; reason: string }) => void | Promise<void>;
  /** Fleet control: a defined return means a hard STOP is in effect, and the string is the ledger
   *  and summary detail. Checked first, every tick, so it takes precedence over PAUSE and wins the
   *  race if both flags are set (W1-T11, MASTER-PLAN §4A/§4B). */
  checkStop?: () => string | undefined;
  /** W1-T3335 — V8 heap accounting, injectable so the pressure arm is testable without allocating
   *  gigabytes. Defaults to {@link v8HeapStatistics}. */
  heapStatistics?: () => { used_heap_size: number; heap_size_limit: number };
  /** The memory governor (daemon-memory-policy.ts): RSS plus swap as a share of the container's budget,
   *  read once per tick. Defaults to one on the default policy and the real /proc and cgroup readings. */
  memoryGovernor?: DaemonMemoryGovernor;
  /** Fleet control: a defined return means a graceful PAUSE, a drain-and-hold. Checked between
   *  iterations only, after the current dispatch has resolved, so in-flight work always runs to full
   *  completion before a pause is honoured (W1-T11). */
  checkPause?: () => string | undefined;
  /** W1-T14707: `checkPause` answered from a shared read begun after the call, awaited once a cycle top's ops wait ends;
   *  absent, `checkPause` itself is read. */
  checkPauseFresh?: () => Promise<string | undefined>;
  /** W1-T4429: the hold behind `checkPause` (owner/expiry/liveness); absent, no governor runs. It calls
   *  `clearPauseHold` once at `lapsed` and `onPauseNeedsHuman` once at `needs_human`. */
  checkPauseHold?: () => PauseHoldGovernorInput | undefined;
  pauseInFlight?: () => ReadonlyArray<PauseInFlightUnit>; // W1-T12939: garden children + judge calls; absent = partial census, never drained
  clearPauseHold?: () => void | Promise<void>;
  onPauseNeedsHuman?: (info: { holdId: string; owner: PauseHoldOwner; expiresAt: string | null }) => void | Promise<void>;
  workerAdmissionHold?: () => WorkerAdmissionHold | undefined;
  /** W1-T17943: the workers running now, how many of them are reviews, the reviews running with or without a worker, and the
   *  tasks whose worker runs in this process. A new build is held while it would take a worker a waiting review wants
   *  ({@link reviewRoomHold}). Absent, no room is kept. */
  readWorkerPlaces?: () => { active: number; reviewWorkers: number; reviewRuns: number; workerTasks: ReadonlySet<string> };
  /** W1-T17976: the shared record of builds started and waiting. Core leaves its next build's place while a product that has had
   *  less than its share waits for room. Absent, nothing is recorded or held. */
  buildShare?: BuildShareBook;
  /** Reads freshness between iterations and on the dispatch ticker's cadence. A restart-worthy advance
   *  closes admission; admitted lanes settle before the existing drain and stale exit (W1-T5308). A
   *  promise is awaited at the tick's own boundaries; a lane's sync refill reads the latest settled one (W1-T5282). */
  checkFreshness?: () => DaemonFreshness | Promise<DaemonFreshness>;
  /** W1-T14360: a task's declared `expedite` reason from the catalogs the daemon already holds, or undefined. Asked only
   *  for the tasks a pending commit's own Remudero-Task line names (`DeployWorthChange.tasks`); absent, no expedite. */
  taskExpedite?: (taskId: string) => string | undefined;
  /** W1-T15462: the incident fingerprints a task's record declares it ends (`ends_incidents`), from the same catalogs as
   *  {@link DaemonDeps.taskExpedite}. Asked only for a pending commit's tasks; absent, no blocked row is written. */
  taskEndsIncidents?: (taskId: string) => readonly string[] | undefined;
  /** W1-T9631: the sha the boot checkout could not reach; defaults to the entrypoint's RMD_BOOT_CHECKOUT_BLOCKED. */
  bootCheckoutBlocked?: string;
  /** Consulted only when freshness reports an install is needed. Runs before the loop stops for
   *  restart, never after, so the relaunched process inherits a dependency tree matching `newSha`.
   *  This module stays pure; the real command wires the install (W1-T151). */
  runInstall?: () => void;
  /** Peek the pending "run this queued task now" kick markers, oldest first — a pure injection, no filesystem here.
   * The daemon gates each through {@link assertRunnable} and the merged projection and clears it as it dispatches or
   * refuses it, so a runnable kick it cannot service this cycle survives to the next (fb-1784988460437-9daa9b). */
  pendingKicks?: () => Array<DaemonKick>;
  /** Delete one kick marker (consumed-once) after the daemon dispatches or refuses it. W1-T10615: `repo` is the
   *  SAME repo the pending kick carried, so the clear names that exact marker, never a sibling repo's. */
  clearKick?: (taskId: string, repo?: string) => void;
  /** W1-T10799: the repo-scoped kick markers for a MANAGED TARGET with no daemon of its own, which only the core daemon
   *  may service. Never offered to {@link pendingKicks}' consumer, so a foreign marker cannot dispatch a core task. */
  pendingTargetJobs?: () => Array<DaemonKick & { repo: string; requestedAt?: string }>;
  /** W1-T10799: runs ONE such job to its terminal verdict, through the maintained drain. The daemon passes its own deps so
   *  the job meets every governor this daemon applies, and awaits it: one job occupies the one reserved lane. A `held` or
   *  `resumed` outcome keeps the marker for a later tick; `ended` and `refused` closed it. */
  runTargetJob?: (kick: DaemonKick & { repo: string }, daemonDeps: DaemonDeps, onDispatch?: () => void) => Promise<{ state: "ended" | "refused" | "held" | "resumed" }>;
  /** Read and delete the "drain now" marker, consumed once; a defined return means the operator
   *  asked for one immediate dispatch cycle. */
  consumeDrainNow?: () => { origin: string } | null;
  /** W1-T11327: read and delete the `RESTART_REQUESTED` marker, consumed once. A defined return asks this process to
   *  leave through its freshness exit (DAEMON_EXIT_STALE), leaving run children for the next boot to adopt. */
  consumeRestartRequest?: () => { origin: string; requestedAt: string; codeSha?: string } | null;
  /** Writes the one heap snapshot the host asked for (lib/daemon-heap-snapshot.ts), on the freshness exit after the drain. */
  takeRequestedHeapSnapshot?: () => void;
  /** W1-T15427: receives the drain a SIGTERM runs before the process exits (daemonCommand's `onSignal`): the drain the
   *  freshness exit takes, bounded by the predicted end of the work in flight. The returned function withdraws it. */
  registerSignalDrain?: (drain: SignalDrain) => () => void;
  /** W1-T14545: a freshness restart hands off to a standby while `state/daemon-handoff.on` exists. Absent: today's exit. */
  handoff?: DaemonHandoff;
  /** W1-T14662: whether a successor booting now would adopt the run child in `dir` (run-child.ts `runChildHandsOver`). Under
   *  the handoff switch such a lane is not freshness-busy. Unwired, no child is adoptable and every live lane stays busy. */
  runChildAdoptable?: (dir: string) => boolean;
  /** Pending bounded PR repair/review requests recorded by the authenticated console. The daemon
   * consumes at most one per poll and keeps final fix/review authority in its established command
   * path; the HTTP writer never starts a process. */
  pendingPrActions?: () => Array<{ action: "fix" | "review"; prNumber: number; origin: string; requestedAt: string; operator?: string }>;
  pendingImprovementActions?: () => AsyncIterable<{ operationId: string; stateDir: string; repoRoot: string }>;
  handOffImprovementAction?: (target: { operationId: string; stateDir: string; repoRoot: string }) => Promise<unknown>;
  /** Clear the request only after its established command reaches a named terminal outcome. */
  clearPrAction?: (action: "fix" | "review", prNumber: number) => void;
  /** W1-T4087: writes plain-language messages for operator-owned inbox items that have none yet,
   *  on its own timer beside the main loop. Absent in tests that do not exercise it. */
  plainBackfill?: PlainBackfillDeps;
  /** W1-T8950: writes a recommended decision for each operator inbox item, on its own timer beside the plain backfill. */
  recommendationBackfill?: RecommendationBackfill;
  /** W1-T4089: files and folds the fleet's own findings, on its own timer beside the main loop. */
  fleetLane?: FleetLaneDeps<number | Promise<number>>;
  /** W1-T9097: the lane governor's mode, memory reading and CPU count (lib/lane-governor.ts). Absent, the real ports over
   *  `fleetLane`'s state directory; neither, no governor. Single-lane shadow reads only the mode. */
  laneGovernor?: LaneGovernorPorts;
  /** W1-T4390: the SRE governor's second enforcer, evaluated every tick over the SRE instance's
   *  ledger ({@link stepSreGovernor}). Absent, it reads `fleetLane`'s state root — TRAP: the
   *  registry (W1-T4227) names no instance `state_dir` yet, and the SRE lane runs on this daemon's
   *  own state root, so that IS the SRE instance's ledger; that default has no repo to escalate under. */
  sreGovernor?: SreGovernorEnforcer;
  /** W1-T4095: the knowledge gardener — scores, prunes and consolidates the knowledge base on its own
   *  timer beside the main loop, and lands its changes as one reviewed PR per pass. */
  knowledgeGardener?: GardenerDeps<GardenWorkspace, PrState | Promise<PrState>>;
  /** W1-T4110/W1-T4941: registered gardens, including the backlog gardener, start off the loop
   * through `rmd garden run <name>` on independent timers. */
  gardens?: ReadonlyArray<(intervalMs: number) => { stop: () => void }>;
  /** W1-T4088: answers operator replies on inbox threads, on its own timer beside the main loop. */
  inboxResponder?: InboxResponderDeps;
  /** E32: write `daemon.pulse` once per poll interval while no other `daemon.*` row has, for this
   *  run's whole life ({@link startLivenessPulse}). Off in tests that count rows or sleeps. */
  livenessPulse?: boolean;
  /** The CLI wiring binds this to the existing selected-repository `rmd fix` / `rmd review`
   * commands. It is injected so this scheduler module never grows a second repair implementation. */
  runPrAction?: (request: { action: "fix" | "review"; prNumber: number; origin: string; requestedAt: string; operator?: string }) => Promise<{ outcome: "completed" | "refused"; detail?: string }>;
  /** The injected clock, pacing idle polling when nothing is runnable. The real command wires a timer-backed wait;
   * tests inject a fake that resolves immediately, so the loop is provable without a real wall-clock wait. */
  sleep: (ms: number) => Promise<void>;
  /** The daemon's interruptible reconciliation wait. The top-level loop always uses it; phase tickers
   *  use it only when they carry the full-pass retrigger, so a GitHub event reaches the same gated pass
   *  without an ordinary heartbeat consuming the event. Only an explicit wake bypasses it (W1-T2568). */
  sleepUntilSweepWake?: (ms: number) => Promise<"wake" | "timeout" | void>;
  /** Acknowledge one durable event wake only after the full-pass liveness gate accepts a pass. A
   *  hold, or a still-settling prior pass, leaves the marker for a later accepted pass. This module
   *  stays filesystem-free; production injects the claim (W1-T2656). */
  acknowledgeSweepWake?: () => void;
  /** W1-T18328 — calls `onPass` with each head whose successful review GitHub reports, until the returned stop runs. */
  watchPostedPasses?: (onPass: (headSha: string) => void) => () => void;
  /** The injected wall clock, distinct from the pacing clock above: read once per headroom check to
   *  resolve each window's hours-to-reset against the time-aware ceiling. Tests inject a fake the
   *  pacing fake can advance, so "resumes once the window resets" is provable without a real wait. */
  now?: () => Date;
  /** One ledger line per tick/task/terminal reason (reuses run-task's ledger). */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** Host-wide observation port. The live daemon reads the snapshot and reservation stores. */
  readFlowAllocation?: (now: number) => FlowAllocationReading;
  flowAllocationInstance?: string;
  flowAllocationPolicyPath?: string;
  flowAllocationLocation?: Parameters<typeof readSweepFlowPlan>[0]["location"];
  /** The level-triggered PR-pipeline reconciler: the same entry point `rmd sweep` invokes, wired here so
   *  it runs once per poll iteration, re-deriving every open PR to a disposition and taking its gated
   *  action. Best-effort, and called alongside dispatch, never instead of it (W1-T77, ratifies P22).
   *  W1-T3618: may resolve a {@link SweepCycleOutcome} naming a mid-pass reviewer-code freshness
   *  discovery; `void` (every caller that predates that task) is unchanged and carries no signal. */
  sweep?: (continueReviewAdmissions?: ReviewAdmissionGate) => Promise<SweepCycleOutcome | void> | SweepCycleOutcome | void;
  /** Poll the target's security alerts, on an idle tick past the interval. A throw costs one logged row (W1-T14551). */
  alertPoll?: (target: AlertPollTarget) => Promise<AlertPollReport>;
  /** The same orphan sweep `daemonBoot` runs once at boot, wired here so it also runs once per poll
   *  iteration — a stray from a run that ended between polls is then found within one cycle.
   *  Best-effort. Optional (W1-T117 part ii). */
  sweepOrphans?: () => Promise<OrphanSweepReport> | OrphanSweepReport;
  /** The same feedback-landing sweep `daemonBoot` runs once at boot, wired here so it also runs once per
   *  poll iteration. Why: an entry captured while landing was unavailable, or on a host that never
   *  captures again, is otherwise stranded off origin/main forever (W1-T530, ratifies P22). */
  sweepFeedbackLanding?: () => Promise<LandFeedbackResult> | LandFeedbackResult;
  /** W1-T15465: one pass of the review-reasons mirror. Omitted: the live mirror in a live process, none under test;
   *  `null` turns it off. Never awaited by the tick. */
  mirrorReviewReasons?: (() => Promise<unknown>) | null;
  /** W1-T18063: one pass over the log requests waiting for this daemon. Never awaited by the tick, one pass at a time. */
  answerLogRequests?: () => Promise<unknown>;
  /** Reads whether the repo's GitHub-side security capabilities are on, at most once a day, returning
   *  only findings that changed since the recorded baseline — empty otherwise, including on an
   *  unreadable read, never a false all-clear. A finding is a ledger row, never a gate (W1-T1040). */
  checkGithubPosture?: () => Promise<GithubPostureFinding[]> | GithubPostureFinding[];
  /** The measurement-cadence rung: decides whether the three measurement verbs run this tick. Paced
   *  by its own policy-data bound, never the raw poll interval — the same marker-plus-interval-plus-
   *  cap shape auto-triage uses. Optional (W1-T1259). */
  checkMeasurementCadence?: () => MeasurementCadenceDecision;
  /** Run all three measurement verbs once, returning a summary this loop logs, never the producer
   *  itself. The write path is default-off: the default cadence runs every verb report-only, and
   *  never files a task or mints an id (Law 5). Best-effort (W1-T1259). */
  runMeasurementCadence?: () => Promise<MeasurementCadenceRunResult>;
  /** W1-T5723: when present the cadence runs as a child process instead of `runMeasurementCadence`,
   *  and a boot adopts a live child rather than starting another. */
  measurementCadenceChild?: MeasurementCadenceChildRunner;
  /** The digest's own cadence rung. Its own policy row on its own marker file, separate from the measurement row so
   * the two can never drag each other, while reusing the same pure decision function. Optional (W1-T2277). */
  checkDigestCadence?: () => MeasurementCadenceDecision;
  /** Build and deliver one digest, returning what got sent — never inside the producer itself. Never
   *  files a task, mints an id or spawns a worker (Law 5). Best-effort (W1-T2277). */
  runDigestCadence?: () => Promise<DigestCadenceRunResult>;
  /** W1-T3368 — the SELF-HEALING rung: is the ledger archive corpus large enough that a union read
   *  is heading for the heap? Pure from this module's side; the pressure read and the trigger live in
   *  `ledger-compaction-rung.ts`. Optional, so a host that never wires it behaves exactly as before. */
  checkLedgerCompaction?: () => LedgerCompactionDecision;
  /** Run ONE bounded compaction pass. Never touches the live ledger, never a rotation dependency, and
   *  best-effort like every cadence above it — a compaction fault must never break a daemon cycle. */
  runLedgerCompaction?: () => Promise<LedgerCompactionOutcome | undefined>;
  /** Local, best-effort projection. A source fault is evidence debt, never a work gate. */
  checkBenchmarkCohort?: () => boolean;
  runBenchmarkCohortPass?: () => Promise<BenchmarkCohortPassResult>;
  /** W1-T2923: one scheduler over repository-intake rungs. The check is pure from this module's
   *  perspective; run-task.ts owns markers, policy, GitHub, filesystem and worker effects. */
  checkIntakeRungs?: () => readonly IntakeRungDecision[];
  opportunityIntake?: OpportunityIntakePorts;
  opportunityOutcomes?: OpportunityOutcomePorts;
  /** Run one enabled intake rung selected by {@link checkIntakeRungs}. */
  runIntakeRung?: (decision: Extract<IntakeRungDecision, { fire: true }>) => Promise<IntakeRungRunResult> | IntakeRungRunResult;
  /** The board-review rung, wired. Its unit is the whole open board rather than one PR, and it has its own policy row
   * and marker file so three cadences sharing one bound cannot drag each other. Why the check-and-run pair matters:
   * #2952 merged 385 tested lines and the rung never fired once, because nothing called it. It also carries retired
   * proposal ids, reconciled on every call (W1-T2304, W1-T2464). */
  checkBoardReview?: () => BoardReviewCadenceDecision & { retiredProposalIds?: string[] };
  /** W1-T5481: awaited before {@link checkBoardReview}, so the open-board read it decides over is
   *  done off the loop. MEASURED 2026-10-03: that read, synchronous, held the loop 30-98 s per tick. */
  prefetchBoardReview?: () => Promise<void>;
  /** Runs one board-review tick. Read-only by construction: it writes one report artifact and drafts
   *  registry proposals, and nothing else — it does not push, merge, mint or file, and Rule 15
   *  stands. Best-effort, and a fired review never gates dispatch or changes a verdict. */
  runBoardReview?: () => Promise<BoardReviewReport>;
  /** W1-T2659's wipe-test cadence rung. It spends by dispatching one generated sandbox subject
   *  through both arms, so the loop checks it after dispatch governors and paces it independently. */
  checkWipeTestCadence?: () => WipeTestCadenceDecision;
  wipeTestCadenceChild?: WipeTestCadenceChildRunner;
  /** Runs the selected wipe-test pair. A preflight or target refusal is a `wipetest.cadence.refused`
   *  row, not a skipped tick and not a synthetic pair. */
  runWipeTestCadence?: (
    decision: Extract<WipeTestCadenceDecision, { fire: true }>,
  ) => Promise<WipeTestCadenceRunResult>;
  /** W1-T2972 — the daily CI-failure learning rung: own policy row, own marker, the shared
   *  two-bound decision. Optional like its siblings. WITHOUT run-task.ts's producer line these are
   *  undefined and the rung is dead code — the shape #1066 and #2952 shipped, W1-T2959 making three. */
  checkCiLearningCadence?: () => MeasurementCadenceDecision;
  /** Run one CI learning tick, returning its draft and state-backed landing counts for the durable
   *  row. Every resulting task remains MARKED/PARKED (`author_class: machine`, `verify: human`);
   *  a throw is best-effort and the tick continues. */
  runCiLearningCadence?: () => Promise<
    CiLearningCadenceRunResult & {
      filedCount: number; skippedCount: number; refusedCount: number;
      carryRefusedCount?: number; carryRefused?: FeedbackRefusal[];
      git?: LandingGitMeter;
    }
  >;
  /** Evaluate the retro cadence trigger this tick. Fires on merges-since-marker or days-since-marker, whichever
   * crosses first (policy data). An undefined return means there is nothing safe to evaluate — a corrupt marker, a
   * degraded read — and the loop only acts on an explicit fire. Optional (W1-T160). */
  checkRetroTrigger?: () => RetroTriggerDecision | undefined | Promise<RetroTriggerDecision | undefined>;
  /** W1-T9119: what the retro check's own ledger read would decompress right now (the rotations it holds no digest
   *  for). The retro defers only when this exceeds the heap's measured headroom; absent, nothing gates the check. */
  projectRetroReadCost?: RetroCheckCompanions["projectRetroReadCost"];
  /** W1-T9119: the `retro_triggered` times (ms, ascending) and the policy's own cadence in ms, from which a
   *  persisting deferral learns the retro's expected interval. Absent, no episode is named. */
  readRetroHistory?: RetroCheckCompanions["readRetroHistory"];
  /** Run the automated retro once the trigger fires. The real wiring threads the fired decision's
   *  merge count into the retro command, so the integrity gate can compare it against the real
   *  gather's credited count and abort loudly on a mismatch. Best-effort (W1-T160). */
  runRetroTrigger?: (decision: Extract<RetroTriggerDecision, { fire: true }>) => Promise<void>;
  /** The auto-triage rung's decision hook — same injected shape as the retro trigger, so the whole
   *  rung is unit-testable without a clock, a filesystem or a spend. The caller passes the census it
   *  already computed this tick; a hook that ignores it still typechecks (impl-DJ, W1-T318). */
  checkAutoTriage?: (signals: {
    deferralPending: boolean;
    dispatchCount: number;
    laneBudget: number;
  }) => AutoTriageDecision | Promise<AutoTriageDecision>;
  /** impl-DJ: run ONE triage for the decided entry. Awaited under the light-sweep ticker. */
  runAutoTriage?: (feedbackId: string) => Promise<void>;
  /** The auto-triage rung's own in-flight guard, symmetric with `isOpenPr` but keyed on feedback id. Why: a feedback
   * entry's status only advances when its triage PR merges, so between dispatch and merge the same head keeps being
   * returned and a slow CI round re-fires the identical entry (W1-T300, the #1184/#1185 duplicate-triage race). */
  isFeedbackOpenPr?: (feedbackId: string) => number | undefined;
  /** An optional fresh, live re-read of one candidate in-flight triage PR's state, mirroring
   *  `readLiveState`'s contract, so a merged-or-closed-but-cached PR can never park a feedback entry
   *  forever. An unreadable result fails open, same as the task lane (W1-T300). */
  readFeedbackLiveState?: (feedbackId: string, prNumber: number) => string | undefined;
  /** The entry's `status:` on origin/main, read only once its triage PR reads MERGED; `undefined` fails open (#10265). */
  readFeedbackStatusOnMain?: (feedbackId: string) => string | undefined;
  /** The restricted light-sweep ticker. Dispatch is unbounded and the full reconciler only runs between
   *  iterations, so a PR that went green-but-review-absent sat invisible for the dispatch's whole
   *  remaining duration — #707 swept at 13:12 and never swept the new head again (W1-T254). Trap: the
   *  real wiring restricts it to the sha-pinned, mutex-serialized post-review re-post only; every other
   *  lane must stay single-threaded and never runs from here. Forensics: docs/forensics/daemon.md.
   *  W1-T4053: only a freshness drain passes a {@link LightPassScope}; every other caller passes nothing.
   *  W1-T17033: every call runs inside `withLightPassProgress` (src/lib/sweep.ts), so the pass can tell the daemon each
   *  wait it enters and a held row names what a running pass waits on. */
  sweepLight?: (scope?: LightPassScope) => Promise<void> | void;
  /** W1-T7734 — eligible review demand the last passes left waiting, and the light-pass interval derived
   *  from observed review duration and head churn. Memory only, never a ledger read. `undefined` or
   *  `eligible <= 0` is no demand: the idle branch sleeps as it always has. A `cadenceMs` that is
   *  `undefined` (nothing observed yet) leaves the idle sleep a single poll interval. */
  readIdleReviewDemand?: () => { eligible: number; cadenceMs?: number; medianReviewMs?: number; pushesPerPrHour?: number } | undefined;
  /** Existing bounded completed-review memo, independent of current eligible demand. */
  readReviewMedianMs?: () => number | undefined;
  /** Called exactly once, when a block classifies as a genuine blocker — one or more tasks
   *  transitively depend on the blocked task. The real command escalates naming the dependents.
   *  Optional: omitted, a genuine blocker still halts the loop, it just opens no issue (W1-T46). */
  escalateBlock?: (info: { task: Task; result: RunResult; dependents: string[] }) => void | Promise<void>;
  /** Called for a fixable genuine blocker — dependents exist, but the verdict names actionable
   *  evidence — before any halt and escalate. The real command wires the same fix rung the
   *  reconciler dispatches. Optional: omitted, or once the strike bound is exhausted, a fixable
   *  block falls through to the same halt, so the daemon never silently stalls (W1-T174). */
  dispatchFix?: (info: { task: Task; result: RunResult; dependents: string[] }) => void | Promise<void>;
  /** Called at most once per distinct reason for the life of this run — never per tick and never per
   *  task — when a dispatch throws a spawn-infrastructure error. Detected by a duck-typed class tag,
   *  never an `instanceof` import, so this module stays decoupled from worker.ts. Content-keyed, so
   *  an already-open toolchain issue for the same cause suppresses a repeat (W1-T113 part iii). */
  onSpawnInfraBlocked?: (info: { task: Task; reason: string }) => void | Promise<void>;
}

export interface FleetControlHold {
  control: "STOP" | "PAUSE";
  detail: string;
}

/** W1-T11383: a worker-start hold; HEAP composes after the fleet controls and never inside them. */
export type WorkerAdmissionHold = FleetControlHold | { control: "HEAP" | "REVIEW"; detail: string };

export function resolveFleetControlHold(
  deps: Pick<DaemonDeps, "checkStop" | "checkPause">,
): FleetControlHold | undefined {
  const stopped = deps.checkStop?.();
  if (stopped !== undefined) return { control: "STOP", detail: stopped };
  const paused = deps.checkPause?.();
  if (paused !== undefined) return { control: "PAUSE", detail: paused };
  return undefined;
}

function retroTriggerCrossingKey(decision: Extract<RetroTriggerDecision, { fire: true }>): string {
  return decision.reason;
}

/** W1-T11790 — THE SHADOW DURATION a detached retro may run before one `retro.overrun` row names it. OBSERVATION ONLY:
 *  nothing is killed and no hold, admission or gate reads it. OBSERVED 2026-11-08: one retro ran 87 min, held two
 *  recycles and paused dispatch, and no retro duration had ever been ledgered, so the enforcing bound waits for the
 *  `retro.duration` rows this writes (the shadow-then-enforce path of W1-T11344). */
export const RETRO_SHADOW_OVERRUN_MS = 60 * 60_000;

interface WatchedRetro {
  startedAtMs: number;
  pid: number | null;
  runId: string | null;
  /** "spawned" ages from this process's spawn; "adopted" from a boot's adoption, so its age is a lower bound. */
  basis: "spawned" | "adopted";
  overran: boolean;
}

/** W1-T11790: one detached retro's shadow watch: `observe` writes at most one `retro.overrun` row per retro, and its
 *  settlement writes one `retro.duration` row. `watch` returns the promise it was handed, unchanged. */
export function retroDurationWatch(clock: Clock, log: (step: string, extra?: Record<string, unknown>) => void): {
  watch: <T>(settled: Promise<T>, ident: { pid?: number; runId?: string; basis: WatchedRetro["basis"] }) => Promise<T>;
  observe: (nowMs: number) => void;
} {
  const live = new Set<WatchedRetro>();
  return {
    watch(settled, ident) {
      const entry: WatchedRetro = {
        startedAtMs: clock.now(), pid: ident.pid ?? null, runId: ident.runId ?? null, basis: ident.basis, overran: false,
      };
      live.add(entry);
      void settled.then(
        () => ({ outcome: "completed" as const }),
        (error: unknown) => ({ outcome: "failed" as const, error: String((error as Error)?.message ?? error) }),
      ).then((ended) => {
        live.delete(entry);
        log("retro.duration", {
          age_ms: Math.max(0, clock.now() - entry.startedAtMs), ...ended, overran: entry.overran,
          threshold_ms: RETRO_SHADOW_OVERRUN_MS, pid: entry.pid, run_id: entry.runId, basis: entry.basis,
        });
      });
      return settled;
    },
    observe(nowMs) {
      for (const entry of live) {
        const ageMs = nowMs - entry.startedAtMs;
        if (entry.overran || ageMs <= RETRO_SHADOW_OVERRUN_MS) continue;
        entry.overran = true;
        log("retro.overrun", {
          pid: entry.pid, run_id: entry.runId, age_ms: ageMs, threshold_ms: RETRO_SHADOW_OVERRUN_MS,
          detached_since: fixedClock(entry.startedAtMs).iso(), basis: entry.basis,
        });
      }
    },
  };
}

/** Duck-typed classifier for a spawn-infrastructure failure, checked by a plain string tag rather than `instanceof` so
 * this module never imports worker.ts as a value. Any other throw is still a genuine, unclassified error: this daemon
 * must not learn to swallow every crash, only the one named infrastructure class (W1-T113). */
function isSpawnInfraBlocked(err: unknown): err is { reasonClass: "blocked_toolchain"; message: string } {
  return typeof err === "object" && err !== null && (err as { reasonClass?: unknown }).reasonClass === "blocked_toolchain";
}

/** A rejected worker may be reporting GitHub backpressure from its post-run PR/check polling rather
 * than a software crash. Keep this carve-out deliberately narrower than {@link classifyFailure}:
 * the command evidence must name `gh`, and the joined message/stderr/code must positively classify
 * transient. This prevents arbitrary worker prose such as "internal server error" from being
 * swallowed while retaining the stderr/code fields Node does not always copy into Error.message. */
function transientGhDispatchFailure(err: unknown): { detail: string } | undefined {
  if (err instanceof GhJsonUnreadableResponseError) return { detail: err.message };
  if (typeof err !== "object" || err === null) return undefined;
  const failure = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
  const message = String(failure.message ?? "");
  if (!/(?:^|\s)gh(?:\s|$)/i.test(message)) return undefined;
  const detail = [message, failure.stderr == null ? "" : String(failure.stderr), failure.code ?? ""]
    .filter((part) => part.length > 0)
    .join("\n");
  return classifyFailure({ text: detail }) === "transient" ? { detail } : undefined;
}

/**
 * W1-T4466 — a failed GitHub READ, scoped to the KNOWN read endpoints the rationale's two
 * pass-ending errors actually named: `gh api repos/.../commits/<sha>/check-runs` and
 * `commits/<sha>/status` (open-prs-rest.ts's `checkRunsRestArgs`/`combinedStatusRestArgs`). One lane
 * reading CI state off a head it does not even own must not end the whole pass — the daemon
 * container's own 30-hour window charged two of six pass-ending errors to exactly this read.
 *
 * DELIBERATELY NARROWER than "any `gh api` call with no `--method`": a bare `gh api
 * repos/.../pulls` is ALSO how the PR-create endpoint is spelled in the auth/rate-limit fixtures
 * the fatal path must still cover (test/daemon.test.ts, "W1-T3165 ... auth refusals ... remain
 * fatal"), so a blanket read/write split by `--method` presence alone would silently swallow those
 * too. Matching the two named endpoints keeps a WRITE failure (create, merge, comment) on today's
 * fatal path unchanged, per design (iii).
 */
/** W1-T5805: the run-branch facts one selection pass decides on. The tick's start reads them and so does
 *  each lane refill: a branch pushed mid-phase (#9210, 02:16Z) was invisible to a refill at 02:43Z. */
export interface RunBranchState {
  ids: ReadonlySet<string> | undefined;
  refs: readonly PushedRunRef[];
  orphanEvidence: OrphanRunBranchEvidence | undefined;
  /** W1-T9482: reads the closed-unmerged exclusion set; absent when no reader is wired. */
  readClosedUnmerged?: () => ReadonlySet<string> | undefined;
}

/** W1-T9482: the latest `sweep.strike_ladder.requeued` instant per task in `lines`; unparseable rows are skipped. */
export function requeueTimesFromLedger(lines: readonly string[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) {
    if (!line.includes("sweep.strike_ladder.requeued")) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      void error; // a torn ledger line is not a requeue receipt; the ref keeps blocking
      continue;
    }
    if (row.step !== "sweep.strike_ladder.requeued" || typeof row.task_id !== "string" || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (Number.isFinite(at) && at > (out.get(row.task_id) ?? -Infinity)) out.set(row.task_id, at);
  }
  return out;
}

/** W1-T9482: threads the ledger's requeue receipts into the orphan evidence. The ledger is read on the first
 *  lookup only, and only for a task whose ref already passed the reaper's no-PR sha proof. */
export function withRequeueReceipts(
  evidence: OrphanRunBranchEvidence | undefined,
  readLedgerLines: (() => readonly string[]) | undefined,
): OrphanRunBranchEvidence | undefined {
  if (evidence === undefined || readLedgerLines === undefined || evidence.requeuedAtMs !== undefined) return evidence;
  let times: ReadonlyMap<string, number> | undefined;
  return {
    ...evidence,
    requeuedAtMs: (taskId) => {
      if (times === undefined) {
        try {
          times = requeueTimesFromLedger(readLedgerLines());
        } catch (error) {
          void error; // unreadable ledger: no receipt, every ref keeps blocking
          times = new Map();
        }
      }
      return times.get(taskId);
    },
  };
}

/** W1-T9482: a memoised, fail-closed reader of the closed-unmerged set (empty on a throw, so refs keep blocking). */
export function lazyClosedUnmerged(read: (() => string) | undefined): (() => ReadonlySet<string> | undefined) | undefined {
  if (read === undefined) return undefined;
  let set: ReadonlySet<string> | undefined;
  return () => {
    if (set === undefined) {
      try {
        set = closedUnmergedRunBranchRefs(read());
      } catch (error) {
        void error; // unreadable closed-PR sweep: exclude nothing
        set = new Set();
      }
    }
    return set;
  };
}

/** W1-T14233: does a task this pass could dispatch hold a pushed run branch? Only then is the closed-PR listing read. */
export function aCandidateHoldsARunBranch(
  listing: string | undefined, plan: Plan, isMerged: MergedSet, isOpenPr: ((taskId: string) => number | undefined) | undefined,
): boolean {
  if (!listing) return false;
  try {
    return parsePushedRunRefs(listing).some(({ taskId }) =>
      plan.byId.has(taskId) && !isMerged(taskId) && isOpenPr?.(taskId) === undefined);
  } catch (error) {
    void error; // an unreadable board: selection reads it next and reports it, and the unread refs keep blocking
    return false;
  }
}

/** The epoch-ms suffix of a `run-<id>-<epochMs>` branch; NaN (never older) when it has none. */
function runBranchEpoch(branch: string): number {
  const match = /-([0-9]+)$/.exec(branch);
  return match ? Number(match[1]) : Number.NaN;
}

export function runBranchStateFrom(raw: string | undefined, orphanEvidence: OrphanRunBranchEvidence | undefined,
  resumable: ReadonlyMap<string, { branch: string; headSha: string }> = new Map(),
  readClosedUnmerged?: () => ReadonlySet<string> | undefined): RunBranchState {
  if (raw === undefined) return { ids: undefined, refs: [], orphanEvidence };
  const refs = parsePushedRunRefs(raw).filter((ref) => {
    const checkpoint = resumable.get(ref.taskId);
    if (checkpoint === undefined) return true;
    if (checkpoint.branch === ref.ref) return checkpoint.headSha !== ref.sha;
    // W1-T7837: a run started after this branch was pushed, so the branch was restored or released then; the
    // newer checkpoint carries the work. Left blocking, it held a resumable task as run-branch-already-pushed.
    return !(runBranchEpoch(ref.ref) < runBranchEpoch(checkpoint.branch));
  });
  return { ids: new Set(refs.map((ref) => ref.taskId)), refs, orphanEvidence, readClosedUnmerged };
}

/** Calls the reader, awaiting only a promised read, so a sync reader keeps a refill synchronous. */
function readRunBranchListing(
  read: (() => string | Promise<string>) | undefined,
  onFailure: (error: unknown) => string | undefined,
): string | undefined | Promise<string | undefined> {
  let raw: string | Promise<string> | undefined;
  try {
    raw = read?.();
  } catch (error) {
    return onFailure(error); // the caller's `onFailure` ledgers the failure and names the fallback
  }
  return raw instanceof Promise ? raw.catch((error: unknown) => /* ledgered, as above */ onFailure(error)) : raw;
}

/** The two options a pass's run-branch read decides; none when no reader was wired. */
export function runBranchDispatchOpts(
  { ids, refs, orphanEvidence, readClosedUnmerged }: RunBranchState,
  receipts: readonly PlanOnlyRunBranchReceipt[],
  log: (step: string, extra?: Record<string, unknown>) => void,
  reportedRefs: Set<string> = new Set(),
): Pick<NextRunnableOpts, "hasPushedRunBranch" | "onSkipRunBranch"> {
  if (!ids) return {};
  return {
    // W1-T4002: `stillBlockedByPushedRunBranch` is the SAME predicate drain.ts's own
    // selection loops apply — see that function's doc. Before returning, name every
    // OTHERWISE-blocking ref this pass's receipts released, so the collision an operator
    // sees is explicit rather than a silent non-block.
    hasPushedRunBranch: (id: string) => {
      const refsForTask = refs.filter((r) => r.taskId === id);
      // W1-T9482: the closed-unmerged exclusion drain.ts's arms apply, read only for a task that holds a ref.
      const closedUnmerged = refsForTask.length > 0 ? readClosedUnmerged?.() : undefined;
      const stillBlocked = stillBlockedByPushedRunBranch(id, ids, closedUnmerged, refs, receipts, orphanEvidence);
      if (!stillBlocked && refsForTask.length > 0) logPlanOnlyRunBranchException(log, id, refsForTask, receipts, orphanEvidence, reportedRefs);
      return stillBlocked;
    },
    // Rides the existing skip row with its own reason: no new step, and deliberately not the stood-down
    // row, which has three emitters and no reader.
    onSkipRunBranch: (t: Task) => log("dispatch.skipped", { task: t.id, reason: "run-branch-already-pushed" }),
  };
}

/**
 * W1-T10348 — A RELEASED TASK THAT DISPATCH FILTERS OUT IS NAMED. Wraps the tick's `onFiltered` (the idle
 * tally, which is written only when the daemon is idle and caps its ids) so a released task, or a machine
 * release set aside under a standing escalate ruling, writes `dispatch.released_filtered` with its reason.
 * `named` is the daemon process's own set: a stable filter is named once, and a changed reason again.
 */
export function releasedFilteredLogger(
  releases: ReleaseResolution,
  named: Set<string>,
  tally: (task: Task, reason: DispatchFilterReason) => void,
  log: (step: string, extra?: Record<string, unknown>) => void,
): (task: Task, reason: DispatchFilterReason) => void {
  return (task, reason) => {
    tally(task, reason);
    const setAside = releases.setAside.has(task.id);
    if (!setAside && !releases.ids.has(task.id)) return;
    const key = `${task.id}\u0000${reason}`;
    if (named.has(key)) return;
    named.add(key);
    log("dispatch.released_filtered", {
      task: task.id, reason, release_author: releases.authors.get(task.id) ?? "operator",
      ...(setAside ? { set_aside: releases.reapprovalRequired?.has(task.id) ? "explicit operator reapproval required" : releases.unknownReleaseHistory?.has(task.id) ? "operator release history is unreadable" : "current-pin escalate ruling" } : {}),
    });
  };
}

/** W1-T10028: exported so a test can drive the pick row with the selector's own frontier. */
export function captureDispatchFrontier(plan: Plan, opts: NextRunnableOpts) {
  // W1-T10028: the selector's own ordered eligible set and the context whose fan-out slots were dealt over it —
  // never the eligibility walk's order or the pre-pass context, which dealt slots to tasks that cannot dispatch.
  const eligible: Task[] = [];
  const selection: { eligible: Task[]; context: DispatchValueContext | undefined; opts: NextRunnableOpts } = {
    eligible, context: opts.dispatchValueContext,
    opts: { ...opts, onEligibleOrdered: (ordered, context) => {
      opts.onEligibleOrdered?.(ordered, context);
      eligible.length = 0;
      eligible.push(...ordered);
      selection.context = context;
    } },
  };
  return selection;
}

function previousDispatchWasExpedited(rows: readonly Readonly<Record<string, unknown>>[]): boolean {
  let previousAdmission: boolean | undefined;
  let previousAdmissionAt = -Infinity;
  let newest: Readonly<Record<string, unknown>> | undefined;
  let newestAt = -Infinity;
  for (const row of rows) {
    if (row.step === "daemon.iteration" && typeof row.expedited === "boolean" && typeof row.ts === "string") {
      const at = Date.parse(row.ts);
      if (Number.isFinite(at) && at >= previousAdmissionAt) {
        previousAdmission = row.expedited;
        previousAdmissionAt = at;
      }
    }
    if (row.step !== "run.start" || typeof row.task_id !== "string" || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (Number.isFinite(at) && at >= newestAt) {
      newest = row;
      newestAt = at;
    }
  }
  // The daemon's admission order survives workers starting asynchronously and unrelated manual runs.
  if (previousAdmission !== undefined) return previousAdmission;
  if (newest === undefined) return false;
  return rows.some(row => row.step === EXPEDITED_STEP && row.task === newest.task_id &&
    (typeof row.native_run_id === "string" ? row.native_run_id === newest.run_id :
      typeof row.ts === "string" && Date.parse(row.ts) === newestAt));
}

function dispatchSelectionTiming(
  site: "tick" | "lane-refill", clock: Clock, log: ((step: string, fields: Record<string, unknown>) => void) | undefined,
) {
  const startedAt = log === undefined ? 0 : clock.now();
  const probeMs: Record<string, number> = {};
  let measuredMs = 0;
  let candidatesExamined = 0;
  let refreshMergedPhases: ProjectPlanPhases | undefined;
  let tickReadStages: Readonly<Record<string, number>> | undefined;
  const elapsed = (since: number) => Math.max(0, clock.now() - since);
  const noteProbeMs = (name: string, ms: number) => {
    if (log === undefined) return;
    probeMs[name] = (probeMs[name] ?? 0) + ms;
    measuredMs += ms;
  };
  const probe = <T>(name: string, read: () => T): T => {
    if (log === undefined) return read();
    const started = clock.now();
    const finish = () => {
      const ms = elapsed(started);
      noteProbeMs(name, ms);
    };
    let result: T | undefined;
    try {
      result = read();
      return result;
    } finally {
      // Observe the existing promise so its decision continuation keeps its place in the queue.
      if (result instanceof Promise) void result.then(finish, finish);
      else finish();
    }
  };
  const wrap = <Args extends unknown[], Result>(name: string, read?: (...args: Args) => Result) =>
    log === undefined || read === undefined ? read : function (this: unknown, ...args: Args) {
      return probe(name, () => read.apply(this, args));
    };
  return {
    probe,
    wrap,
    noteProbeMs,
    /** W1-T14644: the refreshMerged probe's phases, written beside its total; undefined adds nothing. */
    noteRefreshMergedPhases(phases: ProjectPlanPhases | undefined) { if (log !== undefined) refreshMergedPhases = phases; },
    noteTickReadStages(stages: Readonly<Record<string, number>> | undefined) { if (log !== undefined) tickReadStages = stages; },
    selectionInputs(plan: Plan, isMerged: MergedSet, limit: number, opts: NextRunnableOpts) {
      if (log === undefined || limit <= 0) return { isMerged, opts, finish: () => {} };
      const started = clock.now();
      const before = measuredMs;
      // W1-T14419: an inline eligibility guard is timed under its own name. A wrapped probe that runs INSIDE it (the
      // dependency walk reads `isMerged`) is already in `measuredMs`, so it is taken out of the guard's own ms and no
      // time is counted twice. Observation only: the guard's value is returned untouched.
      const guard = <T>(name: string, check: () => T): T => {
        const guardStarted = clock.now();
        const nestedBefore = measuredMs;
        try {
          return check();
        } finally {
          const ms = Math.max(0, elapsed(guardStarted) - (measuredMs - nestedBefore));
          probeMs[name] = (probeMs[name] ?? 0) + ms;
          measuredMs += ms;
        }
      };
      return {
        isMerged: (id: string) => probe("isMerged", () => isMerged(id)),
        opts: {
          ...opts,
          beginSelectionPass: wrap("beginSelectionPass", opts.beginSelectionPass),
          timeGuard: guard,
          isCreditIndeterminate: wrap("isCreditIndeterminate", opts.isCreditIndeterminate),
          isIndependentFailureBlocked: wrap("isIndependentFailureBlocked", opts.isIndependentFailureBlocked),
          inputAnswer: wrap("inputAnswer", opts.inputAnswer),
          readPrecondition: wrap("readPrecondition", opts.readPrecondition ?? readTaskPrecondition),
          isTerminalPreDispatchRefusalHeld: wrap("isTerminalPreDispatchRefusalHeld", opts.isTerminalPreDispatchRefusalHeld),
          isIndeterminate: wrap("isIndeterminate", opts.isIndeterminate),
          isCircuitTripped: wrap("isCircuitTripped", opts.isCircuitTripped),
          isLifetimeCapExceeded: wrap("isLifetimeCapExceeded", opts.isLifetimeCapExceeded),
          isOpenPr: wrap("isOpenPr", opts.isOpenPr),
          readLiveState: wrap("readCachedLiveState", opts.readLiveState),
          hasPushedRunBranch: wrap("hasPushedRunBranch", opts.hasPushedRunBranch),
          openSiblingBuildFor: wrap("openSiblingBuildFor", opts.openSiblingBuildFor),
        },
        finish() {
          // A positive-limit walk checks every plan task, including those declined or already merged.
          candidatesExamined = plan.tasks.length;
          // W1-T14419: the named inline guards are in `measuredMs`; packing (packDisjointFirst) has no probe and stays here.
          probeMs.selector_unattributed = Math.max(0, elapsed(started) - (measuredMs - before));
        },
      };
    },
    write() {
      try {
        log?.("dispatch.selection_timing", {
          site, total_ms: elapsed(startedAt), candidates_examined: candidatesExamined, probe_ms: { ...probeMs },
          ...(refreshMergedPhases ? { refresh_merged_phases: refreshMergedPhases } : {}),
          ...(tickReadStages ? { tick_read_stages_ms: tickReadStages } : {}),
        });
      } catch (error) { void error; /* A timing row is best-effort and cannot hold a lane. */ }
    },
  };
}

/** W1-T11600: the only data returned from a second-catalog comparison is aggregate evidence. */
export interface SecondaryCatalogShadowResult {
  outcome: "compared" | "unavailable" | "malformed" | "duplicate_task_id" | "invalid_cross_catalog_dependency"
    | "comparison_deferred" | "comparison_failed";
  basis: "cached_projection";
  primary_candidate_count: number | null;
  combined_candidate_count: number | null;
  secondary_candidate_count: number | null;
  displaced_primary_count: number | null;
}

/**
 * W1-T11600: compose valid snapshots and use the existing selector without its observation callbacks.
 * The caller's `primaryCandidates` remain the dispatch source. A live-PR reread is intentionally omitted:
 * the shadow uses the already-held projection and adds no GitHub read.
 */
export function compareSecondaryCatalogShadow(
  primary: Plan,
  secondary: Plan | null | undefined,
  primaryCandidates: readonly Task[] | undefined,
  isMerged: MergedSet,
  limit: number,
  opts: NextRunnableOpts,
  pushedRunBranchIds?: ReadonlySet<string>,
): SecondaryCatalogShadowResult | undefined {
  if (secondary === undefined) return undefined;
  let baseline = primaryCandidates;
  const result = (outcome: SecondaryCatalogShadowResult["outcome"], combined = baseline?.length ?? null,
    secondaryCount = 0, displaced = 0): SecondaryCatalogShadowResult => ({
    outcome, basis: "cached_projection", primary_candidate_count: baseline?.length ?? null,
    combined_candidate_count: baseline === undefined ? null : combined,
    secondary_candidate_count: baseline === undefined ? null : secondaryCount,
    displaced_primary_count: baseline === undefined ? null : displaced,
  });
  if (secondary === null) return result("unavailable");
  try {
    const composition = composeSecondaryPlan(primary, secondary);
    if (composition.outcome !== "ok") return result(composition.outcome);
    // W1-T13749: dispatch now holds only a bad edge's own tasks; this observation keeps reporting any held edge as
    // the refusal code it had, a duplicate ahead of an edge, so its rows mean what they meant before.
    const heldReasons = new Set([...composition.held.values()].map((hold) => hold.reason));
    if (heldReasons.size > 0) return result(heldReasons.has("duplicate_task_id") ? "duplicate_task_id" : "invalid_cross_catalog_dependency");
    const { plan: composed, secondaryIds } = composition;
    // Precondition evaluation may spawn an rmd reader. Do not repeat or add that read in a shadow pass.
    if ([...primary.tasks, ...secondary.tasks].some((task) => task.precondition !== undefined)) return result("comparison_deferred");
    // Breaker-backed predicates can lazily read every open GitHub head when a catalog-only task is tripped.
    // Without a snapshot-backed breaker answer, defer rather than add a remote read or guess eligibility.
    if (opts.isIndeterminate !== undefined || opts.isCircuitTripped !== undefined) return result("comparison_deferred");
    // The live run-branch predicate lazily reads closed-unmerged PRs and can log an exception. Only
    // compare through the selector when its existing snapshot proves no catalog task has such a ref.
    if (opts.hasPushedRunBranch) {
      if (pushedRunBranchIds === undefined) return result("comparison_deferred");
      const catalogIds = new Set([...primary.tasks, ...secondary.tasks].map((task) => task.id));
      if ([...pushedRunBranchIds].some((id) => catalogIds.has(id))) return result("comparison_deferred");
    }
    // Whitelist only snapshot-backed inputs. Callbacks and live readers are omitted so this observational
    // pass cannot write ledger rows, escalate, or add a remote status read.
    const shadowOpts: NextRunnableOpts = {
      clock: opts.clock,
      dispatchValueContext: opts.dispatchValueContext === undefined ? undefined : {
        ...opts.dispatchValueContext,
        openDependentFanoutByTaskId: openDependentFanout(
          composed.tasks, new Set(composed.tasks.filter((task) => !isMerged(task.id)).map((task) => task.id)),
        ),
      },
      isOpenPr: opts.isOpenPr,
      resumableTaskIds: opts.resumableTaskIds,
      isCreditIndeterminate: opts.isCreditIndeterminate,
      excludeIds: opts.excludeIds,
      isTerminalPreDispatchRefusalHeld: opts.isTerminalPreDispatchRefusalHeld,
      isIndeterminate: opts.isIndeterminate,
      isIndependentFailureBlocked: opts.isIndependentFailureBlocked,
      isCircuitTripped: opts.isCircuitTripped,
      isLifetimeCapExceeded: opts.isLifetimeCapExceeded,
      releasedIds: opts.releasedIds,
      targetRepo: opts.targetRepo,
      isSinglePathCredit: opts.isSinglePathCredit,
      creditFor: opts.creditFor,
      observedByTask: opts.observedByTask,
      inFlight: opts.inFlight,
      priorityBackfill: opts.priorityBackfill,
      isLiveMergeCredited: opts.isLiveMergeCredited,
      // hasPushedRunBranch is intentionally omitted: it can perform a lazy GitHub read and ledger log.
    };
    // Live dispatch has a composed frontier. Derive its public-only counterfactual only after
    // the same no-effect guards above; an unmeasurable baseline remains null, never zero.
    baseline ??= runnableCandidates(primary, isMerged, limit, {
      ...shadowOpts,
      dispatchValueContext: opts.dispatchValueContext === undefined ? undefined : {
        ...opts.dispatchValueContext,
        openDependentFanoutByTaskId: openDependentFanout(primary.tasks,
          new Set(primary.tasks.filter(task => !isMerged(task.id)).map(task => task.id))),
      },
    });
    const selected = runnableCandidates(composed, isMerged, limit, shadowOpts);
    const primarySelected = new Set(baseline.map((task) => task.id));
    return result("compared", selected.length, selected.filter((task) => secondaryIds.has(task.id)).length,
      [...primarySelected].filter((id) => !selected.some((task) => task.id === id)).length);
  } catch (error: unknown) {
    // Keep comparison failures distinct and aggregate-only; thrown values may contain private task data.
    void error;
    return {
      outcome: "comparison_failed", basis: "cached_projection", primary_candidate_count: baseline?.length ?? null,
      combined_candidate_count: null, secondary_candidate_count: null, displaced_primary_count: null,
    };
  }
}

/** W1-T11769: the shadow row of a per-tick source. It holds counts, one outcome code and the key's sha256 or null. */
export interface OpsCatalogShadowRow extends Omit<SecondaryCatalogShadowResult, "outcome"> {
  outcome: SecondaryCatalogShadowResult["outcome"] | Exclude<OpsCatalogOutcome, "ok"> | "primary_revision_unknown";
  revision_key_digest: string | null;
}

const CATALOG_COMMIT = /^[0-9a-f]{40,64}$/;

/** W1-T11769: one shadow comparison is keyed by the primary plan's commit plus the secondary catalog's commit.
 *  The key holds the private commit, so the daemon never logs it. A row carries only the key's sha256 digest. */
export function compositeCatalogRevisionKey(publicCommit: string, opsCommit: string): string {
  return `remudero@${publicCommit}+ops@${opsCommit}`;
}

/** W1-T11769: build one shadow row from one read of the per-tick source. The row and its dedupe signature use
 *  the key of the two commits read here, so a comparison is never reported under another key. A source with
 *  no state yet gives no row. Every failure becomes a stable outcome code with null counts. */
function opsCatalogShadowRow(
  readSource: () => OpsCatalogShadowInput | undefined,
  readPrimaryCommit: (() => string | undefined) | undefined,
  primaryCandidateCount: number | null,
  compare: (secondary: Plan) => SecondaryCatalogShadowResult | undefined,
): { row: OpsCatalogShadowRow; signature: string } | undefined {
  const keyed = (row: OpsCatalogShadowRow, key: string | null): { row: OpsCatalogShadowRow; signature: string } => ({
    row,
    // The signature names the key, so an equal count under a new commit pair is a new row.
    signature: JSON.stringify([key, row.outcome, row.primary_candidate_count, row.combined_candidate_count,
      row.secondary_candidate_count, row.displaced_primary_count]),
  });
  const refused = (outcome: OpsCatalogShadowRow["outcome"]): { row: OpsCatalogShadowRow; signature: string } => keyed({
    outcome, basis: "cached_projection", primary_candidate_count: primaryCandidateCount,
    combined_candidate_count: null, secondary_candidate_count: null, displaced_primary_count: null,
    revision_key_digest: null,
  }, null);
  try {
    const input = readSource();
    if (input === undefined) return undefined;
    const outcome = input.outcome;
    // Only a code from the closed set passes through. Any other value could be private text.
    if (!OPS_CATALOG_OUTCOMES.includes(outcome)) return refused("malformed");
    if (outcome !== "ok") return refused(outcome);
    const { plan, opsCommit } = input;
    if (plan === undefined || typeof opsCommit !== "string" || !CATALOG_COMMIT.test(opsCommit)) return refused("malformed");
    const publicCommit = readPrimaryCommit?.();
    if (typeof publicCommit !== "string" || !CATALOG_COMMIT.test(publicCommit)) return refused("primary_revision_unknown");
    const key = compositeCatalogRevisionKey(publicCommit, opsCommit);
    const compared = compare(plan);
    if (compared === undefined) return refused("comparison_failed");
    return keyed({ ...compared, revision_key_digest: createHash("sha256").update(key).digest("hex") }, key);
  } catch (error: unknown) {
    // A thrown value may hold private task data, so the row keeps the code only.
    void error;
    return refused("comparison_failed");
  }
}

export function dispatchPickPayload(
  task: Task, site: "tick" | "lane-refill", eligible: readonly Task[], context: DispatchValueContext | undefined,
  started: readonly Task[], occupied: readonly Task[], observed: ObservedScopeByTask, readyWaitMs?: number,
): Record<string, unknown> {
  const startedIds = new Set(started.map(t => t.id));
  const runner = eligible.find(t => !startedIds.has(t.id));
  const serialized = runner && !partitionByFileOverlap([...occupied, ...started, runner], observed).dispatch.includes(runner);
  return {
    task: task.id, site, rank: Math.max(1, eligible.findIndex(t => t.id === task.id) + 1),
    ...explainDispatchScore(task, context),
    ...(readyWaitMs === undefined ? {} : { ready_wait_ms: readyWaitMs }),
    runner_up: runner ? { task: runner.id, ...explainDispatchScore(runner, context), reason: serialized ? "serialized" : "order" } : null,
  };
}

/** W1-T9680: the fleet credential probe's answer. Only `alive` makes a lane's credential refusal lane-local. */
export type FleetCredentialProbe = { state: "alive" } | { state: "refused" | "unreadable"; detail: string };

/** W1-T9680: where the probe's push token comes from — a mint like the credential socket's, or a fixed token. */
export type PushTokenSource = () => Promise<{ ok: true; token: string } | { ok: false; reason: string }>;

/** W1-T9680: the token a worker push sends — the credential socket's scoped mint while it listens, else GH_TOKEN. */
export function daemonPushTokenSource(
  repo: string,
  mint: ((repo: string) => ReturnType<PushTokenSource>) | undefined,
  env: NodeJS.ProcessEnv = process.env,
): PushTokenSource {
  return async () => {
    if (mint) return mint(repo);
    const token = env.GH_TOKEN;
    return token ? { ok: true, token } : { ok: false, reason: "GH_TOKEN is not set" };
  };
}

/**
 * W1-T9680 — the fleet push credential probe: receive-pack discovery at `originUrl` with the token a worker push
 * sends. The repo is public, so an upload-pack read (`git ls-remote`) answers 200 with no credential at all;
 * receive-pack answers 401 to a missing or wrong token and pushes nothing. Bounded by loop-available time.
 */
export function receivePackCredentialProbe(opts: {
  originUrl: string;
  token: PushTokenSource;
  timeoutMs?: number;
  clock?: Clock;
}): () => Promise<FleetCredentialProbe> {
  return async () => {
    const minted = await opts.token().catch((error: unknown) => ({ ok: false as const, reason: String((error as Error)?.message ?? error) }));
    if (!minted.ok) return { state: "refused", detail: `no push token: ${minted.reason}` };
    const controller = new AbortController();
    const cancel = loopAvailableDeadline(opts.clock ?? systemClock, opts.timeoutMs ?? 15_000, () => controller.abort());
    try {
      const auth = Buffer.from(`x-access-token:${minted.token}`).toString("base64");
      const url = `${opts.originUrl.replace(/\/+$/, "")}/info/refs?service=git-receive-pack`;
      const response = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, signal: controller.signal });
      await response.body?.cancel();
      if (response.status === 200) return { state: "alive" };
      const state = response.status === 401 || response.status === 403 ? "refused" : "unreadable";
      return { state, detail: `receive-pack discovery answered HTTP ${response.status}` };
    } catch (error) {
      return { state: "unreadable", detail: `receive-pack discovery failed: ${String((error as Error)?.message ?? error)}` };
    } finally {
      cancel();
    }
  };
}

/** Why a freed lane waits after {@link startRefusedForNow}. */
const START_REFUSED_HOLD = "a start was refused for now";

/** W1-T18571: a rejection the settle loop backs off from and never ends the daemon for: the toolchain refused the start,
 *  or GitHub failed in passing. Every other unknown rejection still closes refill. */
function startRefusedForNow(err: unknown): boolean {
  return transientGhDispatchFailure(err) !== undefined || isSpawnInfraBlocked(err);
}

/** W1-T5083: a rejection the settle loop treats as lane-local (it logs and the pass continues). */
function refillLaneLocalRejection(err: unknown): boolean {
  // W1-T5344: one task's delivery failure is lane-local too — it parks that task, never its siblings.
  return ghLaneReadFailure(err) !== undefined || laneDeliveryFailure(err) !== undefined;
}

// A run's unreadable check-run producer identity ends that run's lane and never the daemon (W1-T14710).
export { GH_CHECK_IDENTITY_UNREADABLE };

function ghLaneReadFailure(err: unknown): { detail: string } | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const failure = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
  const message = String(failure.message ?? "");
  if (failure.code === GH_CHECK_IDENTITY_UNREADABLE) return { detail: message };
  if (!/(?:^|\s)gh(?:\s|$)/i.test(message)) return undefined;
  if (!/commits\/[^/\s]+\/(?:check-runs|status)\b/i.test(message)) return undefined;
  const detail = [message, failure.stderr == null ? "" : String(failure.stderr), failure.code ?? ""]
    .filter((part) => part.length > 0)
    .join("\n");
  return { detail };
}

/** BACKSTOP — the maximum time the inter-phase review clock's stop may wait for its runner and active passes.
 * The wait seam is deliberately promise-only with no cancellation handle, so waiting out the whole poll
 * interval would add up to 60 seconds to every phase transition. The clock therefore subdivides only its in-process
 * wait into one-second quanta, while the poll interval stays the cadence that may start a light pass. No read or
 * reconciliation runs on the quantum itself (W1-T2852). */
export const INTERPHASE_REVIEW_CLOCK_STOP_BOUND_MS = 1_000;

/** W1-T4053 — what one light pass may act on. The ordinary pass opens its fix rung whenever nothing is in
 * flight (W1-T1211), and a freshness drain has nothing in flight by construction, so a fix admitted there
 * would detach one more action into the very drain it runs beside. `reviewOnly` closes every lane but review, and
 * a boot pass keeps its fix lanes (W1-T12703); an interphase-review pass may also arm ({@link lightPassArmAdmitted}). */
export interface LightPassScope {
  readonly reviewOnly: boolean;
  /** W1-T9569: WHY the pass is review-only, so its stand-downs name it; an ordinary pass passes none. */
  readonly scope?: LightPassScopeName;
  /** W1-T18328: with scope `posted-pass`, the one head this pass may merge. It reviews, repairs and refreshes nothing. */
  readonly postedHead?: string;
  /** W1-T9808: present only while a restart is latched; the pass asks it before each review or fix it admits. */
  readonly admit?: RestartAdmission;
  readonly claimSweepPending?: () => boolean;
  readonly waitForClaimSweep?: () => Promise<void>;
  readonly observeRepairTurn?: (observation: RepairTurnObservation) => void;
}

export interface RepairTurnObservation {
  readonly prNumber: number;
  readonly headSha: string;
  readonly disposition: string;
  readonly due: boolean;
}

export function isRepairTurnDisposition(disposition: string): boolean {
  return disposition === "blocked-fixable" || disposition === "conflicted";
}

/** W1-T9808: a latched restart's admission predicate. A call without `surface` is a probe: no hold row, no count. */
export type RestartAdmission = ((
  kind: "review" | "plan-review" | "fix-dispatch" | "dispatch-refill", surface?: "light" | "light-refill" | "full-sweep", lengthMs?: number,
) => boolean) & { readonly heldBy?: string; readonly recycleWait?: true };

/** W1-T9808: may this light pass open its fix lanes? Not on a review-only pass but boot after the claim sweep, nor when the latch refuses. */
export function lightPassFixAdmitted(scope?: LightPassScope): boolean {
  return (scope?.reviewOnly !== true || (scope.scope === "boot" && scope.claimSweepPending?.() !== true)) &&
    scope?.admit?.("fix-dispatch", "light") !== false;
}

/** W1-T11510: may this light pass arm a ready PR? The ordinary pass, and of the review-only scopes an interphase-review
 * pass (operator ruling 2026-11-06), the merge of one posted pass (W1-T18328), and since the operator ruling of 2026-12-24
 * (W1-T18718) the boot pass and a pass inside a container recycle's own pause. An allowlist: an operator's pause, drain,
 * idle and any later scope stay held. Arming only — its repair lanes stay closed ({@link lightPassFixAdmitted}). */
export function lightPassArmAdmitted(scope?: LightPassScope): boolean {
  return scope?.reviewOnly !== true || scope.scope === "interphase-review" || scope.scope === "posted-pass" ||
    scope.scope === "boot" || (scope.scope === "pause" && scope.admit?.recycleWait === true);
}

interface InterphaseReviewClock {
  /** Stops new admission, waits up to the stop bound for started passes, and reports whether this clock
   * consumed an event edge that the ordinary full-sweep gate still needs to reconcile, and how
   * many passes it admitted. */
  stop(): Promise<{ eventWakeSeen: boolean; passes: number; held: number }>;
  /** W1-T5803: an event wake the caller's own sleep consumed, handed on so this clock passes for it. */
  handWake(): void;
  /** Passes admitted so far, read without stopping the clock. */
  passCount(): number;
}

/** The memory half of `daemon.alive` (W1-T6782). A throwing sampler must never cost the heartbeat
 *  the watchdog and doctor read, so its error rides the row instead of escaping the tick. */
function readMemoryTelemetrySafely(deps: Pick<DaemonDeps, "readMemoryTelemetry">): Record<string, unknown> {
  if (!deps.readMemoryTelemetry) return {};
  // W1-T8883: the same heartbeat feeds the heap-ceiling shadow (rate-limited there); it never costs the heartbeat.
  try { installedHeapShadow()?.sampleNow(); } catch { /* Reason: observability only; the shadow is report-only. */ }
  try {
    return deps.readMemoryTelemetry();
  } catch (e) {
    return { mem_telemetry: `error:${String((e as Error)?.message ?? e).slice(0, 160)}` };
  }
}

/** W1-T7126: when each sampler last rode a row, keyed by the sampler itself, so the main loop's
 *  `daemon.tick` and every in-flight ticker's `daemon.alive` share one reading with no new parameter. */
const memorySampledAtMs = new WeakMap<object, number>();

/** W1-T7126: the `daemon.alive` memory sample, stamped so a tick within one poll interval defers to it. */
function aliveMemorySample(deps: Pick<DaemonDeps, "readMemoryTelemetry">, nowMs: number): Record<string, unknown> {
  if (!deps.readMemoryTelemetry) return {};
  memorySampledAtMs.set(deps.readMemoryTelemetry, nowMs);
  return { ...readMemoryTelemetrySafely(deps), mem_sample_via: "alive" };
}

/** W1-T7126: an idle daemon writes `daemon.tick` and never `daemon.alive`, so the tick carries the same
 *  sample, but only when no row has carried one within `pollIntervalMs`. The reference starts at boot, so
 *  a dispatch's first heartbeat stays the first row to start the thread heap read (W1-T7092). Nothing
 *  here sleeps, schedules or wakes: a loop that does not iterate leaves a visible gap. */
function tickMemorySample(
  deps: Pick<DaemonDeps, "readMemoryTelemetry">, nowMs: number, pollIntervalMs: number, taken: { sampled: boolean },
): Record<string, unknown> {
  taken.sampled = false;
  if (!deps.readMemoryTelemetry) return {};
  const lastMs = memorySampledAtMs.get(deps.readMemoryTelemetry);
  if (lastMs === undefined) {
    memorySampledAtMs.set(deps.readMemoryTelemetry, nowMs);
    return {};
  }
  if (nowMs - lastMs < pollIntervalMs) return {};
  memorySampledAtMs.set(deps.readMemoryTelemetry, nowMs);
  taken.sampled = true;
  return { ...readMemoryTelemetrySafely(deps), mem_sample_via: "tick" };
}

/** W1-T7092: start the thread heap read only AFTER `daemon.alive` is written, never awaited. */
function startMemoryReadAfterRow(deps: Pick<DaemonDeps, "readMemoryTelemetry">, log: (step: string, extra?: Record<string, unknown>) => void): void {
  try {
    deps.readMemoryTelemetry?.afterRow?.();
  } catch (e) {
    log("daemon.memory_read_failed", { error: String((e as Error)?.message ?? e).slice(0, 160) });
  }
}

/** W1-T7745: what the spawns of THIS consumer's own interval were, read and closed so the next row starts clean.
 *  Spread into a `reportLoopLag` sample; a daemon without the sampler contributes neither field. */
export function takeSyncSpawn(deps: Pick<DaemonDeps, "readLoopTelemetry">, consumer: string):
  { syncSpawnTop?: unknown; syncSpawnMs?: number; syncSpawnByCaller?: unknown[]; syncSpawnUnnamedMs?: number;
    asyncSpawnSyncMs?: number; asyncSpawnByCaller?: unknown[] } {
  try {
    const taken = deps.readLoopTelemetry?.takeLagInterval?.(consumer);
    return taken === undefined ? {} : { syncSpawnTop: taken.top, syncSpawnMs: taken.sync_spawn_ms,
      syncSpawnByCaller: taken.by_caller, syncSpawnUnnamedMs: taken.unnamed_ms,
      asyncSpawnSyncMs: taken.async_spawn_sync_ms, asyncSpawnByCaller: taken.async_by_caller };
  } catch { return {}; /* Reason: observability only. */ }
}

/** W1-T15181 — the container-shed rung: the history and the episode for this boot, around the pure decision. */
export interface ContainerShedRung {
  tick(atMs: number, missedTicks: number | undefined): ContainerShedDecision;
}

export interface ContainerShedPorts {
  read: (atMs: number, missedTicks: number | undefined) => ContainerShedReading;
  inventory: () => readonly ContainerShedEntry[];
  clock: Pick<Clock, "now">;
  log: (step: string, extra?: Record<string, unknown>) => void;
}

function shedOutcome(outcome: ContainerShedEndOutcome): "terminal" | "lost" | "unsignalled" {
  return outcome.signalled ? outcome.ended : "unsignalled";
}

/**
 * W1-T15181: each tick reads, asks {@link decideContainerShed}, and keeps the history (fully read readings, this boot,
 * W1-T10085's history span) and the episode. A shed ends its child without blocking the tick and writes its one
 * memory.shed row once the end resolves; the episode waits on the child's settlement. A partly met hold writes its
 * episode's one memory.shed_held row.
 */
export function createContainerShedRung(ports: ContainerShedPorts): ContainerShedRung {
  const readings: ContainerShedReading[] = [];
  let episode: ContainerShedEpisode = {};
  return {
    tick(atMs, missedTicks) {
      const reading = ports.read(atMs, missedTicks);
      let inventory: readonly ContainerShedEntry[] | { unread: string };
      try {
        inventory = ports.inventory();
      } catch (error) {
        // Reason: an unread inventory is carried as `unread` into the decision, which then holds and names it.
        inventory = { unread: String((error as Error)?.message ?? error).slice(0, 160) };
      }
      const decision = decideContainerShed(reading, { readings, episode }, inventory);
      episode = decision.episode;
      if ((reading.unread ?? []).length === 0) readings.push(reading);
      while (readings.length > 0 && readings[0]!.at_ms < atMs - SWAP_STALL_HISTORY_MS) readings.shift();
      const fields = {
        memory_current_mib: reading.memory_current_mib, memory_high_mib: reading.memory_high_mib,
        psi_full_avg60: reading.psi_full_avg60, calm_band: decision.band.band, band_source: decision.band.source,
        missed_ticks: reading.missed_ticks,
      };
      if (decision.write_held) ports.log(MEMORY_SHED_HELD_STEP, { missing: decision.missing, reason: decision.reason, ...fields });
      const entry = decision.entry;
      if (decision.action === "shed" && entry?.end !== undefined) {
        const shed = episode.shed!;
        void entry.settled.then(() => {
          if (episode.shed === shed) episode = { ...episode, shed: { ...shed, settled_at_ms: ports.clock.now() } };
        });
        const row = { run_id: entry.run_id, kind: entry.kind, task_id: entry.task_id, pr: entry.pr,
          age_ms: Math.max(0, reading.at_ms - entry.admitted_at_ms), ...fields };
        void Promise.resolve().then(() => entry.end!()).then(shedOutcome, () => "unsignalled" as const)
          .then((outcome) => ports.log(MEMORY_SHED_STEP, { ...row, outcome }));
      }
      return decision;
    },
  };
}

/** The seams of a shed's abort a test injects; production signals the real process group. */
export type ContainerShedAbortPorts = Pick<AbortRunChildPorts, "kill" | "knownPid" | "wait" | "clock">;

/** W1-T15181: end a run child the rung shed through abortRunChild on its run directory. `teardownBudgetMs` is the learned
 *  teardown before SIGKILL, computed before the shed (unknown: SIGTERM only, never a kill). Once signalled, the sweep's
 *  registration is marked, so the child's settlement is not read as a failed dispatch. */
export function endRunChildForShed(
  stateDir: string, runId: string, log: (step: string, extra?: Record<string, unknown>) => void,
  teardownBudgetMs?: number, ports: ContainerShedAbortPorts = {},
): Promise<ContainerShedEndOutcome> {
  return abortRunChild(join(stateDir, "runs", runId), { ...ports, teardownMs: () => teardownBudgetMs, log: (step, extra) => {
    const signalled = step === RUN_CHILD_ABORT_STEP;
    if (signalled) markChildWorkShed(runId);
    log(step, signalled ? { ...extra, memory_shed: true } : extra);
  } });
}

/** W1-T15181: the sweep's inventory with its run children, each given an end under `stateDir`; with no state directory
 *  no entry can be ended, so none is a candidate. */
export function containerShedInventory(
  stateDir: string | undefined, log: (step: string, extra?: Record<string, unknown>) => void, teardownBudgetMs?: number,
  ports?: ContainerShedAbortPorts,
): () => ContainerShedEntry[] {
  return () => restartDrainInventory({ children: true }).map((entry) => {
    const runId = entry.run_id;
    if (runId === undefined || stateDir === undefined) return entry;
    return { ...entry, end: () => endRunChildForShed(stateDir, runId, log, teardownBudgetMs, ports) };
  });
}

/** One boot's container-shed state: the teardown learned from the history that boot read, and its one rung. */
interface ContainerShedBoot { teardownMs?: number; rung?: ContainerShedRung }
const containerShedBoots = new WeakMap<object, ContainerShedBoot>();

/** The boot's one rung: the injected one, else a default created on the first in-flight tick. */
function containerShedRungFor(deps: DaemonDeps, log: (step: string, extra?: Record<string, unknown>) => void): ContainerShedRung {
  if (deps.containerShed) return deps.containerShed;
  const boot: ContainerShedBoot = containerShedBoots.get(deps) ?? {};
  containerShedBoots.set(deps, boot);
  const seams = deps.containerShedSeams;
  return boot.rung ??= createContainerShedRung({
    read: seams?.read ?? ((atMs, missed) => readContainerShedReading(atMs, missed)),
    inventory: containerShedInventory(seams?.stateDir ?? deps.fleetLane?.stateDir, log, boot.teardownMs, seams?.abort),
    clock: clockFromDateFn(deps.now), log,
  });
}

/** W1-T7746: report a tick's lag, and first hand it to the loop-stall profiler, which sets its bound from
 *  this interval and these lags. A daemon without the sampler reports exactly as before. */
export function reportTickLag(deps: Pick<DaemonDeps, "readLoopTelemetry">, sample: Parameters<typeof reportLoopLag>[0],
  log: StallLog): void {
  try {
    deps.readLoopTelemetry?.observeLoopLag?.({ lagMs: sample.observedAtMs - sample.dueAtMs, intervalMs: sample.intervalMs }, log);
  } catch (error) {
    log("daemon.loop_stall_profile_failed", { reason: `observe: ${String((error as Error)?.message ?? error).slice(0, 160)}` });
  }
  reportLoopLag(sample, log);
}

/** W1-T4041: report a late tick and the phase in force after a shared event-loop stall.
 * Three timer-driven lanes froze together for 34 minutes on 2026-09-22; silence misled diagnosis.
 * Report only when at least one whole interval was missed beyond the due time; no tuned threshold.
 * Swallow all errors so observability cannot take down the observed loop. */
export function reportLoopLag(
  sample: { phase: string; dueAtMs: number; observedAtMs: number; intervalMs: number; lastStepBeforeBlock?: string;
    /** W1-T5718: the longest synchronous spawn of the interval this lag closes (W1-T7745: its own interval's). */
    syncSpawnTop?: unknown;
    /** W1-T7745: the synchronous spawn time of that same interval, so a row says how much of its lag was spawn. */
    syncSpawnMs?: number; syncSpawnByCaller?: unknown[]; syncSpawnUnnamedMs?: number; // W1-T9577
    /** W1-T9754: the same interval's async spawns: the time each held the loop inside its own spawn call. */
    asyncSpawnSyncMs?: number; asyncSpawnByCaller?: unknown[] },
  log: (step: string, extra?: Record<string, unknown>) => void,
): void {
  try {
    const lagMs = sample.observedAtMs - sample.dueAtMs;
    if (!(lagMs > sample.intervalMs)) return;
    log("daemon.loop_lag", {
      phase: sample.phase,
      lag_ms: Math.round(lagMs),
      interval_ms: sample.intervalMs,
      missed_ticks: Math.floor(lagMs / sample.intervalMs),
      last_step_before_block: sample.lastStepBeforeBlock,
      ...(sample.syncSpawnTop === undefined ? {} : { sync_spawn_top: sample.syncSpawnTop }),
      ...(sample.syncSpawnMs === undefined ? {} : { sync_spawn_ms: sample.syncSpawnMs }),
      ...(sample.syncSpawnByCaller === undefined ? {} : { sync_spawn_by_caller: sample.syncSpawnByCaller }),
      ...(sample.syncSpawnUnnamedMs === undefined ? {} : { sync_spawn_unnamed_ms: sample.syncSpawnUnnamedMs }),
      ...(sample.asyncSpawnSyncMs === undefined ? {} : { async_spawn_sync_ms: sample.asyncSpawnSyncMs }),
      ...(sample.asyncSpawnByCaller === undefined ? {} : { async_spawn_sync_by_caller: sample.asyncSpawnByCaller }),
    });
  } catch {
    // Reason: a throwing logger must cost the reading, never the tick.
  }
}

/** A `"pause"` clock runs through operator holds; under a recycle PAUSE it admits only a review that ends before the wait. */
export type InterphaseReviewClockScope = "drain" | "pause";

/** The review-only clock for the part of an iteration that previously had none: after the full
 *  reconciliation await returns and before a phase ticker or an idle wait takes over. It owns only
 *  the light pass, so it adds no action that pass does not already take — which, with nothing in
 *  flight, includes a fix (W1-T1211); a `scope` closes that lane. A wake
 *  observed during an active pass stays pending. W1-T4732 permits one review-only follow-up
 *  beside a slow pass, while further wakes coalesce until a slot opens. Forensics: docs/forensics/daemon.md.
 *  W1-T4053: `scope: "drain"` runs it beside a freshness drain, ledgering `during_drain: true`; W1-T4429:
 *  `"pause"` beside a PAUSE's sleep (`during_pause: true`) — a pause stops NEW work, never verdicts.
 *  W1-T8172: `admit`, when given, is probed before each due pass; a refusal spends the slot and counts as `held`.
 *  W1-T9808: an admitted pass carries it, so the pass asks it again for each review. */
export function startInterphaseReviewClock(
  deps: DaemonDeps,
  pollIntervalMs: number,
  log: (step: string, extra?: Record<string, unknown>) => void,
  scope?: InterphaseReviewClockScope,
  admit?: RestartAdmission,
  recycleWait?: () => RestartAdmission,
): InterphaseReviewClock {
  let active = true;
  let eventWakeSeen = false;
  let eventWakePending = false;
  let elapsedMs = 0;
  let passes = 0;
  let held = 0;
  const activePasses = new Map<Promise<void>, {
    pass: number; trigger: string; review_only: boolean; started_at_ms: number;
  }>();
  interface RepairDebt { prNumber: number; headSha: string; disposition: string; seenDue: boolean; heldReason?: string }
  const repairDebt = new Map<number, RepairDebt>();
  let repairHandoff = new Map<number, RepairDebt>();
  const repairFields = (d: RepairDebt) => ({ pr_number: d.prNumber, head_sha: d.headSha, disposition: d.disposition });
  const discardReason = (o: RepairTurnObservation) => isRepairTurnDisposition(o.disposition) ? "already_handled" : "settled";
  const requestRepairTurn = (o: RepairTurnObservation) => {
    const held = repairDebt.get(o.prNumber);
    if (!isRepairTurnDisposition(o.disposition) || !o.due) {
      if (held) {
        repairDebt.delete(o.prNumber);
        log("daemon.review_clock.repair_discarded", { ...repairFields(held), reason: discardReason(o), observed_disposition: o.disposition });
      }
      return;
    }
    const handedOff = repairHandoff.get(o.prNumber);
    if (handedOff?.headSha === o.headSha) return;
    if (held?.headSha === o.headSha) return;
    if (held) log("daemon.review_clock.repair_discarded", { ...repairFields(held), reason: "head_changed", live_head_sha: o.headSha });
    const debt = { prNumber: o.prNumber, headSha: o.headSha, disposition: o.disposition, seenDue: false };
    repairDebt.set(o.prNumber, debt);
    log("daemon.review_clock.repair_requested", { ...repairFields(debt), reason: "review-only pass stood the repair down" });
  };
  const observeHandoff = (o: RepairTurnObservation) => {
    const debt = repairHandoff.get(o.prNumber);
    if (!debt) return;
    if (debt.headSha !== o.headSha) {
      repairHandoff.delete(o.prNumber);
      log("daemon.review_clock.repair_discarded", { ...repairFields(debt), reason: "head_changed", live_head_sha: o.headSha });
    } else if (!isRepairTurnDisposition(o.disposition) || !o.due) {
      repairHandoff.delete(o.prNumber);
      log("daemon.review_clock.repair_discarded", { ...repairFields(debt), reason: discardReason(o), observed_disposition: o.disposition });
    } else debt.seenDue = true;
  };
  const holdRepairTurn = (reason: string, detail?: unknown) => {
    for (const debt of repairDebt.values()) {
      if (debt.heldReason === reason) continue;
      debt.heldReason = reason;
      log("daemon.review_clock.repair_held", { ...repairFields(debt), reason, ...(detail === undefined ? {} : { detail }) });
    }
  };
  const phase = scope === "drain" ? "freshness_drain" : scope === "pause" ? "pause" : "interphase";
  const scopeTag: Record<string, boolean> =
    scope === "drain" ? { during_drain: true } : scope === "pause" ? { during_pause: true } : {};
  const wait = deps.sleepUntilSweepWake;
  const quantumMs = Math.max(1, Math.min(pollIntervalMs, INTERPHASE_REVIEW_CLOCK_STOP_BOUND_MS));
  // W1-T2897 Clock port: the same instant source as `deps.now`, never a second bare `new Date()`
  // in this file (the clock-signature census holds src/lib/daemon.ts at its recorded row).
  const interphaseClock = clockFromDateFn(deps.now);
  // W1-T4045: when the last pass ran, so the interval can be measured in TIME as well as in ticks.
  let lastPassAtMs = interphaseClock.now();
  // This clock exists to consume the durable event signal, and must not synthesize it over the
  // legacy plain wait seam, which cannot be interrupted at a phase boundary. Production always wires
  // the interruptible form; omission retains the exact earlier call cadence.
  const runner = deps.sweepLight && wait
    ? (async () => {
        while (active) {
          const clockDueAtMs = interphaseClock.now() + quantumMs;
          const result = await wait(quantumMs);
          reportTickLag(deps,
            { phase, dueAtMs: clockDueAtMs, observedAtMs: interphaseClock.now(), intervalMs: quantumMs,
              lastStepBeforeBlock: deps.lastStepBeforeBlock?.(), ...takeSyncSpawn(deps, "review_clock") },
            log,
          );
          if (result === "wake") {
            eventWakeSeen = true;
            eventWakePending = true;
          } else {
            // W1-T4045 — COUNT TIME, NOT ONLY TICKS. A late wake used to add the NOMINAL quantum, so when
            // the event loop was blocked between waits (one synchronous ledger-union read measured 9.22 s,
            // W1-T4046) a 60 s interval needed sixty resolved waits — roughly nine minutes of ~9 s blocks.
            elapsedMs = Math.max(elapsedMs + quantumMs, interphaseClock.now() - lastPassAtMs);
          }
          if (!active) break;
          const repairTurnDue = scope === undefined && repairDebt.size > 0;
          if (!eventWakePending && elapsedMs < pollIntervalMs && !repairTurnDue) continue;
          // W1-T4732: a long reviewer must not hold a newly green head out of the next
          // pass. Keep at most two passes alive; only the first may take the ordinary light
          // actions, and a follow-up may only review and arm (W1-T11510). When both slots are
          // occupied, retain the wake/time debt for a later tick.
          // W1-T17016: the count is the daemon's, so a stopped clock's passes and every other launcher's count too.
          const alive = daemonLightPasses(deps).size;
          if (alive >= LIGHT_PASSES_ALIVE) continue;
          if (repairTurnDue && alive > 0) continue;

          const halt = deps.checkStop?.() ?? (scope === "pause" ? undefined : deps.checkPause?.());
          if (halt) {
            if (repairTurnDue) holdRepairTurn("stop_or_pause", halt);
            continue;
          }
          const paused = scope === "pause" ? deps.checkPause?.() : undefined;

          const reviewOnly = scope !== undefined || (!repairTurnDue && (alive > 0 || inFlightPassReviewCount() > 0));
          const trigger = eventWakePending ? "github-event" : repairTurnDue && elapsedMs < pollIntervalMs ? "repair-turn" : "interval";
          eventWakePending = false;
          elapsedMs = 0;
          lastPassAtMs = interphaseClock.now();
          const passAdmit = isRecyclePauseDetail(paused) ? recycleWaitPassAdmission(recycleWait, admit, log) : admit;
          if (isRecyclePauseDetail(paused) && passAdmit === undefined) {
            held += 1;
            log("daemon.review_clock.held", { trigger, ...scopeTag, detail: paused, reason: "recycle_pause" });
            continue;
          }
          if (passAdmit && !passAdmit("review") && !passAdmit("plan-review")) {
            held += 1;
            if (repairTurnDue) holdRepairTurn("restart_latch", passAdmit.heldBy);
            continue;
          }
          const handoff = repairTurnDue ? new Map(repairDebt) : undefined;
          if (handoff) {
            repairDebt.clear();
            repairHandoff = handoff;
            for (const debt of handoff.values()) {
              log("daemon.review_clock.repair_handoff", { ...repairFields(debt), trigger, review_only: false });
            }
          }
          passes += 1;
          const startedAtMs = interphaseClock.now();
          const waits = new LightPassWaits();
          const pass = (async () => {
            try {
              const observe = scope !== undefined ? undefined : handoff ? observeHandoff : requestRepairTurn;
              const named = { reviewOnly: true, scope: scope ?? "interphase-review",
                ...(observe ? { observeRepairTurn: observe } : {}) } as const;
              const ordinary: LightPassScope | undefined = handoff
                ? { reviewOnly: false, ...(passAdmit ? { admit: passAdmit } : {}), observeRepairTurn: observeHandoff } : undefined;
              await withLightPassProgress(waits.report, () => (reviewOnly
                ? deps.sweepLight!(heapHeldLightPass(deps, log, passAdmit ? { ...named, admit: passAdmit } : named))
                : deps.sweepLight!(heapHeldLightPass(deps, log, ordinary))));
              if (reviewOnly) log("daemon.review_clock.pass", { trigger, ...scopeTag, review_only: true });
              if (trigger === "github-event") log("daemon.review_clock.wake_consumed", { trigger, ...scopeTag });
            } catch (e) {
              log("daemon.sweep_light.failed", { phase, ...scopeTag, error: String((e as Error)?.message ?? e) });
            } finally {
              if (handoff) for (const debt of handoff.values()) {
                if (repairHandoff.get(debt.prNumber) !== debt) continue;
                repairHandoff.delete(debt.prNumber);
                if (!debt.seenDue) log("daemon.review_clock.repair_discarded", { ...repairFields(debt), reason: "not_observed_due" });
              }
            }
          })();
          activePasses.set(pass, { pass: passes, trigger, review_only: reviewOnly, started_at_ms: startedAtMs });
          void pass.finally(() => activePasses.delete(pass));
          trackLightPass(deps, `review_clock:${phase}`, pass, startedAtMs, waits);
        }
      })()
    : undefined;

  return {
    stop: async () => {
      active = false;
      // Preserve the old zero-work fast path: Promise.race adds an event-loop turn even when
      // there is no runner or admitted pass to wait for, which can release unrelated work.
      if (!runner && activePasses.size === 0) return { eventWakeSeen, passes, held };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            if (runner) await runner;
            if (activePasses.size > 0) await Promise.all(activePasses.keys());
          })(),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, INTERPHASE_REVIEW_CLOCK_STOP_BOUND_MS); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (activePasses.size > 0) {
        const stoppedAtMs = interphaseClock.now();
        log("daemon.review_clock.stop_bound_exceeded", {
          phase, ...scopeTag, bound_ms: INTERPHASE_REVIEW_CLOCK_STOP_BOUND_MS,
          active_passes: [...activePasses.values()].map((pass) => ({
            ...pass, elapsed_ms: Math.max(0, stoppedAtMs - pass.started_at_ms),
          })),
        });
      }
      return { eventWakeSeen, passes, held };
    },
    handWake: () => {
      eventWakeSeen = true;
      eventWakePending = true;
    },
    passCount: () => passes,
  };
}

export interface PauseHoldOwner {
  pid: string;
  host: string;
  sessionId?: string;
  reason?: string;
}

export interface PauseInFlightUnit { kind: string; name: string; age_ms?: number; count?: number }

const PAUSE_IN_FLIGHT_UNITS_CAP = 50;

export interface PauseHoldGovernorInput extends PauseTierInput {
  /** The anchor sha, or `"local"`: a NEW hold never inherits an old hold's tier. */
  holdId: string;
  owner: PauseHoldOwner;
}

/** The last tier seen for ONE hold (keyed by `holdId`, process-lifetime), so a transition ledgers once. */
export interface PauseHoldGovernorState {
  lastTier?: PauseTier;
}

/** W1-T4429 design (ii): on a TRANSITION only, ledger `pause.<tier>`. `orphaned` leaves the hold alone;
 *  `needs_human` pages via `onPauseNeedsHuman` (a throw ledgers `pause.needs_human_failed`); `lapsed`
 *  calls `clearPauseHold`. `held` ledgers nothing. Returns the tier. */
export async function stepPauseHoldGovernor(
  input: PauseHoldGovernorInput,
  state: PauseHoldGovernorState,
  deps: Pick<DaemonDeps, "clearPauseHold" | "onPauseNeedsHuman">,
  log: (step: string, extra?: Record<string, unknown>) => void,
): Promise<PauseTier> {
  const tier = evaluatePauseTier(input);
  if (tier === state.lastTier) return tier;
  state.lastTier = tier;
  const base = {
    hold_id: input.holdId,
    owner_pid: input.owner.pid,
    owner_host: input.owner.host,
    owner_session: input.owner.sessionId ?? null,
    reason: input.owner.reason ?? null,
  };
  if (tier === "orphaned") {
    log("pause.orphaned", base);
  } else if (tier === "needs_human") {
    log("pause.needs_human", { ...base, expires_at: input.expiresAt });
    try {
      await deps.onPauseNeedsHuman?.({ holdId: input.holdId, owner: input.owner, expiresAt: input.expiresAt });
    } catch (e) {
      log("pause.needs_human_failed", { ...base, error: String((e as Error)?.message ?? e) });
    }
  } else if (tier === "lapsed") {
    log("pause.lapsed", { ...base, expires_at: input.expiresAt });
    await deps.clearPauseHold?.();
  }
  return tier;
}


// ── W1-T4390: the SRE governor's SECOND enforcer ──────────────────────────────────────────────

/** Text the step writes into the lane's pause switch for a global hold — and the ONLY text it will
 *  remove, so an operator's own pause, or a runbook stop, is never lifted by a hold ending. */
export const SRE_GOVERNOR_GLOBAL_HOLD_TEXT = "sre-governor global hold";

const isLiveAct = (r: SreRunbookReceipt): boolean => r.mode === "live" && (r.outcome === "cleared" || r.outcome === "failed");

/** One tick of the core daemon's governor: `sreGovernorVerdict` over the SRE instance's ledger —
 *  never the lane's memory — ledgering each tier change as an `sre.governor` row. A runbook newly
 *  stopped (flapping, harm twice), or one that acted AFTER its stop (a lane that skipped its own
 *  check), pauses the lane and escalates to the operator; a global hold pauses the lane only while
 *  it holds. Nothing happens for a ledger with no receipts. Returns the verdicts. */
export function stepSreGovernor(
  enforcer: SreGovernorEnforcer,
  controls: SreGovernorControls,
  log: (step: string, extra?: Record<string, unknown>) => void,
  nowMs: number,
): Record<string, SreGovernorVerdict> {
  const rows = enforcer.readLedger();
  const receipts = rows.map((row) => receiptFromLedgerRow(row)).filter((r): r is SreRunbookReceipt => r !== undefined);
  if (receipts.length === 0) return {};
  const incidents = rows.map((row) => governorIncidentFromLedgerRow(row)).filter((e): e is SreGovernorIncident => e !== undefined);
  const verdicts = sreGovernorVerdict(receipts, incidents, controls, nowMs);
  const previous = governorTiersFromLedger(rows);
  let globalHeld = false;
  for (const [runbook, verdict] of Object.entries(verdicts)) {
    const prev = previous.get(runbook);
    const global = verdict.global === true;
    if (prev?.tier !== verdict.tier || prev.global !== global) {
      log(SRE_GOVERNOR_STEP, { runbook, from: prev?.tier ?? "none", to: verdict.tier, reason: verdict.reason, evidence: verdict.evidence ?? [], global });
    }
    if (verdict.tier !== "stopped") continue;
    if (global) {
      globalHeld = true;
      continue;
    }
    const wasStopped = prev?.tier === "stopped" && !prev.global;
    const bypassed = wasStopped && receipts.some((r) => r.id === runbook && isLiveAct(r) && (r.ts_ms ?? 0) > prev.atMs);
    if (wasStopped && !bypassed) continue;
    enforcer.pauseLane(`sre-governor: ${runbook} stopped — ${verdict.reason}\n`);
    log("sre.governor.lane_paused", { runbook, reason: verdict.reason, bypassed });
    if (bypassed) continue; // the operator was paged at the stop itself; a bypass re-pauses, quietly.
    if (!enforcer.escalate) {
      log("sre.governor.escalation_unwired", { runbook, reason: verdict.reason });
      continue;
    }
    const url = enforcer.escalate(sreGovernorEscalation(runbook, verdict));
    log("sre.governor.escalated", { runbook, issue_url: url ?? null });
  }
  const off = enforcer.laneOff();
  if (globalHeld && off === undefined) {
    enforcer.pauseLane(`${SRE_GOVERNOR_GLOBAL_HOLD_TEXT}\n`);
    log("sre.governor.lane_paused", { global: true });
  } else if (!globalHeld && off?.startsWith(SRE_GOVERNOR_GLOBAL_HOLD_TEXT)) {
    enforcer.resumeLane();
    log("sre.governor.lane_resumed", { global: true });
  }
  return verdicts;
}

/**
 * W1-T18731: the `daemon.retro_trigger.run_failed` row's fields. The row carried only the message, and for the
 * retro subprocess that is "failed (exit 1)" for every cause (a red retro PR, a non-plan-only diff, a thrown error),
 * so nine rows could not be told apart. The child's exit code, signal and bounded stderr tail ride along when the
 * error carries them; the row is still written on every failure.
 */
export function retroRunFailedFields(e: unknown): Record<string, unknown> {
  const err = e as { message?: unknown; exitCode?: unknown; signal?: unknown; stderrTail?: unknown } | null | undefined;
  const fields: Record<string, unknown> = { error: String(err?.message ?? e) };
  if (typeof err?.exitCode === "number") fields.exit_code = err.exitCode;
  if (typeof err?.signal === "string") fields.signal = err.signal;
  if (typeof err?.stderrTail === "string" && err.stderrTail !== "") fields.stderr_tail = err.stderrTail.slice(-2048);
  return fields;
}

/** The needs-human issue for a governor stop — one per runbook, whatever incident was burning. */
function sreGovernorEscalation(runbook: string, verdict: SreGovernorVerdict): Escalation {
  return {
    class: "BLOCKED",
    taskId: `SRE-GOVERNOR-${runbook}`,
    summary: `SRE governor stopped runbook ${runbook}: ${verdict.reason}`,
    detail: [
      `The core daemon's SRE governor stopped runbook \`${runbook}\` and paused the SRE lane (state/SRE_LANE_OFF).`,
      ``,
      `Reason: ${verdict.reason}`,
      ``,
      `Evidence:`,
      ...(verdict.evidence?.length ? verdict.evidence.map((e) => `- ${e}`) : ["- (none recorded)"]),
    ].join("\n"),
    options: [
      { label: "Fix the cause, then resume the lane", detail: "Remove state/SRE_LANE_OFF; the stopped runbook stays held until its evidence ages out of the governor's memory." },
      { label: "Leave the lane paused", detail: "Incidents keep filing through the ordinary feedback pipeline only once the lane resumes." },
    ],
    recommendation: "Fix the cause, then resume the lane",
    headDedup: "independent",
    consequence: "The SRE lane stays paused: no runbook acts and no incident is filed from it.",
  };
}
/** Wraps a fired retro, and auto-triage, in the same restricted light-sweep ticker dispatch already uses. Either is an
 * unbounded await, so without a ticker the whole reconciliation went dark for its duration — measured 22.0 and 21.0
 * minutes across the two retro firings, zero dispositions in either window (W1-T276). Only the light pass is ticked
 * here, never full dispatch: the retro already spends a real run. Forensics: docs/forensics/daemon.md. */
async function sweepLightDuringRetro(
  deps: DaemonDeps,
  pollIntervalMs: number,
  log: (step: string, extra?: Record<string, unknown>) => void,
  run: () => Promise<void>,
  diskHeadroomLatch: { escalated: boolean },
  sweepRetrigger?: SweepRetrigger,
): Promise<void> {
  const ticker = startInFlightTicker(deps, pollIntervalMs, log, "retro", diskHeadroomLatch, sweepRetrigger);
  try {
    await run();
  } finally {
    await ticker.stop();
  }
}

/** In-flight ticker: the sole liveness-row writer during unbounded awaited work.
 * Both liveness readers select the daemon prefix; without this row long dispatches looked dead
 * (898 iterations: median gap 2.4m, p90 39.5m). Forensics: docs/forensics/daemon.md.
 * Disk headroom shares the row (W1-T1082); retrigger can re-fire the full pass (W1-T1272). */
/** W1-T2981: one process-wide in-flight ticker; detached retro and dispatch otherwise double reads.
 * Unrelated contenders get an inert stub (secondary rate limits previously cost 90 minutes).
 * Same-tick dispatch atomically takes over retro's ticker without overlapping a light pass;
 * the old retro handle then loses stop authority. */
interface InFlightTickerOwner {
  active: boolean;
  generation: number;
  phase: "dispatch" | "retro" | "sweep";
  headroomSampler?: { lastSampleMs: number; clock: Clock; policy: HeadroomPolicy; enforced: boolean; unreadable: UnreadableUsageEpisode };
  /** Read per tick, so a dispatch taking over a background sweep's runner also takes its retrigger (W1-T4998). */
  sweepRetrigger?: SweepRetrigger;
  onTick?: SweepRetrigger["onDispatchTick"];
  /** W1-T4998: a background sweep still holding the runner a dispatch took over. Whichever of the two
   *  stops first leaves it to the other, so a pass that outlives the dispatch keeps its heartbeat. */
  sweepHold?: Pick<InFlightTickerOwner, "generation" | "headroomSampler" | "sweepRetrigger">;
  /** W1-T5343: how many dispatch lanes are still in flight. Absent (retro, sweep) reads as none, and so does
   *  the reader a sweep hold keeps after its dispatch ended: that dispatch's pool had already drained to 0. */
  lanesInFlight?: () => number;
  ticker?: Promise<void>;
  /** W1-T16908: the ONE ordinary light pass this ticker has running. Started, never awaited, so a pass that never settles
   *  cannot hold the tick's restart, freshness, retrigger or heartbeat; a tick that finds it running starts none. */
  lightPass?: Promise<void>;
  stop(generation: number): Promise<void>;
}

let inFlightTickerOwner: InFlightTickerOwner | undefined;
/** W1-T5343: the ONE review-only pass a paused phase ticker may have running (the W1-T4732 slot
 *  rule with one slot). Process-wide, so a ticker that stops and a later one cannot hold two. */
let pausedReviewPass: Promise<void> | undefined;
/** Process-wide, so a generation handed back to a sweep's hold is never issued to a later holder. */
let inFlightTickerGenerations = 0;

/** W1-T4732's rule: at most two light passes alive, the second one review-only. */
const LIGHT_PASSES_ALIVE = 2;
/** W1-T17016 — THE LIGHT PASSES RUNNING ON ONE DAEMON, WHICHEVER LAUNCHER STARTED THEM. W1-T4732's two-pass rule used
 *  to count only the passes of one review clock. A clock's stop waits one second and returns with its passes still
 *  running, and the next clock started with an empty count, as did the ticker, the paused pass and the idle pass:
 *  on 2026-12-15 the core daemon peaked at 2-5 light passes at once on most boots, and 24 clock stops left 40 running.
 *  Every launcher now adds its pass here and starts none while {@link LIGHT_PASSES_ALIVE} run. */
const runningLightPasses = new WeakMap<DaemonDeps, Map<Promise<void>, RunningLightPass>>();

interface RunningLightPass { launcher: string; started_at_ms: number; waits: LightPassWaits }

/** W1-T17033 — at most this many of one pass's unsettled pull requests are named on a held row; the rest are counted. */
export const LIGHT_PASS_WAITS_NAMED = 8;

/** W1-T17033 — WHAT A RUNNING LIGHT PASS WAITS ON. Two passes that never settled held both slots, and the held row named
 *  only their launchers. The pass now tells {@link report} each wait it enters; this keeps the newest, and each pull
 *  request it still waits on with that request's own newest step, longest unchanged first. Evidence only. */
export class LightPassWaits {
  last: { readonly step: LightPassWaitStep; readonly prNumber?: number } | undefined;
  readonly unsettled = new Map<number, LightPassWaitStep>();
  readonly report: LightPassProgress = (event) => {
    this.last = event;
    if (event.prNumber === undefined) return;
    this.unsettled.delete(event.prNumber);
    if (event.step !== "settled") this.unsettled.set(event.prNumber, event.step);
  };

  /** The held row's entry for a pass that `launcher` started at `startedAtMs`. */
  describe(launcher: string, startedAtMs: number, nowMs: number): Record<string, unknown> {
    const unsettled = [...this.unsettled];
    const last = this.last;
    return { launcher, age_ms: Math.max(0, nowMs - startedAtMs),
      ...(last === undefined ? {} : { step: last.step, ...(last.prNumber === undefined ? {} : { pr_number: last.prNumber }) }),
      unsettled: unsettled.slice(0, LIGHT_PASS_WAITS_NAMED).map(([prNumber, step]) => ({ pr_number: prNumber, step })),
      ...(unsettled.length > LIGHT_PASS_WAITS_NAMED ? { unsettled_more: unsettled.length - LIGHT_PASS_WAITS_NAMED } : {}) };
  }
}

function daemonLightPasses(deps: DaemonDeps): Map<Promise<void>, RunningLightPass> {
  let passes = runningLightPasses.get(deps);
  if (passes === undefined) runningLightPasses.set(deps, passes = new Map());
  return passes;
}

/** Counts `pass` against the daemon's light-pass slots until it settles; `waits` is what its held rows print. */
function trackLightPass(
  deps: DaemonDeps, launcher: string, pass: Promise<void>, startedAtMs: number, waits = new LightPassWaits(),
): Promise<void> {
  const passes = daemonLightPasses(deps);
  passes.set(pass, { launcher, started_at_ms: startedAtMs, waits });
  // The caller awaits `pass` and handles its error; both arms only free the slot, so this chain never rejects.
  const free = (): void => { passes.delete(pass); };
  void pass.then(free, free);
  return pass;
}

/** The light passes filling every slot, for the held row; undefined while a slot is free. */
function lightPassSlotsFull(deps: DaemonDeps): RunningLightPass[] | undefined {
  const passes = daemonLightPasses(deps);
  return passes.size >= LIGHT_PASSES_ALIVE ? [...passes.values()] : undefined;
}

/** W1-T17033: the held row's fields for `passes`: their launchers, as before, and each one's age and newest wait. */
function heldLightPassFields(passes: readonly RunningLightPass[], nowMs: number): { running: string[]; passes: Array<Record<string, unknown>> } {
  return { running: passes.map((pass) => pass.launcher),
    passes: passes.map((pass) => pass.waits.describe(pass.launcher, pass.started_at_ms, nowMs)) };
}

/** BACKSTOP: refresh account headroom after 300s; policy data (rule 2).
 * Sampling only after dispatch coupled staleness to spend: p95 gaps were 4,400s, max 21,586s;
 * one 58-minute gap exhausted an account from 30% used (2026-09-01).
 * Reuse the disk-headroom ticker; healthy fleets need no extra reads. Forensics: docs/forensics/daemon.md. */
export const HEADROOM_SAMPLE_MAX_AGE_MS = 300_000;

const nearLimitHeapObservers = new WeakMap<DaemonDeps, (surface: string) => NearLimitSample | undefined>();

function recordNearLimitHeapSample(deps: DaemonDeps, surface: string): NearLimitSample | undefined {
  return nearLimitHeapObservers.get(deps)?.(surface);
}

const heapAdmissionLatches = new WeakMap<DaemonDeps, HeapAdmissionHoldLatch>();
/** W1-T15427 (#21395 review): set once a signal drain begins. Every light pass then carries this refusal, whichever
 *  clock or ticker runs it, and every full pass's gate asks it, so nothing new is admitted beside a drain the process
 *  exits after. */
const signalAdmissionHolds = new WeakMap<DaemonDeps, RestartAdmission>();
/** W1-T18594: whether this daemon's due restart has waited too long. Read where every light pass and every full pass gets its
 *  admission, so no caller has to pass it on, and read live, so a pass that outlives its reviews does not refill the freed lane. */
const overdueRestartHolds = new WeakMap<DaemonDeps, () => boolean>();
const OVERDUE_RESTART_HELD_BY = "a due restart has waited too long: the running reviews finish, and none starts before it";
const heldForOverdueRestart = (deps: DaemonDeps, kind: Parameters<RestartAdmission>[0]): boolean =>
  (kind === "review" || kind === "plan-review") && overdueRestartHolds.get(deps)?.() === true;

function heapAdmissionHold(deps: DaemonDeps, surface: string, sample: NearLimitSample | undefined) {
  return heapAdmissionLatches.get(deps)?.read(surface, sample);
}

/** W1-T11383: the heap arm, read only once no fleet control holds; a STOP or PAUSE read still wins here. One
 *  `daemon.admission_held` row per surface per latch episode. */
function heapWorkerAdmissionHold(
  deps: DaemonDeps, surface: string, sample: NearLimitSample | undefined, log: (step: string, extra?: Record<string, unknown>) => void,
): { control: "HEAP"; detail: string; reason: string } | undefined {
  const heap = heapAdmissionHold(deps, surface, sample);
  if (!heap || resolveFleetControlHold(deps)) return undefined;
  const reason = `fleet HEAP hold: ${heap.detail}`;
  if (heapAdmissionLatches.get(deps)?.firstHeld(surface)) log("daemon.admission_held", { surface, control: "HEAP", detail: heap.detail, reason, episode: heap.episode });
  return { control: "HEAP", detail: heap.detail, reason };
}

/** W1-T11383: off the seam, a surface reads a fresh sample only while the latch is set, so a clear latch adds none. */
function heapHoldWhileLatched(deps: DaemonDeps, surface: string, log: (step: string, extra?: Record<string, unknown>) => void) {
  return heapAdmissionLatches.get(deps)?.latched()
    ? heapWorkerAdmissionHold(deps, surface, recordNearLimitHeapSample(deps, `admission:${surface}`), log) : undefined;
}

export function recycleWaitAdmission(
  read: { ledgerLines: readonly string[]; stateDir?: string; lengthsMs: RecycleWaitInput["lengthsMs"]; nowMs: () => number;
    paused?: () => string | undefined },
  log: (step: string, extra?: Record<string, unknown>) => void,
): RestartAdmission {
  const text = read.ledgerLines.join("\n");
  const buildMs = readImplementDurationsMs(text);
  const fixMs = fixRoundLengthsMs(read.ledgerLines);
  let memo: { atS: number; input: RecycleWaitInput } | undefined;
  const input = (): RecycleWaitInput => {
    const nowMs = read.nowMs();
    const atS = Math.floor(nowMs / 1000);
    if (memo?.atS === atS) return memo.input;
    const fixLanes = restartDrainInventory().filter((work) => work.what === "detached" && work.kind === "fix-dispatch")
      .map((work, i): DrainWaitLane => ({ runId: work.task_id ?? `fix-${i}`, ...(work.task_id === undefined ? {} : { taskId: work.task_id }),
        ageS: Math.max(0, Math.floor((nowMs - work.admitted_at_ms) / 1000)) }));
    const lanes = read.stateDir === undefined ? [] : readDrainWaitLanes(read.stateDir, text, () => nowMs);
    // Builds that keep working while the recycle waits for a fix round or a review end nothing it waits for.
    const buildsStay = read.stateDir !== undefined && recycleLetsBuildsStay(dirname(read.stateDir), clockFromMillisFn(() => nowMs));
    const buildLanes = buildsStay ? lanes.filter(fixRoundClaimLane) : lanes;
    memo = { atS, input: { lengthsMs: read.lengthsMs,
      runs: [...predictRecycleWaitRuns("build", buildMs, buildLanes), ...predictRecycleWaitRuns("fix", fixMs, fixLanes)] } };
    return memo.input;
  };
  const decide = (kind: Parameters<RestartAdmission>[0], surface?: Parameters<RestartAdmission>[1]): boolean => {
    let current: RecycleWaitInput;
    try {
      if (read.paused !== undefined && !isRecyclePauseDetail(read.paused())) return true;
      current = input();
    } catch (error) {
      log("daemon.recycle_wait.unreadable", { kind, reason: String((error as Error)?.message ?? error) });
      return false;
    }
    const admitted = recycleWaitAdmits(kind, current);
    if (surface === undefined) return admitted;
    const soonest = soonestRecycleWaitRun(current);
    const lengthMs = kind === "review" || kind === "plan-review" ? current.lengthsMs[kind] : undefined;
    log(admitted ? "daemon.recycle_wait.review_admitted" : "daemon.admission_held", {
      surface, kind, ...(admitted ? {} : { reason: "recycle_pause" }),
      ...(lengthMs === undefined ? {} : { review_length_ms: lengthMs }),
      ...(soonest === undefined ? {} : { predicted_left_ms: soonest.predictedLeftMs, run_id: soonest.runId, run_kind: soonest.kind }),
      runs_in_flight: current.runs.length, runs_beyond_history: current.runs.filter((run) => run.beyondHistory).length,
    });
    return admitted;
  };
  return Object.assign(decide, { recycleWait: true as const,
    heldBy: "recycle pause, and the review would not end before the first run the wait waits for" });
}

/** W1-T18718: the admission of a recycle-pause pass no review fits in: it starts no worker and only merges what passed. */
const mergeOnlyAdmission: RestartAdmission = Object.assign(() => false,
  { recycleWait: true as const, heldBy: "recycle pause, and no review would end before the first run the wait waits for" });

function recycleWaitPassAdmission(
  recycleWait: (() => RestartAdmission) | undefined, admit: RestartAdmission | undefined,
  log: (step: string, extra?: Record<string, unknown>) => void,
): RestartAdmission | undefined {
  let recycle: RestartAdmission | undefined;
  try {
    recycle = recycleWait?.();
  } catch (error) {
    log("daemon.recycle_wait.unreadable", { reason: String((error as Error)?.message ?? error) });
    return undefined;
  }
  if (recycle === undefined || (!recycle("review") && !recycle("plan-review"))) return undefined;
  if (admit === undefined) return recycle;
  const both = (kind: Parameters<RestartAdmission>[0], surface?: Parameters<RestartAdmission>[1], lengthMs?: number): boolean =>
    admit(kind, surface, lengthMs) && recycle(kind, surface, lengthMs);
  return Object.assign(both, { recycleWait: true as const, heldBy: admit.heldBy ?? recycle.heldBy });
}

/** W1-T11383: a light pass under a heap hold admits no review, refill or fix, and names the hold as its cause. */
function heapHeldLightPass<S extends LightPassScope | undefined>(
  deps: DaemonDeps, log: (step: string, extra?: Record<string, unknown>) => void, scope: S,
): S | LightPassScope {
  const hold = heapHoldWhileLatched(deps, "light-pass", log);
  const prior = hold ? Object.assign(() => false, { heldBy: hold.reason }) : scope?.admit;
  if (!deps.registerSignalDrain && !overdueRestartHolds.has(deps)) return hold ? { ...(scope ?? { reviewOnly: false }), admit: prior } : scope;
  // A pass can be awaiting GitHub when SIGTERM arrives. Its captured callback must read the live hold.
  const current = () => signalAdmissionHolds.get(deps) ?? prior;
  const admit: RestartAdmission = Object.assign(
    (...args: Parameters<RestartAdmission>) => current()?.(...args) !== false && !heldForOverdueRestart(deps, args[0]),
    { recycleWait: scope?.admit?.recycleWait },
  );
  Object.defineProperty(admit, "heldBy", { get: () => signalAdmissionHolds.get(deps)?.heldBy ??
    (heldForOverdueRestart(deps, "review") ? OVERDUE_RESTART_HELD_BY : prior?.heldBy) });
  return { ...(scope ?? { reviewOnly: false }), admit };
}

function startInFlightTicker(
  deps: DaemonDeps,
  pollIntervalMs: number,
  log: (step: string, extra?: Record<string, unknown>) => void,
  phase: "dispatch" | "retro" | "sweep",
  diskHeadroomLatch: { escalated: boolean },
  sweepRetrigger?: SweepRetrigger,
  // The last account-headroom sample's wall clock, shared with the main loop so the two samplers
  // cannot double-read. Optional and trailing, so every existing call site is unchanged (W1-T2565).
  headroomSampler?: { lastSampleMs: number; clock: Clock; policy: HeadroomPolicy; enforced: boolean; unreadable: UnreadableUsageEpisode },
): { stop: () => Promise<void> } {
  const onTick = phase === "dispatch" ? sweepRetrigger?.onDispatchTick : undefined;
  const lanesInFlight = phase === "dispatch" ? sweepRetrigger?.lanesInFlight : undefined;
  if (!deps.sweepLight && !onTick) return { stop: async () => {} };
  // W1-T3181: dispatch takes over a same-tick retro's ONE runner. Incrementing the generation makes
  // the retro's eventual stop inert, so it cannot turn off the dispatch clock after the handoff.
  // W1-T4998: the same takeover applies to a background full sweep's runner.
  if (inFlightTickerOwner) {
    if (phase !== "dispatch" || inFlightTickerOwner.phase === "dispatch") return { stop: async () => {} };
    if (inFlightTickerOwner.phase === "sweep") {
      const { generation: held, headroomSampler: heldSampler, sweepRetrigger: heldRetrigger } = inFlightTickerOwner;
      inFlightTickerOwner.sweepHold = { generation: held, headroomSampler: heldSampler, sweepRetrigger: heldRetrigger };
    }
    inFlightTickerOwner.phase = "dispatch";
    inFlightTickerOwner.headroomSampler = headroomSampler;
    inFlightTickerOwner.sweepRetrigger = sweepRetrigger;
    inFlightTickerOwner.onTick = onTick;
    inFlightTickerOwner.lanesInFlight = lanesInFlight;
    const generation = (inFlightTickerOwner.generation = ++inFlightTickerGenerations);
    const owner = inFlightTickerOwner;
    return { stop: () => owner.stop(generation) };
  }
  const owner: InFlightTickerOwner = {
    active: true,
    generation: ++inFlightTickerGenerations,
    phase,
    headroomSampler,
    sweepRetrigger,
    onTick,
    lanesInFlight,
    stop: async (generation) => {
      if (inFlightTickerOwner !== owner) return;
      const hold = owner.sweepHold;
      if (hold && generation === hold.generation && generation !== owner.generation) {
        owner.sweepHold = undefined; // the pass settled first: the dispatch's stop now ends the runner
        return;
      }
      if (owner.generation !== generation) return;
      if (hold) {
        // The dispatch ended first: the runner returns to the pass still running, with its own stop.
        owner.sweepHold = undefined;
        owner.phase = "sweep";
        owner.generation = hold.generation;
        owner.headroomSampler = hold.headroomSampler;
        owner.sweepRetrigger = hold.sweepRetrigger;
        owner.onTick = undefined;
        return;
      }
      owner.active = false;
      // Release the global slot THE INSTANT this stop is accepted, never deferred until the
      // ticker's own loop notices `active = false` and its outstanding iteration finishes. A
      // deferred release was tried and reverted (W1-T2744's own review-clock test caught it): the
      // very next phase transition (an abandoned sweep's dispatch ticker, or the interphase clock)
      // runs essentially back-to-back with this stop, reads the slot as still occupied, and is
      // silently no-op'd for that whole phase -- no heartbeat, no light pass, nothing to release a
      // runOne that is itself waiting on that light pass. A light pass is best-effort and may
      // outlive the full sweep it rode; AWAITING it here turns the sweep's wall-clock bound into
      // an unbounded wait, which is the other half of the same defect this stop must not
      // reintroduce.
      inFlightTickerOwner = undefined;
      // The now-orphaned ticker cannot start a SECOND iteration on its own: `while (owner.active)`
      // and the post-sleep `if (!owner.active) break` both already read false, so at most the one
      // call already in flight (if any) is left to finish, tracked here only so its eventual
      // failure is logged rather than becoming an unhandled rejection.
      if (owner.ticker) {
        void owner.ticker.catch((e) => {
          log("daemon.in_flight_ticker.failed", { phase: owner.phase, error: String((e as Error)?.message ?? e) });
        });
      }
    },
  };
  inFlightTickerOwner = owner;
  // Reads through the Clock port (W1-T2897) rather than the `() => Date` shape directly, so every
  // projection this function needs — millis, Date, ISO — comes from one adapted instant.
  const daemonClock = clockFromDateFn(deps.now);
  // A wake edge is consumed when it shortens a wait, but its durable marker is not claimed until the
  // gate accepts a pass. Retain that intent across a hold or an older still-settling pass, and retry
  // once per ordinary cadence, never as a zero-delay loop.
  let eventWakePending = false;
  // W1-T18104: this tick starts its helpers as steps and awaits none past one turn of the event loop.
  const steps = createTickSteps(daemonClock, pollIntervalMs, () => owner.phase, log);
  const turn = (step: Promise<void> | undefined): Promise<void> | undefined =>
    step && Promise.race([step, new Promise<void>((resolve) => setImmediate(resolve))]);
  owner.ticker = deps.sweepLight || onTick
    ? (async () => {
        while (owner.active) {
          // Dispatch and retro can hold the loop for tens of minutes, so let an event wake this wait only
          // when the ticker owns the retrigger. The nested ticker inside a full pass stays on the ordinary
          // clock, so an event arriving then remains pending for one later accepted pass (W1-T2568).
          const tickDueAtMs = daemonClock.now() + pollIntervalMs;
          const waitResult = await (owner.sweepRetrigger ? (deps.sleepUntilSweepWake ?? deps.sleep) : deps.sleep)(pollIntervalMs);
          const lastStepBeforeBlock = deps.lastStepBeforeBlock?.();
          const tickObservedAtMs = daemonClock.now();
          reportTickLag(deps,
            { phase: owner.phase, dueAtMs: tickDueAtMs, observedAtMs: tickObservedAtMs, intervalMs: pollIntervalMs, lastStepBeforeBlock,
              ...takeSyncSpawn(deps, "ticker") },
            log,
          );
          // W1-T15181: the tick's own lateness in whole intervals, as daemon.loop_lag counts it; a non-finite clock is unread.
          const tickLateMs = tickObservedAtMs - tickDueAtMs;
          const tickMissed = Number.isFinite(tickLateMs) ? (tickLateMs > pollIntervalMs ? Math.floor(tickLateMs / pollIntervalMs) : 0) : undefined;
          if (waitResult === "wake") eventWakePending = true;
          if (!owner.active) break;
          recordNearLimitHeapSample(deps, "in-flight-tick");
          // The acknowledgement gap (W1-T1065 part iv). The pause row is written only inside the branch that acts
          // on a hold, so a hold created mid-drain was invisible: no row distinguished "seen, draining to
          // completion" from "not seen at all", and the operator escalated to a container stop. A re-check here
          // can never abort the batch already in flight; it only makes the two cases distinguishable.
          const holdSeen = owner.phase === "dispatch" ? Boolean(deps.checkPause?.()) : undefined;
          // Pre-judged by the CLI wiring against the same definition `rmd doctor` reports, so this pure
          // module never re-derives the boundary. A reading back at OK re-arms the latch, so a genuinely new
          // episode escalates again (W1-T1082).
          const diskHeadroom = deps.readDiskHeadroom?.();
          if (diskHeadroom?.verdict === "OK") diskHeadroomLatch.escalated = false;
          log("daemon.alive", {
            ...deps.readLoopTelemetry?.(),
            ...aliveMemorySample(deps, daemonClock.now()),
            phase: owner.phase,
            poll_interval_ms: pollIntervalMs,
            // W1-T2744: bounded cardinality on the existing heartbeat, never a promise-poll row.
            // This distinguishes a live review clock plus settling fix from the measured wedge.
            detached_sweep_actions: detachedSweepActionCount(),
            ...(holdSeen !== undefined ? { pause_seen: holdSeen } : {}),
            ...(diskHeadroom?.freeBytes !== undefined ? { disk_free_bytes: diskHeadroom.freeBytes } : {}),
          });
          startMemoryReadAfterRow(deps, log);
          steps.report();
          const onTick = owner.onTick;
          if (onTick) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (!owner.active) break;
            // A decision that settles within a turn is used by this tick's light pass, as before. One still running is not
            // waited for, and this tick still answers a restart request and wakes the parked lanes.
            const started = steps.start(DISPATCH_TICK_STEP, onTick, onTick);
            if (started) await turn(started);
            else owner.sweepRetrigger?.onDispatchTickSkipped?.();
            if (!owner.active) break;
          }
          // W1-T15181: the container-shed rung reads the cgroup this heartbeat sampled; it never blocks the tick.
          try {
            containerShedRungFor(deps, log).tick(tickObservedAtMs, tickMissed);
          } catch (e) {
            log("daemon.in_flight_ticker.failed", { phase: owner.phase, surface: "container_shed", error: String((e as Error)?.message ?? e).slice(0, 160) });
          }
          // W1-T7093: the reservation tree must be refreshed by the real recurring heartbeat,
          // not merely by worker start/release calls. Best-effort, after the liveness row so a
          // slow or failed ledger walk cannot erase this tick's heartbeat.
          if (deps.sweepHostMemoryReservations) {
            try {
              deps.sweepHostMemoryReservations();
            } catch (e) {
              log("daemon.host_memory_reservation_sweep.error", { error: String((e as Error)?.message ?? e) });
            }
          }
          // W1-T3378: a `review-PR*` worktree a SIGKILL stranded is never revisited by anything
          // in-process (materializeReviewWorktree/withMaterializedWorktree's teardown are both
          // `finally`-only), so this out-of-process sweep is what actually reclaims it. Best-
          // effort — a thrown sweep is caught and logged, never allowed to take the tick down.
          if (deps.sweepStrandedReviewWorktrees) {
            await turn(steps.start("review_worktree_sweep", deps, async () => {
              try {
                await deps.sweepStrandedReviewWorktrees!();
              } catch (e) {
                log("daemon.review_worktree_sweep.error", { error: String((e as Error)?.message ?? e) });
              }
            }));
          }
          // W1-T3528: the sweep above reaps whole `review-PR*` trees; this one reaps regenerable
          // build output INSIDE trees that must be kept, which no rung could express before. It
          // no-ops entirely while the swept filesystem has headroom. Same best-effort contract.
          if (deps.sweepReclaimableArtifacts) {
            try {
              deps.sweepReclaimableArtifacts();
            } catch (e) {
              log("daemon.disk_artifact_sweep.error", { error: String((e as Error)?.message ?? e) });
            }
          }
          if (deps.worktreeRetire) {
            void reportRetirableWorktrees(deps.worktreeRetire, log).catch((e: unknown) => {
              log("daemon.worktree_retire_report.error", { error: String((e as Error)?.message ?? e) });
            });
          }
          // Sample account headroom once the last reading has gone stale. Placed after the liveness write on purpose:
          // this tick's heartbeat is already on the ledger before the probe is awaited, so a slow probe can delay the
          // next heartbeat but never swallow this one. Telemetry, not enforcement — a reading taken here cannot abort
          // work in flight, and the main loop remains the single place that decides to idle (W1-T2565).
          if (owner.headroomSampler && deps.readUsage) {
            const nowMs = owner.headroomSampler.clock.now();
            if (nowMs - owner.headroomSampler.lastSampleMs >= HEADROOM_SAMPLE_MAX_AGE_MS) {
              owner.headroomSampler.lastSampleMs = nowMs;
              const sampler = owner.headroomSampler;
              const readUsage = deps.readUsage;
              const reports: string[] = [];
              const unavailable = (): void => {
                const row = sampler.enforced ? undefined : sampler.unreadable.unreadable(nowMs, reports);
                if (row) log("daemon.headroom.unavailable", { ...row, source: "in-flight" });
              };
              await turn(steps.start("usage_read", sampler, async () => {
                try {
                  const snap = await readUsage((stage, reason) => { reports.push(`${stage}: ${reason}`); });
                  if (snap) sampler.unreadable.readable(nowMs);
                  else unavailable();
                  const reading = snap ? resolveHeadroomWindows(snap, new Date(nowMs), sampler.policy)[0] : undefined;
                  if (reading) {
                    log("daemon.headroom", {
                      phase: owner.phase,
                      window: reading.window,
                      percent_used: reading.percentUsed,
                      limit_pct: reading.limitPct,
                      resets_at: reading.resetsAtDisplay,
                      enforced: sampler.enforced,
                      over_ceiling: reading.percentUsed >= reading.limitPct,
                      poll_interval_ms: pollIntervalMs,
                      source: "in-flight",
                    });
                  }
                } catch (e) {
                  reports.push(`read threw: ${String((e as Error)?.message ?? e)}`);
                  unavailable();
                  // An unreadable probe is an absent sample, never a fabricated one. The main loop's
                  // consecutive-unreadable counter is deliberately not touched here: this sampler must not be able to
                  // push the governor into degraded mode on its own.
              }
              }));
            }
          }
          // UNREADABLE (`freeBytes === undefined`) NEVER ESCALATES — an absent read is not
          // evidence of a full disk, and treating it as one would page an operator over a
          // transient `statfs` blip rather than an actual breach (design (ii)/(iv)).
          if (diskHeadroom?.freeBytes !== undefined && diskHeadroom.verdict !== "OK" && !diskHeadroomLatch.escalated) {
            diskHeadroomLatch.escalated = true;
            const breach = { freeBytes: diskHeadroom.freeBytes, verdict: diskHeadroom.verdict, ts: daemonClock.iso() };
            await turn(steps.start("disk_alarm", breach, async () => {
              try {
                await deps.onDiskHeadroomBreach?.(breach);
              } catch (e) {
                log("daemon.escalation.failed", { error: String((e as Error)?.message ?? e) });
              }
            }));
          }
          // The retrigger fires the full reconciliation — never the light pass — when the interval has elapsed
          // or an event woke this wait. Why: without it a boot whose phase held the loop for its measured mean
          // of 38.5 minutes got one full pass for that whole span (W1-T1272). Holds are read here on every
          // tick, so an operator's halt withholds a new pass but can never abort the phase's own running work;
          // the elapsed budget keeps accruing while held (W1-T2519). Forensics: docs/forensics/daemon.md.
          const sweepRetrigger = owner.sweepRetrigger;
          if (sweepRetrigger && deps.sweep) {
            const nowMs = daemonClock.now();
            const last = sweepRetrigger.state.lastRunAtMs;
            const trigger = eventWakePending ? "github-event" : "interval";
            if (eventWakePending || last === undefined || nowMs - last >= sweepRetrigger.intervalMs) {
              const halt = deps.checkStop?.() ?? deps.checkPause?.();
              if (halt) {
                log("daemon.sweep.retrigger_held", { phase: owner.phase, detail: halt, trigger });
              } else if (sweepRetrigger.slot.busy()) {
                // W1-T5366: one full pass at a time; a decline leaves `lastRunAtMs` and the wake pending.
                log("daemon.sweep.skipped_concurrent", { phase: owner.phase, trigger, reason: "a full pass is already in flight" });
              } else {
                sweepRetrigger.state.lastRunAtMs = nowMs;
                log("daemon.sweep.retriggered", {
                  phase: owner.phase,
                  trigger,
                  poll_interval_ms: pollIntervalMs,
                  interval_ms: sweepRetrigger.intervalMs,
                });
                // W1-T5366: started, never awaited, so a pass that overruns cannot hold this tick's light pass.
                sweepRetrigger.slot.adopt(runGatedSweep(deps, pollIntervalMs, sweepRetrigger.sweepWallClockBoundMs, log, diskHeadroomLatch, undefined,
                  sweepRetrigger.liveness, undefined, sweepRetrigger.latchedAdmission, sweepRetrigger.restartDecided));
                eventWakePending = false;
              }
            }
          }
          // W1-T4191: the light pass can admit fix and review workers, so an operator PAUSE withholds the
          // ORDINARY pass while the batch drains. Withheld, never aborted: work already in flight finishes.
          // The main loop owns STOP; this clock must keep serving an already admitted retro until it settles.
          const lightHalt = deps.checkPause?.();
          const admit = owner.sweepRetrigger?.latchedAdmission?.();
          if (lightHalt) {
            // W1-T5343: a pause stops new work, never the judging of finished work (W1-T4429 design iii), and
            // 11 dispatch-phase pauses once held ~210 min with 0 reviews. So run ONE review-only pass at a time,
            // which closes the fix rung, requeue and update-branch W1-T4191 needed closed, and only while a
            // lane is in flight; in a recycle, only a review that ends before the wait (W1-T12241). STOP wins.
            // `daemon.sweep_light.held` keeps meaning "nothing ran" and names which guard held it.
            const stopped = deps.checkStop?.();
            // W1-T18718: with no review that fits, a recycle's pass still merges what already passed.
            const recycleAdmit = !stopped && isRecyclePauseDetail(lightHalt)
              ? recycleWaitPassAdmission(owner.sweepRetrigger?.recycleWaitAdmission, admit, log) ?? mergeOnlyAdmission : undefined;
            const heldBy = stopped
              ? "stop"
              : !deps.sweepLight
                ? "no_light_pass"
                : pausedReviewPass
                  ? "review_in_flight"
                  : lightPassSlotsFull(deps)
                    ? "passes_in_flight"
                    : (owner.lanesInFlight?.() ?? 0) === 0
                      ? "no_lane"
                      : undefined;
            if (heldBy) {
              const full = heldBy === "passes_in_flight" ? lightPassSlotsFull(deps) : undefined;
              log("daemon.sweep_light.held", { phase: owner.phase, detail: stopped ?? lightHalt, reason: heldBy,
                ...(full ? heldLightPassFields(full, daemonClock.now()) : {}) });
              continue;
            }
            log("daemon.sweep_light.review_only", { phase: owner.phase, detail: lightHalt,
              ...(recycleAdmit === mergeOnlyAdmission ? { merge_only: true } : {}) });
            const waits = new LightPassWaits();
            const pass = (async () => {
              try {
                const passAdmit = recycleAdmit ?? admit;
                await withLightPassProgress(waits.report, () => deps.sweepLight!(heapHeldLightPass(deps, log,
                  passAdmit ? { reviewOnly: true, scope: "pause", admit: passAdmit } : { reviewOnly: true, scope: "pause" })));
              } catch (e) {
                log("daemon.sweep_light.failed", { phase: owner.phase, review_only: true, error: String((e as Error)?.message ?? e) });
              }
            })();
            pausedReviewPass = pass;
            trackLightPass(deps, "pause", pass, daemonClock.now(), waits);
            void pass.finally(() => {
              if (pausedReviewPass === pass) pausedReviewPass = undefined;
            });
            continue;
          }
          if (!deps.sweepLight) {
            // No light pass: keep the one microtask turn the inline `await deps.sweepLight?.()` gave this tick.
            await Promise.resolve();
            continue;
          }
          const running = owner.lightPass;
          if (running) {
            // W1-T17033: include every pass when this ticker's pass fills the last slot. The clock can
            // already own another pass, so describing only `running` would hide the pass that occupied
            // the first slot and leave the full-slot hold unexplained.
            const own = daemonLightPasses(deps).get(running);
            const full = lightPassSlotsFull(deps);
            const held = full ?? (own ? [own] : undefined);
            log("daemon.sweep_light.held", { phase: owner.phase, reason: "pass_in_flight",
              ...(held ? heldLightPassFields(held, daemonClock.now()) : {}) });
            await Promise.race([running, new Promise<void>((resolve) => setImmediate(resolve))]);
            continue;
          }
          const full = lightPassSlotsFull(deps);
          if (full) {
            log("daemon.sweep_light.held", { phase: owner.phase, reason: "passes_in_flight", ...heldLightPassFields(full, daemonClock.now()) });
            await new Promise<void>((resolve) => setImmediate(resolve));
            continue;
          }
          const waits = new LightPassWaits();
          const pass = (async () => {
            try {
              await withLightPassProgress(waits.report, () => deps.sweepLight!(heapHeldLightPass(deps, log, admit ? { reviewOnly: false, admit } : undefined)));
            } catch (e) {
              log("daemon.sweep_light.failed", { error: String((e as Error)?.message ?? e) });
            }
          })();
          owner.lightPass = pass;
          trackLightPass(deps, `ticker:${owner.phase}`, pass, daemonClock.now(), waits);
          void pass.finally(() => {
            if (owner.lightPass === pass) owner.lightPass = undefined;
          });
          // A pass that settles within this turn of the event loop is still awaited, as before; one that waits on I/O is not,
          // and either way the tick yields the event loop once, so a clock that resolves at once never spins it.
          await Promise.race([pass, new Promise<void>((resolve) => setImmediate(resolve))]);
        }
      })()
    : undefined;
  const generation = owner.generation;
  return { stop: () => owner.stop(generation) };
}

/** The shared config the dispatch and retro call sites pass so they can also re-fire the full
 *  reconciliation on a cadence, not only the light pass. `state` is one mutable ref threaded from
 *  `runDaemon` into every call site — never a fresh object per call, which would make each phase
 *  re-derive "elapsed since last pass" from its own private zero (W1-T1272). */
interface SweepRetrigger {
  onDispatchTick?: (stage?: TickStepStage) => void | Promise<void>;
  /** W1-T18104: what a tick still does for the dispatch while the last tick's decision runs. */
  onDispatchTickSkipped?: () => void;
  /** W1-T5343: the dispatch phase's live lane count, set per dispatch like `onDispatchTick` and read only there. */
  lanesInFlight?: () => number;
  /** `DaemonOpts.sweepWallClockBoundMs`'s learner: the SAME learned bound the top-of-iteration call uses (W1-T9563). */
  sweepWallClockBoundMs: SweepBoundLearner;
  /** `DaemonOpts.sweepRetriggerIntervalMs` (resolved), the minimum gap between two retriggers. */
  intervalMs: number;
  /** SHARED across every call site — see this interface's own doc. */
  state: { lastRunAtMs: number | undefined };
  /** The same {@link SweepLiveness} the top-of-iteration calls hold. Carried here because the
   *  retrigger is a second route into a concurrent pass that the wall-clock bound does not cover:
   *  measured, the last two pre-fix draft batches were 20m27s apart, this interval rather than the
   *  bound. Optional, so a caller that predates it is unchanged. */
  liveness?: SweepLiveness;
  /** W1-T5366: the main loop's ONE `backgroundSweep` slot. A retrigger starts only when `busy()` is false
   *  and hands its unawaited pass to `adopt`, which feeds the completed-pass queue the loop reads. */
  slot: { busy: () => boolean; adopt: (pass: Promise<SweepCycleOutcome | undefined>) => void };
  /** W1-T9808: the restart's admission predicate while one is latched, else undefined. */
  latchedAdmission?: () => RestartAdmission | undefined;
  recycleWaitAdmission?: () => RestartAdmission;
  restartDecided?: () => boolean;
}

/** The gate itself, extracted so the bound and the light-pass ticker apply identically at every call
 * site: the once-per-iteration call, the stale-freshness call, and a mid-flight retrigger. A second
 * inlined copy is how they could silently drift, and behaviour is byte-identical to the inline block
 * it replaced (W1-T1272). The pass also receives a continuation callback that re-reads STOP and PAUSE.
 * The bound no longer closes it (W1-T9563 reverses W1-T2584): an abandoned pass is healthy-slow, and
 * SweepLiveness plus `reviewAdmissionBound` already bound overlap. Callers must check the hook is defined. */
/** The one piece of state that makes "one pass at a time" true (W1-T2582). `inFlight` is set when a
 * pass starts and cleared when its promise SETTLES — deliberately not when the wall-clock bound stops
 * awaiting it, because the bound stops waiting and never stops the work, and every re-entry the fleet
 * observed landed in that window. Exclusion, not cancellation: an abandoned pass may hold a live
 * worker or a half-written cache, so it runs to completion and the next declines to start. Forensics: docs/forensics/daemon.md. */
export interface SweepLiveness {
  /** True while a `deps.sweep()` promise is still executing, INCLUDING after its await was
   *  abandoned by the wall-clock bound. */
  inFlight: boolean;
  /** W1-T8170: successful completion, including a pass that settled after its wait bound. */
  lastCompletedAtMs?: number;
  conflictGarden?: SweepConflictGarden;
  /** W1-T18194: the newest freshness decision deferred a restart that is due: its pressure is at the threshold and the
   *  least daemon lifetime is over. Written by each decision, read by the pass through its gate. */
  restartWaiting?: boolean;
}

async function runGatedSweep(
  deps: DaemonDeps,
  pollIntervalMs: number,
  sweepBound: SweepBoundLearner,
  log: (step: string, extra?: Record<string, unknown>) => void,
  diskHeadroomLatch: { escalated: boolean },
  // Threaded to the pass's own ticker. This is the phase that motivated the sampler: it carries the
  // largest spender, and the measured 58-minute blind window was a pass running long while the
  // account went from 30% used to exhausted. Optional and trailing (W1-T2565).
  headroomSampler?: { lastSampleMs: number; clock: Clock; policy: HeadroomPolicy; enforced: boolean; unreadable: UnreadableUsageEpisode },
  // The shared liveness flag. Optional and trailing, so every existing caller behaves exactly as
  // before, which is what keeps the W1-T1044 bound tests meaningful (W1-T2582).
  liveness?: SweepLiveness,
  // W1-T5804: a pass run BECAUSE of a recycle PAUSE holds worker admission on the live STOP/PAUSE
  // read even where `deps.workerAdmissionHold` is unwired, so it can never start a fix worker.
  recyclePause?: true,
  // W1-T9808: a pass after a restart latched asks the predicate per review and per fix admission.
  latchedAdmission?: () => RestartAdmission | undefined,
  restartDecided?: () => boolean,
): Promise<SweepCycleOutcome | undefined> {
  // Decline, do not duplicate. Checked before the ticker starts, so a declined pass costs nothing at
  // all. This one gate closes both routes into a concurrent pass, because all three call sites pass
  // through it — including the retrigger, which the bound alone does not cover (W1-T2582).
  if (liveness?.inFlight) {
    log("daemon.sweep.skipped_concurrent", { reason: "a previous sweep pass is still executing" });
    return undefined;
  }
  // Claim a durable event wake only after the liveness gate accepts this pass. A marker received after an earlier
  // pass was abandoned-but-still-running belongs to the later pass that actually starts (W1-T2656).
  deps.acknowledgeSweepWake?.();
  if (liveness) liveness.inFlight = true;
  const stopSweepTicker = startInFlightTicker(deps, pollIntervalMs, log, "sweep", diskHeadroomLatch, undefined, headroomSampler).stop;
  // W1-T3618: the pass's own outcome, captured ONLY when it genuinely settles inside the race below —
  // an abandoned pass's eventual value arrives after this function has already returned to its caller
  // and must never be attributed to a LATER tick's cycle.
  let outcome: SweepCycleOutcome | undefined;
  try {
    if (deps.claimSweepSettled) await deps.claimSweepSettled;
    const bound = learnedSweepBound(sweepBound);
    if (sweepBound.seededFrom) log("daemon.sweep.seeded", { samples: bound.samples, source: sweepBound.seededFrom });
    sweepBound.seededFrom = undefined;
    log("daemon.sweep.started", { bound_ms: bound.boundMs, bound_basis: bound.basis, samples: bound.samples });
    // W1-T15427 (#21395 review): a top-of-tick pass carries no latch, so a signal drain closes it here too.
    const latched = (): RestartAdmission | undefined => signalAdmissionHolds.get(deps) ?? latchedAdmission?.();
    const continueReviewAdmissions = ((reviewClass: "review" | "plan-review" = "review") => deps.checkStop?.() === undefined &&
      deps.checkPause?.() === undefined && latched()?.(reviewClass, "full-sweep") !== false && !heldForOverdueRestart(deps, reviewClass) &&
      !heapHoldWhileLatched(deps, "full-sweep", log)) as ReviewAdmissionGate;
    const workerAdmissionHold = (kind?: "review"): string | undefined => {
      const signalHold = signalAdmissionHolds.get(deps);
      if (signalHold) { signalHold(kind ?? "fix-dispatch", "full-sweep"); return signalHold.heldBy; }
      const sample = recordNearLimitHeapSample(deps, "admission:full-sweep");
      const hold = deps.workerAdmissionHold?.() ?? (recyclePause ? resolveFleetControlHold(deps) : undefined);
      const heap = hold ? undefined : heapWorkerAdmissionHold(deps, "full-sweep", sample, log);
      if (heap) return heap.reason;
      const admission = kind === undefined && !hold ? latchedAdmission?.() : undefined;
      if (!hold) return admission?.("fix-dispatch", "full-sweep") === false
        ? admission.heldBy ?? "restart latched: a fix round would outlast the time left in the restart's drain" : undefined;
      const reason = `fleet ${hold.control} hold: ${hold.detail}`;
      log("daemon.admission_held", { surface: "full-sweep", control: hold.control, detail: hold.detail, reason });
      return reason;
    };
    continueReviewAdmissions.workerAdmissionHold = workerAdmissionHold;
    if (!recyclePause) continueReviewAdmissions.conflictGarden = liveness?.conflictGarden;
    continueReviewAdmissions.restartWaiting = () => liveness?.restartWaiting === true;
    let endedEarly = false;
    if (restartDecided) continueReviewAdmissions.restartDecided = () => (endedEarly ||= restartDecided());
    const startedAtMs = performance.now();
    const elapsedSinceStart = (): number => performance.now() - startedAtMs;
    let abandoned = false;
    let overdueReported = false;
    const reportOverdue = (elapsedMs: number): void => {
      if (overdueReported) return;
      overdueReported = true;
      log("daemon.sweep_overdue", { elapsed_ms: elapsedMs, bound_ms: bound.boundMs,
        last_step: deps.lastStepBeforeBlock?.() ?? "daemon.sweep.started" });
    };
    // A synchronous stall can delay the timer until after the pass settles.
    const reportLateSettlement = (elapsedMs: number): void => {
      if (elapsedMs > bound.boundMs) reportOverdue(elapsedMs);
    };
    const sweepPromise: Promise<SweepCycleOutcome | void | undefined> = Promise.resolve().then(() => deps.sweep!(continueReviewAdmissions));
    // Cleared on settle, never on abandon. Attaching this to the pass promise itself, rather than to the
    // `finally` below, which runs when the await ends, is what keeps the flag true through the
    // abandon-to-settle window every observed re-entry landed in. `then(onOk, onErr)` rather than
    // `finally`, so this derived promise can never become an unhandled rejection of its own.
    void sweepPromise.then(() => {
      if (liveness) {
        liveness.inFlight = false;
        if (!endedEarly) liveness.lastCompletedAtMs = clockFromDateFn(deps.now).now();
      }
      const elapsedMs = elapsedSinceStart();
      reportLateSettlement(elapsedMs);
      if (!endedEarly) recordSettledSweep(sweepBound, elapsedMs); // W1-T9563: a pass past its bound is still a healthy sample
      log("daemon.sweep.settled", { elapsed_ms: elapsedMs, abandoned, bound_ms: bound.boundMs, bound_basis: bound.basis,
        ...(endedEarly ? { ended_early: true } : {}) });
    }, () => {
      if (liveness) liveness.inFlight = false;
      reportLateSettlement(elapsedSinceStart());
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const boundTimer = new Promise<"abandoned">((resolve) => {
      const armBound = (delayMs: number): void => {
        timer = setTimeout(() => {
          // A timer can wake before the elapsed clock reaches the bound.
          const remainingMs = bound.boundMs - elapsedSinceStart();
          if (remainingMs > 0) armBound(remainingMs);
          else resolve("abandoned");
        }, Math.min(2 ** 31 - 1, Math.ceil(delayMs)));
      };
      armBound(bound.boundMs);
    });
    try {
      const winner = await Promise.race([sweepPromise, boundTimer]);
      if (winner === "abandoned") {
        abandoned = true;
        const elapsedMs = elapsedSinceStart();
        reportOverdue(elapsedMs);
        log("daemon.sweep.abandoned", { elapsed_ms: elapsedMs, bound_ms: bound.boundMs, bound_basis: bound.basis, samples: bound.samples });
        // Never leave the real pass's eventual outcome unhandled — it may resolve or throw well after this
        // call has moved on, which the reconciler's shared mutex is what makes safe.
        sweepPromise.catch((e) => {
          log("daemon.sweep.failed", { error: String((e as Error)?.message ?? e), after_abandon: true });
        });
      } else {
        outcome = winner ?? undefined;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (e) {
    log("daemon.sweep.failed", { error: String((e as Error)?.message ?? e) });
  } finally {
    await stopSweepTicker();
  }
  return outcome;
}

/** The spawn-infra backoff ceiling (policy data, rule 2): consecutive failures double the poll interval up to this
 * cap, rather than hammering a dispatch that is failing for an infrastructure reason nobody has fixed yet. */
export const DEFAULT_MAX_SPAWN_INFRA_BACKOFF_MS = 30 * 60_000;

/** The cross-task hold ceiling for a closed API usage window (W1-T2517). The defect: a closed window
 *  was re-discovered per task at a full spawn each, because per-task retry state is keyed by task id
 *  and a new id always arrived with a fresh budget. The discriminator is therefore consecutive across
 *  DIFFERENT task ids, so a single flaky task retrying can never read as a fleet-wide outage, and it
 *  never touches block reasoning. BACKSTOP. Forensics: docs/forensics/daemon.md. */
export const DEFAULT_MAX_API_WINDOW_HOLD_MS = 30 * 60_000;

/** Below this streak, holding dispatch would be a new way to stall over noise — see
 *  {@link reasonAboutApiWindow} for why the floor is 2, not 1. */
export const API_WINDOW_HOLD_STREAK_FLOOR = 2;

/** Cross-task `blocked_transient` streak state — see {@link reasonAboutApiWindow}'s doc. */
export interface ApiWindowHoldState {
  /** Consecutive `blocked_transient` verdicts across DIFFERENT task ids. */
  streak: number;
  /** The task id the streak last advanced on; `undefined` once the streak is at its floor. */
  lastTaskId: string | undefined;
}

export const INITIAL_API_WINDOW_HOLD_STATE: ApiWindowHoldState = { streak: 0, lastTaskId: undefined };

export interface ApiWindowHoldDisposition {
  /** The state to thread into the next call. */
  state: ApiWindowHoldState;
  /** ms to hold dispatch this tick; 0 below {@link API_WINDOW_HOLD_STREAK_FLOOR}. */
  holdMs: number;
}

/** Pure decision: given the running cross-task streak and this dispatch's own task id and verdict,
 *  how long, if at all, should the next dispatch be held? See
 *  {@link DEFAULT_MAX_API_WINDOW_HOLD_MS} for the rationale; this is its computation. */
export function reasonAboutApiWindow(
  state: ApiWindowHoldState,
  taskId: string,
  verdict: RunResult["verdict"],
  pollIntervalMs: number,
  maxHoldMs: number = DEFAULT_MAX_API_WINDOW_HOLD_MS,
): ApiWindowHoldDisposition {
  // A real verdict resets to the floor: this dispatch reached a decisive outcome, so whatever streak
  // of ambiguous refusals preceded it is over, one way or another. W1-T4662: `handed_off` (a
  // healthy freshness yield leaving its PR open for the next daemon lifetime) is one such real
  // verdict — it never advances or extends this streak, only a genuine, repeated API failure does.
  if (verdict !== "blocked_transient") return { state: INITIAL_API_WINDOW_HOLD_STATE, holdMs: 0 };
  const streak = taskId === state.lastTaskId ? state.streak : state.streak + 1;
  const nextState: ApiWindowHoldState = { streak, lastTaskId: taskId };
  if (streak < API_WINDOW_HOLD_STREAK_FLOOR) return { state: nextState, holdMs: 0 };
  const holdMs = Math.min(pollIntervalMs * 2 ** (streak - API_WINDOW_HOLD_STREAK_FLOOR), maxHoldMs);
  return { state: nextState, holdMs };
}

/** The boot-rate invariant (W1-T215, recon T2-AC2). Two different root causes have already produced a relaunch loop,
 * and both were caught only because a human read boot timestamps. A third is likely, since any uncaught throw in the
 * poll loop produces the identical shape, so this detects the SHAPE rather than any one known trigger. A pure
 * function over already-extracted timestamps (Rule 18). Forensics: docs/forensics/daemon.md. */
export interface CrashLoopWindow {
  /** The rolling window's width, in ms. */
  windowMs: number;
  /** STRICTLY MORE than this many boots inside `windowMs` is a breach. */
  maxBoots: number;
}

/** Default: more than 5 boots inside any rolling 10-minute window, sized against the two observed
 *  incidents with headroom for a legitimate handful of restarts during commissioning, which this must
 *  not trip on. Falsifier: test/daemon-crashloop.test.ts. An invariant that cries wolf gets muted. */
export const DEFAULT_CRASHLOOP_WINDOW: CrashLoopWindow = { windowMs: 10 * 60_000, maxBoots: 5 };

/** One boot timestamp, optionally carrying why the boot immediately before it ended — never why this one did. Why:
 * with a bare timestamp array, a deliberate freshness self-restart and a real crash were the identical event, and six
 * routine restarts breach the window like six crashes. A bare string still reads as a record with no reason, and only
 * an explicit freshness reason is excluded (W1-T2450). Forensics: docs/forensics/daemon.md. */
export interface DaemonBootTimestamp {
  ts: string;
  priorExitReason?: "freshness" | "unknown";
}

/** Find the densest window of boots and compare its size against the threshold. Unparseable timestamps are dropped
 * rather than thrown on, following the ledger's own torn-line discipline, so one malformed line never takes the
 * invariant down. It detects the shape only, except a boot explicitly labeled a freshness restart, which is excluded
 * from the count and the evidence. Quadratic in the boot count, which is fine: callers pass a bounded recent tail. */
export function detectDaemonCrashLoop(
  bootTimestamps: ReadonlyArray<string | DaemonBootTimestamp>,
  window: CrashLoopWindow = DEFAULT_CRASHLOOP_WINDOW,
): CrashLoopVerdict {
  const records = bootTimestamps.map((b) => (typeof b === "string" ? { ts: b } : b));
  const parsed = records
    .filter((r) => r.priorExitReason !== "freshness")
    .map((r) => ({ raw: r.ts, ms: Date.parse(r.ts) }))
    .filter((p) => Number.isFinite(p.ms))
    .sort((a, b) => a.ms - b.ms);

  let densest: { raw: string; ms: number }[] = [];
  for (const anchor of parsed) {
    const windowStart = anchor.ms - window.windowMs;
    const inWindow = parsed.filter((p) => p.ms > windowStart && p.ms <= anchor.ms);
    if (inWindow.length > densest.length) densest = inWindow;
  }

  return {
    breached: densest.length > window.maxBoots,
    windowBoots: densest.map((p) => p.raw),
    windowMs: window.windowMs,
    maxBoots: window.maxBoots,
  };
}

export {
  classifyEndedDaemonProcesses, crashLoopRunOf, DAEMON_ABNORMAL_EXIT_STEP, DAEMON_CLEAN_EXIT_OBSERVED_STEP,
  DAEMON_CLEAN_EXIT_STEPS, learnedCleanLifetime, TARGET_JOB_STALL_BOUND_MS,
  type ClaimStallClearedInfo, type ClaimStallInfo, type CrashLoopVerdict, type DaemonLifetimeRecord,
  type DaemonMemoryEvidence, type DaemonProcessEnd, type LearnedCleanLifetime, type LearnedCrashLoopSummary,
  type NoTaskStartedBound, type NoTaskStartedClearedInfo, type NoTaskStartedInfo,
  type StarvationCensus, type StarvationClearedInfo, type TargetJobStallInfo,
} from "./escalation-catalogue.js";

/** W1-T9754: the spawn helper's environment switch, now defined beside the boot routine it gates (W1-T13664). */
export { SPAWN_HELPER_SWITCH };

/** The daemon's startup routine (W1-T12b): the clean-env boot assertion, run once before the scheduler loop starts.
 * Takes the log sink and the env as injectable inputs, so it is provable in-process with a fake env and no real
 * launchd load. Every optional dependency below follows one shape: injected rather than imported, because this module
 * never touches the filesystem; run once here; logged either way, so the step's own pass or fail is part of the boot
 * record; and omitted means no step and behaviour unchanged. A failure is logged and the boot continues — the T197
 * doctrine, that the daemon sleeps through problems. Forensics: docs/forensics/daemon.md. */
export async function daemonBoot(
  log: (step: string, extra?: Record<string, unknown>) => void,
  env: NodeJS.ProcessEnv = process.env,
  sweepTmp?: () => { removed: string[]; kept: string[] },
  sweepLocks?: () => { reaped: string[]; kept: string[]; live: string[]; unverifiableForeignHost: string[] },
  unlockWorkerKeychain?: () => { keychainPath: string; provisioned: boolean; unlocked: true },
  crashLoopCheck?: {
    /** Prior boot timestamps, re-derived from the ledger by the caller — this module never touches the
     *  filesystem. Must not include this boot's own timestamp; `daemonBoot` appends it. */
    priorBoots: () => string[];
    /** Override the default window/threshold (POLICY DATA, rule 2). */
    window?: CrashLoopWindow;
    /** This boot's own timestamp, defaulting to the real wall clock. Tests inject a fixed instant so
     *  the check is provable without a wall-clock wait (Rule 18). */
    now?: () => string;
    /** Called only on breach, with the evidence attached. The real command escalates, so a loop opens a
     *  needs-human issue instead of waiting for someone to read raw timestamps. */
    onBreach: (verdict: CrashLoopVerdict) => void;
    /** W1-T11421: the learned-lifetime sentinel, given this boot's timestamp. It returns undefined while the instance
     *  has no learned clean lifetime, and only then does the ten-minute window above decide. */
    sentinel?: (nowIso: string) => LearnedCrashLoopSummary | undefined;
  },
  resolveClaudeBin?: () => string,
  /** True iff config.overflow === "api_key" (§9): the daemon deliberately drains
   * on API credits. Threaded so the daemon.boot canary reports the SAME billing
   * mode its workers will actually bill, not just whether the key is in its env. */
  allowApiKey = false,
  /** The boot-time half of the orphan sweep: it terminates strays from ended runs and ledgers them.
   *  Logged either way, naming the killed and left-alone counts. The per-kill ledger line is the
   *  injected function's own job; this step only summarizes (W1-T117). */
  sweepOrphanWorkers?: () => OrphanSweepReport,
  /** The sha of the code this process loaded, resolved by the caller at boot. Recorded so the deploy
   *  supervisor compares the running code against the checkout rather than the checkout against origin,
   *  which is consumed by anyone who pulls first and left the daemon running stale code silently. */
  bootHeadSha?: string,
  /** The boot-time half of the feedback-landing backstop, so a pre-existing stranded entry is picked
   *  up when the daemon comes up rather than only on its next per-poll pass. Awaited, so its plan-PR
   *  preflight runs off the loop (W1-T9695). Appended last so no positional caller shifts (W1-T530 part ii). */
  sweepFeedbackLanding?: () => Promise<LandFeedbackResult> | LandFeedbackResult,
  /** The runtime reading the boot assertion now also carries. Defaults to this process's own values so a real boot
   * needs no caller change; a test overrides it to prove drift without a real foreign-account install (W1-T991). */
  nodeRuntime: { execPath: string; version: string } = { execPath: process.execPath, version: process.version },
  /** The repo's declared node pin, read by the caller — this module never touches the filesystem.
   *  Omitted means no version-pin comparison; the roots check still runs. */
  declaredNodeVersion?: string,
  /** The canonical checkout's history horizon, measured by the caller because this module never touches
   *  the filesystem. Why: a shallow clone breaks every history read silently — log searches, follows and
   *  merge-base checks all stay plausible over a truncated corpus — and nothing asked (W1-T2332). */
  checkoutDepth?: { shallow: boolean; commitCount: number },
  /** W1-T14757: the clock each boot sweep is timed on; defaults to the wall clock, a test seam. */
  sweepClock: Pick<Clock, "now"> = systemClock,
): Promise<BootAssertion> {
  const assertion = assertCleanBoot(env, allowApiKey, nodeRuntime, declaredNodeVersion);
  log("daemon.boot", {
    env_clean: assertion.env_clean,
    billing_mode: assertion.billing_mode,
    node_path: assertion.node_path,
    node_version: assertion.node_version,
    ...(assertion.node_drift ? { node_drift: assertion.node_drift } : {}),
    ...(bootHeadSha ? { head_sha: bootHeadSha } : {}),
    ...(checkoutDepth ? { checkout_shallow: checkoutDepth.shallow, checkout_commit_count: checkoutDepth.commitCount } : {}),
  });
  // W1-T14757: each sweep's time, so a slow boot names the sweep that held its first tick.
  const sweepsMs: Record<string, number> = {};
  const sweepsStartMs = sweepClock.now();
  let sweepMarkMs = sweepsStartMs;
  const sweepDone = (name: string): void => {
    const atMs = sweepClock.now();
    sweepsMs[`${name}_ms`] = atMs - sweepMarkMs;
    sweepMarkMs = atMs;
  };
  // W1-T9754/W1-T13437: the helper starts while this process is small, unless the switch is "off"; one row either way.
  bootSpawnHelper(log, env, "daemon.spawn_helper", (options) => startSpawnHelper({ ...options, niceness: daemonChildNiceness }));
  sweepDone("spawn_helper");
  // The boot-rate invariant: the shape-not-cause check. Logged either way, so the invariant's own
  // pass or fail is part of the boot record, not only its breaches (W1-T215).
  if (crashLoopCheck) {
    // Adapted through the Clock port (W1-T2897): the field keeps its legacy `() => string` shape
    // (tests inject a fixed ISO instant directly), read here through `clockFromIsoFn`.
    const nowIso = clockFromIsoFn(crashLoopCheck.now).iso();
    const learned = crashLoopCheck.sentinel?.(nowIso);
    if (learned) {
      log("daemon.crashloop_check", {
        basis: learned.basis,
        breached: learned.incident !== "none" && learned.incident !== "cleared",
        incident: learned.incident,
        run_length: learned.runLength,
        abnormal_exits: learned.abnormalExits,
        clean_lifetime_median_ms: learned.learned.medianMs,
        clean_lifetime_p90_ms: learned.learned.p90Ms,
        clean_lifetime_samples: learned.learned.samples,
      });
    }
    const verdict = learned ? undefined : detectDaemonCrashLoop(
      [...crashLoopCheck.priorBoots(), nowIso],
      crashLoopCheck.window ?? DEFAULT_CRASHLOOP_WINDOW,
    );
    if (verdict) {
      log("daemon.crashloop_check", {
        breached: verdict.breached,
        boot_count: verdict.windowBoots.length,
        window_ms: verdict.windowMs,
        max_boots: verdict.maxBoots,
      });
      if (verdict.breached) crashLoopCheck.onBreach(verdict);
    }
  }
  sweepDone("crashloop_check");
  // The boot-time worker-keychain unlock, explicit and ledgered, so the credential store comes up as
  // a named boot step rather than as a side effect of unlocking the operator's login keychain. A
  // failure is ledgered with its credential-named class and the boot continues: each spawn re-runs
  // the rung and fails credential-named at the spawn boundary, never as a $0 mystery (W1-T235).
  if (unlockWorkerKeychain) {
    try {
      const kc = unlockWorkerKeychain();
      log("daemon.worker_keychain", {
        keychain_path: kc.keychainPath,
        provisioned: kc.provisioned,
        unlocked: kc.unlocked,
      });
    } catch (err) {
      log("daemon.worker_keychain", {
        unlocked: false,
        error_class: (err as { reasonClass?: string })?.reasonClass ?? "unknown",
        error: String((err as Error)?.message ?? err),
      });
    }
  }
  sweepDone("worker_keychain");
  if (sweepTmp) {
    const swept = sweepTmp();
    log("daemon.tmp_sweep", { removed: swept.removed.length, kept: swept.kept.length });
  }
  sweepDone("tmp_sweep");
  // Stale in-flight locks (R-35). Purely an observability fix: lock acquisition already steals a dead
  // holder's lock, so nothing here unblocks dispatch. It exists because a stale lock is otherwise only
  // cleared by the next acquire of that same task, and a circuit-broken task is never re-dispatched,
  // so its lock lingers indefinitely and reads as live work.
  if (sweepLocks) {
    const swept = sweepLocks();
    // `kept` collapsed a confirmed-live holder and an unverifiable-foreign-host one into one count. A
    // container replacement strands the latter forever, so both are logged alongside the total and
    // permanently-stuck debris stays legible rather than indistinguishable from healthy work (W1-T461).
    log("daemon.lock_sweep", {
      reaped: swept.reaped.length,
      kept: swept.kept.length,
      live: swept.live.length,
      unverifiable_foreign_host: swept.unverifiableForeignHost.length,
    });
  }
  sweepDone("lock_sweep");
  // Resolve and log the real toolchain binary once at boot. A refusal is logged, never thrown onward:
  // the boot continues (T197, W1-T113 part i).
  if (resolveClaudeBin) {
    try {
      const path = resolveClaudeBin();
      log("daemon.claude_bin", { blocked: false, path });
    } catch (err) {
      log("daemon.claude_bin", {
        blocked: true,
        error_class: (err as { reasonClass?: string })?.reasonClass ?? "unknown",
        error: String((err as Error)?.message ?? err),
      });
    }
  }
  sweepDone("claude_bin");
  // The boot-time half of the orphan sweep. A failure is logged, never thrown onward: the boot
  // continues rather than dying over a process-listing hiccup (W1-T117 part ii).
  if (sweepOrphanWorkers) {
    try {
      const report = sweepOrphanWorkers();
      log("daemon.orphan_sweep", { killed: report.killed.length, left_alone: report.leftAlone.length });
    } catch (err) {
      log("daemon.orphan_sweep", { error: String((err as Error)?.message ?? err) });
    }
  }
  sweepDone("orphan_sweep");
  // The boot-time half of the feedback-landing sweep. A failure is logged, never thrown onward: the
  // boot continues rather than dying over a git or GitHub hiccup (W1-T530 part ii).
  if (sweepFeedbackLanding) {
    try {
      const result = await sweepFeedbackLanding();
      log("daemon.feedback_landing_sweep", {
        landed: result.landed,
        pushed: result.pushed ?? false,
        file_count: result.files.length,
      });
    } catch (err) {
      log("daemon.feedback_landing_sweep", { error: String((err as Error)?.message ?? err) });
    }
  }
  sweepDone("feedback_landing_sweep");
  // A boot handed no sweep has nothing to time, so it writes no row.
  const sweptAny = [crashLoopCheck, unlockWorkerKeychain, sweepTmp, sweepLocks, resolveClaudeBin, sweepOrphanWorkers,
    sweepFeedbackLanding].some((sweep) => sweep !== undefined);
  if (sweptAny) log("daemon.boot_sweeps", { ...sweepsMs, total_ms: sweepClock.now() - sweepsStartMs });
  return assertion;
}

/** The per-dispatch governor gate now lives in dispatch-governor.ts and is re-exported here unchanged.
 *  Why it moved: `runDrainLanes` must call the same function per lane, but daemon.ts already imports
 *  from drain.ts, so drain.ts importing it from here would close an import cycle. The alternative was
 *  a second copy of the predicate, the defect this repo has paid for twice (W1-T342). Forensics: docs/forensics/daemon.md. */
export { checkDispatchGovernors, type DispatchGovernorVerdict } from "./dispatch-governor.js";

/** The daemon's scheduler loop. Deterministic; no model decisions. Each tick: check the two operator holds, check
 * headroom, pick the next runnable in DAG order (reusing drain.ts's own selector), run it, then reason about the
 * verdict (W1-T46). Block reasoning has four outcomes: a transient retries with no strike, an independent failure is
 * flagged and skipped, a fixable blocker gets a bounded fix attempt (W1-T174), and a genuine blocker escalates once
 * and parks until its PR ownership materially changes. Idling is an in-process state, never a process exit.
 * Forensics: docs/forensics/daemon.md. */
/** The saved-planning pump's handle. `stop()` refuses every further handoff but never interrupts the active one;
 *  `settled()` resolves when that one has finished, and `activeOperation()` names it while it runs. */
export interface ImprovementActionPump {
  stop(): void;
  settled(): Promise<void>;
  isBusy(): boolean;
  activeOperation(): string | undefined;
}

/** Runs saved planning requests serially without blocking dispatch or interrupting an active child. */
export function startImprovementActionPump(
  deps: Pick<DaemonDeps, "pendingImprovementActions" | "handOffImprovementAction" | "checkStop" | "checkPause">,
  intervalMs: number,
  log: (step: string, extra?: Record<string, unknown>) => void,
): ImprovementActionPump {
  const pending = deps.pendingImprovementActions, run = deps.handOffImprovementAction;
  if (!pending || !run) return { stop() {}, settled: async () => {}, isBusy: () => false, activeOperation: () => undefined };
  let stopped = false, pass: Promise<void> | undefined, active: string | undefined;
  const tick = (): void => {
    if (stopped || pass) return;
    pass = (async () => {
      if (resolveFleetControlHold(deps)) return;
      for await (const target of pending()) {
        if (stopped || resolveFleetControlHold(deps)) break;
        log("improvement.action_started", { operation_id: target.operationId });
        active = target.operationId;
        try {
          const result = await run(target);
          log("improvement.action_handoff_settled", { operation_id: target.operationId, result });
        } catch (error) {
          log("improvement.action_handoff_failed", { operation_id: target.operationId, error: String(error) });
        } finally {
          active = undefined;
        }
      }
    })().catch(error => { log("improvement.action_read_failed", { error: String(error) }); }).finally(() => { pass = undefined; });
  };
  const timer = setInterval(tick, Math.max(1, intervalMs)); timer.unref?.(); tick();
  return {
    stop: () => { stopped = true; clearInterval(timer); },
    settled: async () => { await pass; },
    isBusy: () => pass !== undefined,
    activeOperation: () => active,
  };
}

/** What a clean STOP's bounded wait left running: the active handoff's operation, or the queue read that precedes one. */
interface AbandonedImprovementPass { operation_id: string | null; phase: "handoff" | "discovery" }

/** A clean STOP waits for the stopped pump's pass, bounded like the in-flight review drain. Returns what was still
 *  running at the bound, or `undefined` when nothing was running or it settled within the bound. */
async function drainImprovementActionHandoff(pump: ImprovementActionPump, boundMs: number): Promise<AbandonedImprovementPass | undefined> {
  if (!pump.isBusy()) return undefined;
  let settled = false;
  const work = pump.settled().then(() => { settled = true; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, boundMs)); });
  try {
    await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
  if (settled) return undefined;
  const operation = pump.activeOperation();
  return { operation_id: operation ?? null, phase: operation === undefined ? "discovery" : "handoff" };
}

/** W1-T4077: timer-driven REVIEW NOW / FIX NOW, detached once per (action, PR).
 * Reading requests only in the main loop delayed nudges ~43 minutes (2026-09-22), and awaiting
 * fix held dispatch. Start within one interval during awaited work; clear markers only on settlement
 * so unfinished requests survive restart. */
export function startPrActionPump(
  deps: Pick<DaemonDeps, "pendingPrActions" | "runPrAction" | "clearPrAction">,
  intervalMs: number,
  log: (step: string, extra?: Record<string, unknown>) => void,
): { stop: () => void; settled: () => Promise<void>; isBusy: () => boolean } {
  const pending = deps.pendingPrActions;
  const run = deps.runPrAction;
  if (!pending || !run) return { stop: () => {}, settled: async () => {}, isBusy: () => false };
  const running = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  const tick = (): void => {
    let requests: ReturnType<typeof pending>;
    try {
      requests = pending();
    } catch (error) {
      log("console.pr_action_read_failed", { error: String((error as Error)?.message ?? error) });
      return;
    }
    for (const request of requests) {
      const key = `${request.action}-${request.prNumber}`;
      if (running.has(key)) continue;
      running.add(key);
      const fields = {
        action: request.action,
        pr_number: request.prNumber,
        origin: request.origin,
        requested_at: request.requestedAt,
        ...(request.operator ? { operator: request.operator } : {}),
      };
      log("console.pr_action_started", fields);
      const settled: Promise<void> = (async () => {
        try {
          const result = await run(request);
          log(result.outcome === "completed" ? "console.pr_action_completed" : "console.pr_action_refused", {
            ...fields,
            ...(result.detail ? { detail: result.detail } : {}),
          });
        } catch (error) {
          log("console.pr_action_failed", { ...fields, error: String((error as Error)?.message ?? error) });
        } finally {
          deps.clearPrAction?.(request.action, request.prNumber);
          running.delete(key);
        }
      })();
      inFlight.add(settled);
      void settled.finally(() => inFlight.delete(settled));
    }
  };
  const timer = setInterval(tick, Math.max(1, intervalMs));
  timer.unref?.();
  tick();
  return {
    stop: () => clearInterval(timer),
    isBusy: () => inFlight.size > 0,
    settled: async () => {
      await Promise.all([...inFlight]);
    },
  };
}

/** W1-T18328 — A PASS POSTED ON GITHUB IS MERGED WHEN GITHUB REPORTS IT. Core's passes run back to back, so a wake that only
 *  ends a sleep changed nothing: on 2026-12-23 a hand-posted pass waited a median 10 minutes to be noticed and 8 more to
 *  merge. Each reported head gets its own small light pass, one at a time and beside the ordinary ones, whose two slots
 *  ({@link LIGHT_PASSES_ALIVE}) are the wait this lane exists to skip. A stop, an operator's pause (not a container
 *  recycle's, W1-T18718), a latched restart or a failure drops the head: the next sweep reads the pass itself, as it always did. W1-T18477: `decidedRestart` answers only for a
 *  restart that is decided. While one was merely likely, 10 of the lane's first 11 passes were dropped and none merged. */
export function startPostedPassLane(
  deps: Pick<DaemonDeps, "watchPostedPasses" | "sweepLight" | "checkStop" | "checkPause">,
  decidedRestart: () => RestartAdmission | undefined,
  log: (step: string, extra?: Record<string, unknown>) => void,
  hold: (scope: LightPassScope) => LightPassScope = (scope) => scope,
): { stop: () => void; settled: () => Promise<void> } {
  const { watchPostedPasses, sweepLight } = deps;
  if (!watchPostedPasses || !sweepLight) return { stop: () => {}, settled: async () => {} };
  const waiting = new Set<string>();
  let running: Promise<void> | undefined;
  let stopped = false;
  const drain = async (): Promise<void> => {
    for (const postedHead of waiting) {
      waiting.delete(postedHead);
      const pause = deps.checkPause?.();
      const heldBy = stopped ? "lane_stopped" : deps.checkStop?.() ? "stop"
        : pause && !isRecyclePauseDetail(pause) ? "pause" : decidedRestart() ? "restart_latch" : undefined;
      if (heldBy) {
        log("daemon.sweep_light.held", { phase: "posted-pass", head_sha: postedHead, reason: heldBy });
        continue;
      }
      try {
        await sweepLight(hold({ reviewOnly: true, scope: "posted-pass", postedHead }));
      } catch (error) {
        log("daemon.sweep_light.failed", { phase: "posted-pass", head_sha: postedHead, error: String((error as Error)?.message ?? error) });
      }
    }
  };
  const unwatch = watchPostedPasses((headSha) => {
    if (stopped) return;
    waiting.add(headSha);
    running ??= drain().finally(() => { running = undefined; });
  });
  return { stop: () => { stopped = true; unwatch(); }, settled: async () => { await running; } };
}

/** The newest triage PR this ledger saw opened for `feedbackId` (#10265); the guard's live read decides if it is still open. */
export function triagePrOpenedInLedger(lines: readonly string[] | undefined, feedbackId: string): number | undefined {
  const owned = `"task_id":"TRIAGE-${feedbackId}"`;
  for (let at = (lines?.length ?? 0) - 1; at >= 0; at -= 1) {
    const line = lines![at]!;
    if (!line.includes(owned) || !line.includes('"step":"pr.opened"')) continue;
    const number = /"pr_url":"[^"]*\/pull\/(\d+)"/.exec(line)?.[1];
    if (number !== undefined) return Number(number);
  }
  return undefined;
}

/** W1-T4416: a lane pool. Each task runs on its own lane; a lane that settles while a sibling is still
 *  in flight may take `refill`'s next task, appended to `tasks`. Resolves, never rejects, once every lane
 *  settles, with outcomes indexed like `tasks`. The first wave is invoked synchronously, as the batch was.
 *  Opt-in admission/onStarted callers receive a separate fault, after all actual workers drain. */
export type LanePoolOutcome<T, R> = {
  settled: PromiseSettledResult<R>[];
  fault?: { task: T; lane: number; phase: "admit" | "onStarted" | "refill"; reason: unknown };
  /** A caller phase failed, not a synthetic task/worker. Mutually exclusive with fault: first wins. */
  externalFault?: { phase: string; reason: unknown };
};

export type LanePoolControl<R = unknown, T = { id: string }> = {
  close?: (reason: unknown, phase?: string) => void;
  occupied?: ReadonlyMap<string | object, Promise<R>>;
  detach?: (isChild: (id: string) => boolean) => void;
  /** W1-T13695: set by the pool. The lanes below `laneCount` it is not running or deciding: each one past the first wave
   *  it never started, and each lane whose refill or re-admission took nothing; none once it settled, closed, detached
   *  or faulted. */
  unstarted?: (laneCount: number) => number[];
  /** W1-T13695: set by the pool. Offers one of those lanes a promised task, counted as a refill while `decide` resolves;
   *  the task starts through `admit` as a refill does. False, and `decide` is never called, for any other lane. */
  offer?: (lane: number, decide: () => Promise<T | undefined>, after?: (started: boolean) => void) => boolean;
  /** A refused admission may give its lane a promised re-decision. It passes through the refill gates;
   *  undefined retires the lane. */
  readmit?: (task: T, lane: number) => Promise<T | undefined> | undefined;
};

export function runLanePool<T extends { id: string }, R>(
  tasks: T[],
  run: (id: string, task: T) => Promise<R>,
  refill: (lane: number, finished: T, outcome: PromiseSettledResult<R>) => T | undefined | Promise<T | undefined>,
  lanes?: { inFlight: number },
  admit?: undefined,
): Promise<PromiseSettledResult<R>[]>;
export function runLanePool<T extends { id: string }, R>(
  tasks: T[],
  run: (id: string, task: T) => Promise<R>,
  refill: (lane: number, finished: T, outcome: PromiseSettledResult<R>) => T | undefined | Promise<T | undefined>,
  lanes: { inFlight: number } | undefined,
  admit: (task: T, lane: number, isRefill: boolean) => boolean,
  onStarted?: (task: T, lane: number, isRefill: boolean) => void,
): Promise<LanePoolOutcome<T, R>>;
export function runLanePool<T extends { id: string }, R>(
  tasks: T[],
  run: (id: string, task: T) => Promise<R>,
  refill: (lane: number, finished: T, outcome: PromiseSettledResult<R>) => T | undefined | Promise<T | undefined>,
  lanes: { inFlight: number } | undefined,
  admit: ((task: T, lane: number, isRefill: boolean) => boolean) | undefined,
  onStarted: (task: T, lane: number, isRefill: boolean) => void,
): Promise<LanePoolOutcome<T, R>>;
export function runLanePool<T extends { id: string }, R>(
  tasks: T[],
  run: (id: string, task: T) => Promise<R>,
  refill: (lane: number, finished: T, outcome: PromiseSettledResult<R>) => T | undefined | Promise<T | undefined>,
  lanes: { inFlight: number } | undefined,
  admit: ((task: T, lane: number, isRefill: boolean) => boolean) | undefined,
  onStarted: ((task: T, lane: number, isRefill: boolean) => void) | undefined,
  control: LanePoolControl<R, T>,
): Promise<LanePoolOutcome<T, R>>;
export function runLanePool<T extends { id: string }, R>(
  tasks: T[],
  run: (id: string, task: T) => Promise<R>,
  refill: (lane: number, finished: T, outcome: PromiseSettledResult<R>) => T | undefined | Promise<T | undefined>,
  // W1-T5343: a live view of the count, read by the phase ticker. Optional.
  lanes: { inFlight: number } = { inFlight: 0 },
  // Opt-in path: false starts no work; a throw closes starts and is returned separately from workers.
  admit?: (task: T, lane: number, isRefill: boolean) => boolean,
  // Synchronous, but only AFTER the pool owns the worker promise and its settlement handlers.
  onStarted?: (task: T, lane: number, isRefill: boolean) => void,
  // Installed synchronously, before the first wave. Closes starts, never cancels real workers.
  control?: LanePoolControl<R, T>,
): Promise<PromiseSettledResult<R>[] | LanePoolOutcome<T, R>> {
  if (admit || onStarted || control) {
    const initial = tasks.splice(0);
    const settled: PromiseSettledResult<R>[] = [];
    let fault: LanePoolOutcome<T, R>["fault"];
    let externalFault: LanePoolOutcome<T, R>["externalFault"];
    let active = 0, refilling = 0, initializing = true;
    const owned = new Map<number, string>();
    let detaching = false;
    let detachable: ((id: string) => boolean) | undefined;
    // W1-T13695: lanes past the first wave that an offer is deciding or started; `done` once the pool resolved.
    const grown = new Set<number>();
    const readmitting = new Set<number>();
    // A lane that ran and then took nothing (its refill or re-admission chose no task) is idle, not gone: a cycle can last
    // hours behind one long build, and a retired lane the pool never offered again stayed idle for the rest of it.
    const retired = new Set<number>();
    let done = false;
    return new Promise<LanePoolOutcome<T, R>>((resolve) => {
      const finishIfIdle = (): void => {
        if (!initializing && active === 0 && refilling === 0) {
          done = true;
          resolve({ settled, ...(fault ? { fault } : {}), ...(externalFault ? { externalFault } : {}) });
        }
      };
      const fail = (task: T, lane: number, phase: NonNullable<typeof fault>["phase"], reason: unknown): void => {
        // Presence, never truthiness of reason: undefined/null/false are still genuine thrown values.
        if (externalFault === undefined) fault ??= { task, lane, phase, reason };
        // Proposals are not workers. Retire their wait, but leave both late handlers attached below.
        refilling = 0;
        finishIfIdle();
      };
      if (control) control.close = (reason, phase = "external") => {
        if (fault === undefined) externalFault ??= { phase, reason };
        refilling = 0;
        finishIfIdle();
      };
      if (control) control.detach = (isChild) => {
        detachable = isChild;
        if ([...owned.values()].some((id) => !isChild(id))) return;
        detaching = true;
        refilling = 0;
        for (const [i, id] of owned) if (isChild(id)) {
          owned.delete(i);
          active--;
          lanes.inFlight--;
        }
        finishIfIdle();
      };
      const finish = (i: number, lane: number, outcome: PromiseSettledResult<R>): void => {
        if (!owned.delete(i)) return; // Released children settle on the next daemon.
        settled[i] = outcome;
        active--;
        lanes.inFlight--;
        if (detachable) control!.detach!(detachable);
        if (detaching || fault || externalFault || active + refilling === 0) return finishIfIdle();
        let next: T | undefined | Promise<T | undefined>;
        try { next = refill(lane, tasks[i], outcome); }
        catch (reason) { /* Retain the producer failure in the pool's first-fault envelope. */ return fail(tasks[i], lane, "refill", reason); }
        if (!(next instanceof Promise)) return take(lane, next, true);
        if (!fault && !externalFault) refilling++;
        // Keep the promised handoff: admission observes changes AFTER the producer resolves.
        void next.then(
          (value): PromiseSettledResult<T | undefined> => ({ status: "fulfilled", value }),
          (reason: unknown): PromiseSettledResult<T | undefined> => ({ status: "rejected", reason }),
        ).then((proposal) => {
          if (detaching || fault || externalFault) return; // no late start or decrement of the retired proposal count
          refilling--;
          if (proposal.status === "rejected") return fail(tasks[i], lane, "refill", proposal.reason);
          take(lane, proposal.value, true);
        });
        if (fault || externalFault) finishIfIdle();
      };
      const readmit = (lane: number, task: T): void => {
        const again = control?.readmit?.(task, lane);
        if (again === undefined) {
          retired.add(lane);
          return finishIfIdle();
        }
        readmitting.add(lane);
        refilling++;
        void again.then(
          (value): PromiseSettledResult<T | undefined> => ({ status: "fulfilled", value }),
          (reason: unknown): PromiseSettledResult<T | undefined> => ({ status: "rejected", reason }),
        ).then((proposal) => {
          if (detaching || fault || externalFault) return; // as a promised refill: no late start once starts closed
          readmitting.delete(lane);
          refilling--;
          if (proposal.status === "rejected") return fail(task, lane, "refill", proposal.reason);
          take(lane, proposal.value, true);
        });
      };
      const take = (lane: number, task: T | undefined, isRefill: boolean): void => {
        if (task === undefined && isRefill && !detaching && !fault && !externalFault) retired.add(lane);
        if (detaching || fault || externalFault || task === undefined) return finishIfIdle();
        const occupied = (control?.occupied?.get(task) ?? control?.occupied?.get(task.id));
        try { if (!occupied && admit && !admit(task, lane, isRefill)) return readmit(lane, task); }
        catch (reason) { /* Retain the admission failure in the pool's first-fault envelope. */ return fail(task, lane, "admit", reason); }
        if (fault || externalFault) return finishIfIdle();
        const i = tasks.push(task) - 1;
        retired.delete(lane);
        if (lane >= initial.length) grown.add(lane);
        active++;
        owned.set(i, task.id);
        lanes.inFlight++;
        // The executor invokes run synchronously and owns its promise (or synchronous rejection).
        // Attach settlement BEFORE another admission or any fallible onStarted bookkeeping.
        const worker = occupied ?? new Promise<R>((done) => done(run(task.id, task)));
        void worker.then(
          (value) => finish(i, lane, { status: "fulfilled", value }),
          (reason: unknown) => finish(i, lane, { status: "rejected", reason }),
        );
        try { onStarted?.(task, lane, isRefill); }
        catch (reason) { /* Retain telemetry failure after owning the actual worker. */ fail(task, lane, "onStarted", reason); }
      };
      if (control) control.unstarted = (laneCount) => {
        const free: number[] = [];
        if (done || initializing || detaching || fault || externalFault) return free;
        for (let lane = 0; lane < laneCount; lane++) {
          const neverStarted = lane >= initial.length && !grown.has(lane);
          if ((neverStarted || retired.has(lane)) && !readmitting.has(lane)) free.push(lane);
        }
        return free;
      };
      if (control) control.offer = (lane, decide, after) => {
        if (!control.unstarted!(lane + 1).includes(lane)) return false;
        retired.delete(lane);
        grown.add(lane);
        refilling++;
        void decide().then(
          (value): PromiseSettledResult<T | undefined> => ({ status: "fulfilled", value }),
          (reason: unknown): PromiseSettledResult<T | undefined> => ({ status: "rejected", reason }),
        ).then((proposal) => {
          if (detaching || fault || externalFault) return; // as a promised refill: no late start once starts closed
          refilling--;
          const before = active;
          if (proposal.status === "rejected") control.close!(proposal.reason, "lane-grow");
          else take(lane, proposal.value, true);
          const started = active > before;
          if (!started) grown.delete(lane);
          after?.(started);
        });
        return true;
      };
      for (let lane = 0; lane < initial.length && !fault && !externalFault; lane++) take(lane, initial[lane], false);
      initializing = false;
      finishIfIdle();
    });
  }
  // The unwired four-argument API and its refill-failure behaviour stay unchanged.
  const settled: PromiseSettledResult<R>[] = [];
  const firstWave = tasks.map((task, lane) => ({ lane, promise: run(task.id, task) }));
  let refilling = 0;
  return new Promise((resolve) => {
    if (tasks.length === 0) resolve(settled);
    const take = (lane: number, next: T | undefined): void => {
      if (next) {
        tasks.push(next);
        start(tasks.length - 1, lane, (async () => run(next.id, next))());
      }
      if (lanes.inFlight + refilling === 0) resolve(settled);
    };
    const start = (i: number, lane: number, p: Promise<R>): void => {
      lanes.inFlight++;
      p.then(
        (value): PromiseSettledResult<R> => ({ status: "fulfilled", value }),
        (reason: unknown): PromiseSettledResult<R> => ({ status: "rejected", reason }),
      ).then((outcome) => {
        settled[i] = outcome;
        lanes.inFlight--;
        const next = lanes.inFlight + refilling > 0 ? refill(lane, tasks[i], outcome) : undefined;
        if (!(next instanceof Promise)) return take(lane, next);
        refilling++;
        void next.catch(() => /* a failed refill ends only its own lane, as a held one does */ undefined).then((t) => {
          refilling--;
          take(lane, t);
        });
      });
    };
    firstWave.forEach(({ lane, promise }, i) => start(i, lane, promise));
  });
}

/**
 * W1-T15435: lifetime-pressure judging (a live-ledger read, filing history and an LLM judge per shard) runs detached,
 * and the daemon loop never waits for it. Awaited, it held one settle 1,742,843 ms and a selection phase 60 min on
 * 2026-11-30, while RESTART_REQUESTED and the freshness restart went unread until the next tick. A task already in a
 * running judgment stays pending and is sent by the first flush after that run settles. A failure is still reported.
 */
export function createDetachedLifetimePressure(
  hook: ((tasks: readonly Task[]) => Promise<void>) | undefined,
  log: (step: string, extra?: Record<string, unknown>) => void,
): {
  judging: ReadonlySet<string>;
  flush: (pending: Map<string, Task>) => Promise<void> | undefined;
  /** Settles once every judging started so far has settled (and reported its failure, if it threw). */
  settled: () => Promise<void>;
  /** Claims the one failed row of each judging still running and returns their task lists, one per invocation, for the
   *  stop bound to name; a judging claimed here writes no row of its own when it later rejects. */
  abandon: () => string[][];
} {
  const judging = new Set<string>();
  // W1-T15435 C4: one judging invocation writes at most one failed row. Its entry is the claim on that row, taken by
  // whichever comes first: its own rejection, or the stop bound naming it while it still runs.
  const running = new Map<Promise<void>, { tasks: readonly Task[]; reported: boolean; done: boolean }>();
  const flush = (pending: Map<string, Task>): Promise<void> | undefined => {
    if (pending.size === 0 || hook === undefined) return undefined;
    const tasks = [...pending.values()].filter((task) => !judging.has(task.id));
    if (tasks.length === 0) return undefined;
    for (const task of tasks) { pending.delete(task.id); judging.add(task.id); }
    const invocation = { tasks, reported: false, done: false };
    const run = (async () => {
      try {
        await hook(tasks);
      } catch (error) {
        if (invocation.reported) return;
        invocation.reported = true;
        try {
          log("dispatch.lifetime_pressure.failed", {
            tasks: tasks.map((task) => task.id),
            error: String((error as Error)?.message ?? error),
          });
        } catch {
          // A failed report cannot reach the loop: the judging is detached and its tasks are signaled again.
        }
      } finally {
        invocation.done = true;
        for (const task of tasks) judging.delete(task.id);
      }
    })();
    running.set(run, invocation);
    void run.finally(() => running.delete(run));
    return run;
  };
  const settled = async (): Promise<void> => { while (running.size > 0) await Promise.all([...running.keys()]); };
  const abandon = (): string[][] => {
    const named: string[][] = [];
    for (const invocation of running.values()) {
      if (invocation.reported || invocation.done) continue;
      invocation.reported = true;
      named.push(invocation.tasks.map((task) => task.id));
    }
    return named;
  };
  return { judging, flush, settled, abandon };
}

/** `hostMemoryReadAtMs` (W1-T17054): the host's own memory refused the build, on a reading taken then. Absent: the
 *  container, the CPU or a reservation did. */
type HostHeadroomGate = { reason: string; evidence: Record<string, unknown>; hostMemoryReadAtMs?: number };

/** W1-T17054 — the idle causes that hold a lane for something other than memory: while one does, no build waits on it. */
const NOT_WAITING_ON_MEMORY: ReadonlySet<IdleLaneCause> = new Set<IdleLaneCause>(["wip_limit", "pause", "operator_pause",
  "recycle_drain", "freshness_drain", "phase_bound", "boot_gate", "restart", "selection_empty"]);

function hostHeadroomGate(verdict: DispatchGovernorVerdict | undefined, nowMs: number): HostHeadroomGate | undefined {
  if (verdict?.kind === "memory" && verdict.result.tier !== "yield-to-repair" &&
    verdict.result.observedAvailableMib < verdict.result.floorMib) {
    const { observedAvailableMib, hostAvailableMib, floorMib, binding, tier } = verdict.result;
    return { reason: "daemon.memory_governor", evidence: { observedAvailableMib, hostAvailableMib, floorMib, binding, tier },
      ...(binding === "container" ? {} : { hostMemoryReadAtMs: nowMs }) };
  }
  const pressure = verdict?.kind === "queue" && verdict.result.measuredBound === 0 ? verdict.result.pressure : undefined;
  if (pressure) {
    const { tier, binding, availableMib, floorMib, hostAvailableMib } = pressure;
    return { reason: "daemon.queue_governor (memory pressure)", evidence: { tier, binding, availableMib, floorMib, hostAvailableMib },
      ...(binding === "container" ? {} : { hostMemoryReadAtMs: nowMs }) };
  }
  return undefined;
}

/** W1-T12057: appends one `github.pace.loop_wait` row for each wait the gh pacer or the read cadence
 *  slept on this loop since the previous tick. The transport's buffer is empty afterwards. */
export function drainGhPaceLoopWaits(log: (step: string, extra?: Record<string, unknown>) => void): void {
  for (const { step, ...row } of takeGhPaceLoopWaits()) log(step, row);
}

/** W1-T18813: the ledger text and rows a daemon boot reads. `history` is the live text until the archives are read too. */
interface BootLedgerReads {
  live: readonly string[]; history: readonly string[];
  liveRows: readonly Record<string, unknown>[]; archivedStarts: readonly Record<string, unknown>[]; stoppedCycleRows: readonly Record<string, unknown>[];
}

/** With no lines every part is empty, which is also how the boot lets go of them. */
function bootLedgerReads(live: readonly string[] = []): BootLedgerReads {
  return { live, history: live, liveRows: restartCycleLedgerRows(live).rows, archivedStarts: [], stoppedCycleRows: [] };
}

/** W1-T18933: a waiting async function keeps every named argument it was called with, even one it has since replaced. So
 *  the arguments arrive in a list that is emptied, and only the loop's own current plan stays in memory. */
export async function runDaemon(...args: [plan: Plan, deps: DaemonDeps, opts?: DaemonOpts]): Promise<DaemonSummary> {
  let [plan, deps, opts = {}] = args;
  args.splice(0);
  openDirectMergeAdmissions();
  // Pending cycle consumers share one tick read, including failures and freshness scoring.
  const ledgerReader = deps.readLedgerLines;
  let tickLedgerActive = false;
  let tickLedger: { lines: readonly string[] } | { error: unknown } | undefined;
  if (ledgerReader) deps = new Proxy(deps, {
    get(target, property, receiver) {
      if (property !== "readLedgerLines") return Reflect.get(target, property, receiver);
      return () => {
        if (!tickLedgerActive) return ledgerReader();
        if (tickLedger === undefined) {
          try { tickLedger = { lines: ledgerReader() }; }
          catch (reason) { tickLedger = { error: reason }; }
        }
        if ("error" in tickLedger) throw tickLedger.error;
        return tickLedger.lines;
      };
    },
  });
  // The CLI already binds the inbox's repository and ledger to the live daemon target.
  const inbox = deps.inboxResponder;
  const repository = inbox?.scope?.repository;
  const hostHeadroom = inbox && repository && ledgerReader
    ? createHostHeadroomPage({ repository, ledgerPath: inbox.ledgerPath, clock: clockFromDateFn(deps.now) }, deps.hostHeadroomPage)
    : undefined;
  const closedDependencies = inbox && repository
    ? createClosedDependencyNotice({ repository, ledgerPath: inbox.ledgerPath, clock: clockFromDateFn(deps.now) },
      { readHistory: () => readClosedDependencyRows(dirname(inbox.ledgerPath)), ...deps.closedDependencyNotice })
    : undefined;
  const alertPoll = deps.alertPoll ?? installedAlertPoll;
  // One attempt holds the interval; the ledger is read once per process; no poll due means no promise and no yield.
  let alertPollAttemptIso: string | undefined;
  let alertPollLedgerRead = false;
  const alertPollFailed = (error: unknown): void => {
    log(ALERT_POLL_STEP, { repo: repository, state: "failed", error: String((error as Error)?.message ?? error) });
  };
  const pollAlertsWhenDue = (minIntervalMinutes = ALERT_POLL_MIN_INTERVAL_MINUTES): Promise<void> | undefined => {
    if (!alertPoll || !inbox || !repository) return undefined;
    try {
      const now = clockFromDateFn(deps.now).date();
      if (!alertPollLedgerRead) {
        alertPollAttemptIso ??= lastAlertPollIso(deps.readLedgerLines?.() ?? [], repository);
        alertPollLedgerRead = true;
      }
      const decision = decideAlertPoll({
        enabled: true,
        idle: true,
        now,
        lastPollIso: alertPollAttemptIso,
        minIntervalMinutes,
      });
      if (!decision.fire) return undefined;
      alertPollAttemptIso = now.toISOString();
      return alertPoll({ repository, ledgerPath: inbox.ledgerPath, inboxStateDir: dirname(inbox.threadStorePath) })
        .then((report) => { log(ALERT_POLL_STEP, { repo: repository, ...report }); }, alertPollFailed);
    } catch (error) {
      log(ALERT_POLL_STEP, { repo: repository, state: "failed", error: String((error as Error)?.message ?? error) });
      return undefined;
    }
  };
  let drainedQueueSignature: string | undefined;
  const logDrainedQueue = (row: Record<string, unknown>): void => {
    const signature = JSON.stringify(row);
    if (signature === drainedQueueSignature) return;
    drainedQueueSignature = signature;
    log("product_plan.drained_queue", { ...row, dispatchable: 0, open_prs: deps.confirmedOpenPrCount?.() ?? null });
  };
  /**
   * Called with no task left to start. Holds the idle exit while its plan run is live; `dueAtMs` is a run only the clock holds.
   * W1-T17979: open pull requests do not stop it. One that waits for a person held a product's planner for a day, and a
   * plan asked for only after the last merge leaves the product idle for the whole time the plan takes.
   */
  const planDrainedQueue = async (planned: Plan, isMerged: MergedSet, admissionHold: () => string | undefined): Promise<{ hold: boolean; dueAtMs?: number }> => {
    try {
      // An unknown PR board or merge credit is not a drained queue.
      if (deps.confirmedOpenPrCount?.() === undefined || deps.pendingKicks?.().length || deps.pendingPrActions?.().length) return { hold: false };
      if (planned.tasks.some((task) => deps.isCreditIndeterminate?.(task.id))) return { hold: false };
      const merged = planned.tasks.filter((task) => isMerged(task.id)).map(({ id, title }) => ({ id, title }));
      const { hold, repeat, dueAtMs, ...row } = await deps.drainedQueuePlan!({ merged, openPrTitles: deps.openPrTitles, admissionHold });
      if (repeat) drainedQueueSignature = JSON.stringify(row);
      else logDrainedQueue(row);
      return { hold, ...(dueAtMs !== undefined ? { dueAtMs } : {}) };
    } catch (error) {
      logDrainedQueue({ instance: deps.targetRepo, outcome: "refused", reason: String((error as Error)?.message ?? error) });
      return { hold: false };
    }
  };
  /** The last tick on which a process this daemon started still ran. Its owner writes the result just after it ends. */
  let startedProcessTick: number | undefined;
  const startedProcess = (): string | undefined => {
    const name = deps.startedProcessStillRunning?.();
    if (name !== undefined) startedProcessTick = ticks;
    else if (startedProcessTick !== undefined && startedProcessTick === ticks - 1) return "process_just_ended";
    return name && `process:${name}`;
  };
  /** The last tick that found every condition to park met but one that needs a second look. */
  let parkConfirmedTick: number | undefined;
  let staysUpSignature: string | undefined;
  const idleStretch = (use: (watch: IdleStaysUpWatch) => void): void => {
    try {
      if (deps.idleStaysUp) use(deps.idleStaysUp);
    } catch (e) {
      log("daemon.idle_stays_up.failed", { reason: String((e as Error)?.message ?? e) });
    }
  };
  /** An idle daemon that stays up says why, once per reason: 0 parks on six daemons had left no row to explain it. */
  const staysUp = (reason: string, taskId?: string): void => {
    // A task that can start and does not is the no-start page's subject (W1-T14608).
    if (taskId === undefined) idleStretch((watch) => watch.staysUp(reason));
    else idleStretch((watch) => watch.ended());
    const signature = `${reason} ${taskId ?? ""}`;
    if (signature === staysUpSignature) return;
    staysUpSignature = signature;
    log("daemon.idle_starved.stays_up", { repo: deps.targetRepo, reason, ...(taskId !== undefined ? { task: taskId } : {}) });
  };
  /** Gardens, inbox drafts and detached actions belong to this process, so a live one keeps it up. */
  const workInThisProcess = (): string | undefined => {
    if (sweepLiveness.inFlight) return "pass_running";
    const unit = pauseInFlightCensus().units[0];
    if (unit !== undefined) return `running:${unit.kind}`;
    if (inboxDraftBatchesInFlight() > 0) return "running:inbox-draft";
    const busy = { "pr-action": prActionPumpRef, "improvement-action": improvementActionPumpRef, "plain-backfill": plainBackfill,
      "recommendation-backfill": recommendationBackfill, "inbox-responder": inboxResponder };
    const pump = Object.entries(busy).find(([, ref]) => ref?.isBusy())?.[0];
    return pump && `running:${pump}`;
  };
  /** What an operator or the Console left for this daemon and it has not taken yet. */
  const workWaitingOnDisk = (): string | undefined => {
    if (deps.confirmedOpenPrCount?.() !== 0) return "open_pull_request";
    if (deps.approvalJobsWaiting?.()) return "approval_waiting";
    return deps.pendingKicks?.().length || deps.pendingPrActions?.().length ? "request_waiting" : undefined;
  };
  /**
   * What the tasks this tick declined leave a parked daemon to wait for. The selector's own answer decides: one failed build or
   * one task only a person may push kept an idle console daemon up for hours, because a second, weaker check called it work.
   */
  const parkedTaskWait = (planned: Plan, isMerged: MergedSet, released: ReadonlySet<string>, declined: Record<DispatchFilterReason, string[]>,
    circuitBroken: readonly string[]): { startable?: string; wakeAtMs: number; awaitsEvidence: boolean } => {
    const now = daemonClock.now();
    const outside = new Set([...declined["operator-build"], ...declined["verify-not-auto"], ...declined["status-done-without-credit"],
      ...declined["held-pre-dispatch-refusal"], ...circuitBroken,
      ...declined["continued-this-pass"].filter((id) => !pendingMergedCredit.has(id) && !parkedBlockers.has(id))]);
    const blocked = new Set(declined.blocked);
    const leftoverBranch = new Set(declined["run-branch-already-pushed"]);
    let wakeAtMs = Infinity;
    let awaitsEvidence = false;
    for (const task of planned.tasks) {
      if (!taskTargetsRepo(task.repo, deps.targetRepo)) continue; // dispatch refuses it here too
      if (deps.isCreditIndeterminate!(task.id)) throw new Error(`credit unreadable: ${task.id}`);
      if (isMerged(task.id)) continue;
      try {
        assertRunnable(planned, task, (dep) => isMerged(dep.id), released, deps.taskInputAnswer);
      } catch (e) {
        if (e instanceof TaskAdmissionError) continue;
        throw e;
      }
      if (outside.has(task.id)) continue;
      if (leftoverBranch.has(task.id)) {
        wakeAtMs = Math.min(wakeAtMs, now + PARK_RECHECK_MS);
        awaitsEvidence = true; // W1-T18628: this tick's own pass may have just proved the branch has no pull request
        continue;
      }
      if (!blocked.has(task.id)) return { startable: task.id, wakeAtMs, awaitsEvidence };
      const claim = claimHeldDeferrals.get(task.id);
      const transientAt = environmentalBlocksThisRun.get(task.id);
      const dated = unmetTaskPrecondition({ ...task, precondition: undefined }, { clock: daemonClock, inputAnswer: deps.taskInputAnswer });
      if (deps.isIndependentFailureBlocked?.(task.id)) {
        const retryAtMs = deps.independentFailureRetryAtMs?.(task.id);
        if (retryAtMs !== undefined && retryAtMs > now) wakeAtMs = Math.min(wakeAtMs, retryAtMs);
        else awaitsEvidence = true;
      } else if (claim !== undefined) wakeAtMs = Math.min(wakeAtMs, claim.untilMs);
      else if (transientAt !== undefined) wakeAtMs = Math.min(wakeAtMs, transientAt + ENVIRONMENTAL_BLOCK_COOLDOWN_MS);
      else if (dated?.reason === "not-before") wakeAtMs = Math.min(wakeAtMs, Date.parse(dated.not_before));
      else if (task.precondition !== undefined) wakeAtMs = Math.min(wakeAtMs, now + PARK_RECHECK_MS);
      // The ledger released this one; only this process still holds it, so a new process can start it.
      else if (independentFailureBlocksThisRun.has(task.id)) wakeAtMs = Math.min(wakeAtMs, now + 2 * PARK_MIN_WAIT_MS);
      else return { startable: task.id, wakeAtMs, awaitsEvidence };
    }
    return { wakeAtMs, awaitsEvidence };
  };
  let headroomTick = 0;
  let lastHeadroomTick = 0;
  let headroomRecovery: Promise<void> | undefined;
  let headroomObservation: Promise<void> | undefined;
  // W1-T18130: the page being filed. No tick, pass or exit waits for it: its judge worker waits for host memory, the very
  // thing the page reports short. On 2026-12-23 a tick that did wait swept no pull request and read no restart for over 30 min.
  let headroomDelivery: Promise<void> | undefined;
  const headroomFailure = (error: unknown): void => {
    try { deps.log?.("daemon.escalation.failed", { reason: "host headroom", error: String(error) }); }
    catch (reason) { detachedReportingFaults.push({ phase: "report.host_headroom", reason: reason }); }
  };
  const trackHeadroomRecovery = (work: Promise<void> | undefined): void => {
    headroomRecovery = work?.catch(headroomFailure).finally(() => { headroomRecovery = undefined; });
  };
  // W1-T17045: no tick or exit waits on this read, which held a booted daemon's loop for up to half an hour. The close of
  // a page left open by an earlier process is followed as any other recovery.
  const loadHeadroomHistory = (at: number): void => {
    void hostHeadroom?.load(at)?.then(({ closing }) => { if (closing) trackHeadroomRecovery(closing); }, headroomFailure);
  };
  const scanHeadroomRecovery = (): void => {
    if (!hostHeadroom || !hostHeadroom.armed() || headroomObservation || headroomDelivery || headroomRecovery || !ledgerReader) return;
    try {
      const rows = ledgerReader().filter(line => line.includes('"run.start"')).flatMap(line => {
        const row = ledgerRow(line);
        return row ? [row] : [];
      });
      trackHeadroomRecovery(hostHeadroom.recover(rows));
    } catch (error) {
      const reason = String(error);
      headroomFailure(reason);
    }
  };
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  // W1-T15455: the work host's fix-child precedence check decides on this cadence from the first sweep on.
  recordDaemonPrecedenceCadence(pollIntervalMs);
  // W1-T1044: see DaemonOpts.sweepWallClockBoundMs's own doc — POLICY DATA (rule 2), threaded
  // by the real `rmd daemon` entry, defaulted here for a direct/test caller that omits it.
  const sweepWallClockBoundMs = opts.sweepWallClockBoundMs ?? DEFAULT_SWEEP_WALL_CLOCK_BOUND_MS;
  const freshnessMinLifetimeMs = opts.freshnessMinLifetimeMs ?? FRESHNESS_MIN_LIFETIME_MS;
  const freshnessThreshold = opts.freshnessScoreLimit === undefined ? DEPLOY_RESTART_SCORE_THRESHOLD
    : { value: opts.freshnessScoreLimit, reason: "plan/policy.yaml freshnessRestart.scoreLimit" };
  const freshnessStalenessHorizonMs = opts.freshnessStalenessHorizonMs ?? DEPLOY_RESTART_RATE_CEILING_MS;
  const freshnessQuietWindow = opts.freshnessQuietWindowMs === undefined ? FRESHNESS_COALESCE_WINDOW_MS
    : { value: opts.freshnessQuietWindowMs, reason: "plan/policy.yaml freshnessRestart.quietWindowMs" };
  const freshnessLikelyFraction = opts.freshnessLikelyFraction ?? FRESHNESS_LIKELY_FRACTION;
  const freshnessMaxDrainWaitMs = opts.freshnessMaxDrainWaitMs ?? FRESHNESS_MAX_DRAIN_WAIT_MS;
  const caps = {
    minLifetimeMs: opts.freshnessRestartCaps?.minLifetimeMs ?? DEFAULT_RESTART_BOUND_CAPS.minLifetimeMs,
    scoreLimit: opts.freshnessRestartCaps?.scoreLimit ?? DEFAULT_RESTART_BOUND_CAPS.scoreLimit,
    loopOnlyHorizonMs: opts.freshnessRestartCaps?.loopOnlyHorizonMs ?? DEFAULT_RESTART_BOUND_CAPS.loopOnlyHorizonMs,
  };
  // W1-T14663: the hold, the score limit and the horizons above are the FALLBACK. Once enough of this daemon's own
  // restart cycles are measured for the kind the next restart will be, `restartBounds` derives them from that cost.
  const measuredCycleRows: Array<Record<string, unknown>> = [];
  let boundsMemo: { rows: number; handsOff: boolean; bounds: RestartBounds } | undefined;
  const restartBounds = (): RestartBounds => {
    const handsOff = deps.handoff?.enabled() === true;
    if (boundsMemo?.rows === measuredCycleRows.length && boundsMemo.handsOff === handsOff) return boundsMemo.bounds;
    const bounds = deriveRestartBounds({ cycles: measuredRestarts(measuredCycleRows), handsOff, caps, fallback: {
      minLifetimeMs: freshnessMinLifetimeMs, threshold: freshnessThreshold, stalenessHorizonMs: freshnessStalenessHorizonMs,
      ...(opts.freshnessLoopOnlyHorizonMs === undefined ? {} : { loopOnlyHorizonMs: opts.freshnessLoopOnlyHorizonMs }) } });
    if (bounds.source === "measured") {
      // The judge can lift a cap to a fixed value or the reviewer horizon. Loaded row maxima are independent.
      bounds.minLifetimeMs = Math.min(bounds.minLifetimeMs, caps.minLifetimeMs);
      bounds.threshold.value = Math.min(bounds.threshold.value, caps.scoreLimit);
      bounds.stalenessHorizonMs = Math.min(bounds.stalenessHorizonMs, caps.minLifetimeMs);
      if (bounds.loopOnlyHorizonMs !== undefined) {
        bounds.loopOnlyHorizonMs = Math.min(bounds.loopOnlyHorizonMs, caps.loopOnlyHorizonMs);
        bounds.stalenessHorizonMs = Math.min(bounds.stalenessHorizonMs, bounds.loopOnlyHorizonMs);
      }
    }
    boundsMemo = { rows: measuredCycleRows.length, handsOff, bounds };
    return bounds;
  };
  const sweepBound: SweepBoundLearner = { fallbackMs: sweepWallClockBoundMs, settledMs: [] }; // W1-T9563, seeded at boot
  // One mutable ref for when a full pass last actually ran, shared by every call site below — see {@link
  // SweepRetrigger} for why a shared reference, not a fresh object per site, is load-bearing. It starts undefined so
  // the first pass of this process's life runs unconditionally (W1-T1272). One liveness flag for this daemon's whole
  // life, shared by every route; per-process scope is the correct scope (W1-T2582).
  const sweepLiveness: SweepLiveness = { inFlight: false };
  // W1-T4998 — the tick's full pass runs in the BACKGROUND, so admission never waits behind it (a pass
  // measured 12.5 min on 2026-09-30). `backgroundSweep` is the outstanding `runGatedSweep` call, cleared
  // the moment it returns; each completed pass is queued once and consumed, in order, by the next tick.
  let backgroundSweep: Promise<void> | undefined;
  let repositoryMaintenanceTimer: ReturnType<typeof setInterval> | undefined;
  let dueRungsTimer: ReturnType<typeof setInterval> | undefined;
  let logRequestsTimer: ReturnType<typeof setInterval> | undefined;
  let dueRungsStopped = false;
  let repositoryMaintenanceStopped = false;
  let repositoryMaintenanceQueueBusy = false;
  let repositoryMaintenanceLaneCount = () => 0;
  // W1-T4945 — this lifetime's freshness pressure, and when it first read stale; see `decideFreshness`.
  let freshnessPressure: DeployRestartPressureState = { total: 0, scoredShas: [] };
  let staleSinceMs: number | undefined;
  // W1-T12230: when this lifetime first read each commit of a stale advance, by sha.
  const changeFirstReadMs = new Map<string, number>();
  // W1-T15462: when this lifetime itself first read each commit behind origin, by sha. Never the earlier start a
  // live-edit restore carries (heldSinceMs dates the restart pressure above, not when this commit was first seen), so a
  // fix's blocked rows run from its own first stale reading.
  const changeOwnFirstReadMs = new Map<string, number>();
  let lastAdvanceSha: string | undefined;
  let lastAdvanceAtMs: number | undefined;
  let advancesCoalesced = 0;
  let freshnessHeld = false;
  const dirtyBlockedShas = new Set<string>();
  const completedSweeps: Array<{ outcome: SweepCycleOutcome | undefined; durationMs: number }> = [];
  let latestSweepOutcome: SweepCycleOutcome | undefined;
  let staleReviewerAction: StaleReviewerRecurrenceAction = { kind: "silent" };
  const sweepRetriggerState: { lastRunAtMs: number | undefined } = { lastRunAtMs: undefined };
  const sweepRetrigger: SweepRetrigger = {
    sweepWallClockBoundMs: sweepBound,
    intervalMs: opts.sweepRetriggerIntervalMs ?? DEFAULT_SWEEP_RETRIGGER_INTERVAL_MS,
    state: sweepRetriggerState,
    liveness: sweepLiveness,
    latchedAdmission: () => latchedAdmission(),
    recycleWaitAdmission: () => recycleWait(),
    restartDecided: () => sweepStopsForRestart(),
    slot: {
      busy: () => backgroundSweep !== undefined || sweepLiveness.inFlight,
      adopt: (started) => {
        const startedAtMs = daemonClock.now();
        const pass = started.then((outcome) => {
          completedSweeps.push({ outcome, durationMs: Math.max(0, daemonClock.now() - startedAtMs) });
          if (backgroundSweep === pass) backgroundSweep = undefined;
          openBootGate("first_pass");
        });
        backgroundSweep = pass;
      },
    },
  };
  const emitLog: (step: string, extra?: Record<string, unknown>) => void = deps.log ?? (() => {});
  const timingSink = opts.selectionTiming === false ? undefined : deps.log && emitLog;
  const selectionTimingClock = clockFromMillisFn(deps.selectionTimingNow);
  type SettlementReporting = {
    report: typeof emitLog;
    faults: Array<{ phase: string; reason: unknown }>;
  };
  const reportingFaultDetail = (reason: unknown): string => {
    if (reason === null) return "null";
    if (typeof reason !== "object" && typeof reason !== "function") return String(reason);
    try {
      // Do not invoke a thrown object's message getter or custom string conversion.
      const message = Object.getOwnPropertyDescriptor(reason, "message");
      return message && "value" in message && typeof message.value === "string"
        ? message.value : "[non-string reporting failure]";
    } catch {
      // The original reason stays in the named reporting-fault channel; detail is explicitly unknown.
      return "[uninspectable reporting failure]";
    }
  };
  // W1-T4837: idle build-lane minute accounting. The daemon's own log stream is observed rather than a flag
  // threaded through every decline, so a hold written by any layer names the cause of the tick it lands in.
  const idleLaneClock = clockFromDateFn(deps.now);
  let idleLaneAccount = newIdleLaneAccount(idleLaneClock.now());
  let idleLaneTickCause: IdleLaneCause | undefined;
  let idleLaneTickHold: IdleLaneHold | undefined;
  let idleLaneDispatchable = 0;
  let idleLaneBusyLanes = 0;
  let idleLaneFreshnessDrain = false;
  // Use the same capacity for admission and idle accounting, including when the learned CPU bound grows the pool.
  let laneCount = Math.max(1, opts.laneCount ?? 1);
  let livenessPulse: ReturnType<typeof startLivenessPulse> | undefined;
  // W1-T17054: what re-reviews yield to. A runnable build that host memory refused is recorded each time a decision
  // refuses it; the same count of runnable builds feeds the headroom page, so the two never disagree about what waits.
  let buildHeldTick = 0;
  const countHeldBuilds = (gate: HostHeadroomGate, waiting: () => number | Promise<number>): number | Promise<number> => {
    const note = (runnable: number): number => {
      if (gate.hostMemoryReadAtMs === undefined || runnable <= 0) clearBuildHeldForHostMemory();
      else {
        buildHeldTick = headroomTick;
        noteBuildHeldForHostMemory(gate.hostMemoryReadAtMs, daemonClock.now());
      }
      return runnable;
    };
    const counted = waiting();
    return typeof counted === "number" ? note(counted) : counted.then(note);
  };
  const observeHostHeadroom = (gate: HostHeadroomGate, occupied: number, waiting: () => number | Promise<number>): Promise<void> | undefined => {
    if (gate.hostMemoryReadAtMs === undefined || occupied >= laneCount) clearBuildHeldForHostMemory();
    if (occupied >= laneCount) return undefined;
    if (!hostHeadroom || headroomObservation || headroomDelivery) {
      // No page to feed now: the hold is recorded all the same, and only an asynchronous count is awaited.
      if (gate.hostMemoryReadAtMs === undefined) return undefined;
      try {
        const counted = countHeldBuilds(gate, waiting);
        return typeof counted === "number" ? undefined : counted.then(() => {}, headroomFailure);
      } catch (error) {
        const reason = String(error);
        headroomFailure(reason);
        return undefined;
      }
    }
    const at = idleLaneClock.now();
    const freeLanes = laneCount - occupied;
    lastHeadroomTick = headroomTick;
    headroomObservation = (async () => {
      const dispatchable = await countHeldBuilds(gate, waiting);
      if (dispatchable > 0 && !hostHeadroom.loaded()) {
        hostHeadroom.hold(at);
        loadHeadroomHistory(at);
        return;
      }
      const { delivering } = await hostHeadroom.observe(at, { ...gate, freeLanes, dispatchable });
      headroomDelivery = delivering?.catch(headroomFailure).finally(() => { headroomDelivery = undefined; });
    })().catch(headroomFailure).finally(() => { headroomObservation = undefined; });
    return headroomObservation;
  };
  // W1-T13354: a decision that holds a free lane for anything but headroom ends the hold, so two short dips around
  // another hold in one pool are two holds. A build start since the hold began is read first, as its recovery. The
  // scan skips while an observation or recovery is in flight, so the end waits for it: ending at once lost the start.
  const interruptHostHeadroom = (): void => {
    clearBuildHeldForHostMemory();
    if (hostHeadroom === undefined) return;
    const at = idleLaneClock.now();
    const end = (): void => {
      const busy = headroomObservation ?? headroomDelivery ?? headroomRecovery;
      if (busy) { void busy.then(end); return; }
      scanHeadroomRecovery();
      hostHeadroom.interrupt(at);
    };
    end();
  };
  // W1-T14608: the no-start watch. Unwired, it does not exist: no ledger read, no predicate, no row.
  let parkHistoryLines: readonly string[] = []; // W1-T18392: parks and boots of the last week, read with the restart history
  const noStart = deps.onNoTaskStarted === undefined ? undefined : {
    lastStartMs: undefined as number | undefined, parkedMs: 0, ticks: 0, paged: false, bound: undefined as NoTaskStartedBound | undefined,
    lastStep: undefined as string | undefined,
    tick: undefined as { started: boolean; inFlight: number; admission: ReturnType<NonNullable<DaemonDeps["readQueueAdmission"]>>;
      plan: Plan; isMerged: MergedSet; released?: ReadonlySet<string> } | undefined,
  };
  const noteLog: typeof emitLog = (step, fields) => {
    if (noStart !== undefined && step !== "daemon.tick" && step !== "daemon.cycle_phases" && !step.startsWith("dispatch.no_start.")) noStart.lastStep = step;
    const cause = idleLaneCauseForStep(step, fields);
    if (cause !== undefined) {
      if (NOT_WAITING_ON_MEMORY.has(cause)) clearBuildHeldForHostMemory();
      idleLaneTickCause = cause;
      idleLaneTickHold = cause === "pause" || cause === "operator_pause" || cause === "recycle_drain"
        ? pauseHoldRecord(fields) : cause === "memory" || fields?.reason === "lane target" ? {
          reason: step === "daemon.queue_governor"
            ? `${fields?.pressure_tier} (${fields?.pressure_binding}): ${fields?.pressure_available_mib} MiB available, floor ${fields?.pressure_floor_mib} MiB`
            : String(fields?.reason),
        } : undefined;
    }
    if (idleLaneTickHold === undefined && (cause === undefined || cause === "selection_empty")) {
      idleLaneTickHold = selectionHoldForStep(step, fields);
    }
    livenessPulse?.note(step);
  };
  // W1-T8235: the hold behind a pause-type cause as the PAUSE flag recorded it. The flag carries a setter pid and a
  // session id; it records no actor yet (W1-T7839 adds verified actor evidence), so none is invented here.
  const pauseHoldRecord = (fields: Record<string, unknown> | undefined): IdleLaneHold => {
    const detail = fields?.detail ?? fields?.reason;
    const owner = deps.checkPauseHold?.()?.owner;
    return {
      ...(typeof detail === "string" ? { reason: detail } : owner?.reason !== undefined ? { reason: owner.reason } : {}),
      ...(owner ? { pid: owner.pid } : {}),
      ...(owner?.sessionId !== undefined ? { session_id: owner.sessionId } : {}),
    };
  };
  const resetIdleLaneTick = (): void => {
    idleLaneTickCause = undefined;
    idleLaneTickHold = undefined;
  };
  // Keep the union ordered by time. Profile messages can arrive after recovery and out of order.
  const stallIntervals: Array<{ startMs: number; endMs: number }> = [];
  const discardStallsBefore = (startMs: number): void => {
    let expired = 0;
    while (expired < stallIntervals.length && stallIntervals[expired]!.endMs <= startMs) expired++;
    if (expired > 0) stallIntervals.splice(0, expired);
  };
  const log: StallLog = (step, fields, recoveredAtMs) => {
    noteLog(step, fields);
    emitLog(step, fields);
    if (step === "daemon.alive") scanHeadroomRecovery();
    if (step === "daemon.freshness_drain.started") setIdleLaneFreshnessDrain(true);
    if (step === "daemon.freshness_exit") setIdleLaneFreshnessDrain(false);
    if (step !== DAEMON_LOOP_STALL_STEPS.profile) return;
    const lagMs = fields?.lag_ms;
    if (typeof lagMs !== "number" || !Number.isFinite(lagMs) || lagMs <= 0) return;
    const nowMs = idleLaneClock.now();
    const oldestMs = nowMs - Math.max(freshnessMinLifetimeMs, restartBounds().minLifetimeMs);
    discardStallsBefore(oldestMs);
    let endMs = recoveredAtMs !== undefined && Number.isFinite(recoveredAtMs) ? recoveredAtMs : nowMs;
    if (endMs <= oldestMs) return;
    let startMs = Math.max(oldestMs, endMs - lagMs);
    const first = stallIntervals.findLastIndex((interval) => interval.endMs < startMs) + 1;
    let after = first;
    while (after < stallIntervals.length && stallIntervals[after]!.startMs <= endMs) {
      const interval = stallIntervals[after++]!;
      startMs = Math.min(startMs, interval.startMs);
      endMs = Math.max(endMs, interval.endMs);
    }
    stallIntervals.splice(first, after - first, { startMs, endMs });
  };
  const createSettlementReporting = (): SettlementReporting => {
    const faults: SettlementReporting["faults"] = [];
    return { faults, report: (step, fields) => {
      noteLog(step, fields);
      try { emitLog(step, fields); }
      catch (reason) { faults.push({ phase: `report.${step}`, reason: reason }); }
    } };
  };
  // One sample per tick outcome: what the lanes are doing and why they are not doing more. `dispatchable`
  // is refreshed only on ticks that ran selection; a tick that never reached selection (a pause) reuses the
  // last known count rather than guessing. One `lane.idle_summary` row per window.
  const sampleIdleLane = (busyLanes: number, selectionRan: boolean, dispatchable?: number, closeWindow = true): void => {
    idleLaneBusyLanes = busyLanes;
    if (dispatchable !== undefined) idleLaneDispatchable = dispatchable;
    const atMs = idleLaneClock.now();
    const before = idleLaneAccount.state;
    idleLaneAccount = accountIdleLaneMinutes(idleLaneAccount, {
      atMs,
      busyLanes,
      dispatchable: idleLaneDispatchable,
      cause: idleLaneTickCause,
      freshnessDrain: idleLaneFreshnessDrain,
      selectionRan,
      capacity: laneCount,
      ...(idleLaneTickHold ? { hold: idleLaneTickHold } : {}),
    });
    // W1-T8235: one row when the (cause, idle slots, hold) triple changes, never one per tick.
    const after = idleLaneAccount.state;
    if (idleLaneStateChanged(before, after)) {
      emitLog("lane.idle_changed", {
        at_ms: atMs,
        checkpoint: true,
        cause: after.cause,
        idle_slots: after.idleSlots,
        capacity: laneCount,
        dispatchable: after.dispatchable,
        hold: after.hold,
        // W1-T11139: the charged, unsummarized window rides the checkpoint, so a kill loses none of it.
        open_window: idleLaneOpenWindowRow(idleLaneAccount),
      });
    }
    if (closeWindow && atMs - idleLaneAccount.windowStartMs >= IDLE_LANE_SUMMARY_WINDOW_MS) {
      emitLog("lane.idle_summary", { ...summarizeIdleLaneAccount(idleLaneAccount, atMs) });
      idleLaneAccount = rollIdleLaneWindow(idleLaneAccount, atMs);
    }
  };
  const setIdleLaneFreshnessDrain = (active: boolean): void => {
    if (idleLaneFreshnessDrain === active) return;
    idleLaneFreshnessDrain = active;
    sampleIdleLane(idleLaneBusyLanes, false, undefined, false);
  };
  // W1-T4939: every exit (operator stop, freshness restart, error, max) passes through `summary`, and the
  // daemon restarts on merges long before most hourly windows close, so the open window is written out as a
  // partial row rather than lost with the process. A window with no idle minute writes nothing: a restart
  // must not add a row of zeros to the ledger. The account is rolled, so a second call cannot double-count.
  const flushIdleLaneWindow = (report: typeof emitLog = emitLog): void => {
    const atMs = idleLaneClock.now();
    const state = idleLaneAccount.state;
    idleLaneAccount = accountIdleLaneMinutes(idleLaneAccount, {
      atMs,
      busyLanes: laneCount - state.idleSlots,
      capacity: laneCount,
      dispatchable: state.dispatchable,
      cause: state.cause ?? undefined,
      freshnessDrain: idleLaneFreshnessDrain,
      hold: state.hold ?? undefined,
    });
    const row = summarizeIdleLaneAccount(idleLaneAccount, atMs);
    idleLaneAccount = rollIdleLaneWindow(idleLaneAccount, atMs);
    if (row.idle_minutes > 0) report("lane.idle_summary", { ...row, partial: true });
  };
  // W1-T15171: the expedite past a WIP hold reads the ledger history the daemon was handed and logs through `log`.
  const expediteDeps = { readExpeditePastWipHistory: deps.readExpeditePastWipHistory, log: (step: string, fields?: Record<string, unknown>) => log(step, fields) };
  // Shared by both governor call sites below, so the two cannot silently drift into different field
  // names for the same verdict (W1-T342).
  const logDispatchGovernorDefer = (verdict: DispatchGovernorVerdict, tick: number): void => {
    if (verdict.kind === "cost") {
      log("daemon.cost_governor", {
        tick,
        observed_day_cost_usd: verdict.result.observedDayCostUsd,
        daily_cost_ceiling_usd: verdict.result.ceilingUsd,
        poll_interval_ms: pollIntervalMs,
      });
    } else if (verdict.kind === "queue") {
      log("daemon.queue_governor", {
        tick,
        observed_open_count: verdict.result.observedOpenCount,
        wip_limit: verdict.result.wipLimit,
        held_by: verdict.result.measuredBound === 0 && verdict.result.pressure ? "memory" : "wip",
        measured_bound: verdict.result.measuredBound,
        pressure_tier: verdict.result.pressure?.tier,
        pressure_binding: verdict.result.pressure?.binding,
        pressure_available_mib: verdict.result.pressure?.availableMib,
        pressure_floor_mib: verdict.result.pressure?.floorMib,
        pressure_host_available_mib: verdict.result.pressure?.hostAvailableMib,
        ...reclaimLedgerFields(verdict.result.pressure?.reclaim),
        // W1-T4465 design (iii): the owned/foreign split, the tier, and the trailing flow this
        // verdict was decided against, so a held daemon's own ledger names WHY it is held and
        // which way the queue is moving — never just a bare count-vs-limit pair.
        observed_foreign_count: verdict.result.observedForeignCount,
        tier: verdict.result.tier,
        trailing_merged_count: verdict.result.trailingMergedCount,
        trailing_opened_count: verdict.result.trailingOpenedCount,
        base_wip_limit: verdict.result.baseWipLimit ?? verdict.result.wipLimit,
        stuck_owned_count: verdict.result.stuckOwnedCount ?? 0,
        ...(verdict.result.movableStuckOwnedCount === undefined ? {} : { movable_stuck_owned_count: verdict.result.movableStuckOwnedCount }),
        headroom_fraction: verdict.result.headroomFraction ?? null,
        poll_interval_ms: pollIntervalMs,
      });
    } else if (verdict.kind === "memory") {
      // A discriminant on the shared verdict union, added only to keep this exhaustive branch
      // type-checking. No production caller supplies a memory governor yet, so this branch is unreached
      // today; it exists so a future wiring task finds the log shape already correct (W1-T1038).
      log("daemon.memory_governor", {
        tick,
        observed_available_mib: verdict.result.observedAvailableMib,
        memory_floor_mib: verdict.result.floorMib,
        poll_interval_ms: pollIntervalMs,
      });
    } else if (verdict.kind === "memory_unreadable") {
      log("daemon.memory_unreadable", { tick, ...governorDeferPayload(verdict), poll_interval_ms: pollIntervalMs });
    } else if (verdict.kind === "quiet_hours") {
      log("daemon.quiet_hours", {
        tick,
        quiet_hours: true,
        ...(verdict.result.detail ? { detail: verdict.result.detail } : {}),
        poll_interval_ms: pollIntervalMs,
      });
    } else {
      log("daemon.governor_check_failed", {
        tick,
        source: verdict.source,
        error: verdict.error,
        poll_interval_ms: pollIntervalMs,
        note: "governor observation unreadable — failing closed, admitting no further dispatch this batch",
      });
    }
  };
  const attempted: string[] = [];
  const merged: string[] = [];
  // The snapshot the reload at the top of the loop writes into and the governor consultation reads
  // from, never reassigned elsewhere, so a read and the tick's decision always agree. Tick 1
  // populates it before the governor is consulted in that same tick (W1-T331).
  let dailyCostCeilingUsd: number | undefined;
  /** Daily cost ceiling freshness, read at each tick's top and, since a tick can last hours, before each lane refill
   *  (W1-T18006). A failed read is ledgered and keeps the last known-good value, never resets it (W1-T331). */
  const refreshDailyCostCeiling = (): void => {
    if (!deps.reloadDailyCostCeilingUsd) return;
    try {
      dailyCostCeilingUsd = deps.reloadDailyCostCeilingUsd();
    } catch (e) {
      log("daemon.cost_ceiling_reload_failed", { reason: e instanceof Error ? e.message : String(e) });
    }
  };
  let costUsd = 0;
  let ticks = 0;
  const memoryGovernor = deps.memoryGovernor ?? createDaemonMemoryGovernor({});
  // W1-T2965 — cycles this LIFETIME has entered past both operator holds and the freshness read.
  // Not `ticks`: those are incremented on many completion paths, and the deferral below must be
  // bounded by the loop's own control flow. Incremented BELOW the freshness read, so paused
  // heartbeats — which `continue` before reaching it — cannot spend a starved process's one cycle.
  let cyclesEntered = 0;
  /** Last emitted idle-reason signature — see the cadence note at the idle rung. */
  let lastIdleSignature: string | undefined;
  // Per-task transient retry state, threaded across ticks for the same task id. Dropped once a task's
  // disposition is no longer a transient retry (W1-T46).
  const blockRetryStates = new Map<string, RetryState>();
  // A worker's fresh projection can prove a merge after this daemon selected from an older one.
  // Hold that id until this daemon's own projection catches up; a stale read must not re-dispatch it.
  const pendingMergedCredit = new Set<string>();
  // A genuine blocker is a queue-subtree state, not a process-lifetime failure (W1-T3122). The task
  // itself is excluded below; because it remains unmerged, the existing dependency predicate keeps
  // every descendant behind `unmet-deps` while unrelated work continues. This is intentionally
  // daemon-lifetime state: sweeps keep owning the open PR, and a restart may safely reconstruct the
  // same fact from the status projection rather than introducing another durable queue.
  const parkedBlockers = new Map<string, { prUrl?: string; dependents: string[] }>();
  let landedClaimSweepInFlight = false;
  // Library fallback for callers that do not wire the status projection: independent failures are
  // still recorded in the ledger, but the same in-process loop must not re-spend on the id before a
  // projection reader has a chance to observe that row. Not a Task mutation, so plan reloads cannot
  // erase it. Each hold names its run, so that only a release of that same run can lift it.
  const independentFailureBlocksThisRun = new Map<string, { runId?: string; verdict: string }>();
  // W1-T4597: an ENVIRONMENTAL block (containment probe, isolation preflight, transient, git fetch) is
  // held in process only until its cooldown, then the projection decides, so one long-lived daemon can
  // still re-offer it; a restart on new code clears this map anyway.
  const environmentalBlocksThisRun = new Map<string, number>();
  // W1-T13242: a claim-held task sits out selection until `untilMs` or its claim's drop, so it cannot take the only
  // free slot every tick (2026-11-16). A deferral: never block reasoning, a strike, a breaker or an escalation.
  const claimHeldDeferrals = new Map<string, { ref: string; sinceMs: number; untilMs: number }>();
  // W1-T13248: this dispatch batch's admitted runs, and the streak of consecutive batches that were refused before
  // spend throughout. An idle tick zeroes the streak; a run that passed its claim zeroes it and closes the page.
  const claimStallBatch: { admitted: number; others: Array<{ taskId: string; runId: string }>; refused: ClaimRefusedRun[] } =
    { admitted: 0, others: [], refused: [] };
  let claimStallStreak = 0;
  let claimStallPaged = false;
  // Armed on every page and at boot when the boot ledger read carries an escalation marker, so a boot after a page
  // still closes it; the catalogue no-ops with none open. Unarmed, a non-refused run costs no ledger read.
  let claimStallCloseArmed = false;
  // A zero-cost `blocked_illformed` verdict is a pre-dispatch admission refusal, not a durable
  // independent failure. Exclude its unchanged task contract only for this process, so it cannot
  // spin on the same immutable plan; a changed contract deliberately clears the entry below and is
  // admitted through the normal lint path again. The serialised Task is local scheduling state, not
  // a ledger identity: the historical refusal stays visible without surviving a correction.
  const illformedAdmissionBlocksThisRun = new Map<string, string>();
  // A task can become non-runnable after this process loaded its selector snapshot but before its
  // worker reaches the current-plan admission gate. Keep that expected freshness race out of the
  // fatal-error path, and keep the stale snapshot from immediately offering the same id again.
  const invalidatedAdmissionsThisRun = new Set<string>();
  // The cross-task counterpart to the map above — content-keyed on whether the last transient verdict
  // was a different task id, never on one task's own retry budget (W1-T2517).
  let apiWindowHoldState: ApiWindowHoldState = INITIAL_API_WINDOW_HOLD_STATE;
  // Circuit-breaker escalation dedup. This loop is persistent, so without it a task that stays tripped
  // would be re-escalated on every idle poll for as long as the daemon runs. This set bounds the
  // CALLBACK to the first observation of each task id this run; the predicate itself is still
  // consulted, and still excludes the task, every tick (P29(ii)).
  const circuitEscalated = new Set<string>();
  // W1-T10348: each (task, reason) a released task was filtered under, so a stable filter is named once per process.
  const releasedFilteredNamed = new Set<string>();
  // W1-T13159: the drain's own routing row, kept for this process: a held task is named once per contract, not per tick.
  const operatorBuildRouted = operatorBuildRoutedLogger(new Set(), log, preDispatchContractRevision);
  const pauseHoldGovernorStates = new Map<string, PauseHoldGovernorState>();
  // W1-T4685: this run's own repeated-observation tracker — never a module-level singleton, so two
  // unrelated `runDaemon` calls in the same test process never share rows. Alongside (never instead
  // of) the existing per-tick `daemon.pause` row: readers already keyed on that step's cadence for
  // liveness (fleet-liveness.ts's `HEARTBEAT_STEPS`) and for pause-duration counting keep working
  // unchanged, while a reader that wants "how many identical ticks" can read this row's `count`
  // instead of counting `daemon.pause` lines (design (iii)).
  const gateObservations = createGateObservationState();
  const GATE_OBSERVATION_HEARTBEAT_MS = 5 * 60_000;
  // W1-T4025: lifetime pressure is a sensor. Keep one task per tick for the asynchronous judge;
  // no judge/proposal failure can change eligibility or hold a healthy sibling lane.
  const lifetimePressureTasks = new Map<string, Task>();
  const lifetimePressureObserved = new Set<string>();
  /** W1-T14788: the tasks a decided restart leaves unjudged, recorded separately at exit. */
  const lifetimePressureLeftToSuccessor = new Set<string>();
  /** W1-T15435: a detached judging's refused failure report, kept for the next settle and the summary to name. */
  const detachedReportingFaults: SettlementReporting["faults"] = [];
  const lifetimePressure = createDetachedLifetimePressure(deps.onLifetimePressure, (step, fields) => {
    noteLog(step, fields);
    try { emitLog(step, fields); }
    catch (reason) { detachedReportingFaults.push({ phase: `report.${step}`, reason: reason }); }
  });
  const leaveLifetimePressureToSuccessor = (): void => {
    if (deps.onLifetimePressure === undefined) return;
    for (const id of lifetimePressureTasks.keys()) lifetimePressureLeftToSuccessor.add(id);
    lifetimePressureTasks.clear();
  };
  /** Starts the judging of the pending pressure and returns at once: it is synchronous, so no flush site can await
   *  the judge (the settle, the idle, governor-deferred and target-job reservation selection flushes alike). */
  const flushLifetimePressure = (): void => { void lifetimePressure.flush(lifetimePressureTasks); };
  // Spawn-infra escalation dedup, content-keyed on the failure's own reason text rather than task id:
  // the vanished-binary class blocks dispatch identically for every task, so task-id keying would
  // re-escalate once per distinct task hitting the same cause (W1-T113 part iii).
  const toolchainEscalated = new Set<string>();
  // CONSECUTIVE spawn-infra failures — backs the backoff below; reset by any
  // runOne call that does NOT throw this class (success or an unrelated verdict).
  let consecutiveSpawnInfraFailures = 0;
  // The GitHub-transport counterpart to the spawn-infra streak. A worker can finish useful work,
  // push a PR, and then lose its post-run rollup read; that must slow dispatch without exiting the
  // scheduler that owns every review and repair lane (W1-T3165).
  let consecutiveDispatchTransportFailures = 0;
  // Headroom reserve escalation dedup — the same per-episode bound as the breaker above. A sustained
  // breach is read fresh every tick, so without this the hook would fire on every idle poll. Cleared
  // the moment a read reports the window back under the reserve (P34 (c), W1-T249).
  let headroomReserveEscalated = false;
  const fleetAccountEpisode = createFleetAccountEpisode();
  // Disk headroom escalation dedup, threaded rather than redeclared into every ticker below so all three phases share
  // one latch for this run: a breach first observed mid-dispatch must not re-escalate the moment another phase
  // observes the same unresolved reading. Held as a mutable object because the ticker is a free function called fresh
  // per phase, and a closed-over boolean would reset every call (W1-T1082).
  const diskHeadroomLatch: { escalated: boolean } = { escalated: false };
  // Quota exhaustion escalation dedup, kept per bucket rather than as one flag: each bucket is read and escalates
  // independently, so one exhaustion must never suppress the other in the same hour (W1-T372).
  const quotaExhaustedEscalated: Record<"core" | "graphql", boolean> = { core: false, graphql: false };
  const readBrokerWatch: ReadBrokerWatchState = {};
  // Queue starvation escalation dedup — the same per-episode bound. The census is re-derived fresh
  // every idle tick, so without this the hook would fire on every poll for as long as the queue stays
  // starved. Cleared the moment a tick is not starved.
  let starvationEscalated = false;
  // Stale-reviewer-code recurrence (W1-T3691) — reconstructed from the ledger at boot (see
  // `priorStaleReviewerRecurrenceState`'s own doc) so a restart already requested for a sha
  // survives the very process replacement it caused (design v); updated once per tick below from
  // that tick's own `sweepCycleOutcome.reviewerCodeStale` reading.
  // W1-T18813: what the boot read from the ledger, in one object, so that all of it can be let go once the boot has used it.
  const bootReads = bootLedgerReads(deps.readLedgerLines?.());
  let previousStartExpedited: boolean;
  // W1-T14490: a ready task ranked below the lanes it would fill is named once per UTC day, after the pick is final.
  const starvationLedger = indexStarvationLedger(bootReads.live);
  const pickWaits = dispatchPickWaits(bootReads.live, SWEEP_BOUND_WINDOW);
  const readySinceFor = (eligible: readonly Task[], context: DispatchValueContext | undefined, nowMs: number) =>
    dispatchReadySince(eligible, context, nowMs, starvationLedger.mergedAtById);
  const captureExpediteFrontier = (plan: Plan, opts: NextRunnableOpts, limit: number) => {
    const lanes = opts.expediteLanes ?? (opts.inFlight?.length ?? 0) + limit;
    if (!previousStartExpedited || lanes > 1 || limit <= 0) return captureDispatchFrontier(plan, opts);
    const clock = fixedClock(daemonClock.now());
    const readySinceById = new Map<string, number>();
    return captureDispatchFrontier(plan, {
      ...opts, clock, previousStartExpedited, readySinceById,
      onEligibleOrdered: (eligible, context) => {
        for (const [id, readySince] of readySinceFor(eligible, context, clock.now())) readySinceById.set(id, readySince);
        opts.onEligibleOrdered?.(eligible, context);
      },
      onExpediteYielded: row => log(EXPEDITE_YIELDED_STEP, { ...row }),
    });
  };
  const logDispatchPicks = (site: "tick" | "lane-refill", eligible: readonly Task[], picked: readonly Task[],
    occupied: readonly Task[], context: DispatchValueContext | undefined) => {
    const nowMs = daemonClock.now();
    const bound = starvationWaitBound(pickWaits);
    const readySinceById = readySinceFor([...eligible, ...picked], context, nowMs);
    for (const task of picked) {
      const readySince = readySinceById.get(task.id);
      const wait = readySince === undefined ? NaN : nowMs - readySince;
      const readyWaitMs = isDispatchPickWait(wait) ? wait : undefined;
      log(DISPATCH_PICK_SCORED_STEP, dispatchPickPayload(task, site, eligible, context, picked, occupied,
        deps.observedByTask ?? NO_OBSERVED_SCOPE, readyWaitMs));
      if (readyWaitMs !== undefined) pickWaits.push(readyWaitMs);
    }
    if (pickWaits.length > SWEEP_BOUND_WINDOW) pickWaits.splice(0, pickWaits.length - SWEEP_BOUND_WINDOW);
    for (const row of observeDispatchStarvation({ eligible, picked, nowMs, bound, readySinceById,
      lastRowDayById: starvationLedger.lastRowDayById })) {
      starvationLedger.lastRowDayById.set(row.task, utcDayOf(nowMs));
      log(DISPATCH_STARVED_STEP, { ...row });
    }
  };
  /** W1-T18384: brings the closed-dependency notice in line with one whole pass. Never awaited: it may write to GitHub.
   *  `opsHeld`: the plan lacks the private catalog's tasks, so a task it does not hold was not judged. */
  const noteClosedDependencies = (current: Plan, declined: Record<DispatchFilterReason, string[]>, opsHeld: boolean): void => {
    const unread = new Set([...declined["credit-indeterminate"], ...pendingMergedCredit, ...lastOpsTaskHolds.keys()]);
    void closedDependencies?.observe({ pairs: closedDependencyPairs(current, declined),
      unread: (id) => unread.has(id) || (opsHeld && !current.byId.has(id)) })?.catch((error: unknown) => {
      log("daemon.escalation.failed", { task: "daemon", reason: "closed dependency", error: String((error as Error)?.message ?? error) });
    });
  };
  // W1-T17269: every eligible task the pick leaves and every filtered task is named once per UTC day, uncapped.
  const frontierSummaryDays = indexFrontierSummaryDays(bootReads.live);
  const logDispatchFrontier = (current: Plan, eligible: readonly Task[], picked: readonly Task[],
    declined: Readonly<Record<string, readonly string[]>>, context: DispatchValueContext | undefined) => {
    const nowMs = daemonClock.now();
    const filtered = { ...declined, [RETIRED_STILL_OPEN_REASON]: retiredStillOpenIds(current.tasks) };
    for (const row of observeDispatchFrontier({ eligible, picked, filtered, context, nowMs,
      readySinceById: readySinceFor(eligible, context, nowMs), lastRowDayByReason: frontierSummaryDays })) {
      frontierSummaryDays.set(row.reason, utcDayOf(nowMs));
      log(DISPATCH_FRONTIER_SUMMARY_STEP, { ...row });
    }
  };
  // W1-T13248: a page left open by an earlier process (a marker row in the boot read) keeps its close armed.
  claimStallCloseArmed = bootReads.live.some((raw) => raw.includes("dispatch.claim_stall.escalated"));
  const restartBoots = bootReads.liveRows.filter(row => row.step === "daemon.boot" && typeof row.ts === "string")
    .map(row => Date.parse(String(row.ts))).filter(Number.isFinite).sort((a, b) => a - b);
  const restartStartedAtMs = restartBoots.at(-1) ?? clockFromDateFn(deps.now).now();
  measuredCycleRows.push(...bootReads.liveRows.filter(row => row.step === "daemon.restart_cycle"));
  const recordedRestartStarts = new Set(bootReads.liveRows.filter(row => row.step === "daemon.restart_cycle")
    .map(row => Date.parse(String(row.started_at))));
  for (const started of restartBoots.slice(1, -1)) {
    if (recordedRestartStarts.has(started)) continue;
    const cycle = restartCycleRow(bootReads.liveRows, started);
    if (cycle) {
      log("daemon.restart_cycle", { ...cycle });
      measuredCycleRows.push({ step: "daemon.restart_cycle", ...cycle });
      recordedRestartStarts.add(started);
    }
  }
  let restartCyclePending = !recordedRestartStarts.has(restartStartedAtMs) &&
    restartCycleRow(bootReads.liveRows, restartStartedAtMs) !== null;
  const observeRestartCycle = (): void => {
    if (!restartCyclePending || !deps.readLedgerLines) return;
    try {
      const lines = deps.readLedgerLines();
      const ledger = restartCycleLedgerRows(lines);
      if (ledger.errors.length) log("daemon.restart_cycle_unreadable", { errors: ledger.errors });
      const cycle = restartCycleRow(ledger.rows, restartStartedAtMs);
      if (cycle?.first_verdict_at) {
        log("daemon.restart_cycle", { ...cycle });
        measuredCycleRows.push({ step: "daemon.restart_cycle", ...cycle });
        restartCyclePending = false;
      }
    } catch (error) {
      log("daemon.restart_cycle_unreadable", { error: String(error) });
    }
  };
  deps.bootPhases?.mark("loop_ledger_read");
  const measuredRuns: MeasuredRun[] = [];
  const runLengths = dispatchRunHistory(bootReads.live, measuredRuns);
  // W1-T8514: the measured run lengths behind a priority reservation's backfill release. The lane clock is the
  // current dispatch phase's, bound once that phase exists; before it, no task is in flight.
  let laneElapsedMs: (taskId: string) => number | undefined = () => undefined;
  const priorityBackfill: PriorityBackfillEstimates = {
    runLengthsMs: (taskId) => measuredRuns.filter((r) => r.taskId === taskId).map((r) => r.ms),
    fleetRunLengthsMs: () => measuredRuns.map((r) => r.ms),
    elapsedMs: (taskId) => laneElapsedMs(taskId),
  };
  const logPriorityDeferral = (d: PriorityDeferral): void => {
    log("dispatch.deferred_for_priority", { task: d.task.id, priority: d.task.priority ?? null, waiting_task: d.waiting.id,
      waiting_priority: d.waiting.priority ?? null, holders: d.holders, paths: d.paths,
      expected_duration_ms: d.expectedDurationMs ?? null, expected_start_ms: d.expectedStartMs ?? null });
  };
  const logPriorityRelease = (r: PriorityReservationRelease): void => {
    log("dispatch.priority_reservation_released", { task: r.task.id, waiting_task: r.waiting.id, reason: r.reason });
  };
  const passedOverStates = new Map<string, string>();
  const observePassedOver = (site: "tick" | "lane-refill"): NonNullable<NextRunnableOpts["onPassedOver"]> => (task, detail) => {
    const key = passedOverStateKey(detail);
    if (passedOverStates.get(task.id) === key) return;
    log("dispatch.passed_over", { task: task.id, priority: task.priority ?? null, site,
      passed_for: detail.passedFor, holders: detail.holders });
    passedOverStates.set(task.id, key);
  };
  const forgetPassedOver = (current: Plan, collected: readonly Task[] = []): void => {
    for (const task of collected) passedOverStates.delete(task.id);
    for (const id of passedOverStates.keys()) if (!current.byId.has(id)) passedOverStates.delete(id);
  };
  let sweepSeedSource: "ledger_union" | "live_ledger" = deps.readRestartHistory ? "ledger_union" : "live_ledger";
  try { bootReads.history = deps.readRestartHistory?.() ?? bootReads.live; }
  catch (error) {
    bootReads.history = [];
    sweepSeedSource = "live_ledger";
    log("daemon.restart_history_unreadable", { error: String((error as Error)?.message ?? error) });
  }
  if (hostHeadroom && [...bootReads.live, ...bootReads.history].some(line => line.includes('"dispatch.host_headroom.escalated"'))) {
    loadHeadroomHistory(idleLaneClock.now());
  }
  // Only these rows: the no-start watch keeps them past boot, and the whole history would stay in memory with them.
  parkHistoryLines = bootReads.history === bootReads.live ? [] : bootReads.history.filter(isParkOrBootLine);
  bootReads.archivedStarts = bootReads.history === bootReads.live ? [] :
    restartCycleLedgerRows(bootReads.history.filter(raw =>
      raw.includes("daemon.iteration") || raw.includes("run.start") || raw.includes(EXPEDITED_STEP))).rows;
  previousStartExpedited = previousDispatchWasExpedited([...bootReads.archivedStarts, ...bootReads.liveRows]);
  if (bootReads.history !== bootReads.live) indexStarvationLedger(bootReads.history, starvationLedger);
  // W1-T15181: derive abort's SIGKILL allowance from the restart-history read already made at boot. A shed must signal
  // immediately; it cannot synchronously reread the seven-day ledger union on the throttled tick. A new boot, new rung.
  containerShedBoots.set(deps, { teardownMs: restartWorkHistory(bootReads.history, clockFromDateFn(deps.now).now()).yieldCost.ms });
  deps.bootPhases?.mark("restart_history");
  // W1-T15427: this boot, after any other end or after a lifetime that wrote no end, gets its cycle now: nothing in it
  // waits for a verdict. Earlier boots are not backfilled, as rotation may have removed the boot rows that bound their
  // lifetimes. The row prices no restart, so the restart bounds never read it (measuredRestarts needs `handed_off`).
  bootReads.stoppedCycleRows = bootReads.history === bootReads.live ? bootReads.liveRows : [...bootReads.liveRows,
    ...restartCycleLedgerRows(bootReads.history.filter(raw => STOPPED_CYCLE_BOUNDARY_STEPS.some(step => raw.includes(`"${step}"`)))).rows];
  const stoppedCycle = restartBoots.length > 0 && !recordedRestartStarts.has(restartStartedAtMs) &&
    bootReads.stoppedCycleRows.some(row => row.step === "daemon.boot" && Date.parse(String(row.ts)) < restartStartedAtMs)
    ? stoppedCycleRow(bootReads.stoppedCycleRows, restartStartedAtMs) : null;
  if (stoppedCycle) {
    log("daemon.restart_cycle", { ...stoppedCycle });
    recordedRestartStarts.add(restartStartedAtMs);
  }
  // W1-T8235: the gap since the previous process's last idle record is charged to `restart` (this process's first
  // sample ends it), at the idle slots that record left. W1-T11139: the record may sit in a rotated archive, so the
  // union is read beside the live file; the newest record by its own time wins, wherever it sits.
  const lastIdleCheckpoint = lastIdleLaneRecord(bootReads.history === bootReads.live ? bootReads.live
    : [...bootReads.history, ...bootReads.live]);
  const idleGapEndsAtBoot = lastIdleCheckpoint && restartStartedAtMs >= lastIdleCheckpoint.atMs ? restartStartedAtMs : undefined;
  const idleAccountBeforeBoot = idleLaneAccount;
  idleLaneAccount = chargeRestartGap(idleLaneAccount, lastIdleCheckpoint, idleGapEndsAtBoot);
  // W1-T11139: the recovered charge is written before any sample can move the anchor, so a second kill keeps it.
  if (lastIdleCheckpoint?.checkpoint && idleLaneAccount !== idleAccountBeforeBoot) {
    emitLog("lane.idle_checkpoint", idleLaneCheckpointRow(idleLaneAccount, idleLaneAccount.lastAtMs ?? idleLaneClock.now()));
  }
  // W1-T9632: the union holds the live file too, so ONE source seeds the learner and no live row counts twice.
  for (const ms of settledSweepDurations(sweepSeedSource === "ledger_union" ? bootReads.history : bootReads.live)) recordSettledSweep(sweepBound, ms);
  sweepBound.seededFrom = sweepSeedSource;
  const opsPendingBound = learnedSweepBound({ fallbackMs: 0, settledMs:
    opsPendingHoldSpans(sweepSeedSource === "ledger_union" ? bootReads.history : bootReads.live).slice(-SWEEP_BOUND_WINDOW) });
  // W1-T15198: the union adds the rotated picks; dispatchPickWaits drops a row both reads hold.
  if (bootReads.history !== bootReads.live) pickWaits.splice(0, pickWaits.length, ...dispatchPickWaits([...bootReads.live, ...bootReads.history], SWEEP_BOUND_WINDOW));
  const endedRunEvidence = endedRunBranchEvidence(bootReads.live);
  const restartSpan = endedRunBranchEvidence(bootReads.history).longestSettledRunMs;
  if (restartSpan !== undefined && (endedRunEvidence.longestSettledRunMs === undefined ||
    restartSpan > endedRunEvidence.longestSettledRunMs)) endedRunEvidence.longestSettledRunMs = restartSpan;
  const reportedRunBranchReleases = new Set<string>();
  const readRunBranchEvidence = (): OrphanRunBranchEvidence | undefined => {
    const evidence = deps.readOrphanRunBranchEvidence?.();
    return evidence === undefined ? undefined : withRequeueReceipts({ ...evidence,
      endedRunIds: endedRunEvidence.endedRunIds,
      longestSettledRunMs: endedRunEvidence.longestSettledRunMs ?? evidence.longestSettledRunMs,
    }, deps.readLedgerLines);
  };
  const resumableHandoffs = pendingWorkerBoundaryHandoffs(bootReads.live);
  // W1-T8676: a settled run may have written or consumed its task's receipt; re-fold that task's rows so the next
  // pass's run-branch guard reads it. A failed read keeps the entry it had.
  const refreshResumableHandoff = (taskId: string, report: typeof emitLog): void => {
    if (!deps.readLedgerLines) return;
    let rows: readonly string[];
    try {
      rows = deps.readLedgerLines();
    } catch (error) {
      report("daemon.handoff_receipt_refresh_failed", { task_id: taskId, error: String((error as Error)?.message ?? error) });
      return;
    }
    const needle = JSON.stringify(taskId);
    const taskRows = rows.filter((raw) => raw.includes(needle));
    const settled = endedRunBranchEvidence(taskRows);
    for (const runId of settled.endedRunIds) endedRunEvidence.endedRunIds.add(runId);
    if (settled.longestSettledRunMs !== undefined && (endedRunEvidence.longestSettledRunMs === undefined ||
      settled.longestSettledRunMs > endedRunEvidence.longestSettledRunMs)) {
      endedRunEvidence.longestSettledRunMs = settled.longestSettledRunMs;
    }
    const receipt = pendingWorkerBoundaryHandoffs(taskRows).get(taskId);
    if (receipt) resumableHandoffs.set(taskId, receipt);
    else resumableHandoffs.delete(taskId);
  };
  // W1-T8676: the blocking runs whose release this process already ledgered, beside the projection's receipt.
  const ledgeredIndependentBlockReleases = new Set<string>();
  for (const [taskId, receipt] of handoffReceiptsToCarry(bootReads.live)) {
    log(HANDOFF_RECEIPT_STEP, { task_id: taskId, branch: receipt.branch, head_sha: receipt.headSha, carried: true,
      ...(receipt.resumePhase ? { resume_phase: receipt.resumePhase } : {}) });
  }
  let staleReviewerRecurrence: StaleReviewerRecurrenceState | undefined = priorStaleReviewerRecurrenceState(bootReads.live);
  const staleBodyReported = new Set<string>();
  // W1-T5344: per-task delivery-failure parks, rebuilt from the ledger so a restart does not reset
  // them; consulted by the dispatch filter's independent-failure hold below.
  const laneDeliveryParks = priorLaneDeliveryParks(bootReads.live);
  // W1-T14674: the loop preamble's parts are named, so the boot's dark time after the lock is not one "other" figure.
  deps.bootPhases?.mark("loop_history");
  // W1-T9680: one probe per credential refusal, shared by its lane's refill and the settle loop.
  const credentialProbes = new WeakMap<object, Promise<FleetCredentialProbe>>();
  const fleetCredentialFor = (err: object): Promise<FleetCredentialProbe> => {
    let probe = credentialProbes.get(err);
    if (probe === undefined) {
      const ask = deps.probeFleetPushCredential ?? (async (): Promise<FleetCredentialProbe> => ({ state: "unreadable", detail: "no fleet credential probe is wired" }));
      probe = ask().catch((error: unknown): FleetCredentialProbe => ({ state: "unreadable", detail: String((error as Error)?.message ?? error) }));
      credentialProbes.set(err, probe);
    }
    return probe;
  };
  // Needs-human escalation dedup for the same recurrence, keyed on sha so a sustained pin notifies
  // once rather than once per tick, mirroring `starvationEscalated`'s own discipline.
  let staleReviewerNeedsHumanSha: string | undefined;
  const maxSpawnInfraBackoffMs = opts.maxSpawnInfraBackoffMs ?? DEFAULT_MAX_SPAWN_INFRA_BACKOFF_MS;
  const maxApiWindowHoldMs = opts.maxApiWindowHoldMs ?? DEFAULT_MAX_API_WINDOW_HOLD_MS;
  // Bounded degraded mode: recon R-7 measured the usage read unreadable about 78% of the time, so
  // this counts CONSECUTIVE misses rather than treating any single one as decisive.
  let consecutiveUnreadable = 0;
  // The park clock. Set when a park begins, cleared whenever it ends — by a readable probe or by the
  // ceiling forcing. Clearing on a force is what re-arms the ceiling: a valve that opened once and
  // stayed open would let a blind fleet dispatch unbounded.
  let parkedSinceMs: number | undefined;
  // Once per park, not once per tick: the loop polls every 60s, so a per-tick escalation is a pager.
  let parkCeilingEscalated = false;
  // Seeded from the ledger so the once-per-string bound survives a restart, then maintained
  // in-process for the life of this daemon.
  const reportedUnrecognisedResets = new Set<string>(deps.priorUnrecognisedResets ?? []);
  const headroomPolicy = opts.headroomPolicy ?? buildDefaultHeadroomPolicy(opts.headroomLimitPct);
  // The headroom governor switch (ruling fb-1784894405468-a4153e). Library default true; the live
  // entry passes the host posture resolved from config or env, also default true.
  const headroomEnabled = opts.headroomEnabled ?? true;
  // The Clock port (W1-T2897): `deps.now` keeps its legacy `() => Date` shape (many tests inject
  // it directly), adapted here once for every reading this loop needs.
  const daemonClock: Clock = clockFromDateFn(deps.now);
  const readFlowAllocation = deps.readFlowAllocation ?? (deps.fleetLane ? createFlowAllocationReader() : undefined);
  const { mode: flowAllocationMode, policy_error: flowPolicyError } = readFlowAllocation
    ? readFlowAllocationMode(deps.flowAllocationPolicyPath) : {};
  // Match the snapshot publisher's instance identity, derived from the same ledger root.
  const flowIdentity = deps.flowAllocationInstance !== undefined ? { name: deps.flowAllocationInstance, hostUnique: false }
    : flowAllocationMode === "enforce" && deps.fleetLane ? defaultInstance(dirname(dirname(deps.fleetLane.ledgerPath))) : undefined;
  const flowInstance = flowIdentity?.name;
  const claimOwner = flowIdentity === undefined ? undefined : { instance: flowIdentity, generation: defaultGeneration() };
  const useSharedFlowPlan = flowAllocationMode === "enforce" &&
    (deps.readFlowAllocation === undefined || deps.flowAllocationLocation !== undefined);
  const flowLocation = useSharedFlowPlan ? deps.flowAllocationLocation ?? defaultMemoryLedgerLocation() : undefined;
  const observeFlow = (read: NonNullable<DaemonDeps["readFlowAllocation"]>, readOnly = false) => {
    const now = daemonClock.now();
    const hostWorkerBudget = DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget;
    const wipLimit = opts.wipLimit ?? DEFAULT_SWEEP_POLICY.wipLimit;
    let observation: FlowAllocationReading;
    let plan: ReturnType<typeof readSweepFlowPlan>;
    let pendingWorkers: ReturnType<typeof countPendingSweepFlowWorkers> | undefined;
    try {
      observation = read(now);
      if (useSharedFlowPlan) {
        plan = readSweepFlowPlan({ now, snapshots: observation.snapshots, hostWorkerBudget, wipLimit,
          location: flowLocation, readOnly, claimOwner, readOccupancy: () => read(now) });
        if (plan !== undefined) {
          const claims = readPendingSweepFlowClaims(flowLocation, claimOwner);
          observation = read(now);
          pendingWorkers = countPendingSweepFlowWorkers(claims, observation.registeredFlowClaims);
        }
      }
    } catch (error) {
      // An unreadable allocation leaves the legacy lane budget in force. The tick row records the read failure.
      const reason = reportingFaultDetail(error);
      observation = { snapshots: [], unreadable_snapshots: 0, snapshot_read_error: reason, occupancy_read_error: reason };
    }
    const { snapshots, registeredFlowClaims: _registered, occupiedByInstance, ...reading } = observation;
    const occupancy = sweepFlowOccupancy(snapshots, pendingWorkers ?? new Map(), occupiedByInstance);
    const allocation = computeFlowAllocation({ snapshots: useSharedFlowPlan ? [] : snapshots, now,
      mode: flowAllocationMode, hostWorkerBudget, wipLimit });
    if (plan !== undefined) {
      allocation.instances = plan.instances.map(row => ({
        ...row, in_flight: occupancy.get(row.instance) ?? null,
      }));
      allocation.unallocated = hostWorkerBudget - plan.instances.reduce((sum, row) =>
        sum + row.shares.build + row.shares.review + row.shares.fix, 0);
    }
    return { allocation, snapshots, reading, occupancy };
  };
  const enforceBuildShare = (room: number, buildsInFlight: number, observed?: ReturnType<typeof observeFlow>, ownClaim = 0) => {
    if (room <= 0 || flowAllocationMode !== "enforce" || flowInstance === undefined || !readFlowAllocation) return { budget: room };
    const { allocation, snapshots, occupancy, reading } = observed ?? observeFlow(readFlowAllocation);
    const local = snapshots.find(row => row.snapshot.instance === flowInstance);
    const running = occupancy.get(flowInstance);
    // A valid host plan has already assigned its slots. A new peer needs a share in the next plan.
    const planned = allocation.instances.find(row => row.instance === flowInstance) ??
      (useSharedFlowPlan && allocation.instances.length > 0 ? {
        instance: flowInstance,
        shares: { build: 0, review: 0, fix: 0 },
        in_flight: running ?? null,
        open_pull_requests: local?.snapshot.open.total ?? 0,
        in_flight_target: opts.wipLimit ?? DEFAULT_SWEEP_POLICY.wipLimit,
        build_held: true,
      } : undefined);
    const peerOverage = useSharedFlowPlan ? sweepFlowPeerOverage(occupancy, allocation.instances, flowInstance) : 0;
    const overage = planned === undefined ? 0 : peerOverage + Math.max(0,
      (running?.review ?? 0) + (running?.fix ?? 0) -
      planned.shares.review - planned.shares.fix);
    const instance = planned === undefined ? undefined : {
      ...planned, shares: { ...planned.shares,
        build: reading.occupancy_read_error === undefined ? Math.max(0, planned.shares.build - overage) : 0 },
    };
    const stages = local?.snapshot.stages;
    return laneDispatchDecision({ laneCount: room, flowAllocation: {
      mode: allocation.mode, instance, buildsInFlight: Math.max(buildsInFlight, (running?.build ?? 0) - ownClaim),
      reviewBacklog: stages ? stages.fleet.awaiting_review + stages.operator.awaiting_review : 0,
    } });
  };
  const claimBuildFlow = (buildsInFlight: number): { slot?: SweepFlowWorkerClaim; reason?: string } => {
    if (!flowLocation || !readFlowAllocation || flowInstance === undefined) {
      return enforceBuildShare(1, buildsInFlight).budget === 0 ? { reason: "flow allocation" } : {};
    }
    // The selection read may publish a fresh plan. Under the lock, a no-plan admission still publishes its pending slot.
    observeFlow(readFlowAllocation);
    try {
      const publish = (storageFault?: unknown) => {
        const current = observeFlow(readFlowAllocation, true);
        if (storageFault !== undefined && current.allocation.instances.length > 0) throw storageFault;
        if (enforceBuildShare(1, buildsInFlight, current).budget === 0) return { reason: "flow allocation" };
        const slot = publishPendingSweepFlowWorker(flowLocation, flowInstance, "build", {
          owner: claimOwner, hasPlan: () => observeFlow(readFlowAllocation, true).allocation.instances.length > 0,
          beforeLaunch: reservationPublished => {
            const latest = observeFlow(readFlowAllocation, true);
            if (latest.allocation.instances.length === 0) return undefined;
            return reservationPublished === false || enforceBuildShare(1, 0, latest, 1).budget === 0
              ? "flow allocation build share exhausted — build remains queued" : undefined;
          },
        });
        return slot === undefined ? { reason: "flow allocation" } : { slot };
      };
      return withSweepFlowAdmissionLock(publish, flowLocation, publish);
    } catch (error) {
      return { reason: reportingFaultDetail(error) };
    }
  };
  // W1-T8883: the heap-ceiling shadow learns from live heap samples kept across boots (7 days) and ledgers the ceiling
  // it would propose, at start and hourly. REPORT ONLY: the ceiling in force is unchanged. Needs the state directory.
  const heapShadowStateDir = deps.fleetLane?.stateDir ?? deps.plainBackfill?.stateDir;
  let nearLimitHeapTelemetry = deps.nearLimitHeapTelemetry;
  let nearLimitFailureReported = false;
  const nearLimitFailure = ({ reason }: { reason: unknown }): void => {
    if (nearLimitFailureReported) return;
    nearLimitFailureReported = true;
    try { emitLog("daemon.heap_near_limit_persist_failed", { reason: String(reason).slice(0, 160) }); }
    catch (sinkError) { void sinkError; /* The report sink failed; work decisions still proceed. */ }
  };
  if (nearLimitHeapTelemetry === undefined && heapShadowStateDir !== undefined) {
    try {
      nearLimitHeapTelemetry = createNearLimitHeapTelemetry({
        path: join(heapShadowStateDir, NEAR_HEAP_FILE), clock: daemonClock, log: emitLog,
      });
    } catch (error) { nearLimitFailure({ reason: error }); }
  }
  deps.bootPhases?.mark("heap_telemetry");
  const heapShadow = heapShadowStateDir === undefined || !deps.readMemoryTelemetry ? undefined : createHeapShadow({
    path: heapSamplePath(heapShadowStateDir),
    clock: daemonClock,
    ...deps.heapShadowSeams,
    onPersistError: (reason) => emitLog("daemon.heap_samples_persist_failed", { reason }),
    onProposal: (proposal) => log("daemon.heap_ceiling_shadow", { basis: "hourly", ...proposal }),
  });
  if (heapShadow) {
    installHeapShadow(heapShadow);
    try {
      log("daemon.heap_ceiling_shadow", {
        basis: "learned", ...heapShadow.propose(), ...(heapShadow.loadError === undefined ? {} : { samples_unread: heapShadow.loadError }),
      });
    } catch (e) {
      log("daemon.heap_ceiling_shadow_failed", { reason: String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }
  deps.bootPhases?.mark("heap_shadow");
  // W1-T4390: the SRE governor's port — injected, else over the fleet lane's state root (see DaemonDeps.sreGovernor).
  const sreFallbackRoot = deps.fleetLane;
  const sreGovernor: SreGovernorEnforcer | undefined =
    deps.sreGovernor ?? (sreFallbackRoot ? daemonSreGovernorEnforcer({ ledgerPath: sreFallbackRoot.ledgerPath, laneOffPath: sreLaneOffPath(sreFallbackRoot.stateDir) }) : undefined);
  let conflictGovernorRead: Promise<void> | undefined;
  let conflictGovernorState: { stopped: ReadonlySet<ConflictGardenTier>; error?: string } = {
    stopped: new Set(CONFLICT_GARDEN_TIERS),
  };
  const conflictReceipts = sreFallbackRoot && createEscalationTriageHistoryReader({ slice: {
    holder: "conflict-garden-governor", steps: [CONFLICT_GARDEN_ACT, CONFLICT_GARDEN_VERIFIED],
  } });
  if (sreFallbackRoot) sweepLiveness.conflictGarden = (stateDir, ports) =>
    conflictGardenPass(stateDir, { ...ports, stopped: tier => conflictGovernorState.stopped.has(tier) });
  // One sampler state shared by the main loop and every in-flight ticker, so the two can never
  // double-read and staleness is measured against whichever read last. Seeded to 0 so the first long
  // phase after boot samples immediately (W1-T2565).
  const headroomSampler = { lastSampleMs: 0, clock: daemonClock, policy: headroomPolicy, enforced: headroomEnabled, unreadable: new UnreadableUsageEpisode() };
  const unreadableDegradedLimit = opts.unreadableDegradedLimit ?? DEFAULT_UNREADABLE_DEGRADED_LIMIT;
  const parkCeilingMs = opts.headroomParkCeilingMs ?? HEADROOM_PARK_CEILING_MS;
  // Top-level waits are interruptible, as are phase-ticker waits that own a retrigger. Light and
  // pass ticker waits stay on the plain clock, so they cannot consume an event without reconciling it
  // through the ordinary gated full pass (W1-T2568).
  // W1-T15983: the cursor the liveness pulse reads; every idle sleep below names itself on it while pending.
  const pulseStage = createCycleStageCursor();
  // W1-T15983: EVERY await the iteration itself makes goes through `held`, so while it is pending the pulse names it as
  // `<marked stage>:<what it awaits>`, never a finished stage aged by a later wait. A promise only: a value passes through.
  const held = <T>(awaiting: string, value: T): T | Promise<Awaited<T>> => {
    if (!(value instanceof Promise)) return value;
    const within = pulseStage.marked();
    return pulseStage.during(within === undefined ? awaiting : `${within}:${awaiting}`, daemonClock.now(), () => value as Promise<Awaited<T>>);
  };
  const waitForSweepWake = deps.sleepUntilSweepWake ?? deps.sleep;
  const sleepUntilSweepWake: typeof waitForSweepWake = (ms) => {
    tickLedger = undefined; // W1-T18813: a sleeping tick keeps no ledger text; a read after the wake is a fresh one
    return waitForSweepWake(ms);
  };
  // Open-PR build backoff: every build-lane budget below reads the board through this one helper.
  // A throwing board read propagates exactly as `openPrCount`'s does at the same site.
  const openPrBackoff = () => ({ boardOpenPrCount: deps.boardOpenPrCount?.(), policy: opts.buildBackoff });
  const logOpenPrBackoff = createOpenPrBuildBackoffLogger(log);
  /** The build-lane budget the one-lane bypasses keep: `laneCount`, lowered by the backoff. */
  const singleLaneBudget = (): number => Math.min(laneCount, laneBudgetBackoff({ laneCount, openPrBackoff: openPrBackoff() })?.laneCeiling ?? laneCount);
  // W1-T17054: this run has not read its lanes yet, so no build of it waits on host memory.
  clearBuildHeldForHostMemory();
  // W1-T9097 (ADR 0007 C): the lane target, re-read at most once per poll interval and ledgered on each reading.
  // Shadow changes nothing; enforce caps NEW admissions only, so a running lane is never stopped by a lower target.
  // Constructing the default ports installs a memory reader for reviews, so apply the single-lane shadow guard first.
  let laneGovernorMode: LaneGovernorMode = "shadow";
  try {
    if (deps.laneGovernor) laneGovernorMode = deps.laneGovernor.mode();
    else if (deps.fleetLane) laneGovernorMode = loadLaneGovernorMode();
  } catch (error) {
    // Wide shadow pools report why mode could not be read, as before.
    if (laneCount >= 2) log(LANE_TARGET_STEP, { mode: "shadow", mode_unread: error instanceof Error ? error.message : String(error) });
  }
  const laneGovernorPorts = laneCount < 2 && laneGovernorMode === "shadow" ? undefined
    : deps.laneGovernor ?? (deps.fleetLane ? defaultLaneGovernorPorts(deps.fleetLane.stateDir) : undefined);
  // W1-T15381: shadow keeps dispatchLanes as its width. Enforce starts with CPU-sized capacity.
  const poolLanes = laneGovernorPorts && laneGovernorMode === "enforce" ? Math.max(2, laneGovernorPorts.cpuCount()) : laneCount;
  laneCount = poolLanes;
  let laneTargetReading: { atMs: number; inputs: LaneTargetInputs; result: LaneTarget } | undefined;
  // W1-T11129: the CPU arm learns from the container's cgroup cpu.stat, crediting each interval to the lanes that ran
  // THROUGH it: each dispatch lane is an implement build (by task id), each review (in process or a run child) a review.
  // EVERY lane start or end samples first, so the interval it closes is credited to the lanes from before it (never the
  // set after a refill removed a finished build, nor a build interval a review ran inside), and the next interval opens
  // with the new set. Builds transition below; reviews through the sweep registry's hook, installed for this run.
  // W1-T15426: a restart keeps what the last run learned; the open interval never carries over.
  let laneCpuLearnerSource: LaneCpuLearnerSource = "fresh";
  let laneCpuLearner = initialLaneCpuLearner();
  if (laneGovernorPorts?.loadCpuLearner) {
    try { ({ learner: laneCpuLearner, source: laneCpuLearnerSource } = laneGovernorPorts.loadCpuLearner()); }
    catch (error) {
      // A load that throws is a fresh start that says why on every lane target row, never a refused boot.
      laneCpuLearnerSource = `unreadable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  let laneCpuSaveError: string | undefined;
  const laneCpuBuilds = new Set<string>();
  const runningCpuLanes = (starting?: string): RunningLane[] => {
    const builds = new Set(laneCpuBuilds);
    for (const child of children.values()) if (child.work === undefined) builds.add(child.taskId);
    // The pool runs a worker before its start bookkeeping, so its child may already be registered: not yet a lane.
    if (starting !== undefined) builds.delete(starting);
    const reviews = runningReviewLaneIds().map((id) => ({ id, cls: REVIEW_LANE_CPU_CLASS }));
    return [...[...builds].map((id) => ({ id: `build-${id}`, cls: DISPATCH_LANE_CPU_CLASS })), ...reviews];
  };
  const sampleLaneCpu = (nowMs: number, closes = false, starting?: string): ReturnType<typeof readLaneCpu> | undefined => {
    if (!laneGovernorPorts) return undefined;
    const reading = readLaneCpu(laneCpuLearner, laneGovernorPorts, nowMs, runningCpuLanes(starting), closes);
    const learned = laneCpuHistoryChanged(laneCpuLearner, reading.learner);
    laneCpuLearner = reading.learner;
    if (learned && laneGovernorPorts.saveCpuLearner) {
      try { laneGovernorPorts.saveCpuLearner(laneCpuLearner); laneCpuSaveError = undefined; }
      catch (error) {
        // An unsaved history costs only what the next restart would relearn; the lane target rows say the save failed.
        const failed = error instanceof Error ? error.message : String(error);
        // Recorded when it happens, not only buffered for the next target row: a save that fails on a run's LAST lane
        // close (`--max 1`, ENOSPC) has no later row, and the daemon would exit with the failure unrecorded. Once per
        // distinct failure, so a full disk names itself once rather than on every lane transition.
        if (failed !== laneCpuSaveError) log(LANE_TARGET_STEP, { mode: laneGovernorMode, lane_cpu_save_failed: failed });
        laneCpuSaveError = failed;
      }
    }
    publishLaneCpuBound(reading.bound);
    publishLaneCpuClasses(reading.learner);
    return reading;
  };
  /** A lane (build or review) starts or ends: close the interval on the lanes before it, apply it, open the next after. */
  const laneCpuTransition = (apply: () => void, starting?: string): void => {
    sampleLaneCpu(daemonClock.now(), true, starting);
    apply();
    if (laneGovernorPorts) laneCpuLearner = relabelLaneCpu(laneCpuLearner, runningCpuLanes());
  };
  // Installed once `children` exists (below, beside the boot adoption): the lane reader above reads it.
  let uninstallReviewLaneTransition: () => void = () => {};
  /** The lanes new admissions may fill: the governor's target under enforce, otherwise unbounded. */
  const enforcedLaneTarget = (inFlight: number, wipBound: number | undefined): number => {
    if (!laneGovernorPorts) return Infinity;
    const nowMs = daemonClock.now();
    if (!laneTargetReading || nowMs - laneTargetReading.atMs >= pollIntervalMs) {
      let memory: LaneMemoryReading | { unread: string };
      try { memory = laneGovernorPorts.read(); }
      catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        memory = { unread: reason };
      }
      const cpuReading = sampleLaneCpu(nowMs)!;
      const inputs: LaneTargetInputs = {
        previous: laneTargetReading?.result.next, inFlight, memory, wipBound, cpuCount: laneGovernorPorts.cpuCount(), cpu: cpuReading.cpu,
        ...(laneGovernorMode === "enforce" ? {} : { maxLanes: laneCount }),
      };
      const result = laneTarget(inputs);
      laneTargetReading = { atMs: nowMs, inputs, result };
      // A learned CPU bound can fit more builds than the boot count. Keep slots stable and gate admissions by target.
      if (laneGovernorMode === "enforce") laneCount = Math.max(laneCount, result.target);
      log(LANE_TARGET_STEP, {
        ...laneTargetPayload(result, { mode: laneGovernorMode, ...(laneGovernorMode === "enforce" ? {} : { fixed: laneCount }), inFlight }),
        // A governor with no CPU counter and no saved history has no learner to report: its row stays as it was.
        ...(laneGovernorPorts.cpuUsageUsec !== undefined || laneGovernorPorts.loadCpuLearner !== undefined
          ? laneCpuPayload(cpuReading.learner, laneGovernorPorts.cpuCount(), laneCpuLearnerSource) : {}),
        ...(laneCpuSaveError !== undefined ? { lane_cpu_save_failed: laneCpuSaveError } : {}),
      });
    }
    return laneGovernorMode === "enforce" ? laneTargetReading.result.target : Infinity;
  };

  /** W1-T17054: host memory is what holds the next build only when the WIP budget and the flow share would both admit it. */
  const buildBudgetLeft = (occupied: number): boolean => {
    try {
      const budget = laneDispatchBudget({ laneCount, wipLimit: opts.wipLimit, openPrCount: deps.openPrCount?.(),
        queueAdmission: deps.readQueueAdmission?.(), openPrBackoff: openPrBackoff() });
      return budget > occupied && enforceBuildShare(budget - occupied, occupied).flowHold === undefined;
    } catch {
      // An unread board proves no room for a build, so none is recorded as waiting on memory. Admission reads the same
      // board itself and reports the failure there.
      return false;
    }
  };
  const laneTargetHeadroom = (target: number, occupied: number): HostHeadroomGate | undefined => {
    const reading = laneTargetReading?.result;
    if (laneGovernorMode !== "enforce" || target > occupied || !reading ||
      !["pressure", "container", "host", "cpu"].includes(reading.binding)) return undefined;
    return {
      reason: `dispatch.lane_target (${reading.binding})`,
      evidence: laneTargetPayload(reading, { mode: laneGovernorMode, inFlight: occupied }),
      ...(heldByHostMemoryAlone(laneTargetReading!.inputs, reading, occupied) && buildBudgetLeft(occupied)
        ? { hostMemoryReadAtMs: laneTargetReading!.atMs } : {}),
    };
  };

  // W1-T4077: stopped by `summary`, which every exit path of this function returns through.
  const postedPassLaneRef: { stop: () => void } = { stop: () => {} };
  const prActionPumpRef: { stop: () => void; isBusy: () => boolean } = { stop: () => {}, isBusy: () => false };
  const improvementActionPumpRef: ImprovementActionPump = {
    stop: () => {}, settled: async () => {}, isBusy: () => false, activeOperation: () => undefined,
  };
  // W1-T4087: its own timer, so a main loop busy for many minutes never delays a plain message.
  const plainBackfill = deps.plainBackfill ? startPlainBackfill(deps.plainBackfill, pollIntervalMs, log) : undefined;
  const recommendationBackfill = deps.recommendationBackfill ? startRecommendationBackfill(deps.recommendationBackfill, pollIntervalMs, log) : undefined;
  // W1-T4089: the fleet's own findings, filed at the pace the fleet merges work.
  const fleetLaneDeps = deps.fleetLane;
  const fleetLane = fleetLaneDeps ? startFleetLane(() => triageFleetLaneAsync(fleetLaneDeps), pollIntervalMs, log) : undefined;
  // W1-T4088: the same pattern — an operator's reply is answered within a poll interval.
  const inboxResponder = deps.inboxResponder ? startInboxResponder(deps.inboxResponder, pollIntervalMs, log) : undefined;
  const gardenerRef: { stop: () => void } = { stop: () => {} };
  // W1-T5803 — ONE pause review clock spans consecutive paused ticks, so its interval accrues across
  // them. A per-tick clock restarted its interval every tick and stop() won the race: live 2026-10-05,
  // 33 paused ticks ran one pass. Stopped by the first unpaused tick, and by `summary` on every exit.
  const pauseReview: { clock?: InterphaseReviewClock; reported: number } = { reported: 0 };
  const reportPauseReviewPasses = (passes: number, report: typeof emitLog = log): void => {
    if (passes > pauseReview.reported) report("daemon.pause.review_passes", { tick: ticks, passes: passes - pauseReview.reported });
    pauseReview.reported = passes;
  };
  const stopPauseReviewClock = async (report: typeof emitLog = log): Promise<void> => {
    const clock = pauseReview.clock;
    if (!clock) return;
    pauseReview.clock = undefined;
    reportPauseReviewPasses((await clock.stop()).passes, report);
    pauseReview.reported = 0;
  };
  let ownedServicesClosed = false;
  // W1-T15427: set once the signal drain is registered; a signal after the loop ends takes the caller's immediate exit.
  let withdrawSignalDrain: (() => void) | undefined;
  const closeOwnedServices = async (report: typeof emitLog = log): Promise<void> => {
    if (ownedServicesClosed) return;
    ownedServicesClosed = true;
    withdrawSignalDrain?.();
    repositoryMaintenanceStopped = true;
    dueRungsStopped = true;
    if (dueRungsTimer) clearInterval(dueRungsTimer);
    clearInterval(logRequestsTimer);
    if (repositoryMaintenanceTimer) clearInterval(repositoryMaintenanceTimer);
    clearTimeout(bootGateTimer);
    bootGateTrigger ??= "exited";
    if (heapShadow) {
      try { heapShadow.flush(); } catch { /* Reason: report-only samples; a failed flush loses at most one persist gap. */ }
      if (installedHeapShadow() === heapShadow) installHeapShadow(undefined);
    }
    nearLimitHeapObservers.delete(deps);
    heapAdmissionLatches.delete(deps);
    try { nearLimitHeapTelemetry?.close(); } catch (error) { nearLimitFailure({ reason: error }); }
    const failures: unknown[] = [];
    try { if (pauseReview.clock) await stopPauseReviewClock(report); }
    catch (reason) { /* Retained in the cleanup AggregateError, after every other stop is attempted. */ failures.push(reason); }
    for (const stop of [
      () => postedPassLaneRef.stop(), () => prActionPumpRef.stop(), () => improvementActionPumpRef.stop(), () => plainBackfill?.stop(), () => recommendationBackfill?.stop(), () => fleetLane?.stop(),
      () => inboxResponder?.stop(), () => gardenerRef.stop(), () => uninstallReviewLaneTransition(),
    ]) {
      try { stop(); }
      catch (reason) { /* Retained in the cleanup AggregateError, never converted into successful closure. */ failures.push(reason); }
    }
    // Attempt every owned cleanup once; semantic cleanup failures remain caller-visible.
    for (const child of children.values()) child.detach?.();
    if (failures.length) throw new AggregateError(failures, "owned daemon cleanup failed");
  };
  let signalStop: { signal: NodeJS.Signals; drained: Promise<void> } | undefined;
  const waitForSignalDrain = (drained: Promise<void>): Promise<void> =>
    drained.catch(() => { /* daemonCommand records the drain failure before re-raising the signal. */ });
  // W1-T15435: stop intake before waiting on a detached lifetime-pressure judge; settling reviews cannot refill.
  const summary = async (stopReason: DaemonStopReason, stopDetail?: string, reporting?: SettlementReporting): Promise<DaemonSummary> => {
    if (headroomObservation) await headroomObservation;
    if (headroomRecovery) await headroomRecovery;
    scanHeadroomRecovery();
    if (headroomRecovery) await headroomRecovery;
    // A parked process may not come back for days, so its notice is written first. Any other exit has a successor.
    if (stopReason === "idle_starved") await closedDependencies?.settled();
    const headroomClose = hostHeadroom?.stop();
    if (headroomClose) await headroomClose.catch(headroomFailure);
    const releaseReviewIntake = holdReviewIntake(`daemon exiting (${stopReason}); review intake is closed`);
    try { return await settleSummary(stopReason, stopDetail, reporting); }
    // W1-T15983: the pulse outlives the stop drain (an in-flight sweep, reviews, judging), so a held exit is named.
    finally { releaseReviewIntake(); livenessPulse?.stop(); }
  };
  const settleSummary = async (stopReason: DaemonStopReason, stopDetail?: string, reporting: SettlementReporting = createSettlementReporting()): Promise<DaemonSummary> => {
    const report = reporting.report;
    const stoppingForSignal = signalStop;
    if (stoppingForSignal) {
      await waitForSignalDrain(stoppingForSignal.drained);
      stopReason = "stopped";
      stopDetail = `${stoppingForSignal.signal} received; drained`;
    }
    // A bounded daemon exit waits for detached pressure judging so its failure row is not lost. A freshness/restart
    // exit leaves it for its successor. Owned services close before this wait so no pump can start new review work.
    const awaitDetachedJudging = async (): Promise<void> => {
      if (stopReason === "stale" || stopReason === "heap_pressure" || lifetimePressure.judging.size === 0) return;
      let bound: ReturnType<typeof setTimeout> | undefined;
      const outlived = await Promise.race([
        lifetimePressure.settled().then(() => false),
        new Promise<boolean>((resolve) => { bound = setTimeout(() => resolve(true), sweepWallClockBoundMs); bound.unref?.(); }),
      ]);
      clearTimeout(bound);
      if (outlived) for (const tasks of lifetimePressure.abandon()) report("dispatch.lifetime_pressure.failed", {
        tasks, error: `still judging at the ${sweepWallClockBoundMs} ms stop bound; left unjudged`,
      });
    };
    let abandonedInFlightReviews = 0;
    try { await closeOwnedServices(report); }
    finally {
      // SIGTERM already ran the full restart drain, including review intake and in-flight reviews.
      if (stopReason === "stopped" && !stoppingForSignal) {
        closeLightPassRefills();
        if (backgroundSweep) await backgroundSweep;
        abandonedInFlightReviews = await drainInFlightReviews({ boundMs: sweepWallClockBoundMs });
      }
      await awaitDetachedJudging();
    }
    if (stopReason === "stopped" && !stoppingForSignal) {
      // The pump is stopped above, so no new handoff starts; the active one finishes within the review bound.
      // A full pass leaves its inbox draft batch running past the pass, so a stop waits for it too, within the same bound.
      const [abandonedPass] = await Promise.all([
        drainImprovementActionHandoff(improvementActionPumpRef, sweepWallClockBoundMs),
        drainInboxDraftBatches(sweepWallClockBoundMs, () => {}),
      ]);
      const abandonedDraftBatches = inboxDraftBatchesInFlight();
      if (abandonedPass) {
        // Never a clean settle: the exit row and the summary both name what the bound left running.
        report("improvement.action_handoff_abandoned", { ...abandonedPass, bound_ms: sweepWallClockBoundMs });
        const what = abandonedPass.operation_id === null ? "saved-action queue read" : `handoff ${abandonedPass.operation_id}`;
        stopDetail = [stopDetail, `improvement ${what} still running at the ${sweepWallClockBoundMs} ms stop bound`].filter(Boolean).join("; ");
      }
      if (abandonedInFlightReviews > 0 || abandonedPass || abandonedDraftBatches > 0) report("daemon.stop_drain.completed", {
        abandoned_in_flight_reviews: abandonedInFlightReviews, bound_ms: sweepWallClockBoundMs,
        ...(abandonedPass ? { abandoned_improvement_pass: abandonedPass } : {}),
        ...(abandonedDraftBatches > 0 ? { abandoned_inbox_draft_batches: abandonedDraftBatches } : {}),
      });
    }
    flushIdleLaneWindow(report);
    const s: DaemonSummary = { attempted, merged, stopReason, stopDetail, costUsd, ticks };
    // W1-T9321 design 4: a process that opened its boot gate and exited without one gated cadence run is the
    // 2026-10-13 outage's shape; the exit row names it, so a repeat is one grep away. Only a boot that gated something.
    report("daemon.summary", { ...s, ...(bootGateHolds ? {
      gated_cadence_runs: gatedCadenceRuns,
      gate_opened_without_cadence: bootGateOpenedAtMs !== undefined && gatedCadenceRuns === 0,
    } : {}) });
    reporting.faults.push(...detachedReportingFaults.splice(0));
    if (reporting.faults.length) {
      s.reportingFaults = reporting.faults.map(({ phase, reason }) => ({ phase, detail: reportingFaultDetail(reason) }));
      // A hard operator STOP must stay a clean stop, not invite a supervisor restart.
      // Its separate reportingFaults still explicitly refuse delivered-report assurance.
      if (stopReason !== "stopped") s.stopReason = "error";
      s.stopDetail = [stopDetail, ...s.reportingFaults.map(({ phase, detail }) => `${phase}: ${detail}`)].filter(Boolean).join("; ");
    }
    return s;
  };
  // W1-T14768's cycle-stage cursor (written by `cycleStage` in the dispatch loop), declared before the pulse that reads it.
  let cycleStageName: string | undefined;
  let cycleStageAtMs = 0;
  let cycleStartedAtMs: number | undefined;
  // W1-T15983: what the pulse reads. It restarts the moment daemon.tick is written, before any await of the new
  // iteration, so a pulse during the tick head never names the previous iteration's last stage.
  if (deps.livenessPulse) livenessPulse = startLivenessPulse(pollIntervalMs, idleLaneClock, log,
    (sample) => reportTickLag(deps, { ...sample, lastStepBeforeBlock: deps.lastStepBeforeBlock?.(),
      ...takeSyncSpawn(deps, "pulse") }, log),
    // W1-T15983: the stage the current iteration awaits, read by the pulse's own timer while the iteration is held.
    pulseStage.read);
  const prActionPump = startPrActionPump(deps, pollIntervalMs, log);
  prActionPumpRef.stop = prActionPump.stop;
  prActionPumpRef.isBusy = prActionPump.isBusy;
  Object.assign(improvementActionPumpRef, startImprovementActionPump(deps, pollIntervalMs, log));
  // W1-T5720 — THE BOOT GATE. Tick 1 runs a light pass at once, then holds its cadences until the first full
  // pass returns or the BACKSTOP passes (10-05: first `sweep.pass` 6.7-15.8 min after `daemon.boot`). It holds
  // only what is wired: with nothing to defer, tick 1's admission keeps W1-T4998's no-wait contract.
  const adoptedAll = deps.adoptRunChildren ? deps.adoptRunChildren() : [];
  // W1-T15181: an adopted child's admission is its spawn row's time, and a shed before this boot is its marked abort row.
  // Both are read from the live rows and the restart history, which still holds them after a rotation.
  const childAdmissionAt = new Map<string, number>();
  const shedBeforeBoot = new Set<string>();
  for (const raw of [...bootReads.live, ...bootReads.history]) {
    if (!raw.includes(RUN_CHILD_SPAWNED_STEP) && !raw.includes(RUN_CHILD_ABORT_STEP)) continue;
    try {
      const row = JSON.parse(raw) as { step?: unknown; run_id?: unknown; ts?: unknown; memory_shed?: unknown };
      if (typeof row.run_id !== "string") continue;
      const at = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
      if (row.step === RUN_CHILD_SPAWNED_STEP && Number.isFinite(at)) childAdmissionAt.set(row.run_id, at);
      if (row.step === RUN_CHILD_ABORT_STEP && row.memory_shed === true) shedBeforeBoot.add(row.run_id);
    } catch (error) { void error; /* A torn ledger line supplies no admission time and marks no shed. */ }
  }
  // W1-T18813: this function waits for as long as the daemon runs, and a waiting async function keeps every local it has,
  // used again or not. Nothing below reads the boot's ledger text or rows, so they are let go here.
  Object.assign(bootReads, bootLedgerReads());
  const adoptedChildren = adoptedAll.filter((child) => child.work === undefined);
  const children = new Map<string, AdoptedRunChild>(adoptedChildren.map((child) => [child.runId, child]));
  // W1-T11129: the review-lane hook reads `children` and the build lanes, so it is installed only now that both exist,
  // and BEFORE the boot adoption below, so an adopted review child is a lane transition the CPU learner samples.
  if (laneGovernorPorts) uninstallReviewLaneTransition = installReviewLaneTransition((apply) => laneCpuTransition(apply));
  // W1-T9114: a child hosting a review or a fix dispatch holds a review slot, never a lane: it is registered with the sweep.
  // W1-T11790: a retro child adopted here is watched from adoption (its age a lower bound); the watch only observes.
  const retroWatch = retroDurationWatch(daemonClock, log);
  for (const child of adoptedAll) if (child.work) void adoptChildWork({ ...child,
    admittedAtMs: childAdmissionAt.get(child.runId) ?? Number.NaN, memoryShed: shedBeforeBoot.has(child.runId), work: child.work,
    ...(child.work.kind === "retro" ? { settled: retroWatch.watch(child.settled, { pid: child.pid, runId: child.runId, basis: "adopted" }) } : {}) }, log);
  let childMode = deps.adoptRunChildren !== undefined;
  // W1-T15171: the expedite admission settles when its run ends, fulfilled or rejected; an open PR stays tracked by the
  // history reader until it is terminal. A watch never consumes or reorders the run's own outcome.
  const settleExpeditePastWip = (taskId: string, settled: Promise<RunResult>, runId: () => string | undefined): void => {
    void settled.then(
      (result) => logExpeditePastWipSettled(expediteDeps.log, taskId, result, runId()),
      () => logExpeditePastWipSettled(expediteDeps.log, taskId, undefined, runId()),
    ).catch((e: unknown) => { console.error(`daemon: expedite settlement for ${taskId} not recorded: ${String(e)}`); });
  };
  // W1-T15171: a child adopted at boot may be the admitted build a previous daemon started; its end settles it here.
  if (deps.readExpeditePastWipHistory && adoptedChildren.length > 0) {
    void deps.readExpeditePastWipHistory().then((lines) => {
      const active = expeditePastWipActive(lines);
      for (const child of adoptedChildren) {
        if (!active || active.taskId !== child.taskId || (active.runId !== undefined && active.runId !== child.runId)) continue;
        settleExpeditePastWip(child.taskId, Promise.resolve(child.settled), () => child.runId);
      }
    }, (e: unknown) => log("drain.queue_governor.unreadable", { source: "expedite history", error: String(e) }));
  }
  const childTaskIds = (): string[] => [...children.values()].map((child) => child.taskId);
  const hasChildTask = (id: string): boolean => childTaskIds().includes(id);
  // W1-T10000: a run waiting for its child's admission is out-of-process work too; the restart abandons it.
  const pendingChildren = new Map<string, RunChildPending & { sinceMs: number }>();
  // W1-T14576: a child leaves `children` only inside the lane pool, which a waiting native target job never reaches, so the
  // target-job gate counts the children whose run has not settled. Watching a child never consumes or reorders its outcome.
  const watchedChildren = new WeakSet<AdoptedRunChild>();
  const settledChildren = new WeakSet<AdoptedRunChild>();
  const unsettledChildCount = (): number => {
    for (const child of children.values()) {
      if (watchedChildren.has(child)) continue;
      watchedChildren.add(child);
      const settle = () => { settledChildren.add(child); };
      void Promise.resolve(child.settled).then(settle, settle);
    }
    return [...children.values()].filter((child) => !settledChildren.has(child)).length;
  };
  // W1-T14576: a waiting target job's `target_job.capacity_deferred` row, at most once a minute per job, with its age.
  const targetJobDeferrals = new Map<string, { firstMs: number; loggedMs?: number }>();
  const logTargetJobDeferral = (job: DaemonKick & { repo: string; requestedAt?: string }, extra: Record<string, unknown>): void => {
    const nowMs = daemonClock.now();
    const seen = targetJobDeferrals.get(job.origin) ?? { firstMs: nowMs };
    targetJobDeferrals.set(job.origin, seen);
    if (seen.loggedMs !== undefined && nowMs - seen.loggedMs < TARGET_JOB_DEFERRAL_LOG_INTERVAL_MS) return;
    seen.loggedMs = nowMs;
    const requestedMs = job.requestedAt === undefined ? Number.NaN : Date.parse(job.requestedAt);
    const sinceMs = Number.isFinite(requestedMs) ? Math.min(requestedMs, seen.firstMs) : seen.firstMs;
    log("target_job.capacity_deferred", { task: job.taskId, origin: job.origin, repo: job.repo, ...extra, age_ms: Math.max(0, nowMs - sinceMs) });
  };
  const pauseInFlightCensus = (): { units: PauseInFlightUnit[]; count: number; oldestAgeMs: number | null; unobserved: string[] } => {
    const nowMs = daemonClock.now();
    const units: PauseInFlightUnit[] = [];
    const named = new Set<string>();
    for (const child of children.values()) {
      if (child.work !== undefined) continue;
      units.push({ kind: "run-child", name: child.taskId });
      named.add(child.taskId);
    }
    for (const [taskId, pending] of pendingChildren) {
      units.push({ kind: "run-child-pending", name: taskId, age_ms: Math.max(0, nowMs - pending.sinceMs) });
      named.add(taskId);
    }
    for (const taskId of laneCpuBuilds) if (!named.has(taskId)) units.push({ kind: "run", name: taskId });
    for (const item of restartDrainInventory()) {
      units.push({ kind: item.what === "detached" ? item.kind : item.what,
        name: item.task_id ?? (item.pr === undefined ? item.kind : `pr-${item.pr}`), age_ms: Math.max(0, nowMs - item.admitted_at_ms) });
    }
    for (const [kind, count] of Object.entries(childWorkLeftRunning())) units.push({ kind: "child-work", name: kind, count });
    if (deps.pauseInFlight) {
      try {
        units.push(...deps.pauseInFlight());
      } catch (error) {
        units.push({ kind: "census-unreadable", name: String((error as Error)?.message ?? error) });
      }
    }
    const ages = units.flatMap((unit) => unit.age_ms === undefined ? [] : [unit.age_ms]);
    return { units, count: units.reduce((n, unit) => n + (unit.count ?? 1), 0),
      oldestAgeMs: ages.length === 0 ? null : Math.max(...ages),
      unobserved: deps.pauseInFlight ? [] : ["garden-child", "judge-call"] };
  };
  let pauseEpisode: { id: string; key: string; drained: boolean } | undefined;
  let pauseEpisodeSeq = 0;
  const logPause = (detail: string, row: Record<string, unknown>, hold: PauseHoldGovernorInput | undefined): void => {
    const key = hold?.holdId ?? detail;
    const census = pauseInFlightCensus();
    if (pauseEpisode?.key !== key) pauseEpisode = { id: `${daemonClock.now()}-${++pauseEpisodeSeq}`, key, drained: false };
    const episode = pauseEpisode;
    const censusFields = { in_flight: census.units.slice(0, PAUSE_IN_FLIGHT_UNITS_CAP), in_flight_count: census.count,
      in_flight_oldest_age_ms: census.oldestAgeMs, drain_episode: episode.id,
      ...(census.unobserved.length > 0 ? { in_flight_unobserved: census.unobserved } : {}) };
    log("daemon.pause", { ...row, ...censusFields });
    if (census.count === 0 && !episode.drained) {
      if (census.unobserved.length > 0) return; // partial census: a garden child or judge call may be live
      episode.drained = true;
      log("daemon.drained", { tick: row.tick, drain_episode: episode.id, in_flight_count: 0 });
    } else if (census.count > 0 && episode.drained) {
      episode.drained = false;
      log("daemon.drain_reopened", { tick: row.tick, drain_episode: episode.id, in_flight_count: census.count, in_flight: censusFields.in_flight });
    }
  };
  if (nearLimitHeapTelemetry) {
    let sampledAttempts = attempted.length;
    let lastSample: unknown;
    nearLimitHeapObservers.set(deps, surface => {
      try {
        const tasks = new Set([...laneCpuBuilds, ...childTaskIds(), ...pendingChildren.keys()]).size;
        const reviews = inFlightReviewCount(), detached = detachedSweepActionCount();
        const sample = nearLimitHeapTelemetry.recordNearLimitHeapSample(surface, {
          active: tasks + reviews + detached, admitted: attempted.length - sampledAttempts,
          in_flight_tasks: tasks, in_flight_reviews: reviews, detached_sweep_actions: detached,
        });
        if (sample !== undefined && sample !== lastSample) { sampledAttempts = attempted.length; lastSample = sample; }
        return sample;
      } catch (error) { nearLimitFailure({ reason: error }); return undefined; }
    });
    const trace = (nearLimitHeapTelemetry as { snapshot?: () => HeapHoldTrace }).snapshot;
    heapAdmissionLatches.set(deps, createHeapAdmissionHold({ mode: deps.heapAdmissionHoldMode, clock: daemonClock, log,
      modeError: deps.heapAdmissionHoldModeError,
      readTrace: () => trace?.call(nearLimitHeapTelemetry) }));
  }
  const outOfProcess = (id: string): boolean => hasChildTask(id) || pendingChildren.has(id);
  const bootGateBoundMs = opts.bootCadenceGateBoundMs ?? BOOT_CADENCE_GATE_BOUND_MS;
  const bootGateStartedAtMs = daemonClock.now();
  const bootGateHolds = deps.sweep !== undefined && ((deps.gardens?.length ?? 0) > 0 || BOOT_GATED_CADENCES.some((k) => deps[k]));
  let bootGateTrigger: string | undefined = bootGateHolds ? undefined : "nothing_to_defer";
  // W1-T9072 — THE GATE HOLDS CADENCES, NEVER DISPATCH. Tick 1's selection reads only what the boot itself loads:
  // the tick's own `refreshMerged` builds the projection `isOpenPr`, `isCreditIndeterminate`, `openPrCount` and
  // `readQueueAdmission` read; the run-branch listing is its own per-tick read; the dispatch claim is taken inside
  // `runOne`. The two inputs the first full pass produces fail safe without it: no `planOnlyRunBranchReceipts` means
  // every pushed run branch still blocks, and no `reviewerCodeStale` means no stale-reviewer restart. So no input is
  // gated, and dispatch waits on nothing. The deferral rows are written once, on the first gated tick.
  let bootGateOpenedAtMs: number | undefined = bootGateHolds ? undefined : bootGateStartedAtMs;
  let bootCadencesDeferred = false;
  // W1-T9225 — TICK 1 STARTS THE BOOT REVIEW PASS AND NEVER AWAITS IT. Dispatch reads nothing that pass produces
  // (its effects are statuses, arms and ledger rows), and its review workers and tick 1's lanes share the existing
  // worker budget and memory admission, as on every later tick. Only the gated cadences wait for it: they run once the
  // gate is open AND this pass has settled, so W1-T5720's order (reviews before the cadences) still holds.
  let bootReviewStarted = false;
  let bootReviewInFlight = false;
  // W1-T9321 — THE GATE OPENING STARTS THE CADENCES. W1-T9072 left them, and the W1-T7690 due timer that drives them,
  // to the first iteration top after the gate opens; tick 1 waits for its lanes, and from 2026-10-13T14:24Z every core
  // process was replaced before tick 2 came, so none ran. The timer now starts the moment the gate is open AND the boot
  // review pass has settled, whichever is last. Assigned once the timer exists; until then the iteration top starts it.
  let releaseGatedCadences = (): void => {};
  const gatedCadencesReleased = (): boolean => bootGateTrigger !== undefined && !bootReviewInFlight;
  // How many gated cadence runs this process started, for the exit row (W1-T9321 design 4).
  let gatedCadenceRuns = 0;
  const deferredGardens = bootGateHolds ? (deps.gardens ?? []) : [];
  type BootWait = "first_full_pass" | "boot_review_pass";
  const bootWaitReason = (waitsFor: readonly BootWait[]): string =>
    waitsFor.length > 1 ? "first full pass and boot review pass have not settled"
      : waitsFor[0] === "boot_review_pass" ? "boot review pass has not settled" : "first full pass has not settled";
  const deferBootCadence = (cadence: string, waitsFor: readonly BootWait[] = ["first_full_pass"]): void =>
    log("daemon.boot_gate.deferred", { cadence, reason: bootWaitReason(waitsFor), waits_for: waitsFor, bound_ms: bootGateBoundMs });
  const gardens = [
    ...(deps.knowledgeGardener ? [startGarden(knowledgeGardenSpec({ ...deps.knowledgeGardener, prState: undefined }), deps.knowledgeGardener, pollIntervalMs)] : []),
    ...(bootGateHolds ? [] : (deps.gardens ?? [])).map((start) => start(pollIntervalMs)),
  ];
  gardenerRef.stop = () => {
    const failures: unknown[] = [];
    for (const garden of gardens) {
      try { garden.stop(); }
      catch (reason) { /* Every garden still gets its stop; all failures propagate in the AggregateError. */ failures.push(reason); }
    }
    if (failures.length) throw new AggregateError(failures, "owned garden cleanup failed");
  };
  if (deferredGardens.length > 0) deferBootCadence("gardens");
  const openBootGate = (trigger: string): void => {
    if (bootGateTrigger !== undefined) return;
    bootGateTrigger = trigger;
    bootGateOpenedAtMs = daemonClock.now();
    clearTimeout(bootGateTimer);
    log("daemon.boot_gate.opened", {
      trigger, waited_ms: Math.max(0, daemonClock.now() - bootGateStartedAtMs), bound_ms: bootGateBoundMs,
      pass_in_flight: sweepLiveness.inFlight,
    });
    gardens.push(...deferredGardens.map((start) => start(pollIntervalMs)));
    releaseGatedCadences();
  };
  // Unref'd: while the gate is closed the first pass's own bound timer keeps the process alive.
  const bootGateTimer = bootGateHolds ? setTimeout(() => openBootGate("backstop"), bootGateBoundMs).unref() : undefined;
  // W1-T9072 — ONE ROW PER BOOT: how long this process took to reach its first dispatch, and whether the gate was
  // open by then. Written at the first lane start, or at the first selection that admits nothing.
  const bootAtIso = daemonClock.iso();
  let bootFirstSelectionAtMs: number | undefined;
  // The last `dispatch.overlap_shadow` hold set, so an unchanged hold is ledgered once, not once per tick.
  let lastOverlapShadowSignature = "[]";
  let lastSecondaryCatalogShadowSignature: string | undefined;
  let lastMachineShareSignature: string | undefined;
  // W1-T14654: each expedited pick's lane share, written as one dispatch.expedited row when that task starts.
  const expeditedPicks = new Map<string, ExpeditedStart>();
  const machineShareStateDir = deps.fleetLane?.stateDir ?? deps.plainBackfill?.stateDir;
  // The digest outlives this process: without it each restart's first pick waited 14 to 304 s (2026-12-16) for archives an earlier one had read.
  const machineShareRotations = createLedgerRotationMemo((rows) => rows.filter((row) => row.step === "run.start"),
    { pattern: /run\.start/, holder: "daemon.machine-share", durableDigest: { reducerVersion: "1" } });
  const machineShareRowsFor = async (rows: readonly Record<string, unknown>[] | undefined): Promise<readonly Record<string, unknown>[] | undefined> => {
    if (rows === undefined) return undefined;
    if (machineShareStateDir === undefined) return rows;
    const read = await readLedgerUnionRecordsMemoized(machineShareStateDir, machineShareRotations, {
      step: ["run.start"], sinceTs: fixedClock(daemonClock.now() - MACHINE_SHARE_WINDOW_MS).iso(),
      refuseIncomplete: true, readLiveRecords: () => rows,
    });
    if (!read.ok) {
      log("dispatch.machine_share_unreadable", { unread: read.unread });
      return undefined;
    }
    return [...rows.filter((row) => row.step !== "run.start"), ...read.rows];
  };
  const machineShareFor = (plan: Plan, rows: readonly Record<string, unknown>[] | undefined, startedSince: readonly MachineShareStart[] = []): MachineShareInput | undefined => {
    if (rows === undefined) return undefined;
    const nowMs = daemonClock.now();
    const starts = machineShareStarts(rows, plan.byId, nowMs);
    return {
      queueJudgeStaleMs: queueJudgeAvailability(rows, nowMs).staleMs,
      starts: [...starts, ...startedSince.filter((s) => s.atMs !== undefined && s.atMs <= nowMs && nowMs - s.atMs <= MACHINE_SHARE_WINDOW_MS)],
      onMoved: (task, move) => {
        const signature = `${task.id}:${move.machine_starts}:${move.starts}`;
        if (signature === lastMachineShareSignature) return;
        lastMachineShareSignature = signature;
        log(MACHINE_SHARE_STEP, { task_id: task.id, ...move });
      },
    };
  };
  const opsDispatchContexts = new WeakMap<Plan, OpsDispatchContext>();
  let lastComposedOpsPlan: Plan | undefined;
  let lastOpsDispatchHold: string | undefined;
  let opsPendingHold: { sinceMs: number; reported?: "wait" | "expired" } | undefined;
  // W1-T14532: when this process last launched a move tick, and when it last said a tick was still in flight.
  let planTaskMoveTickStartedAtMs: number | undefined;
  let planTaskMoveInFlightRowAtMs: number | undefined;
  // W1-T14536: the phase the last in-flight row named.
  let planTaskMoveInFlightRowPhase: string | undefined;
  /** The label a hold is recorded and handed on under: a known outcome as itself, anything else selection_unreadable. */
  const opsDispatchHoldLabel = (reason: string): string => OPS_CATALOG_OUTCOMES.includes(reason as OpsCatalogOutcome) ||
    ["selection_unreadable", "selection_changed", "invalid_dispatch_flag", "source_pending", "source_identity_unknown",
      "primary_revision_unknown", "duplicate_task_id", "invalid_cross_catalog_dependency", "malformed"].includes(reason)
    ? reason : "selection_unreadable";
  const holdOpsDispatch = (reason: string, observation: OpsTaskDispatchRead, record?: CompositionRecordFailure): void => {
    const safeReason = opsDispatchHoldLabel(reason);
    if (safeReason === "source_pending") opsPendingHold ??= { sinceMs: daemonClock.now() };
    else opsPendingHold = undefined;
    const stage = opsCatalogRefusalStage(observation.outcome === "off" ? undefined : observation.source);
    let revision: string | undefined;
    try {
      if (observation.outcome === "selected") {
        const { publicCommit, source: { opsCommit } } = observation;
        if (CATALOG_COMMIT.test(publicCommit) && typeof opsCommit === "string" && CATALOG_COMMIT.test(opsCommit)) {
          revision = compositeCatalogRevisionKey(publicCommit, opsCommit);
        }
      }
    } catch (error) { void error; /* Unreadable revision evidence leaves the hold unkeyed. */ }
    const signature = JSON.stringify([safeReason, record?.taskId, record?.field, record?.side, stage, revision]);
    if (signature === lastOpsDispatchHold) return;
    try {
      log(OPS_CATALOG_HELD_STEP, { outcome: safeReason, ...(stage ? { refusal_stage: stage } : {}),
        ...(record?.taskId === undefined ? {} : { task_id: record.taskId }),
        ...(record === undefined ? {} : { field: record.field, side: record.side }) });
    } catch (error) { void error; /* A diagnostic failure cannot authorize ops work or stop public selection. */ }
    lastOpsDispatchHold = signature;
  };
  // W1-T14532: a hold that clears writes one row naming the hold it clears; a cycle that held nothing writes none, so
  // a hold that never clears and one that cleared silently no longer read the same in the ledger.
  const clearOpsDispatchHold = (): void => {
    if (lastOpsDispatchHold === undefined) return;
    opsPendingHold = undefined;
    let cleared = "unknown";
    try { cleared = String((JSON.parse(lastOpsDispatchHold) as unknown[])[0]); }
    catch (error) { void error; /* An unreadable signature still clears; the row names it unknown. */ }
    lastOpsDispatchHold = undefined;
    try { log(OPS_CATALOG_HOLD_CLEARED_STEP, { outcome: cleared }); }
    catch (error) { void error; /* The hold clears either way; only the diagnostic is lost. */ }
  };
  /** W1-T13681: why ops dispatch is held this iteration (the hold's own outcome label), or undefined while it is not. */
  const opsDispatchHoldReason = (): string | undefined => deps.readOpsTaskDispatch === undefined ? "ops_dispatch_unwired"
    : lastOpsDispatchHold === undefined ? undefined : String((JSON.parse(lastOpsDispatchHold) as unknown[])[0]);
  const fitsOpsPendingWait = (task: Task): boolean => resumableHandoffs.has(task.id) || expediteReason(task) !== undefined;
  const shouldRefreshOpsPendingWait = (hold: typeof opsPendingHold): boolean =>
    hold !== undefined && hold.reported !== "expired" && opsPendingBound.boundMs > 0;
  const waitForOpsDispatch = (hold: typeof opsPendingHold): boolean => {
    const { boundMs, basis, samples } = opsPendingBound;
    if (!hold || boundMs === 0 || hold.reported === "expired") return false;
    const nowMs = daemonClock.now();
    const outcome = opsPendingWaitDecision(boundMs, hold.sinceMs, nowMs);
    if (outcome !== hold.reported) {
      hold.reported = outcome;
      try { log("dispatch.ops_pending_wait", { outcome, bound_ms: boundMs, basis, samples, elapsed_ms: Math.max(0, nowMs - hold.sinceMs) }); }
      catch (error) { void error; /* A lost diagnostic does not change the wait decision. */ }
    }
    return outcome === "wait";
  };
  // W1-T13749: the per-task holds the last composed ops plan wrote, by id; a row is written when a hold starts or its
  // edge changes, and a cleared row when the id composes again, never one per tick.
  let lastOpsTaskHolds = new Map<string, string>();
  const noteOpsTaskHolds = (held: ReadonlyMap<string, CompositionHold>): void => {
    const current = new Map<string, string>();
    for (const [taskId, hold] of held) {
      const edge = compositionHoldEdge(hold);
      const signature = JSON.stringify([hold.reason, edge]);
      current.set(taskId, signature);
      if (lastOpsTaskHolds.get(taskId) === signature) continue;
      try { log("dispatch.ops_task_held", { task: taskId, outcome: hold.reason, edge }); }
      catch (error) { void error; /* A diagnostic failure cannot authorize the held task or stop the others. */ }
    }
    for (const taskId of lastOpsTaskHolds.keys()) {
      if (current.has(taskId)) continue;
      try { log("dispatch.ops_task_hold_cleared", { task: taskId }); }
      catch (error) { void error; /* The task composes either way; only the diagnostic is lost. */ }
    }
    lastOpsTaskHolds = current;
  };
  const readOpsDispatch = (primary: Plan): OpsTaskDispatchRead => {
    try { return deps.readOpsTaskDispatch?.(primary) ?? { outcome: "off" }; }
    catch (error) {
      // No private exception text becomes a row, and a failed selection never becomes permission.
      void error;
      return { outcome: "unavailable", reason: "selection_unreadable" };
    }
  };
  /** W1-T14584: what a read observation means for ops dispatch, the hold or the composed plan, recording nothing. */
  const judgeOpsDispatch = (primary: Plan, observation: Exclude<OpsTaskDispatchRead, { outcome: "off" }>):
    { held: string; record?: CompositionRecordFailure } |
    { held?: undefined; source: OpsCatalogShadowInput; publicCommit: string;
      composition: Extract<ReturnType<typeof composeSecondaryPlan>, { outcome: "ok" }> } => {
    if (observation.outcome === "unavailable") return { held: observation.reason };
    const input = observation.source;
    if (input.outcome !== "ok" || input.plan === undefined) return { held: input.outcome === "ok" ? "source_identity_unknown" : input.outcome };
    if (!CATALOG_COMMIT.test(observation.publicCommit)) return { held: "primary_revision_unknown" };
    if (typeof input.opsCommit !== "string" || !CATALOG_COMMIT.test(input.opsCommit) ||
      typeof input.identityDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.identityDigest)) return { held: "source_identity_unknown" };
    const composition = composeSecondaryPlan(primary, input.plan);
    if (composition.outcome !== "ok") return { held: composition.outcome, record: composition.field === undefined ? undefined : composition };
    return { source: input, publicCommit: observation.publicCommit, composition };
  };
  const captureOpsDispatchPlan = (primary: Plan): { plan: Plan; observation: OpsTaskDispatchRead } => {
    const observation = readOpsDispatch(primary);
    if (observation.outcome === "off") { clearOpsDispatchHold(); return { plan: primary, observation }; }
    const judged = judgeOpsDispatch(primary, observation);
    if (judged.held !== undefined) {
      holdOpsDispatch(judged.held, observation, judged.record);
      return { plan: primary, observation };
    }
    const { composition } = judged;
    clearOpsDispatchHold();
    // W1-T13749: a bad edge holds its own task and its dependants; every other task dispatches from the composed plan.
    noteOpsTaskHolds(composition.held);
    opsDispatchContexts.set(composition.plan, { publicPlan: primary, publicCommit: judged.publicCommit,
      source: judged.source, opsIds: composition.secondaryIds });
    lastComposedOpsPlan = composition.plan;
    return { plan: composition.plan, observation };
  };
  /** W1-T14584: the hold a dispatch tick hands its janitor tick, read fresh from the cached ops snapshot against `primary`:
   *  the label captureOpsDispatchPlan would record, without its row, its recorded hold or its composed plan. */
  const freshOpsDispatchHoldReason = (primary: Plan): string | undefined => {
    if (deps.readOpsTaskDispatch === undefined) return "ops_dispatch_unwired";
    const observation = readOpsDispatch(primary);
    if (observation.outcome === "off") return undefined;
    const { held } = judgeOpsDispatch(primary, observation);
    return held === undefined ? undefined : opsDispatchHoldLabel(held);
  };
  // W1-T13681 + W1-T14584: at most one move-task tick in flight, started from a cycle's top or a dispatch tick; the hold is
  // read only when a tick starts, and a start never gates dispatch.
  // W1-T14865: at most once per OPS_PR_WATCH_EVERY_MS, detached, so a slow GitHub read never holds the loop.
  const startOpsPullRequestWatch = opsPullRequestWatchTick(deps.opsPullRequestWatch,
    { clock: daemonClock, log, run: (input) => watchOpsPullRequests(input),
      // Only the watch's own rows: the once-per-head memory and the unreadable row it does not repeat.
      ledgerLines: () => (deps.readLedgerLines?.() ?? []).filter(isOpsPullRequestWatchRow) });
  // W1-T15569: the plan reconcile (a cadence child that cannot read this process's memory) holds the public status flip of
  // every task a plan move carries, so publish its preview before apply. Each tick ends by writing the move it
  // still holds, or removing the note when its pull request landed or closed, so no hold outlives the move.
  const planMoveHoldStateDir = deps.fleetLane?.stateDir ?? deps.plainBackfill?.stateDir;
  const publishPlanMoveHold = (ids: readonly string[]): void => {
    if (planMoveHoldStateDir === undefined) return;
    try { writePlanMoveActive(planMoveHoldStateDir, ids); }
    catch (error) { emitLog("plan.move.hold_unpublished", { reason: String((error as Error)?.message ?? error).slice(0, 160) }); }
  };
  const startPlanTaskMoveTick = (readHold: () => string | undefined): void => {
    if (!deps.planTaskMover) return;
    if (!detachedActionInFlight(PLAN_TASK_MOVE_ACTION)) {
      planTaskMoveTickStartedAtMs = daemonClock.now();
      planTaskMoveInFlightRowAtMs = undefined;
      planTaskMoveInFlightRowPhase = undefined;
      const mover = deps.planTaskMover;
      detachSweepAction(runPlanTaskMoveTick({ opsDispatchHold: readHold(), log, startedAtMs: planTaskMoveTickStartedAtMs,
        publishActiveIds: publishPlanMoveHold }, mover), { actionKind: PLAN_TASK_MOVE_ACTION, taskId: "DAEMON" });
      return;
    }
    // W1-T14532: a tick that never settles holds every later one; say so, with its age, at most once an hour.
    // W1-T14536: the row names the phase the tick is in, and a change of phase writes one more.
    const nowMs = daemonClock.now();
    const phase = planTaskMoveTickPhase(deps.planTaskMover);
    if (planTaskMoveInFlightRowAtMs === undefined || nowMs - planTaskMoveInFlightRowAtMs >= PLAN_TASK_MOVE_IN_FLIGHT_ROW_MS ||
      (phase !== undefined && phase !== planTaskMoveInFlightRowPhase)) {
      planTaskMoveInFlightRowAtMs = nowMs;
      planTaskMoveInFlightRowPhase = phase;
      try {
        log(PLAN_TASK_MOVE_IN_FLIGHT_STEP, {
          phase: phase ?? null,
          age_ms: planTaskMoveTickStartedAtMs === undefined ? null : Math.max(0, nowMs - planTaskMoveTickStartedAtMs),
        });
      } catch (error) { void error; /* The skip stands either way; only the diagnostic is lost. */ }
    }
  };
  const opsSelectionMatches = (captured: OpsDispatchContext, latest: OpsTaskDispatchRead): boolean =>
    latest.outcome === "selected" && latest.source.outcome === "ok" &&
    latest.publicCommit === captured.publicCommit && latest.source.identityDigest === captured.source.identityDigest &&
    latest.source.opsCommit === captured.source.opsCommit;
  const readRevokedOpsCatalog = (snapshot: Plan): OpsTaskDispatchRead | undefined => {
    const captured = opsDispatchContexts.get(snapshot);
    if (!captured) return;
    const latest = readOpsDispatch(captured.publicPlan);
    if (opsSelectionMatches(captured, latest)) return;
    if (latest.outcome === "off") clearOpsDispatchHold();
    else holdOpsDispatch(latest.outcome === "unavailable" ? latest.reason : "selection_changed", latest);
    return latest;
  };
  // W1-T17117: either main moves every few minutes, so a moved catalog refuses only a pick whose own record moved with it.
  // Every field is compared (status, verify, priority and edges all bear on a start), never the contract digest alone.
  const opsPickUnchanged = (taskId: string, captured: OpsDispatchContext, latest: OpsTaskDispatchRead): boolean => {
    if (latest.outcome !== "selected") return false;
    const judged = judgeOpsDispatch(captured.publicPlan, latest);
    if (judged.held !== undefined || !judged.composition.secondaryIds.has(taskId)) return false;
    const picked = captured.source.plan?.byId.get(taskId);
    return picked !== undefined && isDeepStrictEqual(picked, latest.source.plan?.byId.get(taskId));
  };
  const opsAdmissionStillCurrent = (task: Task, snapshot: Plan): boolean => {
    const captured = opsDispatchContexts.get(snapshot);
    // A plan without a captured ops context is the unchanged public-only selection.
    // In a captured combined plan, a task outside its ops ID set is still ordinary public work.
    if (captured === undefined) return true;
    if (!captured.opsIds.has(task.id)) return true;
    const latest = readOpsDispatch(captured.publicPlan);
    if (opsSelectionMatches(captured, latest) || opsPickUnchanged(task.id, captured, latest)) return true;
    holdOpsDispatch(latest.outcome === "unavailable" ? latest.reason : "selection_changed", latest);
    return false;
  };
  // W1-T11768: the one snapshot of an injected ops target; `null` is any refusal (never a partial Plan).
  let opsCatalogShadowPlan: Plan | null | undefined;
  let bootFirstDispatchWritten = false;
  const noteBootFirstDispatch = (outcome: { startedAtMs: number; admitted: number } | { heldReason: string }): void => {
    if (bootFirstDispatchWritten) return;
    bootFirstDispatchWritten = true;
    const sinceBoot = (atMs: number | undefined): number | null => (atMs === undefined ? null : Math.max(0, atMs - bootGateStartedAtMs));
    log("daemon.boot_first_dispatch", {
      boot_at: bootAtIso,
      gate_open_ms: sinceBoot(bootGateOpenedAtMs),
      first_selection_ms: sinceBoot(bootFirstSelectionAtMs),
      ...("heldReason" in outcome
        ? { first_run_start_ms: null, admitted_count: 0, held_reason: outcome.heldReason }
        : { first_run_start_ms: sinceBoot(outcome.startedAtMs), admitted_count: outcome.admitted }),
    });
  };

  // W1-T9631 — a restart toward the target the boot checkout could not reach would boot into the same refusal and
  // loop, so that reading is not stale (one row per tick); once main moves past it, the reading passes untouched.
  const checkoutBlockedTarget = (deps.bootCheckoutBlocked ?? process.env.RMD_BOOT_CHECKOUT_BLOCKED)?.trim() || undefined;
  let freshnessBlockedCycle = -1;
  const gateBlockedCheckout = (freshness: DaemonFreshness): DaemonFreshness => {
    if (!freshness.stale || freshness.newSha !== checkoutBlockedTarget) return freshness;
    if (freshnessBlockedCycle !== cyclesEntered) {
      freshnessBlockedCycle = cyclesEntered;
      log("daemon.freshness_blocked", { old_sha: freshness.oldSha, new_sha: freshness.newSha, reason: "boot_checkout_blocked" });
    }
    return { stale: false };
  };
  const checkFreshness = deps.checkFreshness && checkoutBlockedTarget
    ? (): DaemonFreshness | Promise<DaemonFreshness> => {
        const read = deps.checkFreshness!();
        return isPendingFreshness(read) ? read.then(gateBlockedCheckout) : gateBlockedCheckout(read);
      }
    : deps.checkFreshness;

  // W1-T3756 — an ordinary false result used to erase the distinction between a current daemon and
  // one that could not inspect itself. Log the adapter's four decision arms at the consumer, where
  // every tick sees the same answer it acts on. Injected legacy callers may omit `notStale`; only
  // the real adapter is the production evidence producer, so an absent annotation remains silent.
  const logNotStaleFreshness = (freshness: DaemonFreshness | undefined): void => {
    if (!freshness || freshness.stale || !freshness.notStale) return;
    const outcome = freshness.notStale;
    if (outcome.arm !== "unassessed") overdueRestart.clear(`no newer commit waits: ${outcome.arm}`);
    let pressureEvidence: Record<string, unknown> = {};
    if (outcome.arm === "dirty" && outcome.behind && outcome.newSha) {
      const nowMs = daemonClock.now();
      observeFreshnessAdvance(outcome.newSha, nowMs, undefined, outcome.changes);
      const { decision, withheldEvidence, bounds } = scoreFreshness(outcome.changes, nowMs);
      pressureEvidence = { behind: true, stale_since_ms: staleSinceMs, weight: decision.weight,
        age_pressure: decision.agePressure, pressure: decision.pressure, ...withheldEvidence };
      if (decision.pressure >= bounds.threshold.value && !dirtyBlockedShas.has(outcome.newSha)) {
        dirtyBlockedShas.add(outcome.newSha);
        log("daemon.freshness_blocked_dirty", { old_sha: outcome.oldSha, new_sha: outcome.newSha,
          dirty_paths: outcome.dirty_paths, ...pressureEvidence });
      }
    }
    log("daemon.freshness_not_stale", {
      arm: outcome.arm,
      ...(outcome.arm === "unassessed" ? { service_status: outcome.serviceStatus } : {}),
      ...(outcome.arm === "unassessed" && outcome.detail ? { detail: outcome.detail } : {}),
      ...(outcome.arm === "dirty" && outcome.oldSha ? { old_sha: outcome.oldSha } : {}),
      ...(outcome.arm === "dirty" && outcome.newSha ? { new_sha: outcome.newSha } : {}),
      ...(outcome.arm === "dirty" && outcome.dirty_paths ? { dirty_paths: outcome.dirty_paths } : {}),
      ...pressureEvidence,
      ...(outcome.arm === "immaterial" ? { old_sha: outcome.oldSha, new_sha: outcome.newSha } : {}),
      // W1-T9092: which list judged the advance, and how much of it lay outside the process closure (or why unread).
      ...(outcome.arm === "immaterial" && outcome.basis ? { basis: outcome.basis } : {}),
      ...(outcome.arm === "immaterial" && outcome.outsideClosure !== undefined ? { outside_closure: outcome.outsideClosure } : {}),
      ...(outcome.arm === "immaterial" && outcome.closureUnreadable ? { closure_unreadable: outcome.closureUnreadable } : {}),
    });
  };

  // W1-T6093: remember observations at both the first-cycle guard and the shared decision boundary.
  const observeFreshnessAdvance = (newSha: string, nowMs: number, heldSinceMs?: number, changes?: readonly DeployWorthChange[]): void => {
    staleSinceMs = Math.min(staleSinceMs ?? nowMs, heldSinceMs ?? nowMs);
    // W1-T12230: the first stale reading, and one a live edit held (the tree was behind earlier), date their commits from
    // the stale reading; a commit first read later, from that reading.
    const readAtMs = changeFirstReadMs.size === 0 || heldSinceMs !== undefined ? staleSinceMs : nowMs;
    for (const change of changes ?? []) changeFirstReadMs.set(change.sha, Math.min(changeFirstReadMs.get(change.sha) ?? readAtMs, readAtMs));
    for (const change of changes ?? []) if (!changeOwnFirstReadMs.has(change.sha)) changeOwnFirstReadMs.set(change.sha, nowMs);
    if (newSha !== lastAdvanceSha) {
      lastAdvanceSha = newSha;
      lastAdvanceAtMs = nowMs;
      advancesCoalesced++;
    }
  };

  // W1-T10054: busy is only work a restart interrupts; passes and release-at-once actions are `background`.
  // W1-T14662: `lanes` holds each live lane's run-child directory, undefined for a lane with no child. Under the handoff
  // switch a lane whose child the successor adopts is handed over, not interrupted, so it is not busy.
  const busyBesideLanes = (): string[] => [
    ...(inFlightReviewCount() > 0 ? ["reviews"] : []),
    ...(inboxDraftBatchesInFlight() > 0 ? ["inbox_draft"] : []),
    ...(restartInterruptibleDetachedActionCount() > 0 ? ["detached_work"] : []),
    ...(directMergeOperationsInFlight().length > 0 ? ["direct_merge"] : []),
  ];
  const scoreFreshness = (changes: readonly DeployWorthChange[] | undefined, nowMs: number,
    lanes: readonly (string | undefined)[] = [], stallShare = 0) => {
    const staleAtMs = staleSinceMs!;
    const bounds = restartBounds();
    const interruptible = restartInterruptibleDetachedActionCount();
    const handsOver = lanes.length > 0 && deps.handoff?.enabled() === true;
    const adoptableLanes = handsOver
      ? lanes.filter((dir) => dir !== undefined && deps.runChildAdoptable?.(dir) === true).length : undefined;
    const busyReasons = [...(lanes.length - (adoptableLanes ?? 0) > 0 ? ["lanes"] : []), ...busyBesideLanes()];
    const busy = busyReasons.length > 0;
    const background = {
      ...(backgroundSweep !== undefined ? { sweep_pass: true } : {}),
      ...(sweepLiveness.inFlight ? { light_pass: true } : {}),
      released_actions: Math.max(0, detachedSweepActionCount() - interruptible),
    };
    // W1-T5476: a review withheld for stale reviewer code is the lag itself stalling the review lane. An
    // unreadable ledger is named on the row and leaves the count absent: unknown, never a zero.
    let ledgerLines: readonly string[] | undefined;
    const withheld = deps.readLedgerLines ? withheldReviewsSince(deps.readLedgerLines, staleAtMs, (lines) => { ledgerLines = lines; }) : undefined;
    // W1-T15462: the same read, for the blocked-on-loaded-code rows; unread is the withheld count's own error.
    const ledgerRead = ledgerLines !== undefined ? { lines: ledgerLines } : withheld?.kind === "unreadable" ? { error: withheld.error } : undefined;
    const withheldReviews = withheld?.kind === "counted" ? withheld.withheld : undefined;
    const withheldEvidence =
      withheld === undefined
        ? {}
        : withheld.kind === "unreadable"
          ? { withheld_reviews_error: withheld.error }
          : {
              withheld_reviews: withheld.withheld,
              // W1-T5530: reported, never weighed — see withheldReviewsSince's decision.
              withheld_unreadable: withheld.unreadable,
              ...(withheld.unparseable > 0 ? { withheld_reviews_unparseable: withheld.unparseable } : {}),
            };
    // W1-T12230: each class's staleness runs from the first read of its earliest commit (observeFreshnessAdvance).
    const classSinceMs: { reviewer?: number; loop?: number } = {};
    for (const change of changes ?? []) {
      const changeClass = change.changeClass ?? "loop";
      const readAtMs = changeFirstReadMs.get(change.sha) ?? staleAtMs;
      if (changeClass !== "worker_only") classSinceMs[changeClass] = Math.min(classSinceMs[changeClass] ?? readAtMs, readAtMs);
    }
    // W1-T15401: busy, ask whether the blue-green handover could take the advance now. The drain is predicted only when
    // every busy reason is one it waits out, as deriveLatchDrainDeadline would predict it at a latch taken now.
    // The production handoff exposes a headroom probe; older adapters only implement starting a standby.
    const handoff = deps.handoff;
    const handsOff = handoff?.enabled() === true;
    const drained = busy && handsOff && handoff?.headroom !== undefined &&
      busyReasons.every((busyReason) => HANDOVER_DRAINED_BUSY_REASONS.includes(busyReason));
    const inProcessLanes = lanes.filter((dir) => dir === undefined).length;
    const handoverDrain = drained ? deriveLatchDrainDeadline(nowMs, "precise") : undefined;
    const handover = busy && handoff?.headroom ? freshnessHandover({ enabled: handsOff, busyReasons, maxDrainWaitMs: freshnessMaxDrainWaitMs,
      ...(adoptableLanes !== undefined
        ? { lanes: { inProcess: inProcessLanes, notAdoptable: lanes.length - inProcessLanes - adoptableLanes } } : {}),
      ...(handoverDrain ? { drain: handoverDrain } : {}),
      ...(drained ? { headroom: handoff.headroom() } : {}) }) : undefined;
    const question = { changes, staleSinceMs: staleAtMs, nowMs, state: freshnessPressure, withheldReviews,
      threshold: bounds.threshold, ageHorizonMs: bounds.stalenessHorizonMs,
      loopOnlyHorizonMs: bounds.loopOnlyHorizonMs ?? bounds.stalenessHorizonMs, classSinceMs, stallShare };
    const decision = decideFreshnessRestart({ ...question, busy, ...(handover ? { handover } : {}) });
    // W1-T18536: what the same advance decides once nothing is in flight.
    const onceIdle = busy ? decideFreshnessRestart({ ...question, busy: false }) : decision;
    freshnessPressure = decision.state;
    return { decision, onceIdle, busy, busyReasons, background, withheldEvidence, adoptableLanes, bounds, handover, handoverDrain, ledgerRead };
  };

  const measureLoopStalls = (nowMs: number) => {
    const startMs = Math.max(bootGateStartedAtMs, nowMs - restartBounds().minLifetimeMs);
    discardStallsBefore(startMs);
    const windowMs = Math.max(0, nowMs - startMs);
    const blockedMs = stallIntervals.reduce((total, interval) =>
      total + Math.max(0, Math.min(nowMs, interval.endMs) - Math.max(startMs, interval.startMs)), 0);
    return { blockedMs, windowMs, share: windowMs > 0 ? blockedMs / windowMs : 0 };
  };
  let freshnessDecidedAtMs: number | undefined;
  // W1-T18536: the advance of the newest decision that deferred a due restart only because work is in flight.
  let restartOnceIdle: Extract<DaemonFreshness, { stale: true }> | undefined;
  // W1-T18594: with no standby to hand over to, a due restart that waited too long keeps new reviews from starting.
  const overdueRestart = overdueRestartHold({ nowMs: () => daemonClock.now(), reviews: inFlightReviewsNow, log,
    standby: () => deps.handoff?.enabled() === true, heartbeats: async () => deps.readReviewHeartbeats?.() });
  let safeHandoverDrain: { newSha: string; atMs: number; deadline: DrainDeadline } | undefined;
  // W1-T12231: the last score's change weight and stale reading, used with the current stall share to predict release.
  let freshnessOutlook: { weight: number; staleSinceMs: number } | undefined;
  const freshnessPhases: { decision_to_latch?: number; lanes?: number; pre_exit_pass?: number; drain?: number;
    settle?: Record<string, number | Record<string, number>> } = {};
  // W1-T15462: each recurrence, while stale, of an incident a pending fix declares it ends; written once per lifetime.
  const blockedRecurrencesWritten = new Set<string>();
  const blockedReadErrorsWritten = new Set<string>();
  // W1-T15462: the union so far of this lifetime's blocked intervals, carried on each row so the successor's cycle reads
  // it whole from the newest row though rotation keeps only the newest rows of the step.
  let lifetimeBlockedIntervals: [number, number][] = [];
  const noteBlockedOnLoadedCode = (freshness: Extract<DaemonFreshness, { stale: true }>,
    read: { lines: readonly string[] } | { error: string } | undefined): void => {
    if (!deps.taskEndsIncidents || read === undefined) return;
    const fixes = pendingIncidentFixes(freshness.changes, deps.taskEndsIncidents);
    if (fixes.length === 0) return;
    if ("error" in read) {
      // Unread is not "no recurrence": name it, once per distinct error, rather than write nothing.
      if (!blockedReadErrorsWritten.has(read.error)) {
        blockedReadErrorsWritten.add(read.error);
        log("daemon.blocked_on_loaded_code_unreadable", { error: read.error, fix_task_ids: [...new Set(fixes.map((fix) => fix.taskId))] });
      }
      return;
    }
    for (const row of blockedOnLoadedCodeRows(read.lines, fixes, (sha) => changeOwnFirstReadMs.get(sha))) {
      const key = `${row.fingerprint}\u0000${row.until_ms}`;
      if (blockedRecurrencesWritten.has(key)) continue;
      blockedRecurrencesWritten.add(key);
      lifetimeBlockedIntervals = unionIntervals([...lifetimeBlockedIntervals, [row.since_ms, row.until_ms]]);
      log(BLOCKED_ON_LOADED_CODE_STEP, { ...row, code_sha: freshness.oldSha, origin_sha: freshness.newSha,
        lifetime_blocked_intervals: lifetimeBlockedIntervals });
    }
  };
  const decideFreshness = (freshness: Extract<DaemonFreshness, { stale: true }>, lanes: readonly (string | undefined)[] = []): "restart" | "defer" => {
    const nowMs = daemonClock.now();
    observeFreshnessAdvance(freshness.newSha, nowMs, freshness.staleSinceMs, freshness.changes);
    const staleAtMs = staleSinceMs!;
    const stall = measureLoopStalls(nowMs);
    const { decision, onceIdle, busy, busyReasons, background, withheldEvidence, adoptableLanes, bounds, handover, handoverDrain, ledgerRead } =
      scoreFreshness(freshness.changes, nowMs, lanes, stall.share);
    noteBlockedOnLoadedCode(freshness, ledgerRead);
    freshnessOutlook = { weight: decision.weight, staleSinceMs: staleAtMs };
    const expedite = deps.taskExpedite ? pendingExpedite(freshness.changes, deps.taskExpedite) : undefined;
    const reviewsWaiting = greenHeadsWaitingForReview(nowMs, pollIntervalMs);
    const reviewsRunning = childWorkCount("review");
    const coalesce = (scored: typeof decision): ReturnType<typeof coalesceFreshnessRestart> => coalesceFreshnessRestart({
      decision: scored, newSha: freshness.newSha, lastAdvanceAtMs: lastAdvanceAtMs!,
      staleSinceMs: staleAtMs, nowMs, window: freshnessQuietWindow, installInputsChanged: changesInstallInputs(freshness.changes),
      threshold: bounds.threshold, ageHorizonMs: decision.horizonMs ?? bounds.stalenessHorizonMs,
      lifetimeStartedAtMs: bootGateStartedAtMs, minLifetimeMs: bounds.minLifetimeMs, stallShare: stall.share,
      ...(expedite ? { expedite } : {}), ...(reviewsWaiting === undefined ? {} : { reviewsWaiting }), reviewsRunning,
    });
    const coalesced = coalesce(decision);
    const lifetimeEvidence = {
      lifetime_ms: Math.max(0, nowMs - bootGateStartedAtMs), min_lifetime_ms: bounds.minLifetimeMs,
      effective_min_lifetime_ms: freshnessMinLifetimeForStall(bounds.minLifetimeMs, stall.share),
      // W1-T14663: where the three bounds came from: the measured restarts, or the fallback and why.
      restart_bounds: bounds.evidence,
      stall_ms: stall.blockedMs, stall_window_ms: stall.windowMs, stall_pressure: decision.stallPressure ?? 0,
      ...(coalesced.reason === MIN_LIFETIME_HOLD ? { held_by: MIN_LIFETIME_HOLD } : coalesced.heldBy ? { held_by: coalesced.heldBy } : {}),
      // W1-T17764: the queue the idle release was judged on; absent when no reading was current.
      ...(reviewsWaiting === undefined ? {} : { reviews_waiting: reviewsWaiting }),
      reviews_running: reviewsRunning,
      // W1-T14360: the expedite fast path names the task and its declared reason on both rows.
      ...(coalesced.expedite
        ? { fast_path: EXPEDITE_RELEASE, expedite_task_id: coalesced.expedite.taskId, expedite_reason: coalesced.expedite.reason }
        : {}),
    };
    const action = coalesced.action === "hold" ? "defer" : coalesced.action;
    sweepLiveness.restartWaiting = action === "defer" && decision.pressure >= bounds.threshold.value &&
      lifetimeEvidence.lifetime_ms >= lifetimeEvidence.effective_min_lifetime_ms;
    restartOnceIdle = sweepLiveness.restartWaiting && coalesce(onceIdle).action === "restart" ? freshness : undefined;
    if (restartOnceIdle) {
      overdueRestart.due(freshness.newSha, lanes.length);
      overdueRestartHolds.set(deps, overdueRestart.holds);
    }
    if (action === "restart") {
      freshnessDecidedAtMs ??= nowMs;
      if (handover?.safe && handoverDrain) {
        safeHandoverDrain = { newSha: freshness.newSha, atMs: nowMs, deadline: handoverDrain };
      }
    }
    const released = ["window_quiet", "upper_age", INSTALL_INPUTS_RELEASE, EXPEDITE_RELEASE, LOOP_STALL_RELEASE].includes(coalesced.reason);
    if (coalesced.action === "hold" || freshnessHeld || released) {
      log("daemon.freshness_coalesced", {
        action: coalesced.action,
        new_sha: freshness.newSha,
        held_ms: Math.max(0, nowMs - staleAtMs),
        advances_coalesced: advancesCoalesced,
        window_ms: freshnessQuietWindow.value,
        window_reason: freshnessQuietWindow.reason,
        window_ends_at_ms: coalesced.windowEndsAtMs,
        reason: coalesced.reason,
        ...lifetimeEvidence,
      });
    }
    freshnessHeld = coalesced.action === "hold";
    log(FRESHNESS_DECISION_STEP, {
      action,
      stale_since_ms: staleAtMs,
      busy,
      busy_reasons: busyReasons,
      ...(adoptableLanes !== undefined ? { adoptable_lanes: adoptableLanes } : {}),
      // W1-T15401: whether a busy daemon could hand over now, and why not.
      ...(handover ? { handover: handover.safe ? { safe: true, detail: handover.detail } : { safe: false, reason: handover.reason } } : {}),
      background,
      weight: decision.weight,
      age_pressure: decision.agePressure,
      pressure: decision.pressure,
      reason: coalesced.action === "hold" || released ? coalesced.reason : decision.reason,
      old_sha: freshness.oldSha,
      new_sha: freshness.newSha,
      ...withheldEvidence,
      ...lifetimeEvidence,
      score_limit: bounds.threshold.value,
      staleness_horizon_ms: bounds.stalenessHorizonMs,
      // W1-T12230: the commits of the advance in each class, and the horizon of the staleness part that decided.
      change_classes: decision.changeClasses,
      horizon_ms: decision.horizonMs,
      quiet_window_ms: freshnessQuietWindow.value,
    });
    return action;
  };

  // W1-T9114: where each kind of detached work runs, from the inventory. Mode and hosts come from the host the composition root
  // installed (the same one the sweep's review path spawns through), unless a caller supplies its own. The ledger is read only
  // when the mode is not `off` and not `shadow`.
  const detachedWorkPlacements = (): Record<string, ReturnType<typeof detachedWorkPlacement>> => {
    const installed = installedDetachedWorkHost();
    const mode = deps.detachedWorkMode?.() ?? installed?.mode() ?? "off";
    const lines = mode === "on" ? deps.readLedgerLines?.() ?? [] : [];
    const evidence: DetachedWorkEvidence = {
      mode,
      hosted: deps.detachedWorkHosts?.() ?? new Set<DetachedWorkKind>(DETACHED_WORK_KINDS.filter((kind) => installed?.hosts.has(kind) === true)),
      measured: measureDrainCosts(lines), priorChild: priorChildPlacements(lines),
    };
    return Object.fromEntries(DETACHED_WORK_KINDS.map((kind) => [kind, detachedWorkPlacement(kind, evidence)]));
  };
  // The drain every restart takes before it returns: live fix workers and in-flight reviews finish (bounded),
  // best-effort cadences and CI waits are released to be re-derived after restart. Shared by the freshness exit
  // and the memory-pressure exit so neither restart can kill work the other would have waited for.
  type WaitedOn = Omit<RestartDrainInventoryEntry, "settled"> & {
    admitted?: "before_latch" | "after_latch"; settled_after_ms?: number; abandoned?: true; released?: true;
  };
  // Settlement is observed at the latch, not reconstructed from whatever remains at exit.
  const observeDrain = (startedAtMs: number, latchAtMs?: number) => {
    const items = new Map<Promise<void>, WaitedOn>();
    const watch = ({ settled, ...item }: RestartDrainInventoryEntry): void => {
      if (items.has(settled)) {
        const row = items.get(settled)!;
        row.phase = item.phase;
        delete row.released;
        return;
      }
      const row: WaitedOn = { ...item, ...(latchAtMs === undefined ? {} : {
        admitted: item.admitted_at_ms <= latchAtMs ? "before_latch" as const : "after_latch" as const,
      }) };
      items.set(settled, row);
      void settled.then(() => { row.settled_after_ms = Math.max(0, daemonClock.now() - startedAtMs); });
    };
    const snapshot = (completed = false): WaitedOn[] => {
      const waiting = completed ? new Set(restartDrainInventory().map(item => item.settled)) : undefined;
      return [...items].map(([work, row]) => ({ ...row, ...(completed && !row.released && row.settled_after_ms === undefined
        ? waiting!.has(work) ? { abandoned: true as const } : { released: true as const } : {}) }));
    };
    const release = (work: Promise<void>, phase: string): void => {
      const row = items.get(work);
      if (row) {
        row.phase = phase;
        row.released = true;
      }
    };
    return { watch, snapshot, release };
  };
  type LatchDrain = { latchAtMs: number; reviews: ReadonlySet<Promise<void>>; detached: number; started: boolean;
    observation: ReturnType<typeof observeDrain>; done?: true; deadline: DrainDeadline; handoverDeadline?: DrainDeadline;
    windowDeadlineMs: number };
  // W1-T12231 — THE DRAIN'S TIME LIMIT IS THE PREDICTED END OF THE WORK IN FLIGHT. It was the decision plus
  // `sweepWallClockBoundMs` (~9 min) whatever was in flight, and 2026-11-04..11 the drain gave up 13 reviews and 20 fix
  // rounds (median age 51 min) at it. Now each kind in flight at the decision is predicted as the recycle predicts its
  // wait (`deriveDrainWait`, deployer.ts), from its age and the measured lengths of its kind; the time limit is the
  // largest wait, at most `maxDrainWaitMs`. A kind with no measured length waits today's limit and says `no_history`.
  type DrainPrediction = { kind: string; wait_ms: number; source: DerivedDrainWait["source"] | "no_history"; samples: number;
    lanes: ReadonlyArray<{ run_id: string; age_s: number; remaining_s?: number; basis?: string }> };
  type DrainDeadline = { deadlineMs: number; source: "derived" | "no_history" | "limit"; derivedWaitMs: number;
    predictions: DrainPrediction[]; ledgerUnreadable?: string; uncapped?: true };
  const deriveLatchDrainDeadline = (
    latchAtMs: number,
    precisionOrMaxWait: "whole-seconds" | "precise" | number = "whole-seconds",
  ): DrainDeadline => {
    const agePrecision = typeof precisionOrMaxWait === "string" ? precisionOrMaxWait : "whole-seconds";
    const maxDrainWaitMs = typeof precisionOrMaxWait === "number" ? precisionOrMaxWait : undefined;
    let lines: readonly string[] = [];
    let ledgerUnreadable: string | undefined;
    try {
      lines = deps.readLedgerLines?.() ?? [];
    } catch (error) {
      // No measured length: every kind in flight waits today's limit, and the row names why.
      ledgerUnreadable = String((error as Error)?.message ?? error);
    }
    const byKind = new Map<string, RestartDrainInventoryEntry[]>();
    for (const work of restartDrainInventory()) {
      const kind = work.what === "review" ? "review" : work.what === "detached" && work.kind === "fix-dispatch" ? "fix-dispatch" : work.kind;
      byKind.set(kind, [...(byKind.get(kind) ?? []), work]);
    }
    const predictions = [...byKind].map(([kind, work]): DrainPrediction => {
      const lanes: DrainWaitLane[] = work.map((item, i) => {
        const ageS = Math.max(0, latchAtMs - item.admitted_at_ms) / 1000;
        return { runId: item.task_id ?? `${kind}-${i}`, ...(item.task_id === undefined ? {} : { taskId: item.task_id }),
          ageS: agePrecision === "precise" ? ageS : Math.floor(ageS) };
      });
      const lengths = kind === "review" ? reviewRunLengthsMs(lines) : kind === "fix-dispatch" ? fixRoundLengthsMs(lines)
        : kind === "light-pass-action" ? lightPassActionLengthsMs() : [];
      if (lengths.length === 0) return { kind, wait_ms: sweepWallClockBoundMs, source: "no_history", samples: 0,
        lanes: lanes.map((lane) => ({ run_id: lane.runId, age_s: lane.ageS })) };
      const derived = deriveDrainWait(lengths, lanes, Math.ceil(sweepWallClockBoundMs / 1000));
      return { kind, wait_ms: derived.waitS * 1000, source: derived.source, samples: derived.samples, lanes: derived.lanes };
    });
    const derivedWaitMs = Math.max(0, ...predictions.map((prediction) => prediction.wait_ms));
    const source = maxDrainWaitMs !== undefined && derivedWaitMs > maxDrainWaitMs ? "limit"
      : predictions.some((prediction) => prediction.source === "no_history") ? "no_history" : "derived";
    const waitMs = maxDrainWaitMs === undefined ? derivedWaitMs : Math.min(derivedWaitMs, maxDrainWaitMs);
    return { deadlineMs: latchAtMs + waitMs, source, derivedWaitMs, predictions,
      ...(maxDrainWaitMs === undefined ? { uncapped: true as const } : {}),
      ...(ledgerUnreadable === undefined ? {} : { ledgerUnreadable }) };
  };
  const drainDeadlineFields = (deadline: DrainDeadline, withPredictions: boolean): Record<string, unknown> => ({
    deadline_source: deadline.source, derived_wait_ms: deadline.derivedWaitMs,
    ...(deadline.uncapped ? {} : { max_drain_wait_ms: freshnessMaxDrainWaitMs }),
    drain_deadline_at: fixedClock(deadline.deadlineMs).iso(),
    ...(withPredictions ? { predictions: deadline.predictions } : {}),
    ...(deadline.ledgerUnreadable === undefined ? {} : { ledger_unreadable: deadline.ledgerUnreadable }),
  });
  let latchDrain: LatchDrain | undefined;
  // W1-T9808 — A LATCHED RESTART ADMITS NO WORK ITS DRAIN WOULD ABANDON. 2026-10-15 fixes for W1-T9113 and W1-T7699
  // started at 19:02 inside the 18:59:45 drain and were abandoned at its bound. From the latch to the exit, every
  // surface that admits a review or a fix asks this, per admission: does the kind's measured length fit the time left?
  type RestartWindow = { deadlineMs: number; lengths: { review?: number; "plan-review"?: number; "fix-dispatch"?: number }; held: number;
    latchAtMs: number; holdEnded?: true; exitDrainBegun?: true };
  let restartWindow: RestartWindow | undefined;
  // W1-T15427 (#21395 review): a signal drain admits nothing new, whatever fits its window or has no measured length.
  const signalAdmission: RestartAdmission = Object.assign((kind: Parameters<RestartAdmission>[0], surface?: Parameters<RestartAdmission>[1]) => {
    if (surface !== undefined) log("daemon.admission_held", { surface, kind, reason: "signal drain" });
    return false;
  }, { heldBy: "signal drain: the daemon is stopping and admits no new work" });
  signalAdmissionHolds.delete(deps);
  // W1-T12231 — A LIKELY RESTART HOLDS WORK BEFORE ITS DECISION. 2026-11-04..11 the drain gave up 13 reviews and 20 fix
  // rounds at its time limit in 36 exits; before the decision every one was admitted, also with the restart minutes
  // away. At `likelyFraction` of the score limit the time to the restart is known (deploy-judge.ts), so a review or a fix
  // round that cannot end before it plus `maxDrainWaitMs` is held. A build run (`dispatch-refill`) is never held here.
  const restartLikely = (): { pressure: number; timeToRestartMs: number } | undefined => {
    if (freshnessOutlook === undefined) return undefined;
    const nowMs = daemonClock.now();
    const bounds = restartBounds();
    const outlook = timeToLikelyFreshnessRestart({ ...freshnessOutlook, nowMs, threshold: bounds.threshold,
      ageHorizonMs: bounds.stalenessHorizonMs, lifetimeStartedAtMs: bootGateStartedAtMs, minLifetimeMs: bounds.minLifetimeMs,
      stallShare: measureLoopStalls(nowMs).share });
    return outlook.pressure >= freshnessLikelyFraction * bounds.threshold.value ? outlook : undefined;
  };
  let likelyLengths: { atMs: number; lengths: RestartWindow["lengths"] } | undefined;
  const likelyRestartAdmission: RestartAdmission = (kind, surface) => {
    if (kind === "dispatch-refill") return true;
    // W1-T18808: with no standby, a due restart that only running work puts off is decided once no review runs, so a review
    // admitted now is not given up. `overdueRestart` counts from the same condition and holds reviews once it lasts too long.
    if (kind !== "fix-dispatch" && restartOnceIdle !== undefined && deps.handoff?.enabled() !== true) return true;
    const likely = restartLikely();
    if (likely === undefined) return true;
    const nowMs = daemonClock.now();
    if (likelyLengths === undefined || nowMs - likelyLengths.atMs >= 60_000) {
      const measured = measuredReviewLength();
      likelyLengths = { atMs: nowMs, lengths: { review: measured.codeMs ?? measured.ms, "plan-review": measured.planMs ?? measured.ms,
        "fix-dispatch": measured.fixMs } };
    }
    const lengthMs = likelyLengths.lengths[kind];
    if (lengthMs === undefined || lengthMs <= likely.timeToRestartMs + freshnessMaxDrainWaitMs) return true;
    if (surface === undefined) return false;
    log("daemon.admission_held", { surface, kind, reason: "restart likely", time_to_restart_ms: likely.timeToRestartMs,
      measured_length_ms: lengthMs, max_drain_wait_ms: freshnessMaxDrainWaitMs, pressure: likely.pressure,
      likely_pressure: freshnessLikelyFraction * restartBounds().threshold.value });
    return false;
  };
  const restartAdmission: RestartAdmission = (kind, surface, candidateMs) => {
    if (restartWindow === undefined) return likelyRestartAdmission(kind, surface, candidateMs);
    const lengthMs = kind === "dispatch-refill" ? candidateMs : restartWindow.lengths[kind];
    if (lengthMs === undefined) return true;
    const leftMs = restartWindow.deadlineMs - daemonClock.now();
    if (leftMs > lengthMs) return true;
    if (leftMs < 0 && !restartWindow.exitDrainBegun && kind !== "fix-dispatch" && kind !== "dispatch-refill") {
      if (!restartWindow.holdEnded) log("daemon.restart_hold_ended", { kind, ...(surface === undefined ? {} : { surface }),
        since_latch_ms: Math.max(0, daemonClock.now() - restartWindow.latchAtMs), past_deadline_ms: -leftMs,
        waits_for: restartDrainInventory().map(({ what, kind: work, phase }) => ({ what, kind: work, phase })) });
      restartWindow.holdEnded = true;
      return true;
    }
    if (surface === undefined) return false;
    restartWindow.held++;
    log("daemon.admission_held", { surface, kind, reason: "restart latched", time_left_ms: Math.max(0, leftMs), measured_length_ms: lengthMs });
    return false;
  };
  const likelyAdmission: RestartAdmission = Object.assign(
    (...args: Parameters<RestartAdmission>) => restartAdmission(...args),
    { heldBy: "restart likely, and the work would outlast the predicted restart and its drain" });
  const latchedAdmission = (): RestartAdmission | undefined =>
    signalAdmissionHolds.get(deps) ?? (restartWindow ? restartAdmission : restartLikely() ? likelyAdmission : undefined);
  // W1-T18477: a restart that is only LIKELY has not closed merging, so it drops no posted pass; a decided one does.
  // Declared before the lane starts: a pass left from before the boot is read at once.
  let preparedFreshnessExit: Promise<FreshnessPass> | undefined;
  const decidedRestart = (): RestartAdmission | undefined =>
    signalAdmissionHolds.get(deps) ?? (restartWindow !== undefined || preparedFreshnessExit !== undefined ? restartAdmission : undefined);
  postedPassLaneRef.stop = startPostedPassLane(deps, decidedRestart, log, (scope) => heapHeldLightPass(deps, log, scope)).stop;
  let sweepEndedEarly = false;
  const sweepStopsForRestart = (): boolean => {
    const stop = restartWindow !== undefined || preparedFreshnessExit !== undefined;
    sweepEndedEarly ||= stop;
    return stop;
  };
  const beginLatchDrain = (latchAtMs: number, handoverDeadline?: DrainDeadline): void => {
    if (latchDrain?.latchAtMs === latchAtMs) return;
    closeDirectMergeAdmissions("freshness_latch");
    const lengths = measuredReviewLength();
    const deadline = deriveLatchDrainDeadline(latchAtMs, freshnessMaxDrainWaitMs);
    // Work admitted after the decision is drained on the exit's own bound, so its window keeps today's limit at least.
    const windowDeadlineMs = Math.max(deadline.deadlineMs, latchAtMs + Math.min(sweepWallClockBoundMs, freshnessMaxDrainWaitMs));
    restartWindow = { deadlineMs: windowDeadlineMs, held: 0, latchAtMs,
      lengths: { review: lengths.codeMs ?? lengths.ms, "plan-review": lengths.planMs ?? lengths.ms, "fix-dispatch": lengths.fixMs } };
    const reviews = new Set(inFlightReviewRunsNow());
    const detached = detachedSweepActionCount();
    const observation = observeDrain(latchAtMs, latchAtMs);
    for (const item of restartDrainInventory()) observation.watch(item);
    if (freshnessDecidedAtMs !== undefined) freshnessPhases.decision_to_latch = Math.max(0, latchAtMs - freshnessDecidedAtMs);
    latchDrain = { latchAtMs, reviews, detached, observation, deadline, handoverDeadline, windowDeadlineMs,
      started: reviews.size > 0 || detached > 0 || directMergeOperationsInFlight().length > 0 || inboxDraftBatchesInFlight() > 0 };
    if (latchDrain.started) log("daemon.freshness_drain.started", { started_at: "latch", latched_at: fixedClock(latchAtMs).iso(),
      detached_sweep_actions: detached, in_flight_reviews: reviews.size, waited_on: observation.snapshot(),
      ...drainDeadlineFields(deadline, true) });
  };
  // W1-T8172 design 2: the drain's clock admits a pass only while the time left exceeds the measured review length.
  const measuredReviewLength = (): { ms?: number; codeMs?: number; planMs?: number; fixMs?: number;
    source: "measured" | "measured_memo" | "no_history" | "unreadable"; } => {
    try {
      const lines = deps.readLedgerLines?.() ?? [];
      const ms = medianReviewRunMs(lines);
      const fixMs = medianFixRoundMs(lines);
      if (ms !== undefined) return { ms, codeMs: medianReviewRunMs(lines, false), planMs: medianReviewRunMs(lines, true), fixMs, source: "measured" };
      const memoMs = deps.readReviewMedianMs?.();
      return typeof memoMs === "number" && Number.isFinite(memoMs) && memoMs > 0
        ? { ms: memoMs, fixMs, source: "measured_memo" } : { fixMs, source: "no_history" };
    } catch (error) {
      // An unreadable timing input is no history: the clock admits as before W1-T8172, and the completion row says why.
      return { source: "unreadable" };
    }
  };
  const recycleWait = (): RestartAdmission => {
    const lengths = measuredReviewLength();
    let ledgerLines: readonly string[] = [];
    try {
      ledgerLines = deps.readLedgerLines?.() ?? [];
    } catch (error) {
      log("daemon.recycle_wait.unreadable", { reason: String((error as Error)?.message ?? error) });
    }
    return recycleWaitAdmission({ ledgerLines, stateDir: deps.fleetLane?.stateDir, nowMs: () => daemonClock.now(), paused: () => deps.checkPause?.(),
      lengthsMs: { review: lengths.codeMs ?? lengths.ms, "plan-review": lengths.planMs ?? lengths.ms } }, log);
  };

  // The drain every restart takes before it returns: live fix workers and in-flight reviews finish (bounded),
  // best-effort cadences and CI waits are released to be re-derived after restart. Shared by the freshness exit
  // and the memory-pressure exit so neither restart can kill work the other would have waited for.
  type FreshnessPass = "skipped_ran_since_latch" | "skipped_ran_since_stale" | "awaited_in_flight" | "no_sweep_at_exit";
  type ExitPass = {
    kind: FreshnessPass; settled: Promise<void>; overlapped: boolean; overlapMs: number; limitAtMs?: number;
    /** With a hand-over started, the drain deadline: a ready standby ends the wait here (Craig 2026-11-24). */
    standbyLimitAtMs?: number;
    /** Records pre_exit_pass once: when the pass settles, or at its limit when the exit goes without it (#19797 review). */
    record?: () => void;
  };
  /** W1-T13888: the exit waits for an in-flight pass until its limit, `maxDrainWaitMs` after the latch or the exit,
   *  then goes without it. The pass ends between pull requests only at its own checkpoints, and on 2026-11-20 one
   *  stuck inside its prelude held a requested restart for 2,350,250 ms (4 of 53 exits in 7 days passed 30 min). */
  const passWithinLimit = async (pass: ExitPass): Promise<void> => {
    if (pass.limitAtMs === undefined) return pass.settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let standbyTimer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<"limit">((resolve) => { timer = setTimeout(() => resolve("limit"), Math.max(0, pass.limitAtMs! - daemonClock.now())); });
    // A pass is in process, so what it has not posted is redone by the successor; a standby that is not ready keeps
    // the wait to its limit, as before.
    const standbyAtMs = pass.standbyLimitAtMs;
    const attemptStarted = handoffStart;
    const standby = standbyAtMs === undefined || attemptStarted === undefined ? undefined
      : new Promise<"standby_ready">((resolve) => {
        standbyTimer = setTimeout(() => {
          void attemptStarted.then(async (attempt) => { if (attempt && await attempt.ready()) resolve("standby_ready"); });
        }, Math.max(0, standbyAtMs - daemonClock.now()));
      });
    const outcome = await Promise.race([pass.settled.then(() => "settled" as const), limit, ...(standby ? [standby] : [])]);
    clearTimeout(timer);
    clearTimeout(standbyTimer);
    if (outcome !== "settled") {
      pass.record?.();
      const limitAtMs = outcome === "standby_ready" ? standbyAtMs! : pass.limitAtMs;
      log("daemon.freshness_pre_exit_pass_abandoned", { pre_exit_pass: pass.kind, max_drain_wait_ms: freshnessMaxDrainWaitMs,
        limit_at: fixedClock(limitAtMs).iso(), ...(outcome === "standby_ready" ? { ended_by: "standby_ready" } : {}) });
    }
  };
  const drainBeforeRestart = async (
    stepPrefix: "daemon.freshness_drain" | "daemon.memory_drain" | "daemon.signal_drain", latchAtMs?: number, pass?: ExitPass,
    exitDeadlineAtMs?: number, measuredExitDrain?: DrainDeadline, signalDeadline?: DrainDeadline,
  ): Promise<void> => {
    const fromLatch = stepPrefix === "daemon.freshness_drain" && latchAtMs !== undefined &&
      latchDrain?.latchAtMs === latchAtMs && !latchDrain.done ? latchDrain : undefined;
    if (fromLatch) fromLatch.done = true;
    if (stepPrefix === "daemon.freshness_drain" && restartWindow) restartWindow.exitDrainBegun = true;
    const exitAtMs = daemonClock.now();
    const observation = fromLatch?.observation ?? observeDrain(exitAtMs, latchAtMs);
    for (const item of restartDrainInventory()) observation.watch(item);
    const detachedAtFreshness = detachedSweepActionCount();
    const directMergesAtFreshness = directMergeOperationsInFlight().length;
    // W1-T9114: the inventory says where each kind runs. A child is left running, never waited for; what is still in process is awaited.
    const placements = detachedWorkPlacements();
    const childrenLeft = childWorkLeftRunning();
    const hasChildrenLeft = Object.keys(childrenLeft).length > 0;
    // A light pass's review sat in no registry the drain waited on, so the exit killed it mid-judgement.
    const reviewsAtExit = inFlightReviewRunsNow();
    const reviewsAtFreshness = reviewsAtExit.length;
    const latchStarted = fromLatch?.started === true ? fromLatch : undefined;
    const measuredDeadline = measuredExitDrain && (fromLatch ? measuredExitDrain : {
      ...measuredExitDrain, deadlineMs: Math.max(measuredExitDrain.deadlineMs, exitAtMs + sweepWallClockBoundMs),
    });
    const latchDeadline = stepPrefix === "daemon.freshness_drain"
      ? measuredDeadline ?? (fromLatch ?? latchDrain)?.deadline
      : signalDeadline;
    if (detachedAtFreshness > 0 || reviewsAtFreshness > 0 || directMergesAtFreshness > 0 ||
        inboxDraftBatchesInFlight() > 0 || latchStarted || hasChildrenLeft || pass?.overlapped) {
      const drainStartedAtMs = latchStarted ? latchStarted.latchAtMs : exitAtMs;
      const latchFields = fromLatch ? { started_at: fromLatch.started ? "latch" : "exit", latched_at: fixedClock(fromLatch.latchAtMs).iso() }
        : stepPrefix === "daemon.freshness_drain" ? { started_at: "exit" } : {};
      if (!latchStarted) log(`${stepPrefix}.started`, {
        ...latchFields,
        detached_sweep_actions: detachedAtFreshness,
        in_flight_reviews: reviewsAtFreshness,
        waited_on: observation.snapshot(),
        ...(latchDeadline ? drainDeadlineFields(latchDeadline, true) : {}),
      });
      // Work admitted by an overlapping pass shares the latch's admission window, including work not yet in the
      // inventory; without one, what was in flight at the latch waits for its predicted end (W1-T12231).
      const existingLatchDeadline = pass?.overlapped ? fromLatch?.windowDeadlineMs : fromLatch?.deadline.deadlineMs;
      const existingDeadlineAtMs = existingLatchDeadline ?? exitAtMs + sweepWallClockBoundMs;
      const workDeadlineAtMs = exitDeadlineAtMs ?? (measuredDeadline
        ? pass?.overlapped ? Math.max(measuredDeadline.deadlineMs, existingDeadlineAtMs) : measuredDeadline.deadlineMs
        : existingDeadlineAtMs);
      const latchLeftMs = Math.max(0, workDeadlineAtMs - exitAtMs);
      const seen = new Set(reviewsAtExit);
      const settled = new Set<Promise<void>>();
      const watch = (reviews: Iterable<Promise<void>>): void => {
        for (const review of reviews) { seen.add(review); void review.then(() => settled.add(review)); }
      };
      watch(reviewsAtExit);
      const afterLatch = (): Promise<void>[] => fromLatch ? [...seen].filter((review) => !fromLatch.reviews.has(review)) : [];
      const reviewBoundMs = pass?.overlapped !== true && afterLatch().length > 0 ? sweepWallClockBoundMs : latchLeftMs;
      let detachedBoundMs = latchLeftMs;
      if (fromLatch && detachedAtFreshness > 0 && pass?.overlapped !== true) {
        const sinceLatchMs = exitAtMs - fromLatch.latchAtMs;
        const live = await drainDetachedSweepActions({ boundMs: 0 });
        if (live.some((action) => action.ageMs < sinceLatchMs)) detachedBoundMs = sweepWallClockBoundMs;
      }
      const deadlineMs = exitAtMs + Math.max(reviewBoundMs, detachedBoundMs);
      const reviewLength = stepPrefix === "daemon.freshness_drain" ? measuredReviewLength() : undefined;
      // W1-T4053 — REVIEWS KEEP FLOWING THROUGH THE DRAIN. With the clock stopped, 42 drains in three days
      // held 327 minutes with no review admitted. A review-only clock runs BESIDE the drain, never inside it
      // (W1-T2744), and its stop awaits a pass already posting, exactly as the drain awaits a detached fix.
      // Only a detached action earns that clock: a drain for reviews alone admits nothing new.
      if (reviewLength) restartWindow = { latchAtMs: exitAtMs, ...restartWindow, exitDrainBegun: true, deadlineMs, held: restartWindow?.held ?? 0, lengths: { review: reviewLength.codeMs ?? reviewLength.ms,
        "plan-review": reviewLength.planMs ?? reviewLength.ms, "fix-dispatch": reviewLength.fixMs } };
      // W1-T15427 (#21395 review): a signal drain runs no review clock; the process exits after it.
      const drainReviewClock = detachedAtFreshness > 0 && stepPrefix !== "daemon.signal_drain"
        ? startInterphaseReviewClock(deps, pollIntervalMs, log, "drain", latchedAdmission()) : undefined;
      let abandoned: Awaited<ReturnType<typeof drainDetachedSweepActions>>;
      let abandonedReviews: number;
      // W1-T15427 (#21395 review): a review the first wait gave up on settles when it is aborted, so the second wait no
      // longer sees it. The count is every review either wait gave up on, each once.
      const abandonedReviewRuns = new Set<Promise<void>>();
      const countAbandonedReviews = (returned: number): number => Math.max(returned, abandonedReviewRuns.size);
      let unresolvedMerges: DirectMergeOperation[];
      let reviewPasses = 0;
      let reviewPassesHeld = 0;
      const drainDetached = (boundMs: number) => drainDetachedSweepActions({
        boundMs, freshness: true, onWait: observation.watch,
        onRelease: (action, work) => {
          observation.release(work, action.phase);
          log("daemon.detached_action_released", {
            action_kind: action.actionKind, task_id: action.taskId,
            age_ms: action.ageMs, phase: action.phase, reason: action.reason,
          });
        },
      });
      // An overlapping sweep can start the rung at its tail. Check after that pass, using the same deadline.
      const passDrain = pass?.overlapped ? passWithinLimit(pass) : Promise.resolve();
      // W1-T15427: a signal drain's inbox batches share its derived deadline, which no maxDrainWaitMs caps.
      const draftDeadlineMs = signalDeadline ? signalDeadline.deadlineMs : Math.min(
        exitDeadlineAtMs ?? fromLatch?.windowDeadlineMs ?? exitAtMs + sweepWallClockBoundMs,
        pass?.limitAtMs ?? exitAtMs + freshnessMaxDrainWaitMs,
      );
      try {
        [abandoned, abandonedReviews, unresolvedMerges] = await Promise.all([
          drainDetached(detachedBoundMs),
          drainInFlightReviews({ boundMs: reviewBoundMs, onWait: observation.watch,
            onAbandon: (item, ageMs) => { abandonedReviewRuns.add(item.settled); log("daemon.in_flight_review_abandoned", {
              kind: item.kind, ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
              ...(item.pr === undefined ? {} : { pr: item.pr }), admitted_at_ms: item.admitted_at_ms, age_ms: ageMs,
              bound_ms: reviewBoundMs,
            }); },
            closeRefills: pass?.overlapped !== true && placements.review?.placement !== "child" }).then(countAbandonedReviews),
          drainDirectMergeOperations({ boundMs: detachedBoundMs, onWait: (operation) => observation.watch(directMergeRestartItem(operation)) }),
          passDrain.then(() => drainInboxDraftBatches(draftDeadlineMs - daemonClock.now(), observation.watch)),
        ]);
      } finally {
        const stopped = drainReviewClock ? await drainReviewClock.stop() : undefined;
        reviewPasses = stopped?.passes ?? 0;
        reviewPassesHeld = stopped?.held ?? 0;
      }
      if (drainReviewClock || (pass?.overlapped && (inFlightReviewCount() > 0 || detachedSweepActionCount() > 0))) {
        watch(inFlightReviewRunsNow());
        const boundMs = Math.max(0, deadlineMs - daemonClock.now());
        [abandoned, abandonedReviews] = await Promise.all([
          pass?.overlapped ? drainDetached(boundMs) : Promise.resolve(abandoned),
          drainInFlightReviews({ boundMs, onWait: observation.watch,
            onAbandon: (item, ageMs) => { abandonedReviewRuns.add(item.settled); log("daemon.in_flight_review_abandoned", {
              kind: item.kind, ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
              ...(item.pr === undefined ? {} : { pr: item.pr }), admitted_at_ms: item.admitted_at_ms, age_ms: ageMs, bound_ms: boundMs,
            }); }, closeRefills: placements.review?.placement !== "child" }).then(countAbandonedReviews),
        ]);
      }
      if (unresolvedMerges.length > 0) cancelUnsubmittedDirectMerges();
      for (const operation of unresolvedMerges) {
        log("daemon.direct_merge_unresolved", {
          pr: operation.prNumber ?? null, pr_url: operation.prUrl, head_sha: operation.headSha ?? null, phase: operation.phase,
          outcome: operation.phase === "write-submitted" ? "unknown_write" : "cancelled_before_write",
          age_ms: Math.max(0, daemonClock.now() - operation.admittedAtMs), bound_ms: detachedBoundMs,
        });
      }
      for (const action of abandoned) {
        const release = await abandonDetachedSweepAction(action);
        log("daemon.detached_action_abandoned", {
          ...release,
          action_kind: action.actionKind,
          task_id: action.taskId,
          age_ms: action.ageMs,
          bound_ms: sweepWallClockBoundMs,
        });
      }
      const nowMs = daemonClock.now();
      log(`${stepPrefix}.completed`, {
        ...latchFields,
        waited_on: observation.snapshot(true),
        detached_sweep_actions: latchStarted ? latchStarted.detached : detachedAtFreshness,
        remaining_detached_sweep_actions: detachedSweepActionCount(),
        abandoned_detached_sweep_actions: abandoned.length,
        unresolved_direct_merges: unresolvedMerges.length,
        in_flight_reviews: latchStarted ? latchStarted.reviews.size : reviewsAtFreshness,
        abandoned_in_flight_reviews: abandonedReviews,
        detached_children_left_running: childWorkLeftRunning(),
        detached_work_placement: Object.fromEntries(Object.entries(placements).map(([kind, p]) => [kind, p.placement])),
        review_passes: reviewPasses,
        duration_ms: Math.max(0, nowMs - drainStartedAtMs),
        ...(stepPrefix === "daemon.freshness_drain" ? {
          in_flight_reviews_at_exit: reviewsAtFreshness,
          exit_wait_ms: Math.max(0, nowMs - exitAtMs),
          exit_bound_ms: Math.max(reviewBoundMs, detachedBoundMs),
          review_passes_held: reviewPassesHeld,
          review_length_ms: reviewLength?.ms ?? null,
          review_length_source: reviewLength?.source,
          admissions_held_after_latch: restartWindow?.held ?? 0,
          ...(latchDeadline ? drainDeadlineFields(latchDeadline, false) : {}),
          ...(pass ? { pre_exit_pass: pass.kind, pass_overlap_ms: pass.overlapMs } : {}),
        } : {}),
        ...(signalDeadline ? { exit_bound_ms: Math.max(reviewBoundMs, detachedBoundMs), ...drainDeadlineFields(signalDeadline, false) } : {}),
        ...(fromLatch ? {
          admitted_after_latch: afterLatch().length,
          abandoned_admitted_after_latch: afterLatch().filter((review) => !settled.has(review)).length,
        } : {}),
      });
    }
    if (stepPrefix === "daemon.freshness_drain") {
      freshnessPhases.drain = (freshnessPhases.drain ?? 0) + Math.max(0, daemonClock.now() - exitAtMs - (pass?.overlapMs ?? 0));
    }
  };
  // W1-T15427 — A SIGTERM TAKES THE RESTART DRAIN. 11-16..11-30, 24 core boots followed a predecessor's
  // daemon.signal_exit with no drain row: a deploy or operator recreate killed its in-flight reviews uncounted. The
  // drain is the freshness exit's own, with nothing latched: its bound is the predicted end of the work in flight at
  // the signal (deriveLatchDrainDeadline), never capped by maxDrainWaitMs, so measured work alone sets the wait. Its
  // started row is written before the first await, so a kill mid-drain still leaves the inventory. Admission closes
  // to every new review, fix, and build run at the signal; the loop waits and stops.
  let signalHeldBy: string | undefined;
  const drainForSignal: SignalDrain = (signal) => {
    if (signalStop) return signalStop.drained;
    signalHeldBy = `signal drain: ${signal} received`;
    signalAdmissionHolds.set(deps, signalAdmission);
    closeDirectMergeAdmissions("signal_exit");
    const startedAtMs = daemonClock.now();
    const deadline = deriveLatchDrainDeadline(startedAtMs);
    const drained = drainBeforeRestart("daemon.signal_drain", undefined, undefined, deadline.deadlineMs, undefined, deadline);
    signalStop = { signal, drained };
    return drained;
  };
  if (deps.registerSignalDrain) withdrawSignalDrain = deps.registerSignalDrain(drainForSignal);
  // #21395 review: build admission closes at the signal too (holdWorkerAdmission, decideRefill, admitAtStart), since
  // a run started during the drain is killed by the exit that follows it.
  const signalHoldReason = (): string | undefined => signalHeldBy;

  // One stale-exit path for both freshness boundaries. Both must preserve the same install, bounded pass, named
  // ledger and stale summary contract; duplicating that sequence would let them drift (W1-T2845).
  // W1-T14545: started with the exit's preparation, so the standby boots while this daemon drains.
  let handoffStart: Promise<HandoffAttempt | undefined> | undefined;
  let measuredStandbyReady: Promise<boolean> | undefined;
  let advanceEvidence: { stale_since_ms: number; last_pass_completed_ms: number | null } | undefined;
  const prepareFreshnessExit = async (
    freshness: Extract<DaemonFreshness, { stale: true }>,
    dispatchLatchAtMs?: number,
    advanceSinceMs?: number,
  ): Promise<FreshnessPass> => {
    closeDirectMergeAdmissions("freshness_exit");
    // Watchdog requests restart this process in place at its current code sha. Only a code advance has a
    // different tree for a standby to run, so never prepare a handover for the same-sha request path.
    if (deps.handoff?.enabled() && freshness.restartRequest === undefined &&
        (deps.loadedCodeSha ?? freshness.oldSha) !== freshness.newSha) {
      handoffStart ??= deps.handoff.begin(freshness.newSha);
    }
    const exitLatch = dispatchLatchAtMs !== undefined && latchDrain?.latchAtMs === dispatchLatchAtMs ? latchDrain : undefined;
    const plannedExitDrain = dispatchLatchAtMs === undefined
      ? freshness.restartRequest === undefined && safeHandoverDrain?.newSha === freshness.newSha ? safeHandoverDrain.deadline : undefined
      : exitLatch?.handoverDeadline;
    if (plannedExitDrain && handoffStart) {
      measuredStandbyReady ??= handoffStart.then((attempt) => attempt?.ready() ?? false);
    }
    // Install BEFORE the loop stops, so the relaunched process inherits deps matching the new sha (W1-T151).
    if (freshness.installNeeded) {
      deps.runInstall?.();
    }
    // A pass completed since the dispatch latch (W1-T8170) or since the advance (W1-T9352) is not repeated.
    // W1-T12237: the exit starts no pass; a running pass is awaited and ends between pull requests.
    let preExitPass: FreshnessPass = "no_sweep_at_exit";
    const lastPassCompletedAtMs = sweepLiveness.lastCompletedAtMs;
    if (advanceSinceMs !== undefined) {
      advanceEvidence = { stale_since_ms: advanceSinceMs, last_pass_completed_ms: lastPassCompletedAtMs ?? null };
    }
    const passStartedAtMs = daemonClock.now();
    let pendingPass: Promise<unknown> | undefined;
    if (backgroundSweep) {
      preExitPass = "awaited_in_flight";
      pendingPass = backgroundSweep;
    } else if (dispatchLatchAtMs !== undefined && sweepLiveness.lastCompletedAtMs !== undefined &&
      sweepLiveness.lastCompletedAtMs > dispatchLatchAtMs) {
      preExitPass = "skipped_ran_since_latch";
    } else if (dispatchLatchAtMs === undefined && advanceSinceMs !== undefined && lastPassCompletedAtMs !== undefined &&
      lastPassCompletedAtMs > advanceSinceMs) {
      preExitPass = "skipped_ran_since_stale";
    }
    const pass: ExitPass = { kind: preExitPass, settled: Promise.resolve(),
      overlapped: dispatchLatchAtMs !== undefined && pendingPass !== undefined, overlapMs: 0,
      ...(pendingPass ? { limitAtMs: (dispatchLatchAtMs ?? passStartedAtMs) + freshnessMaxDrainWaitMs } : {}) };
    // With a hand-over started, a ready standby ends the wait for the pass at the latch's drain deadline.
    // W1-T14824 (OPERATOR RULING 2026-11-25 13:52Z, "End it once the standby is ready"): from the drain deadline itself, not
    // the end of the latch's drain window, so a standby that is ready, or becomes ready, past the deadline ends the wait.
    const latchDeadline = exitLatch && (plannedExitDrain ?? exitLatch.deadline).deadlineMs;
    if (pendingPass && handoffStart && latchDeadline !== undefined && latchDeadline < pass.limitAtMs!) pass.standbyLimitAtMs = latchDeadline;
    const recordPass = () => {
      if (!pendingPass || freshnessPhases.pre_exit_pass !== undefined) return;
      freshnessPhases.pre_exit_pass = Math.max(0, daemonClock.now() - passStartedAtMs);
      if (pass.overlapped) pass.overlapMs = freshnessPhases.pre_exit_pass;
    };
    pass.record = recordPass;
    pass.settled = Promise.resolve(pendingPass).then(recordPass);
    if (!pass.overlapped) { await passWithinLimit(pass); recordPass(); }
    // W1-T5721: protect live fix workers; cadences and CI waits are re-derived after restart.
    // The caller stops its interphase clock before the final pass (W1-T2865).
    // Standby preparation and readiness overlap the sweep and the original cold drain window.
    // Increase the work wait only after the standby can actually take over.
    const coldDeadlineAtMs = daemonClock.now() + sweepWallClockBoundMs;
    const standbyReady = measuredStandbyReady ? await measuredStandbyReady : false;
    await drainBeforeRestart("daemon.freshness_drain", dispatchLatchAtMs, pass,
      dispatchLatchAtMs === undefined && measuredStandbyReady && !standbyReady ? coldDeadlineAtMs : undefined,
      standbyReady ? plannedExitDrain : undefined);
    return preExitPass;
  };
  // W1-T18714: a pause outranks a decided restart, so the loop goes on instead of exiting. Everything the decision set is
  // undone here. On 2026-12-24 the prepared exit stayed set for the 57 minutes of a container recycle: it reads as "a restart
  // is decided", so all 11 sweeps of that wait ended before their walk and no passed pull request was merged by one.
  const withdrawDecidedRestart = (): void => {
    restartWindow = undefined;
    latchDrain = undefined;
    preparedFreshnessExit = undefined;
    sweepEndedEarly = false;
    measuredStandbyReady = undefined;
    // The standby runs the code of this decision; the next one starts its own.
    void handoffStart?.then((attempt) => attempt?.abort("restart_withdrawn", "a pause outranked the decided restart"));
    handoffStart = undefined;
    openDirectMergeAdmissions();
  };
  const stopForFreshness = async (
    freshness: Extract<DaemonFreshness, { stale: true }>, dispatchLatchAtMs?: number, advanceSinceMs?: number,
  ): Promise<DaemonSummary> => {
    const preExitPass = await (preparedFreshnessExit ??= prepareFreshnessExit(freshness, dispatchLatchAtMs, advanceSinceMs));
    deps.takeRequestedHeapSnapshot?.();
    // W1-T14545: the drain is done; a ready standby takes over, and anything else is today's exit.
    const handoff = handoffStart ? await handoffStart : undefined;
    const standbyAvailable = measuredStandbyReady === undefined || await measuredStandbyReady;
    const handedOff = handoff && standbyAvailable ? await handoff.ready() : false;
    const requested = freshness.restartRequest;
    const detail = requested
      ? `restart in place requested by ${requested.origin} at ${requested.requestedAt}`
      : `origin/main advanced ${freshness.oldSha.slice(0, 7)}..${freshness.newSha.slice(0, 7)} ` +
        `past this process's boot sha`;
    if (deps.onLifetimePressure !== undefined) {
      const tasks = new Set([...lifetimePressureLeftToSuccessor, ...lifetimePressureTasks.keys(), ...lifetimePressure.judging]);
      if (tasks.size > 0) log("dispatch.lifetime_pressure.left_to_successor", { tasks: [...tasks] });
    }
    log("daemon.freshness_exit", { children_left_running: [...children.values()].map((child) => child.runId),
      phases_ms: { ...freshnessPhases, ...(freshnessDecidedAtMs === undefined ? {} : {
        total: Math.max(0, daemonClock.now() - freshnessDecidedAtMs),
      }) },
      // W1-T11327: the request-to-exit time; the next `daemon.boot` row closes the request-to-boot span.
      ...(requested ? { restart_request: { origin: requested.origin, requested_at: requested.requestedAt,
        request_to_exit_ms: Math.max(0, daemonClock.now() - Date.parse(requested.requestedAt)) } } : {}) });
    log("daemon_selfrestart_for_freshness", { old_sha: freshness.oldSha, new_sha: freshness.newSha, pre_exit_pass: preExitPass,
      ...(advanceSinceMs !== undefined && advanceEvidence ? advanceEvidence : {}),
      ...(sweepEndedEarly ? { sweep_ended_early: true } : {}) });
    if (handoff && handedOff) {
      const handedOffSummary = await summary("stale", `${detail}; handed off to standby ${handoff.runId}`);
      handoff.yieldTo([...children.values()].map((child) => child.runId));
      return { ...handedOffSummary, handedOff: true };
    }
    return summary("stale", detail);
  };
  // W1-T11327: a RESTART_REQUESTED marker is a freshness decision with no advance, so it skips scoring, coalescing and
  // the minimum-lifetime hold. One written before this loop started was answered by this boot and is only ledgered.
  const takeRestartRequest = (at: "cycle_top" | "dispatch_tick"): Extract<DaemonFreshness, { stale: true }> | undefined => {
    const request = deps.consumeRestartRequest?.();
    if (!request) return undefined;
    const nowMs = daemonClock.now();
    const requestedAtMs = Date.parse(request.requestedAt);
    const answeredByBoot = requestedAtMs < bootGateStartedAtMs;
    log("daemon.restart_request_consumed", { origin: request.origin, requested_at: request.requestedAt, at,
      request_age_ms: Math.max(0, nowMs - requestedAtMs), ...(answeredByBoot ? { answered_by_boot: true } : {}) });
    if (answeredByBoot) return undefined;
    freshnessDecidedAtMs ??= nowMs;
    const sha = request.codeSha ?? "unknown";
    return { stale: true, oldSha: sha, newSha: sha, restartRequest: { origin: request.origin, requestedAt: request.requestedAt } };
  };

  // One per-task block-reasoning processor, shared by the single-task tick and the multi-lane batch, so how a solo
  // dispatch's result is judged cannot fork from how one lane's is judged. Extracted verbatim from the earlier loop
  // body. The plan value is a parameter, never closed over, because the binding is rebound every tick; and it
  // returns a disposition so a caller can finish every sibling's bookkeeping before parking the affected subtree.
  // Forensics: docs/forensics/daemon.md.
  // The raw reader, as the tick's memoized snapshot predates the run. No anchor states a renewal cadence today
  // (`rmd-dispatch claim <pid>@<host> <iso>` plus its newest `renewed` line), so the environmental cooldown bounds it.
  const deferClaimHeldTask = (taskId: string, runId: string, report: typeof emitLog): void => {
    if (ledgerReader === undefined) return;
    let refusal: ClaimHeldRefusal | undefined;
    try {
      refusal = claimHeldRefusalFrom(ledgerReader(), taskId, runId);
    } catch (error) {
      report("dispatch.claim_held_evidence_unreadable", { task: taskId, run_id: runId,
        error: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    if (refusal === undefined) return;
    const nowMs = daemonClock.now();
    const untilMs = nowMs + ENVIRONMENTAL_BLOCK_COOLDOWN_MS;
    claimHeldDeferrals.set(taskId, { ref: refusal.ref, sinceMs: Number.isFinite(refusal.refusedAtMs) ? refusal.refusedAtMs : nowMs, untilMs });
    report("dispatch.claim_held_deferred", {
      task_id: taskId,
      task: taskId,
      run_id: runId,
      ref: refusal.ref,
      holder: refusal.holder ?? null,
      ...(refusal.holderIdentity !== undefined ? { holder_identity: refusal.holderIdentity } : {}),
      deferred_until: fixedClock(untilMs).iso(),
      bound_ms: ENVIRONMENTAL_BLOCK_COOLDOWN_MS,
      bound_basis: "environmental_cooldown",
    });
  };

  // W1-T13248: counts one settled run toward this batch. Refused before spend is a held or unreachable claim; a run
  // that passed its claim minted a `dispatch.claim` created row; anything else is neither and breaks the streak.
  const noteClaimOutcome = (task: Task, result: RunResult, report: typeof emitLog): void => {
    claimStallBatch.admitted++;
    if (result.verdict === "blocked_inflight" || result.verdict === "blocked_git_fetch") {
      let refusal: ClaimHeldRefusal | undefined;
      try {
        refusal = ledgerReader === undefined ? undefined : claimHeldRefusalFrom(ledgerReader(), task.id, result.runId);
      } catch (error) {
        report("dispatch.claim_stall.evidence_unreadable", { task: task.id, run_id: result.runId,
          error: String((error as Error)?.message ?? error).slice(0, 300) });
      }
      claimStallBatch.refused.push({ taskId: task.id, runId: result.runId, ...(refusal !== undefined ? { refusal } : {}) });
      return;
    }
    // Whether this run passed its claim is only read (once, at settle) while a page is open and could close.
    claimStallBatch.others.push({ taskId: task.id, runId: result.runId });
  };

  // The first of this batch's non-refused runs that minted a `dispatch.claim` created row, if the ledger shows one.
  const firstClaimPassingRun = (others: ReadonlyArray<{ taskId: string; runId: string }>):
    { taskId: string; runId: string } | undefined => {
    if (ledgerReader === undefined || others.length === 0) return undefined;
    try {
      const created = new Set<string>();
      for (const raw of ledgerReader()) {
        if (!raw.includes('"dispatch.claim"') || !raw.includes("created")) continue;
        const row = ledgerRow(raw);
        if (row?.step === "dispatch.claim" && row.outcome === "created" && typeof row.run_id === "string") created.add(row.run_id);
      }
      return others.find((o) => created.has(o.runId));
    } catch (error) {
      log("dispatch.claim_stall.evidence_unreadable", { error: String((error as Error)?.message ?? error).slice(0, 300) });
      return undefined;
    }
  };

  // W1-T13248: the batch's verdict on the stall. Two consecutive batches that admitted work, every run of which was
  // refused before spend, with a refusing claim silent past the bound, page once; the first claim-passing run closes it.
  const settleClaimStall = async (): Promise<void> => {
    const batch = { admitted: claimStallBatch.admitted, others: claimStallBatch.others.slice(),
      refused: claimStallBatch.refused.slice() };
    claimStallBatch.admitted = 0;
    claimStallBatch.others.length = 0;
    claimStallBatch.refused.length = 0;
    if (batch.admitted === 0) return;
    if (batch.others.length > 0) {
      claimStallStreak = 0;
      if (!claimStallCloseArmed) return;
      const passedRun = firstClaimPassingRun(batch.others);
      if (passedRun === undefined) return;
      claimStallPaged = false;
      claimStallCloseArmed = false;
      try { await deps.onClaimStallCleared?.({ ...passedRun }); }
      catch (error) { log("daemon.escalation.failed", { task: "daemon", error: String((error as Error)?.message ?? error) }); }
      return;
    }
    claimStallStreak++;
    if (claimStallStreak < 2 || claimStallPaged || deps.onClaimStall === undefined) return;
    let info: ClaimStallInfo | undefined;
    try {
      info = decideClaimStall(ledgerReader?.() ?? [], batch.refused, daemonClock.now(), claimStallStreak);
    } catch (error) {
      log("dispatch.claim_stall.evidence_unreadable", { error: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    if (info === undefined) return;
    claimStallPaged = true;
    claimStallCloseArmed = true;
    log("dispatch.claim_stall.detected", { task_id: info.taskId, task: info.taskId, ref: info.ref, holder: info.holder,
      claim_age_ms: info.claimAgeMs, bound_ms: info.boundMs, bound_source: info.boundSource, samples: info.samples,
      refused_ticks: info.refusedTicks });
    try { await deps.onClaimStall(info); }
    catch (error) { log("daemon.escalation.failed", { task: "daemon", error: String((error as Error)?.message ?? error) }); }
  };

  const headroomWaiting = (current: Plan, isMerged: MergedSet, inputs: NextRunnableOpts): number => {
    const { excludeIds, inputAnswer, releasedIds, targetRepo, isCreditIndeterminate, isIndeterminate,
      isCircuitTripped, isTerminalPreDispatchRefusalHeld, isOpenPr, hasPushedRunBranch } = inputs;
    return runnableCandidateIds(current, isMerged, {
      excludeIds, inputAnswer, releasedIds, targetRepo, isCreditIndeterminate, isIndeterminate,
      isCircuitTripped, isTerminalPreDispatchRefusalHeld, isOpenPr, hasPushedRunBranch,
      isIndependentFailureBlocked: (id) => {
        const transientAt = environmentalBlocksThisRun.get(id);
        const heldClaim = claimHeldDeferrals.get(id);
        const now = daemonClock.now();
        return (heldClaim !== undefined && heldClaim.untilMs > now) || independentFailureBlocksThisRun.has(id) ||
          (transientAt !== undefined && now - transientAt < ENVIRONMENTAL_BLOCK_COOLDOWN_MS) ||
          laneDeliveryParked(id) || deps.isIndependentFailureBlocked?.(id) === true;
      },
    }).size;
  };

  // W1-T14608: judge the tick that just ended, at the head of the next, before any branch of it can continue.
  const noStartDispatchable = (tick: NonNullable<NonNullable<typeof noStart>["tick"]>): number => tick.plan.tasks.filter((task) => {
    // Dispatch refuses another repository's task here, so none waits for this daemon: the ops daemon reads core's tasks too.
    if (!taskTargetsRepo(task.repo, deps.targetRepo)) return false;
    if (tick.isMerged(task.id) || pendingMergedCredit.has(task.id) || hasChildTask(task.id)) return false;
    // Dispatch never starts one of these (W1-T16030): its record has to be closed out by someone, so it waits for no lane.
    if (hasClosedRecordStatus(task)) return false;
    try { assertRunnable(tick.plan, task, (dep) => tick.isMerged(dep.id), tick.released, deps.taskInputAnswer); }
    catch (e) {
      if (e instanceof TaskAdmissionError) return false;
      throw e;
    }
    return deps.isOpenPr?.(task.id) === undefined;
  }).length;
  const judgeNoStart = (): Promise<void> | undefined => {
    if (noStart === undefined) return undefined;
    const nowMs = daemonClock.now();
    const prev = noStart.tick;
    const endStep = noStart.lastStep ?? null;
    noStart.tick = undefined;
    noStart.lastStep = undefined;
    try {
      if (noStart.lastStartMs === undefined) {
        const lines = ledgerReader?.() ?? [];
        const rows = noStartRows(lines);
        noStart.lastStartMs = taskStartTimes(rows).at(-1) ?? nowMs;
        noStart.parkedMs = parkedMsSince([...parkHistoryLines, ...lines], noStart.lastStartMs, nowMs);
        noStart.bound = noStartBound(rows, pollIntervalMs);
        return undefined;
      }
      if (prev === undefined || prev.started) {
        noStart.ticks = 0;
        return undefined;
      }
      const sinceLastStartMs = nowMs - noStart.lastStartMs;
      const watchedMs = sinceLastStartMs - noStart.parkedMs;
      if (watchedMs < 2 * pollIntervalMs) return undefined;
      const bound = (noStart.bound ??= noStartBound(noStartRows(ledgerReader?.() ?? []), pollIntervalMs));
      if (watchedMs < bound.boundMs) return undefined;
      const target = enforcedLaneTarget(prev.inFlight, prev.admission?.wipLimit);
      const wipBudget = laneCount <= 1 ? singleLaneBudget()
        : laneDispatchBudget({ laneCount, wipLimit: opts.wipLimit, openPrCount: deps.openPrCount?.(), queueAdmission: prev.admission,
          openPrBackoff: openPrBackoff() });
      const freeLanes = Math.min(wipBudget, target) - prev.inFlight;
      const dispatchable = freeLanes >= 1 ? noStartDispatchable(prev) : 0;
      noStart.ticks = dispatchable >= 1 ? noStart.ticks + 1 : 0;
      if (noStart.ticks < 2 || noStart.paged) return undefined;
      noStart.paged = true;
      const info: NoTaskStartedInfo = { ticksWithoutStart: noStart.ticks, sinceLastStartMs, lastStartAt: fixedClock(noStart.lastStartMs).iso(),
        ...bound, freeLanes, dispatchable, endStep };
      log("dispatch.no_start.detected", { ticks_without_start: info.ticksWithoutStart, since_last_start_ms: sinceLastStartMs,
        bound_ms: info.boundMs, bound_source: info.source, samples: info.samples, free_lanes: freeLanes, dispatchable,
        end_step: info.endStep, last_start_at: info.lastStartAt });
      const page = deps.onNoTaskStarted!;
      return (async () => {
        try { await page(info); }
        catch (error) { log("daemon.escalation.failed", { task: "daemon", error: String((error as Error)?.message ?? error) }); }
      })();
    } catch (error) {
      noStart.ticks = 0;
      log("dispatch.no_start.unassessed", { reason: String((error as Error)?.message ?? error).slice(0, 300) });
      return undefined;
    }
  };
  // W1-T15291: when build demand began. Only a selection whose offered candidate REVIEW precedence or the memory governor
  // then held stamps it (an earlier start is kept); a selection offering none, and every task start, clears it.
  let buildDemandSinceMs: number | undefined;
  const noteBuildDemandSince = (sinceMs: number | undefined): void => {
    buildDemandSinceMs = sinceMs;
    recordBuildDemandSince(sinceMs);
    deps.buildShare?.waiting(sinceMs);
  };
  const stampBuildDemand = (): void => noteBuildDemandSince(buildDemandSinceMs ?? daemonClock.now());
  // W1-T14608: every task start ends the episode; every page the ledger holds open is cleared without holding the start up.
  const noteTaskStart = (taskId: string): void => {
    noteBuildDemandSince(undefined);
    deps.buildShare?.started();
    clearBuildHeldForHostMemory(); // W1-T17054: the memory went to a build, so none has waited since before now.
    if (noStart === undefined) return;
    const nowMs = daemonClock.now();
    const sinceLastStartMs = Math.max(0, nowMs - (noStart.lastStartMs ?? nowMs));
    if (noStart.tick !== undefined) noStart.tick.started = true;
    noStart.lastStartMs = nowMs;
    noStart.parkedMs = 0;
    noStart.ticks = 0;
    noStart.paged = false;
    noStart.bound = undefined;
    const clear = deps.onNoTaskStartedCleared;
    // W1-T16313: whether or not this process paged — the ledger, not memory, says which pages are open.
    if (clear === undefined) return;
    void (async () => {
      try { await clear({ taskId, sinceLastStartMs }); }
      catch (error) { log("daemon.escalation.failed", { task: "daemon", error: String((error as Error)?.message ?? error) }); }
    })();
  };

  const processDispatchResult = async (
    planForBatch: Plan,
    task: Task,
    result: RunResult,
    isMerged: MergedSet,
    report: typeof emitLog = log,
  ): Promise<
    | { kind: "merged" }
    | { kind: "continue" }
    | { kind: "genuine_blocker"; detail: string; dependents: string[] }
  > => {
    refreshResumableHandoff(task.id, report);
    noteClaimOutcome(task, result, report);
    if (result.verdict !== "blocked_inflight") claimHeldDeferrals.delete(task.id);
    if (result.verdict === "task_already_merged") {
      // This verdict is a positive merge observation by run-task, even though the run opened no PR.
      // Refresh before the next selection and retain a local hold if the daemon's projection lags.
      blockRetryStates.delete(task.id);
      let creditVisible = false;
      let refreshError: string | undefined;
      try {
        creditVisible = (deps.refreshMergedAsync ? await deps.refreshMergedAsync(planForBatch) : deps.refreshMerged(planForBatch))(task.id);
      } catch (error) {
        refreshError = String((error as Error)?.message ?? error);
        report("daemon.merge_credit_refresh_failed", { task: task.id, error: refreshError });
      }
      if (creditVisible) {
        pendingMergedCredit.delete(task.id);
        merged.push(task.id);
      } else {
        pendingMergedCredit.add(task.id);
      }
      // The refusal row was written by this exact worker run. A prior merge observation is
      // present only when the matching PR's merge is also in the live ledger; never invent lag.
      let rawRows: readonly string[] = [];
      let evidenceError: string | undefined;
      try {
        rawRows = deps.readLedgerLines?.() ?? [];
      } catch (error) {
        evidenceError = String((error as Error)?.message ?? error);
        report("daemon.merge_credit_evidence_failed", { task: task.id, error: evidenceError });
      }
      const rows = rawRows.flatMap((raw) => {
        try { return [JSON.parse(raw) as Record<string, unknown>]; }
        catch (error) {
          report("daemon.merge_credit_evidence_invalid", { task: task.id, error: String((error as Error)?.message ?? error) });
          return [];
        }
      });
      const refusal = rows.findLast((row) => row.step === "dispatch.refused_already_merged" &&
        row.run_id === result.runId && row.task_id === task.id);
      const prUrl = result.prUrl ?? (typeof refusal?.pr_url === "string" ? refusal.pr_url : undefined);
      const owner = prUrl !== undefined ? rows.findLast((row) => row.task_id === task.id && row.pr_url === prUrl &&
        row.step === "pr.opened") : undefined;
      const merge = owner && rows.findLast((row) => row.step === "pr.merged" && row.run_id === owner.run_id);
      const refusedAt = typeof refusal?.ts === "string" ? Date.parse(refusal.ts) : NaN;
      const mergedAt = typeof merge?.ts === "string" ? Date.parse(merge.ts) : NaN;
      report("daemon.merge_credit_correction", {
        task: task.id,
        run_id: result.runId,
        pr_url: prUrl ?? null,
        merge_observation_lag_ms: Number.isFinite(refusedAt) && Number.isFinite(mergedAt) && refusedAt >= mergedAt
          ? refusedAt - mergedAt : null,
        credit_visible: creditVisible,
        ...(refreshError ? { refresh_error: refreshError } : {}),
        ...(evidenceError ? { evidence_error: evidenceError } : {}),
      });
      return { kind: creditVisible ? "merged" : "continue" };
    }
    // The verdict describes how THIS RUN ended, not whether the pull request is merged: a PR that
    // merges gate-side after the run stopped leaves the result unmerged even though the task is done.
    // The tick's already-resolved merged projection — never a second lookup — answers the question
    // block reasoning is actually trying to ask (W1-T976).
    if (!result.merged && isMerged(task.id)) {
      merged.push(task.id);
      return { kind: "merged" };
    }
    if (!result.merged) {
      // W1-T3979: live ownership is a scheduling deferral even when the task has dependents.
      if (result.verdict === "blocked_inflight") {
        // A scheduling deferral must not replenish previously spent failure attempts.
        report("daemon.block.inflight_contention", {
          task: task.id,
          verdict: result.verdict,
          run_id: result.runId,
        });
        deferClaimHeldTask(task.id, result.runId, report);
        return { kind: "continue" };
      }
      // Block reasoning: reuse the transient/strike taxonomy and the plan's DAG instead of halting on any
      // non-merged verdict (W1-T46, superseding blunt stop-on-block).
      const state = blockRetryStates.get(task.id) ?? INITIAL_RETRY_STATE;
      const disposition = reasonAboutBlock(planForBatch, task.id, result.verdict, state);
      if (disposition.kind === "already_merged") {
        throw new Error("task_already_merged must take the merge-credit correction path");
      }

      if (disposition.kind === "awaiting_merge") {
        blockRetryStates.delete(task.id);
        report("daemon.block.awaiting_merge", {
          task: task.id,
          verdict: result.verdict,
          pr_url: result.prUrl,
        });
        return { kind: "continue" };
      }
      if (disposition.kind === "retry_transient") {
        // Transient: no strike. Selection naturally retries the same task next tick, since it is still
        // unmerged and its deps are unchanged, so no separate re-dispatch mechanism is needed.
        blockRetryStates.set(task.id, disposition.state);
        report("daemon.block.transient_retry", {
          task: task.id,
          verdict: result.verdict,
          transient_retries: disposition.state.transientRetries,
        });
        return { kind: "continue" };
      }
      if (disposition.kind === "fixable_blocker" && deps.dispatchFix) {
        if (signalStop) return { kind: "continue" };
        // Drain and reconciler parity: the same evidence the reconciler routes to the fix rung gets a
        // bounded fix attempt here too, before halting. Strike-capped by the same primitive every strike in
        // this module uses, never a separate unbounded loop — exhausting the bound falls through to a
        // genuine blocker on a later tick rather than fix-looping forever (W1-T174, W1-T168).
        blockRetryStates.set(task.id, disposition.state);
        report("daemon.block.fixable_dispatch", {
          task: task.id,
          verdict: result.verdict,
          dependents: disposition.dependents,
          strikes: disposition.state.strikes,
        });
        await deps.dispatchFix({ task, result, dependents: disposition.dependents });
        return { kind: "continue" };
      }

      blockRetryStates.delete(task.id); // resolved one way or another below

      if (disposition.kind === "independent_failure") {
        if (result.verdict === "blocked_illformed") {
          illformedAdmissionBlocksThisRun.set(task.id, JSON.stringify(task));
          report("daemon.block.illformed_admission", {
            task: task.id,
            verdict: result.verdict,
            run_id: result.runId,
          });
          return { kind: "continue" };
        }
        // Independent failure: nothing in the plan transitively depends on this task, so skipping it cannot
        // leave a dependent building on a gap. Record the block in the ledger, so a plan reload or daemon
        // restart derives the same skip instead of trusting this tick's Task object.
        const refusal = result as HarnessCommitRefusalResult;
        const harnessCommitRefused = refusal.harnessCommitRefused === true && result.verdict === "no_pr";
        const environmental = !harnessCommitRefused && isEnvironmentalBlock(result.verdict, undefined);
        if (environmental) environmentalBlocksThisRun.set(task.id, daemonClock.now());
        else if (!harnessCommitRefused) independentFailureBlocksThisRun.set(task.id, { runId: result.runId, verdict: result.verdict });
        report("dispatch.blocked_independent", {
          task_id: task.id,
          task: task.id,
          verdict: result.verdict,
          pr_url: result.prUrl,
          run_id: result.runId,
          ...(environmental ? { environmental: true } : {}),
          ...(harnessCommitRefused
            ? {
                harness_commit_refused: true,
                terminal_class: "harness_commit_refused",
                reason: refusal.harnessCommitRefusalReason,
              }
            : {}),
        });
        if (harnessCommitRefused) {
          report("dispatch.harness_commit_retry", {
            task_id: task.id,
            task: task.id,
            original_run_id: result.runId,
            original_verdict: result.verdict,
            original_refusal: "harness_commit_refused",
            harness_commit_refused: true,
          });
        }
        report("daemon.block.independent_failure", {
          task: task.id,
          verdict: result.verdict,
          pr_url: result.prUrl,
        });
        return { kind: "continue" };
      }

      // Genuine blocker: real downstream work transitively needs this task merged, so "never continue into
      // the gap" is absolute. Escalate once, then let the caller park this task while its unmerged state
      // continues to dependency-gate every descendant. Reached by a genuine blocker, by a fixable one whose
      // strike bound is exhausted, and by a fixable one with no fix rung wired (W1-T174, W1-T3122).
      report("daemon.blocked", {
        task: task.id,
        verdict: result.verdict,
        pr_url: result.prUrl,
        dependents: disposition.dependents,
      });
      if (deps.escalateBlock) {
        await deps.escalateBlock({ task, result, dependents: disposition.dependents });
      }
      // The park below ends as soon as the task has no open PR, and a refusal by the environment opens none and spends no
      // attempt. It takes the same wait as a task nothing depends on: without it one task started 1,814 runs in three days.
      if (isEnvironmentalBlock(result.verdict, undefined)) {
        environmentalBlocksThisRun.set(task.id, daemonClock.now());
        report("dispatch.blocked_independent", {
          task_id: task.id,
          task: task.id,
          verdict: result.verdict,
          pr_url: result.prUrl,
          run_id: result.runId,
          environmental: true,
          dependents: disposition.dependents,
        });
      }
      return {
        kind: "genuine_blocker",
        detail: `${task.id} → ${result.verdict}${result.prUrl ? ` (${result.prUrl})` : ""} — blocks ${disposition.dependents.join(", ")}`,
        dependents: disposition.dependents,
      };
    }
    merged.push(task.id);
    return { kind: "merged" };
  };

  let activeRetroCrossingKey: string | undefined;

  // W1-T17943: the host's shortage hold first, then the room the waiting reviews want. `startingBuilds` are builds this tick let in.
  // `lanes` are the builds a refill finds started or offered: each takes a place, also while it sets up and has no worker yet.
  const workerPlaces = (read: NonNullable<DaemonDeps["readWorkerPlaces"]>, startingBuilds: number, lanes: Iterable<Task>) => {
    const { workerTasks, ...places } = read();
    const settingUp = [...lanes].filter(({ id }) => !outOfProcess(id) && !workerTasks.has(id)).length;
    return { ...places, budget: DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget, reviewLanes: DEFAULT_SWEEP_POLICY.reviewLanes,
      startingBuilds: startingBuilds + pendingChildren.size + settingUp };
  };
  const reviewRoomSinceMs = deps.sweep === undefined ? undefined : bootGateStartedAtMs;
  const holdReviewRoom = (surface: string, startingBuilds = 0, lanes: Iterable<Task> = []) => {
    const { readWorkerPlaces } = deps;
    if (readWorkerPlaces === undefined) return undefined;
    const nowMs = daemonClock.now();
    return reviewRoomHold(surface, nowMs, pollIntervalMs, reviewRoomSinceMs,
      () => workerPlaces(readWorkerPlaces, startingBuilds, lanes), log, lightReviewLanesNotStarted(nowMs));
  };
  const placesWithout = (started: Task, builds: Iterable<Task>, read: NonNullable<DaemonDeps["readWorkerPlaces"]>) => {
    const now = read();
    const countsItself = pendingChildren.has(started.id) || now.workerTasks.has(started.id);
    return workerPlaces(() => now, countsItself ? -1 : 0, [...builds].filter((task) => task.id !== started.id));
  };
  // W1-T18702: the builds let start with comparison copies. Such a pair takes one more worker than the build's own place, so each
  // that is still in flight holds one. A pair another rule skipped still counts here: the daemon cannot see that, and it only errs
  // towards fewer copies. A build adopted at boot counts for itself alone.
  const buildsWithCopies = new Set<string>();
  // W1-T18702: a pair is optional, so places that cannot be counted hold it, and the reason names why. The build still starts.
  const holdComparisonBuilds = (started: Task, builds: Iterable<Task>): string | undefined => {
    const { readWorkerPlaces } = deps;
    if (readWorkerPlaces === undefined) return undefined;
    try {
      const nowMs = daemonClock.now();
      const places = placesWithout(started, builds, readWorkerPlaces);
      const copies = [...builds].filter(({ id }) => id !== started.id && buildsWithCopies.has(id)).length;
      const hold = comparisonBuildHold(nowMs, pollIntervalMs, reviewRoomSinceMs, { ...places, startingBuilds: places.startingBuilds + copies },
        lightReviewLanesNotStarted(nowMs));
      if (hold === undefined) buildsWithCopies.add(started.id);
      else buildsWithCopies.delete(started.id);
      return hold;
    } catch (error) {
      return `the worker places could not be counted: ${String((error as Error)?.message ?? error).slice(0, 200)}`; // carried on the pair's own row
    }
  };
  // W1-T18562: what the rule reads as this build starts, without the build itself. An unreadable count leaves the row without it.
  const reviewRoomCounts = (started: Task, builds: Iterable<Task>): Record<string, unknown> => {
    const { readWorkerPlaces } = deps;
    if (readWorkerPlaces === undefined) return {};
    try {
      const nowMs = daemonClock.now();
      const places = placesWithout(started, builds, readWorkerPlaces);
      return reviewRoomAtStart(nowMs, pollIntervalMs, reviewRoomSinceMs, places, lightReviewLanesNotStarted(nowMs));
    } catch (error) {
      // The row is evidence only: a failed count is named on it and never stops a build that has started.
      return { review_room_unread: String((error as Error)?.message ?? error).slice(0, 200) };
    }
  };
  const holdReviewPrecedence = (surface: string, lanes: Iterable<Task> = []) =>
    reviewPrecedenceHold(surface, () => daemonClock.now(), pollIntervalMs, log, buildDemandSinceMs) ?? holdReviewRoom(surface, 0, lanes);
  // W1-T17976: asked for the builds a selection offered, after every other hold, and never for one the operator expedited.
  const holdProductShare = (surface: string, offered: readonly Task[]) =>
    deps.buildShare === undefined || offered.length === 0 || offered.some((task) => declaredExpediteReason(task) !== "") ? undefined
      : deps.buildShare.hold(surface, deps.boardOpenPrCount?.());
  // W1-T15291: the lane refill asks REVIEW precedence after its selection (`review: false` here), so a held one can stamp.
  const holdWorkerAdmission = (surface: string, review = true):
    ((WorkerAdmissionHold | { control: "SIGNAL"; detail: string }) & { reason: string }) | undefined => {
    const signalHeld = signalHoldReason();
    if (signalHeld !== undefined) {
      log("daemon.admission_held", { surface, control: "SIGNAL", reason: signalHeld });
      return { control: "SIGNAL", detail: signalHeld, reason: signalHeld };
    }
    const sample = recordNearLimitHeapSample(deps, `admission:${surface}`);
    const hold = deps.workerAdmissionHold?.();
    if (!hold) return heapWorkerAdmissionHold(deps, surface, sample, log) ?? (review ? holdReviewPrecedence(surface) : undefined);
    const reason = `fleet ${hold.control} hold: ${hold.detail}`;
    log("daemon.admission_held", { surface, control: hold.control, detail: hold.detail, reason });
    return { ...hold, reason };
  };

  // W1-T5344: is this task inside its delivery-failure park? A revised shard (a new pre-dispatch
  // contract revision) clears the park — the operator's fix is the one thing worth retrying at once.
  // A merge needs no arm here: the already-merged filter runs before this hold is ever consulted.
  const laneDeliveryParked = (taskId: string): boolean => {
    const park = laneDeliveryParks.get(taskId);
    if (park === undefined) return false;
    const current = plan.byId.get(taskId);
    if (current !== undefined && park.revision !== undefined && preDispatchContractRevision(current) !== park.revision) {
      laneDeliveryParks.delete(taskId);
      log("daemon.lane_park_cleared", { task: taskId, reason: "shard revised", consecutive: park.consecutive });
      return false;
    }
    return daemonClock.now() < park.parkedUntilMs;
  };

  // Shared by the top of tick and a lane refill (W1-T4416).
  const reloadPlanBinding = async (): Promise<void> => {
    if (!deps.reloadPlan) return;
    try {
      // W1-T7743: awaited, so the production reloader's git runs off the loop; a sync fake resolves at once.
      const fresh = await deps.reloadPlan();
      if (fresh) {
        plan = fresh;
        forgetPassedOver(fresh);
        deps.onPlanReload?.(fresh);
        log("daemon.plan_reloaded", { tasks: fresh.tasks.length });
      }
    } catch (e) {
      log("daemon.plan_reload_failed", { reason: e instanceof Error ? e.message : String(e) });
    }
  };

  let repositoryMaintenancePending = false;
  const repositoryMaintenanceTick = (): void => {
    if (!deps.repositoryMaintenance || repositoryMaintenancePending) return;
    repositoryMaintenancePending = true;
    // Give admission its turn before even the count-objects survey starts.
    const work = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      if (repositoryMaintenanceStopped) return;
      return deps.repositoryMaintenance!({ queueBusy: repositoryMaintenanceQueueBusy,
        activeLanes: inFlightReviewCount() + detachedSweepActionCount() + repositoryMaintenanceLaneCount() +
          (backgroundSweep !== undefined || sweepLiveness.inFlight ? 1 : 0),
        disk: "unknown",
      });
    }).catch((error) => {
      log("repository_maintenance.fail", { reason: String(error), outcome: "fail" });
    }).finally(() => { repositoryMaintenancePending = false; });
    void work;
  };
  const scheduleRepositoryMaintenance = (queueBusy: boolean, lanes = () => 0): void => {
    repositoryMaintenanceQueueBusy = queueBusy;
    repositoryMaintenanceLaneCount = lanes;
    if (!deps.repositoryMaintenance || repositoryMaintenanceTimer) return;
    repositoryMaintenanceTick();
    repositoryMaintenanceTimer = setInterval(repositoryMaintenanceTick, pollIntervalMs);
  };

  // W1-T7690: an independent timer prevents due rungs waiting behind dispatch (18+ minutes observed 2026-10-10).
  // The outer call order stays intact; timer and cycle share one single-flight slot per rung.
  let ledgerCompaction: Promise<void> | undefined;
  type RungSteps<R> = Generator<unknown, R, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Yielded promises preserve outer-cycle await timing; the independent timer drives the same steps. */
  const driveRungSteps = async <R>(steps: RungSteps<R>): Promise<R> => {
    let value: unknown;
    let error: unknown;
    let threw = false;
    for (;;) {
      const step = threw ? steps.throw(error) : steps.next(value);
      if (step.done) return step.value;
      try {
        value = await step.value;
        threw = false;
      } catch (e) {
        log("daemon.due_rungs.step_rejected", { error: String((e as Error)?.message ?? e) });
        error = e;
        threw = true;
      }
    }
  };
  /** One rung's single-flight slot. `begin` is the outer cycle's claim; `start` is the timer's. */
  const rungFlight = <R>(rungSteps: () => RungSteps<R>, idle: R) => {
    let current: Promise<R> | undefined;
    const steps = (): RungSteps<R> => (gatedCadenceRuns++, rungSteps());
    return {
      steps,
      joined: (): Promise<R> | undefined => current,
      begin: (): ((result?: R) => void) => {
        let done!: (result: R) => void;
        const slot = new Promise<R>((resolve) => { done = resolve; });
        current = slot;
        return (result = idle) => { if (current === slot) current = undefined; done(result); };
      },
      start: (): Promise<R> => {
        if (current) return current;
        const run = driveRungSteps(steps());
        current = run;
        const clear = (): void => { if (current === run) current = undefined; };
        run.then(clear, clear);
        return run;
      },
    };
  };
  const readOnlyRungs = rungFlight(function* (): RungSteps<void> {
    // Measurement is once-per-iteration, policy-bounded, and best-effort; it never gates dispatch (W1-T1259).
    if (deps.checkMeasurementCadence) {
      let decision: MeasurementCadenceDecision | undefined;
      try {
        decision = deps.checkMeasurementCadence();
      } catch (e) {
        log("measurement_cadence.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      const cadenceChild = deps.measurementCadenceChild;
      if (cadenceChild && !detachedActionInFlight("measurement-cadence") && (decision?.fire || cadenceChild.pending())) {
        startMeasurementCadenceChild(cadenceChild, decision?.fire === true, decision?.reason, log);
      } else if (decision?.fire) {
        // W1-T4034: detach this best-effort result so review admission keeps running; an 8m38s leg
        // once stalled a 21.5m iteration. Match the guarded `ci-learning` pattern below.
        if ((deps.runMeasurementCadence || cadenceChild) && detachedActionInFlight("measurement-cadence")) {
          log("measurement_cadence.already_detached", {
            reason: decision.reason,
            refusal: "measurement-cadence action already in flight",
            flow: "the cadence runs detached so the sweep keeps its turn",
          });
        } else {
          log("measurement_cadence.fired", { reason: decision.reason });
          if (deps.runMeasurementCadence) {
            try {
              const work = deps.runMeasurementCadence();
              detachSweepAction(
                work
                  .then((result) => {
                    // Derive the row from result keys; hand-enumeration dropped three fields (W1-T2502).
                    log("measurement_cadence.ran", buildMeasurementCadenceRow(result));
                  })
                  .catch((e) => {
                    log("measurement_cadence.run_failed", { error: String((e as Error)?.message ?? e) });
                  }),
                { actionKind: "measurement-cadence", taskId: "DAEMON" },
              );
              log("measurement_cadence.detached", {
                reason: decision.reason,
                flow: "the cadence runs detached so the sweep keeps its turn",
              });
            } catch (e) {
              // A SYNCHRONOUS throw from the hook itself, before any promise exists to detach.
              log("measurement_cadence.run_failed", { error: String((e as Error)?.message ?? e) });
            }
          }
        }
      } else if (decision) {
        log("measurement_cadence.skipped", { reason: decision.reason });
      }
    }

    // Digest cadence has its own policy row and marker (W1-T2277).
    if (deps.checkDigestCadence) {
      let digestDecision: MeasurementCadenceDecision | undefined;
      try {
        digestDecision = deps.checkDigestCadence();
      } catch (e) {
        log("digest_cadence.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      if (digestDecision?.fire) {
        log("digest_cadence.fired", { reason: digestDecision.reason });
        if (deps.runDigestCadence) {
          try {
            const result = (yield deps.runDigestCadence()) as Awaited<ReturnType<NonNullable<typeof deps.runDigestCadence>>>;
            log("digest_cadence.ran", { channel: result.channelName, delivered: result.delivered });
          } catch (e) {
            log("digest_cadence.run_failed", { error: String((e as Error)?.message ?? e) });
          }
        }
      } else if (digestDecision) {
        log("digest_cadence.skipped", { reason: digestDecision.reason });
      }
    }

    // The worker owns the archive pass. Keep its report off the sweep's iteration path and
    // skip pressure checks while it runs so the hook retains the firing check's corpus key.
    if (deps.checkLedgerCompaction && !ledgerCompaction) {
      let decision: LedgerCompactionDecision | undefined;
      try {
        decision = deps.checkLedgerCompaction();
      } catch (e) {
        log("ledger_compaction.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      if (decision?.fire) {
        const { reason } = decision;
        log("ledger_compaction.fired", { reason });
        const compact = deps.runLedgerCompaction;
        if (compact) {
          ledgerCompaction = (async () => {
            try {
              const outcome = await compactWhenRotationLockFrees(compact, () => deps.checkStop?.() !== undefined);
              if (outcome === undefined || outcome.sourceCount === 0) {
                // W1-T17058: the zero-source report's own reason and counts ride beside the firing reason.
                const report = outcome as LedgerCompactionNothingCompacted | undefined;
                log("ledger_compaction.nothing_eligible", {
                  reason,
                  ...(report?.reportReason === undefined ? {} : { reportReason: report.reportReason }),
                  ...(report?.eligibleCount === undefined ? {} : { eligibleCount: report.eligibleCount }),
                  ...(report?.sizeSkippedCount === undefined ? {} : { sizeSkippedCount: report.sizeSkippedCount }),
                  ...(report?.retiredBytes === undefined ? {} : { retiredBytes: report.retiredBytes }),
                  ...(report?.rereadBytes === undefined ? {} : { rereadBytes: report.rereadBytes }),
                  ...(report?.digestHolders === undefined ? {} : { digestHolders: report.digestHolders }),
                });
              } else {
                log("ledger_compaction.ran", {
                  reason,
                  source_count: outcome.sourceCount,
                  rows_written: outcome.rowsWritten,
                  duplicates_collapsed: outcome.duplicatesCollapsed,
                  archive_name: outcome.archiveName,
                });
              }
            } catch (e) {
              log("ledger_compaction.run_failed", { reason, error: String((e as Error)?.message ?? e) });
            }
          })();
          const clear = (): void => { ledgerCompaction = undefined; };
          void ledgerCompaction.then(clear, clear);
          if (!deps.sweep) yield ledgerCompaction;
        }
      } else if (decision) {
        log("ledger_compaction.skipped", { reason: decision.reason });
      }
    }

    if (deps.checkBenchmarkCohort) {
      let due = false;
      try { due = deps.checkBenchmarkCohort(); }
      catch (e) { log("benchmark_cohort.check_failed", { error: String((e as Error)?.message ?? e) }); }
      if (due && deps.runBenchmarkCohortPass) {
        if (detachedActionInFlight("benchmark-cohort")) {
          log("benchmark_cohort.already_detached");
        } else {
          try {
            const work = deps.runBenchmarkCohortPass();
            detachSweepAction(work.then((result) => {
              log("benchmark_cohort.ran", {
                state: result.state,
                due_because: result.dueBecause,
                pass_ms: result.passMs,
                scanned_sources: result.scannedSources,
                pending_sources: result.pendingSources,
                tail_pending_bytes: result.tailPendingBytes ?? 0,
                reason: result.snapshot.reason,
                source_bytes: result.snapshot.pressure.sourceBytes,
                checkpoint_bytes: result.checkpointBytes,
                checkpoint_read_bytes: result.checkpointReadBytes,
                checkpoint_written_bytes: result.checkpointWrittenBytes,
                dimension_cardinality: result.snapshot.pressure.dimensionCardinality,
                rebuilt_partitions: result.snapshot.pressure.rebuiltPartitions,
              });
            }).catch((e) => {
              log("benchmark_cohort.run_failed", { error: String((e as Error)?.message ?? e) });
            }), { actionKind: "benchmark-cohort", taskId: "DAEMON" });
            log("benchmark_cohort.detached");
          } catch (e) {
            log("benchmark_cohort.run_failed", { error: String((e as Error)?.message ?? e) });
          }
        }
      }
    }

    // W1-T3997: detached CI learning cannot block reconciliation; its registry bounds abandonment.
    if (deps.checkCiLearningCadence) {
      let ciLearningDecision: MeasurementCadenceDecision | undefined;
      try {
        ciLearningDecision = deps.checkCiLearningCadence();
      } catch (e) {
        log("ci_learning_cadence.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      if (ciLearningDecision?.fire) {
        if (deps.runCiLearningCadence && detachedActionInFlight("ci-learning")) {
          log("ci_learning_cadence.already_detached", {
            reason: ciLearningDecision.reason,
            refusal: "ci-learning action already in flight",
          });
        } else {
          log("ci_learning_cadence.fired", { reason: ciLearningDecision.reason });
          if (deps.runCiLearningCadence) {
            const reason = ciLearningDecision.reason;
            try {
              const work = deps.runCiLearningCadence();
              detachSweepAction(
                work
                  .then((result) => {
                    // The UNREADABLE count rides the row: a partial window must never read as a clean one (P48).
                    log("ci_learning_cadence.ran", {
                      status: result.status,
                      window_complete: result.windowComplete ?? true,
                      unreadable_prs: result.unreadablePrCount ?? 0,
                      drafts: result.draftCount,
                      excluded: result.excludedCount,
                      unreadable: result.unreadableCount,
                      filed: result.filedCount,
                      skipped: result.skippedCount,
                      refused: result.refusedCount,
                      carry_refused: result.carryRefusedCount ?? 0,
                      carry_refusals: result.carryRefused ?? [],
                      git_driver: result.git?.driver ?? "none",
                      git_calls: result.git?.calls ?? 0,
                      git_wall_ms: Math.round(result.git?.wallMs ?? 0),
                      git_loop_ms: Math.round(result.git?.loopMs ?? 0),
                      lesson_recurrences: result.lessonRecurrences,
                    });
                  })
                  .catch((e) => {
                    log("ci_learning_cadence.run_failed", { error: String((e as Error)?.message ?? e) });
                  }),
                { actionKind: "ci-learning", taskId: "DAEMON" },
              );
              log("ci_learning_cadence.detached", { reason });
            } catch (e) {
              // Preserve best-effort behavior if an injected runner throws before returning a promise.
              log("ci_learning_cadence.run_failed", { error: String((e as Error)?.message ?? e) });
            }
          }
        }
      } else if (ciLearningDecision) {
        log("ci_learning_cadence.skipped", { reason: ciLearningDecision.reason });
      }
    }

    // Board review has its own policy row/marker; log fires and skips because board-review.ts has no log hook
    // (W1-T2304). Retired IDs accompany either outcome (W1-T2464); see docs/forensics/daemon.md.
    if (deps.checkBoardReview) {
      let boardDecision: (BoardReviewCadenceDecision & { retiredProposalIds?: string[] }) | undefined;
      try {
        yield deps.prefetchBoardReview?.();
        boardDecision = deps.checkBoardReview();
      } catch (e) {
        log("board_review.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      if (boardDecision?.fire) {
        log("board_review.fired", { reason: boardDecision.reason, retiredProposalIds: boardDecision.retiredProposalIds ?? [] });
        if (deps.runBoardReview) {
          try {
            const report = (yield deps.runBoardReview()) as Awaited<ReturnType<NonNullable<typeof deps.runBoardReview>>>;
            log("board_review.ran", {
              oldestOpenAgeHours: report.oldestOpenAgeHours,
              redCount: report.redCount,
              unhandledEscalationCount: report.unhandledEscalationCount,
              itemsConsidered: report.itemsConsidered,
              proposals: report.proposalIds.length,
              proposalIds: report.proposalIds,
              retired: (boardDecision.retiredProposalIds ?? []).length,
              retiredProposalIds: boardDecision.retiredProposalIds ?? [],
            });
          } catch (e) {
            log("board_review.run_failed", { error: String((e as Error)?.message ?? e) });
          }
        }
      } else if (boardDecision) {
        log("board_review.skipped", { reason: boardDecision.reason, retiredProposalIds: boardDecision.retiredProposalIds ?? [] });
      }
    }
  }, undefined);
  /** Resolves true when a fleet-control hold says the tick must not go on (the old `continue`). */
  const intakeRungs = rungFlight(function* (): RungSteps<boolean> {
    // Intake rungs can poll, write, draft, or dispatch; gate them behind tick-wide spending governors.
    // Best-effort failures cost one ledger row, then the tick continues.
    if (deps.checkIntakeRungs) {
      let decisions: readonly IntakeRungDecision[] | undefined;
      try {
        decisions = deps.checkIntakeRungs();
      } catch (e) {
        log("intake_cadence.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      for (const decision of decisions ?? []) {
        if (decision.fire) {
          const hold = holdWorkerAdmission("intake");
          if (hold) {
            log("intake_cadence.held", { rung: decision.rung, reason: hold.reason });
            return hold.control !== "HEAP";
          }
          log("intake_cadence.fired", { rung: decision.rung, reason: decision.reason });
          if (decision.rung === "codeqlQuality" && (deps.opportunityOutcomes || deps.knowledgeGardener)) {
            try {
              const outcomePorts = deps.opportunityOutcomes ?? ((yield openOpportunityOutcomePorts({ ...deps.knowledgeGardener!, prState: undefined })) as Awaited<ReturnType<typeof openOpportunityOutcomePorts>>);
              const outcomes = (yield reconcileOpportunityOutcomesAsync(outcomePorts)) as Awaited<ReturnType<typeof reconcileOpportunityOutcomesAsync>>;
              log("opportunity_outcomes.reconciled", { outcomes });
            } catch (error) {
              log("opportunity_outcomes.failed", { reason: String(error) });
            }
          }
          if (decision.rung === "codeqlQuality" && (deps.opportunityIntake || deps.knowledgeGardener)) {
            try {
              const intakePorts = deps.opportunityIntake ?? ((yield openOpportunityIntakePorts({ ...deps.knowledgeGardener!, prState: undefined })) as Awaited<ReturnType<typeof openOpportunityIntakePorts>>);
              const result = (yield runOpportunityIntake(intakePorts)) as Awaited<ReturnType<typeof runOpportunityIntake>>;
              log("opportunity_intake.ran", { ...result, rung: decision.rung });
            } catch (error) {
              log("opportunity_intake.failed", { reason: String(error) });
            }
          } else if (deps.runIntakeRung) {
            try {
              log("intake_cadence.ran", (yield deps.runIntakeRung(decision)) as Awaited<ReturnType<NonNullable<typeof deps.runIntakeRung>>>);
            } catch (e) {
              log("intake_cadence.run_failed", { rung: decision.rung, error: String((e as Error)?.message ?? e) });
            }
          }
        } else {
          log("intake_cadence.skipped", { rung: decision.rung, reason: decision.reason });
        }
      }
    }
    return false;
  }, false);
  const wipeTestCadenceChild = deps.wipeTestCadenceChild;
  let wipeTestChildSettling = false;
  const startWipeTestCadenceChild = (
    child: WipeTestCadenceChildRunner,
    decision?: Extract<WipeTestCadenceDecision, { fire: true }>,
  ): void => {
    let outcome: ReturnType<WipeTestCadenceChildRunner["start"]>;
    const decisionFields = { seq: decision?.seq, subject: decision?.subject.id, factor: decision?.factor };
    try {
      outcome = child.start(decision
        ? { fire: true, input: { decision, firedAt: daemonClock.iso() } }
        : { fire: false });
    } catch (e) {
      log("wipetest.cadence.refused", { ...decisionFields, reason: String((e as Error)?.message ?? e) });
      return;
    }
    if (outcome.kind === "none") return;
    log("wipetest.child", {
      outcome: outcome.kind, run_id: outcome.runId, pid: outcome.pid, attempt: outcome.attempt, reason: decision?.reason,
      previous_run_id: outcome.previous?.runId, previous_pid: outcome.previous?.pid,
      previous_rule: outcome.previous?.rule, previous_detail: outcome.previous?.detail, previous_cause: outcome.previous?.cause,
    });
    if (!outcome.settled) return;
    wipeTestChildSettling = true;
    void outcome.settled.then((result) => {
      if (result.status === "refused") {
        log("wipetest.cadence.refused", {
          reason: result.reason ?? "wipe-test cadence refused", child_run_id: outcome.runId,
          seq: result.seq, subject: result.subject.id, factor: result.factor,
        });
      }
    }).catch((e: unknown) => log("wipetest.cadence.refused", {
      ...decisionFields, reason: String((e as Error)?.message ?? e), child_run_id: outcome.runId,
    }))
      .finally(() => { wipeTestChildSettling = false; });
  };

  const wipeTestRung = rungFlight(function* (): RungSteps<boolean> {
    // Wipe-test is policy-gated and spends like retro/auto-triage; its own marker prevents sibling throttling.
    // The pair core records measurements; this rung records fired/skipped/refused clock evidence (W1-T2659).
    if (wipeTestChildSettling) return false;
    if (wipeTestCadenceChild?.pending()) {
      startWipeTestCadenceChild(wipeTestCadenceChild);
      return false;
    }
    if (deps.checkWipeTestCadence) {
      let decision: WipeTestCadenceDecision | undefined;
      try {
        decision = deps.checkWipeTestCadence();
      } catch (e) {
        log("wipetest.cadence.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      if (decision?.fire) {
        const hold = holdWorkerAdmission("wipe-test");
        if (hold) {
          log("wipetest.cadence.held", { reason: hold.reason, seq: decision.seq, subject: decision.subject.id, ...wipeTestCadenceEvidenceFields(decision) });
          return hold.control !== "HEAP";
        }
        log("wipetest.cadence.fired", {
          reason: decision.reason,
          seq: decision.seq,
          subject: decision.subject.id,
          selected_shards: decision.subject.selectedShards ?? [],
          factor: decision.factor,
          ...wipeTestCadenceEvidenceFields(decision),
        });
        if (wipeTestCadenceChild) {
          startWipeTestCadenceChild(wipeTestCadenceChild, decision);
        } else if (deps.runWipeTestCadence) {
          try {
            const result = (yield deps.runWipeTestCadence(decision)) as Awaited<ReturnType<NonNullable<typeof deps.runWipeTestCadence>>>;
            if (result.status === "refused") {
              log("wipetest.cadence.refused", {
                reason: result.reason ?? "wipe-test cadence refused",
                seq: result.seq,
                subject: result.subject.id,
                factor: result.factor,
              });
            }
          } catch (e) {
            log("wipetest.cadence.refused", {
              reason: String((e as Error)?.message ?? e),
              seq: decision.seq,
              subject: decision.subject.id,
              factor: decision.factor,
            });
          }
        }
      } else if (decision) {
        // The evidence read's cost rides on the row, so the fleet can see a repeat check read only what is new.
        log("wipetest.cadence.skipped", { reason: decision.reason, ...wipeTestCadenceEvidenceFields(decision) });
      }
    }
    return false;
  }, false);
  /** W1-T9321 — a tick-top cadence's single-flight slot, and the run a gated tick OWES it. A tick that skips the
   *  cadence behind the boot gate records the debt (with the arguments that tick would have passed); the due timer,
   *  which starts once the gate is open and the boot review has settled, pays it once beside the still-running tick.
   *  Any run, from either path, settles the debt, so a cadence still runs at most once per tick, as at an iteration
   *  top: the debt exists only because a boot's tick 1 can outlive its process, and tick 2 then never comes. */
  const cadenceFlight = <A extends unknown[], R>(body: (...args: A) => Promise<R>) => {
    let current: Promise<R> | undefined;
    let debt: A | undefined;
    return {
      owe: (...args: A): void => { debt = args; },
      owed: (): A | undefined => debt,
      run: (...args: A): Promise<R> => {
        if (current) return current;
        debt = undefined;
        gatedCadenceRuns++;
        const run = body(...args);
        current = run;
        const clear = (): void => { if (current === run) current = undefined; };
        run.then(clear, clear);
        return run;
      },
    };
  };
  // Feedback-landing sweep, so an entry captured or failed to land BETWEEN polls is still found within about one poll
  // interval. Best-effort (W1-T530 part ii). W1-T17994: an iteration can last hours, or a few seconds, so its top and
  // the due timer share one flight and one interval: whichever asks first once the interval has passed runs it.
  let lastFeedbackLandingAtMs: number | undefined;
  const feedbackLanding = cadenceFlight(async (): Promise<void> => {
    try {
      const result = await deps.sweepFeedbackLanding!();
      log("daemon.feedback_landing_sweep", {
        landed: result.landed,
        pushed: result.pushed ?? false,
        file_count: result.files.length,
      });
    } catch (e) {
      log("daemon.feedback_landing_sweep.failed", { error: String((e as Error)?.message ?? e) });
    } finally {
      lastFeedbackLandingAtMs = daemonClock.now();
    }
  });
  const feedbackLandingRearmMs = opts.feedbackLandingRearmMs ?? pollIntervalMs;
  const feedbackLandingRearmed = (): boolean =>
    lastFeedbackLandingAtMs !== undefined && daemonClock.now() - lastFeedbackLandingAtMs >= feedbackLandingRearmMs;
  const tickSweepsWired = deps.sweepOrphans !== undefined || deps.sweepFeedbackLanding !== undefined || deps.checkGithubPosture !== undefined;
  const tickSweeps = cadenceFlight(async (): Promise<void> => {
    // Orphan sweep, on the same once-per-iteration cadence as the reconciler above; boot already runs it
    // once. Best-effort: a process-listing hiccup costs one logged tick (W1-T117 part ii).
    if (deps.sweepOrphans) {
      try {
        const report = await deps.sweepOrphans();
        log("daemon.orphan_sweep", { killed: report.killed.length, left_alone: report.leftAlone.length });
      } catch (e) {
        log("daemon.orphan_sweep.failed", { error: String((e as Error)?.message ?? e) });
      }
    }

    if (deps.sweepFeedbackLanding && (lastFeedbackLandingAtMs === undefined || feedbackLandingRearmed())) await feedbackLanding.run();

    // GitHub-side posture drift check, on the same once-per-iteration cadence. The hook throttles the actual read to
    // at most once a day, so most ticks cost nothing. A non-empty return is LEDGERED — never gated, never a continue,
    // never consulted by any governor — so a posture finding can never halt a dispatch or fail a check (W1-T1040).
    if (deps.checkGithubPosture) {
      try {
        const findings = await deps.checkGithubPosture();
        for (const finding of findings) {
          log("github_posture.finding", { capability: finding.capability, kind: finding.kind, cost: finding.cost });
        }
      } catch (e) {
        log("github_posture.check_failed", { error: String((e as Error)?.message ?? e) });
      }
    }
  });
  // W1-T15465: each posted review's verbatim reasons mirrored to the private plan repository's review-reasons branch.
  // Started beside the tick's sweeps and on the due-rungs timer, never awaited: one pass at a time, and a pass that fails or throws
  // changes nothing the daemon does. Omitted: the live mirror in a live process, none under test; `null` turns it off.
  const reviewReasonsStateDir = deps.fleetLane?.stateDir ?? deps.plainBackfill?.stateDir;
  const reviewReasonsPorts = reviewReasonsStateDir === undefined ? undefined
    : liveReviewReasonsMirrorPorts(reviewReasonsStateDir, { code: deps.targetRepository, gh: (args) => ghJsonAsync(args), clock: daemonClock, log });
  const reviewReasonsPass = deps.mirrorReviewReasons === undefined
    ? (reviewReasonsPorts === undefined || deriveLedgerActor() === "test" ? undefined : () => mirrorReviewReasons(reviewReasonsPorts))
    : deps.mirrorReviewReasons ?? undefined;
  let reviewReasonsInFlight: Promise<unknown> | undefined;
  const startReviewReasonsMirror = (): void => {
    if (reviewReasonsPass === undefined || reviewReasonsInFlight !== undefined) return;
    reviewReasonsInFlight = Promise.resolve().then(reviewReasonsPass)
      .catch((e: unknown) => log(REVIEW_REASONS_MIRROR_FAILED_STEP, { error: String((e as Error)?.message ?? e) }))
      .finally(() => { reviewReasonsInFlight = undefined; });
  };
  // W1-T18063: the log request pass, like the mirror, is never awaited. W1-T18390: it has its own timer from the first tick, behind no
  // boot gate, so a restart silences no answer: its read runs in a child that starts only with memory to spare.
  let logRequestsInFlight: Promise<unknown> | undefined;
  const startLogRequests = (): void => {
    if (deps.answerLogRequests === undefined || logRequestsInFlight !== undefined) return;
    logRequestsInFlight = Promise.resolve().then(deps.answerLogRequests)
      .catch((e: unknown) => log(LOG_REQUEST_PASS_FAILED_STEP, { error: String((e as Error)?.message ?? e) }))
      .finally(() => { logRequestsInFlight = undefined; });
  };
  const retroCompanions = deps.checkRetroTrigger as (RetroCheckCompanions & object) | undefined;
  const retroGate: RetroCheckCompanions = {
    projectRetroReadCost: deps.projectRetroReadCost ?? retroCompanions?.projectRetroReadCost,
    readRetroHistory: deps.readRetroHistory ?? retroCompanions?.readRetroHistory,
  };
  let retroDeferral: RetroDeferralEpisode | undefined;
  /** W1-T9119: a deferral that outlasts the retro's own learned interval says so, once per episode. */
  const noteRetroDeferral = async (reasonClass: string, reason: string): Promise<void> => {
    const nowMs = daemonClock.now();
    const prior = retroDeferral?.reasonClass === reasonClass ? retroDeferral : undefined;
    const episode: RetroDeferralEpisode = prior ?? { reasonClass, firstAtMs: nowMs, lastAtMs: nowMs, observations: 0, gapsMs: [], named: false };
    if (prior) episode.gapsMs.push(nowMs - episode.lastAtMs);
    episode.lastAtMs = nowMs;
    episode.observations++;
    retroDeferral = episode;
    if (episode.named || !retroGate.readRetroHistory || episode.gapsMs.length === 0) return;
    try {
      const history = await retroGate.readRetroHistory();
      const at = [...history.retroTriggeredAtMs].sort((a, b) => a - b).slice(-(RETRO_INTERVAL_SAMPLE + 1));
      const retroGaps = at.slice(1).map((ms, i) => ms - at[i]!);
      const expectedMs = at.length >= 2 ? medianOf(retroGaps)! : history.fallbackIntervalMs;
      const observationGapMs = medianOf([...episode.gapsMs]) ?? 0;
      const needed = observationGapMs > 0 ? Math.ceil(expectedMs / observationGapMs) : Number.POSITIVE_INFINITY;
      if (episode.named || nowMs - episode.firstAtMs <= expectedMs || episode.observations < needed) return;
      episode.named = true;
      log("daemon.retro_trigger.deferral_persisting", {
        reason,
        reason_class: reasonClass,
        first_deferred_at: fixedClock(episode.firstAtMs).iso(),
        observations: episode.observations,
        expected_interval_ms: expectedMs,
        last_retro_at: at.length > 0 ? fixedClock(at[at.length - 1]!).iso() : null,
      });
    } catch (e) {
      log("daemon.retro_trigger.deferral_persisting_unread", { error: String((e as Error)?.message ?? e) });
    }
  };
  /** W1-T9119: the check's own read cost against the heap's measured headroom; a deferral's reason, else undefined.
   *  A projection that cannot be made is ledgered and does not defer: the check then reads as it always did. */
  const retroReadDeferral = async (): Promise<{ reason: string; fields: Record<string, number> } | undefined> => {
    if (!retroGate.projectRetroReadCost) return undefined;
    let projection: RetroReadProjection;
    try {
      projection = await retroGate.projectRetroReadCost();
    } catch (e) {
      log("daemon.retro_trigger.projection_failed", { error: String((e as Error)?.message ?? e) });
      return undefined;
    }
    const heap = deps.heapStatistics?.() ?? v8HeapStatistics();
    const headroom = Math.max(0, heap.heap_size_limit - heap.used_heap_size);
    if (projection.projectedBytes <= headroom) return undefined;
    return {
      reason: `retro read projects ${Math.round(projection.projectedBytes / 1e6)} MB decompressed (${projection.undigested} of ${projection.rotations} rotation(s) hold no digest) against ${Math.round(headroom / 1e6)} MB heap headroom`,
      fields: {
        projected_bytes: projection.projectedBytes, heap_headroom_bytes: headroom, heap_used_bytes: heap.used_heap_size,
        heap_limit_bytes: heap.heap_size_limit, rotations: projection.rotations, undigested_rotations: projection.undigested,
      },
    };
  };
  /** Resolves true when a fleet-control hold says the tick must not go on (the old `continue`). */
  const retroCadence = cadenceFlight(async (): Promise<boolean> => {
    const deferral = await retroReadDeferral();
    if (deferral) {
      log("daemon.retro_trigger.deferred_ledger_pressure", { reason: deferral.reason, reason_class: "read_cost_over_heap_headroom", ...deferral.fields });
      await noteRetroDeferral("read_cost_over_heap_headroom", deferral.reason);
    } else {
      retroDeferral = undefined;
      let decision: RetroTriggerDecision | undefined;
      try {
        decision = await deps.checkRetroTrigger!();
      } catch (e) {
        log("daemon.retro_trigger.check_failed", { error: String((e as Error)?.message ?? e) });
      }
      // W1-T2981 — the REFUSAL is decided BEFORE `retro_triggered` is written, so that row keeps
      // naming an actual fire. With the retro detached the loop keeps ticking while it runs, and the
      // trigger legitimately still reads `fire` on the next tick because the marker has not advanced
      // yet; logging first turned ONE retro into two `retro_triggered` rows and would have made every
      // later count of "how often did the retro fire" wrong by the number of ticks it spanned.
      if (decision === undefined || decision.fire === false) {
        activeRetroCrossingKey = undefined;
      } else if (decision.fire && deps.runRetroTrigger && detachedActionInFlight("retro")) {
        log("daemon.retro_trigger.already_detached", { reason: decision.reason });
      } else if (decision?.fire) {
        const hold = holdWorkerAdmission("retro");
        if (hold) {
          log("daemon.retro_trigger.held", { reason: hold.reason });
          return hold.control !== "HEAP";
        }
        const crossingKey = retroTriggerCrossingKey(decision);
        if (activeRetroCrossingKey === crossingKey) {
          log("daemon.retro_trigger.crossing_already_fired", { reason: decision.reason });
        } else {
          activeRetroCrossingKey = crossingKey;
          retroDeferral = undefined;
          log("retro_triggered", {
            reason: decision.reason,
            merges_since_marker: decision.mergesSinceMarker,
            // Infinity (the marker-absent case) is not JSON-representable — name it
            // explicitly rather than let JSON.stringify silently collapse it to null.
            days_since_marker: Number.isFinite(decision.daysSinceMarker) ? decision.daysSinceMarker : "unbounded",
          });
          if (deps.runRetroTrigger) {
            const decisionInput = { ...decision, daysSinceMarker: Number.isFinite(decision.daysSinceMarker) ? decision.daysSinceMarker : "Infinity" };
            const child = await installedDetachedWorkHost()?.spawnRetro?.({ decision: decisionInput });
            if (child) {
              if ("abandoned" in child) {
                log("daemon.retro_trigger.child_refused", { child_run_id: child.runId, reason: child.reason });
              } else {
                const settled = retroWatch.watch(child.settled, { pid: child.pid, runId: child.runId, basis: "spawned" });
                void adoptChildWork({ ...child, settled, taskId: "DAEMON", work: { kind: "retro" } }, log);
                log("daemon.retro_trigger.detached", { reason: decision.reason, child_run_id: child.runId });
              }
              return false;
            }
            // DETACHED, NOT AWAITED (W1-T2981). This await was unbounded and sits ABOVE the dispatch
            // pick, so a fired retro held the whole tick: MEASURED 2026-09-06, the daemon logged
            // `retro_triggered` and then never wrote `daemon.idle` or any dispatch row again, while the
            // light sweep kept reviewing and merging — every liveness signal green, nothing built. With
            // the marker 3.7 days / 446 merges behind and RETRO_MAX_RUNS_PER_PASS at 40, ~11 such ticks.
            // A retro gates nothing: it SPENDS (hence its place below headroom) but no rung downstream
            // reads its result. It goes on the registry the sweep's fix dispatches use, which
            // `stopForFreshness` already drains, so a restart still lets a running retro finish.
            // NO `sweepLightDuringRetro` HERE, deliberately: it starts a second "retro" ticker while the
            // tick proceeds into dispatch, which starts its own — the overlap the clock handoff prevents.
            {
              detachSweepAction(
                sweepLightDuringRetro(
                  deps,
                  pollIntervalMs,
                  log,
                  () => retroWatch.watch(deps.runRetroTrigger!(decision), { basis: "spawned" }),
                  diskHeadroomLatch,
                  sweepRetrigger,
                ).catch((e) => {
                  log("daemon.retro_trigger.run_failed", retroRunFailedFields(e));
                }),
                { actionKind: "retro", taskId: "DAEMON" },
              );
              log("daemon.retro_trigger.detached", { reason: decision.reason });
            }
          }
        }
      }
    }
    return false;
  });
  /** Resolves true when a fleet-control hold says the tick must not go on (the old `continue`). */
  const autoTriageCadence = cadenceFlight(async (signals: { deferralPending: boolean; dispatchCount: number; laneBudget: number }): Promise<boolean> => {
    let decision: AutoTriageDecision | undefined;
    try {
      decision = await deps.checkAutoTriage!(signals);
    } catch (e) {
      log("auto_triage.check_failed", { error: String((e as Error)?.message ?? e) });
    }
    if (decision?.fire) {
      // In-flight guard: the same shape as the task lane's pair above, keyed on feedback id. The decision
      // only knows the entry's own status and cannot see an already-open PR carrying this id's provenance,
      // so that read happens here, right before the fire it would otherwise duplicate (W1-T300).
      // #10265: that read is a once-per-boot snapshot, blind to a triage PR opened since; this boot's `pr.opened` row is not.
      const openPrNumber = deps.isFeedbackOpenPr?.(decision.feedbackId) ??
        triagePrOpenedInLedger(deps.readLedgerLines?.(), decision.feedbackId);
      let inFlight = openPrNumber !== undefined;
      let inFlightReason = "an open triage PR already carries this feedback id's provenance";
      if (inFlight && openPrNumber !== undefined) {
        // The confirming-read discipline, applied verbatim: a cached open can be stale, so a fresh read
        // stands the guard down rather than parking the entry forever on yesterday's snapshot (W1-T177).
        const liveState = deps.readFeedbackLiveState?.(decision.feedbackId, openPrNumber);
        // #10265: a MERGED triage already moved the entry on main; this checkout is just behind.
        const mainStatus = liveState === "MERGED" ? deps.readFeedbackStatusOnMain?.(decision.feedbackId) : undefined;
        if (mainStatus !== undefined && mainStatus !== "new") {
          inFlightReason = `its triage PR merged and origin/main holds the entry at status: ${mainStatus} — this checkout is behind`;
        } else if (liveState !== undefined && liveState !== "OPEN") {
          inFlight = false;
          log("auto_triage.stood_down", {
            feedback: decision.feedbackId,
            pr_number: openPrNumber,
            state: liveState,
            reason: "cached in-flight read was stale",
          });
        }
      }
      if (inFlight) {
        // A ledgered refusal naming the id and the open PR number: a silent skip here is indistinguishable
        // from the starvation this rung is about.
        log("auto_triage.skipped_inflight", {
          feedback: decision.feedbackId,
          pr_number: openPrNumber,
          reason: inFlightReason,
        });
      } else {
        const hold = holdWorkerAdmission("auto-triage");
        if (hold) {
          log("auto_triage.held", { feedback: decision.feedbackId, reason: hold.reason });
          // W1-T11383: a heap hold skips the start but not the tick, so the dispatch gate's HEAP arm sleeps it.
          return hold.control !== "HEAP";
        }
        if (deps.runAutoTriage) {
          const fired = decision;
          // W1-T2986 — DETACHED, exactly as W1-T2981 detached the retro beside it. This rung sits
          // between the dispatch-set computation and the idle branch and used to `await` an
          // unbounded run wrapped in a light-sweep ticker, so a fired triage held the whole tick
          // and dispatch was never reached — the shape that took the fleet down for two days, with
          // the ticker keeping every liveness signal green throughout. MEASURED across the ledger
          // union: 185 `auto_triage.fired` against 1241 `auto_triage.skipped`, so roughly one tick
          // in eight would have stalled on it once the retro stopped doing so first.
          //
          // Triage gates nothing: it spends, which is why it stays below the headroom rung, but no
          // rung downstream reads its result. It goes on the same registry the sweep's fix
          // dispatches and the retro use, which `stopForFreshness` drains, so a restart still lets
          // a running triage finish. A second concurrent triage is refused and the refusal named.
          if (detachedActionInFlight("auto-triage")) {
            log("auto_triage.already_detached", { feedback: fired.feedbackId, reason: fired.reason });
          } else {
            log("auto_triage.fired", { feedback: fired.feedbackId, reason: fired.reason });
            detachSweepAction(
              sweepLightDuringRetro(
                deps,
                pollIntervalMs,
                log,
                () => deps.runAutoTriage!(fired.feedbackId),
                diskHeadroomLatch,
                sweepRetrigger,
              ).catch((e) => {
                log("auto_triage.run_failed", {
                  feedback: fired.feedbackId,
                  error: String((e as Error)?.message ?? e),
                });
              }),
              { actionKind: "auto-triage", taskId: "DAEMON" },
            );
            log("auto_triage.detached", { feedback: fired.feedbackId });
          }
        } else {
          log("auto_triage.fired", { feedback: decision.feedbackId, reason: decision.reason });
        }
      }
    } else if (decision) {
      log("auto_triage.skipped", { reason: decision.reason });
    }
    return false;
  });
  /** Auto-triage alone may run again inside a tick: hour-long ticks held it to one fire each (2026-11-03 ledger). */
  const autoTriageRearmMs = opts.autoTriageRearmMs ?? AUTO_TRIAGE_REARM_MS;
  let lastAutoTriageSignals: Parameters<typeof autoTriageCadence.run> | undefined;
  let lastAutoTriageRunAtMs: number | undefined;
  const runAutoTriage = (...signals: Parameters<typeof autoTriageCadence.run>): Promise<boolean> => {
    lastAutoTriageSignals = signals;
    lastAutoTriageRunAtMs = daemonClock.now();
    return autoTriageCadence.run(...signals);
  };
  const autoTriageRearmed = (): Parameters<typeof autoTriageCadence.run> | undefined =>
    lastAutoTriageSignals !== undefined && lastAutoTriageRunAtMs !== undefined &&
    daemonClock.now() - lastAutoTriageRunAtMs >= autoTriageRearmMs ? lastAutoTriageSignals : undefined;
  /** W1-T18324: the operator's notes, at most once per poll interval, from the tick and from the timer of a long one. */
  let lastProductNotesAtMs: number | undefined;
  let productNotesReport: ProductNotesReport | undefined;
  let productNotesSignature: string | undefined;
  let productNotesMerged: MergedSet = () => false;
  const productNotes = cadenceFlight(async (): Promise<void> => {
    lastProductNotesAtMs = daemonClock.now();
    try {
      productNotesReport = await deps.planProductNotes!({
        openPrTitles: deps.openPrTitles, inPlan: (id) => plan.byId.has(id), isMerged: productNotesMerged,
        // W1-T18997: retired in the plan, and no task that replaces it is still to land.
        isWithdrawn: (id) => { const task = plan.byId.get(id); return task?.retirement !== undefined && !retirementHoldsOrigin(task, productNotesMerged); },
        admissionHold: () => {
          if (!spendGatesOpen) return "spend_gates_closed";
          const admission = holdWorkerAdmission("product_notes_plan");
          if (admission) return admission.reason;
          const verdict = checkDispatchGovernors(deps, dailyCostCeilingUsd);
          return verdict && `governor:${verdict.kind}`;
        },
      });
      const { outcome, notes, reason } = productNotesReport;
      const signature = JSON.stringify([outcome, notes, reason]);
      if (signature !== productNotesSignature && outcome !== "none") log("product_notes.plan", { repo: deps.targetRepo, outcome, notes, ...(reason ? { reason } : {}) });
      productNotesSignature = signature;
    } catch (e) {
      // What stopped the read is on the row, and the next interval asks again. The daemon stays up: a note may be waiting.
      productNotesReport = { outcome: "held", notes: [], reason: "unreadable", hold: true };
      const error = String((e as Error)?.message ?? e);
      if (error !== productNotesSignature) log("product_notes.plan_failed", { repo: deps.targetRepo, error });
      productNotesSignature = error;
    }
  });
  const productNotesDue = (): boolean => deps.planProductNotes !== undefined &&
    (lastProductNotesAtMs === undefined || daemonClock.now() - lastProductNotesAtMs >= pollIntervalMs);
  // Timer starts spending rungs only after this cycle passes headroom, cost, and WIP governors.
  let spendGatesOpen = false;
  /** W1-T9321: the debts a gated tick left. Retro and auto-triage wait for the spend gates, and the retro follows
   *  this firing's read-only rungs. */
  const payOwedCadences = (readOnly: Promise<unknown>): Promise<unknown>[] => {
    const paid: Promise<unknown>[] = [];
    if (tickSweeps.owed()) paid.push(tickSweeps.run());
    else if (feedbackLandingRearmed()) paid.push(feedbackLanding.run());
    if (spendGatesOpen && retroCadence.owed()) {
      paid.push(readOnly.then(() => (spendGatesOpen && retroCadence.owed() ? retroCadence.run() : undefined)));
    }
    const triageDebt = autoTriageCadence.owed() ?? autoTriageRearmed();
    if (spendGatesOpen && triageDebt) paid.push(runAutoTriage(...triageDebt));
    if (spendGatesOpen && productNotesDue()) paid.push(productNotes.run());
    return paid;
  };
  // Both buckets are read together and recorded independently every time a read succeeds, so an exhaustion of either is
  // visible on the ledger without anyone requesting the health page. Observe and surface only:
  // dispatch is never paused on a bucket's account (W1-T372).
  let lastGhQuotaAtMs: number | undefined;
  let ghQuotaInFlight: Promise<void> | undefined;
  const observeGhQuota = (): Promise<void> => ghQuotaInFlight ??= readGhQuotaOnce().finally(() => { ghQuotaInFlight = undefined; });
  const readGhQuotaOnce = async (): Promise<void> => {
    lastGhQuotaAtMs = daemonClock.now();
    const quota = deps.readGhQuota!();
    // W1-T10271: the read cadence the floor was sized by, measured rather than inferred from quota
    // deltas. Taken once per poll and carried on the first row written (core, when core reads), so a
    // sum never double counts. W1-T13182: reads_by_call_site names which code spent those stamped reads.
    let cadence: GhReadCadenceTally | undefined = (deps.takeGhReadCadence ?? takeGhReadCadenceTally)();
    for (const bucket of ["core", "graphql"] as const) {
      const reading = quota[bucket];
      if (!reading) continue;
      log("daemon.quota", {
        bucket,
        remaining: reading.remaining,
        resets_at: reading.resetsAt,
        poll_interval_ms: pollIntervalMs,
        ...cadence,
      });
      cadence = undefined;
      // A state transition, not a value check: an exhausted bucket stays exhausted every tick until it
      // resets, so alerting on the raw value would re-fire up to once a minute for an hour. The latch fires
      // only on the tick a bucket first reads exhausted, and clears the instant it reads positive.
      if (reading.remaining > 0) {
        const recovered = quotaExhaustedEscalated[bucket];
        quotaExhaustedEscalated[bucket] = false;
        if (recovered) {
          try {
            await deps.onQuotaRecovered?.({ bucket, remaining: reading.remaining, resetsAt: reading.resetsAt });
          } catch (e) {
            log("daemon.escalation.failed", { error: String((e as Error)?.message ?? e) });
          }
        }
        continue;
      }
      if (quotaExhaustedEscalated[bucket]) continue;
      quotaExhaustedEscalated[bucket] = true;
      try {
        await deps.onQuotaExhausted?.({ bucket, remaining: reading.remaining, resetsAt: reading.resetsAt });
      } catch (e) {
        log("daemon.escalation.failed", { error: String((e as Error)?.message ?? e) });
      }
    }
  };
  /** W1-T18007: the reads a long tick would otherwise make only at its top. The alert poll keeps its own minimum interval,
   *  and its first ledger read stays with the tick's own selection. */
  const observeDuringLongTick = (): Promise<unknown>[] => {
    const due: Promise<unknown>[] = [];
    if (lastGhQuotaAtMs !== undefined && daemonClock.now() - lastGhQuotaAtMs >= (opts.ghQuotaRearmMs ?? GH_QUOTA_REARM_MS)) due.push(observeGhQuota());
    const alerts = spendGatesOpen && alertPollLedgerRead ? pollAlertsWhenDue() : undefined;
    if (alerts) due.push(alerts);
    return due;
  };
  const dueRungsTick = (): void => {
    if (dueRungsStopped) return;
    // An iteration awaits its whole lane pool, which refills in place, so its top can be an hour away; the mirror is
    // single-flight and idempotent, so it starts here too and never waits for the next iteration top.
    startReviewReasonsMirror();
    const looks: Promise<unknown>[] = [readOnlyRungs.start()];
    if (spendGatesOpen) looks.push(intakeRungs.start(), wipeTestRung.start());
    looks.push(...payOwedCadences(looks[0]!), ...observeDuringLongTick());
    void Promise.all(looks).catch((e) => {
      log("daemon.due_rungs.failed", { error: String((e as Error)?.message ?? e) });
    });
  };
  const startDueRungsTimer = (): void => {
    if (dueRungsTimer || dueRungsStopped) return;
    dueRungsTimer = setInterval(dueRungsTick, Math.max(1, pollIntervalMs));
    dueRungsTimer.unref();
  };
  const startLogRequestsTimer = (): void => {
    startLogRequests();
    if (deps.answerLogRequests !== undefined) logRequestsTimer ??= setInterval(startLogRequests, Math.max(1, pollIntervalMs)).unref();
  };
  releaseGatedCadences = (): void => { if (gatedCadencesReleased()) startDueRungsTimer(); };

  const tickMemory = { sampled: false };
  // W1-T14600: the lane a capacity-deferred target job waits for, set for one tick only; and the pending
  // jobs already paged in their current deferral episode (its start is `targetJobDeferrals`' firstMs).
  let reservedForTargetJob: { origin: string } | undefined;
  const targetJobReserve = (): number => (reservedForTargetJob ? 1 : 0);
  const targetJobStallPaged = new Set<string>();
  // W1-T14768: each iteration names how long each awaited stage held it, in one row written at the next tick. Measured
  // 2026-11-24: one iteration ran 65.6 minutes with no row naming the stage it awaited, and a restart marker sat unread.
  const cycleStages: Array<{ stage: string; ms: number }> = [];
  // W1-T14878: the settle stage's own parts, named on every cycle's row and not only on a decided restart's exit.
  // Its cursor outlives the iteration, so the time from the last part to the next tick's row is named too.
  let cycleSettle: { parts: Record<string, number>; markMs: number } | undefined;
  const cycleStage = (name: string | undefined): void => {
    const atMs = daemonClock.now();
    if (cycleStageName !== undefined) cycleStages.push({ stage: cycleStageName, ms: Math.max(0, atMs - cycleStageAtMs) });
    cycleStageName = name;
    cycleStageAtMs = atMs;
    if (name !== undefined) pulseStage.enter(name, atMs);
  };
  dispatchCycle: for (;;) {
    scanHeadroomRecovery();
    headroomTick++;
    if (headroomTick - lastHeadroomTick > 1) hostHeadroom?.interrupt();
    // W1-T17054: the tick that just ended refused no build for host memory, so none waits on it.
    if (headroomTick - buildHeldTick > 1) clearBuildHeldForHostMemory();
    tickLedgerActive = restartCyclePending;
    tickLedger = undefined;
    // The liveness tick: the one row this loop writes unconditionally, every iteration, on every path below.
    // Every other daemon-prefixed step is either boot-time and one-shot, or confined to the three windows the
    // in-flight ticker runs in. Measured: the prefix went silent for 102.5 minutes on 2026-08-23 while the
    // daemon stayed alive, and the freshness judges read a false FAIL. Placed as literally the first statement
    // of the loop body so no branch below can skip it (W1-T1274). W1-T7126: it carries the memory sample when
    // no row has within one poll interval; a throwing sampler rides it as mem_telemetry, never escapes it.
    log("daemon.tick", { poll_interval_ms: pollIntervalMs, ...tickMemorySample(deps, daemonClock.now(), pollIntervalMs, tickMemory),
      ...(conflictReceipts ? { conflict_garden_stopped: [...conflictGovernorState.stopped], conflict_garden_error: conflictGovernorState.error } : {}) });
    pulseStage.tick(daemonClock.now());
    const tickFlow = readFlowAllocation && observeFlow(readFlowAllocation);
    if (tickFlow) {
      const { allocation, reading } = tickFlow;
      try {
        deps.log?.("flow.allocation", { ...allocation, ...reading, ...(flowPolicyError ? { policy_error: flowPolicyError } : {}) });
      } catch (error) {
        void error; // A failed observation write cannot stop admissions or change idle and no-start accounting.
      }
    }
    const noStartPage = judgeNoStart();
    if (noStartPage) await held("no_start_page", noStartPage);
    deps.bootPhases?.firstTick(log);
    observeRestartCycle();
    recordNearLimitHeapSample(deps, "tick");
    if (tickMemory.sampled) startMemoryReadAfterRow(deps, log);
    // W1-T14768: after the tick's memory read starts, which must follow its own tick row.
    if (cycleStartedAtMs !== undefined) {
      cycleStage(undefined);
      const durations: Record<string, number> = {};
      for (const { stage, ms } of cycleStages) durations[`${stage}_ms`] = (durations[`${stage}_ms`] ?? 0) + ms;
      if (cycleSettle && cycleStages.at(-1)?.stage === "settle") {
        cycleSettle.parts.next_tick_head = (cycleSettle.parts.next_tick_head ?? 0) + Math.max(0, cycleStageAtMs - cycleSettle.markMs);
      }
      log("daemon.cycle_phases", { ...durations, total_ms: Math.max(0, cycleStageAtMs - cycleStartedAtMs),
        stages: cycleStages.map(({ stage }) => stage), ...(cycleSettle ? { settle_parts: { ...cycleSettle.parts } } : {}) });
      cycleStages.length = 0;
      cycleSettle = undefined;
    }
    cycleStartedAtMs = daemonClock.now();
    cycleStage("tick_head");
    const tickStartedAtMs = daemonClock.now();
    // W1-T11790: before STOP and PAUSE, so a recycle's own PAUSE (the 2026-11-08 shape) still sees an overrunning retro.
    retroWatch.observe(tickStartedAtMs);
    resetIdleLaneTick();
    spendGatesOpen = false;
    reservedForTargetJob = undefined;

    if (signalStop) return held("summary", summary("stopped"));
    if (opts.max !== undefined && attempted.length >= opts.max) {
      return held("summary", summary("max_reached", `${opts.max} task(s)`));
    }

    // Fleet control: checked first, every tick, so a hard STOP wins any race against PAUSE and against
    // picking up the next task. Neither check can interrupt a task already running (W1-T11).
    const stopped = deps.checkStop?.();
    if (stopped) {
      log("daemon.stop", { detail: stopped });
      return held("summary", summary("stopped", stopped));
    }

    if (sreFallbackRoot && conflictReceipts && !conflictGovernorRead) {
      conflictGovernorRead = conflictReceipts(sreFallbackRoot.stateDir).then(read => {
        if (!read.ok) throw new Error(`conflict governor history is incomplete: ${read.unread.join(", ")}`);
        const stopped = new Set(CONFLICT_GARDEN_TIERS.filter(tier =>
          conflictGardenGovernorVerdict(tier, read.rows, { nowMs: daemonClock.now() }).tier === "stopped"));
        conflictGovernorState = { stopped };
      }).catch((error: unknown) => {
        conflictGovernorState = { stopped: new Set(CONFLICT_GARDEN_TIERS), error: String(error) };
      }).finally(() => { conflictGovernorRead = undefined; });
    }

    // W1-T4390: the SRE governor, from a DIFFERENT loop than the lane it polices — so a wedged lane,
    // or one that skips its own check, is still paused. Before PAUSE, so a hold still stops the lane.
    if (sreGovernor) {
      try {
        const quiet = deps.checkQuietHours?.();
        const controls = { pause: deps.checkPause?.(), quietHours: quiet ? (quiet.detail ?? "quiet hours") : undefined };
        stepSreGovernor(sreGovernor, controls, log, daemonClock.now());
      } catch (e) {
        log("sre.governor.failed", { reason: String((e as Error)?.message ?? e) });
      }
    }

    // W1-T3335 — LEAVE BEFORE V8 THROWS YOU OUT. Measured 2026-09-10: this process reached
    // 8,188 MB and died on "Ineffective mark-compacts near heap limit" after 184-197 SECONDS,
    // 21 times, so a pass that needs longer than three minutes could never finish and the queue
    // moved only in whatever fragments fit between aborts. An abort is the worst possible exit:
    // in-flight work is lost, nothing is ledgered, and exit 134 is a crash, so the entrypoint
    // adds its 120s throttle on top — roughly 40% of every cycle spent asleep.
    //
    // THE THRESHOLD IS A FRACTION OF V8'S OWN REPORTED LIMIT, never a megabyte literal: the cap
    // is set by NODE_OPTIONS and would silently drift out of agreement with any number written
    // here. This is NOT a bound on how much the daemon may use — it is the point at which
    // restarting is cheaper than continuing, and it fires only between ticks, where there is
    // nothing to lose.
    //
    // IT DOES NOT FIX THE LEAK and must not be read as fixing it. The growth is still there and
    // still unexplained; this only stops it costing a crash and 120 seconds each time.
    //
    // 2026-10-10: the V8 fraction never fired (75% of 8.4 GB of one isolate, at 4.5 GB RSS + 3 GB swap).
    // The governor (daemon-memory-policy.ts) judges RSS+swap against the cgroup budget: tighten first,
    // restart only past the tightest factor. The V8 fraction stays as the backstop with no budget.
    const memoryStep = reclaimBeforeMemoryRestart(memoryGovernor.step(), memoryGovernor, log);
    if (memoryStep.futileRestart) log("daemon.memory_restart_futile", memoryStep.futileRestart);
    if (memoryStep.changed || memoryStep.initialReading) {
      log("daemon.memory_pressure", {
        initial_reading: memoryStep.initialReading,
        baseline: memoryStep.baseline,
        tier: memoryStep.tier,
        previous_tier: memoryStep.previousTier,
        share: memoryStep.share,
        heap_growing_percent: memoryStep.heapGrowingPercent,
        rss_bytes: memoryStep.reading.rss_bytes,
        swap_bytes: memoryStep.reading.swap_bytes,
        budget_bytes: memoryStep.reading.budget_bytes,
        budget_source: memoryStep.reading.budget_source,
      });
    }
    const heapStats = deps.heapStatistics?.() ?? v8HeapStatistics();
    const heapPressure = memoryStep.tier === "restart" ? memoryStep.detail : heapPressureDetail(heapStats);
    if (heapPressure !== undefined) {
      const memoryDecisionAtMs = daemonClock.now();
      log("daemon.heap_pressure_exit", {
        basis: memoryStep.tier === "restart" ? "cgroup_share" : "v8_limit",
        ...(memoryStep.tier === "restart" ? { baseline: memoryStep.baseline } : {}),
        used_heap_size: heapStats.used_heap_size,
        heap_size_limit: heapStats.heap_size_limit,
        threshold: HEAP_PRESSURE_RESTART_FRACTION,
        ...(memoryStep.tier === "restart" ? { share: memoryStep.share, budget_bytes: memoryStep.reading.budget_bytes } : {}),
        ticks,
      });
      // The same bounded drain a freshness restart takes: live fix workers and reviews finish first.
      const memoryDrainStartedAtMs = daemonClock.now();
      await held("drain_before_restart", drainBeforeRestart("daemon.memory_drain"));
      const memoryExitAtMs = daemonClock.now();
      log("daemon.memory_exit", { phases_ms: { drain: Math.max(0, memoryExitAtMs - memoryDrainStartedAtMs),
        total: Math.max(0, memoryExitAtMs - memoryDecisionAtMs) } });
      return held("summary", summary("heap_pressure", heapPressure));
    }

    // Plan freshness. The plan arrives as a parameter and was never reassigned, so a task filed after this boot began
    // was invisible to every dispatch decision for the boot's lifetime — measured, the median gap between a task
    // landing on origin/main and the daemon next booting is 106 minutes (impl-FZ). Position is the safety argument:
    // after the stop check, so a halted fleet does no I/O, and before any dispatch decision reads the plan. A throw
    // is caught and ledgered, never fatal. Forensics: docs/forensics/daemon.md.
    if (deps.reloadPlan) await held("reload_plan_binding", reloadPlanBinding());
    // One snapshot per admission (W1-T340, W1-T4416; MASTER-PLAN §4B). The plan binding is mutable and reassigned by the
    // reload above, so code closing over the NAME reads whatever the most recent reload produced. That is invisible
    // at one lane and stops being invisible the moment a batch holds more than one: a lane's later reasoning would be
    // silently re-judged against a blob it never saw. Reassignment rebinds the name and never mutates the object, so
    // the fix is a value capture, bound once here. Forensics: docs/forensics/daemon.md.
    const publicPlanForBatch = plan;
    let planForBatch = publicPlanForBatch;
    let opsDispatchObservation: OpsTaskDispatchRead | undefined;
    refreshDailyCostCeiling();
    // PAUSE is checked before self-freshness, because a deliberate operator hold must win against a restart decision,
    // exactly as STOP does. Why: with PAUSE below the freshness exit, a paused daemon on a checkout that never
    // fast-forwards returned stale every tick and was relaunched into the same flag — the 2026-08-17 relaunch storm
    // (W1-T936). PAUSE is an in-process idle, never an exit. Forensics: docs/forensics/daemon.md.
    const paused = deps.checkPause?.();
    if (paused) {
      ticks++;
      const pauseHold = deps.checkPauseHold?.();
      logPause(paused, { tick: ticks, detail: paused, poll_interval_ms: pollIntervalMs }, pauseHold);
      sampleIdleLane(0, false);
      // W1-T4685: the SAME observation, tracked as one row instead of one line per tick — see
      // `gateObservations`'s own comment above for why this sits BESIDE the line above it, not in
      // place of it.
      observeGate(
        gateObservations,
        { lane: "daemon", gate: "pause", condition: { detail: paused }, heartbeatMs: GATE_OBSERVATION_HEARTBEAT_MS, clock: daemonClock },
        log,
      );
      // W1-T5804: a recycle's own PAUSE holds only worker-spawning work. Dispatch stays withheld (this
      // branch `continue`s) and the full pass runs on its normal cadence with review and fix admission
      // closed by the PAUSE, so a reviewed green PR is still armed and merged while the recycle waits
      // on in-flight workers. Every other PAUSE reason keeps its full meaning: no pass at all.
      if (isRecyclePauseDetail(paused)) {
        log("daemon.admission_held", { surface: "dispatch", control: "PAUSE", detail: paused, reason: `fleet PAUSE hold: ${paused}` });
        if (deps.sweep && !backgroundSweep) {
          sweepRetriggerState.lastRunAtMs = daemonClock.now();
          sweepRetrigger.slot.adopt(
            runGatedSweep(deps, pollIntervalMs, sweepBound, log, diskHeadroomLatch, headroomSampler, sweepLiveness, true, undefined,
              sweepStopsForRestart),
          );
        }
      }
      // W1-T4429 (ii): govern a structured hold's tier; (iii): reviews keep flowing beside the sleep.
      if (pauseHold) {
        const holdState = pauseHoldGovernorStates.get(pauseHold.holdId) ?? { lastTier: undefined };
        pauseHoldGovernorStates.set(pauseHold.holdId, holdState);
        await held("step_pause_hold_governor", stepPauseHoldGovernor(pauseHold, holdState, deps, log));
      }
      const pauseReviewClock = (pauseReview.clock ??= startInterphaseReviewClock(deps, pollIntervalMs, log, "pause", undefined, recycleWait));
      let slept: Awaited<ReturnType<typeof sleepUntilSweepWake>>;
      try {
        slept = await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      } catch (e) {
        await held("stop_pause_review_clock", stopPauseReviewClock());
        throw e;
      }
      // W1-T5803: `wake()` resolves only its FIRST waiter, often this sleep — hand the event to the clock.
      if (slept === "wake") pauseReviewClock.handWake();
      reportPauseReviewPasses(pauseReviewClock.passCount());
      continue;
    }
    pauseEpisode = undefined;
    // Guarded, never a bare await: an unpaused tick must not gain a microtask turn (W1-T343 lanes).
    if (pauseReview.clock) await held("stop_pause_review_clock", stopPauseReviewClock());
    // Self-freshness, checked directly after both operator holds and before headroom and dispatch, so
    // origin/main advancing past this process's boot sha is noticed on the very next tick where the
    // daemon is neither stopped nor paused. Never interrupts in-flight work (W1-T126, W1-T936).
    const freshnessRead = checkFreshness?.();
    const freshness = isPendingFreshness(freshnessRead) ? await held("freshness_read", freshnessRead) : freshnessRead;
    logNotStaleFreshness(freshness);
    if (freshness?.stale) {
      // FORWARD PROGRESS OUTRANKS FRESHNESS FOR THE FIRST CYCLE, AND ONLY THE FIRST (W1-T2965).
      // This exit sits ABOVE the sweep and dispatch, so W1-T2960's admission-gate deferral is
      // unreachable on a lifetime that reads stale here first. When the daemon's own merges advance
      // main faster than a container boots that is self-sustaining: 33 consecutive lifetimes ended
      // `idle ticks: 0` and the fleet dispatched nothing for two days, while the bounded sweep
      // `stopForFreshness` runs on its way out kept every liveness signal green. A process that
      // completes no cycle makes no progress however fresh the code it would restart onto is, so it
      // gets exactly one. Not a timer or backoff — those need sizing against a moving merge rate
      // (W1-T312, W1-T380, W1-T382). One-shot: the three-clocks guard (W1-T126) fires at the next
      // tick boundary, and the operator holds above still outrank it (W1-T936).
      if (cyclesEntered === 0) {
        observeFreshnessAdvance(freshness.newSha, daemonClock.now(), freshness.staleSinceMs, freshness.changes);
        log("daemon.freshness_deferred", {
          old_sha: freshness.oldSha,
          new_sha: freshness.newSha,
          phase: "pre_cycle",
        });
      } else if (decideFreshness(freshness) === "restart") {
        return held("stop_for_freshness", stopForFreshness(freshness, undefined, staleSinceMs));
      }
    }
    // Console "drain now", consumed once at the top of a cycle. Its whole effect is "run one dispatch
    // cycle immediately", which this loop body already is, so consuming and ledgering it is the action.
    // The holds above still win: a drain request never overrides a deliberate hold.
    if (deps.consumeDrainNow) {
      const drain = deps.consumeDrainNow();
      if (drain) log("console.drain_consumed", { origin: drain.origin });
    }
    // W1-T11327: a requested restart in place, read once here where the holds above already outrank it.
    const requestedRestart = takeRestartRequest("cycle_top");
    if (requestedRestart) return held("stop_for_freshness", stopForFreshness(requestedRestart));

    // STOP, PAUSE and restart holds above win before this optional source is considered.
    let pendingOpsAnswer: OpsCatalogPendingAnswer | undefined;
    if (deps.readOpsTaskDispatch) {
      const captured = captureOpsDispatchPlan(publicPlanForBatch);
      planForBatch = captured.plan;
      opsDispatchObservation = captured.observation;
      pendingOpsAnswer = captured.observation.outcome === "unavailable" && captured.observation.reason === "source_pending"
        ? deps.pendingOpsCatalogAnswer?.() : undefined;
    }
    // W1-T13681: the move-task tick, detached after this iteration's ops hold is read. W1-T14707: from the first capture,
    // before any ops wait, so the janitor is handed the hold this cycle top recorded, never a later capture's clear.
    startPlanTaskMoveTick(opsDispatchHoldReason);
    if (pendingOpsAnswer !== undefined) {
      const startedAtMs = daemonClock.now();
      let result = await held("ops_catalog_pending", waitForOpsCatalogAnswer(pendingOpsAnswer, pollIntervalMs, () => {
        if (signalStop) return { outcome: "stopped" };
        const stop = deps.checkStop?.();
        if (stop) return { outcome: "stopped", detail: stop };
        if (deps.checkPause?.()) return { outcome: "paused" };
        const restart = takeRestartRequest("cycle_top");
        return restart === undefined ? undefined : { outcome: "restart_requested", restart };
      }));
      // The shared PAUSE reader serves its last completed read: a hold set late in the wait is read fresh before the batch.
      if ((result.outcome === "settled" || result.outcome === "timed_out") && deps.checkPauseFresh &&
        await held("ops_catalog_pending_pause", deps.checkPauseFresh())) result = { outcome: "paused" };
      log("dispatch.ops_pending_wait", {
        phase: "cycle_top", waited_ms: Math.max(0, daemonClock.now() - startedAtMs),
        bound_ms: pendingOpsAnswer.boundMs, outcome: result.outcome,
      });
      if (result.outcome === "stopped") {
        if (result.detail) log("daemon.stop", { detail: result.detail });
        return held("summary", summary("stopped", result.detail));
      }
      if (result.outcome === "paused") continue dispatchCycle;
      if (result.outcome === "restart_requested") return held("stop_for_freshness", stopForFreshness(result.restart));
      if (result.outcome === "settled") {
        const captured = captureOpsDispatchPlan(publicPlanForBatch);
        planForBatch = captured.plan;
        opsDispatchObservation = captured.observation;
      }
    }
    cyclesEntered++;
    const batchOpsPendingHold = opsPendingHold;
    // A held capture changes dispatch availability, not the contract the operator approved.
    const releasePlanForBatch = lastOpsDispatchHold === undefined ? planForBatch : lastComposedOpsPlan ?? planForBatch;
    startOpsPullRequestWatch();
    cycleStage("refresh_merged");
    const tickRefreshStartedAt = timingSink === undefined ? 0 : selectionTimingClock.now();
    let isMerged = deps.refreshMergedAsync ? await held("refresh_merged_async", deps.refreshMergedAsync(planForBatch)) : deps.refreshMerged(planForBatch);
    const tickRefreshPhases = deps.takeRefreshMergedPhases?.();
    const tickRefreshMs = timingSink === undefined ? 0 : Math.max(0, selectionTimingClock.now() - tickRefreshStartedAt);
    cycleStage("boot_review_and_gates");
    for (const taskId of pendingMergedCredit) {
      if (!isMerged(taskId)) continue;
      pendingMergedCredit.delete(taskId);
      merged.push(taskId);
      log("daemon.merge_credit_visible", { task: taskId });
    }

    // Reconcile the daemon-lifetime parks from the SAME cached projection dispatch uses below. A
    // credited merge is conclusive. A confirmed absence of an open PR is conclusive only when both
    // ownership readers are wired and the credit read is readable; omitted or indeterminate evidence
    // preserves the park fail-closed. A timer alone never buys the identical blocked head again.
    for (const [taskId, park] of parkedBlockers) {
      let reason: "merged" | "no-open-pr" | undefined;
      if (isMerged(taskId)) {
        reason = "merged";
      } else if (
        deps.isOpenPr !== undefined &&
        deps.isCreditIndeterminate !== undefined &&
        !deps.isCreditIndeterminate(taskId) &&
        deps.isOpenPr(taskId) === undefined
      ) {
        reason = "no-open-pr";
      }
      if (!reason) continue;
      parkedBlockers.delete(taskId);
      log("daemon.block.rearmed", { task: taskId, pr_url: park.prUrl, reason });
    }

    let tickClaimEvidence: {
      deferrals: typeof claimHeldDeferrals;
      listing: Promise<DispatchClaimListing | undefined>;
    } | undefined;
    // W1-T8616: a merged task's dispatch claim is released here, from the cycle's own `isMerged`.
    if (deps.releaseLandedClaims && !landedClaimSweepInFlight) {
      landedClaimSweepInFlight = true;
      const releaseLanded = deps.releaseLandedClaims;
      const startSweep = () => {
        const sweep = releaseLanded(isMerged);
        if (sweep.listing) {
          tickClaimEvidence = {
            deferrals: new Map(claimHeldDeferrals),
            listing: sweep.listing.catch((error: unknown) => {
              log("dispatch.claim_sweep_failed", { surface: "tick-listing", error: String((error as Error)?.message ?? error).slice(0, 300) });
              return undefined;
            }),
          };
        }
        return sweep;
      };
      void (deps.claimSweepSettled ? deps.claimSweepSettled.then(startSweep) : startSweep())
        .catch((e) => log("dispatch.claim_sweep_failed", { surface: "tick-sweep", error: String((e as Error)?.message ?? e).slice(0, 300) }))
        .finally(() => {
          landedClaimSweepInFlight = false;
        });
    }

    // Admit the restricted boot review BEFORE a phase ticker can wake during the scheduler turns below.
    // Start, don't await: a slow review must not serialize the background full sweep, or dispatch, behind it.
    if (bootGateTrigger === undefined && !bootReviewStarted) {
      bootReviewStarted = true;
      bootReviewInFlight = true;
      let claimSweepPending = deps.claimSweepSettled !== undefined;
      const claimSweepDone = () => { claimSweepPending = false; };
      void deps.claimSweepSettled?.then(claimSweepDone, claimSweepDone);
      const claimSweepWait = deps.claimSweepSettled?.then(claimSweepDone, claimSweepDone);
      const waitForClaimSweep = async () => { await claimSweepWait; };
      const bootWaits = new LightPassWaits();
      const bootPass = (async () => {
        try {
          await withLightPassProgress(bootWaits.report, () => deps.sweepLight?.(heapHeldLightPass(deps, log,
            { reviewOnly: true, scope: "boot", claimSweepPending: () => claimSweepPending, waitForClaimSweep })));
        } catch (e) {
          log("daemon.sweep_light.failed", { phase: "boot", error: String((e as Error)?.message ?? e) });
        } finally {
          bootReviewInFlight = false;
          releaseGatedCadences();
        }
      })();
      // W1-T17016: the boot review pass holds one of the daemon's light-pass slots while it runs.
      if (deps.sweepLight) trackLightPass(deps, "boot", bootPass, daemonClock.now(), bootWaits);
    }

    // The level-triggered PR-pipeline reconciler, once per iteration: re-derive every open PR's disposition
    // and take its gated action, alongside dispatch rather than instead of it (W1-T77, ratifies P22).
    // Best-effort in code, not just prose: this loop's only try/catch wraps the dispatch below, so an
    // unreachable GitHub used to propagate out of the process (W1-T513). Forensics: docs/forensics/daemon.md.
    // W1-T4998: STARTED here and never awaited; a call still outstanding from an earlier tick is left
    // to finish, and a pass abandoned by its bound is declined by the gate's own liveness check. The
    // turn first lets a call already returning (an abandonment mid-`finally`) clear itself.
    if (deps.sweep) await new Promise<void>((resolve) => setImmediate(resolve));
    if (deps.sweep && !backgroundSweep) {
      sweepRetriggerState.lastRunAtMs = daemonClock.now();
      sweepRetrigger.slot.adopt(runGatedSweep(deps, pollIntervalMs, sweepBound, log, diskHeadroomLatch, headroomSampler, sweepLiveness,
        undefined, undefined, sweepStopsForRestart));
    }
    // One scheduler turn, so a pass that settles at once is read by the tick that started it.
    if (deps.sweep) await new Promise<void>((resolve) => setImmediate(resolve));
    // W1-T3618: the MOST RECENT COMPLETED pass feeds the pre-admission re-check below. W1-T3691: its
    // recurrence verdict is computed once per completed pass — never once per tick, which would count one
    // stale reading as a streak — and consulted by both the idle branch and that re-check, so the two can
    // never disagree. Does NOT itself commit `restartRequested`; see `requestStaleReviewerRestart`.
    const passesThisTick = deps.sweep ? completedSweeps.splice(0) : [{ outcome: undefined, durationMs: 0 }];
    let sweepMsThisTick: number | null = null;
    for (const completed of passesThisTick) {
      if (deps.sweep) sweepMsThisTick = completed.durationMs;
      latestSweepOutcome = completed.outcome;
      const staleReviewerObservation: StaleReviewerSkipObservation | undefined = completed.outcome?.reviewerCodeStale
        ? { codeSha: completed.outcome.reviewerCodeStale.oldSha, originMainSha: completed.outcome.reviewerCodeStale.newSha }
        : undefined;
      const staleReviewerVerdict = trackStaleReviewerSkipRecurrence(staleReviewerObservation, staleReviewerRecurrence);
      staleReviewerRecurrence = staleReviewerVerdict.state;
      staleReviewerAction = staleReviewerVerdict.action;
      if (staleReviewerAction.kind === "held") {
        // (design iii) visible before it is acted on: a repeat below the restart streak still
        // renders, so the operator can read the cause without tailing the ledger.
        log("review.stale_reviewer_held", {
          code_sha: staleReviewerAction.codeSha,
          origin_main_sha: staleReviewerAction.originMainSha,
          streak: staleReviewerAction.streak,
          description: renderHeldReviewQueueBlocker({
            kind: "held_review_queue",
            codeSha: staleReviewerAction.codeSha,
            originMainSha: staleReviewerAction.originMainSha,
            prNumbers: staleReviewerObservation?.prNumbers ?? [],
            streak: staleReviewerAction.streak,
          }),
        });
      } else if (staleReviewerAction.kind === "needs_human" && staleReviewerNeedsHumanSha !== staleReviewerAction.codeSha) {
        staleReviewerNeedsHumanSha = staleReviewerAction.codeSha;
        log("review.stale_reviewer_needs_human", {
          code_sha: staleReviewerAction.codeSha,
          origin_main_sha: staleReviewerAction.originMainSha,
          reason: staleReviewerAction.reason,
        });
        // Same backstop discipline as `onStarvation`'s own catch: a failed notification costs one
        // logged line, never the daemon's liveness.
        try {
          await held("on_stale_reviewer_needs_human", deps.onStaleReviewerNeedsHuman?.({
            codeSha: staleReviewerAction.codeSha,
            originMainSha: staleReviewerAction.originMainSha,
            reason: staleReviewerAction.reason,
          }));
        } catch (e) {
          log("daemon.escalation.failed", { task: "daemon", error: String((e as Error)?.message ?? e) });
        }
      }
    }
    // W1-T9124: a body edited with no push leaves the head-keyed status on a stale verdict; the sweep queues the
    // re-review, and the daemon makes any still-unjudged input visible once per head+digest.
    for (const stale of staleBodyFindingsForTick(latestSweepOutcome?.reviewInputViews, deps.readLedgerLines)) {
      const staleKey = `${stale.prUrl}@${stale.headSha}@${stale.currentDigest}`;
      if (staleBodyReported.has(staleKey)) continue;
      staleBodyReported.add(staleKey);
      log("review.stale_body_pending", {
        pr_number: stale.prNumber, head_sha: stale.headSha, review_input_digest: stale.currentDigest,
        reviewed_input_digest: stale.reviewedDigest, queued: stale.queued,
      });
    }
    const sweepCycleOutcome = latestSweepOutcome;
    const tickStaleReviewerAction = staleReviewerAction;
    // Marks `restartRequested` and ledgers `review.stale_reviewer_restart_requested` — the marker
    // `priorStaleReviewerRecurrenceState` reads back at a future boot — ONLY when a caller below
    // actually reaches this, i.e. only when the restart is genuinely about to be requested. Calling
    // this to merely COMPUTE whether this tick is stale (as opposed to acting on it) would mark a
    // restart that never happened, corrupting the very falsifier design (v) exists to hold.
    const requestStaleReviewerRestart = (): Extract<DaemonFreshness, { stale: true }> | undefined => {
      if (tickStaleReviewerAction.kind !== "restart" || tickStaleReviewerAction.originMainSha === checkoutBlockedTarget) return undefined;
      // The reviewer may have read a different checkout. The code that would be replaced is this daemon's boot code.
      const oldSha = deps.loadedCodeSha ?? tickStaleReviewerAction.codeSha;
      const newSha = tickStaleReviewerAction.originMainSha;
      if (oldSha === newSha) return undefined;
      const candidate = { stale: true as const, oldSha, newSha };
      if (deps.handoff?.headroom && decideFreshness(candidate) !== "restart") return undefined;
      staleReviewerRecurrence = staleReviewerRecurrence
        ? { ...staleReviewerRecurrence, restartRequested: true }
        : staleReviewerRecurrence;
      log("review.stale_reviewer_restart_requested", {
        code_sha: tickStaleReviewerAction.codeSha,
        origin_main_sha: tickStaleReviewerAction.originMainSha,
        streak: tickStaleReviewerAction.streak,
      });
      return candidate;
    };

    // The clock that spans the former gap. It stays live across the reconciliation rungs below and is
    // stopped before a phase ticker or an idle wait takes ownership of the clock (W1-T2852). W1-T4998: a
    // background pass's own ticker already runs the light pass, so the clock starts only when no such
    // runner holds the slot, and the two restricted passes still never overlap.
    const backgroundSweepOwnsTheTicker = (): boolean => inFlightTickerOwner?.phase === "sweep";
    let interphaseReviewClock: InterphaseReviewClock | undefined = backgroundSweepOwnsTheTicker()
      ? undefined
      : startInterphaseReviewClock(deps, pollIntervalMs, log);
    let interphaseEventWakeSeen = false;
    const stopInterphaseReviewClock = async (): Promise<boolean> => {
      const clock = interphaseReviewClock;
      interphaseReviewClock = undefined;
      if (clock) {
        const stoppedClock = await clock.stop();
        interphaseEventWakeSeen ||= stoppedClock.eventWakeSeen;
      }
      return interphaseEventWakeSeen;
    };
    const restartInterphaseReviewClock = (): void => {
      if (!interphaseReviewClock && !backgroundSweepOwnsTheTicker()) {
        interphaseReviewClock = startInterphaseReviewClock(deps, pollIntervalMs, log);
      }
    };

    // W1-T7734 — THE IDLE SLEEP IS NOT BLIND WHILE A POST-REVIEW PR WAITS. The clock above stops before this
    // sleep (it would overlap the passes below), so the sleep itself runs the light pass, at a cadence
    // derived from observed review duration and head churn rather than once per poll interval.
    // The final chunk ends the sleep, because the next tick's full pass is the pass that follows it.
    const sleepIdleWithReviewDemand = async (): Promise<void> => {
      let demand: ReturnType<NonNullable<DaemonDeps["readIdleReviewDemand"]>>;
      try {
        demand = deps.sweepLight ? deps.readIdleReviewDemand?.() : undefined;
      } catch (e) {
        log("daemon.idle_light_pass.demand_unreadable", { error: String((e as Error)?.message ?? e) });
        demand = undefined;
      }
      if (!demand || !(demand.eligible > 0) || demand.cadenceMs === undefined || !(demand.cadenceMs < pollIntervalMs)) {
        await sleepUntilSweepWake(pollIntervalMs);
        return;
      }
      let remainingMs = pollIntervalMs;
      let passes = 0;
      let cadenceMs: number = demand.cadenceMs;
      while (remainingMs > 0) {
        const chunkMs = Math.min(cadenceMs, remainingMs);
        const slept = await sleepUntilSweepWake(chunkMs);
        remainingMs -= chunkMs;
        if (slept === "wake" || remainingMs <= 0) return;
        if (deps.checkStop?.() || deps.checkPause?.()) return;
        passes += 1;
        log("daemon.idle_light_pass", {
          eligible: demand.eligible, cadence_ms: cadenceMs, median_review_ms: demand.medianReviewMs,
          pushes_per_pr_hour: demand.pushesPerPrHour, poll_interval_ms: pollIntervalMs, pass: passes,
        });
        const full = lightPassSlotsFull(deps);
        if (full) {
          log("daemon.sweep_light.held", { phase: "idle", reason: "passes_in_flight", ...heldLightPassFields(full, daemonClock.now()) });
        } else {
          try {
            await pulseStage.during("idle_light_pass", daemonClock.now(), async () => {
              const waits = new LightPassWaits();
              await trackLightPass(deps, "idle", (async () => {
                await withLightPassProgress(waits.report, () => deps.sweepLight!(heapHeldLightPass(deps, log, { reviewOnly: true, scope: "idle" })));
              })(), daemonClock.now(), waits);
            });
          } catch (e) {
            log("daemon.sweep_light.failed", { phase: "idle", error: String((e as Error)?.message ?? e) });
          }
        }
        const next = deps.readIdleReviewDemand?.();
        if (!next || !(next.eligible > 0)) {
          // The demand cleared: nothing waits any more, so the rest of the sleep is the ordinary one.
          await sleepUntilSweepWake(remainingMs);
          return;
        }
        demand = next;
        cadenceMs = next.cadenceMs ?? cadenceMs;
      }
    };

    // W1-T9072: while the gate is closed this tick skips the gated cadences and goes on to dispatch. They run at
    // the first iteration top after it opens, so never beside a lane this tick starts. The deferral rows hold
    // cadences, not lanes, so they leave this tick's idle-slot cause as it was.
    const bootWaitsFor: BootWait[] = [
      ...(bootGateTrigger === undefined ? ["first_full_pass" as const] : []),
      ...(bootReviewInFlight ? ["boot_review_pass" as const] : []),
    ];
    if (bootWaitsFor.length > 0 && !bootCadencesDeferred) {
      bootCadencesDeferred = true;
      const [idleCause, idleHold] = [idleLaneTickCause, idleLaneTickHold];
      for (const cadence of BOOT_GATED_CADENCES) if (deps[cadence]) deferBootCadence(cadence, bootWaitsFor);
      [idleLaneTickCause, idleLaneTickHold] = [idleCause, idleHold];
    }
    startLogRequestsTimer();
    const cadencesThisTick = bootWaitsFor.length === 0;
    if (cadencesThisTick) startDueRungsTimer();
    const cadencesStartedAtMs = daemonClock.now();
    // W1-T9321: the three per-iteration sweeps (orphan, feedback landing, GitHub posture) share one slot,
    // `tickSweeps`; a tick that skips them behind the boot gate owes them to the due timer.
    cycleStage("tick_sweeps");
    if (cadencesThisTick) await held("tick_sweeps_run", tickSweeps.run());
    else if (tickSweepsWired) tickSweeps.owe();
    if (cadencesThisTick) startReviewReasonsMirror();
    cycleStage("read_only_rungs");

    if (cadencesThisTick) {
      const running = readOnlyRungs.joined();
      if (running) await held("running", running);
      else {
        const release = readOnlyRungs.begin();
        let outcome: Awaited<ReturnType<typeof readOnlyRungs.start>> | undefined;
        try {
          const steps = readOnlyRungs.steps();
          let value: unknown;
          let error: unknown;
          let threw = false;
          for (;;) {
            const step = threw ? steps.throw(error) : steps.next(value);
            if (step.done) { outcome = step.value; break; }
            try { value = await held("rung_step", step.value); threw = false; } catch (e) { log("daemon.due_rungs.step_rejected", { error: String((e as Error)?.message ?? e) }); error = e; threw = true; }
          }
        } finally {
          release(outcome);
        }
        outcome;
      }
    }
    const msInCadences = Math.max(0, daemonClock.now() - cadencesStartedAtMs);
    // W1-T4998: one row per tick that reaches the admission decision, so its latency reads off the ledger.
    const logTickPhases = (): void => {
      log("daemon.tick_phases", {
        ms_to_admission: Math.max(0, daemonClock.now() - tickStartedAtMs),
        ms_in_sweep: sweepMsThisTick,
        ms_in_cadences: msInCadences,
        sweep_in_flight: sweepLiveness.inFlight,
      });
    };

    // Headroom: never hammer a nearly-exhausted pool. An at-or-near-limit reading gates new spawns
    // without halting the loop, because a supervisor restart-loops on any exit and exiting here would
    // relaunch into the same reading every poll. So this is an in-process idle state, identical in shape
    // to "nothing runnable" below. The usage read happens fresh every tick, so a real reset is picked up
    // automatically with no wake-at-reset timer. The ceiling itself is time-aware.
    // W1-T13837: with the governor off the reading is telemetry only, so it shares the in-flight sampler's cadence.
    if (deps.readUsage && (headroomEnabled || daemonClock.now() - headroomSampler.lastSampleMs >= HEADROOM_SAMPLE_MAX_AGE_MS)) {
      // The authoritative per-tick read stamps the shared sampler, so an in-flight ticker starting straight
      // after it waits out the full staleness bound instead of re-probing seconds later. Stamped before
      // the guard below because an unreadable read is still an attempt (W1-T2565).
      headroomSampler.lastSampleMs = daemonClock.now();
      cycleStage("read_usage");
      const usageReports: string[] = [];
      const snap = await held("read_usage", deps.readUsage((stage, reason) => { usageReports.push(`${stage}: ${reason}`); }));
      cycleStage("headroom");
      if (snap) {
        headroomSampler.unreadable.readable(daemonClock.now());
        // A GOOD read clears the degraded-mode counter — only CONSECUTIVE
        // misses count toward escalation, not a lifetime total.
        consecutiveUnreadable = 0;
        // …and ends any park episode with it: the governor can see again, so the ceiling has
        // nothing left to bound and a LATER park starts its clock fresh.
        parkedSinceMs = undefined;
        parkCeilingEscalated = false;
        const windows = resolveHeadroomWindows(snap, daemonClock.date(), headroomPolicy, (window, raw) => {
            // Once per window, not per distinct string. The loop polls every 60s, so a per-tick emission would write
            // about 1,440 identical lines a day. Keying on the raw string stopped bounding anything once the upstream
            // emitted microsecond-precision timestamps: measured 1:1 fired-to-distinct on two independent ledgers.
            // The set is seeded from the ledger, so the bound holds across a restart (W1-T482).
            if (reportedUnrecognisedResets.has(window)) return;
            reportedUnrecognisedResets.add(window);
            // Carry the string: the whole value is knowing WHAT could not be parsed. A coarser key must not mean
            // a lost sample, so the one line this window emits still carries a representative raw value.
            log("daemon.usage_reset_unrecognised", {
              window,
              raw: raw.slice(0, UNRECOGNISED_RESET_MAX_LEN),
              truncated: raw.length > UNRECOGNISED_RESET_MAX_LEN,
            });
          });
        const over = windows.find((w) => w.percentUsed >= w.limitPct) ?? null;
        // A breach episode escalates at most once. Cleared here unconditionally, whether or not the governor
        // is enforcing, so a later breach is treated as a fresh episode (P34 (c), W1-T249).
        if (!over) headroomReserveEscalated = false;
        // Enforcement (the W1-T197 curve, unchanged): an at-or-over-limit reading is an in-process idle
        // heartbeat while over, never a stop, and resumes on its own once the window resets. The counter
        // advances before the heartbeat, so the line carries this idle tick's own number.
        const enforcingIdle = headroomEnabled && over !== null;
        if (enforcingIdle) ticks++;
        // One heartbeat per tick, in every enforcement posture. The log used to sit inside the over-ceiling
        // branch when enforcing and inside the else when disabled, with no else on the inner test — so the
        // posture an operator is most likely to be in, governor armed and usage under the ceiling, logged
        // nothing at all. Measured: no headroom line at all after the governor was armed on 2026-07-31.
        // Nothing about enforcement moved, only the under-ceiling silence. Forensics: docs/forensics/daemon.md.
        const reading = over ?? windows[0];
        // W1-T10381: whose usage this row measured, and whether the host login has moved off it.
        let fleetAccount: string | undefined;
        let fleetDivergence: FleetAccountDivergence | undefined;
        if (deps.readFleetAccounts) {
          let pair: FleetAccountPair | undefined;
          try {
            pair = deps.readFleetAccounts();
          } catch (e) {
            log("daemon.fleet_account.unreadable", { error: String((e as Error)?.message ?? e) });
          }
          fleetAccount = redactedAccountLabel(pair?.store);
          fleetDivergence = fleetAccountEpisode.observe(
            pair,
            over ? { window: over.window, percentUsed: over.percentUsed, limitPct: over.limitPct } : null,
            daemonClock.now(),
          );
        }
        if (reading) {
          log("daemon.headroom", {
            ...(enforcingIdle ? { tick: ticks } : {}),
            ...(fleetAccount !== undefined ? { account: fleetAccount } : {}),
            window: reading.window,
            percent_used: reading.percentUsed,
            limit_pct: reading.limitPct,
            resets_at: reading.resetsAtDisplay,
            enforced: headroomEnabled,
            over_ceiling: over !== null,
            poll_interval_ms: pollIntervalMs,
            ...(headroomEnabled
              ? {}
              : { note: "headroom governor disabled (ruling a4153e) — telemetry only, dispatch not gated" }),
          });
        }
        if (fleetDivergence) {
          const row = fleetDivergence;
          log("daemon.fleet_account_diverged", {
            store_account: row.storeAccount,
            host_account: row.hostAccount,
            window: row.window,
            store_percent_used: row.storePercentUsed,
            host_percent_used: row.hostPercentUsed,
            limit_pct: row.limitPct,
            remedy: row.remedy,
          });
          try {
            await held("on_fleet_account_divergence", deps.onFleetAccountDivergence?.(fleetDivergence));
          } catch (e) {
            log("daemon.escalation.failed", { task: "daemon", error: String((e as Error)?.message ?? e) });
          }
        }
        if (enforcingIdle) {
          // Notify once per episode. Dispatch is already paused by this same branch, so the hook is a pure
          // notification. A failure costs one logged line, never the daemon's liveness (P34 (c), W1-T249).
          if (!headroomReserveEscalated) {
            headroomReserveEscalated = true;
            try {
              await held("on_headroom_breach", deps.onHeadroomBreach?.({
                window: over!.window,
                percentUsed: over!.percentUsed,
                limitPct: over!.limitPct,
                resetsAt: over!.resetsAtDisplay,
              }));
            } catch (e) {
              log("daemon.escalation.failed", { error: String((e as Error)?.message ?? e) });
            }
          }
          if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue;
          await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
          continue;
        }
        // GOVERNOR DISABLED (operator ruling fb-1784894405468-a4153e) or simply
        // UNDER the ceiling: no `continue` — dispatch proceeds regardless of burn.
      } else if (headroomEnabled) {
        // Unreadable: cannot-read-the-budget must never render as proceed-as-if-unlimited, the fail-open
        // polarity at the spending layer. This is an explicit, bounded policy rather than an implicit
        // fall-through: recon R-7 measured the read unavailable about 78% of the time, so dispatch is still
        // permitted within the allowance and always logged distinctly. Past the allowance, the daemon idles in
        // process until a read succeeds again. Forensics: docs/forensics/daemon.md.
        consecutiveUnreadable++;
        const parkGate = evaluateHeadroomPark(
          consecutiveUnreadable,
          unreadableDegradedLimit,
          parkedSinceMs,
          daemonClock.now(),
          parkCeilingMs,
        );
        if (parkGate.parked && parkedSinceMs === undefined) parkedSinceMs = daemonClock.now();
        if (parkGate.parked && !parkGate.forced) {
          ticks++;
          log("daemon.headroom.degraded", {
            tick: ticks,
            consecutive_unreadable: consecutiveUnreadable,
            degraded_limit: unreadableDegradedLimit,
            poll_interval_ms: pollIntervalMs,
            parked_ms: parkGate.waitedMs,
            park_ceiling_ms: parkCeilingMs,
            note: "usage unreadable beyond the bounded allowance — idling, not dispatching",
          });
          if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue;
          await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
          continue;
        }
        if (parkGate.forced) {
          // The ceiling fired. Dispatch proceeds with the governor still blind, and the row says so plainly:
          // forcing deliberately accepts the risk the bound exists to prevent rather than pretending the read
          // succeeded. One tick, not a mode — clearing the clock here re-arms the ceiling, so exposure is
          // bounded at one blind dispatch per ceiling.
          log("daemon.headroom.park_ceiling_forced", {
            tick: ticks,
            consecutive_unreadable: consecutiveUnreadable,
            degraded_limit: unreadableDegradedLimit,
            parked_ms: parkGate.waitedMs,
            park_ceiling_ms: parkCeilingMs,
            note:
              "usage unreadable past the park ceiling — dispatching BLIND for one tick and re-arming; " +
              "the spend bound this bypasses is deliberately accepted, not satisfied",
          });
          if (!parkCeilingEscalated) {
            parkCeilingEscalated = true;
            // Same backstop discipline as `onCircuitBreak`/`onHeadroomBreach`: a failed
            // notification costs one logged line, never the daemon's liveness.
            try {
              await held("on_headroom_park_ceiling", deps.onHeadroomParkCeiling?.({
                consecutiveUnreadable,
                parkedMs: parkGate.waitedMs,
                ceilingMs: parkCeilingMs,
              }));
            } catch (e) {
              log("daemon.escalation.failed", { task: "daemon", error: String((e as Error)?.message ?? e) });
            }
          }
          parkedSinceMs = undefined;
        }
        log("daemon.headroom.unavailable", {
          consecutive_unreadable: consecutiveUnreadable,
          degraded_limit: unreadableDegradedLimit,
          note: "usage unreadable — bounded degraded-mode allowance, still dispatching",
        });
      } else {
        // Unreadable while the governor is disabled (ruling a4153e clause 4): never a hold, one row per
        // episode (W1-T13418). Reset the counter so a later enable starts clean.
        consecutiveUnreadable = 0;
        const row = headroomSampler.unreadable.unreadable(daemonClock.now(), usageReports);
        if (row) log("daemon.headroom.unavailable", row);
      }
    }

    // W1-T12057: every tick appends the waits slept on this loop, so the buffer never outlives a tick.
    drainGhPaceLoopWaits(log);
    watchReadBrokerHeartbeat(readBrokerWatch, log);

    // Quota, beside the headroom block above on the same tick; the due timer reads it again while this tick runs on.
    if (deps.readGhQuota) await held("gh_quota", observeGhQuota());

    // The daily cost ceiling and the WIP ceiling: both global gates, not per-task ones, so they are checked
    // directly here, after headroom and before the retro and auto-triage rungs, because each of those also
    // spawns a real run. A deferral is an in-process idle heartbeat (W1-T317, W1-T321). This is the
    // tick-wide gate, not the per-dispatch gate a multi-lane batch needs — see the second consultation
    // immediately before the dispatch below (W1-T342). Forensics: docs/forensics/daemon.md.
    let tickGovernor = checkDispatchGovernors(deps, dailyCostCeilingUsd);
    // W1-T15171: a WIP-only queue hold, with no admitted expedite still in flight, opens this tick to ONE expedited
    // task and nothing else, by drain.ts's own rule. Every other governor still holds it, and so does a pressure hold.
    let tickExpedite: Extract<DispatchGovernorVerdict, { kind: "queue" }> | undefined;
    if (tickGovernor?.kind === "queue" && await held("can_expedite_past_wip", canExpeditePastWip(tickGovernor.result, planForBatch, expediteDeps))) {
      tickExpedite = tickGovernor;
      tickGovernor = checkDispatchGovernors({ ...deps, checkQueueGovernor: () => undefined }, dailyCostCeilingUsd);
    }
    // The reading behind that admission sizes this tick's lanes, so the budget cannot refuse what the
    // governor's adaptive bound just admitted (2026-10-10: admitted at 14, sized to 0 against 10).
    const tickQueueAdmission = deps.readQueueAdmission?.();
    if (tickGovernor) {
      logTickPhases();
      ticks++;
      logDispatchGovernorDefer(tickGovernor, ticks);
      const gate = hostHeadroomGate(tickGovernor, daemonClock.now());
      if (gate) {
        const occupied = new Set(childTaskIds());
        const observation = observeHostHeadroom(gate, occupied.size, async () => {
          const refusals = deps.readTerminalPreDispatchRefusalRevisions?.();
          const headroomCreditProbe = deps.isCreditIndeterminate;
          const options: NextRunnableOpts = {
            targetRepo: deps.targetRepo,
            inputAnswer: deps.taskInputAnswer,
            releasedIds: resolveReleases(deps, releasePlanForBatch).ids,
            isOpenPr: deps.isOpenPr,
            isCreditIndeterminate: headroomCreditProbe,
            isIndeterminate: deps.isIndeterminate,
            isCircuitTripped: deps.isCircuitTripped,
            isTerminalPreDispatchRefusalHeld: task => refusals?.has(task.id) === true &&
              refusals.get(task.id) === preDispatchContractRevision(task),
            excludeIds: new Set([...occupied, ...parkedBlockers.keys(), ...pendingMergedCredit,
              ...invalidatedAdmissionsThisRun, ...illformedAdmissionBlocksThisRun.keys()]),
          };
          const waiting = headroomWaiting(planForBatch, isMerged, options);
          if (waiting === 0 || !deps.readPushedRunBranches) return waiting;
          const branches = runBranchStateFrom(await deps.readPushedRunBranches(), undefined, resumableHandoffs);
          return headroomWaiting(planForBatch, isMerged, { ...options, ...runBranchDispatchOpts(branches, [], () => {}) });
        });
        if (observation) await held("host_headroom_observation", observation);
      }
      if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue;
    }

    // W1-T15171: an expedite tick passed the WIP hold for one build only; every rung that spends stays held by it.
    spendGatesOpen = tickExpedite === undefined;
    const spendThisTick = cadencesThisTick && tickExpedite === undefined;
    // The no-start detector counts ordinary candidates, which cannot run past this WIP hold.
    if (noStart !== undefined && spendThisTick) {
      noStart.tick = { started: false, inFlight: children.size, admission: tickQueueAdmission, plan: planForBatch, isMerged };
    }
    cycleStage("intake");
    let intakeHeld = false;
    if (spendThisTick) {
      const running = intakeRungs.joined();
      if (running) intakeHeld = await held("running", running);
      else {
        const release = intakeRungs.begin();
        let outcome: Awaited<ReturnType<typeof intakeRungs.start>> | undefined;
        try {
          const steps = intakeRungs.steps();
          let value: unknown;
          let error: unknown;
          let threw = false;
          for (;;) {
            const step = threw ? steps.throw(error) : steps.next(value);
            if (step.done) { outcome = step.value; break; }
            try { value = await held("rung_step", step.value); threw = false; } catch (e) { log("daemon.due_rungs.step_rejected", { error: String((e as Error)?.message ?? e) }); error = e; threw = true; }
          }
        } finally {
          release(outcome);
        }
        intakeHeld = outcome;
      }
    }
    if (intakeHeld) continue;

    // Retro cadence trigger, evaluated once per tick after headroom — an automated retro spawns a real run,
    // the same class of spend headroom exists to gate — and before the dispatch pick. There is deliberately
    // no wait-and-continue: the gates above exist to REFUSE a dispatch, but the retro gates nothing and
    // only delayed reaching dispatch by a full poll interval (W1-T2265). Forensics: docs/forensics/daemon.md.
    // W1-T9321: one slot, `retroCadence`, so the due timer can pay a gated tick's owed run; a hold still ends the tick.
    cycleStage("retro");
    if (spendThisTick && deps.checkRetroTrigger) {
      if (await held("retro_cadence_run", retroCadence.run())) continue;
    } else if (deps.checkRetroTrigger && tickExpedite === undefined) retroCadence.owe();

    cycleStage("wipe_test");
    let wipeTestHeld = false;
    if (spendThisTick) {
      const running = wipeTestRung.joined();
      if (running) wipeTestHeld = await held("running", running);
      else {
        const release = wipeTestRung.begin();
        let outcome: Awaited<ReturnType<typeof wipeTestRung.start>> | undefined;
        try {
          const steps = wipeTestRung.steps();
          let value: unknown;
          let error: unknown;
          let threw = false;
          for (;;) {
            const step = threw ? steps.throw(error) : steps.next(value);
            if (step.done) { outcome = step.value; break; }
            try { value = await held("rung_step", step.value); threw = false; } catch (e) { log("daemon.due_rungs.step_rejected", { error: String((e as Error)?.message ?? e) }); error = e; threw = true; }
          }
        } finally {
          release(outcome);
        }
        wipeTestHeld = outcome;
      }
    }
    if (wipeTestHeld) continue;

    cycleStage("claim_sweep");
    if (deps.claimSweepSettled) await held("claim_sweep_settled", deps.claimSweepSettled);
    cycleStage("selection");
    // Console "run" kick: a queued-row Run dispatches that task by id this cycle, ahead of the ordinary
    // ordering but still through the normal gate. A kicked id that is unknown, already merged, or refused
    // by {@link assertRunnable} is cleared and its named reason ledgered, never silently dropped. The
    // first runnable kick becomes this cycle's task; others wait (fb-1784988460437-9daa9b).
    const mergedTask: MergedResolver = (t) => isMerged(t.id);
    const tickTiming = dispatchSelectionTiming("tick", selectionTimingClock, timingSink);
    tickTiming.noteProbeMs("refreshMerged", tickRefreshMs);
    tickTiming.noteRefreshMergedPhases(tickRefreshPhases);
    // W1-T10348: the released set, resolved ONCE per tick by the resolver every admission site shares
    // (ledger rows plus operator-releases.json), and handed to the kick, the tick selection and the refill.
    // W1-T18813: a tick waits for its whole idle sleep or build, so it keeps the few rows it still needs, never the text.
    // The text stays inside this function: a local of the tick would live until the tick ends.
    let tickLiveShareRows: readonly Record<string, unknown>[] | undefined;
    const takeTickLedger = (lines: readonly string[]): readonly string[] => {
      tickLiveShareRows = restartCycleLedgerRows(lines.filter((line) => line.includes("run.start") || line.includes("queue_judge."))).rows;
      indexStarvationLedger(lines, starvationLedger);
      for (const [taskId, deferral] of claimHeldDeferrals) {
        if (claimDroppedSince(lines, deferral.ref, deferral.sinceMs)) claimHeldDeferrals.delete(taskId);
      }
      return lines;
    };
    const readTickLedger = deps.readLedgerLines;
    const tickReleases = tickTiming.probe("resolveReleases", () => resolveReleases({
      readDurableReleases: deps.readDurableReleases, readLedgerLines: readTickLedger && (() => takeTickLedger(readTickLedger())),
    }, releasePlanForBatch));
    if (tickClaimEvidence?.deferrals.size) {
      const { listing, deferrals } = tickClaimEvidence;
      const result = await held("listing", listing);
      if (result?.ok) {
        const heldRefs = new Set(result.claims.map(({ taskId }) => dispatchClaimRef(taskId)));
        for (const [taskId, deferral] of deferrals) {
          if (claimHeldDeferrals.get(taskId) !== deferral || heldRefs.has(deferral.ref)) continue;
          claimHeldDeferrals.delete(taskId);
          log("daemon.block.rearmed", { task: taskId, ref: deferral.ref, reason: "absent from origin's held-claims listing" });
        }
      }
    }
    if (tickReleases.durableUnreadable !== undefined || tickReleases.ledgerUnreadable !== undefined) {
      log("dispatch.releases_unreadable", {
        ...(tickReleases.ledgerUnreadable !== undefined ? { ledger_error: tickReleases.ledgerUnreadable } : {}),
        ...(tickReleases.durableUnreadable !== undefined ? { durable_error: tickReleases.durableUnreadable } : {}),
      });
    }
    if (noStart?.tick) noStart.tick.released = tickReleases.ids;
    let forcedNext: Task | undefined;
    let forcedKick: DaemonKick | undefined;
    if (deps.pendingKicks) {
      for (const kick of deps.pendingKicks()) {
        const task = planForBatch.byId.get(kick.taskId);
        // An expedite-only tick leaves all other kicks pending, even if their eligibility has changed.
        if (tickExpedite && (!task || declaredExpediteReason(task) === "")) continue;
        const refuse = (reason: string) => {
          deps.clearKick?.(kick.taskId, kick.repo);
          log("console.kick_refused", { task: kick.taskId, origin: kick.origin, reason, ...kickRepoField(kick) });
        };
        if (!task) { refuse("unknown task id"); continue; }
        if (isMerged(kick.taskId) || pendingMergedCredit.has(kick.taskId)) { refuse("already merged — stale kick"); continue; }
        if (deps.isCreditIndeterminate?.(kick.taskId)) {
          log("console.kick_held", { task: kick.taskId, origin: kick.origin, reason: "open PR ownership unreadable", ...kickRepoField(kick) });
          continue;
        }
        const openPr = deps.isOpenPr?.(kick.taskId);
        if (openPr !== undefined) { refuse(`already has open PR #${openPr} — existing repair owner retains the task`); continue; }
        try {
          // W1-T3216: a console kick for an operator-RELEASED verify:human task must be admitted
          // here too, or the release works from the drain and is refused from the console.
          assertRunnable(planForBatch, task, mergedTask, tickReleases.ids, deps.taskInputAnswer);
        } catch (e) {
          refuse(e instanceof PlanError ? e.message : String((e as Error)?.message ?? e));
          continue;
        }
        // A reservation/governor deferral is not a serviced kick. Clear only at accepted start.
        forcedKick = kick;
        forcedNext = task;
        break;
      }
    }
    // W1-T10799: a managed target with no daemon of its own runs ONE bounded job here, in a lane of this daemon's shared
    // lane and WIP accounting. Core's own kick has priority, and a second request in the same tick defers behind the first:
    // this adds no capacity. W1-T14600: the job is admitted when a lane is free under min(lane target, WIP budget), the
    // expression core budgets itself by; only a job that dispatched ends the tick, so a deferred, held or resumed job lets
    // core selection run. A job waiting only for a free lane has one reserved for it this tick, and one deferred past the
    // stall bound pages the operator once.
    if (!forcedNext && !tickExpedite && deps.pendingTargetJobs && deps.runTargetJob) {
      let pending: Array<DaemonKick & { repo: string; requestedAt?: string }> = [];
      let pendingRead = true;
      try { pending = deps.pendingTargetJobs(); }
      catch (error) {
        pendingRead = false;
        log("target_job.unknown", { reason: `durable jobs unreadable: ${String(error)}` });
      }
      if (pendingRead) {
        const isPending = (origin: string): boolean => pending.some((job) => job.origin === origin);
        for (const origin of targetJobDeferrals.keys()) if (!isPending(origin)) targetJobDeferrals.delete(origin);
        for (const origin of targetJobStallPaged) if (!isPending(origin)) targetJobStallPaged.delete(origin);
      }
      const [job, ...waiting] = pending;
      if (job) {
        // W1-T14576: the job takes a FREE lane under the same limit core's own dispatch uses, never only an empty daemon.
        const inFlight = unsettledChildCount();
        const laneTarget = enforcedLaneTarget(inFlight, tickQueueAdmission?.wipLimit);
        const wipBudget = laneDispatchBudget({ laneCount, wipLimit: opts.wipLimit, openPrCount: deps.openPrCount?.(), queueAdmission: tickQueueAdmission,
          openPrBackoff: openPrBackoff() });
        const sharedLanes = Math.min(laneCount, wipBudget, laneTarget);
        const lanePayload = { lane_target: Number.isFinite(laneTarget) ? laneTarget : null, wip_budget: wipBudget };
        // W1-T14600: every deferral counts toward the stall bound from the job's first deferral in this process, whether
        // or not its (throttled) row is written; past the bound the operator is paged once for the episode.
        const deferJob = async (kick: DaemonKick & { repo: string; requestedAt?: string }, reason: TargetJobStallInfo["reason"]): Promise<void> => {
          const nowMs = daemonClock.now();
          const deferredForMs = nowMs - (targetJobDeferrals.get(kick.origin)?.firstMs ?? nowMs);
          logTargetJobDeferral(kick, { in_flight: inFlight, reason, deferred_for_ms: deferredForMs, ...lanePayload });
          if (deferredForMs < TARGET_JOB_STALL_BOUND_MS || targetJobStallPaged.has(kick.origin)) return;
          targetJobStallPaged.add(kick.origin);
          const info: TargetJobStallInfo = { taskId: kick.taskId, origin: kick.origin, repo: kick.repo, deferredForMs, reason,
            inFlight, laneTarget: lanePayload.lane_target, wipBudget };
          log("target_job.stalled", { task: info.taskId, origin: info.origin, repo: info.repo, deferred_for_ms: deferredForMs, reason,
            in_flight: inFlight, ...lanePayload });
          // The same backstop discipline as onClaimStall: a failed notification costs one row, never the loop.
          try { await deps.onTargetJobStalled?.(info); }
          catch (error) { log("daemon.escalation.failed", { task: "daemon", error: String((error as Error)?.message ?? error) }); }
        };
        if (sharedLanes - inFlight < 1) {
          const reason = sharedLanes >= 1 ? "no free lane" : laneTarget < 1 ? "lane target" : "wip budget";
          // A lane core may use is never held for a job the lane target or the WIP budget defers.
          if (reason === "no free lane") reservedForTargetJob = { origin: job.origin };
          await held("defer_job", deferJob(job, reason));
        } else if (enforceBuildShare(1, inFlight).flowHold) {
          await held("defer_job", deferJob(job, "flow allocation"));
        } else {
          for (const other of waiting) await held("defer_job", deferJob(other, "lane reserved by another job"));
          const flow = claimBuildFlow(inFlight);
          const hold = flow.reason ?? (flow.slot === undefined ? undefined : await held("slot_run", flow.slot.run(() => flowWorkerLaunchHold("implement"))));
          if (hold !== undefined) {
            flow.slot?.release();
            await held("defer_job", deferJob(job, "flow allocation"));
          } else {
            targetJobDeferrals.delete(job.origin);
            targetJobStallPaged.delete(job.origin);
            let closed = false;
            let charged = false;
            const runJob = () => deps.runTargetJob!(job, deps, () => {
              if (charged) throw new Error("target job already charged");
              charged = true;
              attempted.push(job.taskId);
              noteTaskStart(job.taskId);
            });
            try { closed = ["ended", "refused"].includes((await held("run_job", flow.slot ? flow.slot.run(runJob) : runJob())).state); }
            catch (e) { log("target_job.error", { task: job.taskId, origin: job.origin, repo: job.repo, error: String((e as Error)?.message ?? e) }); }
            finally { flow.slot?.release(); }
            if (closed) continue;
            // Dispatched and still open: the job spent this tick's lane, and the loop paces itself rather than re-reading
            // the marker at once. Held or resumed without a dispatch, it spent nothing, and core selection runs below.
            if (charged) {
              ticks++;
              await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
              continue;
            }
          }
        }
      }
    }

    // W1-T4077: console PR actions are no longer read here — `startPrActionPump` runs them on their own timer,
    // detached, so a long iteration can neither delay a nudge nor be held by one.

    // W1-T8676: every release the latch projects leaves its row, once per blocking run.
    const independentBlockReleasesThisPass = tickTiming.probe("independentBlockReleases", () => deps.independentBlockReleases?.()) ?? new Map<string, IndependentBlockRelease>();
    for (const [taskId, release] of independentBlockReleasesThisPass) {
      if (release.receiptRecorded || ledgeredIndependentBlockReleases.has(release.blockingRunId)) continue;
      ledgeredIndependentBlockReleases.add(release.blockingRunId);
      log(INDEPENDENT_BLOCK_RELEASED_STEP, {
        task_id: taskId, blocking_run_id: release.blockingRunId, blocked_at: release.blockedAt, evidence: release.evidence,
        evidence_at: release.recoveredAt ?? release.mergedAt ?? null, latch_count: release.latchCount, backoff_ms: release.backoffMs,
        ...(release.mergedTaskId ? { merged_task_id: release.mergedTaskId } : {}),
        ...(release.provider ? { provider: release.provider, recovered_task_id: release.recoveredTaskId, recovered_step: release.recoveredStep } : {}),
      });
    }
    let terminalPreDispatchRefusalRevisions: ReadonlyMap<string, string> = new Map();
    try {
      terminalPreDispatchRefusalRevisions = tickTiming.probe("readTerminalPreDispatchRefusalRevisions", () =>
        deps.readTerminalPreDispatchRefusalRevisions?.()) ?? terminalPreDispatchRefusalRevisions;
    } catch (e) {
      log("dispatch.held_pre_dispatch_refusal_unreadable", { error: String((e as Error)?.message ?? e) });
    }
    // One branch sweep per tick, resolved before the options object so the closure below is a
    // set-membership test rather than a round trip per candidate (W1-T916). A failed read refuses
    // nothing, the direction a guard on whether work starts at all must fail.
      const readRunBranchesFor = (timing: typeof tickTiming, site: "tick" | "lane-refill", fallback: string | undefined) =>
        readRunBranchListing(timing.wrap("readPushedRunBranches", deps.readPushedRunBranches), (error) => {
          log("dispatch.run_branch_read_failed", { site, error: String((error as Error)?.message ?? error) });
          return fallback;
        });
      const tickRunBranchRead = readRunBranchesFor(tickTiming, "tick", undefined);
      const tickRunBranchListing = tickRunBranchRead instanceof Promise ? await held("tick_run_branch_read", tickRunBranchRead) : tickRunBranchRead;
      // W1-T4002 — the most recent completed full sweep already proved these (W1-T4998); see
      // `SweepCycleOutcome.planOnlyRunBranchReceipts`'s doc for why no second GitHub read happens.
      const planOnlyReceiptsThisTick: readonly PlanOnlyRunBranchReceipt[] = sweepCycleOutcome?.planOnlyRunBranchReceipts ?? [];
      // W1-T14233: the closed-PR read is resolved here, once per selection pass, because the predicate is synchronous.
      // A failed read yields no rows, so every ref keeps blocking.
      const readClosedRowsFor = (timing: typeof tickTiming, site: "tick" | "lane-refill", listing: string | undefined, passPlan: Plan, passMerged: MergedSet) =>
        timing.probe("aCandidateHoldsARunBranch", () => aCandidateHoldsARunBranch(listing, passPlan, passMerged, deps.isOpenPr))
          ? readRunBranchListing(timing.wrap("readClosedRunBranchPrs", deps.readClosedRunBranchPrs), (error) => {
            log("dispatch.run_branch_read_failed", { site: `${site}:closed-prs`, error: String((error as Error)?.message ?? error) });
            return undefined;
          })
          : undefined;
      const prefetchLive = (timing: typeof tickTiming, passPlan: Plan, passMerged: MergedSet) => {
        const read = timing.wrap("readLiveState", deps.readLiveState);
        // The batch is wall time. Individual PR reads can overlap, so their summed time may exceed it.
        return read ? timing.probe("prefetchLiveStates", () => prefetchLiveStates(passPlan, passMerged, deps.isOpenPr, read))
          : Promise.resolve(undefined);
      };
      const liveStateLogged = (live: Awaited<ReturnType<typeof prefetchLive>>): NextRunnableOpts["readLiveState"] => live
        ? (taskId, prNumber) => {
            const state = live.read(taskId, prNumber);
            if (state === undefined) log("dispatch.live_state_indeterminate", { task: taskId, pr_number: prNumber });
            return state;
          }
        : undefined;
    let tickMachineShareRows: Awaited<ReturnType<typeof machineShareRowsFor>>;
    let refillDispatchOpts: NextRunnableOpts;
    const occupiedChildren = new Map<Task, RunChildHandle>();
    let occupiedTasks: Task[];
    let dispatchSet: Task[];
    let tickEligible: Task[];
    let tickFiltered: Readonly<Record<string, readonly string[]>> = {};
    /** Set only when the selector walked the whole plan: with no free lane it walks nothing, and an expedite tick walks a part. */
    let wholePassDeclined: Record<DispatchFilterReason, string[]> | undefined;
    let tickContext: DispatchValueContext | undefined;
    let freshnessReadsAsync: boolean;
    let selfFreshness: DaemonFreshness | undefined;
    let admitted: Task[];
    let expeditePastWip: { task: Task; governor: QueueGovernorResult } | undefined;
    let expediteLaunchCount = 0;
    let publicMergedBeforeRefresh: MergedSet | undefined;
    let autoTriageConsidered = false;
    const selectTickCatalog = (catalogPlan: Plan, mergedForCatalog: MergedSet, observation: OpsTaskDispatchRead): void => {
      planForBatch = catalogPlan;
      isMerged = mergedForCatalog;
      opsDispatchObservation = observation;
      if (noStart?.tick) {
        noStart.tick.plan = planForBatch;
        noStart.tick.isMerged = isMerged;
      }
    };
    const refreshTickOpsCatalog = (): Promise<void> | undefined => {
      if (publicMergedBeforeRefresh || !shouldRefreshOpsPendingWait(opsPendingHold)) return;
      const latest = captureOpsDispatchPlan(publicPlanForBatch);
      if (latest.plan === planForBatch) return;
      // The current cycle still owns its review clock while the catalog projection settles.
      return (async () => {
        publicMergedBeforeRefresh = isMerged;
        const mergedForCatalog = await tickTiming.probe("refreshMerged", () =>
          deps.refreshMergedAsync ? deps.refreshMergedAsync(latest.plan, "catalog-reselection") : deps.refreshMerged(latest.plan));
        selectTickCatalog(latest.plan, mergedForCatalog, latest.observation);
        tickTiming.noteRefreshMergedPhases(deps.takeRefreshMergedPhases?.());
        tickTiming.noteTickReadStages(deps.takeTickReadStages?.());
      })();
    };
    const restorePublicTickCatalog = (): boolean => {
      if (!publicMergedBeforeRefresh) return false;
      const latest = readRevokedOpsCatalog(planForBatch);
      if (!latest) return false;
      deps.restorePublicDispatchProjection?.();
      selectTickCatalog(publicPlanForBatch, publicMergedBeforeRefresh, latest);
      return true;
    };

    // Reselect from a newly composed catalog without rerunning reconciliation or starting a second cycle.
    for (;;) {
      // Why the daemon is idle. The four eligibility conditions used to decline silently, so a ten-hour
      // idle emitted about 390 bare idle lines and zero dispatch rows: the record could not distinguish
      // "starved of work" from "everything filtered". Nothing about what is eligible changes.
      const idleReasons = tallyDispatchFilters();
      const tickPassedOver = new Set<string>();
      const tickDeferredForPriority = new Set<string>();
      const tickOpenPr = new Set<string>();
      // Eligibility ledgers a circuit-broken decline through its own callback, never the filter tally, so
      // it is collected here per tick and the census below can name it alongside the other buckets.
      const circuitBrokenThisTick: string[] = [];
      const tickClosedRead = readClosedRowsFor(tickTiming, "tick", tickRunBranchListing, planForBatch, isMerged);
      const tickClosedRows = tickClosedRead instanceof Promise ? await held("tick_closed_read", tickClosedRead) : tickClosedRead;
      const runBranchStateThisTick = runBranchStateFrom(
        tickRunBranchListing, tickTiming.probe("readRunBranchEvidence", readRunBranchEvidence), resumableHandoffs,
        lazyClosedUnmerged(tickClosedRows === undefined ? undefined : () => tickClosedRows),
      );
      tickMachineShareRows = await held("machine_share_rows_for", tickTiming.probe("machineShareRowsFor", () => machineShareRowsFor(tickLiveShareRows)));
      const tickLive = deps.readLiveState ? await held("prefetch_live", prefetchLive(tickTiming, planForBatch, isMerged)) : undefined;
      if (restorePublicTickCatalog()) continue;
      const dispatchOpts: NextRunnableOpts = {
      onPassedOver: (task, detail) => { tickPassedOver.add(task.id); observePassedOver("tick")(task, detail); },
      priorityBackfill,
      onDeferredForPriority: (d) => { tickDeferredForPriority.add(d.task.id); logPriorityDeferral(d); },
      onPriorityReservationReleased: logPriorityRelease,
      dispatchValueContext: tickTiming.probe("buildDispatchValueContext", () => deps.buildDispatchValueContext?.(planForBatch, isMerged)),
      machineShare: machineShareFor(planForBatch, tickMachineShareRows),
      onExpedited: (task, start) => { expeditedPicks.set(task.id, start); },
      beginSelectionPass: deps.beginSelectionPass,
      inputAnswer: deps.taskInputAnswer,
      isOpenPr: deps.isOpenPr,
      // A run the harness yielded before its PR is walked ahead of fresh starts, so a yield never costs its queue place.
      resumableTaskIds: new Set(resumableHandoffs.keys()),
      // A parked blocker is excluded before the open-PR check, so the existing idle census names it
      // as `continued-this-pass`. Its descendants remain excluded independently by `unmet-deps`.
      excludeIds: new Set([
        ...parkedBlockers.keys(),
        ...pendingMergedCredit,
        ...invalidatedAdmissionsThisRun,
        ...[...illformedAdmissionBlocksThisRun].flatMap(([taskId, fingerprint]) => {
          const currentTask = planForBatch.byId.get(taskId);
          if (currentTask && JSON.stringify(currentTask) === fingerprint) return [taskId];
          // A reload with a changed contract is precisely the signal that turns an immutable-plan
          // refusal into a fresh admission attempt. Dropping an absent task keeps this process-local
          // map bounded when a plan removes work.
          illformedAdmissionBlocksThisRun.delete(taskId);
          return [];
        }),
      ]),
      // The daemon's own target, threaded to the gate. The refusal it enables is counted by the row that
      // already carries every other decline — no new step and no new signal (W1-T988).
      targetRepo: deps.targetRepo,
      isCreditIndeterminate: deps.isCreditIndeterminate,
      // Forwarded into the tick's own opts, exactly as drain.ts forwards them. They are consulted after
      // eligibility and before returning, so this cannot change what this tick dispatches (W1-T2397).
      openSiblingBuildFor: deps.openSiblingBuildFor,
      onOpenSiblingBuild: deps.onOpenSiblingBuild,
      // The same map handed to the partition call below, so the pack step and the real partition can never
      // disagree about a candidate's effective scope (W1-T2286).
      observedByTask: deps.observedByTask,
      // The argument W1-T534 declared and nothing supplied — see `DrainDeps` for why the reader is
      // injected and the parse hoisted (W1-T916).
      ...runBranchDispatchOpts(runBranchStateThisTick, planOnlyReceiptsThisTick, log, reportedRunBranchReleases),
      onFiltered: releasedFilteredLogger(tickReleases, releasedFilteredNamed, idleReasons.onFiltered, log),
      // A closed record meets the same filter first, but it waits for no build. The lane refill inherits this too.
      onOperatorBuildRouted: (t) => { if (t.status === "queued") operatorBuildRouted(t); },
      // W1-T10348: the daemon's selector never had a released set, so every released verify:human task
      // was filed under verify-not-auto. The lane refill inherits it through its spread of this literal.
      releasedIds: tickReleases.ids,
      // In-flight: a legible skip on console and ledger; the daemon keeps polling rather than treating an
      // open PR as a block (W1-T80).
      onSkip: (t, prNumber) => { tickOpenPr.add(t.id); log("dispatch.skipped", { task: t.id, reason: "open-pr", pr_number: prNumber }); },
      // Wrap the injected reader so a failed or indeterminate live read is ledgered here, distinct from an
      // un-wired site that never calls it. It still resolves the same either way, so the fail-open contract
      // is unchanged (W1-T177).
      readLiveState: liveStateLogged(tickLive),
      // The cached in-flight snapshot was stale, so this task is not actually blocked. Ledgered distinctly,
      // naming the freshly observed terminal state (W1-T177).
      onStoodDown: (t, prNumber, state) =>
        log("dispatch.stood_down", { task: t.id, pr_number: prNumber, state, reason: "cached in-flight read was stale" }),
      isLiveMergeCredited: deps.isLiveMergeCredited,
      onStaleCreditExcluded: (t, prNumber, state) =>
        log("dispatch.stale_credit_excluded", { task: t.id, pr_number: prNumber, state, reason: "the merged list in use was read before this merge was seen" }),
      isIndeterminate: deps.isIndeterminate,
      // Indeterminate: a legible ledger line every tick it is consulted. The daemon keeps polling
      // everything else rather than halting (W1-T119).
      onIndeterminate: (t) => {
        log("dispatch.indeterminate", { task: t.id, ...deps.breakerDetail?.(t.id) });
        deps.onIndeterminate?.(t);
      },
      isCircuitTripped: deps.isCircuitTripped,
      // Circuit breaker: a legible ledger line every tick it is consulted, but the escalation hook fires at most once
      // per task id for this run. The daemon keeps polling everything else rather than halting the loop (P29(ii)).
      onCircuitBreak: (t) => {
        log("dispatch.circuit_broken", { task: t.id, ...deps.breakerDetail?.(t.id) });
        circuitBrokenThisTick.push(t.id);
        if (!circuitEscalated.has(t.id)) {
          circuitEscalated.add(t.id);
          // The injected hook opens a GitHub issue. It fires during task SELECTION, outside the dispatch
          // try/catch below, so an unreachable GitHub used to kill the daemon here. The notification is a
          // backstop; failing to send it must never outrank staying alive to do the work.
          try {
            deps.onCircuitBreak?.(t);
          } catch (e) {
            log("daemon.escalation.failed", { task: t.id, error: String((e as Error)?.message ?? e) });
          }
        }
      },
      isLifetimeCapExceeded: deps.isLifetimeCapExceeded,
      // W1-T4025: the legacy callback remains telemetry-compatible, while the adaptive route is
      // collected separately and flushed only after this tick's selection/dispatch settles.
      onLifetimeCapExceeded: (t) => {
        log("dispatch.lifetime_pressure", { task: t.id });
        if (!lifetimePressureObserved.has(t.id)) {
          lifetimePressureObserved.add(t.id);
          try {
            deps.onLifetimeCapExceeded?.(t);
          } catch (e) {
            log("daemon.escalation.failed", { task: t.id, error: String((e as Error)?.message ?? e) });
          }
        }
      },
      onLifetimePressure: (t) => lifetimePressureTasks.set(t.id, t),
      isIndependentFailureBlocked: (taskId) => {
        if (deps.categorizedRefusalRejoinFor?.(taskId)) independentFailureBlocksThisRun.delete(taskId);
        // W1-T8676: a worker-error hold defers to the ledger's provider release, so this process cannot outlast it.
        const release = independentBlockReleasesThisPass.get(taskId);
        if (release?.evidence === "provider_recovered") independentFailureBlocksThisRun.delete(taskId);
        // W1-T18393: so does a stop for missing data, once the ledger has released that very run. A daemon that stays up for days
        // would otherwise hold the task until its next restart.
        // W1-T18537: and so does a stop for more files, once the record declares them.
        // W1-T18774: and so does a finished build that could not open, once the record replaced the proof that stopped it.
        // W1-T18880: and so does a failed build that waited its quiet time with nothing else changed.
        const hold = independentFailureBlocksThisRun.get(taskId);
        if ((hold?.verdict === EXTERNAL_DATA_VERDICT || release?.evidence === "scope_granted" || release?.evidence === "proof_corrected" ||
            release?.evidence === "waited_alone") &&
          hold?.runId !== undefined && release?.blockingRunId === hold.runId) {
          independentFailureBlocksThisRun.delete(taskId);
        }
        const environmentalAt = environmentalBlocksThisRun.get(taskId);
        const claimHeld = claimHeldDeferrals.get(taskId);
        if (claimHeld !== undefined && daemonClock.now() >= claimHeld.untilMs) claimHeldDeferrals.delete(taskId);
        const heldInProcess =
          claimHeldDeferrals.has(taskId) ||
          independentFailureBlocksThisRun.has(taskId) ||
          (environmentalAt !== undefined && daemonClock.now() - environmentalAt < ENVIRONMENTAL_BLOCK_COOLDOWN_MS);
        return heldInProcess || laneDeliveryParked(taskId) || deps.isIndependentFailureBlocked?.(taskId) === true;
      },
      isTerminalPreDispatchRefusalHeld: (task) =>
        terminalPreDispatchRefusalRevisions.get(task.id) === preDispatchContractRevision(task),
    };

    // The dispatch set, adopting drain.ts's lane machinery rather than a second implementation. A console
    // kick always dispatches alone, bypassing candidate selection: it already ran the gauntlet eligibility
    // exists to apply. Otherwise the candidate walk applies the exact same eligibility chain the
    // single-task selector does, and at one lane the same single task is returned via the same walk, firing
    // the same callbacks in the same order (W1-T343). Forensics: docs/forensics/daemon.md.
    occupiedChildren.clear();
    occupiedTasks = [...children.values()].map((child) => {
      const task: Task = { ...(planForBatch.tasks.find((task) => task.id === child.taskId) ?? {
        id: child.taskId, title: child.taskId, repo: deps.targetRepo ?? "remudero", type: "implement", verify: "auto",
        risk: "low", attempts: 0, depends_on: [], status: "queued",
      }) };
      occupiedChildren.set(task, child);
      return task;
    });
    tickContext = dispatchOpts.dispatchValueContext;
    // Hoisted here because the partition is scoped to the else branch below while the rung now runs
    // outside the idle branch. Zero means nothing was deferred this tick; the forced path leaves it zero,
    // which is correct — an operator-forced dispatch is not evidence of a collision.
    let deferredPairings = 0;
    // Hoisted for the same reason. Left at 0 on the forced path: an operator-forced dispatch is not
    // evidence of spare capacity.
    let laneBudget = 0;
    bootFirstSelectionAtMs ??= daemonClock.now();
    expeditedPicks.clear();
    const tickMerged = isMerged;
    if (forcedNext) {
      const { flowHold } = enforceBuildShare(1, occupiedTasks.length);
      if (flowHold && forcedKick) {
        log("console.kick_held", { task: forcedNext.id, origin: forcedKick.origin, ...flowHold, ...kickRepoField(forcedKick) });
        idleLaneTickHold = { reason: flowHold.reason };
      }
      const forcedTarget = laneGovernorMode === "enforce"
        ? enforcedLaneTarget(occupiedTasks.length, tickQueueAdmission?.wipLimit)
        : Infinity;
      dispatchSet = flowHold || hasChildTask(forcedNext.id) || occupiedTasks.length >= laneCount || forcedTarget <= occupiedTasks.length
        ? [] : [forcedNext];
      tickEligible = [...dispatchSet];
      const gate = laneTargetHeadroom(forcedTarget, occupiedTasks.length);
      const observation = gate && !flowHold && !hasChildTask(forcedNext.id)
        ? observeHostHeadroom(gate, occupiedTasks.length, () => 1) : undefined;
      if (observation) await held("host_headroom_observation", observation);
    } else {
      const tickBackoff = tickTiming.probe("boardOpenPrCount", openPrBackoff);
      logOpenPrBackoff(laneBudgetBackoff({ laneCount, openPrBackoff: tickBackoff }), opts.buildBackoff);
      const tickLaneTarget = enforcedLaneTarget(occupiedTasks.length, tickQueueAdmission?.wipLimit);
      const wipBudget = laneCount <= 1
        ? Math.min(laneCount, laneBudgetBackoff({ laneCount, openPrBackoff: tickBackoff })?.laneCeiling ?? laneCount)
        : laneDispatchBudget({ laneCount, wipLimit: opts.wipLimit,
          openPrCount: tickTiming.probe("openPrCount", () => deps.openPrCount?.()), queueAdmission: tickQueueAdmission,
          openPrBackoff: tickBackoff });
      // W1-T14600: a lane held for a capacity-deferred target job is one core does not fill this tick.
      // W1-T15171: an expedite tick passed the WIP hold for one free lane, whatever the WIP budget reads.
      const room = tickExpedite
        ? Math.min(1, Math.max(0, Math.min(laneCount, tickLaneTarget) - occupiedTasks.length - targetJobReserve()))
        : Math.max(0, Math.min(wipBudget, tickLaneTarget) - occupiedTasks.length - targetJobReserve());
      const { budget, flowHold } = enforceBuildShare(room, occupiedTasks.length, useSharedFlowPlan ? undefined : tickFlow);
      if (flowHold) {
        log("daemon.admission_held", { surface: "dispatch", ...flowHold });
        idleLaneTickHold = { reason: flowHold.reason };
      }
      if (laneCount >= 2 && room <= 0) {
        // Mirrors `runDrainLanes`' own WIP-deferred row: runnable work may exist, held back by the governor
        // rather than absent, which is distinct from an ordinary idle tick. Never reached at one lane.
        // W1-T9097: a zero the enforced lane target produced (the WIP budget had room) is named as the target's.
        const targetHeld = wipBudget > occupiedTasks.length;
        log(targetHeld ? "dispatch.lane_target_held" : "dispatch.wip_deferred", {
          lane_count: laneCount,
          ...(targetHeld ? { target: tickLaneTarget, in_flight: occupiedTasks.length } : {}),
          wip_limit: opts.wipLimit ?? null,
          observed_open_count: tickTiming.probe("openPrCount", () => deps.openPrCount?.()) ?? null,
          ...wipDeferredAdmissionFields(tickQueueAdmission),
          ...(reservedForTargetJob ? { reserved_for_target_job: reservedForTargetJob.origin } : {}),
        });
      }
      const frontierOpts = {
        ...dispatchOpts, excludeIds: new Set([...(dispatchOpts.excludeIds ?? []), ...childTaskIds()]), inFlight: occupiedTasks,
        ...(tickExpedite ? { expeditesOnly: true } : {}),
      };
      const gate = laneTargetHeadroom(tickLaneTarget, occupiedTasks.length);
      if (gate && !tickExpedite && !flowHold && !reservedForTargetJob && wipBudget > occupiedTasks.length) {
        const observation = observeHostHeadroom(gate, occupiedTasks.length, () => headroomWaiting(planForBatch, tickMerged, {
          ...frontierOpts,
          ...runBranchDispatchOpts(runBranchStateThisTick, planOnlyReceiptsThisTick, () => {}),
        }));
        if (observation) await held("host_headroom_observation", observation);
      } else if (room <= 0) clearBuildHeldForHostMemory(); // W1-T17054: something other than host memory holds the lane.
      const pass = tickTiming.selectionInputs(planForBatch, tickMerged, budget, frontierOpts);
      const selection = captureExpediteFrontier(planForBatch, pass.opts, budget);
      const { isMerged } = pass;
      const candidates = runnableCandidates(planForBatch, isMerged, budget, selection.opts);
      pass.finish();
      // W1-T11769: the per-tick source is read here, once per tick, after the dispatch candidates are fixed.
      // Its row goes to the ledger only. No secondary task enters `candidates`, a claim, a review or a worker.
      const shadowSource = opsDispatchObservation && opsDispatchObservation.outcome !== "off"
        ? () => opsDispatchObservation!.outcome === "selected" ? opsDispatchObservation!.source
          : opsDispatchObservation!.outcome === "unavailable" ? opsDispatchObservation!.source ?? { outcome: "unreadable" as const } : undefined
        : deps.secondaryCatalogShadowSource;
      const composedDispatch = opsDispatchContexts.has(planForBatch);
      if (shadowSource !== undefined && budget > 0) {
        const sourceShadow = opsCatalogShadowRow(shadowSource,
          composedDispatch ? () => opsDispatchContexts.get(planForBatch)!.publicCommit : deps.primaryPlanCommit,
          composedDispatch ? null : candidates.length, (secondary) =>
          compareSecondaryCatalogShadow(publicPlanForBatch, secondary, composedDispatch ? undefined : candidates, tickMerged, budget, frontierOpts,
            runBranchStateThisTick.ids));
        if (sourceShadow && sourceShadow.signature !== lastSecondaryCatalogShadowSignature) {
          try { log("dispatch.secondary_catalog_shadow", { ...sourceShadow.row }); }
          catch { /* shadow telemetry cannot interrupt or affect ordinary dispatch */ }
          lastSecondaryCatalogShadowSignature = sourceShadow.signature;
        }
      }
      let secondaryForShadow = shadowSource === undefined ? deps.secondaryPlanForShadow : undefined;
      if (shadowSource === undefined && secondaryForShadow === undefined && deps.opsCatalogTarget !== undefined && budget > 0) {
        if (opsCatalogShadowPlan === undefined) {
          const snapshot = await held("read_ops_catalog_snapshot_async", readOpsCatalogSnapshotAsync(deps.opsCatalogTarget, deps.opsCatalogApi));
          opsCatalogShadowPlan = snapshot.outcome === "ok" && snapshot.plan ? snapshot.plan : null;
        }
        secondaryForShadow = opsCatalogShadowPlan;
      }
      if (secondaryForShadow !== undefined && budget > 0) {
        const secondaryShadow = compareSecondaryCatalogShadow(
          planForBatch, secondaryForShadow, candidates, tickMerged, budget, frontierOpts,
          runBranchStateThisTick.ids,
        );
        if (secondaryShadow) {
          const signature = JSON.stringify(secondaryShadow);
          if (signature !== lastSecondaryCatalogShadowSignature) {
            try { log("dispatch.secondary_catalog_shadow", { ...secondaryShadow }); }
            catch { /* shadow telemetry cannot interrupt or affect ordinary dispatch */ }
            lastSecondaryCatalogShadowSignature = signature;
          }
        }
      }
      forgetPassedOver(planForBatch, candidates);
      tickEligible = selection.eligible;
      tickContext = selection.context;
      tickFiltered = idleReasons.all();
      wholePassDeclined = budget > 0 && tickExpedite === undefined ? idleReasons.all() : undefined;
      // Passed explicitly rather than relying on the partition's own default parameter — see
      // `DaemonDeps.observedByTask` (W1-T2286).
      const partition = tickTiming.probe("partitionByFileOverlap", () =>
        partitionByFileOverlap([...occupiedTasks, ...candidates], deps.observedByTask ?? NO_OBSERVED_SCOPE));
      for (const d of partition.serialized) log("dispatch.serialized", serializedLedgerPayload(d));
      deferredPairings = partition.serialized.length;
      laneBudget = budget;
      dispatchSet = partition.dispatch.filter((task) => !hasChildTask(task.id));
      const openPrScope = candidates.length > 0 ? tickTiming.probe("observedOpenPrScope", () => deps.observedOpenPrScope?.()) : undefined;
      if (openPrScope) {
        const shadow = observedOverlapShadow(candidates, occupiedTasks, openPrScope, partition);
        let mode: "shadow" | "enforce" = "shadow";
        try { mode = tickTiming.probe("observedOverlapMode", () => deps.observedOverlapMode?.()) ?? "shadow"; }
        catch { /* an unreadable policy stays shadow */ }
        const signature = JSON.stringify(shadow.holds);
        if (shadow.holds.length > 0 && signature !== lastOverlapShadowSignature) {
          log(OVERLAP_SHADOW_STEP, overlapShadowPayload(shadow, openPrScope, mode));
        }
        lastOverlapShadowSignature = signature;
        if (mode === "enforce") dispatchSet = shadow.dispatch.filter((task) => !hasChildTask(task.id));
      }
    }
    const selectionOfferedBuildCandidate = dispatchSet.length > 0;
    tickTiming.write();
    logTickPhases();
    // Every tick, busy or idle, and before the idle-starved exit: a busy fleet left alerts unpolled for 34 h (2026-12-14).
    const alertPollDue = pollAlertsWhenDue();
    if (alertPollDue) await held("alert_poll", alertPollDue);
    // W1-T15171: an empty expedite-only selection defers on the WIP hold and preserves ordinary build demand.
    if (tickExpedite && dispatchSet.length === 0) {
      ticks++;
      logDispatchGovernorDefer(tickExpedite, ticks);
      if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue dispatchCycle;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }

    if (dispatchSet.length === 0) {
      const refresh = refreshTickOpsCatalog();
      if (refresh) {
        await held("refresh", refresh);
        continue;
      }
    }

    if (wholePassDeclined) {
      noteClosedDependencies(planForBatch, wholePassDeclined,
        opsDispatchObservation !== undefined && opsDispatchObservation.outcome !== "off" && !opsDispatchContexts.has(planForBatch));
    }

    // Clear an empty ordinary selection before auto-triage can exit the tick.
    if (!selectionOfferedBuildCandidate) noteBuildDemandSince(undefined);
    if (!selectionOfferedBuildCandidate && laneBudget > 0) clearBuildHeldForHostMemory(); // W1-T17054: room, and nothing to run.

    // The auto-triage rung runs BEFORE the idle branch (operator ruling, reversing W1-T469). The starved
    // state is the idle state, and the gate W1-T469 served was circular: a deferral needs two eligible tasks
    // to collide, so the rung that CREATES work could only fire when work already existed. Measured on a
    // starved daemon: about 87 feedback entries unread, thirteen hours. The accepted cost is a skipped row
    // per held tick, each naming which bound held. Forensics: docs/forensics/daemon.md.
    // W1-T9321: one slot, `autoTriageCadence`; a gated tick owes it this tick's census for the due timer to pay.
    const autoTriageSignals = { deferralPending: deferredPairings > 0, dispatchCount: dispatchSet.length, laneBudget };
    if (!autoTriageConsidered && deps.checkAutoTriage) {
      autoTriageConsidered = true;
      if (spendThisTick) {
        if (await held("run_auto_triage", runAutoTriage(autoTriageSignals))) continue dispatchCycle;
      } else if (tickExpedite === undefined) {
        lastAutoTriageSignals = [autoTriageSignals];
        autoTriageCadence.owe(autoTriageSignals);
      }
    }

    if (deps.planProductNotes) {
      productNotesMerged = isMerged;
      if (productNotesDue()) await held("product_notes_plan", productNotes.run());
    }

    // W1-T14600: a tick holding a lane for a target job admitted no new core task (its budget left that lane free). The
    // lane pool would await every in-flight lane before the next tick, so the job would wait for the slowest; the tick
    // paces instead, and the next one admits the job as soon as one in-flight child has settled.
    if (reservedForTargetJob && dispatchSet.length === 0) {
      flushLifetimePressure();
      ticks++;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }

    dispatchSet.unshift(...occupiedTasks);
    if (dispatchSet.length === 0) {
      noteBootFirstDispatch({ heldReason: "nothing_runnable" });
      scheduleRepositoryMaintenance(false);
      // Unlike drain.ts, where nothing runnable is a terminal stop, the daemon is persistent: new work can
      // land later, so it paces itself with the injected clock and keeps polling.
      flushLifetimePressure();
      ticks++;
      log("daemon.idle", { tick: ticks, poll_interval_ms: pollIntervalMs });
      let dispatchableNow: number;
      {
        // Dispatchable = queued and unmerged, less what eligibility filtered for a reason other than "already
        // merged" (which `isMerged` already removed). An estimate: it can only over-count, never hide work.
        const filteredTally = idleReasons.snapshot();
        const filtered = (Object.keys(filteredTally) as Array<keyof typeof filteredTally>).reduce(
          (n, r) => (r === "already-merged" ? n : n + filteredTally[r].count),
          0,
        );
        const queuedUnmerged = planForBatch.tasks.filter((t) => t.status === "queued" && !isMerged(t.id)).length;
        dispatchableNow = Math.max(0, queuedUnmerged - filtered);
        // W1-T10423: empty selection with dispatchable work records its own refusal reason as the hold.
        if (dispatchableNow > 0 && idleLaneTickCause === undefined && idleLaneTickHold === undefined) {
          const refused: Record<string, number> = { "passed-over-for-overlap": tickPassedOver.size, "priority-deferred": tickDeferredForPriority.size, "open-pr": tickOpenPr.size };
          for (const r of Object.keys(filteredTally) as Array<keyof typeof filteredTally>) {
            if (r !== "already-merged") refused[r] = filteredTally[r].count;
          }
          const reason = selectionRefusalReason(refused, "no disjoint runnable task within the lane budget");
          if (reason !== undefined) idleLaneTickHold = { reason };
        }
        sampleIdleLane(0, true, dispatchableNow);
      }
      // Cadence: on change, not every tick. The idle row still fires every poll and is byte-compatible with
      // before. The reasons ride a separate step, emitted only when the picture actually changes — logging
      // the tally on all ~390 ticks would be 390 identical lines that bury the one that matters.
      claimStallStreak = 0; // W1-T13248: a tick that admitted nothing breaks "consecutive refused ticks"
      const idleSignature = idleReasons.signature();
      if (idleSignature !== lastIdleSignature) {
        lastIdleSignature = idleSignature;
        log("daemon.idle_reasons", { tick: ticks, ...idleReasons.snapshot() });
      }
      logDispatchFrontier(planForBatch, tickEligible, [], idleReasons.all(), tickContext); // W1-T17269: an idle tick's empty pick is final

      // Queue starvation. A queue that has run OUT of dispatchable work was indistinguishable in the ledger
      // from one quietly healthy between tasks: both emitted only an idle row. Starved means zero dispatchable
      // and at least one task filtered by a recoverable class. Already-merged, verify-not-auto and retired are
      // excluded, because counting any of them would report "nothing left to do" as starvation; they stay
      // named on the census rather than dropped (W1-T2474). Forensics: docs/forensics/daemon.md.
      // W1-T18488: a task whose own pull request is open is in review, whatever an earlier run of it left behind, so it holds
      // nothing back. Only this count leaves it out: the idle rows and every pick still see it.
      const declined = idleReasons.all();
      const holdsQueue = (ids: readonly string[]) => bucketFromIds(ids.filter((id) => deps.isOpenPr?.(id) === undefined));
      const starvationCensus: StarvationCensus = {
        circuitBroken: holdsQueue(circuitBrokenThisTick),
        blocked: holdsQueue(declined.blocked),
        unmetDeps: holdsQueue(declined["unmet-deps"]),
        retired: bucketFromIds(declined.retired),
      };
      const starved =
        starvationCensus.circuitBroken.count > 0 ||
        starvationCensus.blocked.count > 0 ||
        starvationCensus.unmetDeps.count > 0;
      if (starved) {
        if (!starvationEscalated) {
          starvationEscalated = true;
          // Same backstop discipline as the other escalation hooks: a failed notification costs one logged
          // line, never the daemon's liveness.
          try {
            await held("on_starvation", deps.onStarvation?.(starvationCensus));
          } catch (e) {
            log("daemon.escalation.failed", { task: "daemon", error: String((e as Error)?.message ?? e) });
          }
        }
      } else {
        // Nothing recoverable is blocking this tick — re-arm, so a later starvation episode escalates again
        // rather than staying silenced for the rest of this process's life.
        const wasEscalated = starvationEscalated;
        starvationEscalated = false;
        if (wasEscalated) {
          // Same backstop discipline as the `onStarvation` catch above: a failed notification
          // costs one logged line, never the daemon's liveness.
          try {
            await held("on_starvation_cleared", deps.onStarvationCleared?.({ reason: "no-recoverable-blockers" }));
          } catch (e) {
            log("daemon.escalation.failed", { task: "daemon", error: String((e as Error)?.message ?? e) });
          }
        }
      }

      // W1-T3618: this IS the idle branch — nothing was selected this tick, so ending the cycle
      // here trades away no forward progress and never reaches the dispatch-preserving deferral
      // below (which exists for the opposite case: a batch WAS selected). Checked here, rather
      // than only at the pre-admission boundary below, because that boundary is unreachable from
      // an idle tick (this branch always `continue`s first) — without this, a sweep's own
      // mid-pass discovery on an otherwise-idle daemon would be silently dropped every tick
      // instead of ever ending the cycle, and the entrypoint's re-sync would never run.
      // W1-T3691: gated on SUSTAINED recurrence (`staleReviewerAction.kind === "restart"`), not on
      // any single stale reading — a first sighting is ordinary and must change nothing (design iv).
      const staleReviewerIdleFreshness = requestStaleReviewerRestart();
      if (staleReviewerIdleFreshness) {
        await held("stop_interphase_review_clock", stopInterphaseReviewClock());
        return held("stop_for_freshness", stopForFreshness(staleReviewerIdleFreshness));
      }
      const drainedPlan = deps.drainedQueuePlan === undefined || dispatchableNow > tickOpenPr.size ? undefined : await held("drained_queue_plan", planDrainedQueue(planForBatch, isMerged, () => {
        if (!spendThisTick) return "boot_cadences_deferred";
        const admission = holdWorkerAdmission("drained_queue_plan");
        if (admission) return admission.reason;
        // More tasks would only wait while the open pull requests already hold builds back.
        if ((laneBudgetBackoff({ laneCount, openPrBackoff: openPrBackoff() })?.tier ?? "full") !== "full") return "open_prs_hold_builds";
        const verdict = checkDispatchGovernors(deps, dailyCostCeilingUsd);
        return verdict && `governor:${verdict.kind}`;
      }));
      // The ordinary zero-dispatch state also includes queue holds, failed credit reads, released
      // human tasks, and in-flight PR work. None is proof of an exhausted queue. The strict gate
      // below requires a complete PR observation and no structurally unblocked task.
      let mayPark = false;
      try {
        const openPrs = deps.confirmedOpenPrCount?.();
        mayPark = !!deps.idleStarvedSupervised && spendThisTick && openPrs === 0;
        if (openPrs) idleStretch((watch) => watch.ended());
        if (mayPark && [drainedPlan, productNotesReport].some((report) => report?.hold && report.dueAtMs === undefined)) {
          mayPark = false;
          staysUp("plan_run");
        }
      } catch (e) {
        log("daemon.idle_starved.unassessed", { reason: String((e as Error)?.message ?? e) });
        idleStretch((watch) => watch.staysUp("unassessed"));
      }
      // Every tick starts a full pass a moment before this check, so a parked daemon needs that pass to end here. The wait
      // is this tick's own idle sleep, and a pass that outlasts it leaves the daemon on the ordinary poll path.
      const settleSleep = mayPark && backgroundSweep !== undefined ? sleepUntilSweepWake(pollIntervalMs) : undefined;
      if (settleSleep && await held("idle_pass_settle", Promise.race([backgroundSweep!.then(() => false), settleSleep.then(() => true)]))) {
        staysUp("pass_still_running");
        await held("stop_interphase_review_clock", stopInterphaseReviewClock());
        continue dispatchCycle;
      }
      if (settleSleep) {
        // A plan merged during that wait is this daemon's work: the parked probe compares main only with the checkout.
        const planBeforeWait = plan;
        await held("reload_plan_binding", reloadPlanBinding());
        if (plan !== planBeforeWait) {
          await held("stop_interphase_review_clock", stopInterphaseReviewClock());
          continue dispatchCycle;
        }
      }
      if (mayPark && deps.isCreditIndeterminate && deps.readLedgerLines) {
        try {
          const upFor = workInThisProcess() ?? workWaitingOnDisk() ?? startedProcess();
          const wait = upFor === undefined ? parkedTaskWait(planForBatch, isMerged, tickReleases.ids, idleReasons.all(), circuitBrokenThisTick) : undefined;
          // Twice the shortest park, or a hold that cannot be settled would keep the daemon up for its next try.
          const heldPageDueAt = () => deps.heldPageDueAtMs?.(2 * PARK_MIN_WAIT_MS);
          const heldPageDueAtMs = heldPageDueAt();
          const wakeAtMs = Math.min(wait?.wakeAtMs ?? Infinity, drainedPlan?.dueAtMs ?? Infinity, productNotesReport?.dueAtMs ?? Infinity, heldPageDueAtMs ?? Infinity);
          if (upFor !== undefined) staysUp(upFor);
          else if (wait!.startable !== undefined) staysUp("task_can_start", wait!.startable);
          else if (wakeAtMs - daemonClock.now() < PARK_MIN_WAIT_MS) staysUp("work_due_soon");
          else if (wait!.awaitsEvidence && parkConfirmedTick !== ticks - 1) {
            // This tick's projection may predate a merge its own pass just credited, and that merge can free the task.
            parkConfirmedTick = ticks;
          } else if (!(await held("stop_interphase_review_clock", stopInterphaseReviewClock())) && workInThisProcess() === undefined && workWaitingOnDisk() === undefined
            && startedProcess() === undefined && heldPageDueAt() === heldPageDueAtMs) {
            // The parked probe wakes only for alerts about as new as the park, so read the older ones now. What this read files is
            // work or this process's own write, so the next tick decides again.
            const alertsRead = pollAlertsWhenDue(PARK_ALERT_READ_MINUTES);
            if (alertsRead) {
              await held("alert_poll", alertsRead);
              if (parkConfirmedTick === ticks - 1) parkConfirmedTick = ticks;
              continue dispatchCycle;
            }
            const wakeAt = Number.isFinite(wakeAtMs) ? wakeAtMs : undefined;
            deps.recordIdleBoundary?.(tickStartedAtMs, wakeAt);
            idleStretch((watch) => watch.ended());
            log("daemon.idle_starved.enter", { repo: deps.targetRepo, open_prs: 0, plan_tasks: planForBatch.tasks.length,
              ...(wakeAt !== undefined ? { wake_at: fixedClock(wakeAt).iso() } : {}) });
            return held("summary", summary("idle_starved", DAEMON_PARK_STOP_DETAIL));
          }
        } catch (e) {
          log("daemon.idle_starved.unassessed", { reason: String((e as Error)?.message ?? e) });
          idleStretch((watch) => watch.staysUp("unassessed"));
        }
      }
      if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue dispatchCycle;
      // The settle sleep is still first in line for an event wake, so finish that one: a second sleep would lose the event.
      await held("sleep_idle_with_review_demand", settleSleep ?? sleepIdleWithReviewDemand());
      continue dispatchCycle;
    }

    idleStretch((watch) => watch.ended());
    // A dispatchable task ends any starvation episode — re-arm so a LATER one escalates again.
    const starvationWasEscalated = starvationEscalated;
    starvationEscalated = false;
    if (starvationWasEscalated) {
      // Same backstop discipline as the `onStarvation` catch above: a failed notification costs
      // one logged line, never the daemon's liveness.
      try {
        await held("on_starvation_cleared", deps.onStarvationCleared?.({ reason: "dispatchable-task", taskId: dispatchSet[0]?.id }));
      } catch (e) {
        log("daemon.escalation.failed", { task: "daemon", error: String((e as Error)?.message ?? e) });
      }
    }

    // Re-check both operator holds immediately before admission. The top-of-tick reads happen once, but the
    // freshness check, the full reconciliation, both sweeps and the usage read all sit awaited and unbounded
    // between that read and here — measured, a hold created 4.5 minutes after the top-of-tick read still
    // dispatched (W1-T1065). Nothing has been admitted yet, so a hold observed here defers the whole
    // dispatch set and can never abort a lane already running. Forensics: docs/forensics/daemon.md.
    const workerHold = holdWorkerAdmission("dispatch");
    if (workerHold?.control === "SIGNAL") {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      return held("summary", summary("stopped"));
    }
    if (workerHold?.control === "STOP") {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      log("daemon.stop", { detail: workerHold.detail });
      return held("summary", summary("stopped", workerHold.detail));
    }
    if (workerHold?.control === "PAUSE") {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      ticks++;
      if (noStart) noStart.tick = undefined;
      logPause(workerHold.detail, {
        tick: ticks,
        detail: workerHold.detail,
        poll_interval_ms: pollIntervalMs,
        recheck: true,
      }, deps.checkPauseHold?.());
      sampleIdleLane(0, false);
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }
    // W1-T11383: a heap hold starts no batch and exits nothing; it is not a pause, so it writes no daemon.pause row.
    if (workerHold?.control === "HEAP" || workerHold?.control === "REVIEW") {
      if (workerHold.control === "REVIEW" && selectionOfferedBuildCandidate) stampBuildDemand();
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      ticks++;
      [idleLaneTickCause, idleLaneTickHold] = [workerHold.control === "HEAP" ? "memory" : "governor", { reason: workerHold.reason }];
      sampleIdleLane(0, false, dispatchSet.length);
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }
    const shareHold = dispatchSet.some((task) => hasChildTask(task.id)) ? undefined : holdProductShare("dispatch", dispatchSet);
    if (shareHold) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      ticks++;
      [idleLaneTickCause, idleLaneTickHold] = ["governor", { reason: shareHold.reason }];
      sampleIdleLane(0, false, dispatchSet.length);
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }
    const restopped = deps.checkStop?.();
    if (restopped) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      log("daemon.stop", { detail: restopped });
      return held("summary", summary("stopped", restopped));
    }
    const repaused = deps.checkPause?.();
    if (repaused) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      ticks++;
      if (noStart) noStart.tick = undefined;
      logPause(repaused, {
        tick: ticks,
        detail: repaused,
        poll_interval_ms: pollIntervalMs,
        recheck: true,
      }, deps.checkPauseHold?.());
      sampleIdleLane(0, false);
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }

    // Awaited reconciliation rungs (incl. auto-merge) can make the top-of-tick freshness result stale
    // before admission; re-read here, after both operator controls. Exit only if nothing was selected —
    // an unconditional exit fires on the tick's own auto-merge and starves dispatch (W1-T2960).
    const selfFreshnessRead = checkFreshness?.();
    freshnessReadsAsync = isPendingFreshness(selfFreshnessRead);
    selfFreshness = isPendingFreshness(selfFreshnessRead) ? await held("self_freshness_read", selfFreshnessRead) : selfFreshnessRead;
    logNotStaleFreshness(selfFreshness);
    const reviewerCodeStale = tickStaleReviewerAction.kind === "restart" ? sweepCycleOutcome?.reviewerCodeStale : undefined;
    const refetchedFreshness: DaemonFreshness | undefined =
      selfFreshness?.stale || !reviewerCodeStale
        ? selfFreshness
        : { stale: true, oldSha: reviewerCodeStale.oldSha, newSha: reviewerCodeStale.newSha };
    if (refetchedFreshness?.stale && dispatchSet.length === 0) {
      // This is the only freshness boundary reached while the interphase review clock exists. Close
      // admission before the shared final pass; do not move the drain into the clock itself, where W1-T2744
      // proved it can freeze ordinary phase transitions (W1-T2865). The drain runs its own review-only clock
      // beside it (W1-T4053).
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      return held("stop_for_freshness", stopForFreshness(refetchedFreshness));
    }
    if (refetchedFreshness?.stale) {
      log("daemon.freshness_deferred", {
        old_sha: refetchedFreshness.oldSha,
        new_sha: refetchedFreshness.newSha,
        admitting: dispatchSet.length,
      });
    }

    // Freshness, branch, and live reads can yield while the ops source settles.
    if (restorePublicTickCatalog()) continue;
    const refresh = refreshTickOpsCatalog();
    if (refresh) {
      await held("refresh", refresh);
      continue;
    }
    refillDispatchOpts = dispatchOpts;
    // A source wait cannot spend the first cycle that freshness leaves open for dispatch.
    const firstCycleDefersFreshness = cyclesEntered === 1 && (freshness?.stale || refetchedFreshness?.stale);
    const opsPendingWait = !firstCycleDefersFreshness && waitForOpsDispatch(opsPendingHold);

    // The per-lane governor gate, adopted verbatim from `runDrainLanes`. A sequential loop taking its own
    // fresh reading per candidate — never one reading admitting the whole batch — so a ceiling crossed
    // between lanes refuses the later one without touching the earlier: the break stops ADMITTING and
    // never revokes a lane already admitted. At one candidate this runs exactly once (W1-T342, W1-T343).
    admitted = [];
    let deferredVerdict: DispatchGovernorVerdict | undefined;
    let withheldByOps = false;
    // W1-T15171: the one expedited start this tick admitted past the WIP hold, and the hold it passed.
    expeditePastWip = undefined;
    for (const t of dispatchSet) {
      if (hasChildTask(t.id)) { admitted.push(t); continue; }
      // W1-T15171: a fresh reading, as drain.ts takes it, so a pressure hold arriving since the tick gate still refuses.
      const start = tickExpedite ? await held("check_expedited_start", checkExpeditedStart(planForBatch, { ...deps, ...expediteDeps }, dailyCostCeilingUsd)) : undefined;
      const verdict = start ? start.verdict : checkDispatchGovernors(deps, dailyCostCeilingUsd);
      if (verdict) {
        deferredVerdict = verdict;
        if (dispatchSet.length > 1) {
          // A distinct step from the batch-sizing row above, which fires before any candidate is selected: this
          // is a governor refusing admission mid-batch, after some lanes already got in. Never logged at one
          // lane, where a solo deferral has its own line below.
          log("dispatch.lane_governed", {
            task: t.id,
            admitted: admitted.length,
            of: dispatchSet.length,
            lane_count: laneCount,
          });
        }
        break;
      }
      if (opsPendingWait && !fitsOpsPendingWait(t)) {
        withheldByOps = true;
        if (noStart) noStart.tick = undefined;
        continue;
      }
      // W1-T17943: each build of a batch leaves room for the waiting reviews beside the builds let in before it. The admission
      // hold above asked for the first one.
      const startingBuilds = admitted.filter((task) => !hasChildTask(task.id)).length;
      const room = startingBuilds > 0 ? holdReviewRoom("dispatch", startingBuilds) : undefined;
      if (room) {
        log("dispatch.lane_governed", { task: t.id, admitted: admitted.length, of: dispatchSet.length, lane_count: laneCount, reason: room.reason });
        break;
      }
      if (start?.governor) expeditePastWip = { task: t, governor: start.governor };
      admitted.push(t);
    }
    // W1-T15291: a candidate the memory governor held is build demand; the pool's start clears it again.
    if (deferredVerdict?.kind === "memory" || (deferredVerdict?.kind === "queue" && deferredVerdict.result.measuredBound === 0 &&
      deferredVerdict.result.pressure)) stampBuildDemand();
    else if (withheldByOps && deferredVerdict === undefined && admitted.every(t => hasChildTask(t.id))) noteBuildDemandSince(undefined);
    if (admitted.length === 0 && deferredVerdict === undefined) {
      noteBootFirstDispatch({ heldReason: "source_pending" });
      idleLaneTickHold = { reason: "source_pending" };
      scheduleRepositoryMaintenance(false);
      await flushLifetimePressure();
      ticks++;
      log("daemon.idle", { tick: ticks, poll_interval_ms: pollIntervalMs });
      sampleIdleLane(0, true, dispatchSet.length);
      claimStallStreak = 0;
      if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue dispatchCycle;
      await held("sleep_idle_with_review_demand", sleepIdleWithReviewDemand());
      continue dispatchCycle;
    }
    if (admitted.length === 0) {
      noteBootFirstDispatch({ heldReason: `governor:${deferredVerdict!.kind}` });
      flushLifetimePressure();
      ticks++;
      logDispatchGovernorDefer(deferredVerdict!, ticks);
      const gate = hostHeadroomGate(deferredVerdict, daemonClock.now());
      const observation = gate && !withheldByOps ? observeHostHeadroom(gate, 0, () => dispatchSet.length) : undefined;
      if (observation) await held("host_headroom_observation", observation);
      sampleIdleLane(0, true, dispatchSet.length);
      if (await held("stop_interphase_review_clock", stopInterphaseReviewClock())) continue dispatchCycle;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      continue dispatchCycle;
    }

    // The light-sweep ticker: while admitted lanes are unbounded and in flight, tick the restricted light
    // pass on the same injected clock idle polling uses, so a PR that goes green-but-review-absent
    // mid-batch re-posts within one poll interval instead of sitting invisible until every lane returns
    // (W1-T254). Cleared once every lane settles, on every exit path, and never aborted mid-call. It also
    // emits this dispatch's liveness rows — see {@link startInFlightTicker}.
        // W1-T2984 — STOP THE CLOCK, BUT NEVER THROW AWAY AN ADMITTED BATCH. This read
        // `if (await stopInterphaseReviewClock()) continue;`, so a GitHub event wake consumed
        // anywhere in this tick discarded work ALREADY selected and already logged
        // `daemon.iteration` — before `runOne` was ever called. MEASURED 2026-09-06: two
        // consecutive ticks logged `dispatch.concurrent_set [W1-T2655, W1-T2673]` and
        // `daemon.iteration` for both, then `cost: notional $0.0000`, no `run.start`, and no
        // worktree for either task. `github.wake.accepted` fired 77 times in five minutes, so a
        // wake lands in essentially every tick and dispatch starves while looking healthy.
        // Same shape as W1-T2960's freshness re-check and W1-T2981's retro rung: an interrupt
        // evaluated AFTER selection, discarding the selection. The clock is still stopped — the
        // ticker below must own it — but the batch is dispatched and the wake is honoured at the
        // NEXT tick boundary. Every worker is cut a fresh worktree from origin/main HEAD anyway.
        const interphaseWakeSeen = await held("stop_interphase_review_clock", stopInterphaseReviewClock());
        if (restorePublicTickCatalog()) {
          restartInterphaseReviewClock();
          continue;
        }
        if (interphaseWakeSeen) log("daemon.dispatch.wake_deferred", { tasks: admitted.map((t) => t.id) });
        break;
    }
    // Concurrent dispatch: settle-all, never fail-fast, so a sibling lane's rejection can never abort another lane
    // in flight, and every lane's outcome is recorded before this tick decides anything (W1-T343). W1-T4416: a lane
    // that frees while a sibling runs refills from a FRESH read through the same gates; one lane never refills.
    const dispatchPhaseStartedAtMs = daemonClock.now();
    // Freeze the estimate for this phase: its own slow run cannot inflate its comparison population.
    const refillBoundMs = runLengths.samples > 0 ? runLengths.totalMs / runLengths.samples : DISPATCH_PHASE_REFILL_BOUND_MS;
    const measuredRefillBound = runLengths.samples > 0;
    log("dispatch.refill_bound", { bound_ms: refillBoundMs, samples: runLengths.samples,
      source: measuredRefillBound ? "observed_runs" : "no_history_fallback" });
    const snapshots: Array<{ plan: Plan; isMerged: MergedSet }> = [];
    // Prepared before admission; not an accepted attempt or an in-flight ownership slot.
    const preparedStartTimes = new Map<string, number>();
    const passIds = new Set<string>();
    const phaseStarts: MachineShareStart[] = [];
    const inFlightTasks = new Set<Task>();
    // W1-T14662: each live lane's run-child directory for the freshness question; a lane with no child reads undefined.
    const freshnessLanes = (): (string | undefined)[] => [...inFlightTasks].map((task) => batchChildren.get(task)?.dir);
    // W1-T13695: a grow is a never-started lane's proposal: no finished task, and the reading that admitted it.
    type LaneGrow = { target: number; inFlight: number };
    const refillAdmissions = new WeakMap<Task, {
      snapshot: { plan: Plan; isMerged: MergedSet }; finishedTaskId: string | null;
      eligible: Task[]; context: DispatchValueContext | undefined; grow?: LaneGrow; expediteLaunchCount?: number;
      finished?: Task; supplementalCatalog?: boolean;
    }>();
    // A promised handoff owns only its proposal, never an attempt or active-worker slot.
    // Other freed lanes must not choose its ID/scope before the pool accepts it.
    const refillProposals = new Set<Task>();
    // W1-T18006: a kick pressed after this tick began, taken by a refill and cleared once its task starts.
    const refillKicks = new Map<string, DaemonKick>();
    const kickHeldFor = new Map<string, string>();
    // W1-T15171: an expedite proposal the start recheck refused, kept for the pool's readmit to park its lane.
    const refusedExpedites = new WeakMap<Task, { finished: Task; reason: string }>();
    const revokedAdmissions = new WeakMap<Task, { finished?: Task; grow?: LaneGrow; isMerged?: MergedSet; initial?: boolean }>();
    let initialPublicFallback: MergedSet | undefined;
    let initialPublicReadmit = Promise.resolve();
    let newBuildHeld = false;
    const reservedBuilds = hostHeadroom ? new Map<string, Record<string, unknown>>() : undefined;
    let refillClosed: string | undefined;
    let phaseApiWindow = apiWindowHoldState;
    let apiWindowHeldUntilMs = 0;
    // W1-T18571: 2026-12-24 02:11Z, one start that gave up on a busy checkout lock closed four lanes for 55 min. A start the
    // toolchain or GitHub refused for now holds the lanes for the same doubling wait the cycle's end uses, then they refill.
    let startsRefused = 0;
    let startHeldUntilMs = 0;
    // W1-T9089 (ADR 0007 A.10): a restart decided mid-phase is no latch. A child run keeps running for the next boot to
    // adopt, a refill is taken only when it runs as a child, and an in-process lane is awaited, never asked to yield.
    let restartDecided: Extract<DaemonFreshness, { stale: true }> | undefined;
    const restartWait = { decidedAtMs: 0 };
    const laneStartedAtMs = new Map<string, number>();
    laneElapsedMs = (taskId) => {
      const startedAt = laneStartedAtMs.get(taskId);
      return startedAt === undefined ? undefined : Math.max(0, daemonClock.now() - startedAt);
    };
    const admittedAfterRestart = new Set<string>();
    const slowLane = (t: Task): boolean => measuredRefillBound && daemonClock.now() - laneStartedAtMs.get(t.id)! > refillBoundMs;
    // Re-read at every decision, never latched: a refilled sibling can outlive the measured length AFTER a lane freed.
    const phaseBoundHolds = (): boolean => !restartDecided && daemonClock.now() - dispatchPhaseStartedAtMs > refillBoundMs &&
      ![...inFlightTasks].some(slowLane);
    let releaseChildren: (() => void) | undefined;
    const decideRestart = (freshness: Extract<DaemonFreshness, { stale: true }>): void => {
      if (!restartDecided) {
        restartDecided = freshness;
        const handover = freshness.restartRequest === undefined && safeHandoverDrain?.newSha === freshness.newSha
          ? safeHandoverDrain : undefined;
        restartWait.decidedAtMs = handover?.atMs ?? daemonClock.now();
        beginLatchDrain(restartWait.decidedAtMs, handover?.deadline);
      }
      if (childMode) releaseChildren?.();
    };
    // W1-T18536: 2026-12-23, 42 builds of two daemons gave way to a restart that reviews or the missing standby then held
    // back, and the freed lane took the same build again. A run gives way only to a restart already decided, or to a due one
    // that this run alone holds: the freed lane then asks the same question before it takes other work, and restarts.
    const restartAwaitsRun = (): Extract<DaemonFreshness, { stale: true }> | undefined => restartDecided ??
      (inFlightTasks.size + refillProposals.size <= 1 && busyBesideLanes().length === 0 ? restartOnceIdle : undefined);
    // W1-T9924: whether a refill runs as an adoptable child; unwired, it reads false.
    const runsAsChild = (t: Task): boolean => deps.refillRunsAsChild?.(t) === true;
    // W1-T5282: a lane's refill is synchronous and cannot await a fetch, so with an awaited reader it reads the
    // latest reading settled since this tick began: the admission read above, then each dispatch tick's.
    let settledFreshness = selfFreshness;
    // 2026-10-10 19:38: both freed lanes were held for good while the lane that later held the phase was 5 min old.
    // A measured bound parks such a lane instead; a dispatch tick or a sibling's finish re-decides it.
    const parkedLanes: Array<{ lane: number; finished: Task; wake: (next: Promise<Task | undefined>) => void }> = [];
    const laneParkedFor = new Map<number, string>();
    let opsPendingWakeScheduled = false;
    // One row per lane and reason, not per tick; a failed `read` is one reason, though its error text may change each time.
    const parkLane = (lane: number, finished: Task, reason: string, phaseAgeMs: number, read?: string): Promise<Task | undefined> => {
      if (laneParkedFor.get(lane) !== (read ?? reason)) log("dispatch.lane_parked", { lane, finished_task: finished.id, reason, phase_age_ms: phaseAgeMs,
        ...(read === undefined ? {} : { read }),
        ...(reason === "blocked_transient" ? { resumes_at_ms: apiWindowHeldUntilMs, consecutive_different_tasks: phaseApiWindow.streak } : {}),
        ...(reason === START_REFUSED_HOLD ? { resumes_at_ms: startHeldUntilMs } : {}),
        waiting_on: [...inFlightTasks].map((t) => t.id) });
      sampleLaneChange();
      laneParkedFor.set(lane, read ?? reason);
      if (reason === "source_pending" && !opsPendingWakeScheduled) {
        opsPendingWakeScheduled = true;
        // Leave the single-consumer GitHub wake signal with the sweep ticker.
        void deps.sleep(pollIntervalMs).then(() => {
          opsPendingWakeScheduled = false;
          wakeParkedLanes();
        }, (error: unknown) => {
          opsPendingWakeScheduled = false;
          log("dispatch.lane_wake_failed", { reason: "source_pending", error: String((error as Error)?.message ?? error) });
        });
      }
      return new Promise<Task | undefined>((wake) => parkedLanes.push({ lane, finished, wake }));
    };
    const wakeParkedLanes = (): void => {
      if (inFlightTasks.size > 0 && !refillClosed && phaseBoundHolds()) return;
      const waking = parkedLanes.splice(0, parkedLanes.length);
      // Deferred: a throwing decision reaches the pool's fault outcome, never strands an owned sibling.
      for (const { lane, finished, wake } of waking) wake(Promise.resolve().then(() => decideRefill(lane, finished)));
    };
    // W1-T10000: a run whose child did not start is in-process work again. One admitted as a child after the restart was
    // decided would hold the exit it skipped, so it ends its lane instead; any other run stays in-process and is awaited.
    const judgeChildFallback = (task: Task, fallbackReason: string): boolean => {
      pendingChildren.delete(task.id);
      if (!restartDecided || !admittedAfterRestart.has(task.id)) return true;
      log("daemon.admission_held", { surface: "dispatch-refill", kind: "dispatch-refill", reason: "restart decided",
        task: task.id, runs_as_child: true, fallback_reason: fallbackReason });
      return false;
    };
    // W1-T8235: a lane change is a sample. The hold that emptied the slot is whichever step this lane's decision wrote.
    const sampleLaneChange = (): void => sampleIdleLane(inFlightTasks.size, true, undefined, false);
    const refillLane = (lane: number, finished: Task, outcome: PromiseSettledResult<RunResult>): Task | undefined | Promise<Task | undefined> => {
      laneCpuTransition(() => {
        inFlightTasks.delete(finished);
        laneCpuBuilds.delete(finished.id);
        pendingChildren.delete(finished.id);
        const child = batchChildren.get(finished);
        if (child) children.delete(child.runId);
      });
      resetIdleLaneTick();
      if (outcome.status === "rejected") {
        // W1-T5083: a lane-local rejection (the settle loop logs it and the pass continues) never closes refill.
        const outsideKill = runChildOutsideKill(outcome.reason);
        const refusedForNow = outsideKill === undefined && startRefusedForNow(outcome.reason);
        if (refusedForNow) {
          startHeldUntilMs = daemonClock.now() + Math.min(pollIntervalMs * 2 ** startsRefused, maxSpawnInfraBackoffMs);
          startsRefused++;
        }
        // The cycle classifies a rejection only once every lane has ended, up to 90 min later, so the error is named here.
        log("dispatch.lane_rejected", { lane, task: finished.id, error: String((outcome.reason as Error)?.message ?? outcome.reason).slice(0, 240),
          ...(refusedForNow ? { resumes_at_ms: startHeldUntilMs } : {}) });
        // W1-T10001: a child lost to a container stop or OOM kill ends only its lane, and its task is offered again.
        if (outsideKill !== undefined) passIds.delete(finished.id);
        if (outsideKill === undefined && !refusedForNow && !(outcome.reason instanceof TaskAdmissionError) && !refillLaneLocalRejection(outcome.reason)) {
          // W1-T9680: a credential refusal closes refill only once the fleet credential probe does not read alive.
          if (laneCredentialRefusal(outcome.reason) !== undefined) {
            return fleetCredentialFor(outcome.reason as object).then((probe) => {
              if (probe.state !== "alive") refillClosed ??= "a lane rejected";
              const decision = decideRefill(lane, finished);
              wakeParkedLanes();
              return decision;
            });
          }
          refillClosed ??= "a lane rejected";
        }
      }
      else {
        startsRefused = 0;
        // W1-T13283: one blocked task never closes refill. Only the cross-task streak does, for the guard's own hold.
        const disposition = reasonAboutApiWindow(phaseApiWindow, finished.id, outcome.value.verdict, pollIntervalMs, maxApiWindowHoldMs);
        phaseApiWindow = disposition.state;
        apiWindowHeldUntilMs = disposition.holdMs > 0 ? daemonClock.now() + disposition.holdMs : 0;
      }
      const decision = decideRefill(lane, finished);
      wakeParkedLanes();
      return decision;
    };
    // W1-T13695: a grow is never parked. Its hold is the refill path's own row, once per lane and reason; the next
    // in-flight tick decides the lane again.
    const growHeldFor = new Map<number, string>();
    const holdGrow = (lane: number, reason: string, extra: Record<string, unknown> = {}, read?: string): undefined => {
      if (growHeldFor.get(lane) !== (read ?? reason)) log("dispatch.lane_refill_held", { lane, finished_task: null, reason,
        ...(read === undefined ? {} : { read }), ...extra, grow: true });
      growHeldFor.set(lane, read ?? reason);
      return undefined;
    };
    type RefillExpediteCheck = { allowed: boolean; launchCount: number; timing: ReturnType<typeof dispatchSelectionTiming> };
    /** The first pending kick a freed lane may start now. It passes the tick's own kick checks, fits beside the lanes in
     *  flight, and is never refused here: this tick's releases may predate the press, so the next tick's top judges it. */
    const kickForRefill = (snapshot: { plan: Plan; isMerged: MergedSet }, expeditesOnly: boolean, waitingForOps: boolean): Task | undefined => {
      for (const kick of deps.pendingKicks?.() ?? []) {
        const task = snapshot.plan.byId.get(kick.taskId);
        if (!task || passIds.has(task.id) || hasChildTask(task.id) || [...refillProposals].some((proposal) => proposal.id === task.id)) continue;
        if (snapshot.isMerged(task.id) || pendingMergedCredit.has(task.id) || deps.isCreditIndeterminate?.(task.id) || deps.isOpenPr?.(task.id) !== undefined) continue;
        if ((expeditesOnly && declaredExpediteReason(task) === "") || (waitingForOps && !fitsOpsPendingWait(task))) continue;
        try { assertRunnable(snapshot.plan, task, (t) => snapshot.isMerged(t.id), tickReleases.ids, deps.taskInputAnswer); }
        catch { continue; /* the next tick's top refuses it by name, on releases read then */ }
        const hold = restartDecided && !runsAsChild(task) ? "stale code"
          : partitionByFileOverlap([...inFlightTasks, ...refillProposals, task], deps.observedByTask ?? NO_OBSERVED_SCOPE).dispatch.includes(task)
            ? undefined : "file overlap with a running task";
        if (hold === undefined) {
          refillKicks.set(task.id, kick);
          return task;
        }
        if (kickHeldFor.get(task.id) !== hold) log("console.kick_held", { task: task.id, origin: kick.origin, reason: hold, ...kickRepoField(kick) });
        kickHeldFor.set(task.id, hold);
      }
      return undefined;
    };
    const refillHeadroomWaiting = (): number => headroomWaiting(planForBatch, isMerged, {
      ...refillDispatchOpts,
      excludeIds: new Set([...(refillDispatchOpts.excludeIds ?? []), ...passIds, ...[...inFlightTasks].map(task => task.id)]),
    });
    const decideRefill = (lane: number, finished: Task | undefined, grow?: LaneGrow,
      expediteCheck?: RefillExpediteCheck, publicFallback?: { isMerged?: MergedSet }): Task | undefined | Promise<Task | undefined> => {
      const timing = expediteCheck?.timing ?? dispatchSelectionTiming("lane-refill", selectionTimingClock, timingSink);
      const phaseAgeMs = daemonClock.now() - dispatchPhaseStartedAtMs;
      // W1-T15427: a signal drain retires the lane before any park, read or governor: nothing starts past the signal.
      const signalHeld = signalHoldReason();
      if (signalHeld !== undefined) {
        timing.write();
        if (grow) return holdGrow(lane, signalHeld);
        laneParkedFor.delete(lane);
        log("dispatch.lane_refill_held", { lane, finished_task: finished!.id, reason: signalHeld });
        sampleLaneChange();
        return undefined;
      }
      const phaseBound = !refillClosed && phaseBoundHolds() ? "phase bound" : undefined;
      // With no history no sibling can ever read slow, so parking could only end as a hold: hold now (W1-T5761).
      if (phaseBound && measuredRefillBound && inFlightTasks.size > 0) {
        timing.write();
        if (grow) return holdGrow(lane, phaseBound, { phase_age_ms: phaseAgeMs, refill_bound_ms: refillBoundMs });
        log("dispatch.lane_parked", { lane, finished_task: finished!.id, reason: phaseBound, phase_age_ms: phaseAgeMs,
          refill_bound_ms: refillBoundMs, waiting_on: [...inFlightTasks].map((t) => t.id) });
        sampleLaneChange();
        laneParkedFor.delete(lane);
        return new Promise<Task | undefined>((wake) => parkedLanes.push({ lane, finished: finished!, wake }));
      }
      const apiWindow = daemonClock.now() < apiWindowHeldUntilMs ? "blocked_transient" :
        daemonClock.now() < startHeldUntilMs ? START_REFUSED_HOLD : undefined;
      if (!refillClosed && !phaseBound && !apiWindow) refreshDailyCostCeiling();
      let governed = refillClosed || phaseBound || apiWindow ? undefined :
        timing.probe("checkDispatchGovernors", () => checkDispatchGovernors(deps, dailyCostCeilingUsd));
      const wip = governed?.kind === "queue" && wipOnlyHold(governed.result) ? governed.result : undefined;
      if (wip && expediteCheck === undefined && deps.readExpeditePastWipHistory) {
        const launchCount = expediteLaunchCount;
        return timing.probe("canExpeditePastWip", () => canExpeditePastWip(wip, plan, expediteDeps))
          .then((allowed) => decideRefill(lane, finished, grow, { allowed, launchCount, timing }, publicFallback));
      }
      const expediteRefill = wip !== undefined && expediteCheck?.allowed === true &&
        expediteCheck.launchCount === expediteLaunchCount ? expediteCheck : undefined;
      if (expediteRefill) {
        governed = timing.probe("checkDispatchGovernors", () =>
          checkDispatchGovernors({ ...deps, checkQueueGovernor: () => undefined }, dailyCostCeilingUsd));
      }
      const memoryPressure = governed?.kind === "queue" && governed.result.measuredBound === 0
        ? governed.result.pressure : undefined;
      const governorReason = memoryPressure
        ? `governor: memory ${memoryPressure.tier} (${memoryPressure.binding}): ${memoryPressure.availableMib} MiB available, floor ${memoryPressure.floorMib} MiB`
        : governed ? `governor: ${governed.kind}` : undefined;
      const stopped = timing.probe("checkStop", () => deps.checkStop?.());
      const paused = timing.probe("checkPause", () => deps.checkPause?.());
      // W1-T5083: the same restart decision the top of tick asks; a sibling lane in flight makes it busy.
      const freshness = refillClosed || phaseBound || apiWindow ? undefined : freshnessReadsAsync ? settledFreshness :
        timing.probe("checkFreshness", () => checkFreshness?.() as DaemonFreshness | undefined);
      if (!freshnessReadsAsync) logNotStaleFreshness(freshness);
      const freshnessAction = freshness?.stale ? decideFreshness(freshness, freshnessLanes()) : undefined;
      // W1-T9089: a restart decided here holds only the refills that would not run as a child.
      if (freshnessAction === "restart" && freshness?.stale) decideRestart(freshness);
      let reason =
        refillClosed ??
        // W1-T13695: a pass past a decided restart grows nothing, whether or not the task would run as a child.
        (grow && restartDecided ? "stale code: a restart was decided" : undefined) ??
        phaseBound ??
        (opts.max !== undefined && attempted.length >= opts.max ? "max reached" : undefined) ??
        timing.probe("holdWorkerAdmission", () => holdWorkerAdmission("lane-refill", false))?.reason;
      // W1-T15291: REVIEW precedence keeps origin/main's place before the holds below; a refill only it would hold asks it
      // after the selection instead (conclude), where a candidate it holds stamps the build demand.
      const held = reason ??
        (stopped ? `stop: ${stopped}` : undefined) ??
        (paused ? `pause: ${paused}` : undefined) ??
        apiWindow ??
        governorReason ??
        (enforcedLaneTarget(inFlightTasks.size, timing.probe("readQueueAdmission", () => deps.readQueueAdmission?.())?.wipLimit) <= inFlightTasks.size ? "lane target" : undefined);
      const reviewAfterSelection = held === undefined;
      reason ??= held === undefined ? undefined : holdReviewPrecedence("lane-refill", [...inFlightTasks, ...refillProposals])?.reason ?? held;
      if (reason !== undefined) {
        const gate = reason === governorReason ? hostHeadroomGate(governed, daemonClock.now())
          : reason === "lane target" ? laneTargetHeadroom(inFlightTasks.size, inFlightTasks.size) : undefined;
        if (gate === undefined) interruptHostHeadroom();
        else if (inFlightTasks.size > 0 && [...laneParkedFor.entries()].every(([id, hold]) => id === lane || hold === reason)) {
          void observeHostHeadroom(gate, inFlightTasks.size, refillHeadroomWaiting);
        }
      }
      // 2026-10-12 09:00: one container-short WIP reading held lane 2 for good while two siblings ran on past the hour.
      // A governor reading is re-taken each tick, and an API-window or refused-start hold lapses, so a lane held by any of them parks.
      if (reason !== undefined && (reason === apiWindow || reason === governorReason || reason === "lane target") && inFlightTasks.size > 0) {
        timing.write();
        return grow ? holdGrow(lane, reason) : parkLane(lane, finished!, reason, phaseAgeMs);
      }
      // W1-T5805: the refill decides on its OWN branch read, never the tick's: a branch pushed since the
      // tick began must refuse its task here. A failed read decides on the tick-start reading instead.
      const chooseRefill = (runBranchListing: string | undefined): Task | undefined | Promise<Task | undefined> => {
        let next: Task | undefined;
        let heldForRestart = false;
        const refillDeferrals: PriorityDeferral[] = [];
        let nextSnapshot: { plan: Plan; isMerged: MergedSet } | undefined;
        let refillEligible: Task[] = [];
        let refillContext: DispatchValueContext | undefined;
        let refillOpsPendingHold: typeof opsPendingHold;
        let refillPublicPlan = plan;
        let refillReselectionPlan: Plan | undefined;
        let revalidateRefillCatalog = false;
        let publicRefillFallback = publicFallback;
        let withheldForOps: Task | undefined;
        let boardUnreadable = false;
        let failedRead: "merged set" | "plan" | undefined;
        const takeRead = <T>(read: NonNullable<typeof failedRead>, take: () => T): T => {
          try { return take(); } catch (e) { failedRead = read; throw e; }
        };
        let flowHold: ReturnType<typeof enforceBuildShare>["flowHold"];
        let offered: boolean | undefined; // W1-T15291: whether this refill's selection offered a candidate
        // W1-T15171: an expedite refill held before its reads holds as origin/main does; one held after it began reading
        // (a failed read, a latched stop, no expedited task) was a WIP-held refill on origin/main, which never read.
        const expediteSelecting = expediteRefill !== undefined && reason === undefined;
        // W1-T13354: a selection that starts nothing held the lane for something other than headroom, so it ends the hold.
        const selecting = reason === undefined;
        const decide = (snapshot: { plan: Plan; isMerged: MergedSet }, live: Awaited<ReturnType<typeof prefetchLive>> | undefined,
          closedRows: string | undefined): void => {
          if (revalidateRefillCatalog && readRevokedOpsCatalog(snapshot.plan)) {
            publicRefillFallback = {};
            refillReselectionPlan = refillPublicPlan;
            return;
          }
          let openPrCount: number | undefined;
          try { openPrCount = timing.probe("openPrCount", () => deps.openPrCount?.()); } catch (e) { boardUnreadable = true; throw e; }
          const queueAdmission = timing.probe("readQueueAdmission", () => deps.readQueueAdmission?.());
          const budget = expediteRefill ? laneCount : laneDispatchBudget({ laneCount, wipLimit: opts.wipLimit, openPrCount, queueAdmission,
            openPrBackoff: timing.probe("boardOpenPrCount", openPrBackoff) });
          const flow = enforceBuildShare(Math.max(0, budget - inFlightTasks.size), inFlightTasks.size);
          flowHold = flow.flowHold;
          if (flowHold) {
            reason = flowHold.reason;
            return;
          }
          // An operator's kick takes a free lane ahead of the ordinary choice, as it does at the tick's top.
          const kicked = budget > inFlightTasks.size
            ? kickForRefill(snapshot, expediteRefill !== undefined, shouldRefreshOpsPendingWait(refillOpsPendingHold)) : undefined;
          if (kicked) {
            offered = true;
            refillEligible = [kicked];
            [next, nextSnapshot] = [kicked, snapshot];
            return;
          }
          const runBranchState = runBranchStateFrom(
            runBranchListing, timing.probe("readRunBranchEvidence", readRunBranchEvidence), resumableHandoffs,
            lazyClosedUnmerged(closedRows === undefined ? undefined : () => closedRows),
          );
          const limit = budget > inFlightTasks.size ? laneCount : 0;
          const pass = timing.selectionInputs(snapshot.plan, snapshot.isMerged, limit, {
            ...refillDispatchOpts,
            ...(expediteRefill ? { expeditesOnly: true } : {}),
            ...runBranchDispatchOpts(runBranchState, planOnlyReceiptsThisTick, log, reportedRunBranchReleases),
            readLiveState: liveStateLogged(live),
            dispatchValueContext: timing.probe("buildDispatchValueContext", () => deps.buildDispatchValueContext?.(snapshot.plan, snapshot.isMerged)),
            machineShare: machineShareFor(snapshot.plan, tickMachineShareRows, phaseStarts),
            // Re-read at each refill: a lane that settled since the tick began may have written or spent a receipt.
            resumableTaskIds: new Set(resumableHandoffs.keys()),
            excludeIds: new Set([...(refillDispatchOpts.excludeIds ?? []), ...pendingMergedCredit, ...passIds,
              ...[...refillProposals].map((proposal) => proposal.id)]),
            // W1-T8502: pack the pool disjoint from the occupied lanes too, so a head they block cannot crowd out the rest.
            inFlight: [...inFlightTasks, ...refillProposals],
            // W1-T14654: the pool spans every lane, so the expedite share is read from the lanes this refill may fill.
            expediteLanes: Math.min(budget, flow.budget + inFlightTasks.size, enforcedLaneTarget(inFlightTasks.size, queueAdmission?.wipLimit)),
            onPassedOver: observePassedOver("lane-refill"),
            onDeferredForPriority: (d) => { refillDeferrals.push(d); logPriorityDeferral(d); },
          });
          const selection = captureExpediteFrontier(snapshot.plan, pass.opts, limit);
          const pool = runnableCandidates(snapshot.plan, pass.isMerged, limit, selection.opts);
          pass.finish();
          forgetPassedOver(snapshot.plan, pool);
          refillEligible = selection.eligible;
          refillContext = selection.context;
          const fits = timing.probe("partitionByFileOverlap", () =>
            partitionByFileOverlap([...inFlightTasks, ...refillProposals, ...pool], deps.observedByTask ?? NO_OBSERVED_SCOPE));
          // The same row the tick path writes, for pool tasks only: an occupied lane's own deferral is not a refill's.
          const poolIds = new Set(pool.map((t) => t.id));
          for (const d of fits.serialized) if (poolIds.has(d.task)) log("dispatch.serialized", serializedLedgerPayload(d));
          if (!publicRefillFallback && shouldRefreshOpsPendingWait(refillOpsPendingHold)) {
            const latest = takeRead("plan", () => captureOpsDispatchPlan(refillPublicPlan));
            refillOpsPendingHold = opsPendingHold;
            if (latest.plan !== snapshot.plan) {
              refillReselectionPlan = latest.plan;
              return;
            }
          }
          const waitingForOps = waitForOpsDispatch(refillOpsPendingHold);
          const fitted = fits.dispatch.filter((t) => !inFlightTasks.has(t) && !refillProposals.has(t));
          const candidates = waitingForOps ? fitted.filter(fitsOpsPendingWait) : fitted;
          if (candidates.length < fitted.length) {
            if (candidates.length === 0) reason = "source_pending";
            withheldForOps = restartDecided && !refillClosed
              ? fitted.find(t => !fitsOpsPendingWait(t) && runsAsChild(t)) : fitted.find(t => !fitsOpsPendingWait(t));
          }
          offered = fitted.length > 0;
          if (restartDecided && !refillClosed) {
            next = timing.probe("runsAsChild", () => candidates.find(runsAsChild));
            heldForRestart = !next && candidates.length > 0;
          } else next = candidates[0];
          if (next) nextSnapshot = snapshot;
        };
        const readFailed = (e: unknown, read = failedRead): void => {
          failedRead = read;
          reason = `refill read failed: ${String((e as Error)?.message ?? e)}`;
        };
        // W1-T14233: only a promised closed-PR read makes a refill wait.
        const decideWithClosed = (snapshot: { plan: Plan; isMerged: MergedSet },
          live?: Awaited<ReturnType<typeof prefetchLive>>): void | Promise<void> => {
          const closed = readClosedRowsFor(timing, "lane-refill", runBranchListing, snapshot.plan, snapshot.isMerged);
          if (closed instanceof Promise) return closed.then((rows) => decide(snapshot, live, rows));
          decide(snapshot, live, closed);
        };
        const decideThenConclude = (snapshot: { plan: Plan; isMerged: MergedSet }): Task | undefined | Promise<Task | undefined> => {
          try {
            const decided = decideWithClosed(snapshot);
            if (decided) return decided.then(conclude, (e) => { readFailed(e); return conclude(); });
          } catch (e) { /* the failure is carried as the held reason */ readFailed(e); }
          return conclude();
        };
        const decideLive = (refillPlan: Plan, isMerged: MergedSet): Promise<Task | undefined> =>
          prefetchLive(timing, refillPlan, isMerged).then((live) => decideWithClosed({ plan: refillPlan, isMerged }, live))
            .then(conclude, (e) => { readFailed(e); return conclude(); });
        const conclude = (): Task | undefined | Promise<Task | undefined> => {
          if (refillReselectionPlan) {
            const latest = refillReselectionPlan;
            refillReselectionPlan = undefined;
            return decideFromPlan(latest);
          }
          const review = reviewAfterSelection ? holdReviewPrecedence("lane-refill", [...inFlightTasks, ...refillProposals]) : undefined;
          // A review hold may take precedence over an empty expedite refill, but that selection still
          // represents the WIP-held path and must not erase ordinary build demand.
          if (expediteSelecting && !next) offered = undefined;
          if (!review && (boardUnreadable || (failedRead && !expediteSelecting)) && inFlightTasks.size > 0) {
            if (selecting) interruptHostHeadroom();
            timing.write();
            return grow ? holdGrow(lane, reason!, {}, failedRead) : parkLane(lane, finished!, reason!, phaseAgeMs, failedRead);
          }
          // W1-T6274: the reads above are awaited; a restart, stop or pause decided meanwhile still holds the lane.
          const lateCandidate = next ?? withheldForOps;
          if (lateCandidate) {
            const latched = signalHoldReason() ?? refillClosed ??
              (restartDecided && (grow || !runsAsChild(lateCandidate)) ? "stale code" : undefined) ??
              (timing.probe("checkStop", () => deps.checkStop?.()) ? "stop" : undefined) ??
              (timing.probe("checkPause", () => deps.checkPause?.()) ? "pause" : undefined);
            if (latched !== undefined) {
              reason = `${latched} (decided while the refill read was in flight)`;
              next = undefined;
              withheldForOps = undefined;
            }
          }
          // W1-T15171: every expedite selection that ends with no task (none ready, a failed read, a latched hold) is
          // still held by the WIP hold it asked past, so it holds as that hold does: parked (a grow held) while a
          // sibling builds, and decided again on the next tick; with none in flight, held on the governor.
          if (!review && expediteSelecting && !next && !flowHold) {
            reason = "governor: queue";
            heldForRestart = false;
            if (inFlightTasks.size > 0) {
              interruptHostHeadroom();
              timing.write();
              return grow ? holdGrow(lane, reason) : parkLane(lane, finished!, reason, phaseAgeMs);
            }
          }
          if (review) {
            if (next || withheldForOps) stampBuildDemand();
            [reason, next] = [review.reason, undefined];
          }
          const share = next === undefined ? undefined : holdProductShare("lane-refill", [next]);
          if (share) [reason, next] = [share.reason, undefined];
          // Preserve ordinary build demand after an empty expedite-only selection, including during a review hold.
          if (offered === false && !expediteSelecting) noteBuildDemandSince(undefined);
          timing.write();
          if (!next) {
            if (selecting) interruptHostHeadroom();
            const heldReason = reason ?? (heldForRestart ? "stale code: no candidate runs as a child" : refillDeferrals.length > 0
              ? `priority reservation: ${refillDeferrals.map((d) => `${d.task.id} deferred for waiting ${d.waiting.id}`).join(", ")}`
              : "no disjoint runnable task within the lane budget");
            const heldFields = {
              ...(heldReason === flowHold?.reason ? flowHold : {}),
              ...(reason === "phase bound" ? { phase_age_ms: phaseAgeMs, ...(measuredRefillBound ? { refill_bound_ms: refillBoundMs } : {}) } : {}),
              ...(freshnessAction ? { freshness_action: freshnessAction } : {}),
            };
            if (grow) return holdGrow(lane, heldReason, heldFields);
            // A source-pending wait is temporary: keep a finished lane available while a sibling runs,
            // then re-run this selection on the next dispatch tick or sibling completion. Retiring it
            // here loses the lane even after the source clears or the learned wait expires.
            if (heldReason === "source_pending" && inFlightTasks.size > 0) {
              return parkLane(lane, finished!, heldReason, phaseAgeMs);
            }
            laneParkedFor.delete(lane);
            log("dispatch.lane_refill_held", { lane, finished_task: finished!.id, reason: heldReason, ...heldFields });
            sampleLaneChange();
            return undefined;
          }
          laneParkedFor.delete(lane);
          // A promised refill still crosses the pool's handoff before it actually starts. No
          // attempt/snapshot/overlap slot is committed here. Give concurrent decisions distinct keys.
          const candidate = { ...next };
          refillAdmissions.set(candidate, { snapshot: nextSnapshot!, finishedTaskId: finished?.id ?? null,
            eligible: refillEligible, context: refillContext, ...(grow ? { grow } : {}), ...(finished ? { finished } : {}),
            ...(revalidateRefillCatalog ? { supplementalCatalog: true } : {}),
            ...(expediteRefill ? { expediteLaunchCount: expediteRefill.launchCount } : {}) });
          refillProposals.add(candidate);
          return candidate;
        };
        const decideFromPlan = (selectedPlan?: Plan): Task | undefined | Promise<Task | undefined> => {
          try {
            if (selectedPlan === undefined) refillPublicPlan = plan;
            const pendingBeforeCapture = shouldRefreshOpsPendingWait(opsPendingHold) || shouldRefreshOpsPendingWait(batchOpsPendingHold);
            const refillPlan = selectedPlan ?? (!publicRefillFallback && deps.readOpsTaskDispatch
              ? timing.probe("captureOpsDispatchPlan", () => takeRead("plan", () => captureOpsDispatchPlan(refillPublicPlan).plan)) : refillPublicPlan);
            refillOpsPendingHold = refillPlan === refillPublicPlan ? opsPendingHold : undefined;
            const restored = publicRefillFallback?.isMerged;
            if (restored) return deps.readLiveState ? decideLive(refillPlan, restored)
              : decideThenConclude({ plan: refillPlan, isMerged: restored });
            // W1-T5846: with the async port wired the merged set is read through it, never `refreshMerged`, whose
            // stale-generation fallback (W1-T5762) is a synchronous live read on the event loop. Only a deps
            // object that supplies no async port keeps the synchronous read, and its refill stays synchronous.
            // W1-T14644: drop phases an earlier read left, so the row names only this probe's own.
            deps.takeRefreshMergedPhases?.();
            deps.takeTickReadStages?.();
            // A public cache cannot answer for new ops tasks, and its observations may predate a revoked refill.
            revalidateRefillCatalog = refillPlan !== refillPublicPlan && (selectedPlan !== undefined || pendingBeforeCapture);
            const freshProjection = revalidateRefillCatalog || publicRefillFallback !== undefined;
            const refillRead = freshProjection ? deps.refreshMergedAsync
              : deps.refreshMergedAsync && (deps.refreshMergedForRefill ?? deps.refreshMergedAsync);
            if (refillRead) {
              return timing.probe("refreshMerged", () => takeRead("merged set", () =>
                freshProjection ? refillRead(refillPlan, "catalog-reselection") : refillRead(refillPlan))).then(
                (isMerged) => {
                  timing.noteRefreshMergedPhases(deps.takeRefreshMergedPhases?.());
                  timing.noteTickReadStages(deps.takeTickReadStages?.());
                  if (deps.readLiveState) return decideLive(refillPlan, isMerged);
                  return decideThenConclude({ plan: refillPlan, isMerged });
                },
                (e) => { readFailed(e, "merged set"); return conclude(); },
              );
            }
            const isMerged = timing.probe("refreshMerged", () => takeRead("merged set", () => deps.refreshMerged(refillPlan)));
            timing.noteRefreshMergedPhases(deps.takeRefreshMergedPhases?.());
            timing.noteTickReadStages(deps.takeTickReadStages?.());
            if (deps.readLiveState) return decideLive(refillPlan, isMerged);
            return decideThenConclude({ plan: refillPlan, isMerged });
          } catch (e) {
            // The failure is the reason: a board (W1-T13283), merged-set or plan read (W1-T13422) parks the lane, any other holds it.
            readFailed(e);
          }
          return conclude();
        };
        if (reason !== undefined) return conclude();
        // W1-T7743: the reload is awaited (its git runs off the loop); a deps object with no reloader stays synchronous.
        return deps.reloadPlan ? timing.probe("reloadPlan", reloadPlanBinding)
          .then(() => decideFromPlan(), (e) => { readFailed(e, "plan"); return conclude(); }) : decideFromPlan();
      };
      const runBranchRead = reason === undefined ? readRunBranchesFor(timing, "lane-refill", tickRunBranchListing) : undefined;
      return runBranchRead instanceof Promise ? runBranchRead.then(chooseRefill) : chooseRefill(runBranchRead);
    };
    // W1-T5308: a restart decided while lanes run is read on the dispatch tick; it releases child lanes, never yields one.
    const actOnDispatchFreshness = (freshness: DaemonFreshness): void => {
      settledFreshness = freshness;
      logNotStaleFreshness(freshness);
      if (freshness.stale && decideFreshness(freshness, freshnessLanes()) === "restart") decideRestart(freshness);
      wakeParkedLanes();
    };
    // W1-T13695: 2026-11-18, a pass that read a lane target of 1 at its start ran one lane for two hours while later
    // readings fitted three: a lane the pool never started was never offered again. Each in-flight tick now reads the
    // target once and offers such a lane a task through decideRefill's own choice and admitAtStart's refill checks,
    // never more lanes than that reading. It decides only through the async merged-set read (no sync read on the loop).
    const growsOnTick = laneGovernorMode === "enforce" && laneCount >= 2 && deps.refreshMergedAsync !== undefined;
    let growsDeciding = 0;
    const growIdleLanes = (): void => {
      if (!growsOnTick || inFlightTasks.size === 0) return;
      const target = enforcedLaneTarget(inFlightTasks.size, deps.readQueueAdmission?.()?.wipLimit);
      const idle = poolControl.unstarted?.(laneCount) ?? [];
      // W1-T13354: a lane the pool never started is offered nothing while the target admits none, so no refill decides it.
      // This tick observes the target's headroom hold for it, or ends the hold when the target binds on anything else.
      if (idle.length > 0 && target <= inFlightTasks.size) {
        const gate = laneTargetHeadroom(target, inFlightTasks.size);
        // A pass that is paused, stopping or restarting holds the lane for that, not for the target.
        if (gate === undefined || refillClosed || restartDecided || signalHoldReason() || deps.checkStop?.() || deps.checkPause?.()) {
          interruptHostHeadroom();
        } else if ([...laneParkedFor.values()].every(hold => hold === "lane target")) {
          void observeHostHeadroom(gate, inFlightTasks.size, refillHeadroomWaiting);
        }
      }
      const growNext = (k: number): void => {
        const lane = idle[k];
        if (lane === undefined || inFlightTasks.size + refillProposals.size + growsDeciding >= target) return;
        poolControl.offer?.(lane, () => {
          growsDeciding++;
          return Promise.resolve().then(() => decideRefill(lane, undefined, { target, inFlight: inFlightTasks.size }))
            .catch((reason: unknown) => {
              phaseFaults.push({ phase: "dispatch.lane_grow", reason: reason });
              poolControl.close?.(reason, "dispatch.lane_grow");
              return undefined;
            })
            .finally(() => { growsDeciding--; });
        }, (started) => { if (started) growNext(k + 1); });
      };
      growNext(0);
    };
    const tickReloads = Boolean(checkFreshness || restartCyclePending || (deps.reloadPlan && deps.sweepLight));
    const decideOnDispatchTick = (stage?: TickStepStage): void | Promise<void> => {
      tickLedgerActive = restartCyclePending;
      tickLedger = undefined;
      observeRestartCycle();
      wakeParkedLanes();
      if (inFlightTasks.size === 0) return;
      // A paused pass grows nothing: the grow writes the refill path's own pause hold.
      if (deps.checkPause?.()) return growIdleLanes();
      // W1-T11327: a requested restart releases child lanes and awaits in-process ones, as a decided restart does.
      const leaving = Boolean(restartDecided || deps.checkStop?.());
      const requestedRestart = leaving ? undefined : takeRestartRequest("dispatch_tick");
      if (requestedRestart) decideRestart(requestedRestart);
      // W1-T14584: a cycle can last hours, so a busy one's dispatch tick starts the move janitor too, unless it is
      // paused (above), stopping or restarting; its hold is read fresh against the live plan binding, recording nothing.
      if (!leaving && !restartDecided) startPlanTaskMoveTick(() => freshOpsDispatchHoldReason(plan));
      // The light sweep reads this live binding; admitted workers retain their captured planForBatch.
      // W1-T13695: the grow decides after this tick's restart, freshness and plan reload were read.
      const reload = (): void | Promise<void> => {
        stage?.("plan_reload");
        const reloaded = tickReloads && deps.reloadPlan ? reloadPlanBinding() : undefined;
        return reloaded ? reloaded.then(growIdleLanes) : growIdleLanes();
      };
      if (restartDecided || !checkFreshness) return reload();
      stage?.("freshness_read");
      const read = checkFreshness();
      if (!isPendingFreshness(read)) {
        actOnDispatchFreshness(read);
        return reload();
      }
      // Refresh after the freshness fetch, so a newly observed origin/main also updates review contracts.
      // W1-T18104: the read can outlive the dispatch. Its answer is then unused, and the main loop's next cycle reads
      // freshness and reloads the plan again, so neither a restart nor a plan change is lost.
      return read.then((freshness) => {
        if (inFlightTasks.size === 0) return undefined;
        if (!restartDecided) actOnDispatchFreshness(freshness);
        return reload();
      });
    };
    // W1-T13354: a previous tick's headroom observation settles before this tick decides again, so no observation of the
    // hold is skipped. W1-T17045: it waits for a page being written, never for the history read.
    // W1-T18130: nor for a page being filed ({@link headroomDelivery}).
    const onDispatchTick = tickReloads || growsOnTick ? (stage?: TickStepStage): void | Promise<void> => {
      if (!headroomObservation) return decideOnDispatchTick(stage);
      stage?.("headroom_observation");
      return headroomObservation.then(() => decideOnDispatchTick(stage));
    } : undefined;
    sweepRetrigger.onDispatchTick = onDispatchTick;
    sweepRetrigger.onDispatchTickSkipped = (): void => {
      if (inFlightTasks.size > 0 && !restartDecided && !deps.checkPause?.() && !deps.checkStop?.()) {
        const requestedRestart = takeRestartRequest("dispatch_tick");
        if (requestedRestart) decideRestart(requestedRestart);
      }
      wakeParkedLanes();
    };
    const lanes = { inFlight: 0 };
    sweepRetrigger.lanesInFlight = () => lanes.inFlight;
    const stopTicker = startInFlightTicker(deps, pollIntervalMs, log, "dispatch", diskHeadroomLatch, sweepRetrigger, headroomSampler).stop;
    const pendingFlowBuilds = new Map<string, SweepFlowWorkerClaim>();
    const admitAtStart = (task: Task, lane: number, isRefill: boolean): boolean => {
      const refill = isRefill ? refillAdmissions.get(task) : undefined;
      // W1-T15427: the last admission read before runOne, so a signal during any await before it starts nothing.
      const signalHeld = signalHoldReason();
      if (signalHeld !== undefined) {
        if (!isRefill) {
          log("daemon.admission_held", { surface: "dispatch", control: "SIGNAL", task: task.id, lane, reason: signalHeld });
          return false;
        }
        refillProposals.delete(task);
        log("dispatch.lane_refill_held", { lane, finished_task: refill?.finishedTaskId ?? null, reason: signalHeld });
        sampleLaneChange();
        return false;
      }
      let refillGovernor: QueueGovernorResult | undefined;
      if (isRefill) {
        refillProposals.delete(task);
        // Re-read the governor after asynchronous selection. The launch count rejects any
        // proposal whose ledger read preceded another expedited launch in this pool.
        let expeditedHold: string | undefined;
        if (refill?.expediteLaunchCount !== undefined) {
          let governor = checkDispatchGovernors(deps, dailyCostCeilingUsd);
          if (governor?.kind === "queue" && wipOnlyHold(governor.result) && refill.expediteLaunchCount === expediteLaunchCount) {
            refillGovernor = governor.result;
            governor = checkDispatchGovernors({ ...deps, checkQueueGovernor: () => undefined }, dailyCostCeilingUsd);
          }
          if (governor) expeditedHold = `governor: ${governor.kind}`;
        }
        // Concurrent proposals cannot spend the same task, overlap, max or WIP slot at handoff.
        // A throwing reader/logger is a pool fault, not a success-shaped refusal.
        const budget = refillGovernor ? laneCount : laneDispatchBudget({
          laneCount, wipLimit: opts.wipLimit, openPrCount: deps.openPrCount?.(), queueAdmission: deps.readQueueAdmission?.(),
          openPrBackoff: openPrBackoff(),
        });
        const flowHold = enforceBuildShare(Math.max(0, budget - inFlightTasks.size), inFlightTasks.size).flowHold;
        const reason = refillClosed ??
          (restartDecided && (refill?.grow || !runsAsChild(task)) ? "stale code" : undefined) ??
          (deps.checkStop?.() ? "stop" : undefined) ?? (deps.checkPause?.() ? "pause" : undefined) ??
          (!refill ? "missing refill snapshot" : undefined) ??
          (passIds.has(task.id) ? "already dispatched this phase" : undefined) ??
          (opts.max !== undefined && attempted.length >= opts.max ? "max reached" : undefined) ??
          expeditedHold ??
          (budget <= inFlightTasks.size ? "lane budget" : undefined) ??
          (enforcedLaneTarget(inFlightTasks.size, deps.readQueueAdmission?.()?.wipLimit) <= inFlightTasks.size ? "lane target" : undefined) ??
          // W1-T13695: a grow never starts past the target read at its tick.
          (refill?.grow && refill.grow.target <= inFlightTasks.size ? "lane target" : undefined) ??
          flowHold?.reason ??
          (!partitionByFileOverlap([...inFlightTasks, task], deps.observedByTask ?? NO_OBSERVED_SCOPE).dispatch.includes(task)
            ? "file overlap at start" : undefined);
        if (reason !== undefined) {
          // W1-T15171: a governor reading refused this expedite, and the next tick re-takes it: the lane parks through
          // the pool's readmit, as decideRefill parks a governed refill, never retired while a sibling builds.
          if (reason === expeditedHold && refill?.finished && !refill.grow && inFlightTasks.size > 0) {
            refusedExpedites.set(task, { finished: refill.finished, reason });
            return false;
          }
          log("dispatch.lane_refill_held", {
            lane, finished_task: refill?.finishedTaskId, reason, ...(reason === flowHold?.reason ? flowHold : {}),
          });
          sampleLaneChange();
          return false;
        }
      }
      const rejoin = deps.categorizedRefusalRejoinFor?.(task.id);
      if (rejoin && !rejoin.receiptRecorded) {
        // A corrected refusal's durable RE-OFFER reason precedes run.start. It is not an
        // accepted attempt: only a later real run.start spends this source's opportunity.
        // Avoid writing for an already-held task, then re-read AFTER the fallible receipt.
        const beforeReceipt = checkNewBuildReservation(deps, task);
        if (beforeReceipt) {
          newBuildHeld = true;
          const fields = { task: task.id, lane, ...newBuildReservationPayload(beforeReceipt) };
          if (beforeReceipt.kind === "held") reservedBuilds?.set(task.id, fields);
          log("dispatch.new_build_held", fields);
          if (isRefill) log("dispatch.lane_refill_held", { ...fields, finished_task: refill!.finishedTaskId });
          if (isRefill) sampleLaneChange();
          return false;
        }
        log("dispatch.harness_commit_retry", {
          task_id: task.id,
          original_run_id: rejoin.sourceRunId,
          original_verdict: "no_pr",
          original_refusal: "categorized_worker_refusal",
          refused_contract_revision: rejoin.refusedContractRevision,
          contract_revision: rejoin.contractRevision,
          reason: "categorized refusal contract changed",
          admission_stage: "contract_reoffer",
        });
      }
      const admissionSnapshot = refill === undefined ? planForBatch : refill.snapshot.plan;
      if (!isRefill && publicMergedBeforeRefresh && admissionSnapshot !== publicPlanForBatch) {
        // A revoked supplemental catalog invalidates the whole unstarted first wave, including public picks
        // whose eligibility and packing were decided alongside the ops picks.
        if (!initialPublicFallback && readRevokedOpsCatalog(admissionSnapshot)) {
          initialPublicFallback = deps.restorePublicDispatchProjection?.() || publicMergedBeforeRefresh;
        }
        if (initialPublicFallback) {
          revokedAdmissions.set(task, { grow: { target: laneCount, inFlight: inFlightTasks.size },
            isMerged: initialPublicFallback, initial: true });
          return false;
        }
      } else if (refill?.supplementalCatalog) {
        if (readRevokedOpsCatalog(admissionSnapshot)) {
          revokedAdmissions.set(task, { finished: refill.finished, grow: refill.grow });
          return false;
        }
      } else if (!opsAdmissionStillCurrent(task, admissionSnapshot)) {
        return false;
      }
      const startedAtMs = daemonClock.now();
      // Last admission read: no await or fallible logging between this decision and runOne.
      const reservation = checkNewBuildReservation(deps, task);
      if (reservation) {
        newBuildHeld = true;
        const fields = { task: task.id, lane, ...newBuildReservationPayload(reservation) };
        if (reservation.kind === "held") reservedBuilds?.set(task.id, fields);
        log("dispatch.new_build_held", fields);
        if (isRefill) log("dispatch.lane_refill_held", { ...fields, finished_task: refill!.finishedTaskId });
        if (isRefill) sampleLaneChange();
        return false;
      }
      const flow = claimBuildFlow(inFlightTasks.size);
      if (flow.reason !== undefined) {
        log(isRefill ? "dispatch.lane_refill_held" : "daemon.admission_held", {
          task: task.id, lane, reason: flow.reason, surface: "dispatch",
        });
        return false;
      }
      if (flow.slot !== undefined) pendingFlowBuilds.set(task.id, flow.slot);
      preparedStartTimes.set(task.id, startedAtMs);
      if (refillGovernor) expeditePastWip = { task, governor: refillGovernor };
      return true;
    };
    const kickOf = (taskId: string): DaemonKick | undefined => forcedKick?.taskId === taskId ? forcedKick : refillKicks.get(taskId);
    const onStarted = (task: Task, lane: number, isRefill: boolean): void => {
      const refill = isRefill ? refillAdmissions.get(task) : undefined;
      // Commit ALL accepted-only accounting before any external callback can throw. The pool
      // already owns this worker, so even a failed log/clearKick cannot erase an actual attempt.
      snapshots.push(refill?.snapshot ?? { plan: planForBatch, isMerged });
      passIds.add(task.id);
      inFlightTasks.add(task);
      const startedAtMs = preparedStartTimes.get(task.id) ?? daemonClock.now();
      if (restartDecided) admittedAfterRestart.add(task.id);
      laneStartedAtMs.set(task.id, startedAtMs);
      laneCpuTransition(() => laneCpuBuilds.add(task.id), task.id);
      if (poolControl.occupied?.has(task)) return;
      const expedited = expeditedPicks.get(task.id);
      previousStartExpedited = expeditedPicks.delete(task.id);
      phaseStarts.push({ taskId: task.id, authorClass: task.author_class, atMs: startedAtMs });
      attempted.push(task.id);
      noteTaskStart(task.id);
      noteBootFirstDispatch({ startedAtMs: daemonClock.now(), admitted: admitted.length });
      if (expedited !== undefined) log(EXPEDITED_STEP, { task: task.id, ...expedited });
      const kick = kickOf(task.id);
      if (kick) {
        deps.clearKick?.(task.id, kick.repo);
        if (kick === forcedKick) forcedKick = undefined;
        refillKicks.delete(task.id);
        log("console.kick_dispatched", { task: task.id, origin: kick.origin, ...kickRepoField(kick) });
      }
      if (isRefill && refill?.grow) {
        growHeldFor.delete(lane);
        log("dispatch.lane_grow", { lane, target: refill.grow.target, in_flight: refill.grow.inFlight, task: task.id });
      } else if (isRefill) log("dispatch.lane_refilled", { lane, finished_task: refill!.finishedTaskId, next_task: task.id,
        ...(restartDecided ? { restart_decided: true } : {}) });
      if (isRefill) logDispatchPicks("lane-refill", refill!.eligible, [task], [...inFlightTasks].filter(t => t !== task), refill!.context);
      log("daemon.iteration", { task: task.id, attempted: attempted.length, max: opts.max ?? null, expedited: previousStartExpedited, ...reviewRoomCounts(task, inFlightTasks),
        ...(resumableHandoffs.has(task.id) ? { resumes_handoff: resumableHandoffs.get(task.id)!.branch } : {}) });
      // The first wave is sampled once, by the tick (below): a refill is the lane change.
      if (isRefill) sampleLaneChange();
    };
    const batchChildren = new Map(occupiedChildren);
    const poolControl: LanePoolControl<RunResult, Task> = { occupied: new Map([...occupiedChildren].map(([task, child]) => [task, child.settled])) };
    poolControl.readmit = (task, lane) => {
      const revoked = revokedAdmissions.get(task);
      if (revoked) {
        revokedAdmissions.delete(task);
        const reselect = () => decideRefill(lane, revoked.finished, revoked.grow, undefined, { isMerged: revoked.isMerged });
        if (!revoked.initial) return Promise.resolve().then(reselect);
        const next = initialPublicReadmit.then(reselect);
        // Let the pool admit this replacement and account for its capacity before selecting the next lane.
        initialPublicReadmit = next.then(() => new Promise<void>(resolve => setImmediate(resolve)), () => {});
        return next;
      }
      const refused = refusedExpedites.get(task);
      if (!refused) return undefined;
      refusedExpedites.delete(task);
      return parkLane(lane, refused.finished, refused.reason, daemonClock.now() - dispatchPhaseStartedAtMs);
    };
    let childDrain: Promise<void> | undefined;
    let childDrainDone = false;
    releaseChildren = () => {
      preparedFreshnessExit ??= prepareFreshnessExit(restartDecided!, restartWait.decidedAtMs);
      childDrain ??= preparedFreshnessExit.then(async () => {
        await stopTicker();
        await drainBeforeRestart("daemon.freshness_drain", undefined, undefined, latchDrain?.latchAtMs === restartWait.decidedAtMs
          ? latchDrain.windowDeadlineMs : restartWait.decidedAtMs + sweepWallClockBoundMs);
        childDrainDone = true;
        poolControl.detach?.(outOfProcess);
      }).catch((reason: unknown) => {
        phaseFaults.push({ phase: "freshness_drain", reason: reason });
        childDrainDone = true;
        poolControl.close?.(reason, "freshness_drain");
        poolControl.detach?.(outOfProcess);
      });
    };
    // Only these named phase boundaries are contained. Other logging keeps its existing contract.
    const phaseFaults: Array<{ phase: string; reason: unknown }> = [];
    cycleStage("lanes");
    const admittedWork = runLanePool(admitted, (id, task) => {
      const startedAtMs = preparedStartTimes.get(id)!;
      const kick = kickOf(id);
      let boundRunId: string | undefined;
      const bindRun = (runId: string) => {
        boundRunId = runId;
        if (kick) log("console.kick_dispatched", { task: id, origin: kick.origin, ...kickRepoField(kick), native_run_id: runId });
      };
      // W1-T15171: the admission row precedes the build, and its settlement row follows the lane's end, fulfilled or
      // rejected, so a run refused before run.start or lost after it releases the admission; an open PR stays tracked.
      const expedited = expeditePastWip?.task.id === id ? expeditePastWip : undefined;
      if (expedited) {
        expediteLaunchCount++;
        logExpeditePastWip(expediteDeps.log, task, expedited.governor);
        expeditePastWip = undefined;
      }
      // Launched synchronously, as the pool launches it; a synchronous throw is this lane's rejection, settled too.
      const slot = pendingFlowBuilds.get(id);
      pendingFlowBuilds.delete(id);
      const launched = new Promise<RunResult>((done) => done(slot === undefined ? launchLane() : slot.run(launchLane)));
      const lane = slot === undefined ? launched : launched.finally(slot.release);
      if (expedited) settleExpeditePastWip(id, lane, () => boundRunId);
      return lane;
      // Preserve the current worker-boundary handoff; a reservation never preempts it.
      function launchLane(): Promise<RunResult> { return deps.runOne(id, { onRunCreated: bindRun, restartAwaitsRun, comparisonHold: holdComparisonBuilds(task, inFlightTasks), onChild: (child) => {
        bindRun(child.runId);
        childMode = true;
        children.set(child.runId, { ...child, taskId: id });
        batchChildren.set(task, child);
        pendingChildren.delete(id);
        if (restartDecided) releaseChildren?.();
        if (childDrainDone) poolControl.detach?.(outOfProcess);
      }, onChildPending: (pending) => {
        childMode = true;
        pendingChildren.set(id, { ...pending, sinceMs: daemonClock.now() });
        if (restartDecided) releaseChildren?.();
        if (childDrainDone) poolControl.detach?.(outOfProcess);
      }, mayRunInProcess: (reason) => judgeChildFallback(task, reason) }).then((outcome) => {
        const length = daemonClock.now() - startedAtMs;
        if (length > 0) { runLengths.totalMs += length; runLengths.samples++; measuredRuns.push({ taskId: id, ms: length }); }
        return outcome;
      }); }
    }, refillLane, lanes, admitAtStart, onStarted, poolControl);
    let poolOutcome: LanePoolOutcome<Task, RunResult>;
    // W1-T14684: from the pool's settle to a decided restart's exit, each step's time is named in the exit's phases_ms.
    const settleCursor = { parts: {} as Record<string, number>, markMs: daemonClock.now() };
    const settleParts = settleCursor.parts;
    cycleSettle = settleCursor;
    const settleProcess: Record<string, number> = {};
    const markSettle = (part: string): void => {
      const atMs = daemonClock.now();
      settleParts[part] = (settleParts[part] ?? 0) + Math.max(0, atMs - settleCursor.markMs);
      settleCursor.markMs = atMs;
    };
    try {
      let phase = "dispatch.concurrent_set";
      try {
        const tickStarted = admitted.filter(t => !occupiedChildren.has(t));
        logDispatchPicks("tick", tickEligible, tickStarted, occupiedTasks, tickContext);
        logDispatchFrontier(planForBatch, tickEligible, tickStarted, tickFiltered, tickContext);
        if (dispatchSet.length > 1 && admitted.length > 0) {
          log("dispatch.concurrent_set", { tasks: admitted.map((t) => t.id), lane_count: laneCount });
        }
        phase = "dispatch.sample_idle_lane";
        sampleIdleLane(lanes.inFlight, true, dispatchSet.length);
        phase = "dispatch.repository_maintenance";
        scheduleRepositoryMaintenance(true, () => lanes.inFlight);
      } catch (reason) {
        phaseFaults.push({ phase, reason });
        // Retire proposals immediately, while keeping every actual worker and its handlers.
        poolControl.close!(reason, phase);
      } finally {
        // Even a phase-level logging failure cannot abandon promises the pool already owns.
        poolOutcome = await held("admitted_work", admittedWork);
        scanHeadroomRecovery();
        cycleStage("settle");
        settleCursor.markMs = daemonClock.now();
        // W1-T11129: the pool's last lane, and any a fault or detach retired, never reaches refillLane: close its interval.
        // Never throws: readLaneCpu reads an unreadable or throwing counter as unread, and the rest is pure.
        laneCpuTransition(() => { for (const task of admitted) laneCpuBuilds.delete(task.id); });
        // W1-T9089: the lanes phase is the wait from a mid-phase decision until the pool settled or detached its children.
        if (restartDecided) freshnessPhases.lanes = Math.max(0, daemonClock.now() - restartWait.decidedAtMs);
        // W1-T10000: the pool released every run waiting for its child's admission; the restart abandons each wait.
        const abandoning = [...pendingChildren.values()];
        pendingChildren.clear();
        await held("abort_abandoning", Promise.allSettled(abandoning.map((pending) => pending.abort())));
        markSettle("abandon_pending");
      }
      try { log("dispatch.settled_set", settledSetPayload(admitted, poolOutcome.settled, laneCount)); }
      catch (reason) { phaseFaults.push({ phase: "dispatch.settled_set", reason: reason }); }
    } finally {
      repositoryMaintenanceQueueBusy = false;
      await held("stop_ticker", stopTicker());
      markSettle("stop_ticker");
    }
    const reporting = createSettlementReporting();
    try {
    const settled = poolOutcome.settled;
    // W1-T14788: after a decided restart the judging is the successor's. Its selection re-signals every task whose
    // ledger-read predicate holds; awaited here it held a hand-over's promote marker 542 s (2026-11-25).
    if (restartDecided) leaveLifetimePressureToSuccessor();
    else flushLifetimePressure();
    markSettle("lifetime_pressure");
    if (!childMode || !restartDecided) restartInterphaseReviewClock();
    if (admitted.length === 0 && newBuildHeld && poolOutcome.fault === undefined && phaseFaults.length === 0) {
      // Persistent hold is an in-process, paced NEW-build deferral, never a failure/STOP.
      // A new tick owns a new clock. Retire this one before continuing, preserving
      // any event wake instead of leaving its runner live after the hold releases.
      const heldClockStopped = await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      markSettle("interphase_stop");
      if (heldClockStopped) continue;
      ticks++;
      sampleIdleLane(0, true, dispatchSet.length);
      if (reservedBuilds?.size && dispatchSet.every(task => reservedBuilds.has(task.id))) {
        await held("host_headroom_observation", observeHostHeadroom(
          { reason: "dispatch.new_build_held", evidence: reservedBuilds.values().next().value! }, 0, () => dispatchSet.length));
      }
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(pollIntervalMs));
      markSettle("new_build_hold");
      continue;
    }
    // Lanes are back to empty here; whatever holds them empty from now on is named by the next tick's sample,
    // and an interval nothing names is reported as unknown rather than absorbed.
    resetIdleLaneTick();
    try { sampleIdleLane(0, false); }
    catch (reason) { phaseFaults.push({ phase: "dispatch.sample_idle_lane", reason: reason }); }

    // Classify every lane's settlement before this tick decides anything, mirroring `runDrainLanes`.
    // A positively transient gh transport failure and a spawn-infra failure degrade into their bounded
    // backoffs; every other throw stays fatal. A normal settlement enters the existing block reasoning.
    let fatalError: { taskId: string; message: string } | undefined;
    let spawnInfraSeenThisTick = false;
    let dispatchTransportSeenThisTick = false;
    const toProcess: Array<{ task: Task; result: RunResult; snapshot: (typeof snapshots)[number] }> = [];
    const classifyRejection = async (t: Task, err: unknown, phase?: NonNullable<typeof poolOutcome.fault>["phase"]): Promise<{ taskId: string; message: string } | undefined> => {
        // Only reporting throws are contained; the original classification still governs.
        if (err instanceof TaskAdmissionError) {
          invalidatedAdmissionsThisRun.add(t.id);
          const rawReason = String(err.message).replace(/[\r\n\t]+/g, " ");
          const reason = rawReason.length <= 240 ? rawReason : `${rawReason.slice(0, 239)}…`;
          reporting.report("daemon.admission_stood_down", { task: t.id, reason });
          return;
        }
        // W1-T10001: an outside kill took the child, not the contract; it ends this lane only and the pass goes on.
        const outsideKill = runChildOutsideKill(err);
        if (outsideKill !== undefined) {
          reporting.report("daemon.lane_lost", { task: t.id, loss: outsideKill, reason: String((err as Error).message).slice(0, 240) });
          return;
        }
        const transientTransport = transientGhDispatchFailure(err);
        const spawnInfra = isSpawnInfraBlocked(err);
        // W1-T4466: a failed GitHub READ inside one lane ends only that lane — named and logged,
        // the PASS continues — instead of reaching `fatalError` below. Checked only once transient/
        // spawn-infra are ruled out, so it never shadows their own richer handling (backoff,
        // escalation) — e.g. the SAME check-runs endpoint failing on a RATE LIMIT still takes the
        // transient path's bounded backoff, not this one. Scoped to the KNOWN read endpoints the
        // rationale's two pass-ending errors actually named (`commits/<sha>/check-runs`,
        // `commits/<sha>/status`) rather than "no --method", which would also swallow the bare
        // `gh api repos/.../pulls` auth/rate-limit fixtures the fatal path already covers
        // (test/daemon.test.ts "W1-T3165 ... remain fatal"). A WRITE failure — a create, a merge, a
        // comment — keeps today's fatal behaviour unchanged (design iii).
        const ghRead = !spawnInfra && transientTransport === undefined ? ghLaneReadFailure(err) : undefined;
        // W1-T5344: ONE TASK'S DELIVERY FAILURE ENDS ITS LANE, NOT THE DAEMON. A spawned command's
        // `Command failed: ` (a pre-push or commit-hook refusal, a PR-create 422 — the shape
        // PER_TASK_FAILURE_RE already called per-task at exit) or a PrOpenRefusedError ended the whole
        // process: 53 avoidable boots in 8 days, the same task re-dispatched by each next boot. Checked
        // after the transient/spawn-infra/read arms so it never shadows their richer handling; an
        // unprefixed throw (rmd's own TypeError) still reaches `fatalError` and still exits 1, unless the run recorded its
        // own failed ending before it threw (W1-T18038): then one task failed, and the daemon keeps running.
        const delivery =
          !spawnInfra && transientTransport === undefined && ghRead === undefined ? laneDeliveryFailure(err) : undefined;
        const parkLane = (failureClass: string, firstLine: string, extra: Record<string, unknown> = {}): void => {
          const prior = laneDeliveryParks.get(t.id);
          const revision = preDispatchContractRevision(t);
          const consecutive = prior !== undefined && prior.revision === revision ? prior.consecutive + 1 : 1;
          const backoffMs = laneDeliveryBackoffMs(consecutive);
          const parkedUntilMs = daemonClock.now() + backoffMs;
          laneDeliveryParks.set(t.id, { consecutive, parkedUntilMs, revision });
          reporting.report("daemon.lane_failed", {
            task: t.id,
            class: failureClass,
            error: firstLine,
            consecutive,
            backoff_ms: backoffMs,
            parked_until_ms: parkedUntilMs,
            revision,
            ...extra,
          });
        };
        if (delivery !== undefined) {
          parkLane(delivery.failureClass, delivery.firstLine);
          return;
        }
        // W1-T9680: one lane's credential refusal stops the daemon only when the fleet credential probe agrees.
        const credential =
          !spawnInfra && transientTransport === undefined && ghRead === undefined ? laneCredentialRefusal(err) : undefined;
        if (credential !== undefined) {
          const probe = await fleetCredentialFor(err as object);
          if (probe.state === "alive") {
            parkLane("push_credential_missing", credential.firstLine, { stderr: credential.stderr, fleet_credential: probe.state });
            return;
          }
          const message = String((err as Error)?.message ?? err);
          const named = `${message}\nfleet credential probe: ${probe.state} (${probe.detail})`;
          return { taskId: t.id, message: phase ? `${phase}: ${named}` : named };
        }
        if (!spawnInfra && transientTransport === undefined && ghRead === undefined) {
          // First observed wins the summary detail, mirroring `runDrainLanes`' identical choice. Every other
          // already-settled lane is still classified and processed before this tick returns.
          const message = String((err as Error)?.message ?? err);
          return { taskId: t.id, message: phase ? `${phase}: ${message}` : message };
        }
        if (ghRead !== undefined) {
          reporting.report("daemon.gh_read_failed", { task: t.id, error: ghRead.detail });
          return;
        }
        if (transientTransport !== undefined) {
          dispatchTransportSeenThisTick = true;
          reporting.report("daemon.dispatch_transport_deferred", {
            task: t.id,
            consecutive: consecutiveDispatchTransportFailures + 1,
            error: transientTransport.detail,
          });
          return;
        }
        // Degrade, do not die: a spawn-infrastructure failure is never a fatal crash. The pre-fix shape was
        // error, process exit, supervisor restart, the identical failure again — five consecutive polls, zero
        // escalations, zero backoff. Escalate once per distinct cause, and count once per TICK rather than per
        // lane, so a batch where two lanes hit the same outage backs off like one bad tick (W1-T113 part iii).
        spawnInfraSeenThisTick = true;
        const reason = (err as Error).message;
        reporting.report("daemon.spawn_infra_blocked", { task: t.id, reason, consecutive: consecutiveSpawnInfraFailures + 1 });
        if (!toolchainEscalated.has(reason)) {
          toolchainEscalated.add(reason);
          try {
            await deps.onSpawnInfraBlocked?.({ task: t, reason });
          } catch (escErr) {
            reporting.report("daemon.escalation.failed", { task: t.id, error: String((escErr as Error)?.message ?? escErr) });
          }
        }
    };
    for (let i = 0; i < admitted.length; i++) {
      const t = admitted[i];
      const outcome = settled[i];
      if (!outcome) continue; // A detached child still owns its run, with no fabricated settlement.
      const child = batchChildren.get(t);
      if (child) children.delete(child.runId);
      if (outcome.status === "rejected") {
        const failure = await held("classify_rejection", classifyRejection(t, outcome.reason));
        batchChildren.get(t)?.acknowledge?.(outcome);
        fatalError ??= failure;
        continue;
      }
      const result = outcome.value;
      costUsd += result.costUsd;
      laneDeliveryParks.delete(t.id); // W1-T5344: a settled run ends this task's delivery-failure streak
      toProcess.push({ task: t, result, snapshot: snapshots[i] });
    }
    markSettle("classify");
    if (poolOutcome.fault !== undefined) {
      const { task, lane, phase, reason } = poolOutcome.fault;
      try { log("dispatch.pool_failed", { task: task.id, lane, phase, error: String((reason as Error)?.message ?? reason) }); }
      catch (logReason) { phaseFaults.push({ phase: "dispatch.pool_failed", reason: logReason }); }
      // No synthetic task/settlement/attempt: only the original fault enters caller classification.
      const failure = await held("classify_rejection", classifyRejection(task, reason, phase));
      fatalError ??= failure;
    }

    if (fatalError && poolOutcome.fault === undefined && phaseFaults.length === 0 && reporting.faults.length === 0) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      return held("summary", summary("error", `${fatalError.taskId}: ${fatalError.message}`, reporting));
    }

    // A successful lane — including one returning a non-spawn-infra blocked verdict — clears the backoff
    // streak, exactly as the lone dispatch always did.
    if (toProcess.length > 0) {
      consecutiveSpawnInfraFailures = 0;
      consecutiveDispatchTransportFailures = 0;
    }

    // Block reasoning, per lane. Every genuine blocker is parked only after all admitted siblings
    // settle, so one blocked subtree can neither abort useful work already in flight nor restart the
    // persistent scheduler. A library caller that omitted the ownership projection cannot safely
    // reconcile a park, so it retains the defensive terminal result; the real daemon wiring always
    // supplies `isOpenPr` from the same status projection as `refreshMerged`.
    let blockedDetail: string | undefined;
    // Updated alongside block reasoning, never inside it — a pure additional observation over the same per-lane loop.
    // Lane order is the settlement order fixed above, so a batch is walked deterministically (W1-T2517).
    let apiWindowHoldMs = 0;
    for (const { task, result, snapshot } of toProcess) {
      const apiWindowDisposition = reasonAboutApiWindow(apiWindowHoldState, task.id, result.verdict, pollIntervalMs, maxApiWindowHoldMs);
      apiWindowHoldState = apiWindowDisposition.state;
      apiWindowHoldMs = apiWindowDisposition.holdMs;
      const processStartedAtMs = settleCursor.markMs;
      const outcome = await held("process_dispatch_result", processDispatchResult(snapshot.plan, task, result, snapshot.isMerged, reporting.report));
      markSettle("process");
      settleProcess[task.id] = (settleProcess[task.id] ?? 0) + Math.max(0, settleCursor.markMs - processStartedAtMs);
      batchChildren.get(task)?.acknowledge?.({ status: "fulfilled", value: result });
      if (outcome.kind === "genuine_blocker") {
        if (deps.isOpenPr === undefined || deps.isCreditIndeterminate === undefined) {
          blockedDetail ??= outcome.detail;
        } else {
          parkedBlockers.set(task.id, { prUrl: result.prUrl, dependents: outcome.dependents });
          reporting.report("daemon.block.parked", {
            task: task.id,
            verdict: result.verdict,
            pr_url: result.prUrl,
            dependent_count: outcome.dependents.length,
            dependents: outcome.dependents,
          });
        }
      }
    }
    await held("settle_claim_stall", settleClaimStall());
    markSettle("claim_stall");
    reporting.faults.push(...detachedReportingFaults.splice(0));
    if (fatalError || phaseFaults.length > 0 || reporting.faults.length > 0) {
      // A pool fault closes starts, but genuine workers still earn their result/cost/merge credit.
      // Preserve original classification/detail; named logging faults remain separate secondary facts.
      const detail = [
        ...(fatalError ? [`${fatalError.taskId}: ${fatalError.message}`] : []),
        ...phaseFaults.map(({ phase, reason }) => `${phase}: ${String((reason as Error)?.message ?? reason)}`),
      ].join("; ");
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      return held("summary", summary("error", detail, reporting));
    }
    if (blockedDetail !== undefined) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      return held("summary", summary("blocked", blockedDetail, reporting));
    }

    if (signalStop) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      return held("summary", summary("stopped", undefined, reporting));
    }
    if (restartDecided && !deps.checkStop?.() && !deps.checkPause?.()) {
      await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      markSettle("interphase_stop");
      freshnessPhases.settle = { ...settleParts, process_by_task: { ...settleProcess } };
      return held("stop_for_freshness", stopForFreshness(restartDecided, restartWait.decidedAtMs));
    }
    setIdleLaneFreshnessDrain(false);
    withdrawDecidedRestart();

    if (apiWindowHoldMs > 0) {
      // Consecutive different-task transient refusals at or above the floor: hold dispatch rather than let
      // the next tick pay another full spawn to rediscover the identical closed window. Visible by design —
      // never a silent idle — so one row names the reason, the streak and the instant dispatch resumes.
      ticks++;
      const resumesAtMs = daemonClock.now() + apiWindowHoldMs;
      log("daemon.api_window_hold", {
        tick: ticks,
        hold_ms: apiWindowHoldMs,
        consecutive_different_tasks: apiWindowHoldState.streak,
        reason: "consecutive blocked_transient refusals across different tasks — the API usage window looks closed; holding dispatch instead of re-discovering it per task",
        resumes_at: new Date(resumesAtMs).toISOString(),
      });
      const apiWindowClockStopped = await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      markSettle("interphase_stop");
      if (apiWindowClockStopped) continue;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(apiWindowHoldMs));
      markSettle("api_window_hold");
    }

    if (spawnInfraSeenThisTick && toProcess.length === 0) {
      // The whole tick was spawn-infra trouble and nothing else progressed, so back off exactly as the lone
      // dispatch always did. A tick that mixes spawn-infra with real progress does not back off: the
      // toolchain evidently still works for at least one lane.
      ticks++;
      consecutiveSpawnInfraFailures++;
      const backoffMs = Math.min(pollIntervalMs * 2 ** (consecutiveSpawnInfraFailures - 1), maxSpawnInfraBackoffMs);
      log("daemon.spawn_infra_backoff", { tick: ticks, backoff_ms: backoffMs, consecutive: consecutiveSpawnInfraFailures });
      const spawnInfraClockStopped = await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      markSettle("interphase_stop");
      if (spawnInfraClockStopped) continue;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(backoffMs));
      markSettle("spawn_infra_backoff");
    }

    if (dispatchTransportSeenThisTick && !spawnInfraSeenThisTick && toProcess.length === 0) {
      ticks++;
      consecutiveDispatchTransportFailures++;
      const backoffMs = Math.min(
        pollIntervalMs * 2 ** (consecutiveDispatchTransportFailures - 1),
        maxApiWindowHoldMs,
      );
      log("daemon.dispatch_transport_backoff", {
        tick: ticks,
        backoff_ms: backoffMs,
        consecutive: consecutiveDispatchTransportFailures,
        reason: "transient gh transport refusal after worker dispatch — holding in process",
      });
      const transportClockStopped = await held("stop_interphase_review_clock", stopInterphaseReviewClock());
      markSettle("interphase_stop");
      if (transportClockStopped) continue;
      await held("sleep_until_sweep_wake", sleepUntilSweepWake(backoffMs));
      markSettle("dispatch_transport_backoff");
    }

    await held("stop_interphase_review_clock", stopInterphaseReviewClock());
    markSettle("interphase_stop");
    } catch (reason) {
      // Semantic failures still propagate after independently attempting both owned finalizers.
      const cleanupFaults: unknown[] = [];
      try { await held("stop_interphase_review_clock", stopInterphaseReviewClock()); }
      catch (cleanupReason) { /* Caller receives the original failure plus this named cleanup failure. */ cleanupFaults.push(cleanupReason); }
      try { await held("close_owned_services", closeOwnedServices(reporting.report)); }
      catch (cleanupReason) { /* Caller receives the original failure plus this named cleanup failure. */ cleanupFaults.push(cleanupReason); }
      livenessPulse?.stop();
      if (cleanupFaults.length) throw new AggregateError([reason, ...cleanupFaults], "post-settlement reconciliation and cleanup failed");
      throw reason;
    }
  }
}

// ── crash recovery (W1-T12c) ────────────────────────────────────────────────
//
// A daemon killed mid-task can leave an orphaned local run behind: a git worktree and its run branch
// that no live process owns any more. Discovering that debris is the CLI wiring's job; this pure
// module only reasons about the parsed result. The one question it must answer per orphan is whether
// GitHub knows about work this task already did, because a dead local process is not authoritative
// and re-running blindly would spawn a second worker on an open PR. Forensics: docs/forensics/daemon.md.

/** A local run a crashed process left behind, as found by the CLI wiring's worktree walk and parsed
 *  by {@link parseOrphanedBranch}. */
export interface OrphanedRun {
  taskId: string;
  runId: string;
  branch: string;
  worktreePath: string;
}

/** `resume`: GitHub already has a live PR for this task — do not respawn. `clean`: no surviving GitHub artifact (or
 * the task is already merged) — the local worktree/branch is stale debris, safe to discard. */
export type RecoveryAction = "resume" | "clean";

export interface RecoveredTask extends OrphanedRun {
  action: RecoveryAction;
  detail: string;
  prUrl?: string;
}

/** Parse a run branch name back into its task and run id. Splits at the LAST hyphen, because task ids
 *  may themselves contain hyphens, and only accepts the split when the trailing segment is all digits.
 *  Anything else — a retro or review run's branch, which is not task-scoped — returns null. */
export function parseOrphanedBranch(branch: string, worktreePath: string): OrphanedRun | null {
  if (!branch.startsWith("run-")) return null;
  const rest = branch.slice("run-".length);
  const i = rest.lastIndexOf("-");
  if (i <= 0 || i === rest.length - 1) return null;
  const taskId = rest.slice(0, i);
  const epochMs = rest.slice(i + 1);
  if (!/^\d+$/.test(epochMs)) return null;
  if (taskId === "RETRO" || /^review-PR\d+$/.test(taskId)) return null; // not task-scoped
  return { taskId, runId: `${taskId}-${epochMs}`, branch, worktreePath };
}

/** Reconstruct one orphan's fate from its task's GitHub-derived projection, mapping it onto a recovery
 *  verb. An open PR means resume: GitHub, not the dead local process, is the task's true state, and the
 *  worktree is left untouched because it is the tree behind that PR. Merged, closed without merging, or
 *  no evidence at all means clean, and an unmerged task is left for the next tick. Forensics: docs/forensics/daemon.md. */
export function reconstructOrphan(
  orphan: OrphanedRun,
  deriveTaskStatus: (taskId: string) => StatusProjection,
): RecoveredTask {
  const projection = deriveTaskStatus(orphan.taskId);
  // A running status no longer implies a PR exists: the projection also reports it for a ledger-in- flight run that
  // has not opened a PR yet. Only an actual open PR is resumable. The guard is a no-op for every pre-existing running
  // case, which always carried a URL, and correctly falls through to clean for the new no-PR-yet case (W1-T155).
  if (projection.status === "running" && projection.prUrl) {
    return {
      ...orphan,
      action: "resume",
      prUrl: projection.prUrl,
      detail: `${orphan.taskId}: an open PR already exists (${projection.prUrl}) — resuming from GitHub state, not respawning`,
    };
  }
  const why = projection.merged
    ? `already merged (${projection.prUrl})`
    : projection.status === "blocked"
      ? `its PR was closed without merging (${projection.prUrl})`
      : "no surviving GitHub artifact — the crash happened before a PR existed";
  return {
    ...orphan,
    action: "clean",
    prUrl: projection.prUrl,
    detail: `${orphan.taskId}: ${why} — orphaned worktree/branch is stale debris, safe to discard`,
  };
}

/**
 * W1-T10799 — A MANAGED TARGET WITH NO DAEMON OF ITS OWN runs its one reviewed frontier task as ONE bounded
 * job the CORE daemon owns. The narrow exception to {@link taskTargetsRepo}'s single-target guard: one job, one
 * task, one lane, ended at that one dispatch's terminal verdict. It never makes the daemon a multi-repo
 * scheduler, and it reuses the maintained drain, so every admission gate the drain applies still decides.
 *
 * PURE: every read and write is a seam the caller wires (the durable record, the registry, the plan sync, the
 * dispatch claim, the drain's own deps), so this module keeps its no-filesystem contract.
 */
export interface BoundedTargetJobKick { taskId: string; origin: string; repo: string }
export interface BoundedTargetJobPorts {
  readJob: (origin: string) => TargetJobRead;
  writeJob: (record: TargetJobRecord) => void;
  admit: (repo: string) => TargetJobAdmission;
  /** The target clone's plan, synced from origin/main through the existing plan-sync refusal. */
  syncPlan: (owner: string, repo: string) => Promise<{ plan: Plan } | { error: string }>;
  /** Whether the target's dispatch claim for the task is held; `undefined` is an unreadable remote, never "free". */
  claimHeld: (taskId: string, repo: string) => Promise<boolean | undefined>;
  /** The native receipts the CORE ledger holds for this job's origin (`readTargetExecution`). */
  execution: (record: TargetJobRecord) => { state: string };
  /** The maintained drain. `onDispatch` runs immediately before the drain's one `runOne` and may throw to refuse it. */
  drain: (plan: Plan, opts: DrainOpts, onDispatch: () => void) => Promise<DrainSummary>;
  clearKick: (taskId: string, repo: string) => void;
  log: (step: string, extra?: Record<string, unknown>) => void;
  nowIso: () => string;
}
/** `ended`/`refused` close the job and its marker; `held` and `resumed` keep both for a later tick. */
export type BoundedTargetJobOutcome =
  | { state: "ended" | "refused"; reason: string; replayed: boolean }
  | { state: "held" | "resumed"; reason: string };

/** W1-T14576: the shortest gap between two `target_job.capacity_deferred` rows for one waiting job. */
export const TARGET_JOB_DEFERRAL_LOG_INTERVAL_MS = 60_000;

/** The drain stop reasons that mean the core daemon's own governors declined, not that the task is unrunnable. */
const CAPACITY_STOPS: ReadonlySet<StopReason> = new Set<StopReason>([
  "headroom_exhausted", "headroom_degraded", "cost_governor_deferred", "queue_governor_deferred", "memory_governor_deferred",
  "quiet_hours_deferred", "new_build_deferred", "wip_deferred", "stopped", "paused",
]);

export async function runBoundedTargetJob(kick: BoundedTargetJobKick, deps: BoundedTargetJobPorts, baseOpts: DrainOpts = {}): Promise<BoundedTargetJobOutcome> {
  const { taskId, origin, repo } = kick;
  const fields = { task: taskId, origin, repo };
  const base = (status: TargetJobStatus, prior?: TargetJobRecord, extra: Partial<TargetJobRecord> = {}): TargetJobRecord =>
    ({ origin, taskId, repo, attempts: prior?.attempts ?? 0, ...extra, status, updatedAt: deps.nowIso() });
  const held = (reason: string, step = "target_job.held"): BoundedTargetJobOutcome => { deps.log(step, { ...fields, reason }); return { state: "held", reason }; };
  const close = (record: TargetJobRecord, reason: string, replayed: boolean): BoundedTargetJobOutcome => {
    if (!replayed) deps.writeJob({ ...record, reason });
    deps.clearKick(taskId, repo);
    return { state: record.status as "ended" | "refused", reason, replayed };
  };
  const refuse = (prior: TargetJobRecord | undefined, reason: string): BoundedTargetJobOutcome => {
    deps.log("console.kick_refused", { ...fields, reason });
    return close(base("refused", prior), reason, false);
  };

  const read = deps.readJob(origin);
  if (read.state === "unreadable") return held("job record unreadable", "target_job.unknown");
  const prior = read.state === "found" ? read.record : undefined;
  if (prior && (prior.taskId !== taskId || prior.repo.toLowerCase() !== repo.toLowerCase())) return held("job identity conflicts with request", "target_job.unknown");
  // A closed job is reported, never re-run: the same origin never spends twice.
  if (prior && (prior.status === "ended" || prior.status === "refused")) {
    deps.log("target_job.replayed", { ...fields, status: prior.status });
    return close(prior, prior.reason ?? prior.status, true);
  }

  const admission = deps.admit(repo);
  if (admission.state === "unreadable") return held("registry or managed set unreadable", "target_job.unknown");
  if (admission.state === "not_enrolled") return refuse(prior, "target is not an enrolled managed repository");
  if (admission.state === "own_instance") return refuse(prior, `${admission.instance} drives this repository; its own kick path owns the task`);
  if (prior?.owner && prior.owner.toLowerCase() !== admission.owner.toLowerCase()) return held("verified target owner changed", "target_job.unknown");

  if (prior?.status === "admitted") {
    // A restart or a lost response: recover from the durable record, the native receipts and the dispatch claim.
    const seen = deps.execution(prior);
    if (seen.state === "ended") return close({ ...prior, status: "ended", updatedAt: deps.nowIso() }, "terminal verdict recorded", false);
    const claim = await deps.claimHeld(taskId, repo);
    if (seen.state === "unknown") return held("native execution receipts unreadable", "target_job.unknown");
    if (claim !== false || seen.state === "running") {
      if (prior.reason !== "resumed") {
        // `updatedAt` stays the dispatch time: the native receipts are correlated from it.
        deps.writeJob({ ...prior, reason: "resumed" });
        deps.log("target_job.resumed", { ...fields, claim: claim === undefined ? "unknown" : "held", execution: seen.state });
      }
      return { state: "resumed", reason: `dispatch already landed (${seen.state})` };
    }
    return held(`previous dispatch unresolved (${seen.state}); claim absent`, "target_job.unknown");
  }

  const synced = await deps.syncPlan(admission.owner, repo);
  if ("error" in synced) return held(`target plan not synced: ${synced.error}`, "target_job.plan_unreadable");
  const task = synced.plan.tasks.find((t) => t.id === taskId);
  if (!task) return refuse(prior, "unknown task id");
  if (task.repo.toLowerCase() !== repo.toLowerCase()) return refuse(prior, "task repository conflicts with verified target");
  const identity = { owner: admission.owner, planRevision: planSha(synced.plan.tasks) };
  // W1-T14576: the target's dispatch claim is the one its own instance takes too. A held claim means another runner owns
  // the task, so this job closes rather than spending beside it; an unreadable claim is never free. Run-task's atomic
  // claim reservation still refuses a race that starts after this read.
  const claim = await deps.claimHeld(taskId, repo);
  if (claim === undefined) return held("dispatch claim unreadable", "target_job.unknown");
  if (claim) return refuse(prior, `${taskId} is already claimed on ${repo}; the claim's runner owns the task`);

  // One task, depth 1, max 1, one lane: the job can never re-enter the target plan's other tasks.
  const opts = applyCuratedSelection({ ...baseOpts, laneCount: 1, wipLimit: 1 }, { taskIds: [taskId], depth: 1 });
  let dispatched = false;
  let summary: DrainSummary;
  try {
    summary = await deps.drain(synced.plan, opts, () => {
      // Durable BEFORE the spend, and the receipt only when the drain really starts the run.
      if (dispatched) throw new Error("bounded job already dispatched");
      deps.writeJob(base("admitted", prior, { ...identity, attempts: (prior?.attempts ?? 0) + 1 }));
      dispatched = true;
      deps.log("console.kick_dispatched", fields);
    });
  } catch (error) {
    // A drain that threw is a failed read of the world, never a terminal verdict: the job stays open and its marker stays.
    return held(`drain failed${dispatched ? " after dispatch" : ""}: ${String((error as Error)?.message ?? error)}`, "target_job.error");
  }
  if (dispatched) {
    if (summary.stopReason === "error") return held("dispatch outcome unresolved", "target_job.unknown");
    const dispatchedJob = deps.readJob(origin);
    if (dispatchedJob.state !== "found") return held("dispatched job record unreadable", "target_job.unknown");
    deps.log("target_job.ended", { ...fields, stop_reason: summary.stopReason });
    return close({ ...dispatchedJob.record, status: "ended", updatedAt: deps.nowIso(), stopReason: summary.stopReason }, summary.stopReason, false);
  }
  if (CAPACITY_STOPS.has(summary.stopReason) || summary.stopReason === "error") {
    return held(`${summary.stopReason}${summary.stopDetail ? `: ${summary.stopDetail}` : ""}`, "target_job.capacity_deferred");
  }
  return refuse(prior, `drain found the task not runnable (${summary.stopReason})`);
}
