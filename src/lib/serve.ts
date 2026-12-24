import { readDaemonMemoryPolicy, recordChildHeapGrowingPercent } from "./daemon-memory-policy.js";
import { buildImprovementThreadRoutes } from "./improvement-thread.js";
import { buildEscalationConversationRoute, createEscalationConversationReader } from "./escalation-conversation.js";
import { boardFlagsOf, boardFlagsOfNow, buildEscalationConversationIndexRoute, createEscalationConversationIndexReader, keepLastFlags, type EscalationIndexBoard } from "./escalation-conversation-index.js";
/**
 * `rmd serve` assembler: route builders, GET / shell, port resolution and token persistence
 * (W1-T139, MASTER-PLAN §7/§7B). Reuse service.ts, board.ts, panel-actions.ts and panel-graph.ts
 * builders; do not duplicate their business logic.
 *
 * Two roots, one `PanelActionDeps` shape: {@link buildServeRoutes} must split them.
 * - `fleetControlRoot` = config.root (default ~/Remudero): pause/resume/stop/quiet-hours/
 *   approve-manual must agree with fleet-control.ts and run-task.ts's daemonCommand on
 *   `<root>/state/{STOP,PAUSE}`, or the daemon never sees panel STOP flags.
 * - `questionsRoot` = repoRoot (checkout): answer-question's `appendQuestionAnswer` (worker.ts)
 *   must agree with run-task.ts's `appendQuestion` on `<root>/plan/questions.ndjson`, or answers
 *   land where nothing reads them (panel-actions.ts: "THE ANSWER FLOWS TO THE ARCHITECT").
 * Both instances share `ledgerPath` under config.root for all panel.* and daemon.* rows.
 */

import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { promises as fsPromises } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import { createOrReadPublished, HEX_SECRET_RE, InvalidSecretFileError } from "./fs-race-safe.js";
import { readOperatorGithubLogins } from "./operator-github-logins.js";
import { captureInstanceRegistryRuntimeProjection, InstanceRegistryRuntimeError,
  readSelectedInstanceRegistry, type RegistrySelectionInput, type RegistryFileIO } from "./instance-registry-selection.js";
import { createSelectedRegistryObserver, observeSelectedRegistry, type SelectedRegistryConsumerOptions, type SelectedRegistryObserver, type RegistryConsumerTarget } from "./selected-registry-consumers.js";
import {
  assertWriteTiersComplete,
  createConfirmNonceStore,
  createService,
  makeConfirmNonceRoute,
  type ConfirmNonceStore,
  type Method,
  type Route,
  type Scope,
  cloudflareAccessIdentityProvider,
  createCloudflareAccessKeyCache,
  createOperatorJwksCache,
  ingestTokenProvider,
  operatorJwksUrl,
  operatorSessionIdentityProvider,
  RAW_BODY_CACHE,
  RawBodyTooLargeError,
  readBoundedRawBody,
  verifiedConfirmAction,
  verifiedStepUpActor,
  type IdentityProvider,
  type OperatorIdentityConfig,
  type ServiceOptions,
  type ServiceTokens,
  type SseRoute,
  type WriteTier,
  verifiedActor,
} from "./service.js";
import { isCanonicalRepoPath, loadPlanFromYaml, sharedAnswersPath, taskIntentDigest, validNewPathApprovalIssuerOrigin, type NewPathApprovalFacts, type NewPathApprovalIssuerBinding, type Task } from "./plan.js";
import {
  buildIncidentEventsRoute,
  INCIDENT_INGEST_ROUTE_METHOD,
  INCIDENT_INGEST_ROUTE_PATH,
} from "./incident-events.js";
import { buildConsoleTelemetryRoute, CONSOLE_TELEMETRY_ROUTE_METHOD, CONSOLE_TELEMETRY_ROUTE_PATH } from "./console-telemetry.js";
import { buildIncidentsRoute, type IncidentsRouteInput } from "./incident-lifecycle.js";
import { buildGardenersRoute } from "./gardeners-route.js";
import { BENCHMARK_AA_VERSION, TRIAL_ID_RE } from "./benchmark-aa.js";
import { BENCHMARK_PAID_PILOT_VERSION, loadPaidPilotProtocol, paidPilotEvalCardTrial } from "./benchmark-paid-pilot.js";
import { emptyEvalCardEvidence, parseEvalCardEvidence, parseEvalCardTrial, type EvalCardEvidence, type EvalCardTrial } from "./eval-card.js";
import {
  ciIncidentEventLedgerLine,
  createCiIncidentState,
  readCiIncidentJobLog,
  recordCheckRunOutcome,
  DEFAULT_CI_INCIDENT_MAIN_BRANCH,
  type CiIncidentState,
} from "./ci-incidents.js";
import { escalationDestinationAt, escalationIssueRepositories, loadEscalationLinkSecret, readEscalationLinkSecret, type EscalationOption, type EscalationOptionRoute } from "./escalate.js";
import { projectClassifiedHumanGates } from "./ask-classification.js";
import { CODE_HEALTH_VIEW_NAME, validateCodeHealthRequest } from "./code-health-view.js";
import { buildReadModelViewRoutes, oldestAsOf, viewKey, viewMode, type ViewAnswerSource, type ViewBodySource, type ViewProbeReader } from "./views.js";
import { heldViewKeys, runSwapProbe } from "./serve-swap-probe.js";
import { createThreadProfileResponder } from "./serve-thread-profile.js";
import { createViewEvents, VIEW_EVENTS_PATH, type ViewEvents } from "./view-events.js";
import { analyticsLegacyView, captureHostModelApprovals, type HostModelApprovalConfig } from "./analytics-view.js";
import { NAV_BADGE_NO_COMPOSITE, navBadgeView, navBadgeWithDecisions, startNavBadgeSourcePublisher, type NavBadgeScope } from "./nav-badge-view.js";
import { NOW_VIEW_NAME, NOW_VIEW_VERSION, type NowViewData } from "./now-view.js";
import { HOST_VIEW_NAME, hostLegacyView, providerPolicyConfigFromStatus, providerRoutingBody } from "./host-view.js";
import { FEEDBACK_VIEW_NAME, feedbackLegacyView } from "./feedback-view.js";
import { INBOX_VIEW_NAME, inboxLegacyView } from "./inbox-view.js";
import { INBOX_THREADS_VIEW_NAME, validateInboxThreadsRequest } from "./inbox-threads-view.js";
import { NEEDS_YOU_VIEW_NAME, planHeldTasks, withNeedsYouView, type NeedsYouData } from "./needs-you-view.js";
import { questionStorePath } from "./now-decisions.js";
import { WORKSTREAMS_VIEW_NAME, WORKSTREAMS_VIEW_VERSION, type WorkstreamsData } from "./workstreams-view.js";
import { ACTIONS_VIEW_NAME, ACTIONS_VIEW_VERSION, type ActionsData } from "./actions-view.js";
import { INBOX_THREAD_VIEW_NAME } from "./inbox-thread-view.js";
import { AGENT_VIEW_NAME, agentLegacyView } from "./agent-view.js";
import { INCIDENTS_VIEW_NAME } from "./incidents-view.js";
import { DEMAND_VIEWS, TASK_VIEW_NAME } from "./view-demand.js";
import { DAILY_PROGRESS_VIEW_NAME, validateDailyProgressRequest } from "./daily-progress-view.js";
import { consumeHumanGateCounts, unavailableHumanGateCounts, type HumanGateProjection } from "./human-gate.js";
import { startRepositoriesSourcePublisher, type RepositoriesSources } from "./repositories-view.js";
import { withViewShadow } from "./view-shadow.js";
import { buildRecentRoute, buildStatusRoute, buildStatusStream, createBoardSnapshotCache, DEFAULT_POLL_MS, type BoardDeps, type BoardSnapshotSource } from "./board.js";
import { BOARD_PROJECTION_IDLE_INTERVAL_MS } from "./board-worker.js";
import { buildBatchedGithub, type GhFailureReason, type GitHub } from "./status.js";
import { fleetRuntimeHealthTelemetry, readFleetRuntimeHealth, type FleetRuntimeHealth } from "./fleet-runtime-health.js";
import { buildInstanceGatewayRoutes, CORE_INSTANCE, DEFAULT_INSTANCE_STATE_BASE, instanceStateRoot, livenessInstances, watchInstanceLiveness, type InstanceGatewayOptions } from "./instance-gateway.js";
import { createReadModelWorker, READ_MODEL_VIEWS, readModelStatusView, versionsReadViews, type ReadModelInstance, type ReadModelWorkerHandle, type ReadModelWorkerOptions } from "./read-model-worker.js";
import { CONSOLE_CACHED_READ_PATHS, ROUTE_READS_STEP, buildRouteReadsRoute, createRouteReadRollup, type RouteReadRollup } from "./route-read-rollup.js";
import { buildOperatorAgentAnswer, buildOperatorAgentAnswerRoute, readInboxAnswerEvidence } from "./operator-agent-answer.js";
import { buildOperatorAgentActionHandoffRoutes } from "./operator-agent-action-handoff.js";
import {
  buildAnswerQuestionRoute,
  buildApproveManualRoute,
  buildControlStatusRoute,
  buildDrainFeedbackRoute,
  buildDrainNowRoute,
  buildEscalationLinkAnswerRoute,
  buildEscalationLinkConfirmRoute,
  createLinkRefusalRollup,
  type LinkRefusalRollup,
  buildEscalationMarkHandledRoute,
  buildEscalationReplyRoute,
  buildKickRoute,
  buildMergeHoldRoute,
  buildPauseRoute,
  buildAssistantControlRoute,
  buildAssistantControlCapabilityRoute,
  buildAssistantControlReceiptRoute,
  buildAssistantActionDiscoveryRoute,
  buildPrActionRoute,
  buildQuietHoursRoute,
  buildResumeRoute,
  buildStopRoute,
  bearerTokenId,
  jsonAction,
  sendJson,
  type ControlStatusDeps,
  type IssueCloser,
  type PanelActionDeps,
} from "./panel-actions.js";
import { buildPanelGraphRoutes, inboxThreadStorePath, OPERATOR_ACTIVITY_CONTRACT_VERSION, ratifyCliGateway, readSlowLaneInbox, type PanelGraphDeps } from "./panel-graph.js";
import { buildPanelSkillsRoutes } from "./panel-skills.js";
import { buildPanelSkillRunRoutes } from "./panel-skill-run.js";
import { buildRepoDashboardRoutes } from "./repo-dashboard-route.js";
import { buildTaskCardRoute } from "./task-card.js";
import { buildAddOperatorNoteRoute, buildListOperatorNotesRoute, type OperatorNoteStore } from "./operator-notes.js";
import { buildRecordJudgeLabelRoute, fileJudgeLabelStore } from "./judge-calibration.js";
import { createOperatorAgentRowsSource } from "./operator-agent-read-model.js";
import { buildOperatorAgentRoutes, createOperatorAgentMemorySource, prewarmOperatorAgentReads, type OperatorAgentMemorySource } from "./operator-agent.js";
import { buildContextControlsRoutes } from "./context-controls.js";
import type { ProductResearchProvider } from "./product-research.js";
import { buildProductCaseRoutes, buildProductBuildRoutes, buildProductDeploymentRoutes, buildProductEvaluationRoutes, buildProductRepositoryRoutes, buildProductResearchRoutes, buildProductRoutes } from "./product-routes.js";
import { automationTriggerLedgerJournal, buildAutomationTriggerRoutes, createAutomationTriggerRegistry, submitAutomationTrigger, type AutomationTriggerRegistry } from "./automation-trigger.js";
import { createLastSeenStore, lastSeenPath, type LastSeenStore } from "./last-seen.js";
import {
  buildDaemonHealthRoute,
  createEventLoopLagMonitor,
  type DaemonHealthDeps,
  type EventLoopLag,
  type GatewayCheckoutState,
} from "./daemon-health.js";
import {
  INCIDENT_LONGEST_WINDOW_MS,
  evaluateIncidentInvariants, INCIDENT_INPUT_LINE,
  eventLoopLagLedgerLine,
  invariantFindingLedgerLine,
  LOOP_LAG_MAX_STALL_BOUND_MS,
  loopStallLedgerLine,
  RUNTIME_LOOP_STALL_PROFILE_STEP,
  type IncidentInvariantRow,
} from "./incident-invariants.js";
import { startLoopStallProfiler, type LoopStallProfiler, type LoopStallProfilerOptions, type LoopStallSteps } from "./loop-stall-profiler.js";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { asyncGit, checkServiceFreshness } from "./self-sync.js";
import { boundGitCall, GATEWAY_FETCH_TIMEOUT_MS } from "./git-fetch-retry.js";
import { reloadServePlan, touchesReloadablePlan, type PlanSourceHolder } from "./serve-plan-reload.js";
import { publishThreadPlan } from "./thread-plan.js";
import { serveOnlyAdvanceIn, serveOnlyVerdict, type ServeOnlyAdvanceReader } from "./serve-own-code.js";
import { changedPathsSince, serveRestartRelevant, touchesPerRequestPath, type ChangedPathsRead, type ChangedPathsReader } from "./serve-restart-relevance.js";
import { buildAccountUsageRoute, type AccountUsageDeps } from "./account-usage.js";
import { readProviderRoutingStatus, type ProviderRoutingStatus } from "./provider-routing-status.js";
import { readRepairLadderState, type RepairLadderState } from "./worker-provider.js";
import {
  ProviderRoutingPolicyError,
  clearProviderRoutingPolicyOverride,
  resolveProviderRoutingPolicy,
  writeProviderRoutingPolicyOverride,
  type ProviderRoutingPolicyOverrideInput,
} from "./provider-routing-policy.js";
import { appendLedger, setLedgerRotationRole, type LedgerRotationRole } from "./ledger.js";
import { createServeDemand, recordServeRequest, type ServeDemandOptions } from "./serve-demand.js";
import { committedViewBody, createReadDeadline, readDeadlineConfig, withReadDeadline } from "./serve-read-deadline.js";
import { startServeThreadLoad, type ServeThreadLoadOptions } from "./serve-thread-load.js";
import {
  buildAnalyticsRoute,
  coldAnalyticsSnapshot,
  createAnalyticsSnapshotCache,
  type AnalyticsSnapshot,
  type AnalyticsSnapshotCache,
  type AnalyticsSnapshotCacheDeps,
} from "./analytics-route.js";
import type { LiveAnalyticsMetrics } from "./analytics-live-metrics.js";
import { createLiveAnalyticsSnapshotCache, type LiveAnalyticsSnapshotCacheOptions } from "./live-analytics-snapshot-cache.js";
import { inboxDigestsPath } from "./digest.js";
import { createLiveLedgerTail } from "./live-ledger-tail.js";
import { buildReplay, resolveReplayLedgerLines, type ReplayLedgerRead } from "./ledger-replay.js";
import { createLatestMeasurementReader, latestMeasurementDetail, latestMeasurementRows, summarizeMeasurementValue, type LatestMeasurementRowsResult } from "./measurement-cadence.js";
import type { LedgerUnionResult } from "./ledger-grep.js";
import type { BoardRow, BoardSnapshot } from "./board.js";
import {
  startInstallationTokenRefresh,
  TOKEN_REFRESHED_STEP,
  TOKEN_REFRESH_FAILED_STEP,
  type RefreshOptions,
} from "./github-app.js";
import {
  createGitHubEventWakeHandler,
  createPersistentDeliveryDedupStore,
  DEFAULT_GITHUB_EVENT_WAKE_AGGREGATE_CHECK_NAMES,
  DEFAULT_GITHUB_EVENT_WAKE_SEMANTIC_MODE,
  createWakeCounters,
  githubDeliveryDedupPath,
  startWakeSummaryFlush,
  sweepWakeMarkerPath,
  wakeSummaryRow,
  type CheckRunCompletedInfo,
  type GithubEventWakeSemanticMode,
  type WakeCounters,
} from "./github-event-wake.js";
import { startGithubDeliveryLogPass } from "./github-delivery-log.js";
import { createGithubKeepWarm } from "./github-refresh-pacer.js";
import { DEFAULT_GITHUB_EVENT_WAKE_DEDUP_CAPACITY, policyPath } from "./policy.js";
import { loadConfig, type WorkerProviderId } from "./config.js";
import type { Config, ModelApproval } from "./config-schema.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { createServeDrain, exitWithin } from "./serve-drain.js";
import { publishHostServeEvidence, HOST_SERVE_ERROR_STEP, type HostServePublishOptions } from "./host-serve-evidence.js";
import { createServeMemoryRegistry, droppableRouteCache, LEGACY_CACHE_VIEWS, readWorkerHeaps, sampleServeMemorySliced, snapshotHolder, startServeMemoryMonitor, viewBodiesHolder,
  withoutRestore, workerThreads, type CgroupHeadroom, type ServeMemoryMonitorOptions, type ServeMemoryRegistry, type TrackedWorker } from "./serve-memory.js";
import { githubAuthProbe, gatewayPrimedProbe, onGithubDelivery, planLoadedProbe, processChannel, readModelWarmProbe, startGithubHookConfigPush, supervisedRole,
  type GenerationChannel, type GithubHookConfig, type ReadinessProbe, type SwapProbeRequest, type WorkerShedOutcome } from "./serve-generation.js";
import { createCheckRunCompletedQueue } from "./github-delivery-accept.js";
import type { ConsoleProjectionWorker, FeedbackProjectionInput } from "./console-projection-worker.js";
import { createConsoleSnapshotStore } from "./console-snapshot-store.js";
import {
  createConsoleSnapshotCache,
  prewarmReadRoutes,
  createConsoleWriteGeneration,
  invalidateSnapshotsOnWrite,
  RouteResponseBuffer,
  sendStaleJson,
  snapshotEtag,
  writeBufferedResponse,
  type ConsoleResponseStaleness,
  type ConsoleSnapshotCacheOptions,
} from "./console-snapshot-cache.js";
import { operatorIdentityFromFile, type OperatorIdentityFileIo } from "./operator-identity-file.js";
import { DEFAULT_HOST_INSTANCE_REGISTRY_PATH, InstanceRegistryError, parseInstanceRegistry, requirePrimaryInstance } from "./instance-registry.js";
import { daemonInstallationRegistry, startProcessInstallationBudget } from "./installation-budget-start.js";
import { GoLiveError, readShadowEvidence, requestGoLive, type GoLiveWiring } from "./onboarding-golive.js";
import {
  INSTANCES_VIEW_NAME,
  legacyRegistryBody,
  registryFromInstances,
  type HostRegistryState as InstancesHostRegistryState,
  type InstancesData,
  type RegistryRead,
} from "./instances-view.js";
import { daemonInstanceRegistryPath } from "./deployer.js";
import {
  onboardingReadiness,
  readOnboardingReadinessSnapshot,
  type OnboardingReadinessGateway,
  type OnboardingReadinessGatewayAsync,
  type OnboardingReadinessSnapshot,
  type OnboardingRegistryRead,
} from "./onboarding-readiness.js";
import { buildOnboardingRepositoryInventoryRoute, type OnboardingInventoryRouteOptions } from "./onboarding-repository-inventory.js";
import {
  buildProviderAuthCodeRoutes,
  buildProviderAuthRoutes,
  ProviderAuthSessionStore,
  readProviderAuthProfiles,
  startProviderAuthSession,
  type ProviderAuthProfile,
} from "./provider-auth-sessions.js";
import { setWorkerEntryLog } from "./child-entry-argv.js";
import { createClaudeExecutableCache, readTaskInputAnswer, resolveClaudeExecutable } from "./worker.js";

/**
 * W1-T2273: render-ready {@link EscalationOption}: button route/payload/tier or operator-only.
 * Resolve only `option.kind`, validated by escalate.ts's `validateEscalationOptionKind`.
 * Never infer executability from label/detail: duplicating the vocabulary causes drift
 * (design iii). Preserve both prose fields unchanged, including operator-only options (xiv).
 * Missing kind (including run-task.ts/triage.ts producers) behaves as explicit operator-only.
 */
export type EscalationOptionAffordance =
  | {
      readonly executable: true;
      readonly route: EscalationOptionRoute;
      readonly tier: WriteTier;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly label: string;
      readonly detail: string;
    }
  | { readonly executable: false; readonly label: string; readonly detail: string };

/** See {@link EscalationOptionAffordance}. */
export function resolveEscalationOptionAffordance(option: EscalationOption): EscalationOptionAffordance {
  const kind = option.kind;
  if (kind !== undefined && kind.type === "executable") {
    return {
      executable: true,
      route: kind.route,
      tier: kind.tier,
      payload: kind.payload ?? {},
      label: option.label,
      detail: option.detail,
    };
  }
  return { executable: false, label: option.label, detail: option.detail };
}

/** Default `rmd serve` port. */
export const DEFAULT_SERVE_PORT = 4317;

/**
 * W1-T14806: the marker path of the daemon that owns a webhook's repository. Core resolves to its own
 * `fleetControlRoot`; every other live registry instance resolves to its mounted state root, read from
 * the registry on each call so an instance onboarded after boot is woken with no restart. An instance
 * whose `state/` is not mounted here, a retired one, and an unknown repository all resolve to `undefined`.
 */
export function githubWakeMarkerResolver(
  coreRepository: string,
  coreRoot: string,
  instances: InstanceGatewayOptions | undefined,
  stateExists: (dir: string) => boolean = existsSync,
): (repository: string) => string | undefined {
  return (repository) => {
    if (repository === coreRepository) return sweepWakeMarkerPath(coreRoot);
    if (instances === undefined) return undefined;
    const owner = livenessInstances(instances).find((instance) => instance.repo === repository);
    if (owner === undefined || !stateExists(owner.stateDir)) return undefined;
    return sweepWakeMarkerPath(dirname(owner.stateDir));
  };
}

/**
 * W1-T14986: the same resolution as {@link githubWakeMarkerResolver}, as the whole map the hook listener answers with:
 * core, then each live registry instance whose `state/` is mounted here.
 */
export function githubWakeMarkerPaths(
  coreRepository: string,
  coreRoot: string,
  instances: InstanceGatewayOptions | undefined,
  stateExists: (dir: string) => boolean = existsSync,
): Record<string, string> {
  const paths: Record<string, string> = { [coreRepository]: sweepWakeMarkerPath(coreRoot) };
  if (instances === undefined) return paths;
  for (const instance of livenessInstances(instances)) {
    if (paths[instance.repo] === undefined && stateExists(instance.stateDir)) paths[instance.repo] = sweepWakeMarkerPath(dirname(instance.stateDir));
  }
  return paths;
}

/** W1-T14986: the hook config this serve resolved, for the supervisor's listener; undefined when serve takes no webhooks. */
/** W1-T15280: whose escalation reply wakes, read when a surface decides: serve's own config list wins; without one
 *  (production serve's config names none), the list the daemon last published, so a republish needs no restart. */
function operatorGithubLoginsNow(deps: Pick<ServeDeps, "githubEventWake" | "fleetControlRoot">): readonly string[] | undefined {
  return deps.githubEventWake?.operatorGithubLogins ?? readOperatorGithubLogins(deps.fleetControlRoot);
}

export function githubHookConfigOf(deps: Pick<ServeDeps, "githubEventWake" | "fleetControlRoot" | "questionsRoot" | "instances">): GithubHookConfig | undefined {
  const wake = deps.githubEventWake;
  if (!wake) return undefined;
  // W1-T15280: read on every 60 s push, so the listener follows the daemon's republished list.
  const operatorGithubLogins = operatorGithubLoginsNow(deps);
  return {
    repository: wake.repository,
    markerPaths: githubWakeMarkerPaths(wake.repository, deps.fleetControlRoot, { registryPath: daemonInstanceRegistryPath(deps.questionsRoot), ...deps.instances }),
    dedupPath: githubDeliveryDedupPath(deps.fleetControlRoot),
    dedupCapacity: wake.dedupCapacity ?? DEFAULT_GITHUB_EVENT_WAKE_DEDUP_CAPACITY,
    semanticCheckMode: wake.semanticCheckMode ?? DEFAULT_GITHUB_EVENT_WAKE_SEMANTIC_MODE,
    aggregateCheckNames: [...(wake.aggregateCheckNames ?? DEFAULT_GITHUB_EVENT_WAKE_AGGREGATE_CHECK_NAMES)],
    ...(operatorGithubLogins ? { operatorGithubLogins: [...operatorGithubLogins] } : {}),
  };
}

export interface ServeDeps {
  selectedRegistryObservation?: SelectedRegistryConsumerOptions;
  routeReadRollup?: RouteReadRollup;
  projectionWorker?: ConsoleProjectionWorker;
  readModel?: Pick<ReadModelWorkerOptions, "tickMs" | "stopWaitMs" | "workerUrl" | "every" | "slowLane">;
  consoleSnapshots?: { dir: string };
  /** Injectable ONLY so a unit test can pin the captured sha; real callers omit it and get
   *  {@link resolveConsoleSha}, resolved once at server start. */
  consoleSha?: string;
  /**
   * W1-T996: Cloudflare Access team domain and AUD, defaulted by {@link buildServeServer} from
   * `loadConfig()`; injectable for tests. BOTH OR NEITHER ({@link accessIdentityProviders}):
   * absent either, compose no provider and preserve `createService`'s built-in auth order.
   */
  accessTeamDomain?: string;
  accessAudience?: string;
  /**
   * W1-T4244: Clerk session identity (`serve.operatorIdentity`), defaulted from `loadConfig()`
   * by {@link buildServeServer}; injectable for tests. Absent: preserve existing authorization.
   */
  operatorIdentity?: OperatorIdentityConfig;
  /** Optional explicit new-path issuer trust binding. Absent: no issuer routes or issuer work. */
  newPathApprovalIssuer?: NewPathApprovalIssuerBinding;
  /** The key-set fetch and clock the operator provider uses — injectable so a test is hermetic. */
  operatorIdentityIo?: { fetchImpl?: typeof fetch; clock?: Clock };
  /** W1-T2562: re-resolve the CURRENT on-disk sha. Handed to {@link gateStaleCodeExit}, which
   *  compares {@link consoleSha} against it; absent, the gate calls {@link resolveConsoleSha}. */
  resolveCurrentSha?: () => string;
  /** `planSource` (W1-T5639) qualifies `plan`: absent, the plan is trusted as it always was. */
  board: BoardDeps & Pick<PlanSourceHolder, "planSource">;
  /** Read-only projection of the host's model approvals; no other config field crosses the status wire. */
  modelApprovals?: readonly ModelApproval[];
  /** Captured once at startup and shared with legacy and cached readers; not a new policy authority. */
  modelApprovalConfig?: HostModelApprovalConfig;
  /**
   * `plan/feedback/` + `plan/tasks.yaml` root and GitHub trace gateway (panel-graph.ts).
   * {@link buildServeRoutes} owns `inboxRoot` (= fleetControlRoot/config.root); omitting it from
   * this shape prevents callers from supplying a drifting duplicate.
   * W1-T193: absent an injected `ratify`, build a real {@link ratifyCliGateway} rooted at
   * `panelGraph.root` with logs in `<fleetControlRoot>/state/logs`. This unowned fallback
   * supports approve/reframe; product planning requires the CLI's owned gateway.
   */
  panelGraph: Omit<PanelGraphDeps, "inboxRoot" | "ratify"> & { ratify?: PanelGraphDeps["ratify"] };
  /** `<root>/state/ledger.ndjson` — SAME path board.ts tails and every panel route ledgers into. */
  ledgerPath: string;
  /** `gh issue close` gateway shared by every panel-actions write route that needs it. */
  issues: IssueCloser;
  /** Offline seam for the native issue read; production uses the existing paced GitHub transport. */
  escalationConversation?: { readIssue: (issueUrl: string) => Promise<unknown> };
  /** Fleet-control flag-file root — MUST equal the `config.root` `rmd daemon`/`rmd drain` check (see module header). */
  fleetControlRoot: string;
  /** Approved research transport for /v1/products/research; absent means research is reported unavailable. */
  productResearchProvider?: ProductResearchProvider;
  /** Operator-configured per-run research spending ceiling in USD; never raised by request or provider text. Default 0. */
  productResearchBudgetUsd?: number;
  /** Core repository resolved from the serving checkout, for assistant-action target binding. */
  assistantRepository?: string;
  /** `plan/questions.ndjson` root — MUST equal the `repoRoot` `appendQuestion` writes into (see module header). */
  questionsRoot: string;
  operatorNoteStore?: OperatorNoteStore;
  tokens: ServiceTokens;
  /** Board SSE poll pace; defaults to board.ts's own `DEFAULT_POLL_MS` (250ms, the W3-T2 2s acceptance bar). */
  pollMs?: number;
  /**
   * W1-T154: {@link prewarmBoardGithub} interval; {@link DEFAULT_BOARD_PREWARM_MS} matches
   * status.ts's `buildBatchedGithub` TTL to refresh at expiry. No-op without {@link GitHub.warm}.
   */
  boardGithubRefreshMs?: number;
  /** Published off-thread board projection for the production status route; `pause`/`resume` shed its thread (W1-T9508). */
  boardSnapshotSource?: BoardSnapshotSource & { pause?(): Promise<boolean>; resume?(): void; setClientPresence?(present: boolean): void };
  /**
   * W1-T183: tunable anomaly thresholds (ms), keyed by {@link Phase} with a `default` fallback;
   * defaults to {@link DEFAULT_PHASE_ELAPSED_THRESHOLDS_MS}. {@link renderShellHtml} embeds them
   * verbatim for client-side checks over NOW's existing `elapsedMs`/`phase` fields (W1-T155).
   */
  phaseElapsedThresholdsMs?: Record<string, number>;
  /** Forwarded to `createService` — one ledger line per auth decision/SSE lifecycle/handler error. */
  log?: ServiceOptions["log"];
  demand?: Pick<ServeDemandOptions, "clock" | "every">;
  /** W1-T13602: told of each view read's final answer; assembleServeServer points it at the serve.demand window. */
  onViewAnswer?: (view: string, status: number, code: string, stale: boolean, source?: ViewAnswerSource) => void;
  /**
   * W1-T163: per-token recap markers (last-seen.ts), shared with digest.ts's
   * `sendMarkerAwareDigest` so push and pull read/advance the same state. Injectable; otherwise
   * {@link buildServeRoutes} opens `<fleetControlRoot>/state/last-seen.json`.
   */
  lastSeen?: LastSeenStore;
  /**
   * W1-T159: GLANCE daemon-health deps (daemon-health.ts); injectable statfs/gh-exec/clock.
   * Defaults to `diskPath: fleetControlRoot`, real `fs.statfsSync` and `gh api rate_limit`.
   */
  daemonHealth?: Omit<DaemonHealthDeps, "ledgerPath" | "diskPath"> & { diskPath?: string };
  /** W1-T4229: defaults to {@link assessGatewayCheckout} over {@link serveRepoDir}. */
  gatewayCheckout?: () => Promise<GatewayCheckoutAssessment>;
  staleExitSeams?: Pick<StaleCodeExitDeps, "scheduleRecheck" | "exit" | "drain">;
  /**
   * `channel` (W1-T14986): the supervisor's IPC channel, over which serve pushes its hook config once promoted and
   * runs the listener's relayed follow-ups. Absent, a supervised standby uses the process's own channel.
   */
  generation?: { requestHandoff(detail: Record<string, unknown>): void; channel?: GenerationChannel };
  /**
   * W1-T288: GET /v1/control/status liveness deps (`ControlStatusDeps`, panel-actions.ts).
   * Injectable; defaults to real `readLedgerLines`/`Date.now`/`DEFAULT_LIVENESS_BOUND_MS`.
   */
  controlStatus?: Omit<ControlStatusDeps, "root" | "ledgerPath">;
  /**
   * ACCOUNT strip deps (account-usage.ts); defaults to real `~/.claude.json` + `Date.now`.
   * Tests may inject readers; `ledgerPath` must remain the console's own so governor posture
   * and the rest of the page cannot read different ledgers.
   */
  accountUsage?: Omit<AccountUsageDeps, "ledgerPath">;
  /**
   * Read-only provider-routing projection. The real reader is rooted at `fleetControlRoot`;
   * tests may inject a clock/reader without giving the console any provider credentials.
   */
  providerRouting?: {
    now?: () => number;
    read?: (root: string, deps?: { now?: () => number }) => ProviderRoutingStatus;
  };
  /** W1-T3718: the repair ladder's fleet state, spliced into `/v1/status` and
   *  `/v1/daemon-health`. The real reader is rooted at `fleetControlRoot`; a test injects one. */
  repairLadder?: { read?: (root: string, nowMs: number) => RepairLadderState };
  /** W1-T2858: the heartbeat's runtime-contract snapshot reader (shared state only); injectable for tests. */
  fleetRuntimeHealth?: { read?: (root: string, nowMs: number) => FleetRuntimeHealth };
  /** Server-owned provider browser-auth profiles and session store. Credential homes remain on the
   * daemon; the browser receives only provider-auth-v1 projections. */
  providerAuth?: {
    profiles?: readonly ProviderAuthProfile[];
    store?: ProviderAuthSessionStore;
    env?: NodeJS.ProcessEnv;
  };
  /**
   * W1-T3352: process-owned analytics; defaults to the streaming rotation-union reducer.
   * Injectable reader/clock/timers; state directory and telemetry sink stay the console's own.
   */
  analytics?: Omit<AnalyticsSnapshotCacheDeps, "stateDir" | "log">;
  /** Process-owned filesystem snapshots for the live analytics fields; never request-time readers. */
  liveAnalytics?: Omit<LiveAnalyticsSnapshotCacheOptions, "root">;
  /** Already-captured process-owned live signals for `/v1/analytics`; never a request-time reader. */
  liveMetrics?: () => LiveAnalyticsMetrics;
  /**
   * W1-T371: additive tailnet auth, forwarded to `createService.identity` (service.ts's
   * {@link IdentityAuth} enforces both gates). Without `config.serve.identityCapability`
   * (serveCommand, run-task.ts), preserve token-only auth; Tailscale failure falls back to tokens.
   */
  identity?: ServiceOptions["identity"];
  /**
   * W1-T500: POST /v1/confirm and `enforceWriteTiers`'s HIGH-tier check must share one
   * {@link ConfirmNonceStore}, or dispatch refuses freshly issued nonces. {@link buildServeServer}
   * resolves it once (injectable, otherwise {@link createConfirmNonceStore}) and threads it to both.
   */
  confirmNonces?: ConfirmNonceStore;
  /**
   * W1-T945: GET /v1/peek root defaults to fleetControlRoot/config.root, matching W1-T942's
   * `buildWorkerStateSensor` tail writer (`state/runs/<runId>.tail`, run-task.ts).
   * Default `isLive` never claims LIVE. Production serveCommand supplies the shared pid-checked
   * `liveInflightRuns` predicate (design ii), rather than inventing another definition of in flight.
   */
  peek?: { root?: string; isLive?: (runId: string) => boolean };
  /**
   * W1-T2578: GET /v1/replay corpus; stateDir defaults to `dirname(deps.ledgerPath)`, matching
   * replayCommand's `dirname(ledgerPathFor(loadConfig()))` (run-task.ts). Injectable fields let
   * tests drive resolved and refused (`ok: false`) reads without a real state dir (ReplayRouteDeps).
   */
  replay?: { stateDir?: string; resolveReplayLedgerLines?: (stateDir: string) => ReplayLedgerRead };
  /**
   * W1-T2660: GET /v1/self-measurement corpus; stateDir defaults to `dirname(deps.ledgerPath)`.
   * `n` bounds newest measurement_cadence.ran rows from {@link latestMeasurementRows}
   * (measurement-cadence.ts). Latest + previous need two per verb, so the default exceeds
   * plan/policy.yaml's `measurementCadence.maxPerDay: 4`. Injectable to test unreadable unions.
   */
  selfMeasurement?: { stateDir?: string; n?: number; ledgerUnion?: (stateDir: string, pattern: RegExp) => LedgerUnionResult };
  /**
   * W1-T4387: GET /v1/incidents; stateDir defaults to `dirname(deps.ledgerPath)`, as for replay
   * and selfMeasurement. Injectable `readStore` lets tests drive unreadable (`ok: false`) reads.
   */
  incidents?: Omit<IncidentsRouteInput, "stateDir"> & { stateDir?: string };
  /** W1-T4227: `GET /v1/registry`'s inputs; the repo path defaults via `daemonInstanceRegistryPath`. */
  registry?: {
    /** Explicit caller opt-in only; no deployment/environment selection is activated here. */
    selectedRegistry?: RegistrySelectionInput;
    selectedRegistryIO?: RegistryFileIO;
    /** The repo-tracked `.remudero/daemon-instances.yaml` — the one registry. */
    repoRegistryPath?: string;
    /** The fleet host's copy; defaults to {@link DEFAULT_HOST_INSTANCE_REGISTRY_PATH}. */
    hostRegistryPath?: string;
    clock?: Clock;
    /** Async on purpose: a console read route never blocks the event loop (W1-T3192's census). */
    readText?: (path: string) => Promise<string>;
  };
  /** W1-T4264: `GET /v1/onboarding/readiness`'s inputs; `gateway` defaults to the real GitHub reads. */
  onboardingReadiness?: {
    selectedRegistryObservation?: SelectedRegistryConsumerOptions;
    gateway?: OnboardingReadinessGateway;
    asyncGateway?: OnboardingReadinessGatewayAsync;
    repoRegistryPath?: string;
    readText?: (path: string) => Promise<string>;
    clock?: Clock;
  };
  /** Read-only, paginated GitHub-token inventory for the console onboarding candidate list. */
  onboardingRepositoryInventory?: OnboardingInventoryRouteOptions;
  /** Shadow history uses the gateway's instance state roots; writes target the fleet registry. */
  onboardingGoLive?: GoLiveWiring;
  instances?: InstanceGatewayOptions;
  /** W1-T15282: `config.operatorGithubLogins`, the logins the fleet liveness DOWN alarm assigns; absent assigns nobody. */
  operatorGithubLogins?: readonly string[];
  /**
   * W1-T2269: console-owned `startInstallationTokenRefresh` (github-app.ts), as used by
   * serveCommand in run-task.ts. Exchange directly with GitHub; never couple the console's
   * `--restart=unless-stopped` lifetime to the daemon's (design ii).
   * Without GH_APP_ID/GH_APP_INSTALLATION_ID/GH_APP_PRIVATE_KEY_PATH (deploy/serve-container.sh's
   * default), create no timer or ledger row. Defaults to real refresh + process.env;
   * tests inject `start`/`env` to avoid real tokens and timers.
   */
  githubAppRefresh?: {
    start?: typeof startInstallationTokenRefresh;
    env?: NodeJS.ProcessEnv;
  };
  /**
   * W1-T2568: signed POST /v1/hooks/github wake (github-event-wake.ts). SHIPS DARK (design vii):
   * absent config/secret, mount but refuse `webhook_not_configured`, accept nothing, write no marker.
   * serveCommand (run-task.ts) resolves the operator-mounted RMD_GITHUB_WEBHOOK_SECRET_FILE via
   * resolveGithubWebhookSecretFilePath/readGithubWebhookSecret; this field never reads disk.
   * No repository default: serveCommand supplies `${self.owner}/${self.repo}` from resolveOwnerRepo().
   * dedupCapacity defaults to DEFAULT_GITHUB_EVENT_WAKE_DEDUP_CAPACITY (policy.ts); serveCommand
   * supplies plan/policy.yaml's value to avoid a second bound.
   */
  /** W1-T3956: the automation-trigger-v1 registry. Omitted, serve builds one journalled to
   *  `ledgerPath` with no flow or trigger registered, so every start is refused by name. */
  automationTriggers?: AutomationTriggerRegistry;
  githubEventWake?: {
    secret?: string;
    repository: string;
    dedupCapacity?: number;
    semanticCheckMode?: GithubEventWakeSemanticMode;
    aggregateCheckNames?: readonly string[];
    /** Serve's OWN config.json operatorGithubLogins, so the operator's escalation reply wakes the sweep
     *  (isOwnerEscalationReply). Only that: never a boot-time read of the daemon's published list, which the route and
     *  the listener push read when they decide (W1-T15280). */
    operatorGithubLogins?: readonly string[];
    counters?: WakeCounters;
  };
  /** W1-T4391: CI-flake producer seams; each defaults to the real job-log read, "main" and the system clock. */
  ciIncidents?: {
    fetchJobLog?: (repository: string, jobId: number) => string | Promise<string>;
    mainBranch?: string;
    clock?: Clock;
  };
  incidentInvariants?: {
    intervalMs?: number;
    readLedger?: (path: string) => ReadonlyArray<IncidentInvariantRow>;
    writeLedger?: typeof appendLedger;
    eventLoopLag?: () => EventLoopLag | undefined;
    clock?: Clock;
    setInterval?: typeof setInterval;
    clearInterval?: typeof clearInterval;
    /** W1-T10074: the loop-stall profiler's seams (its watchdog spawn); absent, the real watchdog worker. */
    stallProfiler?: Omit<LoopStallProfilerOptions, "steps">;
  };
  /** W1-T5175: the memory sample/relief loop's seams (serve-memory.ts); absent, this process, its cgroup and an unref'd 3-minute timer. */
  serveMemory?: Pick<ServeMemoryMonitorOptions, "intervalMs" | "setInterval" | "clearInterval" | "clock"> & {
    usage?: () => NodeJS.MemoryUsage;
    headroom?: () => CgroupHeadroom | undefined;
    /** W1-T5355: the threads whose heaps the sample reads; absent, every thread this one spawns after serve is built. */
    workers?: () => readonly TrackedWorker[];
  };
  /** W1-T11816: the minute thread-load sampler's seams (serve-thread-load.ts); absent, this process's real counters. */
  threadLoad?: Omit<ServeThreadLoadOptions, "workers" | "log">;
  /** W1-T8711: the seams of serve's shared producer observation (host-serve-evidence.ts); absent, this host's real store. */
  hostServeEvidence?: HostServePublishOptions;
}

