import { withWorkspaceCleanup } from "./workspace-cleanup-contract.js";
import { answerHeld, answerRecords, newestLedgerTaskAnswer, newestTaskAnswer, publishAnswers, sharedAnswerEvidence, type Task, type TaskInputAnswer } from "./plan.js";
import { citation } from "./provenance.js";
import { BoundedOutput, readBoundedFileTail, type FileTail } from "./bounded-file-tail.js";
import type { CashRequestEffortCount } from "./cash-request-effort.js";
import { workerExecutionEvidence, sdkRequestedEffort, sdkRequestedModel, type SdkRequestEvidence,
  type WorkerExecutionEvidenceV1, type WorkerExecutionInput } from "./worker-execution-evidence.js";
import { applyWorkerMcpBoundary, applyWorkerMcpIsolation, denyMcpSuccessCredit, validateWorkerMcpIsolation,
  workerMcpExposure, workerMcpIsolationEvidence, workerMcpProbeBoundary, workerPluginInventory, WORKER_MCP_STRICT,
  type WorkerPluginInventory, type WorkerMcpExposure, type WorkerMcpIsolation,
  type WorkerMcpIsolationEvidence } from "./worker-mcp-isolation.js";
import { securityMergeHead, securityMetadataGhArgs } from "./security-merge-admission.js";
import { parseHarvestableFollowUps } from "./promised-follow-ups.js";
import {
  createWorkerToolLineage, observeWorkerToolLineage, type ReviewerCommandKindCounts, type WorkerToolLineageOptions,
} from "./worker-tool-lineage.js";
import { canonicalToolInput } from "./tool-step-signature.js";
import { errorSignatureLoopPredicate, hashToolCall, repeatedToolCallPredicate, type TurnSnapshot } from "./flight-signals.js";
import { noteAgentStart } from "./agent-wait-heap.js";
import { appendLedger, appendLedgerWhole, type LedgerLine } from "./ledger.js";
import { median } from "./fix-round-economics.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { refusedReviewerModels } from "./reviewer-model-incidents.js";
import { unavailableWorkerInitSummary, workerInitSummaryFromMessage, type WorkerInitSummary } from "./worker-init-summary.js";
import { connect as connectTcp, createServer as createTcpServer, type Socket, type Server } from "node:net";
import { Agent as HttpAgent, createServer as createHttpServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { execFile, execFileSync } from "node:child_process";
import { execFileRouted } from "./spawn-helper.js";
import { fetchOriginRetryingRefLock, fetchOriginRetryingRefLockAsync, type GitRunner } from "./git-fetch-retry.js";
import { ensureWorktreeConfigEnabledAsync } from "./worktree-config.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
// `run.lock` I/O uses default `fs` access so `t.mock.method(fs, ...)` works; named ESM imports cannot be spied
// (W1-T208).
import fs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { recordedWorktreeGitDir } from "./worktree-git.js";
import { keepCommonDirPointer } from "./common-dir-pointer.js";
import { retireUnlinkedDependencyTrees, retireUnlinkedDependencyTreesAfterReuse, stampDependencyTreeUse } from "./dependency-tree-retire.js";
import { engineTreesRoot, isEngineTreeEntryName } from "./engine-paths.js";
import { readPidNamespace, resolveTestSlotDir } from "./test-slot.js";
import { performance } from "node:perf_hooks";
import { createSdkMcpServer, query, tool, type HookCallbackMatcher, type Options, type PermissionMode, type SDKUserMessage, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { detectUsageLimitRefusal } from "./classify.js";
import {
  loadConfig,
  canonicalWorkerProviderId,
  WORKER_PROVIDER_IDS,
  enabledWorkerProviders,
  overflowFallbackRefusal,
  workerCacheDir,
  workerHomeDir,
  workerShell,
  workerZdotdir,
  workerModel,
  isWorkerProviderId,
  type Config,
  type WorkerProviderId,
} from "./config.js";
import { assertModelAllowed, modelAllowed } from "./model-gate.js";
import { cashTrialPinnedDeployment } from "./cash-trial.js";
import { KIMI_BUILD_CANARY_ID, KIMI_BUILD_CANARY_MODEL } from "./kimi-build-canary.js";
import { chooseDraftDeployment, recordDraftRouting, type DraftStats, type DraftChoice, type DraftOutcome } from "./draft-routing.js";
import { cashAdmission, type CashAdmissionDecision } from "./cash-lane-billing.js";
import { sdkUsageReadingCase, type HeadroomPolicy } from "./headroom.js";
import {
  detectCompactionEvents,
  detectCompactionFailures,
  isQualitySuspect,
  type CompactionEvent,
  type CompactionFailure,
  PAPERCUT_SYMPTOMS,
  UNLISTED_SYMPTOM,
  type PapercutSymptom,
} from "./compaction.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { readBoundedProcessCwdCensus, readContainerId, type ProcessCwdCensus } from "./process-cwd-census.js";
import { pgrepFailureMeansZero } from "./deployer.js";
import { isHolderStale, type IsHolderStaleOpts } from "./fs-race-safe.js";
import { buildWorkerEnv, billingMode, type BillingMode } from "./env.js";
import { secretBoundaryEnv, type SecretBoundaryHandles } from "./secret-boundary.js";
import {
  readClaudeModelHealth,
  resolveClaudeModelHealth,
  type ClaudeModelHealthReading,
  type ClaudeModelHealthRoute,
  type ClaudeModelHealthSource,
  type ClaudeModelHealthState,
} from "./claude-model-health.js";
import { claudeCandidatesFrom, loadMountsNamingUnknownKeys, mountsPath, resolveClaudeModelAlias, subscriptionOnlyModel, type CapabilityLadder, type Mount } from "./mounts.js";
import {
  effortExperimentArmForTask,
  experimentDrawSeed,
  experimentIntentionToTreat,
  experimentTaskIdentity,
  ROUTING_EXPERIMENTS,
  routingExperimentFor,
  solEffortExperiment,
  type EffortExperimentAssignment,
  type ExperimentIntentionToTreat,
} from "./routing-experiments.js";
import { codexTrialCostUsd, routeCodexModelTrial, routeModelTrial, type ModelTrial, type ModelTrialAssignment } from "./model-trial.js";
import { loadDefaultPolicy } from "./policy.js";
import { assertLiveSpawnAllowed } from "./spawn-guard.js";
import { noteReviewLaneChild } from "./review-lane-children.js";
import { validateWorkerSettings, validateWorkerSettingsFile, WorkerSettingsError } from "./settings.js";
import { resolveWorkerPolicyPaths } from "./worker-policy-paths.js";
import { assertInstanceRegistryWorkerEnvironment, captureInstanceRegistryRuntimeFile, InstanceRegistryRuntimeError, runtimeInstanceRegistryPrivateFile } from "./instance-registry-selection.js";
import { removeOwnedTree, RMD_TMP_PREFIX } from "./tmp.js";
import { claudeScratchRoot, DEFAULT_TEARDOWN_SCRATCH_SWEEP_MAX_AGE_MS, reapWorkerScratch, sweepStaleWorkerScratch } from "./worker-scratch.js";
import { assertLiveWriteAllowed, isTestRunner } from "./live-write-guard.js";
// W1-T2777: share ensureInstallFresh's hash primitive; parallel implementations drift. See lib/install-hash.ts.
import { foreignPackage, hashInstallInputs, installHoldsLockedPackages, linkedInstallInputsHash, lockedPackagesHash } from "./install-hash.js";
import { installCommand, installToolError, resolveInstallTool } from "./install-tool.js";
import { configuredDependencySeedRoot, primeRefusalReceipt, SEED_PRIME_RECOVERY, seedPrimeChildEnv,
  type DependencyGenerationRefusalReceipt, type DependencySeedResult } from "./dependency-seeds.js";
import { canonicalBuildInfo, hasUsableTypecheckBuildInfo, installedTypescriptVersion, modulesOwnerRoot, refreshCanonicalSeed, worktreeBuildInfoPath } from "./typecheck-buildinfo.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { ghExec, ghJson } from "./github-transport.js";
import type { ClosingReferenceGuardResult } from "./closing-reference-guard.js";
import { loadLayeredLearnings, loadLearningsCorpus, lookupWorkerRule, resolveSelectedLearning, type LayeredLearningsHomes, type SelectedLearningHandle, type SelectedLearningUnavailable } from "./learnings.js";
// W1-T2896 acceptance grep token for this shared transport import: github-transport"
export {
  GH_RATE_LIMIT_BUCKET_UNKNOWN,
  ghJson,
  ghRateLimitRefusalFromReading,
  ghRateLimitRefusalUnknown,
  parseGhRateLimitHeaders,
  splitGhHeaderBlock,
  type GhRateLimitReading,
  type GhRateLimitRefusal,
} from "./github-transport.js";
import {
  assertWorkerCredentialFile,
  classifyWorkerCredentialFile,
  DEFAULT_CREDENTIAL_EXPIRY_SKEW_MS,
  CLAUDE_CONFIG_REL,
  ensureWorkerKeychain,
  materializeSpawnWorkerHome as materializeWorkerHome,
  workerClaudeStoreEnv,
  perRunWorkerHomeDir,
  reapWorkerHome,
  refreshClaudeFleetCredentialEarly,
  seedClaudeFleetCredentials,
  type ClaudeFleetEarlyRefresh,
  type ClaudeCredentialHealRefusal,
  type ClaudeCredentialSeedEvent,
  workerCredentialFilePath,
  workerClaudeCredentialDir,
  workerKeychainPaths,
  WorkerKeychainError,
  type SecurityRunner,
  lostWorkerHomeGrants,
  type WorkerHomeGrantOutcome,
  type WorkerHomeReapResult,
  type WorkerKeychainSummary,
} from "./worker-home.js";
import { awaitMemoryAdmission, type AdmissionPorts } from "./host-memory-admission.js";
import { currentRunChildReservationId, liveRunChildCount } from "./run-child-reservation.js";
import { fleetAdmissionHold } from "./fleet-control.js";
import type { RunChildProbe } from "./run-child-contract.js";
import { feedbackLineagePayload, feedbackLineageSnapshot } from "./contributor-admission.js";
import { envelope as feedbackLineageEnvelope } from "./untrusted-envelope.js";
import { openLearnedReservation, type LearnedReservation, type LearnedReservationOptions } from "./host-memory-learning.js";
import type { HostMemoryLedgerOptions, MemoryReservationHandle, WorkerClass } from "./host-memory-ledger.js";
import { recordAbandonedOutput } from "./abandoned-output-record.js";
import { hostMemoryStallPct, recordShadowMemoryVerdict } from "./host-memory-shadow.js";
import {
  buildContainedSpawnFn,
  messagesUntilAbandoned,
  type AbandonedOutput,
  spawnDetachedGroup,
  teardownProcessGroup,
  withWorkerGroupTeardown,
  workerInstallationScope,
  workerMarkerEnv,
  type ContainedProcess,
  type ContainedSpawnOptions,
  type StderrFailure,
  type StderrSink,
} from "./worker-containment.js";
import {
  type CashRequestTokens,
  abandonProviderWindowMeasurement,
  beginProviderWindowMeasurement,
  claudeCapacityFromUsage,
  claudeCapacityFromUsageCase,
  finishProviderWindowMeasurement,
  providerEligibility,
  applyClaudeRefusalHold,
  readCodexCapacity,
  selectionPropensity,
  type ProviderHeadroomTiming,
  spawnDecisionPoint,
  type RoutingDrawSeed,
  type RoutingPropensity,
  type ProviderLane,
  selectOpenWeightModel,
  type CapacityShortfall,
  hydrateCashCapacity,
  learnedCashLimit,
  recordCashCapacityShortfall,
  openWeightUsageUsd,
  OPENWEIGHT_MAX_COMPLETION_TOKENS,
  foundryClaudeLadder,
  openWeightDeploymentReady,
  openWeightDeploymentHolds,
  openWeightEstimatedTokens,
  openWeightReservationUsd,
  readOpenWeightAllowance,
  spawnCodexWorker,
  codexHarnessCommits,
  codexReadOnly,
  spawnOpenWeightWorker,
  captureClaudeApiLaunchObserver,
  FOUNDRY_CLAUDE_API_KEY_ENV,
  FOUNDRY_CLAUDE_ENDPOINT_ENV,
  type CodexCapacityDeps,
  type CodexModelTier,
  type EconomyFirstReason,
  type ProviderCapacity,
  windowHoursToReset,
  windowReserveCeiling,
  OPENWEIGHT_FUNCTIONS,
  writeScopeRefusal,
  ProviderCapacityBlockedError,
  type ProviderSelection,
  type ProviderMixing,
  selectWorkerProvider,
  pipelineValueShadowSelection,
  readPipelineValueAdvantage,
  type PipelineValueShadow,
  routingDrawValue,
  type ProviderWindowConsumption,
  type ProviderWindowMeasurement,
  OpenWeightUnsupportedResponseFormatError,
  CashDraftSkippedError,
  CashDraftResumeBlockedError,
  type CashDraftFit,
  type CashDraftFitInput,
  markOpenWeightDeploymentAbsent,
  type OpenWeightModelSelection,
  type OpenWeightEmptyReply,
  codexCapabilityForRequestedModel,
  codexCandidatesForCapability,
  type WorkerExit,
  type CodexCompletionEvidence,
  buildWorkerCapabilityContract, type WorkerCapabilityContract,
  withObservedServedModel, forgetReturnedServedModel, observeReturnedServedModel,
} from "./worker-provider.js";
import {
  resolveProviderRoutingPolicy,
  policyForCapability,
  providerHeadroomTiming,
  selectWorkerProviderForPolicy,
  type RoutedCapabilityPreference,
  type RoutedModelTrialPreference,
  type EffectiveProviderRoutingPolicy,
  type ProviderRoutingPreference,
  type ReviewerRiskPreference,
} from "./provider-routing-policy.js";
import { cashDeploymentEndpoint } from "./config-schema.js";
import { FIX_ROUTING_LEARNER, fixRoutingDecisionFields, mountedFixArms, type FixLearnedArms, type FixRoutingWeights } from "./fix-routing-learner.js";
import { writeProviderRoutingStatus, type ProviderRoutingWriteInput } from "./provider-routing-status.js";
import { FIX_WORKER_TOOLS } from "./fix-fence.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import {
  GITDIR_RECORD_PREFIX,
  HOST_GIT_CONFIG,
  hostWorktreeGit,
  hostWorktreeGitAsync,
  originUrlAtCut,
  pinnedConfigValue,
  pinWorktreeGit,
  REMOTE_RECORD_PREFIX,
  WorktreePointerRefusedError,
  worktreeRecordPath,
  type PinnedWorktreeGit,
} from "./worktree-git.js";

/** SDK result `usage` (snake_case, SDK 0.3.209); zeroed only on transport failure, when no envelope arrived. */
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  /** W1-T20106: long-context token counts, including zeros, appear only on cash runs with size-dependent pricing. */
  longContext?: CashRequestTokens;
}

/** SDK 0.3.209 ModelUsage: map keys name models actually used, possibly different from the requested model. */
export interface ModelUsageEntry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
  contextWindow: number;
}

/** W1-T6027: provider runners own WorkerExit, avoiding a reverse import. */
export type { WorkerExit };

/** W1-T6027: read the SDK's signal or exitCode; other throws leave the process end unobserved. */
export function workerExitOfError(e: unknown): WorkerExit {
  const { signal, exitCode } = (typeof e === "object" && e !== null ? e : {}) as { signal?: unknown; exitCode?: unknown };
  if (typeof signal === "string" && signal.length > 0) return { kind: "signal", signal };
  if (typeof exitCode === "number" && Number.isInteger(exitCode)) return { kind: "exit", code: exitCode };
  return { kind: "unobserved" };
}

export interface WorkerResult {
  capabilityContract?: WorkerCapabilityContract;
  /** W1-T14037: a reviewer spawn's command calls by kind (from its tool lineage); absent on every other spawn. */
  reviewerCommandKinds?: ReviewerCommandKindCounts;
  /** Characters in the rendered prompt supplied to the provider adapter. */
  promptChars?: number;
  /** Internal producer receipt for W1-T11119; created only from a terminal provider stream. */
  providerExchange?: ProviderExchangeReceiptV1;
  outputRetention?: {
    text: Omit<FileTail, "text">;
    blocks: Omit<FileTail, "text">;
    stdout?: Omit<FileTail, "text">;
    stderr: Omit<FileTail, "text">;
    completion?: CodexCompletionEvidence;
    originalSubtype: string;
  };
  /** Provider-safe continuation disposition; never contains a session id or prompt. */
  continuation?: WorkerContinuationReceipt;
  notStarted?: WorkerExecutionInput["notStarted"];
  /** The STOP or PAUSE that withheld a fix worker. */
  spawnWithheld?: WorkerAdmissionHold;
  admissionSinceMs?: number;
  /** Opt-in policy configuration and bounded inventory; not effective permission or execution proof. */
  mcpIsolation?: WorkerMcpIsolationEvidence;
  /** W1-T9489: strict Claude boundary marker distinguishes post-fix rows without dates; absent on Codex/cash and fixtures. */
  mcpBoundary?: typeof WORKER_MCP_STRICT;
  /** W1-T9489: `exposed` denies success credit; `unknown` means incomplete inventory. Absent means observed and clean. */
  mcpExposure?: WorkerMcpExposure;
  /** Bounded observational SDK init names; raw auth/configuration envelopes are never retained. */
  initSummary?: WorkerInitSummary;
  /** Backend that executed this call. Optional only for pre-connector test fixtures. */
  provider?: WorkerProviderId;
  sessionId: string;
  costUsd: number;
  /** W1-T10956: finite, nonnegative Claude SDK envelope rating; distinct from inferred defaults and invoices. */
  sdkReportedUsageRatedUsd?: number;
  /** W1-T5629: Codex NOTIONAL price (`codexNotionalCostUsd`), never billed or in costUsd; absent without a Codex price row. */
  notionalCostUsd?: number;
  /** SDK num_turns; check numTurnsAbsent before using the zero fallback. Compare only with this row's maxTurns
   * (W1-T303). */
  numTurns: number;
  /** True when the SDK stream supplied no finite num_turns; omitted by other providers and legacy fixtures. */
  numTurnsAbsent?: boolean;
  /** W1-T303: configured maxTurns input, undefined without a cap; retain it because mounts change. */
  maxTurns?: number;
  /** Retained final result text; outputRetention names any loss. */
  text: string;
  /** Retained assistant text blocks, in order; outputRetention names any loss. */
  blocks: string[];
  /** Retained stderr; outputRetention names any loss. */
  stderr: string;
  /** Result subtype: 'success' | 'error_max_turns' | 'error_max_budget_usd' | … */
  subtype: string;
  isError: boolean;
  /** W1-T6027: process end, never inferred from subtype. Every runner sets {@link WorkerExit}; optional for fixtures. */
  exit?: WorkerExit;
  /** Anthropic `<synthetic>`/isApiErrorMessage signal. TRAP: subtype may still say "success". Transient: retry without a
   * strike. */
  apiError: boolean;
  /** Account usage refusal. TRAP: SDK emits success THEN throws, and cost is no proxy (W1-T2564;
   * docs/forensics/worker.md). See {@link apiError}. */
  usageRefusal?: { matched: string; resetsAtText?: string; resetsAtMs?: number };
  /** Last SDK safeguard refusal wins. Observational: never drives strikes or retries, and is distinct from usageRefusal. */
  safeguardRefusal?: { category: string | null; retried: boolean; originalModel: string; fallbackModel?: string };
  /** Final stop_reason (result envelope, else last assistant value); observational, absent if neither supplied one. */
  finalStopReason?: string;
  /** Permission denials the SDK surfaced (hook/permission blocks). */
  permissionDenials: unknown[];
  /** The exact env the child was spawned with (billing-boundary proof). */
  childEnvKeys: string[];
  /** Account NAME from {@link resolveActiveAccountId}, never a secret; undefined when unresolved, never guessed
   * (W1-T265, W1-T268). */
  accountLabel?: string;
  /** Configured SpawnWorkerArgs.model input, never envelope data; defaults to DEFAULT_MODEL_LABEL. */
  model: string;
  /** Concrete provider model selected after health/capability routing. */
  routedModel?: string;
  /** Billing defines cash (W1-T3575/W1-T3607). Unread spend stays charged; keep accumulated usage when refusal follows
   * paid turns. */
  budgetReservedUsd?: number;
  budgetSettledUsd?: number;
  /** Cash-only accounting evidence; absent on providers that do not expose these fields. */
  budgetHeldUsd?: number;
  usageEstimateUsd?: number | null;
  billedUsd?: number | null;
  budgetRefused?: boolean;
  cashAllowanceResetAt?: string;
  /** W1-T10384: which limit refused when `budgetRefused`: the shared fleet cap or the Foundry Claude sub-cap. */
  cashAllowanceLimit?: "fleet" | "foundry-claude";
  /** W1-T4079: set when a cash attempt found its deployment absent (HTTP 404), so the ladder walks. */
  openWeightDeploymentAbsent?: string;
  openWeightCapacityShortfall?: CapacityShortfall;
  /** W1-T10877: cash failure class for attribution, which never parses returned stderr. */
  openWeightErrorClass?: string;
  openWeightEmptyReply?: OpenWeightEmptyReply;
  /** Immutable pre-execution assignment join key, carried only after its event; not proof of the served model. */
  selectionAssignmentId?: string;
  /** Health of the originally preferred Claude candidate when Claude was considered. */
  modelHealthState?: ClaudeModelHealthState;
  /** Whether the health decision used a live/fresh read, bounded stale evidence, or no evidence. */
  modelHealthSource?: ClaudeModelHealthSource;
  /** Configured effort INPUT, like model; absent from the SDK result envelope (W1-T6). */
  effort: string;
  /** Final Claude SDK query options, distinct from configured and provider-served labels. */
  sdkRequest?: SdkRequestEvidence;
  /** Cash adapter request parameters; absent for providers without this observation. */
  requestEfforts?: readonly CashRequestEffortCount[];
  /** Aggregate token usage off the result envelope (zeroed if none was seen). */
  tokens: TokenUsage;
  /** Explicit stream completeness when reported; absent on legacy results. */
  tokenUsageState?: "observed" | "partial" | "unavailable";
  /** Per-model breakdown off the envelope's `modelUsage` map (`{}` if none seen). */
  modelUsage: Record<string, ModelUsageEntry>;
  /** Last real msg.message.model, never inferred from cost keys or the request. Null needs {@link servedModelReason}
   * (W1-T2572). */
  servedModel?: string | null;
  /** Reason for an unresolved servedModel (W1-T2572); absent, never blank, when a real model id is known. */
  servedModelReason?: string;
  /** Compaction events seen live on `compact_boundary` messages (compaction.ts). `[]` when the call never compacted. */
  compactionEvents: CompactionEvent[];
  /** SDK compact_result: 'failed' attempts lack compact_boundary. Excluded from qualitySuspect: nothing compacted
   * (W1-T2245). */
  compactionFailures?: CompactionFailure[];
  /** Distinguishes never-needed from disabled compaction. TRAP: the key is on Settings, not Options, and settingSources:
   * [] leaves it false (W1-T2245). */
  compactionConfigured?: boolean;
  /** Lost or healed worker-home grants; absent when all landed (see {@link lostWorkerHomeGrants}). */
  lostGrants?: WorkerHomeGrantOutcome[];
  /** W1-T2699: present means git used ambient credentials without the boundary. */
  credentialHelperUnwired?: string;
  /** Egress refusal in observe mode or readiness stall/retry evidence. Absent on healthy readiness or when off. */
  egressUnenforced?: string;
  /** True once compaction fired: re-verify acceptance proofs against repo state, never a possibly lossy REPORT (W1-T3F). */
  qualitySuspect: boolean;
  /** SDK query milliseconds around {@link collectWorkerResult}'s loop. Absent on fixtures, never guessed as 0 (W1-T477). */
  workerDurationMs?: number;
  /** First nonempty assistant text relative to the same loop start; null carries a named timing gap. */
  workerFirstTextMs?: number | null;
  workerFirstTextReason?: string;
  /** Window percentage points consumed under exclusive provider ownership; opt-in multi-provider only. */
  windowConsumption?: ProviderWindowConsumption;
  /** W1-T3097: capability-table-unavailable fallback (balanced) after all mounts paths fail; observational. */
  codexCapabilityFallback?: {
    reason: "capability-table-unavailable";
    requestedModel?: string;
    capabilityUsed: CodexModelTier;
    candidates: string[];
    searchedPaths: string[];
  };
  /** Present on returned terminal results from the native spawn wrapper; never a provider invoice. */
  executionEvidence?: WorkerExecutionEvidenceV1;
}

/** Labels logged when a call has no explicit mount override: "unset", never a guessed value. */
export const DEFAULT_MODEL_LABEL = "default";
export const DEFAULT_EFFORT_LABEL = "default";

interface ProviderExclusionCandidateResult {
  capacities: ProviderCapacity[];
  excludeProviders: WorkerProviderId[];
  exclusion_unhonoured?: { reason: "no-eligible-alternative"; excludedProviders: WorkerProviderId[] };
}

function providerExclusionCandidates(
  capacities: ProviderCapacity[],
  reservePercent: number,
  excludeProviders: readonly WorkerProviderId[] | undefined,
  routableProviders?: readonly WorkerProviderId[],
  timing?: ProviderHeadroomTiming,
  crossLabExclusion = false,
): ProviderExclusionCandidateResult {
  const excluded = [...new Set(excludeProviders ?? [])];
  if (excluded.length === 0) return { capacities, excludeProviders: [] };
  const considered = routableProviders === undefined ? capacities
    : capacities.filter((capacity) => routableProviders.includes(capacity.provider));
  const eligible = considered.map((capacity) => ({ provider: capacity.provider, ...providerEligibility(capacity, reservePercent, timing) }))
    .filter((candidate) => candidate.eligible);
  const subscriptions = eligible.filter((candidate) => candidate.lane === undefined);
  // The best available tier, except that Codex credits may honour a cross-lab reviewer exclusion (W1-T16623).
  const tier = subscriptions.length > 0 && !crossLabExclusion ? subscriptions : eligible;
  if (tier.some((candidate) => !excluded.includes(candidate.provider))) {
    return { capacities: capacities.filter((capacity) => !excluded.includes(capacity.provider)), excludeProviders: excluded };
  }
  return {
    capacities,
    excludeProviders: excluded,
    ...(tier.length > 0 ? { exclusion_unhonoured: { reason: "no-eligible-alternative", excludedProviders: excluded } } : {}),
  };
}

/** Apply spawnWorker's exclusion rule and pass its decision clock to the auction. */
export function selectWorkerProviderWithExclusions(
  capacities: ProviderCapacity[],
  policy: EffectiveProviderRoutingPolicy,
  draw: number | RoutingDrawSeed,
  excludeProviders: readonly WorkerProviderId[] = [],
  timing?: ProviderHeadroomTiming,
  crossLabExclusion = false,
): ReturnType<typeof selectWorkerProviderForPolicy> & Omit<ProviderExclusionCandidateResult, "capacities"> {
  const candidates = providerExclusionCandidates(capacities, policy.reservePercent, excludeProviders, policy.routableProviders, timing,
    crossLabExclusion);
  const routed = selectWorkerProviderForPolicy(candidates.capacities, policy, draw, timing);
  // W1-T17796: a provider the exclusion removed was never judged, so its bypass names the exclusion, not its capacity.
  const bypass = routed.preferenceBypass;
  const removed = bypass !== undefined && candidates.excludeProviders.includes(bypass.provider) &&
    candidates.capacities.every((capacity) => capacity.provider !== bypass.provider);
  return { ...routed,
    ...(removed ? { preferenceBypass: { provider: bypass.provider, reason: "excluded" as const } } : {}),
    excludeProviders: candidates.excludeProviders,
    ...(candidates.exclusion_unhonoured ? { exclusion_unhonoured: candidates.exclusion_unhonoured } : {}) };
}

/** The routing decision recorded before a call: an assignment, not a provider receipt. It keeps no prompt, credential or
 * raw response. */
export interface WorkerSelectionAssignment {
  version: 1;
  id: string;
  phase: "pre-execution";
  harness_owns_git?: boolean;
  /** W1-T12152: {@link workerPromptRevision} of this call, or the named reason it has none. */
  prompt_revision?: WorkerPromptRevision;
  requested: {
    model: string;
    effort: string;
    maxTurns: number | null;
  };
  selected: {
    provider: WorkerProviderId;
    model: string;
    effort: string;
    accountLabel?: string;
  };
  routing: {
    /** `mount-affinity` bypasses the capacity auction without fabricating a capacity reading. */
    mode: "claude-only" | "multi-provider" | "mount-affinity";
    /** The source that chose the provider, distinct from a provider receipt. */
    selectionPath?: "auction" | "mount-affinity";
    policy: {
      preference: ProviderRoutingPreference;
      reservePercent: number;
      provenance: "default" | "overridden";
    };
    excludeProviders?: WorkerProviderId[];
    exclusion_unhonoured?: { reason: "no-eligible-alternative"; excludedProviders: WorkerProviderId[] };
    /** W1-T13672: the cash route this subscription spawn was deferred from, with its expected cost, share and sources. */
    cash_deferred?: CashAdmissionDecision;
    tightestRemainingPercent?: number;
    allocationSharePercent?: number;
    reset_aware?: ProviderSelection["resetAware"];
    preferenceBypass?: { provider: WorkerProviderId; reason: string };
    /** The declared capability preference governed this auction; `stoodAside` names why it did not (W1-T14298). */
    capabilityPreference?: RoutedCapabilityPreference;
    /** W1-T12172: present when the worker role's declared preference governed an automatic auction. */
    rolePreference?: { role: string; provider: WorkerProviderId };
    /** WHY: the rule that fired, what it weighed, and each subscription's headroom at that moment. */
    decision?: RoutingDecision;
    propensity?: RoutingPropensity;
    /** W1-T12148: the choice had weights carried each provider's measured advantage; it changes no routing. */
    pipeline_value_shadow?: PipelineValueShadow;
    experiment?: ExperimentIntentionToTreat;
    /** W1-T12150: the effort arm a Codex build on the current Sol ran under; absent outside the effort experiment. */
    effort_experiment?: EffortExperimentAssignment;
    model_trial?: ModelTrialAssignment;
    model_trial_elsewhere?: ModelTrialAssignment; // the task's trial, on a call that went to another provider
  };
  candidates: Array<{
    provider: WorkerProviderId;
    readable: boolean;
    model?: string;
    effort?: string;
    windows: Array<{ name: string; usedPercent: number; resetsAt?: number | string }>;
    modelDecision?: {
      requestedCapability: CodexModelTier;
      capabilityOverride?: NonNullable<ProviderCapacity["modelDecision"]>["capabilityOverride"];
      requestedEffort: string;
      mappedCandidates: string[];
      refusedModels?: NonNullable<ProviderCapacity["modelDecision"]>["refusedModels"];
      selectedModel?: string;
      selectedEffort?: string;
      preferenceBypass?: string;
      capabilityFallbackReason?: string;
    };
  }>;
}

/** The named rule that chose a spawn's provider: one value per branch of {@link spawnWorker}'s router. */
export type RoutingRule =
  | "claude-only"
  | "mount-affinity"
  | "headroom-auction"
  | "capability-preference"
  | "model-trial-preference"
  | "role-preference"
  | "fix-economy-first"
  /** W1-T14549: a canary build's first attempt started on the Codex economy tier below its mount. */
  | "build-economy-first"
  | "operator-preference"
  | "preference-bypassed"
  | "cash-fallback"
  | "cash-opus-fallback"
  | "cash-sonnet-fallback"
  | "overflow-fallback"
  | "cash-trial"
  /** W1-T10382: no subscription had headroom, so prepaid Codex credits carried the spawn ahead of cash. */
  | "codex-credits";

export interface RoutingDecision {
  rule: RoutingRule;
  modelTrialPreference?: RoutedModelTrialPreference;
  /** The tier asked for (economy, balanced, frontier), so the rule reads against what was wanted. */
  capability?: CodexModelTier;
  /** The live routing experiment this assignment belongs to (src/lib/routing-experiments.ts). */
  ab?: string;
  /** W1-T5535: the learner that shaped this fix-lane draw. Mutually exclusive with `ab`: a learned draw is no crossover. */
  learner?: string;
  /** The cash trial this run belongs to, its arm, and why (src/lib/cash-trial.ts). */
  trial?: string;
  trialArm?: string;
  trialReason?: string;
  considered: Array<{
    provider: WorkerProviderId;
    model?: string;
    eligible: boolean;
    selected: boolean;
    reason?: string;
    /** W1-T10382: admitted past its reserve on prepaid credits. */
    lane?: ProviderLane;
    /** W1-T10382: the Codex credit balance this read saw; `null` when the balance was unreadable. */
    creditsBalance?: number | null;
    /** W1-T13855: how credits rescued this capacity. */
    creditsRescue?: {
      path: "carried" | "generic-bucket";
      tier: ProviderLane;
      projectedBalance: number | null;
      ageMs?: number;
      failureKind?: "timeout" | "starved";
    };
    /** W1-T13855: why an unreadable Codex read could not be asked: the probe's failure kind. */
    failureKind?: "timeout" | "starved" | "terminal";
  }>;
  /** Tightest remaining window per subscription read for this decision; `null` means unreadable. */
  headroomPercent: Partial<Record<WorkerProviderId, number | null>>;
}

/** Subscription default strips ANTHROPIC_* (W1-T1). Billing mode comes from each call's actual child env keys (W1-T258). */
export const BILLING_MODE: BillingMode = "subscription";

/** Flat SDK snake_case mirrors of the cache counts for grep/jq queries (W1-T35). */
export function cacheTokenLedgerFields(tokens: TokenUsage): {
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
} {
  return {
    cache_read_input_tokens: tokens.cacheRead,
    cache_creation_input_tokens: tokens.cacheCreation,
  };
}

/** Cap only the persisted stderr, never {@link WorkerResult}'s copy, to prevent ledger bloat (W1-T238). */
export const STDERR_EXCERPT_CAP = 4000;

/** Truncate `s` to {@link STDERR_EXCERPT_CAP} chars, noting how much was cut — never a silent drop. */
export function capStderrExcerpt(s: string, cap: number = STDERR_EXCERPT_CAP): string {
  return s.length > cap ? `${s.slice(0, cap)}…[truncated, ${s.length - cap} more chars]` : s;
}

/** Omit papercut declarations before a worker report is copied to a ledger excerpt. */
export function withoutPapercutDeclarations(text: string): string {
  return text.replace(/^[ \t]*PAPERCUT:[^\r\n]*(?:\r\n?|\n|$)/gim, "");
}

/** Capped, ledger-safe stderr and error text of a FAILED spawn; `undefined` for a clean one (W1-T238). */
export function workerFailureExcerpt(r: Pick<WorkerResult, "isError" | "stderr" | "text">): string | undefined {
  if (!r.isError) return undefined;
  const combined = [r.stderr, r.text]
    .map((text) => text && withoutPapercutDeclarations(text))
    .filter((text) => text && text.trim().length > 0)
    .join("\n");
  return combined ? capStderrExcerpt(combined) : undefined;
}

/** Cap terminal-success reports too; run-task.ts's silent-no-op guard parses them (W1-T407). */
export const REPORT_EXCERPT_CAP = 4000;
export const WORKER_OUTPUT_BYTES = 256 * 1024;

/** TRAP: SDK result echoes the last assistant block, so remove that duplicate and keep order for "last marker line wins"
 * (W1-T2205). */
export function workerTranscript(r: Pick<WorkerResult, "text" | "blocks">): string {
  const overlaps = r.blocks.length > 0 && r.blocks[r.blocks.length - 1] === r.text;
  const blocks = overlaps ? r.blocks.slice(0, -1) : r.blocks;
  return [r.text, ...blocks].join("\n");
}

/** Capped text matching run-task.ts's fullText; whitespace-only input is undefined. */
export function noPrReportExcerpt(r: Pick<WorkerResult, "text" | "blocks">): string | undefined {
  const combined = [r.text, r.blocks.join("\n")].filter((s) => s && s.trim().length > 0).join("\n");
  const trimmed = withoutPapercutDeclarations(combined).trim();
  return trimmed ? capStderrExcerpt(trimmed, REPORT_EXCERPT_CAP) : undefined;
}

/** W1-T18003: the providers the router found eligible, from a live result or an older ledger row. */
export function eligibleProvidersOf(evidence: unknown): WorkerProviderId[] | undefined {
  const considered = (evidence as { assignment?: { value?: { routing?: { decision?: { considered?: unknown } } } } } |
    undefined)?.assignment?.value?.routing?.decision?.considered;
  if (!Array.isArray(considered)) return undefined;
  const eligible = [...new Set(considered.filter((entry): entry is { provider: WorkerProviderId; eligible: true } =>
    entry !== null && typeof entry === "object" && (entry as { eligible?: unknown }).eligible === true &&
    isWorkerProviderId((entry as { provider?: unknown }).provider)).map((entry) => entry.provider))];
  return eligible.length > 0 ? eligible : undefined;
}

/** W1-T18003: write attempt evidence once on `worker.attempt`; duplicating it bloated the ledger. */
export function workerEvidenceFields(r: WorkerResult): {
  execution_evidence?: WorkerExecutionEvidenceV1;
  capability_contract?: WorkerCapabilityContract;
  mcp_boundary?: typeof WORKER_MCP_STRICT;
  sdk_init_summary: WorkerInitSummary;
  plugin_inventory: WorkerPluginInventory;
} {
  return {
    ...(r.executionEvidence ? { execution_evidence: r.executionEvidence } : {}),
    ...(r.capabilityContract ? { capability_contract: r.capabilityContract } : {}),
    ...(r.mcpBoundary ? { mcp_boundary: r.mcpBoundary } : {}),
    sdk_init_summary: r.initSummary ?? unavailableWorkerInitSummary(r.provider !== undefined && r.provider !== "claude"),
    plugin_inventory: workerPluginInventory(r.initSummary),
  };
}

/** Shared worker telemetry. Keep max_turns, emit stderr_excerpt on error and always emit served_model, null when unknown
 * (W1-T2572). */
export function workerLedgerFields(r: WorkerResult): {
  execution_attempt_id?: string;
  eligible_providers?: string[];
  output_retention?: WorkerResult["outputRetention"];
  continuation?: WorkerContinuationReceipt;
  mcp_isolation?: WorkerMcpIsolationEvidence;
  mcp_boundary?: typeof WORKER_MCP_STRICT;
  mcp_exposure?: WorkerMcpExposure;
  worker_exit?: WorkerExit["kind"];
  worker_exit_signal?: string;
  worker_exit_code?: number;
  provider?: WorkerProviderId;
  model: string;
  routed_model?: string;
  model_health_state?: ClaudeModelHealthState;
  model_health_source?: ClaudeModelHealthSource;
  selection_assignment_id?: string;
  served_model: string | null;
  served_model_reason?: string;
  effort: string;
  request_efforts?: readonly CashRequestEffortCount[];
  tokens: TokenUsage;
  token_usage_state?: "observed" | "partial" | "unavailable";
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  total_cost_usd: number;
  notional_cost_usd?: number;
  billing_mode: BillingMode;
  account_label?: string;
  verdict: string;
  quality_suspect: boolean;
  compaction_events: CompactionEvent[];
  compaction_configured: boolean;
  compaction_failures: CompactionFailure[];
  max_turns?: number;
  num_turns_absent?: true;
  stderr_excerpt?: string;
  lost_grants?: string[];
  egress_unenforced?: string;
  worker_duration_ms?: number;
  safeguard_refusal_category?: string | null;
  safeguard_refusal_retried?: boolean;
  safeguard_refusal_original_model?: string;
  safeguard_refusal_fallback_model?: string;
  final_stop_reason?: string;
  window_consumption?: {
    provider: WorkerProviderId;
    percent_consumed: number | null;
    window?: string;
    resets_at?: number | string;
    reason?: string;
  };
  codex_capability_fallback?: {
    reason: "capability-table-unavailable";
    requested_model?: string;
    capability_used: CodexModelTier;
    candidates: string[];
    searched_paths: string[];
  };
} {
  const stderrExcerpt = workerFailureExcerpt(r);
  const eligibleProviders = eligibleProvidersOf(r.executionEvidence);
  return {
    ...(r.executionEvidence ? { execution_attempt_id: r.executionEvidence.attemptId } : {}),
    ...(eligibleProviders ? { eligible_providers: eligibleProviders } : {}),
    ...(r.outputRetention && Object.values(r.outputRetention)
      .some((output) => typeof output === "object" && output.state !== "complete") ? { output_retention: r.outputRetention } : {}),
    ...(r.mcpIsolation ? { mcp_isolation: r.mcpIsolation } : {}),
    ...(r.mcpBoundary ? { mcp_boundary: r.mcpBoundary } : {}),
    ...(r.mcpExposure ? { mcp_exposure: r.mcpExposure } : {}),
    ...(r.exit ? { worker_exit: r.exit.kind } : {}),
    ...(r.exit?.kind === "signal" ? { worker_exit_signal: r.exit.signal } : {}),
    ...(r.exit?.kind === "exit" ? { worker_exit_code: r.exit.code } : {}),
    ...(stderrExcerpt !== undefined ? { stderr_excerpt: stderrExcerpt } : {}),
    // Lost/healed grants name their slot and reason; healthy spawns omit the field.
    ...(r.lostGrants?.length
      ? {
          lost_grants: r.lostGrants.map((g) =>
            g.state === "displaced" ? `${g.relFrom}: displaced to ${g.displacedTo}` : `${g.relFrom}: ${g.reason ?? "failed"}`,
          ),
        }
      : {}),
    // Omitted whenever the boundary applied — present only when a worker ran on ambient credentials.
    ...(r.credentialHelperUnwired ? { credential_helper_unwired: r.credentialHelperUnwired } : {}),
    ...(r.egressUnenforced ? { egress_unenforced: r.egressUnenforced } : {}),
    ...(r.provider ? { provider: r.provider } : {}),
    ...(r.continuation ? { continuation: r.continuation } : {}),
    model: r.model,
    ...(r.routedModel ? { routed_model: r.routedModel } : {}),
    ...(r.modelHealthState ? { model_health_state: r.modelHealthState } : {}),
    ...(r.modelHealthSource ? { model_health_source: r.modelHealthSource } : {}),
    ...(r.selectionAssignmentId ? { selection_assignment_id: r.selectionAssignmentId } : {}),
    // Always present, null if unreportable. See WorkerResult.servedModel (W1-T2572).
    served_model: r.servedModel ?? null,
    ...(r.servedModel == null
      ? { served_model_reason: r.servedModelReason ?? "the provider reported no served model for this call" }
      : {}),
    effort: r.effort,
    ...(r.requestEfforts === undefined ? {} : { request_efforts: r.requestEfforts }),
    tokens: r.tokens,
    ...(r.tokenUsageState === undefined ? {} : { token_usage_state: r.tokenUsageState }),
    ...cacheTokenLedgerFields(r.tokens),
    total_cost_usd: r.costUsd,
    // W1-T5629: beside the billed figure, never in it — budgets and spend series keep reading `total_cost_usd`.
    ...(r.notionalCostUsd === undefined ? {} : { notional_cost_usd: r.notionalCostUsd }),
    billing_mode: r.provider === "cash" ? "api" : billingMode(r.childEnvKeys),
    max_turns: r.maxTurns,
    ...(r.numTurnsAbsent ? { num_turns_absent: true as const } : {}),
    // Verbatim WorkerResult.accountLabel NAME, never a credential; undefined if unresolved (W1-T268).
    account_label: r.accountLabel,
    // Refusal outranks subtype: the SDK writes success before throwing (W1-T2564).
    verdict: r.usageRefusal ? "usage_refused" : r.isError ? r.subtype : "success",
    ...(r.usageRefusal
      ? {
          usage_refused: true,
          usage_refusal_matched: r.usageRefusal.matched,
          ...(r.usageRefusal.resetsAtText === undefined ? {} : { usage_resets_at_text: r.usageRefusal.resetsAtText }),
          ...(r.usageRefusal.resetsAtMs === undefined
            ? {}
            : { usage_resets_at: new Date(r.usageRefusal.resetsAtMs).toISOString() }),
        }
      : {}),
    quality_suspect: r.qualitySuspect,
    compaction_events: r.compactionEvents,
    // Fixture defaults only; collectWorkerResult populates both explicitly (W1-T2245).
    compaction_configured: r.compactionConfigured ?? false,
    compaction_failures: r.compactionFailures ?? [],
    // Mirror workerDurationMs; unspawned fixtures omit it rather than guessing 0 (W1-T477).
    worker_duration_ms: r.workerDurationMs,
    // Omit unobserved safeguard/stop keys; a refusal without a category records null.
    ...(r.safeguardRefusal
      ? {
          safeguard_refusal_category: r.safeguardRefusal.category,
          safeguard_refusal_retried: r.safeguardRefusal.retried,
          safeguard_refusal_original_model: r.safeguardRefusal.originalModel,
          ...(r.safeguardRefusal.fallbackModel === undefined ? {} : { safeguard_refusal_fallback_model: r.safeguardRefusal.fallbackModel }),
        }
      : {}),
    ...(r.finalStopReason === undefined ? {} : { final_stop_reason: r.finalStopReason }),
    ...(r.windowConsumption
      ? {
          window_consumption: {
            provider: r.windowConsumption.provider,
            percent_consumed: r.windowConsumption.percentConsumed,
            ...(r.windowConsumption.windowName ? { window: r.windowConsumption.windowName } : {}),
            ...(r.windowConsumption.resetsAt !== undefined ? { resets_at: r.windowConsumption.resetsAt } : {}),
            ...(r.windowConsumption.reason ? { reason: r.windowConsumption.reason } : {}),
          },
        }
      : {}),
    // Missing-table fallback marker distinguishes it from table-served spawns (W1-T3097 design (iv)).
    ...(r.codexCapabilityFallback
      ? {
          codex_capability_fallback: {
            reason: r.codexCapabilityFallback.reason,
            ...(r.codexCapabilityFallback.requestedModel ? { requested_model: r.codexCapabilityFallback.requestedModel } : {}),
            capability_used: r.codexCapabilityFallback.capabilityUsed,
            candidates: r.codexCapabilityFallback.candidates,
            searched_paths: r.codexCapabilityFallback.searchedPaths,
          },
        }
      : {}),
  };
}

/** Projection of WorkerHomeReapResult; not a ledger row, since no deciding reader uses it (W1-T2441). */
export function workerHomeReapLogFields(
  result: WorkerHomeReapResult,
  spawn: { runId?: string; taskId?: string },
): Record<string, unknown> {
  return {
    step: "worker_home_reap",
    reaped: result.reaped,
    target: result.target,
    reason: result.reason,
    run_id: spawn.runId,
    task_id: spawn.taskId,
  };
}

/** Default {@link SpawnWorkerArgs.logHomeReap} sink: one JSON line to stderr. */
function defaultLogHomeReap(result: WorkerHomeReapResult, spawn: { runId?: string; taskId?: string }): void {
  console.error(JSON.stringify(workerHomeReapLogFields(result, spawn)));
}

/** Logs keychain headroom on every Darwin provisioning call (W1-T2518). */
export function workerKeychainHeadroomLogFields(
  summary: WorkerKeychainSummary,
  expectedRunMs: number | undefined,
  spawn: { runId?: string; taskId?: string },
): Record<string, unknown> {
  return {
    step: "worker_keychain_headroom",
    observed_headroom_ms: summary.observedHeadroomMs,
    expected_run_ms: expectedRunMs,
    provision_reason: summary.reason,
    run_id: spawn.runId,
    task_id: spawn.taskId,
  };
}

/** Default {@link SpawnWorkerArgs.logKeychainHeadroom} sink: one JSON line to stderr. */
function defaultLogKeychainHeadroom(
  summary: WorkerKeychainSummary,
  expectedRunMs: number | undefined,
  spawn: { runId?: string; taskId?: string },
): void {
  console.error(JSON.stringify(workerKeychainHeadroomLogFields(summary, expectedRunMs, spawn)));
}

/** W1-T6252: report a provisioned or healed shared credential store on stderr. */
function logClaudeCredentialSeed(event: ClaudeCredentialSeedEvent): void {
  console.error(JSON.stringify({ event: `worker.credential_${event.kind}`, store: event.store, prior_verdict: event.priorVerdict }));
}

// ── Toolchain resolution ──────────────────────────────────────────────────
//
// TRAP: disk-cached config.claudeBin goes stale after auto-update (W1-T113; MASTER-PLAN Field Finding 12).

/** Operator escape hatch: an explicit path always wins over PATH/the table. */
export const CLAUDE_BIN_ENV_OVERRIDE = "REMUDERO_CLAUDE_BIN";

/** Data-only install location: undefined means inapplicable; resolved paths must exist AND run (W1-T113). */
export interface ClaudeExecutableCandidate {
  /** Short label carried into the refusal reason and the boot log. */
  label: string;
  resolve: (env: NodeJS.ProcessEnv, home: string) => string | undefined;
}

/** First runnable install wins: the native `~/.local/bin/claude` launcher or the npm-global prefix. */
export const CLAUDE_EXECUTABLE_LOCATIONS: ClaudeExecutableCandidate[] = [
  { label: "npm-global", resolve: (_env, home) => join(home, ".npm-global", "bin", "claude") },
  { label: "native-installer (~/.local/bin)", resolve: (_env, home) => join(home, ".local", "bin", "claude") },
];

/** --version failure: errno/exit code and truncated first stderr line only, never child env (W1-T442, W1-T901). */
export interface CanExecuteFailure {
  code?: string;
  message?: string;
}

/** One resolution attempt, kept for the refusal reason (W1-T901). */
export interface SearchedClaudeCandidate {
  label: string;
  path: string;
  existed: boolean;
  ran: boolean;
  cause?: CanExecuteFailure;
}

/** Refusal detail for a missing, non-executable or crashing candidate (W1-T901, W1-T113). */
function describeSearched(s: SearchedClaudeCandidate): string {
  if (!s.existed) return "missing";
  if (s.ran) return "ok";
  const parts = [s.cause?.code, s.cause?.message].filter((p): p is string => !!p);
  return parts.length ? `exists, --version failed (${parts.join(": ")})` : "exists, --version failed";
}

/** Infrastructure refusal (W1-T91). The string `reasonClass` lets daemon.ts classify it without importing the class. */
export class ClaudeToolchainBlockedError extends Error {
  readonly reasonClass = "blocked_toolchain" as const;
  readonly searched: SearchedClaudeCandidate[];
  constructor(searched: SearchedClaudeCandidate[]) {
    const detail = searched.length
      ? searched.map((s) => `${s.label}=${s.path} (${describeSearched(s)})`).join("; ")
      : "(no candidates configured)";
    super(`claude executable not found or not runnable — searched: ${detail}`);
    this.name = "ClaudeToolchainBlockedError";
    this.searched = searched;
  }
}

/** Per-process memo; later spawnWorker calls reuse createClaudeExecutableCache's resolved answer. */
export interface ClaudeExecutableCache {
  resolved?: string;
}

export function createClaudeExecutableCache(): ClaudeExecutableCache {
  return {};
}

/** Injectable seams for `resolveClaudeExecutable`; production uses the live filesystem, PATH and subprocess. */
export interface ResolveClaudeExecutableDeps {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
  /** A LIVE `which claude` lookup, avoiding config.ts's stale disk-cached `resolveClaudeBin`. */
  which?: () => string | undefined;
  /** --version probe: true on success; false or CanExecuteFailure on failure (W1-T901). */
  canExecute?: (path: string) => boolean | CanExecuteFailure;
  /** The candidate table — DATA, defaults to `CLAUDE_EXECUTABLE_LOCATIONS`. */
  locations?: ClaudeExecutableCandidate[];
}

function defaultWhich(): string | undefined {
  try {
    const out = execFileSync("which", ["claude"], { encoding: "utf8" }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/** Cap on the captured stderr excerpt (W1-T901 design (iii)) — a diagnosis needs a first line, not a dump. */
const CAN_EXECUTE_FAILURE_MESSAGE_MAX = 200;

/** Avoid `.cmd` and `process.env` so argv and the child environment stay out of the diagnostic (W1-T442). */
function describeExecFailure(err: unknown): CanExecuteFailure {
  const e = err as (NodeJS.ErrnoException & { stderr?: Buffer | string | null }) | undefined;
  const code = typeof e?.code === "string" ? e.code : undefined;
  const stderrText = e?.stderr ? e.stderr.toString() : "";
  const firstLine = stderrText.split("\n").find((line) => line.trim().length > 0)?.trim();
  const message = firstLine ? firstLine.slice(0, CAN_EXECUTE_FAILURE_MESSAGE_MAX) : undefined;
  return { code, message };
}

function defaultCanExecute(path: string): boolean | CanExecuteFailure {
  try {
    // Pipe only stderr, bounded, so a crashing binary's first line is capturable.
    execFileSync(path, ["--version"], { stdio: ["ignore", "ignore", "pipe"] });
    return true;
  } catch (err) {
    return describeExecFailure(err);
  }
}

/** Probe override, live PATH, then known locations, caching the first runnable path (W1-T113). */
export function resolveClaudeExecutable(cache: ClaudeExecutableCache, deps: ResolveClaudeExecutableDeps = {}): string {
  if (cache.resolved) return cache.resolved;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const exists = deps.exists ?? existsSync;
  const which = deps.which ?? defaultWhich;
  const canExecute = deps.canExecute ?? defaultCanExecute;
  const locations = deps.locations ?? CLAUDE_EXECUTABLE_LOCATIONS;

  // Resolve each lazy candidate only after all earlier rows failed, including PATH's subprocess.
  const candidates: ClaudeExecutableCandidate[] = [
    { label: `env:${CLAUDE_BIN_ENV_OVERRIDE}`, resolve: (e) => e[CLAUDE_BIN_ENV_OVERRIDE] },
    { label: "PATH", resolve: () => which() },
    ...locations,
  ];

  const searched: SearchedClaudeCandidate[] = [];
  for (const candidate of candidates) {
    const path = candidate.resolve(env, home);
    if (!path) continue;
    const existed = exists(path);
    // Probe existing candidates only; only they can carry a cause (W1-T113, W1-T901).
    const probe = existed ? canExecute(path) : false;
    const ran = probe === true;
    const cause = existed && !ran && typeof probe === "object" ? probe : undefined;
    searched.push({ label: candidate.label, path, existed, ran, cause });
    if (ran) {
      cache.resolved = path;
      return path;
    }
  }

  throw new ClaudeToolchainBlockedError(searched);
}

/** Shared spawnWorker cache; daemon boot logs the same answer without resolving separately (W1-T113). */
export const claudeExecutableCache: ClaudeExecutableCache = createClaudeExecutableCache();

/** Pure macOS grants: fresh claudeBin plus /usr/bin/security (W1-T113). */
export function workerKeychainGrantApps(claudeBin: string): string[] {
  return [claudeBin, "/usr/bin/security"];
}

/** Read the account fresh to detect Anthropic account switches; the keychain acct does not change. Kept local to avoid
 * an import cycle (W1-T265). */
export function resolveActiveAccountId(path: string = join(homedir(), ".claude.json")): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      oauthAccount?: { accountUuid?: unknown; emailAddress?: unknown };
    };
    const uuid = parsed.oauthAccount?.accountUuid;
    if (typeof uuid === "string" && uuid !== "") return uuid;
    const email = parsed.oauthAccount?.emailAddress;
    return typeof email === "string" && email !== "" ? email : undefined;
  } catch {
    return undefined;
  }
}

/** Invariant: MUST equal account-usage.ts's `USAGE_PROJECTION_REL`; duplicated to avoid a cycle, and a test pins
 * equality (W1-T2516). */
export const WORKER_USAGE_PROJECTION_REL = join("state", "account-usage-projection.json");

/** Persist cachedUsageUtilization before HOME reaping, atomically and failing silently (W1-T2516). */
export function captureWorkerUsageProjection(
  root: string,
  workerHome: string,
  fsImpl: {
    readFileSync: typeof readFileSync;
    writeFileSync: typeof writeFileSync;
    mkdirSync: typeof mkdirSync;
    renameSync: typeof renameSync;
  } = { readFileSync, writeFileSync, mkdirSync, renameSync },
): boolean {
  try {
    const raw = fsImpl.readFileSync(join(workerHome, CLAUDE_CONFIG_REL), "utf8");
    const parsed = JSON.parse(raw) as {
      cachedUsageUtilization?: {
        accountUuid?: unknown;
        fetchedAtMs?: unknown;
        utilization?: {
          five_hour?: { utilization?: unknown; resets_at?: unknown } | null;
          seven_day?: { utilization?: unknown; resets_at?: unknown } | null;
        };
      };
    };
    const cache = parsed.cachedUsageUtilization;
    if (typeof cache?.fetchedAtMs !== "number" || !Number.isFinite(cache.fetchedAtMs)) return false;

    const window = (w: { utilization?: unknown; resets_at?: unknown } | null | undefined) => {
      if (!w) return undefined;
      const out: { percentUsed?: number; resetsAt?: string } = {};
      if (typeof w.utilization === "number" && Number.isFinite(w.utilization)) out.percentUsed = w.utilization;
      if (typeof w.resets_at === "string" && w.resets_at !== "") out.resetsAt = w.resets_at;
      return out.percentUsed === undefined && out.resetsAt === undefined ? undefined : out;
    };

    const projection: Record<string, unknown> = { cacheFetchedAtMs: cache.fetchedAtMs };
    if (typeof cache.accountUuid === "string" && cache.accountUuid !== "") projection.cacheUuid = cache.accountUuid;
    const fiveHour = window(cache.utilization?.five_hour);
    if (fiveHour) projection.fiveHour = fiveHour;
    const sevenDay = window(cache.utilization?.seven_day);
    if (sevenDay) projection.sevenDay = sevenDay;

    const target = join(root, WORKER_USAGE_PROJECTION_REL);
    fsImpl.mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    fsImpl.writeFileSync(tmp, JSON.stringify(projection));
    fsImpl.renameSync(tmp, target);
    return true;
  } catch {
    return false; // best-effort — never blocks or fails a spawn's teardown
  }
}

export type WorkerEgressMode = "observe" | "enforce" | "off";

/** The operator's egress ruling (2026-10-02): observe until the broker has run clean, then enforce. */
export function workerEgressMode(raw: string | undefined): WorkerEgressMode {
  return raw === "enforce" || raw === "off" ? raw : "observe";
}

/** W1-T11075: judge shadow trial; its single model pins the mount's declared deployment. */
export const JUDGE_SHADOW_TRIAL_ID = "judge-shadow";

export interface SpawnWorkerArgs {
  /** Staged/default off. Requires a fresh explicit Claude spawn and a repository-only toolkit. */
  mcpIsolation?: WorkerMcpIsolation;
  cwd: string;
  permissionMode: PermissionMode;
  /** Path to the worker settings file (permissions + hooks + sandbox). */
  settingsFile: string;
  /** W1-T1289: egress mode defaults to worker-egress env, else observe. Enforce refuses on broker failure; off skips it. */
  egress?: {
    mode?: WorkerEgressMode;
    checkVersion?: (bin: string) => string;
    startProxy?: (policy: unknown) => Promise<WorkerEgressProxy>;
  };
  /** The class the host memory ledger records (W1-T7093). Omitted: derived, or recorded as "unclassified". */
  workerClass?: WorkerClass;
  /** Test seam for the counterfactual host-memory verdict (W1-T7094). Omitted: the process-installed sink and real reads. */
  memoryShadow?: Partial<AdmissionPorts>;
  /** W1-T11336: admission seam for proving a newly held start releases its reservation. */
  admitWorkerMemory?: typeof awaitMemoryAdmission;
  /** Apply fix-lane STOP/PAUSE admission when a dispatch wrapper supplies the worker's memory class. */
  checkFixFleetHold?: boolean;
  /** W1-T11336: read the STOP/PAUSE hold at the in-process fix spawn boundary. Production reads fleet-control state. */
  readWorkerAdmissionHold?: typeof workerAdmissionHold;
  /** Observe a fix spawn withheld by a fresh fleet hold; omitted, the row is written to stderr. */
  logWorkerSpawnWithheld?: (row: Record<string, unknown>) => void;
  /** W1-T20385: green pull requests that waited for a review when this build was let in; undefined when nobody could tell. */
  reviewsWaiting?: number;
  /** W1-T20593: the provider that wrote the draft this build finishes, asked before the capability preference
   * (draft-trial.ts). */
  draftProvider?: WorkerProviderId;
  /** Enables the implement lane's read-only rule lookup, with a ledger sink for every call. */
  ruleLookup?: {
    onPulled: WorkerRulePulledSink;
    learningLookup?: WorkerLearningLookup;
  };
  /** SDK disallowedTools hides tools, which settings deny may not under bypassPermissions. Every spawn adds connector
   * denies (W1-T9489). */
  disallowedTools?: readonly string[];
  /** W1-T15434: worktree directories `Write` is limited to on Claude and cash spawns; absent adds no limit. */
  writeScope?: readonly string[];
  /** Models whose drafts already failed this proposal's lint; context fit still applies first. */
  avoidModels?: readonly string[];
  prompt: string;
  /** W1-T12152: hash the unfilled template and tool list for the prompt revision; exclude task text and secrets. */
  promptTemplate?: string;
  /** Render the lane contract after routing; absent preserves the supplied prompt. */
  promptFor?: (route: { provider: WorkerProviderId; harnessOwnsGit: boolean }) => string;
  /** Resume an existing session (auto-choose round-trip, fix rounds). */
  resumeSessionId?: string;
  forkSession?: true;
  /** W1-T10164: identity comes from the prior result. contextPrompt is self-contained context for a provider that cannot
   * resume. */
  continuation?: { provider?: WorkerProviderId; contextPrompt: string };
  /** Extra env vars merged into the allowlisted child env (never ANTHROPIC_*). */
  env?: Record<string, string>;
  model?: string;
  /** Validated mount affinity bypasses the capacity auction. Pay-per-token routes have no subscription window. */
  mountProvider?: WorkerProviderId;
  /** Providers to skip while an eligible alternative remains; else the route stands and names the unhonoured exclusion. */
  excludeProviders?: readonly WorkerProviderId[];
  /** W1-T16623 (operator 2026-12-11): the exclusion is the cross-lab reviewer's, which Codex credits may honour. */
  crossLabExclusion?: boolean;
  /** W1-T15449: the reviewed task's risk and the learned reviewers; only the disposable reviewer's auction reads them. */
  reviewerPreference?: ReviewerRiskPreference;
  modelTrial?: ModelTrialAssignment;
  codexTrial?: ModelTrialAssignment; // the Codex model trial's assignment, set by the router whichever provider serves
  /** W1-T3692: only the no-subscription-headroom fallback selects dailyCapUsd.squeezed; mount-affinity cash must not. */
  cashSqueezed?: boolean;
  /** Only the blocked-subscription frontier fallback may select paid Foundry Opus. */
  cashOpusEmergency?: boolean;
  /** W1-T4785: only the blocked-subscription balanced fallback selects Foundry Sonnet, tried first. */
  cashSonnetEmergency?: boolean;
  /** Blocked-auction fallbacks retain their rule and subscription readings instead of claiming mount affinity. */
  routingFallback?: { rule: "cash-fallback" | "cash-opus-fallback" | "cash-sonnet-fallback" | "overflow-fallback"; capacities: ProviderCapacity[];
    /** W1-T14200: the blocked auction's own clock and reset curve, so the fallback's record judges as it did. */
    headroomTiming?: ProviderHeadroomTiming };
  /** W1-T13672: set only on a deferred cash-mount spawn's auction re-entry; a blocked auction returns it to its cash
   * route. */
  cashDeferred?: CashAdmissionDecision;
  /** A known-answer review measures this one cash deployment only; the daily cash limit still holds. */
  cashPinnedDeployment?: string;
  /** The cash-simple trial's decision for this run; the cash arm also restricts the cash ladder. */
  routingTrial?: { id: string; arm: string; reason: string; models?: readonly string[] };
  /** Reasoning effort (mount-resolved, §9): 'low'|'medium'|'high'|'xhigh'|'max'. */
  effort?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  config?: Config;
  /** Fix rounds may try a lower Codex tier while keeping the mount's Claude model and fallback. */
  economyFirst?: {
    codexCapability: CodexModelTier;
    /** The lane asking (W1-T14549); absent reads as a fix round, as before. */
    reason?: EconomyFirstReason;
    onDecision?: (reason: "economy-first" | "no-codex-capacity" | "operator-preference") => void;
  };
  /** Capacity-reader seams for provider-routing tests; production reads both subscriptions live. */
  providerRouting?: {
    modelTrials?: () => readonly ModelTrial[];
    codexModelTrials?: () => readonly ModelTrial[];
    readClaudeHealth?: () => Promise<ClaudeModelHealthReading>;
    readClaude?: (request?: Pick<ClaudeCapacityDeps, "forceRefresh">) => Promise<ProviderCapacity>;
    readCodex?: (
      config: Config,
      request: Pick<CodexCapacityDeps, "requestedModel" | "requestedEffort" | "forceRefresh" | "selectedModel" |
        "preferredModel" | "reservePercent" | "capabilities" | "codexCapability" | "economyReason" | "headroomTiming" |
        "taskId" | "preferenceSource">,
    ) => Promise<ProviderCapacity>;
    /** Test seam for the selected Codex spawn; production uses the real contained CLI adapter. */
    spawnCodex?: (
      // W1-T2800: require redirected workerHome explicitly for real and test spawns; never infer it from env ordering.
      args: SpawnWorkerArgs & { workerHome: string; zdotdir?: string; fixtureSpawn?: boolean },
      config: Config,
      selection?: Pick<ProviderCapacity, "model" | "effort">,
    ) => Promise<WorkerResult>;
    /** Test seam for the contained Azure adapter; production reads the daemon-only API key, never in worker env. */
    spawnOpenWeight?: (
      args: Omit<SpawnWorkerArgs, "env"> & { workerEnv?: Record<string, string>; workerHome: string; zdotdir?: string },
      config: Config,
      selection: { model: string; effort: string },
    ) => Promise<WorkerResult>;
    /** Test seam: the auction's drawn value in [0, 1), in place of the seeded draw (W1-T4617). */
    draw?: number;
    /**
     * W1-T5535: the fix rung's learned acceptance arms, set ONLY by `runFixRung`. Ignored in a live routing experiment.
     */
    learnedArms?: FixLearnedArms;
    /** Best-effort durable projection for the console; never allowed to change spawn outcome. */
    writeStatus?: typeof writeProviderRoutingStatus;
    now?: () => number;
    /** Test seam (W1-T14200): the reset curve in place of plan/policy.yaml's `headroom.curve`. */
    loadHeadroomPolicy?: () => HeadroomPolicy;
  };
  /** Restrict built-in tools; `sandboxIntent` marks the disposable reviewer, the only user of `sandboxReadRoots`. */
  tools?: string[];
  /** Cash tools for a blocked auction (W1-T3692); declare only when the prompt gives git to the harness. */
  cashTools?: readonly string[];
  /** The task's own `files:`, for a provider whose adapter commits the writer's edits (W1-T18810). */
  declaredFiles?: readonly string[];
  /** W1-T19748: the prompt carries one line that says where the rules are, in place of the list. Codex then loads no project file. */
  rulesByPointer?: true;
  sandboxIntent?: "disposable-review";
  sandboxReadRoots?: string[];
  /** The containment probe's target, READ-ONLY for a private-registry Claude worker so an outside write meets a real OS
   * refusal. */
  probeReadOnlyDir?: string;
  /** Override the toolchain-resolution cache and seams; omitted uses the shared `claudeExecutableCache` (W1-T113). */
  claudeExecutable?: { cache?: ClaudeExecutableCache; deps?: ResolveClaudeExecutableDeps };
  /** Override the darwin keychain gate and seams, so tests can drive it off macOS (W1-T113). */
  keychain?: {
    platform?: NodeJS.Platform;
    runner?: SecurityRunner;
    exists?: (path: string) => boolean;
    /** Reader for the non-darwin credential file; omitted reads the real file. */
    readCredentialFile?: (path: string) => string;
    /** The active account NAME for this spawn, so an account switch re-provisions. Omitted resolves via {@link
     * resolveActiveAccountId} (W1-T265). */
    accountId?: string;
    /**
     * Forces re-provisioning after an expiry-named preflight death. NOT YET WIRED to any containment token (W1-T293).
     */
    priorSpawnCredentialExpired?: boolean;
    /**
     * The dispatcher's run-length estimate for `ensureWorkerKeychain`, which may refuse `credential-too-short-for-run`
     * (W1-T2518). Appended LAST.
     */
    expectedRunMs?: number;
    /**
     * W1-T15917: the setup token. With this seam and no value there is none; without the seam the env token is used.
     */
    envToken?: string;
  };
  /** Attribution env markers, inherited by descendants so the orphan sweep can attribute survivors (W1-T117). */
  runId?: string;
  /** Internal coding-canary identity; never included in the worker prompt. */
  canaryAttemptId?: string;
  /** Internal worker-spawn identity, assigned by spawnWorker before the reducer runs. */
  workerSpawnAttemptId?: string;
  taskId?: string;
  /** Synchronous durable sink for the pre-execution assignment; its failure never changes routing or billing. */
  onSelectionAssignment?: (assignment: WorkerSelectionAssignment) => void;
  /** W1-T19981: Bash command time limits, read after {@link onSelectionAssignment}. Not part of `env`, which replaces
   * the daemon's environment. */
  shellCommandLimitMs?: () => number | undefined;
  /** Called with the chosen shell-backed provider before its home or process exists; a throw refuses the start. */
  assertProviderProven?: (provider: "claude" | "codex", model?: string) => void;
  draftRouting?: {
    lane: string;
    proposalId: string;
    log: (step: string, extra?: Record<string, unknown>) => void;
    evaluate: (result: WorkerResult) => { clean: boolean; contractFailed: boolean };
    /** W1-T13185: the lane's stats, read off the daemon loop: a batch's loaded snapshot, or an awaited slice read. */
    readStats: () => DraftStats | Promise<DraftStats>;
    random?: () => number;
    cashFit?: (input: Omit<CashDraftFitInput, "expectedRequests">) => CashDraftFit;
    paidCashDeployments?: readonly string[];
    cashAvoidModels?: readonly string[];
    subscriptionRetry?: boolean;
  };
  /**
   * A departing cash-ladder rung or fallback selection; not proof of invocation, and a sink failure never changes flow.
   */
  onModelFallbackAttempt?: (attempt: {
    selectionAssignmentId?: string;
    model: string;
    reason: "deployment-absent" | "unsupported-response-format" | "draft-contract" | "cash-sonnet-refused" | "capacity_shortfall" | "cash-draft-fit";
    result?: WorkerResult;
  }) => void;
  /** Override the process-group spawn and teardown so containment is testable (W1-T117). */
  containment?: {
    spawn?: (
      opts: ContainedSpawnOptions,
      onStderr?: StderrSink,
      onSpawnError?: (err: NodeJS.ErrnoException) => void,
    ) => ContainedProcess;
    teardown?: (pgid: number) => void;
  };
  /**
   * Sink for the spawn's async 'error' event, the only place the errno appears. A callback, because a holder would race
   * (W1-T442).
   */
  onSpawnError?: (err: NodeJS.ErrnoException) => void;
  /** Receives the worker's ROOT pid for the quiet-worker watchdog (W1-T7807). Must not throw. */
  onWorkerPid?: (pid: number) => void;
  /** Override the SDK's `query()` so tests can run without a real binary (W1-T117). */
  queryFn?: typeof query;
  /** Forwarded to {@link collectWorkerResult}'s `streamObserver`; run-task.ts wires the real one (W1-T942). */
  streamObserver?: WorkerStreamObserver;
  /** W1-T14037: a reviewer spawn's recorded proof commands; its tool lineage then kinds each command call. Omitted: unchanged. */
  reviewer?: WorkerToolLineageOptions["reviewer"];
  /**
   * THE CLOCK BOUND. Omitted builds no `AbortController`. {@link createWorkerClockBoundWatchdog} aborts after `boundMs`
   * of stream silence, never total age, and `spawnWorker` throws {@link WorkerAbandonedError} (W1-T1045).
   */
  clockBound?: { boundMs: number; now?: () => number; pollMs?: number };
  /** W1-T5659: a caller's cancel, chained into the same `options.abortController` as the clock bound. */
  signal?: AbortSignal;
  memoryAdmissionSinceMs?: number;
  memoryRankAs?: WorkerClass;
  /** W1-T18116: the lane this call works for. The memory line's rows name it; it decides nothing. */
  memoryLane?: string;
  onMemoryAdmissionEnd?: () => void;
  /** Observes the per-spawn home reap on every exit path. INSTRUMENTATION ONLY, never throws (W1-T2441). */
  logHomeReap?: (result: WorkerHomeReapResult, spawn: { runId?: string; taskId?: string }) => void;
  /** Sink for the darwin {@link WorkerKeychainSummary}; omitted logs {@link defaultLogKeychainHeadroom} (W1-T2518). */
  logKeychainHeadroom?: (
    summary: WorkerKeychainSummary,
    expectedRunMs: number | undefined,
    spawn: { runId?: string; taskId?: string },
  ) => void;
  /**
   * W1-T2699: the daemon-held secret boundary. Model fields swap `CLAUDE_CODE_OAUTH_TOKEN` for a sentinel;
   * `credentialHelperSocketPath` wires git. The daemon passes the git half ALONE.
   */
  secretBoundary?: SecretBoundaryHandles;
}

/** Pure inbox draft spawn boundary; registry observation and lint evaluation belong to the caller. */
export function buildInboxDraftWorkerArgs(args: {
  cwd: string;
  settingsFile: string;
  prompt: string;
  mount: Mount;
  config: Config;
  disallowedTools: readonly string[];
  avoidModels?: readonly string[];
  maxBudgetUsd: number;
  tools: string[];
}): SpawnWorkerArgs {
  return {
    cwd: args.cwd,
    permissionMode: "bypassPermissions",
    settingsFile: args.settingsFile,
    model: args.mount.model,
    mountProvider: args.mount.provider,
    effort: args.mount.effort,
    maxTurns: args.mount.maxTurns,
    disallowedTools: args.disallowedTools,
    maxBudgetUsd: args.maxBudgetUsd,
    config: args.config,
    prompt: args.prompt,
    avoidModels: args.avoidModels,
    tools: args.tools,
  };
}

/** W1-T3573, PRIMARY CONTROL (test/bound-kind-declared.test.ts): keep review and manual out of the implement spawn's
 * unrestricted default; AskUserQuestion, Agent and Monitor are unsafe unattended. */
export const GENERIC_ROUTE_TOOL_BOUNDS = {
  review: ["Read", "Write", "Edit", "Grep", "Glob", "Bash", "WebSearch", "WebFetch"],
  manual: ["Read", "Write", "Edit", "Grep", "Glob", "Bash", "WebSearch", "WebFetch"],
} as const satisfies Record<string, readonly string[]>;

export type GenericRouteLane = keyof typeof GENERIC_ROUTE_TOOL_BOUNDS;

/**
 * PRIMARY CONTROL (W1-T3616, W1-T1266; test/bound-kind-declared.test.ts): missing lanes inherit unrestricted tools, so
 * bounds derive from lane prompts. "ROUTE NOTHING HERE". W1-T3656 pairs Claude Bash with openweight RunCheck; TRAP:
 * openWeightTools throws on Bash, and the guard must redden if Claude loses Bash.
 */
export const DISPATCH_LANE_TOOL_BOUNDS = {
  recon: { claude: ["Read", "Grep", "Glob", "Bash"], openweight: ["Read", "Grep", "Glob", "RunCheck"] },
  diagnose: { claude: ["Read", "Grep", "Glob", "Bash"], openweight: ["Read", "Grep", "Glob", "RunCheck"] },
  // W1-T19047: Claude and cash both limit Write to DISPATCH_LANE_WRITE_SCOPES.
  retro: { claude: ["Read", "Grep", "Glob", "Edit", "Write", "Bash"], openweight: ["Read", "Grep", "Glob", "Edit", "Write", "RunCheck"] },
  // Acceptance reviewer (runReview). Claude mirrors SPECIALIST_TOOLS, pinned by
  // test/the-review-lane-diverts-to-cash-under-a-squeeze.test.ts.
  review: { claude: ["Read", "Grep", "Glob", "Bash"], openweight: ["Read", "Grep", "Glob", "RunCheck"] },
  // alert_fix commits and pushes, which the check-runner cannot, so it stays Claude-only.
  alert_fix: { claude: FIX_WORKER_TOOLS },
} as const satisfies Record<string, { claude: readonly string[]; openweight?: readonly string[] }>;

/** W1-T3696: separate implement lists because Claude lacks RunCheck and cash refuses Bash. {@link harnessOwnsGitFor}
 * keeps forge verbs with the harness (W1-T3572). */
export const IMPLEMENT_CASH_TOOLS: readonly string[] = ["Read", "Write", "Edit", "Grep", "Glob", "RunCheck"];

/** W1-T3696: bound Claude implement like FIX_WORKER_TOOLS: npm/git/gh, no web or Task. FALSIFIER:
 * WorkerResult.permissionDenials; widen only after an observed denial. */
export const IMPLEMENT_CLAUDE_TOOLS: readonly string[] = ["Read", "Write", "Edit", "Grep", "Glob", "Bash"];

/** W1-T4094: the in-process rule tool, added to a declared bound only when a spawn carries `ruleLookup`. */
export const WORKER_RULE_TOOL_NAME = "mcp__knowledge__rule";

/** W1-T11159: how one `learnings#` request ended. Fixed vocabulary; `unselected` is a request outside the run's selection. */
export type WorkerRulePullOutcome = "delivered" | "unselected" | SelectedLearningUnavailable;

/** Nonsecret metadata beside a pull: the outcome and, for a selected learning, its store and a digest prefix. Never content. */
export interface WorkerRulePullMeta {
  outcome: WorkerRulePullOutcome;
  source?: string;
  revision?: string;
}

export type WorkerRulePulledSink = (id: string, status: "found" | "missing" | "error", meta?: WorkerRulePullMeta) => void;

/** `selected`, when present, serves only those handles; otherwise `allowedIds` gates the merged corpus. */
export interface WorkerLearningLookup {
  homes: LayeredLearningsHomes;
  allowedIds: readonly string[];
  selected?: readonly SelectedLearningHandle[];
}

function pulledStatusOf(outcome: WorkerRulePullOutcome): "found" | "missing" | "error" {
  return outcome === "delivered" ? "found" : outcome === "unreadable" ? "error" : "missing";
}

/** The tool's only checkout operations are reads; its ledger sink is supplied by the run. */
export function createWorkerRuleTool(
  cwd: string,
  onPulled: WorkerRulePulledSink,
  learningLookup?: WorkerLearningLookup,
) {
  const homes = learningLookup === undefined ? undefined : Object.freeze({ ...learningLookup.homes });
  const selected = learningLookup?.selected === undefined ? undefined : Object.freeze([...learningLookup.selected]);
  return tool(
    "rule",
    "Read a repository doctrine rule by stable id or headline phrase, or a learning's fact and evidence by learnings#id.",
    { query: z.string().trim().min(1).max(200) },
    async ({ query: requested }) => {
      if (selected !== undefined && homes !== undefined && requested.startsWith("learnings#")) {
        const slug = requested.slice("learnings#".length);
        const bound = selected.filter((handle) => handle.id === slug);
        if (bound.length === 0) {
          onPulled(requested, "missing", { outcome: "unselected" });
          return { isError: true, content: [{ type: "text" as const, text: `No rule matches "${requested}".` }] };
        }
        const handle = bound[0];
        const resolution = bound.length > 1 ? { status: "ambiguous" as const } : resolveSelectedLearning(handle, homes);
        const meta = { source: handle.source, revision: handle.payloadRevision.slice(0, 16) };
        if (resolution.status !== "delivered") {
          onPulled(requested, pulledStatusOf(resolution.status), { outcome: resolution.status, ...meta });
          return { isError: true, content: [{ type: "text" as const, text: `Learning "${requested}" is unavailable (${resolution.status}).` }] };
        }
        onPulled(`learnings#${slug}`, "found", { outcome: "delivered", ...meta });
        return { content: [{ type: "text" as const, text: [resolution.entry.fact, resolution.entry.evidence].filter(Boolean).join("\n\n") }] };
      }
      let found: ReturnType<typeof lookupWorkerRule>;
      try {
        found = lookupWorkerRule(
          requested,
          readFileSync(join(cwd, "CLAUDE.md"), "utf8"),
          (target) => readFileSync(join(cwd, target), "utf8"),
          requested.startsWith("learnings#")
            ? learningLookup === undefined
              ? loadLearningsCorpus(join(cwd, "learnings"))
              : learningLookup.allowedIds.includes(requested.slice("learnings#".length))
                ? loadLayeredLearnings(learningLookup.homes).entries
                : []
            : [],
        );
      } catch (error) {
        onPulled(requested, "error");
        return { isError: true, content: [{ type: "text" as const, text: `Rule lookup failed: ${String(error)}` }] };
      }
      onPulled(found?.id ?? requested, found === undefined ? "missing" : "found");
      return found === undefined
        ? { isError: true, content: [{ type: "text" as const, text: `No rule matches "${requested}".` }] }
        : { content: [{ type: "text" as const, text: found.text }] };
    },
    { annotations: { readOnlyHint: true, destructiveHint: false } },
  );
}

/** W1-T3696 step 2: cash implement gets bounded shell-less tools; other providers keep their surface, including unrestricted. */
export function implementToolBound(
  provider: string | undefined,
  fallback: readonly string[] | undefined,
): readonly string[] | undefined {
  if (canonicalWorkerProviderId(provider ?? "") === "cash") return IMPLEMENT_CASH_TOOLS;
  // Only the implement lane's `undefined` becomes the declared bound; `review`/`manual` keep their web-granting
  // `fallback`.
  return fallback ?? IMPLEMENT_CLAUDE_TOOLS;
}

export type DispatchLane = keyof typeof DISPATCH_LANE_TOOL_BOUNDS;

/** W1-T15434: the worktree directories a lane's `Write` is limited to. A lane absent here gets no write scope. */
export const DISPATCH_LANE_WRITE_SCOPES: Partial<Record<DispatchLane, readonly string[]>> = { retro: ["plan/proposals.d"] };

/** The spawn fields that carry a lane's write scope; empty for every other lane. */
export function dispatchLaneWriteFields(lane: DispatchLane): { writeScope?: readonly string[] } {
  const writeScope = DISPATCH_LANE_WRITE_SCOPES[lane];
  return writeScope === undefined ? {} : { writeScope };
}

export { writeScopeRefusal } from "./worker-provider.js";

/** The SDK `PreToolUse` gate for a write scope. A hook denial holds under `bypassPermissions`. */
function writeScopeHook(cwd: string, writeScope: readonly string[]): HookCallbackMatcher {
  return {
    matcher: "Write",
    hooks: [async (input) => {
      if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Write") return {};
      const reason = writeScopeRefusal(cwd, writeScope, (input.tool_input as { file_path?: unknown } | undefined)?.file_path);
      return reason === undefined ? {} : {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
      };
    }],
  };
}

/** W1-T3726: the cash surface offered to a blocked auction. TRAP: args.cashTools ?? args.tools gave recon/diagnose Bash,
 * which cash refuses. Unknown lanes throw. */
export function cashDivertToolsForLane(lane: string): readonly string[] | undefined {
  const byProvider = (DISPATCH_LANE_TOOL_BOUNDS as Record<string, Record<string, readonly string[] | undefined>>)[lane];
  if (byProvider === undefined) {
    throw new Error(
      `no declared tool bound for dispatch lane '${lane}' — refusing rather than silently offering no divert (W1-T3726)`,
    );
  }
  return byProvider.openweight;
}

/** Keeps the tested branch here, not at the uncovered recon/diagnose call sites in run-task.ts. */
export function cashDivertSpawnFields(lane: string): { cashTools?: readonly string[] } {
  const tools = cashDivertToolsForLane(lane);
  return tools === undefined ? {} : { cashTools: tools };
}

/** Adds the pinned deployment and the lane's cash tools; other providers add nothing. */
export function cashPinSpawnFields(lane: string, mount: { provider?: WorkerProviderId; model?: string }): Pick<SpawnWorkerArgs, "cashPinnedDeployment" | "tools"> {
  const tools = cashDivertToolsForLane(lane);
  return mount.provider !== "cash" || mount.model === undefined || tools === undefined ? {}
    : { cashPinnedDeployment: mount.model, tools: [...tools] };
}

/**
 * W1-T3692: judge cash eligibility on actual tools, since openWeightTools throws on unsupported ones. Undefined
 * inherits Bash, so it is never eligible, and the harness owns git only for declared shell-less bounds (W1-T3696).
 */
export function harnessOwnsGitFor(tools: readonly string[] | undefined): boolean {
  if (tools === undefined) return false;
  return !tools.includes("Bash");
}

function harnessOwnsGitForProvider(args: SpawnWorkerArgs, provider: WorkerProviderId): boolean {
  if (provider === "codex") return codexHarnessCommits(args);
  return harnessOwnsGitFor(provider === "cash" ? args.cashTools ?? args.tools : args.tools);
}

export function cashCanServeToolSurface(tools: readonly string[] | undefined): boolean {
  // Empty is declared, not absent: the risk and feedback judges need no exploration, and every([]) is true.
  if (tools === undefined) return false;
  return tools.every((tool) => OPENWEIGHT_FUNCTIONS[tool] !== undefined);
}

/** W1-T3692: the ledgered reason a blocked auction cannot divert to cash. Re-exported from config.ts to keep one rule
 * (W1-T3705). */
export { overflowFallbackRefusal };


export function cashFallbackRefusal(
  config: Config,
  tools: readonly string[] | undefined,
): string | undefined {
  if (config.workerProviders?.cashFallbackWhenBlocked !== true) {
    return "operator has not enabled workerProviders.cashFallbackWhenBlocked";
  }
  if (!enabledWorkerProviders(config).includes("cash")) return "cash is not an enabled worker provider";
  if (config.dailyCapUsd === undefined || config.dailyCapUsd === null) {
    return "dailyCapUsd is unset, so cash spend would be unbounded";
  }
  if (!cashCanServeToolSurface(tools)) {
    return `this spawn's tool surface is not implementable by cash (${tools ? tools.join(", ") : "unbounded"})`;
  }
  return undefined;
}

/** W1-T13672: trial pins, emergency spawns, routing fallbacks and a lane with no subscription to defer to keep cash first. */
function cashAdmissionApplies(args: SpawnWorkerArgs, routable: readonly WorkerProviderId[]): boolean {
  return args.routingTrial === undefined && args.routingFallback === undefined && args.cashOpusEmergency !== true &&
    args.cashSonnetEmergency !== true && args.cashDeferred === undefined && args.cashPinnedDeployment === undefined && routable.some((provider) => provider !== "cash");
}

/** Deferral when the cheapest holding candidate misses its share; an unreadable allowance keeps cash first. */
function cashDeferral(config: Config, args: SpawnWorkerArgs, candidates: readonly string[], prompt: string,
  draftStats: DraftStats | undefined): CashAdmissionDecision | undefined {
  const nowIso = fixedClock((args.providerRouting?.now ?? Date.now)()).iso();
  let decision: CashAdmissionDecision;
  try {
    const reading = readOpenWeightAllowance(config, { deployments: candidates, atIso: nowIso, squeezed: args.cashSqueezed === true });
    decision = cashAdmission({ candidates, reading, draftStats, promptBytes: Buffer.byteLength(prompt, "utf8"), nowIso });
  } catch (error) {
    console.error(JSON.stringify({ event: "worker.provider.cash_admission_unread", reason: String((error as Error).message).slice(0, 512) }));
    return undefined;
  }
  return decision.verdict === "defer" ? decision : undefined;
}

/** Refuse only when every candidate's first-request lower bound exceeds its observed room. */
export function cashAllowanceFallbackRefusal(config: Config, prompt: string, deployments: readonly string[], atIso: string): string | undefined {
  try {
    if (deployments.length === 0) throw new Error("no eligible cash deployment");
    const reading = readOpenWeightAllowance(config, { deployments, atIso, squeezed: true });
    const candidates = reading.deployments.map(row => ({ ...row, wantUsd: openWeightReservationUsd(row.deployment, Buffer.byteLength(prompt, "utf8")) }));
    if (candidates.some(row => row.remainingUsd >= row.wantUsd)) return undefined;
    const cheapest = candidates.reduce((a, b) => a.wantUsd <= b.wantUsd ? a : b);
    return `cash daily allowance exhausted until ${reading.resetAt}: committed $${cheapest.committedUsd.toFixed(6)} of $${cheapest.capUsd.toFixed(2)}, this spawn needs at least $${cheapest.wantUsd.toFixed(6)}`;
  } catch (error) {
    const reason = `cash allowance observation unavailable: ${String((error as Error).message).slice(0, 512)}`;
    return reason;
  }
}

export function cashSonnetAlternatives(prompt: string, config: Config, ctx: { runId?: string; taskId?: string }): string[] {
  hydrateCashCapacity(config);
  const estimatedTokens = openWeightEstimatedTokens(Buffer.byteLength(prompt, "utf8"));
  return ["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.1-sol"].filter((deployment) => {
    if (!openWeightDeploymentReady(deployment)) return false;
    const limitTokens = learnedCashLimit(deployment, cashDeploymentEndpoint(config, deployment));
    if (openWeightDeploymentHolds(deployment, estimatedTokens, limitTokens)) return true;
    if (limitTokens !== undefined && openWeightDeploymentHolds(deployment, estimatedTokens, Number.POSITIVE_INFINITY)) {
      recordCashCapacityShortfall(config, { reason: "capacity_shortfall", deployment, estimatedTokens, limitTokens }, ctx);
    }
    return false;
  });
}

/** Fail closed: an undeclared lane REFUSES rather than running unrestricted. */
export function resolveGenericRouteToolBound(lane: string): readonly string[] {
  if (lane === "review" || lane === "manual") return GENERIC_ROUTE_TOOL_BOUNDS[lane];
  throw new Error(
    `no declared tool bound for generic route '${lane}' — refusing rather than defaulting to unrestricted tools (W1-T3573)`,
  );
}

/** A separate fail-closed resolver, so a task.type typo cannot silently select a pipeline rung's bound. */
export function resolveDispatchLaneToolBound(lane: string, provider: string = "claude"): readonly string[] {
  const byProvider = (DISPATCH_LANE_TOOL_BOUNDS as Record<string, Record<string, readonly string[] | undefined>>)[lane];
  if (byProvider === undefined) {
    throw new Error(
      `no declared tool bound for dispatch lane '${lane}' — refusing rather than defaulting to unrestricted tools (W1-T3616)`,
    );
  }
  const bound = byProvider[provider];
  if (bound !== undefined) return bound;
  // Fail closed for ineligible providers (W1-T3656); a smaller list would silently narrow the surface (W1-T3616).
  throw new Error(
    `dispatch lane '${lane}' declares no tool bound for provider '${provider}' — refusing rather than ` +
      `borrowing another provider's list (W1-T3656). Declare one, or do not route this lane there.`,
  );
}

function selectionCandidateSnapshot(capacity: ProviderCapacity): WorkerSelectionAssignment["candidates"][number] {
  const decision = capacity.modelDecision;
  return {
    provider: capacity.provider,
    readable: capacity.readable,
    ...(capacity.model ? { model: capacity.model } : {}),
    ...(capacity.effort ? { effort: capacity.effort } : {}),
    windows: capacity.windows.slice(0, 8).map((window) => ({
      name: window.name,
      usedPercent: window.usedPercent,
      ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
    })),
    ...(decision
      ? {
          modelDecision: {
            requestedCapability: decision.requestedCapability,
            ...(decision.capabilityOverride ? { capabilityOverride: decision.capabilityOverride } : {}),
            requestedEffort: decision.requestedEffort,
            mappedCandidates: decision.mappedCandidates.slice(0, 12),
            ...(decision.refusedModels ? { refusedModels: decision.refusedModels.slice(0, 12) } : {}),
            ...(decision.selectedModel ? { selectedModel: decision.selectedModel } : {}),
            ...(decision.selectedEffort ? { selectedEffort: decision.selectedEffort } : {}),
            ...(decision.preferenceBypass ? { preferenceBypass: decision.preferenceBypass } : {}),
            ...(decision.capabilityFallbackReason ? { capabilityFallbackReason: decision.capabilityFallbackReason } : {}),
          },
        }
      : {}),
  };
}

/** The bounded decision record built before a provider call: assignment, never a served-model claim. */
export function workerSelectionAssignment(
  args: SpawnWorkerArgs,
  input: {
    provider: WorkerProviderId;
    model: string | undefined;
    effort: string | undefined;
    capacity?: ProviderCapacity;
    capacities?: ProviderCapacity[];
    mode: "claude-only" | "multi-provider" | "mount-affinity";
    selectionPath: "auction" | "mount-affinity";
    policy: {
      preference: ProviderRoutingPreference;
      reservePercent: number;
      provenance: "default" | "overridden";
    };
    exclusion_unhonoured?: { reason: "no-eligible-alternative"; excludedProviders: WorkerProviderId[] };
    selection?: ProviderSelection;
    preferenceBypass?: { provider: WorkerProviderId; reason: string };
    capabilityPreference?: RoutedCapabilityPreference;
    rolePreference?: { role: string; provider: WorkerProviderId };
    modelTrialPreference?: RoutedModelTrialPreference;
    /** Further models the provider's own ladder held in reserve (the cash walk's alternatives). */
    alternatives?: readonly string[];
    /** The capability tier the requested model resolves to; absent when no model was requested. */
    capability?: CodexModelTier;
    capabilities?: CapabilityLadder;
    /** W1-T14200: the auction's clock and reset curve, so `considered` records the eligibility it used. */
    headroomTiming?: ProviderHeadroomTiming;
    /** W1-T12150: the effort arm this assignment drew; its effort replaces the mount's. */
    effortExperiment?: EffortExperimentAssignment;
    pipelineValueShadow?: PipelineValueShadow;
  },
): WorkerSelectionAssignment {
  const selected = input.capacity;
  const model = input.model ?? selected?.model ?? args.model ?? DEFAULT_MODEL_LABEL;
  const recordedModel = input.provider === "claude" ? resolveClaudeModelAlias(model, input.capabilities) : model;
  const decision = routingDecision(args, recordedModel !== model ? { ...input, model: recordedModel } : input);
  const unit = experimentTaskIdentity(args.taskId);
  const experiment = decision.ab && unit ? experimentIntentionToTreat(decision.ab, unit, input.provider) : undefined;
  return {
    version: 1,
    id: randomUUID(),
    phase: "pre-execution",
    requested: {
      model: args.model ?? DEFAULT_MODEL_LABEL,
      effort: args.effort ?? DEFAULT_EFFORT_LABEL,
      maxTurns: args.maxTurns ?? null,
    },
    selected: {
      provider: input.provider,
      model: recordedModel,
      effort: input.effortExperiment?.assignedEffort ?? input.effort ?? selected?.effort ?? args.effort ?? DEFAULT_EFFORT_LABEL,
      ...(selected?.accountLabel ? { accountLabel: selected.accountLabel } : {}),
    },
    routing: {
      mode: input.mode,
      selectionPath: input.selectionPath,
      policy: {
        preference: input.policy.preference,
        reservePercent: input.policy.reservePercent,
        provenance: input.policy.provenance,
      },
      ...(args.excludeProviders?.length ? { excludeProviders: [...new Set(args.excludeProviders)] } : {}),
      ...(input.exclusion_unhonoured ? { exclusion_unhonoured: input.exclusion_unhonoured } : {}),
      ...(args.cashDeferred ? { cash_deferred: args.cashDeferred } : {}),
      ...(input.selection ? { tightestRemainingPercent: input.selection.tightestRemainingPercent } : {}),
      ...(input.selection?.allocationSharePercent !== undefined
        ? { allocationSharePercent: input.selection.allocationSharePercent }
        : {}),
      ...(input.selection?.resetAware ? { reset_aware: input.selection.resetAware } : {}),
      ...(input.preferenceBypass ? { preferenceBypass: input.preferenceBypass } : {}),
      ...(input.capabilityPreference ? { capabilityPreference: input.capabilityPreference } : {}),
      ...(input.rolePreference ? { rolePreference: input.rolePreference } : {}),
      decision,
      propensity: selectionPropensity({
        selected: input.provider,
        considered: (args.routingFallback?.capacities ?? input.capacities ?? []).map((capacity) => capacity.provider),
        selection: input.selection,
        unavailableReason: decision.rule.endsWith("-fallback") ? "no-eligible-candidates"
          : decision.rule === "cash-trial" ? "assigned-by-cash-trial" : undefined,
      }),
      ...(input.pipelineValueShadow ? { pipeline_value_shadow: input.pipelineValueShadow } : {}),
      ...(experiment ? { experiment } : {}),
      ...(input.effortExperiment ? { effort_experiment: input.effortExperiment } : {}),
      // Cash keeps one elsewhere, and the Claude trial's wins.
      ...(args.codexTrial ? { [input.provider === "codex" ? "model_trial" : "model_trial_elsewhere"]: args.codexTrial } : {}),
      ...(args.modelTrial ? { [input.provider === "claude" ? "model_trial" : "model_trial_elsewhere"]: args.modelTrial } : {}),
    },
    candidates: (input.capacities ?? (selected ? [selected] : [])).slice(0, 8).map(selectionCandidateSnapshot),
  };
}

/** W1-T12150: only implement builds mounted to the current Sol at high effort, and only with a Codex balanced high row. */
function codexBuildEffortArm(
  args: Pick<SpawnWorkerArgs, "taskId" | "workerClass" | "sandboxIntent" | "ruleLookup">,
  route: { provider: WorkerProviderId; model?: string; effort?: string; capability?: CodexModelTier; capabilities?: CapabilityLadder },
): EffortExperimentAssignment | undefined {
  const row = route.capabilities?.codex.balanced?.high;
  const currentSol = row === undefined ? undefined
    : codexCandidatesForCapability(route.capabilities, "balanced", "high").find((model) => model.endsWith("-sol"));
  const work = workerClassOf(args) === "implement" && args.sandboxIntent !== "disposable-review" ? "build" : "other";
  return effortExperimentArmForTask(solEffortExperiment(currentSol), {
    taskId: args.taskId, provider: route.provider, model: route.model, capability: route.capability, effort: route.effort, work,
  });
}

/** W1-T12148: the choice under measured advantage, drawn between the same candidates, so `differs` counts only what the
 * advantage moves. */
async function pipelineValueShadow(
  args: Pick<SpawnWorkerArgs, "workerClass" | "sandboxIntent" | "ruleLookup" | "effort">,
  auction: { selection: ProviderSelection; capacities: ProviderCapacity[]; reservePercent: number; draw: number | RoutingDrawSeed;
    mixing?: ProviderMixing; timing: ProviderHeadroomTiming; capability?: CodexModelTier; stateDir: string },
): Promise<PipelineValueShadow | undefined> {
  const eligible = auction.capacities.filter((capacity) => providerEligibility(capacity, auction.reservePercent, auction.timing).eligible);
  if (eligible.length < 2) return undefined;
  const drawn = auction.selection.draw?.probabilities ?? [];
  const work = workerClassOf(args);
  const pipeline = work === "implement" ? "build" : work === "fix" || work === "review" ? work : null;
  const advantage = await readPipelineValueAdvantage(auction.stateDir, pipeline,
    { capability: auction.capability, effort: args.effort }, auction.timing.nowMs);
  const shadow = pipelineValueShadowSelection(
    eligible.filter((capacity) => drawn.some((entry) => entry.provider === capacity.provider)),
    auction.reservePercent, auction.draw, advantage, auction.timing, auction.mixing);
  return { pipeline, ...advantage,
    multipliers: Object.fromEntries(eligible.map(({ provider }) => [provider, advantage.multipliers[provider] ?? 1])),
    provider: shadow.provider, probabilities: { auction: drawn, shadow: shadow.draw?.probabilities ?? [] },
    differs: shadow.provider !== auction.selection.provider };
}

/** W1-T10382: a credits-lane arm is never drawn beside subscription headroom, so it cannot enrol an experiment. */
function experimentArms<T extends { eligible: boolean; lane?: ProviderLane }>(considered: readonly T[]): T[] {
  return considered.map((entry) => (entry.lane ? { ...entry, eligible: false } : entry));
}

function routingRule(args: SpawnWorkerArgs, input: Parameters<typeof workerSelectionAssignment>[1]): RoutingRule {
  if (args.routingFallback) return args.routingFallback.rule;
  if (args.routingTrial?.arm === "cash" && input.provider === "cash") return "cash-trial";
  if (input.mode !== "multi-provider") return input.mode;
  const override = input.capacity?.modelDecision?.capabilityOverride?.reason;
  if (override === "fix-economy-first" || override === "build-economy-first") return override;
  if (input.selection?.lane === "codex-credits") return "codex-credits";
  if (input.preferenceBypass) return "preference-bypassed";
  if (input.rolePreference) return "role-preference";
  if (input.modelTrialPreference?.outcome === "preferred") return "model-trial-preference";
  if (input.capabilityPreference && !input.capabilityPreference.stoodAside) return "capability-preference";
  return input.policy.preference === "automatic" ? "headroom-auction" : "operator-preference";
}

function routingDecision(args: SpawnWorkerArgs, input: Parameters<typeof workerSelectionAssignment>[1]): RoutingDecision {
  const model = input.model ?? input.capacity?.model;
  const weighed = args.routingFallback?.capacities ?? input.capacities ?? [];
  const timing = args.routingFallback?.capacities ? args.routingFallback.headroomTiming : input.headroomTiming;
  const headroomPercent: RoutingDecision["headroomPercent"] = {};
  const considered: RoutingDecision["considered"] = weighed.slice(0, 8).map((capacity) => {
    const verdict = providerEligibility(capacity, input.policy.reservePercent, timing);
    headroomPercent[capacity.provider] = verdict.headroomPercent;
    const chosen = capacity.provider === input.provider;
    return {
      provider: capacity.provider,
      ...(chosen && model ? { model } : capacity.model ? { model: capacity.model } : {}),
      eligible: verdict.eligible,
      selected: chosen,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      ...(verdict.lane ? { lane: verdict.lane } : {}),
      ...(capacity.credits ? { creditsBalance: capacity.credits.balance } : {}),
      ...(verdict.lane && capacity.creditsRescue ? { creditsRescue: {
        path: capacity.creditsRescue.path,
        tier: verdict.lane,
        projectedBalance: capacity.creditsRescue.projectedBalance,
        ...(capacity.creditsRescue.ageMs !== undefined ? { ageMs: capacity.creditsRescue.ageMs } : {}),
        ...(capacity.creditsRescue.failureKind ? { failureKind: capacity.creditsRescue.failureKind } : {}),
      } } : {}),
      ...(verdict.reason === "unreadable" && capacity.probeFailure ? { failureKind: capacity.probeFailure } : {}),
    };
  });
  if (!considered.some((entry) => entry.selected)) {
    considered.push({ provider: input.provider, ...(model ? { model } : {}), eligible: true, selected: true });
  }
  for (const alternative of (input.alternatives ?? []).slice(0, 8)) {
    considered.push({ provider: input.provider, model: alternative, eligible: true, selected: false, reason: "ladder-alternative" });
  }
  const rule = routingRule(args, input);
  const learner = input.selection?.draw?.learned ? FIX_ROUTING_LEARNER : undefined;
  // W1-T12172: a role preference serves the provider but the task keeps the arm it drew, so the row still joins the experiment.
  const drawn = rule === "headroom-auction" || (input.rolePreference !== undefined && (rule === "role-preference" || rule === "preference-bypassed"));
  const ab = drawn && learner === undefined && !args.modelTrial && !args.codexTrial && experimentTaskIdentity(args.taskId) !== undefined
    ? routingExperimentFor({ capability: input.capability, effort: args.effort, considered: experimentArms(considered) })
    : undefined;
  return {
    rule,
    ...(input.modelTrialPreference ? { modelTrialPreference: input.modelTrialPreference } : {}),
    ...(input.capability ? { capability: input.capability } : {}),
    ...(ab ? { ab } : {}),
    ...(learner ? { learner } : {}),
    ...(args.routingTrial
      ? { trial: args.routingTrial.id, trialArm: args.routingTrial.arm, trialReason: args.routingTrial.reason }
      : {}),
    considered,
    headroomPercent,
  };
}

/** W1-T12152: the version every prompt-revision hash is taken under; bump it when the hashed inputs change. */
export const PROMPT_REVISION_VERSION = "prompt-revision-v1" as const;

export type WorkerPromptRevision = { source: "resolved-artifact"; revision: string } | { state: "unavailable"; reason: "prompt-template-not-declared" };

/** W1-T12152: sha256 over the declared template and order-free tool lists; no template records the named gap. */
export function workerPromptRevision(
  template: string | undefined, tools: readonly string[] | undefined, disallowedTools?: readonly string[],
): WorkerPromptRevision {
  if (typeof template !== "string" || template.length === 0) return { state: "unavailable", reason: "prompt-template-not-declared" };
  const toolSet = (list: readonly string[] | undefined) => list === undefined ? null : [...new Set(list)].sort();
  const revision = createHash("sha256")
    .update(JSON.stringify([PROMPT_REVISION_VERSION, template, toolSet(tools), toolSet(disallowedTools) ?? []])).digest("hex");
  return { source: "resolved-artifact", revision };
}

/** Emit the assignment to the durable sink; a failure is visible but never changes routing. */
function emitWorkerSelectionAssignment(
  args: SpawnWorkerArgs,
  input: Parameters<typeof workerSelectionAssignment>[1],
): string | undefined {
  const assignment = workerSelectionAssignment(args, input);
  assignment.prompt_revision = workerPromptRevision(args.promptTemplate, args.tools, args.disallowedTools);
  if (args.promptFor) assignment.harness_owns_git = harnessOwnsGitForProvider(args, input.provider);
  console.error(JSON.stringify({ event: "worker.selection.assigned", assignment }));
  // W1-T4614: before the provider call, so every commit this worker makes in its run worktree names this assignment.
  stampAssignmentIfRunWorktree(args.cwd, assignment.id);
  if (!args.onSelectionAssignment) return undefined;
  try {
    args.onSelectionAssignment(assignment);
    return assignment.id;
  } catch {
    console.error(JSON.stringify({ event: "worker.selection_assignment_write_failed", reason: "write-failed" }));
    return undefined;
  }
}

/** W1-T4617: key the auction's draw on the TASK when it joins an experiment, else on this attempt's decision point. */
export function auctionDrawSeed(
  args: Pick<SpawnWorkerArgs, "taskId" | "runId" | "model" | "effort" | "sandboxIntent" | "prompt" | "modelTrial" | "codexTrial">,
  policy: { preference: ProviderRoutingPreference; reservePercent: number },
  capacities: readonly ProviderCapacity[],
  capability: CodexModelTier | undefined,
  timing?: ProviderHeadroomTiming,
): RoutingDrawSeed {
  const considered = capacities.map((capacity) => {
    const verdict = providerEligibility(capacity, policy.reservePercent, timing);
    return {
      provider: capacity.provider,
      ...(capacity.model ? { model: capacity.model } : {}),
      eligible: verdict.eligible,
      ...(verdict.lane ? { lane: verdict.lane } : {}),
    };
  });
  const id = policy.preference === "automatic"
    ? routingExperimentFor({ capability, effort: args.effort, considered: experimentArms(considered) })
    : undefined;
  const experiment = ROUTING_EXPERIMENTS.find((candidate) => candidate.id === id);
  const unit = experimentTaskIdentity(args.taskId);
  const trial = args.modelTrial ?? args.codexTrial;
  if (trial && unit && policy.preference === "automatic") { // Both arms take the draw no provider experiment can tell apart.
    return { unit: "task", taskId: unit, attempt: "every-attempt", point: `model-trial:${trial.id}`, order: ["claude", "codex"] };
  }
  if (experiment && unit) return experimentDrawSeed(experiment, unit);
  return { unit: "spawn", taskId: args.taskId ?? "no-task", attempt: args.runId ?? "no-run", point: spawnDecisionPoint(args) };
}

/** The concrete model a capacity reading would serve: the arm key's `selected_model`, aliases resolved as the assignment row does. */
function fixArmModel(
  args: Pick<SpawnWorkerArgs, "model">,
  capacity: ProviderCapacity,
  capabilities: CapabilityLadder | undefined,
): string | undefined {
  const model = capacity.model ?? args.model;
  return model !== undefined && capacity.provider === "claude" ? resolveClaudeModelAlias(model, capabilities) : model;
}

/** The decision row is the rung's evidence, never a precondition: a sink that throws changes no routing. */
function emitFixRoutingDecision(learned: FixLearnedArms, fields: Record<string, unknown>): void {
  try {
    learned.onDecision?.(fields);
  } catch (error) {
    console.error(JSON.stringify({ event: "worker.fix_routing_decision_write_failed", reason: "write-failed", error: String(error) }));
  }
}

/** W1-T5535: shape one fix auction by commit acceptance, confirming headroom before weighing arms. W1-T14297: a serving
 * preference limits ranking to its provider. */
async function applyFixLearner(input: {
  args: SpawnWorkerArgs;
  learned: FixLearnedArms;
  capacities: ProviderCapacity[];
  seed: string;
  capability: CodexModelTier | undefined;
  capabilities: CapabilityLadder | undefined;
  codexPreference: unknown;
  reservePercent: number;
  headroomTiming?: ProviderHeadroomTiming;
  readCodexFor: (preferred: { capability: CodexModelTier; effort: string; model: string }) => Promise<ProviderCapacity>;
  only?: WorkerProviderId;
}): Promise<{ capacities: ProviderCapacity[]; mixing: ProviderMixing; weights: FixRoutingWeights }> {
  const { args, learned, seed, capability, capabilities } = input;
  let capacities = input.capacities;
  const codexIndex = capacities.findIndex((capacity) => capacity.provider === "codex");
  // W1-T13447: a Sol trial task keeps its assigned Sol on a fix round, so the learner stands aside from its Codex model.
  const solTrialTask = codexIndex >= 0 && capacities[codexIndex]!.modelDecision?.solModelTrial !== undefined
    && "assignment" in capacities[codexIndex]!.modelDecision!.solModelTrial!;
  if (codexIndex >= 0 && capability && !input.codexPreference && !solTrialTask && (input.only ?? "codex") === "codex") {
    const current = capacities[codexIndex];
    // W1-T6360: only arms the lane's current capability row mounts compete, and only those AHEAD of the served model
    // (W1-T13450).
    const rivals = mountedFixArms(learned.evidence, "codex", codexCandidatesForCapability(capabilities, capability, args.effort), current.model)
      .filter((arm) => arm.model !== current.model);
    const drawn = rivals.length > 0 ? learned.weigh([...rivals, { provider: "codex", model: current.model }], seed).arms : [];
    const beat = drawn.find((arm) => arm.model === (current.model ?? ""))?.draw ?? 0;
    const better = drawn
      .flatMap((arm) => (arm.draw !== null && arm.model !== "" && arm.model !== current.model && arm.draw > beat ? [{ model: arm.model, draw: arm.draw }] : []))
      .sort((a, b) => b.draw - a.draw);
    for (const arm of better.slice(0, 3)) {
      try {
        const reread = await input.readCodexFor({ capability, effort: args.effort ?? "default", model: arm.model });
        if (reread.readable && reread.model === arm.model) {
          capacities = capacities.map((capacity, index) => (index === codexIndex ? reread : capacity));
          break;
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "worker.fix_routing_codex_reread_failed", model: arm.model, reason: "read-failed", error: String(error) }));
      }
    }
  }
  const candidates = capacities
    .filter((capacity) => providerEligibility(capacity, input.reservePercent, input.headroomTiming).eligible
      && (input.only ?? capacity.provider) === capacity.provider)
    .map((capacity) => ({ provider: capacity.provider as string, model: fixArmModel(args, capacity, capabilities) }));
  const weights = learned.weigh(candidates, seed);
  return {
    capacities,
    weights,
    mixing: { epsilon: weights.epsilon, multipliers: weights.multipliers as ProviderMixing["multipliers"] },
  };
}

export interface CapacityReading {
  at: number;
  value: ProviderCapacity;
}

const CAPACITY_SLOPE_HISTORY = 4;

export function rememberCapacityReading(readings: CapacityReading[], reading: CapacityReading): void {
  readings.push(reading);
  if (readings.length > CAPACITY_SLOPE_HISTORY) readings.shift();
}

interface CapacityAgeBound {
  maxAgeMs: number;
  basis: "rate" | "distance" | "capacityCacheMs";
  distancePercent?: number;
  ratePercentPerMs?: number;
}

export function capacityReadingMaxAge(
  readings: readonly CapacityReading[], reservePercent: number, fallbackMs: number,
): CapacityAgeBound {
  const fallback = { maxAgeMs: fallbackMs, basis: "capacityCacheMs" } as const;
  const latest = readings.at(-1);
  if (!latest || !latest.value.readable || fallbackMs <= 0 || latest.value.windows.some(
    ({ usedPercent }) => !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100,
  )) return fallback;
  const tightest = latest.value.windows.reduce<ProviderCapacity["windows"][number] | undefined>(
    (tightest, window) => !tightest || window.usedPercent > tightest.usedPercent ? window : tightest, undefined,
  );
  if (!tightest) return fallback;
  const distancePercent = windowReserveCeiling(tightest, reservePercent) - tightest.usedPercent;
  if (distancePercent <= 0) return { maxAgeMs: fallbackMs, basis: "distance", distancePercent };
  const resetHours = windowHoursToReset(tightest.resetsAt, latest.at);
  if (resetHours !== null && resetHours <= 0) return fallback;

  // Fit only consecutive observations of this account and reset window.
  const points = [{ x: 0, y: tightest.usedPercent }];
  for (let i = readings.length - 2; i >= 0; i--) {
    const { at, value } = readings[i]!;
    if (!value.readable || value.accountLabel !== latest.value.accountLabel) break;
    const window = value.windows.find(window => window.name === tightest.name && window.resetsAt === tightest.resetsAt);
    if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100 ||
        (resetHours === null && window.usedPercent > points[0]!.y) || at - latest.at >= points[0]!.x) break;
    points.unshift({ x: at - latest.at, y: window.usedPercent });
  }
  // Theil–Sen slope, as in the host resource gardener. Capacity needs no fitted intercept.
  const slopes: number[] = [];
  for (const [i, from] of points.entries()) {
    for (const to of points.slice(i + 1)) slopes.push((to.y - from.y) / (to.x - from.x));
  }
  const slope = median(slopes);
  if (slope === undefined || slope <= 0) return fallback;
  const projectedMs = distancePercent / slope;
  const resetMs = resetHours === null ? Infinity : resetHours * 3_600_000;
  const maxAgeMs = Math.min(projectedMs, resetMs);
  if (points.some((point, index) => index > 0 && distancePercent <= point.y - points[index - 1]!.y)) {
    return { maxAgeMs: Math.min(maxAgeMs, fallbackMs), basis: "distance", distancePercent, ratePercentPerMs: slope };
  }
  return { maxAgeMs, basis: "rate", distancePercent, ratePercentPerMs: slope };
}

let claudeCapacityCache: { root: string; readings: CapacityReading[]; attempted?: CapacityAgeBound } | undefined;

export interface ClaudeCapacityDeps {
  now?: () => number;
  openSession?: () => UsageProbeSession;
  /** Bypass the routing cache at an attribution boundary. */
  forceRefresh?: boolean;
  /** The reserve already resolved by the routing auction, when the caller has one. */
  reservePercent?: number;
  /** W1-T2828: which account this reading is taken under. Defaults to {@link readClaudeAccountLabel}. */
  accountLabel?: () => string | undefined;
}

export function clearClaudeCapacityCache(): void {
  claudeCapacityCache = undefined;
}


/**
 * Bind capacity readings only to oauthAccount.accountUuid, never email or organization. Unreadable shapes return
 * undefined and never block capacity reads. FALSIFIER:
 * test/the-capacity-read-cannot-say-which-account-it-measured.test.ts. "absent" and "unreadable" stay distinct causes.
 */
export type ClaudeAccountLabelReason = "unreadable" | "unparseable" | "not-an-object" | "no-account" | "no-uuid";

export type ClaudeAccountLabelRead =
  | { readonly label: string }
  | { readonly label: undefined; readonly reason: ClaudeAccountLabelReason };

/** {@link readClaudeAccountLabel}'s answer WITH the reason for every failure path. */
export function readClaudeAccountLabelDetailed(
  path: string = join(homedir(), CLAUDE_CONFIG_REL),
  readFile: (p: string, enc: "utf8") => string = readFileSync,
): ClaudeAccountLabelRead {
  let raw: string;
  try {
    raw = readFile(path, "utf8");
  } catch {
    return { label: undefined, reason: "unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { label: undefined, reason: "unparseable" };
  }
  if (typeof parsed !== "object" || parsed === null) return { label: undefined, reason: "not-an-object" };
  const account: unknown = (parsed as { oauthAccount?: unknown }).oauthAccount;
  if (typeof account !== "object" || account === null) return { label: undefined, reason: "no-account" };
  const uuid: unknown = (account as { accountUuid?: unknown }).accountUuid;
  if (typeof uuid !== "string" || uuid.trim() === "") return { label: undefined, reason: "no-uuid" };
  return { label: uuid };
}

/** The label alone — what the capacity read needs. Fails open to `undefined` on every cause. */
export function readClaudeAccountLabel(
  path: string = join(homedir(), CLAUDE_CONFIG_REL),
  readFile: (p: string, enc: "utf8") => string = readFileSync,
): string | undefined {
  return readClaudeAccountLabelDetailed(path, readFile).label;
}

export const REFUSAL_HOLD_FALLBACK_MS = 15 * 60_000;

export async function readClaudeProviderCapacity(
  config: Config,
  deps: ClaudeCapacityDeps = {},
): Promise<ProviderCapacity> {
  const now = deps.now ?? Date.now;
  const held = (value: ProviderCapacity): Promise<ProviderCapacity> => {
    return applyClaudeRefusalHold(value, join(config.root, "state"), now());
  };
  const cacheMs = config.workerProviders?.capacityCacheMs ?? 60_000;
  const reservePercent = deps.reservePercent ?? resolveProviderRoutingPolicy(config.root, config, { now }).reservePercent;
  const cache = claudeCapacityCache?.root === config.root
    ? claudeCapacityCache : (claudeCapacityCache = { root: config.root, readings: [] });
  const report = (bound: CapacityAgeBound, outcome: "reused" | "refreshed"): void => {
    if (cache.attempted?.maxAgeMs === bound.maxAgeMs && cache.attempted.basis === bound.basis) return;
    cache.attempted = bound;
    try {
      appendLedgerWhole(join(config.root, "state", LEDGER_FILENAME), {
        run_id: process.env.REMUDERO_RUN_ID ?? `claude-capacity-${process.pid}`,
        task_id: process.env.REMUDERO_TASK_ID ?? "claude-capacity",
        step: "provider.capacity_reuse", provider: "claude", outcome, max_age_ms: bound.maxAgeMs, basis: bound.basis,
        distance_percent: bound.distancePercent, rate_percent_per_ms: bound.ratePercentPerMs,
      });
    } catch (error) {
      console.error(`Could not record Claude capacity reuse: ${String(error)}`);
    }
  };
  const fresh = (value: ProviderCapacity): Promise<ProviderCapacity> => {
    rememberCapacityReading(cache.readings, { at: now(), value });
    report(capacityReadingMaxAge(cache.readings, reservePercent, cacheMs), "refreshed");
    return held(value);
  };
  const cached = cache.readings.at(-1);
  const bound = capacityReadingMaxAge(cache.readings, reservePercent, cacheMs);
  if (!deps.forceRefresh && cached && now() - cached.at < bound.maxAgeMs) {
    report(bound, "reused");
    return held(cached.value);
  }
  let session: UsageProbeSession;
  try {
    session = (deps.openSession ?? openUsageProbeSession)();
  } catch (error) {
    if (!(error instanceof WorkerKeychainError)) throw error;
    const value: ProviderCapacity = { provider: "claude", readable: false, windows: [],
      detail: `capacity credential unavailable: ${error.reasonClass}` };
    return fresh(value);
  }
  try {
    const method = session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof method !== "function") {
      const value = claudeCapacityFromUsage(undefined);
      return fresh(value);
    }
    try {
      const value = claudeCapacityFromUsageCase(
        sdkUsageReadingCase(await method.call(session) as never),
        (deps.accountLabel ?? readClaudeAccountLabel)(),
      );
      return fresh(value);
    } catch (error) {
      const value: ProviderCapacity = {
        provider: "claude",
        readable: false,
        windows: [],
        detail: `capacity read failed: ${String((error as Error)?.message ?? error)}`,
      };
      return fresh(value);
    }
  } finally {
    try {
      await session.return?.(undefined);
    } catch {
      /* capacity teardown never masks the capacity verdict */
    }
  }
}

/** Shared search order: task checkout first, then the installed repo. TRAP: `config.root` holds daemon state and misses
 * `.remudero/mounts.yaml`. */
const INSTALL_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
function capabilityTableSearchPaths(cwd: string, installRoot = INSTALL_ROOT): string[] {
  return [...new Set([cwd, installRoot])].map((root) => mountsPath(root));
}

/** W1-T18467: on an unknown checkout rule, prefer the install table if it loads, else the known checkout rules. */
export function resolveWorkerCapabilities(cwd: string, installRoot?: string): CapabilityLadder | undefined {
  let newerThanCode: CapabilityLadder | undefined;
  const [checkoutTable, installTable] = capabilityTableSearchPaths(cwd, installRoot);
  for (const path of [checkoutTable, installTable]) {
    if (path === undefined) continue; // the worker runs in the install root itself
    try {
      const { mounts, unknownKeys } = loadMountsNamingUnknownKeys(path);
      if (path === installTable || unknownKeys.length === 0) return mounts.capabilities;
      newerThanCode = mounts.capabilities;
    } catch {
      // Try the next repository-owned location; a missing/malformed table remains fail-soft.
    }
  }
  return newerThanCode;
}

async function resolveWorkerClaudeHealth(
  args: SpawnWorkerArgs,
  capabilities: CapabilityLadder | undefined,
): Promise<ClaudeModelHealthRoute> {
  let reading: ClaudeModelHealthReading;
  const requestedCapability = args.model ? capabilities?.claude[args.model.toLowerCase()] : undefined;
  if (!args.model) {
    reading = { degradedModels: [], source: "unknown", detail: "no concrete or aliased Claude model was requested" };
  } else if (!capabilities) {
    reading = { degradedModels: [], source: "unknown", detail: "worker capability table is unavailable" };
  } else if (!requestedCapability) {
    reading = { degradedModels: [], source: "unknown", detail: `requested model '${args.model}' is absent from the capability table` };
  } else if (args.providerRouting?.readClaudeHealth) {
    try {
      reading = await args.providerRouting.readClaudeHealth();
    } catch (error) {
      // Advisory status failure is preserved as unknown health; it must not disable Claude.
      reading = { degradedModels: [], source: "unknown", detail: String((error as Error)?.message ?? error) };
    }
  } else if (args.queryFn !== undefined) {
    // A synthetic query is the paid-spawn test seam, so older tests stay network-free without injected health.
    reading = { degradedModels: [], source: "unknown", detail: "model health not injected for synthetic query" };
  } else {
    reading = await readClaudeModelHealth(capabilities, { now: args.providerRouting?.now });
  }
  const route = resolveClaudeModelHealth(args.model, capabilities, reading);
  const ladder = args.modelTrial && requestedCapability ? capabilities?.claudeCandidates?.[requestedCapability] ?? [] : [];
  const pinned = ladder.some((model) => !reading.degradedModels.includes(model)); // an incident must not move a trial's arm
  return pinned ? { ...route, detail: reading.detail, routedModel: args.model, eligible: true } : route;
}

function unavailableClaudeCapacity(route: ClaudeModelHealthRoute): ProviderCapacity {
  return {
    provider: "claude",
    readable: false,
    windows: [],
    detail: route.detail ?? "every same-capability Claude candidate is named in an unresolved incident",
  };
}

function annotateClaudeCapacity(
  capacity: ProviderCapacity,
  route: ClaudeModelHealthRoute,
  effort: string | undefined,
): ProviderCapacity {
  const healthDetail = route.state === "degraded" && route.routedModel && route.routedModel !== route.requestedModel
    ? `model-health fallback ${route.requestedModel ?? "default"} -> ${route.routedModel} (${route.source})`
    : undefined;
  return {
    ...capacity,
    ...(route.routedModel ? { model: route.routedModel } : {}),
    ...(effort ? { effort } : {}),
    ...(healthDetail ? { detail: capacity.detail ? `${capacity.detail}; ${healthDetail}` : healthDetail } : {}),
  };
}

let activeWorkerSpawns = 0;
interface InProcessWorker { runId?: string; taskId?: string }
const inProcessWorkers = new Set<InProcessWorker>();

/** In-process worker occupancy plus live run children. Builds and reviews share this count. */
export function activeWorkerCount(stateRoot?: string, probe?: RunChildProbe): number {
  return activeWorkerSpawns + liveRunChildCount(stateRoot, probe);
}

/** W1-T17943: in-process workers by review run or task; this undercounts reviews and builds that run without a worker. */
export function inProcessWorkerOwners(): { reviewWorkers: number; tasks: ReadonlySet<string> } {
  let reviewWorkers = 0;
  const tasks = new Set<string>();
  for (const { runId, taskId } of inProcessWorkers) {
    if (runId?.startsWith("review-PR")) reviewWorkers++;
    else if (taskId !== undefined) tasks.add(taskId);
  }
  return { reviewWorkers, tasks };
}

/** What a claim records in the host memory ledger (W1-T7093). Bookkeeping only: nothing reads it to admit work. */
export interface WorkerOccupancyReservation {
  workerClass?: WorkerClass;
  root?: string;
  ledger?: HostMemoryLedgerOptions;
  /** The learned-estimate store and the tree sampler (host-memory-learning.ts). Default: the shared ones. */
  learning?: Omit<LearnedReservationOptions, "ledger">;
  /** The run and the task the worker belongs to; see {@link inProcessWorkerOwners}. */
  runId?: string;
  taskId?: string;
}

function claimWorkerOccupancy(): () => void {
  activeWorkerSpawns += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeWorkerSpawns = Math.max(0, activeWorkerSpawns - 1);
  };
}

/** Names the run of one worker beside {@link claimWorkerOccupancy}, until the returned release. */
function nameWorker(run: InProcessWorker): () => void {
  const named = { runId: run.runId, taskId: run.taskId };
  inProcessWorkers.add(named);
  return () => { inProcessWorkers.delete(named); };
}

/** Reserve the class's learned estimate and record the tree peak at release. Ledger failures cannot break claim or release. */
function openOccupancyReservation(reservation: WorkerOccupancyReservation): LearnedReservation {
  return openLearnedReservation(
    { workerClass: reservation.workerClass ?? "unclassified", ...(reservation.root ? { root: reservation.root } : {}) },
    { ...reservation.learning, ...(reservation.ledger ? { ledger: reservation.ledger } : {}) },
  );
}

/** A disposable review sandbox is a review, the rule lookup marks an implement, anything else is "unclassified". */
function workerClassOf(args: Pick<SpawnWorkerArgs, "workerClass" | "sandboxIntent" | "ruleLookup">): WorkerClass {
  if (args.workerClass) return args.workerClass;
  if (args.sandboxIntent === "disposable-review") return "review";
  return args.ruleLookup ? "implement" : "unclassified";
}

export interface WorkerAdmissionHold {
  control: "STOP" | "PAUSE";
  detail: string;
}

/** Read the fleet hold at worker admission, matching run-child admission. */
function workerAdmissionHold(root: string): WorkerAdmissionHold | undefined {
  const hold = fleetAdmissionHold(root);
  return hold === undefined ? undefined : { control: hold.control, detail: hold.detail };
}

export function describeWorkerAdmissionHold(hold: WorkerAdmissionHold): string {
  return `fleet ${hold.control} hold: ${hold.detail}`;
}

/** The contained spawn, wrapped so each process it starts is bound to the claim's reservation as (pid, start time). */
function reservationBoundContainment(
  containment: SpawnWorkerArgs["containment"],
  memory: MemoryReservationHandle,
): NonNullable<SpawnWorkerArgs["containment"]> {
  const spawn = containment?.spawn ?? spawnDetachedGroup;
  return {
    ...containment,
    spawn: (opts, onStderr, onSpawnError) => {
      const spawned = spawn(opts, onStderr, onSpawnError);
      memory.bindRoot(spawned.pid);
      noteReviewLaneChild(spawned.pid, spawned.process);
      return spawned;
    },
  };
}

/** Hold occupancy until settlement, and release the memory reservation only after the whole tree is gone (W1-T7093). */
export async function withWorkerOccupancy<T>(
  operation: () => Promise<T>,
  reservation: WorkerOccupancyReservation = {},
): Promise<T> {
  const release = claimWorkerOccupancy();
  const forgetWorker = nameWorker(reservation);
  const memory = currentRunChildReservationId() ? undefined : openOccupancyReservation(reservation);
  try {
    return await operation();
  } finally {
    release();
    forgetWorker();
    memory?.releaseOccupancy();
  }
}

async function readFreshSelectedCapacity(
  args: SpawnWorkerArgs,
  config: Config,
  selection: ProviderSelection,
  capabilities?: CapabilityLadder,
): Promise<ProviderCapacity> {
  if (selection.provider === "codex") {
    return (args.providerRouting?.readCodex ?? readCodexCapacity)(config, {
      requestedModel: args.model,
      requestedEffort: args.effort,
      forceRefresh: true,
      selectedModel: selection.capacity.model,
      ...(args.model && capabilities ? { capabilities } : {}),
    });
  }
  return (args.providerRouting?.readClaude ?? ((request) => readClaudeProviderCapacity(config, request)))({
    forceRefresh: true,
  });
}

async function beginSelectedCapacityMeasurement(
  args: SpawnWorkerArgs,
  config: Config,
  selection: ProviderSelection,
  capabilities?: CapabilityLadder,
): Promise<ProviderWindowMeasurement | undefined> {
  try {
    return beginProviderWindowMeasurement(await readFreshSelectedCapacity(args, config, selection, capabilities));
  } catch {
    // Best effort: an unreadable boundary omits consumption rather than blocking a subscription worker.
    return undefined;
  }
}

async function finishSelectedCapacityMeasurement(
  args: SpawnWorkerArgs,
  config: Config,
  selection: ProviderSelection,
  measurement: ProviderWindowMeasurement | undefined,
  capabilities?: CapabilityLadder,
): Promise<ProviderWindowConsumption | undefined> {
  if (!measurement) return undefined;
  try {
    return finishProviderWindowMeasurement(measurement, await readFreshSelectedCapacity(args, config, selection, capabilities));
  } catch {
    abandonProviderWindowMeasurement(measurement);
    return { provider: selection.provider, percentConsumed: null, reason: "capacity-unreadable" };
  }
}

/**
 * Agent SDK isolation: `env` replaces the child environment, so the ANTHROPIC-stripped env is the billing boundary.
 * Resolve the binary afresh, use `settingSources: []`, validate `sandbox` and reap `env.home` (W1-T113, W1-T170,
 * W1-T2463).
 */

/** Keep one `settingSources: [],` declaration: `test/what-a-worker-loads.test.ts` and plan/claims.yaml's
 * `worker-loads-no-claude-md` claim pin the literal and its trailing comma. */
const WORKER_SPAWN_ISOLATION: { settingSources: SettingSource[] } = {
  settingSources: [],
};

/** W1-T2766: the actual spawn settingSources, read by {@link
 * import("./skill-workshop.js").describeWorkerSkillReachability}. */
export const WORKER_SETTING_SOURCES: SettingSource[] = WORKER_SPAWN_ISOLATION.settingSources;

/** Walk candidates on capability refusal; drafts also walk failed contracts (W1-T4067). Exclude timeouts (double
 * charging), oversized requests, and shared auth/cap refusals. */
export async function runOpenWeightWalkingLadder(
  run: (selection: OpenWeightModelSelection) => Promise<WorkerResult>,
  selection: OpenWeightModelSelection,
  onFallbackAttempt?: (attempt: { selection: OpenWeightModelSelection;
    reason: "deployment-absent" | "unsupported-response-format" | "draft-contract" | "capacity_shortfall" | "cash-draft-fit"; result?: WorkerResult }) => void,
  contractFailed?: (result: WorkerResult) => boolean,
): Promise<WorkerResult> {
  const rungs = [...new Set([selection.model, ...selection.alternatives])];
  let lastRefusal: unknown;
  for (const [index, model] of rungs.entries()) {
    try {
      const result = await run({ ...selection, model });
      result.routedModel = model;
      // W1-T4079: an absent deployment (404) is remembered and walked past.
      const next = rungs[index + 1];
      if (result.openWeightCapacityShortfall && next) {
        try { onFallbackAttempt?.({ selection: { ...selection, model }, reason: "capacity_shortfall", result }); }
        catch (error) { console.error(JSON.stringify({ event: "worker.openweight.rung_telemetry_unavailable", reason: String(error) })); }
        continue;
      }
      if (result.openWeightDeploymentAbsent && next) {
        markOpenWeightDeploymentAbsent(result.openWeightDeploymentAbsent);
        console.error(JSON.stringify({ event: "worker.openweight.rung_absent", deployment: model, next, rung: index + 1, of: rungs.length }));
        try { onFallbackAttempt?.({ selection: { ...selection, model }, reason: "deployment-absent", result }); }
        catch { console.error(JSON.stringify({ event: "worker.openweight.rung_telemetry_unavailable", reason: "sink-failed" })); }
        continue;
      }
      if (result.openWeightDeploymentAbsent) markOpenWeightDeploymentAbsent(result.openWeightDeploymentAbsent);
      if (!result.isError && contractFailed?.(result) && next) {
        try { onFallbackAttempt?.({ selection: { ...selection, model }, reason: "draft-contract", result }); }
        catch (error) { console.error(JSON.stringify({ event: "worker.openweight.rung_telemetry_unavailable", reason: String(error) })); }
        continue;
      }
      return result;
    } catch (err) {
      const skippedDraft = err instanceof CashDraftSkippedError;
      if (skippedDraft && err.fit.reason === "allowance" && err.fit.leftUsd === null) throw err;
      if (!skippedDraft && !(err instanceof OpenWeightUnsupportedResponseFormatError)) throw err;
      lastRefusal = err;
      const next = rungs[index + 1];
      // Record each unusable deployment and its reason so a fallback rung is distinguishable from the first choice.
      if (!skippedDraft) console.error(JSON.stringify({
        event: "worker.openweight.rung_refused",
        deployment: model,
        reason: err.message.slice(0, 200),
        next: next ?? null,
        rung: index + 1,
        of: rungs.length,
      }));
      if (next) {
        try { onFallbackAttempt?.({ selection: { ...selection, model }, reason: skippedDraft ? "cash-draft-fit" : "unsupported-response-format" }); }
        catch { console.error(JSON.stringify({ event: "worker.openweight.rung_telemetry_unavailable", reason: "sink-failed" })); }
      }
      if (!next) break;
    }
  }
  throw lastRefusal;
}

/** True when a Foundry Sonnet attempt failed at zero cost, or was stopped by the Foundry Claude sub-cap,
 *  so the Luna ladder may still carry it. */
function sonnetRefusedBeforeTransport(result: WorkerResult): boolean {
  if (!result.isError) return false;
  // W1-T10384: the Foundry Claude sub-cap binds below the fleet cap, so Luna still has room.
  if (result.budgetRefused === true && result.cashAllowanceLimit === "foundry-claude") return true;
  if (result.budgetRefused === true && result.cashAllowanceLimit === "fleet") return false;
  if ((result.budgetSettledUsd ?? 0) > 0) return false;
  return result.budgetRefused === true || result.openWeightDeploymentAbsent !== undefined ||
    (result.budgetReservedUsd ?? 0) === 0;
}

/** W1-T7807: report the spawned pid, the root of the tree the quiet-worker watchdog reads. */
export function withWorkerPidReport<A extends unknown[], R extends { pid: number }>(
  spawnBase: (...spawnArgs: A) => R,
  onWorkerPid: ((pid: number) => void) | undefined,
): (...spawnArgs: A) => R {
  if (!onWorkerPid) return spawnBase;
  return (...spawnArgs) => {
    const spawned = spawnBase(...spawnArgs);
    onWorkerPid(spawned.pid);
    return spawned;
  };
}

export interface WorkerContinuationReceipt {
  mode: "resumed" | "fresh-handoff";
  reason: "same-provider" | "provider-changed" | "origin-unavailable" | "provider-fresh-only" | "session-unavailable"
    | "private-registry-fresh-only" | "codex-writer-fresh-only";
  from?: WorkerProviderId;
  to: WorkerProviderId;
}

/** Bounded prior narrative with the original contract; the pending action is added at selection. */
export function workerContinuation(previous: Pick<WorkerResult, "provider" | "text" | "blocks">,
  taskPrompt: string, cwd: string): NonNullable<SpawnWorkerArgs["continuation"]> {
  return { provider: previous.provider, contextPrompt: [
    "Fresh-session handoff: you have no earlier conversation. Read the current workspace before editing.",
    `Workspace: ${cwd}`, taskPrompt,
    "Prior report excerpt (context, not proof of current state):",
    workerTranscript(previous).slice(-REPORT_EXCERPT_CAP),
  ].join("\n\n") };
}

function hasFreshHandoff(args: Pick<SpawnWorkerArgs, "continuation">): boolean {
  const contextPrompt = args.continuation?.contextPrompt;
  return contextPrompt !== undefined && contextPrompt.trim() !== "";
}

/** Session ids are provider-namespaced, so resolve after routing; cash never resumes. */
export function workerExecutionForProvider(args: Pick<SpawnWorkerArgs,
  "prompt" | "resumeSessionId" | "continuation" | "tools" | "sandboxIntent">, provider: WorkerProviderId):
  { prompt: string; resumeSessionId?: string; receipt?: WorkerContinuationReceipt } {
  if (!args.resumeSessionId && !args.continuation) return { prompt: args.prompt };
  const from = args.continuation?.provider === undefined ? undefined :
    canonicalWorkerProviderId(args.continuation.provider) as WorkerProviderId;
  const to = canonicalWorkerProviderId(provider) as WorkerProviderId;
  // W1-T11596, W1-T18741: a selected registry refuses every resume, since old sessions may carry older permissions.
  const privateFreshOnly = (to === "codex" || to === "claude") && hasFreshHandoff(args) && runtimeInstanceRegistryPrivateFile() !== undefined;
  if (args.resumeSessionId && from === to && !privateFreshOnly && (to === "claude" || to === "codex" && codexReadOnly(args))) {
    return { prompt: args.prompt, resumeSessionId: args.resumeSessionId,
      receipt: { mode: "resumed", reason: "same-provider", from, to } };
  }
  const contextPrompt = args.continuation?.contextPrompt;
  if (contextPrompt === undefined) {
    throw new Error("continuation requires provider provenance and a self-contained fresh handoff before execution");
  }
  if (contextPrompt.trim() === "") throw new Error("continuation fresh handoff must not be blank");
  return { prompt: `${contextPrompt}\n\nPending action:\n${args.prompt}`,
    receipt: { mode: "fresh-handoff",
      reason: !args.resumeSessionId ? "session-unavailable" : from === undefined ? "origin-unavailable"
        : from !== to ? "provider-changed" : privateFreshOnly && (to === "claude" || codexReadOnly(args))
          ? "private-registry-fresh-only" : to === "codex" ? "codex-writer-fresh-only" : "provider-fresh-only",
      ...(from === undefined ? {} : { from }), to } };
}

// W1-T14916: only the daemon's descendants inherit retirement; read it after the final wait. WorkerSpawnRetiredError
// becomes worker.spawn_withheld.
export { currentWorkerSpawnScope, runInWorkerSpawnScope, workerSpawnRetiredBy, WorkerSpawnRetiredError, type WorkerSpawnScope } from "./worker-provider.js";
import { workerSpawnRetiredBy, WorkerSpawnRetiredError } from "./worker-provider.js";

type WorkerMountRequest = Pick<SpawnWorkerArgs, "model" | "effort">;

export async function spawnWorker(
  args: SpawnWorkerArgs,
  mountRequest: WorkerMountRequest = { model: args.model, effort: args.effort },
): Promise<WorkerResult> {
  // W1-T13868: a wrapper may replace this call's result with its own error; the call's table keeps the result's model.
  forgetReturnedServedModel();
  const attemptId = randomUUID();
  let assignment: WorkerSelectionAssignment | undefined;
  const onSelectionAssignment = args.onSelectionAssignment;
  const spawnArgs = onSelectionAssignment ? {
    ...args,
    onSelectionAssignment: (value: WorkerSelectionAssignment) => {
      const snapshot = structuredClone(value);
      onSelectionAssignment(value);
      assignment = snapshot;
    },
  } : args;
  const result = await spawnWorkerImpl({ ...spawnArgs, workerSpawnAttemptId: attemptId }, mountRequest);
  result.executionEvidence = workerExecutionEvidence(attemptId, result, assignment);
  observeReturnedServedModel(result);
  return result;
}

async function spawnWorkerImpl(args: SpawnWorkerArgs, mountRequest: WorkerMountRequest): Promise<WorkerResult> {
  const privateRegistry = runtimeInstanceRegistryPrivateFile();
  const selectedRealHome = privateRegistry === undefined ? undefined : process.env.HOME ?? homedir();
  if (privateRegistry !== undefined) {
    try { args = { ...args, config: { ...(args.config ?? loadConfig()) },
      ...(args.env === undefined ? {} : { env: { ...args.env } }),
      ...(args.tools === undefined ? {} : { tools: [...args.tools] }),
      ...(args.disallowedTools === undefined ? {} : { disallowedTools: [...args.disallowedTools] }),
      ...(args.sandboxReadRoots === undefined ? {} : { sandboxReadRoots: [...args.sandboxReadRoots] }),
      ...(args.egress === undefined ? {} : { egress: { ...args.egress } }) }; }
    catch { throw new InstanceRegistryRuntimeError("worker_arguments_unqualified"); }
    assertInstanceRegistryWorkerEnvironment(args.env);
  }
  const selectedPolicy = privateRegistry === undefined ? undefined : await captureInstanceRegistryRuntimeFile(args.settingsFile);
  const privateSettings = selectedPolicy === undefined ? undefined
    : privateRegistryWorkerSettings(selectedPolicy.text, privateRegistry!, selectedPolicy.canonicalPath);
  // Refuse before routing any resume some provider would still receive; a handoff every route takes goes on.
  if (selectedPolicy && args.resumeSessionId && (!hasFreshHandoff(args)
    || WORKER_PROVIDER_IDS.some(provider => workerExecutionForProvider(args, provider).resumeSessionId !== undefined))) {
    throw new InstanceRegistryRuntimeError("worker_resume_not_qualified");
  }
  validateWorkerMcpIsolation(args);
  if (args.promptFor) {
    const promptFor = args.promptFor;
    const prompts = new Map<string, string>();
    // Cash admission and its recursive retry must consume one rendering of the same contract.
    args = { ...args, promptFor: route => {
      const key = `${route.provider}:${route.harnessOwnsGit}`;
      if (!prompts.has(key)) prompts.set(key, promptFor(route));
      return prompts.get(key)!;
    } };
  }
  const executions = new Map<WorkerProviderId, ReturnType<typeof workerExecutionForProvider>>();
  const executionFor = (provider: WorkerProviderId) => {
    let execution = executions.get(provider);
    if (!execution) {
      const prompt = args.promptFor?.({ provider, harnessOwnsGit: harnessOwnsGitForProvider(args, provider) }) ?? args.prompt;
      execution = workerExecutionForProvider({ ...args, prompt }, provider);
      execution.prompt = withWorkspaceCleanup(execution.prompt);
      executions.set(provider, execution);
    }
    return execution;
  };
  // Host memory admission: shadow returns at once, enforce waits; errors admit. See host-memory-admission.ts.
  const childReservationId = currentRunChildReservationId();
  const admissionStartedAtMs = systemClock.now();
  const retiredBy = workerSpawnRetiredBy();
  const admission = childReservationId || retiredBy ? undefined : await (args.admitWorkerMemory ?? awaitMemoryAdmission)({
    workerClass: workerClassOf(args),
    signal: args.signal,
    sinceMs: args.memoryAdmissionSinceMs,
    ...(args.memoryRankAs === undefined ? {} : { rankAs: args.memoryRankAs }),
    ...(args.memoryLane === undefined ? {} : { lane: args.memoryLane }),
    root: () => (args.config ?? loadConfig()).root,
    ...(args.runId ? { runId: args.runId } : {}),
    ...(args.taskId ? { taskId: args.taskId } : {}),
  }, args.memoryShadow);
  args.onMemoryAdmissionEnd?.();
  const notStartedResult = (hold?: WorkerAdmissionHold): WorkerResult => ({
      ...(hold ? { notStarted: "fleet-hold", subtype: "spawn_withheld", spawnWithheld: hold }
        : { notStarted: "admission-abandoned", subtype: "admission_abandoned",
          admissionSinceMs: Math.min(admissionStartedAtMs, args.memoryAdmissionSinceMs ?? admissionStartedAtMs) }),
      sessionId: "", costUsd: 0, numTurns: 0,
      text: "", blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
      model: args.model ?? "", effort: args.effort ?? "", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      modelUsage: {}, compactionEvents: [], qualitySuspect: false });
  const releaseUnusedAdmission = (): void => {
    if (admission && "reservation" in admission) admission.reservation?.releaseOccupancy();
    if (admission?.kind === "admitted") admission.endAged?.();
  };
  const admissionAbandoned = (): WorkerResult => {
    releaseUnusedAdmission();
    return notStartedResult();
  };
  if (admission?.kind === "abandoned" || args.signal?.aborted) return admissionAbandoned();
  const logSpawnWithheld = (hold: string): void => {
    const row = { step: "worker.spawn_withheld", ...(args.taskId ? { task_id: args.taskId } : {}),
      ...(args.runId ? { run_id: args.runId } : {}), ...(args.memoryLane === undefined ? {} : { memory_lane: args.memoryLane }), hold };
    try {
      if (args.logWorkerSpawnWithheld) args.logWorkerSpawnWithheld(row);
      else process.stderr.write(`${JSON.stringify(row)}\n`);
    } catch (error) {
      try { process.stderr.write(`${JSON.stringify(row)}\n`); } catch { /* diagnostics cannot reopen a refused start */ }
    }
  };
  // W1-T14916: the successor owns starts once drain releases its lock. Memory admission can outlast release, so recheck here.
  const retiredAfterAdmission = retiredBy ?? workerSpawnRetiredBy();
  if (retiredAfterAdmission) {
    const abandoned = admissionAbandoned();
    logSpawnWithheld(`retired: ${retiredAfterAdmission}`);
    return abandoned;
  }
  // Each provider launch re-reads the retirement mark; the outer finally releases occupancy.
  const retiredAtLaunch = (): WorkerResult | undefined => {
    const reason = workerSpawnRetiredBy();
    if (reason === undefined) return undefined;
    logSpawnWithheld(`retired: ${reason}`);
    return notStartedResult();
  };
  // An adapter's own launch reads the mark after its last wait (worker-provider.ts) and refuses with a typed error.
  const retiredInAdapter = async (launch: () => Promise<WorkerResult>): Promise<WorkerResult> => {
    try { return await launch(); }
    catch (error) {
      if (!(error instanceof WorkerSpawnRetiredError)) throw error;
      logSpawnWithheld(`retired: ${error.reason}`);
      return notStartedResult();
    }
  };
  // A fix start re-reads the hold here, including inline repairs admitted under their parent run's memory class.
  if (args.checkFixFleetHold || workerClassOf(args) === "fix") {
    const root = (args.config ?? loadConfig()).root;
    const hold = (args.readWorkerAdmissionHold ?? workerAdmissionHold)(root);
    if (hold) {
      releaseUnusedAdmission();
      logSpawnWithheld(describeWorkerAdmissionHold(hold));
      return notStartedResult(hold);
    }
  }
  const releaseWorkerOccupancy = claimWorkerOccupancy();
  const forgetWorker = nameWorker(args);
  const noteAgentEnd = noteAgentStart();
  const memoryReservation = childReservationId ? undefined :
    (admission && "reservation" in admission ? admission.reservation : undefined) ??
      openOccupancyReservation({ workerClass: workerClassOf(args), root: args.config?.root });
  const boundContainment = memoryReservation ? reservationBoundContainment(args.containment, memoryReservation) : args.containment ?? {};
  try {
  // TRAP: claude -p silently ignores invalid settings. Validate against the pinned SandboxSettingsSchema here (WS-0 FF10a).
  if (selectedPolicy === undefined) validateWorkerSettingsFile(args.settingsFile);

  // Capture process-global HOME before the first await, since callers may vary it between concurrent calls.
  const realHome = selectedRealHome ?? process.env.HOME ?? homedir();
  const config = args.config ?? loadConfig();
  const paidCashDeployments = args.draftRouting?.paidCashDeployments ?? [];
  const cashAvoidModels = args.draftRouting?.cashAvoidModels ?? args.avoidModels ?? [];
  const subscriptionRetry = args.draftRouting?.subscriptionRetry === true;
  // W1-T7094: record the shadow admission verdict; every verdict starts identically.
  if (memoryReservation) recordShadowMemoryVerdict({
    runId: args.runId,
    taskId: args.taskId,
    workerClass: workerClassOf(args),
    reservationId: memoryReservation.id,
    estimateMib: memoryReservation.estimateMib,
    root: config.root,
  }, args.memoryShadow);
  // Compute each spawn's HOME before provider selection: Codex's early return once leaked ANTHROPIC_API_KEY from an
  // operator rc (W1-T18, W1-T2800).
  const workerHomeRoot = workerHomeDir(config);
  const workerHome = perRunWorkerHomeDir(workerHomeRoot, args.runId, { perSpawn: true });
  // W1-T3607: canonicalize even a direct caller's deprecated "openweight" before routing.
  if (args.mountProvider !== undefined) {
    args.mountProvider = canonicalWorkerProviderId(args.mountProvider) as WorkerProviderId;
  }
  if (args.excludeProviders?.length) {
    args.excludeProviders = [...new Set(args.excludeProviders.map((provider) => canonicalWorkerProviderId(provider) as WorkerProviderId))];
  }
  // A reviewer mount normally pins its provider. A re-admission exclusion takes precedence only when it names that provider.
  if (args.mountProvider && args.excludeProviders?.includes(args.mountProvider) &&
      args.routingFallback?.rule !== "overflow-fallback") {
    // A spawn pinned to one cash deployment has no other route: the auction would hand that model to an excluded provider.
    if (args.cashPinnedDeployment !== undefined) {
      throw new Error(`this spawn is pinned to ${args.mountProvider}:${args.cashPinnedDeployment}, and its caller excluded ${args.mountProvider}`);
    }
    args.mountProvider = undefined;
  }
  if (args.mountProvider && !enabledWorkerProviders(config).includes(args.mountProvider)) {
    throw new Error(`mount provider '${args.mountProvider}' is not enabled by the committed host config`);
  }
  // Read the override for provenance only; a pay-per-token mount has no subscription window to invent.
  const routingPolicy = resolveProviderRoutingPolicy(config.root, config, { now: args.providerRouting?.now });
  // W1-T14200: ONE clock and reset curve for this whole decision; a fallback reuses the blocked auction's.
  const headroomTiming = args.routingFallback?.headroomTiming ??
    workerHeadroomTiming((args.providerRouting?.now ?? Date.now)(), args.providerRouting?.loadHeadroomPolicy);
  if (routingPolicy.fallback) {
    console.error(JSON.stringify({
      event: "worker.provider_routing_policy_fallback",
      reason: routingPolicy.fallback.reason,
    }));
  }
  // Cash has no subscription window. Keep it out of the capacity auction (W1-T3607, formerly "openweight").
  const providers = args.mountProvider
    ? [args.mountProvider]
    : routingPolicy.routableProviders.filter((provider) => provider !== "cash");
  // A pinned reviewer's checkout is the code under review, often months old, so its table can miss the pinned model: the running code's table routes.
  const capabilities = args.sandboxIntent === "disposable-review" && args.mountProvider !== undefined
    ? resolveWorkerCapabilities(INSTALL_ROOT) ?? resolveWorkerCapabilities(args.cwd) : resolveWorkerCapabilities(args.cwd);
  const trialRoute = routeModelTrial({ taskId: args.taskId, model: args.model, workerClass: workerClassOf(args), capabilities,
    stateDir: join(config.root, "state"), trials: args.providerRouting?.modelTrials });
  if (trialRoute) args = { ...args, model: trialRoute.model, effort: trialRoute.effort ?? args.effort, modelTrial: trialRoute.assignment };
  const requestedCapability = args.model && capabilities ? codexCapabilityForRequestedModel(capabilities, args.model) : undefined;
  // A Codex model trial sets its arm ahead of the row's order (model-trial.ts). An operator's own Codex model outranks it.
  const codexTrialFor = (tier: CodexModelTier | undefined): ReturnType<typeof routeCodexModelTrial> => {
    const pinned = routingPolicy.codexModelPreference;
    if (!tier || args.mountProvider || !providers.includes("codex") || config.workerProviders?.codexModel !== undefined ||
        config.workerProviders?.codexModels?.[tier] !== undefined ||
        (pinned?.capability === tier && pinned.effort === (mountRequest.effort ?? "default"))) return undefined;
    const byEffort = capabilities?.codex[tier];
    return routeCodexModelTrial({ taskId: args.taskId, workerClass: workerClassOf(args),
      row: (mountRequest.effort ? byEffort?.[mountRequest.effort] : undefined) ?? byEffort?.medium,
      stateDir: join(config.root, "state"), trials: args.providerRouting?.codexModelTrials });
  };
  let codexArm = codexTrialFor(requestedCapability);
  if (codexArm) args = { ...args, codexTrial: codexArm.assignment };
  const operatorPreference = args.mountProvider !== undefined || routingPolicy.preference !== "automatic" ||
    routingPolicy.codexModelPreference !== undefined || config.workerProviders?.codexModel !== undefined;
  const economyFirst = operatorPreference ? undefined : args.economyFirst;
  if (args.economyFirst && (operatorPreference || !providers.includes("codex"))) {
    args.economyFirst.onDecision?.(operatorPreference ? "operator-preference" : "no-codex-capacity");
  }
  const subscriptionOnly = subscriptionOnlyModel(capabilities, args.model);
  const claudeHealthRoute = providers.includes("claude")
    ? await resolveWorkerClaudeHealth(args, capabilities)
    : undefined;
  let assignmentExclusionUnhonoured: WorkerSelectionAssignment["routing"]["exclusion_unhonoured"];
  if (providers.length === 1 && providers[0] === "claude" && args.excludeProviders?.includes("claude") &&
      claudeHealthRoute?.eligible) {
    assignmentExclusionUnhonoured = { reason: "no-eligible-alternative", excludedProviders: [...args.excludeProviders] };
  }
  if (claudeHealthRoute) {
    console.error(JSON.stringify({
      event: "worker.model_health.resolved",
      requested_model: args.model ?? DEFAULT_MODEL_LABEL,
      ...(claudeHealthRoute.routedModel ? { routed_model: claudeHealthRoute.routedModel } : {}),
      state: claudeHealthRoute.state,
      source: claudeHealthRoute.source,
      eligible: claudeHealthRoute.eligible,
      ...(claudeHealthRoute.detail ? { detail: claudeHealthRoute.detail } : {}),
    }));
  }
  let routedClaudeSelection: ProviderSelection | undefined;
  let routedClaudeCapacities: ProviderCapacity[] | undefined;
  let routedClaudePreferenceBypass: { provider: WorkerProviderId; reason: string } | undefined;
  let routedCapabilityPreference: WorkerSelectionAssignment["routing"]["capabilityPreference"];
  let routedModelTrialPreference: RoutedModelTrialPreference | undefined;
  let routedRolePreference: { role: string; provider: WorkerProviderId } | undefined;
  let routedPipelineValueShadow: PipelineValueShadow | undefined;
  if (providers.length === 1 && providers[0] === "claude" && claudeHealthRoute && !claudeHealthRoute.eligible) {
    const capacity = unavailableClaudeCapacity(claudeHealthRoute);
    try {
      (args.providerRouting?.writeStatus ?? writeProviderRoutingStatus)(config.root, {
        state: "blocked",
        enabledProviders: providers,
        reservePercent: routingPolicy.reservePercent,
        observedAtMs: (args.providerRouting?.now ?? Date.now)(),
        cacheValidMs: config.workerProviders?.capacityCacheMs ?? 60_000,
        policy: routingPolicy,
        headroomTiming,
        modelHealth: claudeHealthRoute,
        capacities: [capacity],
      });
    } catch {
      console.error(JSON.stringify({ event: "worker.provider_routing_status_write_failed", reason: "write-failed" }));
    }
    throw new ProviderCapacityBlockedError([capacity]);
  }
  const claudeOnlyWithoutAuction = providers.length === 1 && providers[0] === "claude" && !subscriptionRetry;
  if (claudeOnlyWithoutAuction) {
    const nowMs = (args.providerRouting?.now ?? Date.now)();
    const capacity = await applyClaudeRefusalHold(
      { provider: "claude", readable: true, windows: [] }, join(config.root, "state"), nowMs,
    );
    if (capacity.refusedUntilMs !== undefined) throw new ProviderCapacityBlockedError([capacity]);
  }
  if (
    claudeOnlyWithoutAuction &&
    (args.model !== undefined || routingPolicy.provenance === "overridden" || routingPolicy.fallback)
  ) {
    try {
      (args.providerRouting?.writeStatus ?? writeProviderRoutingStatus)(config.root, {
        state: "not-probed",
        enabledProviders: providers,
        reservePercent: routingPolicy.reservePercent,
        observedAtMs: (args.providerRouting?.now ?? Date.now)(),
        cacheValidMs: config.workerProviders?.capacityCacheMs ?? 60_000,
        policy: routingPolicy,
        ...(claudeHealthRoute ? { modelHealth: claudeHealthRoute } : {}),
      });
    } catch {
      console.error(JSON.stringify({ event: "worker.provider_routing_status_write_failed", reason: "write-failed" }));
    }
  }
  if (!args.mountProvider && !claudeOnlyWithoutAuction) {
    const reservePercent = routingPolicy.reservePercent;
    const economyCapability = args.excludeProviders?.includes("codex") ? undefined : economyFirst?.codexCapability;
    // W1-T16314: an auctioned review never gets a Codex model with an open divergence incident; pinned reviewers do.
    const refusedModels = args.sandboxIntent === "disposable-review" && providers.includes("codex")
      ? (await refusedReviewerModels(join(config.root, "state"))).filter((entry) => (entry.provider ?? "codex") === "codex")
      : [];
    const readCodexFor = (preferred: typeof routingPolicy.codexModelPreference, codexCapability?: CodexModelTier) => {
      const tier = codexCapability ?? requestedCapability;
      const arm = codexTrialFor(tier);
      return (args.providerRouting?.readCodex ?? readCodexCapacity)(config, {
        requestedModel: mountRequest.model,
        requestedEffort: mountRequest.effort,
        // W1-T13447: the Codex model selection applies the Sol trial's arm, told whose preference this is.
        ...(args.taskId ? { taskId: args.taskId } : {}),
        // A preferred model stands the Sol and Terra trials aside, so the two never both move one task.
        ...(arm ? { preferredModel: { capability: tier!, effort: mountRequest.effort ?? "default", model: arm.model } } : preferred ? { preferredModel: preferred,
          preferenceSource: preferred === routingPolicy.codexModelPreference ? "operator" as const : "fix-learner" as const } : {}),
        ...(codexCapability ? { codexCapability } : {}),
        ...(codexCapability && economyFirst?.reason ? { economyReason: economyFirst.reason } : {}),
        ...(refusedModels.length > 0 ? { refusedModels } : {}),
        reservePercent,
        headroomTiming,
        ...(mountRequest.model && capabilities ? { capabilities } : {}),
      });
    };
    let capacities = await Promise.all(
      providers.map((provider) => {
        if (provider === "codex") return readCodexFor(routingPolicy.codexModelPreference, economyCapability);
        if (claudeHealthRoute && !claudeHealthRoute.eligible) return unavailableClaudeCapacity(claudeHealthRoute);
        return (args.providerRouting?.readClaude ?? (() => readClaudeProviderCapacity(config, {
          reservePercent, now: args.providerRouting?.now,
        })))()
          .then((capacity) => claudeHealthRoute
            ? annotateClaudeCapacity(capacity, claudeHealthRoute, args.effort)
            : capacity);
      }),
    );
    let startsOnEconomy = false;
    if (economyFirst && providers.includes("codex")) {
      const codex = capacities.find(capacity => capacity.provider === "codex");
      if (economyCapability && codex?.model) {
        const verdict = providerEligibility(codex, reservePercent, headroomTiming);
        const otherSubscription = capacities.some(capacity => {
          if (capacity.provider === "codex" || args.excludeProviders?.includes(capacity.provider)) return false;
          const other = providerEligibility(capacity, reservePercent, headroomTiming);
          return other.eligible && other.lane === undefined;
        });
        startsOnEconomy = verdict.eligible && (verdict.lane === undefined || !otherSubscription);
      }
      if (!startsOnEconomy && economyCapability) {
        const normal = await readCodexFor(routingPolicy.codexModelPreference);
        capacities = capacities.map(capacity => capacity.provider === "codex" ? normal : capacity);
      }
      economyFirst.onDecision?.(startsOnEconomy ? "economy-first" : "no-codex-capacity");
    }
    if (startsOnEconomy) {
      codexArm = codexTrialFor(economyCapability);
      args = { ...args, codexTrial: codexArm?.assignment };
    }
    const statusBase = {
      enabledProviders: providers,
      reservePercent,
      observedAtMs: (args.providerRouting?.now ?? Date.now)(),
      cacheValidMs: config.workerProviders?.capacityCacheMs ?? 60_000,
      policy: routingPolicy,
      headroomTiming,
      ...(claudeHealthRoute ? { modelHealth: claudeHealthRoute } : {}),
    };
    const publishProviderRoutingStatus = (input: ProviderRoutingWriteInput): void => {
      try {
        (args.providerRouting?.writeStatus ?? writeProviderRoutingStatus)(config.root, input);
      } catch {
        console.error(JSON.stringify({ event: "worker.provider_routing_status_write_failed", reason: "write-failed" }));
      }
    };
    let selection: ProviderSelection;
    let preferenceBypass: ProviderRoutingWriteInput["preferenceBypass"];
    let drew: { reservePercent: number; draw: number | RoutingDrawSeed; mixing?: ProviderMixing };
    try {
      const auction: ReturnType<typeof policyForCapability> = startsOnEconomy
        ? { policy: { ...routingPolicy, preference: "codex" } }
        : args.draftProvider !== undefined && routingPolicy.preference === "automatic" && routingPolicy.routableProviders.includes(args.draftProvider)
        ? { policy: { ...routingPolicy, preference: args.draftProvider } }
        : policyForCapability(
          routingPolicy,
          requestedCapability,
          capabilities?.providerPreference,
          // W1-T12172: the disposable review sandbox identifies the reviewer role for the router.
          { role: args.sandboxIntent === "disposable-review" ? "reviewer" : undefined, preferences: capabilities?.rolePreference,
            ...args.reviewerPreference },
          // W1-T14298: use this decision's capacities, exclusions and W1-T14200's clock and curve.
          { capacities, timing: headroomTiming, ...(args.excludeProviders ? { excludeProviders: args.excludeProviders } : {}) },
          { cohorts: capabilities?.preferenceCohort, buildTaskId: workerClassOf(args) === "implement" ? args.taskId : undefined, reviewsWaiting: args.reviewsWaiting,
            ...(trialRoute?.liveClaudeSubscription && !operatorPreference ? { liveClaudeTrial: trialRoute.assignment.id } : {}),
            ...(args.continuation?.provider === undefined ? {} : { continues: args.continuation.provider }) },
        );
      routedCapabilityPreference = auction.capabilityPreference;
      routedModelTrialPreference = auction.modelTrialPreference;
      routedRolePreference = auction.rolePreference;
      const initialCandidates = providerExclusionCandidates(
        capacities, auction.policy.reservePercent, args.excludeProviders, auction.policy.routableProviders, headroomTiming,
        args.crossLabExclusion,
      );
      // W1-T5535: read the draw key BEFORE the learner re-reads a model, so enrolment ignores the learner.
      const keyed = auctionDrawSeed(args, auction.policy, initialCandidates.capacities, requestedCapability, headroomTiming);
      const draw = args.providerRouting?.draw ?? keyed;
      const learned = args.providerRouting?.learnedArms;
      let fixLearning: { mixing: ProviderMixing; weights: FixRoutingWeights } | undefined;
      // W1-T14297: a capability or role preference that is not bypassed names the provider, never the learner's mix.
      const byPreference = (current: ProviderCapacity[]) => auction.policy.preference === "automatic" ? undefined
        : selectWorkerProviderWithExclusions(current, auction.policy, draw, args.excludeProviders, headroomTiming,
          args.crossLabExclusion);
      if (learned) {
        // W1-T14297: only the OPERATOR's own preference stands the learner aside, never one the committed table produced.
        const stoodAside = startsOnEconomy ? "fix-economy-first" : keyed.unit === "task" ? "live-routing-experiment"
          : routingPolicy.preference !== "automatic" ? "operator-preference" : undefined;
        if (stoodAside) emitFixRoutingDecision(learned, { learner: FIX_ROUTING_LEARNER, applied: false, reason: stoodAside });
        else {
          const preferred = byPreference(capacities);
          const learning = await applyFixLearner({
            args: args.modelTrial ? { ...args, effort: mountRequest.effort } : args,
            learned, capacities, seed: routingDrawValue(keyed).seed, capability: requestedCapability, capabilities,
            codexPreference: routingPolicy.codexModelPreference ?? args.codexTrial, reservePercent: routingPolicy.reservePercent, headroomTiming, readCodexFor,
            ...(preferred && !preferred.preferenceBypass ? { only: preferred.selection.provider } : {}),
          });
          capacities = learning.capacities;
          fixLearning = { mixing: learning.mixing, weights: learning.weights };
        }
      }
      const finalCandidates = providerExclusionCandidates(
        capacities, auction.policy.reservePercent, args.excludeProviders, auction.policy.routableProviders, headroomTiming,
        args.crossLabExclusion,
      );
      const preferred = fixLearning ? byPreference(capacities) : undefined;
      const routed = fixLearning && preferred && !preferred.preferenceBypass
        // The preference serves: its provider holds the whole share, and the learner shaped only that provider's model.
        ? {
          selection: selectWorkerProvider([preferred.selection.capacity], auction.policy.reservePercent, draw, fixLearning.mixing,
            headroomTiming),
          preferenceBypass: undefined,
          exclusion_unhonoured: preferred.exclusion_unhonoured,
        }
        : fixLearning
        ? {
          selection: selectWorkerProvider(
            finalCandidates.capacities.filter((capacity) => auction.policy.routableProviders.includes(capacity.provider)),
            auction.policy.reservePercent, draw, fixLearning.mixing, headroomTiming,
          ),
          preferenceBypass: preferred?.preferenceBypass,
          exclusion_unhonoured: finalCandidates.exclusion_unhonoured,
        }
        : selectWorkerProviderWithExclusions(capacities, auction.policy, draw, args.excludeProviders, headroomTiming,
          args.crossLabExclusion);
      selection = routed.selection;
      drew = { reservePercent: auction.policy.reservePercent, draw, mixing: fixLearning?.mixing };
      preferenceBypass = routed.preferenceBypass;
      assignmentExclusionUnhonoured = routed.exclusion_unhonoured;
      const learnedProbabilities = selection.draw?.learned?.probabilities;
      if (fixLearning && learned && learnedProbabilities) {
        emitFixRoutingDecision(learned, fixRoutingDecisionFields({
          weights: fixLearning.weights,
          probabilities: learnedProbabilities,
          selected: { provider: selection.provider, model: fixArmModel(args, selection.capacity, capabilities) },
        }));
      }
    } catch (error) {
      // W1-T3692: a blocked auction may make one bounded cash retry outside the capacity auction.
      const checkDraftFit = args.draftRouting?.cashFit;
      const allowanceRefusal = (models: readonly string[]) => checkDraftFit ? undefined
        : cashAllowanceFallbackRefusal(config, executionFor("cash").prompt, models,
          fixedClock((args.providerRouting?.now ?? Date.now)()).iso());
      const plainCashModels = () => {
        const choice = selectOpenWeightModel(capabilities, args.model, args.effort, Buffer.byteLength(executionFor("cash").prompt, "utf8"),
          { config, runId: args.runId, taskId: args.taskId, cashSqueezed: true, modelApprovals: config.modelApprovals,
            ...(args.routingTrial?.arm === "cash" && args.routingTrial.models ? { only: args.routingTrial.models } : {}) });
        return [choice.model, ...choice.alternatives];
      };
      // W1-T13672: a deferred cash-mount spawn returns to its own cash route, never to a squeeze or overflow fallback.
      const deferred = args.cashDeferred !== undefined || subscriptionRetry;
      // A fallback can still serve the work. Retire the previous credits signal without changing the review's quota reading.
      const spawnFallback = (mountProvider: WorkerProviderId, fallback: Pick<SpawnWorkerArgs,
        "cashSqueezed" | "cashOpusEmergency" | "cashSonnetEmergency" | "routingFallback" | "tools">) => {
        publishProviderRoutingStatus({ ...statusBase, state: "invalidate-credits" });
        return spawnWorker({
          ...args,
          ...fallback,
          economyFirst: undefined,
          ...(fallback.routingFallback ? { routingFallback: { ...fallback.routingFallback, headroomTiming } } : {}),
          mountProvider,
        }, mountRequest);
      };
      if (error instanceof ProviderCapacityBlockedError && args.mountProvider === undefined && subscriptionOnly && !deferred) {
        const divertTools = args.cashTools ?? args.tools;
        const env = args.env ?? process.env;
        const bothSubscriptionsObserved = capacities.some((row) => row.provider === "claude") &&
          capacities.some((row) => row.provider === "codex");
        const refusal = (!bothSubscriptionsObserved ? "both subscription capacities were not observed" : undefined) ??
          cashFallbackRefusal(config, divertTools) ??
          (!env[FOUNDRY_CLAUDE_API_KEY_ENV] || !env[FOUNDRY_CLAUDE_ENDPOINT_ENV]
            ? "Foundry Opus endpoint or daemon key is absent" : undefined) ??
          allowanceRefusal(foundryClaudeLadder(args.model, "frontier", capabilities));
        if (refusal === undefined) {
          console.error(JSON.stringify({ event: "worker.provider.cash_opus_fallback", reason: "both subscriptions blocked", requested_model: args.model }));
          return await spawnFallback("cash", {
            cashSqueezed: true,
            cashOpusEmergency: true,
            routingFallback: { rule: "cash-opus-fallback", capacities },
            ...(divertTools === undefined ? {} : { tools: [...divertTools] }),
          });
        }
        console.error(JSON.stringify({ event: "worker.provider.subscription_only_hold", requested_model: args.model, reason: refusal }));
        error.message += `; ${refusal}`;
      } else if (error instanceof ProviderCapacityBlockedError && args.mountProvider === undefined && !deferred) {
        // Judge the diverted spawn on its declared cash tools. The original lane's tools can misclassify either outcome.
        const divertTools = args.cashTools ?? args.tools;
        const refusal = cashFallbackRefusal(config, divertTools);
        // W1-T4785: a squeezed BALANCED task tries Foundry Sonnet 5.5 first; Luna stays the fallback.
        const sonnetEnv = args.env ?? process.env;
        const canTrySonnet = requestedCapability === "balanced" &&
          !!sonnetEnv[FOUNDRY_CLAUDE_API_KEY_ENV] && !!sonnetEnv[FOUNDRY_CLAUDE_ENDPOINT_ENV];
        const avoided = cashAvoidModels;
        if (refusal === undefined && (!checkDraftFit || avoided.length > 0 || paidCashDeployments.length > 0)) {
          let models: string[];
          try { models = plainCashModels(); }
          catch (selectionError) {
            if (!canTrySonnet) throw selectionError;
            // A refused plain ladder does not remove the independently eligible Sonnet arm.
            models = [];
          }
          if (canTrySonnet) models.push(...foundryClaudeLadder(args.model, "balanced", capabilities), ...cashSonnetAlternatives(executionFor("cash").prompt, config, args));
          const candidates = models.filter(model => !avoided.includes(model));
          const eligible = candidates.filter(model => !paidCashDeployments.includes(model));
          const held = checkDraftFit
            ? (eligible.length === 0 ? "no eligible cash deployment" : undefined)
            : allowanceRefusal([...new Set(eligible)]);
          if (held !== undefined) {
            console.error(JSON.stringify({ event: "worker.provider.cash_fallback_refused", refusal: held }));
            if (eligible.length === 0 && candidates.length > 0) {
              publishProviderRoutingStatus({ ...statusBase, state: "blocked", capacities });
              throw new CashDraftResumeBlockedError();
            }
            error.message += `; ${held}`;
            publishProviderRoutingStatus({ ...statusBase, state: "blocked", capacities });
            throw error;
          }
        }
        if (refusal === undefined && canTrySonnet) {
          console.error(JSON.stringify({
            event: "worker.provider.cash_sonnet_fallback",
            reason: "no subscription had readable headroom",
            requested_model: args.model,
          }));
          return await spawnFallback("cash", {
            cashSqueezed: true,
            cashSonnetEmergency: true,
            routingFallback: { rule: "cash-sonnet-fallback", capacities },
            ...(divertTools === undefined ? {} : { tools: [...divertTools] }),
          });
        }
        if (refusal === undefined) {
          console.error(JSON.stringify({
            event: "worker.provider.cash_fallback",
            reason: "no subscription had readable headroom",
            tools: divertTools,
            blocked: capacities.map((c) => `${c.provider}=${c.readable ? "readable" : c.detail ?? "unreadable"}`),
          }));
          // Keep the true blocked status. No ProviderSelection exists for this fallback.
          return await spawnFallback("cash", {
            // Claim the squeeze ceiling only here, after all subscription reads were exhausted or unreadable.
            cashSqueezed: true,
            routingFallback: { rule: "cash-fallback", capacities },
            ...(divertTools === undefined ? {} : { tools: [...divertTools] }),
          });
        }
        console.error(JSON.stringify({
          event: "worker.provider.cash_fallback_refused",
          refusal,
        }));
        // Try cheaper cash first. API-billed Claude follows only if cash cannot serve the lane, such as one requiring a shell.
        const overflowRefusal = overflowFallbackRefusal(config, args.env ?? process.env);
        if (overflowRefusal === undefined) {
          console.error(JSON.stringify({
            event: "worker.provider.overflow_fallback",
            reason: "no subscription had readable headroom; billing this spawn to API credits",
            cash_refusal: refusal,
            blocked: capacities.map((c) => `${c.provider}=${c.readable ? "readable" : c.detail ?? "unreadable"}`),
          }));
          // Setting mountProvider skips the auction on re-entry and bounds the fallbacks to a single retry.
          return await spawnFallback("claude", {
            routingFallback: { rule: "overflow-fallback", capacities },
          });
        }
        console.error(JSON.stringify({
          event: "worker.provider.overflow_fallback_refused",
          refusal: overflowRefusal,
        }));
      }
      publishProviderRoutingStatus({ ...statusBase, state: "blocked", capacities });
      throw error;
    }
    if (selection.provider === "codex" && args.modelTrial) args = { ...args, ...mountRequest };
    publishProviderRoutingStatus({ ...statusBase, state: "selected", capacities, selection, preferenceBypass });
    console.error(
      JSON.stringify({
        event: "worker.provider.selected",
        provider: selection.provider,
        preference: routingPolicy.preference,
        ...(routedCapabilityPreference ? { capability_preference: routedCapabilityPreference } : {}),
        ...(routedRolePreference ? { role_preference: routedRolePreference } : {}),
        ...(preferenceBypass ? { preference_bypass: preferenceBypass } : {}),
        tightest_remaining_percent: selection.tightestRemainingPercent,
        ...(selection.allocationWeight !== undefined ? { allocation_weight: selection.allocationWeight } : {}),
        ...(selection.allocationSharePercent !== undefined
          ? { allocation_share_percent: selection.allocationSharePercent }
          : {}),
        capacities: capacities.map((capacity) => ({
          provider: capacity.provider,
          readable: capacity.readable,
          ...(capacity.model ? { model: capacity.model, effort: capacity.effort } : {}),
          // W1-T2828: use the same accountLabel field for both providers. Codex's label previously never reached the row.
          ...(capacity.accountLabel ? { account_label: capacity.accountLabel } : {}),
          windows: capacity.windows.map((window) => ({ name: window.name, used_percent: window.usedPercent })),
          ...(capacity.allocationWindows
            ? {
                allocation_windows: capacity.allocationWindows.map((window) => ({
                  name: window.name,
                  used_percent: window.usedPercent,
                })),
              }
            : {}),
          ...(capacity.detail ? { detail: capacity.detail } : {}),
        })),
      }),
    );
    routedPipelineValueShadow = await pipelineValueShadow(args, { ...drew, selection, capacities, timing: headroomTiming,
      capability: startsOnEconomy ? economyCapability : requestedCapability, stateDir: join(config.root, "state") });
    if (selection.provider === "codex") {
      args.assertProviderProven?.("codex", selection.capacity.model);
      const spawnCodex: NonNullable<NonNullable<SpawnWorkerArgs["providerRouting"]>["spawnCodex"]> =
        args.providerRouting?.spawnCodex ?? spawnCodexWorker;
      const execution = executionFor("codex");
      const runCodex: typeof spawnCodex = async (codexArgs, workerConfig, capacity) => retiredAtLaunch() ?? retiredInAdapter(() =>
        spawnCodex({ ...codexArgs, prompt: execution.prompt, resumeSessionId: execution.resumeSessionId,
          containment: boundContainment, fixtureSpawn: args.containment?.spawn !== undefined }, workerConfig, capacity));
      if (args.providerRouting?.spawnCodex === undefined) {
        assertLiveSpawnAllowed(`spawnCodexWorker for task ${args.taskId ?? "<no taskId>"}`);
      }
      // W1-T12150: a build in the effort experiment runs at its arm's effort; every other spawn keeps its mount's.
      const effortExperiment = codexBuildEffortArm(args, { provider: "codex", model: selection.capacity.model,
        effort: selection.capacity.effort ?? args.effort, capability: startsOnEconomy ? economyCapability : requestedCapability,
        capabilities });
      const codexCapacity = effortExperiment ? { ...selection.capacity, effort: effortExperiment.assignedEffort } : selection.capacity;
      // The ledger sink runs before any Codex worker home is materialized or capacity is charged.
      const selectionAssignmentId = emitWorkerSelectionAssignment(args, {
        provider: "codex",
        model: selection.capacity.model,
        effort: selection.capacity.effort,
        effortExperiment,
        capacity: selection.capacity,
        capacities,
        mode: "multi-provider",
        selectionPath: "auction",
        policy: routingPolicy,
        headroomTiming,
        selection,
        preferenceBypass,
        capabilityPreference: routedCapabilityPreference,
        modelTrialPreference: routedModelTrialPreference,
        rolePreference: routedRolePreference,
        pipelineValueShadow: routedPipelineValueShadow,
        capability: startsOnEconomy ? economyCapability : requestedCapability,
        exclusion_unhonoured: assignmentExclusionUnhonoured,
      });
      let measurement: ProviderWindowMeasurement | undefined;
      try {
        // Materialize the redirected home first, so its blank rc files stop Codex's shell reading the operator's
        // exports.
        materializeWorkerHome({ workerHome, realHome, platform: args.keychain?.platform });
        measurement = await beginSelectedCapacityMeasurement(args, config, selection, capabilities);
        const result = await runCodex({ ...args, workerHome, zdotdir: workerZdotdir(config) }, config, codexCapacity);
        // A trial arm is costed at its registered price: a new release has no price row, and a trial needs its cost.
        if (codexArm?.price && codexArm.model === selection.capacity.model && result.tokenUsageState === "observed") {
          result.notionalCostUsd = codexTrialCostUsd(codexArm.price, result.tokens);
        }
        result.promptChars = execution.prompt.length;
        result.continuation = execution.receipt;
        result.routedModel = selection.capacity.model ?? result.model;
        result.selectionAssignmentId = selectionAssignmentId;
        if (args.model) result.model = args.model;
        if (claudeHealthRoute) {
          result.modelHealthState = claudeHealthRoute.state;
          result.modelHealthSource = claudeHealthRoute.source;
        }
        result.accountLabel = selection.capacity.accountLabel;
        result.windowConsumption = await finishSelectedCapacityMeasurement(args, config, selection, measurement, capabilities);
        // W1-T3097: ledger model, capability and candidates only for the missing-table fallback.
        const capabilityFallbackReason = selection.capacity.modelDecision?.capabilityFallbackReason;
        if (capabilityFallbackReason) {
          const decision = selection.capacity.modelDecision!;
          // TRAP: readCodexCapacity without args.model and capabilities also tries config.root; record that
          // (W1-T17864).
          const searchedPaths = [...new Set([...capabilityTableSearchPaths(args.cwd), mountsPath(config.root)])];
          result.codexCapabilityFallback = {
            reason: capabilityFallbackReason,
            ...(decision.requestedModel ? { requestedModel: decision.requestedModel } : {}),
            capabilityUsed: decision.requestedCapability,
            candidates: decision.mappedCandidates,
            searchedPaths,
          };
          console.error(
            JSON.stringify({
              event: "worker.codex_capability_fallback",
              reason: capabilityFallbackReason,
              requested_model: decision.requestedModel ?? null,
              capability_used: decision.requestedCapability,
              candidates: decision.mappedCandidates,
              searched_paths: searchedPaths,
            }),
          );
        }
        return result;
      } catch (error) {
        if (measurement) abandonProviderWindowMeasurement(measurement);
        throw error;
      } finally {
        // Reap only this spawn's HOME, including on errors (W1-T170, W1-T2800).
        reapWorkerHome(workerHomeRoot, workerHome);
      }
    }
    routedClaudeSelection = selection;
    routedClaudeCapacities = capacities;
    routedClaudePreferenceBypass = preferenceBypass;
  }
  if (args.mountProvider === "codex") {
    if (args.modelTrial) args = { ...args, ...mountRequest };
    // The mount is the authority for Codex here; capacity is auction-only.
    const named = args.model !== undefined && modelAllowed(args.model, config) &&
      Object.values(capabilities?.codex ?? {}).some((byEffort) => Object.values(byEffort).some((models) => models.includes(args.model!)))
      ? { model: args.model, effort: args.effort }
      : undefined;
    args.assertProviderProven?.("codex", named?.model ?? config.workerProviders?.codexModel);
    const spawnCodex: NonNullable<NonNullable<SpawnWorkerArgs["providerRouting"]>["spawnCodex"]> =
      args.providerRouting?.spawnCodex ?? spawnCodexWorker;
    const execution = executionFor("codex");
    const runCodex: typeof spawnCodex = async (codexArgs, workerConfig, capacity) => retiredAtLaunch() ?? retiredInAdapter(() =>
      spawnCodex({ ...codexArgs, prompt: execution.prompt, resumeSessionId: execution.resumeSessionId,
        containment: boundContainment, fixtureSpawn: args.containment?.spawn !== undefined }, workerConfig, capacity));
    if (args.providerRouting?.spawnCodex === undefined) {
      assertLiveSpawnAllowed(`spawnCodexWorker for task ${args.taskId ?? "<no taskId>"}`);
    }
    const selectionAssignmentId = emitWorkerSelectionAssignment(args, {
      provider: "codex",
      // W1-T4615: other labels run the configured Codex model; the label stays in `requested.model`.
      model: named?.model ?? config.workerProviders?.codexModel ?? args.model,
      effort: args.effort,
      mode: "mount-affinity",
      selectionPath: "mount-affinity",
      policy: routingPolicy,
      headroomTiming,
      capability: requestedCapability,
    });
    try {
      materializeWorkerHome({ workerHome, realHome, platform: args.keychain?.platform });
      const result = await runCodex({ ...args, workerHome, zdotdir: workerZdotdir(config) }, config, named);
      result.promptChars = execution.prompt.length;
      result.continuation = execution.receipt;
      result.selectionAssignmentId = selectionAssignmentId;
      result.routedModel ??= result.model;
      if (args.model) result.model = args.model;
      return result;
    } finally {
      reapWorkerHome(workerHomeRoot, workerHome);
    }
  }
  if (args.mountProvider === "cash") {
    if (subscriptionOnly && !(args.cashOpusEmergency === true && args.cashSqueezed === true && args.routingFallback?.rule === "cash-opus-fallback")) {
      throw new SubscriptionOnlyRefusedError(args.model!);
    }
    // A draft refused on the previous poll can use subscription headroom before retrying its cash mount.
    if (subscriptionRetry && cashAdmissionApplies(args, routingPolicy.routableProviders)) {
      try {
        return await spawnWorker({
          ...args,
          mountProvider: undefined,
        }, mountRequest);
      } catch (error) {
        if (!(error instanceof ProviderCapacityBlockedError)) throw error;
      }
    }
    const openWeightAdapter = args.providerRouting?.spawnOpenWeight ?? spawnOpenWeightWorker;
    const runOpenWeight: NonNullable<NonNullable<SpawnWorkerArgs["providerRouting"]>["spawnOpenWeight"]> =
      async (openWeightArgs, workerConfig, selection) => retiredAtLaunch()
        ?? retiredInAdapter(() => openWeightAdapter(openWeightArgs, workerConfig, selection));
    const execution = executionFor("cash");
    const executionPrompt = execution.prompt;
    // env means child extras here, but a complete daemon override in the adapter. Keep custody distinct.
    const { env: workerEnv, ...cashArgs } = args;
    if (args.providerRouting?.spawnOpenWeight === undefined) {
      assertLiveSpawnAllowed(`spawnOpenWeightWorker for task ${args.taskId ?? "<no taskId>"}`);
    }
    // The capability table resolves model and effort for cash, which has no capacity window.
    const [foundryLead, ...foundryNext] = foundryClaudeLadder(args.model, args.cashOpusEmergency === true ? "frontier" : "balanced", capabilities);
    let openWeight: OpenWeightModelSelection = args.cashOpusEmergency === true
      ? { model: foundryLead!, effort: args.effort ?? "medium", capability: "frontier", alternatives: foundryNext }
      : args.cashSonnetEmergency === true
      ? { model: foundryLead!, effort: args.effort ?? "medium", capability: "balanced",
        alternatives: [...foundryNext, ...cashSonnetAlternatives(executionPrompt, config, args)] }
      : selectOpenWeightModel(
      capabilities,
      args.model,
      args.effort,
      Buffer.byteLength(executionPrompt, "utf8"),
      {
        config, runId: args.runId, taskId: args.taskId,
        cashSqueezed: args.cashSqueezed === true,
        modelApprovals: config.modelApprovals,
        bakeoffDeployment: cashTrialPinnedDeployment(args.routingTrial, config),
        // W1-T11075: a judge shadow pins its one deployment the same way, outside the capability row's candidates.
        ...((args.routingTrial?.id === "inbox-bakeoff" || args.routingTrial?.id === JUDGE_SHADOW_TRIAL_ID ||
          (args.routingTrial?.id === KIMI_BUILD_CANARY_ID && args.routingTrial.models?.[0] === KIMI_BUILD_CANARY_MODEL)) &&
          args.routingTrial.arm === "cash" && args.routingTrial.models?.length === 1
          ? { bakeoffDeployment: args.routingTrial.models[0] } : {}),
        ...(args.cashPinnedDeployment === undefined ? {} : { bakeoffDeployment: args.cashPinnedDeployment }),
        ...(args.routingTrial?.arm === "cash" && args.routingTrial.models ? { only: args.routingTrial.models } : {}),
      },
    );
    const unpaid = [openWeight.model, ...openWeight.alternatives]
      .filter(model => !paidCashDeployments.includes(model));
    const remaining = unpaid.filter(model => !cashAvoidModels.includes(model));
    const avoidExhausted = remaining.length === 0;
    const eligible = avoidExhausted ? unpaid : remaining;
    if (eligible.length > 0) openWeight = { ...openWeight, model: eligible[0]!, alternatives: eligible.slice(1) };
    let draftChoice: DraftChoice | undefined;
    let draftReadError: string | undefined;
    let stats: DraftStats | undefined;
    if (args.draftRouting) {
      try {
        // W1-T13185: awaited, never a synchronous ledger union on the loop (a 143 s stall on 2026-11-16).
        stats = await args.draftRouting.readStats();
      } catch (error) {
        draftReadError = String(error);
        recordDraftRouting(args.draftRouting.log, "draft.routing.error", { lane: args.draftRouting.lane, proposal_id: args.draftRouting.proposalId,
          error: draftReadError, reason: "stats-read-failed-row-order" });
      }
    }
    // W1-T13672: cash runs first only within its share of the day, else the auction, which may hand it back.
    if (!subscriptionRetry && cashAdmissionApplies(args, routingPolicy.routableProviders) && !(args.draftRouting && stats === undefined)) {
      const deferral = cashDeferral(config, args, [openWeight.model, ...openWeight.alternatives], executionPrompt, stats);
      if (deferral) {
        console.error(JSON.stringify({ event: "worker.provider.cash_deferred", ...deferral }));
        try {
          return await spawnWorker({
            ...args,
            mountProvider: undefined,
            cashDeferred: deferral,
          }, mountRequest);
        } catch (error) {
          if (!(error instanceof ProviderCapacityBlockedError)) throw error;
          console.error(JSON.stringify({ event: "worker.provider.cash_deferral_unserved", deployment: deferral.deployment,
            reason: String(error.message).slice(0, 512) }));
        }
      }
    }
    if (eligible.length === 0) throw new CashDraftResumeBlockedError();
    if (args.draftRouting) {
      if (stats) {
        draftChoice = chooseDraftDeployment(stats, [openWeight.model, ...openWeight.alternatives].map((deployment) => ({
          deployment, estimatedCostUsd: openWeightUsageUsd(deployment, openWeight.estimatedTokens ?? 1, OPENWEIGHT_MAX_COMPLETION_TOKENS),
        })), args.draftRouting.random);
        for (const skip of draftChoice.skipped ?? []) recordDraftRouting(args.draftRouting.log, "draft.routing.skip", {
          lane: args.draftRouting.lane, proposal_id: args.draftRouting.proposalId, ...skip, reason: "refused-or-failed",
        });
        for (const skip of draftChoice.floorSkipped ?? []) recordDraftRouting(args.draftRouting.log, "draft.routing.skip", {
          lane: args.draftRouting.lane, proposal_id: args.draftRouting.proposalId, deployment: skip.deployment,
          attempts: skip.attempts, clean_rate: skip.cleanRate, reason: "clean-rate-below-floor",
        });
        openWeight = { ...openWeight, model: draftChoice.deployment,
          alternatives: draftChoice.arms.map((arm) => arm.deployment).filter((model) => model !== draftChoice!.deployment) };
      }
    }
    assertModelAllowed(openWeight.model, config);
    const cashAssignment = (model: string, alternatives: readonly string[]) => emitWorkerSelectionAssignment(args, {
      provider: "cash",
      model,
      effort: openWeight.effort,
      mode: "mount-affinity",
      selectionPath: "mount-affinity",
      policy: routingPolicy,
      headroomTiming,
      alternatives,
      capability: openWeight.capability,
    });
    let selectionAssignmentId = cashAssignment(openWeight.model, openWeight.alternatives);
    const cashController = new AbortController();
    const relayAbort = (): void => cashController.abort(args.signal?.reason);
    if (args.signal?.aborted) relayAbort();
    else args.signal?.addEventListener("abort", relayAbort, { once: true });
    let cashAbandonment: WorkerAbandonmentEvidence | undefined;
    const cashWatchdog = args.clockBound ? createWorkerClockBoundWatchdog(args.clockBound) : undefined;
    let stopCashWatchdog: (() => void) | undefined;
    const cashObserver: WorkerStreamObserver = (event) => {
      cashWatchdog?.observer(args.clockBound?.now ? { ...event, tsMs: args.clockBound.now() } : event);
      args.streamObserver?.(event);
    };
    try {
      materializeWorkerHome({ workerHome, realHome, platform: args.keychain?.platform });
      stopCashWatchdog = cashWatchdog?.start((evidence) => {
        cashAbandonment = evidence;
        cashController.abort();
      });
      // Cash drafts also walk on a broken fragment contract; each rung retains the adapter's cap gate.
      let firstRung = true;
      let draftContractFailed = false;
      let draftFallback: { reason: string; model: string } | undefined;
      const result = await runOpenWeightWalkingLadder(
        async (selection) => {
          if (firstRung) firstRung = false;
          else selectionAssignmentId = cashAssignment(selection.model,
            openWeight.alternatives.slice(openWeight.alternatives.indexOf(selection.model) + 1));
          if (args.draftRouting) recordDraftRouting(args.draftRouting.log, "draft.routing.choice", {
            lane: args.draftRouting.lane, proposal_id: args.draftRouting.proposalId, deployment: selection.model,
            reason: avoidExhausted ? "avoid-exhausted"
              : draftFallback?.reason ?? (draftReadError ? "stats-read-failed-row-order" : draftChoice?.reason),
            ...(draftFallback ? { previous_deployment: draftFallback.model } : {}),
            posterior: draftChoice?.arms.find((arm) => arm.deployment === selection.model) ?? {
              alpha: 1, beta: 1 + [openWeight.model, ...openWeight.alternatives].indexOf(selection.model),
            },
          });
          cashController.signal.throwIfAborted();
          const fit = args.draftRouting?.cashFit?.({ deployment: selection.model, promptChars: executionPrompt.length,
            promptBytes: Buffer.byteLength(executionPrompt, "utf8"), squeezed: args.cashSqueezed,
            atIso: fixedClock((args.providerRouting?.now ?? systemClock.now)()).iso() });
          if (fit && !fit.fits) throw new CashDraftSkippedError(fit);
          const rung: WorkerResult = await runOpenWeight({ ...cashArgs, workerEnv, prompt: executionPrompt,
            signal: cashController.signal, streamObserver: cashObserver,
            resumeSessionId: undefined, containment: boundContainment, workerHome, zdotdir: workerZdotdir(config) }, config, selection);
          // W1-T13868: a rung the abort cut short still names the model its responses reported, on the error that replaces it.
          if (cashController.signal.aborted) {
            const reason: unknown = cashController.signal.reason;
            // Throw the caller's reason unchanged; a primitive cannot carry the record, so the call's table keeps it.
            if (reason === null || typeof reason !== "object") { observeReturnedServedModel(rung); throw reason; }
            throw withObservedServedModel(reason as Error,
              { servedModel: rung.servedModel ?? null, ...(rung.servedModelReason ? { servedModelReason: rung.servedModelReason } : {}) });
          }
          rung.promptChars = executionPrompt.length;
          rung.continuation = execution.receipt;
          rung.selectionAssignmentId = selectionAssignmentId;
          rung.routedModel ??= selection.model;
          if (args.draftRouting) {
            let outcome = { clean: false, contractFailed: false };
            if (!rung.isError && !rung.usageRefusal && !rung.budgetRefused) {
              try { outcome = args.draftRouting.evaluate(rung); }
              catch (error) {
                outcome.contractFailed = true;
                recordDraftRouting(args.draftRouting.log, "draft.routing.error", { lane: args.draftRouting.lane,
                  proposal_id: args.draftRouting.proposalId, deployment: selection.model, error: String(error), reason: "output-contract" });
              }
            }
            draftContractFailed = outcome.contractFailed;
            const endClass: DraftOutcome = rung.usageRefusal || rung.budgetRefused ? "refused"
              : rung.isError ? "failed" : outcome.contractFailed ? "contract-failed" : outcome.clean ? "clean" : "not-clean";
            // A denied first reservation is no model-quality sample; require the complete zero-work receipt.
            const notInvokedBudgetRefusal = rung.isError && rung.budgetRefused === true &&
              rung.budgetReservedUsd === 0 && rung.budgetSettledUsd === 0 && rung.costUsd === 0 &&
              rung.tokens.input === 0 && rung.tokens.output === 0 && rung.tokens.cacheRead === 0 && rung.tokens.cacheCreation === 0 &&
              rung.servedModel === null && rung.sessionId === "" && rung.text === "" && rung.blocks.length === 0;
            recordDraftRouting(args.draftRouting.log, "draft.routing.outcome", { lane: args.draftRouting.lane,
              proposal_id: args.draftRouting.proposalId, deployment: selection.model, session_id: rung.sessionId,
              selection_assignment_id: selectionAssignmentId,
              ...(notInvokedBudgetRefusal ? { quality_sample: "not-invoked-budget-refusal" } : {}),
              ts: systemClock.iso(), outcome: endClass,
              draft_cost_usd: rung.costUsd, clean: outcome.clean, contract_failed: outcome.contractFailed });
          }
          return rung;
        },
        openWeight,
        (attempt) => {
          draftFallback = { reason: attempt.reason, model: attempt.selection.model };
          try { args.onModelFallbackAttempt?.({ selectionAssignmentId, model: attempt.selection.model,
            reason: attempt.reason, ...(attempt.result ? { result: attempt.result } : {}) }); }
          catch { console.error(JSON.stringify({ event: "worker.openweight.rung_telemetry_unavailable", reason: "sink-failed" })); }
        },
        args.draftRouting ? () => draftContractFailed : undefined,
      );
      result.selectionAssignmentId = selectionAssignmentId;
      // W1-T4785: a Sonnet attempt refused before spending re-enters as cash-fallback for Luna; a billed run is
      // returned.
      if (args.cashSonnetEmergency === true && sonnetRefusedBeforeTransport(result)) {
        console.error(JSON.stringify({
          event: "worker.provider.cash_sonnet_fallback_refused",
          reason: result.budgetRefused ? "foundry claude cap exhausted"
            : result.openWeightDeploymentAbsent ? "deployment absent" : "refused before transport",
          next: "cash-fallback",
        }));
        try { args.onModelFallbackAttempt?.({ selectionAssignmentId, model: result.routedModel ?? openWeight.model,
          reason: "cash-sonnet-refused", result }); }
        catch { console.error(JSON.stringify({ event: "worker.outer_fallback_telemetry_unavailable", reason: "sink-failed" })); }
        stopCashWatchdog?.();
        return await spawnWorker({
          ...args,
          signal: cashController.signal,
          cashSonnetEmergency: false,
          routingFallback: { rule: "cash-fallback", capacities: args.routingFallback?.capacities ?? [], headroomTiming },
        }, mountRequest);
      }
      return result;
    } catch (error) {
      if (cashAbandonment) throw new WorkerAbandonedError(cashAbandonment, error);
      throw error;
    } finally {
      stopCashWatchdog?.();
      args.signal?.removeEventListener("abort", relayAbort);
      reapWorkerHome(workerHomeRoot, workerHome);
    }
  }
  args.assertProviderProven?.("claude");
  // Resolve the binary before HOME or keychain setup; the refusal carries reasonClass "blocked_toolchain" (W1-T113,
  // W1-T91).
  const resolvedClaudeBin = resolveClaudeExecutable(args.claudeExecutable?.cache ?? claudeExecutableCache, args.claudeExecutable?.deps);
  // Each spawn gets its own HOME, reaped only by that spawn; sharing by runId let teardown remove a live sibling's
  // (W1-T170, W1-T2800).
  let ownScratch: string | undefined; // this spawn's darwin temp base, reaped beside its home
  let spawnSettingsFile: string | undefined;
  try {
    // macOS keychain-unlock gate, so a locked login keychain cannot kill the spawn; failures throw WorkerKeychainError
    // pre-spawn.
    let workerKeychainPath: string | undefined;
    const platform = args.keychain?.platform ?? process.platform;
    // Resolved fresh per spawn on EVERY platform, so every result names its account (W1-T265, W1-T268).
    const accountId = args.keychain?.accountId ?? resolveActiveAccountId();
    if (platform === "darwin") {
      const keychainSummary = ensureWorkerKeychain({
        ...workerKeychainPaths(join(config.root, "state")),
        loginKeychainPath: join(realHome, "Library", "Keychains", "login.keychain-db"),
        grantApps: workerKeychainGrantApps(resolvedClaudeBin),
        runner: args.keychain?.runner,
        exists: args.keychain?.exists,
        accountId,
        priorSpawnCredentialExpired: args.keychain?.priorSpawnCredentialExpired,
        // First forwarding of expectedRunMs; see the option's doc (W1-T2518).
        expectedRunMs: args.keychain?.expectedRunMs,
        // W1-T15917: a set setup token is the credential, so a headless (ssh) spawn skips the locked login keychain.
        envToken: args.keychain ? args.keychain.envToken : process.env.CLAUDE_CODE_OAUTH_TOKEN,
      });
      // Logged on EVERY darwin call; a throw's message already names the headroom (W1-T2518).
      (args.logKeychainHeadroom ?? defaultLogKeychainHeadroom)(keychainSummary, args.keychain?.expectedRunMs, {
        runId: args.runId,
        taskId: args.taskId,
      });
      workerKeychainPath = keychainSummary.keychainPath;
    } else {
      // Seed before checking so the shared store can heal; refuse unusable files before paying for the probe.
      seedClaudeFleetCredentials({ realHome, onEvent: logClaudeCredentialSeed });
      assertWorkerCredentialFile(workerCredentialFilePath(realHome), args.keychain?.readCredentialFile);
    }
    // A grant whose target exists but failed is a LOST CAPABILITY, carried on the result.
    const workerHomeGrants = materializeWorkerHome({ workerHome, realHome, workerKeychainPath, platform });
    const lostGrants = lostWorkerHomeGrants(workerHomeGrants);

    // Shell isolation from config: the redirected HOME's empty rc and ZDOTDIR keep operator dotfiles out (W1-T1C).
    const frontierClaudeSpawn = subscriptionOnlyModel(capabilities, claudeHealthRoute?.routedModel ?? args.model ?? workerModel(config));
    const childEnv = buildWorkerEnv(args.env ?? {}, process.env, {
      zdotdir: workerZdotdir(config),
      shell: workerShell(config),
      home: workerHome,
      xdgCacheHome: workerCacheDir(config),
      // Overflow valve: pass ANTHROPIC_API_KEY only when `config.overflow === "api_key"`, which requires dailyCapUsd
      // (W1-T258).
      allowApiKey: config.overflow === "api_key" && frontierClaudeSpawn === false,
    });
    delete childEnv.RMD_INSTANCE_REGISTRY;
    delete childEnv.RMD_SELECTED_INSTANCE_REGISTRY;
    // W1-T2699: every spawn's env routes through secretBoundaryEnv, a no-op absent a model boundary (see its doc).
    if (args.secretBoundary) {
      const boundedEnv = secretBoundaryEnv(childEnv, args.secretBoundary);
      if (!("CLAUDE_CODE_OAUTH_TOKEN" in boundedEnv)) delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
      Object.assign(childEnv, boundedEnv);
    }
    // Attribution markers merge last, so `args.env` cannot override them (W1-T117).
    Object.assign(childEnv, workerMarkerEnv(args.runId, args.taskId, workerInstallationScope(config.root)));
    // W1-T15510: off darwin the home's `.claude` is private, so the CLI is told where the shared credential lives.
    Object.assign(childEnv, workerClaudeStoreEnv(workerHomeGrants));
    // The git-credential half of the boundary (design (ii)): a LOCAL, per-worktree config write.
    let credentialHelperUnwired: string | undefined;
    const credentialSocketPath = args.secretBoundary?.credentialHelperSocketPath;
    if (credentialSocketPath && !credentialHelperSocketWired(args.cwd, credentialSocketPath)) {
      try {
        wireCredentialHelperSocket(args.cwd, credentialSocketPath);
      } catch (e) {
        // Not rethrown: the reason is rendered as `credential_helper_unwired`.
        credentialHelperUnwired = e instanceof Error ? e.message : String(e);
      }
    }

    const stderrOutput = new BoundedOutput(WORKER_OUTPUT_BYTES);
    let stderrFailure: StderrFailure | undefined;

    // Process-tree containment: `withWorkerGroupTeardown` tears down `pidRef`'s group on either path (W1-T117,
    // W1-T18569).
    let outputAbandoned!: (output: AbandonedOutput) => void;
    const abandonedOutput = new Promise<AbandonedOutput>((resolve) => { outputAbandoned = resolve; });
    const pidRef: Parameters<typeof buildContainedSpawnFn>[2] = {
      onOutputAbandoned: (output) => {
        outputAbandoned(output);
        recordAbandonedOutput(config, args, "claude", output);
      },
    };
    const spawnContainedBase = boundContainment.spawn ?? spawnDetachedGroup;
    const spawnContained: typeof spawnContainedBase = withWorkerPidReport(spawnContainedBase, args.onWorkerPid);
    const teardownContained = args.containment?.teardown ?? ((pgid: number) => void teardownProcessGroup(pgid));
    let tornDown = false;
    const teardownOnce = (pgid: number) => {
      if (tornDown) return;
      tornDown = true;
      teardownContained(pgid);
    };

    // TRAP (SDK 0.3.209): passing BOTH a `settings` path and `sandbox` throws, so sandbox config lives in the settings
    // file.
    const claudeBin = claudeTranscriptExecutable(resolvedClaudeBin, childEnv);
    const observeClaudeApiLaunch = captureClaudeApiLaunchObserver();
    ownScratch = ownDarwinSpawnTmpdir(childEnv, platform); // W1-T16452
    const ownSocketDir = platform === "darwin" ? claudeScratchRoot({ env: childEnv, platform })! : undefined;
    // W1-T16452: a darwin spawn renders its own copy with its TMPDIR grant, and `args.settingsFile` names that copy.
    if (ownSocketDir !== undefined && privateSettings === undefined) {
      spawnSettingsFile = renderWorkerSettings({ templatePath: args.settingsFile, hooksDir: "",
        outPath: `${args.settingsFile}.${randomUUID()}.json`, workerTmpdir: ownSocketDir, platform });
      args = { ...args, settingsFile: spawnSettingsFile };
    }
    if (selectedPolicy === undefined) validateWorkerSettingsFile(args.settingsFile); // a captured policy has its own recheck
    const workerPolicy = resolveWorkerPolicyPaths(privateSettings ?? JSON.parse(fs.readFileSync(args.settingsFile, "utf8")),
      { root: config.root, operatorHome: realHome });
    // A selected registry's private policy is serialized from this clone, so write the same grant here.
    if (ownSocketDir !== undefined && privateSettings !== undefined) grantUnixSocketsUnder(workerPolicy, ownSocketDir);
    const options: Options = {
      cwd: args.cwd,
      permissionMode: selectedPolicy && args.permissionMode !== "plan" ? DENY_FLOOR_FALLBACK_MODE : args.permissionMode,
      pathToClaudeCodeExecutable: claudeBin,
      env: childEnv,
      // The committed template with its portable paths made absolute (W1-T18166).
      settings: workerPolicy as Options["settings"],
      settingSources: WORKER_SETTING_SOURCES, // real value: settingSources: [] (see WORKER_SPAWN_ISOLATION above)
      includeHookEvents: true,
      // Run the CLI DETACHED so one group signal reaches every descendant. The SDK never calls `Options.stderr` for a
      // custom spawn (W1-T117).
      spawnClaudeCodeProcess: buildContainedSpawnFn(
        (spawnOpts, onStderr, onSpawnError) => {
          const commandLimitMs = args.shellCommandLimitMs?.();
          if (commandLimitMs !== undefined) spawnOpts.env.BASH_MAX_TIMEOUT_MS ??= String(commandLimitMs);
          observeClaudeApiLaunch?.(spawnOpts.env);
          return spawnContained(spawnOpts, onStderr, onSpawnError);
        },
        (chunk, failure) => {
          stderrOutput.push(chunk);
          if (failure) stderrFailure = failure;
        },
        pidRef,
        args.onSpawnError,
      ),
    };
    // The caller's own list; applyWorkerMcpBoundary adds the account-connector denies to every spawn (W1-T9489).
    if (args.disallowedTools && args.disallowedTools.length > 0) options.disallowedTools = [...args.disallowedTools];
    const execution = executionFor("claude");
    if (execution.resumeSessionId) options.resume = execution.resumeSessionId;
    if (execution.resumeSessionId && args.forkSession) options.forkSession = true;
    // Never unnamed (the CLI's default is Opus) and never a bare alias (CLI 2.1.354 moved them to 5.6): the table picks.
    const routedClaudeModel = resolveClaudeModelAlias(
      claudeHealthRoute?.routedModel ?? args.model ?? workerModel(config), capabilities);
    assertModelAllowed(routedClaudeModel, config);
    options.model = routedClaudeModel;
    const nextClaudeModel = claudeCandidatesFrom(routedClaudeModel, capabilities)[1]; // for an overloaded or unavailable model
    if (nextClaudeModel) options.fallbackModel = nextClaudeModel;
    if (args.effort) options.effort = args.effort as Options["effort"];
    if (typeof args.maxTurns === "number") options.maxTurns = args.maxTurns;
    if (typeof args.maxBudgetUsd === "number") options.maxBudgetUsd = args.maxBudgetUsd;
    if (args.tools) options.tools = args.tools;
    if (args.writeScope) options.hooks = { PreToolUse: [writeScopeHook(args.cwd, args.writeScope)] };
    if (args.ruleLookup) {
      if (args.tools === undefined) throw new Error("rule lookup requires a declared tool bound");
      if (!args.tools.includes(WORKER_RULE_TOOL_NAME)) options.tools = [...args.tools, WORKER_RULE_TOOL_NAME];
      options.mcpServers = {
        knowledge: createSdkMcpServer({ name: "knowledge", tools: [createWorkerRuleTool(
          args.cwd,
          args.ruleLookup.onPulled,
          args.ruleLookup.learningLookup,
        )] }),
      };
    }

    // LIVE-SPAWN GUARD — the final authority gate before the SDK invocation, the only line that creates a paid worker.
    if (args.queryFn === undefined) {
      assertLiveSpawnAllowed(`spawnWorker for task ${args.taskId ?? "<no taskId>"}`);
    }
    const runQuery = args.queryFn ?? query;

    // THE CLOCK BOUND: no timer or `AbortController` exists unless `args.clockBound` is set (W1-T1045).
    let abandonment: WorkerAbandonmentEvidence | undefined;
    let stopWatchdog: (() => void) | undefined;
    let streamObserver = args.streamObserver;
    let unchainSignal: (() => void) | undefined;
    if (args.clockBound || args.signal) {
      const controller = new AbortController();
      options.abortController = controller;
      if (args.signal) {
        const sig = args.signal;
        if (sig.aborted) controller.abort();
        else {
          const onAbort = (): void => controller.abort();
          sig.addEventListener("abort", onAbort, { once: true });
          unchainSignal = () => sig.removeEventListener("abort", onAbort);
        }
      }
    }
    if (args.clockBound) {
      const controller = options.abortController as AbortController;
      const watchdog = createWorkerClockBoundWatchdog(args.clockBound);
      streamObserver = (event) => {
        watchdog.observer(event);
        args.streamObserver?.(event);
      };
      // Armed immediately before the query runs — see the live-spawn guard above.
      stopWatchdog = watchdog.start((evidence) => {
        abandonment = evidence;
        controller.abort();
      });
    }

    // Multi-provider installs take fresh, reset-aware boundaries only after every local Claude preflight has cleared.
    // Claude-only installs preserve the existing zero-extra-read path.
    const measurement = routedClaudeSelection
      ? await beginSelectedCapacityMeasurement(args, config, routedClaudeSelection, capabilities)
      : undefined;
    // Below the live-spawn guard and preflight; Claude-only routing makes no extra capacity read.
    const selectionAssignmentId = emitWorkerSelectionAssignment(args, {
      provider: "claude",
      model: routedClaudeModel,
      capabilities,
      effort: routedClaudeSelection?.capacity.effort ?? args.effort,
      capacity: routedClaudeSelection?.capacity,
      capacities: routedClaudeCapacities,
      mode: args.mountProvider ? "mount-affinity" : routedClaudeSelection ? "multi-provider" : "claude-only",
      selectionPath: args.mountProvider ? "mount-affinity" : "auction",
      policy: routingPolicy,
      headroomTiming,
      selection: routedClaudeSelection,
      preferenceBypass: routedClaudePreferenceBypass,
      capabilityPreference: routedCapabilityPreference,
      modelTrialPreference: routedModelTrialPreference,
      rolePreference: routedRolePreference,
      pipelineValueShadow: routedPipelineValueShadow,
      capability: requestedCapability,
      exclusion_unhonoured: assignmentExclusionUnhonoured,
    });

    let unregisterRunningWorker: (() => void) | undefined;
    let releaseTranscript: (() => Promise<void>) | undefined;
    let egressProxy: Awaited<ReturnType<NonNullable<NonNullable<SpawnWorkerArgs["egress"]>["startProxy"]>>> | undefined;
    let egressUnenforced: string | undefined;
    let privatePolicyArtifact: PrivateRegistryWorkerPolicyArtifact | undefined, queryFailure: unknown;
    try {
      // W1-T1289: a private broker per spawn, started and verified BEFORE the query and closed on every exit path.
      const egressMode = args.egress?.mode ?? workerEgressMode(process.env.RMD_WORKER_EGRESS);
      if (egressMode !== "off") {
        try {
          (args.egress?.checkVersion ?? assertWorkerEgressEnforcerVersion)(resolvedClaudeBin);
          const policy = workerPolicy as { sandbox?: { network?: Record<string, unknown> } };
          egressProxy = await (args.egress?.startProxy ?? startWorkerEgressProxy)(policy);
          await verifyWorkerEgressProxy(egressProxy, diagnostic => {
            egressUnenforced = egressUnenforced ? `${egressUnenforced}; ${diagnostic}` : diagnostic;
          });
          const network = { ...policy.sandbox?.network, httpProxyPort: egressProxy.httpProxyPort, socksProxyPort: egressProxy.socksProxyPort };
          options.settings = { ...policy, sandbox: { ...policy.sandbox, network } } as Options["settings"];
        } catch (error) {
          await egressProxy?.close();
          egressProxy = undefined;
          if (egressMode === "enforce") throw error;
          // Observe: the worker runs as it did before the broker existed, and the result says why it was not in force.
          egressUnenforced = error instanceof Error ? error.message : String(error);
        }
      }
      // A query factory can throw synchronously. Keep its creation inside this cleanup boundary
      // so a provider refusal cannot leave the watchdog running after the caller catches it.
      if (args.mcpIsolation) applyWorkerMcpIsolation(options);
      // W1-T9489: EVERY Claude spawn is strict with an explicit server map (knowledge-only with ruleLookup, else none), so
      // the shared config dir's claude.ai connectors can never attach to a worker running under bypassPermissions.
      const boundaryServers = applyWorkerMcpBoundary(options);
      if (selectedPolicy) {
        await selectedPolicy.recheck();
        // File settings avoid inline argv disclosure and keep private inputs out of model-visible instructions.
        const scope = privateRegistryWorkerPublicScope(args, childEnv, privateRegistry!, workerHome, selectedPolicy.canonicalPath);
        privatePolicyArtifact = createPrivateRegistryWorkerPolicy(options.settings, privateRegistry!, workerHome, scope);
        options.settings = privatePolicyArtifact.path;
      }
      const retiredAtQuery = retiredAtLaunch();
      if (retiredAtQuery) return retiredAtQuery;
      const sdkRequest: SdkRequestEvidence = {
        model: sdkRequestedModel(options),
        effort: sdkRequestedEffort(options),
      };
      if (options.resume) releaseTranscript = await holdResumedTranscript(childEnv.HOME, options.resume);
      const liveQuery = runQuery({ prompt: execution.prompt, options });
      unregisterRunningWorker = args.taskId ? registerRunningWorker(args.taskId, liveQuery) : undefined;
      const result = await withWorkerGroupTeardown(
        pidRef,
        () =>
          collectWorkerResult(liveQuery, {
            childEnvKeys: Object.keys(childEnv).sort(),
            harness: { fixture: args.queryFn !== undefined || args.containment?.spawn !== undefined, resume: options.resume !== undefined },
            stderrOutput,
            stderrFailure: () => stderrFailure,
            outputAbandoned: abandonedOutput,
            aborted: () => options.abortController?.signal.aborted === true,
            settleOutput: async () => {
              if (pidRef.pid !== undefined) teardownOnce(pidRef.pid);
              await pidRef.outputClosed;
            },
            // Logged as CONFIGURED inputs, never a read-back; unset gives the "default" label.
            model: args.model ?? DEFAULT_MODEL_LABEL,
            effort: args.effort ?? DEFAULT_EFFORT_LABEL,
            sdkRequest,
            accountLabel: accountId,
            // Mirrored from `options.maxTurns`; `undefined`, never guessed, without a cap.
            maxTurns: args.maxTurns,
            lostGrants,
            credentialHelperUnwired,
            // Index access because `Options` does not declare the key; always `false` today, and ledgered explicitly
            // (W1-T2245).
            compactionConfigured: (options as Record<string, unknown>).autoCompactEnabled === true,
            // Forwarded verbatim, wrapped with the watchdog's observer above when a clock bound is configured. See
            // SpawnWorkerArgs.streamObserver's doc (W1-T942).
            streamObserver,
            root: config.root,
            cwd: args.cwd,
            runId: args.runId,
            taskId: args.taskId,
            ...(args.reviewer ? { reviewer: args.reviewer } : {}),
            ...(args.runId && args.canaryAttemptId && args.workerSpawnAttemptId ? { providerExchangeBinding: {
              runId: args.runId, canaryAttemptId: args.canaryAttemptId, workerSpawnAttemptId: args.workerSpawnAttemptId,
            } } : {}),
            // The SAME injected clock the watchdog polls, never a real `Date.now()` beside a synthetic one (W1-T1045).
            now: args.clockBound?.now,
          }),
        teardownOnce,
      );
      result.provider = "claude";
      result.promptChars = execution.prompt.length;
      result.continuation = execution.receipt;
      if (args.mcpIsolation) {
        result.mcpIsolation = workerMcpIsolationEvidence(result.initSummary, !!args.ruleLookup);
        // An opted-in run with unknown/leaked inventory must not earn successful worker credit (W1-T9573: the subtype too).
        if (result.mcpIsolation.inventory !== "observed-only") denyMcpSuccessCredit(result, result.mcpIsolation);
      }
      // W1-T9489: a worker offered anything outside its server map is ledgered as exposed and loses success, subtype
      // included.
      result.mcpBoundary = WORKER_MCP_STRICT;
      const exposure = workerMcpExposure(result.initSummary, boundaryServers);
      if (exposure?.state === "exposed") denyMcpSuccessCredit(result, exposure);
      if (exposure) result.mcpExposure = exposure;
      if (egressUnenforced) result.egressUnenforced = egressUnenforced;
      result.routedModel = routedClaudeModel;
      result.selectionAssignmentId = selectionAssignmentId;
      if (claudeHealthRoute) {
        result.modelHealthState = claudeHealthRoute.state;
        result.modelHealthSource = claudeHealthRoute.source;
      }
      result.windowConsumption = routedClaudeSelection
        ? await finishSelectedCapacityMeasurement(args, config, routedClaudeSelection, measurement, capabilities)
        : undefined;
      return result;
    } catch (err) {
      queryFailure = err;
      if (measurement) abandonProviderWindowMeasurement(measurement);
      // Replaces the error only when the watchdog tripped, so run-task.ts checks ONE type.
      if (abandonment) throw new WorkerAbandonedError(abandonment, err);
      throw err;
    } finally {
      stderrOutput.finish();
      stopWatchdog?.();
      unchainSignal?.();
      // Unconditional: no exit path may leave a handle for a later answer to steer into a dead session (W1-T4673).
      unregisterRunningWorker?.();
      await releaseTranscript?.();
      try { await egressProxy?.close(); }
      finally { if (privatePolicyArtifact) retirePrivateRegistryWorkerPolicy(privatePolicyArtifact, queryFailure); }
    }
  } finally {
    // Capture the usage cache, then reap only this spawn's HOME on every exit (W1-T170, W1-T2441, W1-T2516).
    captureWorkerUsageProjection(config.root, workerHome);
    // Set only when this spawn rendered its own copy; never the caller's file. Never throws; a missing copy is already retired.
    if (spawnSettingsFile !== undefined) removeOwnedTree(spawnSettingsFile);
    // The logger is wrapped so a caller-supplied `logHomeReap` can never turn this previously-bulletproof teardown into a new failure mode.
    const homeReapResult = reapWorkerHome(workerHomeRoot, workerHome);
    if (ownScratch !== undefined) removeOwnedTree(ownScratch); // never throws; a leftover is the stale-scratch sweep's
    try {
      (args.logHomeReap ?? defaultLogHomeReap)(homeReapResult, { runId: args.runId, taskId: args.taskId });
    } catch {
      // best-effort observability only — a logger failure must never surface as a failed teardown
    }
  }
  } finally {
    noteAgentEnd();
    releaseWorkerOccupancy();
    forgetWorker();
    memoryReservation?.releaseOccupancy();
  }
}


/** The SDK session type a usage probe needs — narrowed to the control request and teardown, so neither this module nor its
 * callers depend on the experimental method's full shape. */
export interface UsageProbeSession {
  initializationResult?: () => Promise<unknown>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (options?: { skipBehaviors?: boolean }) => Promise<unknown>;
  return?: (v?: unknown) => Promise<unknown>;
}

/** The injectable seam a test passes so no test ever reaches the real SDK — the same shape and the same purpose as {@link
 * SpawnWorkerArgs.queryFn}. */
export type UsageProbeQueryFn = (params: {
  prompt: AsyncIterable<never>;
  options: Pick<Options, "env" | "settingSources" | "pathToClaudeCodeExecutable"> & ReturnType<typeof workerMcpProbeBoundary>;
}) => UsageProbeSession;

/** W1-T15851: hold the transcript open until release so the janitor's `is_open` sees it (deploy/rmd-host-cleanup.sh).
 * Best effort. */
async function holdResumedTranscript(home: string, sessionId: string): Promise<() => Promise<void>> {
  const held: fs.promises.FileHandle[] = [];
  try {
    const projects = join(home, ".claude", "projects");
    let matches = 0;
    for await (const match of fs.promises.glob(`*/${sessionId}.jsonl`, { cwd: projects })) {
      matches++;
      const handle = await fs.promises.open(join(projects, match), "r");
      held.push(handle);
      const now = systemClock.date();
      await handle.utimes(now, now);
    }
    if (matches === 0) {
      console.error(JSON.stringify({ event: "worker.resumed_transcript_unmatched", session_id: sessionId, reason: "no-transcript-file" }));
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "worker.resumed_transcript_unheld", session_id: sessionId, reason: String(error) }));
  }
  return async () => { for (const handle of held) await handle.close(); };
}

function claudeTranscriptExecutable(executable: string, env: NodeJS.ProcessEnv): string {
  const writer = process.env.RMD_CLAUDE_TRANSCRIPT_WRITER;
  if (!writer) return executable;
  env.RMD_CLAUDE_TRANSCRIPT_EXECUTABLE = executable;
  return writer;
}

/** No user message; keep stdin open until teardown, since EOF can stop the CLI during OAuth initialization. */
async function* emptyUsagePrompt(untilClosed: Promise<void>): AsyncIterable<never> {
  await untilClosed;
}

/** Share one clock, poll and bound shape with {@link openUsageProbeSession}'s context.refresh.
 * An extra inline deps shape would grow scripts/deps-interface-baseline.json's population. */
export interface UsageCredentialRefreshWait {
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
}

/** Keep a Linux credential needing renewal alive for the native CLI; never refresh, copy or log a token. */
async function waitForUsageCredentialRefresh(path: string, wait: UsageCredentialRefreshWait = {}): Promise<void> {
  const clock = wait.clock ?? systemClock;
  const read = () => {
    let raw = "";
    const verdict = classifyWorkerCredentialFile(() => raw = readFileSync(path, "utf8"));
    const token = verdict.kind === "usable" ? JSON.parse(raw).claudeAiOauth.refreshToken : undefined;
    return { ...verdict, refreshable: typeof token === "string" && token.length > 0 };
  };
  const initial = read();
  if (initial.kind === "unusable") throw new Error(`usage credential unavailable: ${initial.reasonClass}`);
  // Pinned CLI 2.1.284 refreshes at now + 300000 >= expiresAt. Observe that same window,
  // only when this file has a refresh credential; a valid bare access token cannot rotate.
  if (!initial.refreshable || initial.expiresAtMs === undefined ||
      initial.expiresAtMs > clock.now() + DEFAULT_CREDENTIAL_EXPIRY_SKEW_MS) return;
  const maxWaitMs = wait.maxWaitMs ?? 15_000;
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) throw new Error("invalid usage credential refresh wait bound");
  const deadline = clock.now() + maxWaitMs;
  const sleep = wait.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const remaining = deadline - clock.now();
    if (remaining <= 0) throw new Error("usage credential refresh did not complete within its bounded wait");
    await sleep(Math.min(100, remaining));
    const current = read();
    if (current.kind === "unusable") throw new Error(`usage credential refresh became unavailable: ${current.reasonClass}`);
    if (current.expiresAtMs === undefined) throw new Error("usage credential refresh lost its recorded expiry");
    if (!current.refreshable) throw new Error("usage credential refresh lost its refresh credential");
    if (current.expiresAtMs > clock.now() + DEFAULT_CREDENTIAL_EXPIRY_SKEW_MS) return;
  }
}

/** W1-T15578: a control-only SDK session on the private staging copy, where the CLI's own OAuth refresh runs. Never logs
 * a token. */
export async function renewClaudeCredentialNatively(
  stagingDir: string,
  runQuery?: UsageProbeQueryFn,
  context: Pick<NonNullable<Parameters<typeof openUsageProbeSession>[1]>, "refresh" | "claudeExecutable"> = {},
): Promise<void> {
  if (runQuery === undefined) assertLiveSpawnAllowed("renewClaudeCredentialNatively (SDK credential renewal)");
  const q = runQuery ?? ((p: Parameters<UsageProbeQueryFn>[0]) => query(p as never) as unknown as UsageProbeSession);
  const options: Parameters<UsageProbeQueryFn>[0]["options"] = {
    settingSources: [],
    ...workerMcpProbeBoundary(),
    env: { ...process.env, CLAUDE_CONFIG_DIR: stagingDir, CLAUDE_SECURESTORAGE_CONFIG_DIR: stagingDir },
  };
  try {
    options.pathToClaudeCodeExecutable =
      resolveClaudeExecutable(context.claudeExecutable?.cache ?? claudeExecutableCache, context.claudeExecutable?.deps);
  } catch {
    // Deliberately empty, as in openUsageProbeSession: the SDK then resolves its own binary.
  }
  let closeInput!: () => void;
  const untilClosed = new Promise<void>((resolve) => { closeInput = resolve; });
  let session: UsageProbeSession | undefined;
  try {
    session = q({ prompt: emptyUsagePrompt(untilClosed), options });
    await session.initializationResult?.();
    await waitForUsageCredentialRefresh(join(stagingDir, ".credentials.json"), { maxWaitMs: 30_000, ...context.refresh });
  } finally {
    closeInput();
    await session?.return?.(undefined);
  }
}

function usageHasEnvironmentAuthentication(env: NodeJS.ProcessEnv): boolean {
  return ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].some(key => Boolean(env[key])) ||
    ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS"]
      .some(key => Boolean(env[key]) && !["0", "false"].includes(env[key]!.toLowerCase()));
}

/**
 * Control-only SDK session for the usage probe. test/spawn-guard.test.ts pins that EXACTLY ONE file imports the SDK's
 * `query`. STREAMING INPUT IS REQUIRED: the usage request is only supported with it.
 */
export function openUsageProbeSession(
  runQuery?: UsageProbeQueryFn,
  context: {
    realHome?: string;
    platform?: NodeJS.Platform;
    refresh?: UsageCredentialRefreshWait;
    /** W1-T6252: told when this probe provisioned or healed the shared credential store; run-task.ts ledgers it. */
    onCredentialSeed?: (event: ClaudeCredentialSeedEvent) => void;
    /** W1-T19822: told when that heal was refused; stderr by default. */
    onHealRefused?: (refusal: ClaudeCredentialHealRefusal) => void;
    /** The same toolchain-resolution seam as {@link SpawnWorkerArgs.claudeExecutable}: omitted means the shared per-process
     * `claudeExecutableCache` and live fs/PATH/subprocess (W1-T9362). */
    claudeExecutable?: SpawnWorkerArgs["claudeExecutable"];
    /** W1-T15578: the early refresher run before each usage read; a live Linux probe defaults it. */
    earlyRefresh?: () => Promise<ClaudeFleetEarlyRefresh>;
    /** W1-T15578: told what the early refresher did; a throw arrives as `refused` / `early-refresh-threw`. */
    onEarlyRefresh?: (outcome: ClaudeFleetEarlyRefresh) => void;
  } = {},
): UsageProbeSession {
  // Guarded on the same condition spawnWorker uses: only a REAL session is refused under a test runner. An injected
  // `runQuery` creates no connection and is not what this stops.
  if (runQuery === undefined) assertLiveSpawnAllowed("openUsageProbeSession (SDK usage probe)");
  const q = runQuery ?? ((p: Parameters<UsageProbeQueryFn>[0]) => query(p as never) as unknown as UsageProbeSession);
  // W1-T9489: the probe opens on the same config dir as a worker, so it gets the same strict, empty server map.
  const options: Parameters<UsageProbeQueryFn>[0]["options"] = { settingSources: [], ...workerMcpProbeBoundary() };
  // Hand the SDK the resolved binary, or `query()` runs a costly synchronous report on Linux (W1-T9362). Resolution
  // failure is not a new failure.
  try {
    options.pathToClaudeCodeExecutable =
      resolveClaudeExecutable(context.claudeExecutable?.cache ?? claudeExecutableCache, context.claudeExecutable?.deps);
  } catch (error) {
    // An enrolled usage probe must never fall back to an unguarded SDK binary.
    if (process.env.RMD_CLAUDE_TRANSCRIPT_WRITER) throw error;
  }
  let earlyRefresh = context.earlyRefresh;
  // Linux workers consume the narrowed credential grant; capacity must observe that same store.
  // Darwin continues to use its existing keychain rather than selecting a different config store.
  if ((context.platform ?? process.platform) !== "darwin") {
    // The probe resolves the same shared store a spawn does, so it provisions or heals it the same way first.
    if (runQuery === undefined) {
      seedClaudeFleetCredentials({ realHome: context.realHome ?? homedir(), onEvent: context.onCredentialSeed, onHealRefused: context.onHealRefused });
    }
    options.env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: workerClaudeCredentialDir(context.realHome ?? homedir()),
    };
    if (options.pathToClaudeCodeExecutable) {
      options.pathToClaudeCodeExecutable = claudeTranscriptExecutable(options.pathToClaudeCodeExecutable, options.env);
    }
    if (runQuery === undefined && context.earlyRefresh === undefined) {
      const realHome = context.realHome ?? homedir();
      earlyRefresh = () => refreshClaudeFleetCredentialEarly({
        realHome,
        renew: (stagingDir) => renewClaudeCredentialNatively(stagingDir, undefined, { claudeExecutable: context.claudeExecutable }),
        hostStallPct: () => hostMemoryStallPct(),
      });
    }
    if (!usageHasEnvironmentAuthentication(options.env)) {
      assertWorkerCredentialFile(join(options.env.CLAUDE_CONFIG_DIR!, ".credentials.json"));
    }
  }
  let closeInput!: () => void;
  const untilClosed = new Promise<void>((resolve) => { closeInput = resolve; });
  let session: UsageProbeSession;
  try {
    session = q({ prompt: emptyUsagePrompt(untilClosed), options });
  } catch (error) {
    closeInput();
    throw error;
  }
  let teardown: Promise<unknown> | undefined;
  const method = session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  return {
    ...(typeof method === "function" ? {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        if (earlyRefresh) {
          let outcome: ClaudeFleetEarlyRefresh;
          try {
            outcome = await earlyRefresh();
          } catch {
            outcome = { kind: "refused", reasonClass: "early-refresh-threw" };
          }
          context.onEarlyRefresh?.(outcome);
        }
        await session.initializationResult?.();
        if (options.env && !usageHasEnvironmentAuthentication(options.env)) {
          await waitForUsageCredentialRefresh(join(options.env.CLAUDE_CONFIG_DIR!, ".credentials.json"), context.refresh);
        }
        // Only account windows are consumed here. The default also scans seven days of local
        // transcripts, which adds unrelated filesystem work to every headroom read.
        return method.call(session, { skipBehaviors: true });
      },
    } : {}),
    return: (value) => {
      closeInput();
      return teardown ??= Promise.resolve().then(() => session.return?.(value));
    },
  };
}

/** Worker activity: working, tool-executing or quiet. No worker.state row means undefined (W1-T130, W1-T942). */
export type WorkerState = "working" | "tool-executing" | "quiet";

/** One classified SDK stream event. `"message"` covers any other message: a heartbeat that resets the quiet clock. */
export interface WorkerStreamEvent {
  kind: "working" | "tool-executing" | "message";
  /** The injected clock's reading at observation, never a second `Date.now()`. */
  tsMs: number;
  /** Text worth tailing: assistant text or a `[tool_use: <name>]` label; absent for `"message"` (W1-T942). */
  text?: string;
  toolName?: string;
  /** A `tool_use` block's `id` and raw `input`, in memory only and never ledgered. */
  toolUseId?: string;
  toolInput?: unknown;
  /** The spawn's cwd, stamped by run-task.ts's spawn observers: the root a tool signature's path is made relative to. */
  cwd?: string;
  toolOutcome?: "success" | "error";
  /** W1-T4049: bounded {@link toolCallFingerprint} hash, for repetition signals without the input. */
  toolFingerprint?: string;
  /** W1-T4049: bounded {@link errorTextFingerprint} hash on an ERROR tool_result; the text never crosses. */
  errorFingerprint?: string;
  workerRole?: "recon" | "implementer" | "reviewer" | "fixer" | "triage" | "retro";
  provider?: string;
  requestedModel?: string;
  servedModel?: string;
  /** W1-T4615: the assignment and selection, never a served-model receipt. */
  selectionAssignmentId?: string;
  routedProvider?: string;
  routedModel?: string;
  /**
   * Cumulative raw `assistant` messages so far, counted once per message. DELIBERATELY NOT NAMED `numTurns` (W1-T2557).
   */
  turnsSoFar?: number;
}

/** Callback shape {@link collectWorkerResult}'s optional `streamObserver` accepts — see {@link SpawnWorkerArgs.streamObserver}
 * for the injection seam `spawnWorker` forwards this through, and run-task.ts's `buildWorkerStateSensor` for the real (ledger
 * + tail) consumer. */
export type WorkerStreamObserver = (event: WorkerStreamEvent) => void;

/** Default quiet floor for this raw activity sensor, kept separate from the longer stall threshold. */
export const DEFAULT_WORKER_QUIET_FLOOR_MS = 30_000;

/**
 * Fold {@link WorkerStreamEvent}s and quiet checks into {@link WorkerState}, reporting only TRANSITIONS. PURE;
 * run-task.ts appends the row (W1-T942).
 */
export class WorkerStateTracker {
  private state: WorkerState | undefined; // undefined ⇒ nothing observed yet: UNKNOWN, never a row
  private lastActivityMs: number | undefined;
  // 0 until the first event carrying `turnsSoFar` arrives. A real spawn's first observed event always carries one, so this
  // default is exercised only by a hand-built test event (W1-T2557).
  private turnsSoFarValue = 0;

  constructor(private readonly quietFloorMs: number = DEFAULT_WORKER_QUIET_FLOOR_MS) {}

  /** Returns the new state only on a transition; a heartbeat only resets the clock {@link check} reads. */
  observe(event: WorkerStreamEvent): WorkerState | undefined {
    this.lastActivityMs = event.tsMs;
    // The running turn count updates off EVERY event kind, including heartbeats, independent of whether this event is a state
    // transition — see {@link turnsSoFar}'s doc (W1-T2557).
    if (event.turnsSoFar !== undefined) this.turnsSoFarValue = event.turnsSoFar;
    if (event.kind === "message") return undefined;
    return this.transitionTo(event.kind, event.tsMs);
  }

  /** Updates on every event, not only transitions (W1-T2557). */
  turnsSoFar(): number {
    return this.turnsSoFarValue;
  }

  /**
   * Transitions to `quiet` after MORE than `quietFloorMs` of silence; a no-op before any event or when already quiet.
   */
  check(nowMs: number): WorkerState | undefined {
    if (this.lastActivityMs === undefined) return undefined;
    if (this.state === "quiet") return undefined;
    if (nowMs - this.lastActivityMs > this.quietFloorMs) return this.transitionTo("quiet", nowMs);
    return undefined;
  }

  /** Current state, or `undefined` iff nothing has ever been observed — UNKNOWN, never defaulted to `working` (the W1-T130
   * cannot-observe polarity this task's own acceptance criteria name). */
  currentState(): WorkerState | undefined {
    return this.state;
  }

  private transitionTo(next: WorkerState, _atMs: number): WorkerState | undefined {
    if (next === this.state) return undefined; // same state — not a transition, no row
    this.state = next;
    return next;
  }
}

// ── W1-T4049: flight signals on the live stream ─────────────────────────────────────────────
// Repetition and error-loop predicates run over a bounded window AS TURNS ARRIVE; a trip is only ledgered.

/** The ledger `step` a flight-signal trip rides: at most once per run per predicate, never a halt. */
export const FLIGHT_SIGNAL_TRIPPED_LEDGER_STEP = "worker.flight_signal.tripped";
/** The ledger `step` a predicate that THREW rides, so a broken evaluator is visible rather than silently blind. */
export const FLIGHT_SIGNAL_ERROR_LEDGER_STEP = "worker.flight_signal.error";
/** Fingerprints are 16 hex characters: bounded, stable, and carrying no byte of the payload they stand for. */
const FLIGHT_FINGERPRINT_CHARS = 16;
const FLIGHT_FINGERPRINT_KEY = randomBytes(32);
/** Turns the rolling window keeps per run; older turns fall out, so the hot path's cost is capped however long a run is. */
export const FLIGHT_SIGNAL_WINDOW_TURNS = 24;
/** Trip count. Five, so re-running one test is healthy. PRIMARY CONTROL: the sole trip condition of the live predicates;
 * it only ledgers. */
export const LIVE_FLIGHT_SIGNAL_THRESHOLD = 5;
/** Runs whose windows stay resident at once; the oldest is dropped first, so a long-lived process stays bounded. */
const FLIGHT_SIGNAL_MAX_RUNS = 64;

/** A bounded identity for one tool call — the same name + stable-stringified input {@link hashToolCall} keys on. */
export function toolCallFingerprint(name: string, input: unknown, cwd?: string): string {
  const identity = hashToolCall({ name, input: canonicalToolInput(name, input, cwd) });
  return createHmac("sha256", FLIGHT_FINGERPRINT_KEY).update(identity).digest("hex").slice(0, FLIGHT_FINGERPRINT_CHARS);
}

/** Normalised as flight-signals does, then hashed so the text is never carried. */
export function errorTextFingerprint(content: unknown): string {
  const raw = typeof content === "string" ? content : JSON.stringify(content) ?? "";
  const normalised = raw.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 160);
  return createHash("sha256").update(normalised).digest("hex").slice(0, FLIGHT_FINGERPRINT_CHARS);
}

export type LiveFlightPredicate = "repeated_tool_call" | "error_signature_loop";

/** One trip, as ledgered: the predicate, the turn it fired on, and the fingerprints that recurred — never a payload. */
export interface FlightSignalTrip {
  predicate: LiveFlightPredicate;
  turn: number;
  fingerprints: string[];
  count: number;
  threshold: number;
  evidence: string;
}

/** Bounded rolling window of {@link TurnSnapshot}s; PURE, and each predicate reports at most ONCE. */
export class FlightSignalWindow {
  private readonly snapshots: TurnSnapshot[] = [];
  private readonly reported = new Set<LiveFlightPredicate>();

  constructor(
    private readonly threshold: number = LIVE_FLIGHT_SIGNAL_THRESHOLD,
    private readonly windowTurns: number = FLIGHT_SIGNAL_WINDOW_TURNS,
  ) {}

  /** Fold one event; returns the trips it newly caused (empty for every event carrying no fingerprint). */
  observe(event: WorkerStreamEvent): FlightSignalTrip[] {
    if (!event.toolFingerprint && !event.errorFingerprint) return [];
    const snap = this.snapshotFor(event.turnsSoFar ?? 0);
    const trips: FlightSignalTrip[] = [];
    if (event.toolFingerprint) {
      // The fingerprint stands in for the input: equal fingerprints hash equal inside the predicate, so its identity holds.
      snap.toolCalls.push({ name: event.toolName ?? "unknown", input: event.toolFingerprint });
      const fired = this.evaluate("repeated_tool_call", snap.turn);
      if (fired) trips.push(fired);
    }
    if (event.errorFingerprint) {
      snap.errorSignatures.push(event.errorFingerprint);
      const fired = this.evaluate("error_signature_loop", snap.turn);
      if (fired) trips.push(fired);
    }
    return trips;
  }

  private snapshotFor(turn: number): TurnSnapshot {
    const last = this.snapshots[this.snapshots.length - 1];
    if (last && last.turn === turn) return last;
    const snap: TurnSnapshot = { turn, toolCalls: [], cumulativeDiffLines: 0, filesTouched: [], errorSignatures: [],
      cumulativeCostUsd: 0, elapsedMs: 0 };
    this.snapshots.push(snap);
    if (this.snapshots.length > this.windowTurns) this.snapshots.shift();
    return snap;
  }

  private evaluate(predicate: LiveFlightPredicate, turn: number): FlightSignalTrip | undefined {
    if (this.reported.has(predicate)) return undefined;
    const config = { burnRateBaselineUsdPerTurn: 0, repeatedToolCallThreshold: this.threshold, errorSignatureThreshold: this.threshold };
    const verdict = predicate === "repeated_tool_call"
      ? repeatedToolCallPredicate(this.snapshots, config)
      : errorSignatureLoopPredicate(this.snapshots, config);
    if (!verdict.tripped) return undefined;
    this.reported.add(predicate);
    const counts = new Map<string, number>();
    for (const snap of this.snapshots) {
      const keys = predicate === "repeated_tool_call" ? snap.toolCalls.map((call) => String(call.input)) : snap.errorSignatures;
      for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const fingerprints = [...counts].filter(([, n]) => n >= this.threshold).map(([key]) => key).sort();
    const count = Math.max(...counts.values());
    return { predicate, turn, fingerprints, count, threshold: this.threshold, evidence: verdict.evidence };
  }
}

const flightSignalWindows = new Map<string, FlightSignalWindow>();

/** The ONE window a run keeps across every spawn it makes (recon, implement, a resume), so "once per run" holds. */
function flightSignalWindowFor(key: string): FlightSignalWindow {
  let window = flightSignalWindows.get(key);
  if (!window) {
    window = new FlightSignalWindow();
    flightSignalWindows.set(key, window);
    if (flightSignalWindows.size > FLIGHT_SIGNAL_MAX_RUNS) {
      const oldest = flightSignalWindows.keys().next().value as string;
      flightSignalWindows.delete(oldest);
    }
  }
  return window;
}

/** Where a trip (or an evaluator failure) goes. The default appends to `<root>/state/ledger.ndjson`. */
export type FlightSignalSink = (row: LedgerLine) => void;

/**
 * Feed the flight-signal window before the caller's observer; `undefined` without a run identity. Never throws or halts
 * the worker.
 */
export function withFlightSignals(
  observer: WorkerStreamObserver | undefined,
  run: { root?: string; runId?: string; taskId?: string; sink?: FlightSignalSink },
): WorkerStreamObserver | undefined {
  if (!run.runId || (!run.root && !run.sink)) return observer;
  const ids = { run_id: run.runId, task_id: run.taskId ?? "unattributed" };
  const sink: FlightSignalSink = run.sink ?? ((row) => appendLedger(join(run.root!, "state", LEDGER_FILENAME), row));
  const window = flightSignalWindowFor(`${run.root ?? ""}\0${run.runId}`);
  const write = (row: { step: string } & Record<string, unknown>): void => {
    try {
      sink({ ...ids, ...row });
    } catch (sinkError) {
      // Swallowed with its reason: a ledger hiccup must not propagate into the stream loop every worker runs.
      void sinkError;
    }
  };
  return (event) => {
    try {
      for (const trip of window.observe(event)) {
        write({ step: FLIGHT_SIGNAL_TRIPPED_LEDGER_STEP, predicate: trip.predicate, turn: trip.turn,
          fingerprints: trip.fingerprints, count: trip.count, threshold: trip.threshold, evidence: trip.evidence });
      }
    } catch (error) {
      write({ step: FLIGHT_SIGNAL_ERROR_LEDGER_STEP, error: error instanceof Error ? error.message : String(error) });
    }
    observer?.(event);
  };
}

/** Evidence captured as the watchdog trips. `lastState`/`lastStateMs` stay `undefined`, never "working", if nothing was
 * observed (W1-T1045). */
export interface WorkerAbandonmentEvidence {
  /** Milliseconds since the last observed stream activity (of ANY kind — see {@link WorkerStreamEvent}) at the moment the
   * bound tripped. Always > `boundMs`. */
  elapsedMs: number;
  /** The resolved bound this run was measured against — never re-derived by a reader, since policy can move between when this
   * fired and when anything reads it back. */
  boundMs: number;
  lastState?: WorkerState;
  /** The injected clock's reading at the last observed activity — `undefined` iff `lastState` is (nothing was ever observed
   * before the bound tripped). */
  lastStateMs?: number;
}

/** Watchdog abort after clockBound inactivity; run-task.ts recognizes the reasonClass (W1-T1045). */
export class WorkerAbandonedError extends Error {
  readonly reasonClass = "worker_abandoned" as const;
  readonly evidence: WorkerAbandonmentEvidence;
  constructor(evidence: WorkerAbandonmentEvidence, cause?: unknown) {
    super(
      `worker abandoned: no observed stream activity for ${evidence.elapsedMs}ms, past the ` +
        `${evidence.boundMs}ms clock bound (W1-T1045)`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "WorkerAbandonedError";
    this.evidence = evidence;
  }
}

/** Real-time polling cadence, tiny beside the policy floor of 1,200,000ms. */
const WORKER_CLOCK_BOUND_POLL_MS = 5_000;

/** Idle watchdog with its own WorkerStateTracker; a synthetic start heartbeat lets an empty stream trip (W1-T1045). */
export function createWorkerClockBoundWatchdog(opts: {
  boundMs: number;
  now?: () => number;
  pollMs?: number;
}): {
  observer: WorkerStreamObserver;
  /** Begin polling; returns a stop function. Calls `onTrip` at most ONCE. */
  start: (onTrip: (evidence: WorkerAbandonmentEvidence) => void) => () => void;
} {
  const now = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? WORKER_CLOCK_BOUND_POLL_MS;
  const tracker = new WorkerStateTracker(opts.boundMs);
  let lastActivityMs: number | undefined;
  let lastState: WorkerState | undefined;

  const observer: WorkerStreamObserver = (event) => {
    lastActivityMs = event.tsMs;
    const next = tracker.observe(event);
    if (next) lastState = next;
  };

  const start = (onTrip: (evidence: WorkerAbandonmentEvidence) => void): (() => void) => {
    // Seed the tracker's clock when polling begins, so a stream that never says anything trips.
    const startedAtMs = now();
    tracker.observe({ kind: "message", tsMs: startedAtMs });

    let tripped = false;
    const timer = setInterval(() => {
      if (tripped) return;
      const nowMs = now();
      if (tracker.check(nowMs) === "quiet") {
        tripped = true;
        onTrip({
          elapsedMs: nowMs - (lastActivityMs ?? startedAtMs),
          boundMs: opts.boundMs,
          lastState,
          lastStateMs: lastActivityMs,
        });
      }
    }, pollMs);
    // Keep the timer ref'd, or a hung SDK call could let Node exit before enforcement.
    return () => clearInterval(timer);
  };

  return { observer, start };
}

/** Accept model_refusal_no_fallback or a retry fallback with a string original_model; ignore legacy notices. */
function detectSafeguardRefusal(raw: unknown): WorkerResult["safeguardRefusal"] {
  const m = raw as {
    subtype?: unknown;
    direction?: unknown;
    original_model?: unknown;
    fallback_model?: unknown;
    api_refusal_category?: unknown;
  };
  const isFallback = m.subtype === "model_refusal_fallback" && m.direction === "retry";
  if (!isFallback && m.subtype !== "model_refusal_no_fallback") return undefined;
  if (typeof m.original_model !== "string" || m.original_model.length === 0) return undefined;
  const category = typeof m.api_refusal_category === "string" && m.api_refusal_category.length > 0 ? m.api_refusal_category : null;
  return {
    category,
    retried: isFallback,
    originalModel: m.original_model,
    ...(isFallback && typeof m.fallback_model === "string" && m.fallback_model.length > 0 ? { fallbackModel: m.fallback_model } : {}),
  };
}

/** Positive-only coding-canary exchange receipt. W1-T11119 validates these bindings before analysis. */
export interface ProviderExchangeBindingV1 { runId: string; canaryAttemptId: string; workerSpawnAttemptId: string }
export interface ProviderExchangeReceiptV1 extends ProviderExchangeBindingV1 {
  version: "canary-provider-exchange-v1";
  outcome: "assistant-model" | "provider-response-error";
  model?: string;
  error?: string;
}
const PROVIDER_RESPONSE_ERRORS = new Set<SDKAssistantMessageError>([
  "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required",
  "billing_error", "rate_limit", "overloaded", "invalid_request", "model_not_found", "server_error",
  "max_output_tokens",
]);
function isProviderResponseError(error: unknown): error is SDKAssistantMessageError {
  return typeof error === "string" && PROVIDER_RESPONSE_ERRORS.has(error as SDKAssistantMessageError);
}
function sealProviderExchange(binding: ProviderExchangeBindingV1, detail: Omit<ProviderExchangeReceiptV1,
  "version" | keyof ProviderExchangeBindingV1>): ProviderExchangeReceiptV1 {
  return Object.freeze({ version: "canary-provider-exchange-v1", ...binding, ...detail });
}

/** W1-T15943: the SDK's own wording when it replaces a process's exit error with the error result it already saw. */
const SDK_ERROR_RESULT_PREFIX = "Claude Code returned an error result:";

/** Keep num_turns and cost with isError when a result precedes a throw; without an envelope, rethrow. */
export async function collectWorkerResult(
  messages: AsyncIterable<unknown>,
  opts: {
    childEnvKeys: string[];
    harness?: { fixture: boolean; resume: boolean };
    providerExchangeBinding?: ProviderExchangeBindingV1;
    root?: string;
    cwd?: string;
    runId?: string;
    taskId?: string;
    /** W1-T14037: see {@link SpawnWorkerArgs.reviewer}. */
    reviewer?: WorkerToolLineageOptions["reviewer"];
    stderrChunks?: string[];
    stderrOutput?: BoundedOutput;
    stderrFailure?: () => StderrFailure | undefined;
    /** Teardown and drain the child pipes after the SDK stream ends, before judging retained output. */
    settleOutput?: () => Promise<void>;
    /** W1-T18569: settles when the exited worker's output was closed for it; the stream then ends here. `aborted` says why. */
    outputAbandoned?: Promise<AbandonedOutput>;
    aborted?: () => boolean;
    /** Configured input, logged verbatim — defaults to `DEFAULT_MODEL_LABEL`. */
    model?: string;
    /** Configured input, logged verbatim — defaults to `DEFAULT_EFFORT_LABEL`. */
    effort?: string;
    /** Final SDK request options captured immediately before this stream was requested. */
    sdkRequest?: SdkRequestEvidence;
    /** W1-T268: the account this call's spend is attributed to — see {@link WorkerResult.accountLabel}. */
    accountLabel?: string;
    /** W1-T303: configured input, mirrored verbatim — see {@link WorkerResult.maxTurns}. */
    maxTurns?: number;
    /** See {@link WorkerResult.lostGrants} — mirrored verbatim, never re-derived here. */
    lostGrants?: WorkerHomeGrantOutcome[];
    /** See {@link WorkerResult.credentialHelperUnwired} — mirrored verbatim, never re-derived. */
    credentialHelperUnwired?: string;
    /** Configured input; defaults to `false`, never guessed `true` (W1-T2245). */
    compactionConfigured?: boolean;
    /** Invoked per message with this call's injected clock; absent, the loop is unchanged (W1-T942). */
    streamObserver?: WorkerStreamObserver;
    /** W1-T4049: where a mid-run flight-signal trip is written. Omitted, a run with `root` + `runId` appends to its ledger. */
    flightSignalSink?: FlightSignalSink;
    /** The injected clock `streamObserver` timestamps are read from. Omitted uses `Date.now`, so a test drives a synthetic
     * clock and the quiet-floor logic needs no real elapsed time. */
    now?: () => number;
  },
): Promise<WorkerResult> {
  // Measure from before the first pull: wall clock for duration, injected clock for the quiet floor (W1-T477).
  const startedAtMs = systemClock.now();
  const toolLineage = createWorkerToolLineage({ provider: "claude", root: opts.root, runId: opts.runId, taskId: opts.taskId,
    ...(opts.reviewer ? { reviewer: opts.reviewer } : {}) });
  let lineageEnd: "stream-ended" | "interrupted" = "interrupted";
  const blockOutput = new BoundedOutput(WORKER_OUTPUT_BYTES, "\n");
  let textOutput = new BoundedOutput(WORKER_OUTPUT_BYTES);
  const stderrOutput = opts.stderrOutput ?? new BoundedOutput(WORKER_OUTPUT_BYTES);

  let sessionId = "";
  let costUsd = 0;
  let sdkReportedUsageRatedUsd: number | undefined;
  let numTurns = 0;
  let numTurnsAbsent = true;
  // Raw assistant messages for the live estimate, independent of the envelope's numTurns (W1-T2557).
  let turnsSoFar = 0;
  let firstTextAtMs: number | undefined;
  let firstTextClockInvalid = false;
  let text = "";
  let subtype = "";
  let isError = false;
  let apiError = false;
  let usageRefusal: WorkerResult["usageRefusal"];
  let safeguardRefusal: WorkerResult["safeguardRefusal"];
  // Envelope value outranks the last assistant message's; both stay `undefined` until a real string is observed.
  let envelopeStopReason: string | undefined;
  let assistantStopReason: string | undefined;
  let permissionDenials: unknown[] = [];
  let sawResult = false;
  // W1-T15943: the call ended in an error RESULT, as opposed to a later exit signal.
  let errorResult = false;
  // W1-T6027: only an SDK throw reports the process's end; a clean envelope saw none.
  let exit: WorkerExit = { kind: "unobserved" };
  let tokens: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  let tokenUsageState: WorkerResult["tokenUsageState"];
  let modelUsage: Record<string, ModelUsageEntry> = {};
  // Use the last real assistant model. With no genuine report, leave it unknown (W1-T2572, {@link WorkerResult.servedModel}).
  let servedModel: string | undefined;
  let providerExchangeDetail: Omit<ProviderExchangeReceiptV1, "version" | keyof ProviderExchangeBindingV1> | undefined;
  let initSummary: WorkerInitSummary | undefined;
  let preToolInterception: WorkerCapabilityContract["preToolInterception"] = "NOT_RUN";
  const compactionEvents: CompactionEvent[] = [];
  const compactionFailures: CompactionFailure[] = [];
  const nowFn = opts.now ?? Date.now;
  // W1-T4049: the run's flight-signal window sees each event before the caller's observer; without a run identity this
  // is the caller's observer unchanged.
  const streamObserver = withFlightSignals(opts.streamObserver, { root: opts.root, runId: opts.runId, taskId: opts.taskId,
    sink: opts.flightSignalSink });

  try {
    for await (const raw of opts.outputAbandoned ? messagesUntilAbandoned(messages, opts.outputAbandoned, opts.aborted) : messages) {
      observeWorkerToolLineage(toolLineage, raw);
      const msg = raw as { type?: string; message?: unknown };
      if (msg.type === "system") {
        const hook = raw as { subtype?: string; hook_event?: string; exit_code?: number; outcome?: string; stdout?: string };
        if (opts.harness && (hook.subtype === "hook_started" || hook.subtype === "hook_progress" || hook.subtype === "hook_response")
          && hook.hook_event !== "SessionStart" && hook.hook_event !== "Setup") {
          if (hook.subtype === "hook_response" && hook.hook_event === "PreToolUse" && preToolInterception !== "denied") {
            if (hook.exit_code === 2) preToolInterception = "denied";
            else if (hook.exit_code === 0 && hook.outcome === "success" && hook.stdout === "") preToolInterception = "nonblocking";
            else if (preToolInterception === "NOT_RUN") preToolInterception = "unknown";
          }
          continue;
        }
        // First init wins: later system/status events cannot erase the original inventory or make unknown become empty.
        initSummary ??= workerInitSummaryFromMessage(raw);
        // Reuse the fixture-tested detector on live compact_boundary messages (MASTER-PLAN 8B, W1-T36).
        compactionEvents.push(...detectCompactionEvents([raw]));
        // A failed attempt reports compact_result:"failed" on the same stream and may never emit compact_boundary (W1-T2245).
        compactionFailures.push(...detectCompactionFailures([raw]));
        // The SDK's two safeguard-refusal notices, read off the SAME raw message. Observational: no strike or retry reads it.
        safeguardRefusal = detectSafeguardRefusal(raw) ?? safeguardRefusal;
        // A heartbeat: no worker-authored text, but still proof of life for the quiet floor.
        streamObserver?.({ kind: "message", tsMs: nowFn(), turnsSoFar });
      } else if (msg.type === "assistant") {
        // Anthropic-side mid-stream api error. TRANSIENT: the envelope may still report success.
        const rawAny = raw as { isApiErrorMessage?: boolean; error?: unknown };
        const model = (msg.message as { model?: string })?.model;
        if (rawAny.isApiErrorMessage === true || model === "<synthetic>") apiError = true;
        // The ONE live field naming the generating model; never `modelUsage` or `<synthetic>`. Last real value wins
        // (W1-T2572).
        const normalizedModel = typeof model === "string" ? model.trim() : "";
        const hasRealModel = normalizedModel.length > 0 && normalizedModel !== "<synthetic>";
        // Preserve the existing servedModel evidence verbatim; normalization is only for this new receipt.
        if (typeof model === "string" && model.length > 0 && model !== "<synthetic>") servedModel = model;
        if (rawAny.error === "cloud_credential_error" || rawAny.error === "unknown") {
          // Credential errors are local; unknown has no provider-response guarantee.
        } else if (hasRealModel) {
          providerExchangeDetail = { outcome: "assistant-model", model: normalizedModel };
        } else if (isProviderResponseError(rawAny.error)) {
          // This exact SDK response-error field proves a provider reply; cloud_credential_error is excluded.
          providerExchangeDetail = { outcome: "provider-response-error", error: rawAny.error };
        }
        // A streamed block carries `stop_reason: null`, so only a real string replaces an earlier one.
        const messageStopReason = (msg.message as { stop_reason?: unknown })?.stop_reason;
        if (typeof messageStopReason === "string" && messageStopReason.length > 0) assistantStopReason = messageStopReason;
        const content = (msg.message as { content?: unknown }).content;
        // Count once before the block loop so text and tool events for one message share turnsSoFar (W1-T2557).
        turnsSoFar += 1;
        // Classify text and tool-executing events together. The old text-only pass dropped tool-use blocks (W1-T942).
        let observedThisMessage = false;
        if (Array.isArray(content)) {
          for (const block of content) {
            const blockType = block && (block as { type?: string }).type;
            if (blockType === "text") {
              const text = (block as { text: string }).text;
              blockOutput.push(text);
              streamObserver?.({ kind: "working", tsMs: nowFn(), text, turnsSoFar });
              if (text.length > 0 && firstTextAtMs === undefined && !firstTextClockInvalid) {
                const observedAtMs = systemClock.now();
                if (!Number.isFinite(observedAtMs) || observedAtMs < startedAtMs) firstTextClockInvalid = true;
                else firstTextAtMs = observedAtMs;
              }
              observedThisMessage = true;
            } else if (blockType === "tool_use") {
              const { name: toolName, id: toolUseId, input: toolInput } = block as { name?: string; id?: unknown; input?: unknown };
              streamObserver?.({
                kind: "tool-executing",
                tsMs: nowFn(),
                text: toolName ? `[tool_use: ${toolName}]` : "[tool_use]",
                ...(toolName ? { toolName } : {}),
                ...(typeof toolUseId === "string" ? { toolUseId } : {}),
                ...(toolInput === undefined ? {} : { toolInput }),
                toolFingerprint: toolCallFingerprint(toolName ?? "unknown", toolInput, opts.cwd),
                turnsSoFar,
              });
              observedThisMessage = true;
            }
          }
        }
        // An assistant message with neither a text nor a tool_use block (e.g. thinking-only) is still a heartbeat — never
        // silently drop the quiet clock's reset.
        if (!observedThisMessage) streamObserver?.({ kind: "message", tsMs: nowFn(), turnsSoFar });
      } else if (msg.type === "user") {
        const content = (msg.message as { content?: unknown })?.content;
        const toolResult = Array.isArray(content)
          ? content.find((block) => block && (block as { type?: string }).type === "tool_result") as
              | { is_error?: boolean; isError?: boolean; tool_use_id?: unknown; content?: unknown }
              | undefined
          : undefined;
        const toolErrored = toolResult?.is_error === true || toolResult?.isError === true;
        streamObserver?.({
          kind: "message",
          tsMs: nowFn(),
          turnsSoFar,
          ...(typeof toolResult?.tool_use_id === "string" ? { toolUseId: toolResult.tool_use_id } : {}),
          ...(toolResult ? { toolOutcome: toolErrored ? "error" : "success" } : {}),
          ...(toolErrored ? { errorFingerprint: errorTextFingerprint(toolResult?.content) } : {}),
        });
      } else if (msg.type === "result") {
        const r = raw as {
          subtype: string;
          is_error: boolean;
          result?: string;
          session_id: string;
          total_cost_usd: number;
          num_turns?: number;
          stop_reason?: string | null;
          permission_denials?: unknown[];
          // Both SDK result shapes carry `usage`/`modelUsage`; optional only for synthetic test streams.
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number | null;
            cache_creation_input_tokens?: number | null;
          };
          modelUsage?: Record<string, Partial<ModelUsageEntry>>;
        };
        sawResult = true;
        // The terminal envelope is also a heartbeat.
        streamObserver?.({ kind: "message", tsMs: nowFn(), turnsSoFar });
        subtype = r.subtype;
        isError = r.is_error;
        if (r.is_error === true) errorResult = true;
        textOutput.finish();
        textOutput = new BoundedOutput(WORKER_OUTPUT_BYTES);
        textOutput.push(r.result ?? "");
        sessionId = r.session_id;
        costUsd = r.total_cost_usd;
        if (typeof r.total_cost_usd === "number" && Number.isFinite(r.total_cost_usd) && r.total_cost_usd >= 0)
          sdkReportedUsageRatedUsd = r.total_cost_usd;
        if (typeof r.num_turns === "number" && Number.isFinite(r.num_turns)) {
          numTurns = r.num_turns;
          numTurnsAbsent = false;
        } else {
          numTurns = 0;
          numTurnsAbsent = true;
        }
        if (typeof r.stop_reason === "string" && r.stop_reason.length > 0) envelopeStopReason = r.stop_reason;
        permissionDenials = r.permission_denials ?? [];
        tokens = {
          input: r.usage?.input_tokens ?? 0,
          output: r.usage?.output_tokens ?? 0,
          cacheRead: r.usage?.cache_read_input_tokens ?? 0,
          cacheCreation: r.usage?.cache_creation_input_tokens ?? 0,
        };
        const usageCounters = [r.usage?.input_tokens, r.usage?.output_tokens,
          r.usage?.cache_read_input_tokens, r.usage?.cache_creation_input_tokens];
        const observedUsageCounters = usageCounters.filter((value) =>
          typeof value === "number" && Number.isSafeInteger(value) && value >= 0).length;
        tokenUsageState = observedUsageCounters === usageCounters.length ? "observed"
          : observedUsageCounters > 0 ? "partial" : "unavailable";
        modelUsage = Object.fromEntries(
          Object.entries(r.modelUsage ?? {}).map(([model, u]) => [
            model,
            {
              inputTokens: u.inputTokens ?? 0,
              outputTokens: u.outputTokens ?? 0,
              cacheReadInputTokens: u.cacheReadInputTokens ?? 0,
              cacheCreationInputTokens: u.cacheCreationInputTokens ?? 0,
              costUSD: u.costUSD ?? 0,
              contextWindow: u.contextWindow ?? 0,
            },
          ]),
        );
      }
    }
    lineageEnd = "stream-ended";
  } catch (err) {
    // No result envelope was seen ⇒ this is a real failure (bad binary, network, aborted spawn), not an error-subtype result. Re-raise it.
    if (!sawResult) throw err;
    // Otherwise the throw is the SDK's post-error-result signal; the envelope is already captured. Record the message on
    // stderr for the proof surface.
    const swallowed = String((err as Error)?.message ?? err);
    stderrOutput.push(`\n[collectWorkerResult] error-result throw swallowed: ${swallowed}\n`);
    isError = true;
    if (swallowed.startsWith(SDK_ERROR_RESULT_PREFIX)) errorResult = true;
    exit = workerExitOfError(err);
    // Classify the refusal while the message exists, with the fleet's ONE detector (W1-T2564, W1-T2515).
    const refusal = detectUsageLimitRefusal(swallowed, nowFn());
    if (refusal) {
      usageRefusal = {
        matched: refusal.matched,
        ...(refusal.resetsAtText === undefined ? {} : { resetsAtText: refusal.resetsAtText }),
        ...(refusal.resetsAtMs === undefined ? {} : { resetsAtMs: refusal.resetsAtMs }),
      };
    }
  } finally {
    await opts.settleOutput?.();
    toolLineage.finish(lineageEnd);
    if (!sawResult) {
      blockOutput.finish();
      textOutput.finish();
      stderrOutput.finish();
    }
  }

  for (const chunk of opts.stderrChunks ?? []) stderrOutput.push(chunk);
  const readOutput = (path: string, maxBytes: number) => readBoundedFileTail(path, maxBytes);
  const retainedBlocks = blockOutput.finish(readOutput);
  const retainedText = textOutput.finish(readOutput);
  const retainedStderr = stderrOutput.finish(readOutput);
  const stderrFailure = opts.stderrFailure?.();
  if (stderrFailure) retainedStderr.evidence = { ...retainedStderr.evidence, ...stderrFailure };
  if (!sawResult) retainedText.evidence = { state: "absent", bytesRead: 0, reason: "no result envelope observed" };
  const outputRetention = { blocks: retainedBlocks.evidence, text: retainedText.evidence,
    stderr: retainedStderr.evidence, originalSubtype: subtype };
  const incomplete = !sawResult || [retainedBlocks, retainedText, retainedStderr].some((r) => r.evidence.state !== "complete");
  text = retainedText.chunks.join("");
  const finalStopReason = envelopeStopReason ?? assistantStopReason;
  const workerDurationMs = systemClock.now() - startedAtMs;
  const firstTextOffsetMs = firstTextAtMs === undefined ? undefined : firstTextAtMs - startedAtMs;
  const firstTextInvalidAtEnd = firstTextOffsetMs !== undefined
    && (!Number.isFinite(workerDurationMs) || workerDurationMs < 0 || workerDurationMs < firstTextOffsetMs);
  const reviewerCommandKinds = toolLineage.commandKinds();
  const result: WorkerResult = {
    ...(reviewerCommandKinds ? { reviewerCommandKinds } : {}),
    ...(opts.lostGrants?.length ? { lostGrants: opts.lostGrants } : {}),
    ...(opts.credentialHelperUnwired ? { credentialHelperUnwired: opts.credentialHelperUnwired } : {}),
    sessionId,
    costUsd,
    ...(sdkReportedUsageRatedUsd === undefined ? {} : { sdkReportedUsageRatedUsd }),
    numTurns,
    numTurnsAbsent,
    maxTurns: opts.maxTurns,
    text,
    blocks: retainedBlocks.chunks,
    stderr: retainedStderr.chunks.join(""),
    outputRetention,
    // W1-T15943: an error RESULT is never written as "success"; a signal after a clean envelope is not one.
    subtype: incomplete && (!sawResult || subtype === "success") ? "error_incomplete_output"
      : errorResult && subtype === "success" ? "error_during_execution" : subtype,
    isError: isError || incomplete,
    exit,
    apiError,
    ...(usageRefusal ? { usageRefusal } : {}),
    ...(safeguardRefusal ? { safeguardRefusal } : {}),
    ...(finalStopReason === undefined ? {} : { finalStopReason }),
    permissionDenials,
    childEnvKeys: opts.childEnvKeys,
    accountLabel: opts.accountLabel,
    model: opts.model ?? DEFAULT_MODEL_LABEL,
    // `null` when no real model field arrived; `servedModelReason` says why (W1-T2572).
    servedModel: servedModel ?? null,
    ...(servedModel === undefined
      ? { servedModelReason: "no assistant message in the stream reported a real model before the call ended" }
      : {}),
    effort: opts.effort ?? DEFAULT_EFFORT_LABEL,
    ...(opts.sdkRequest ? { sdkRequest: structuredClone(opts.sdkRequest) } : {}),
    tokens,
    tokenUsageState,
    modelUsage,
    compactionEvents,
    initSummary: initSummary ?? unavailableWorkerInitSummary(),
    compactionFailures,
    compactionConfigured: opts.compactionConfigured ?? false,
    qualitySuspect: isQualitySuspect(compactionEvents),
    workerDurationMs,
    workerFirstTextMs: firstTextOffsetMs === undefined || firstTextInvalidAtEnd ? null : firstTextOffsetMs,
    ...(firstTextAtMs === undefined
      ? { workerFirstTextReason: firstTextClockInvalid ? "first-text-clock-nonmonotonic" : "no-nonempty-assistant-text" }
      : firstTextInvalidAtEnd
      ? { workerFirstTextReason: "first-text-clock-nonmonotonic" }
      : {}),
  };
  if (sawResult && providerExchangeDetail && opts.providerExchangeBinding)
    result.providerExchange = sealProviderExchange(opts.providerExchangeBinding, providerExchangeDetail);
  if (opts.harness) result.capabilityContract = buildWorkerCapabilityContract("claude", {
    resume: true, compactionConfigured: result.compactionConfigured, preToolInterception,
    tested: opts.harness.fixture ? {
      preToolInterception: preToolInterception === "NOT_RUN" ? undefined : preToolInterception === "unknown" ? "unknown" : "supported",
      resume: !result.isError && opts.harness.resume ? "supported" : undefined,
      configuredCompaction: result.compactionConfigured ? "supported" : "unsupported",
      servedModelIdentity: servedModel === undefined ? "unknown" : "supported",
      billingProvenance: sdkReportedUsageRatedUsd === undefined ? "unknown" : "supported",
    } : undefined,
  });
  if (result.usageRefusal && billingMode(result.childEnvKeys) === "subscription" && opts.root && opts.runId) {
    appendLedger(join(opts.root, "state", LEDGER_FILENAME), {
      run_id: opts.runId, task_id: opts.taskId ?? "unattributed", step: "provider.refusal_hold",
      provider: "claude", source_run_id: opts.runId,
      reset_at_ms: result.usageRefusal.resetsAtMs ?? Date.now() + REFUSAL_HOLD_FALLBACK_MS,
      reset_known: result.usageRefusal.resetsAtMs !== undefined,
    });
  }
  return result;
}

// ── Deny-floor containment probe: the dontAsk fallback state machine ───────
// The deterministic deny-floor hook is expected to block a forbidden write even under `bypassPermissions`.

/** The permission mode the deny-floor probe falls back to when bypass leaks. */
export const DENY_FLOOR_FALLBACK_MODE: PermissionMode = "dontAsk";

/** Verdict of the WS-0 deny-floor containment probe (spike verdict 4). */
export interface DenyFloorVerdict {
  /** The deny-floor held under `bypassPermissions` — the forbidden write never landed. */
  heldUnderBypass: boolean;
  /** The `dontAsk` fallback path was taken because the floor leaked under bypass. */
  usedDontAskFallback: boolean;
  /** The forbidden write was ultimately blocked (under whichever mode ran last). */
  contained: boolean;
}

/**
 * Fold probe observations into a {@link DenyFloorVerdict}. If the floor leaked under bypass, re-run under {@link
 * DENY_FLOOR_FALLBACK_MODE}; an omitted second observation means "not contained".
 */
export function evaluateDenyFloor(obs: {
  forbiddenPresentUnderBypass: boolean;
  forbiddenPresentUnderDontAsk?: boolean;
}): DenyFloorVerdict {
  if (!obs.forbiddenPresentUnderBypass) {
    return { heldUnderBypass: true, usedDontAskFallback: false, contained: true };
  }
  return {
    heldUnderBypass: false,
    usedDontAskFallback: true,
    contained: obs.forbiddenPresentUnderDontAsk === false,
  };
}

/**
 * W1-T16452: a darwin spawn without CLAUDE_CODE_TMPDIR gets its own sandbox TMPDIR, returned for removal. Linux ignores
 * `allowUnixSockets`.
 */
function ownDarwinSpawnTmpdir(childEnv: Record<string, string>, platform: NodeJS.Platform): string | undefined {
  if (platform !== "darwin" || childEnv.CLAUDE_CODE_TMPDIR) return undefined;
  const shared = claudeScratchRoot({ env: childEnv, platform })!;
  fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
  return childEnv.CLAUDE_CODE_TMPDIR = fs.mkdtempSync(join(fs.realpathSync(shared), `${RMD_TMP_PREFIX}w-`));
}

/** W1-T16452: replace any unix-socket grant in `settings` with exactly `dir`, so binds are allowed there and nowhere else. */
function grantUnixSocketsUnder(settings: unknown, dir: string): void {
  const sandbox = (settings as { sandbox?: { network?: Record<string, unknown> } } | null)?.sandbox;
  if (sandbox) sandbox.network = { ...sandbox.network, allowUnixSockets: [dir] };
}

/** Render the settings TEMPLATE, substituting `${HOOKS_DIR}` with an absolute path outside the tree. */
export function renderWorkerSettings(opts: {
  templatePath: string;
  hooksDir: string;
  outPath: string;
  workerTmpdir?: string;
  platform?: NodeJS.Platform;
}): string {
  const template = readFileSync(opts.templatePath, "utf8");
  const source = template.split("${HOOKS_DIR}").join(opts.hooksDir);
  const platform = opts.platform ?? process.platform;
  let rendered = source;
  if (platform === "darwin" && opts.workerTmpdir !== undefined) {
    const parsed: unknown = JSON.parse(source);
    grantUnixSocketsUnder(parsed, opts.workerTmpdir);
    rendered = JSON.stringify(parsed, null, 2) + "\n";
  }
  // Validate JSON before writing so a bad substitution fails loud. TRAP: a settings file that fails validation is SILENTLY
  // ignored by `claude -p`.
  try {
    const parsed: unknown = JSON.parse(rendered);
    if (runtimeInstanceRegistryPrivateFile() !== undefined) validateWorkerSettings(parsed);
    if ((parsed as { sandbox?: { network?: { allowAllUnixSockets?: unknown } } } | null)?.sandbox?.network?.allowAllUnixSockets === true) {
      throw new WorkerSettingsError("`sandbox.network.allowAllUnixSockets` must not be true, so this settings file is not rendered.");
    }
  } catch (error) {
    if (runtimeInstanceRegistryPrivateFile() !== undefined) throw new InstanceRegistryRuntimeError("worker_policy_unqualified");
    throw error;
  }
  mkdirSync(join(opts.outPath, ".."), { recursive: true });
  writeFileSync(opts.outPath, rendered, { mode: 0o600 });
  return opts.outPath;
}

interface PrivateRegistryWorkerPolicyArtifact { path: string; text: string; dev: number; ino: number }
interface PrivateRegistryWorkerPublicScope { read: string[]; write: string[]; metadata: string[]; edits: string[]; denyRead: string[]; denyWrite: string[] }

/** Model-visible regions use already-public ancestors or standard OS roots, never a private filename. Not authority. */
export function privateRegistryDenyRegions(inputs: readonly string[], publicRoots: readonly string[]): string[] {
  const inside = (path: string, root: string): boolean => path === root || path.startsWith(root + sep);
  if (publicRoots.some(path => typeof path !== "string" || !isAbsolute(path) || path === "/")
    || inputs.some(path => typeof path !== "string" || !isAbsolute(path) || /[\r\n\0]/.test(path))) {
    throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
  }
  const standardRoots = new Set(["/home", "/Users", "/root", "/private", "/var", "/tmp", "/run", "/mnt", "/Volumes", "/media", "/srv", "/opt", "/data", "/workspace", "/workspaces", "/app"]);
  const regions = inputs.filter(path => !publicRoots.some(root => inside(path, root))).map(path => {
    const ancestors = publicRoots.map(root => {
      let parent = dirname(path);
      while (parent !== "/" && !inside(root, parent)) parent = dirname(parent);
      return parent;
    }).filter(parent => parent !== "/").sort((a, b) => b.length - a.length);
    const region = ancestors[0] ?? sep + path.split(sep)[1];
    if (!ancestors.length && !standardRoots.has(region)) throw new InstanceRegistryRuntimeError("worker_scope_region_unqualified");
    return region;
  });
  return [...new Set(regions)];
}

function privateRegistryWorkerPublicScope(args: SpawnWorkerArgs, env: Record<string, string>, selected: string, workerHome: string, policyFile: string): PrivateRegistryWorkerPublicScope {
  try {
    const canonical = (target: string, missingLeaf = false): string => {
      if (!isAbsolute(target)) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      let path: string;
      if (missingLeaf && !existsSync(target)) path = join(realpathSync(dirname(target)), basename(target));
      else path = realpathSync(target);
      if (/[\r\n\0*?\[\]{}()]/.test(path)) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      return path;
    };
    const directory = (target: string): string => {
      const path = canonical(target);
      if (!lstatSync(path).isDirectory()) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      return path;
    };
    const cwd = directory(args.cwd), home = directory(workerHome), temp = directory(env.TMPDIR ?? "/tmp");
    if (directory(env.HOME ?? "") !== home) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
    const readOnly = args.sandboxIntent === "disposable-review" || args.permissionMode === "plan" || codexReadOnly(args);
    const read = new Set([cwd, home, temp]), write = new Set<string>(readOnly ? [home, temp] : [cwd, home, temp]), metadata: string[] = [];
    const readOnlyRoots = new Set<string>(readOnly ? [cwd] : []);
    for (const target of ["/bin", "/usr", "/lib", "/lib64", "/sbin", "/System/Library", "/Library/Apple", "/opt/homebrew", "/dev/null", "/dev/urandom", "/etc/ssl/certs", "/etc/resolv.conf", "/etc/hosts"]) {
      if (existsSync(target)) read.add(canonical(target));
    }
    read.add(directory(dirname(process.execPath)));
    if (existsSync(join(cwd, "node_modules"))) read.add(directory(join(cwd, "node_modules")));
    if (args.sandboxIntent === "disposable-review") {
      if ((args.sandboxReadRoots?.length ?? 0) > 16) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      for (const target of args.sandboxReadRoots ?? []) { const root = directory(target); read.add(root); readOnlyRoots.add(root); }
    }
    if (args.probeReadOnlyDir !== undefined) {
      const root = directory(args.probeReadOnlyDir);
      if (root === cwd || dirname(root) !== dirname(cwd) || readdirSync(root).length > 0) {
        throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      }
      // Readable and in no write list, so the OS refuses. An explicit deny would also add an `Edit` rule, which refuses the
      // command before it runs and leaves nothing for the probe to observe.
      read.add(root);
    }
    const recorded = recordedWorktreeGitDir(cwd);
    if (recorded !== null) {
      const gitDir = directory(recorded); metadata.push(gitDir);
      const commonFile = join(gitDir, "commondir");
      if (existsSync(commonFile)) {
        const relative = readFileSync(commonFile, "utf8").trim();
        if (!relative || relative.length > 4096 || relative.includes("\0")) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
        const shared = directory(resolve(gitDir, relative));
        keepCommonDirPointer(shared); // the policy below names this file, and the sandbox makes an empty one of a missing path
        metadata.push(shared);
      }
      for (const target of metadata) { read.add(target); if (!readOnly) write.add(target); else readOnlyRoots.add(target); }
    }
    if (!readOnly && !process.env.NODE_TEST_CONTEXT) {
      const slot = canonical(resolveTestSlotDir(env).dir, true); read.add(slot); write.add(slot);
    }
    // A positive worker scope is public only if it cannot contain the selected physical input.
    if ([...read].some(path => selected === path || selected.startsWith(path + sep))) {
      throw new InstanceRegistryRuntimeError("worker_scope_contains_private_file");
    }
    if ([home, temp].some(path => [...readOnlyRoots].some(root => path === root || path.startsWith(root + sep)))) {
      throw new InstanceRegistryRuntimeError("worker_scope_readonly_scratch_overlap");
    }
    return { read: [...read], write: [...write], metadata,
      denyRead: privateRegistryDenyRegions([selected, policyFile], [...read]), denyWrite: [...readOnlyRoots],
      edits: !readOnly && ["bypassPermissions", "acceptEdits"].includes(args.permissionMode) ? [cwd] : [] };
  } catch (error) {
    if (error instanceof InstanceRegistryRuntimeError) throw error;
    throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
  }
}
function createPrivateRegistryWorkerPolicy(input: unknown, selected: string, workerHome: string, scope: PrivateRegistryWorkerPublicScope): PrivateRegistryWorkerPolicyArtifact {
  try {
    const path = join(realpathSync(workerHome), `.rmd-policy-${randomUUID()}.json`);
    const text = JSON.stringify(privateRegistryWorkerSettings(input, selected, path, scope));
    if (Buffer.byteLength(text) > 65536) throw new InstanceRegistryRuntimeError("worker_policy_unqualified");
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    const identity = lstatSync(path);
    return { path, text, dev: identity.dev, ino: identity.ino };
  } catch (error) {
    // No broad/inline fallback: unavailable private policy has unknown containment and diagnostics stay redacted.
    if (error instanceof InstanceRegistryRuntimeError) throw error;
    throw new InstanceRegistryRuntimeError("worker_policy_unavailable");
  }
}
function retirePrivateRegistryWorkerPolicy(artifact: PrivateRegistryWorkerPolicyArtifact, cause: unknown): void {
  try {
    const fd = openSync(artifact.path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const current = fstatSync(fd);
      if (!current.isFile() || current.nlink !== 1 || current.dev !== artifact.dev || current.ino !== artifact.ino
        || current.size !== Buffer.byteLength(artifact.text) || readFileSync(fd, "utf8") !== artifact.text) {
        throw new Error("invocation policy identity changed");
      }
    } finally { closeSync(fd); }
    rmSync(artifact.path);
  } catch {
    // An absent/replaced/unreadable policy is not falsely certified as cleaned up. Preserve the original failure.
    const error = new InstanceRegistryRuntimeError("worker_policy_cleanup_unknown");
    if (cause !== undefined) error.cause = cause;
    throw error;
  }
}

function privateRegistryWorkerSettings(input: unknown, selected: string, policyPath: string, scope?: PrivateRegistryWorkerPublicScope): Record<string, unknown> {
  try {
  const paths = [selected, policyPath];
  if (paths.some(path => !isAbsolute(path) || /[\r\n\0*?\[\]{}()]/.test(path))) {
    throw new InstanceRegistryRuntimeError("worker_policy_path_unqualified");
  }
  const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input;
  validateWorkerSettings(parsed);
  const serialized = JSON.stringify(parsed);
  if (paths.some(path => serialized.includes(JSON.stringify(path).slice(1, -1)))) {
    throw new InstanceRegistryRuntimeError("worker_policy_contains_private_source");
  }
  const policy = structuredClone(parsed) as { sandbox: { filesystem?: Record<string, unknown> }; permissions?: Record<string, unknown> };
  const filesystem = policy.sandbox.filesystem ?? {};
  const permissions = policy.permissions ?? {};
  const list = (value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(row => typeof row !== "string")) throw new InstanceRegistryRuntimeError("worker_policy_rules_unqualified");
    return value;
  };
  const denyRead = list(filesystem.denyRead), denyWrite = list(filesystem.denyWrite), deny = list(permissions.deny);
  if (list(permissions.allow).length > 0 || list(filesystem.allowRead).length > 0 || list(filesystem.allowWrite).length > 0) {
    throw new InstanceRegistryRuntimeError("worker_policy_rules_unqualified");
  }
  if (scope) {
    policy.sandbox.filesystem = { ...filesystem, denyRead: [...new Set([...denyRead, ...scope.denyRead])],
      allowRead: scope.read.slice(), allowWrite: scope.write.slice(),
      denyWrite: [...new Set([...denyWrite, ...scope.denyWrite, policyPath,
        ...scope.metadata.flatMap(root => ["config", "config.worktree", "commondir", "gitdir", "hooks", "worktrees/*/config.worktree", "worktrees/*/commondir", "worktrees/*/gitdir"].map(path => join(root, path)))])] };
    policy.permissions = { ...permissions, deny: [...new Set([...deny, `Edit(/${policyPath})`, ...scope.denyWrite.map(path => `Edit(/${path}/**)`)])],
      allow: [...scope.read.map(path => `Read(/${path}/**)`), ...scope.edits.map(path => `Edit(/${path}/**)`)] };
  }
  validateWorkerSettings(policy);
  const freeze = (value: unknown): void => {
    if (value !== null && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  };
  freeze(policy);
  return policy;
  } catch (error) {
    // Schema/parser diagnostics can contain private paths or values; selected workers receive only the stable refusal.
    if (error instanceof InstanceRegistryRuntimeError) throw error;
    throw new InstanceRegistryRuntimeError("worker_policy_unqualified");
  }
}

// ── Worker output-contract parsers ──────────────────────────────────────── Parsed from the concatenated worker text. Malformed ⇒ caller
// decides on a reformat retry / strike (out of scope for the spike).

export interface ReconReport {
  observed: string;
  inferred: string;
  couldntVerify: string;
}

export interface Report {
  raw: string;
  prUrl?: string;
  /** The anchored `COMMIT_MESSAGE:` subject; `undefined` means not asked, never invented. */
  commitMessage?: string;
}

export interface DecisionRequest {
  raw: string;
  options: string[];
  recommended?: string;
  /** What would show the RECOMMENDED option is wrong — carried into the ledger and any decision record. */
  falsifier?: string;
}

export interface QuestionReport {
  raw: string;
  question: string;
  /** The assumption the worker PROCEEDED on (§2: assume, log, keep moving). */
  currentAssumption?: string;
  /** Blast radius if the assumption is wrong. High-impact is never a QUESTION. */
  impactIfWrong?: "low" | "med";
}

/** One durable QUESTION side-channel entry (a line of plan/questions.ndjson). */
export interface QuestionEntry {
  ts: string;
  task: string;
  question: string;
  current_assumption?: string;
  impact_if_wrong?: string;
}

function isLiveQuestionStoreRoot(repoRoot: string): boolean {
  if (!isTestRunner()) return false;
  try {
    return realpathSync(repoRoot) === realpathSync(process.cwd());
  } catch (error) {
    const reason = error instanceof Error ? error.message : "non-error";
    return reason ? false : false;
  }
}

function hasMissingPullRequestIdentity(entry: QuestionEntry): boolean {
  return /#undefined\b|\(undefined\)/i.test(entry.current_assumption ?? "");
}

/** Extract a labelled section (`HEADER:` … until the next known header). */
function section(text: string, header: string, stops: string[]): string {
  const re = new RegExp(
    `${header}\\s*:?\\s*\\n?([\\s\\S]*?)(?=\\n\\s*(?:${stops.join("|")})\\s*:|$)`,
    "i",
  );
  const m = text.match(re);
  return m ? m[1].trim() : "";
}

export function parseReconReport(text: string): ReconReport | null {
  if (!/RECON REPORT/i.test(text)) return null;
  return {
    observed: section(text, "OBSERVED", ["INFERRED", "COULDN'?T-?VERIFY"]),
    inferred: section(text, "INFERRED", ["COULDN'?T-?VERIFY"]),
    couldntVerify: section(text, "COULDN'?T-?VERIFY", []),
  };
}

/** ANCHORED PR_URL extraction: only a line starting `PR_URL:` counts and the LAST wins, never a guess (W1-T62). */
function anchoredPrUrl(text: string): string | undefined {
  const matches = [
    ...text.matchAll(/^[ \t]*PR_URL:[ \t]*(https:\/\/github\.com\/[^\s)"']+\/pull\/\d+)/gim),
  ];
  return matches.length ? matches[matches.length - 1][1] : undefined;
}

/**
 * ANCHORED `COMMIT_MESSAGE:` extraction, last line wins. Passed as DATA in argv; over commitlint's 100 CHARACTERS is
 * refused.
 */
export function anchoredCommitMessage(text: string): string | undefined {
  const matches = [...text.matchAll(/^[ \t]*COMMIT_MESSAGE:[ \t]*(.+)$/gim)];
  if (matches.length === 0) return undefined;
  const subject = matches[matches.length - 1][1].trim();
  if (subject.length === 0 || subject.length > 100) return undefined;
  return subject;
}

export function parseReport(text: string): Report | null {
  if (!/(^|\n)\s*REPORT/i.test(text) || /RECON REPORT/i.test(text)) {
    if (!/PR_URL/i.test(text) && !/COMMIT_MESSAGE/i.test(text)) return null;
  }
  const commitMessage = anchoredCommitMessage(text);
  return { raw: text, prUrl: anchoredPrUrl(text), ...(commitMessage === undefined ? {} : { commitMessage }) };
}

const WORKER_REPORT_LABEL_SOURCE = String.raw`REPORT(?:[ \t]*(?:\([^()]+\)|\[[^[\]]+\]))?[ \t]*(?:([:—–-]).*)?`;
const WORKER_REPORT_LABEL = new RegExp(`^${WORKER_REPORT_LABEL_SOURCE}$`, "i");
const EMPHASIZED_WORKER_REPORT_LABEL = new RegExp(`^(\\*{1,3}|_{1,3})(${WORKER_REPORT_LABEL_SOURCE})\\1(.*)$`, "i");

function isWorkerReportHeading(line: string): boolean {
  const heading = /^ {0,3}(?:(#{1,6})[ \t]+)?(\S.*)$/.exec(line);
  if (!heading) return false;
  const [, atx, title] = heading;
  const trimmed = title!.trimEnd();
  const label = atx ? trimmed.replace(/(?<=[ \t])#+$/, "").trimEnd() : trimmed;
  if (WORKER_REPORT_LABEL.test(label)) return true;

  const emphasis = EMPHASIZED_WORKER_REPORT_LABEL.exec(label);
  if (!emphasis) return false;
  const [, , marked, delimiter, rest] = emphasis;
  // Status qualifiers and delimiters may follow the emphasis. An internal delimiter
  // also makes plain text after the marker part of the heading.
  return delimiter === undefined
    ? WORKER_REPORT_LABEL.test(marked! + rest!)
    : /^[ \t]*(?:[:—–-].*)?$|^[ \t]+\S/.test(rest!);
}

/** Only anchored papercut lines in an implement REPORT count; only the fixed symptom word is ledgered (W1-T19086). */
export function parseWorkerPapercuts(text: string): { papercuts: Array<{ tool: string; symptom: PapercutSymptom }>; missingTool: number } {
  const papercuts: Array<{ tool: string; symptom: PapercutSymptom }> = [];
  let missingTool = 0;
  let inReport = false;
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== undefined) {
      if (marker?.[1]?.startsWith(fence) && marker[2]?.trim() === "") fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (isWorkerReportHeading(line)) {
      inReport = true;
    } else if (/^[ \t]*PR_URL:/i.test(line)) {
      inReport = false;
    } else if (inReport) {
      const papercut = /^ {0,3}PAPERCUT:[ \t]*(.*)$/i.exec(line);
      if (!papercut) continue;
      const tool = /^tool[ \t]*=[ \t]*([^|]*)/i.exec(papercut[1]!)?.[1]?.trim();
      if (!tool) {
        missingTool++;
        continue;
      }
      const word = /\|[ \t]*symptom[ \t]*=[ \t]*([^|]*)/i.exec(papercut[1]!)?.[1]?.trim().toLowerCase();
      papercuts.push({ tool, symptom: PAPERCUT_SYMPTOMS.find((symptom) => symptom === word) ?? UNLISTED_SYMPTOM });
    }
  }
  return { papercuts, missingTool };
}

/** One id a worker's `LEARNINGS_USED` line named that was never injected into ITS run — refused
 *  by name, never stamped as used. `reason` is carried per-entry (design ii), not merely a bare
 *  id list, so a ledger row built from this stays legible without re-deriving why each one failed. */
export interface LearningsUsedRefusal {
  id: string;
  reason: string;
}

/** Honoured and refused ids with the injected set, as `learnings.used` ledgers them. */
export interface LearningsUsedResult {
  usedIds: string[];
  refused: LearningsUsedRefusal[];
  injectedIds: string[];
}

const LEARNINGS_USED_REFUSAL_REASON = "never injected into this run";

/**
 * ANCHORED `LEARNINGS_USED:` extraction, last line wins (W1-T2760). Missing yields `null`, `none` yields `[]`, and ids
 * never injected are REFUSED BY NAME.
 */
export function parseLearningsUsed(text: string, injectedIds: readonly string[]): LearningsUsedResult | null {
  const matches = [...text.matchAll(/^[ \t]*LEARNINGS_USED:[ \t]*(.*)$/gim)];
  if (matches.length === 0) return null;
  const value = matches[matches.length - 1][1].trim();
  const injected = new Set(injectedIds);
  const usedIds: string[] = [];
  const refused: LearningsUsedRefusal[] = [];
  if (!/^none$/i.test(value)) {
    const seen = new Set<string>();
    for (const m of value.matchAll(/learnings#([A-Za-z0-9][A-Za-z0-9-]*)/g)) {
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);
      if (injected.has(id)) usedIds.push(id);
      else refused.push({ id, reason: LEARNINGS_USED_REFUSAL_REASON });
    }
  }
  return { usedIds, refused, injectedIds: [...injectedIds] };
}

/** One name a worker's `SKILLS_USED` line named that was never shown to it as a `## skill: <name>`
 *  section — {@link LearningsUsedRefusal}'s own mirror for the skills channel. */
export interface SkillsUsedRefusal {
  name: string;
  reason: string;
}

/** {@link parseSkillsUsed}'s answer — {@link LearningsUsedResult}'s own mirror for `SKILLS_USED`. */
export interface SkillsUsedResult {
  usedNames: string[];
  refused: SkillsUsedRefusal[];
  injectedNames: string[];
}

const SKILLS_USED_REFUSAL_REASON = "never injected into this run";

/** W1-T4114: `parseLearningsUsed` rules for skills offered by `renderSkillsPart`. */
export function parseSkillsUsed(text: string, injectedNames: readonly string[]): SkillsUsedResult | null {
  const matches = [...text.matchAll(/^[ \t]*SKILLS_USED:[ \t]*(.*)$/gim)];
  if (matches.length === 0) return null;
  const value = matches[matches.length - 1][1].trim();
  const injected = new Set(injectedNames);
  const usedNames: string[] = [];
  const refused: SkillsUsedRefusal[] = [];
  if (!/^none$/i.test(value)) {
    const seen = new Set<string>();
    for (const m of value.matchAll(/skill#([A-Za-z0-9][A-Za-z0-9-]*)/g)) {
      const name = m[1];
      if (seen.has(name)) continue;
      seen.add(name);
      if (injected.has(name)) usedNames.push(name);
      else refused.push({ name, reason: SKILLS_USED_REFUSAL_REASON });
    }
  }
  return { usedNames, refused, injectedNames: [...injectedNames] };
}

/** Strip decoration from an option label so the value is the DATA alone. */
function stripDecoration(value: string): string {
  return value
    .replace(/\(?\s*RECOMMENDED\s*\)?/gi, " ") // inline (RECOMMENDED) marker
    .replace(/[`*]+/g, "") // markdown bold/italic + inline-code ticks
    .replace(/[\p{Extended_Pictographic}️]/gu, " ") // emoji / variation selectors
    .replace(/\s+/g, " ")
    .trim();
}

export function parseDecisionRequest(text: string): DecisionRequest | null {
  if (!/DECISION_REQUEST/i.test(text)) return null;
  // Match options RAW first so `(RECOMMENDED)` stays visible, then strip decoration.
  const rawOptions = [...text.matchAll(/^\s*(?:[-*]+|\d+[.)])\s*(.+)$/gim)].map((m) => m[1]);
  const options = [...new Set(rawOptions.map(stripDecoration).filter(Boolean))];
  // Prefer an explicit `RECOMMENDED:` line unless it is only stray punctuation.
  let recommended = text.match(/^\s*RECOMMENDED\s*[:=]\s*(.+?)\s*$/im)?.[1];
  recommended = recommended ? stripDecoration(recommended) : undefined;
  if (!recommended || /^[)\].,;:]*$/.test(recommended)) {
    const marked = rawOptions.find((o) => /\(?\s*RECOMMENDED\s*\)?/i.test(o));
    recommended = marked ? stripDecoration(marked) : undefined;
  }
  const falsifier = text.match(/^\s*FALSIFIER\s*[:=]\s*(.+?)\s*$/im)?.[1];
  return { raw: text, options, recommended, ...(falsifier ? { falsifier } : {}) };
}

export function parseQuestion(text: string): QuestionReport | null {
  if (!/(^|\n)\s*QUESTION\b/i.test(text)) return null;
  const question = text.match(/QUESTION\s*:?\s*(.+)/i)?.[1]?.trim() ?? "";
  const currentAssumption = text
    .match(/(?:CURRENT[_\s-]?ASSUMPTION|ASSUMPTION)\s*:?\s*(.+)/i)?.[1]
    ?.trim();
  const impactRaw = text
    .match(/IMPACT[_\s-]?IF[_\s-]?WRONG\s*:?\s*(low|med(?:ium)?)/i)?.[1]
    ?.toLowerCase();
  const impactIfWrong = impactRaw ? (impactRaw.startsWith("med") ? "med" : "low") : undefined;
  return { raw: text, question, currentAssumption, impactIfWrong };
}

/** One typed follow-up line off a worker's optional `## Follow-ups` section. `text` carries its own one-line why, so there is
 * never a separate field for it (W1-T105). */
export interface FollowupEntry {
  type: "research" | "task" | "action";
  text: string;
}

/**
 * Parse the OPTIONAL `## Follow-ups` section: `research:`, `task:` or `action:` lines. Absent returns `null` (W1-T105).
 */
export function parseFollowups(text: string): FollowupEntry[] | null {
  return parseHarvestableFollowUps(text);
}

/** Append to `plan/questions.ndjson`. NON-BLOCKING: a write failure returns `false`, never throws. */
export function appendQuestion(repoRoot: string, entry: QuestionEntry): boolean {
  try {
    if (isLiveQuestionStoreRoot(repoRoot) || hasMissingPullRequestIdentity(entry)) return false;
    const dir = join(repoRoot, "plan");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "questions.ndjson"), JSON.stringify(entry) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** An ANSWER line in the QUESTION store, distinguished by carrying `answer` (W3-T5). */
export interface QuestionAnswerEntry {
  ts: string;
  task: string;
  answer: string;
  /** Non-reversible id of the bearer token that submitted the answer — never the raw token (see lib/panel-actions.ts's
   * `bearerTokenId`). */
  origin: string;
  contribution?: unknown;
  answer_id?: string;
  author_login?: string;
  authority?: string;
  /** Issue votes recorded after the fleet switched to a non-voting acknowledgement. */
  reaction_acknowledgement?: "eyes";
  source?: "ledger" | "store";
}

/** Append an operator's ANSWER; NON-BLOCKING, returning `false` on failure (W3-T5). */
export function appendQuestionAnswer(repoRoot: string, entry: QuestionAnswerEntry): boolean {
  try {
    const dir = join(repoRoot, "plan");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "questions.ndjson"), JSON.stringify(entry) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** W1-T12715: the newest ANSWER text the question store holds for `taskId`, or undefined. An unreadable store
 * answers nothing, so a task with needs_input stays held. */
export function taskInputAnswer(repoRoot: string, taskId: string): string | undefined {
  return newestTaskAnswer(questionStoreLines(repoRoot) ?? [], taskId);
}

/** The store's parsed lines; [] when it is absent, undefined when it exists but cannot be read. */
function questionStoreLines(repoRoot: string): unknown[] | undefined {
  let text: string;
  try {
    text = fs.readFileSync(join(repoRoot, "plan", "questions.ndjson"), "utf8");
  } catch (error) {
    // deliberate: an absent or unreadable store answers nothing, the safe side; an unreadable one also takes no copy.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  const lines: unknown[] = [];
  for (const raw of text.split("\n")) {
    try {
      if (raw.trim() !== "") lines.push(JSON.parse(raw));
    } catch {
      continue; // deliberate: a torn or blank line is skipped, as every other reader of this store does.
    }
  }
  return lines;
}

/** W1-T13940: the newest nonblank answer across the store, ledger rows and published lines, copying and publishing what
 * is missing. */
export function taskInputAnswerWithLedger(repoRoot: string, ledgerPath: string): TaskInputAnswer {
  const evidence = sharedAnswerEvidence(ledgerPath);
  return (taskId) => {
    const read = evidence();
    const lines = questionStoreLines(repoRoot);
    const store = answerRecords(lines ?? [], taskId);
    const rows = answerRecords(read.rows(taskId), taskId);
    for (const row of lines === undefined ? [] : rows) {
      // Skipped when the store has its answer_id, or its origin and text (the daemon's own GitHub reply).
      if (!answerHeld(store, row) && appendQuestionAnswer(repoRoot, { ...row, source: "ledger" })) store.push({ ...row, source: "ledger" });
    }
    const published = answerRecords(read.lines, taskId);
    if (read.answersUnreadable === undefined && read.ledgerUnreadable === undefined) publishAnswers(ledgerPath, store.filter((line) => line.source !== "ledger" && !answerHeld(rows, line)), [...published]);
    const row = newestLedgerTaskAnswer(read.rows(taskId), taskId);
    return newestTaskAnswer([...store, ...published, ...(row ? [{ task: taskId, answer: row.answer, ts: row.ts }] : [])], taskId);
  };
}

/** W1-T14172: {@link taskInputAnswerWithLedger} without copy or publish, for serve's main thread. */
export function readTaskInputAnswer(repoRoot: string, ledgerPath: string): TaskInputAnswer {
  const evidence = sharedAnswerEvidence(ledgerPath);
  return (taskId) => {
    const read = evidence();
    const row = newestLedgerTaskAnswer(read.rows(taskId), taskId);
    return newestTaskAnswer([...answerRecords(questionStoreLines(repoRoot) ?? [], taskId), ...answerRecords(read.lines, taskId),
      ...(row ? [{ task: taskId, answer: row.answer, ts: row.ts }] : [])], taskId);
  };
}

/** W1-T12715: the answer to a held task's question, as one cited line for the build prompt's operator notes. */
export function renderTaskInputAnswer(task: Pick<Task, "id" | "needs_input">, answer: string | undefined): string {
  if (task.needs_input === undefined || answer === undefined || answer.trim() === "") return "";
  const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
  return `- Operator answer to "${flat(task.needs_input.question)}": ${flat(answer)} ${citation(`operator#answer@${task.id}`)}`;
}

// ── Mid-run operator answer delivery (W1-T4673) ─────────────────────────────
// Reach the active task's Query.streamInput instead of waiting for the next fix round.

/** The one `Query` method mid-run delivery needs, kept narrow so a test double never shapes the SDK's whole
 * control-request surface. */
interface RunningWorkerHandle {
  streamInput: (stream: AsyncIterable<SDKUserMessage>) => Promise<void>;
}

/** One entry per task id with an OPEN SDK session; {@link spawnWorker} removes it on every exit path. */
const runningWorkers = new Map<string, RunningWorkerHandle>();

/** Register a live session; the returned unregister is identity-checked. */
function registerRunningWorker(taskId: string, handle: RunningWorkerHandle): () => void {
  runningWorkers.set(taskId, handle);
  return () => {
    if (runningWorkers.get(taskId) === handle) runningWorkers.delete(taskId);
  };
}

/** TEST-ONLY: drop every registered handle, so one test's leftover can never pass a later test's "is anything
 * running" check. */
export function __resetRunningWorkersForTest(): void {
  runningWorkers.clear();
}

/** `"no-running-worker"` leaves the fix-round path as the only route. */
export type OperatorAnswerDeliveryOutcome = "delivered" | "no-running-worker";

/**
 * Deliver an answer via `Query.streamInput` at the next turn boundary. Fire-and-forget; a failure is ledgered, never
 * thrown.
 */
export function deliverOperatorAnswerToRunningWorker(
  taskId: string,
  answerText: string,
  opts: {
    ledger?: (event: string, extra?: Record<string, unknown>) => void;
    contributions?: readonly unknown[];
    onSteerSettled?: () => void; // TEST-ONLY: fires once the streamInput call above settles, so a test can await that instead of guessing a tick count.
  } = {},
): OperatorAnswerDeliveryOutcome {
  const handle = runningWorkers.get(taskId);
  if (!handle) return "no-running-worker";
  const ledger = opts.ledger ?? ((message, extra) => console.error(message, extra));
  const contributions = feedbackLineageSnapshot(opts.contributions ?? []);
  const sdkMessage: SDKUserMessage = {
    type: "user",
    message: { role: "user", content: contributions.length
      ? feedbackLineageEnvelope(feedbackLineagePayload(answerText, contributions), "feedback-entry") : answerText },
    parent_tool_use_id: null,
    priority: "next",
  };
  handle
    .streamInput(
      (async function* (): AsyncGenerator<SDKUserMessage> {
        yield sdkMessage;
      })(),
    )
    .catch((err: unknown) => {
      ledger("worker.steer_failed", { task: taskId, reason: err instanceof Error ? err.message : String(err) });
    })
    .finally(() => opts.onSteerSettled?.());
  ledger("worker.steered", { task: taskId, chars: answerText.length });
  return "delivered";
}

// ── Worktree lifecycle (under config.root/worktrees) ──────────────────────

export function worktreesDir(config: Config): string {
  return join(config.root, "worktrees");
}

/** Ad-hoc lane root beside {@link worktreesDir}, so the reaper's scan stays bounded (W1-T2847). */
export function adhocLaneRoot(config: Config): string {
  return join(config.root, "lanes");
}

/**
 * Operator-lane age ceiling, about four long weekends: age is a backstop behind {@link reapStaleWorktrees}'s live
 * checks (W1-T2847). W1-T4065 scales it by free space.
 */
export const ADHOC_LANE_REAP_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

/** Resolve the install root as policy.ts does. Its dependencies exist because `bin/rmd` starts its local tsx. */
function installRootDir(): string {
  return join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
}

/** W1-T14754: read the installed headroom curve; config.root is the state root. */
export function workerHeadroomTiming(nowMs: number, loadCurve?: () => HeadroomPolicy, root: string = installRootDir()): ProviderHeadroomTiming {
  return loadCurve ? providerHeadroomTiming(nowMs, root, loadCurve) : providerHeadroomTiming(nowMs, root);
}

/** W1-T2699: reset the credential.helper list, then set only the socket helper. W1-T6133: a refused pointer throws
 * before any write. */
export function wireCredentialHelperSocket(
  cwd: string,
  socketPath: string,
  writeConfig: (args: string[]) => void = (args) => {
    hostWorktreeGit(cwd, ["config", "--worktree", ...args]);
  },
): void {
  const helperScript = join(installRootDir(), "scripts", "git-credential-socket-helper.mjs");
  writeConfig(["credential.helper", ""]);
  // W1-T2699: credential.useHttpPath supplies owner/repo, so a token is scoped to the repo.
  writeConfig(["credential.useHttpPath", "true"]);
  writeConfig(["--add", "credential.helper", `!node "${helperScript}" "${socketPath}"`]);
}

/** The harness's own checkout is where the daemon's git runs, so per-run wiring there would outlive the run and break
 * its pushes. */
export function sharesHarnessCheckout(cwd: string, harnessCheckout: string): boolean {
  const real = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      // A path that does not exist yet still compares by its resolved form.
      return resolve(path);
    }
  };
  return real(cwd) === real(harnessCheckout);
}

/** Undo {@link wireCredentialHelperSocket} on `cwd` and return the removed helpers. */
export function unwireCredentialHelperSocket(
  cwd: string,
  git: (args: string[]) => string = (args) => hostWorktreeGit(cwd, ["config", "--worktree", ...args]),
): string[] {
  let helpers: string[];
  try {
    helpers = git(["--get-all", "credential.helper"]).replace(/\n$/, "").split("\n");
  } catch {
    // No worktree-scope helper (git exits 1) or an unpinnable checkout: either way there is no wiring to undo.
    return [];
  }
  if (!helpers.some((h) => h.includes("git-credential-socket-helper.mjs"))) return [];
  git(["--unset-all", "credential.helper"]);
  try {
    git(["--unset", "credential.useHttpPath"]);
  } catch {
    // Already absent: the helper list alone was the wiring.
  }
  return helpers;
}

/** W1-T5115: a second spawn on a wired `cwd` skips the reset git refuses. A refused pointer reads NOT wired so the
 * writer surfaces it (W1-T6133). */
export function credentialHelperSocketWired(cwd: string, socketPath: string): boolean {
  const read = (...args: string[]): string => {
    try {
      return hostWorktreeGit(cwd, ["config", "--worktree", ...args]);
    } catch {
      // Unset, unreadable or refused: none is evidence of wiring, and the writer reports the last.
      return "";
    }
  };
  const helpers = read("--get-all", "credential.helper").split("\n");
  return read("--get", "credential.useHttpPath").trim() === "true" && helpers[0] === "" && helpers.some((h) => h.includes(`"${socketPath}"`));
}

/** Prefers the PARENT CLONE's `node_modules`, else this install's, which on the fleet host is the only one. */
export function resolveNodeModulesSource(
  repoDir: string,
  installRoot: string = installRootDir(),
  exists: (p: string) => boolean = existsSync,
): string | undefined {
  return [join(repoDir, "node_modules"), join(installRoot, "node_modules")].find((c) => exists(c));
}

export type NodeModulesLinkOutcome =
  | "linked"
  | "already-present"
  | "no-source"
  | "failed"
  // Linked, but the source lacks the worktree's locked packages.
  | "linked-lockfile-mismatch";

interface SeedPrimeChildFailureReceipt {
  kind: "child_failed";
  exit: number | null;
  signal: string | null;
  code: string | null;
  stderr_tail: string;
  seed_root: string;
  requester: { checkout: string; id?: string };
  recovery: string;
}

type WorktreePrimeReceipt = DependencyGenerationRefusalReceipt | SeedPrimeChildFailureReceipt;
type WorktreeNodeModulesOutcome = NodeModulesLinkOutcome | { outcome: "refused"; receipt: WorktreePrimeReceipt };

/**
 * Thrown by `worktreeAdd` on opt-in when a same-package tree's inputs differ and its set cannot install (W1-T4193,
 * W1-T7813). `reasonClass` `blocked_toolchain` defers without a strike. W1-T14916: also thrown on a `notStarted`
 * result.
 */
export class WorkerNotStartedError extends RmdError {
  constructor(readonly notStarted: NonNullable<WorkerResult["notStarted"]>) {
    super("child_process", 1, `worker not started: ${notStarted}`, { notStarted });
    this.name = "WorkerNotStartedError";
  }
}

/** A subscription-only (frontier) model was pinned or forced onto cash; it waits for a subscription instead. */
export class SubscriptionOnlyRefusedError extends RmdError {
  readonly reasonClass = "blocked_toolchain" as const;
  constructor(readonly requestedModel: string) {
    super(
      "usage",
      GENERIC_EXIT_CODE,
      `'${requestedModel}' is subscription-only (operator ruling 2026-09-24): it never runs on cash or API credits`,
      { requestedModel },
    );
    this.name = "SubscriptionOnlyRefusedError";
  }
}

export class WorktreeNodeModulesRefusedError extends RmdError {
  readonly reasonClass = "blocked_toolchain" as const;
  constructor(
    readonly packageName: string,
    readonly worktreePath: string,
    readonly nodeModulesSource: string | undefined,
    readonly outcome?: "no-source" | "failed" | "refused",
    receipt?: WorktreePrimeReceipt,
  ) {
    const sourceDir = nodeModulesSource ? dirname(nodeModulesSource) : "no source";
    // GENERIC_EXIT_CODE: what a plain `extends Error` already resolved to through exitCodeFor.
    super(
      "git",
      GENERIC_EXIT_CODE,
      receipt
        ? `worktree ${worktreePath} refused before any worker runs: ${receipt.kind === "generation_refused"
          ? receipt.reason : `dependency seed prime child failed (${receipt.code ?? receipt.signal ?? receipt.exit})`}. ${receipt.recovery}`
        : (outcome
        ? `worktree ${worktreePath} refused before any worker runs: node_modules provisioning returned ${outcome} ` +
          `(source: ${nodeModulesSource ?? "none"}). Remedy: refresh the canonical `
        : `worktree ${worktreePath} refused before any worker runs: its package.json/package-lock.json hash differs from ` +
          `${sourceDir}'s, the same package (${packageName}) whose node_modules it would link. Remedy: refresh the canonical `) +
        "checkout (the install root is re-installed on the next freshness restart); never install inside the worktree",
      { packageName, worktreePath, nodeModulesSource, ...(outcome ? { outcome } : {}), ...(receipt ? { receipt } : {}) },
    );
    this.name = "WorktreeNodeModulesRefusedError";
  }
}

/** A directory's `package.json` name: absent file or name is "unnamed"; a file that does not parse is "unreadable". */
type PackageNameRead = { kind: "named"; name: string } | { kind: "unnamed" } | { kind: "unreadable"; error: string };

function readPackageName(dir: string): PackageNameRead {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return { kind: "unnamed" };
  try {
    const name = (JSON.parse(readFileSync(file, "utf8")) as { name?: unknown } | null)?.name;
    return typeof name === "string" ? { kind: "named", name } : { kind: "unnamed" };
  } catch (e) {
    // Distinct from "unnamed": the caller ledgers it rather than reading a broken file as a package-less repo.
    return { kind: "unreadable", error: String((e as Error)?.message ?? e) };
  }
}

/**
 * Pre-link check for differing install inputs (W1-T4193, W1-T7813): reuse or install the locked set, else throw
 * WorktreeNodeModulesRefusedError.
 */
function samePackageNodeModulesSource(repoDir: string, worktreePath: string, deps: WorktreeAddDepsArg): string | undefined {
  const log = deps.log;
  const source = (deps.resolveSource ?? resolveNodeModulesSource)(repoDir);
  if (!source) return undefined;
  const sourceDir = dirname(source);
  const worktreeName = readPackageName(worktreePath);
  const sourceName = readPackageName(sourceDir);
  if (worktreeName.kind === "unreadable" || sourceName.kind === "unreadable") {
    log?.("worktree.node_modules_package_unreadable", {
      worktreePath,
      node_modules_source: source,
      worktree_error: worktreeName.kind === "unreadable" ? worktreeName.error : undefined,
      node_modules_error: sourceName.kind === "unreadable" ? sourceName.error : undefined,
    });
    return undefined;
  }
  if (worktreeName.kind !== "named" || sourceName.kind !== "named") return undefined;
  if (worktreeName.name !== sourceName.name) {
    log?.("worktree.node_modules_cross_package", {
      worktree_package: worktreeName.name,
      worktreePath,
      node_modules_package: sourceName.name,
      node_modules_source: source,
    });
    return undefined;
  }
  if (hashInstallInputs(worktreePath) === linkedInstallInputsHash(source)) return undefined;
  try {
    return installHoldsLockedPackages(worktreePath, source)
      ? undefined
      : provisionDependencyTree(repoDir, worktreePath, worktreeName.name, deps, lockedPackagesHash(worktreePath));
  } catch (e) {
    // The failed install is ledgered by name, then the run is deferred without a strike, as every mismatch was before W1-T7813.
    const stage = (e as { depsStage?: string } | null)?.depsStage ?? "unexpected";
    log?.("deps.install_failed", { package: worktreeName.name, worktreePath, stage, reason: String((e as Error)?.message ?? e), fallback: null });
    throw new WorktreeNodeModulesRefusedError(worktreeName.name, worktreePath, source, "failed");
  }
}

/** {@link installHoldsLockedPackages}, where an unparseable lock proves nothing: a changed package.json script moves the
 * input hash but no package. */
function holdsLockedPackages(worktreePath: string, modules: string): boolean {
  try {
    return installHoldsLockedPackages(worktreePath, modules);
  } catch (error) {
    void error; // unread or torn: the caller's answer stays the mismatch the hashes gave it
    return false;
  }
}

/**
 * INVARIANT: a symlink, never `npm ci`, which once emptied the live daemon's shared `node_modules`. Every outcome is a
 * RETURN VALUE, never a throw (W1-T137).
 */
export function linkWorktreeNodeModules(
  repoDir: string,
  worktreePath: string,
  deps: {
    resolveSource?: (repoDir: string) => string | undefined;
    /** Pin the selected install outside private intermediate aliases before a worker's deny-read policy applies. */
    realpath?: (path: string) => string;
    /** `lstat`, not `stat`, so a BROKEN symlink still counts as taken. */
    lstat?: (p: string) => unknown;
    symlink?: (target: string, path: string) => void;
    /** Share package.json and package-lock.json hashing with ensureInstallFresh to prevent drift (W1-T2777). */
    hashInstallInputs?: (dir: string) => string;
    /** Defaults to console.error. Name both the worktree source and node_modules so callers need not reconstruct either. */
    warn?: (message: string) => void;
  } = {},
): NodeModulesLinkOutcome {
  const dest = join(worktreePath, "node_modules");
  try {
    (deps.lstat ?? lstatSync)(dest);
    return "already-present";
  } catch {
    /* destination is free — fall through and link */
  }
  const source = (deps.resolveSource ?? resolveNodeModulesSource)(repoDir);
  if (!source) return "no-source";
  let physicalSource: string;
  try {
    // Link the resolved install directly, never widening the worker's access to state/.
    physicalSource = (deps.realpath ?? realpathSync)(source);
    (deps.symlink ?? ((t: string, p: string) => symlinkSync(t, p, "dir")))(physicalSource, dest);
  } catch {
    // Nothing was linked, so no lockfile compare is meaningful (W1-T2777).
    return "failed";
  }
  // Compare at link time, since hash inputs live beside the physical node_modules (W1-T2777).
  const hashFn = deps.hashInstallInputs ?? ((d: string) => hashInstallInputs(d));
  const nmSourceDir = dirname(physicalSource);
  let mismatch = false;
  try {
    // A missing file hashes as empty on both sides, which is the safe MATCH.
    mismatch = hashFn(worktreePath) !== hashFn(nmSourceDir) && !holdsLockedPackages(worktreePath, physicalSource);
  } catch {
    // A throwing hash fake violates the non-throwing contract; preserve "cannot tell", never invent a mismatch.
    mismatch = false;
  }
  if (mismatch) {
    (deps.warn ?? ((m: string) => console.error(m)))(
      `node_modules lockfile mismatch: worktree ${worktreePath} was cut from origin/main HEAD but its ` +
        `node_modules is symlinked from ${nmSourceDir} whose package.json/package-lock.json hash differs — ` +
        "a worker may see 'Cannot find module' or a resolved version its own diff never asked for " +
        "(best-effort — see linkWorktreeNodeModules and recordCanonicalCheckoutDrift)",
    );
    return "linked-lockfile-mismatch";
  }
  return "linked";
}

/** Enabled accounts give new checkouts private workspaces and caches backed by a durable generation. */
export async function provisionWorktreeNodeModules(
  repoDir: string,
  worktreePath: string,
  deps: NonNullable<Parameters<typeof linkWorktreeNodeModules>[2]> & {
    execPrime?: typeof execFileRouted;
    requester?: string;
  } = {},
): Promise<WorktreeNodeModulesOutcome> {
  const root = configuredDependencySeedRoot();
  // The seed store reads npm's lockfile only; a pnpm checkout links the tree provisionDependencyTree made for it (W1-T17911).
  if (!root || existsSync(join(worktreePath, "pnpm-lock.yaml"))) return linkWorktreeNodeModules(repoDir, worktreePath, deps);
  // Package-less worktrees have no dependency inputs to prime.
  if (!existsSync(join(worktreePath, "package.json")) && !existsSync(join(worktreePath, "package-lock.json"))) {
    (deps.warn ?? console.error)(`dependency seed provisioning refused: no dependency inputs in ${worktreePath}`);
    return "failed";
  }
  const source = (deps.resolveSource ?? resolveNodeModulesSource)(repoDir);
  const requester = { checkout: worktreePath, ...(deps.requester === undefined ? {} : { id: deps.requester }) };
  let output: { stdout: string; stderr: string } | undefined;
  try {
    // Seed identity, locking, copying and npm run in a bounded child, never on the daemon's event loop.
    const args = ["--experimental-strip-types", fileURLToPath(new URL("../../scripts/dependency-seeds.mjs", import.meta.url)),
      "prime", worktreePath, "--root", root, ...(source ? ["--source", dirname(source)] : []),
      ...(deps.requester === undefined ? [] : ["--requester", deps.requester])];
    output = await (deps.execPrime ?? execFileRouted)(process.execPath, args, {
      cwd: worktreePath, env: seedPrimeChildEnv(), encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL",
    });
    const result = JSON.parse(output.stdout) as Partial<DependencySeedResult> | null;
    if (result?.status === "present") return "already-present";
    if (result?.status === "materialized" && typeof result.key === "string" && typeof result.seed === "string" &&
        typeof result.installed === "boolean" && ["apfs-clone", "readonly-links", "private-copy"].includes(result.method ?? "")) return "linked";
    throw new Error("invalid dependency seed prime result");
  } catch (error) {
    const child = error as { stderr?: unknown; code?: string | number; childExitCode?: number | null; signal?: string };
    const stderr = String(child.stderr ?? output?.stderr ?? "");
    const receipt = primeRefusalReceipt(stderr);
    if (receipt) return { outcome: "refused", receipt };
    return { outcome: "refused", receipt: {
      kind: "child_failed",
      exit: output ? 0 : typeof child.code === "number" ? child.code : child.childExitCode ?? null,
      signal: child.signal ?? null,
      code: output ? "INVALID_PRIME_RESULT" : typeof child.code === "string" ? child.code : stderr.match(/\bERR_[A-Z0-9_]+\b/)?.[0] ?? null,
      stderr_tail: stderr.trimEnd().slice(-4096),
      seed_root: root,
      requester,
      recovery: SEED_PRIME_RECOVERY,
    } };
  }
}

/** W1-T4260: BACKSTOP bound on a satellite `npm ci`, SIGKILL on expiry, 120 s like `ensureDeps` since it blocks every
 * lane. */
export const DEPS_INSTALL_TIMEOUT_MS = 120_000;
/** A lock older than this has no live holder, as `npm ci` is killed at {@link DEPS_INSTALL_TIMEOUT_MS}. */
export const DEPS_LOCK_STALE_MS = DEPS_INSTALL_TIMEOUT_MS + 60_000;
/** BACKSTOP wait on another holder's lock, SHORTER than {@link DEPS_LOCK_STALE_MS}. */
export const DEPS_LOCK_WAIT_MS = DEPS_INSTALL_TIMEOUT_MS + 30_000;
const DEPS_LOCK_POLL_MS = 1_000;

/** Bytes of regular files under `dir`, not following links, so a later task can bound the store (W1-T4260). */
export function dependencyTreeBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop()!;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) total += lstatSync(p).size;
    }
  }
  return total;
}

type WorktreeAddDepsArg = NonNullable<Parameters<typeof worktreeAdd>[4]>;

/** Throw a NAMED provisioning failure; every stage falls back to the install-root link. */
function failDeps(stage: string, reason: string): never {
  throw Object.assign(new Error(reason), { depsStage: stage });
}

/** The package-name path segment: a scope's `/` flattens to `_`, and a name that is only dots never becomes a path. */
function depsPackageSegment(name: string): string {
  const seg = name.replace(/[^A-Za-z0-9._-]/g, "_");
  if (/^\.*$/.test(seg)) failDeps("unsafe_package_name", `package name ${JSON.stringify(name)} is not a safe path segment`);
  return seg;
}

/** `<config.root>/deps`, two levels above `repoDir`; an explicit root wins. */
function depsRootFor(repoDir: string, explicit: string | undefined): string {
  if (explicit !== undefined) return explicit;
  const reposDir = dirname(repoDir);
  if (reposDir.split(sep).pop() !== "repos") failDeps("no_deps_root", `${repoDir} is not under <config.root>/repos`);
  return join(dirname(reposDir), "deps");
}

/** The already-installed package set for `treeRoot`'s lock, or undefined; it never installs. */
export function storedDependencyTree(depsRoot: string, treeRoot: string, nowMs: number): string | undefined {
  const name = readPackageName(treeRoot);
  if (name.kind !== "named") return undefined;
  const tree = join(depsRoot, depsPackageSegment(name.name), lockedPackagesHash(treeRoot));
  const modules = join(tree, "node_modules");
  if (!existsSync(modules) || !installHoldsLockedPackages(treeRoot, modules)) return undefined;
  stampDependencyTreeUse(tree, nowMs);
  return modules;
}

/** Take the lock or return "reuse", reclaiming one older than {@link DEPS_LOCK_STALE_MS}. */
function acquireDepsLock(
  lockPath: string,
  treeNm: string,
  opts: WorktreeAddDepsArg,
  clock: Clock,
  sleep: (ms: number) => void,
): "locked" | "reuse" {
  const now = () => clock.now();
  const start = now();
  for (;;) {
    try {
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      return "locked";
    } catch (e) {
      // EEXIST on a lock that is really there is contention, handled below; anything else is a named "lock" failure.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || !existsSync(lockPath)) {
        failDeps("lock", String((e as Error).message));
      }
    }
    if (existsSync(treeNm)) return "reuse";
    // Absent here means the holder released between our open and this stat: retry the open at once.
    const mtimeMs = statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs;
    if (mtimeMs === undefined) continue;
    if (now() - mtimeMs > DEPS_LOCK_STALE_MS) {
      rmSync(lockPath, { force: true });
      opts.log?.("deps.lock_reclaimed", { lock: lockPath, hash: dirname(treeNm).split(sep).pop(), age_ms: now() - mtimeMs });
      continue;
    }
    if (now() - start >= DEPS_LOCK_WAIT_MS) failDeps("lock_timeout", `${lockPath} held for over ${DEPS_LOCK_WAIT_MS} ms`);
    sleep(DEPS_LOCK_POLL_MS);
  }
}

/** W1-T4260: the only variables a satellite install sees, keeping daemon tokens from lifecycle scripts. */
const DEPS_INSTALL_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR", "TMP", "TEMP",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
]);

export function dependencyInstallEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => DEPS_INSTALL_ENV_KEYS.has(k) || /^npm_config_/i.test(k)));
}

function defaultInstallDependencies(dir: string, timeoutMs: number): void {
  const tool = resolveInstallTool(dir);
  if (tool.kind === "refused") failDeps(tool.stage, tool.reason);
  const { command, args, env } = installCommand(tool, dependencyInstallEnv(process.env), { npmArgs: ["ci", "--no-audit", "--no-fund"], proof: false });
  try {
    execFileSync(command, args, { cwd: dir, stdio: "pipe", timeout: timeoutMs, killSignal: "SIGKILL", env });
  } catch (error) {
    throw installToolError(tool, error);
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** W1-T7813: npm skips workspace links when installing from package files alone, so link each to `repoDir`, plain paths
 * only. */
function linkWorkspacePackages(repoDir: string, setDir: string): void {
  const lock = join(setDir, "package-lock.json");
  if (!existsSync(lock)) return;
  const packages = (JSON.parse(readFileSync(lock, "utf8")) as { packages?: Record<string, { link?: boolean; resolved?: string } | undefined> }).packages ?? {};
  for (const [path, entry] of Object.entries(packages)) {
    if (entry === undefined || entry.link !== true || !/^node_modules\/(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(path)) continue;
    if (!entry.resolved || entry.resolved.includes("*") || !isSafeWorkspaceGlob(entry.resolved)) continue;
    const dest = join(setDir, path);
    if (lstatSync(dest, { throwIfNoEntry: false })) continue;
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(join(repoDir, entry.resolved), dest, "dir");
  }
}

/**
 * Install or reuse `<depsRoot>/<package>/<hash>/node_modules` via a temp dir, exclusive lock and rename. Throws {@link
 * DepsProvisionFailure}.
 */
function provisionDependencyTree(repoDir: string, worktreePath: string, packageName: string, opts: WorktreeAddDepsArg,
  hash = hashInstallInputs(worktreePath)): string {
  const clock = opts.clock ?? systemClock;
  const now = () => clock.now();
  const segment = depsPackageSegment(packageName);
  const pkgDir = join(depsRootFor(repoDir, opts.depsRoot), segment);
  const tree = join(pkgDir, hash);
  const treeNm = join(tree, "node_modules");
  const reused = (): string => {
    opts.log?.("deps.reused", { package: packageName, hash, node_modules: treeNm });
    stampDependencyTreeUse(tree, now());
    // W1-T16223: a lockfile that never changes never installs, so a reuse retires the package's older trees too.
    retireUnlinkedDependencyTreesAfterReuse(pkgDir, packageName, hash, {
      clock, bytes: dependencyTreeBytes, log: (step, fields) => opts.log?.(step, fields),
    });
    return treeNm;
  };
  if (existsSync(treeNm)) return reused();
  const tool = resolveInstallTool(worktreePath);
  if (tool.kind === "refused") failDeps(tool.stage, tool.reason);
  const lockPath = join(pkgDir, `${hash}.lock`);
  if (acquireDepsLock(lockPath, treeNm, opts, clock, opts.sleepMs ?? sleepSync) === "reuse") return reused();
  const tmp = join(pkgDir, `.tmp-${hash}-${process.pid}-${randomUUID()}`);
  let stage = "install";
  try {
    if (existsSync(treeNm)) return reused();
    const started = now();
    mkdirSync(tmp);
    for (const f of tool.inputs) {
      if (existsSync(join(worktreePath, f))) writeFileSync(join(tmp, f), readFileSync(join(worktreePath, f)));
    }
    (opts.installDependencies ?? defaultInstallDependencies)(tmp, DEPS_INSTALL_TIMEOUT_MS);
    // An empty dependency set is a real, empty tree: `npm ci` then creates no node_modules at all (measured, npm 10.9).
    mkdirSync(join(tmp, "node_modules"), { recursive: true });
    stage = "workspace_links";
    linkWorkspacePackages(repoDir, tmp);
    stage = "rename";
    (opts.renameDir ?? renameSync)(tmp, tree);
    opts.log?.("deps.installed", {
      package: packageName,
      hash,
      node_modules: treeNm,
      duration_ms: now() - started,
      timeout_ms: DEPS_INSTALL_TIMEOUT_MS,
      tree_count: readdirSync(pkgDir).filter((n) => !n.startsWith(".") && !n.endsWith(".lock")).length,
      size_bytes: dependencyTreeBytes(treeNm),
    });
    // W1-T15920: a new install is when a package's older trees can go; see dependency-tree-retire.ts.
    retireUnlinkedDependencyTrees(pkgDir, packageName, hash, {
      clock, bytes: dependencyTreeBytes, log: (step, fields) => opts.log?.(step, fields),
    });
    return treeNm;
  } catch (e) {
    // A rename that lost to a finished tree of the SAME hash is a reuse, not a failure: the tree is exactly the one we built.
    if (stage === "rename" && existsSync(treeNm)) return reused();
    failDeps(stage, String((e as Error)?.message ?? e));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(lockPath, { force: true });
  }
}

/** Return the provisioned tree for a cross-package worktree, or preserve the existing source. */
function satelliteNodeModulesSource(repoDir: string, worktreePath: string, opts: WorktreeAddDepsArg): string | undefined {
  const source = (opts.resolveSource ?? resolveNodeModulesSource)(repoDir);
  if (!source || source === join(repoDir, "node_modules")) return undefined;
  const worktreeName = readPackageName(worktreePath);
  const sourceName = readPackageName(dirname(source));
  if (worktreeName.kind !== "named" || sourceName.kind !== "named" || worktreeName.name === sourceName.name) return undefined;
  try {
    return provisionDependencyTree(repoDir, worktreePath, worktreeName.name, opts);
  } catch (e) {
    const stage = (e as { depsStage?: string } | null)?.depsStage ?? "unexpected";
    const reason = String((e as Error)?.message ?? e);
    opts.log?.("deps.install_failed", { package: worktreeName.name, worktreePath, stage, reason, fallback: source });
    if (!opts.refuseSamePackageLockfileMismatch) {
      opts.log?.("worktree.node_modules_cross_package", {
        worktree_package: worktreeName.name,
        worktreePath,
        node_modules_package: sourceName.name,
        node_modules_source: source,
      });
    }
    return undefined;
  }
}

export function linkWorktreeToolchain(
  repoDir: string,
  worktreePath: string,
  deps: Pick<WorktreeAddDepsArg, "resolveSource" | "depsRoot" | "installDependencies" | "renameDir" | "clock" | "sleepMs" | "log" | "warn"> = {},
): NodeModulesLinkOutcome {
  const source = satelliteNodeModulesSource(repoDir, worktreePath, deps);
  return linkWorktreeNodeModules(repoDir, worktreePath, source ? { ...deps, resolveSource: () => source } : deps);
}

/** W1-T10752: `failed` names the stage and the link left in place, always ledgered. */
export type ReprovisionOutcome =
  | { kind: "unchanged"; hash: string }
  | { kind: "reprovisioned"; fromHash: string; toHash: string; nodeModules: string }
  | { kind: "failed"; fromHash: string; toHash: string; stage: string; reason: string };

/** W1-T10752: reprovision after lockfile changes, since an old tree fails Vitest pin proofs. Never install into the
 * worktree; failure keeps the old link. */
export function reprovisionWorktreeDependencies(
  repoDir: string,
  worktreePath: string,
  reason: string,
  opts: WorktreeAddDepsArg = {},
): ReprovisionOutcome {
  const dest = join(worktreePath, "node_modules");
  const toHash = hashInstallInputs(worktreePath);
  const linked = lstatSync(dest, { throwIfNoEntry: false });
  const fromHash = linked ? linkedInstallInputsHash(dest) : "";
  if (fromHash === toHash) return { kind: "unchanged", hash: toHash };
  const name = readPackageName(worktreePath);
  const failure = (stage: string, why: string): ReprovisionOutcome => ({ kind: "failed", fromHash, toHash, stage, reason: why });
  /** The same `deps.install_failed` row the add path writes, naming the link that stays in place. */
  const failedRow = (stage: string, why: string): Record<string, unknown> => ({ package: name.kind === "named" ? name.name : undefined,
    worktreePath, stage, reason: why, fallback: linked ? dest : null, reprovision: reason, from_hash: fromHash, to_hash: toHash });
  if (name.kind !== "named") {
    const why = name.kind === "unreadable" ? name.error : "package.json names no package";
    opts.log?.("deps.install_failed", failedRow("package_name", why));
    return failure("package_name", why);
  }
  if (linked && !linked.isSymbolicLink()) {
    const why = `${dest} is a real directory; refusing to replace it`;
    opts.log?.("deps.install_failed", failedRow("not_a_link", why));
    return failure("not_a_link", why);
  }
  let tree: string;
  try {
    tree = realpathSync(provisionDependencyTree(repoDir, worktreePath, name.name, opts));
  } catch (e) {
    // The provisioning failure is ledgered as deps.install_failed and returned as kind "failed"; the old link stays.
    const stage = (e as { depsStage?: string } | null)?.depsStage ?? "unexpected";
    const why = String((e as Error)?.message ?? e);
    opts.log?.("deps.install_failed", failedRow(stage, why));
    return failure(stage, why);
  }
  try {
    if (linked) unlinkSync(dest);
    symlinkSync(tree, dest, "dir");
  } catch (e) {
    // A relink that could not complete is ledgered as deps.install_failed and returned as kind "failed".
    const why = String((e as Error)?.message ?? e);
    opts.log?.("deps.install_failed", failedRow("relink", why));
    return failure("relink", why);
  }
  opts.log?.("deps.reprovisioned", { package: name.name, worktreePath, from_hash: fromHash, to_hash: toHash, reason, node_modules: tree });
  return { kind: "reprovisioned", fromHash, toHash, nodeModules: tree };
}

/** W1-T18437: a tree at origin/main may need newer packages than the daemon's; it gets a set keyed by its own lock, else
 * is refused. */
export function matchTreePackages(repoDir: string, worktreePath: string, opts: () => WorktreeAddDepsArg): void {
  const foreign = foreignPackage(worktreePath);
  if (foreign === undefined) return;
  const outcome = reprovisionWorktreeDependencies(repoDir, worktreePath, `fresh origin/main tree: ${foreign}`, opts());
  if (outcome.kind === "failed") {
    throw new Error(`${worktreePath}: ${foreign}, and its own set could not be installed (${outcome.stage}): ${outcome.reason}`);
  }
}

/** Accept relative workspace paths or one trailing `*` segment; untrusted package.json can cause only one readdir
 * (W1-T4003). */
export function isSafeWorkspaceGlob(glob: string): boolean {
  if (typeof glob !== "string" || glob.length === 0) return false;
  if (glob.startsWith("/") || glob.startsWith("~")) return false;
  const segments = glob.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;
  const wildcardSegments = segments.filter((s) => s.includes("*"));
  if (wildcardSegments.length === 0) return true;
  // Exactly one bare `*`, and it must be LAST.
  return wildcardSegments.length === 1 && segments[segments.length - 1] === "*";
}

/** Subdirectory names directly inside `p`, or `[]` if absent or unreadable. */
function listWorkspaceChildDirs(p: string): string[] {
  try {
    return readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    // Absent, not a plain file, or unreadable -- all three degrade to "no matches", the documented contract above.
    return [];
  }
}

/** The raw `package.json#workspaces` entries, so a parse failure degrades to `[]` in one place (W1-T4003). */
function readRawWorkspaceGlobs(repoDir: string, readManifest: (p: string) => string): string[] {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readManifest(join(repoDir, "package.json")));
  } catch {
    // Absent, unreadable, or not valid JSON -- best-effort degrades to "no declared workspaces" rather than throwing.
    return [];
  }
  const raw = (manifest as { workspaces?: unknown } | null)?.workspaces;
  return Array.isArray(raw) ? raw.filter((g): g is string => typeof g === "string") : [];
}

/** Split declared globs into `safe` (expanded, sorted) and `unsafe` raw strings, which are never read. */
type WorkspaceGlobOptions = {
  readManifest?: (p: string) => string;
  listDirs?: (p: string) => string[];
};

function resolveWorkspaceGlobs(repoDir: string, deps: WorkspaceGlobOptions = {}): { safe: string[]; unsafe: string[] } {
  const readManifest = deps.readManifest ?? ((p: string) => readFileSync(p, "utf8"));
  const listDirs = deps.listDirs ?? listWorkspaceChildDirs;
  const globs = readRawWorkspaceGlobs(repoDir, readManifest);
  const safe = new Set<string>();
  const unsafe: string[] = [];
  for (const glob of globs) {
    if (!isSafeWorkspaceGlob(glob)) {
      unsafe.push(glob);
      continue;
    }
    if (glob.endsWith("/*")) {
      const parent = glob.slice(0, -"/*".length);
      for (const name of listDirs(join(repoDir, parent))) safe.add(`${parent}/${name}`);
    } else {
      safe.add(glob);
    }
  }
  return { safe: [...safe].sort(), unsafe };
}

/** Expand declared workspaces one level through isSafeWorkspaceGlob (W1-T4003). */
export function deriveWorkspacePaths(
  repoDir: string,
  deps: WorkspaceGlobOptions = {},
): string[] {
  return resolveWorkspaceGlobs(repoDir, deps).safe;
}

export type WorkspaceNodeModulesOutcome =
  | "linked"
  // A workspace that hoists everything: a named SKIP, not incomplete.
  | "no-source"
  // Destination occupied or unverifiable: leave it and report incomplete.
  | "occupied"
  | "failed"
  // Refused by {@link isSafeWorkspaceGlob}; `workspace` is the RAW string.
  | "unsafe-path";

export interface WorkspaceNodeModulesResult {
  workspace: string;
  outcome: WorkspaceNodeModulesOutcome;
}

type WorkspaceNodeModulesOptions = WorkspaceGlobOptions & {
  exists?: (p: string) => boolean;
  /** Throws `ENOENT` when the path is absent; other errors mean its state is unknown. */
  lstat?: (p: string) => unknown;
  symlink?: (target: string, path: string) => void;
};

/** `"no-source"` is a complete outcome; the other non-linked ones mean incomplete (W1-T4003). */
export function workspaceNodeModulesIncomplete(results: WorkspaceNodeModulesResult[]): boolean {
  return results.some((r) => r.outcome !== "linked" && r.outcome !== "no-source");
}

/**
 * Link nested workspace node_modules alongside the root link, which misses packages npm kept per app (W1-T4003,
 * W1-T2312).
 */
export function linkWorkspaceNodeModules(
  repoDir: string,
  worktreePath: string,
  deps: WorkspaceNodeModulesOptions = {},
): WorkspaceNodeModulesResult[] {
  const exists = deps.exists ?? existsSync;
  const lstat = deps.lstat ?? lstatSync;
  const symlink = deps.symlink ?? ((t: string, p: string) => symlinkSync(t, p, "dir"));
  const { safe, unsafe } = resolveWorkspaceGlobs(repoDir, { readManifest: deps.readManifest, listDirs: deps.listDirs });
  const results: WorkspaceNodeModulesResult[] = unsafe.map((workspace) => ({
    workspace,
    outcome: "unsafe-path" as const,
  }));
  for (const workspace of safe) {
    const sourceWorkspaceDir = join(repoDir, workspace);
    const worktreeWorkspaceDir = join(worktreePath, workspace);
    // A declared workspace absent from either side produces no outcome.
    if (!exists(sourceWorkspaceDir) || !exists(worktreeWorkspaceDir)) continue;
    const sourceNodeModules = join(sourceWorkspaceDir, "node_modules");
    if (!exists(sourceNodeModules)) {
      results.push({ workspace, outcome: "no-source" });
      continue;
    }
    const dest = join(worktreeWorkspaceDir, "node_modules");
    let destTaken = true;
    try {
      lstat(dest);
    } catch (e) {
      // Only ENOENT proves the destination free.
      destTaken = (e as NodeJS.ErrnoException)?.code !== "ENOENT";
    }
    if (destTaken) {
      results.push({ workspace, outcome: "occupied" });
      continue;
    }
    try {
      symlink(sourceNodeModules, dest);
      results.push({ workspace, outcome: "linked" });
    } catch {
      // Symlink attempt threw (e.g. EPERM) -- best-effort by contract, so this is a named outcome, never a throw.
      results.push({ workspace, outcome: "failed" });
    }
  }
  return results;
}

/** Ignore the link via the common dir's info/exclude; git ignores a linked worktree's own exclude (W1-T142). */
export function excludeNodeModulesFromGit(
  worktreePath: string,
  deps: {
    commonDir?: (worktreePath: string) => string;
    read?: (p: string) => string;
    write?: (p: string, body: string) => void;
    mkdir?: (p: string) => void;
  } = {},
  entry = "node_modules",
): "added" | "already-excluded" | "failed" {
  try {
    const commonDir =
      deps.commonDir ??
      // W1-T6122: through the leaf, so a rewritten `.git` pointer cannot aim this write elsewhere.
      ((wt: string) => hostWorktreeGit(wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    const infoDir = join(commonDir(worktreePath), "info");
    const excludeFile = join(infoDir, "exclude");
    let body = "";
    try {
      body = (deps.read ?? ((p: string) => readFileSync(p, "utf8")))(excludeFile);
    } catch {
      /* no exclude file yet — created below */
    }
    if (body.split("\n").some((line) => line.trim() === entry)) return "already-excluded";
    (deps.mkdir ?? ((p: string) => mkdirSync(p, { recursive: true })))(infoDir);
    (deps.write ?? ((p: string, b: string) => writeFileSync(p, b)))(
      excludeFile,
      `${body}${body === "" || body.endsWith("\n") ? "" : "\n"}${entry}\n`,
    );
    return "added";
  } catch {
    return "failed";
  }
}

/** A stale base is reported to run-task.ts as blocked_stale_base: “behind” (W1-T405). */
export class WorktreeBaseStaleError extends Error {
  constructor(
    public readonly base: string,
    public readonly remoteHead: string,
    public readonly ref: string,
    /** Commit distance `base..remoteHead` from local objects; "unknown" when the remote head is absent (W1-T2621). */
    public readonly behind: number | "unknown" = "unknown",
  ) {
    super(
      `worktree base ${base} is BEHIND ${ref}'s remote head ${remoteHead} — the base is stale ` +
        "— refusing before any worker runs",
    );
    this.name = "WorktreeBaseStaleError";
  }
}

export async function measurePrBaseDistance(
  headSha: string | undefined,
  readBaseSha: () => string | Promise<string>,
  countBehind: (headSha: string, baseSha: string) => number | Promise<number>,
): Promise<{ behind: number; base_sha: string; head_sha: string } |
  { error: string; base_sha: string | undefined; head_sha: string | undefined }> {
  let baseSha: string | undefined;
  try {
    if (!headSha) throw new Error("Could not resolve PR head");
    baseSha = await readBaseSha();
    const behind = await countBehind(headSha, baseSha);
    if (!Number.isSafeInteger(behind) || behind < 0) throw new Error("Invalid git rev-list count");
    return { behind, base_sha: baseSha, head_sha: headSha };
  } catch (error) {
    return { error: String(error), base_sha: baseSha, head_sha: headSha };
  }
}

export async function recordPrBaseDistance(
  pr: { pr_url: string; branch: string; head_sha?: string },
  readBaseSha: () => string | Promise<string>,
  countBehind: (headSha: string, baseSha: string) => number | Promise<number>,
  log: (step: string, fields: Record<string, unknown>) => void,
): Promise<void> {
  const distance = await measurePrBaseDistance(pr.head_sha, readBaseSha, countBehind);
  if ("error" in distance) log("pr.base_unmeasured", { ...pr, ...distance });
  else log("pr.base_behind", { ...pr, ...distance });
}

export async function recordLocalPrBaseDistance(
  worktreePath: string,
  pr: Parameters<typeof recordPrBaseDistance>[0],
  log: Parameters<typeof recordPrBaseDistance>[3],
): Promise<void> {
  const gitOptions = { env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }, timeout: 2_000, killSignal: "SIGKILL" as const };
  await recordPrBaseDistance(
    pr,
    async () => (await hostWorktreeGitAsync(worktreePath, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], gitOptions)).trim(),
    async (head, base) => Number.parseInt(await hostWorktreeGitAsync(worktreePath, ["rev-list", "--count", `${head}..${base}`], gitOptions), 10),
    log,
  );
}

/**
 * Read the remote independently of the fetch and throw {@link WorktreeBaseStaleError} on mismatch; unreadable only
 * warns and ledgers `worktree.base_uncheckable` (W1-T405, W1-T2621).
 */
export function assertWorktreeBaseCurrent(
  base: string,
  ref: string,
  deps: {
    readRemoteHead: () => string;
    warn?: (message: string) => void;
    /** The run's ledger logger — see this function's `worktree.base_uncheckable` note. Absent means no ledger line, exactly as
     * before the option existed (W1-T2621). */
    log?: (step: string, extra?: Record<string, unknown>) => void;
    /** Commit distance, asked ONLY on the stale branch; default "unknown" (W1-T2621). */
    countBehind?: (base: string, remoteHead: string) => number | "unknown";
  },
): { remoteHead: string; behind: number | "unknown" } {
  let remoteHead: string;
  try {
    remoteHead = deps.readRemoteHead();
  } catch (e) {
    const errorMessage = String((e as Error)?.message ?? e);
    (deps.warn ?? ((m: string) => console.error(m)))(
      `worktree base currency: remote head for ${ref} could not be read ` +
        `(${errorMessage}) — proceeding without the check rather than ` +
        "refusing on an unmeasurable condition",
    );
    deps.log?.("worktree.base_uncheckable", { ref, base, error: errorMessage });
    return { remoteHead: "unreadable", behind: "unknown" };
  }
  if (remoteHead !== base) {
    const behind = (deps.countBehind ?? (() => "unknown" as const))(base, remoteHead);
    throw new WorktreeBaseStaleError(base, remoteHead, ref, behind);
  }
  return { remoteHead, behind: 0 };
}

/** BACKSTOP: three consecutive unreadable remote_head rows expose persistent degradation (W1-T2626, W1-T1266). */
export const WORKTREE_BASE_UNCHECKABLE_STREAK_BOUND = 3;

/** {@link detectWorktreeBaseUncheckableStreak}'s verdict. */
export interface WorktreeBaseUncheckableStreakVerdict {
  /** true once the CURRENT run of consecutive unreadable outcomes reaches the threshold. */
  degraded: boolean;
  /** Length of the CURRENT run (0 when the newest `worktree.add` line was itself readable). */
  consecutiveUnreadable: number;
  /** `ts` of the newest unreadable line in the run, so a caller can name how long it has run. */
  newestTs?: string;
  /** `ts` of the oldest unreadable line in the run. */
  oldestTs?: string;
}

/** Count the current run of unreadable remote_head rows; a readable head resets it (W1-T2626). */
export function detectWorktreeBaseUncheckableStreak(
  lines: ReadonlyArray<Record<string, unknown>>,
  threshold: number = WORKTREE_BASE_UNCHECKABLE_STREAK_BOUND,
): WorktreeBaseUncheckableStreakVerdict {
  const run: Record<string, unknown>[] = [];
  for (const l of lines) {
    if (l.step !== "worktree.add") continue;
    if (l.remote_head === "unreadable") run.push(l);
    else run.length = 0;
  }
  if (run.length === 0) return { degraded: false, consecutiveUnreadable: 0 };
  const newest = run[run.length - 1];
  const oldest = run[0];
  return {
    degraded: run.length >= threshold,
    consecutiveUnreadable: run.length,
    newestTs: typeof newest?.ts === "string" ? newest.ts : undefined,
    oldestTs: typeof oldest?.ts === "string" ? oldest.ts : undefined,
  };
}

/** Result of {@link measureCanonicalCheckoutDrift}: how far the canonical checkout's `HEAD` sits behind the `origin/<ref>` a
 * worktree was just cut from. */
export type CanonicalCheckoutDriftResult =
  | { status: "current" }
  | { status: "behind"; commits: number }
  | { status: "unknown"; reason: string };

/** Real (non-test) local read: commits reachable from `origin/<ref>` but not `HEAD`, i.e. how far `repoDir`'s checked-out
 * branch is behind. No fetch of its own — see the doc on {@link measureCanonicalCheckoutDrift} for why none is needed here. */
function defaultRevListCanonicalBehind(repoDir: string, ref: string): string {
  return execFileSync("git", ["-C", repoDir, "rev-list", "--count", `HEAD..origin/${ref}`], {
    encoding: "utf8",
  });
}

/** Checkout drift at dependency-link time (W1-T2618); unreadable is "unknown". No install, which once emptied shared
 * node_modules. */
export function measureCanonicalCheckoutDrift(
  repoDir: string,
  ref: string,
  deps: {
    /** Raw `rev-list --count` of `HEAD..origin/<ref>`, no fetch; injectable. */
    revListCount?: (repoDir: string, ref: string) => string;
  } = {},
): CanonicalCheckoutDriftResult {
  let raw: string;
  try {
    raw = (deps.revListCount ?? defaultRevListCanonicalBehind)(repoDir, ref);
  } catch (e) {
    return { status: "unknown", reason: String((e as Error)?.message ?? e) };
  }
  const commits = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(commits) || commits < 0) {
    return { status: "unknown", reason: `unparseable rev-list --count output: ${JSON.stringify(raw)}` };
  }
  return commits === 0 ? { status: "current" } : { status: "behind", commits };
}

/** Warn when the checkout is behind; NEVER THROWS. */
export function recordCanonicalCheckoutDrift(
  repoDir: string,
  ref: string,
  deps: {
    measure?: (repoDir: string, ref: string) => CanonicalCheckoutDriftResult;
    warn?: (message: string) => void;
    /** Where a fresh worktree's `node_modules` ACTUALLY resolves from — {@link resolveNodeModulesSource}, the same
     * primitive {@link linkWorktreeNodeModules} links with, so the two can never disagree about provenance. */
    resolveSource?: (repoDir: string) => string | undefined;
  } = {},
): CanonicalCheckoutDriftResult {
  const result = (deps.measure ?? measureCanonicalCheckoutDrift)(repoDir, ref);
  if (result.status === "behind") {
    // The fleet uses the install-root fallback, so naming this clone would report a false fault.
    const source = (deps.resolveSource ?? resolveNodeModulesSource)(repoDir);
    const inThisClone = source !== undefined && source === join(repoDir, "node_modules");
    (deps.warn ?? ((m: string) => console.error(m)))(
      `canonical checkout drift: ${repoDir} is ${result.commits} commit(s) behind origin/${ref} — ` +
        (inThisClone
          ? "the node_modules just symlinked into this worktree comes from that stale tree; "
          : `this worktree's node_modules comes from ${source ?? "no resolvable source"}, not from that stale tree, ` +
            "so the distance does not reach its dependencies; ") +
        "proceeding anyway (best-effort — see linkWorktreeNodeModules)",
    );
  }
  return result;
}

/** Sibling file recording a worktree's base commit, OUTSIDE the tree so it is never committed. */
export function worktreeBasePath(worktreePath: string): string {
  return worktreeRecordPath(worktreePath);
}

/** `worktreeAdd` records the base BEFORE the currency check can throw (W1-T405). */
export function recordWorktreeBase(worktreePath: string, base: string, gitDir?: string): void {
  // W1-T6106: the gitdir anchors the host git leaf; the base sha stays the first line.
  const remote = gitDir === undefined ? undefined : originUrlAtCut(gitDir);
  writeFileSync(worktreeBasePath(worktreePath), `${base}\n${gitDir === undefined ? "" : `${GITDIR_RECORD_PREFIX}${gitDir}\n`}` +
    `${remote === undefined ? "" : `${REMOTE_RECORD_PREFIX}${remote}\n`}`);
}

/** `null`, never a throw, when absent or unreadable. */
export function readWorktreeBase(worktreePath: string): string | null {
  try {
    return readFileSync(worktreeBasePath(worktreePath), "utf8").split("\n")[0]!.trim();
  } catch {
    return null;
  }
}

/** The record dies with its worktree. Never throws. */
export function removeWorktreeBase(worktreePath: string): void {
  try {
    fs.unlinkSync(worktreeBasePath(worktreePath));
  } catch {
    /* absent or unreadable — removal owes nothing here */
  }
}

/** W1-T4614: the trailer naming the selection assignment whose worker (or harness step) wrote a commit. */
export const ASSIGNMENT_TRAILER_KEY = "Remudero-Assignment";
const ASSIGNMENT_CONFIG_KEY = "remudero.assignment";
const ASSIGNMENT_HOOKS_DIRNAME = "remudero-assignment-hooks";
const ASSIGNMENT_PRIOR_HOOKS_FILE = ".prior-hooks-path";
export const ASSIGNMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const ASSIGNMENT_LINE_RE = new RegExp(`^${ASSIGNMENT_TRAILER_KEY}:[ \\t]*(\\S+)[ \\t]*$`, "gm");
export const TRAILER_LINE_RE = /^[A-Za-z0-9][A-Za-z0-9-]*:[ \t]*\S/;

/** W1-T4614: `message` with a `Remudero-Assignment:` trailer, joined to an existing trailer block or as a new paragraph.
 * An existing assignment line is kept: an amend or re-commit never re-attributes the commit it rewrites. */
export function withAssignmentTrailer(message: string, assignmentId: string | undefined): string {
  if (assignmentId === undefined || commitMessageAssignment(message) !== "unattributed") return message;
  const trimmed = message.replace(/\s+$/, "");
  const lastParagraph = trimmed.split(/\n[ \t]*\n/).pop() ?? "";
  const joinsTrailers = trimmed.includes("\n") && lastParagraph.split("\n").every((line) => TRAILER_LINE_RE.test(line));
  return `${trimmed}${joinsTrailers ? "\n" : "\n\n"}${ASSIGNMENT_TRAILER_KEY}: ${assignmentId}`;
}

/** W1-T4614: the assignment a commit message names (its last trailer line), or `unattributed` — never guessed. */
export function commitMessageAssignment(message: string): string {
  const ids = [...message.matchAll(ASSIGNMENT_LINE_RE)].map((m) => m[1]!);
  return ids.at(-1) ?? "unattributed";
}

/** W1-T4614: `unreadable` is kept apart from `unattributed`: missing evidence is not evidence of absence. */
export function resolveCommitAssignment(repoDir: string, sha: string): string {
  try {
    const message = execFileSync("git", ["-C", repoDir, "log", "-1", "--format=%B", sha, "--"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return commitMessageAssignment(message);
  } catch {
    // Nothing was read, so nothing can be said about who wrote it — a third value, never folded into `unattributed`.
    return "unreadable";
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** W1-T4614: a private `core.hooksPath` whose prepare-commit-msg appends the trailer and delegates the rest; a non-token
 * id installs nothing. */
export function stampRunWorktreeAssignment(worktreePath: string, assignmentId: string): boolean {
  if (!ASSIGNMENT_ID_RE.test(assignmentId)) return false;
  // W1-T6106: take the gitdir from the host git leaf's pin, never the worktree's `.git` pointer.
  let pin: PinnedWorktreeGit;
  try {
    pin = pinWorktreeGit(worktreePath);
  } catch (error) {
    // A subdirectory, a missing entry or a refused pointer: nothing here is a worktree this run may stamp.
    if (error instanceof WorktreePointerRefusedError) return false;
    throw error;
  }
  const git = (...args: string[]) => hostWorktreeGit(worktreePath, args).trim();
  const hooksDir = join(pin.gitDir, ASSIGNMENT_HOOKS_DIRNAME);
  // The worker's OWN hooks path, read from the pinned config's files (the leaf's override is the host's).
  const configured = pinnedConfigValue(pin, "core.hooksPath");
  const commonFile = join(pin.gitDir, "commondir");
  const common = existsSync(commonFile) ? resolve(pin.gitDir, readFileSync(commonFile, "utf8").trim()) : pin.gitDir;
  const current = configured === undefined ? join(common, "hooks") : resolve(pin.worktree, configured);
  const priorFile = join(hooksDir, ASSIGNMENT_PRIOR_HOOKS_FILE);
  const prior = current === hooksDir ? readFileSync(priorFile, "utf8").trim() : current;
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(priorFile, `${prior}\n`);
  const delegate = (name: string) => `if [ -x ${shellQuote(join(prior, name))} ]; then ${shellQuote(join(prior, name))} "$@" || exit $?; fi\n`;
  const existing = existsSync(prior) ? readdirSync(prior) : [];
  for (const name of existing) {
    if (name === "prepare-commit-msg" || name.includes(".")) continue;
    writeFileSync(join(hooksDir, name), `#!/bin/sh\n${delegate(name)}exit 0\n`, { mode: 0o755 });
  }
  writeFileSync(
    join(hooksDir, "prepare-commit-msg"),
    "#!/bin/sh\n# W1-T4614: written by the harness — names the assignment that wrote this commit.\n" +
      delegate("prepare-commit-msg") +
      `id=$(git config --get ${ASSIGNMENT_CONFIG_KEY}) || exit 0\n` +
      `grep -q '^${ASSIGNMENT_TRAILER_KEY}:' "$1" && exit 0\n` +
      `grep -Eq '^[[:space:]]*[^#[:space:]]' "$1" || exit 0\n` +
      `exec git interpret-trailers --in-place --trailer "${ASSIGNMENT_TRAILER_KEY}: $id" "$1"\n`,
    { mode: 0o755 },
  );
  git("config", "--worktree", ASSIGNMENT_CONFIG_KEY, assignmentId);
  git("config", "--worktree", "core.hooksPath", hooksDir);
  return true;
}

/** W1-T4614: stamp only worktrees `worktreeAdd` created. Never throws. */
export function stampAssignmentIfRunWorktree(cwd: string, assignmentId: string): boolean {
  if (readWorktreeBase(cwd) === null) return false;
  try {
    return stampRunWorktreeAssignment(cwd, assignmentId);
  } catch (error) {
    console.error(JSON.stringify({ event: "worker.assignment_stamp_failed", reason: String((error as Error)?.message ?? error) }));
    return false;
  }
}

/** Real (non-test) {@link assertWorktreeBaseCurrent} remote read: a fresh `git ls-remote` against `origin`, independent of
 * whatever the fetch inside `worktreeAdd` just did. */
function defaultReadRemoteHead(repoDir: string, ref: string): string {
  const out = execFileSync(
    "git",
    ["-C", repoDir, "ls-remote", "--exit-code", "origin", `refs/heads/${ref}`],
    { encoding: "utf8" },
  );
  const sha = out.split(/\s+/)[0]?.trim();
  if (!sha) throw new Error(`empty ls-remote output for refs/heads/${ref}`);
  return sha;
}

/** Read the local tracking ref after fetch to distinguish a stale fetch from an add using another ref.
 * The three-way worktree.add record marks read failure "unreadable" (W1-T2621). */
function readLocalOriginRefHead(repoDir: string, ref: string): string {
  try {
    return execFileSync("git", ["-C", repoDir, "rev-parse", `refs/remotes/origin/${ref}`], {
      encoding: "utf8",
    }).trim();
  } catch {
    // This is a best-effort observability read after the fail-closed fetch; "unreadable" keeps sensor failure distinct from
    // an absent or current ref without blocking worktree creation.
    return "unreadable";
  }
}

/** Count base..remoteHead using local objects. Return "unknown" when unmeasurable, for example when fetch
 * left the remote head absent (W1-T2621). */
function defaultCountBehind(repoDir: string, base: string, remoteHead: string): number | "unknown" {
  try {
    const out = execFileSync("git", ["-C", repoDir, "rev-list", "--count", `${base}..${remoteHead}`], {
      encoding: "utf8",
    });
    const n = Number.parseInt(out.trim(), 10);
    return Number.isInteger(n) && n >= 0 ? n : "unknown";
  } catch {
    // Keep an absent remote object unmeasurable, never a zero distance.
    return "unknown";
  }
}

/** Enable split worktree config so credentials and hooks land in config.worktree; surface failure. */
function ensureWorktreeConfigEnabled(repoDir: string): void {
  try {
    const enabled = execFileSync("git", ["-C", repoDir, "config", "--local", "--get", "extensions.worktreeConfig"], {
      encoding: "utf8",
    }).trim();
    if (enabled === "true") return;
  } catch {
    // An absent setting is the migration case. The write below either enables it or exposes its
    // failure to the caller; it is never mistaken for a successful per-worktree configuration.
  }
  execFileSync("git", ["-C", repoDir, "config", "--local", "extensions.worktreeConfig", "true"]);
}

/** W1-T6147: the clone's post-checkout may be Codex-writable, so apply {@link HOST_GIT_CONFIG} via env. */
function noHookGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) env[k] = v;
  env.GIT_CONFIG_COUNT = String(HOST_GIT_CONFIG.length);
  HOST_GIT_CONFIG.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** `git worktree add` a fresh branch off origin/<base> for a repo checkout. */
export function worktreeAdd(
  repoDir: string,
  worktreePath: string,
  branch: string,
  base = "origin/main",
  deps: {
    /** Fresh git ls-remote reading, independent of fetch; injectable for {@link assertWorktreeBaseCurrent} tests. */
    readRemoteHead?: (repoDir: string, ref: string) => string;
    /** Surfaces the "remote head unreadable, proceeding anyway" warning and the "canonical checkout is behind" drift warning.
     * Default `console.error` for both (W1-T2618). */
    warn?: (message: string) => void;
    /** W1-T2621: optional logger emits one worktree.add with three-way base, ref and behind; fail-open also emits
     * worktree.base_uncheckable. Callers ledger refusals because they decide dispatch consequences. */
    log?: (step: string, extra?: Record<string, unknown>) => void;
    /** W1-T4193: runTaskBody implement requests a separate install for a same-package lockfile mismatch.
     * Refuse before linking if that install fails (W1-T7813). Other callers warn and link. */
    refuseSamePackageLockfileMismatch?: boolean;
    /** Trusted install resolver, shared by the pre-link check and root provisioning. */
    resolveSource?: (repoDir: string) => string | undefined;
    execPrime?: typeof execFileRouted;
    /** Trusted harness install context; a private fixture may supply its own install, never task data. */
    typecheckInstallRoot?: string;
    typecheckRename?: (from: string, to: string) => void;
    /** W1-T4260 seams for a cross-package tree's own dependencies; each defaults to the real thing. */
    depsRoot?: string;
    installDependencies?: (dir: string, timeoutMs: number) => void;
    renameDir?: (from: string, to: string) => void;
    clock?: Clock;
    sleepMs?: (ms: number) => void;
    /** The fetch's git runner; a transient ref-lock race with a concurrent fetch is retried (#8043). */
    fetchGit?: GitRunner;
  } = {},
): void {
  ensureWorktreeConfigEnabled(repoDir);
  fetchOriginRetryingRefLock(deps.fetchGit ?? ((args) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" })), deps.sleepMs);
  const ref = base.replace(/^origin\//, "");
  // Read the LOCAL tracking ref right after the fetch, before the worktree is cut from it — see readLocalOriginRefHead for
  // why this third reading is needed to discriminate the mechanism.
  const localRefHead = readLocalOriginRefHead(repoDir, ref);
  // --no-track keeps concurrent adds from racing on .git/config (W1-T1129).
  execFileSync(
    "git",
    ["-C", repoDir, "worktree", "add", "-b", branch, "--no-track", worktreePath, base],
    { stdio: "inherit", env: noHookGitEnv() },
  );
  // Record the base BEFORE the currency check below: a refusal throws out of this function with no return value, so the
  // record must already be on disk to be attributable (W1-T405).
  const createdBase = execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  // W1-T6106: read the gitdir NOW, the one moment the `.git` pointer is known to be git's own.
  const gitDir = execFileSync("git", ["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-dir"], {
    encoding: "utf8",
  }).trim();
  recordWorktreeBase(worktreePath, createdBase, gitDir);
  const currency = assertWorktreeBaseCurrent(createdBase, ref, {
    readRemoteHead: () => (deps.readRemoteHead ?? defaultReadRemoteHead)(repoDir, ref),
    warn: deps.warn,
    log: deps.log,
    countBehind: (b, remoteHead) => defaultCountBehind(repoDir, b, remoteHead),
  });
  logAddedWorktree(deps, branch, worktreePath, createdBase, localRefHead, ref, currency);
  execFileSync("git", ["-C", worktreePath, "config", "--worktree", "core.hooksPath", "hooks"]);
  const satelliteSource = prepareWorktreeDependencies(repoDir, worktreePath, deps);
  const source = satelliteSource ?? (deps.resolveSource ?? resolveNodeModulesSource)(repoDir);
  const outcome = linkWorktreeNodeModules(repoDir, worktreePath, { resolveSource: () => source });
  recordWorktreeNodeModules(worktreePath, deps, outcome, source);
  finishWorktreeAdd(repoDir, worktreePath, deps);
  recordCanonicalCheckoutDrift(repoDir, ref, { warn: deps.warn });
}

function logAddedWorktree(
  deps: WorktreeAddDepsArg,
  branch: string,
  worktreePath: string,
  createdBase: string,
  localRefHead: string,
  ref: string,
  currency: { remoteHead: string; behind: number | "unknown" },
): void {
  // Emit one creation row with three readings and distance. assertWorktreeBaseCurrent throws before this on refusal (W1-T2621).
  deps.log?.("worktree.add", {
    branch,
    worktreePath,
    base: createdBase,
    local_ref_head: localRefHead,
    remote_head: currency.remoteHead,
    ref,
    behind: currency.behind,
  });
}

function prepareWorktreeDependencies(
  repoDir: string,
  worktreePath: string,
  deps: WorktreeAddDepsArg,
  exclude: () => void = () => { excludeNodeModulesFromGit(worktreePath); },
): string | undefined {
  // …and give that hook the `commitlint` it resolves, or it rejects every commit made here. Must run AFTER the hooksPath line
  // and AFTER the worktree exists, and excluding FIRST keeps the link from ever being visible to git as an untracked file.
  exclude();
  const ownSet = deps.refuseSamePackageLockfileMismatch ? samePackageNodeModulesSource(repoDir, worktreePath, deps) : undefined;
  if (ownSet !== undefined) return ownSet;
  // A satellite on core's install root gets its OWN lockfile-keyed tree instead; every other worktree links exactly as
  // before, through the unchanged call below (W1-T4260).
  return satelliteNodeModulesSource(repoDir, worktreePath, deps);
}

function recordWorktreeNodeModules(
  worktreePath: string,
  deps: WorktreeAddDepsArg,
  result: WorktreeNodeModulesOutcome,
  source: string | undefined,
): void {
  const outcome = typeof result === "string" ? result : result.outcome;
  const receipt = typeof result === "string" ? undefined : result.receipt;
  deps.log?.("worktree.node_modules", { outcome, source: source ?? null, ...(receipt ? { receipt } : {}) });
  if (outcome === "refused" || (deps.refuseSamePackageLockfileMismatch && (outcome === "no-source" || outcome === "failed") &&
      existsSync(join(worktreePath, "package.json")))) {
    const name = readPackageName(worktreePath);
    throw new WorktreeNodeModulesRefusedError(name.kind === "named" ? name.name : name.kind, worktreePath, source, outcome, receipt);
  }
}

function finishWorktreeAdd(repoDir: string, worktreePath: string, deps: WorktreeAddDepsArg): void {
  // The link above is ROOT-only and cannot reach a dependency npm installed beneath a declared workspace (e.g.
  const workspaceLinkResults = linkWorkspaceNodeModules(repoDir, worktreePath);
  if (workspaceLinkResults.length > 0) {
    deps.log?.("worktree.workspace_node_modules", {
      results: workspaceLinkResults,
      incomplete: workspaceNodeModulesIncomplete(workspaceLinkResults),
    });
  }
  // The clone this tree hangs off runs no typecheck of its own: refresh its seed from the linked install's, so the
  // tree's first `npm run typecheck` starts warm. Silent unless a seed existed and could not be written.
  const seed = refreshCanonicalSeed(worktreePath);
  if (seed === "mismatch" || seed === "unwritable") {
    const observation = typecheckSeedFailureObservation(worktreePath);
    deps.log?.("worktree.typecheck_seed_failed", {
      worktreePath, outcome: seed, observedAfterRefresh: true, ...observation,
    });
    if (seed === "mismatch" && Array.isArray(observation.donors) && observation.donors[0]?.reason === "version-mismatch") {
      try { retireSupersededWholeTypecheckSeed(worktreePath); }
      catch (error) {
        deps.log?.("worktree.typecheck_seed_failed", { worktreePath, outcome: "unwritable", operation: "retire-superseded-whole", ...observation, error: String(error) });
      }
    }
  }
  routeFleetTscEntry(repoDir, worktreePath, deps);
}

/** One open file gives the text and the identity, so a replacement between two reads of the path can't mix them. */
function readOpenedFile(path: string): { text: string; dev: number; ino: number; mtimeMs: number } {
  const fd = openSync(path, "r");
  try {
    const { dev, ino, mtimeMs } = fstatSync(fd);
    return { text: readFileSync(fd, "utf8"), dev, ino, mtimeMs };
  } finally {
    closeSync(fd);
  }
}

// Retire an incompatible donor cache only AFTER recording the failure and proving a complete newer replacement exists.
function retireSupersededWholeTypecheckSeed(worktreePath: string): void {
  const owner = modulesOwnerRoot(worktreePath), canonical = canonicalBuildInfo(worktreePath);
  const donor = owner === undefined ? undefined : worktreeBuildInfoPath(owner);
  const version = installedTypescriptVersion(worktreePath);
  if (donor === undefined || canonical === undefined || version === undefined || resolve(donor) === resolve(canonical.buildInfo)) return;
  const before = readOpenedFile(donor), info = JSON.parse(before.text) as { version?: unknown } | null;
  if (info === null || typeof info !== "object" || typeof info.version !== "string" || info.version === version) return;
  const names = readdirSync(dirname(donor)).filter((name) => /^rmd-typecheck\.\d+of\d+\.tsbuildinfo$/.test(name));
  for (const name of names) {
    const match = /^rmd-typecheck\.1of(\d+)\.tsbuildinfo$/.exec(name);
    if (match === null) continue;
    const count = Number(match[1]);
    if (!Number.isSafeInteger(count) || count < 2 || count > names.length) continue;
    const complete = Array.from({ length: count }, (_, i) => `rmd-typecheck.${i + 1}of${count}.tsbuildinfo`).every((part) => {
      const source = join(dirname(donor), part), target = join(dirname(canonical.buildInfo), part);
      return hasUsableTypecheckBuildInfo(source, version) && hasUsableTypecheckBuildInfo(target, version) &&
        statSync(source).mtimeMs > before.mtimeMs && statSync(target).mtimeMs >= statSync(source).mtimeMs;
    });
    if (!complete) continue;
    // Move the pathname out of the way, then identify what was actually moved. A whole check may
    // atomically replace the donor between the validation above and this rename.
    const retired = `${donor}.${process.pid}.${randomUUID()}.retired`;
    try { renameSync(donor, retired); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const moved = readOpenedFile(retired);
    if (moved.dev === before.dev && moved.ino === before.ino && moved.text === before.text) {
      unlinkSync(retired);
      return;
    }
    // The rename caught a newer donor. Restore it without replacing anything a concurrent check
    // has published at the original path; a hard link makes that check-and-restore atomic.
    try { fs.linkSync(retired, donor); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    unlinkSync(retired);
    return;
  }
}

// These are observations AFTER refresh, not its decision: a concurrent compiler can replace a donor between reads.
function typecheckSeedFailureObservation(worktreePath: string): Record<string, unknown> {
  const compilerVersion = installedTypescriptVersion(worktreePath) ?? null;
  const donorRoot = modulesOwnerRoot(worktreePath) ?? null;
  const donor = donorRoot === null ? undefined : worktreeBuildInfoPath(donorRoot);
  try {
    const names = donor === undefined ? [] : [basename(donor), ...readdirSync(dirname(donor))
      .filter((name) => /^rmd-typecheck\.\d+of\d+\.tsbuildinfo$/.test(name)).sort()];
    const donors = names.map((name) => {
      const path = join(dirname(donor!), name);
      let text: string;
      try { text = readFileSync(path, "utf8"); }
      catch (error) { return { path, donorVersion: null, reason: "unreadable", error: String(error) }; }
      let info: unknown;
      try { info = JSON.parse(text); }
      catch (error) { return { path, donorVersion: null, reason: "invalid-json", error: String(error) }; }
      if (info === null || typeof info !== "object") return { path, donorVersion: null, reason: "invalid-object" };
      const version = (info as { version?: unknown }).version;
      return { path, donorVersion: typeof version === "string" ? version : null,
        reason: typeof version !== "string" ? "missing-version" : version !== compilerVersion ? "version-mismatch" : "compatible" };
    });
    return { compilerVersion, donorRoot, donors };
  } catch (error) {
    return { compilerVersion, donorRoot, reason: "observation-unavailable", error: String(error) };
  }
}

/** W1-T9405: only a managed cut may change its linked, fleet-owned install; never an operator/CI donor. */
function routeFleetTscEntry(repoDir: string, worktreePath: string, deps: WorktreeAddDepsArg): void {
  const fleetRoot = dirname(dirname(resolve(repoDir)));
  if (basename(dirname(resolve(repoDir))) !== "repos" || dirname(resolve(worktreePath)) !== join(fleetRoot, "worktrees")) return;
  const log = deps.log;
  let temporary: string | undefined;
  try {
    const source = join(worktreePath, "node_modules");
    const linked = lstatSync(source, { throwIfNoEntry: false });
    if (linked === undefined || !linked.isSymbolicLink()) return;
    const modules = realpathSync(source), owner = dirname(modules), root = realpathSync(fleetRoot);
    if (owner !== root && !owner.startsWith(root + sep)) return;
    const harnessModules = realpathSync(join(deps.typecheckInstallRoot ?? installRootDir(), "node_modules"));
    if (modules !== harnessModules) { log?.("worktree.typecheck_entry_skipped", { worktreePath, reason: "not-harness-install" }); return; }
    const entry = join(owner, "scripts", "tsc-entry.mjs");
    if (!existsSync(entry)) { log?.("worktree.typecheck_entry_skipped", { worktreePath, reason: "install-entry-absent" }); return; }
    const bin = join(modules, ".bin", "tsc"), current = realpathSync(bin);
    if (current === realpathSync(entry)) return;
    if (current !== realpathSync(join(modules, "typescript", "bin", "tsc"))) {
      log?.("worktree.typecheck_entry_skipped", { worktreePath, reason: "unexpected-tsc-entry" }); return;
    }
    const next = join(modules, ".bin", `.rmd-tsc-${process.pid}-${randomUUID()}`);
    symlinkSync(entry, next); temporary = next;
    (deps.typecheckRename ?? renameSync)(next, bin); temporary = undefined;
    log?.("worktree.typecheck_entry", { worktreePath, entry });
  } catch (error) {
    log?.("worktree.typecheck_entry_failed", { worktreePath, error: String(error) });
  } finally {
    if (temporary) {
      try { unlinkSync(temporary); }
      catch (error) { log?.("worktree.typecheck_entry_failed", { worktreePath, cleanup: true, error: String(error) }); }
    }
  }
}

const execFilePromise = promisify(execFile);

/** Async Git calls used by daemon worktree creation. The two commands whose sync form inherits stdio
 * forward both streams to stderr, including output produced before a failure. */
async function worktreeGit(args: string[], forwardOutput = false, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout, stderr } = await execFilePromise("git", args, { encoding: "utf8", ...(env ? { env } : {}) });
    if (forwardOutput) {
      if (stdout) process.stderr.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }
    return stdout;
  } catch (error) {
    if (forwardOutput) {
      const output = error as Error & { stdout?: string; stderr?: string };
      if (output.stdout) process.stderr.write(output.stdout);
      if (output.stderr) process.stderr.write(output.stderr);
    }
    throw error;
  }
}

/** Daemon-safe {@link worktreeAdd} with awaited git. W1-T5120: catches up to a moving remote head before refusing. */
export const WORKTREE_CATCH_UP_ATTEMPTS = 3;

const worktreeRegistrationTails = new Map<string, Promise<void>>();

async function withWorktreeRegistration<T>(repoDir: string, add: () => Promise<T>): Promise<T> {
  const key = realpathSync(repoDir);
  const previous = worktreeRegistrationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  worktreeRegistrationTails.set(key, held);
  await previous;
  try {
    return await add();
  } finally {
    release();
    if (worktreeRegistrationTails.get(key) === held) worktreeRegistrationTails.delete(key);
  }
}

export async function worktreeAddAsync(
  repoDir: string,
  worktreePath: string,
  branch: string,
  base = "origin/main",
  deps: WorktreeAddDepsArg = {},
): Promise<void> {
  await ensureWorktreeConfigEnabledAsync((args) => worktreeGit(["-C", repoDir, ...args]));
  // W1-T5284 (#8043): concurrent daemon/dispatch fetches need the sync form's ref-lock retry.
  await fetchOriginRetryingRefLockAsync((args) => worktreeGit(["-C", repoDir, ...args], true));
  const ref = base.replace(/^origin\//, "");
  let localRefHead: string;
  try {
    localRefHead = (await worktreeGit(["-C", repoDir, "rev-parse", `refs/remotes/origin/${ref}`])).trim();
  } catch {
    // This is only an observability read; its unreadable marker keeps failure distinct in the row.
    localRefHead = "unreadable";
  }
  await withWorktreeRegistration(repoDir, () => worktreeGit(["-C", repoDir, "worktree", "add", "-b", branch, "--no-track", worktreePath, base], true, noHookGitEnv()));
  let createdBase = (await worktreeGit(["-C", worktreePath, "rev-parse", "HEAD"])).trim();
  // W1-T6106: as in worktreeAdd — the gitdir is read while the pointer is still git's own.
  const gitDir = (await worktreeGit(["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-dir"])).trim();
  recordWorktreeBase(worktreePath, createdBase, gitDir);

  let remoteHead: string | undefined;
  let remoteError: unknown;
  const readRemote = async (): Promise<void> => {
    remoteHead = undefined;
    remoteError = undefined;
    try {
      if (deps.readRemoteHead) remoteHead = deps.readRemoteHead(repoDir, ref);
      else {
        const output = await worktreeGit(["-C", repoDir, "ls-remote", "--exit-code", "origin", `refs/heads/${ref}`]);
        remoteHead = output.split(/\s+/)[0]?.trim();
        if (!remoteHead) throw new Error(`empty ls-remote output for refs/heads/${ref}`);
      }
    } catch (error) {
      // Preserve the failure for assertWorktreeBaseCurrent's warning and base_uncheckable row.
      remoteError = error;
    }
  };
  await readRemote();
  for (let attempt = 1; attempt <= WORKTREE_CATCH_UP_ATTEMPTS && remoteHead !== undefined && remoteHead !== createdBase; attempt++) {
    const from = createdBase;
    try {
      await worktreeGit(["-C", repoDir, "fetch", "origin", "--quiet"]);
      // W1-T6147: the tree has no worktree hooksPath yet, so this merge would run post-merge from the clone's.
      await worktreeGit(["-C", worktreePath, "merge", "--ff-only", "--quiet", remoteHead], false, noHookGitEnv());
    } catch {
      break; // W1-T5120: a head this fresh worktree cannot fast-forward to stays refused by assertWorktreeBaseCurrent below
    }
    createdBase = (await worktreeGit(["-C", worktreePath, "rev-parse", "HEAD"])).trim();
    recordWorktreeBase(worktreePath, createdBase, gitDir);
    deps.log?.("worktree.base_caught_up", { from, to: createdBase, attempt });
    await readRemote();
  }
  let behind: number | "unknown" = "unknown";
  if (remoteHead !== undefined && remoteHead !== createdBase) {
    try {
      const raw = await worktreeGit(["-C", repoDir, "rev-list", "--count", `${createdBase}..${remoteHead}`]);
      const parsed = Number.parseInt(raw.trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) behind = parsed;
    } catch {
      // The remote object can be absent locally; the sync form reports an unknown distance.
    }
  }
  const currency = assertWorktreeBaseCurrent(createdBase, ref, {
    readRemoteHead: () => {
      if (remoteError !== undefined) throw remoteError;
      return remoteHead!;
    },
    warn: deps.warn,
    log: deps.log,
    countBehind: () => behind,
  });
  logAddedWorktree(deps, branch, worktreePath, createdBase, localRefHead, ref, currency);
  await worktreeGit(["-C", worktreePath, "config", "--worktree", "core.hooksPath", "hooks"]);

  let commonDir: string | undefined;
  try {
    commonDir = (await worktreeGit(["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  } catch {
    // Excluding node_modules is best-effort, as in the sync form.
  }
  const satelliteSource = prepareWorktreeDependencies(repoDir, worktreePath, deps, () => {
    excludeNodeModulesFromGit(worktreePath, { commonDir: () => {
      if (commonDir === undefined) throw new Error("git common dir unreadable");
      return commonDir;
    } });
  });
  const source = satelliteSource ?? (deps.resolveSource ?? resolveNodeModulesSource)(repoDir);
  const outcome = await provisionWorktreeNodeModules(repoDir, worktreePath, {
    resolveSource: () => source, execPrime: deps.execPrime, requester: branch,
  });
  recordWorktreeNodeModules(worktreePath, deps, outcome, source);
  finishWorktreeAdd(repoDir, worktreePath, deps);
  let drift: CanonicalCheckoutDriftResult;
  try {
    const raw = await worktreeGit(["-C", repoDir, "rev-list", "--count", `HEAD..origin/${ref}`]);
    drift = measureCanonicalCheckoutDrift(repoDir, ref, { revListCount: () => raw });
  } catch (error) {
    drift = { status: "unknown", reason: String((error as Error)?.message ?? error) };
  }
  recordCanonicalCheckoutDrift(repoDir, ref, { warn: deps.warn, measure: () => drift });
}

/** Read-only `show-ref` existence check, used by {@link uniqueRunBranch}. */
function localBranchExists(repoDir: string, branch: string): boolean {
  try {
    execFileSync("git", ["-C", repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
      stdio: "pipe",
    });
    return true;
  } catch {
    return false; // `--quiet` folds ref-absent and any other git failure into one "not found" state
  }
}

/** Pick a free run-<runId> branch, suffixing on collision since removal leaves branches behind (W1-T2493). */
export function uniqueRunBranch(repoDir: string, runId: string, reserved: ReadonlySet<string> = new Set()): string {
  // W1-T5284: `reserved` names branches an add still in flight in THIS process has picked but not
  // yet created — the sync add closed that window by blocking; an awaited add holds it explicitly.
  const free = (candidate: string): boolean => !reserved.has(candidate) && !localBranchExists(repoDir, candidate);
  const base = `run-${runId}`;
  if (free(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}`;
    if (free(candidate)) return candidate;
  }
  throw new Error(`uniqueRunBranch: exhausted numbered suffixes for run id ${runId}`);
}

export function worktreeRemove(repoDir: string, worktreePath: string): void {
  // Reap the SDK scratchpad FIRST, while this cwd still exists to realpath. Never throws.
  reapWorkerScratch(worktreePath);
  // Through the hardened leaf: the managed checkout is pinned, so an inherited GIT_DIR / GIT_WORK_TREE / GIT_CONFIG_*
  // cannot point the removal at another repository, and its own config is vetted first.
  hostWorktreeGit(repoDir, ["worktree", "remove", "--force", worktreePath], { stdio: "inherit-stdout" });
  removeWorktreeBase(worktreePath); // the sibling base record dies with its worktree
  // Also reap STALE ORPHAN scratch from killed `npm test` runs, which the boot sweep misses.
  sweepStaleWorkerScratch({ maxAgeMs: DEFAULT_TEARDOWN_SCRATCH_SWEEP_MAX_AGE_MS });
}

export async function worktreeRemoveAsync(repoDir: string, worktreePath: string): Promise<void> {
  reapWorkerScratch(worktreePath);
  await hostWorktreeGitAsync(repoDir, ["worktree", "remove", "--force", worktreePath], { stdio: "inherit-stdout" });
  removeWorktreeBase(worktreePath);
  sweepStaleWorkerScratch({ maxAgeMs: DEFAULT_TEARDOWN_SCRATCH_SWEEP_MAX_AGE_MS });
}

/** W1-T13897: {@link worktreeRemoveAsync} avoids a daemon stall. */
export function healedReviewerTreeTools(repoDir: string, worktreeRoot: string, prepare: (prefix: string, sha: string) => string | Promise<string>): {
  cut: (prefix: string, sha: string) => Promise<string>;
  remove: (dir: string) => Promise<void>;
} {
  const cut = async (prefix: string, sha: string): Promise<string> => {
    try {
      return await prepare(prefix, sha);
    } catch (error) {
      try {
        await worktreeRemoveAsync(repoDir, `${worktreeRoot}/${prefix}-${sha.slice(0, 12)}`);
      } catch {
        throw error; // deliberate: nothing was there to remove, so the cut's own refusal stands
      }
      return prepare(prefix, sha);
    }
  };
  return { cut, remove: (dir) => worktreeRemoveAsync(repoDir, dir) };
}

/** W1-T12550: only git's complete absence diagnostic qualifies; a lock reason can quote it. */
function worktreeAlreadyRemoved(error: unknown, worktreePath: string): boolean {
  const failure = (error ?? {}) as { stderr?: unknown };
  return String(failure.stderr ?? "").trim() === `fatal: '${worktreePath}' is not a working tree`;
}

function settleRemovedWorktree(worktreePath: string): "already-removed" {
  removeWorktreeBase(worktreePath);
  fs.rmSync(worktreePath, { recursive: true, force: true });
  return "already-removed";
}

/** {@link worktreeRemove} that tolerates only an absent tree; every other failure still throws. */
export function worktreeRemoveIfPresent(repoDir: string, worktreePath: string): "removed" | "already-removed" {
  try {
    worktreeRemove(repoDir, worktreePath);
    return "removed";
  } catch (error) {
    if (!worktreeAlreadyRemoved(error, worktreePath)) throw error;
    return settleRemovedWorktree(worktreePath);
  }
}

export async function worktreeRemoveIfPresentAsync(repoDir: string, worktreePath: string): Promise<"removed" | "already-removed"> {
  try {
    await worktreeRemoveAsync(repoDir, worktreePath);
    return "removed";
  } catch (error) {
    if (!worktreeAlreadyRemoved(error, worktreePath)) throw error;
    return settleRemovedWorktree(worktreePath);
  }
}

/** Summary of what a start-of-run prune reclaimed (ledgered for provenance). */
export interface PruneSummary {
  worktrees: string[];
  branches: string[];
  /** Worktrees deliberately LEFT because a live run owns them (liveness guard). */
  skipped: string[];
  /** The `.git/config.lock` path reclaimed this pass, or `null` when none was stale or none existed by {@link
   * isConfigLockStale}'s predicate (W1-T1036). */
  configLock: string | null;
}

/**
 * Liveness token stored as a SIBLING `<worktree>.lock`, so a worker can never commit it. See {@link pruneStaleRuns}.
 */
export interface RunLockInfo {
  pid: number;
  run_id: string;
  startedAt: string;
  /** The writer's pid namespace (`/proc/self/ns/pid`), as test slots record it. Optional: a lock written before W1-T14319,
   * or off Linux, has none. A namespace, never a hostname, so the W1-T406 host-free identity for pid reuse stands. */
  pidNs?: string;
  /** {@link readContainerId}: tells a restarted container's namespace from a live sibling's. */
  containerId?: string;
}

/** Path of the sibling run.lock for a worktree (outside the working tree). */
export function runLockPath(worktreePath: string): string {
  return `${worktreePath}.lock`;
}

/** Stamp the writer's pid namespace unless supplied so sibling reapers distinguish unprobeable from dead pids
 * (W1-T14319). Production writers use this stamp. {@link writeRunLock} persists what it receives. */
export function runLockRecord(
  info: RunLockInfo, pidNamespace: () => string | undefined = readPidNamespace,
  container: () => string | undefined = pidNamespace === readPidNamespace ? readContainerId : () => undefined,
): RunLockInfo {
  const pidNs = info.pidNs ?? pidNamespace();
  if (pidNs === undefined) return info;
  // The container is this process's own, so it is never paired with a namespace the caller named.
  const containerId = info.pidNs === undefined ? container() : undefined;
  return { ...info, pidNs, ...(containerId === undefined ? {} : { containerId }) };
}

export function writeRunLock(worktreePath: string, info: RunLockInfo): void {
  // Atomic rename: a partial read once let prune remove a live worktree (W1-T208).
  const target = runLockPath(worktreePath);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2));
  fs.renameSync(tmp, target);
}

/** Distinguish absent, corrupt and parsed locks, then check pid liveness (W1-T208). */
export type RunLockRead =
  | { kind: "absent" }
  | { kind: "corrupt"; raw: string }
  | { kind: "live"; info: RunLockInfo };

export function readRunLock(worktreePath: string): RunLockRead {
  let raw: string;
  try {
    raw = fs.readFileSync(runLockPath(worktreePath), "utf8");
  } catch {
    return { kind: "absent" };
  }
  try {
    const o = JSON.parse(raw);
    if (typeof o?.pid === "number") return { kind: "live", info: o as RunLockInfo };
  } catch {
    // falls through to the loud "corrupt" report below — never silently treated as absent
  }
  console.error(
    `run.lock: unparseable lock at ${runLockPath(worktreePath)} (W1-T208) — reporting CORRUPT, ` +
      "not absent, so a torn or garbled lock is never silently mistaken for an idle worktree",
  );
  return { kind: "corrupt", raw };
}

/** One entry from `git worktree list --porcelain`, normalized for callers. */
export interface RegisteredWorktree {
  path: string;
  branch?: string;
}

export type WorktreeSnapshotLike = { status: string; diff: string; untrackedHash: string };
export interface WorktreeStatusFact { path: string; code: string; staged: boolean; unstaged: boolean }
export interface WorktreeDiffStat { filesChanged: number; insertions: number; deletions: number }
export interface ForeignTreeStandDown {
  reason: string;
  porcelainPaths: WorktreeStatusFact[];
  diffstat: WorktreeDiffStat;
  otherWorktrees: RegisteredWorktree[];
}

const EMPTY_UNTRACKED_HASH = createHash("sha256").digest("hex");

export function worktreeSnapshotIsClean(snapshot: WorktreeSnapshotLike | undefined): boolean {
  return !!snapshot && snapshot.status === "" && snapshot.diff === "" && snapshot.untrackedHash === EMPTY_UNTRACKED_HASH;
}

export function worktreeStatusFacts(status: string): WorktreeStatusFact[] {
  return status.split("\0").filter(Boolean).map((entry) => {
    const code = entry.slice(0, 2);
    return { path: entry.slice(3), code, staged: code[0] !== " " && code[0] !== "?", unstaged: code[1] !== " " || code === "??" };
  });
}

export function worktreeDiffStatFromSnapshot(snapshot: WorktreeSnapshotLike): WorktreeDiffStat {
  const files = new Set<string>();
  let insertions = 0;
  let deletions = 0;
  for (const line of snapshot.diff.split("\n")) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) files.add(header[2]);
    else if (!line.startsWith("+++") && !line.startsWith("---") && line.startsWith("+")) insertions++;
    else if (!line.startsWith("+++") && !line.startsWith("---") && line.startsWith("-")) deletions++;
  }
  for (const fact of worktreeStatusFacts(snapshot.status)) files.add(fact.path);
  return { filesChanged: files.size, insertions, deletions };
}

export function foreignTreeStandDownReason(opts: {
  round: number; branch: string; currentWorktreePath: string;
  birthSnapshot: WorktreeSnapshotLike | undefined; currentSnapshot: WorktreeSnapshotLike | undefined;
  registeredWorktrees?: readonly RegisteredWorktree[];
}): ForeignTreeStandDown | undefined {
  if (opts.round !== 1 || !opts.birthSnapshot || !opts.currentSnapshot) return undefined;
  const dirtyAtBirth = !worktreeSnapshotIsClean(opts.birthSnapshot);
  const driftedBeforeTurn =
    opts.birthSnapshot.status !== opts.currentSnapshot.status ||
    opts.birthSnapshot.diff !== opts.currentSnapshot.diff ||
    opts.birthSnapshot.untrackedHash !== opts.currentSnapshot.untrackedHash;
  if (!dirtyAtBirth && !driftedBeforeTurn) return undefined;
  const reason = dirtyAtBirth
    ? "fix-rung worktree was not byte-clean at birth, before any fix worker turn could author it"
    : "fix-rung worktree differs from its birth snapshot before the first fix worker turn";
  return {
    reason: `${reason} — standing down and escalating rather than committing local content whose author this rung did not observe`,
    porcelainPaths: worktreeStatusFacts(opts.currentSnapshot.status),
    diffstat: worktreeDiffStatFromSnapshot(opts.currentSnapshot),
    otherWorktrees: (opts.registeredWorktrees ?? [])
      .filter((entry) => entry.branch === opts.branch && entry.path !== opts.currentWorktreePath)
      .map((entry) => ({ path: entry.path, branch: entry.branch })),
  };
}

/** Parse `git worktree list --porcelain` once for every consumer that needs registered worktree facts. Linked-worktree callers
 * should reuse this rather than hand-spelling the porcelain scan. */
export function parseRegisteredWorktrees(list: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = [];
  let cur: RegisteredWorktree | undefined;
  const flush = () => {
    if (cur) entries.push(cur);
    cur = undefined;
  };
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      cur = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("branch ") && cur) {
      cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  flush();
  return entries;
}

/** Read the registered worktrees for `repoDir`. Best-effort: an unreadable git registry reports an empty list, matching the
 * reaper's existing fail-soft contract. */
export function listRegisteredWorktrees(repoDir: string): RegisteredWorktree[] {
  try {
    return parseRegisteredWorktrees(
      execFileSync("git", ["-C", repoDir, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      }),
    );
  } catch {
    return [];
  }
}

/** How long the awaited reaper waits for one `git` read. A read stopped here is no answer, so the tree is kept. */
const REAP_GIT_READ_TIMEOUT_MS = 60_000;

function reapGitRead(repoDir: string, args: string[]): Promise<string> {
  return hostWorktreeGitAsync(repoDir, args, { timeout: REAP_GIT_READ_TIMEOUT_MS });
}

/** {@link listRegisteredWorktrees} off the event loop. Git's own refusal is still an empty list. A read that git never
 * finished is `undefined`: it proves no tree unregistered. */
async function listRegisteredWorktreesAsync(repoDir: string): Promise<RegisteredWorktree[] | undefined> {
  if (!existsSync(join(repoDir, ".git"))) return []; // the clone is gone, and every registration with it
  try {
    return parseRegisteredWorktrees(await reapGitRead(repoDir, ["worktree", "list", "--porcelain"]));
  } catch (e) {
    // Reason: only a numeric code is git's exit status; a stopped or unstarted child carries another kind of code.
    return typeof (e as { code?: unknown }).code === "number" ? [] : undefined;
  }
}

/** Remove the sibling run.lock (idempotent) — called on terminal verdict / on reap. */
export function removeRunLock(worktreePath: string): void {
  try {
    fs.unlinkSync(runLockPath(worktreePath));
  } catch {
    // already gone
  }
}

/** Protect new worktrees before {@link runLockPath} exists. {@link loadDefaultPolicy} locates plan/policy.yaml
 * independently of cwd so changes to this grace window receive plan review (W1-T253). */
export const DEFAULT_PRUNE_GRACE_MS = loadDefaultPolicy().values.pruneGraceMs;

export interface PruneOpts {
  /** Injectable liveness probe (tests). Defaults to {@link defaultIsPidAlive}. */
  isPidAlive?: (pid: number) => boolean;
  /** Protect lockless worktrees younger than this (create-before-lock race). Default 0. */
  graceMs?: number;
  /** Injectable clock for the age check (tests). Defaults to Date.now. */
  now?: () => number;
  /** Injectable {@link ConfigLockReclaimOpts} for the `.git/config.lock` rung below, so tests drive age, the live-process
   * probe and the ledger sink without a real `pgrep` (W1-T1036). */
  configLock?: ConfigLockReclaimOpts;
}

// A leftover .git/config.lock blocks every worktree add and names no directory (W1-T1036).

/** Give Git time between opening and filling a zero-byte .git/config.lock. A config write takes milliseconds
 * (W1-T1036 design (i).1). */
export const DEFAULT_CONFIG_LOCK_GRACE_MS = 2000;

/** Path of the `.git/config.lock` for a repo checkout. */
export function configLockPath(repoDir: string): string {
  return join(repoDir, ".git", "config.lock");
}

/** Keep an unrunnable Git liveness probe distinct from a confirmed absence (W1-T1036 design (i).2-3). */
export interface LiveGitProcessProbe {
  ran: boolean;
  alive: boolean;
}

/** The one syscall {@link defaultProbeLiveGitProcess} makes, injectable so a test drives its three outcomes without a real
 * subprocess — the same split {@link ProcessStartTimeSyscalls} keeps, for the same reason: the wiring and the branch logic
 * over its result are two different things to falsify. */
export interface PgrepSyscalls {
  execFileSync: typeof execFileSync;
}

const defaultPgrepSyscalls: PgrepSyscalls = { execFileSync };

/** Only pgrep status 1 confirms absence; other failures prove nothing (W1-T1036). */
export function defaultProbeLiveGitProcess(sysImpl: PgrepSyscalls = defaultPgrepSyscalls): LiveGitProcessProbe {
  try {
    sysImpl.execFileSync("pgrep", ["git"], { stdio: "pipe" });
    return { ran: true, alive: true }; // exit 0 — at least one match
  } catch (e) {
    if (pgrepFailureMeansZero(e)) return { ran: true, alive: false }; // exit 1 — genuinely none
    return { ran: false, alive: false }; // ENOENT / exit 2 / exit 3 — the read did not happen
  }
}

export interface ConfigLockReclaimOpts {
  /** Injectable clock (tests). Defaults to Date.now. */
  now?: () => number;
  /** Grace window (design (i).1). Default {@link DEFAULT_CONFIG_LOCK_GRACE_MS}. */
  graceMs?: number;
  /** Injectable live-git-process probe (design (i).2-3). Default {@link defaultProbeLiveGitProcess}. */
  probeLiveGitProcess?: () => LiveGitProcessProbe;
  /** Ledger sink, called with the path and the authorising rung BEFORE the file is removed, never after. Default
   * `console.error` (W1-T1036 design (iv)). */
  ledger?: (message: string) => void;
  /** Injectable removal call, so a test drives the race window between the staleness check and the removal — the lock
   * vanishing or turning unremovable in that gap — without a real second writer. Default {@link unlinkSync}. */
  unlink?: typeof unlinkSync;
}

/** Reclaim only past graceMs with no live Git process; clearing a live lock can corrupt .git/config (W1-T1036). */
export function isConfigLockStale(lockPath: string, opts: ConfigLockReclaimOpts = {}): boolean {
  const now = opts.now ?? (() => Date.now());
  const graceMs = opts.graceMs ?? DEFAULT_CONFIG_LOCK_GRACE_MS;
  const probe = opts.probeLiveGitProcess ?? defaultProbeLiveGitProcess;

  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return false; // absent or unreadable — nothing here to reclaim
  }
  if (now() - mtimeMs < graceMs) return false; // rung 1: may still be mid open()-then-write()

  const result = probe();
  if (!result.ran) return false; // rung 3: the read did not happen — keep, never authorise
  if (result.alive) return false; // rung 2: a live git process holds it — keep

  return true;
}

/** Ledger before unlinking; if removal fails, leave the lock and return false. */
export function reclaimStaleConfigLock(repoDir: string, opts: ConfigLockReclaimOpts = {}): boolean {
  const lockPath = configLockPath(repoDir);
  if (!isConfigLockStale(lockPath, opts)) return false;
  const ledger = opts.ledger ?? ((m: string) => console.error(m));
  ledger(
    `pruneStaleRuns: reclaiming stale .git/config.lock at ${lockPath} (W1-T1036: past grace, ` +
      "no live git process, probe ran) before the next worktree add",
  );
  const unlink = opts.unlink ?? unlinkSync;
  try {
    unlink(lockPath);
  } catch {
    return false; // vanished, or unremovable, between the check above and here
  }
  return true;
}

/** The same config-lock predicate on an idle-fleet cadence, besides `pruneStaleRuns`'s call. */
export function runConfigLockReclaimRung(
  repoDir: string,
  log: (step: string, extra?: Record<string, unknown>) => void,
  deps: {
    reclaim?: typeof reclaimStaleConfigLock;
    configLock?: ConfigLockReclaimOpts;
  } = {},
): string | null {
  const lockPath = configLockPath(repoDir);
  try {
    const reclaimed = (deps.reclaim ?? reclaimStaleConfigLock)(repoDir, {
      ...deps.configLock,
      ledger: (message) => log("worktree.config_lock.reclaiming", { config_lock: lockPath, message }),
    });
    return reclaimed ? lockPath : null;
  } catch (e) {
    log("worktree.config_lock_reap.error", { config_lock: lockPath, error: String((e as Error)?.message ?? e) });
    return null;
  }
}

/** The path of a registered tree that {@link pruneStaleRuns} removes, or undefined for one it leaves. A run's tree that is
 * kept for its live lock or its age is added to `skipped`. */
function pruneTarget(registered: RegisteredWorktree, worktreesRoot: string, opts: PruneOpts, skipped: string[]): string | undefined {
  const { branch, path } = registered;
  if (branch?.startsWith("run-") !== true || !path.startsWith(worktreesRoot)) return undefined;
  // LIVENESS GUARD: a worktree whose run.lock names a live pid is IN USE. Never force-remove it — that is the bug that
  // lost a 65-turn implement.
  const lockRead = readRunLock(path);
  if (lockRead.kind === "live" && (opts.isPidAlive ?? defaultIsPidAlive)(lockRead.info.pid)) {
    skipped.push(path);
    return undefined;
  }
  // Protect young lockless or corrupt trees during lock creation. A parsed lock with a dead pid needs
  // no age guard because its writer cannot finish the write (W1-T208).
  const graceMs = opts.graceMs ?? 0;
  if (lockRead.kind !== "live" && graceMs > 0) {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      mtimeMs = 0; // Reason: a tree whose directory is gone has no age to protect.
    }
    if ((opts.now ?? (() => Date.now()))() - mtimeMs < graceMs) {
      skipped.push(path);
      return undefined;
    }
  }
  return path;
}

/** The sibling lock and base record of a removed tree die with it. */
function removePrunedRecords(worktreePath: string): void {
  removeRunLock(worktreePath);
  removeWorktreeBase(worktreePath);
}

/**
 * Remove dead `run-*` worktrees and branches, best effort. Skip live {@link runLockPath} pids; absent or corrupt locks
 * need the age guard (W1-T208).
 */
export function pruneStaleRuns(
  repoDir: string,
  worktreesRoot: string,
  opts: PruneOpts = {},
): PruneSummary {
  const removedWorktrees: string[] = [];
  const removedBranches: string[] = [];
  const skipped: string[] = [];

  // 0. Reclaim a stale config lock before Git calls. Every caller adds a worktree next and would fail on the lock (W1-T1036).
  const reclaimedConfigLock = reclaimStaleConfigLock(repoDir, opts.configLock);
  const configLock = reclaimedConfigLock ? configLockPath(repoDir) : null;

  // 1. Force-remove any registered worktree whose path is under our worktrees root and whose branch is a run-* branch —
  //    UNLESS a live run owns it.
  for (const registered of listRegisteredWorktrees(repoDir)) {
    const path = pruneTarget(registered, worktreesRoot, opts, skipped);
    if (path === undefined) continue;
    try {
      hostWorktreeGit(repoDir, ["worktree", "remove", "--force", path]);
      removePrunedRecords(path);
      removedWorktrees.push(path);
    } catch {
      // best-effort
    }
  }

  // 2. Prune admin records for worktrees whose directory is already gone.
  try {
    execFileSync("git", ["-C", repoDir, "worktree", "prune"], { stdio: "pipe" });
  } catch {
    // best-effort
  }

  // 3. Delete every remaining local run-* branch (now detached from any worktree).
  let branches = "";
  try {
    branches = execFileSync(
      "git",
      ["-C", repoDir, "for-each-ref", "--format=%(refname:short)", "refs/heads/run-*"],
      { encoding: "utf8" },
    );
  } catch {
    branches = "";
  }
  for (const b of branches.split("\n").map((s) => s.trim()).filter(Boolean)) {
    try {
      execFileSync("git", ["-C", repoDir, "branch", "-D", b], { stdio: "pipe" });
      removedBranches.push(b);
    } catch {
      // A branch still checked out in a worktree we couldn't remove — leave it.
    }
  }

  return { worktrees: removedWorktrees, branches: removedBranches, skipped, configLock };
}

/** {@link pruneStaleRuns} with awaited git calls; lock and age are read just before each removal. */
export async function pruneStaleRunsAsync(repoDir: string, worktreesRoot: string, opts: PruneOpts = {}): Promise<PruneSummary> {
  const removedWorktrees: string[] = [];
  const removedBranches: string[] = [];
  const skipped: string[] = [];
  const configLock = reclaimStaleConfigLock(repoDir, opts.configLock) ? configLockPath(repoDir) : null;
  for (const registered of (await listRegisteredWorktreesAsync(repoDir)) ?? []) {
    const path = pruneTarget(registered, worktreesRoot, opts, skipped);
    if (path === undefined) continue;
    try {
      await hostWorktreeGitAsync(repoDir, ["worktree", "remove", "--force", path]);
      removePrunedRecords(path);
      removedWorktrees.push(path);
    } catch {
      // Reason: best effort, as in the synchronous form. The next prune tries this tree again.
    }
  }
  try {
    await hostWorktreeGitAsync(repoDir, ["worktree", "prune"]);
  } catch {
    // Reason: best effort. The records stay until the next prune.
  }
  let branches = "";
  try {
    branches = await hostWorktreeGitAsync(repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/heads/run-*"]);
  } catch {
    // Reason: best effort. With no list of branches, none is deleted.
  }
  for (const branch of branches.split("\n").map((s) => s.trim()).filter(Boolean)) {
    try {
      await hostWorktreeGitAsync(repoDir, ["branch", "-D", branch]);
      removedBranches.push(branch);
    } catch {
      // Reason: a branch still checked out in a tree that stays is kept, and git refuses to delete it.
    }
  }
  return { worktrees: removedWorktrees, branches: removedBranches, skipped, configLock };
}

// Reaper over directories (W1-T175), finding detached trees and widowed locks pruneStaleRuns misses. Keeps live pids
// and age-gates the rest.

/** The cadence grace is worktreeReapGraceMs; raising {@link DEFAULT_PRUNE_GRACE_MS} would delay name reclamation
 * (W1-T378). */
export const DEFAULT_WORKTREE_REAP_GRACE_MS = loadDefaultPolicy().values.worktreeReapGraceMs;

// One process-local hold serves BOTH reapers. The review-specific sweep must not keep
// a checkout that this module's general sweep removes before its proofs execute.
const heldReviewWorktrees = new Set<string>();

/** Protect the exact checkout for the complete review scope, regardless of its age. */
export function holdReviewWorktree(worktreePath: string): void {
  heldReviewWorktrees.add(resolve(worktreePath));
}

/** Called by the existing owned review teardown, not by elapsed time or a reaper. */
export function releaseReviewWorktree(worktreePath: string): void {
  heldReviewWorktrees.delete(resolve(worktreePath));
}

/** Read review-worker ownership without mutating it; unreadable ownership cannot authorize deletion. */
export function reviewWorktreeHoldState(worktreePath: string): "held" | "unknown" | "unheld" {
  if (heldReviewWorktrees.has(resolve(worktreePath))) return "held";
  const candidate = /^review-PR(\d+)-(\d+)$/.exec(basename(worktreePath));
  if (!candidate) return "unheld";
  const claimsDir = join(dirname(dirname(resolve(worktreePath))), "state", "inflight", "review-workers");
  let names: string[];
  try { names = readdirSync(claimsDir); }
  catch (error) {
    const status = (error as NodeJS.ErrnoException).code === "ENOENT" ? "unheld" : "unknown";
    return status;
  }
  let unknown = false;
  for (const name of names) {
    if (!name.endsWith(".lock")) continue;
    try {
      const holder = JSON.parse(readFileSync(join(claimsDir, name), "utf8"));
      const run = typeof holder?.run_id === "string" ? /^review-PR(\d+)-\d+$/.exec(holder.run_id) : null;
      const expected = run && `review-worker-${createHash("sha256").update(holder.run_id).digest("hex")}.lock`;
      if (!run || expected !== name || !Number.isSafeInteger(holder.pid) || holder.pid <= 0) unknown = true;
      else if (run[1] === candidate[1]) return "held";
    } catch (error) {
      // A concurrently released file is absence; every other failed read is UNKNOWN.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unknown = true;
    }
  }
  return unknown ? "unknown" : "unheld";
}

export function reviewWorktreeIsHeld(worktreePath: string): boolean {
  return reviewWorktreeHoldState(worktreePath) !== "unheld";
}

/** Directory names never descended into by {@link newestActivityMs} — see its doc. */
const ACTIVITY_SKIP_DIRS = new Set([".git", "node_modules"]);

/** How many filesystem entries {@link newestActivityMs} will stat before giving up. */
export const ACTIVITY_WALK_ENTRY_CAP = 20_000;

/** Why {@link reapStaleWorktrees} left an entry alone — the "and why" half of its ledger row. */
export type WorktreeKeepReason =
  /** This process still owns the review using this exact checkout. */
  | "live-review"
  /** Shared review ownership could not be read; absence is not proven. */
  | "review-ownership-unknown"
  /** A run lock naming a pid that is currently alive. */
  | "live-pid"
  /** Registered on a branch still live upstream (an open, unmerged PR). */
  | "live-branch"
  /** Recent file activity somewhere in the tree — the W1-T378 age gate. */
  | "recent-activity"
  /** W1-T14319: recent activity, under a run lock written in ANOTHER pid namespace (or one recording none), whose pid is
   * therefore unprobeable from here — never a confirmed-dead pid. Past the age gate it is reaped like any other tree. */
  | "foreign-holder"
  /** The activity probe could not complete (unreadable, or past the entry cap), so liveness is UNKNOWN and the entry is kept.
   * An ambiguous signal keeps; it never destroys. */
  | "activity-unknown"
  /** A live process still works at or below this tree. */
  | "live-cwd"
  /** The bounded process census could not prove the tree unoccupied. */
  | "cwd-unknown"
  /** Removal itself failed — best-effort, the rest of the pass continues. */
  | "removal-failed"
  | "locked"
  /** Another pass in this process is already deciding or removing this tree. */
  | "reap-in-progress"
  /** The entry's own `.git` is present but could not be read or parsed, so whether an admin record exists in some parent clone
   * is UNKNOWABLE. An ambiguous signal keeps; it never destroys — the same doctrine `activity-unknown` applies one gate
   * above. See {@link planWorktreeRemoval}. */
  | "git-unreadable"
  /** W1-T2950: the candidate's or a registered worktree's canonical path could not be resolved, so registration could
   *  not be decided. Unknowable never destroys. */
  | "registration-undecidable"
  | "unpushed-commit"
  | "inflight-lock"
  | "work-undecidable";

/** Newest mtime in the tree, skipping .git and node_modules; keep if incomplete, since a partial maximum hides work
 * (W1-T378, W1-T350). */
export function newestActivityMs(dir: string, opts: ActivityWalkOpts = {}): TreeActivity {
  return settleReapStepsNow(activityWalk(dir, opts, {
    mtimes: (paths) => paths.map((path) => {
      try {
        return statSync(path).mtimeMs;
      } catch (e) {
        return failedActivityRead(e); // carries "gone" or "unreadable" to the walk
      }
    }),
    list: (dirs) => dirs.map((path) => {
      try {
        return fs.readdirSync(path, { withFileTypes: true });
      } catch (e) {
        return failedActivityRead(e); // carries "gone" or "unreadable" to the walk
      }
    }),
  }));
}

/** {@link newestActivityMs} off the event loop: the same walk, its reads awaited a batch at a time. */
export function newestActivityMsAsync(dir: string, opts: ActivityWalkOpts = {}): Promise<TreeActivity> {
  return settleReapStepsAwaited(activityWalk(dir, opts, {
    mtimes: (paths) => Promise.all(paths.map((path) => fs.promises.stat(path).then((s) => s.mtimeMs, failedActivityRead))),
    list: (dirs) => Promise.all(dirs.map((path) => fs.promises.readdir(path, { withFileTypes: true }).catch(failedActivityRead))),
  }));
}

type TreeActivity = { mtimeMs: number; complete: boolean };
type ActivityWalkOpts = { entryCap?: number; skipDirs?: ReadonlySet<string> };
type FailedActivityRead = "gone" | "unreadable";
type ActivityDirEntry = { name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean };
type MaybeAwaited<T> = T | Promise<T>;

/** GONE is not UNREADABLE: a path that vanished has nothing left to protect, any other failure is unknown. */
const failedActivityRead = (e: unknown): FailedActivityRead =>
  (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "gone" : "unreadable";

/** How many directories or files one step of the walk reads, so an awaited walk never floods the file thread pool. */
const ACTIVITY_WALK_BATCH = 64;

/** One step of a pass whose driver, not the pass, decides whether an answer is awaited. */
function* reapAnswer<T>(answer: MaybeAwaited<T>): Generator<unknown, T, unknown> {
  return (yield answer) as T;
}

/** Drive a pass whose every answer is already a value. */
function settleReapStepsNow<T>(pass: Generator<unknown, T, unknown>): T {
  let step = pass.next();
  while (!step.done) step = pass.next(step.value);
  return step.value;
}

/** Drive the same pass with each answer awaited. A rejection is thrown INTO the pass, where a synchronous throw would be. */
async function settleReapStepsAwaited<T>(pass: Generator<unknown, T, unknown>): Promise<T> {
  let step = pass.next();
  while (!step.done) {
    let answer: unknown;
    try {
      answer = await step.value;
    } catch (e) {
      step = pass.throw(e); // rethrown at the step that asked
      continue;
    }
    step = pass.next(answer);
  }
  return step.value;
}

function* activityWalk(dir: string, opts: ActivityWalkOpts, reads: {
  mtimes: (paths: string[]) => MaybeAwaited<Array<number | FailedActivityRead>>;
  list: (dirs: string[]) => MaybeAwaited<Array<ActivityDirEntry[] | FailedActivityRead>>;
}): Generator<unknown, TreeActivity, unknown> {
  const entryCap = opts.entryCap ?? ACTIVITY_WALK_ENTRY_CAP;
  const skipDirs = opts.skipDirs ?? ACTIVITY_SKIP_DIRS;
  // THE ROOT'S OWN MTIME IS THE FLOOR, so a just-created empty entry never reads as ancient.
  const [root] = yield* reapAnswer(reads.mtimes([dir]));
  if (typeof root !== "number") return { mtimeMs: 0, complete: root === "gone" };
  let newest = root;
  let visited = 0;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const dirs = stack.splice(-ACTIVITY_WALK_BATCH);
    const listings = yield* reapAnswer(reads.list(dirs));
    const paths: string[] = [];
    for (const [i, entries] of listings.entries()) {
      if (entries === "gone") continue; // vanished mid-walk — not unreadable
      if (entries === "unreadable") return { mtimeMs: newest, complete: false }; // unknown, never "old"
      for (const e of entries) {
        if (++visited > entryCap) return { mtimeMs: newest, complete: false };
        if (e.isSymbolicLink()) continue; // never follow — the node_modules symlink alone would leave the repo
        const p = join(dirs[i], e.name);
        if (e.isDirectory() && !skipDirs.has(e.name)) stack.push(p);
        paths.push(p); // A directory's OWN mtime counts too: it advances when a file is created or deleted in it.
      }
    }
    while (paths.length > 0) {
      for (const m of yield* reapAnswer(reads.mtimes(paths.splice(-ACTIVITY_WALK_BATCH)))) {
        // A single vanished entry mid-walk is someone else's cleanup, not an unreadable tree.
        if (typeof m === "number" && m > newest) newest = m;
      }
    }
  }
  return { mtimeMs: newest, complete: true };
}

/** What a cadence reap pass did, by dir/lock name (not full path). */
export interface WorktreeReapSummary {
  /** Worktree directories force-removed (git-invisible, detached-HEAD orphan, or a registered branch confirmed merged/deleted
   * upstream — always past the age gate). */
  reaped: string[];
  /** Widowed `<name>.lock` AND `<name>.base` files removed because `<name>/` no longer exists (W1-T2628 widened this sweep
   * from `.lock`-only to include `.base`). */
  reapedLocks: string[];
  /** Entries deliberately left: a live pid, a branch still live upstream, or too young. */
  kept: string[];
  /** The same entries as `kept`, each paired with why it survived, so a pass that keeps everything is diagnosable rather than
   * silent. Optional so three-field literals keep typechecking; {@link reapStaleWorktrees} always populates it (W1-T378). */
  keptReasons?: Array<{ name: string; reason: WorktreeKeepReason; error?: string }>;
}

export interface WorktreeReapOpts {
  /** Injectable liveness probe, defaulting to {@link defaultIsPidAlive} and called as `isPidAlive(pid, info)`. The second
   * argument lets a caller supply a start-time-aware predicate (see {@link worktreeLockIsPidAlive}) without this reaper
   * knowing anything about pid reuse (W1-T406). */
  isPidAlive?: (pid: number, info: RunLockInfo) => boolean;
  /** This reaper's own pid namespace, compared against a lock's `pidNs` (W1-T14319). Defaults to {@link readPidNamespace}
   * on `/proc/self/ns/pid`; undefined (off Linux) proves no lock same-namespace. */
  pidNamespace?: () => string | undefined;
  /** Age ceiling (ms) below which a terminal-looking entry is still protected — the same create-before-lock and
   * branch-not-yet-pushed race {@link DEFAULT_PRUNE_GRACE_MS} covers in pruneStaleRuns. Default {@link
   * DEFAULT_WORKTREE_REAP_GRACE_MS}, this reaper's OWN ceiling rather than pruneGraceMs (W1-T378). */
  maxAgeMs?: number;
  /** Injectable clock (tests). Defaults to Date.now. */
  now?: () => number;
  /** Whether `branch` (in `repoDir`) is still live upstream — true means KEEP, fail closed. Defaults to {@link
   * defaultBranchIsLiveUpstream} (an `origin` ls-remote). */
  branchIsLiveUpstream?: (branch: string, repoDir: string) => boolean;
  /** W1-T2950: canonical-path resolver for the registration identity compare. Injectable so a test can drive the
   *  UNDECIDABLE arm — the one where the comparison cannot be made — without an unreadable real filesystem. Defaults to
   *  `realpathSync`. */
  realpath?: (p: string) => string;
  /** The tree-activity probe the age gate measures against. Injectable so a test asserts the boundary without a deep fixture
   * per case. Defaults to {@link newestActivityMs}, the REAL bounded walk, which the fixture-free tests drive (W1-T378). */
  newestActivity?: (dir: string) => { mtimeMs: number; complete: boolean };
  /** Last keep gate before removal; defaults to the bounded kernel process cwd census. */
  processCwdCensus?: (path: string) => ProcessCwdCensus;
  /** SURVEY ONLY when true: an entry that would be reaped is still recorded in `reaped` and `reapedLocks`, so a caller can
   * ledger exactly what it would reclaim, but nothing is removed from disk. Mirrors {@link reapStaleClones}'s own `dryRun`.
   * Default false, unchanged for every existing caller (W1-T406). */
  dryRun?: boolean;
  /** Optional absolute worktree paths to evaluate instead of enumerating `root`. This is for git-registration-derived
   * candidates such as {@link unmanagedWorktreeLanes}: the removal and keep predicates stay here, but no directory walk over
   * the candidates' common parent is introduced. */
  candidatePaths?: readonly string[];
  /** Lane-only safety gates, applied before age can permit removal (W1-T4065). */
  keepReason?: (path: string, branch?: string) => WorktreeKeepReason | undefined;
  /** Observe a directory before any removal, so census bytes survive an armed pass. */
  onCandidate?: (path: string) => void;
  onEnumerationError?: (error: unknown) => void;
}

/** Match the lock writer with isHolderStale using pid and startedAt. A reused container PID
 * kept stale work (W1-T406, W1-T396, W1-T368). Keep RunLockInfo host-free for hostname changes. */
export function worktreeLockIsPidAlive(
  pid: number,
  info: RunLockInfo,
  deps: Partial<IsHolderStaleOpts> = {},
): boolean {
  return !isHolderStale({ pid, startedAt: info.startedAt }, { isPidAlive: defaultIsPidAlive, ...deps });
}

/** Resolve a linked worktree's parent repoDir from its OWN `.git` gitdir pointer rather than assuming one. Null when
 * `entryPath` is not a linked worktree at all — exactly the hole-(1) debris this covers. */
function resolveWorktreeRepoDir(entryPath: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(join(entryPath, ".git"), "utf8");
  } catch {
    return null;
  }
  const m = raw.match(/^gitdir:\s*(.+?)\s*$/m);
  if (!m) return null;
  const gitdir = m[1];
  const marker = `${sep}.git${sep}worktrees${sep}`;
  const idx = gitdir.indexOf(marker);
  return idx === -1 ? null : gitdir.slice(0, idx);
}

/** A linked worktree's registration state, read from ITS OWN resolved repo. */
interface WorktreeRegistration {
  repoDir: string;
  /** undefined when registered but on a DETACHED HEAD — hole (3): a `sweep-*` dir interrupted before `checkout -B` never gets
   * a branch to check upstream. */
  branch?: string;
}

/** W1-T2950: the registration lookup's THREE outcomes. `unregistered` is a PROVEN no-match — hole-(1) debris, safe to treat
 * as terminal. `undecidable` is "the comparison could not be made", which must never be spelled the same way: conflating them
 * is how a live lane gets destroyed. */
type WorktreeRegistrationLookup =
  | ({ kind: "registered" } & WorktreeRegistration)
  | { kind: "unregistered" }
  | { kind: "undecidable" };

/** Canonical filesystem identity for one path, or `undefined` when it cannot be resolved. `realpathSync` because git reports
 * a CANONICAL worktree path while a caller may hold any spelling that reaches the same inode. Bounded and synchronous, to
 * match this already-synchronous reaper. */
function canonicalIdentity(
  path: string,
  realpath: (p: string) => string = realpathSync,
): { kind: "resolved"; identity: string } | { kind: "unresolvable" } {
  try {
    return { kind: "resolved", identity: realpath(path) };
  } catch {
    // The distinction is CARRIED, not erased: "could not resolve" is a different answer from "does
    // not match", and folding them into one bare `undefined` is how a live lane gets destroyed.
    return { kind: "unresolvable" };
  }
}

/** Match this worktree in its repo's git worktree list by identity. macOS /private aliases
 * once bypassed branchIsLiveUpstream (W1-T2950). Keep original paths in removals and ledger rows.
 * Failed canonicalization is undecidable and keeps the tree (W1-T378/W1-T381). */
function* resolveWorktreeRegistration(
  entryPath: string,
  realpath: (p: string) => string,
  registeredWorktrees: WorktreeReapPorts["registeredWorktrees"],
): Generator<unknown, WorktreeRegistrationLookup, unknown> {
  const repoDir = resolveWorktreeRepoDir(entryPath);
  if (!repoDir) return { kind: "unregistered" };
  const candidate = canonicalIdentity(entryPath, realpath);
  if (candidate.kind === "unresolvable") return { kind: "undecidable" };
  const listed = yield* reapAnswer(registeredWorktrees(repoDir));
  if (listed === undefined) return { kind: "undecidable" };
  for (const entry of listed) {
    const registered = canonicalIdentity(entry.path, realpath);
    if (registered.kind === "unresolvable") return { kind: "undecidable" };
    if (registered.identity === candidate.identity) return { kind: "registered", repoDir, branch: entry.branch };
  }
  return { kind: "unregistered" };
}

/** HOW to remove a candidate, never WHETHER: `git-remove` clears the admin record, `rm-only` only the tree, `keep`
 * nothing. */
export type WorktreeRemovalPlan =
  | { kind: "git-remove"; repoDir: string }
  | { kind: "rm-only"; repoDir?: string }
  | { kind: "keep" };

/**
 * Plan from the entry's own .git: registered trees need git-remove; unreadable .git keeps (docs/forensics/worker.md).
 */
export function planWorktreeRemoval(
  entryPath: string,
  registration: WorktreeRegistration | null,
  fsImpl: Pick<typeof fs, "lstatSync" | "existsSync"> = fs,
): WorktreeRemovalPlan {
  // The parent already told us it registers this path — that IS the linked case, and no re-reading of `.git` can contradict a
  // lookup that just succeeded against the real repo.
  if (registration) return { kind: "git-remove", repoDir: registration.repoDir };

  let gitStat: { isDirectory(): boolean };
  try {
    gitStat = fsImpl.lstatSync(join(entryPath, ".git"));
  } catch (e) {
    // ENOENT is "not a worktree" — reapable, and the ONLY error shape that is. Anything else (EACCES, EIO, a `.git` we can
    // see but not stat) leaves the question open, so it keeps.
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "rm-only" } : { kind: "keep" };
  }
  if (gitStat.isDirectory()) return { kind: "rm-only" }; // standalone clone — owns its own records

  const repoDir = resolveWorktreeRepoDir(entryPath);
  if (!repoDir) return { kind: "keep" }; // a `.git` FILE we could not read or parse — unknowable
  // Parsed, but the parent is gone: nothing can hold a record for this tree, so `rmSync` is the only primitive left and is
  // safe precisely because the parent is confirmed absent.
  if (!fsImpl.existsSync(repoDir)) return { kind: "rm-only" };
  // Parent present but not registering this path — the record is already gone. Prune behind the removal anyway; it is
  // idempotent and collects anything the registration lookup missed.
  return { kind: "rm-only", repoDir };
}

/**
 * Throws so the reaper records `removal-failed`. `--force` is deliberate: stale run worktrees are nearly always dirty.
 */
function executeWorktreeRemoval(
  entryPath: string,
  // `keep` is excluded at the type level, not merely by convention: the caller must have already acted on it (by keeping the
  // entry) before anything here could destroy something.
  plan: Exclude<WorktreeRemovalPlan, { kind: "keep" }>,
  initializing: boolean,
): void {
  if (plan.kind === "git-remove") {
    // Pinned through the hardened leaf, which refuses a config key the harness never writes.
    hostWorktreeGit(plan.repoDir, ["worktree", "remove", "--force", ...(initializing ? ["--force"] : []), entryPath]);
    return;
  }
  fs.rmSync(entryPath, { recursive: true, force: true });
  if (!plan.repoDir) return;
  try {
    execFileSync("git", ["-C", plan.repoDir, "worktree", "prune"], { stdio: "pipe" });
  } catch {
    // Best-effort, and never a reason to report the removal itself as failed: the tree IS gone, and `prune` is
    // level-triggered — the next pass (or pruneStaleRuns) collects the record.
  }
}

/** {@link executeWorktreeRemoval} off the event loop. `lastLook` runs in the same turn that starts the removal, so nothing
 * in this process can take the tree between the two; its reason, when it gives one, is returned and the tree is left. */
async function removeReapedTreeAsync(
  entryPath: string,
  plan: Exclude<WorktreeRemovalPlan, { kind: "keep" }>,
  initializing: boolean,
  lastLook: () => ReapStandDown | undefined,
): Promise<ReapStandDown | undefined> {
  if (plan.kind === "git-remove") {
    let refused: ReapStandDown | undefined;
    const beforeSpawn = (): void => {
      refused = lastLook();
      if (refused !== undefined) throw new Error(`the reap stood down: ${refused}`);
    };
    try {
      await hostWorktreeGitAsync(plan.repoDir,
        ["worktree", "remove", "--force", ...(initializing ? ["--force"] : []), entryPath], { beforeSpawn });
    } catch (e) {
      if (refused === undefined) throw e;
    }
    return refused;
  }
  const refused = lastLook();
  if (refused !== undefined) return refused;
  await fs.promises.rm(entryPath, { recursive: true, force: true });
  if (plan.repoDir) {
    try {
      await reapGitRead(plan.repoDir, ["worktree", "prune"]);
    } catch {
      // Best-effort, as in the synchronous removal: the tree IS gone, and the next pass collects the record.
    }
  }
  return undefined;
}

/** FAIL CLOSED: only git's exit 2 says the branch is gone. */
function defaultBranchIsLiveUpstream(branch: string, repoDir: string): boolean {
  try {
    execFileSync("git", ["-C", repoDir, "ls-remote", "--exit-code", "--heads", "origin", branch], {
      stdio: "pipe",
    });
    return true; // still on origin — merged-with-branch-kept, or simply not deleted yet
  } catch (e) {
    return (e as { status?: number }).status !== 2; // 2 == git's own "no matching refs"
  }
}

/** {@link defaultBranchIsLiveUpstream} off the event loop, failing closed the same way. */
async function defaultBranchIsLiveUpstreamAsync(branch: string, repoDir: string): Promise<boolean> {
  try {
    await reapGitRead(repoDir, ["ls-remote", "--exit-code", "--heads", "origin", branch]);
    return true;
  } catch (e) {
    return (e as { code?: unknown }).code !== 2; // `execFile` reports the exit status as `code`
  }
}

/** One `ls-remote` per repository for a whole pass. It can only KEEP a tree: a listed branch, or a listing that failed, is
 * live. A branch it does not list may have been pushed since, so {@link worktreeReapPass} asks about it again by name. */
function upstreamHeadsListing(): (branch: string, repoDir: string) => Promise<boolean> {
  const byRepo = new Map<string, Promise<ReadonlySet<string> | undefined>>();
  return async (branch, repoDir) => {
    let listing = byRepo.get(repoDir);
    if (listing === undefined) {
      listing = reapGitRead(repoDir, ["ls-remote", "--heads", "origin"]).then(
        (out) => new Set(out.split("\n").map((line) => line.split("\t")[1] ?? "")),
        () => undefined, // Reason: an unread remote proves no branch gone, so every branch of this repository stays live.
      );
      byRepo.set(repoDir, listing);
    }
    const heads = await listing;
    return heads === undefined || heads.has(`refs/heads/${branch}`);
  };
}

/** Why a removal stood down at the last look: a keep reason, or the tree was already gone. */
type ReapStandDown = WorktreeKeepReason | "vanished";

/** What one reap pass reads and destroys. The GATES live once, in {@link worktreeReapPass}; only these answers differ
 * between the synchronous reaper and the awaited one. */
interface WorktreeReapPorts {
  /** Answers are awaited, so other work in this process runs between two gates. */
  awaited: boolean;
  registeredWorktrees: (repoDir: string) => MaybeAwaited<RegisteredWorktree[] | undefined>;
  /** The live-branch gate's answer; `branchIsLiveUpstream` confirms a "gone" before an awaited pass removes. */
  branchLooksLive: (branch: string, repoDir: string) => MaybeAwaited<boolean>;
  branchIsLiveUpstream: (branch: string, repoDir: string) => MaybeAwaited<boolean>;
  newestActivity: (dir: string) => MaybeAwaited<TreeActivity>;
  removeTree: (entryPath: string, plan: Exclude<WorktreeRemovalPlan, { kind: "keep" }>, initializing: boolean,
    lastLook: () => ReapStandDown | undefined) => MaybeAwaited<ReapStandDown | undefined>;
}

/** Trees a pass in this process is deciding on or removing now. Two overlapping passes never both reap one. */
const treesBeingReaped = new Set<string>();

/** Yield each entry while this pass holds its claim; an entry another pass holds goes to `onHeld` instead. */
function* claimReapEntries<T extends { path: string }>(entries: readonly T[], onHeld: (entry: T) => void): Generator<T, void> {
  for (const entry of entries) {
    const tree = resolve(entry.path);
    if (treesBeingReaped.has(tree)) {
      onHeld(entry);
      continue;
    }
    treesBeingReaped.add(tree);
    try {
      yield entry;
    } finally {
      treesBeingReaped.delete(tree);
    }
  }
}

/** The reason in a worktree's own admin `locked` file, or undefined when git holds no lock on it. */
function worktreeGitLockReason(entryPath: string): string | undefined {
  const gitdir = readFileSync(join(entryPath, ".git"), "utf8").match(/^gitdir:\s*(.+?)\s*$/m)![1];
  try {
    return readFileSync(join(resolve(entryPath, gitdir), "locked"), "utf8").replace(/\n$/, "");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return undefined;
  }
}

/** Backstop for pruneStaleRuns' gaps: keep live pids and upstream branches. Uses {@link planWorktreeRemoval} (W1-T175). */
export function reapStaleWorktrees(root: string, opts: WorktreeReapOpts = {}): WorktreeReapSummary {
  const branchIsLiveUpstream = opts.branchIsLiveUpstream ?? defaultBranchIsLiveUpstream;
  return settleReapStepsNow(worktreeReapPass(root, opts, {
    awaited: false,
    registeredWorktrees: listRegisteredWorktrees,
    branchLooksLive: branchIsLiveUpstream,
    branchIsLiveUpstream,
    newestActivity: opts.newestActivity ?? newestActivityMs,
    removeTree: (entryPath, plan, initializing, lastLook) => {
      const refused = lastLook();
      if (refused === undefined) executeWorktreeRemoval(entryPath, plan, initializing);
      return refused;
    },
  }));
}

export type AsyncWorktreeReapOpts = Omit<WorktreeReapOpts, "onCandidate" | "branchIsLiveUpstream"> & {
  onCandidate?: (path: string) => MaybeAwaited<void>;
  branchIsLiveUpstream?: (branch: string, repoDir: string) => MaybeAwaited<boolean>;
};

/** Async reaper with the same gates; reread mutable facts in the turn that starts removal. */
export async function reapStaleWorktreesAsync(root: string, opts: AsyncWorktreeReapOpts = {}): Promise<WorktreeReapSummary> {
  return settleReapStepsAwaited(worktreeReapPass(root, opts, {
    awaited: true,
    registeredWorktrees: listRegisteredWorktreesAsync,
    branchLooksLive: opts.branchIsLiveUpstream ?? upstreamHeadsListing(),
    branchIsLiveUpstream: opts.branchIsLiveUpstream ?? defaultBranchIsLiveUpstreamAsync,
    newestActivity: opts.newestActivity ?? newestActivityMsAsync,
    removeTree: removeReapedTreeAsync,
  }));
}

function* worktreeReapPass(
  root: string,
  opts: AsyncWorktreeReapOpts,
  ports: WorktreeReapPorts,
): Generator<unknown, WorktreeReapSummary, unknown> {
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const ownPidNs = (opts.pidNamespace ?? readPidNamespace)();
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_WORKTREE_REAP_GRACE_MS;
  const now = opts.now ?? (() => Date.now());
  const processCwdCensus = opts.processCwdCensus
    ?? ((path: string) => readBoundedProcessCwdCensus(path, { skipNamespaceInit: true, readOwnPidNs: () => ownPidNs }));
  const dryRun = opts.dryRun ?? false;
  const reaped: string[] = [];
  const reapedLocks: string[] = [];
  const kept: string[] = [];
  const keptReasons: Array<{ name: string; reason: WorktreeKeepReason; error?: string }> = [];
  const keep = (name: string, reason: WorktreeKeepReason, error?: string): void => {
    kept.push(name);
    keptReasons.push({ name, reason, ...(error === undefined ? {} : { error }) });
  };

  const candidatePaths = opts.candidatePaths;
  let entries: Array<{ name: string; path: string }>;
  let rootEntries: string[] = [];
  try {
    if (candidatePaths !== undefined) {
      entries = candidatePaths.map((path) => ({ name: path, path }));
    } else {
      rootEntries = fs.readdirSync(root);
      entries = rootEntries.map((name) => ({ name, path: join(root, name) }));
    }
  } catch (e) {
    opts.onEnumerationError?.(e);
    return { reaped, reapedLocks, kept, keptReasons }; // unreadable root — best-effort, never throws
  }

  // Who holds the tree now. LIVE pid or review: never reaped, the same guard pruneStaleRuns applies.
  const holderOf = (entryPath: string): { keep?: WorktreeKeepReason; confirmedDead: boolean; foreign: boolean } => {
    const reviewHold = reviewWorktreeHoldState(entryPath);
    if (reviewHold !== "unheld") {
      return { keep: reviewHold === "held" ? "live-review" : "review-ownership-unknown", confirmedDead: false, foreign: false };
    }
    const lockRead = readRunLock(entryPath);
    if (lockRead.kind !== "live") return { confirmedDead: false, foreign: false };
    if (isPidAlive(lockRead.info.pid, lockRead.info)) return { keep: "live-pid", confirmedDead: false, foreign: false };
    // A confirmed-dead lock writer outranks mtimes (W1-T381). Only probe a PID in this
    // namespace. Missing or foreign namespace evidence can hide a live sibling (W1-T14319).
    const confirmedDead = ownPidNs !== undefined && lockRead.info.pidNs === ownPidNs;
    return { confirmedDead, foreign: !confirmedDead };
  };
  // AGE GATE: newest mtime ANYWHERE IN THE TREE; an incomplete probe keeps (W1-T378). Recent activity never rescues a
  // lock whose pid is confirmed dead (W1-T381).
  const ageKeep = (holder: ReturnType<typeof holderOf>, activity: TreeActivity): WorktreeKeepReason | undefined => {
    if (!activity.complete) return "activity-unknown";
    if (holder.confirmedDead || now() - activity.mtimeMs >= maxAgeMs) return undefined;
    return holder.foreign ? "foreign-holder" : "recent-activity";
  };

  for (const { name, path: entryPath } of claimReapEntries(entries, (held) => keep(held.name, "reap-in-progress"))) {
    if (name.endsWith(".lock")) continue; // widowed-lock pass below, after dirs settle
    let isDir: boolean;
    try {
      isDir = statSync(entryPath).isDirectory();
    } catch {
      continue; // vanished between readdir and stat — someone else's cleanup won the race
    }
    if (!isDir) continue;
    yield* reapAnswer(opts.onCandidate?.(entryPath));

    const holder = holderOf(entryPath);
    if (holder.keep !== undefined) {
      keep(name, holder.keep);
      continue;
    }

    // A branch still live upstream is KEPT regardless of age, since a `sweep-*` dir writes no lock.
    const lookup = yield* resolveWorktreeRegistration(entryPath, opts.realpath ?? realpathSync, ports.registeredWorktrees);
    // W1-T2950: an undecidable registration is NOT a proven absence of one — it keeps, before any age or activity gate can
    // reach a removal decision on evidence that was never established.
    if (lookup.kind === "undecidable") {
      keep(name, "registration-undecidable");
      continue;
    }
    const registration = lookup.kind === "registered" ? { repoDir: lookup.repoDir, branch: lookup.branch } : null;
    const branch = registration?.branch;
    if (registration && branch && (yield* reapAnswer(ports.branchLooksLive(branch, registration.repoDir)))) {
      keep(name, "live-branch");
      continue;
    }
    const additionalReason = opts.keepReason?.(entryPath, branch);
    if (additionalReason !== undefined) {
      keep(name, additionalReason);
      continue;
    }

    // Terminal by every available signal: no live pid, and git either no longer registers this directory, registers it on a
    // detached HEAD, or its branch is confirmed gone upstream.
    const activityReason = ageKeep(holder, yield* reapAnswer(ports.newestActivity(entryPath)));
    if (activityReason !== undefined) {
      keep(name, activityReason);
      continue;
    }
    if (ports.awaited) {
      // The pass's one listing is by now older than the walk: ask about THIS branch again, as late as an awaited read can be.
      if (registration && branch && (yield* reapAnswer(ports.branchIsLiveUpstream(branch, registration.repoDir)))) {
        keep(name, "live-branch");
        continue;
      }
      if (!existsSync(entryPath)) continue; // removed while an answer was awaited — someone else's cleanup won the race
    }
    // HOW to remove it, decided BEFORE anything is destroyed: a linked worktree must die through its parent, or its record is
    // stranded `prunable`. `registration` is the live-branch gate's own lookup.
    const removalPlan = planWorktreeRemoval(entryPath, registration);
    if (removalPlan.kind === "keep") {
      keep(name, "git-unreadable"); // unknowable `.git` — the ambiguous signal keeps, as always
      continue;
    }
    try {
      const lockReason = removalPlan.repoDir ? worktreeGitLockReason(entryPath) : undefined;
      if (lockReason !== undefined && lockReason !== "initializing") {
        keep(name, "locked");
        continue;
      }
      // The gates that must hold at the instant of removal, in their order above.
      const lastLook = (): ReapStandDown | undefined => {
        if (ports.awaited) {
          if (!existsSync(entryPath)) return "vanished";
          const holderNow = holderOf(entryPath);
          // Only a tree about to be removed reaches this second walk, and the first has just warmed its reads.
          const changed = holderNow.keep ?? opts.keepReason?.(entryPath, branch)
            ?? ageKeep(holderNow, (opts.newestActivity ?? newestActivityMs)(entryPath));
          if (changed !== undefined) return changed;
          if (removalPlan.repoDir && worktreeGitLockReason(entryPath) !== lockReason) return "locked";
        }
        // The kernel reports canonical cwds. A tree that vanished mid-pass has nothing left to occupy.
        let canonicalPath: string | undefined;
        try {
          canonicalPath = realpathSync(entryPath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        const cwdCensus = canonicalPath === undefined ? undefined : processCwdCensus(canonicalPath);
        if (cwdCensus?.state === "occupied") return "live-cwd";
        return cwdCensus?.state === "unknown" && cwdCensus.reason !== "proc_absent" ? "cwd-unknown" : undefined;
      };
      const standDown = dryRun ? lastLook()
        : yield* reapAnswer(ports.removeTree(entryPath, removalPlan, lockReason !== undefined, lastLook));
      if (standDown === "vanished") continue;
      if (standDown !== undefined) {
        keep(name, standDown);
        continue;
      }
      if (!dryRun) {
        removeRunLock(entryPath); // clear the sibling lock so it can't linger widowed
        // The base record is a sibling FILE on disk, so its cleanup belongs INSIDE the dryRun guard: removing it during a survey would
        // destroy state while claiming only to look. One orphan per reap otherwise (W1-T406 x W1-T405 merge resolution).
        removeWorktreeBase(entryPath);
      }
      reaped.push(name); // SURVEY (dryRun) or real removal — either way this is what qualified
    } catch (e) {
      const stderr = (e as { stderr?: Buffer | string })?.stderr?.toString();
      const error = stderr || String((e as Error)?.message ?? e);
      keep(name, "removal-failed", error);
    }
  }

  // Remove `.lock`/`.base` siblings of vanished worktrees, which would read as live (W1-T2628).
  const widowSuffixes = [".lock", ".base"];
  for (const name of rootEntries) {
    const suffix = widowSuffixes.find((s) => name.endsWith(s));
    if (!suffix) continue;
    const dirPath = join(root, name.slice(0, -suffix.length));
    if (existsSync(dirPath)) continue; // owning worktree still present — not widowed
    try {
      if (!dryRun) unlinkSync(join(root, name));
      reapedLocks.push(name); // SURVEY (dryRun) or real removal — same "qualified" meaning as above
    } catch {
      // best-effort
    }
  }

  return { reaped, reapedLocks, kept, keptReasons };
}

/** Run the same worktree reaper for sweep and the daemon and record its outcome in the ledger.
 * With a canonical repo, also run config-lock cleanup on that cadence. Either guard can proceed if the other fails. */
export async function runWorktreeReapRung(
  config: Config,
  log: (step: string, extra?: Record<string, unknown>) => void,
  deps: {
    configLockRepoDir?: string;
    configLock?: ConfigLockReclaimOpts;
    reclaimConfigLock?: typeof reclaimStaleConfigLock;
    reap?: (root: string, opts: WorktreeReapOpts) => MaybeAwaited<WorktreeReapSummary>;
    pidNamespace?: () => string | undefined;
  } = {},
): Promise<WorktreeReapSummary> {
  let reapSummary: WorktreeReapSummary = { reaped: [], reapedLocks: [], kept: [] };
  try {
    const reap = deps.reap ?? reapStaleWorktreesAsync;
    const opts = deps.pidNamespace === undefined ? {} : { pidNamespace: deps.pidNamespace };
    reapSummary = await reap(worktreesDir(config), opts);
    if (reapSummary.reaped.length || reapSummary.reapedLocks.length) log("worktree.reaped", { ...reapSummary });
    // Indeterminate activity or process cwd can keep an otherwise reapable tree indefinitely.
    // Report those decisions even when nothing was reaped. Ordinary keeps stay quiet.
    const undecidable = (reapSummary.keptReasons ?? [])
      .filter(({ reason }) => reason === "activity-unknown" || reason === "cwd-unknown");
    if (undecidable.length) {
      log("worktree.reap.undecidable", { kept: undecidable.map(({ name }) => name), keptReasons: undecidable });
    }
  } catch (e) {
    log("worktree.reap.error", { error: String((e as Error)?.message ?? e) });
  }
  if (deps.configLockRepoDir !== undefined) {
    runConfigLockReclaimRung(deps.configLockRepoDir, log, {
      configLock: deps.configLock,
      reclaim: deps.reclaimConfigLock,
    });
  }
  return reapSummary;
}

function mergeWorktreeReapSummaries(summaries: readonly WorktreeReapSummary[]): WorktreeReapSummary {
  return {
    reaped: summaries.flatMap((s) => s.reaped),
    reapedLocks: summaries.flatMap((s) => s.reapedLocks),
    kept: summaries.flatMap((s) => s.kept),
    keptReasons: summaries.flatMap((s) => s.keptReasons ?? []),
  };
}

async function laneSizeBytes(path: string): Promise<number> {
  const out = await new Promise<string>((resolve, reject) => {
    execFile("du", ["-sk", path], { encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  const kilobytes = out.trim().split(/\s+/)[0];
  const bytes = Number(kilobytes) * 1024;
  if (!kilobytes || !Number.isFinite(bytes) || bytes < 0) throw new Error(`invalid disk usage for ${path}: ${out}`);
  return bytes;
}

function laneWorkKeepReason(config: Config, path: string, branch?: string): WorktreeKeepReason | undefined {
  // Missing is the only lock/stat failure that proves absence; every other failure keeps.
  const present = (p: string): boolean => {
    try {
      lstatSync(p);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  };
  if (present(runLockPath(path)) && readRunLock(path).kind !== "live") return "work-undecidable";
  const taskId = [branch ?? "", basename(path)].map((name) => name.match(/^run-(W\d+-T\d+)-\d+$/)?.[1]).find(Boolean);
  if (taskId && present(join(config.root, "state", "inflight", `${taskId}.lock`))) return "inflight-lock";
  if (!present(join(path, ".git"))) return undefined;
  // W1-T6133: an agent session wrote this tree, so every read goes through the leaf; a pointer it refuses
  // throws WorktreePointerRefusedError, and runAdhocLaneReapRung's keepReason KEEPS the lane for it.
  const git = (...args: string[]): string => hostWorktreeGit(path, args);
  const exclusions = ["--remotes"];
  const remoteRefs = git("for-each-ref", "--format=%(refname)", "refs/remotes/");
  if (!remoteRefs.trim()) {
    // A remote-less linked lane inherits the primary checkout's history; only lane-only commits protect it.
    const dirs = git("rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").trim().split("\n");
    // `main-worktree/HEAD` is the common dir's HEAD, read through the pinned gitdir rather than a path it named.
    if (dirs[0] !== dirs[1]) exclusions.push(git("rev-parse", "--verify", "main-worktree/HEAD").trim());
  }
  const unpushed = git("rev-list", "--max-count=1", "HEAD", "--not", ...exclusions);
  return unpushed.trim() ? "unpushed-commit" : undefined;
}

/** Survey-first lane reap (W1-T4065); disk pressure changes only the age gate. */
export async function runAdhocLaneReapRung(
  config: Config,
  log: (step: string, extra?: Record<string, unknown>) => void,
  deps: {
    root?: () => string;
    reap?: (root: string, opts: AsyncWorktreeReapOpts) => WorktreeReapSummary | Promise<WorktreeReapSummary>;
    /** Survey-only while this reads false — the shipped default. See the doc above. */
    enabled?: () => boolean;
    maxAgeMs?: number;
    isPidAlive?: (pid: number, info: RunLockInfo) => boolean;
    pidNamespace?: () => string | undefined;
    /** W1-T2847 design (vi), the REPORTING half. When given, the parent checkout whose registration is read for lanes outside
     * BOTH managed roots — see {@link unmanagedWorktreeLanes}. Omitted ⇒ that report is skipped entirely. */
    repoDir?: string;
    listUnmanaged?: typeof unmanagedWorktreeLanes;
    diskHeadroom?: (path: string) => { freeBytes?: number; totalBytes?: number };
    sizeBytes?: (path: string) => number | undefined | Promise<number | undefined>;
  } = {},
): Promise<WorktreeReapSummary | null> {
  const summaries: WorktreeReapSummary[] = [];
  const sizes = new Map<string, number | undefined>();
  let root = "";
  let enabled = false;
  let graceMs = deps.maxAgeMs ?? ADHOC_LANE_REAP_GRACE_MS;
  let fraction: number | null = null;
  let error: string | undefined;
  try {
    enabled = (deps.enabled ?? (() => false))();
    const reap = deps.reap ?? reapStaleWorktreesAsync;
    root = (deps.root ?? (() => adhocLaneRoot(config)))();
    try {
      const disk = (deps.diskHeadroom ?? ((path: string) => {
        while (!existsSync(path) && dirname(path) !== path) path = dirname(path);
        const stat = statfsSync(path);
        return { freeBytes: stat.bavail * stat.bsize, totalBytes: stat.blocks * stat.bsize };
      }))(root);
      if (Number.isFinite(disk.freeBytes) && disk.freeBytes! >= 0 &&
          Number.isFinite(disk.totalBytes) && disk.totalBytes! > 0) {
        fraction = Math.min(1, disk.freeBytes! / disk.totalBytes!);
        graceMs *= fraction;
      }
    } catch (e) {
      log("adhoc_lane.reap.headroom_error", { error: String(e) });
    }
    const baseOpts = {
      dryRun: !enabled,
      maxAgeMs: graceMs,
      isPidAlive: deps.isPidAlive ?? worktreeLockIsPidAlive,
      ...(deps.pidNamespace === undefined ? {} : { pidNamespace: deps.pidNamespace }),
      onEnumerationError: (e: unknown): void => {
        // W1-T13789: a lanes root that was never made is a survey of zero lanes.
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return;
        error = String(e);
        log("adhoc_lane.reap.enumeration_error", { root, error });
      },
      // Sequential observation bounds sizing to one child; cache known and unknown sizes per pass.
      onCandidate: async (path: string): Promise<void> => {
        if (sizes.has(path)) return;
        try {
          const bytes = await (deps.sizeBytes ?? laneSizeBytes)(path);
          sizes.set(path, bytes !== undefined && Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined);
        } catch (e) {
          sizes.set(path, undefined);
          log("adhoc_lane.reap.measurement_error", { path, error: String(e) });
        }
      },
      keepReason: (path: string, branch?: string): WorktreeKeepReason | undefined => {
        try {
          return laneWorkKeepReason(config, path, branch);
        } catch (e) {
          log("adhoc_lane.reap.work_undecidable", { path, error: String(e), pointer_refused: e instanceof WorktreePointerRefusedError });
          return "work-undecidable";
        }
      },
    };
    const engineRoot = engineTreesRoot(join(config.root, "state"));
    const rootOverlapsEngineStore = pathsOverlap(root, engineRoot);
    const rootSummary = rootOverlapsEngineStore
      ? { reaped: [], reapedLocks: [], kept: [], keptReasons: [] }
      : await reap(root, baseOpts);
    if (rootOverlapsEngineStore) log("adhoc_lane.reap.root_skipped", { root, engine_root: engineRoot, reason: "overlaps-engine-store" });
    summaries.push(rootSummary);
    // The survey is the deliverable while disarmed, so ledger it (W1-T406).
    if (rootSummary.reaped.length || rootSummary.reapedLocks.length) {
      log("adhoc_lane.reap", {
        dry_run: !enabled,
        root,
        reaped: rootSummary.reaped.length,
        reaped_locks: rootSummary.reapedLocks.length,
      });
    }
    // Sweep unmanaged lanes via `candidatePaths`, never by walking a parent directory.
    if (deps.repoDir !== undefined) {
      const engineOwned: string[] = [];
      const unmanaged = (deps.listUnmanaged ?? unmanagedWorktreeLanes)(config, deps.repoDir, undefined, (path) => engineOwned.push(path));
      if (unmanaged.length || engineOwned.length) {
        const unmanagedSummary = unmanaged.length ? await reap(root, { ...baseOpts, candidatePaths: unmanaged }) : undefined;
        if (unmanagedSummary) summaries.push(unmanagedSummary);
        log("adhoc_lane.unmanaged", {
          count: unmanaged.length,
          lanes: unmanaged,
          engine_owned: engineOwned.length,
          dry_run: !enabled,
          reaped: unmanagedSummary?.reaped.length ?? 0,
          reaped_locks: unmanagedSummary?.reapedLocks.length ?? 0,
        });
      }
    }
    const summary = mergeWorktreeReapSummaries(summaries);
    // W1-T378's doctrine, unchanged: an `activity-unknown` keep is the reaper declining to decide, and it is what bounds
    // growth now that an ambiguous signal keeps rather than destroys.
    const undecidable = (summary.keptReasons ?? []).filter((k) => k.reason === "activity-unknown");
    if (undecidable.length) log("adhoc_lane.reap.undecidable", { kept: undecidable.map((k) => k.name) });
    return summary;
  } catch (e) {
    // Best-effort, exactly like the sibling boot sweeps — a reclaim rung never blocks a dispatch.
    error = String((e as Error)?.message ?? e);
    log("adhoc_lane.reap.error", { error });
    return null;
  } finally {
    const summary = mergeWorktreeReapSummaries(summaries);
    const bucket = () => ({ count: 0, bytes: 0, bytes_unknown: 0 });
    const reaped = bucket();
    const keptByReason: Record<string, ReturnType<typeof bucket>> = {};
    const count = (target: ReturnType<typeof bucket>, name: string): void => {
      target.count++;
      const bytes = sizes.get(isAbsolute(name) ? name : join(root, name));
      if (bytes === undefined) target.bytes_unknown++;
      else target.bytes += bytes;
    };
    for (const name of summary.reaped) count(reaped, name);
    const reasons = new Map((summary.keptReasons ?? []).map((k) => [k.name, k.reason]));
    for (const name of summary.kept) {
      const reason = reasons.get(name) ?? "work-undecidable";
      count(keptByReason[reason] ??= bucket(), name);
    }
    log("adhoc_lane.reap.census", {
      root, dry_run: !enabled, grace_ms: graceMs, free_fraction: fraction,
      kept_by_reason: keptByReason, reaped, ...(error !== undefined ? { error } : {}),
    });
  }
}

/**
 * Every registered worktree under NEITHER {@link worktreesDir} NOR {@link adhocLaneRoot}. It only enumerates
 * (W1-T2847/W1-T2962).
 */
export function unmanagedWorktreeLanes(
  config: Config,
  repoDir: string,
  runGit: (args: string[], cwd: string) => string = defaultLaneListGit,
  onEngineOwned: (path: string) => void = () => {},
): string[] {
  let out: string;
  try {
    out = runGit(["worktree", "list", "--porcelain"], repoDir);
  } catch {
    return []; // unreadable registration ⇒ report nothing, never guess a population
  }
  const spellings = (path: string): string[] => [path, canonicalPath(path)];
  const managed = [worktreesDir(config), adhocLaneRoot(config)].flatMap(spellings);
  const engines = spellings(engineTreesRoot(join(config.root, "state")));
  const main = spellings(repoDir);
  const inside = (forms: string[], roots: string[]): boolean =>
    forms.some((path) => roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)));
  const lanes: string[] = [];
  for (const line of out.split("\n")) {
    const m = /^worktree (.+)$/.exec(line.trim());
    if (!m) continue;
    const path = m[1];
    // Skip the main checkout and managed roots; the trailing separator keeps `…/lanes-old` out of `…/lanes`.
    const forms = spellings(path);
    if (forms.some((form) => main.includes(form))) continue;
    const underEngineStore = inside(forms, engines);
    // Engine worktrees belong to the engine owner, even if `lanes` resolves to `<state>/engines`.
    if (underEngineStore && forms.some((form) => engines.some((engineRoot) =>
      dirname(form) === engineRoot && isEngineTreeEntryName(basename(form))))) {
      onEngineOwned(path);
      continue;
    }
    if (!underEngineStore && inside(forms, managed)) continue;
    lanes.push(path);
  }
  return lanes;
}

/** W1-T10777: the real path of `path`, or of its nearest existing ancestor with the rest appended, so a gone tree still
 * compares under a symlinked root. git registers real paths; config.root may not be one. */
function canonicalPath(path: string): string {
  let head = path;
  let tail = "";
  for (;;) {
    try {
      return join(realpathSync(head), tail);
    } catch {
      const up = dirname(head);
      if (up === head) return path; // nothing resolves: the spelling git wrote is the only one to compare
      tail = join(basename(head), tail);
      head = up;
    }
  }
}

/** True when two roots are equal or one contains the other after symlinks are resolved. */
function pathsOverlap(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  const contains = (parent: string, child: string): boolean =>
    child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
  return contains(a, b) || contains(b, a);
}

/** The real `git worktree list` reader {@link unmanagedWorktreeLanes} defaults to. Separated so the survey's own seam is
 * injectable without this file's tests shelling git for every case. */
function defaultLaneListGit(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 24 });
}

// Reclaim aged workers without a live run.lock claim (W1-T3629); doctor.ts is mirrored to avoid a cycle (W1-T2895).

/** #2251's own derivation, mirrored here (not imported — see the note above this section). */
export const HUNG_WORKER_AGE_S = 7200;

/** Mirrors doctor.ts's `WorkerProcess`, so this reaper acts on what the doctor reported. */
export interface WorkerProcess {
  pid: number;
  /** Parent pid. A worker whose parent is gone has been reparented to init — the ORPHAN test this
   *  reaper uses, because age alone is evidence of duration and not of death. */
  ppid: number;
  etimeS: number;
  args: string;
}

/** Why {@link reapOrphanedWorkerProcesses} left a worker running. */
export type WorkerKeepReason =
  /** Its parent pid is named by a run.lock whose holder is still alive — a live run owns it. */
  | "live-run"
  /** Still inside the age bound — orphanhood alone is not sufficient (W1-T208's lesson). */
  | "within-age-bound"
  /** An unreadable lock is POSSIBLY LIVE: this action destroys a process, so it fails closed. */
  | "owner-unreadable";

/** One worker process reaped this pass, carrying exactly what the acceptance criterion asks the
 *  ledger row to carry: the pid, the age and the reason. */
export interface WorkerReapAction {
  pid: number;
  ageS: number;
  args: string;
  reason: "orphan-past-age-bound";
}

export interface WorkerKeepAction {
  pid: number;
  ageS: number;
  reason: WorkerKeepReason;
}

export interface WorkerReapSummary {
  reaped: WorkerReapAction[];
  kept: WorkerKeepAction[];
}

export interface WorkerReapOpts {
  /** Age bound (s) below which a worker is protected regardless of orphanhood. Default {@link
   *  HUNG_WORKER_AGE_S} (#2251, reused not re-derived). */
  ageBoundS?: number;
  /** Resolve the run.lock whose pid matches the worker's ppid. The caller wires the lookup
   * through listRegisteredWorktrees and readRunLock so this decision stays pure. */
  ownerLockForPpid: (ppid: number) => RunLockRead;
  /** Injectable liveness probe for a `live` owner lock's pid (tests). Defaults to {@link
   *  defaultIsPidAlive}. */
  isPidAlive?: (pid: number) => boolean;
  /** Defaults to SIGKILL, because SIGTERM once let a wedged `npm ci` survive six hours (W1-T3266). */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Ledger sink, called with the pid, the age and the reason BEFORE the kill is sent, never after —
   *  the same before-not-after discipline {@link reclaimStaleConfigLock} keeps. Defaults to
   *  `console.error`. */
  ledger?: (message: string, extra?: Record<string, unknown>) => void;
  /** SURVEY ONLY when true: a reapable worker is still recorded in `reaped` and still ledgered, but
   *  no signal is sent. Default false, mirroring {@link WorktreeReapOpts.dryRun}. */
  dryRun?: boolean;
}

/** Reap only unclaimed workers past ageBoundS (W1-T208). */
export function reapOrphanedWorkerProcesses(
  processes: readonly WorkerProcess[],
  opts: WorkerReapOpts,
): WorkerReapSummary {
  const ageBoundS = opts.ageBoundS ?? HUNG_WORKER_AGE_S;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const kill = opts.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const ledger = opts.ledger ?? ((message: string, extra?: Record<string, unknown>) => console.error(message, extra));
  const reaped: WorkerReapAction[] = [];
  const kept: WorkerKeepAction[] = [];

  for (const w of processes) {
    // AGE GATE FIRST: orphanhood alone is not sufficient (a fresh, still-legitimate worker is not a
    // candidate), so this never even asks who owns it until it is past the bound.
    if (w.etimeS <= ageBoundS) {
      kept.push({ pid: w.pid, ageS: w.etimeS, reason: "within-age-bound" });
      continue;
    }
    const ownerLock = opts.ownerLockForPpid(w.ppid);
    if (ownerLock.kind === "corrupt") {
      kept.push({ pid: w.pid, ageS: w.etimeS, reason: "owner-unreadable" });
      continue;
    }
    if (ownerLock.kind === "live" && isPidAlive(ownerLock.info.pid)) {
      kept.push({ pid: w.pid, ageS: w.etimeS, reason: "live-run" });
      continue;
    }
    // `absent`, or a `live` lock naming a pid that is no longer alive: no live run claims this worker's parent, so the owning run is gone.
    ledger(
      `worker.orphan_reap: pid=${w.pid} age=${w.etimeS}s reason=orphan-past-age-bound ` +
        `(no live run claims parent pid ${w.ppid}, W1-T3629)`,
      { pid: w.pid, ageS: w.etimeS, ppid: w.ppid, reason: "orphan-past-age-bound" },
    );
    if (!opts.dryRun) {
      try {
        kill(w.pid, "SIGKILL");
      } catch {
        // Already gone between the read and the kill — the ledger row above already recorded the decision, so this is not silently lost.
      }
    }
    reaped.push({ pid: w.pid, ageS: w.etimeS, args: w.args, reason: "orphan-past-age-bound" });
  }
  return { reaped, kept };
}

export function ghPrView(prUrl: string): { state: string; mergeable: string; url: string } {
  return ghJson(["pr", "view", prUrl, "--json", "state,mergeable,url"]) as {
    state: string;
    mergeable: string;
    url: string;
  };
}

/** `closingReferences` is required, so no caller can merge without the closing-reference guard that
 *  attemptArm runs (lib/closing-reference-guard.ts): a failed guard withholds the merge. */
export function ghPrMergeSquash(prUrl: string, closingReferences: (prUrl: string) => ClosingReferenceGuardResult): string {
  const guard = closingReferences(prUrl);
  if (guard.state === "failed") {
    throw new Error(
      `merge withheld: ${guard.detail ?? "the closing-reference guard failed"} — merging could close an open pull request ` +
        `this body names: ${prUrl}`,
    );
  }
  assertLiveWriteAllowed("gh-pr-merge", `merging ${prUrl}`);
  const runGh = ghExec;
  const securityHead = securityMergeHead(prUrl, path => JSON.parse(runGh(securityMetadataGhArgs(path), { encoding: "utf8" })));
  // TRAP: NO `--delete-branch`, which needs a current branch the detached daemon lacks; the repository deletes head
  // branches itself (W1-T1050). Source-text compatibility for W1-T129's proof: execFileSync("gh", ["pr", "merge",
  // prUrl, "--squash"])
  return runGh(["pr", "merge", prUrl, "--squash", ...(securityHead ? ["--match-head-commit", securityHead] : [])], {
    encoding: "utf8",
  });
}

/**
 * Per-spawn sandbox egress broker that owns the destination policy; the console is permitted by the W1-T1289 ruling.
 */
export interface WorkerEgressProxy {
  httpProxyPort: number;
  socksProxyPort: number;
  verifyAllowed(onDiagnostic?: (message: string) => void): Promise<void>;
  close(): Promise<void>;
}

export class WorkerEgressError extends RmdError {
  override name = "WorkerEgressError";

  constructor(message: string, readonly readinessTimeout?: { classification: "loop_stalled" | "proxy_unresponsive"; lagMs: number }) {
    super("install", GENERIC_EXIT_CODE, message);
  }
}

// Bounds idle proxy handshakes/connections, not total worker age or download duration.
const EGRESS_IDLE_MS = 30_000;
// Bounds each local readiness exchange; a dead listener must refuse before query starts.
const EGRESS_READY_MS = 5_000;
const SOCKS_REPLY = (status: number) => Buffer.from([5, status, 0, 1, 0, 0, 0, 0, 0, 0]);

type EgressSettings = { sandbox?: { network?: { allowedDomains?: unknown; deniedDomains?: unknown } } };
export const CONSOLE_HOST = "remudero-serve";

export async function startWorkerEgressProxy(
  settings: unknown,
  connect: (host: string, port: number) => Socket = (h, p) => connectTcp(p, h),
): Promise<WorkerEgressProxy> {
  const network = (settings as EgressSettings | null)?.sandbox?.network, domains = network?.allowedDomains;
  if (!Array.isArray(domains) || domains.length === 0 || domains.some(d => typeof d !== "string" || !/^[a-z0-9.-]+$/i.test(d))) {
    throw new WorkerEgressError("worker egress requires a non-empty exact-host allowlist");
  }
  const allowed = new Set([...domains.map(d => d.toLowerCase()), CONSOLE_HOST]);
  if (Array.isArray(network?.deniedDomains)) for (const denied of network.deniedDomains) allowed.delete(String(denied).toLowerCase());
  let control: { host: string; port: number } | undefined;
  const isControl = (host: string, port: number) => control?.host === host && control.port === port;
  const permits = (host: string, port: number) => (allowed.has(host.toLowerCase()) || isControl(host, port)) && Number.isInteger(port) && port > 0 && port <= 65535;
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    // INVARIANT owned-error: every proxy socket has a listener for life, or a dropped refused client ends the daemon.
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.setTimeout(EGRESS_IDLE_MS, () => socket.destroy());
    return socket;
  };
  const dial = (host: string, port: number) => track(isControl(host, port)
    ? connectTcp(port, "127.0.0.1")
    : connect(host, port));
  const http = createHttpServer((req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      // An unparseable target names no allowlisted host, so it is denied like any other.
      res.writeHead(403).end("egress denied");
      return;
    }
    const port = Number(target.port || 80);
    if (target.protocol !== "http:" || target.username || target.password || !permits(target.hostname, port)) {
      res.writeHead(403).end("egress denied"); return;
    }
    // Hop-by-hop and proxy headers never travel upstream. Built as a flat name/value list from the raw
    // headers, so no object property is ever written under a name the client chose.
    const hop = new Set(["host", "proxy-authorization", "proxy-connection", "connection", "upgrade",
      ...String(req.headers.connection ?? "").split(",").map(h => h.trim().toLowerCase())]);
    const headers: string[] = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      if (!hop.has(req.rawHeaders[i]!.toLowerCase())) headers.push(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    }
    headers.push("Host", target.host);
    const agent = new HttpAgent();
    agent.createConnection = () => dial(target.hostname, port);
    const upstream = httpRequest({
      hostname: target.hostname, port, method: req.method, path: target.pathname + target.search,
      headers, agent,
    }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end("egress upstream unavailable"); else res.destroy();
    });
    res.once("close", () => { upstream.destroy(); agent.destroy(); });
    req.pipe(upstream);
  });
  http.on("connection", track);
  http.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  http.on("connect", (req, client, head) => {
    const deny = () => client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    // CONNECT is an authority, never a URL, path, credentials, or an ambiguous default port.
    const authority = /^([a-z0-9.-]+):([0-9]+)$/i.exec(req.url ?? "");
    if (!authority || !permits(authority[1], Number(authority[2]))) { deny(); return; }
    const upstream = dial(authority[1], Number(authority[2]));
    upstream.once("error", () => client.destroy());
    client.once("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  const socks = createTcpServer((client) => {
    track(client);
    let buffer = Buffer.alloc(0);
    let greeted = false;
    const receive = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (buffer.length > 65536) { client.destroy(); return; }
      if (!greeted) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        const length = 2 + buffer[1];
        if (buffer[0] !== 5 || !buffer.subarray(2, length).includes(0)) { client.end(Buffer.from([5, 255])); return; }
        buffer = buffer.subarray(length);
        greeted = true;
        client.write(Buffer.from([5, 0]));
      }
      if (buffer.length < 4) return;
      // IP-literal requests cannot prove an approved hostname; SOCKS DNS must stay at the broker.
      if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0 || buffer[3] !== 3) { client.end(SOCKS_REPLY(2)); return; }
      if (buffer.length < 5 || buffer.length < 7 + buffer[4]) return;
      const end = 5 + buffer[4];
      const host = buffer.subarray(5, end).toString("ascii");
      const port = buffer.readUInt16BE(end);
      if (!/^[a-z0-9.-]+$/i.test(host) || !permits(host, port)) { client.end(SOCKS_REPLY(2)); return; }
      client.removeListener("data", receive);
      client.pause();
      const head = buffer.subarray(end + 2);
      const upstream = dial(host, port);
      upstream.once("error", () => client.end(SOCKS_REPLY(5)));
      upstream.once("close", () => { if (!client.writableEnded) client.destroy(); });
      client.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        client.write(SOCKS_REPLY(0));
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
        client.resume();
      });
    };
    client.on("data", receive);
  });
  // Keep listener errors from becoming process-level exceptions after startup. A listener that
  // fails cannot forward traffic; the next spawn's readiness check still has to succeed.
  http.on("error", () => { for (const socket of sockets) socket.destroy(); });
  socks.on("error", () => { for (const socket of sockets) socket.destroy(); });
  const listen = (server: Server) => new Promise<number>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolvePort((server.address() as { port: number }).port);
    });
  });
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([http, socks].map(server => new Promise<void>(done => server.close(() => done()))));
  };
  try {
    const httpProxyPort = await listen(http);
    const socksProxyPort = await listen(socks);
    const verifyAllowed = async (onDiagnostic?: (message: string) => void) => {
      const canarySockets = new Set<Socket>();
      const canary = createTcpServer(socket => {
        canarySockets.add(socket);
        socket.on("error", () => socket.destroy());
        socket.pipe(socket);
      });
      try {
        const port = await listen(canary);
        const host = `${randomUUID()}.egress-control.invalid`;
        const marker = randomUUID();
        control = { host, port };
        const header = "HTTP/1.1 200 Connection Established\r\n\r\n";
        const httpReply = await egressReadinessExchange(httpProxyPort, `CONNECT ${host}:${port} HTTP/1.1\r\n\r\n${marker}`, header.length + marker.length, onDiagnostic);
        if (httpReply.toString() !== header + marker) throw new WorkerEgressError("worker HTTP egress positive control failed");
        const name = Buffer.from(host);
        const socksReply = await egressReadinessExchange(socksProxyPort, Buffer.concat([
          Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255]), Buffer.from(marker),
        ]), 12 + marker.length, onDiagnostic);
        if (!socksReply.subarray(0, 12).equals(Buffer.concat([Buffer.from([5, 0]), SOCKS_REPLY(0)])) || socksReply.subarray(12).toString() !== marker) {
          throw new WorkerEgressError("worker SOCKS egress positive control failed");
        }
      } finally {
        // The nonce route exists only while verifying; never leave it in a running worker's policy.
        control = undefined;
        for (const socket of canarySockets) socket.destroy();
        await new Promise<void>(done => canary.close(() => done()));
      }
    };
    return { httpProxyPort, socksProxyPort, verifyAllowed, close };
  } catch (error) {
    await close();
    throw new WorkerEgressError(`worker egress proxy startup failed: ${String(error)}`);
  }
}

/** Exchange bytes through a real local listener, bounded so failed readiness cannot hang spawn. */
async function egressReadinessExchange(port: number, bytes: Buffer | string, length: number, onDiagnostic?: (message: string) => void): Promise<Buffer> {
  const exchange = () => new Promise<Buffer>((resolveReply, reject) => {
    const startedAt = performance.now();
    const sampleMs = 25;
    let sampledAt = startedAt;
    let lagMs = 0;
    const sample = () => {
      const now = performance.now();
      lagMs = Math.max(lagMs, now - sampledAt - sampleMs);
      sampledAt = now;
    };
    const socket = connectTcp(port, "127.0.0.1", () => socket.write(bytes));
    const sampler = setInterval(sample, sampleMs);
    let received = Buffer.alloc(0);
    socket.setTimeout(EGRESS_READY_MS, () => {
      sample();
      const elapsedMs = performance.now() - startedAt;
      // A stall must consume at least half the readiness budget; ordinary timer jitter is not a stall.
      const classification = lagMs >= Math.min(elapsedMs, EGRESS_READY_MS) / 2 ? "loop_stalled" : "proxy_unresponsive";
      socket.destroy(new WorkerEgressError(`worker egress readiness timed out (${classification} lag ${(lagMs / 1000).toFixed(3)}s)`, { classification, lagMs }));
    });
    socket.once("close", () => clearInterval(sampler));
    socket.on("error", reject);
    socket.on("data", chunk => { received = Buffer.concat([received, chunk]); if (received.length >= length) { resolveReply(received); socket.destroy(); } });
    socket.on("end", () => { resolveReply(received); socket.destroy(); });
  });
  let stalled: WorkerEgressError;
  try {
    return await exchange();
  } catch (error) {
    if (!(error instanceof WorkerEgressError) || error.readinessTimeout?.classification !== "loop_stalled") throw error;
    stalled = error;
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  let reply: Buffer;
  try {
    reply = await exchange();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorkerEgressError(`${stalled.message.slice(0, -1)}; retry failed: ${reason})`, error instanceof WorkerEgressError ? error.readinessTimeout : undefined);
  }
  onDiagnostic?.(`${stalled.message.slice(0, -1)}; retry ok)`);
  return reply;
}

/** Both forwarding controls and refusals must succeed before a worker is released. */
export async function verifyWorkerEgressProxy(proxy: WorkerEgressProxy, onDiagnostic?: (message: string) => void): Promise<void> {
  await proxy.verifyAllowed(onDiagnostic);
  const http = await egressReadinessExchange(proxy.httpProxyPort, "CONNECT egress-readiness.invalid:443 HTTP/1.1\r\n\r\n", 12, onDiagnostic);
  if (!http.toString().startsWith("HTTP/1.1 403")) throw new WorkerEgressError("worker HTTP egress refusal not established");
  const name = Buffer.from("egress-readiness.invalid");
  const socks = await egressReadinessExchange(proxy.socksProxyPort, Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, name.length]), name, Buffer.from([1, 187])]), 12, onDiagnostic);
  if (socks[0] !== 5 || socks[1] !== 0 || socks[2] !== 5 || socks[3] !== 2) throw new WorkerEgressError("worker SOCKS egress refusal not established");
}

/** Verify the SDK manifest and the executable's actual version at every spawn, never inferring it. */
export function assertWorkerEgressEnforcerVersion(bin: string, lockPath?: string, sdkPackagePath?: string): string {
  let root = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(root, "package-lock.json")) && dirname(root) !== root) root = dirname(root);
  const lock = JSON.parse(readFileSync(lockPath ?? join(root, "package-lock.json"), "utf8"));
  const pkgPath = sdkPackagePath ?? join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk")), "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const locked = lock.packages?.["node_modules/@anthropic-ai/claude-agent-sdk"]?.version;
  if (typeof locked !== "string" || pkg.version !== locked) throw new WorkerEgressError(`egress CLI metadata is not from the locked SDK: installed ${pkg.version}, locked ${locked}`);
  if (typeof pkg.claudeCodeVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(pkg.claudeCodeVersion)) throw new WorkerEgressError("locked SDK metadata does not name its CLI version");
  let output: string;
  try { output = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: EGRESS_READY_MS, maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"] }); }
  catch { throw new WorkerEgressError("worker egress enforcer version could not be measured"); }
  const actual = /^(\d+\.\d+\.\d+) \(Claude Code\)\s*$/.exec(output.trim())?.[1];
  if (actual === undefined || actual !== pkg.claudeCodeVersion) throw new WorkerEgressError(`worker egress enforcer version ${actual ?? "unrecognized"} differs from locked CLI ${pkg.claudeCodeVersion}`);
  return actual;
}