/**
 * GitHub credential renewability, never the credential. Design iii forbids secrets in logs,
 * ledger or disk; this state carries only github-app.ts's fixed ledger reason strings.
 */
export interface GithubCredentialState {
  /** In-process refresh armed; false means no App config and GH_TOKEN fixed for this process's
   *  lifetime. Report unrenewable credentials rather than presenting a working board. */
  armed: boolean;
  /** Latest failed refresh's fixed reason; cleared on success. Absent if unarmed or never failed
   *  (see {@link GithubCredentialState}'s no-secret contract). */
  lastFailureReason?: string;
}

export interface ConsoleInboxDigestEntry {
  ts: string;
  text: string;
}

export interface ConsoleInboxDigests {
  entries: ConsoleInboxDigestEntry[];
  omitted: number;
  reason?: string;
}

/** PRIMARY CONTROL: the mailbox's daily-digest render window. */
export const CONSOLE_INBOX_DIGEST_LIMIT = 10;
function emptyConsoleInboxDigests(): ConsoleInboxDigests {
  return { entries: [], omitted: 0 };
}

function isConsoleInboxDigestEntry(value: unknown): value is ConsoleInboxDigestEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.ts === "string" && typeof entry.text === "string";
}

export function readConsoleInboxDigests(root: string, limit: number = CONSOLE_INBOX_DIGEST_LIMIT): ConsoleInboxDigests {
  if (limit <= 0) return emptyConsoleInboxDigests();
  try {
    if (!existsSync(inboxDigestsPath(root))) return emptyConsoleInboxDigests();
    const raw = JSON.parse(readFileSync(inboxDigestsPath(root), "utf8")) as unknown;
    if (!Array.isArray(raw)) return emptyConsoleInboxDigests();
    const valid = raw.filter(isConsoleInboxDigestEntry);
    const entries = valid.slice(Math.max(0, valid.length - limit));
    return { entries, omitted: Math.max(0, valid.length - entries.length) };
  } catch (error) {
    return { entries: [], omitted: 0, reason: String((error as Error)?.message ?? error) };
  }
}

export function buildInboxDigestsRoute(deps: { root: string; limit?: number; read?: (root: string, limit?: number) => ConsoleInboxDigests }): Route {
  return {
    method: "GET",
    path: "/v1/inbox/digests",
    scope: "read",
    handler: async (_req, res) => {
      if (deps.read) {
        sendJson(res, 200, deps.read(deps.root, deps.limit));
        return;
      }
      sendJson(res, 200, await readConsoleInboxDigestsAsync(deps.root, deps.limit));
    },
  };
}

async function readConsoleInboxDigestsAsync(root: string, limit: number = CONSOLE_INBOX_DIGEST_LIMIT): Promise<ConsoleInboxDigests> {
  if (limit <= 0) return emptyConsoleInboxDigests();
  try {
    const raw = JSON.parse(await fsPromises.readFile(inboxDigestsPath(root), "utf8")) as unknown;
    if (!Array.isArray(raw)) return emptyConsoleInboxDigests();
    const valid = raw.filter(isConsoleInboxDigestEntry);
    const entries = valid.slice(Math.max(0, valid.length - limit));
    return { entries, omitted: Math.max(0, valid.length - entries.length) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return emptyConsoleInboxDigests();
    return { entries: [], omitted: 0, reason: String((error as Error)?.message ?? error) };
  }
}

export interface ConsoleBlockingRequestPathViolation {
  route: string;
  symbol: string;
}

export const CONSOLE_READ_ROUTE_BUDGET_MS = 750;
export const CONSOLE_BLOCKING_REQUEST_PATH_BASELINE = 0;

/** PRIMARY CONTROL (W1-T4576): GET read routes that still re-open rotated ledger archives on a warm request, measured
 *  by REACH in test/every-get-read-route-is-bounded-by-reach.test.ts. A set that may only SHRINK:
 *  a new route that scans the union per request is refused, and a route bounded later leaves it. */
const CONSOLE_UNBOUNDED_LEDGER_READ_REASONS = {
  "GET /v1/replay": "since/until requests synchronously read the full archive union; the Phase 1 read model retires this reader",
  "GET /v1/self-measurement": "detail requests synchronously scan the archive union until the newest matching verb; the Phase 1 read model retires this reader",
};
export const CONSOLE_UNBOUNDED_LEDGER_READ_BASELINE: readonly string[] & {
  readonly reasons: Readonly<Record<string, string>>;
} = Object.assign(Object.keys(CONSOLE_UNBOUNDED_LEDGER_READ_REASONS), {
  reasons: CONSOLE_UNBOUNDED_LEDGER_READ_REASONS,
});
export const CONSOLE_STATUS_FULL_TASK_THRESHOLD = 500; // PRIMARY CONTROL
export const CONSOLE_STATUS_RENDERED_TASK_LIMIT = 120; // BACKSTOP
export const CONSOLE_STATUS_RESPONSE_SIZE_RATCHET_BYTES = 96_000;
const BLOCKING_REQUEST_PATH_SYMBOLS = [
  "readFileSync",
  "writeFileSync",
  "existsSync",
  "readdirSync",
  "execFileSync",
  "statSync",
  "openSync",
  "mkdirSync",
] as const;

export interface ConsoleStatusTaskProjection {
  complete: boolean;
  total: number;
  returned: number;
  omitted: number;
  limit: number;
  reason: string;
}

export interface ConsoleModelApproval {
  model: string;
  approvedBy: string;
  approvedAt: string;
  expiresAt?: string;
  expired: boolean;
}

function projectModelApprovals(
  approvals: readonly ModelApproval[] | undefined,
  nowMs = systemClock.now(),
): ConsoleModelApproval[] {
  return (approvals ?? []).map((approval) => ({
    model: approval.model,
    approvedBy: approval.approvedBy,
    approvedAt: approval.approvedAt,
    ...(approval.expiresAt ? { expiresAt: approval.expiresAt } : {}),
    expired: approval.expiresAt !== undefined && Date.parse(approval.expiresAt) <= nowMs,
  }));
}

/** Keep observed escalation asks on the initial board through the shared projection (W1-T5340). */
function taskRendersOnInitialBoard(row: BoardRow): boolean {
  const escalationIsAsk = projectClassifiedHumanGates([{
    name: "escalations", instance: "core", state: row.escalationUnverified ? "partial" : "complete",
    gates: [{
      classification: { kind: "escalation", resolved: row.needsHuman !== true },
      kind: "escalation", subject: row.taskId, ownerSurface: "inbox", openedAt: row.escalationOpenedAt ?? null,
      url: row.escalationIssueUrl ?? null, reason: row.escalationTitle ?? row.title, resolutionVerb: "mark_handled",
    }],
  }]).gates.length > 0;
  return row.phase !== undefined || escalationIsAsk || row.verifyHumanPending === true;
}

export function projectConsoleStatusResponse(
  body: unknown,
  modelApprovals?: readonly ModelApproval[],
  nowMs = systemClock.now(),
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const source = body as BoardSnapshot & Record<string, unknown>;
  if (!Array.isArray(source.tasks)) return body;
  const total = source.counts && typeof source.counts === "object" && typeof (source.counts as { total?: unknown }).total === "number"
    ? (source.counts as { total: number }).total
    : source.tasks.length;
  const wholePlanFits = source.tasks.length <= CONSOLE_STATUS_FULL_TASK_THRESHOLD;
  const rendered = wholePlanFits ? source.tasks : source.tasks.filter(taskRendersOnInitialBoard).slice(0, CONSOLE_STATUS_RENDERED_TASK_LIMIT);
  const omitted = Math.max(0, total - rendered.length);
  const taskProjection: ConsoleStatusTaskProjection = {
    complete: omitted === 0,
    total,
    returned: rendered.length,
    omitted,
    limit: wholePlanFits ? CONSOLE_STATUS_FULL_TASK_THRESHOLD : CONSOLE_STATUS_RENDERED_TASK_LIMIT,
    reason: omitted === 0 ? "complete" : "bounded-to-initial-board-rows",
  };
  return { ...source, modelApprovals: projectModelApprovals(modelApprovals, nowMs), tasks: rendered, taskProjection };
}

function fallbackStatusSnapshot(deps: BoardDeps, nowMs: number, staleness: ConsoleResponseStaleness): BoardSnapshot & { staleness: ConsoleResponseStaleness } {
  // W1-T3925: `staleness.reason` only carries a value once `route.handler` has actually thrown
  // (see `refresh`'s `catch` below). Its absence here means the live read is simply still
  // running past budget — cold cache or an event-loop-blocked read, never observed to have
  // failed — so labelling it "transport" would fabricate a cause nobody saw (design note iv).
  const unavailableReason: GhFailureReason = staleness.reason ? "transport" : "not_yet_collected";
  const tasks: BoardRow[] = deps.plan.tasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    risk: task.risk,
    status: "queued",
    merged: false,
    source: "throttled",
    indeterminate: true,
    unavailableReason,
  }));
  return {
    generated_at: fixedClock(nowMs).iso(),
    github_unreachable: true,
    counts: {
      total: tasks.length,
      running: 0,
      merged: 0,
      queued: tasks.length,
      blocked: tasks.filter((t) => t.needsHuman === true || t.status === "blocked").length,
      merged_known: false,
    },
    spend: { mergedToday: 0, channel: "fleet", spendTodayUsd: 0, spendWeekUsd: 0, sessionSpendUsd: null },
    tasks,
    blockedPrs: [],
    mergeHeld: [],
    prQueue: {
      complete: false,
      rows: [],
      unavailableReason: "console read cache has not produced a live status snapshot yet",
    },
    staleness,
  };
}

function fallbackBodyForCachedRead(path: string, deps: ServeDeps, staleness: ConsoleResponseStaleness): unknown {
  const nowMs = systemClock.now();
  const modelApprovals = deps.modelApprovals ?? [];
  // W1-T3718: a cold or stalled cache still reports the repair ladder -- it is one local file read,
  // and a console that cannot reach GitHub is exactly when a stalled ladder must stay visible.
  const repairLadder = (deps.repairLadder?.read ?? readRepairLadderState)(deps.fleetControlRoot, nowMs);
  switch (path) {
    case "/v1/status":
      return { ...(projectConsoleStatusResponse(fallbackStatusSnapshot(deps.board, nowMs, staleness), modelApprovals, nowMs) as object), repairLadder, fleetRuntimeHealth: runtimeHealthFor(deps, nowMs) };
    case "/v1/recent":
      return { entries: [], staleness };
    case "/v1/inbox":
      return { ready: [], drafting: [], notReady: [], staleness };
    case "/v1/daemon-health":
      return { pollIntervalMs: deps.daemonHealth?.defaultPollIntervalMs ?? DEFAULT_POLL_MS, repairLadder, staleness };
    case "/v1/feedback":
      return { entries: [], staleness };
    case "/v1/operator-activity":
      return {
        version: OPERATOR_ACTIVITY_CONTRACT_VERSION,
        state: "not-collected",
        source: "rmd:/v1/operator-activity",
        observedAt: fixedClock(nowMs).iso(),
        reason: "not-yet-collected",
        staleness,
      };
    default:
      return { staleness };
  }
}

/**
 * W1-T3718: SPLICE THE REPAIR LADDER'S STATE INTO A SURFACE THE OPERATOR ALREADY READS.
 *
 * MEASURED 2026-09-17: the fix rung could not spawn for ~90 minutes and the only trace was one
 * ledger row among 731 -- not on the board, not in `/v1/status`, not in daemon-health. This adds
 * no panel: `repairLadder` rides the two responses that already carry honest unavailability,
 * stating the ladder is down, since when, and for how long -- never a count of refusals.
 * A non-JSON or non-object body passes through untouched.
 */
export function withRepairLadder(route: Route, read: (nowMs: number) => RepairLadderState): Route {
  return spliceJsonField(route, "repairLadder", read);
}

/** W1-T2858: the production reader (one shared-state file read) unless a test injects one. */
function runtimeHealthFor(deps: ServeDeps, nowMs: number): FleetRuntimeHealth {
  const inject = deps.fleetRuntimeHealth?.read;
  return inject ? inject(deps.fleetControlRoot, nowMs) : readFleetRuntimeHealth(deps.fleetControlRoot, nowMs);
}

/**
 * W1-T2858: `GET /v1/status` gains `fleetRuntimeHealth`, the host heartbeat's runtime-contract verdict
 * (`healthy` | `drift` | `unknown`) read from shared state. One local file read: no Docker socket, no GitHub.
 */
export function withFleetRuntimeHealth(route: Route, read: (nowMs: number) => FleetRuntimeHealth): Route {
  return spliceJsonField(route, "fleetRuntimeHealth", read);
}

/**
 * W1-T5373: `GET /v1/status` gains `needsYou`, the needs-you composite's decision count read through the
 * shared consumer -- the same number the badge, the composite and each instance's now view report. No
 * composite (no read model, or none composed yet) is a named lower bound, never a zero.
 */
export function withStatusNeedsYou(route: Route, read: () => HumanGateProjection | undefined): Route {
  return spliceJsonField(route, "needsYou", () => {
    const projection = read();
    return projection ? consumeHumanGateCounts(projection) : unavailableHumanGateCounts("needs-you", NAV_BADGE_NO_COMPOSITE);
  });
}

function spliceJsonField(route: Route, field: string, read: (nowMs: number) => unknown): Route {
  return {
    ...route,
    handler: async (req, res, ctx) => {
      const buffer = new RouteResponseBuffer();
      await route.handler(req, buffer as unknown as import("node:http").ServerResponse, ctx);
      const nowMs = systemClock.now();
      const buffered = buffer.buffered(nowMs);
      const headers = { ...buffered.headers };
      let body: unknown;
      if (/application\/json/i.test(headers["content-type"] ?? "")) {
        try {
          body = JSON.parse(buffered.body);
        } catch (error) {
          // An unparseable JSON body is the route's own defect: it passes through byte-identical.
          console.error(JSON.stringify({ event: "serve.repair_ladder_splice_skipped", reason: (error as Error).message }));
          body = undefined;
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.writeHead(buffered.status, headers);
        res.end(buffered.body);
        return;
      }
      delete headers["content-length"];
      res.writeHead(buffered.status, headers);
      res.end(JSON.stringify({ ...(body as Record<string, unknown>), [field]: read(nowMs) }));
    },
  };
}

export function projectConsoleStatusRoute(route: Route, modelApprovals?: readonly ModelApproval[]): Route {
  if (route.method !== "GET" || route.path !== "/v1/status") return route;
  return {
    ...route,
    handler: async (req, res, ctx) => {
      const buffer = new RouteResponseBuffer();
      await route.handler(req, buffer as unknown as import("node:http").ServerResponse, ctx);
      const buffered = buffer.buffered(systemClock.now());
      const contentType = buffered.headers["content-type"] ?? "";
      if (!/application\/json/i.test(contentType)) {
        res.writeHead(buffered.status, buffered.headers);
        res.end(buffered.body);
        return;
      }
      res.writeHead(buffered.status, buffered.headers);
      res.end(JSON.stringify(projectConsoleStatusResponse(JSON.parse(buffered.body), modelApprovals, buffered.generatedAtMs)));
    },
  };
}

export function consoleBlockingRequestPathViolations(routes: readonly Route[]): ConsoleBlockingRequestPathViolation[] {
  const violations: ConsoleBlockingRequestPathViolation[] = [];
  for (const route of routes) {
    if (route.method !== "GET" || route.scope !== "read") continue;
    if (route.selfAuthenticated) continue;
    const source = route.handler.toString();
    for (const symbol of BLOCKING_REQUEST_PATH_SYMBOLS) {
      if (new RegExp(`\\b${symbol}\\b`).test(source)) violations.push({ route: `${route.method} ${route.path}`, symbol });
    }
  }
  return violations;
}

/**
 * W1-T14683: `/v1/status` without its reader's fields. `recap` and `sinceCheckpoint` are the only per-token fields
 * buildStatusRoute adds to the shared board snapshot; the shared copy carries an empty recap, and that reader's own
 * read (already started) brings theirs. A body that is not a JSON object is not shared.
 */
export function statusBodyWithoutReader(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined; // not JSON: never shared, so that reader waits for their own read as before
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const { recap: _recap, sinceCheckpoint: _since, ...shared } = parsed as Record<string, unknown>;
  return JSON.stringify({ ...shared, recap: [] });
}

/** W1-T14683: every mounted instance's status read, prewarmed at boot so its first reader finds a good body. */
export function instanceStatusPrewarmPaths(routes: readonly Route[]): string[] {
  return routes.filter((route) => route.method === "GET" && /^\/v1\/i\/[^/]+\/status$/.test(route.path)).map((route) => route.path);
}

export function boundConsoleReadRoute(
  route: Route,
  deps: ServeDeps,
  budgetMs: number = CONSOLE_READ_ROUTE_BUDGET_MS,
  options: Omit<ConsoleSnapshotCacheOptions, "budgetMs" | "fallbackBody"> = {},
  memory?: { registry: ServeMemoryRegistry; scope: string },
): Route {
  if (route.method !== "GET" || route.scope !== "read" || !CONSOLE_CACHED_READ_PATHS.has(route.path)) return route;
  const fallbackBody = (staleness: ConsoleResponseStaleness) => fallbackBodyForCachedRead(route.path, deps, staleness);
  // W1-T5175: a drop rebuilds the cache WITHOUT restoring from disk what the drop just shed.
  const cache = (afterDrop: boolean) =>
    createConsoleSnapshotCache(route, { ...options, ...(afterDrop ? { store: withoutRestore(options.store) } : {}), budgetMs, fallbackBody,
      ...(route.path === "/v1/status" ? { sharedBody: statusBodyWithoutReader } : {}) }).handler;
  if (!memory) return { ...route, handler: cache(false) };
  const droppable = droppableRouteCache(`legacy-cache:${memory.scope}:${route.path}`, LEGACY_CACHE_VIEWS[route.path], cache);
  memory.registry.add(droppable.holder);
  return { ...route, handler: droppable.handler };
}

/** W1-T7390: reuse an instance's fresh view before entering the legacy cache or ledger fold. */
function legacyReadFromView(route: Route, readModel: { source: ViewBodySource; instance: string } | undefined, budgetMs: number): Route {
  const view = route.path === "/v1/operator-activity" ? WORKSTREAMS_VIEW_NAME : route.path === "/v1/action-results" ? ACTIONS_VIEW_NAME : undefined;
  if (route.method !== "GET" || !view || !readModel) return route;
  const { source, instance } = readModel;
  return { ...route, handler: (req, res, ctx) => {
    const params = new URL(req.url ?? route.path, "http://localhost").searchParams;
    // The views are unfiltered and bounded: even a valid filter may need rows outside their bodies.
    if (params.size > 0) return route.handler(req, res, ctx);
    const entry = source.body(view, "");
    const version = view === WORKSTREAMS_VIEW_NAME ? WORKSTREAMS_VIEW_VERSION : ACTIONS_VIEW_VERSION;
    if (!entry || entry.version !== version) return route.handler(req, res, ctx);
    const data = entry.body.data as WorkstreamsData | ActionsData | undefined;
    const selected = data?.instances?.find((item) => item.instance === instance);
    const body = selected && ("activity" in selected ? selected.activity : selected.results);
    if (!body || body.state === "unavailable" || body.state === "not-collected") return route.handler(req, res, ctx);
    const now = systemClock.now();
    const sources = source.judge(entry.body.sources.filter((s) => s.instance === instance || s.name.endsWith(`:${instance}`)), now, entry);
    if (sources.length === 0 || sources.some((s) => s.state !== "fresh")) return route.handler(req, res, ctx);
    const asOf = oldestAsOf(sources);
    const text = JSON.stringify(body);
    writeBufferedResponse(req, res, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache" },
      body: text, generatedAtMs: Date.parse(entry.body.generatedAt), etag: snapshotEtag(text), jsonObject: true },
    { status: "fresh", stale: false, ageMs: asOf === null ? null : Math.max(0, now - Date.parse(asOf)),
      generatedAt: entry.body.generatedAt, refreshing: false, budgetMs });
  } };
}

export function boundConsoleReadRoutes(
  routes: readonly Route[],
  deps: ServeDeps,
  budgetMs: number = CONSOLE_READ_ROUTE_BUDGET_MS,
  memory?: { registry: ServeMemoryRegistry; scope: string },
  readModel?: { source: ViewBodySource; instance: string },
  instance?: string,
): Route[] {
  const generation = createConsoleWriteGeneration();
  const snapshots = deps.consoleSnapshots;
  const store = snapshots && createConsoleSnapshotStore({ dir: snapshots.dir, codeRev: deps.consoleSha ?? CONSOLE_SHA_UNKNOWN, log: deps.log });
  return routes.map((route) => invalidateSnapshotsOnWrite(legacyReadFromView(boundConsoleReadRoute(route, deps, budgetMs, { generation, store, log: deps.log, ...(instance ? { instance } : {}) }, memory), readModel, budgetMs), generation));
}

/**
 * Wrap a ledger `log` so every `github_app.token_refresh_failed` / `github_app.token_refreshed`
 * line it observes ALSO updates `state` IN PLACE — a live object {@link buildShellRoute}'s
 * handler (below) reads FRESH on every request, the same "read the state, don't cache a
 * snapshot" discipline that route's idle-reasons panel already follows (impl-FC). Every line is
 * forwarded to `log` completely UNCHANGED — this only ever OBSERVES what github-app.ts already
 * ledgers, never a second, divergent copy of its reasoning.
 */
function trackGithubCredentialState(
  log: RefreshOptions["log"] | undefined,
): { state: GithubCredentialState; log: (step: string, extra?: Record<string, unknown>) => void } {
  const state: GithubCredentialState = { armed: false };
  return {
    state,
    log: (step, extra) => {
      if (step === TOKEN_REFRESH_FAILED_STEP) {
        const reason = extra?.reason;
        state.lastFailureReason = typeof reason === "string" ? reason : "refresh failed";
      } else if (step === TOKEN_REFRESHED_STEP) {
        state.lastFailureReason = undefined;
      }
      log?.(step, extra);
    },
  };
}

/** Matches {@link buildBatchedGithub}'s own default `ttlMs` (status.ts) — kept as one named
 *  constant here rather than a bare literal so the two stay visibly the same number. */
export const DEFAULT_BOARD_PREWARM_MS = 15_000;

/**
 * W1-T999 — the serve board gateway's poll TTL, DERIVED FROM THE SWEEP DISTRIBUTION rather than
 * matching {@link buildBatchedGithub}'s bare 15s default the way {@link DEFAULT_BOARD_PREWARM_MS}
 * does. THE INCIDENT: `serveCommand` (run-task.ts) built its board gateway at that bare 15s
 * default against an always-on console, re-asking roughly ten times per sweep pass for an answer
 * that could not have changed between asks — 423 of 423 board fetches in the incident log failed,
 * retrying into the very secondary rate limit that outage held open for two hours.
 *
 * THE NUMBER. Re-measured at filing: the sweep's median pass is 2.6 minutes (156_000 ms) and its
 * p90 is 17 minutes. 150_000 ms sits AT (just under) the median — the board is never more than one
 * sweep behind while re-asking roughly once per sweep instead of ten times, and staying well under
 * the p90 keeps the board from reading as dead through the long tail. A round number was
 * deliberately NOT chosen; this is the median rounded down to keep the "never worse than one
 * sweep late" property exact rather than approximate.
 *
 * `serveCommand` threads this into BOTH `buildBatchedGithub`'s `ttlMs` and this module's own
 * `ServeDeps.boardGithubRefreshMs` (see {@link buildServeServer}), so the gateway's cache staleness
 * bound and the background prewarm cadence that re-warms it stay the SAME number rather than
 * drifting apart the way two independent literals would.
 */
export const DEFAULT_BOARD_POLL_TTL_MS = 150_000;

/**
 * W1-T183 default anomaly thresholds — how long a phase normally takes before a still-running
 * row is worth a second look. NOT a liveness verdict (W1-T179 owns "is this actually running");
 * purely a visual "this one is taking unusually long" flag. Keyed by status.ts's {@link Phase}
 * union, plus `default` for any value not listed (defensive — Phase is a closed set today, but
 * the client-side check is written against an arbitrary string key, never a hard-coded switch).
 */
export const DEFAULT_PHASE_ELAPSED_THRESHOLDS_MS: Record<string, number> = {
  recon: 15 * 60 * 1000,
  implement: 90 * 60 * 1000,
  review: 30 * 60 * 1000,
  "fix-rung": 45 * 60 * 1000,
  default: 60 * 60 * 1000,
};

/**
 * PRE-WARM (W1-T154, revised by the connected-client gate): schedule `github.warm()` (if it has
 * one — status.ts's `buildBatchedGithub` does) on a background tick, then every `refreshMs`.
 * `.unref()`'d so this never keeps a short-lived process (a test, a one-shot script) alive;
 * {@link buildServeServer} wires the returned `stop` function to the server's own `close` event
 * so the timer doesn't outlive it.
 *
 * THE FIRST WARM IS SCHEDULED FOR EVERY CALLER, WITH NO OPT-OUT (W1-T3192). `github.warm()`
 * resolves to a BLOCKING `gh pr list`, and this helper's ONLY production caller is
 * {@link gatePrewarmOnClients}, which invokes it from the 0 -> 1 viewer edge — an SSE request's
 * own handler. A synchronous warm there does not merely delay the connection that triggered it:
 * it holds the event loop for the whole round-trip to GitHub, so every concurrent request pays
 * too. That is the request-path block this task exists to remove, which is why the immediacy is
 * not a per-caller choice. `setTimeout(warm, 0)` keeps the warm immediate in background terms —
 * it lands well before the interval's first tick, so nothing goes colder than it was — while
 * handing the stream-open path straight back to the event loop. `stop()` cancels it, so a server
 * that closes before the warm fires never issues the fetch at all.
 */
export function prewarmBoardGithub(
  github: GitHub,
  refreshMs: number = DEFAULT_BOARD_PREWARM_MS,
  opts: { immediate?: boolean } = {},
): () => void {
  const warm = (): void => {
    try {
      github.warm?.();
    } catch {
      // The gateway records its own failure state; prewarming must never break stream open.
    }
  };
  // `immediate` DEFAULTS TRUE, so every existing caller is unchanged byte for byte.
  //
  // THE READ PATH PASSES FALSE, and the reason is measured. `warm()` is a blocking `gh pr list`;
  // on the SSE path it runs once per connection, but a read happens on every poll, so an immediate
  // warm there lands inside the very request that triggered it. Turning it on for reads without
  // this took test/serve.test.ts's 183-task first-paint from under its 2,000ms budget to 8,693ms —
  // the exact hazard W1-T3192 already scheduled this timeout to avoid, reintroduced on a hotter
  // path. The reader that starts the walk still pays its own cold read, exactly as today; every
  // poll after it finds the gateway warm.
  const first = opts.immediate === false ? undefined : setTimeout(warm, 0);
  first?.unref?.();
  const timer = setInterval(warm, refreshMs);
  timer.unref?.();
  return () => {
    if (first !== undefined) clearTimeout(first);
    clearInterval(timer);
  };
}

/**
 * Gate {@link prewarmBoardGithub} on connected clients (W1-T154 zero-viewer burn).
 * Unconditional warming issued `gh pr list --state all --limit 1000` every 15s even unwatched;
 * the 2026-07-28 incident exhausted GraphQL quota, blinding sweep and delaying review.
 * Refcount service.ts's {@link SseRoute.subscribe}/request-close unsubscribe edges directly.
 * - Zero clients: no timer or warm call.
 * - First client/reconnect: warm next tick, never on the subscriber stack, then every refreshMs.
 * - Additional clients: share that one timer; last disconnect clears it without dangling handles.
 * No boot warm: GET /v1/status before a viewer pays the lazy `buildBatchedGithub.index()` fetch.
 * That first-request latency preserves correctness while avoiding unobserved polling.
 * Falsifier: test/serve-prewarm-clientgate.test.ts.
 */
export function gatePrewarmOnClients(
  route: SseRoute,
  github: GitHub,
  refreshMs: number = DEFAULT_BOARD_PREWARM_MS,
  deps: { clock?: Clock; setInterval?: typeof setInterval; clearInterval?: typeof clearInterval } = {},
): { route: SseRoute; stop: () => void; noteRead: () => void } {
  let clients = 0;
  let stopPrewarm: (() => void) | undefined;
  const clock = deps.clock ?? systemClock;
  const setTimer = deps.setInterval ?? setInterval;
  const clearTimer = deps.clearInterval ?? clearInterval;
  let lastRead: number | undefined;
  let idleCheck: ReturnType<typeof setInterval> | undefined;

  const stop = (): void => {
    stopPrewarm?.();
    stopPrewarm = undefined;
    if (idleCheck !== undefined) {
      clearTimer(idleCheck);
      idleCheck = undefined;
    }
  };

  const start = (immediate: boolean): void => {
    if (stopPrewarm === undefined) stopPrewarm = prewarmBoardGithub(github, refreshMs, { immediate });
  };

  /**
   * A POLLING READER IS A VIEWER. The product console reads `GET /v1/status` on a timer and never
   * opens the SSE stream, so `clients` was 0 forever and the warm walk never started — every
   * request paid the cold GitHub walk synchronously on the main thread. MEASURED 2026-09-16 on the
   * live daemon, 39 minutes after boot, so this is not a cold-start effect:
   *
   *     /v1/status         66-80s
   *     /v1/inbox          64-100s (one timed out)
   *     /v1/daemon-health  64.5s   <- 296 bytes, queued behind the above
   *
   * This is the SAME blind spot W1-T3610 fixed for the recycle gate, which also counted only
   * subscribers and also concluded nobody was watching while an operator sat reading.
   *
   * NOT A WEAKENING OF W1-T154's GATE. Its purpose is that an UNWATCHED daemon must not burn
   * GitHub quota on a timer for nobody, and that still holds exactly: no subscriber and no recent
   * read means no prewarm. A reader is simply not "nobody".
   */
  const noteRead = (): void => {
    lastRead = clock.now();
    start(false);
    if (idleCheck !== undefined) return;
    // THE IDLE BOUND IS DERIVED, NOT INVENTED: if nobody has read within one refresh cycle, the
    // next refresh would be for nobody, which is precisely what the gate exists to prevent. Tying
    // it to `refreshMs` means there is no second number to keep in step with the first.
    idleCheck = setTimer(() => {
      if (clients > 0) return;
      if (lastRead !== undefined && clock.now() - lastRead <= refreshMs) return;
      stop();
    }, refreshMs);
    idleCheck.unref?.();
  };

  return {
    stop,
    noteRead,
    route: {
      ...route,
      subscribe: (send, req) => {
        const unsubscribe = route.subscribe(send, req);
        clients += 1;
        // 0 -> 1 ONLY. A second viewer must not start a second timer (which would double the
        // very call rate this exists to bound) and must not re-warm off-cadence. `start` is
        // idempotent, so a subscriber arriving while a reader already warmed it changes nothing.
        if (clients === 1) start(true);
        let released = false;
        return () => {
          // service.ts invokes this exactly once per connection, but a defensive latch keeps a
          // double-release from underflowing the count — a negative count would never reach 0
          // again and would strand the timer running with zero viewers, which is the bug.
          if (released) return;
          released = true;
          unsubscribe();
          clients -= 1;
          // A READER MAY STILL BE WATCHING. Stopping on the last subscriber alone would undo the
          // warm walk under a polling console that never subscribed in the first place.
          if (clients === 0 && (lastRead === undefined || clock.now() - lastRead > refreshMs)) stop();
        };
      },
    },
  };
}

/** The checkout this process's code was loaded from — `src/lib/serve.ts` walks up three levels. */
export function serveRepoDir(): string {
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}
/** What {@link resolveConsoleSha} reports when the sha genuinely cannot be resolved. */
export const CONSOLE_SHA_UNKNOWN = "unknown";
/**
 * The sha of the CODE THIS CONSOLE PROCESS LOADED — resolved ONCE, from the directory the running
 * module was loaded from (`import.meta.url`), never from cwd and NEVER re-read per request.
 *
 * WHY THAT MATTERS MORE THAN IT LOOKS. `rmd serve` loads its code once via tsx and the deploy
 * supervisor's console restart sits behind a short-circuit a manual checkout pull consumes, so the
 * console can serve days-old code against a current checkout — observed running 3f6a1d1 while the
 * checkout was a0d96a9, and serving 2026-07-29 code through every merge for two days. A version
 * re-read from the checkout at request time would ALWAYS match the checkout and therefore always
 * look current: it would rebuild the very bug this exists to detect. Captured at start, it cannot.
 *
 * This mirrors the daemon's `bootHeadSha` (PR #1054, src/run-task.ts) exactly in intent — the
 * loaded module's own directory — adjusted for depth: that call site is `src/run-task.ts` and
 * walks up two levels; this file is `src/lib/serve.ts` and therefore walks up three.
 *
 * NEVER FATAL. Every failure mode (no git, no repo, detached, git absent from PATH) returns
 * {@link CONSOLE_SHA_UNKNOWN}. The console is the operator's live diagnostic surface; a console
 * that will not start is strictly worse than one that cannot name its own sha.
 */
export function resolveConsoleSha(
  exec: (dir: string) => string = (dir) =>
    execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).toString(),
): string {
  try {
    const sha = exec(serveRepoDir()).trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : CONSOLE_SHA_UNKNOWN;
  } catch {
    return CONSOLE_SHA_UNKNOWN;
  }
}
/**
 * W1-T2229: `bootSha` (captured once, {@link resolveConsoleSha}) vs `currentSha` (the SAME
 * primitive called again, fresh, at the moment this runs) — the whole trigger design (i) asks
 * for: a comparison, never a timer. {@link CONSOLE_SHA_UNKNOWN} on EITHER side means "can't
 * tell", and an unresolved sha is never read as evidence of drift — a transient git failure (no
 * git on PATH, detached HEAD, an unreadable repo) degrades to "assume fresh", never to an exit
 * decided on a guess. Design (vi)'s pin — "a console whose boot sha still matches the tree never
 * exits" — holds for the degenerate case where both sides independently failed to resolve, too:
 * `unknown === unknown` is EQUAL, not stale.
 */
export function isConsoleCodeStale(bootSha: string, currentSha: string): boolean {
  if (bootSha === CONSOLE_SHA_UNKNOWN || currentSha === CONSOLE_SHA_UNKNOWN) return false;
  return bootSha !== currentSha;
}
/**
 * How far behind the running code is, as a count of commits — the "how much" half of change
 * pressure, against {@link consoleRecyclePatienceMs}'s "how long".
 *
 * NEVER FATAL, and never a network read: the on-disk checkout is already advanced by the daemon's
 * own sync, so this is a local `rev-list`. Every failure mode returns `undefined`, which
 * {@link consoleRecyclePatienceMs} reads as "no pressure evidence" and therefore as maximum
 * patience — an unreadable backlog must never become a reason to interrupt an operator.
 */
export function resolveCommitsBehind(
  bootSha: string,
  exec: (dir: string, range: string) => string = (dir, range) =>
    execFileSync("git", ["-C", dir, "rev-list", "--count", range], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).toString(),
): number | undefined {
  if (bootSha === CONSOLE_SHA_UNKNOWN) return undefined;
  try {
    const moduleDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    const n = Number(exec(moduleDir, `${bootSha}..HEAD`).trim());
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  } catch (error) {
    // Best-effort only, per this function's own contract above: a missing git, a detached
    // worktree, or a boot sha the checkout has since lost (rebase, shallow clone) all read as "no
    // evidence" to consoleRecyclePatienceMs, never as a caller-visible failure. Recorded so a
    // persistently unreadable backlog is diagnosable instead of silently maximal patience forever.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`resolveCommitsBehind: ${reason}`);
    return undefined;
  }
}

/** The patience a console with NOBODY watching would need. It has none: a free moment is free. */
export const RECYCLE_PATIENCE_FREE_MS = 0;

/** The patience at one commit behind — the longest this gate will ever make a merged fix wait
 *  while somebody is watching. Not a threshold: {@link consoleRecyclePatienceMs} divides it, so
 *  every backlog size gets its own budget and none of them is a cliff. */
export const RECYCLE_PATIENCE_BASE_MS = 60 * 60_000;

// Why: the 3h25m of stale service the edge-only trigger actually produced —
// docs/forensics/serve.md#change-pressure-as-a-shrinking-budget
/**
 * CHANGE PRESSURE, AS A SHRINKING BUDGET RATHER THAN A THRESHOLD.
 *
 * W1-T2229 built this gate to exit at "a moment that costs nothing" — zero SSE subscribers and
 * zero in-flight writes — and explicitly never on a schedule. That is right whenever such a
 * moment arrives, and on a watched console it does not arrive: a tab left open never produces
 * the zero-client edge, and between edges nothing re-asks the question at all.
 *
 * So patience is a function of the backlog instead: zero with nobody watching, and otherwise
 * {@link RECYCLE_PATIENCE_BASE_MS} DIVIDED by the backlog — an hour at one commit behind, ~70s
 * at fifty. No cliff anywhere on that curve and no reading of "too stale", only a budget that
 * shrinks as the reason to recycle grows. Self-healing: a recycle resets the backlog to zero.
 *
 * WHAT PRESSURE NEVER BUYS: an in-flight write. That stays absolute in
 * {@link gateStaleCodeExit} — this module drains nothing, so exiting mid-write drops the request
 * and orphans whatever it spawned. Pressure decides whether to interrupt a READER, and the cost
 * of being wrong there is a reconnect the shell's last-snapshot cache repaints through.
 *
 * An `undefined` commitsBehind is "no evidence", and no evidence must not read as pressure —
 * it yields {@link Number.POSITIVE_INFINITY}, i.e. wait for a genuinely free moment.
 */
/**
 * HOW MUCH ATTENTION A READ IS STILL WORTH, decaying by half every minute.
 *
 * The recycle gate asked "is anyone SUBSCRIBED", counting SSE clients on
 * /v1/status/stream. That was the right question when the only console was the shell this
 * daemon serves itself. It is the wrong question now: the product console is a separate Next.js
 * application that POLLS /v1/status over HTTP every 3s and never opens a stream, so an operator
 * reading it is invisible to the gate, patience reads as zero, and the daemon recycles out from
 * under him.
 *
 * MEASURED 2026-09-15: the boot window after a recycle is 86.5s, during which cloudflared logs
 * "connection refused" and then "connection reset by peer" against remudero-serve:4317 and the
 * console reports every surface unavailable. The operator hit exactly that.
 *
 * A HALF-LIFE RATHER THAN A WINDOW, because a window is a cliff and this is a question of
 * degree: a surface polled seconds ago is being watched, one last read ten minutes ago is not,
 * and there is no instant in between where the answer flips. No reads at all is exactly zero,
 * which keeps an unwatched daemon recycling as freely as it does today.
 */
export const READ_ATTENTION_HALF_LIFE_MS = 60_000;

export function readAttention(msSinceLastRead: number | undefined): number {
  if (msSinceLastRead === undefined || !Number.isFinite(msSinceLastRead) || msSinceLastRead < 0) return 0;
  return Math.pow(0.5, msSinceLastRead / READ_ATTENTION_HALF_LIFE_MS);
}

export function consoleRecyclePatienceMs(
  clients: number,
  commitsBehind: number | undefined,
  msSinceLastRead?: number,
): number {
  // ATTENTION, not subscription: an SSE client counts as one watcher, and a recent read counts
  // as a fraction of one that decays. Both zero is the genuinely free moment.
  const attention = clients + readAttention(msSinceLastRead);
  if (attention <= 0) return RECYCLE_PATIENCE_FREE_MS;
  if (commitsBehind === undefined || commitsBehind <= 0) return Number.POSITIVE_INFINITY;
  return (RECYCLE_PATIENCE_BASE_MS * attention) / commitsBehind;
}

/** How often the gate re-asks the question while somebody is watching. Slow on purpose: this is
 *  the ONE thing W1-T2229 refused, and the refusal's reason was cost — a `git rev-parse` per
 *  check. At this cadence that is one cheap local command a minute, and only while the process is
 *  up, against the 3h25m of stale service the edge-only trigger actually produced. */
export const RECYCLE_RECHECK_MS = 60_000;

/** One read of the gateway's own checkout, and whether it warrants the freshness restart. */
export interface GatewayCheckoutAssessment {
  state: GatewayCheckoutState;
  /** Behind AND clean: the entrypoint fast-forwards only a clean tree on boot. */
  restartDue: boolean;
  reloadPlanAt?: string;
  /** origin/main's sha when the checkout is behind: what a handoff requested now would serve. */
  targetSha?: string;
  /** W1-T12706: behind, clean, and every changed path is one serve reads per request or never loads. */
  advanceInPlace?: CheckoutAdvance;
}

/** A fast-forward of serve's checkout that keeps the running generation and its warm read model. */
interface CheckoutAdvance {
  fromSha: string;
  toSha: string;
  changedPaths: string[];
  run: () => Promise<{ advanced: true } | { advanced: false; reason: string }>;
}

/** The entrypoint's sync_tree step (`git checkout --detach`), only from the sha the diff was read at
 *  and only on a clean tree. Anything else refuses, and the gate falls back to a handoff. */
async function advanceCheckout(git: (args: string[]) => string | Promise<string>, fromSha: string, toSha: string): Promise<{ advanced: true } | { advanced: false; reason: string }> {
  try {
    const head = (await git(["rev-parse", "HEAD"])).trim();
    if (head !== fromSha) return { advanced: false, reason: `the checkout moved to ${head}` };
    if ((await git(["status", "--porcelain", "-uno"])).trim().length > 0) return { advanced: false, reason: "the checkout became dirty" };
    await git(["checkout", "--quiet", "--detach", toSha]);
    const landed = (await git(["rev-parse", "HEAD"])).trim();
    return landed === toSha ? { advanced: true } : { advanced: false, reason: `the checkout is at ${landed} after the move` };
  } catch (err) {
    return { advanced: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** {@link assessGatewayCheckout}'s seams; every git call is injectable so a test stays hermetic. */
export interface GatewayCheckoutDeps {
  repoDir: string;
  env?: Record<string, string | undefined>;
  git?: (args: string[]) => string | Promise<string>;
  /** The network half, run OFF the event loop. Defaults to an async `git fetch --quiet origin`. */
  fetch?: () => Promise<void>;
  clock?: Clock;
  /** A generation under the serve supervisor: it asks for a handoff, so it must read past the boot-sync guard. */
  supervised?: boolean;
}

function defaultGatewayFetch(repoDir: string): () => Promise<void> {
  return () =>
    new Promise((resolve, reject) => {
      execFile("git", ["-C", repoDir, "fetch", "--quiet", "origin"], { timeout: GATEWAY_FETCH_TIMEOUT_MS }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
}

/** `status --porcelain` lines to paths. Read raw: the status column can start with a space. */
function porcelainPaths(raw: string | undefined): string[] {
  return (raw ?? "")
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
}

/** W1-T4229 — {@link checkServiceFreshness}'s read with an async fetch and NO material-path filter
 *  (managed-repos.json, behind the measured `[]`, is "immaterial"); unreadable is "unknown", never 0. */
export async function assessGatewayCheckout(deps: GatewayCheckoutDeps): Promise<GatewayCheckoutAssessment> {
  const env = deps.env ?? process.env;
  // Keep the existing child/output/abort bounds. Awaiting an execFileSync wrapper would still
  // block the serving loop; the default must reach asyncGit's actual execFile boundary.
  const localGit = asyncGit(deps.repoDir);
  const git = deps.git ?? ((args: string[]) => boundGitCall(localGit, args, GATEWAY_FETCH_TIMEOUT_MS));
  const clock = deps.clock ?? systemClock;
  const readOrUnknown = async <T>(read: () => T | Promise<T>): Promise<T | "unknown"> => {
    try {
      return await read();
    } catch {
      // Unreadable reads "unknown", never a healthy default; the caller shows it.
      return "unknown";
    }
  };
  const unknown = (detail: string): GatewayCheckoutAssessment => ({ state: {
    head: "unknown",
    behindBy: "unknown",
    dirty: "unknown",
    checkedAt: clock.iso(),
    detail,
  }, restartDue: false });
  const localState = async (detail: string): Promise<GatewayCheckoutAssessment> => {
    const head = await readOrUnknown(async () => (await git(["rev-parse", "HEAD"])).trim());
    const dirty = await readOrUnknown(async () => (await git(["status", "--porcelain", "-uno"])).trim().length > 0);
    const finalHead = await readOrUnknown(async () => (await git(["rev-parse", "HEAD"])).trim());
    if (head !== finalHead) return unknown(`${detail}; checkout identity changed during local reads`);
    return { state: { head: head || "unknown", behindBy: "unknown", dirty, checkedAt: clock.iso(), detail }, restartDue: false };
  };
  const refuse = (): string => {
    throw new Error("guard probe");
  };
  if (checkServiceFreshness(deps.repoDir, env, { git: refuse, ignoreReentrancyGuard: deps.supervised === true }).status === "guarded") {
    return localState("guarded environment: freshness is not assessed here");
  }
  let fetchError: string | undefined;
  try {
    await (deps.fetch ?? defaultGatewayFetch(deps.repoDir))();
  } catch (err) {
    // Carried into the read below, which reports `degraded` rather than trusting a stale ref.
    fetchError = err instanceof Error ? err.message : String(err);
  }
  if (fetchError !== undefined) return localState(`git fetch origin failed in ${deps.repoDir}: Error: ${fetchError}`);

  // Capture only the reads the existing policy needs, then replay their outcomes into that
  // policy. The replay never starts a child, and a failed read remains an error, not an empty
  // result. Keeping this adapter local avoids changing the shared daemon freshness policy.
  const seen = new Map<string, { output: string } | { error: unknown }>();
  const capture = async (args: string[]): Promise<string | undefined> => {
    try {
      const output = await git(args);
      seen.set(args.join(" "), { output });
      return output;
    } catch (error) {
      seen.set(args.join(" "), { error: error });
      return undefined;
    }
  };
  const head = await capture(["rev-parse", "HEAD"]);
  const origin = await capture(["rev-parse", "origin/main"]);
  const status = await capture(["status", "--porcelain", "-uno"]);
  if (head === undefined || origin === undefined || status === undefined || !head.trim() || !origin.trim()) {
    const failures = [...seen].flatMap(([command, result]) => "error" in result ? [`${command}: ${String(result.error)}`] : []);
    return unknown(`could not read a complete gateway checkout assessment${failures.length ? `; ${failures.join("; ")}` : "; empty checkout identity"}`);
  }
  const range = `${head.trim()}..${origin.trim()}`;
  if (head.trim() !== origin.trim()) {
    await capture(["diff", "--name-only", range]);
    await capture(["log", "--format=%x1e%H%x1f%s", "--name-only", range]);
  }
  const svc = checkServiceFreshness(deps.repoDir, env, {
    ignoreReentrancyGuard: deps.supervised === true,
    git: (args) => {
      if (args[0] === "fetch") {
        return "";
      }
      const result = seen.get(args.join(" "));
      if (result === undefined) throw new Error(`gateway checkout read was not captured: ${args.join(" ")}`);
      if ("error" in result) throw result.error;
      return result.output;
    },
  });
  if (svc.status !== "assessed") {
    return unknown(svc.status === "degraded" ? svc.reason : "guarded");
  }
  const dirtyPaths = porcelainPaths(status);
  const behindBy: number | "unknown" =
    svc.behind === null
      ? 0
      : await readOrUnknown(async () => {
          const raw = (await git(["rev-list", "--count", range])).trim();
          const n = Number(raw);
          if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`unparseable rev-list count: ${raw}`);
          return n;
        });
  // A checkout or fetched ref can move across awaits. Never combine an old diff/count with a
  // new identity or newly dirty tree when deciding a reload or handoff. A normal later pass
  // can assess the new state; this pass must publish its uncertainty.
  const finalHead = await readOrUnknown(() => git(["rev-parse", "HEAD"]));
  const finalOrigin = await readOrUnknown(() => git(["rev-parse", "origin/main"]));
  const finalStatus = await readOrUnknown(() => git(["status", "--porcelain", "-uno"]));
  if (head !== finalHead || origin !== finalOrigin || status !== finalStatus) {
    return unknown("gateway checkout changed or became unreadable during assessment");
  }
  const state: GatewayCheckoutState = {
    head: head.trim(),
    behindBy,
    dirty: svc.dirty,
    ...(svc.dirty ? { dirtyPaths } : {}),
    checkedAt: clock.iso(),
  };
  // NEVER DIRTY: the entrypoint refuses to sync it, so the restart would loop on the same sha.
  const relevant = svc.behind !== null && behindBy !== 0 && serveRestartRelevant(svc.behind.changedPaths);
  // RELOADED EVEN WHEN RELEVANT: a code handoff now waits out SERVE_HANDOFF_COALESCE_MS, and the plan
  // half of a mixed merge must not wait with it. A plan the old code cannot parse keeps the old one.
  const reloadPlanAt = svc.behind !== null && behindBy !== 0 && touchesReloadablePlan(svc.behind.changedPaths) ? svc.behind.newSha : undefined;
  const fromSha = head.trim();
  const toSha = svc.behind?.newSha;
  const advanceInPlace: CheckoutAdvance | undefined =
    toSha !== undefined && typeof behindBy === "number" && behindBy > 0 && !svc.dirty && !relevant && touchesPerRequestPath(svc.behind?.changedPaths)
      ? { fromSha, toSha, changedPaths: [...(svc.behind?.changedPaths ?? [])], run: () => advanceCheckout(git, fromSha, toSha) }
      : undefined;
  return {
    state,
    restartDue: !svc.dirty && relevant,
    ...(reloadPlanAt === undefined ? {} : { reloadPlanAt }),
    ...(advanceInPlace === undefined ? {} : { advanceInPlace }),
    ...(svc.behind === null ? {} : { targetSha: svc.behind.newSha }),
  };
}

/** OPERATOR RULING 2026-10-06: a generation asks for a code handoff at most once per this window,
 *  measured from its boot or its last ask, so every merge landing meanwhile rides ONE handoff (each
 *  cost ~55 s of cold prewarm, ~95 a day). Plan-only advances still reload in place at once. */
export const SERVE_HANDOFF_COALESCE_MS = 15 * 60_000;

/** W1-T4229 BACKSTOP: fires only on a connection that never ends by itself (SSE, a hung client). */
export const SERVE_RESTART_DRAIN_BOUND_MS = 10_000;
/** W1-T10290, OPEN OPERATOR DECISION: whether serve's read-model oracle children start under the daemon's
 *  `daemonMemory.heapGrowingPercent`. False until the operator rules: the plumbing ships with an empty flag list. */
const SERVE_CHILDREN_UNDER_GROWTH_POLICY = false;

/** {@link gateStaleCodeExit}'s constructor deps — every side effect injectable, same discipline
 *  {@link gatePrewarmOnClients} already follows for this module's other refcount gate. */
export interface StaleCodeExitDeps {
  /** The sha captured at boot — {@link ServeDeps.consoleSha} ?? {@link resolveConsoleSha}(),
   *  resolved ONCE by the caller and handed in, never re-resolved by this gate. */
  bootSha: string;
  /** Re-resolve the CURRENT on-disk sha, fresh, uncached — defaults to {@link resolveConsoleSha}
   *  itself (the identical primitive, called again). Injectable so a test never shells to git. */
  resolveCurrentSha?: () => string;
  /** Ends the process — defaults to `process.exit`. Injectable so a test observes the call
   *  instead of the test runner actually dying under it. */
  exit?: (code: number) => void;
  /** The backlog behind {@link bootSha} — defaults to {@link resolveCommitsBehind}. */
  resolveCommitsBehind?: (bootSha: string) => number | undefined;
  /** The clock patience is measured against — src/lib/clock.ts's port, never a bare
   *  millis-function field: clock-signature-census ratchets that legacy signature per file, and
   *  this port is what it ratchets toward. Defaults to {@link systemClock}. */
  clock?: Clock;
  /** Starts the slow re-check while somebody is watching, and returns its stop function.
   *  Injectable so a suite steps the cadence by hand rather than waiting on a real interval. */
  scheduleRecheck?: (run: () => void, ms: number) => () => void;
  /** When a read-scoped request was last served, so a POLLING console counts as watched — see
   *  {@link readAttention}. Absent means no read has been observed and the gate behaves exactly
   *  as it did before this seam existed. */
  lastReadAt?: () => number | undefined;
  /** One ledger line naming the decision, mirroring {@link ServiceOptions.log}. */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** Synchronous cleanup immediately before the process exit. The analytics cache supplies its
   * stop hook here because `process.exit` does not emit the HTTP server's `close` event. */
  beforeExit?: () => void;
  /** W1-T4229: {@link assessGatewayCheckout}, run at each re-check. */
  assessCheckout?: () => Promise<GatewayCheckoutAssessment>;
  /** W1-T4229: {@link createServeDrain}'s drain; absent, the exit is immediate as before. */
  drain?: () => Promise<void>;
  changedPathsSince?: ChangedPathsReader;
  reloadPlan?: (ref: string) => Promise<boolean>;
  /** W1-T13615: a supervised generation's tree never moves (E43), so its threads follow a pin, not their files. Pin the
   *  plan at {@link bootSha} at once: until main's next plan change, every thread with no pin re-stats each plan shard
   *  on every pass (37 ms on the host, 2026-11-18). */
  pinBootPlan?: boolean;
  requestHandoff?: (detail: Record<string, unknown>) => void;
  /** W1-T14987: judges bootSha..target off the loop; its verdict rides the ask as `serveOnly`, which the supervisor reads
   *  to waive its handoff spacing for a merge that changes only serve's own code. Absent, the ask is as before. */
  serveOnlyAdvance?: ServeOnlyAdvanceReader;
  /** When this generation booted, the first anchor of {@link SERVE_HANDOFF_COALESCE_MS}; defaults to construction. */
  bootedAt?: number;
}
/** What {@link gateStaleCodeExit} hands back — a wrapper for the console's ONE SSE route and a
 *  wrapper for each HIGH-tier write route, both feeding the SAME internal decision. */
export interface StaleCodeExitGate {
  /** Wrap the console's SSE route so every open/close edge is refcounted against this gate too —
   *  a SECOND, independent tap on the identical subscribe/unsubscribe edges
   *  {@link gatePrewarmOnClients} already refcounts (rationale (4)), never a new tracking layer. */
  wrapSse(route: SseRoute): SseRoute;
  /** Wrap a HIGH-tier write route so its full request lifetime — call-in to the response actually
   *  finishing or the connection closing — counts as in-flight. */
  wrapWrite(route: Route): Route;
  checkout(): GatewayCheckoutState | undefined;
  /** What the cadence runs; resolves once its checkout read has landed and been acted on. */
  recheck(): Promise<void>;
  stop(): void;
  handover(reason: string): Promise<void>;
}
/**
 * W1-T2229 design: the console notices its OWN code is stale and ends its own process — at a
 * moment that costs nothing, never on a schedule. `RestartPolicy: unless-stopped` (rationale (2),
 * unchanged by this task) restarts on a CLEAN exit, so `exit(0)` here is what turns "a merged fix
 * reaches this console" from "a human restarts it" into "the next time nobody is watching and
 * nothing is writing, it restarts itself."
 *
 * THE DECISION POINT FIRES ONLY AT THE TWO EDGES THAT CAN NEWLY SATISFY BOTH CONDITIONS — an SSE
 * client disconnecting, or a HIGH-tier write finishing — NEVER on an interval (design (i)).
 * Between those edges nothing calls {@link isConsoleCodeStale} at all: an idle console with a
 * viewer still attached, or one mid-write, is never even asked the question, so the sha is
 * re-resolved (a `git rev-parse`, not free) only at the instant an exit is actually a candidate.
 *
 * THE TWO CONDITIONS ARE AND-ED (design (iii)), and this gate is why: zero SSE subscribers with a
 * write still in flight must not exit mid-write (rationale (6): this module drains nothing, so an
 * exit today would drop the request and orphan a spawn already handed off), and zero in-flight
 * writes with a viewer still watching must not exit out from under an operator for no reason
 * (rationale (5): a quiet stream is not an idle process, but neither is a watched one).
 *
 * NOT COVERED, NAMED RATHER THAN GLOSSED (design (iv)): a detached spawn (`ratify.approve`) that
 * outlives the HTTP request which triggered it reads zero on {@link wrapWrite}'s counter the
 * moment that request returns, even while the spawned work continues outside it. Whether the exit
 * must also wait on such a handoff is the one genuinely open question design (iv) names and this
 * shard does not settle — this gate covers exactly the in-flight HTTP request, nothing broader.
 */
/**
 * Records that a read-scoped route was served, for {@link readAttention}.
 *
 * READ SCOPE ONLY, AND DELIBERATELY NOT EVERY ROUTE. A webhook delivery is not an operator
 * watching — `/v1/hooks/github` carried 1341 of the 1423 requests reaching the tunnel on
 * 2026-09-15 — so counting it would report constant attention and the gate would never recycle.
 * What the gate needs to know is whether a HUMAN surface is being read.
 */
export function stampReadWith(route: Route, stamp: (req: import("node:http").IncomingMessage) => void): Route {
  if (route.scope !== "read" || route.path === VIEW_EVENTS_PATH) return route;
  return {
    ...route,
    handler: (req, res, ctx) => {
      stamp(req);
      return route.handler(req, res, ctx);
    },
  };
}

/** Keep the board projection at its active cadence only while the status surface has a reader. */
function trackBoardProjectionClients(
  source: { setClientPresence?(present: boolean): void } | undefined,
  idleMs = BOARD_PROJECTION_IDLE_INTERVAL_MS,
): { noteStatusRead(): void; wrap(route: SseRoute): SseRoute; stop(): void } {
  let streamClients = 0;
  let lastStatusReadAt: number | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let present = false;
  const update = (): void => {
    const next = streamClients > 0 || (lastStatusReadAt !== undefined && systemClock.now() - lastStatusReadAt < idleMs);
    if (next === present) return;
    present = next;
    source?.setClientPresence?.(next);
  };
  const expireReadAttention = (): void => {
    expiry = undefined;
    if (lastStatusReadAt === undefined) return;
    const remaining = idleMs - (systemClock.now() - lastStatusReadAt);
    if (remaining > 0) {
      expiry = setTimeout(expireReadAttention, remaining);
      expiry.unref?.();
      return;
    }
    lastStatusReadAt = undefined;
    update();
  };
  const scheduleExpiry = (): void => {
    if (expiry) clearTimeout(expiry);
    expiry = setTimeout(expireReadAttention, idleMs);
    expiry.unref?.();
  };
  source?.setClientPresence?.(false);
  return {
    noteStatusRead() {
      lastStatusReadAt = systemClock.now();
      scheduleExpiry();
      update();
    },
    wrap(route) {
      return {
        ...route,
        subscribe: (send, req) => {
          streamClients++;
          update();
          let unsubscribe: () => void;
          try {
            unsubscribe = route.subscribe(send, req);
          } catch (error) {
            streamClients = Math.max(0, streamClients - 1);
            update();
            throw error;
          }
          let closed = false;
          return () => {
            if (closed) return;
            closed = true;
            try {
              unsubscribe();
            } finally {
              streamClients = Math.max(0, streamClients - 1);
              update();
            }
          };
        },
      };
    },
    stop() {
      if (expiry) clearTimeout(expiry);
      expiry = undefined;
      lastStatusReadAt = undefined;
      streamClients = 0;
      update();
    },
  };
}

export function gateStaleCodeExit(deps: StaleCodeExitDeps): StaleCodeExitGate {
  const resolveCurrentSha = deps.resolveCurrentSha ?? resolveConsoleSha;
  const exit = deps.exit ?? ((code: number) => exitWithin(code));
  const log = deps.log ?? (() => {});
  const commitsBehindOf = deps.resolveCommitsBehind ?? resolveCommitsBehind;
  const clock = deps.clock ?? systemClock;
  const scheduleRecheck =
    deps.scheduleRecheck ??
    ((run, ms) => {
      const timer = setInterval(run, ms);
      timer.unref?.();
      return () => clearInterval(timer);
    });
  let clients = 0;
  let inFlightWrites = 0;
  /** When the code FIRST read stale, so patience is measured from the change landing rather than
   *  from whenever a re-check happened to notice it. Cleared if it somehow reads fresh again. */
  let staleSince: number | undefined;
  let checkout: GatewayCheckoutAssessment | undefined;
  let exiting = false;
  let handoffAsked: string | undefined;
  let exited: Promise<void> | undefined;
  let dirtyReported: string | undefined;
  let windowFrom = deps.bootedAt ?? clock.now();
  let coalescing: { firstSeenSha: string; firstSeenAt: number } | undefined;
  let advancing = false;
  let advanceRefused: string | undefined;
  const readChangedPaths = deps.changedPathsSince ?? ((boot, target) => changedPathsSince(boot, target, serveRepoDir()));
  const relevance = new Map<string, boolean | "pending">();
  let headPlanRef: string | undefined = deps.pinBootPlan === true && deps.bootSha !== CONSOLE_SHA_UNKNOWN ? deps.bootSha : undefined;
  let originPlanRef: string | undefined;
  let planLoadedRef: string | undefined;
  let planReloading = false;
  const syncPlan = (): void => {
    const ref = originPlanRef ?? headPlanRef;
    if (!deps.reloadPlan || ref === undefined || ref === planLoadedRef || planReloading || exiting) return;
    planReloading = true;
    deps.reloadPlan(ref).then(
      (ok) => { if (ok) planLoadedRef = ref; },
      (err: unknown) => log("serve.plan_reload_failed", { ref, reason: err instanceof Error ? err.message : String(err) }),
    ).finally(() => { planReloading = false; });
  };
  const settleRelevance = (currentSha: string, read: ChangedPathsRead): void => {
    const relevant = serveRestartRelevant(read.diffUnreadable === undefined ? read.changedPaths : undefined);
    relevance.set(currentSha, relevant);
    if (!relevant && touchesReloadablePlan(read.changedPaths)) headPlanRef = currentSha;
    syncPlan();
    if (!relevant) log("serve.stale_code_not_loaded", { bootSha: deps.bootSha, currentSha, changedPaths: read.changedPaths });
    else if (read.diffUnreadable !== undefined) log("serve.restart_diff_unreadable", { bootSha: deps.bootSha, currentSha, reason: read.diffUnreadable });
  };
  const movedRelevantly = (currentSha: string): boolean => {
    const known = relevance.get(currentSha);
    if (known !== undefined) return known === true;
    relevance.set(currentSha, "pending");
    const read = readChangedPaths(deps.bootSha, currentSha);
    if (!(read instanceof Promise)) {
      settleRelevance(currentSha, read);
      return relevance.get(currentSha) === true;
    }
    read.then(
      (landed) => settleRelevance(currentSha, landed),
      (err: unknown) => settleRelevance(currentSha, { diffUnreadable: err instanceof Error ? err.message : String(err) }),
    ).then(maybeExit);
    return false;
  };

  const maybeExit = (): void => {
    if (exiting) return;
    syncPlan();
    // NEVER NEGOTIABLE: an exit mid-write drops the request, and a drain's bound could cut one.
    if (inFlightWrites !== 0) return;
    const move = checkout?.advanceInPlace;
    if (move && !advancing && checkout) {
      advancing = true;
      checkout = { ...checkout, advanceInPlace: undefined };
      void move.run().then((landed) => {
        if (landed.advanced) log("serve.checkout_advanced", { bootSha: deps.bootSha, fromSha: move.fromSha, toSha: move.toSha, changedPaths: move.changedPaths });
        else {
          advanceRefused = move.toSha;
          log("serve.checkout_advance_refused", { fromSha: move.fromSha, toSha: move.toSha, reason: landed.reason });
        }
      }).finally(() => {
        advancing = false;
        maybeExit();
      });
    }
    const currentSha = resolveCurrentSha();
    const codeStale = isConsoleCodeStale(deps.bootSha, currentSha) && movedRelevantly(currentSha);
    const checkoutBehind = checkout?.restartDue === true;
    if (!codeStale && !checkoutBehind) {
      staleSince = undefined;
      coalescing = undefined;
      return;
    }
    staleSince ??= clock.now();
    const localBehind = codeStale ? commitsBehindOf(deps.bootSha) : undefined;
    const originBehind = checkoutBehind && typeof checkout?.state.behindBy === "number" ? checkout.state.behindBy : undefined;
    const commitsBehind = localBehind === undefined && originBehind === undefined ? undefined : (localBehind ?? 0) + (originBehind ?? 0);
    const lastRead = deps.lastReadAt?.();
    const msSinceLastRead = lastRead === undefined ? undefined : Math.max(0, clock.now() - lastRead);
    const patienceMs = deps.requestHandoff ? 0 : consoleRecyclePatienceMs(clients, commitsBehind, msSinceLastRead);
    const staleForMs = clock.now() - staleSince;
    // Somebody is watching and the backlog has not yet earned the interruption. The re-check
    // below keeps asking, and the backlog grows on its own — which is what turns a watched
    // console from "never" into "soon enough" without ever reading a threshold.
    if (staleForMs < patienceMs) return;
    const decision = {
      bootSha: deps.bootSha,
      currentSha,
      clients,
      inFlightWrites,
      commitsBehind,
      staleForMs,
      patienceMs,
      msSinceLastRead,
      ...(checkout?.targetSha === undefined ? {} : { targetSha: checkout.targetSha }),
      ...(checkoutBehind ? { reason: "checkout_behind", checkout: checkout?.state } : {}),
    };
    if (deps.requestHandoff) {
      const key = `${currentSha} ${originBehind ?? ""}`;
      if (key === handoffAsked) return;
      const targetSha = checkout?.targetSha ?? currentSha;
      coalescing ??= { firstSeenSha: targetSha, firstSeenAt: clock.now() };
      const dueAt = windowFrom + SERVE_HANDOFF_COALESCE_MS;
      if (clock.now() < dueAt) return;
      handoffAsked = key;
      windowFrom = clock.now();
      // ONE ROW PER WINDOW, written when the deferred ask finally goes out, never per poll.
      if (coalescing.firstSeenAt < dueAt) {
        log("serve.handoff_coalesced", { firstSeenSha: coalescing.firstSeenSha, targetSha, waitedMs: clock.now() - coalescing.firstSeenAt, mergesAbsorbed: commitsBehind, windowMs: SERVE_HANDOFF_COALESCE_MS });
      }
      coalescing = undefined;
      log("serve.handoff_requested", decision);
      if (!deps.serveOnlyAdvance) return deps.requestHandoff(decision);
      const ask = deps.requestHandoff;
      void serveOnlyVerdict(deps.serveOnlyAdvance, deps.bootSha, checkout?.targetSha).then((serveOnly) => ask({ ...decision, serveOnly }));
      return;
    }
    log("serve.stale_code_exit", decision);
    void drainThenExit();
  };
  // exit(0): unless-stopped restarts it and entrypoint.sh's sync_tree fast-forwards the clone.
  const drainThenExit = (): Promise<void> => {
    if (exited) return exited;
    exiting = true;
    stopRecheck();
    const finish = (): void => {
      deps.beforeExit?.();
      exit(0);
    };
    if (!deps.drain) {
      finish();
      return (exited = Promise.resolve());
    }
    exited = deps.drain().then(finish, (err: unknown) => {
      // A failed drain still ends in the restart it was preparing; the reason is kept.
      log("serve.drain_failed", { reason: err instanceof Error ? err.message : String(err) });
      finish();
    });
    return exited;
  };
  const noteCheckout = (next: GatewayCheckoutAssessment): void => {
    // A move that refused once is not tried again: the clean tree takes the handoff instead.
    checkout = next.advanceInPlace?.toSha === advanceRefused && next.advanceInPlace ? { ...next, advanceInPlace: undefined, restartDue: true } : next;
    originPlanRef = next.reloadPlanAt;
    syncPlan();
    const { state } = next;
    if (state.dirty !== true || typeof state.behindBy !== "number" || state.behindBy === 0) return;
    // NEVER OVERWRITTEN; reported once per distinct head and path set, not once a minute.
    const key = `${state.head} ${(state.dirtyPaths ?? []).join(",")}`;
    if (key === dirtyReported) return;
    dirtyReported = key;
    log("serve.gateway_checkout_dirty", { head: state.head, behindBy: state.behindBy, dirtyPaths: state.dirtyPaths });
  };
  let assessing: Promise<void> | undefined;
  const recheck = (): Promise<void> => {
    if (deps.assessCheckout && !assessing && !exiting) {
      assessing = deps.assessCheckout().then(noteCheckout, (err: unknown) => {
        log("serve.gateway_checkout_unreadable", { reason: err instanceof Error ? err.message : String(err) });
      }).finally(() => {
        assessing = undefined;
      });
    }
    maybeExit();
    return assessing ? assessing.then(maybeExit) : Promise.resolve();
  };
  // STARTED HERE, NOT FROM INSIDE AN EDGE. Starting it lazily from `maybeExit` would reproduce
  // the exact defect this fixes: a console with a tab left open fires no edge at all, so the
  // re-check that is supposed to notice that would itself never be scheduled.
  let stopped = false;
  const stopTimer = scheduleRecheck(() => void recheck(), RECYCLE_RECHECK_MS);
  syncPlan();
  const stopRecheck = (): void => {
    if (stopped) return;
    stopped = true;
    stopTimer();
  };
  return {
    checkout: () => checkout?.state,
    recheck,
    stop: stopRecheck,
    handover: (reason) => {
      log("serve.handover_drain", { reason, bootSha: deps.bootSha });
      return drainThenExit();
    },
    wrapSse(route) {
      return {
        ...route,
        subscribe: (send, req) => {
          const unsubscribe = route.subscribe(send, req);
          clients += 1;
          let released = false;
          return () => {
            // Same defensive latch gatePrewarmOnClients's own release carries — a double-release
            // from service.ts must not underflow the count past whatever remains connected.
            if (released) return;
            released = true;
            unsubscribe();
            clients -= 1;
            maybeExit();
          };
        },
      };
    },
    wrapWrite(route) {
      return {
        ...route,
        handler: (req, res, ctx) => {
          inFlightWrites += 1;
          let released = false;
          const release = (): void => {
            if (released) return;
            released = true;
            inFlightWrites -= 1;
            maybeExit();
          };
          // "finish" (the response flushed) and "close" (the connection dropped before it did,
          // e.g. a client abort) both mean the request is DONE from this gate's point of view —
          // covering both means a handler that throws before writing anything is still covered:
          // createService's own dispatch catches that throw and sends a 500, which still fires
          // "finish". A handler that never responds at all leaves the count at 1 forever, which
          // is the safe direction — this gate never exits while it cannot prove the write ended.
          res.once("finish", release);
          res.once("close", release);
          return route.handler(req, res, ctx);
        },
      };
    },
  };
}
/** The console the operator uses. This surface serves `/v1/*` only (W1-T4563). */
export const CANONICAL_CONSOLE_URL = "https://app.remudero.com";

/**
 * `GET /` — W1-T4563. The daemon's in-process console is retired: app.remudero.com is the console
 * (DECISIONS 2026-09-16, and the operator's 2026-09-26 instruction to remove the localhost one).
 * What remains at `/` is a plain statement of what this surface is, so a person who lands here is
 * sent to the console and a script learns the API root -- never an HTML page to maintain again.
 */
function buildGatewayIndexRoute(): Route {
  return {
    method: "GET",
    path: "/",
    scope: "read",
    handler: (_req, res) => {
      sendJson(res, 200, { service: "remudero control gateway", console: CANONICAL_CONSOLE_URL, api: "/v1", version: "/v1/version" });
    },
  };
}

/**
 * `GET /v1/version` — read-scoped, and the value is the one captured at server start (a closure
 * over `sha`, not a fresh resolution). READ scope deliberately: a commit sha is not a secret, and
 * requiring the WRITE token would make the operator's staleness check need his most privileged
 * credential. The payload carries the sha and nothing else — no token, no path, no config.
 *
 * W1-T2269 deliberately does NOT extend this payload with the credential-renewability state
 * (see {@link GithubCredentialState}): an existing test (test/serve.test.ts, "the served payload
 * carries the sha and NO credential-shaped key") asserts this endpoint's keys and values stay
 * clear of anything token/secret/bearer/auth/password/credential-shaped, as a standing security
 * invariant on this specific surface — a `githubCredential` key, or a `lastFailureReason` value
 * that happened to contain the word "token" (github-app.ts's own reason strings do), would trip
 * it. That state is reported on the SHELL instead (see {@link renderGithubCredentialHtml} and
 * the "github credential" glance chip {@link buildShellRoute} renders), which is also the more
 * literal reading of the acceptance claim: "reported by the console ... rather than presented as
 * a working board" names the BOARD, not a JSON API response.
 */
export function buildVersionRoute(sha: string): Route {
  return {
    method: "GET",
    path: "/v1/version",
    scope: "read",
    handler: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ sha }));
    },
  };
}
/** W1-T4227 — `GET /v1/registry`'s inputs. Both paths and the reader are injectable for tests. */
/** How the host copy compared: `unreadable`/`malformed` are notes, never a failed response. */
export type HostRegistryState = InstancesHostRegistryState;

/**
 * W1-T4227 — `GET /v1/registry`: the fleet as projects → repos → instances, from the ONE registry
 * (`.remudero/daemon-instances.yaml`) through {@link parseInstanceRegistry}. The body is built by
 * `projectRegistry` from names and repos only — never a path, state dir, credential dir,
 * image or token, even though the registry rows carry the first four. `source` names WHICH
 * registry answered (`"repo"`), not where it lives on disk.
 *
 * DRIFT: when the host copy is readable and declares a different instance set, the body carries
 * `drift: { hostOnly, repoOnly }`. A host copy that cannot be read (every dev machine, the console
 * container) or parsed is a `hostRegistry` NOTE and no `drift` field — never an error, because the
 * repo registry answered and the host copy is only the thing being checked against it.
 * W1-T5056: while the `instances` view serves, the answer is that body's projection and reads no file.
 */
export type RegistryRouteInput = NonNullable<ServeDeps["registry"]> & { repoRegistryPath: string; readModel?: Pick<ViewBodySource, "body" | "switches" | "autoMode">;
  selectedRegistryObserver?: SelectedRegistryObserver; selectedRegistryTarget?: RegistryConsumerTarget };

export function buildRegistryRoute(deps: RegistryRouteInput): Route {
  const runtimeProjection = captureInstanceRegistryRuntimeProjection();
  const selectedRegistryObserver = deps.selectedRegistryObserver;
  const selectedRegistryTarget = deps.selectedRegistryTarget && { ...deps.selectedRegistryTarget };
  const selectedInput = deps.selectedRegistry === undefined ? undefined : {
    ...deps.selectedRegistry,
    ...(deps.selectedRegistry.requiredCapabilities ? { requiredCapabilities: [...deps.selectedRegistry.requiredCapabilities] } : {}),
  };
  const readText = deps.readText ?? ((path: string) => fsPromises.readFile(path, "utf8"));
  const clock = deps.clock ?? systemClock;
  const hostPath = deps.hostRegistryPath ?? DEFAULT_HOST_INSTANCE_REGISTRY_PATH;
  const read = async (path: string): Promise<string | undefined> => {
    try {
      return await readText(path);
    } catch {
      // deliberate: an unreadable repo copy answers by code and a host copy is a note; fs errors embed the path.
      return undefined;
    }
  };
  return {
    method: "GET",
    path: "/v1/registry",
    scope: "read",
    handler: (_req, res) => observeSelectedRegistry(selectedRegistryObserver, "serve-registry", selectedRegistryTarget ?? {}, async () => {
      if (runtimeProjection !== undefined) {
        try {
          const projection = await runtimeProjection();
          sendJson(res, 200, { ...projection, source: "selected", publicationPermission: "not-granted", generatedAt: clock.iso() });
        } catch (error) {
          // Only typed binding refusals are response data; unexpected faults remain server failures.
          if (!(error instanceof InstanceRegistryRuntimeError)) throw error;
          sendJson(res, 503, { error: "selected_registry_unavailable", reason: error.details?.reason });
        }
        return;
      }
      if (selectedInput !== undefined) {
        const selected = await readSelectedInstanceRegistry(selectedInput, deps.selectedRegistryIO);
        if (selected.kind === "unknown" || selected.kind === "refused") {
          sendJson(res, 503, { error: "selected_registry_unavailable", reason: selected.reason });
          return;
        }
        if (selected.kind === "ready") {
          sendJson(res, 200, { ...selected.binding.publicProjection(), source: "selected",
            publicationPermission: selected.binding.publicationPermission, generatedAt: clock.iso() });
          return;
        }
      }
      const served = deps.readModel && viewMode(deps.readModel, INSTANCES_VIEW_NAME) === "serve" ? deps.readModel.body(INSTANCES_VIEW_NAME) : undefined;
      const answer = served ? registryFromInstances(served.body.data as InstancesData)
        : legacyRegistryBody(await read(deps.repoRegistryPath).then((text): RegistryRead => (text === undefined ? { ok: false, code: "unreadable" } : { ok: true, text })), await read(hostPath));
      sendJson(res, answer.status, answer.status === 200 ? { ...answer.body, generatedAt: clock.iso() } : answer.body);
    }),
  };
}
/** `owner/name` — the grammar {@link parseInstanceRegistry} requires, so both sides compare as-is. */
const ONBOARDING_READINESS_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type OnboardingReadinessRouteInput = NonNullable<ServeDeps["onboardingReadiness"]> & { repoRegistryPath: string; selectedRegistryObserver?: SelectedRegistryObserver };

/**
 * W1-T4264 — `GET /v1/onboarding/readiness?repo=<owner/name>`: the eight checks of
 * `onboarding-readiness.ts`, header-only auth like every other `/v1/*` data route.
 * `already-onboarded` reads the SAME registry `GET /v1/registry` answers from; an unreadable one
 * makes that ONE check `unknown` (path-free code, as buildRegistryRoute) — never a 503, never a pass.
 */
export function buildOnboardingReadinessRoute(deps: OnboardingReadinessRouteInput): Route {
  const selected = deps.selectedRegistryObserver ?? createSelectedRegistryObserver(deps.selectedRegistryObservation);
  const readText = deps.readText ?? ((path: string) => fsPromises.readFile(path, "utf8"));
  const clock = deps.clock ?? systemClock;
  const cache = new Map<string, { atMs: number; snapshot: OnboardingReadinessSnapshot }>();
  const inflight = new Map<string, Promise<OnboardingReadinessSnapshot>>();
  const ttlMs = 30_000;
  const maxCached = 128;
  async function evidence(owner: string, name: string): Promise<OnboardingReadinessGateway> {
    // The legacy synchronous seam remains for deterministic callers only; production takes the
    // bounded async path. Cache GitHub evidence, never the registry-derived already-onboarded state.
    if (deps.gateway) return deps.gateway;
    const key = `${owner}/${name}`.toLowerCase();
    const warm = cache.get(key);
    const ageMs = warm === undefined ? -1 : clock.now() - warm.atMs;
    if (warm && ageMs >= 0 && ageMs < ttlMs) return warm.snapshot;
    const pending = inflight.get(key);
    if (pending) return pending;
    const request = readOnboardingReadinessSnapshot(owner, name, deps.asyncGateway);
    inflight.set(key, request);
    try {
      const snapshot = await request;
      if (snapshot.complete) {
        cache.delete(key);
        cache.set(key, { atMs: clock.now(), snapshot });
        if (cache.size > maxCached) cache.delete(cache.keys().next().value!);
      }
      return snapshot;
    } finally {
      if (inflight.get(key) === request) inflight.delete(key);
    }
  }
  return {
    method: "GET",
    path: "/v1/onboarding/readiness",
    scope: "read",
    handler: async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const repoParam = url.searchParams.get("repo");
      if (!repoParam || !ONBOARDING_READINESS_REPO.test(repoParam)) {
        sendJson(res, 400, { error: "invalid_request", detail: "?repo=<owner/name> is required" });
        return;
      }
      const [owner, name] = repoParam.split("/");
      await observeSelectedRegistry(selected, "serve-readiness", { repository: repoParam }, async () => {
        let registry: OnboardingRegistryRead;
        try {
          const parsed = parseInstanceRegistry(await readText(deps.repoRegistryPath));
          registry = { repos: parsed.instances.filter((i) => i.live).map((i) => i.repo) };
        } catch (error) {
          registry = { unreadable: error instanceof InstanceRegistryError ? error.code : "unreadable" };
        }
        sendJson(res, 200, onboardingReadiness(owner, name, registry, await evidence(owner, name)));
      });
    },
  };
}
/**
 * `GET /` — the shell above, read-scoped like every other route on this surface, but ALSO
 * accepting the token via `?token=` (allowQueryToken). A browser NAVIGATION to `/?token=<read>`
 * cannot set an `Authorization` header, so without this the shell would 401 and never load — the
 * page's OWN follow-up `/v1/*` fetches then carry the header (those routes stay header-only). This
 * closes the W1-T139 bootstrap paradox: the auth spec was satisfied against header-sending fetch
 * clients and unreachable by the one client that matters, the browser opening the URL.
 */
/**
 * W1-T996 — COMPOSE THE ACCESS PROVIDER, OR DELIBERATELY COMPOSE NOTHING.
 *
 * `cloudflareAccessIdentityProvider` and `createCloudflareAccessKeyCache` shipped in W1-T531,
 * fully unit-tested, and MEASURED 2026-09-04 they scored **0 src invocations each** against
 * controls of 2 and 2 for `tailscaleIdentityProvider` and `bearerTokenProvider` — the two
 * providers that ARE wired. So every console request already carried a verified identity the
 * server discarded. This is the wiring, not a second implementation: `src/lib/service.ts` is
 * deliberately NOT in this task's scope, and a builder editing it is rebuilding W1-T531.
 *
 * ⚠ ABSENT CONFIG MEANS NO PROVIDER, NEVER A PERMISSIVE ONE. Composing with an empty audience
 * would verify nothing and grant on ANY assertion — strictly worse than leaving it unwired. Both
 * values are per-install operator config, so their absence is the normal case for every install
 * that does not front the console with Access, and it must cost those installs nothing.
 *
 * ⚠ THE REFRESH IS STARTED HERE AND NEVER AWAITED ON THE REQUEST PATH. `scheduleRefresh()` is
 * fire-and-forget and reentrancy-guarded by the cache itself; `grant` reads whatever `keys()`
 * currently holds. A cache miss therefore DENIES THIS REQUEST and lets the next refresh fix the
 * next one — the design's own falsifier, and the reason this returns providers rather than a
 * promise.
 *
 * Returns `[]` rather than `undefined` so the call site spreads it unconditionally: with no
 * Access config the `providers` array is empty and `createService`'s built-in order — tailnet
 * identity, then bearer token — is byte-identical to before this task.
 */
/** W1-T996 — the two Access values off `loadConfig()`, tolerantly. A console that cannot read its
 *  config still serves; it simply composes no Access provider, which is the same outcome as an
 *  install that never configured one. Never a throw on the boot path for an optional credential. */
function accessConfig(): { accessTeamDomain?: string; accessAudience?: string } {
  try {
    const config = loadConfig();
    return { accessTeamDomain: config.accessTeamDomain, accessAudience: config.accessAudience };
  } catch {
    // Deliberate: an unreadable config is indistinguishable here from an unconfigured one, and
    // both must mean "no Access provider" rather than a failed boot.
    return {};
  }
}

/** W1-T4266: exact instance routes share the gateway's registry and state-root conventions. */
export function buildOnboardingGoLiveRoutes(deps: ServeDeps,
  selectedRegistryObserver = createSelectedRegistryObserver(deps.selectedRegistryObservation)): Route[] {
  const registryPath = deps.registry?.repoRegistryPath ?? deps.instances?.registryPath ?? daemonInstanceRegistryPath(deps.questionsRoot);
  let registry;
  try {
    registry = parseInstanceRegistry((deps.instances?.readText ?? ((path) => readFileSync(path, "utf8")))(registryPath));
  } catch (error) {
    deps.log?.("serve.onboarding_registry_unavailable", { reason: String(error) });
    return [];
  }
  const goLiveErrorResponse = (error: unknown) => {
    if (!(error instanceof GoLiveError)) throw error;
    return { status: error.status, body: { error: error.code, ...(error.receipt ? { receipt: error.receipt } : {}) } };
  };
  const selected = deps.onboardingGoLive?.registryTarget;
  const onboardingGoLive = selected === undefined ? undefined : {
    ...deps.onboardingGoLive,
    registryTarget: selected && typeof selected === "object" ? Object.freeze({ ...selected }) : selected,
  };
  return registry.instances.filter((instance) => instance.live).flatMap((instance): Route[] => {
    const stateDir = instance.name === (deps.instances?.coreInstance ?? CORE_INSTANCE)
      ? dirname(deps.ledgerPath)
      : dirname(instanceStateRoot(instance, deps.instances?.stateBase ?? DEFAULT_INSTANCE_STATE_BASE).ledgerPath);
    const prefix = `/v1/i/${instance.name}`;
    const routes: Route[] = [
      {
        method: "GET", path: `${prefix}/shadow-evidence`, scope: "read",
        handler: async (_req, res) => {
          try { sendJson(res, 200, await readShadowEvidence(stateDir, instance.name, deps.onboardingGoLive?.readRows)); }
          catch (cause) {
            const error = goLiveErrorResponse(cause);
            sendJson(res, error.status, error.body);
          }
        },
      },
      {
        method: "POST", path: `${prefix}/go-live`, scope: "write", tier: "high",
        handler: jsonAction(() => ({}), async (_body, req, res) => {
          const actor = verifiedActor(req);
          if (!actor) return sendJson(res, 403, { error: "verified_operator_required" });
          try {
            const registryRepository = onboardingGoLive ? onboardingGoLive.registryRepository
              : deps.onboardingGoLive?.registryRepository ?? deps.assistantRepository ?? requirePrimaryInstance(registry).repo;
            const receipt = await requestGoLive({ instance: instance.name, actor }, {
              ...(onboardingGoLive ?? deps.onboardingGoLive), registryRepository, stateDir, ledgerPath: deps.ledgerPath,
            });
            sendJson(res, 202, receipt);
          } catch (cause) {
            const error = goLiveErrorResponse(cause);
            sendJson(res, error.status, error.body);
          }
        }),
      },
    ];
    return selectedRegistryObserver === undefined ? routes : routes.map(route => ({ ...route,
      handler: (req, res, context) => observeSelectedRegistry(selectedRegistryObserver,
        route.method === "POST" ? "serve-go-live" : "serve-shadow-evidence",
        { instanceName: instance.name, repository: instance.repo }, () => route.handler(req, res, context)) }));
  });
}

/** W1-T4244 — unreadable config composes no operator provider rather than failing the boot. */
export function operatorIdentityConfig(
  read: () => Pick<Config, "serve"> = loadConfig,
  file: OperatorIdentityFileIo = {},
): OperatorIdentityConfig | undefined {
  let configured: OperatorIdentityConfig | undefined;
  try {
    configured = read().serve?.operatorIdentity;
  } catch {
    // Deliberate: an unreadable config and an unconfigured one both mean "no operator provider".
    configured = undefined;
  }
  return configured ?? operatorIdentityFromFile(file);
}

/** Unreadable config disables this opt-in issuer; it never falls back to consoleUrl or task data. */
export function newPathApprovalIssuerConfig(read: () => Pick<Config, "serve"> = loadConfig): NewPathApprovalIssuerBinding | undefined {
  try {
    const binding = read().serve?.newPathApprovalIssuer;
    return binding && validNewPathApprovalIssuerOrigin(binding.origin) && Number.isSafeInteger(binding.epoch) && binding.epoch >= 0 &&
      binding.issuerId.trim() !== "" && binding.policy.trim() !== "" && binding.repository.trim() !== "" &&
      binding.instance.trim() !== "" && binding.audience.trim() !== "" ? binding : undefined;
  } catch {
    // Unreadable configuration cannot authorize an issuer binding; undefined keeps those routes inert.
    return undefined;
  }
}

const NEW_PATH_PREVIEW_TTL_MS = 5 * 60_000;
const NEW_PATH_APPROVAL_TTL_MS = 30 * 60_000;
const NEW_PATH_REQUEST_MAX_BYTES = 64 * 1024;

interface NewPathApprovalPreview {
  id: string;
  ref: string;
  task: Task;
  operator: string;
  intentDigest: string;
  declaredPaths: readonly string[];
  missingPaths: readonly string[];
  approvedMissingPaths: readonly string[];
  expiresAtMs: number;
}

function responseJson(res: import("node:http").ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store" });
  res.end(body);
}

function factsDigest(facts: NewPathApprovalFacts): string {
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex");
}

/**
 * The real opt-in issuer mounted by serve. Draft bytes are parsed here, the preview is kept in
 * process memory and tied to the verified operator, and only a HIGH-tier dispatcher confirmation
 * can create active state. The append-only audit is evidence; boot never restores authority from it.
 */
export function makeNewPathApprovalIssuerRoutes(input: {
  binding?: NewPathApprovalIssuerBinding;
  repository?: string;
  instance?: string;
  repoRoot: string;
  stateRoot: string;
  clock?: Clock;
}): Route[] {
  const binding = input.binding;
  const unavailable = (path: string): Route => ({
    method: "POST", path, scope: "write", tier: path.endsWith("/confirm") || path.endsWith("/revoke") ? "high" : "low",
    ...(path.endsWith("/confirm") || path.endsWith("/revoke") ? { maxBodyBytes: 4096 } : {}),
    handler: (_req, res) => responseJson(res, 404, { error: "approval_issuer_disabled" }),
  });
  if (!binding || !validNewPathApprovalIssuerOrigin(binding.origin) || binding.repository !== input.repository || binding.instance !== input.instance ||
    !Number.isSafeInteger(binding.epoch) || binding.epoch < 0 || !binding.issuerId || !binding.policy || !binding.instance || !binding.audience) {
    // Keep the routes mounted for a stable API surface; without an explicit matching binding
    // each is inert and performs no file, identity, or network work.
    return [unavailable("/v1/new-path-approval/preview"), unavailable("/v1/new-path-approval/confirm"),
      unavailable("/v1/new-path-approval/resolve"), unavailable("/v1/new-path-approval/revoke")];
  }
  const clock = input.clock ?? systemClock;
  const auditPath = join(input.stateRoot, "state", "new-path-approval-audit.ndjson");
  const previews = new Map<string, NewPathApprovalPreview>();
  const active = new Map<string, NewPathApprovalFacts>();

  const readObject = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, maxBytes = NEW_PATH_REQUEST_MAX_BYTES): Promise<Record<string, unknown> | undefined> => {
    try {
      const raw = await readBoundedRawBody(req, maxBytes);
      const value: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        responseJson(res, 400, { error: "invalid_request" });
        return undefined;
      }
      return value as Record<string, unknown>;
    } catch (error) {
      if (error instanceof RawBodyTooLargeError) responseJson(res, 413, { error: "request_body_too_large", max_bytes: maxBytes });
      else responseJson(res, 400, { error: "invalid_request" });
      return undefined;
    }
  };
  const verifiedOperator = (req: import("node:http").IncomingMessage): string | undefined => {
    const actor = verifiedActor(req);
    return actor?.startsWith("operator:") ? actor : undefined;
  };
  const appendAudit = async (event: Record<string, unknown>): Promise<void> => {
    await fsPromises.mkdir(dirname(auditPath), { recursive: true, mode: 0o700 });
    const file = await fsPromises.open(auditPath, "a", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(event)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
  };
  const auditIsCurrent = async (facts: NewPathApprovalFacts): Promise<boolean> => {
    const raw = await fsPromises.readFile(auditPath, "utf8");
    let confirmed = false;
    let revoked = false;
    for (const line of raw.split("\n").filter(Boolean)) {
      const row: unknown = JSON.parse(line);
      if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
      const record = row as Record<string, unknown>;
      if (record.ref !== facts.ref) continue;
      if (record.event === "confirmed" && record.factsDigest === factsDigest(facts)) confirmed = true;
      if (record.event === "revoked") revoked = true;
    }
    return confirmed && !revoked;
  };

  const previewRoute: Route = {
    method: "POST", path: "/v1/new-path-approval/preview", scope: "write", tier: "low",
    handler: async (req, res) => {
      const operator = verifiedOperator(req);
      if (!operator) return responseJson(res, 403, { error: "verified_operator_session_required" });
      const body = await readObject(req, res);
      if (!body) return;
      if (Object.keys(body).some((key) => !["taskYaml", "approvedMissingPaths"].includes(key))) return responseJson(res, 400, { error: "invalid_request" });
      if (typeof body.taskYaml !== "string" || body.taskYaml.length > 48 * 1024 || !Array.isArray(body.approvedMissingPaths) ||
        body.approvedMissingPaths.some((path) => typeof path !== "string")) return responseJson(res, 400, { error: "invalid_request" });
      let task: Task;
      try {
        const parsed = loadPlanFromYaml(body.taskYaml, "issuer-preview");
        if (parsed.tasks.length !== 1) return responseJson(res, 400, { error: "one_task_required" });
        task = parsed.tasks[0]!;
      } catch {
        return responseJson(res, 400, { error: "task_draft_unreadable" });
      }
      const declaredPaths = task.files ?? [];
      if (task.repo !== binding.repository || task.author_class !== "machine" || task.new_path_approval_ref !== undefined ||
        declaredPaths.length === 0 || declaredPaths.some((path) => !isCanonicalRepoPath(path)) ||
        new Set(declaredPaths.map((path) => path.toLowerCase())).size !== declaredPaths.length) {
        return responseJson(res, 409, { error: "task_scope_unsupported" });
      }
      const missingPaths = declaredPaths.filter((path) => !existsSync(join(input.repoRoot, path)));
      const approvedMissingPaths = body.approvedMissingPaths as string[];
      if (approvedMissingPaths.length === 0 || new Set(approvedMissingPaths.map((path) => path.toLowerCase())).size !== approvedMissingPaths.length ||
        approvedMissingPaths.some((path) => !missingPaths.includes(path))) return responseJson(res, 409, { error: "approval_subset_mismatch" });
      const createdAt = clock.now();
      const preview: NewPathApprovalPreview = {
        id: randomUUID(), ref: `npa_${randomUUID()}`, task, operator,
        intentDigest: taskIntentDigest(task), declaredPaths: Object.freeze([...declaredPaths]),
        missingPaths: Object.freeze([...missingPaths]), approvedMissingPaths: Object.freeze([...approvedMissingPaths]),
        expiresAtMs: createdAt + NEW_PATH_PREVIEW_TTL_MS,
      };
      previews.set(preview.id, preview);
      responseJson(res, 200, {
        previewId: preview.id, ref: preview.ref, taskId: task.id, title: task.title, repo: task.repo,
        issuerId: binding.issuerId, epoch: binding.epoch, policy: binding.policy, instance: binding.instance, audience: binding.audience,
        intentDigest: preview.intentDigest, declaredPaths: preview.declaredPaths, missingPaths: preview.missingPaths,
        approvedMissingPaths: preview.approvedMissingPaths, operator, expiresAtMs: preview.expiresAtMs,
      });
    },
  };
  const confirmRoute: Route = {
    method: "POST", path: "/v1/new-path-approval/confirm", scope: "write", tier: "high", maxBodyBytes: 4096,
    handler: async (req, res) => {
      const operator = verifiedOperator(req);
      const action = verifiedConfirmAction(req);
      const raw = (req as unknown as Record<symbol, unknown>)[RAW_BODY_CACHE];
      if (!operator || verifiedStepUpActor(req) !== operator || !action || action.method !== "POST" ||
        action.path !== "/v1/new-path-approval/confirm" || typeof raw !== "string" || action.payload !== raw) {
        return responseJson(res, 403, { error: "verified_step_up_confirmation_required" });
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid confirmation body");
        body = parsed as Record<string, unknown>;
      } catch {
        return responseJson(res, 400, { error: "invalid_request" });
      }
      const preview = typeof body.previewId === "string" ? previews.get(body.previewId) : undefined;
      const timestamp = clock.now();
      if (!preview || preview.operator !== operator || preview.expiresAtMs <= timestamp) return responseJson(res, 409, { error: "preview_expired_or_wrong_actor" });
      if (Object.keys(body).some((key) => key !== "previewId") || !previews.delete(preview.id)) return responseJson(res, 409, { error: "preview_expired_or_wrong_actor" });
      const facts: NewPathApprovalFacts = Object.freeze({
        protocol: "new-path-approval-v1", ref: preview.ref, issuerId: binding.issuerId, issuerEpoch: binding.epoch,
        policy: binding.policy, taskId: preview.task.id, repo: preview.task.repo, instance: binding.instance, audience: binding.audience,
        intentDigest: preview.intentDigest, declaredPaths: Object.freeze([...preview.declaredPaths]),
        approvedMissingPaths: Object.freeze([...preview.approvedMissingPaths]), operator,
        confirmation: randomUUID(), issuedAtMs: timestamp, expiresAtMs: timestamp + NEW_PATH_APPROVAL_TTL_MS, revoked: false,
      });
      try {
        await appendAudit({ event: "confirmed", ref: facts.ref, atMs: timestamp, factsDigest: factsDigest(facts), facts });
      } catch {
        return responseJson(res, 503, { error: "approval_audit_unavailable" });
      }
      active.set(facts.ref, facts);
      responseJson(res, 200, { ref: facts.ref, taskId: facts.taskId, intentDigest: facts.intentDigest, expiresAtMs: facts.expiresAtMs });
    },
  };
  const resolveRoute: Route = {
    method: "POST", path: "/v1/new-path-approval/resolve", scope: "write", tier: "low", maxBodyBytes: 4096,
    handler: async (req, res) => {
      const body = await readObject(req, res, 4096);
      if (!body) return;
      if (Object.keys(body).some((key) => !["ref", "taskId"].includes(key))) return responseJson(res, 400, { error: "invalid_request" });
      if (typeof body.ref !== "string" || typeof body.taskId !== "string") return responseJson(res, 400, { error: "invalid_request" });
      const facts = active.get(body.ref);
      if (!facts || facts.taskId !== body.taskId) return responseJson(res, 404, { error: "approval_unknown" });
      if (facts.expiresAtMs <= clock.now()) {
        active.delete(facts.ref);
        return responseJson(res, 410, { error: "approval_expired" });
      }
      try {
        if (!(await auditIsCurrent(facts))) return responseJson(res, 503, { error: "approval_audit_unknown" });
      } catch {
        return responseJson(res, 503, { error: "approval_audit_unavailable" });
      }
      responseJson(res, 200, facts);
    },
  };
  const revokeRoute: Route = {
    method: "POST", path: "/v1/new-path-approval/revoke", scope: "write", tier: "high", maxBodyBytes: 4096,
    handler: async (req, res) => {
      const operator = verifiedOperator(req);
      const action = verifiedConfirmAction(req);
      const raw = (req as unknown as Record<symbol, unknown>)[RAW_BODY_CACHE];
      if (!operator || verifiedStepUpActor(req) !== operator || !action || action.method !== "POST" ||
        action.path !== "/v1/new-path-approval/revoke" || typeof raw !== "string" || action.payload !== raw) {
        return responseJson(res, 403, { error: "verified_step_up_confirmation_required" });
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid revoke body");
        body = parsed as Record<string, unknown>;
      } catch {
        return responseJson(res, 400, { error: "invalid_request" });
      }
      if (Object.keys(body).some((key) => key !== "ref")) return responseJson(res, 400, { error: "invalid_request" });
      const facts = typeof body.ref === "string" ? active.get(body.ref) : undefined;
      if (!facts || facts.operator !== operator) return responseJson(res, 404, { error: "approval_unknown" });
      const revokedAt = clock.now();
      try {
        if (!(await auditIsCurrent(facts))) return responseJson(res, 503, { error: "approval_audit_unknown" });
        await appendAudit({ event: "revoked", ref: facts.ref, atMs: revokedAt, operator, factsDigest: factsDigest(facts) });
      } catch {
        return responseJson(res, 503, { error: "approval_audit_unavailable" });
      }
      active.delete(facts.ref);
      responseJson(res, 200, { ref: facts.ref, revoked: true });
    },
  };
  return [previewRoute, confirmRoute, resolveRoute, revokeRoute];
}

/**
 * W1-T4244 — COMPOSE THE OPERATOR-SESSION PROVIDER, OR NOTHING. Absent config, or one with no
 * issuer / no allowed origin / no operator, composes NO provider: a verifier with an empty
 * allowlist grants nobody, and saying so at boot beats an operator discovering it as a 403. The
 * key set is fetched lazily, on the first request that carries a session, never at boot.
 */
export function operatorSessionProvider(
  config: OperatorIdentityConfig | undefined,
  io: { fetchImpl?: typeof fetch; clock?: Clock; log?: (step: string, extra?: Record<string, unknown>) => void } = {},
): IdentityProvider | undefined {
  if (!config) return undefined;
  const issuer = config.issuer?.trim();
  if (!issuer || !(config.allowedOrigins?.length > 0) || !(config.operatorUserIds?.length > 0)) {
    io.log?.("serve.operator_identity_incomplete", {
      issuer: Boolean(issuer),
      allowed_origins: config.allowedOrigins?.length ?? 0,
      operator_user_ids: config.operatorUserIds?.length ?? 0,
    });
    return undefined;
  }
  const keys = createOperatorJwksCache({ jwksUrl: operatorJwksUrl({ ...config, issuer }), fetchImpl: io.fetchImpl, clock: io.clock, log: io.log });
  return operatorSessionIdentityProvider({ ...config, issuer, keys, clock: io.clock, log: io.log });
}

export function accessIdentityProviders(opts: {
  teamDomain?: string;
  audience?: string;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  makeKeyCache?: typeof createCloudflareAccessKeyCache;
}): IdentityProvider[] {
  const teamDomain = opts.teamDomain?.trim();
  const audience = opts.audience?.trim();
  if (!teamDomain || !audience) return [];
  const keys = (opts.makeKeyCache ?? createCloudflareAccessKeyCache)(teamDomain, opts.fetchImpl ?? fetch, opts.log);
  // Off the request path, by construction: started once here, re-armed by the cache's own
  // `scheduleRefresh` on a miss. Never awaited, so a slow certs endpoint cannot hold a request.
  // Optional on the interface (a timer-refreshed cache may leave it a no-op), so it is called only
  // when present rather than asserted — the default `createCloudflareAccessKeyCache` supplies it.
  keys.scheduleRefresh?.();
  return [cloudflareAccessIdentityProvider({ teamDomain, audience, keys, now: opts.now, log: opts.log })];
}

/**
 * W1-T945: the run-id SHAPE `readWorkerTail` (run-task.ts) validates BEFORE building a path —
 * duplicated here rather than imported, because serve.ts is a lib module and run-task.ts is the
 * CLI entrypoint that imports FROM lib/*, never the reverse (this file's own module header); the
 * one property design note (vi) needs on BOTH sides of that boundary is declared once per side
 * rather than smuggling a lib->entrypoint cycle into a security-relevant check. Accepts exactly
 * the id shapes run-task.ts actually mints (`${taskId}-${Date.now()}`, `RETRO-<ms>`,
 * `review-PR<n>-<ms>`, `SERVE-<ms>`, …) — letters, digits, `-`, `_` only, so no id can contain a
 * `/` or a `.` and therefore cannot escape `state/runs/`.
 */
const PEEK_RUN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;
function isValidPeekRunId(id: string): boolean {
  return PEEK_RUN_ID_SHAPE.test(id);
}
/** Mirrors run-task.ts's `WORKER_TAIL_MAX_LINES`/`WORKER_TAIL_MAX_BYTES` (duplicated for the
 *  same lib/entrypoint-direction reason as {@link PEEK_RUN_ID_SHAPE}, above) — the response is
 *  capped in BOTH dimensions regardless of what `?lines=` asks for (design note v). */
const PEEK_MAX_LINES = 500;
const PEEK_MAX_BYTES = 64 * 1024;
const PEEK_DEFAULT_LINES = 50;

/** Read-scoped console projection of the daemon's last provider-routing decision. */
export function buildProviderRoutingRoute(deps: {
  root: string;
  now?: () => number;
  read?: (root: string, deps?: { now?: () => number }) => ProviderRoutingStatus;
}): Route {
  return {
    method: "GET",
    path: "/v1/provider-routing",
    scope: "read",
    // The body is the `host` view's providerRouting part too (host-view.ts).
    handler: (_req, res) => sendJson(res, 200, providerRoutingBody(deps)),
  };
}

interface ProviderRoutingPolicyRouteDeps {
  root: string;
  ledgerPath: string;
  now?: () => number;
  readStatus?: typeof readProviderRoutingStatus;
  writeOverride?: typeof writeProviderRoutingPolicyOverride;
  clearOverride?: typeof clearProviderRoutingPolicyOverride;
}

function validateProviderRoutingPolicyBody(body: unknown): { error: string } | { value: ProviderRoutingPolicyOverrideInput } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { error: "body must be a JSON object" };
  }
  // The store is the one schema authority. Keep the unknown object wrapped so a hostile `error`
  // key cannot be mistaken for jsonAction's own validation-error envelope.
  return { value: body as ProviderRoutingPolicyOverrideInput };
}

function providerPolicyAuditProjection(policy: ReturnType<typeof resolveProviderRoutingPolicy>): Record<string, unknown> {
  return {
    provenance: policy.provenance,
    enabled_providers: policy.enabledProviders,
    routable_providers: policy.routableProviders,
    preference: policy.preference,
    reserve_percent: policy.reservePercent,
    parks: policy.parks,
    codex_model_preference: policy.codexModelPreference ?? null,
    expires_at: policy.overrideExpiresAt ?? null,
    ...(policy.fallback ? { fallback: policy.fallback.reason } : {}),
  };
}

function appendProviderPolicyAudit(
  deps: ProviderRoutingPolicyRouteDeps,
  req: import("node:http").IncomingMessage,
  before: ReturnType<typeof resolveProviderRoutingPolicy>,
  after: ReturnType<typeof resolveProviderRoutingPolicy>,
): void {
  appendLedger(deps.ledgerPath, {
    run_id: `PROVIDER-POLICY-${(deps.now ?? Date.now)()}`,
    task_id: "SERVE",
    step: "console.provider_routing_policy_written",
    who: bearerTokenId(req),
    from: before.provenance,
    to: after.provenance,
    from_policy: providerPolicyAuditProjection(before),
    to_policy: providerPolicyAuditProjection(after),
    expires_at: after.overrideExpiresAt ?? null,
    effective: "next dispatch",
  });
}

function providerPolicyContext(
  deps: ProviderRoutingPolicyRouteDeps,
): { status: ProviderRoutingStatus; config: { workerProviders: { enabled: WorkerProviderId[]; reservePercent: number } } } | undefined {
  const status = (deps.readStatus ?? readProviderRoutingStatus)(deps.root, { now: deps.now });
  const config = providerPolicyConfigFromStatus(status);
  return config ? { status, config } : undefined;
}

/** Set one bounded live provider-policy override. The daemon consumes it on its next dispatch. */
export function buildSetProviderRoutingPolicyRoute(deps: ProviderRoutingPolicyRouteDeps): Route {
  return {
    method: "POST",
    path: "/v1/policy/provider-routing",
    scope: "write",
    tier: "high",
    handler: jsonAction(validateProviderRoutingPolicyBody, ({ value }, req, res) => {
      const context = providerPolicyContext(deps);
      if (!context) {
        sendJson(res, 409, {
          error: "provider_policy_unavailable",
          detail: "the daemon has not published a committed provider-policy projection; no override was written",
        });
        return;
      }
      const now = deps.now ?? Date.now;
      const before = resolveProviderRoutingPolicy(deps.root, context.config, { now });
      if (value.codexModelPreference) {
        const codex = context.status.providers?.find((provider) => provider.provider === "codex");
        const decision = codex?.modelDecision;
        if (context.status.freshness !== "fresh" || !decision) {
          sendJson(res, 409, {
            error: "codex_model_inventory_stale",
            detail: "a fresh daemon-written Codex model inventory is required; no override was written",
          });
          return;
        }
        const option = decision.options.find((candidate) => candidate.id === value.codexModelPreference?.model);
        if (
          decision.requestedCapability !== value.codexModelPreference.capability ||
          decision.requestedEffort !== value.codexModelPreference.effort ||
          !option ||
          !option.mapped ||
          !option.eligible
        ) {
          sendJson(res, 400, {
            error: "codex_model_not_eligible",
            detail: "the requested model is not a fresh mapped eligible option; no override was written",
          });
          return;
        }
      }
      try {
        (deps.writeOverride ?? writeProviderRoutingPolicyOverride)(deps.root, value, {
          config: context.config,
          writerFingerprint: bearerTokenId(req),
          now,
        });
      } catch (error) {
        if (error instanceof ProviderRoutingPolicyError) {
          sendJson(res, 400, { error: "invalid_request", detail: error.message });
          return;
        }
        throw error;
      }
      const after = resolveProviderRoutingPolicy(deps.root, context.config, { now });
      appendProviderPolicyAudit(deps, req, before, after);
      sendJson(res, 200, { ok: true, effective: "next dispatch", policy: after });
    }),
  };
}

/** Clear the live override and return to the committed host policy on the next dispatch. */
export function buildClearProviderRoutingPolicyRoute(deps: ProviderRoutingPolicyRouteDeps): Route {
  return {
    method: "POST",
    path: "/v1/policy/provider-routing/clear",
    scope: "write",
    tier: "high",
    handler: jsonAction(
      (body) =>
        typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 0
          ? { value: true }
          : { error: "body must be an empty JSON object" },
      (_input, req, res) => {
        const context = providerPolicyContext(deps);
        if (!context) {
          sendJson(res, 409, {
            error: "provider_policy_unavailable",
            detail: "the daemon has not published a committed provider-policy projection; no override was cleared",
          });
          return;
        }
        const now = deps.now ?? Date.now;
        const before = resolveProviderRoutingPolicy(deps.root, context.config, { now });
        (deps.clearOverride ?? clearProviderRoutingPolicyOverride)(deps.root);
        const after = resolveProviderRoutingPolicy(deps.root, context.config, { now });
        appendProviderPolicyAudit(deps, req, before, after);
        sendJson(res, 200, { ok: true, effective: "next dispatch", policy: after });
      },
    ),
  };
}

/**
 * `GET /v1/peek?runId=<id>[&lines=<n>]` — read-scoped, W1-T945: the console's read-only tail
 * reader, the FIRST HTTP route in this codebase to serve raw worker output (design note vi).
 * Inherits this surface's EXISTING auth/nonce/localhost-binding wholesale — mounted in
 * {@link buildServeRoutes} exactly like every other route, no new listener, no new auth path
 * (design note v). The run id is validated against {@link isValidPeekRunId} BEFORE any path is
 * built — an invalid shape 400s and never reaches a `readFileSync` call at all. A validly-shaped
 * but unknown/absent tail 200s with a NAMED `reason` (design note iv) — never a silent empty
 * body, matching `readWorkerTail`'s own honest-emptiness contract (run-task.ts). `deps.isLive` is
 * INJECTED, never a second liveness definition here: the real wiring (`serveCommand`) passes a
 * closure over the SAME `liveInflightRuns` read every other liveness decision in this codebase
 * uses (design note ii). No parameter this handler reads writes to, signals, resumes or kills
 * anything (design note i) — `lines` only bounds how much of the read-only file comes back, and
 * both `runId`/`lines` are the ONLY two query params this handler ever consults.
 */
export function buildPeekRoute(deps: { root: string; isLive: (runId: string) => boolean }): Route {
  return {
    method: "GET",
    path: "/v1/peek",
    scope: "read",
    handler: async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const runId = url.searchParams.get("runId");
      if (!runId || !runId.trim()) {
        sendJson(res, 400, { error: "invalid_request", detail: "?runId=<run-id> is required" });
        return;
      }
      if (!isValidPeekRunId(runId)) {
        sendJson(res, 400, { error: "invalid_request", detail: `'${runId}' is not a valid run id` });
        return;
      }
      const live = deps.isLive(runId);
      const linesRaw = url.searchParams.get("lines");
      const requested = linesRaw === null ? PEEK_DEFAULT_LINES : Number(linesRaw);
      const maxLines = Number.isInteger(requested) && requested > 0 ? Math.min(requested, PEEK_MAX_LINES) : PEEK_DEFAULT_LINES;
      const tailPath = join(deps.root, "state", "runs", `${runId}.tail`);
      let raw: string;
      try {
        raw = await fsPromises.readFile(tailPath, "utf8");
      } catch {
        // Missing or unreadable tails share the existing not-found response for this read-only peek.
        sendJson(res, 200, { runId, live, found: false, lines: [], reason: `no tail recorded for ${runId}` });
        return;
      }
      const split = raw.split("\n");
      if (split.length > 0 && split[split.length - 1] === "") split.pop();
      let lines = split.length > maxLines ? split.slice(split.length - maxLines) : split;
      while (lines.length > 0 && Buffer.byteLength(lines.join("\n"), "utf8") > PEEK_MAX_BYTES) {
        lines = lines.slice(1);
      }
      sendJson(res, 200, { runId, live, found: true, lines });
    },
  };
}
/**
 * `GET /v1/replay?since=<iso>&until=<iso>[&task=<id>][&step=<prefix>]` — W1-T2578's incident
 * TIMELINE panel: the console's read surface over `rmd replay` (src/lib/ledger-replay.ts,
 * W1-T2296). ONE PANEL, ONE ROUTE, ZERO NEW READERS (design i): this handler reads the SAME
 * archive∪live union `buildReplay` already resolves through ({@link resolveReplayLedgerLines} —
 * `resolveLedgerUnion`, ledger-grep.ts) and calls {@link buildReplay} itself for the narration; it
 * never re-filters, re-orders or re-derives a row field on its own — the panel formats the verb's
 * output and never re-derives the story (design iv, the same formatter-over-computation
 * relationship `scopeAdvisorySection` (review.ts) holds to its own advisory).
 *
 * `since`/`until` are REQUIRED — the same usage `replayCommand` (run-task.ts) enforces before it
 * will narrate anything; `task`/`step` narrow exactly as `--task`/`--step` do on the CLI.
 * `scope: "read"`, header-only auth like every other `/v1/*` data route — NEVER `allowQueryToken`
 * ({@link Route.allowQueryToken}'s own doc: that flag is reserved for the static HTML shell alone,
 * an API/data route stays header-only or a pasted URL leaks the bearer via `Referer` and logs).
 *
 * A PARTIAL CORPUS REFUSES, NEVER A SHORTER STORY (design iv): when
 * {@link resolveReplayLedgerLines} reports `ok: false` (an unread rotation, or zero archives under
 * `stateDir`), this renders that SAME refusal text — never a narration built from whatever
 * fraction of the corpus was readable.
 */
function escapeReplayHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
/**
 * The panel body, as a server-rendered HTML fragment the console embeds (GET /v1/replay's
 * response). Server-side on purpose: the fragment is escaped here, once, so no caller has to.
 *
 * FORMATS, NEVER RE-DERIVES (design iv): `narration` is {@link buildReplay}'s own return value,
 * read here as an OPAQUE string. This splits it only on the "\n" convention `buildReplay`'s own
 * doc declares — one summary line, then zero or more row lines — and escapes each line UNCHANGED
 * into a list item; it never re-parses a row's `ts`/`run_id`/`task_id`/`step`/`outcome`/`reason`
 * fields, which stay exactly as `buildReplay`'s own `renderRow` wrote them. DETERMINISM SURVIVES
 * THE RENDER (design ii): every row's `ts` rides through byte-for-byte — no relative-time
 * rendering, no client clock — so a screenshot of this panel and a `rmd replay` paste of the same
 * window agree on every line, and identical `narration` in always renders identical HTML out.
 */
export function renderReplayPanelHtml(narration: string): string {
  const [summary, ...rows] = narration.split("\n");
  const items = rows.map((row) => `<li class="replay-row">${escapeReplayHtml(row)}</li>`).join("");
  return (
    '<div class="replay-panel" data-replay="ok">' +
    `<p class="replay-summary">${escapeReplayHtml(summary)}</p>` +
    `<ol class="replay-rows">${items}</ol>` +
    "</div>"
  );
}
/**
 * Design (iv): "a partial corpus renders the verb's own refusal text, never a shorter story" —
 * `reason` is {@link ReplayLedgerRead}'s own `ok: false` text, the SAME string `rmd replay` prints
 * to stderr (`replayCommand`, run-task.ts), formatted here and never softened or summarized.
 */
export function renderReplayRefusalHtml(reason: string): string {
  return (
    '<div class="replay-panel replay-refused" data-replay="refused">' +
    `<p class="replay-refusal">rmd replay: ${escapeReplayHtml(reason)}</p>` +
    "</div>"
  );
}
export interface ReplayRouteDeps {
  /** The ledger STATE DIR {@link resolveReplayLedgerLines} reads the archive∪live union under —
   *  the SAME directory `rmd replay`'s own CLI wiring resolves, never a second derivation. */
  stateDir: string;
  /** Injectable so a test drives the resolved-lines and refused (`ok: false`) paths without a
   *  real state dir — same seam `replayCommand`'s own `opts.resolveReplayLedgerLines` uses. */
  resolveReplayLedgerLines?: (stateDir: string) => ReplayLedgerRead;
}
export function buildReplayRoute(deps: ReplayRouteDeps): Route {
  return {
    method: "GET",
    path: "/v1/replay",
    scope: "read",
    handler: (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const since = url.searchParams.get("since");
      const until = url.searchParams.get("until");
      if (!since || !until) {
        sendJson(res, 400, { error: "invalid_request", detail: "?since=<iso> and ?until=<iso> are required" });
        return;
      }
      const taskId = url.searchParams.get("task") ?? undefined;
      const stepPrefix = url.searchParams.get("step") ?? undefined;
      const resolve = deps.resolveReplayLedgerLines ?? resolveReplayLedgerLines;
      const resolved = resolve(deps.stateDir);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (!resolved.ok) {
        res.end(renderReplayRefusalHtml(resolved.reason));
        return;
      }
      res.end(renderReplayPanelHtml(buildReplay(resolved.lines, { since, until, taskId, stepPrefix })));
    },
  };
}

/** {@link buildSelfMeasurementRoute}'s deps — see the `ServeDeps.selfMeasurement` field this
 *  route's production wiring reads from for what each one defaults to. */
export interface SelfMeasurementRouteDeps {
  stateDir: string;
  n?: number;
  ledgerUnion?: (stateDir: string, pattern: RegExp) => LedgerUnionResult;
  prewarm?: boolean;
}

/**
 * W1-T2660: `GET /v1/self-measurement` — the console's ONE read of `measurement_cadence.ran`
 * rows (rule-efficacy, verdict-calibration, autonomy-rate, adoption, proof-debt, the verb
 * census), via {@link latestMeasurementRows} (measurement-cadence.ts) — the reader that INVERTS
 * that module's own writer (design (i)) rather than re-describing the row shape here. Returns
 * `{status: "ok", rows: [...]}` or `{status: "unreadable", reason}` — `unreadable` is never a
 * quietly-empty answer (the W1-T119 distinction this reader's own doc states). W1-T4567: rows are
 * read through a rotation memo (prewarmed unless `prewarm: false`) and each verb is summarized to
 * headlines (8 MB, 2.6-3.0 s per request before); `?detail=<verb>` returns one verb's full report.
 */
export function buildSelfMeasurementRoute(deps: SelfMeasurementRouteDeps): Route {
  const readLatest = createLatestMeasurementReader();
  if (deps.prewarm !== false) readLatest(deps.stateDir, deps.n ?? 10).catch(() => undefined /* deliberate: a failed prewarm only means the first request loads the memo itself, and that request reports its own read failure */);
  return {
    method: "GET",
    path: "/v1/self-measurement",
    scope: "read",
    handler: async (req, res) => {
      const detail = new URL(req.url ?? "/", "http://localhost").searchParams.get("detail");
      if (detail !== null) {
        if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(detail)) {
          sendJson(res, 400, { error: "invalid_request", detail: "detail must name one verb, e.g. autonomyRate" });
          return;
        }
        const found = latestMeasurementDetail(deps.stateDir, detail);
        sendJson(res, found ? 200 : 404, found ? { verb: detail, ...found } : { error: "not_found", detail: `no measurement row carries ${detail}` });
        return;
      }
      const result: LatestMeasurementRowsResult = deps.ledgerUnion
        ? summarizedRows(latestMeasurementRows(deps.stateDir, deps.n ?? 10, deps.ledgerUnion))
        : await readLatest(deps.stateDir, deps.n ?? 10);
      sendJson(res, 200, result);
    },
  };
}

function summarizedRows(result: LatestMeasurementRowsResult): LatestMeasurementRowsResult {
  if (result.status !== "ok") return result;
  return {
    status: "ok",
    rows: result.rows.map((row) => ({
      ts: row.ts,
      result: Object.fromEntries(Object.entries(row.result).map(([verb, value]) => [verb, summarizeMeasurementValue(value)])),
    })),
  };
}
/**
 * W1-T493 design (i): the completeness ratchet for SCOPE, `writeRoutesMissingTier`-shaped
 * (service.ts, W1-T404) but over `scope` rather than `tier`. `scope` is REQUIRED on both `Route`
 * and `SseRoute` (service.ts), so a TypeScript-checked route literal can never appear here — an
 * unclassified route fails to COMPILE, the strongest ratchet there is (see
 * test/route-scope-matrix.test.ts's own compile-time proof of that). This is the runtime
 * backstop for the one thing the compiler cannot see: an entry assembled through a widened or
 * cast array (an `as Route`, a spread from an untyped source) that slips an invalid `scope` past
 * it. Empty ⇒ every entry in `entries` declares one of the two real `Scope` values — proving the
 * FIELD is present, never that enforcement matches it; test/route-scope-matrix.test.ts is the
 * suite that separately drives the REAL assembled table (this function's real caller,
 * {@link buildServeRoutes}, plus the one mounted SSE stream) through `createService` itself.
 */
export function routesMissingScopeClassification(
  entries: readonly { method?: Method; path: string; scope: Scope }[],
): string[] {
  return entries
    .filter((r) => r.scope !== "read" && r.scope !== "write")
    .map((r) => (r.method ? `${r.method} ${r.path}` : `GET ${r.path} (sse)`));
}
/**
 * design (iii-a)'s shape, copied: run {@link routesMissingScopeClassification} and FAIL THE
 * CALLER (throw) rather than merely reporting. Extracted here, callable directly, so its throw
 * branch is unit-testable without needing the real assembled table (which never triggers it,
 * `scope` being required on the type) to somehow go missing a classification.
 */
export function assertRoutesScopeComplete(entries: readonly { method?: Method; path: string; scope: Scope }[]): void {
  const missing = routesMissingScopeClassification(entries);
  if (missing.length > 0) {
    throw new Error(`route(s) with no declared Scope: ${missing.join(", ")}`);
  }
}
/** W1-T4643 BACKSTOP: a trial file larger than this is refused unread, so no GET parses a runaway file. */
export const EVAL_CARD_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

type EvalCardRead<T> = { ok: true; value: T } | { ok: false; reason: string };
type TrialFile = { trialId: string; kind: "aa" | "paid-pilot"; role: "report" | "protocol"; path: string; size: number; mtimeMs: number };
const PILOT_ROLES = [["protocol", ".protocol.json"], ["report", ".report.json"]] as const;

/** The A/A reports and paid-pilot protocols and reports in `stateDir`: one readdir and one stat per match. */
function listTrialFiles(stateDir: string): EvalCardRead<TrialFile[]> {
  try {
    const files: TrialFile[] = [];
    for (const name of readdirSync(stateDir)) {
      const pilot = PILOT_ROLES.find(([, suffix]) => name.startsWith(`${BENCHMARK_PAID_PILOT_VERSION}.`) && name.endsWith(suffix));
      const aa = name.startsWith(`${BENCHMARK_AA_VERSION}.`) && name.endsWith(".json");
      const trialId = pilot ? name.slice(BENCHMARK_PAID_PILOT_VERSION.length + 1, -pilot[1].length)
        : aa ? name.slice(BENCHMARK_AA_VERSION.length + 1, -".json".length) : "";
      const stat = TRIAL_ID_RE.test(trialId) ? statSync(join(stateDir, name), { throwIfNoEntry: false }) : undefined;
      if (stat?.isFile()) files.push({ trialId, kind: pilot ? "paid-pilot" : "aa", role: pilot ? pilot[0] : "report",
        path: join(stateDir, name), size: stat.size, mtimeMs: stat.mtimeMs });
    }
    return { ok: true, value: files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.trialId.localeCompare(b.trialId)) };
  } catch {
    const reason = "trial-registry-unreadable";
    return { ok: false, reason };
  }
}

function readTrialJson(file: TrialFile): EvalCardRead<Record<string, unknown>> {
  if (file.size > EVAL_CARD_SOURCE_MAX_BYTES) return { ok: false, reason: "trial-file-over-bound" };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file.path, "utf8"));
    return parsed !== null && typeof parsed === "object" ? { ok: true, value: parsed as Record<string, unknown> } : { ok: false, reason: "trial-file-not-an-object" };
  } catch {
    const reason = "trial-file-unreadable";
    return { ok: false, reason };
  }
}

type EvalCardInput = { trial: EvalCardTrial; evidence: EvalCardEvidence };

/** An A/A report carries the trial and evidence its own card was built from (W1-T4575). */
function aaEvalCardInput(file: TrialFile): EvalCardRead<EvalCardInput> {
  const read = readTrialJson(file);
  if (!read.ok) return read;
  const input = read.value.version === BENCHMARK_AA_VERSION ? read.value.evalCardInput as Record<string, unknown> | null | undefined : undefined;
  const trial = parseEvalCardTrial(input?.trial);
  const evidence = parseEvalCardEvidence(input?.evidence);
  return trial && evidence && trial.trialId === file.trialId ? { ok: true, value: { trial, evidence } } : { ok: false, reason: "aa-report-has-no-card-input" };
}

/** A pilot's trial is rebuilt from its protocol (W1-T4603); its evidence is its report's, empty until a report records any. */
function pilotEvalCardInput(stateDir: string, files: readonly TrialFile[]): EvalCardRead<EvalCardInput> {
  const protocol = files.find((file) => file.role === "protocol");
  if (protocol === undefined || protocol.size > EVAL_CARD_SOURCE_MAX_BYTES) return { ok: false, reason: "pilot-protocol-missing-or-over-bound" };
  const loaded = loadPaidPilotProtocol(stateDir, protocol.trialId);
  let trial: EvalCardTrial | undefined;
  try { trial = loaded.ok ? parseEvalCardTrial(paidPilotEvalCardTrial(loaded.protocol)) : undefined; }
  catch {
    const reason = "pilot-protocol-malformed";
    return { ok: false, reason };
  }
  if (trial === undefined) return { ok: false, reason: loaded.ok ? "pilot-protocol-malformed" : loaded.reason };
  const reportFile = files.find((file) => file.role === "report");
  if (reportFile === undefined) return { ok: true, value: { trial, evidence: emptyEvalCardEvidence() } };
  const report = readTrialJson(reportFile);
  if (!report.ok) return report;
  const recorded = report.value.pilotId === protocol.trialId ? report.value.evalCardEvidence : undefined;
  const evidence = recorded === null ? emptyEvalCardEvidence() : parseEvalCardEvidence(recorded);
  return evidence ? { ok: true, value: { trial, evidence } } : { ok: false, reason: "pilot-report-has-no-card-evidence" };
}

/**
 * W1-T4643: the eval-card projection's trial source. Resolves `trialId`, or the newest trial file
 * when none is named, and answers exactly the trial and evidence that trial's own module built its
 * card from. Unknown, unreadable or malformed answers undefined: the route's empty card, never one
 * made up here. Private: the card keeps buildEvalCard's own publishability rules.
 */
export function readEvalCardInput(stateDir: string, trialId: string | undefined): EvalCardInput | undefined {
  const listed = listTrialFiles(stateDir);
  if (!listed.ok) return undefined;
  const chosen = listed.value.find((file) => trialId === undefined || file.trialId === trialId);
  if (chosen === undefined) return undefined;
  const own = listed.value.filter((file) => file.kind === chosen.kind && file.trialId === chosen.trialId);
  const read = chosen.kind === "aa" ? aaEvalCardInput(chosen) : pilotEvalCardInput(stateDir, own);
  return read.ok ? read.value : undefined;
}

interface ServeRoutesAssembly {
  selectedRegistryObserver?: SelectedRegistryObserver;
  routes: Route[];
  instanceAnalyticsCaches: AnalyticsSnapshotCache[];
  navBadgeScopes: () => NavBadgeScope[];
  viewEvents: ViewEvents;
  linkRefusals: LinkRefusalRollup;
  /** The first GitHub App token mint. Absent when App refresh is not configured. */
  githubAppReady?: Promise<void>;
  /** W1-T13832: the reader the view routes handed out, read when a swap probe runs. */
  viewProbeReader: () => ViewProbeReader | undefined;
  /** W1-T14986: runs a hook-listener follow-up through the route's own CI-incident consumer. */
  checkRunCompleted: (info: CheckRunCompletedInfo) => void;
}

/** Internal route assembly that keeps the first-mint readiness signal beside the routes it protects. */
function assembleServeRoutes(
  deps: ServeDeps,
  currentAnalyticsSnapshot: () => AnalyticsSnapshot = coldAnalyticsSnapshot,
  operatorAgentMemory?: OperatorAgentMemorySource,
  readModel?: ReadModelWorkerHandle,
  memory?: ServeMemoryRegistry,
): ServeRoutesAssembly {
  const noteStore = deps.operatorNoteStore?.repository === deps.assistantRepository ? deps.operatorNoteStore : undefined;
  const selectedRegistryObserver = createSelectedRegistryObserver(deps.selectedRegistryObservation);
  const instanceAnalyticsCaches: AnalyticsSnapshotCache[] = [];
  const badgeScopes: NavBadgeScope[] = [];
  const navBadgeScopes = (): NavBadgeScope[] => [
    { instanceId: deps.instances?.coreInstance ?? CORE_INSTANCE, repository: deps.assistantRepository, analytics: currentAnalyticsSnapshot, memory: operatorAgentMemory, ledgerPath: deps.ledgerPath },
    ...badgeScopes];
  const modelApprovals = deps.modelApprovals ?? [];
  const routeReads = deps.routeReadRollup ?? createRouteReadRollup();
  const viewEvents = createViewEvents({ names: [...READ_MODEL_VIEWS.map((view) => view.name), NOW_VIEW_NAME, INSTANCES_VIEW_NAME, INBOX_VIEW_NAME, FEEDBACK_VIEW_NAME, NEEDS_YOU_VIEW_NAME, WORKSTREAMS_VIEW_NAME, ACTIONS_VIEW_NAME, HOST_VIEW_NAME, AGENT_VIEW_NAME, INCIDENTS_VIEW_NAME, TASK_VIEW_NAME, CODE_HEALTH_VIEW_NAME, INBOX_THREAD_VIEW_NAME, INBOX_THREADS_VIEW_NAME],
    servedByDefault: [readModelStatusView.name, AGENT_VIEW_NAME, INBOX_THREAD_VIEW_NAME, INBOX_THREADS_VIEW_NAME],
    ...(readModel ? { readModel } : {}), every: deps.readModel?.every, log: deps.log, onSubscribers: (change, n, reason) => routeReads.stream("views", change, n, reason) });
  // CAPTURED ONCE, HERE. buildServeRoutes runs exactly once per `rmd serve` process, so this is
  // server start; both the shell span and GET /v1/version close over this one value and neither
  // ever re-resolves it. See resolveConsoleSha for why re-reading per request would be worse
  // than not reporting at all.
  const consoleSha = deps.consoleSha ?? resolveConsoleSha();
  // W1-T2269: armed ONCE, here, alongside consoleSha above — buildServeRoutes runs exactly once
  // per process (this function's own doc, immediately above). Gated on config presence inside
  // startInstallationTokenRefresh itself: a console with no GH_APP_* names in its environment
  // (the default — see deploy/serve-container.sh) gets `armed: false` and nothing else changes,
  // byte-identical to before this task. Talks directly to GitHub, never to the daemon (design ii,
  // ServeDeps.githubAppRefresh's own doc) — so this never makes the console's boot depend on the
  // daemon being reachable (claim: "the console starts and serves when the daemon is absent").
  const githubCredential = trackGithubCredentialState(deps.log);
  const startGithubAppRefresh = deps.githubAppRefresh?.start ?? startInstallationTokenRefresh;
  const githubAppRefresh = startGithubAppRefresh({
    log: githubCredential.log,
    env: deps.githubAppRefresh?.env,
  });
  githubCredential.state.armed = githubAppRefresh.armed;
  // W1-T12950: serve reads with the same token, so it reads within its share. A refused read stands down
  // at once (no wait), so a console request never waits for the hourly reset.
  startProcessInstallationBudget({
    role: "serve", env: deps.githubAppRefresh?.env ?? process.env, maxWaitMs: 0,
    readRegistry: () => daemonInstallationRegistry(deps.questionsRoot), log: deps.log ?? (() => {}),
  });
  // W1-T4088: the thread store is wired in production at last — the SAME file the inbox thread
  // routes and the daemon's responder use — so an escalation reply is accepted, not refused.
  // W1-T14998: the fleet files escalations where this state directory routes them, so the reader, the index and the
  // reply route take those issues as this repository's alongside its own legacy ones.
  const escalationIssueRepositoryList = deps.assistantRepository === undefined ? undefined
    : escalationIssueRepositories(...(deps.assistantRepository.split("/") as [string, string]), escalationDestinationAt(dirname(deps.ledgerPath)));
  const readEscalationConversation = createEscalationConversationReader({ repository: deps.assistantRepository,
    ...(escalationIssueRepositoryList ? { issueRepositories: escalationIssueRepositoryList } : {}),
    threadStorePath: inboxThreadStorePath(deps.fleetControlRoot), ledgerPath: deps.ledgerPath,
    knownIssue: (url, identity) => {
      const state = deps.boardSnapshotSource?.current();
      return state?.state === "ready" && state.snapshot.tasks.some(task => task.escalationIssueUrl === url
        && task.taskId === identity.taskId && task.escalationUnverified !== true);
    }, ...deps.escalationConversation });
  // W1-T11110: the mailbox index reads the same saved thread store and the same board snapshot the
  // detail reader's provenance check uses, and projects correspondence through the same function.
  // W1-T18570: a product has only its own now body to read; core falls back on its one while its board snapshot is late.
  const nowBoard = (instance: string): EscalationIndexBoard => {
    const key = `instance=${encodeURIComponent(instance)}`, entry = readModel?.body(NOW_VIEW_NAME, key);
    if (!readModel || entry?.version !== NOW_VIEW_VERSION) return boardFlagsOfNow(undefined);
    return boardFlagsOfNow({ sources: readModel.judge(entry.body.sources, systemClock.now(), { view: NOW_VIEW_NAME, key }), data: entry.body.data as NowViewData });
  };
  const readEscalationIndex = createEscalationConversationIndexReader({ repository: deps.assistantRepository,
    ...(escalationIssueRepositoryList ? { issueRepositories: escalationIssueRepositoryList } : {}),
    threadStorePath: inboxThreadStorePath(deps.fleetControlRoot),
    readBoard: () => keepLastFlags(boardFlagsOf(deps.boardSnapshotSource?.current()), () => nowBoard(deps.instances?.coreInstance ?? CORE_INSTANCE)) });
  const fleetControlDeps: PanelActionDeps = {
    root: deps.fleetControlRoot,
    ledgerPath: deps.ledgerPath,
    issues: deps.issues,
    threadStorePath: inboxThreadStorePath(deps.fleetControlRoot),
    readEscalationConversation,
    ...(deps.assistantRepository ? { escalationFeedbackRepository: deps.assistantRepository } : {}),
  };
  const questionDeps: PanelActionDeps = { root: deps.questionsRoot, ledgerPath: deps.ledgerPath, issues: deps.issues };
  const linkRefusals = createLinkRefusalRollup({ ledgerPath: deps.ledgerPath, clock: systemClock });
  // W1-T288: the SAME fleetControlDeps root/ledgerPath, plus the (optional, injectable)
  // liveness-verdict deps -- never a second root, never a second ledger read primitive.
  const controlStatusDeps: ControlStatusDeps = { ...fleetControlDeps, ...deps.controlStatus };
  // panel-graph's GET /v1/inbox needs config.root (inbox-proposals.json/inbox-drafts.json live
  // under state/, same as fleet-control's own flags) -- `fleetControlRoot` IS config.root
  // (module header), so it is the same root, never a THIRD independently-resolved path.
  // W1-T193: `ratify` defaults to a REAL ratifyCliGateway (see ServeDeps.panelGraph's own doc)
  // when the caller doesn't inject one. The CLI supplies the owned fleet gateway; the
  // unowned default keeps product planning explicitly unavailable.
  const projectionWorker = deps.projectionWorker;
  const panelGraphDeps = {
    ...deps.panelGraph,
    inboxRoot: deps.fleetControlRoot,
    ratify: deps.panelGraph.ratify ?? ratifyCliGateway(deps.panelGraph.root, join(deps.fleetControlRoot, "state", "logs")),
    logProjection: deps.log,
    ...(projectionWorker ? { projectFeedback: (input: FeedbackProjectionInput) => projectionWorker.feedback(input) } : {}),
  };
  // W1-T5886: the panel routes and the inbox view's legacy side share ONE deps object. The inbox classification memo is
  // keyed by it, and the legacy side was handed `panelGraphDeps` while the routes classified under a copy, so it
  // answered "serve has not classified the inbox yet" even while the thread list served a held classification.
  // W1-T5897: under the slow lane that classifies the inbox, no inbox read classifies on this thread; a new generation reads what it persisted.
  const coreInbox = deps.readModel?.slowLane?.inbox;
  const panelReadDeps: PanelGraphDeps = { ...panelGraphDeps, readPlanSnapshot: () => deps.board.plan, readPlanSource: () => deps.board.planSource,
    ...(coreInbox ? { inboxFromSlowLane: true, inboxBuildOffLoop: true, inboxAuditScope: panelGraphDeps.inboxAuditScope ?? { instance: CORE_INSTANCE, repository: coreInbox.repository } } : {}) };
  // W1-T13692: the boot read and its lanes are built in place, before any request, so a generation starts from the file
  // on disk; every later change to it is built on the inbox build worker while reads answer from this one.
  if (coreInbox) readSlowLaneInbox(panelReadDeps, { inPlace: true })?.lanes();
  const lastSeen = deps.lastSeen ?? createLastSeenStore(lastSeenPath(deps.fleetControlRoot));
  // W1-T500: SAME instance `createService`'s dispatch consults (see ServeDeps.confirmNonces's own
  // doc for why that has to be true) -- {@link buildServeServer} resolves this once and threads it
  // through `deps.confirmNonces`, so a direct `buildServeRoutes` caller (a test) that omits it still
  // gets a route that issues real nonces, just not ones any dispatch is wired to consume.
  const confirmNonces = deps.confirmNonces ?? createConfirmNonceStore();
  const daemonHealthDeps: DaemonHealthDeps = {
    ledgerPath: deps.ledgerPath,
    diskPath: deps.daemonHealth?.diskPath ?? deps.fleetControlRoot,
    statfs: deps.daemonHealth?.statfs,
    exec: deps.daemonHealth?.exec,
    now: deps.daemonHealth?.now,
    defaultPollIntervalMs: deps.daemonHealth?.defaultPollIntervalMs,
    gatewayCheckout: deps.daemonHealth?.gatewayCheckout,
  };
  // W1-T333: `root` defaults to the SAME fleetControlRoot every other console write surface
  // already resolves `state/` against (daemonHealthDeps.diskPath above follows the identical
  // "assembler wires the real root, a test injects its own" split).
  //
  // W1-T997: `accountFilePath` is likewise RESOLVED here rather than left undefined — see
  // {@link resolveAccountFilePath}'s own doc for the precedence and for why an install that sets
  // neither an explicit override nor RMD_ACCOUNT_FILE_PATH renders byte-identical to before this
  // task (the console still reads `readAccountUsageFile`'s own `homedir()` default).
  const accountUsageDeps: AccountUsageDeps = {
    ...deps.accountUsage,
    ledgerPath: deps.ledgerPath,
    root: deps.accountUsage?.root ?? deps.fleetControlRoot,
    accountFilePath: resolveAccountFilePath(deps.accountUsage?.accountFilePath),
  };
  // W1-T10380: a console Claude login drives the SAME real binary a worker spawns.
  const claudeExecutableCache = createClaudeExecutableCache();
  const providerAuthStore = deps.providerAuth?.store ?? new ProviderAuthSessionStore({
    profiles: deps.providerAuth?.profiles ?? readProviderAuthProfiles(deps.providerAuth?.env),
    resolveClaudeBin: (profile) => profile.claudeBin ?? resolveClaudeExecutable(claudeExecutableCache),
  });
  // Personal context governance is mounted with the existing operator-agent routes. Its context
  // inventory is metadata-only; raw private content is consumed through the ledger-backed
  // preflight reader, never serialized by the browser-facing console route.
  const goalBoardCache = createBoardSnapshotCache();
  // W1-T5355: the cache exposes only `get`, which builds; the holder sizes the snapshot it last returned.
  let goalBoard: BoardSnapshot | undefined;
  memory?.add(snapshotHolder("goal-board", () => goalBoard));
  const operatorAgentRoutes = buildOperatorAgentRoutes({
    ledgerPath: deps.ledgerPath,
    root: deps.fleetControlRoot,
    ...(operatorAgentMemory ? { memory: operatorAgentMemory } : {}),
    ...(readModel ? { panelRows: createOperatorAgentRowsSource(readModel, { instance: deps.instances?.coreInstance ?? CORE_INSTANCE }) } : {}),
    goalBoard: () => {
      const state = deps.boardSnapshotSource?.current();
      // An unavailable plan source is a placeholder plan, never an empty goal board.
      if (state?.state === "unavailable" || deps.board.planSource?.state === "unavailable") return undefined;
      return { plan: deps.board.plan, snapshot: state?.snapshot ?? (goalBoard = goalBoardCache.get(deps.board)) };
    },
  });
  prewarmOperatorAgentReads(deps.ledgerPath).catch((e) => deps.log?.("serve.operator_agent_prewarm_failed", { reason: String((e as Error)?.message ?? e) }));
  // W1-T3893: the operator self-service surface (inventory/forget/revoke/export) over the SAME
  // ledger-backed context-governance engine above — same ledgerPath, so a self-service forget and
  // a governance delete are the identical durable receipt, never a second memory store. Raw
  // private content never crosses these routes either: inventory strips it structurally and
  // export returns only a bounded, secret-scrubbed preview (see context-controls.ts's header).
  const contextControlsRoutes = buildContextControlsRoutes({ ledgerPath: deps.ledgerPath });
  // W1-T3956: one named-start registry per process, journalled to the SAME daemon ledger. Manual
  // starts enter over HTTP; the schedule and verified-webhook adapters submit through this call too.
  const automationTriggers = deps.automationTriggers ?? createAutomationTriggerRegistry({ journal: automationTriggerLedgerJournal(deps.ledgerPath) });
  const automationTriggerRoutes = buildAutomationTriggerRoutes({ registry: automationTriggers, submit: (request) => submitAutomationTrigger(automationTriggers, request) });
  // One history per `rmd serve` process, never a module singleton; a throw logs `github.wake.check_run_callback_failed`.
  let ciIncidentState: CiIncidentState = createCiIncidentState();
  const onCheckRunCompleted = async (info: CheckRunCompletedInfo): Promise<void> => {
    if (info.conclusion !== "failure" && info.conclusion !== "success") return;
    const log =
      info.conclusion === "failure"
        ? await readCiIncidentJobLog(deps.githubEventWake?.repository ?? "", info.id, deps.ciIncidents?.fetchJobLog, deps.log)
        : undefined;
    const outcome = recordCheckRunOutcome(ciIncidentState, {
      sha: info.sha,
      branch: info.branch ?? "",
      name: info.name,
      conclusion: info.conclusion,
      log,
      mainBranch: deps.ciIncidents?.mainBranch ?? DEFAULT_CI_INCIDENT_MAIN_BRANCH,
    });
    ciIncidentState = outcome.state;
    const nowMs = (deps.ciIncidents?.clock ?? systemClock).now();
    for (const event of outcome.events) appendLedger(deps.ledgerPath, ciIncidentEventLedgerLine(event, nowMs));
  };
  const readLadder = (nowMs: number): RepairLadderState => (deps.repairLadder?.read ?? readRepairLadderState)(deps.fleetControlRoot, nowMs);
  const reportRuntimeHealth = fleetRuntimeHealthTelemetry();
  const readRuntimeHealth = (nowMs: number): FleetRuntimeHealth =>
    reportRuntimeHealth(runtimeHealthFor(deps, nowMs));
  const assistantControl = { ...fleetControlDeps, claimRoot: deps.fleetControlRoot,
    instance: deps.instances?.coreInstance ?? CORE_INSTANCE, repository: deps.assistantRepository, bootSha: consoleSha };
  const needsYouGates = (): HumanGateProjection | undefined => (readModel?.body(NEEDS_YOU_VIEW_NAME)?.body.data as NeedsYouData | undefined)?.humanGates;
  const navBadge = navBadgeView({ inboxRoot: deps.fleetControlRoot, scopes: navBadgeScopes });
  // W1-T5053: the host view's legacy side reads through the same deps its four routes answer with.
  const hostLegacy = hostLegacyView({ control: controlStatusDeps, account: accountUsageDeps, providerRouting: { root: deps.fleetControlRoot, ...deps.providerRouting }, skillsRoot: deps.questionsRoot },
    () => readModel?.body(HOST_VIEW_NAME)?.body);
  // W1-T5055: the analytics view's legacy side merges serve's own per-instance caches, as the worker merges their snapshots.
  const analyticsLegacy = analyticsLegacyView({ scopes: () => navBadgeScopes().map((scope) => ({ instanceId: scope.instanceId, repository: scope.repository, analytics: scope.analytics })), modelApprovalConfig: deps.modelApprovalConfig });
  // The shadow compares the worker's badge with the undecorated legacy one; only the served badge carries decisions.
  // W1-T13455: the inbox-thread view (built on demand by the worker since P4-T10) is mounted and served with no switch entry.
  let viewProbeReader: ViewProbeReader | undefined;
  const shadowed = withViewShadow(readModel, { readModel, servedByDefault: [readModelStatusView.name, AGENT_VIEW_NAME, INBOX_THREAD_VIEW_NAME, INBOX_THREADS_VIEW_NAME], onServed: routeReads.served, onAnswer: deps.onViewAnswer,
    onProbeReader: (reader) => { viewProbeReader = reader; },
    readModelViews: [...READ_MODEL_VIEWS.map((view) => view.name), NOW_VIEW_NAME, INSTANCES_VIEW_NAME, INBOX_VIEW_NAME, FEEDBACK_VIEW_NAME, NEEDS_YOU_VIEW_NAME, WORKSTREAMS_VIEW_NAME, ACTIONS_VIEW_NAME, HOST_VIEW_NAME, AGENT_VIEW_NAME, INCIDENTS_VIEW_NAME, TASK_VIEW_NAME, CODE_HEALTH_VIEW_NAME, INBOX_THREAD_VIEW_NAME, INBOX_THREADS_VIEW_NAME],
    demandViews: [...DEMAND_VIEWS, CODE_HEALTH_VIEW_NAME, DAILY_PROGRESS_VIEW_NAME, INBOX_THREAD_VIEW_NAME],
    requiredParams: { [NOW_VIEW_NAME]: ["instance"], [INBOX_VIEW_NAME]: ["section"], [AGENT_VIEW_NAME]: ["instance", "part"], [INBOX_THREAD_VIEW_NAME]: ["id"] },
    requestValidators: {
      [CODE_HEALTH_VIEW_NAME]: (params, source) => validateCodeHealthRequest(params, source, systemClock.now()),
      [DAILY_PROGRESS_VIEW_NAME]: (params, source) => validateDailyProgressRequest(params, source, systemClock.now()),
      [INBOX_THREADS_VIEW_NAME]: (params, source) => validateInboxThreadsRequest(params, source),
    },
    // W1-T13180: the agent view's legacy side runs the worker's own readers over each instance's ledger and analytics.
    legacy: [navBadge, analyticsLegacy, inboxLegacyView(panelReadDeps), feedbackLegacyView(panelGraphDeps, () => deps.board.plan), hostLegacy, agentLegacyView({ scopes: navBadgeScopes })] });
  const served = { ...shadowed, legacy: shadowed.legacy.map((view) => view === navBadge ? navBadgeWithDecisions(navBadge, needsYouGates) : view) };
  const rawRoutes = [
    ...makeNewPathApprovalIssuerRoutes({ binding: deps.newPathApprovalIssuer, repository: deps.assistantRepository,
      instance: deps.instances?.coreInstance ?? CORE_INSTANCE, repoRoot: deps.questionsRoot, stateRoot: deps.fleetControlRoot }),
    ...buildImprovementThreadRoutes({ stateDir: dirname(deps.ledgerPath) }),
    ...buildProductRoutes({ root: deps.fleetControlRoot }),
    ...buildProductResearchRoutes({ root: deps.fleetControlRoot, provider: deps.productResearchProvider, budgetUsd: deps.productResearchBudgetUsd }),
    ...buildProductRepositoryRoutes({ root: deps.fleetControlRoot, installRoot: serveRepoDir() }),
    ...buildProductDeploymentRoutes({ root: deps.fleetControlRoot }),
    ...buildProductEvaluationRoutes({ root: deps.fleetControlRoot }),
    // W1-T10615: the kick marker lands under the target's OWN daemon root, resolved through the same
    // registry, state base and core instance this serve's instance gateway mounts.
    ...buildProductBuildRoutes({ root: deps.fleetControlRoot, repoRoot: deps.panelGraph.root, instances: {
      registryPath: deps.registry?.repoRegistryPath ?? deps.instances?.registryPath ?? daemonInstanceRegistryPath(deps.questionsRoot),
      stateBase: deps.instances?.stateBase, coreInstance: deps.instances?.coreInstance, readText: deps.instances?.readText } }),
    // W1-T10823: the plan proposal hands off through the SAME maintained gateway this serve's inbox actions use, and reads
    // the SAME core ledger that gateway's `ratify.cli_*` rows land in.
    ...buildProductCaseRoutes({ root: deps.fleetControlRoot, repoRoot: deps.panelGraph.root, planGateway: panelGraphDeps.ratify, planLedgerPath: deps.ledgerPath, instances: {
      registryPath: deps.registry?.repoRegistryPath ?? deps.instances?.registryPath ?? daemonInstanceRegistryPath(deps.questionsRoot),
      stateBase: deps.instances?.stateBase, coreInstance: deps.instances?.coreInstance, readText: deps.instances?.readText } }),
    withStatusNeedsYou(withFleetRuntimeHealth(withRepairLadder(projectConsoleStatusRoute(buildStatusRoute(deps.board, lastSeen, deps.boardSnapshotSource), modelApprovals), readLadder), readRuntimeHealth), needsYouGates),
    ...buildRepoDashboardRoutes({
      selectedRegistryObserver,
      root: deps.questionsRoot,
      repoRegistryPath: deps.registry?.repoRegistryPath ?? daemonInstanceRegistryPath(deps.questionsRoot),
      ownInstance: deps.instances?.coreInstance ?? CORE_INSTANCE,
      controlRoot: deps.fleetControlRoot,
      incidentsDir: deps.incidents?.stateDir ?? dirname(deps.ledgerPath),
      ledgerPath: deps.ledgerPath,
      planPath: deps.panelGraph.planPath,
    }),
    buildRecentRoute(deps.board),
    ...buildReadModelViewRoutes(served).map((route): Route => route.path !== "/v1/views/repositories" || selectedRegistryObserver === undefined ? route : { ...route,
      handler: (req, res, context) => observeSelectedRegistry(selectedRegistryObserver, "repositories-view",
        { instanceName: deps.instances?.coreInstance ?? CORE_INSTANCE, repository: deps.assistantRepository }, () => route.handler(req, res, context)) }),
    ...viewEvents.routes,
    buildInboxDigestsRoute({ root: deps.fleetControlRoot }),
    withRepairLadder(buildDaemonHealthRoute(daemonHealthDeps), readLadder),
    buildAccountUsageRoute(accountUsageDeps),
    ...buildProviderAuthRoutes(providerAuthStore, undefined, (input) => startProviderAuthSession(providerAuthStore, input)),
    ...buildProviderAuthCodeRoutes(providerAuthStore),
    buildProviderRoutingRoute({ root: deps.fleetControlRoot, ...deps.providerRouting }),
    buildSetProviderRoutingPolicyRoute({
      root: deps.fleetControlRoot,
      ledgerPath: deps.ledgerPath,
      now: deps.providerRouting?.now,
    }),
    buildClearProviderRoutingPolicyRoute({
      root: deps.fleetControlRoot,
      ledgerPath: deps.ledgerPath,
      now: deps.providerRouting?.now,
    }),
    buildControlStatusRoute(controlStatusDeps),
    buildPauseRoute(fleetControlDeps),
    buildResumeRoute(fleetControlDeps),
    buildStopRoute(fleetControlDeps),
    buildAssistantControlRoute(assistantControl),
    buildAssistantControlCapabilityRoute(assistantControl),
    buildAssistantControlReceiptRoute(assistantControl),
    buildAssistantActionDiscoveryRoute(assistantControl),
    buildQuietHoursRoute(fleetControlDeps),
    buildAnswerQuestionRoute(questionDeps),
    buildApproveManualRoute(fleetControlDeps),
    buildEscalationMarkHandledRoute(fleetControlDeps),
    // W1-T2496: the prose-reply route — MOUNTED so it never joins the "declared but unreachable"
    // class this module's own history has three prior instances of (see the buildDrainFeedbackRoute
    // note below). W1-T4088 gave `fleetControlDeps` its `threadStorePath`, so a reply to an
    // escalation that has a thread is accepted; one with no thread is still refused, never filed
    // unattached.
    buildEscalationConversationRoute(readEscalationConversation),
    buildEscalationConversationIndexRoute(readEscalationIndex),
    buildEscalationReplyRoute(fleetControlDeps),
    // W1-T2696: the ping's own answer links. MOUNTED for the reason the note above states — a
    // declared-but-unreachable route is this module's recurring defect. Both are
    // selfAuthenticated: the operator's phone carries no bearer token, so the link's signature is
    // the authority and each handler verifies it before anything acts. The GET is side-effect-free
    // because iMessage previews a URL it sends, which would otherwise burn every link unclicked.
    ...escalationLinkRoutes(fleetControlDeps, deps.fleetControlRoot, linkRefusals),
    // W1-T164: operator guidance notes — console-editable, provenance-stamped, task-scoped.
    // The explicit store is shared across code generations and bound to the serving repository.
    buildAddOperatorNoteRoute({ root: deps.questionsRoot, store: noteStore, ledgerPath: deps.ledgerPath }),
    buildListOperatorNotesRoute({ root: deps.questionsRoot, store: noteStore }),
    // W1-T4634: the store analytics reads (state dir = dirname(ledgerPath)); the queue is its last draw.
    buildRecordJudgeLabelRoute(fileJudgeLabelStore(dirname(deps.ledgerPath)), deps.ledgerPath, () => currentAnalyticsSnapshot().judgeCalibration?.sample),
    // Console UP NEXT write-actions (fb-1784988460437-9daa9b): Run a queued task, Drain now.
    buildKickRoute(fleetControlDeps),
    buildDrainNowRoute(fleetControlDeps),
    buildPrActionRoute(fleetControlDeps),
    // W1-T2719: existing durable refusal, exposed without any merge/lifecycle primitive.
    buildMergeHoldRoute(fleetControlDeps),
    // recon-ER: the post-drain rundown's one-tap verdict (W1-T141). Declared, aggregated into
    // buildPanelActionRoutes, and covered by six tests that stand up a REAL server and get real
    // 200s from it -- but never mounted here, so POST /v1/drain/feedback 404'd on every running
    // console since W1-T141 landed. That is why `operator_feedback` occurs ZERO times across the
    // ledger's 663-file union: not the unbuilt learning limb downstream (W1-T87/T88), which is
    // real but cannot be the binding constraint -- nothing upstream of it could ever fire.
    //
    // Third instance of one class: GET /v1/skills (W1-T284), POST /v1/skills/run (impl-EQ), this.
    // `assertDeclaredRoutesAreMounted` (test/route-registration.test.ts) is the check that ends it.
    //
    // `fleetControlDeps` and not a new root: the handler's only dep is `ledgerPath`
    // (ledgerPanelAction, panel-actions.ts:134), which is identical across both PanelActionDeps
    // instances built above -- so this route reads no root at all and cannot be misrooted.
    buildDrainFeedbackRoute(fleetControlDeps),
    // Operator-agent proposals, settings, and experiment-v1 observations all share the daemon
    // ledger. The experiment routes are mounted through this same production assembly so the
    // console cannot approve a change without a durable baseline and rollback path.
    ...operatorAgentRoutes,
    buildOperatorAgentAnswerRoute(() => ({
      repository: deps.githubEventWake?.repository,
      instance: deps.instances?.coreInstance ?? CORE_INSTANCE,
      snapshot: currentAnalyticsSnapshot(),
      inbox: readInboxAnswerEvidence(inboxThreadStorePath(deps.fleetControlRoot)),
    }), (input) => buildOperatorAgentAnswer(input)),
    // W1-T4559: action-handoff-v1, the assistant's only write path, kept apart from read-only answer-v1.
    ...buildOperatorAgentActionHandoffRoutes({ root: deps.fleetControlRoot, ledgerPath: deps.ledgerPath, claimRoot: deps.fleetControlRoot,
      instance: assistantControl.instance, repository: assistantControl.repository }),
    ...contextControlsRoutes,
    ...automationTriggerRoutes,
    ...buildPanelGraphRoutes(panelReadDeps, panelReadDeps.readPlanSnapshot),
    // W1-T284: the skills-panel button SET, read-scoped -- was built (lib/panel-skills.ts,
    // W3-T8) but never wired into the real route table, so GET /v1/skills 404'd on every
    // running console. `questionsRoot` IS repoRoot (see that field's own doc, above) and
    // `.remudero/skills/` lives under repo root (lib/skill.ts's `skillsDir`), so it is the
    // same root buildAddOperatorNoteRoute already uses, never a new one.
    ...buildPanelSkillsRoutes({ root: deps.questionsRoot }),
    // impl-EQ: the WRITE half of the same panel, and the same defect W1-T284 fixed for the read
    // half one module earlier — `buildPanelSkillRunRoutes` (lib/panel-skill-run.ts, W3-T8 round 3)
    // had no caller anywhere in src/, so POST /v1/skills/run 404'd on every running console while
    // twelve tests exercised a route the server never mounted.
    //
    // IT DOES NOT SPAWN. Exactly one skill+mode is wired, `{ skill: "plan", mode: "clarify" }` (the
    // Refine button); every other combination is refused with a 400 that names what is unwired. The
    // wired path is a synchronous filesystem+ledger op — load the plan, lint the task, ground it
    // against the "plan" skill's own registry-declared `grounding_sources`, capture a `grilling`
    // feedback entry, ledger `panel.skill_invoked`. No worker, no spend.
    //
    // `panelGraphDeps` is passed WHOLE and deliberately: this module needs the same `root`,
    // `planPath`, `ledgerPath` and `inboxRoot` that POST /v1/feedback/decision already uses, so the
    // skills registry and the grill resolve under one root, and the grill is moved into the
    // `inboxRoot` landing queue the daemon's sweep lands (W1-T5525, W1-T5628), leaving no copy.
    ...buildPanelSkillRunRoutes(panelGraphDeps),
    buildTaskCardRoute(deps.board),
    // W1-T3352: synchronous read of process-owned state. The server assembly owns refresh and
    // cancellation; this route receives no ledger path or reader capability.
    buildAnalyticsRoute({ dailyReviewStateDir: dirname(deps.ledgerPath), currentSnapshot: currentAnalyticsSnapshot, currentLiveMetrics: deps.liveMetrics, mountsRoot: deps.questionsRoot,
      currentEvalCardInput: (trialId) => readEvalCardInput(dirname(deps.ledgerPath), trialId) }),
    // W1-T4563: `/` no longer serves a console -- app.remudero.com is the console (DECISIONS
    // 2026-09-16 and 2026-09-26). It says what this surface is and where to go instead.
    buildGatewayIndexRoute(),
    buildVersionRoute(consoleSha),
    buildRouteReadsRoute(routeReads),
    // W1-T4227: the fleet's one registry, read-only — see buildRegistryRoute's own doc.
    buildRegistryRoute({
      ...deps.registry,
      selectedRegistryObserver,
      selectedRegistryTarget: { instanceName: deps.instances?.coreInstance ?? CORE_INSTANCE, repository: deps.assistantRepository },
      repoRegistryPath: deps.registry?.repoRegistryPath ?? daemonInstanceRegistryPath(deps.questionsRoot),
      ...(readModel ? { readModel } : {}),
    }),
    // W1-T4264: defaults to the SAME registry path buildRegistryRoute (above) resolves.
    buildOnboardingReadinessRoute({
      ...deps.onboardingReadiness,
      selectedRegistryObserver,
      repoRegistryPath: deps.onboardingReadiness?.repoRegistryPath ?? deps.registry?.repoRegistryPath ?? daemonInstanceRegistryPath(deps.questionsRoot),
    }),
    buildOnboardingRepositoryInventoryRoute(deps.onboardingRepositoryInventory),
    // W1-T945: read-only run-tail reader — root defaults to fleetControlRoot (= config.root, the
    // same root the tail writer resolves state/runs/<runId>.tail against); isLive defaults to
    // "never live" so a caller that omits it (a bare test) never fabricates liveness.
    buildPeekRoute({ root: deps.peek?.root ?? deps.fleetControlRoot, isLive: deps.peek?.isLive ?? (() => false) }),
    // W1-T2578: the incident timeline panel over `rmd replay` (ledger-replay.ts). `stateDir`
    // defaults to `dirname(deps.ledgerPath)` -- the SAME derivation `replayCommand`'s own CLI
    // wiring uses (run-task.ts), never a second root.
    buildReplayRoute({
      stateDir: deps.replay?.stateDir ?? dirname(deps.ledgerPath),
      resolveReplayLedgerLines: deps.replay?.resolveReplayLedgerLines,
    }),
    // W1-T2660: the self-measurement panel over `measurement_cadence.ran` rows. `stateDir`
    // defaults to `dirname(deps.ledgerPath)` -- the SAME derivation `replay` immediately above
    // uses, never a second root.
    buildSelfMeasurementRoute({
      stateDir: deps.selfMeasurement?.stateDir ?? dirname(deps.ledgerPath),
      n: deps.selfMeasurement?.n,
      ledgerUnion: deps.selfMeasurement?.ledgerUnion,
    }),
    // W1-T500: the nonce-issuance route design (iv)'s second factor needs to exist AT ALL -- built
    // (service.ts, W1-T404) and exported, but mounted nowhere until now, which is why every
    // HIGH-tier write was one flag flip away from a `confirm_nonce_required` with no way to
    // satisfy it. `scope: "write"` (its own declared shape) means `assertWriteTiersComplete` below
    // requires a `tier` too -- makeConfirmNonceRoute deliberately declares none of its own
    // (service.ts's own doc: "requesting a nonce for an action grants nothing by itself"), so this
    // is the one route mounted here rather than reused verbatim -- LOW, the same bookkeeping-grade
    // consequence buildAuthScopeRoute above already claims for the least consequential thing a
    // write token can do.
    { ...makeConfirmNonceRoute(confirmNonces), tier: "low" as const },
    // W1-T2568: the signed GitHub-event wake — see github-event-wake.ts's module header. Ships
    // dark (design vii) whenever `deps.githubEventWake` is omitted or carries no `secret`: the
    // route mounts either way, so a probe gets a named `webhook_not_configured` 503 rather than
    // a 404 that reads like a routing typo, but writes nothing. `markerPath` is ALWAYS rooted at
    // `fleetControlRoot` — the SAME shared state directory `wireSweepWakeToDaemon` (run-task.ts's
    // `daemonCommand`) watches, never a second, independently-resolved root.
    createGitHubEventWakeHandler({
      secret: deps.githubEventWake?.secret,
      repository: deps.githubEventWake?.repository ?? "",
      markerPath: sweepWakeMarkerPath(deps.fleetControlRoot),
      // W1-T14806: every live registry instance's own daemon wakes for its repository, not only core.
      resolveMarkerPath: githubWakeMarkerResolver(deps.githubEventWake?.repository ?? "", deps.fleetControlRoot, { registryPath: daemonInstanceRegistryPath(deps.questionsRoot), ...deps.instances }),
      dedup: createPersistentDeliveryDedupStore(
        githubDeliveryDedupPath(deps.fleetControlRoot),
        deps.githubEventWake?.dedupCapacity ?? DEFAULT_GITHUB_EVENT_WAKE_DEDUP_CAPACITY,
      ),
      semanticCheckMode: deps.githubEventWake?.semanticCheckMode,
      aggregateCheckNames: deps.githubEventWake?.aggregateCheckNames,
      operatorGithubLogins: () => operatorGithubLoginsNow(deps),
      counters: deps.githubEventWake?.counters,
      log: deps.log,
      onCheckRunCompleted,
    }),
    buildIncidentEventsRoute({ ledgerPath: deps.ledgerPath }),
    buildConsoleTelemetryRoute({ ledgerPath: deps.ledgerPath }),
    // W1-T4387: the fix-verification lifecycle's own read surface, beside the ingest route above.
    // `stateDir` defaults to `dirname(deps.ledgerPath)` -- the SAME derivation `replay` and
    // `selfMeasurement` already use, never a second root.
    buildIncidentsRoute({
      stateDir: deps.incidents?.stateDir ?? dirname(deps.ledgerPath),
      clock: deps.incidents?.clock,
      readStore: deps.incidents?.readStore,
    }),
    buildGardenersRoute({ stateDir: dirname(deps.ledgerPath), repository: deps.assistantRepository }),
  ];
  const routes = boundConsoleReadRoutes(rawRoutes, deps, CONSOLE_READ_ROUTE_BUDGET_MS, memory && { registry: memory, scope: "core" },
    readModel && { source: readModel, instance: deps.instances?.coreInstance ?? CORE_INSTANCE });
  routes.push(...buildOnboardingGoLiveRoutes(deps, selectedRegistryObserver));
  routes.push(
    ...buildInstanceGatewayRoutes(routes, {
      engineRoot: deps.questionsRoot,
      registryPath: daemonInstanceRegistryPath(deps.questionsRoot),
      github: (repo) => buildBatchedGithub(repo.split("/")[0], repo.split("/")[1], { ttlMs: DEFAULT_BOARD_POLL_TTL_MS, log: deps.log, offLoop: true }),
      issues: deps.issues,
      escalationBoard: nowBoard,
      controlStatus: deps.controlStatus,
      log: deps.log,
      bound: (reads, board, instance) => boundConsoleReadRoutes(reads.map((r) => projectConsoleStatusRoute(r, modelApprovals)), {
        ...deps, board, consoleSnapshots: deps.consoleSnapshots && instance ? { dir: join(deps.consoleSnapshots.dir, "instances", instance) } : undefined,
      }, CONSOLE_READ_ROUTE_BUDGET_MS, memory && { registry: memory, scope: instance ?? "instance" },
      readModel && { source: readModel, instance: instance ?? CORE_INSTANCE }, instance),
      ...deps.instances,
      selectedRegistryObserver,
      assistantClaimRoot: deps.fleetControlRoot,
      assistantBootSha: consoleSha,
      onAnalyticsCache: (cache, instance) => {
        instanceAnalyticsCaches.push(cache);
        memory?.add(snapshotHolder(`analytics:${instance.name}`, cache.current, () => cache.shed()));
        badgeScopes.push({ instanceId: instance.name, repository: instance.repo, analytics: cache.current, ledgerPath: instance.ledgerPath,
          memory: createOperatorAgentMemorySource(() => cache.current().operatorAgentMemory) });
      },
    }),
  );
  // W1-T404 design (iii): `ci-parity:drift`-shaped completeness, run inside the PRODUCT function
  // (this one), not merely a test — a write-scoped route added here with no declared tier fails
  // the build rather than defaulting quietly. See `assertWriteTiersComplete`'s own doc.
  assertWriteTiersComplete(routes);
  // W1-T493 design (i): the same shape, over `scope`. Never fires today (`scope` is required on
  // the `Route` type, so an unclassified literal cannot compile) — kept here anyway, beside its
  // tier sibling, as the runtime backstop for whatever the compiler cannot see. See
  // `assertRoutesScopeComplete`'s own doc.
  assertRoutesScopeComplete(routes);
  const checkRunCompleted = createCheckRunCompletedQueue(onCheckRunCompleted, (step, extra) => deps.log?.(step, extra));
  return { routes, instanceAnalyticsCaches, navBadgeScopes, viewEvents, linkRefusals, githubAppReady: githubAppRefresh.ready, selectedRegistryObserver, viewProbeReader: () => viewProbeReader, checkRunCompleted };
}

/** Every REST route `rmd serve` registers — board, panel actions, panel graph, and the shell. */
/**
 * W1-T2696's two answer routes.
 *
 * The signing secret is resolved LAZILY — assembling routes must touch no disk — and the GET only
 * reads it (W1-T5057): the ping that mints a link creates it, and the POST may.
 * TRAP: resolving it here instead makes standing up a server write a file, which
 * test/console-write-entry.test.ts refuses ("obtaining the grant touches no disk at all").
 *
 * Both routes are always mounted, so a link can only be refused by a route that could have
 * verified it, never 404 by one silently left out.
 */
function escalationLinkRoutes(panelDeps: PanelActionDeps, configRoot: string, refusals: LinkRefusalRollup): Route[] {
  const linkDeps = { root: configRoot, secret: () => loadEscalationLinkSecret(configRoot), now: () => Date.now() };
  return [buildEscalationLinkConfirmRoute(panelDeps, { ...linkDeps, secret: () => readEscalationLinkSecret(configRoot), refusals }), buildEscalationLinkAnswerRoute(panelDeps, linkDeps)];
}

export function buildServeRoutes(deps: ServeDeps): Route[] {
  return assembleServeRoutes(deps).routes;
}

interface ServeServerAssembly {
  server: Server;
  githubAppReady?: Promise<void>;
}

export const INCIDENT_INVARIANTS_INTERVAL_MS = 60_000;

/**
 * W1-T11936: how far back the monitor's live ledger tail keeps parsed rows. Each tick reads only the bytes
 * appended since the previous one (live-ledger-tail.ts) and re-reads from byte 0 only on a rotation, a
 * truncation or a rewrite, so this bounds the memory the tail holds, not the bytes a tick reads.
 * BACKSTOP: twice the longest rule window, so every window any rule evaluates is covered with a full window of
 * slack; a row older than this can reach no verdict. Raise it with a longer rule, never drop it to unbounded.
 */
export const INCIDENT_INVARIANTS_TAIL_RETAIN_MS = 2 * INCIDENT_LONGEST_WINDOW_MS;

/** The sampling resolution of serve's `runtime.loop_lag` histogram: the timer whose lateness it records, and so
 *  the cadence serve's loop is expected to turn at. W1-T10074: the loop-stall profiler's interval is this number. */
export const SERVE_LOOP_LAG_RESOLUTION_MS = 20;

/** W1-T10074: serve's loop-stall profiler rows, written beside `runtime.loop_lag` under serve's own prefix. */
export const SERVE_LOOP_STALL_STEPS: LoopStallSteps = {
  profile: RUNTIME_LOOP_STALL_PROFILE_STEP,
  failed: "runtime.loop_stall_profile_failed",
};

/**
 * Serve's minute tick: `runtime.loop_lag`, then each invariant finding over the tailed ledger.
 *
 * W1-T10074: serve's loop stalled 5-22 s in nearly every minute of 2026-10-17 (maxMs 7-28 s, p50 20 ms) and nothing
 * named what held it. Each lag reading now also feeds the daemon's loop-stall profiler (loop-stall-profiler.ts,
 * W1-T7746), which profiles a stall WHILE it happens and writes `runtime.loop_stall_profile` naming its top frames.
 * ITS BOUND IS THE DAEMON'S FORMULA (loop-stall-profiler.ts's loopStallBoundMs) over serve's own numbers: the
 * interval is the lag histogram's resolution (the timer serve's loop is expected to turn at), and each observed lag
 * is a minute's p99.
 * The minute itself is only the reporting cadence: as the interval, it would put the bound above every stall seen.
 * A profiler failure writes `runtime.loop_stall_profile_failed` and disables it for the boot; the tick goes on.
 */
export function startIncidentInvariantsMonitor(
  ledgerPath: string,
  deps: NonNullable<ServeDeps["incidentInvariants"]> & { log?: ServiceOptions["log"] } = {},
): (() => void) & { stallProfiler: LoopStallProfiler } {
  const readLedger = deps.readLedger;
  // W1-T13828: the tail parses and holds only the lines some rule reads.
  const liveRows = readLedger ? () => readLedger(ledgerPath)
    : createLiveLedgerTail(ledgerPath, INCIDENT_INVARIANTS_TAIL_RETAIN_MS, { keepLine: INCIDENT_INPUT_LINE });
  const writeLedger = deps.writeLedger ?? appendLedger;
  const eventLoopLag = deps.eventLoopLag
    ?? createEventLoopLagMonitor(systemClock, () => monitorEventLoopDelay({ resolution: SERVE_LOOP_LAG_RESOLUTION_MS }));
  const clock = deps.clock ?? systemClock;
  const setTimer = deps.setInterval ?? setInterval;
  const clearTimer = deps.clearInterval ?? clearInterval;
  const intervalMs = deps.intervalMs ?? INCIDENT_INVARIANTS_INTERVAL_MS;
  const stallProfiler = startLoopStallProfiler({ ...deps.stallProfiler, steps: SERVE_LOOP_STALL_STEPS });
  type StallSample = { atMs: number; lag: EventLoopLag };
  type PendingProfile = { recoveredAtMs: number; deliveredAtMs: number; lagMs: number; fields: Record<string, unknown> };
  let collecting: StallSample | undefined;
  const pending: PendingProfile[] = [];
  // The histogram and watchdog use separate timers. Allow one turn of each at the sample boundary.
  const samplingSlackMs = 2 * SERVE_LOOP_LAG_RESOLUTION_MS;
  // The histogram rounds up to the top of a bucket at three significant digits.
  const durationSlackMs = (maxMs: number) => samplingSlackMs + maxMs / 1_000;
  const fitsSample = ({ atMs, lag }: StallSample, { recoveredAtMs, lagMs }: PendingProfile): boolean =>
    recoveredAtMs > atMs - lag.windowMs - samplingSlackMs && recoveredAtMs <= atMs + samplingSlackMs &&
    Math.abs(lag.maxMs - lagMs) <= durationSlackMs(lag.maxMs);
  const stallLog = (step: string, fields?: Record<string, unknown>, recoveredAtMs?: number): void => {
    const deliveredAtMs = clock.now();
    if (step === SERVE_LOOP_STALL_STEPS.profile && fields && recoveredAtMs !== undefined &&
        typeof fields.lag_ms === "number" &&
        fields.lag_ms > LOOP_LAG_MAX_STALL_BOUND_MS - durationSlackMs(LOOP_LAG_MAX_STALL_BOUND_MS)) {
      pending.push({ recoveredAtMs, deliveredAtMs, lagMs: fields.lag_ms, fields });
      return;
    }
    writeLedger(ledgerPath, loopStallLedgerLine(step, fields, deliveredAtMs));
  };

  // A watchdog callback can land on either side of its sample's tick. Settle after one more tick
  // so all plausible candidates can compete. Multiple matches leave the maximum unattributed.
  const flushProfiles = (settled: StallSample | undefined, nowMs?: number): void => {
    const candidates = settled ? pending.filter((profile) => fitsSample(settled, profile)) : [];
    const linked = candidates.length === 1 ? candidates[0] : undefined;
    for (let index = 0; index < pending.length;) {
      const profile = pending[index]!;
      if (nowMs !== undefined && !candidates.includes(profile) &&
          (nowMs - profile.deliveredAtMs < intervalMs || (collecting && fitsSample(collecting, profile)))) {
        index++;
        continue;
      }
      const lagAtMs = profile === linked ? settled?.atMs : undefined;
      const line = loopStallLedgerLine(SERVE_LOOP_STALL_STEPS.profile, profile.fields, profile.deliveredAtMs, lagAtMs);
      writeLedger(ledgerPath, line, nowMs === undefined ? undefined : { clock: fixedClock(nowMs) });
      pending.splice(index, 1);
    }
  };

  // W1-T13203: the service logger appends to the same ledger whose append just failed, so it can fail the same way
  // (EIO). A report from the minute tick must never throw into its timer: stderr is the fallback.
  const reportError = (step: string, error: unknown): void => {
    const reason = String((error as Error)?.message ?? error);
    try {
      deps.log?.(step, { reason });
    } catch (logError) {
      try {
        console.error(`serve: ${step}`, reason, String((logError as Error)?.message ?? logError));
      } catch (stderrError) {
        // Reason: ledger and stderr both refused; nothing is left to record it, and the tick must still finish.
        void stderrError;
      }
    }
  };

  // W1-T10074's guarantee, kept for the deferred write: a profile row that cannot be written ends profiling for the
  // boot and says why, and never interrupts the tick, as the watchdog callback's disable() did before.
  const flushOrDisable = (settled: StallSample | undefined, nowMs: number): void => {
    try {
      flushProfiles(settled, nowMs);
    } catch (error) {
      stallProfiler.stop();
      pending.length = 0;
      const reason = `profile row: ${String((error as Error)?.message ?? error)}`.slice(0, 200);
      try {
        writeLedger(ledgerPath, loopStallLedgerLine(SERVE_LOOP_STALL_STEPS.failed, { reason }, nowMs));
      } catch (failedRowError) {
        const failedRowReason = String((failedRowError as Error)?.message ?? failedRowError);
        reportError("serve.incident_invariants.loop_stall_profile_failed", `${reason}; ${failedRowReason}`);
      }
    }
  };

  const tick = (): void => {
    const nowMs = clock.now();
    try {
      const lag = eventLoopLag();
      const settled = collecting;
      const stalled = lag !== undefined && lag.maxMs > LOOP_LAG_MAX_STALL_BOUND_MS;
      if (lag) {
        // Include the long stall in this evaluation even if appending advances the clock.
        writeLedger(ledgerPath, eventLoopLagLedgerLine(lag, nowMs), stalled ? { clock: fixedClock(nowMs) } : undefined);
        // Never throws: the profiler turns its own start, heartbeat and watchdog failures into its failure row.
        stallProfiler.observe({ lagMs: lag.p99Ms, intervalMs: SERVE_LOOP_LAG_RESOLUTION_MS }, stallLog);
      }
      collecting = stalled ? { atMs: nowMs, lag } : undefined;
      flushOrDisable(settled, nowMs);
    } catch (e) {
      reportError("serve.incident_invariants.loop_lag_failed", e);
    }
    try {
      const rows = liveRows(nowMs);
      for (const finding of evaluateIncidentInvariants(rows, nowMs)) {
        writeLedger(ledgerPath, invariantFindingLedgerLine(finding, nowMs));
      }
    } catch (e) {
      reportError("serve.incident_invariants.evaluate_failed", e);
    }
  };

  const timer = setTimer(tick, intervalMs);
  timer.unref?.();
  return Object.assign(() => {
    clearTimer(timer);
    stallProfiler.stop();
    try {
      flushProfiles(collecting);
    } catch (error) {
      // The service logger writes to the same ledger. Use stderr so shutdown can continue.
      try {
        console.error("serve: failed to flush pending loop-stall profiles", String((error as Error)?.message ?? error));
      } catch (diagnosticError) {
        // Even when stderr is unavailable, the close handler must finish the remaining cleanup.
        void diagnosticError;
      }
    }
  }, { stallProfiler });
}

let activeServeAssemblies = 0;
let priorRotationRole: LedgerRotationRole;

function assembleServeServer(deps: ServeDeps): ServeServerAssembly {
  // W1-T13236: standby can append during assembly, before the main listener starts.
  if (activeServeAssemblies++ === 0) priorRotationRole = setLedgerRotationRole("backstop-only");
  const releaseRotationRole = (): void => {
    if (--activeServeAssemblies === 0) setLedgerRotationRole(priorRotationRole);
  };
  try {
    return wireServeServer(deps, releaseRotationRole);
  } catch (error) {
    releaseRotationRole();
    throw error;
  }
}

/**
 * Build (but do not `.listen()`) the full `rmd serve` HTTP server — one call, every route wired.
 * `deps.board.github`'s background refresh keeps its facts warm with no viewer, paced by quota
 * headroom (github-refresh-pacer.ts; the 2026-09-30 ruling amending W1-T154). A gateway whose warm
 * is not off-loop keeps {@link gatePrewarmOnClients}'s reader gate instead. Both stop when the
 * returned server `close`s, so no timer outlives it.
 */
function wireServeServer(deps: ServeDeps, releaseRotationRole: () => void): ServeServerAssembly {
  // The CLI supplies this property only after loadConfig succeeds, including an absent optional list.
  // Direct callers without a source stay unreported; no directory name is permission evidence.
  const supplied = deps.modelApprovalConfig ?? (Object.hasOwn(deps, "modelApprovals")
    ? { capturedAt: systemClock.iso(), approvals: deps.modelApprovals ?? [] } : undefined);
  const modelApprovalConfig = supplied === undefined ? undefined : captureHostModelApprovals(supplied);
  deps = { ...deps, modelApprovalConfig };
  // W1-T5355: subscribed before anything below can spawn a thread, so each one's heap is sampled.
  const liveThreads = deps.serveMemory?.workers ?? workerThreads().live;
  const github = deps.board.github;
  github.serveOffLoop?.();
  const boardPresence = trackBoardProjectionClients(deps.boardSnapshotSource);
  const statusStream = boardPresence.wrap(buildStatusStream(deps.board, deps.pollMs ?? DEFAULT_POLL_MS));
  const refreshMs = deps.boardGithubRefreshMs ?? DEFAULT_BOARD_PREWARM_MS;
  const walk = { refresh: () => github.warm?.(), telemetry: () => github.warmTelemetry?.(), targetFreshnessMs: refreshMs, log: deps.log };
  const keepWarm = github.warmsOffLoop?.() ? createGithubKeepWarm(walk) : undefined;
  const prewarm = keepWarm ? keepWarm.gate(statusStream) : gatePrewarmOnClients(statusStream, github, refreshMs);
  // W1-T500: resolved ONCE, here, and threaded to BOTH `buildServeRoutes` (the mounted
  // `POST /v1/confirm` route's issuing store, via `deps.confirmNonces` below) and `createService`
  // (the `enforceWriteTiers` HIGH-tier dispatch check's consuming store) -- the one shared
  // instance ServeDeps.confirmNonces's own doc requires; resolving it independently in each place
  // (each defaulting on its own) would issue nonces into a store the dispatch never consults.
  const confirmNonces = deps.confirmNonces ?? createConfirmNonceStore();
  const analyticsCache = createAnalyticsSnapshotCache({
    // W1-T13685: the fold, its snapshot and the checkpoint write run on the analytics worker, not this request loop.
    offThread: true,
    ...deps.analytics,
    stateDir: dirname(deps.ledgerPath),
    log: deps.log,
  });
  const operatorAgentMemory = createOperatorAgentMemorySource(() => analyticsCache.current().operatorAgentMemory);
  const liveAnalyticsCache = createLiveAnalyticsSnapshotCache({
    ...deps.liveAnalytics,
    root: deps.fleetControlRoot,
  });
  // W1-T2229: resolved ONCE, here, and threaded through to `buildServeRoutes` below (explicitly,
  // via the spread) so `GET /v1/version` and the shell's "console build" chip report the EXACT
  // sha {@link gateStaleCodeExit} is comparing against — never a second independent resolution
  // that could drift from the one the exit decision uses.
  const consoleSha = deps.consoleSha ?? resolveConsoleSha();
  // WHEN A READER WAS LAST SERVED — the signal that makes a POLLING console visible to the
  // recycle gate. The product console never opens an SSE stream, so subscriber count alone
  // reported nobody watching and the daemon recycled out from under an operator mid-read. See
  // {@link readAttention}.
  let lastReadAt: number | undefined;
  const serveDrain = createServeDrain({ boundMs: SERVE_RESTART_DRAIN_BOUND_MS, log: deps.log });
  let viewEventsHandover: (reason: string) => void = () => {};
  const wakeCounters = createWakeCounters();
  const routeReads = createRouteReadRollup({ stateDir: join(deps.fleetControlRoot, "state"), log: deps.log, write: (row) => deps.log?.(ROUTE_READS_STEP, { ...row }) });
  let stopRouteReads = (): void => {};
  let stopDemand = (): void => {};
  const stopWakeSummary = startWakeSummaryFlush({
    counters: wakeCounters,
    clock: systemClock,
    write: (window) => deps.log?.("github.wake.summary", { ...wakeSummaryRow(wakeCounters, window) }),
  });
  // W1-T14881: GitHub's own log of each webhook delivery serve answered, when serve takes webhooks at all.
  // W1-T14967: the log is the App's own webhook's, read with an App JWT.
  // W1-T14979: the pass POSTs redeliveries, so only one process runs it: a supervised generation starts it on
  // 'listening' (its promotion), as startLedgerWriters does, never while it is an unpromoted handoff standby.
  let stopDeliveryLog: () => void = () => {};
  const startDeliveryLog = (): void => {
    stopDeliveryLog = startGithubDeliveryLogPass({ stateDir: join(deps.fleetControlRoot, "state"), log: (step, fields) => deps.log?.(step, fields) });
  };
  // W1-T9370: each worker module's first start (bundle or .ts source) is ledgered as worker.entry_resolved.
  setWorkerEntryLog(deps.log);
  // W1-T10290: the plumbing carries the children's node flags to the read-model worker thread in its data; serve's own
  // heap is never changed. OPEN OPERATOR DECISION (design 4, not taken here): do serve's per-pass oracle children start
  // under `daemonMemory.heapGrowingPercent` (50 today, the row the daemon reads) or stay out of that policy? Until the
  // operator rules, the shipped default is the empty flag list: no child changes. Expected saving if ruled in: the
  // policy's own measurement is a 45% lower peak heap for about 14% less synthetic throughput at 50
  // (DEFAULT_DAEMON_MEMORY_POLICY, 2026-10-10); it is NOT measured on the oracle child, whose peak
  // `read_model.oracle_child_exited` (`child_max_rss_bytes` beside the new `node_args`) will show. To rule it in, set
  // SERVE_CHILDREN_UNDER_GROWTH_POLICY to true.
  const childHeapArgs = deps.readModel && SERVE_CHILDREN_UNDER_GROWTH_POLICY
    ? recordChildHeapGrowingPercent(readDaemonMemoryPolicy(policyPath(deps.questionsRoot)).policy) : [];
  const readModel = deps.readModel && withNeedsYouView(createReadModelWorker({ stateDir: dirname(deps.ledgerPath), instances: readModelInstances(deps), log: deps.log, escalationRepository: deps.assistantRepository,
    childHeapArgs,
    selectedRegistryObservation: deps.selectedRegistryObservation,
    registry: { repoPath: deps.registry?.repoRegistryPath ?? daemonInstanceRegistryPath(deps.questionsRoot), hostPath: deps.registry?.hostRegistryPath ?? DEFAULT_HOST_INSTANCE_REGISTRY_PATH },
    ...(keepWarm ? { github: { serve: keepWarm, ...walk } } : {}), ...deps.readModel, modelApprovalConfig }), systemClock, {
    // W1-T14172: held task questions from the plan, for when core's now body is switched off or absent.
    heldTasks: planHeldTasks(() => deps.board.plan, readTaskInputAnswer(deps.questionsRoot, deps.ledgerPath),
      [deps.ledgerPath, sharedAnswersPath(deps.ledgerPath), questionStorePath(deps.questionsRoot)]) });
  const staleExit = gateStaleCodeExit({
    bootSha: consoleSha,
    pinBootPlan: deps.generation !== undefined,
    // The caller's "current sha" is what the gate compares against; absent, the gate re-reads git.
    ...(deps.resolveCurrentSha ? { resolveCurrentSha: deps.resolveCurrentSha } : {}),
    log: deps.log,
    beforeExit: () => {
      readModel?.stop();
      routeAssembly.selectedRegistryObserver?.close();
      analyticsCache.stop();
      liveAnalyticsCache.stop();
      stopWakeSummary();
      stopDeliveryLog();
      stopRouteReads();
      stopDemand();
      prewarm.stop();
      routeAssembly.linkRefusals.stop();
    },
    lastReadAt: () => lastReadAt,
    assessCheckout: deps.gatewayCheckout ?? (() => assessGatewayCheckout({ repoDir: serveRepoDir(), supervised: deps.generation !== undefined })),
    drain: () => {
      const drained = serveDrain.drain("recycle");
      viewEventsHandover("recycle");
      return drained.then(() => {});
    },
    reloadPlan: (ref) => reloadServePlan(deps.board, serveRepoDir(), ref, { log: deps.log, onReloaded: (at, read) => publishThreadPlan({ path: deps.panelGraph.planPath, repoDir: serveRepoDir(), ref: at }, read, deps.log) }),
    ...(deps.generation ? { requestHandoff: (detail: Record<string, unknown>) => deps.generation?.requestHandoff(detail), serveOnlyAdvance: serveOnlyAdvanceIn(serveRepoDir()) } : {}),
    ...deps.staleExitSeams,
  });
  // THE CLOCK PORT, never the legacy signature. clock-signature-census ratchets that shape per
  // file and this line pushed src/lib/serve.ts from 2 to 3; `systemClock` is the target the
  // census names, and it is the SAME default `gateStaleCodeExit` reads patience against above, so
  // the stamp and the decision that consumes it cannot disagree about what time it is.
  // ONE STAMP, TWO CONSUMERS: the recycle gate's patience (W1-T3610) and the prewarm gate above.
  // Both were blind to a polling console in exactly the same way, so both read the same signal
  // rather than growing a second notion of "someone is watching".
  const stampRead = (route: Route): Route =>
    stampReadWith(route, (req) => {
      lastReadAt = systemClock.now();
      if (route.path === "/v1/status") boardPresence.noteStatusRead();
      prewarm.noteRead();
      readModel?.noteGithubRead?.();
      // A per-instance view's read names its instance, so only that instance's unit keeps its cadence.
      // W1-T11979: a versions poll that names its page's views keeps only those on their cadence.
      const params = new URL(req.url ?? "/", "http://localhost").searchParams;
      readModel?.noteViewRead?.(route.path, params.get("instance") ?? undefined, versionsReadViews(route.path, params));
    });
  // W1-T5175: every holder serve can name, sized by its own memory loop (startLedgerWriters, below).
  const memory = createServeMemoryRegistry();
  memory.add(snapshotHolder("analytics", analyticsCache.current, () => analyticsCache.shed()));
  memory.add(snapshotHolder("live-analytics", liveAnalyticsCache.current));
  memory.add(snapshotHolder("board-snapshot", () => deps.boardSnapshotSource?.current()));
  if (readModel) memory.add(viewBodiesHolder(() => readModel.bodies));
  const routeAssembly = assembleServeRoutes(
    {
      ...deps,
      newPathApprovalIssuer: deps.newPathApprovalIssuer ?? newPathApprovalIssuerConfig(),
      consoleSha,
      confirmNonces,
      githubEventWake: deps.githubEventWake && { ...deps.githubEventWake, counters: wakeCounters },
      routeReadRollup: routeReads,
      // W1-T13602: bound late; the demand window is built from the routes this call returns, and is read only at request time.
      onViewAnswer: (view, status, code, stale, source) => demand.recordView(view, status, code, stale, undefined, source),
      liveMetrics: deps.liveMetrics ?? liveAnalyticsCache.current,
      // W1-T4229: /v1/daemon-health reports the SAME reading the restart decision acts on.
      daemonHealth: { ...deps.daemonHealth, gatewayCheckout: deps.daemonHealth?.gatewayCheckout ?? staleExit.checkout },
    },
    analyticsCache.current,
    operatorAgentMemory,
    readModel,
    memory,
  );
  // W1-T14683: a serve that persists console snapshots (the real one) warms each instance's status off the request path.
  if (deps.consoleSnapshots) void prewarmReadRoutes(routeAssembly.routes, instanceStatusPrewarmPaths(routeAssembly.routes), deps.log);
  // W1-T11817: the deadline counts under the demand window's own families, read only at request time.
  const readDeadline = createReadDeadline({
    ...readDeadlineConfig(process.env), ...deps.demand, log: deps.log, ledgerPath: deps.ledgerPath,
    cachedReadPaths: CONSOLE_CACHED_READ_PATHS, viewEventsPath: VIEW_EVENTS_PATH, family: (req) => demand.familyFor(req),
  });
  const routes = routeAssembly.routes.map((route) =>
    // rationale (7): HIGH-tier IS the write-consequence set this task must respect — the same
    // five paths (`/v1/manual/approve`, `/v1/drain/kick`, `/v1/drain/run`, `/v1/inbox/approve`,
    // `/v1/skills/run`) `HIGH_TIER_WRITE_PATHS` names client-side, read here off the route table's
    // own declared `tier` (already asserted complete, above in `buildServeRoutes`) rather than a
    // second hard-coded path list that could drift from it.
    routeReads.wrap(route.tier === "high" ? staleExit.wrapWrite(route) : route.path === VIEW_EVENTS_PATH ? serveDrain.wrapStream(route) : stampRead(withReadDeadline(route, readDeadline, committedViewBody(readModel, route, viewKey)))),
  );
  const ingestToken = deps.tokens.ingest ?? process.env[INGEST_TOKEN_ENV] ?? readIngestTokenFile(process.env[INGEST_TOKEN_FILE_ENV], deps.log);
  const server = createService({
    tokens: deps.tokens,
    identity: deps.identity,
    // W1-T996: APPENDED through the seam, never by reordering `createService`'s built-in array (the
    // W1-T371 token-first contract). Access is empty unless BOTH config values are present; W1-T4383's
    // ingest grantor is absent unless an ingest token is, and reaches only the incident route.
    providers: accessIdentityProviders({
      teamDomain: deps.accessTeamDomain ?? accessConfig().accessTeamDomain,
      audience: deps.accessAudience ?? accessConfig().accessAudience,
      log: deps.log,
    }).concat(
      ingestToken ? [ingestTokenProvider({ token: ingestToken, method: INCIDENT_INGEST_ROUTE_METHOD, path: INCIDENT_INGEST_ROUTE_PATH }),
        ingestTokenProvider({ token: ingestToken, method: CONSOLE_TELEMETRY_ROUTE_METHOD, path: CONSOLE_TELEMETRY_ROUTE_PATH })] : [],
    ),
    // W1-T4244: the signed-in operator, consulted BEFORE the bearer token the console also sends.
    operatorSession: operatorSessionProvider(deps.operatorIdentity ?? operatorIdentityConfig(loadConfig, { log: deps.log }), { ...deps.operatorIdentityIo, log: deps.log }),
    routes,
    sse: [serveDrain.wrapSse(staleExit.wrapSse(routeReads.wrapSse("status", prewarm.route)))],
    log: deps.log,
    confirmNonces,
    // W1-T404 design (iii), turned on LAST (design iii, this task): a no-op until now for want of
    // the two other pieces this task adds -- the issuing route (buildServeRoutes, above) and the
    // console's own client round trip (postJson, above). Both now real: a HIGH-tier write from a
    // credential whose granted tier reaches HIGH (tailnet identity, unraised, still "high") is
    // refused without a nonce and satisfied with one; the bearer write token stays PINNED at "low"
    // (W1-T404's own ruling, not raised here) and so never reaches a MIDDLE or HIGH route at all,
    // nonce or not -- see ServiceOptions.enforceWriteTiers's own doc and bearerTokenProvider's.
    // W1-T4244: the operator's own verified session (above) is how the console reaches MIDDLE,
    // and HIGH after a recent step-up; the bearer token is still pinned at LOW.
    enforceWriteTiers: true,
  });
  const demand = createServeDemand({ ...deps.demand, log: deps.log, ledgerPath: deps.ledgerPath, routes, sse: [prewarm.route] });
  server.prependListener("request", (req, res) => recordServeRequest(demand, req, res));
  serveDrain.attach(server);
  viewEventsHandover = routeAssembly.viewEvents.handover;
  if (readModel) {
    serveReadModels.set(server, readModel);
    server.once("listening", readModel.start);
    server.on("close", readModel.stop);
    server.once("listening", () => server.once("close", startNavBadgeSourcePublisher({
      stateDir: dirname(deps.ledgerPath), inboxStateDir: join(deps.fleetControlRoot, "state"), scopes: routeAssembly.navBadgeScopes, every: deps.readModel?.every, log: deps.log,
    })));
    server.once("listening", () => server.once("close", startRepositoriesSourcePublisher({
      stateDir: dirname(deps.ledgerPath), instances: () => repositoriesSources(deps), every: deps.readModel?.every, log: deps.log,
    })));
  }
  server.on("close", staleExit.stop);
  server.on("close", boardPresence.stop);
  server.on("close", prewarm.stop);
  if (keepWarm) server.once("listening", keepWarm.start);
  server.on("close", stopWakeSummary);
  server.on("close", () => stopDeliveryLog());
  // The demand window starts last, so a test seam that keeps one `every` tick drives serve.demand.
  server.once("listening", () => { stopRouteReads = routeReads.start(); const stops = [readDeadline.start(), demand.start()]; stopDemand = () => { for (const stop of stops) stop(); }; });
  server.on("close", () => { stopRouteReads(); stopDemand(); });
  server.once("listening", analyticsCache.start);
  server.on("close", analyticsCache.stop);
  server.once("listening", () => { for (const cache of routeAssembly.instanceAnalyticsCaches) cache.start(); });
  server.on("close", () => {
    routeAssembly.selectedRegistryObserver?.close();
    for (const cache of routeAssembly.instanceAnalyticsCaches) cache.stop();
    routeAssembly.linkRefusals.stop();
  });
  server.once("listening", liveAnalyticsCache.start);
  server.on("close", liveAnalyticsCache.stop);
  const startLedgerWriters = (): (() => void) => {
    const stopLiveness = watchInstanceLiveness({ registryPath: daemonInstanceRegistryPath(deps.questionsRoot), ledgerPath: deps.ledgerPath, log: deps.log,
      operatorGithubLogins: deps.operatorGithubLogins, ...deps.instances, selectedRegistryObserver: routeAssembly.selectedRegistryObserver });
    const stopInvariants = startIncidentInvariantsMonitor(deps.ledgerPath, { ...deps.incidentInvariants, log: deps.log });
    // W1-T5175: serve samples its memory from its own loop, beside the invariants it ledgers.
    // W1-T8711: the shared producer observation rides the sample cadence above (no timer of its own), once at start and
    // once at close. It never throws and never waits on anything but one small atomic write.
    const publishServe = (scenario: "serve-steady" | "serve-stopped"): void => {
      publishHostServeEvidence({ scenario }, {
        revision: consoleSha,
        log: (event) => deps.log?.(HOST_SERVE_ERROR_STEP, event),
        ...deps.hostServeEvidence,
      });
    };
    publishServe("serve-steady");
    const stopMemory = startServeMemoryMonitor({
      ...deps.serveMemory,
      holders: memory.holders,
      sample: async (holders) => {
        // W1-T13684: each holder in its own turn, a large one in slices, so the sample never holds the request loop.
        const sample = await sampleServeMemorySliced(holders, {
          usage: deps.serveMemory?.usage, headroom: deps.serveMemory?.headroom, workerHeaps: await readWorkerHeaps(liveThreads()),
        });
        publishServe("serve-steady");
        return sample;
      },
      modeOf: (view) => viewMode(readModel, view),
      log: deps.log,
      incident: (line) => appendLedger(deps.ledgerPath, line),
    });
    // W1-T11816: each thread's CPU and loop share, and the gc share, once a minute over the threads sampled above.
    const threadLoad = startServeThreadLoad({ ...deps.threadLoad, workers: liveThreads, log: (step, extra) => deps.log?.(step, extra) });
    return () => {
      stopLiveness();
      stopInvariants();
      stopMemory();
      threadLoad.stop();
      // A supervised generation closing at a handoff is not serve stopping: its successor publishes its own, and a
      // supervisor that really stopped is read as stale (unknown), never as an explicit stop it did not make.
      if (!deps.generation) publishServe("serve-stopped");
    };
  };
  let stopLedgerWriters: (() => void) | undefined;
  if (deps.generation) server.setMaxListeners(server.getMaxListeners() + 1).once("listening", () => { stopLedgerWriters = startLedgerWriters(); });
  else stopLedgerWriters = startLedgerWriters();
  if (deps.githubEventWake?.secret) {
    if (deps.generation) server.setMaxListeners(server.getMaxListeners() + 1).once("listening", startDeliveryLog);
    else startDeliveryLog();
  }
  server.once("close", () => {
    try {
      stopLedgerWriters?.();
    } finally {
      releaseRotationRole();
    }
  });
  const githubAuth = { settled: routeAssembly.githubAppReady === undefined };
  void routeAssembly.githubAppReady?.then(() => (githubAuth.settled = true));
  // W1-T9508, memory tier 2: the read model's worker (its views lanes, slow lane and oracle with it) and the board
  // projection exit while a memory-deferred handoff waits; serve answers from the bodies it holds, each with its as-of.
  // `pause` (read-model-worker.ts) is `stop` without blocking the loop, and a dead worker's pending respawn pauses too.
  // Each thread's heap is read BEFORE it exits, the threads it spawned included, so the reply sizes what was shed.
  const shedWorkers = async (): Promise<WorkerShedOutcome> => {
    const before = liveThreads();
    const heaps = await Promise.all(before.map((worker) => readWorkerHeaps([worker], WORKER_SHED_HEAP_READ_MS)));
    await Promise.all([readModel?.pause?.(), deps.boardSnapshotSource?.pause?.()]);
    const left = new Set(liveThreads().map((worker) => worker.thread));
    const shed = heaps.filter((_, i) => !left.has(before[i]!.thread)).flat();
    const outcome = { workers: shed.reduce((n, reading) => n + reading.entries, 0), heapBytes: shed.reduce((n, reading) => n + reading.bytes, 0) };
    deps.log?.("serve.workers_shed", { ...outcome, kinds: shed.map((reading) => reading.name) });
    return outcome;
  };
  const swapProbesRun = new Set<string>();
  // W1-T17589: the supervisor's over-budget ask; the read-model child answers the same ask for its own threads.
  const profileGenerationThreads = createThreadProfileResponder("generation", (step, extra) => deps.log?.(step, extra));
  // W1-T14986: the supervisor's hook listener answers webhooks off this thread; this generation gives it its config
  // once promoted, and runs each accepted check run it relays.
  const hookChannel = deps.generation && (deps.generation.channel ?? (supervisedRole(process.env) ? processChannel() : undefined));
  let stopHookConfigPush: (() => void) | undefined;
  if (hookChannel) {
    onGithubDelivery(hookChannel, routeAssembly.checkRunCompleted);
    server.setMaxListeners(server.getMaxListeners() + 1).once("close", () => stopHookConfigPush?.());
  }
  serveGenerations.set(server, {
    handover: (reason) => staleExit.handover(reason),
    promote: () => {
      readModel?.reload();
      if (hookChannel && !stopHookConfigPush) stopHookConfigPush = startGithubHookConfigPush(hookChannel, () => githubHookConfigOf(deps), (step, extra) => deps.log?.(step, extra));
    },
    swapProbe: (request) => void runSwapProbe(request, { reader: routeAssembly.viewProbeReader(), heldKeys: (view) => heldViewKeys(readModel?.bodies, view),
      ledgerPath: deps.ledgerPath, seen: swapProbesRun, log: deps.log }),
    shed: () => analyticsCache.shed(),
    restore: (reason) => void analyticsCache.restore(reason),
    shedWorkers,
    threadProfile: (reason) => {
      readModel?.threadProfile?.(reason);
      profileGenerationThreads(reason);
    },
    restoreWorkers: (reason) => {
      readModel?.resume?.();
      deps.boardSnapshotSource?.resume?.();
      deps.log?.("serve.workers_restored", { reason });
    },
    probes: [planLoadedProbe(() => deps.board.plan, consoleSha), githubAuthProbe(() => githubAuth.settled), gatewayPrimedProbe(github), readModelWarmProbe(readModel)],
  });
  return { server, githubAppReady: routeAssembly.githubAppReady };
}

const serveReadModels = new WeakMap<Server, ReadModelWorkerHandle>();
type ServeGenerationHooks = {
  handover: (reason: string) => Promise<void>; promote: () => void; shed: () => void; restore: (reason: string) => void; probes: ReadinessProbe[];
  swapProbe: (request: SwapProbeRequest) => void;
  /** Memory tier 2 (W1-T9508): terminates the rebuildable worker threads, resolving once they exited; `restoreWorkers` starts them again. */
  shedWorkers: () => Promise<WorkerShedOutcome>; restoreWorkers: (reason: string) => void;
  /** W1-T17589: profile this generation's threads and its read-model child's, each writing a serve.thread_profile row. */
  threadProfile: (reason: string) => void;
};
/** BACKSTOP: a thread whose heap is unread by now is shed unsized; the supervisor waits ~10 s for the whole shed. */
export const WORKER_SHED_HEAP_READ_MS = 1_000;
const serveGenerations = new WeakMap<Server, ServeGenerationHooks>();

export function serveGeneration(server: Server): ServeGenerationHooks | undefined {
  return serveGenerations.get(server);
}

export function readModelInstances(deps: Pick<ServeDeps, "ledgerPath" | "questionsRoot" | "fleetControlRoot" | "instances" | "assistantRepository"> & { panelGraph?: Pick<ServeDeps["panelGraph"], "planPath"> }): ReadModelInstance[] {
  // Board snapshots live under config.root, where the PR collector writes them (`createBoardSnapshotCache(config.root, …)`
  // in tick-read-worker.ts); `questionsRoot` is the serving checkout, which holds feedback but never snapshots.
  const core = { name: deps.instances?.coreInstance ?? CORE_INSTANCE, ledgerDir: dirname(deps.ledgerPath), boardRoot: deps.fleetControlRoot, feedbackRoot: deps.questionsRoot,
    ...(deps.assistantRepository ? { repo: deps.assistantRepository } : {}), ...(deps.panelGraph?.planPath ? { planPath: deps.panelGraph.planPath } : {}) };
  const others = livenessInstances({ registryPath: daemonInstanceRegistryPath(deps.questionsRoot), ...deps.instances });
  return [core, ...others.map((instance) => {
    const root = instanceStateRoot({ name: instance.name, repo: instance.repo, project: "", live: true }, dirname(dirname(instance.stateDir)));
    return { name: instance.name, ledgerDir: instance.stateDir, boardRoot: root.root, repo: instance.repo,
      inbox: { instance: instance.name, repository: instance.repo, root: join(root.root, "repos", instance.repo.split("/")[1]),
        planPath: root.planPath, ledgerPath: root.ledgerPath, inboxRoot: root.root } };
  })];
}

export function repositoriesSources(deps: ServeDeps): RepositoriesSources["instances"] {
  const core = deps.instances?.coreInstance ?? CORE_INSTANCE;
  return [
    { instanceId: core, evidenceRepository: deps.assistantRepository, options: {
      root: deps.questionsRoot, repoRegistryPath: deps.registry?.repoRegistryPath ?? daemonInstanceRegistryPath(deps.questionsRoot), ownInstance: core,
      controlRoot: deps.fleetControlRoot, incidentsDir: deps.incidents?.stateDir ?? dirname(deps.ledgerPath), ledgerPath: deps.ledgerPath, planPath: deps.panelGraph.planPath,
    } },
    ...livenessInstances({ registryPath: daemonInstanceRegistryPath(deps.questionsRoot), ...deps.instances }).map((instance) => {
      const root = instanceStateRoot({ name: instance.name, repo: instance.repo, project: "", live: true }, dirname(dirname(instance.stateDir)));
      const [owner, repo] = instance.repo.split("/");
      return { instanceId: instance.name, options: {
        root: root.root, ledgerPath: root.ledgerPath, planPath: root.planPath, instanceRepository: { owner, repo }, controlRoot: root.root, incidentsDir: join(root.root, "state"),
      } };
    }),
  ];
}

export function stopServeReadModel(server: Server): boolean {
  return serveReadModels.get(server)?.stop() ?? false;
}

export function buildServeServer(deps: ServeDeps): Server {
  return assembleServeServer(deps).server;
}

/**
 * Production boot boundary: wait for the first GitHub App mint to settle before any caller can
 * bind the server. `ready` never rejects and is absent when App refresh is unconfigured, so this
 * preserves Serve's fail-open posture while removing the empty-token startup race.
 */
export async function buildReadyServeServer(deps: ServeDeps): Promise<Server> {
  const assembly = assembleServeServer(deps);
  if (assembly.githubAppReady) await assembly.githubAppReady;
  return assembly.server;
}
// ── CLI glue: port + token resolution (kept here, not run-task.ts, so both are unit-testable
// as pure/near-pure functions rather than only exercisable through the live CLI) ────────────
/**
 * W1-T152: --port overrides config serve.port, then {@link DEFAULT_SERVE_PORT}.
 * Both explicit sources must be integers 1-65535; throw before binding on invalid input.
 */
export function resolveServePort(rest: string[], configPort?: number): number {
  const idx = rest.indexOf("--port");
  const raw = idx >= 0 ? rest[idx + 1] : configPort;
  if (raw === undefined) return DEFAULT_SERVE_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    const source = idx >= 0 ? "--port" : "config serve.port";
    throw new Error(`${source} must be an integer 1-65535, got ${JSON.stringify(raw)}`);
  }
  return n;
}
/** R-4: default to loopback even in containers; exposure must be typed, never inherited. */
export const DEFAULT_SERVE_HOST = "127.0.0.1";
/**
 * W1-T915: accept this wildcard only with {@link CONTAINER_NETWORK_ENV} declared.
 * Container loopback cannot receive Docker NAT or sibling tunnel traffic (DECISIONS.md,
 * 2026-08-14). This bind reaches the container namespace; publishing ports or co-locating
 * the tunnel remains an operator act. Bare-host wildcards remain refused.
 */
export const CONTAINER_ALL_INTERFACES_HOST = "0.0.0.0";
/**
 * Must equal {@link CONTAINER_NETWORK_VALUE} alongside an explicit 0.0.0.0 host.
 * Unset, typo, "1" and "true" are refused; --host 0.0.0.0 alone must still fail
 * (resolveServeHost/resolveServeHosts wildcard tests). Both declarations are required.
 */
export const CONTAINER_NETWORK_ENV = "RMD_SERVE_NETWORK";
export const INGEST_TOKEN_ENV = "RMD_SERVE_INGEST_TOKEN";
export const INGEST_TOKEN_FILE_ENV = "RMD_SERVE_INGEST_TOKEN_FILE";

export function readIngestTokenFile(path: string | undefined, log?: ServeDeps["log"]): string | undefined {
  if (!path) return undefined;
  let token: string;
  try {
    token = readFileSync(path, "utf8").trim();
  } catch (err) {
    log?.("serve.ingest_token_refused", { file: path, reason: `unreadable: ${(err as NodeJS.ErrnoException).code ?? String(err)}` });
    return undefined;
  }
  if (token) return token;
  log?.("serve.ingest_token_refused", { file: path, reason: "empty" });
  return undefined;
}

/** The only value {@link CONTAINER_NETWORK_ENV} accepts. See that constant's own doc. */
export const CONTAINER_NETWORK_VALUE = "container";

/**
 * Refuse wildcards except explicitly declared container 0.0.0.0 (W1-T915).
 * Never omit the listen host: Node defaults to ::, exposing fleet-control routes while
 * the old banner claimed localhost and leaked bearer tokens into world-readable logs.
 * ::, * and the empty string remain unconditionally refused.
 */
export const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "*", ""]);

function assertBindableHost(host: string, raw: string, allowContainerWildcard: boolean): void {
  if (allowContainerWildcard && host === CONTAINER_ALL_INTERFACES_HOST) return;
  if (WILDCARD_HOSTS.has(host)) {
    throw new Error(
      `--host ${JSON.stringify(raw)} binds EVERY interface. Name the interface(s) you mean ` +
        `(e.g. ${DEFAULT_SERVE_HOST} for local only, or "${DEFAULT_SERVE_HOST},<tailnet-ip>" ` +
        `to keep the console reachable locally AND from the phone) — or, inside a container with ` +
        `no published port, set ${CONTAINER_NETWORK_ENV}=${CONTAINER_NETWORK_VALUE} alongside ` +
        `${JSON.stringify(CONTAINER_ALL_INTERFACES_HOST)} to declare that "every interface" means ` +
        `only this container's own network namespace (W1-T915).`,
    );
  }
  if (host.startsWith("--")) {
    throw new Error(`--host expects an address, got the flag ${JSON.stringify(raw)}`);
  }
}

/** Default TCP liveness probe for the serve port: connect, then immediately destroy. Never sends a
 *  byte, so it cannot appear in the gateway's request log as a spurious unauthenticated hit. Moved
 *  here from the retired `rmd console-url` module (W1-T4563); `rmd up` and `rmd down` call it. */
export function defaultIsListening(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host, port });
    const done = (alive: boolean) => {
      sock.destroy();
      resolve(alive);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/**
 * W1-T152: --host, then RMD_SERVE_HOST, then config serve.host, then loopback.
 * R-4: exposure must be typed, never inherited; even containers default to loopback.
 * W1-T915 permits explicit 0.0.0.0 only with RMD_SERVE_NETWORK=container; deployment owns
 * both settings. For phone access, name the Tailscale address (100.x.y.z) to restrict
 * reachability to the encrypted overlay rather than every host network.
 */
export function resolveServeHosts(rest: string[], env: NodeJS.ProcessEnv = process.env, configHost?: string): string[] {
  const idx = rest.indexOf("--host");
  const raw = idx >= 0 ? rest[idx + 1] : (env.RMD_SERVE_HOST ?? configHost);
  if (raw === undefined) return [DEFAULT_SERVE_HOST];
  const hosts = raw
    .split(",")
    .map((h) => h.trim())
    .filter((h, i, all) => all.indexOf(h) === i);
  // All-empty input must hit the wildcard refusal rather than silently listen nowhere.
  if (hosts.length === 0) hosts.push("");
  const allowContainerWildcard = env[CONTAINER_NETWORK_ENV] === CONTAINER_NETWORK_VALUE;
  for (const host of hosts) assertBindableHost(host, raw, allowContainerWildcard);
  return hosts;
}

/**
 * Return the first resolved host; only explicitly declared container 0.0.0.0 may be wildcard
 * (W1-T915, {@link resolveServeHosts}).
 */
export function resolveServeHost(rest: string[], env: NodeJS.ProcessEnv = process.env): string {
  return resolveServeHosts(rest, env)[0] as string;
}

/**
 * W1-T997: the env var an operator sets to point `GET /v1/account-usage` at a readable copy of
 * `~/.claude.json` — see {@link resolveAccountFilePath}'s own doc for why this exists at all.
 */
export const ACCOUNT_FILE_PATH_ENV = "RMD_ACCOUNT_FILE_PATH";

/**
 * W1-T997: GET /v1/account-usage path override. Mounting ~/.claude/ without sibling ~/.claude.json
 * left the serve container's panel `unreadable` despite the daemon having a fresh file.
 * Precedence: explicit ServeDeps.accountUsage.accountFilePath, then {@link ACCOUNT_FILE_PATH_ENV},
 * then undefined to retain `readAccountUsageFile`'s own homedir default (account-usage.ts).
 * Unlike {@link resolveServeHosts}, no CLI/config tier: serveCommand in run-task.ts owns parsing;
 * the operator supplies the deployment env. Reader and wiring stayed one high-risk shard.
 * Containment (iv): widen reads only. `readAccountUsageFile` projects its existing scalar fields;
 * grant no write access to Claude Code state and serialize no additional keys.
 */
export function resolveAccountFilePath(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return explicit ?? env[ACCOUNT_FILE_PATH_ENV];
}

/**
 * The only `serve.trustedProxy` value {@link resolveServeIdentity} accepts today: the operator
 * declaring that Tailscale Serve (see service.ts's `IdentityAuth` doc) is the process
 * terminating on the trusted loopback address. Any other declared value names a proxy this
 * codebase cannot verify strips identity headers the way Serve does, so it is refused rather
 * than silently trusted (W1-T398).
 */
export const TRUSTED_PROXY_TAILSCALE = "tailscale";

/**
 * W1-T371/W1-T398: additive tailnet identity. Only config.json's serve.identityCapability names
 * the install-level ACL capability; no flag/env override. Absent capability returns undefined
 * without inspecting trustedProxy, preserving token-only auth and requiring no new config.
 * trustedLocalAddress stays {@link DEFAULT_SERVE_HOST} (loopback), per
 * https://tailscale.com/kb/1312/serve: direct clients could forge identity headers otherwise.
 * This differs from Node's RMD_SERVE_HOST/{@link resolveServeHosts} bind interfaces; the proxy
 * target is operator deployment config (com.remudero.serve.plist), outside this repo.
 * Trap (W1-T398): another loopback proxy satisfies service.ts's interface gate without Serve's
 * header-stripping guarantee. Running a tailscale binary cannot prove who owns that listener.
 * Require a declaration, not a claimed topology verification: with capability set, absent or
 * unsupported trustedProxy refuses startup; only "tailscale" ({@link TRUSTED_PROXY_TAILSCALE})
 * preserves the supported behavior. Other proxies need an equivalent header-stripping guarantee.
 */
export function resolveServeIdentity(
  identityCapability: string | undefined,
  trustedProxy: string | undefined,
): ServiceOptions["identity"] {
  if (!identityCapability) return undefined;
  if (!trustedProxy) {
    throw new Error(
      `config serve.identityCapability is set ("${identityCapability}") but serve.trustedProxy is ` +
        `not. Tailnet-identity auth trusts whichever process is terminating on the loopback address ` +
        `gate 1 checks against, and nothing declares which one this install means. Add ` +
        `"trustedProxy": "${TRUSTED_PROXY_TAILSCALE}" next to identityCapability in config.json if ` +
        `Tailscale Serve is that process (the supported, documented case).`,
    );
  }
  if (trustedProxy !== TRUSTED_PROXY_TAILSCALE) {
    throw new Error(
      `config serve.trustedProxy ${JSON.stringify(trustedProxy)} is not a supported value. Only ` +
        `"${TRUSTED_PROXY_TAILSCALE}" is accepted today — gate 2 (service.ts's capability check) is ` +
        `only as sound as its assumption that the process on the trusted loopback address strips ` +
        `client-supplied identity headers the way Tailscale Serve does, and nothing in this codebase ` +
        `can verify that of a different proxy. Front this with Tailscale Serve, or unset ` +
        `identityCapability and rely on the bearer token instead.`,
    );
  }
  return { trustedLocalAddress: DEFAULT_SERVE_HOST, capability: identityCapability };
}

// ── SERVICE LIFECYCLE (W1-T152) ───────────────────────────────────────────────────────────
//
// What changes when the console stops being a foreground process someone babysits and becomes
// a launchd job that is expected to survive kills, reboots and the operator being 3000 miles
// away. Each helper below is one incident, kept PURE-ish (injected clock / injected git / plain
// paths) so it is provable without a live service:
//
//   listenWithReapWait  — the kill→relaunch EADDRINUSE race that produced a silent outage
//   ensureLogFileMode   — R-5, a bearer token found in a world-readable serve.log
//   offMainNotice       — a console serving branch code lies to the operator (W1-T255 posture:
//                         it SAYS SO, LOUDLY, and keeps serving — a service never exit-1s on
//                         tree state, which is what crash-looped the daemon after #707)

/** How many times {@link listenWithReapWait} retries a bind that loses the port race, and how
 *  long it waits between tries — 20 × 500ms = a 10s reap window, comfortably inside launchd's
 *  60s ThrottleInterval, so a genuinely stuck port still surfaces as a real error rather than
 *  being papered over forever. */
export const DEFAULT_BIND_ATTEMPTS = 20;
export const DEFAULT_BIND_RETRY_MS = 500;

/**
 * W1-T152: bound the kill/relaunch EADDRINUSE race while the previous owner releases its port.
 * An immediate launchd kickstart previously left stale code serving, then nothing listening.
 * Retry only EADDRINUSE; rethrow EACCES/EADDRNOTAVAIL and other errors immediately.
 * onRetry makes the wait audible instead of hiding the outage in an unread log.
 */
export async function listenWithReapWait(
  listen: () => Promise<void>,
  opts: {
    attempts?: number;
    delayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, err: NodeJS.ErrnoException) => void;
  } = {},
): Promise<void> {
  const attempts = opts.attempts ?? DEFAULT_BIND_ATTEMPTS;
  const delayMs = opts.delayMs ?? DEFAULT_BIND_RETRY_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await listen();
      return;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "EADDRINUSE" || attempt >= attempts) throw err;
      opts.onRetry?.(attempt, err);
      await sleep(delayMs);
    }
  }
}

/**
 * R-5/standing rule 24: create and force console logs to 0600 at install and boot.
 * launchd's 0644 umask exposed the startup READ token and required rotation; boot repairs
 * files launchd created first. W1-T255: return failures in failed, never crash the service.
 */
export function ensureLogFileMode(paths: string[], mode: number = 0o600): { secured: string[]; failed: string[] } {
  const secured: string[] = [];
  const failed: string[] = [];
  for (const p of paths) {
    try {
      mkdirSync(dirname(p), { recursive: true });
      closeSync(openSync(p, "a", mode));
      chmodSync(p, mode); // FORCE — `openSync` only applies `mode` when it CREATES the file.
      const actual = statSync(p).mode & 0o777;
      if (actual === mode) secured.push(p);
      else failed.push(p);
    } catch {
      failed.push(p);
    }
  }
  return { secured, failed };
}

/** The branch a console is allowed to serve without comment. */
export const SERVE_EXPECTED_BRANCH = "main";

/**
 * Warn at boot for non-main; return null for main or an unreadable branch.
 * tsx loads once: returning the checkout to main leaves a running feature build stale.
 * W1-T255 (#726) supersedes W1-T152's refusal: KeepAlive turns startup refusals into
 * crash-loops. Log the branch and keep the console available to the operator.
 */
export function offMainNotice(branch: string | null): string | null {
  if (branch === null || branch === SERVE_EXPECTED_BRANCH) return null;
  return (
    `### rmd serve — WARNING: this checkout is on branch '${branch}', not '${SERVE_EXPECTED_BRANCH}'. ` +
    `The console is serving code that is NOT what the fleet ships, and tsx loads the module graph ` +
    `ONCE — returning the checkout to '${SERVE_EXPECTED_BRANCH}' will NOT change what this process ` +
    `serves. Restart it (launchctl kickstart -k gui/$UID/com.remudero.serve) from ` +
    `'${SERVE_EXPECTED_BRANCH}'. Serving anyway: a service never refuses to start over tree state (W1-T255).`
  );
}

/** The checkout's current branch, or `null` when it can't be read (detached HEAD, no git, a
 *  worktree mid-operation) — `null` is "don't know", never "off main", so {@link offMainNotice}
 *  stays silent rather than crying wolf. `git` is injectable for tests. */
export function currentBranch(repoDir: string, git?: (args: string[]) => string): string | null {
  const run = git ?? ((args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }));
  try {
    const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    return branch === "" || branch === "HEAD" ? null : branch;
  } catch {
    return null;
  }
}

/** Where `rmd serve`'s generated bearer tokens persist across restarts (config.root, like every other `<root>/state/*` control file). */
export function serviceTokensPath(configRoot: string): string {
  return join(configRoot, "state", "service-tokens.json");
}

/**
 * Create-once/read-thereafter bearer tokens, stable across restarts so saved clients keep working.
 * Like config.ts's loadConfig, exclusive `wx` creation prevents racing launches clobbering tokens.
 * CodeQL js/file-system-race #61: `createOrReadPublished` (fs-race-safe.ts) publishes the whole
 * pair over that claim, preventing half-written reads. Invalid JSON or non-64-hex read/write
 * fields throw {@link InvalidSecretFileError}; never serve a broken pair.
 * Rotation (R-31): stop serve, remove ~/Remudero/state/service-tokens.json, restart to mint at 0600.
 * Rotate any token exposed in logs, terminal transcripts or chat. Earlier launches printed both
 * into world-readable serve.log; unsharing a compromised token is insufficient.
 */
export function resolveServiceTokens(configRoot: string): ServiceTokens {
  const p = serviceTokensPath(configRoot);
  mkdirSync(dirname(p), { recursive: true });
  const result = createOrReadPublished(p, 0o600);
  if (result.created) {
    try {
      const created: ServiceTokens = { read: randomBytes(32).toString("hex"), write: randomBytes(32).toString("hex") };
      result.publish(JSON.stringify(created, null, 2) + "\n");
      return created;
    } finally {
      result.release();
    }
  }
  return parseServiceTokens(p, result.raw);
}

function parseServiceTokens(path: string, raw: string): ServiceTokens {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = "service-tokens-not-json";
    throw new InvalidSecretFileError(path, `is not valid JSON (${reason}: ${(err as Error).message})`);
  }
  const fields = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  for (const key of ["read", "write"] as const) {
    const value = fields[key];
    if (typeof value !== "string" || !HEX_SECRET_RE.test(value)) {
      throw new InvalidSecretFileError(path, `has no 64-hex "${key}" token`);
    }
  }
  if (fields.ingest !== undefined && typeof fields.ingest !== "string") {
    throw new InvalidSecretFileError(path, `has a non-string "ingest" token`);
  }
  return fields as unknown as ServiceTokens;
}
