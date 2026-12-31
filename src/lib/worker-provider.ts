import { ledgerLineDigests, ledgerRowsFor } from "./ledger-union.js";
import { threadName } from "./thread-names.js";
import { leftBehindReason } from "./left-behind-work.js";
import { MODEL_HOST_DEFAULT } from "./secret-boundary.js";
import { recordCashAccounting, validCashIdentity, cashIdentityMatches, cashEndpointIdentity, type CashRequestIdentity, type CashReservation, type CashAccountingEvidence, type CashRequestTokens } from "./cash-accounting.js";
import { assertCurrentCanaryPilotReservation, assertCurrentCanaryPilotSettlement,
  reserveCurrentCanaryPilotRequest, settleCurrentCanaryPilotRequest } from "./model-canary-pilot-budget.js";
import { setTimeout as abortableDelay } from "node:timers/promises";
import type { RoutingExperimentResult } from "./routing-experiment-result.js";
import { recordCashRequestEffort, type CashRequestEffortCount } from "./cash-request-effort.js";
import {
  createWorkerToolLineage, observeWorkerToolLineage, type ReviewerCommandKindCounts, type WorkerToolLineageOptions,
} from "./worker-tool-lineage.js";
import { CASH_RESPONSES_DEPLOYMENTS, CashResponsesConversation } from "./cash-responses.js";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn as spawnChild, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { execFileRouted } from "./spawn-helper.js";
import { constants as fsConstants, accessSync, appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { codexManagedDenyReadPaths, codexPromptOnlyCwd, underManagedDenyRead, withoutManagedDeniedReadRoots } from "./codex-prompt-only-cwd.js";
import { homedir } from "node:os";
import { prepareWorkerNativeCache } from "./worker-native-cache.js";
import { openWeightGlob, openWeightGrep } from "./openweight-file-search.js";
import { openWeightReadPage } from "./openweight-file-read.js";
import { elideOldToolResults } from "./cash-context-trim.js";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "node:worker_threads";
import {
  verifyCapabilityGrant,
  type CapabilityGrantStore,
  type CapabilityUseRequest,
} from "./capability-grant.js";
import { reconcileExternalEffect, type ExternalEffectRequest, type ExternalEffectResult } from "./action-reconciliation.js";
import {
  AFFECTED_LISTING_TIMEOUT_MS,
  affectedListingEnv,
  affectedSelectionOrFull,
  SELECTOR_EDGES_DIR,
  changedSymbols,
  symbollessSourceFiles,
  type AffectedSelection,
  type AffectedSuitesInput,
} from "./affected-suites.js";
import { callerReachableSuites } from "./ci-parity.js";
import { defaultPreflightSpawn, type PreflightSpawn } from "./commit-message.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { DIVERGENCE_INCIDENT_REFUSAL, type RefusedReviewerModel } from "./reviewer-model-incidents.js";
import { detectUsageLimitRefusal, type UsageLimitRefusal } from "./classify.js";
import { resetBudget, windowHoursToReset, type ResetBudget } from "./expiring-budget.js";
export { windowHoursToReset } from "./expiring-budget.js";
import { fixedClock, loopAvailableDeadline, systemClock, type Clock } from "./clock.js";
import { RmdError } from "./errors.js";
import { hostWorktreeGit, hostWorktreeGitAsync, recordedWorktreeGitDir } from "./worktree-git.js";
import { aliasRewriteFields, rewriteAddedTestImports, type AddedTestAliasRewrite } from "./added-test-alias-rewrite.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { seedOf } from "./knowledge-value.js";
import { CODEX_BALANCED_TREATMENT_MODEL, codexExperimentArmForTask, intentionToTreatRow, latchCodexBalancedGuardrail,
  experimentArmForTask, experimentDrawSeed, readSolModelExperiment, ROUTING_EXPERIMENTS, routingDrawValue, solModelSeatExclusion,
  SOL_MODEL_ARMS, type RoutingDrawKey, type RoutingDrawSeed, type SolModelExclusion, type SolModelTrialDecision } from "./routing-experiments.js";
export { routingDrawSeed, routingDrawValue, type RoutingDrawKey, type RoutingDrawSeed } from "./routing-experiments.js";
import { withFleetCashAllowanceLock } from "./cash-allowance-lock.js";
import { resolveHeadroomLimitPct, type HeadroomPolicy, type SdkUsageCase, type UsageSnapshot, type WeeklyWindow } from "./headroom.js";
import type { Config, WorkerProviderId } from "./config.js";
import { claudeAliasLeadOf, claudeCandidatesFrom, loadMountsForConfigRoot, mountsPath, type CapabilityLadder } from "./mounts.js";
import { ALLOWED_NETWORK_DOMAINS, validateWorkerSettingsFile } from "./settings.js";
import { makeTempDir, withTempDir } from "./tmp.js";
import { assertInstanceRegistryRuntimeCurrent, assertInstanceRegistryWorkerEnvironment, runtimeInstanceRegistryPrivateFile, InstanceRegistryRuntimeError } from "./instance-registry-selection.js";
import { assertModelAllowed, modelAllowed } from "./model-gate.js";
import { switchbackArmFor, type SwitchbackAssignment, type VersionSwitchbackWindow } from "./version-switchback.js";
import type { ModelApproval } from "./config-schema.js";
import { cashDeploymentEndpoint, cashDeploymentTarget } from "./config-schema.js";
import {
  hasUsableTypecheckBuildInfo, installedTypescriptVersion, learnedTypecheckWarmPeakBytes, lowMemoryTypecheckArgs, measuredTypecheckArgs,
  recordTypecheckPeak, seedFromCanonical, takeTypecheckObservation, TYPECHECK_BUILDINFO_NAME,
  typecheckEnv, typecheckPeakBytes, watchTypecheckReuse, type TypecheckObservation, type TypecheckPeakRow,
} from "./typecheck-buildinfo.js";
import { acquireTestSlotAsync, admitStaticWorkAsync, defaultTestSlots, readHostLoad, readMemoryHeadroom, testRunConcurrency, TEST_SLOT_DIR_ENV, TEST_SLOTS_ENV } from "./test-slot.js";
import { selectFromRoutingPool, type RoutingPoolDecision, type RoutingPoolRequest, type RoutingPoolSnapshot } from "./model-pool.js";
import {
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
import { recordAbandonedOutput } from "./abandoned-output-record.js";
import { readBoundedFileTail, type FileTail } from "./bounded-file-tail.js";
import { addAllArgs, sandboxPlaceholderPaths } from "./porcelain-status.js";
import {
  CASH_WEB_SEARCH_KEY_ENV,
  CASH_WEB_SEARCH_MAX_RETRIEVED_TOKENS,
  cashWebSearchEnabled,
  cashWebSearchEndpoint,
  performCashWebSearch,
} from "./cash-web-bridge.js";
import {
  allocateUpgrades,
  type LiveUpgradeWindow,
  type UpgradeAllocationDecision,
  type UpgradeCandidateTask,
} from "./upgrade-allocation.js";

interface CodexSpawnArgs {
  cwd: string;
  prompt: string;
  /** The validated worker policy whose PreToolUse floor is translated onto the Codex CLI. */
  settingsFile: string;
  resumeSessionId?: string;
  /** W1-T2800: `spawnWorker` materializes this home before selection; pass explicitly to avoid HOME copy-order leaks. */
  workerHome: string;
  /** W1-T2800: Claude's `workerZdotdir(config)` also isolates directly invoked zsh (W1-T1C). */
  zdotdir?: string;
  env?: Record<string, string>;
  effort?: string;
  maxTurns?: number;
  tools?: string[];
  /** The shell-less surface a caller declares only when its harness owns git (run-task.ts's coherence rule). */
  cashTools?: readonly string[];
  /** The task's own `files:`. A commit made here never takes one of them for a file the sandbox left (W1-T18810). */
  declaredFiles?: readonly string[];
  /** W1-T19748: the prompt says where the rules are, so Codex loads no project file and gets no prelude that sends it to read one. */
  rulesByPointer?: true;
  sandboxIntent?: "disposable-review";
  sandboxReadRoots?: string[];
  runId?: string;
  taskId?: string;
  /** W1-T14037: a reviewer spawn's recorded proof commands; its tool lineage then kinds each command call. Omitted: unchanged. */
  reviewer?: WorkerToolLineageOptions["reviewer"];
  containment?: {
    spawn?: (
      opts: ContainedSpawnOptions,
      onStderr?: StderrSink,
      onSpawnError?: (error: NodeJS.ErrnoException) => void,
    ) => ContainedProcess;
    teardown?: (pgid: number) => void;
  };
  fixtureSpawn?: boolean;
  onSpawnError?: (error: NodeJS.ErrnoException) => void;
  /** W1-T10763: a codex tool call also carries `toolName`/`toolInput`/`cwd`, the fields the run-task observer signs. */
  streamObserver?: (event: {
    kind: "working" | "tool-executing" | "message"; tsMs: number; text?: string; toolName?: string; toolInput?: unknown; cwd?: string;
  }) => void;
  clockBound?: { boundMs: number; now?: () => number; pollMs?: number };
  /** W1-T9245: caller cancellation, including an already-aborted signal, tears down the group through `teardownOnce`. */
  signal?: AbortSignal;
}

/** W1-T6027: observed code or signal; cash HTTP and Claude without an SDK throw report `unobserved`, never exit 0.
 * Re-exported by worker.ts beside `WorkerResult.exit`. */
export type WorkerExit = { kind: "exit"; code: number } | { kind: "signal"; signal: string } | { kind: "unobserved" };

const HARNESS_CAPABILITIES = ["preToolInterception", "resume", "configuredCompaction", "servedModelIdentity",
  "toolResultLineage", "billingProvenance", "filesystemIsolation", "networkIsolation"] as const;
type HarnessCapability = typeof HARNESS_CAPABILITIES[number];
type HarnessSupport = "supported" | "unsupported" | "unknown";
type HarnessOutcome = HarnessSupport | "NOT_RUN" | "SKIPPED";
type HarnessAdapter = "claude" | "codex";
type HarnessEnvironment = "linux-host" | "linux-container" | "darwin-host" | "windows-host";

interface HarnessRuntimeBinding {
  adapter: HarnessAdapter;
  adapterRevision: string;
  executableSha256: string;
  policySha256: string;
  environment: HarnessEnvironment;
}

const HARNESS_EVIDENCE_CLASSES = Object.freeze({ declared: "declared", tested: "deterministic-adapter-test",
  installed: "observed-installed-runtime" } as const);

export interface WorkerCapabilityContract {
  version: 1;
  adapter: HarnessAdapter | "unknown";
  binding: HarnessRuntimeBinding | null;
  evidenceClasses: typeof HARNESS_EVIDENCE_CLASSES;
  capabilities: Record<HarnessCapability, { declared: HarnessSupport; tested: HarnessOutcome; installed: HarnessOutcome }>;
  preToolInterception: "denied" | "nonblocking" | "unknown" | "NOT_RUN";
}

function harnessRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function harnessBinding(value: unknown): HarnessRuntimeBinding | null {
  const record = harnessRecord(value);
  if (!record) return null;
  const { adapter, adapterRevision, executableSha256, policySha256, environment } = record;
  if ((adapter !== "claude" && adapter !== "codex") || typeof adapterRevision !== "string"
    || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(adapterRevision)
    || typeof executableSha256 !== "string" || !/^[0-9a-f]{64}$/.test(executableSha256)
    || typeof policySha256 !== "string" || !/^[0-9a-f]{64}$/.test(policySha256)
    || (environment !== "linux-host" && environment !== "linux-container" && environment !== "darwin-host" && environment !== "windows-host")) return null;
  return { adapter, adapterRevision, executableSha256, policySha256, environment };
}

function installedHarnessOutcome(capability: HarnessCapability, value: unknown, current: HarnessRuntimeBinding | null): HarnessOutcome {
  if (value === undefined) return "NOT_RUN";
  const evidence = harnessRecord(value);
  if (evidence?.outcome === "NOT_RUN" || evidence?.outcome === "SKIPPED") return evidence.outcome;
  const observed = harnessBinding(evidence?.binding);
  if (evidence?.class !== "observed-installed-runtime" || !current || !observed
    || observed.adapter !== current.adapter || observed.adapterRevision !== current.adapterRevision
    || observed.executableSha256 !== current.executableSha256 || observed.policySha256 !== current.policySha256
    || observed.environment !== current.environment) return "unknown";
  if (capability === "preToolInterception" && evidence.source !== (evidence.outcome === "supported"
    ? "pre-tool-hook-denial" : "pre-tool-attempt-not-denied")) return "unknown";
  return evidence.outcome === "supported" || evidence.outcome === "unsupported" ? evidence.outcome : "unknown";
}

function harnessSupport(flag: boolean | undefined): HarnessSupport {
  return flag === undefined ? "unknown" : flag ? "supported" : "unsupported";
}

/** The optional installed evidence belongs to a separately admitted observation producer. Ordinary
 * worker calls supply neither that evidence nor a binding to an immutable executable. */
export function buildWorkerCapabilityContract(provider: string, facts: {
  resume?: boolean;
  compactionConfigured?: boolean;
  preToolInterception?: WorkerCapabilityContract["preToolInterception"];
  tested?: Partial<Record<HarnessCapability, HarnessSupport>>;
}, installed?: { binding: unknown; capabilities: Partial<Record<HarnessCapability, unknown>> }): WorkerCapabilityContract {
  const adapter = provider === "claude" || provider === "codex" ? provider : "unknown";
  const bound = harnessBinding(installed?.binding);
  const binding = bound?.adapter === adapter ? bound : null;
  const declared: Record<HarnessCapability, HarnessSupport> = {
    preToolInterception: "supported",
    resume: harnessSupport(facts.resume),
    configuredCompaction: harnessSupport(facts.compactionConfigured),
    servedModelIdentity: adapter === "claude" ? "supported" : "unknown",
    toolResultLineage: "supported",
    billingProvenance: "supported",
    filesystemIsolation: "supported",
    networkIsolation: "supported",
  };
  const capabilities = Object.fromEntries(HARNESS_CAPABILITIES.map(capability => {
    const tested = adapter === "unknown" ? undefined : facts.tested?.[capability];
    return [capability, {
      declared: adapter === "unknown" ? "unknown" : declared[capability],
      tested: tested === "supported" || tested === "unsupported" || tested === "unknown" ? tested : "NOT_RUN",
      installed: installedHarnessOutcome(capability, installed?.capabilities[capability], binding),
    }];
  })) as WorkerCapabilityContract["capabilities"];
  const interception = facts.preToolInterception;
  return { version: 1, adapter, binding, evidenceClasses: HARNESS_EVIDENCE_CLASSES, capabilities,
    preToolInterception: adapter === "claude" && (interception === "denied" || interception === "nonblocking" || interception === "unknown")
      ? interception : "NOT_RUN" };
}

interface CodexWorkerResult {
  provider: "codex";
  capabilityContract?: WorkerCapabilityContract;
  /** W1-T14037: see `WorkerResult.reviewerCommandKinds`; absent unless the spawn carried `reviewer`. */
  reviewerCommandKinds?: ReviewerCommandKindCounts;
  /** W1-T6148: what the harness did with a codex writer's edits; absent when its caller commits them. */
  harnessCommit?: CodexHarnessCommit;
  sessionId: string;
  costUsd: number;
  /** W1-T5629: NOTIONAL, never billed — see {@link codexNotionalCostUsd}. Absent when the model is unpriced. */
  notionalCostUsd?: number;
  numTurns: number;
  maxTurns?: number;
  text: string;
  blocks: string[];
  stderr: string;
  outputTruncation?: CodexOutputTruncation;
  /** W1-T8203: set when stderr passed its retention bound and only its head and tail were kept. */
  stderrTruncation?: CodexStderrTruncation;
  outputRetention?: {
    text: Omit<FileTail, "text">;
    blocks: Omit<FileTail, "text">;
    stdout?: Omit<FileTail, "text">;
    stderr: Omit<FileTail, "text">;
    completion?: CodexCompletionEvidence;
    originalSubtype: string;
  };
  subtype: string;
  isError: boolean;
  /** W1-T6027: the child's own `exit(code, signal)`, never derived from `subtype`. */
  exit: WorkerExit;
  apiError: boolean;
  usageRefusal?: UsageLimitRefusal;
  permissionDenials: unknown[];
  childEnvKeys: string[];
  accountLabel?: string;
  model: string;
  effort: string;
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number };
  tokenUsageState: "observed" | "partial" | "unavailable";
  modelUsage: Record<string, never>;
  /** Model Codex reported for the final turn, with a session-file fallback when the stream named no model. */
  servedModel?: string | null;
  servedModelReason?: string;
  /** Source of {@link servedModel}; absent beside a null. */
  servedModelSource?: CodexServedModelSource;
  /** Completed model-output and tool-call items. */
  modelSteps?: number;
  compactionEvents: [];
  compactionFailures: [];
  compactionConfigured: false;
  qualitySuspect: false;
  workerDurationMs: number;
  windowConsumption?: ProviderWindowConsumption;
}

export interface ProviderCapacityWindow {
  name: string;
  usedPercent: number;
  resetsAt?: number | string;
}

export interface ProviderCapacity {
  refusedUntilMs?: number;
  provider: WorkerProviderId;
  readable: boolean;
  windows: ProviderCapacityWindow[];
  /**
   * Optional provider-level pressure used only for cross-subscription allocation. Concrete model
   * eligibility and before/after attribution remain scoped to `windows`.
   */
  allocationWindows?: ProviderCapacityWindow[];
  detail?: string;
  accountLabel?: string;
  /** Concrete account-visible model chosen for this capacity reading. */
  model?: string;
  /** Concrete reasoning effort supported by that model. */
  effort?: string;
  /** Bounded account-visible Codex broker decision captured by the same app-server read. */
  modelDecision?: CodexModelDecision;
  /** Manual reset readiness — count and earliest expiry only, NEVER a credit id. */
  resetCredits?: { availableCount: number; earliestExpiresAt?: number };
  /** W1-T10382: the Codex bucket's prepaid credits as read; see {@link codexCreditsSpendable}. */
  credits?: CodexCredits;
  /** Subscription quota answered below the reserve. Spendable Codex credits can still admit
   *  an exhausted candidate. See {@link providerRefusalCondition}. */
  exhausted?: boolean;
  carriedForward?: { readAt: number; ageMs: number; failure: string; failureKind?: "timeout" | "starved" };
  creditsRescue?: CodexCreditsRescue;
  probeFailure?: "timeout" | "starved" | "terminal";
}

/** W1-T13855: credits from a last-good reading or the generic pool carried past the reserve. */
export interface CodexCreditsRescue {
  path: "carried" | "generic-bucket";
  /** Projected spendable balance, possibly null for unlimited credits. */
  projectedBalance: number | null;
  ageMs?: number;
  failureKind?: "timeout" | "starved";
}

/** W1-T10382: the lane a Codex account past its reserve is admitted on when its prepaid credits can carry it. */
export type ProviderLane = "codex-credits";

/** W1-T10382: prepaid Codex credits. `balance` is `null` when the app-server's decimal string is unreadable, never 0. */
export interface CodexCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: number | null;
  /** Why these credits cannot carry the bucket: a reached spend control, or a reached type credits do not lift. */
  blocked?: string;
}

/** Whether credits can carry a Codex bucket past its reserve: unlimited, or a positive balance, and nothing blocking. */
export function codexCreditsSpendable(credits: CodexCredits | undefined): boolean {
  if (!credits || credits.blocked !== undefined) return false;
  return credits.unlimited || (credits.hasCredits && credits.balance !== null && credits.balance > 0);
}

export type CodexModelTier = "economy" | "balanced" | "frontier";
export type CodexModelIneligibleReason =
  | "unmapped"
  | "divergence-incident"
  | "unsupported-effort"
  | "quota-unreadable"
  | "below-reserve";
export type CodexModelPreferenceBypassReason = CodexModelIneligibleReason | "not-visible";

/** A ladder model refused for an open divergence incident, including its incident identity. */
export interface CodexModelRefusal {
  reason: typeof DIVERGENCE_INCIDENT_REFUSAL;
  incidentId: string;
}

export interface CodexModelPreference {
  capability: CodexModelTier;
  effort: string;
  model: string;
}

export interface CodexModelDecisionOption {
  id: string;
  displayName?: string;
  supportedEfforts: string[];
  accountDefault: boolean;
  mapped: boolean;
  eligible: boolean;
  selected: boolean;
  windows: ProviderCapacityWindow[];
  reason?: CodexModelIneligibleReason;
  balancedTrialEligible?: true;
  /** The open divergence incident that refused this ladder model. */
  refusal?: CodexModelRefusal;
  /** W1-T10382: eligible only because its credits carry it past the reserve. */
  lane?: ProviderLane;
}

/** Which lane started a spawn on the tier below its mount: a first fix round (W1-T13967) or a canary build (W1-T14549). */
export type EconomyFirstReason = "fix-economy-first" | "build-economy-first";

/** Source of a Codex model preference (W1-T13447). */
export type CodexPreferenceSource = "operator" | "fix-learner";

export interface CodexModelDecision {
  requestedCapability: CodexModelTier;
  capabilityOverride?: { from: CodexModelTier; reason: EconomyFirstReason };
  requestedEffort: string;
  mappedCandidates: string[];
  options: CodexModelDecisionOption[];
  /** W1-T16314: the ladder models dropped from {@link mappedCandidates}. */
  refusedModels?: Array<CodexModelRefusal & { model: string }>;
  selectedModel?: string;
  selectedEffort?: string;
  preferredModel?: string;
  /** Where preferredModel came from, when known. */
  preferenceSource?: CodexPreferenceSource;
  preferenceBypass?: CodexModelPreferenceBypassReason;
  /** Task-stable overlap assignment, attached only when both versions were eligible. */
  switchback?: SwitchbackAssignment;
  /** W1-T3097: original Claude model, e.g. `"claude-opus-5"`, for attributing
   * {@link capabilityFallbackReason} to the lane that downgraded. */
  requestedModel?: string;
  /** W1-T3097: present ONLY for an unreadable capability table; see {@link resolveCodexCapability}.
   * Keep read failure distinct from policy when attributing `served_model`. */
  capabilityFallbackReason?: CodexCapabilityFallbackReason;
  /** W1-T3958: the routing-pool-v1 receipt, present only when the read was given a pool. */
  routingPool?: RoutingPoolDecision;
  /** W1-T13447: the Sol trial's assignment or exclusion, while registered. */
  solModelTrial?: SolModelTrialDecision;
}

export interface ProviderSelection {
  provider: WorkerProviderId;
  capacity: ProviderCapacity;
  tightestRemainingPercent: number;
  /** Squared usable headroom, or squared usable headroom per hour in a reset-aware draw. */
  allocationWeight?: number;
  /** Intended share among the eligible providers at this decision point. */
  allocationSharePercent?: number;
  /** W1-T4617: the draw that picked this provider, and every drawn candidate's probability. */
  draw?: RoutingDraw;
  /** W1-T10382: present when no subscription had headroom and Codex credits carry this spawn. */
  lane?: ProviderLane;
  resetAware?: Array<ResetBudget & { provider: WorkerProviderId }>;
}

export interface ProviderWindowConsumption {
  provider: WorkerProviderId;
  percentConsumed: number | null;
  windowName?: string;
  resetsAt?: number | string;
  reason?:
    | "provider-mismatch"
    | "capacity-unreadable"
    | "no-reset-stable-window"
    | "counter-regressed"
    | "overlapping-provider-work"
    | "account-mismatch";
}

export interface ProviderWindowMeasurement {
  readonly provider: WorkerProviderId;
  readonly before: ProviderCapacity;
  overlapped: boolean;
}

const activeProviderWindowMeasurements = new Map<WorkerProviderId, Set<ProviderWindowMeasurement>>();

export function clearProviderWindowMeasurements(): void {
  activeProviderWindowMeasurements.clear();
}

/** Begin a per-worker attribution interval, contaminating every same-provider peer already live. */
export function beginProviderWindowMeasurement(before: ProviderCapacity): ProviderWindowMeasurement {
  const active = activeProviderWindowMeasurements.get(before.provider) ?? new Set<ProviderWindowMeasurement>();
  for (const measurement of active) measurement.overlapped = true;
  const measurement: ProviderWindowMeasurement = {
    provider: before.provider,
    before,
    overlapped: active.size > 0,
  };
  active.add(measurement);
  activeProviderWindowMeasurements.set(before.provider, active);
  return measurement;
}

function removeProviderWindowMeasurement(measurement: ProviderWindowMeasurement): void {
  const active = activeProviderWindowMeasurements.get(measurement.provider);
  active?.delete(measurement);
  if (active?.size === 0) activeProviderWindowMeasurements.delete(measurement.provider);
}

export function abandonProviderWindowMeasurement(measurement: ProviderWindowMeasurement): void {
  removeProviderWindowMeasurement(measurement);
}

/** Finish an interval only when one worker owned that provider for the full observation. */
export function finishProviderWindowMeasurement(
  measurement: ProviderWindowMeasurement,
  after: ProviderCapacity,
): ProviderWindowConsumption {
  removeProviderWindowMeasurement(measurement);
  if (measurement.overlapped) {
    return { provider: measurement.provider, percentConsumed: null, reason: "overlapping-provider-work" };
  }
  return providerWindowConsumption(measurement.before, after);
}

/** Largest percentage-point burn across reset-stable windows. Changed/absent resets are incomparable;
 * regressed counters are refused, never negative credits. Callers must separately exclude overlapping
 * same-provider work before attributing these captured readings to one worker. */
export function providerWindowConsumption(
  before: ProviderCapacity,
  after: ProviderCapacity,
): ProviderWindowConsumption {
  if (before.provider !== after.provider) {
    return { provider: before.provider, percentConsumed: null, reason: "provider-mismatch" };
  }
  // W1-T2828: reject cross-account deltas: name + resetsAt can match accounts sharing a reset.
  // Missing labels prove no mismatch; unlabeled hosts still attribute spend.
  if (
    before.accountLabel !== undefined &&
    after.accountLabel !== undefined &&
    before.accountLabel !== after.accountLabel
  ) {
    return { provider: before.provider, percentConsumed: null, reason: "account-mismatch" };
  }
  if (!before.readable || !after.readable) {
    return { provider: before.provider, percentConsumed: null, reason: "capacity-unreadable" };
  }

  const candidates: Array<{ percentConsumed: number; windowName: string; resetsAt: number | string }> = [];
  let regressed = false;
  for (const start of before.windows) {
    if (start.resetsAt === undefined) continue;
    const end = after.windows.find(
      (window) =>
        window.name === start.name &&
        window.resetsAt !== undefined &&
        typeof window.resetsAt === typeof start.resetsAt &&
        window.resetsAt === start.resetsAt,
    );
    if (!end) continue;
    if (
      !Number.isFinite(start.usedPercent) ||
      !Number.isFinite(end.usedPercent) ||
      start.usedPercent < 0 ||
      start.usedPercent > 100 ||
      end.usedPercent < 0 ||
      end.usedPercent > 100
    ) {
      continue;
    }
    const delta = end.usedPercent - start.usedPercent;
    if (delta < 0) {
      regressed = true;
      continue;
    }
    candidates.push({ percentConsumed: delta, windowName: start.name, resetsAt: start.resetsAt });
  }
  if (regressed) return { provider: before.provider, percentConsumed: null, reason: "counter-regressed" };
  if (candidates.length === 0) {
    return { provider: before.provider, percentConsumed: null, reason: "no-reset-stable-window" };
  }
  candidates.sort((a, b) => b.percentConsumed - a.percentConsumed || a.windowName.localeCompare(b.windowName));
  return { provider: before.provider, ...candidates[0] };
}

export class ProviderCapacityBlockedError extends Error {
  readonly reasonClass = "blocked_toolchain";
  constructor(readonly capacities: ProviderCapacity[]) {
    super(`no configured worker subscription has readable headroom: ${capacities.map(renderProviderRefusal).join(", ")}`);
    this.name = "ProviderCapacityBlockedError";
  }
}

/** W1-T3718: `full` answered without reserve headroom; `cannot-be-asked` gave no readable answer.
 * The 2026-09-17 unreadable/174s probe failures masqueraded as budget exhaustion. Keep them apart:
 * only `full` argues for paying for fallback. */
export type ProviderRefusalCondition = "full" | "cannot-be-asked";

export function providerRefusalCondition(capacity: ProviderCapacity): ProviderRefusalCondition {
  if (capacity.exhausted === true) return "full";
  if (!capacity.readable) return "cannot-be-asked";
  return capacity.windows.some(validCapacityWindow) ? "full" : "cannot-be-asked";
}

function providerRefusalDetail(capacity: ProviderCapacity): string {
  const remaining = tightestRemaining(capacity);
  return capacity.readable && Number.isFinite(remaining) ? `${remaining}% remaining` : capacity.detail ?? "unreadable";
}

function renderProviderRefusal(capacity: ProviderCapacity): string {
  const condition = providerRefusalCondition(capacity) === "full" ? "full" : "cannot be asked";
  return `${capacity.provider}=${condition} (${providerRefusalDetail(capacity)})`;
}

export class CodexToolchainBlockedError extends Error {
  readonly reasonClass = "blocked_toolchain";
  constructor(message: string) {
    super(message);
    this.name = "CodexToolchainBlockedError";
  }
}

function validCapacityWindow(window: ProviderCapacityWindow): boolean {
  return Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100;
}

function providerAllocationWindows(capacity: ProviderCapacity): ProviderCapacityWindow[] {
  const projected = capacity.allocationWindows?.filter(validCapacityWindow) ?? [];
  return projected.length > 0 ? projected : capacity.windows;
}

function tightestRemaining(capacity: ProviderCapacity): number {
  const windows = providerAllocationWindows(capacity);
  if (!capacity.readable || windows.length === 0) return Number.NEGATIVE_INFINITY;
  return Math.min(...windows.map((window) => 100 - window.usedPercent));
}

/**
 * W1-T14868: the headroom a provider can still spend, judged against each window's OWN ceiling. A window's final
 * rung raises it above the flat reserve, so held reserve weighs in the draw instead of expiring unused.
 * Without a clock, or with no reset on a window, the ceiling is the flat reserve.
 */
export function usableHeadroomPercent(capacity: ProviderCapacity, tightestRemainingPercent: number, reservePercent: number,
  timing?: ProviderHeadroomTiming): number {
  const windows = providerAllocationWindows(capacity).filter(validCapacityWindow);
  if (!timing || windows.length === 0) return tightestRemainingPercent - reservePercent;
  return Math.min(...windows.map((window) => windowReserveCeiling(window, reservePercent, timing) - window.usedPercent));
}

/** One subscription as the auction saw it: whether it could take work, why not, and its headroom. */
export interface ProviderEligibility {
  eligible: boolean;
  reason?: "unreadable" | "below-reserve" | "refused-until-reset";
  /** W1-T10382: admitted past the reserve on prepaid Codex credits, not on subscription headroom. */
  lane?: ProviderLane;
  /** Tightest remaining window percentage; `null` when nothing readable was reported. */
  headroomPercent: number | null;
}

/** W1-T14200: one decision's clock and plan/policy.yaml's reset curve, the dispatch gate's own. */
export interface ProviderHeadroomTiming {
  nowMs: number;
  policy: HeadroomPolicy;
}

/** A window's admission ceiling: the flat reserve, unless its known future reset is on a rung above the
 * curve's catch-all (the final day), which then binds when higher. */
export function windowReserveCeiling(window: Pick<ProviderCapacityWindow, "resetsAt">, reservePercent: number,
  timing?: ProviderHeadroomTiming): number {
  const flat = 100 - reservePercent;
  if (!timing) return flat;
  const hoursToReset = windowHoursToReset(window.resetsAt, timing.nowMs);
  if (hoursToReset === null || hoursToReset < 0) return flat;
  const rung = resolveHeadroomLimitPct(hoursToReset, timing.policy);
  return rung > resolveHeadroomLimitPct(null, timing.policy) ? Math.max(flat, rung) : flat;
}

/** The auction's own admission test, exported so a decision record states it rather than re-deriving it. */
export function providerEligibility(capacity: ProviderCapacity, reservePercent: number,
  timing?: ProviderHeadroomTiming): ProviderEligibility {
  if (capacity.provider === "claude" && (capacity.refusedUntilMs ?? 0) > (timing?.nowMs ?? systemClock.now())) {
    return { eligible: false, reason: "refused-until-reset", headroomPercent: null };
  }
  // W1-T10383: an exhausted capacity ANSWERED (every candidate sat below the reserve), so it is
  // `below-reserve` with the tightest window it still carries, not `unreadable`.
  if (capacity.exhausted === true) {
    const carried = providerAllocationWindows(capacity).filter(validCapacityWindow);
    const headroomPercent = carried.length > 0 ? Math.min(...carried.map((window) => 100 - window.usedPercent)) : null;
    if (capacity.provider === "codex" && capacity.windows.length > 0 && capacity.windows.every(validCapacityWindow) &&
        codexCreditsSpendable(capacity.credits)) {
      return { eligible: true, lane: "codex-credits", headroomPercent };
    }
    return { eligible: false, reason: "below-reserve", headroomPercent };
  }
  const remaining = tightestRemaining(capacity);
  const headroomPercent = Number.isFinite(remaining) ? remaining : null;
  if (!capacity.readable || capacity.windows.length === 0) return { eligible: false, reason: "unreadable", headroomPercent };
  const admitted = capacity.windows.every((window) => validCapacityWindow(window) &&
    window.usedPercent < windowReserveCeiling(window, reservePercent, timing));
  if (admitted) return { eligible: true, headroomPercent };
  // W1-T10382: past the reserve, Codex credits carry the work ahead of every cash fallback.
  if (capacity.provider === "codex" && capacity.windows.every(validCapacityWindow) && codexCreditsSpendable(capacity.credits)) {
    return { eligible: true, lane: "codex-credits", headroomPercent };
  }
  return { eligible: false, reason: "below-reserve", headroomPercent };
}

/** The reserve at which a model comparison (a sealed build pair, a second review) stops: 5 points before ordinary work does (W1-T18697). */
export const comparisonReservePercent = (reservePercent: number): number => reservePercent + 5;

/** Whether a subscription has room for a comparison. Its curve is one rung whatever the reset: the reserve that ordinary work may spend in a
 *  window's last day is never a comparison's. A caller also refuses a verdict that names a lane, which is credits and not headroom. */
export function comparisonEligibility(capacity: ProviderCapacity, reservePercent: number): ProviderEligibility {
  const reserve = comparisonReservePercent(reservePercent);
  return providerEligibility(capacity, reserve, { nowMs: 0, policy: [{ maxHoursToReset: Infinity, limitPct: 100 - reserve }] });
}

/** W1-T4617: record selection probability for outcome weighting. One uniform draw uses FNV-1a
 * with mulberry32, keyed by `(task id, attempt, decision point)`.
 * Unlike the old arrival-correlated golden-ratio counter, it is clock/weight independent and
 * reproducible; expected shares equal normalized `(headroom - reserve)^2` weights. */
export const ROUTING_DRAW_METHOD = "fnv1a-mulberry32/v1";

/** The decision point of one spawn: a digest of what it asks for, so a fix rung and a reviewer draw apart. */
export function spawnDecisionPoint(request: { model?: string; effort?: string; sandboxIntent?: string; prompt: string }): string {
  const text = [request.model ?? "", request.effort ?? "", request.sandboxIntent ?? "", request.prompt].join("\u0000");
  return `spawn:${seedOf(text).toString(16).padStart(8, "0")}`;
}

/** One recorded draw: its method, value, seed and each drawn candidate's selection probability. */
export interface RoutingDraw {
  method: typeof ROUTING_DRAW_METHOD;
  value: number;
  /** Eight hex digits of the hashed seed, or `supplied` when a caller passed the value itself. */
  seed: string;
  key?: RoutingDrawKey;
  probabilities: Array<{ provider: WorkerProviderId; probability: number }>;
  /** W1-T5535: present ONLY when a learned mixing shaped the probabilities; each provider's three shares. */
  learned?: {
    epsilon: number;
    probabilities: Array<{ provider: WorkerProviderId; headroom: number; learned: number; final: number }>;
  };
}

/**
 * W1-T5535: a learned per-provider multiplier on the headroom weights, mixed with the pure-headroom
 * probabilities as `(1 - epsilon) * p_learned + epsilon * p_headroom`. Absent, the selector is unchanged.
 */
export interface ProviderMixing {
  epsilon: number;
  multipliers: Partial<Record<WorkerProviderId, number>>;
  /** W1-T12148: each provider's measured advantage on this spawn's pipeline, on top of `multipliers`. Set for the shadow only. */
  pipelineValue?: Partial<Record<WorkerProviderId, number>>;
}

function resolveRoutingDraw(source: number | RoutingDrawSeed): { value: number; seed: string; key?: RoutingDrawKey; order?: readonly WorkerProviderId[] } {
  if (typeof source !== "object") {
    const value = Number.isFinite(source) ? Math.min(Math.max(source, 0), 1 - Number.EPSILON) : 0;
    return { value, seed: "supplied" };
  }
  const { order, ...key } = source;
  return { ...routingDrawValue(key), key, ...(order ? { order } : {}) };
}

/**
 * Select across eligible subscriptions in proportion to squared usable tight-window headroom.
 * When measured headroom would expire, weigh it by the time left to spend it.
 * Unreadable providers and providers at the reserve boundary are excluded before weighting. The
 * pick is ONE draw over those weights (see {@link ROUTING_DRAW_METHOD}); a number is taken as the
 * drawn value itself, which is the test seam and the single-candidate path.
 */
export function selectWorkerProvider(
  capacities: ProviderCapacity[],
  reservePercent = 5,
  draw: number | RoutingDrawSeed = 0,
  mixing?: ProviderMixing,
  timing?: ProviderHeadroomTiming,
  nowMs = timing?.nowMs,
): ProviderSelection {
  const admitted = capacities
    .map((capacity) => ({ capacity, lane: providerEligibility(capacity, reservePercent, timing) }))
    .filter((entry) => entry.lane.eligible);
  // W1-T10382: subscription headroom wins; a credits lane is drawn only when no subscription has any.
  const headroom = admitted.filter((entry) => entry.lane.lane === undefined);
  const eligible = (headroom.length > 0 ? headroom : admitted)
    .map(({ capacity, lane: { lane, headroomPercent } }) => {
      const tightestRemainingPercent = headroomPercent ?? Number.NEGATIVE_INFINITY;
      return {
        provider: capacity.provider,
        capacity,
        tightestRemainingPercent,
        allocationWeight: Math.max(1, usableHeadroomPercent(capacity, tightestRemainingPercent, reservePercent, timing)) ** 2,
        ...(lane ? { lane } : {}),
      };
    })
    .sort((a, b) => b.tightestRemainingPercent - a.tightestRemainingPercent);
  if (eligible.length === 0) throw new ProviderCapacityBlockedError(capacities);
  let resetAware: ProviderSelection["resetAware"];
  if (nowMs !== undefined && headroom.length > 0) {
    const budgets = eligible.map(({ provider, capacity }) => {
      const window = providerAllocationWindows(capacity).reduce<ProviderCapacityWindow | undefined>((tightest, next) =>
        !tightest || next.usedPercent > tightest.usedPercent ? next : tightest, undefined);
      const budget = window && resetBudget(window, reservePercent, nowMs, { creditsLane: false });
      return budget && { provider, ...budget };
    });
    if (budgets.every((budget) => budget !== undefined) && budgets.some((budget) => budget.leftAtReset > 0)) {
      resetAware = budgets;
      for (const [index, budget] of budgets.entries()) {
        eligible[index].allocationWeight = (Math.max(1, budget.usableBudget) / budget.hoursToReset) ** 2;
      }
    }
  }
  const headroomTotal = eligible.reduce((sum, item) => sum + item.allocationWeight, 0);
  const mixed = mixing ? mixedProbabilities(eligible, headroomTotal, mixing) : undefined;
  // The walk's weights ARE the probabilities when a mixing is present, else the headroom weights themselves.
  const walkWeight = (item: { allocationWeight: number }, index: number) => mixed ? mixed[index].final : item.allocationWeight;
  const totalWeight = mixed ? mixed.reduce((sum, entry) => sum + entry.final, 0) : headroomTotal;
  const resolved = resolveRoutingDraw(draw);
  const recorded: RoutingDraw = {
    method: ROUTING_DRAW_METHOD,
    value: resolved.value,
    seed: resolved.seed,
    ...(resolved.key ? { key: resolved.key } : {}),
    probabilities: eligible.map((item, index) => ({ provider: item.provider, probability: walkWeight(item, index) / totalWeight })),
    ...(mixed && mixing
      ? { learned: { epsilon: mixing.epsilon, probabilities: mixed.map((entry, index) => ({ provider: eligible[index].provider, ...entry })) } }
      : {}),
  };
  const weighted = eligible.map((item, index) => ({
    ...item,
    walkWeight: walkWeight(item, index),
    allocationSharePercent: walkWeight(item, index) / totalWeight * 100,
    draw: recorded,
    ...(resetAware ? { resetAware } : {}),
  }));
  // The walk's order moves no probability; an experiment fixes it so one task-keyed value reads as one arm.
  const rank = (provider: WorkerProviderId) => {
    const index = resolved.order?.indexOf(provider) ?? -1;
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const walk = resolved.order ? [...weighted].sort((a, b) => rank(a.provider) - rank(b.provider)) : weighted;
  const targetWeight = resolved.value * totalWeight;
  let cumulativeWeight = 0;
  for (const item of walk) {
    cumulativeWeight += item.walkWeight;
    if (targetWeight < cumulativeWeight) return stripWalkWeight(item);
  }
  return stripWalkWeight(walk[walk.length - 1]);
}

/** The walk weight is the selector's own bookkeeping: the returned selection keeps its pre-W1-T5535 shape. */
function stripWalkWeight<T extends { walkWeight: number }>(item: T): Omit<T, "walkWeight"> {
  const { walkWeight: _walkWeight, ...selection } = item;
  return selection;
}

/** Each provider's headroom share, its share once weighted by its learned multiplier, and the epsilon mix. */
function mixedProbabilities(
  eligible: ReadonlyArray<{ provider: WorkerProviderId; allocationWeight: number }>,
  headroomTotal: number,
  mixing: ProviderMixing,
): Array<{ headroom: number; learned: number; final: number }> {
  const positive = (value: number | undefined): value is number => typeof value === "number" && value > 0;
  const known = eligible.map((item) => mixing.multipliers[item.provider]).filter(positive);
  // A provider with no learned multiplier takes the mean of the others', so it is neither favoured nor starved.
  const fallback = known.length > 0 ? known.reduce((sum, value) => sum + value, 0) / known.length : 1;
  const raw = eligible.map((item) => {
    const multiplier = mixing.multipliers[item.provider];
    return item.allocationWeight * (positive(multiplier) ? multiplier : fallback) * (mixing.pipelineValue?.[item.provider] ?? 1);
  });
  const rawTotal = raw.reduce((sum, value) => sum + value, 0);
  const epsilon = Math.min(Math.max(mixing.epsilon, 0), 1);
  return eligible.map((item, index) => {
    const headroom = item.allocationWeight / headroomTotal;
    const learned = raw[index] / rawTotal;
    return { headroom, learned, final: (1 - epsilon) * learned + epsilon * headroom };
  });
}

/** The pipelines a routing experiment measures: the keys of each arm's `pipelines` on its result row. */
export type RoutingPipeline = keyof RoutingExperimentResult["differences"];

/** W1-T12148: each provider's rate on one pipeline over the mean of the rates, and the result row it came from. */
export interface PipelineValueAdvantage {
  multipliers: Partial<Record<WorkerProviderId, number>>;
  /** `null` when no row could be used: every multiplier is then 1, and `reason` says why. */
  result: { run_id: string; experiment_id: string; day: string; ts: string; capability: string; effort: string } | null;
  reason?: "no-pipeline" | "no-concluded-result" | "ledger-unread";
}

/** The `routing.pipeline_value_shadow` record of an assignment. It changes no routing. */
export interface PipelineValueShadow extends PipelineValueAdvantage {
  pipeline: RoutingPipeline | null;
  /** The provider the auction would have picked with each weight multiplied. */
  provider: WorkerProviderId;
  probabilities: { auction: RoutingDraw["probabilities"]; shadow: RoutingDraw["probabilities"] };
  differs: boolean;
}

/**
 * The advantage the newest concluded `routing.experiment.result` row gives each provider on `pipeline`. A review's rate
 * counts FAILED reviews, so its complement is the measure there. A decided result is written again every day, so
 * several experiments share the newest day: the spawn's own capability and effort then come first.
 */
export function pipelineValueAdvantage(rows: readonly Record<string, unknown>[], pipeline: RoutingPipeline,
  cell: { capability?: string; effort?: string } = {}): PipelineValueAdvantage {
  const usable = rows.flatMap((row) => {
    const result = row.result as Partial<RoutingExperimentResult> | null | undefined;
    const experiment = ROUTING_EXPERIMENTS.find((candidate) => candidate.id === row.experiment_id);
    if (row.step !== "routing.experiment.result" || result?.status !== "concluded" || !experiment || !Array.isArray(result.arms)) return [];
    const rates = Object.entries(experiment.arms).map(([provider, label]) => {
      const rate = result.arms!.find((arm) => arm?.arm === label)?.pipelines?.[pipeline]?.rate;
      const measured = typeof rate === "number" && rate >= 0 && rate <= 1;
      return { provider: provider as WorkerProviderId, rate: !measured ? NaN : pipeline === "review" ? 1 - rate : rate };
    });
    const mean = rates.reduce((sum, entry) => sum + entry.rate, 0) / rates.length;
    if (!(mean > 0)) return []; // An arm with no rate, or no success in either arm, shows no advantage.
    const { capability, effort } = experiment;
    return [{
      ownCell: Number(capability === cell.capability && effort === cell.effort),
      multipliers: Object.fromEntries(rates.map((entry) => [entry.provider, entry.rate / mean])),
      result: { run_id: String(row.run_id), experiment_id: experiment.id, day: String(row.day), ts: String(row.ts), capability, effort },
    }];
  });
  const [newest] = usable.sort((a, b) => b.result.day.localeCompare(a.result.day) || b.ownCell - a.ownCell || b.result.ts.localeCompare(a.result.ts));
  return newest ? { multipliers: newest.multipliers, result: newest.result } : { multipliers: {}, result: null, reason: "no-concluded-result" };
}

/** Results are written once a UTC day, so a process reads them again at most hourly. */
const PIPELINE_VALUE_CACHE_MS = 3_600_000;
/** A decided result is written again every day; a week allows for a measurement pass that did not run. */
const PIPELINE_VALUE_WINDOW_MS = 7 * 86_400_000;
const pipelineValueReads = new Map<string, { atMs: number; rows: Promise<Array<Record<string, unknown>> | undefined> }>();

/** The last week's result rows, or undefined when a file that exists could not be read: it may hold the newest one. */
async function readPipelineValueRows(stateDir: string, nowMs: number): Promise<Array<Record<string, unknown>> | undefined> {
  const steps = ["routing.experiment.result"];
  try {
    const { rows, unread } = await ledgerRowsFor(stateDir, { steps, since: fixedClock(nowMs - PIPELINE_VALUE_WINDOW_MS).iso() },
      { rotationLines: ledgerLineDigests(stateDir, { holder: "worker-provider.pipeline-value", version: "1", steps }) });
    const missed = unread.filter((path) => existsSync(path));
    if (missed.length === 0) return rows;
    console.error(JSON.stringify({ event: "worker.pipeline_value_unread", unread: missed }));
  } catch (error) {
    console.error(JSON.stringify({ event: "worker.pipeline_value_unread", reason: String((error as Error)?.message ?? error).slice(0, 300) }));
  }
  return undefined;
}

/** {@link pipelineValueAdvantage} from the ledger. It never throws: a shadow must not cost a spawn. */
export async function readPipelineValueAdvantage(stateDir: string, pipeline: RoutingPipeline | null,
  cell: { capability?: string; effort?: string }, nowMs: number): Promise<PipelineValueAdvantage> {
  if (pipeline === null) return { multipliers: {}, result: null, reason: "no-pipeline" };
  let read = pipelineValueReads.get(stateDir);
  if (!read || Math.abs(nowMs - read.atMs) >= PIPELINE_VALUE_CACHE_MS) {
    read = { atMs: nowMs, rows: readPipelineValueRows(stateDir, nowMs) };
    pipelineValueReads.set(stateDir, read);
  }
  const rows = await read.rows;
  if (rows) return pipelineValueAdvantage(rows, pipeline, cell);
  if (pipelineValueReads.get(stateDir) === read) pipelineValueReads.delete(stateDir);
  return { multipliers: {}, result: null, reason: "ledger-unread" };
}

/**
 * W1-T12148: the selection {@link selectWorkerProvider} would make with each weight multiplied by the provider's
 * measured advantage. `mixing` is the auction's own, when the fix learner shaped it. With no result it is the same call.
 */
export function pipelineValueShadowSelection(
  capacities: ProviderCapacity[],
  reservePercent: number,
  draw: number | RoutingDrawSeed,
  advantage: PipelineValueAdvantage,
  timing?: ProviderHeadroomTiming,
  mixing?: ProviderMixing,
): ProviderSelection {
  const valued = advantage.result ? { ...(mixing ?? { epsilon: 0, multipliers: {} }), pipelineValue: advantage.multipliers } : mixing;
  return selectWorkerProvider(capacities, reservePercent, draw, valued, timing);
}

/**
 * W1-T4617: the selection probability a `worker.assignment` row carries. `unavailable` is a named
 * state with a reason -- never 0, never omitted -- because a propensity-weighted estimate that read
 * a missing probability as zero would divide by it.
 */
export interface RoutingPropensity {
  method: typeof ROUTING_DRAW_METHOD | "single-candidate" | "unavailable";
  selectedProbability: number | "unavailable";
  candidates: Array<{ provider: WorkerProviderId; probability: number | "unavailable" }>;
  unavailableReason?: string;
  draw?: { value: number; seed: string; key?: RoutingDrawKey };
}

/**
 * Derive the propensity of one assignment. An auction selection reads its own draw (an ineligible
 * or policy-excluded candidate is a KNOWN 0); no auction means one candidate at probability 1; a
 * rule that settled the provider outside any weighing, or a selection with no draw, is unavailable.
 */
export function selectionPropensity(input: {
  selected: WorkerProviderId;
  considered: readonly WorkerProviderId[];
  selection?: Pick<ProviderSelection, "draw">;
  unavailableReason?: string;
}): RoutingPropensity {
  const providers = [...new Set([...input.considered, input.selected])];
  const reason = input.unavailableReason ?? (input.selection && !input.selection.draw ? "missing-weight" : undefined);
  if (reason !== undefined) {
    return {
      method: "unavailable",
      selectedProbability: "unavailable",
      candidates: providers.map((provider) => ({ provider, probability: "unavailable" as const })),
      unavailableReason: reason,
    };
  }
  const draw = input.selection?.draw;
  if (!draw) {
    return { method: "single-candidate", selectedProbability: 1, candidates: [{ provider: input.selected, probability: 1 }] };
  }
  const probability = new Map(draw.probabilities.map((entry) => [entry.provider, entry.probability]));
  return {
    method: draw.method,
    selectedProbability: probability.get(input.selected) ?? "unavailable",
    candidates: providers.map((provider) => ({ provider, probability: probability.get(provider) ?? 0 })),
    draw: { value: draw.value, seed: draw.seed, ...(draw.key ? { key: draw.key } : {}) },
  };
}

/** W1-T4670: expose {@link allocateUpgrades} for queued candidates by predicted gain/window share.
 * ADDITIVE ONLY: mounts' per-role tiers and {@link selectWorkerProvider}'s auction remain live.
 * Spending requires a winning offline {@link import("./upgrade-allocation.js").replayUpgradeAllocationPolicy}
 * (design point ii); default empty candidates cost nothing and upgrade nothing until operator wiring. */
export function queuedUpgradeAllocation(
  candidates: readonly UpgradeCandidateTask[],
  liveWindow: LiveUpgradeWindow,
): UpgradeAllocationDecision[] {
  return allocateUpgrades(candidates, liveWindow);
}

function claudeWeeklyWindows(weekly: readonly WeeklyWindow[]): ProviderCapacityWindow[] {
  return weekly.map((window) => ({ name: `weekly (${window.label})`, usedPercent: window.percentUsed, resetsAt: window.resetsAt }));
}

export function claudeCapacityFromUsageCase(reading: SdkUsageCase, accountLabel?: string): ProviderCapacity {
  if (reading.kind === "session") return claudeCapacityFromUsage(reading.snapshot, accountLabel);
  if (reading.kind !== "weekly-only") {
    return { provider: "claude", readable: false, windows: [], detail: `capacity unreadable: ${reading.kind}` };
  }
  const windows = claudeWeeklyWindows(reading.weekly);
  const valid = windows.filter(validCapacityWindow);
  return {
    provider: "claude",
    readable: true,
    ...(accountLabel ? { accountLabel } : {}),
    windows,
    ...(valid.length > 0 ? { allocationWindows: valid } : {}),
    detail: "no five-hour window in the reading: weekly windows only",
  };
}

export function claudeCapacityFromUsage(
  snapshot: UsageSnapshot | undefined,
  accountLabel?: string,
): ProviderCapacity {
  if (!snapshot) return { provider: "claude", readable: false, windows: [], detail: "capacity unreadable" };
  if (!snapshot.session) {
    return claudeCapacityFromUsageCase({ kind: "weekly-only", weekly: snapshot.weekly, billingMode: snapshot.billingMode }, accountLabel);
  }
  const weeklyWindows = claudeWeeklyWindows(snapshot.weekly);
  const validWeeklyWindows = weeklyWindows.filter(validCapacityWindow);
  return {
    provider: "claude",
    readable: true,
    // Match capacityFromBucket's Codex label so readers can compare providers.
    ...(accountLabel ? { accountLabel } : {}),
    windows: [
      { name: "session (5h)", usedPercent: snapshot.session.percentUsed, resetsAt: snapshot.session.resetsAt },
      ...weeklyWindows,
    ],
    ...(validWeeklyWindows.length > 0 ? { allocationWindows: validWeeklyWindows } : {}),
  };
}

interface CodexRateLimitWindow {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
}

const projectedCodexCreditsBalance = Symbol("projected Codex credits balance");

interface CodexRateLimitBucket {
  limitId?: unknown;
  limitName?: unknown;
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
  rateLimitReachedType?: unknown;
  spendControlReached?: unknown;
  /** W1-T10382: prepaid credits, spelled as the app-server's `CreditsSnapshot`; `balance` is a decimal string. */
  credits?: { hasCredits?: unknown; unlimited?: unknown; balance?: unknown } | null;
  [projectedCodexCreditsBalance]?: number;
}

interface CodexRateLimitResult {
  rateLimits?: CodexRateLimitBucket | null;
  rateLimitsByLimitId?: Record<string, CodexRateLimitBucket> | null;
  accountId?: unknown;
  /** Manual rate-limit reset grants. Read for READINESS only — never for spending. */
  rateLimitResetCredits?: CodexResetCreditsBlock | null;
}

/** The `rateLimitResetCredits` block as the app-server sends it. `credits[].id` is an actionable
 *  handle for `account/rateLimitResetCredit/consume`; this module never calls that method and
 *  {@link parseResetCredits} never carries the id out, so a leaked status file cannot become a
 *  spend. Only `expiresAt` is read from a credit. */
interface CodexResetCreditsBlock {
  availableCount?: unknown;
  credits?: Array<{ id?: unknown; status?: unknown; expiresAt?: unknown }> | null;
}

/** Non-sensitive reset count and earliest readable expiry. Absent block/unreadable count yields
 * `undefined` (unmeasured); a readable count without expiry stays count-only. Never invent a date
 * or synthesize 0: that would falsely claim no reset is available. */
export function parseResetCredits(block: unknown): { availableCount: number; earliestExpiresAt?: number } | undefined {
  if (!block || typeof block !== "object") return undefined;
  const raw = block as CodexResetCreditsBlock;
  const count = raw.availableCount;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return undefined;
  const expiries = (Array.isArray(raw.credits) ? raw.credits : [])
    .filter((credit) => credit && typeof credit === "object")
    .map((credit) => credit.expiresAt)
    .filter((at): at is number => typeof at === "number" && Number.isFinite(at) && at > 0);
  const earliest = expiries.length > 0 ? Math.min(...expiries) : undefined;
  return earliest === undefined ? { availableCount: count } : { availableCount: count, earliestExpiresAt: earliest };
}

export interface CodexModelInfo {
  id: string;
  model?: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
}

interface CodexModelListResult {
  data?: CodexModelInfo[];
  nextCursor?: string | null;
}

/** W1-T2573: last-resort candidates ONLY when mounts' capabilities are unavailable/omitted.
 * Real routing uses {@link CapabilityLadder.codex}; missing data preserves fail-soft dispatch. */
const FALLBACK_CODEX_MODELS: Record<CodexModelTier, string[]> = {
  economy: ["gpt-6-luna", "gpt-5.3-codex-spark", "gpt-5.4-mini"],
  balanced: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"],
  frontier: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.5"],
};
const SAFE_CODEX_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,95}$/;
// Use Codex's deployment-id grammar: Azure embeds it in a URL, so typos could change the target.
const SAFE_OPENWEIGHT_MODEL_ID = SAFE_CODEX_MODEL_ID;
const SAFE_CODEX_MODEL_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._()+:@-]{0,95}$/;
const SAFE_CODEX_EFFORT = /^[a-z][a-z0-9-]{0,31}$/;

function safeCodexModelLabel(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_CODEX_MODEL_LABEL.test(value) ? value : undefined;
}

function canonicalCodexModelId(model: CodexModelInfo): string | undefined {
  return typeof model.model === "string" && SAFE_CODEX_MODEL_ID.test(model.model)
    ? model.model
    : typeof model.id === "string" && SAFE_CODEX_MODEL_ID.test(model.id)
      ? model.id
      : undefined;
}

function normalizedModelName(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

function isCodexModelTier(value: unknown): value is CodexModelTier {
  return value === "economy" || value === "balanced" || value === "frontier";
}

/** W1-T2573: look up mounts' `capabilities.claude`, never infer tiers from model-name substrings.
 * Undeclared models or absent data explicitly default to "balanced", preserving legacy fallback. */
export function codexCapabilityForRequestedModel(
  capabilities: CapabilityLadder | undefined,
  requestedModel: string | undefined,
): CodexModelTier {
  const model = requestedModel?.toLowerCase() ?? "";
  const capability = capabilities?.claude[model];
  return isCodexModelTier(capability) ? capability : "balanced";
}

export function codexCapabilityBelow(capabilities: CapabilityLadder | undefined, model: string): CodexModelTier | undefined {
  if (!capabilities) return undefined;
  const rank = capabilities.ladder[codexCapabilityForRequestedModel(capabilities, model)]!;
  let below: CodexModelTier | undefined;
  for (const [tier, candidateRank] of Object.entries(capabilities.ladder)) {
    if (isCodexModelTier(tier) && candidateRank < rank && (below === undefined || candidateRank > capabilities.ladder[below]!)) {
      below = tier;
    }
  }
  return below;
}

/** Why {@link resolveCodexCapability} fell back to "balanced" for this request. Exactly one member today: the two OTHER
 *  ways a request can land on "balanced" — a genuinely unmapped model, or `requestedModel` itself being absent — are the
 *  documented default and carry no reason at all (W1-T3097). */
export type CodexCapabilityFallbackReason = "capability-table-unavailable";

/** Resolved Codex capability tier, paired with WHY a fallback was taken when one was. */
export interface CodexCapabilityResolution {
  tier: CodexModelTier;
  fallbackReason?: CodexCapabilityFallbackReason;
}

/** W1-T3097: wrap `codexCapabilityForRequestedModel` with a reason ONLY for an unreadable table.
 * Unmapped models also default to "balanced" but carry no reason. Both remain usable: never throw
 * or block dispatch (design point ii); tier-only callers retain the original lookup. */
export function resolveCodexCapability(
  capabilities: CapabilityLadder | undefined,
  requestedModel: string | undefined,
): CodexCapabilityResolution {
  const tier = codexCapabilityForRequestedModel(capabilities, requestedModel);
  return capabilities === undefined ? { tier, fallbackReason: "capability-table-unavailable" } : { tier };
}

/** W1-T2573, rationale 2: ordered candidates depend on BOTH capability and effort (e.g. sonnet/high
 * versus sonnet/medium). Missing effort rows use "medium"; absent capability data uses
 * {@link FALLBACK_CODEX_MODELS}. */
export function codexCandidatesForCapability(
  capabilities: CapabilityLadder | undefined,
  tier: CodexModelTier,
  requestedEffort: string | undefined,
): string[] {
  const byEffort = capabilities?.codex[tier];
  if (!byEffort) return FALLBACK_CODEX_MODELS[tier];
  const row = (requestedEffort && byEffort[requestedEffort]) || byEffort.medium;
  return row ?? FALLBACK_CODEX_MODELS[tier];
}

export function balancedTrialControl(capabilities: CapabilityLadder | undefined, effort: string): string | undefined {
  if (capabilities?.codex.balanced?.[effort] === undefined) return undefined;
  return codexCandidatesForCapability(capabilities, "balanced", effort).find(model => model.endsWith("-sol"));
}

/** Fail-soft default for absent/malformed mounts' `capabilities.cash`. It MIRRORS .remudero/mounts.yaml, so a
 * checkout with no table never silently prefers a different deployment (W1-T3598, W1-T17479);
 * test/the-trial-deployment-is-the-cheaper-compliant-one.test.ts checks parity.
 * W1-T3689: frontier uses Luna then Terra, avoiding the single-candidate trap seen in codex.balanced.low.
 * Economy/balanced lead with gpt-oss-120b; promote Luna for cash squeeze only after the subscription
 * auction blocks. gpt-5-nano left both rows before Azure retires it 2027-02-09; its price rows stay
 * so history still prices. */
const FALLBACK_OPENWEIGHT_MODELS: Record<CodexModelTier, string[]> = {
  economy: ["gpt-oss-120b", "gpt-6-luna"],
  balanced: ["gpt-oss-120b", "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.1-sol"],
  frontier: ["gpt-6-luna", "gpt-6.1-terra"],
};

/** The provider-neutral Claude-model -> capability lookup is shared with Codex: both adapters
 * resolve a mount by table data, never a substring heuristic over a Claude model name. */
export function openWeightCapabilityForRequestedModel(
  capabilities: CapabilityLadder | undefined,
  requestedModel: string | undefined,
): CodexModelTier {
  return codexCapabilityForRequestedModel(capabilities, requestedModel);
}

/** Ordered Azure deployment candidates for a capability/effort pair. This mirrors the Codex
 * table shape so model additions stay a mounts-data edit. */
export function openWeightCandidatesForCapability(
  capabilities: CapabilityLadder | undefined,
  tier: CodexModelTier,
  requestedEffort: string | undefined,
): string[] {
  // W1-T3607: prefer canonical `cash`; `openweight` supports direct CapabilityLadder callers.
  // mounts.ts already mirrors both fields.
  const byEffort = capabilities?.cash?.[tier] ?? capabilities?.openweight?.[tier];
  if (!byEffort) return FALLBACK_OPENWEIGHT_MODELS[tier];
  return (requestedEffort && byEffort[requestedEffort]) || byEffort.medium || FALLBACK_OPENWEIGHT_MODELS[tier];
}

/** Context belongs to the deployment, like price/temperature; large-only failures can look flaky.
 * Compare prompt + {@link OPENWEIGHT_MAX_COMPLETION_TOKENS} against a TOTAL: OSS's 131,072 is total,
 * nano's 272,000 is input-only. Reserving completion room in both may over-refuse but never over-admit
 * (as with {@link OPENWEIGHT_PRICES}). Refuse missing rows before spending on impossible requests. */
export interface OpenWeightContextWindow {
  readonly totalTokens: number;
  readonly readAt: string;
}

export const OPENWEIGHT_CONTEXT_WINDOWS: Readonly<Record<string, OpenWeightContextWindow>> = {
  // Microsoft Learn: models sold directly by Azure, read 2026-10-27.
  "DeepSeek-V4-Flash": { totalTokens: 1_000_000, readAt: "2026-10-27" },
  // Microsoft Learn: Kimi-K2.6 context window, read 2026-10-27.
  "Kimi-K2.6": { totalTokens: 262_144, readAt: "2026-10-27" },
  // Foundry catalog: Kimi-K3.1-Pro (Direct from Azure, version 2026-11-04) context window 1,048,576, read 2026-12-01.
  "Kimi-K3.1-Pro": { totalTokens: 1_048_576, readAt: "2026-12-01" },
  "claude-haiku-5-5": { totalTokens: 1_000_000, readAt: "2026-10-07" },
  "gpt-oss-120b": { totalTokens: 131_072, readAt: "2026-09-15" },
  "gpt-5-nano": { totalTokens: 272_000, readAt: "2026-09-15" },
  // Deliberately low floor: gpt-5.6's published "short context" rates disclose neither window nor
  // long-context price; per-request TPM blocks oversized probes. Refuse above this floor before
  // transport to protect `dailyCapUsd`; raise only after reading and pricing a long-context rate.
  // Azure limits input to 922K; reserve 8K for output.
  "gpt-6-luna": { totalTokens: 922_000, readAt: "2026-09-24" },
  "gpt-6.1-sol": { totalTokens: 922_000, readAt: "2026-10-02" },
  // Microsoft Learn, models sold directly by Azure (updated 2026-11-24): 1,050,000 total, 922,000 input,
  // 128,000 output; its long-context rates are priced from the Microsoft meters below (W1-T15601).
  "gpt-6.2-sol": { totalTokens: 922_000, readAt: "2026-12-01" },
  // Terra metadata (2026-10-27): 922K input, conservatively leaving room for output as above.
  // https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure#gpt-61
  "gpt-6.1-terra": { totalTokens: 922_000, readAt: "2026-10-27" },
  "muse-ember-1.1": { totalTokens: 1_048_576, readAt: "2026-12-25" },
};

/** Fit-only bytes/token estimate, NEVER pricing. Nano's $0.05/1M input, 5,000 output ceiling,
 * $0.0547 reservation (1,054,000 bytes) and $0.0142 settlement bound the prompt at 244K–284K tokens:
 * 3.71–4.32 bytes/token, centered near 4.0. This separates OSS's 131,072 from nano's 272,000 window,
 * but cannot resolve inbox_draft's ~4% margin: shrink that prompt instead.
 * Falsifier: 3.5 estimated 301,143 tokens, refusing every window and turning 33% wire failure into
 * 100% local refusal. Over-refusal that eliminates this routing is not the safe direction. */
export const OPENWEIGHT_BYTES_PER_TOKEN = 4.0;

/** The conservative token estimate the fit gate reasons about. */
export function openWeightEstimatedTokens(requestBodyBytes: number): number {
  return Math.ceil(requestBodyBytes / OPENWEIGHT_BYTES_PER_TOKEN);
}

/**
 * W1-T10856 -- THE SECOND FIT CEILING: A DEPLOYMENT'S PER-MINUTE TOKEN LIMIT, LEARNED, NEVER DECLARED.
 *
 * Azure enforces tokens-per-minute as a PER-REQUEST ceiling, for partner models too (measured 2026-10-27),
 * so waiting cannot help an oversized request. Responses FILL this table from `x-ratelimit-limit-tokens` and
 * `x-ratelimit-renewalperiod-tokens`: a deployment with no row is gated by its context window alone.
 *
 * Keyed by resolved endpoint AND deployment id: moving a deployment must not carry its old quota.
 */
export interface LearnedCashCapacity {
  readonly limitTokens: number;
  /** The `x-ratelimit-renewalperiod-tokens` header, or null when the response carried none. */
  readonly renewalSeconds: number | null;
  readonly observedAt: string;
}

export const CASH_TPM_STATE_FILE = "cash-capacity.json";
export const CASH_TPM_OBSERVED_STEP = "cash.capacity.observed";
const LEARNED_CASH_CAPACITY = new Map<string, LearnedCashCapacity>();

export function cashCapacityPath(config: Pick<Config, "root">): string {
  return join(config.root, "state", CASH_TPM_STATE_FILE);
}

/** The bounded unsigned-integer parse every cash header read shares: digits only, safe integer. */
function cashUnsignedHeader(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  return value !== null && /^[0-9]{1,16}$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

function cashCapacityKey(deployment: string, endpoint: string): string {
  return JSON.stringify([endpoint.replace(/\/+$/, ""), deployment]);
}

/** The limit this endpoint's deployment last reported; an unresolved endpoint teaches nothing. */
export function learnedCashLimit(deployment: string, endpoint: string | undefined): number | undefined {
  return endpoint === undefined ? undefined : LEARNED_CASH_CAPACITY.get(cashCapacityKey(deployment, endpoint))?.limitTokens;
}

/** Forget every in-process reading (the state file is untouched). */
export function resetLearnedCashCapacity(): void {
  LEARNED_CASH_CAPACITY.clear();
}

function parseCashCapacityFile(raw: string | undefined): Record<string, LearnedCashCapacity> {
  const rows: Record<string, LearnedCashCapacity> = {};
  if (raw === undefined) return rows;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch (error) {
    // A torn or foreign file teaches nothing; the next response rewrites it whole.
    console.error(JSON.stringify({ event: "cash.capacity.state_unreadable", reason: error instanceof Error ? error.name : "parse" }));
    return rows;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return rows;
  for (const [deployment, row] of Object.entries(parsed as Record<string, unknown>)) {
    const r = row as Partial<Record<keyof LearnedCashCapacity, unknown>> | null;
    if (r === null || typeof r !== "object" || typeof r.limitTokens !== "number" || !Number.isSafeInteger(r.limitTokens) ||
        r.limitTokens < 0 || typeof r.observedAt !== "string") continue;
    rows[deployment] = { limitTokens: r.limitTokens, observedAt: r.observedAt,
      renewalSeconds: typeof r.renewalSeconds === "number" && Number.isSafeInteger(r.renewalSeconds) ? r.renewalSeconds : null };
  }
  return rows;
}

/** Load persisted observations before selection and cash spawns, including other processes' updates. */
export function hydrateCashCapacity(config: Pick<Config, "root">): void {
  let rows: Record<string, LearnedCashCapacity>;
  try { rows = parseCashCapacityFile(readFileIfExists(cashCapacityPath(config))); }
  catch (error) {
    console.error(JSON.stringify({ event: "cash.capacity.state_unreadable", reason: String(error) }));
    return;
  }
  for (const [key, row] of Object.entries(rows)) LEARNED_CASH_CAPACITY.set(key, row);
}

/**
 * Read the two integers a response carries and keep them. A changed limit replaces the old one and
 * writes ONE ledger row; an unchanged limit writes nothing. Raw header text never reaches storage.
 */
export function recordCashCapacity(
  config: Pick<Config, "root" | "workerProviders">,
  deployment: string,
  headers: Headers,
  ctx: { clock: Pick<Clock, "iso">; runId?: string; taskId?: string; endpoint?: string },
): boolean {
  const endpoint = ctx.endpoint ?? cashDeploymentEndpoint(config, deployment);
  if (endpoint === undefined) return false;
  const key = cashCapacityKey(deployment, endpoint);
  const limitTokens = cashUnsignedHeader(headers, "x-ratelimit-limit-tokens");
  if (limitTokens === undefined) return false;
  const renewalSeconds = cashUnsignedHeader(headers, "x-ratelimit-renewalperiod-tokens") ?? null;
  const path = cashCapacityPath(config);
  const observedAt = ctx.clock.iso();
  const learned: LearnedCashCapacity = { limitTokens, renewalSeconds, observedAt };
  let previous: LearnedCashCapacity | undefined;
  for (let attempt = 1; ; attempt++) {
    const snapshot = readFileIfExists(path);
    const rows = parseCashCapacityFile(snapshot);
    previous = rows[key];
    if (previous !== undefined && previous.limitTokens === limitTokens && previous.renewalSeconds === renewalSeconds) {
      LEARNED_CASH_CAPACITY.set(key, previous);
      return false;
    }
    rows[key] = learned;
    if (writeAtomic(path, `${JSON.stringify(rows)}\n`, {
      mode: 0o600, tmpTag: "cash-capacity", beforeRename: () => readFileIfExists(path) === snapshot,
    })) break;
    if (attempt >= 5) throw new Error(`cash capacity contention: 5 compare-and-swap attempts lost at ${path}`);
  }
  LEARNED_CASH_CAPACITY.set(key, learned);
  if (previous?.limitTokens === limitTokens) return false;
  appendLedger(ledgerPathFor(config), {
    run_id: ctx.runId ?? "unattributed",
    task_id: ctx.taskId ?? "unattributed",
    step: CASH_TPM_OBSERVED_STEP,
    deployment,
    endpoint,
    limit_tokens: limitTokens,
    renewal_seconds: renewalSeconds,
    previous_limit_tokens: previous?.limitTokens ?? null,
  });
  return true;
}

/** What a deployment's learned limit says about a token need (prompt plus completion). Pure. */
export type CashCapacityReadiness =
  | { state: "unlearned" }
  | { state: "covered"; limitTokens: number }
  | { state: "shortfall"; limitTokens: number; shortfallTokens: number };

/**
 * THE LANE READINESS SEAM (W1-T10857, W1-T10859): does a learned per-minute limit cover `needTokens`?
 * Callers pass a lane's OBSERVED prompt size plus its completion allowance. `learnedLimitTokens` is
 * the value from {@link learnedCashLimit}; an undefined one is "unlearned", never "covered".
 */
export function cashCapacityReadiness(learnedLimitTokens: number | undefined, needTokens: number): CashCapacityReadiness {
  if (learnedLimitTokens === undefined) return { state: "unlearned" };
  if (needTokens <= learnedLimitTokens) return { state: "covered", limitTokens: learnedLimitTokens };
  return { state: "shortfall", limitTokens: learnedLimitTokens, shortfallTokens: needTokens - learnedLimitTokens };
}

/** The window a request must fit: the smaller of the context window and the learned limit. */
export function openWeightEffectiveWindow(deployment: string, learnedLimitTokens?: number): number | undefined {
  const window = OPENWEIGHT_CONTEXT_WINDOWS[deployment];
  if (window === undefined) return undefined;
  return learnedLimitTokens === undefined ? window.totalTokens : Math.min(window.totalTokens, learnedLimitTokens);
}

/** Raised INSTEAD of selecting a deployment that cannot hold the request, before any reservation exists,
 *  so it costs nothing against the daily cap. The message NAMES BOTH FIGURES (W1-T3613): the request's
 *  estimated size and every considered deployment's context window, plus the learned per-minute
 *  limit (W1-T10856). */
export class OpenWeightRequestTooLargeError extends RmdError {
  readonly estimatedTokens: number;
  constructor(detail: { estimatedTokens: number; capability: string; considered: readonly string[];
    learnedLimit?: (deployment: string) => number | undefined }) {
    const consideredWithWindows = detail.considered.map((id) => {
      const window = OPENWEIGHT_CONTEXT_WINDOWS[id];
      const learned = detail.learnedLimit?.(id);
      const limit = learned === undefined ? "" : `, learned per-minute limit ${learned}`;
      return window ? `${id} (context window ${window.totalTokens}${limit})` : `${id} (no declared context window)`;
    });
    super(
      "usage",
      1,
      `openweight request is ~${detail.estimatedTokens} tokens and no '${detail.capability}' deployment can hold it ` +
        `(considered: ${consideredWithWindows.join(", ") || "none"}). Refusing before the request reserves, so it costs nothing. ` +
        `Shrink the prompt, raise the deployment quota in the portal, or use a larger deployment.`,
      { estimatedTokens: detail.estimatedTokens, capability: detail.capability, considered: [...detail.considered] },
    );
    this.estimatedTokens = detail.estimatedTokens;
  }
}

/** Does this deployment hold a prompt of `estimatedTokens`, leaving room for the completion the
 *  adapter itself puts on the wire? An UNLISTED deployment holds nothing -- it is refused, never
 *  assumed, for the same reason an unpriced one is. The ceiling is the smaller of the context window
 *  and the learned per-minute limit; with no learned limit it is the context window alone. */
export function openWeightDeploymentHolds(
  deployment: string,
  estimatedTokens: number,
  learnedLimitTokens?: number,
): boolean {
  const window = openWeightEffectiveWindow(deployment, learnedLimitTokens);
  if (window === undefined) return false;
  return estimatedTokens + OPENWEIGHT_MAX_COMPLETION_TOKENS <= window;
}

/** One candidate the learned per-minute limit removed although its context window would have held. */
export interface CapacityShortfall {
  reason: "capacity_shortfall";
  deployment: string;
  estimatedTokens: number;
  limitTokens: number;
}

export function recordCashCapacityShortfall(
  config: Pick<Config, "root" | "workerProviders">,
  shortfall: CapacityShortfall,
  ctx: { runId?: string; taskId?: string },
): void {
  appendLedger(ledgerPathFor(config), {
    run_id: ctx.runId ?? "unattributed", task_id: ctx.taskId ?? "unattributed",
    step: "cash.capacity.shortfall", reason: shortfall.reason, deployment: shortfall.deployment,
    endpoint: cashDeploymentEndpoint(config, shortfall.deployment),
    estimated_tokens: shortfall.estimatedTokens, limit_tokens: shortfall.limitTokens,
  });
}

export interface OpenWeightModelSelection {
  model: string;
  effort: string;
  capability: CodexModelTier;
  /** Present only when the fit gate ran, so a ledger row can distinguish "held" from "not checked". */
  estimatedTokens?: number;
  /** Remaining context-fitting candidates after {@link model}, in ladder order, for failure fallback.
   * Live evidence: 21,942/22,356 errors (98%, three days) hit one deployment while two peers went
   * untried. Empty means no alternative FITS this prompt, not that none is configured. */
  alternatives: readonly string[];
  /** W1-T10856: candidates skipped pre-transport because the learned per-minute limit could not hold the request. */
  capacityShortfalls?: readonly CapacityShortfall[];
}

export interface OpenWeightSelectionOptions {
  config?: Pick<Config, "root" | "workerProviders">;
  runId?: string;
  taskId?: string;
  /** Called once per {@link CapacityShortfall}, as selection walks past the candidate. */
  onCapacityShortfall?: (shortfall: CapacityShortfall) => void;
  /** Promote Luna only for the cash request reached after the subscription auction blocks. */
  cashSqueezed?: boolean;
  /** The operator's approvals; a human-gated deployment (Astra, Fable) is skipped without one. */
  modelApprovals?: ModelApproval[];
  /** W1-T4079 readiness seam; defaults to {@link openWeightDeploymentReady}. */
  ready?: (deployment: string) => boolean;
  /** Restricts the row to these deployments, keeping row order (the cash trial's model list). */
  only?: readonly string[];
  /** Inbox replay measures a ready deployment independently of its production routing row. */
  bakeoffDeployment?: string;
}

/** Validate before a deployment enters an Azure URL. Preserve the operator's measured cost order;
 * skip only candidates that cannot hold the prompt, never re-rank. Size explains the original rows:
 * 259,181-token inbox_draft favored nano 2.83x; 446-token escalation favored OSS 2.40x.
 * Undefined `promptBytes` means unknown size: skip the fit gate rather than guess. */
export function selectOpenWeightModel(
  capabilities: CapabilityLadder | undefined,
  requestedModel: string | undefined,
  requestedEffort: string | undefined,
  promptBytes?: number,
  options: OpenWeightSelectionOptions = {},
): OpenWeightModelSelection {
  if (options.config) hydrateCashCapacity(options.config);
  const learnedLimit = (deployment: string) => learnedCashLimit(deployment,
    options.config ? cashDeploymentEndpoint(options.config, deployment) : undefined);
  const capability = openWeightCapabilityForRequestedModel(capabilities, requestedModel);
  const rowCandidates = openWeightCandidatesForCapability(capabilities, capability, requestedEffort);
  const ready = options.ready ?? ((deployment: string) => openWeightDeploymentReady(deployment));
  const trial = options.bakeoffDeployment;
  if (trial !== undefined && (!ready(trial) ||
    (CASH_RESPONSES_DEPLOYMENTS[trial] && !CASH_RESPONSES_DEPLOYMENTS[trial]!.includes(requestedEffort ?? "medium")))) {
    throw new Error(`inbox bake-off deployment '${trial}' is not ready at effort '${requestedEffort ?? "medium"}'`);
  }
  const configured = trial !== undefined ? [trial]
    : options.only ? rowCandidates.filter((candidate) => options.only!.includes(candidate)) : rowCandidates;
  // Cash and subscription are separate billing lanes. A normal cash request keeps the measured
  // OSS/nano order, but a cash request reached only after a blocked subscription auction may use
  // Luna first. The context gate still wins: a squeeze never routes an oversized prompt to Luna.
  // Every Luna generation is promoted, in row order, so a ready gpt-6-luna leads the squeeze (W1-T4079).
  const luna = configured.filter((candidate) => /^gpt-[0-9.]+-luna$/.test(candidate));
  const candidates = options.cashSqueezed && luna.length > 0
    ? [...luna, ...configured.filter((candidate) => !luna.includes(candidate))]
    : configured;
  const allowed = candidates.filter((candidate) =>
    SAFE_OPENWEIGHT_MODEL_ID.test(candidate) && modelAllowed(candidate, { modelApprovals: options.modelApprovals }));
  // PREFER READY, ELSE BEHAVE AS BEFORE: with no ready candidate every existing refusal still fires.
  const readyOnes = allowed.filter((candidate) => ready(candidate));
  const safe = readyOnes.length > 0 ? readyOnes : allowed;
  if (safe.length === 0) throw new Error(`openweight capability '${capability}' has no safe deployment id`);
  if (promptBytes === undefined) {
    return { model: safe[0]!, effort: requestedEffort ?? "default", capability, alternatives: safe.slice(1) };
  }
  const estimatedTokens = openWeightEstimatedTokens(promptBytes);
  const capacityShortfalls: CapacityShortfall[] = [];
  const holds = safe.filter((candidate) => {
    const learned = learnedLimit(candidate);
    if (openWeightDeploymentHolds(candidate, estimatedTokens, learned)) return true;
    // The learned limit is to blame only when the context window alone would have held the request.
    if (learned !== undefined && openWeightDeploymentHolds(candidate, estimatedTokens, Number.POSITIVE_INFINITY)) {
      const shortfall: CapacityShortfall = { reason: "capacity_shortfall", deployment: candidate, estimatedTokens, limitTokens: learned };
      capacityShortfalls.push(shortfall);
      if (options.config) recordCashCapacityShortfall(options.config, shortfall, options);
      options.onCapacityShortfall?.(shortfall);
    }
    return false;
  });
  const model = holds[0];
  if (!model) throw new OpenWeightRequestTooLargeError({ estimatedTokens, capability, considered: safe, learnedLimit });
  // The tail contains only other fitting candidates; walking it cannot widen the context rule.
  return { model, effort: requestedEffort ?? "default", capability, estimatedTokens, alternatives: holds.slice(1),
    ...(capacityShortfalls.length > 0 ? { capacityShortfalls } : {}) };
}

function namedCodexBucket(buckets: CodexRateLimitBucket[], model: CodexModelInfo): CodexRateLimitBucket | undefined {
  const names = new Set([model.id, model.model, model.displayName].map(normalizedModelName).filter(Boolean));
  return buckets.find((bucket) => names.has(normalizedModelName(bucket.limitName)));
}

function codexBucketForModel(result: CodexRateLimitResult, model: CodexModelInfo): CodexRateLimitBucket | undefined {
  const buckets = Object.values(result.rateLimitsByLimitId ?? {});
  return namedCodexBucket(buckets, model) ?? buckets.find((bucket) => bucket.limitId === "codex") ?? result.rateLimits ?? undefined;
}

function visibleCodexModels(models: CodexModelInfo[]): Map<string, CodexModelInfo> {
  const visible = new Map<string, CodexModelInfo>();
  for (const model of models) {
    const id = canonicalCodexModelId(model);
    if (model.hidden || !id || visible.has(id)) continue;
    visible.set(id, model);
    if (visible.size === 100) break;
  }
  return visible;
}

function capacityFromBucket(bucket: CodexRateLimitBucket | undefined, accountLabel?: string): ProviderCapacity {
  if (!bucket) return { provider: "codex", readable: false, windows: [], detail: "rate-limit response missing" };
  const label = safeCodexModelLabel(bucket.limitName) ?? safeCodexModelLabel(bucket.limitId) ?? "codex";
  const windows: ProviderCapacityWindow[] = [];
  for (const [kind, window] of [["primary", bucket.primary], ["secondary", bucket.secondary]] as const) {
    if (!window || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) continue;
    const duration = typeof window.windowDurationMins === "number" ? ` ${window.windowDurationMins}m` : "";
    windows.push({
      name: `${label} ${kind}${duration}`,
      usedPercent: window.usedPercent,
      ...(typeof window.resetsAt === "number" || typeof window.resetsAt === "string" ? { resetsAt: window.resetsAt } : {}),
    });
  }
  if (windows.length === 0) return { provider: "codex", readable: false, windows: [], detail: "no usable rate-limit windows" };
  if (bucket.rateLimitReachedType != null || bucket.spendControlReached === true) windows.push({ name: "reached", usedPercent: 100 });
  const credits = parseCodexCredits(bucket);
  return { provider: "codex", readable: true, windows, ...(accountLabel ? { accountLabel } : {}), ...(credits ? { credits } : {}) };
}

/** Only a plain rate-limit hit is what credits lift; a depleted-credits or workspace usage limit is not. */
const CREDITS_CARRIED_REACHED_TYPE = "rate_limit_reached";
const UNSIGNED_DECIMAL = /^\d+(?:\.\d+)?$/;

/** W1-T10382: absent or malformed flags mean no credits reading at all; an unreadable balance reads `null`. */
function parseCodexCredits(bucket: CodexRateLimitBucket): CodexCredits | undefined {
  const block = bucket.credits;
  if (!block || typeof block !== "object" || typeof block.hasCredits !== "boolean" || typeof block.unlimited !== "boolean") return undefined;
  const parsed = bucket[projectedCodexCreditsBalance] ??
    (typeof block.balance === "string" && UNSIGNED_DECIMAL.test(block.balance) ? Number(block.balance) : Number.NaN);
  const blocked = codexCreditsBlock(bucket);
  return { hasCredits: block.hasCredits, unlimited: block.unlimited, balance: Number.isFinite(parsed) ? parsed : null,
    ...(blocked ? { blocked } : {}) };
}

function codexCreditsBlock(bucket: CodexRateLimitBucket): string | undefined {
  const reached = bucket.rateLimitReachedType;
  return bucket.spendControlReached === true
    ? "spend-control-reached"
    : reached == null || reached === CREDITS_CARRIED_REACHED_TYPE
      ? undefined
      : typeof reached === "string" && /^[a-z_]{1,64}$/.test(reached) ? reached : "rate-limit-reached";
}

function genericCodexBucket(reading: CodexRateLimitResult | undefined): CodexRateLimitBucket | undefined {
  return reading?.rateLimits ?? reading?.rateLimitsByLimitId?.codex ?? undefined;
}

/** Inherit shared credits only if the block is absent. Honor either spend block. */
function codexCreditsFor(bucket: CodexRateLimitBucket | undefined, reading: CodexRateLimitResult | undefined):
  { credits?: CodexCredits; borrowed: boolean } {
  if (!bucket) return { borrowed: false };
  if (bucket.credits != null) return { credits: parseCodexCredits(bucket), borrowed: false };
  const generic = genericCodexBucket(reading);
  const shared = generic && generic !== bucket ? parseCodexCredits(generic) : undefined;
  if (!shared) return { borrowed: false };
  const blocked = codexCreditsBlock(bucket) ?? shared.blocked;
  return { credits: { hasCredits: shared.hasCredits, unlimited: shared.unlimited, balance: shared.balance,
    ...(blocked ? { blocked } : {}) }, borrowed: true };
}

function codexModelCapacity(reading: CodexRateLimitResult, model: CodexModelInfo): { capacity: ProviderCapacity; borrowed: boolean } {
  const bucket = codexBucketForModel(reading, model);
  const capacity = capacityFromBucket(bucket);
  const { credits, borrowed } = codexCreditsFor(bucket, reading);
  if (!capacity.readable || !borrowed || !credits) return { capacity, borrowed: false };
  return { capacity: { ...capacity, credits }, borrowed: true };
}

function codexAllocationWindows(reading: CodexRateLimitResult, modelCapacity: ProviderCapacity): ProviderCapacityWindow[] {
  const standard = capacityFromBucket(reading.rateLimits ?? reading.rateLimitsByLimitId?.codex ?? undefined);
  const source = standard.readable ? [...standard.windows, ...modelCapacity.windows] : modelCapacity.windows;
  const seen = new Set<string>();
  return source.filter((window) => {
    const key = `${window.name}\u0000${window.usedPercent}\u0000${String(window.resetsAt ?? "")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((window) => ({ ...window }));
}

/** Map the documented app-server result without treating absent numbers as zero. */
export function codexCapacityFromRateLimits(result: unknown): ProviderCapacity {
  if (!result || typeof result !== "object") {
    return { provider: "codex", readable: false, windows: [], detail: "rate-limit response missing" };
  }
  const reading = result as CodexRateLimitResult;
  const generic = reading.rateLimits ?? reading.rateLimitsByLimitId?.codex;
  const capacity = capacityFromBucket(generic ?? undefined, typeof reading.accountId === "string" ? reading.accountId : undefined);
  // Readiness rides the SAME read that already produced the buckets — no second RPC, no consume.
  const resetCredits = parseResetCredits(reading.rateLimitResetCredits);
  return resetCredits ? { ...capacity, resetCredits } : capacity;
}

/** W1-T13447: the Sol trial's decision for one Codex selection; exclusions never read outcomes. */
function solModelTrialFor(config: Config, input: {
  taskId?: string; capability: CodexModelTier; effort: string; mappedCandidates: readonly string[];
  preference?: CodexPreferenceSource; switchback: boolean;
}): Exclude<SolModelTrialDecision, { assignment: unknown }>
  | Omit<Extract<SolModelTrialDecision, { assignment: unknown }>, "considered" | "requestedCrossover"> | undefined {
  if (typeof config.root !== "string") return undefined;
  const stateDir = join(config.root, "state");
  const now = systemClock.now();
  let experiment: ReturnType<typeof readSolModelExperiment>;
  try {
    experiment = readSolModelExperiment(stateDir);
  } catch (error) {
    console.error("Sol model trial registration unreadable", (error as NodeJS.ErrnoException).code ?? "unknown");
    return undefined;
  }
  const day = fixedClock(now).iso().slice(0, 10);
  if (!experiment || day < experiment.startedOn || day > experiment.decision.stopOn) return undefined;
  const { taskId, capability, effort } = input;
  const currentSol = capability === "balanced" && (effort === "low" || effort === "medium")
    ? balancedTrialControl(resolveCapabilityLadder(config, {}), effort) : undefined;
  const pair: readonly string[] = Object.values(SOL_MODEL_ARMS).map((arm) => arm.modelId);
  const preferred: SolModelExclusion | undefined = input.preference === "fix-learner" ? "fixLearnerReread"
    : input.preference === "operator" ? "operatorPreference" : input.switchback ? "switchback" : undefined;
  const excluded = solModelSeatExclusion({ stateDir, taskId, capability, effort, currentSol, nowMs: now }) ?? preferred
    ?? (!taskId || config.workerProviders?.codexModel || config.workerProviders?.codexModels?.[capability]
      || !input.mappedCandidates.some((model) => pair.includes(model)) ? "outsideSolSeat" : undefined);
  if (excluded) return { experimentId: experiment.id, excluded };
  const { arm, probability } = experimentArmForTask(experiment, taskId!);
  return { experimentId: experiment.id, taskId: taskId!, assignment: { id: experiment.id, unit: "task", assignedArm: arm,
    assignedProbability: probability, assignedModel: experiment.arms[arm].modelId,
    seed: routingDrawValue(experimentDrawSeed(experiment, taskId!)).seed } };
}

/**
 * Pick an account-visible model using its own quota bucket. W1-T2573 resolves the Claude
 * model's tier through {@link codexCapabilityForRequestedModel} and uses the requested
 * effort in {@link codexCandidatesForCapability}. The operator's per-tier
 * `workerProviders.codexModels` override takes precedence regardless of effort.
 */
export function selectCodexModel(
  models: CodexModelInfo[],
  rateLimits: unknown,
  config: Config,
  requestedModel?: string,
  requestedEffort?: string,
  capabilities?: CapabilityLadder,
  policy: { preferredModel?: CodexModelPreference; reservePercent?: number;
    switchback?: { window: VersionSwitchbackWindow; taskId: string; at: string };
    headroomTiming?: ProviderHeadroomTiming; codexCapability?: CodexModelTier;
    economyReason?: EconomyFirstReason; taskId?: string; preferenceSource?: CodexPreferenceSource;
    refusedModels?: readonly RefusedReviewerModel[] } = {},
): ProviderCapacity {
  const reading = rateLimits && typeof rateLimits === "object" ? rateLimits as CodexRateLimitResult : {};
  const visible = [...visibleCodexModels(models).values()];
  const forced = config.workerProviders?.codexModel;
  const { tier: mountTier, fallbackReason: capabilityFallbackReason } = resolveCodexCapability(capabilities, requestedModel);
  const tier = policy.codexCapability ?? mountTier;
  const preferred = forced
    ? [forced]
    : [...(config.workerProviders?.codexModels?.[tier] ?? codexCandidatesForCapability(capabilities, tier, requestedEffort))];
  // A human-gated model (Astra, Fable) is never a candidate without an operator approval.
  const allowed = [...new Set(preferred)].filter((id) => modelAllowed(id, config));
  // W1-T16314: an incident names the canonical model id, which a ladder entry may spell by its alias.
  const refusedModels = allowed.flatMap((model) => {
    const listed = visible.find((entry) => entry.id === model || entry.model === model);
    const refusal = policy.refusedModels?.find((entry) => entry.model === model ||
      (listed !== undefined && entry.model === canonicalCodexModelId(listed)));
    return refusal ? [{ model, reason: DIVERGENCE_INCIDENT_REFUSAL, incidentId: refusal.incidentId }] : [];
  });
  const mappedCandidates = allowed.filter((id) => !refusedModels.some((refusal) => refusal.model === id));
  const candidates = mappedCandidates
    .map((id) => visible.find((model) => model.id === id || model.model === id))
    .filter((model): model is CodexModelInfo => model !== undefined);
  const reserve = policy.reservePercent ?? config.workerProviders?.reservePercent ?? 5;
  const requestedEffortLabel = requestedEffort ?? "default";
  const mappedIds = new Set(candidates.flatMap((model) => [model.id, model.model]
    .filter((id): id is string => typeof id === "string" && SAFE_CODEX_MODEL_ID.test(id))));
  const options = visible.map((model): CodexModelDecisionOption => {
    const supportedEfforts = [...new Set((model.supportedReasoningEfforts ?? [])
      .map((entry) => entry.reasoningEffort)
      .filter((effort): effort is string => typeof effort === "string" && SAFE_CODEX_EFFORT.test(effort)))].slice(0, 8);
    const mapped = mappedIds.has(model.id) || (typeof model.model === "string" && mappedIds.has(model.model));
    const { capacity } = codexModelCapacity(reading, model);
    const effortSupported = !requestedEffort || supportedEfforts.includes(requestedEffort);
    const measured = capacity.readable && capacity.windows.length > 0 && capacity.windows.every(validCapacityWindow);
    const exhausted = measured && capacity.windows.some((window) =>
      window.usedPercent >= windowReserveCeiling(window, reserve, policy.headroomTiming));
    // Classify the measured subscription before checking whether credits can admit this model.
    const quota = providerEligibility(exhausted ? { ...capacity, readable: false, exhausted: true } : capacity, reserve,
      policy.headroomTiming);
    const refused = refusedModels.find((entry) => entry.model === model.id || entry.model === model.model);
    const reason: CodexModelIneligibleReason | undefined = refused
      ? "divergence-incident"
      : !mapped
        ? "unmapped"
        : !effortSupported
          ? "unsupported-effort"
          : !capacity.readable
            ? "quota-unreadable"
            : !quota.eligible
              ? "below-reserve"
              : undefined;
    return {
      id: canonicalCodexModelId(model)!,
      ...(refused ? { refusal: { reason: refused.reason, incidentId: refused.incidentId } } : {}),
      ...(safeCodexModelLabel(model.displayName) ? { displayName: safeCodexModelLabel(model.displayName) } : {}),
      supportedEfforts,
      accountDefault: model.isDefault === true,
      mapped,
      eligible: reason === undefined,
      selected: false,
      windows: capacity.windows.map((window) => ({ ...window })),
      ...(reason ? { reason } : {}),
      ...(reason === undefined && quota.lane ? { lane: quota.lane } : {}),
      ...(tier === "balanced" && (requestedEffort === "low" || requestedEffort === "medium")
        && canonicalCodexModelId(model) === CODEX_BALANCED_TREATMENT_MODEL && effortSupported && quota.eligible && quota.lane === undefined
        ? { balancedTrialEligible: true as const } : {}),
    };
  });
  const ranked = candidates.map((model, preference) => {
    const option = options.find((candidate) => candidate.id === canonicalCodexModelId(model));
    const { capacity, borrowed } = codexModelCapacity(reading, model);
    return { model, capacity, borrowed, option, preference, remaining: tightestRemaining(capacity) };
  }).sort((a, b) => b.remaining - a.remaining || a.preference - b.preference);
  const admitted = ranked.filter((candidate) => candidate.option?.eligible);
  // W1-T10382: a model with subscription headroom is always chosen over one its credits carry.
  const headroom = admitted.filter((candidate) => candidate.option?.lane === undefined);
  const eligible = headroom.length > 0 ? headroom : admitted;
  const scopedPreference = policy.preferredModel &&
    policy.preferredModel.capability === tier &&
    policy.preferredModel.effort === requestedEffortLabel
      ? policy.preferredModel
      : undefined;
  let preferenceBypass: CodexModelPreferenceBypassReason | undefined;
  let selected = scopedPreference
    ? eligible.find((candidate) => candidate.option?.id === scopedPreference.model)
    : undefined;
  if (scopedPreference && !selected) {
    const preferredOption = options.find((option) => option.id === scopedPreference.model);
    preferenceBypass = preferredOption?.reason ?? (preferredOption?.lane ? "below-reserve" : "not-visible");
  }
  const switchback = !forced && !scopedPreference && policy.switchback?.window.provider === "codex"
    ? switchbackArmFor(policy.switchback.window, policy.switchback.taskId, policy.switchback.at,
      eligible.map((candidate) => candidate.option!.id))
    : null;
  if (switchback) selected = eligible.find((candidate) => candidate.option?.id === switchback.model);
  selected ??= eligible[0];
  // W1-T13447: the Sol arm applies here, so the returned capacity names the launched model.
  const resolvedEffort = (candidate: NonNullable<typeof selected>) =>
    requestedEffort ?? candidate.model.defaultReasoningEffort ?? candidate.option?.supportedEfforts[0] ?? "default";
  const trialEffort = selected ? resolvedEffort(selected) : undefined;
  const trial = selected && trialEffort ? solModelTrialFor(config, { taskId: policy.taskId, capability: tier, effort: trialEffort,
    mappedCandidates, preference: scopedPreference ? policy.preferenceSource ?? "operator" : undefined,
    switchback: Boolean(switchback) }) : undefined;
  let considered = mappedCandidates;
  let solModelTrial: SolModelTrialDecision | undefined = trial && "excluded" in trial ? trial : undefined;
  if (trial && "assignment" in trial && trialEffort) {
    const assigned = trial.assignment.assignedModel;
    const solOrder = [assigned, ...Object.values(SOL_MODEL_ARMS).map((arm) => arm.modelId as string).filter((id) => id !== assigned)];
    considered = [...solOrder.filter((id) => mappedCandidates.includes(id)), ...mappedCandidates.filter((id) => !solOrder.includes(id))];
    // The assigned Sol, then the other; else the row's own pick.
    selected = solOrder.map((id) => eligible.find((candidate) => candidate.option?.id === id
      && candidate.option.supportedEfforts.includes(trialEffort))).find((candidate) => candidate !== undefined) ?? selected;
    solModelTrial = { ...trial, considered,
      requestedCrossover: canonicalCodexModelId(selected!.model) !== assigned };
  }
  const decisionBase: CodexModelDecision = {
    requestedCapability: tier,
    ...(tier !== mountTier ? { capabilityOverride: { from: mountTier, reason: policy.economyReason ?? "fix-economy-first" } } : {}),
    requestedEffort: requestedEffortLabel,
    mappedCandidates: considered,
    options,
    ...(refusedModels.length > 0 ? { refusedModels } : {}),
    ...(requestedModel ? { requestedModel } : {}),
    ...(scopedPreference ? { preferredModel: scopedPreference.model } : {}),
    ...(scopedPreference && policy.preferenceSource ? { preferenceSource: policy.preferenceSource } : {}),
    ...(solModelTrial ? { solModelTrial } : {}),
    ...(preferenceBypass ? { preferenceBypass } : {}),
    ...(switchback ? { switchback } : {}),
    ...(capabilityFallbackReason ? { capabilityFallbackReason } : {}),
  };
  if (!selected) {
    // W1-T2573: retain the first ranked model for attribution even when quota refuses dispatch.
    const fallback = ranked[0];
    if (fallback) {
      const fallbackEfforts = fallback.option?.supportedEfforts ?? [];
      const fallbackEffort = requestedEffort ?? fallback.model.defaultReasoningEffort ?? fallbackEfforts[0] ?? "default";
      // W1-T3718: distinguish exhausted windows from unreadable quota.
      const reason = fallback.option?.reason;
      return {
        ...fallback.capacity,
        readable: false,
        ...(reason === "below-reserve" ? { exhausted: true } : {}),
        detail: reason === "below-reserve"
          ? `${tier} Codex models have no reserved headroom`
          : reason === "quota-unreadable"
            ? `${tier} Codex quota is unreadable (${fallback.capacity.detail ?? "no detail"})`
            : `no ${tier} Codex model is eligible (${reason ?? "no decision"})`,
        model: canonicalCodexModelId(fallback.model),
        effort: fallbackEffort,
        modelDecision: decisionBase,
      };
    }
    return {
      provider: "codex",
      readable: false,
      windows: [],
      detail: refusedModels.length > 0
        ? `no ${tier} Codex model is left after refusing for an open divergence incident: ${refusedModels.map((r) => r.incidentId).join(", ")}`
        : forced
        ? `configured Codex model is not available or eligible for this account: ${forced}`
        : `no account-visible Codex model is eligible for ${tier}/${requestedEffortLabel}`,
      modelDecision: decisionBase,
    };
  }
  const efforts = selected.option?.supportedEfforts ?? [];
  const effort = (solModelTrial && "assignment" in solModelTrial ? trialEffort : undefined)
    ?? requestedEffort ?? selected.model.defaultReasoningEffort ?? efforts[0] ?? "default";
  const selectedModel = canonicalCodexModelId(selected.model)!;
  for (const option of options) option.selected = option.id === selectedModel;
  const borrowedRescue = selected.borrowed && selected.option?.lane === "codex-credits"
    ? { creditsRescue: { path: "generic-bucket" as const, projectedBalance: selected.capacity.credits?.balance ?? null } }
    : {};
  return {
    ...selected.capacity,
    ...borrowedRescue,
    allocationWindows: codexAllocationWindows(reading, selected.capacity),
    model: selectedModel,
    effort,
    modelDecision: {
      ...decisionBase,
      options,
      selectedModel,
      selectedEffort: effort,
    },
  };
}

/**
 * Re-read the quota bucket for the concrete model that already crossed a worker attribution
 * boundary. This is measurement, not another routing decision: a model that was eligible when
 * selected must remain attributable if its reserve or supported-effort state changes while the
 * worker is running.
 */
function selectCodexAttributionModel(
  models: CodexModelInfo[],
  rateLimits: unknown,
  selectedModel: string,
): ProviderCapacity {
  const reading = rateLimits && typeof rateLimits === "object" ? rateLimits as CodexRateLimitResult : {};
  const model = models.find((candidate) =>
    !candidate.hidden && canonicalCodexModelId(candidate) !== undefined &&
    (candidate.id === selectedModel || candidate.model === selectedModel));
  if (!model) {
    return {
      provider: "codex",
      readable: false,
      windows: [],
      detail: `selected Codex model is no longer visible to this account: ${selectedModel}`,
      model: selectedModel,
    };
  }
  return {
    ...capacityFromBucket(codexBucketForModel(reading, model)),
    model: canonicalCodexModelId(model),
    effort: model.defaultReasoningEffort ?? model.supportedReasoningEfforts?.[0]?.reasoningEffort ?? "default",
  };
}

export interface CodexCapacityDeps {
  now?: () => number;
  /** Deadline clock for an injected app-server spawn. */
  monotonicNow?: () => number;
  spawn?: (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
  timeoutMs?: number;
  requestedModel?: string;
  requestedEffort?: string;
  /** A first fix round probes the tier below the mount's own. */
  codexCapability?: CodexModelTier;
  /** The lane that asked for {@link codexCapability}; absent reads as a fix round. */
  economyReason?: EconomyFirstReason;
  /** Process environment used only for PATH resolution of an unconfigured Codex binary. */
  resolveEnv?: NodeJS.ProcessEnv;
  /** Bypass the routing cache at an attribution boundary. */
  forceRefresh?: boolean;
  /** Re-read the exact concrete model selected at the start of an attribution interval. */
  selectedModel?: string;
  /** Live model preference and reserve from the provider policy; revalidated against this read. */
  preferredModel?: CodexModelPreference;
  reservePercent?: number;
  headroomTiming?: ProviderHeadroomTiming;
  /** W1-T13447: the task, for the Sol trial's arm. */
  taskId?: string;
  /** Where preferredModel came from. */
  preferenceSource?: CodexPreferenceSource;
  /** W1-T16314: models with an open divergence incident, which a review spawn must not be served. */
  refusedModels?: readonly RefusedReviewerModel[];
  /** Explicit task context for an operator-registered version overlap. */
  switchback?: { window: VersionSwitchbackWindow; taskId: string; at: string };
  /** Injected capability ladder (W1-T2573); omitted, `.remudero/mounts.yaml` is loaded. */
  capabilities?: CapabilityLadder;
  /**
   * W1-T3958: a routing-pool-v1 snapshot and request. Its Codex route becomes the preference unless the policy set
   * one; the receipt is attached as `modelDecision.routingPool`.
   */
  routingPool?: { snapshot: RoutingPoolSnapshot; request: RoutingPoolRequest };
}

/**
 * The capability ladder (W1-T2573): injected `deps.capabilities`, else mounts.yaml's, `config.root` before the core
 * install (W1-T17864). A malformed table degrades to `undefined`, the documented fallback.
 */
function resolveCapabilityLadder(config: Config, deps: CodexCapacityDeps): CapabilityLadder | undefined {
  if (deps.capabilities) return deps.capabilities;
  try {
    return loadMountsForConfigRoot(config.root).capabilities;
  } catch (error) {
    // Compatibility fallback to the pre-capability path; W1-T14880 logs the path and error.
    console.error(JSON.stringify({ event: "worker.provider.capability_table_unloadable", path: mountsPath(config.root),
      reason: String((error as Error)?.message ?? error) }));
    return undefined;
  }
}

interface CodexRuntimeReading {
  rateLimits: unknown;
  models: CodexModelInfo[];
  /** Present only when a stalled primary exchange was replaced by a fresh successful hedge. */
  retryDetail?: string;
}

interface CodexRuntimeFailure extends ProviderCapacity {
  /** Internal retry classification; stripped before a capacity leaves this module. */
  failureKind: "timeout" | "terminal" | "starved";
}

/** W1-T3690: deadline lateness distinguishes a blocked daemon from a slow app-server. Node's timers run
 * before queued stdout, so blocking can time out an already-answered probe. Misread, Codex looks
 * unreadable, gets zero allocation and every lane shifts to Claude. */
const CODEX_DEADLINE_OVERRUN_MS = 1_000;
const CODEX_OVERDUE_STDOUT_GRACE_MS = 1_000;

type CodexRuntimeResult = CodexRuntimeReading | CodexRuntimeFailure;

function codexRuntimeFailure(detail: string, failureKind: CodexRuntimeFailure["failureKind"] = "terminal"): CodexRuntimeFailure {
  return { provider: "codex", readable: false, windows: [], detail, failureKind };
}

const codexCapacityCache = new Map<string, { at: number; value: CodexRuntimeReading }>();
const codexCapacityFailureCache = new Map<string, { at: number; value: ProviderCapacity; failureKind: CodexRuntimeFailure["failureKind"] }>();
const codexCapacityInFlight = new Map<string, Promise<CodexRuntimeResult>>();
const CODEX_CAPACITY_FAILURE_BACKOFF_MAX_MS = 10_000;
const CODEX_CAPACITY_HEDGE_DELAY_MS = 6_000;

export function clearCodexCapacityCache(): void {
  codexCapacityCache.clear();
  codexCapacityFailureCache.clear();
  codexCapacityInFlight.clear();
}

function resolveCodexBin(config: Config, resolveEnv: NodeJS.ProcessEnv = process.env): string {
  const configured = config.workerProviders?.codexBin;
  let resolved = configured;
  if (!resolved) {
    try {
      resolved = execFileSync("which", ["codex"], { encoding: "utf8", env: resolveEnv }).trim();
    } catch (error) {
      throw new CodexToolchainBlockedError("Codex is enabled but no codex executable is on PATH and workerProviders.codexBin is unset");
    }
  }
  try {
    accessSync(resolved, fsConstants.X_OK);
  } catch (error) {
    throw new CodexToolchainBlockedError(`Codex executable is absent or not executable: ${resolved}`);
  }
  return resolved;
}

function codexHome(config: Config): string {
  return config.workerProviders?.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function codexControlEnv(config: Config): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CODEX_HOME: codexHome(config) };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/** One raw Codex control-plane exchange. It applies no caller model or provider policy. */
export async function readCodexRuntime(
  config: Config,
  bin: string,
  deps: Pick<CodexCapacityDeps, "spawn" | "timeoutMs" | "monotonicNow"> & {
    signal?: AbortSignal;
    onHedgeEligibility?: (eligible: boolean) => void;
    /** Receives each spawned app-server's exit, so an off-thread probe can let it be reaped before its thread ends. */
    onChildSpawned?: (exited: Promise<void>) => void;
  },
): Promise<CodexRuntimeResult> {
  const spawn = deps.spawn ?? ((command, args, options) => {
    const server = spawnChild(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] });
    server.stdin.on("error", () => { /* Reason: EPIPE from an app-server that ended unread; its exit reports it. */ });
    return server;
  });
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const monotonicNow = deps.monotonicNow ?? Date.now;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(bin, ["app-server", "--listen", "stdio://"], { env: codexControlEnv(config) });
  } catch (error) {
    // A synchronous spawn failure excludes Codex without erasing its reason.
    return codexRuntimeFailure(`app-server spawn failed: ${(error as Error).message}`);
  }
  deps.onChildSpawned?.(new Promise<void>((exited) => {
    child.once("exit", () => exited());
    child.once("error", () => exited());
  }));

  return new Promise<CodexRuntimeResult>((resolve) => {
    let settled = false;
    let cancelOverrunGrace: (() => void) | undefined;
    let buffer = "";
    let stderr = "";
    let rateLimits: unknown;
    let models: CodexModelInfo[] | undefined;
    let initialized = false;
    let rateLimitsReceived = false;
    let modelsReceived = false;
    let malformedStdoutLines = 0;
    const finish = (result: CodexRuntimeResult) => {
      if (settled) return;
      settled = true;
      cancelDeadline();
      cancelOverrunGrace?.();
      deps.signal?.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
      resolve(result);
    };
    const onAbort = () => finish(codexRuntimeFailure("app-server hedge cancelled"));
    const unfinishedPhases = (): string[] => {
      if (!initialized) return ["initialize"];
      const pending: string[] = [];
      if (!rateLimitsReceived) pending.push("account/rateLimits/read");
      if (!modelsReceived) pending.push("model/list");
      return pending;
    };
    const deadlineSetAt = monotonicNow();
    const cancelDeadline = loopAvailableDeadline(systemClock, timeoutMs, () => {
      const malformed = malformedStdoutLines > 0 ? `; malformed app-server stdout: ${malformedStdoutLines} line(s)` : "";
      // THE DEADLINE OVERRAN => WE STALLED, NOT THE APP-SERVER. See CODEX_DEADLINE_OVERRUN_MS.
      const elapsedMs = monotonicNow() - deadlineSetAt;
      if (malformedStdoutLines === 0 && elapsedMs >= timeoutMs + CODEX_DEADLINE_OVERRUN_MS) {
        // Timers run before the poll phase that delivers child stdout. Give a reply already
        // waiting in that phase one bounded turn before killing the child. Otherwise every
        // concurrent probe can declare Codex unreadable after the same event-loop stall.
        cancelOverrunGrace = loopAvailableDeadline(systemClock, CODEX_OVERDUE_STDOUT_GRACE_MS, () => finish(codexRuntimeFailure(
          `app-server deadline overran: ${timeoutMs}ms budget fired after ${elapsedMs}ms, so this process was stalled; ` +
            `unfinished after ${CODEX_OVERDUE_STDOUT_GRACE_MS}ms stdout grace: ${unfinishedPhases().join(", ") || "response validation"}`,
          malformedStdoutLines > 0 ? "terminal" : "starved",
        )));
        return;
      }
      finish(codexRuntimeFailure(
        `app-server timed out after ${timeoutMs}ms${malformed}; unfinished: ${unfinishedPhases().join(", ") || "response validation"}`,
        // Protocol noise is not the fleet-observed transient RPC stall and must not be retried.
        malformedStdoutLines > 0 ? "terminal" : "timeout",
      ));
    });
    if (deps.signal?.aborted) {
      onAbort();
      return;
    }
    deps.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => finish(codexRuntimeFailure(`app-server error: ${error.message}`)));
    child.on("exit", (code) => {
      if (!settled) finish(codexRuntimeFailure(`app-server exited ${code}: ${stderr.slice(-240)}`));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: { id?: number; result?: unknown; error?: { message?: string } };
        try {
          message = JSON.parse(raw) as typeof message;
        } catch (error) {
          // Non-protocol stdout is skipped; missing RPC responses still fail closed at the timeout.
          malformedStdoutLines += 1;
          deps.onHedgeEligibility?.(false);
          continue;
        }
        if (message.id === 1) {
          initialized = true;
          child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
          child.stdin.write(`${JSON.stringify({ method: "account/rateLimits/read", id: 2, params: {} })}\n`);
          child.stdin.write(`${JSON.stringify({ method: "model/list", id: 3, params: { limit: 100, includeHidden: false } })}\n`);
        } else if (message.id === 2) {
          rateLimitsReceived = true;
          if (message.error) {
            finish(codexRuntimeFailure(message.error.message ?? "rate-limit RPC error"));
          } else {
            rateLimits = message.result;
            if (modelsReceived) finish({ rateLimits, models: models ?? [] });
          }
        } else if (message.id === 3) {
          modelsReceived = true;
          if (message.error) {
            finish(codexRuntimeFailure(message.error.message ?? "model-list RPC error"));
          } else {
            const result = message.result as CodexModelListResult | undefined;
            if (result?.nextCursor) {
              finish(codexRuntimeFailure("model/list exceeded the supported 100-model page"));
            } else {
              models = Array.isArray(result?.data) ? result.data : [];
              if (rateLimitsReceived) finish({ rateLimits, models });
            }
          }
        }
      }
    });
    child.stdin.write(
      `${JSON.stringify({ method: "initialize", id: 1, params: { clientInfo: { name: "remudero", title: "Remudero", version: "0.1.0" } } })}\n`,
    );
  });
}

function codexCapacityHedgeDelay(timeoutMs: number): number {
  return Math.min(CODEX_CAPACITY_HEDGE_DELAY_MS, Math.max(1, Math.floor(timeoutMs * 0.6)));
}

/**
 * Recover the observed clean app-server stall without waiting through two serial timeout bounds.
 * The hedge is inside the raw exchange, so ordinary single-flight callers still share one attempt
 * pair and a successful result is always freshly read from the winning child.
 */
export async function readCodexRuntimeWithTimeoutHedge(
  config: Config,
  bin: string,
  deps: Pick<CodexCapacityDeps, "spawn" | "timeoutMs" | "monotonicNow"> & { clock: Pick<Clock, "now">; onChildSpawned?: (exited: Promise<void>) => void },
): Promise<CodexRuntimeResult> {
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const hedgeDelayMs = codexCapacityHedgeDelay(timeoutMs);
  // Schedule the hedge before app-server setup installs the primary timeout: synchronous work
  // (notably coverage instrumentation) must not consume its head start and let that timeout win.
  const primaryStartedAt = deps.clock.now();
  const primaryAbort = new AbortController();
  let primaryHedgeEligible = true;
  const primary = readCodexRuntime(config, bin, {
    ...deps,
    signal: primaryAbort.signal,
    onHedgeEligibility: (eligible) => { primaryHedgeEligible = eligible; },
  });

  return new Promise<CodexRuntimeResult>((resolve) => {
    let settled = false;
    let hedgeStarted = false;
    let primaryResult: CodexRuntimeResult | undefined;
    let hedgeResult: CodexRuntimeResult | undefined;
    let hedgeAbort: AbortController | undefined;
    let hedgeTimer: NodeJS.Timeout | undefined;

    const finish = (result: CodexRuntimeResult) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      resolve(result);
    };
    const failures = (): CodexRuntimeFailure => {
      const primaryFailure = primaryResult as CodexRuntimeFailure;
      const hedgeFailure = hedgeResult as CodexRuntimeFailure;
      return {
        ...hedgeFailure,
        detail:
          `app-server capacity read failed after hedge; primary: ${primaryFailure.detail ?? "failed"}; ` +
          `hedge: ${hedgeFailure.detail ?? "failed"}`,
      };
    };
    const maybeFinishFailure = () => {
      if (!primaryResult) return;
      if (!hedgeStarted) {
        finish(primaryResult);
        return;
      }
      if (hedgeResult) finish(failures());
    };
    const observePrimary = (result: CodexRuntimeResult) => {
      primaryResult = result;
      if (!("provider" in result)) {
        hedgeAbort?.abort();
        finish(result);
        return;
      }
      maybeFinishFailure();
    };
    const observeHedge = (result: CodexRuntimeResult) => {
      hedgeResult = result;
      if (!("provider" in result)) {
        const primaryDetail = primaryResult && "provider" in primaryResult
          ? primaryResult.detail ?? "failed"
          : "still pending";
        primaryAbort.abort();
        finish({
          ...result,
          retryDetail: `app-server recovered by hedge after ${codexCapacityHedgeDelay(timeoutMs)}ms; primary: ${primaryDetail}`,
        });
        return;
      }
      maybeFinishFailure();
    };

    const startHedge = () => {
      if (settled || primaryResult || !primaryHedgeEligible) return;
      hedgeStarted = true;
      hedgeAbort = new AbortController();
      readCodexRuntime(config, bin, { ...deps, signal: hedgeAbort.signal }).then(observeHedge);
    };

    primary.then(observePrimary);
    const remainingHedgeDelayMs = hedgeDelayMs - (deps.clock.now() - primaryStartedAt);
    if (remainingHedgeDelayMs <= 0) {
      // Let an already-settled primary publish its result first; otherwise start the hedge before
      // the overdue primary timeout gets a timer turn.
      queueMicrotask(startHedge);
    } else {
      hedgeTimer = setTimeout(startHedge, remainingHedgeDelayMs);
    }
  });
}

/** Upper bound on waiting for a SIGKILLed app-server to exit before a probe thread reports. */
export const CODEX_PROBE_REAP_GRACE_MS = 2_000;

/**
 * The off-thread probe's read. A child spawned on a worker thread is reaped by that thread's event
 * loop, so the probe must not report (and be terminated) while a killed app-server is still
 * unreaped: otherwise the dead child stays a zombie of the daemon process.
 */
export async function readCodexRuntimeAwaitingReap(
  config: Config,
  bin: string,
  deps: Pick<CodexCapacityDeps, "spawn" | "timeoutMs"> & { clock: Pick<Clock, "now"> },
  graceMs = CODEX_PROBE_REAP_GRACE_MS,
): Promise<CodexRuntimeResult> {
  const exits: Promise<void>[] = [];
  const result = await readCodexRuntimeWithTimeoutHedge(config, bin, { ...deps, onChildSpawned: (exited) => exits.push(exited) });
  let grace: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(exits),
    new Promise<void>((done) => { grace = setTimeout(done, graceMs); }),
  ]);
  clearTimeout(grace);
  return result;
}

export function readCodexRuntimeOffThread(
  config: Config,
  bin: string,
  timeoutMs: number,
  workerFactory: (url: URL, options: ConstructorParameters<typeof Worker>[1]) => Worker = (url, options) => new Worker(url, options),
  outerDeadlineMs = 2 * timeoutMs + 5_000,
): Promise<CodexRuntimeResult> {
  return new Promise((resolve) => {
    let probe: Worker;
    try {
      // W1-T12516: resolve this harness's tsx; the target checkout cwd may have none.
      const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
      probe = workerFactory(new URL("./codex-capacity-probe.mjs", import.meta.url), {
        name: threadName("codexProbe"), workerData: { bin, codexHome: codexHome(config), timeoutMs },
        execArgv: ["--import", loader],
      });
    } catch (error) {
      const reason = `app-server probe worker failed to start: ${String((error as Error).message ?? error)}`;
      resolve(codexRuntimeFailure(reason));
      return;
    }
    let settled = false;
    const finish = (result: CodexRuntimeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      void probe.terminate().catch((error) => {
        console.error(JSON.stringify({ event: "codex.capacity_probe.terminate_failed", error: String(error) }));
      });
      resolve(result);
    };
    const watchdog = setTimeout(() => {
      setImmediate(() => finish(codexRuntimeFailure("app-server probe worker exceeded its outer deadline")));
    }, outerDeadlineMs);
    probe.once("message", (result: CodexRuntimeResult) => {
      if (!result || typeof result !== "object" || !("provider" in result || "rateLimits" in result)) {
        finish(codexRuntimeFailure("app-server probe worker returned a malformed result"));
      } else {
        finish(result);
      }
    });
    probe.once("error", (error) => finish(codexRuntimeFailure(`app-server probe worker error: ${error.message}`)));
    probe.once("exit", (code) => finish(codexRuntimeFailure(`app-server probe worker exited ${code} before reporting`)));
  });
}

function startCodexRuntime(config: Config, bin: string, deps: CodexCapacityDeps, now: Clock["now"]): Promise<CodexRuntimeResult> {
  return deps.spawn
    ? readCodexRuntimeWithTimeoutHedge(config, bin, { ...deps, clock: { now } })
    : readCodexRuntimeOffThread(config, bin, deps.timeoutMs ?? 10_000);
}

function selectCodexRuntime(
  value: CodexRuntimeReading,
  config: Config,
  deps: CodexCapacityDeps,
  capabilities: CapabilityLadder | undefined,
): ProviderCapacity {
  // An attribution re-read measures a route that is already chosen, so it never consults the pool.
  const pooled = deps.routingPool && !deps.selectedModel
    ? selectFromRoutingPool(deps.routingPool.snapshot, deps.routingPool.request)
    : undefined;
  const pooledRoute = !deps.preferredModel && pooled?.chosen?.provider === "codex" &&
    (pooled.outcome === "pool" || pooled.outcome === "pinned" || pooled.outcome === "baseline")
    ? pooled.chosen
    : undefined;
  const requestedEffort = pooledRoute?.effort ?? deps.requestedEffort;
  const preferredModel = pooledRoute
    ? { capability: deps.codexCapability ?? resolveCodexCapability(capabilities, deps.requestedModel).tier,
      effort: pooledRoute.effort, model: pooledRoute.model }
    : deps.preferredModel;
  const read = deps.selectedModel
    ? selectCodexAttributionModel(value.models, value.rateLimits, deps.selectedModel)
    : selectCodexModel(value.models, value.rateLimits, config, deps.requestedModel, requestedEffort, capabilities, {
      preferredModel,
      reservePercent: deps.reservePercent,
      switchback: deps.switchback,
      codexCapability: deps.codexCapability,
      ...(deps.economyReason ? { economyReason: deps.economyReason } : {}),
      ...(deps.headroomTiming ? { headroomTiming: deps.headroomTiming } : {}),
      ...(deps.taskId ? { taskId: deps.taskId } : {}),
      ...(deps.preferredModel && deps.preferenceSource ? { preferenceSource: deps.preferenceSource } : {}),
      ...(deps.refusedModels ? { refusedModels: deps.refusedModels } : {}),
    });
  // W1-T16314: a ladder the refusal left with no visible model is a routing decision, not a failed probe.
  const options = read.modelDecision?.options ?? [];
  const refusedWhole = options.some((option) => option.refusal) && !options.some((option) => option.mapped);
  const capacity: ProviderCapacity = !deps.selectedModel && !read.readable && !read.exhausted && !refusedWhole
    ? { ...read, probeFailure: "terminal" }
    : read;
  const selected = pooled && capacity.modelDecision
    ? { ...capacity, modelDecision: { ...capacity.modelDecision, routingPool: pooled } }
    : capacity;
  if (!value.retryDetail) return selected;
  return {
    ...selected,
    detail: selected.detail ? `${value.retryDetail}; ${selected.detail}` : value.retryDetail,
  };
}

function backedOffCodexFailure(value: ProviderCapacity, ageMs: number, backoffMs: number): ProviderCapacity {
  const remainingMs = Math.max(0, backoffMs - ageMs);
  return {
    ...value,
    windows: [],
    detail: `${value.detail ?? "Codex capacity read failed"}; failure backoff ${ageMs}ms old, retry in ${remainingMs}ms`,
  };
}

interface CodexLastGoodPoint { readAt: number; value: CodexRuntimeReading; invalidated?: true }
interface CodexLastGood { version: 1; bin: string; home: string; current: CodexLastGoodPoint; previous?: CodexLastGoodPoint }
/** PRIMARY CONTROL: bound retained telemetry, never a quota or reading-age threshold. */
const CODEX_LAST_GOOD_MAX_BYTES = 2 * 1024 * 1024;
function codexLastGoodPath(config: Config): string { return join(config.root, "state", "codex-capacity-last-good.json"); }

function readCodexLastGoodText(config: Config): string {
  const fd = openSync(codexLastGoodPath(config), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > CODEX_LAST_GOOD_MAX_BYTES) throw new Error("last-good telemetry exceeds its readable byte bound");
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0, n: number;
    while (count < bytes.length && (n = readSync(fd, bytes, count, bytes.length - count, null)) > 0) count += n;
    if (count !== stat.size) throw new Error("last-good telemetry changed while reading");
    return bytes.subarray(0, count).toString("utf8");
  } finally { closeSync(fd); }
}

function decodeCodexLastGood(text: string, config: Config, bin: string): CodexLastGood {
  const value = JSON.parse(text) as CodexLastGood;
  const point = (p: CodexLastGoodPoint | undefined) => p && Number.isFinite(p.readAt) && p.readAt >= 0 &&
    p.value && typeof p.value.rateLimits === "object" && p.value.rateLimits !== null &&
    Array.isArray(p.value.models) && (p.invalidated === true || p.value.models.length > 0) && p.value.models.every(m => m && typeof m.id === "string");
  if (!value || value.version !== 1 || value.bin !== bin || value.home !== codexHome(config) ||
      !point(value.current) || (value.previous !== undefined && !point(value.previous)))
    throw new Error("last-good telemetry has a different identity or unreadable shape");
  return value;
}

function storedCodexRuntime(value: CodexRuntimeReading): CodexRuntimeReading {
  const source = value.rateLimits as CodexRateLimitResult;
  const window = (w: CodexRateLimitWindow | null | undefined) => w == null ? w
    : { usedPercent: w.usedPercent, windowDurationMins: w.windowDurationMins, resetsAt: w.resetsAt };
  const bucket = (b: CodexRateLimitBucket | null | undefined) => b == null ? b : ({ limitId: b.limitId, limitName: b.limitName,
    primary: window(b.primary), secondary: window(b.secondary), rateLimitReachedType: b.rateLimitReachedType, spendControlReached: b.spendControlReached,
    credits: b.credits == null ? b.credits : { hasCredits: b.credits.hasCredits, unlimited: b.credits.unlimited, balance: b.credits.balance } });
  return { rateLimits: { rateLimits: bucket(source.rateLimits), accountId: source.accountId,
    rateLimitsByLimitId: source.rateLimitsByLimitId && Object.fromEntries(Object.entries(source.rateLimitsByLimitId).map(([id, b]) => [id, bucket(b)])) },
    models: value.models.map(({id, model, displayName, hidden, isDefault, defaultReasoningEffort, supportedReasoningEfforts}) =>
      ({id, model, displayName, hidden, isDefault, defaultReasoningEffort,
        supportedReasoningEfforts: supportedReasoningEfforts?.map(({reasoningEffort}) => ({reasoningEffort}))})) };
}

function rememberCodexRuntime(config: Config, bin: string, value: CodexRuntimeReading | undefined, readAt: number): string | undefined {
  try {
    let snapshot: string | undefined, previous: CodexLastGoodPoint | undefined;
    try { snapshot = readCodexLastGoodText(config); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (snapshot !== undefined) {
      try { previous = decodeCodexLastGood(snapshot, config, bin).current; }
      catch { /* A corrupt or foreign record cannot improve this genuinely fresh reading. */ }
    }
    if (previous && previous.readAt >= readAt) return undefined;
    const record: CodexLastGood = { version: 1, bin, home: codexHome(config), current: { readAt,
      value: value ? storedCodexRuntime(value) : { rateLimits: {}, models: [] }, ...(value ? {} : { invalidated: true }) },
      ...(previous ? { previous } : {}) };
    const body = JSON.stringify(record);
    if (Buffer.byteLength(body) > CODEX_LAST_GOOD_MAX_BYTES) throw new Error("last-good telemetry exceeds its byte bound");
    const written = writeAtomic(codexLastGoodPath(config), body, { mode: 0o600, beforeRename: () => {
      try { return readCodexLastGoodText(config) === snapshot; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return snapshot === undefined; throw error; }
    } });
    if (!written) return "last-good persistence stood aside for a concurrent reading";
    return undefined;
  } catch (error) {
    const reason = `last-good persistence unavailable: ${String((error as Error).message).slice(0, 256)}`;
    console.error(JSON.stringify({ event: "codex.capacity.last_good_unavailable", reason }));
    return reason;
  }
}

/** W1-T13855: project observed credit burn over the reading's age. */
function projectedCreditsBalance(current: { readAt: number; credits: CodexCredits },
  previous: { readAt: number; credits: CodexCredits | undefined } | undefined, ageMs: number): number | null {
  const balance = current.credits.balance;
  if (current.credits.unlimited || balance === null) return balance;
  const before = previous?.credits?.balance;
  const intervalMs = previous ? current.readAt - previous.readAt : 0;
  const burn = typeof before === "number" && intervalMs > 0 && before > balance ? (before - balance) / intervalMs : 0;
  return balance - burn * ageMs;
}

function carryCodexCapacity(config: Config, bin: string, deps: CodexCapacityDeps, capabilities: CapabilityLadder | undefined,
  failure: ProviderCapacity, failureKind: CodexRuntimeFailure["failureKind"], now: number): ProviderCapacity {
  if (deps.forceRefresh || (failureKind !== "timeout" && failureKind !== "starved")) return { ...failure, probeFailure: failureKind };
  try {
    const saved = decodeCodexLastGood(readCodexLastGoodText(config), config, bin), current = saved.current, previous = saved.previous;
    if (current.invalidated) throw new Error("last-good invalidated by terminal probe evidence");
    const ageMs = now - current.readAt, reserve = deps.reservePercent ?? config.workerProviders?.reservePercent ?? 5;
    if (!Number.isFinite(ageMs) || ageMs < 0 || !Number.isFinite(reserve) || reserve < 0 || reserve >= 100) throw new Error("invalid clock or reserve");
    const currentRates = current.value.rateLimits as CodexRateLimitResult, previousRates = previous?.value.rateLimits as CodexRateLimitResult | undefined;
    const visible = visibleCodexModels(current.value.models);
    const previousModels = visibleCodexModels(previous?.value.models ?? []);
    const currentBuckets = Object.values(currentRates.rateLimitsByLimitId ?? {});
    // A named bucket follows the model's prior reading, including a prior generic fallback.
    const previousByNamedBucket = new Map<CodexRateLimitBucket, CodexRateLimitBucket | undefined>();
    for (const [id, model] of visible) {
      const currentBucket = namedCodexBucket(currentBuckets, model);
      if (!currentBucket || previousByNamedBucket.has(currentBucket)) continue;
      const previousModel = previousModels.get(id);
      previousByNamedBucket.set(currentBucket, previousRates && previousModel ? codexBucketForModel(previousRates, previousModel) : undefined);
    }
    const carryBalance = <T extends CodexRateLimitBucket | null | undefined>(b: T, old: CodexRateLimitBucket | null | undefined): T => {
      if (b == null) return b;
      const credits = parseCodexCredits(b);
      if (!credits) return b;
      const before = codexCreditsFor(old ?? undefined, previousRates).credits;
      const balance = projectedCreditsBalance({ readAt: current.readAt, credits },
        previous ? { readAt: previous.readAt, credits: before } : undefined, ageMs);
      return balance === null ? b : { ...b, [projectedCodexCreditsBalance]: balance };
    };
    const previousGeneric = genericCodexBucket(previousRates);
    const carriedRates = { ...currentRates, rateLimits: carryBalance(currentRates.rateLimits, previousGeneric),
      rateLimitsByLimitId: currentRates.rateLimitsByLimitId && Object.fromEntries(Object.entries(currentRates.rateLimitsByLimitId)
        .map(([id, b]) => [id, carryBalance(b, previousByNamedBucket.has(b) ? previousByNamedBucket.get(b) :
          previousRates?.rateLimitsByLimitId?.[id] ?? (id === "codex" ? previousGeneric : undefined))])) };
    let hasUnresetWindow = false;
    let rejectedWindow: string | undefined;
    const project = (w: CodexRateLimitWindow | null | undefined, old: CodexRateLimitWindow | null | undefined,
      creditsSpendable: boolean): CodexRateLimitWindow | string | null => {
      if (!w) return null;
      const used = w.usedPercent, duration = w.windowDurationMins, reset = w.resetsAt;
      if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0 ||
          typeof reset !== "number" || !Number.isFinite(reset) || reset * 1000 <= now) return null;
      const elapsed = current.readAt - (reset * 1000 - duration * 60_000);
      if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100 || elapsed < 0 || (elapsed === 0 && used > 0))
        throw new Error("unreadable quota window");
      let burn = elapsed > 0 ? used / elapsed : 0;
      if (previous && previous.readAt < current.readAt && old?.resetsAt === reset && old.windowDurationMins === duration &&
          typeof old.usedPercent === "number" && Number.isFinite(old.usedPercent) && old.usedPercent >= 0 && old.usedPercent <= used)
        burn = Math.max(burn, (used - old.usedPercent) / (current.readAt - previous.readAt));
      const projected = used + burn * ageMs;
      if (!Number.isFinite(projected)) throw new Error("projected burn reaches the reserve");
      if (projected >= windowReserveCeiling({ resetsAt: reset }, reserve, deps.headroomTiming) && !creditsSpendable) {
        return "projected burn reaches the reserve";
      }
      return { usedPercent: Math.min(projected, 100), windowDurationMins: duration, resetsAt: reset };
    };
    const bucket = <T extends CodexRateLimitBucket | null | undefined>(b: T, old: CodexRateLimitBucket | null | undefined): T => {
      if (b == null) return b;
      const creditsSpendable = codexCreditsSpendable(codexCreditsFor(b, carriedRates).credits);
      const primary = project(b.primary, old?.primary, creditsSpendable);
      const secondary = project(b.secondary, old?.secondary, creditsSpendable);
      if (typeof primary !== "string" && typeof secondary !== "string") {
        hasUnresetWindow ||= primary !== null || secondary !== null;
        return { ...b, primary, secondary };
      }
      rejectedWindow ??= [primary, secondary].find((result) => typeof result === "string");
      // Keep the refused bucket and its credits block so the model stays unavailable.
      return { ...b, primary: null, secondary: null };
    };
    const rateLimits: CodexRateLimitResult = { ...carriedRates, rateLimits: bucket(carriedRates.rateLimits, previousRates?.rateLimits),
      rateLimitsByLimitId: carriedRates.rateLimitsByLimitId && Object.fromEntries(Object.entries(carriedRates.rateLimitsByLimitId)
        .map(([id, b]) => [id, bucket(b, previousRates?.rateLimitsByLimitId?.[id])])) };
    if (!hasUnresetWindow) throw new Error(rejectedWindow ?? "no unreset quota window with a duration");
    const runtime = { rateLimits, models: current.value.models };
    const selected = selectCodexRuntime(runtime, config, deps, capabilities);
    if (rejectedWindow) {
      const decision = selected.modelDecision ?? (deps.selectedModel
        ? selectCodexRuntime(runtime, config, { ...deps, selectedModel: undefined }, capabilities).modelDecision
        : undefined);
      const carriedByCredits = decision?.options.some((option) => {
        if (!option.eligible) return false;
        const modelBucket = codexBucketForModel(rateLimits, visible.get(option.id)!);
        const { credits, borrowed } = codexCreditsFor(modelBucket, rateLimits);
        return codexCreditsSpendable(credits) && [modelBucket, borrowed ? genericCodexBucket(rateLimits) : undefined]
          .some((source) => [source?.primary, source?.secondary].some((window) => typeof window?.usedPercent === "number" &&
            window.usedPercent >= windowReserveCeiling({ resetsAt: typeof window.resetsAt === "number" ? window.resetsAt : undefined },
              reserve, deps.headroomTiming)));
      });
      if (!carriedByCredits) throw new Error(rejectedWindow);
    }
    if (!selected.readable) {
      throw new Error([selected.detail ?? "projected model is unavailable", rejectedWindow].filter(Boolean).join("; "));
    }
    const onCredits = providerEligibility(selected, reserve, deps.headroomTiming).lane === "codex-credits";
    const rescued = onCredits
      ? { creditsRescue: { path: "carried" as const, projectedBalance: selected.credits?.balance ?? null, ageMs, failureKind } } : {};
    return { ...selected, ...rescued, carriedForward: { readAt: current.readAt, ageMs, failure: failure.detail ?? "probe unavailable", failureKind },
      detail: `Codex capacity carried forward ${ageMs}ms from ${fixedClock(current.readAt).iso()}; ${failure.detail ?? "probe unavailable"}` };
  } catch (error) {
    const reason = String((error as Error).message).slice(0, 256);
    return { ...failure, probeFailure: failureKind, detail: `${failure.detail}; last-good unavailable: ${reason}` };
  }
}

/** Read account-visible models and their subscription buckets through one app-server session. */
export async function readCodexCapacity(config: Config, deps: CodexCapacityDeps = {}): Promise<ProviderCapacity> {
  let bin: string;
  try {
    bin = resolveCodexBin(config, deps.resolveEnv);
  } catch (error) {
    // Toolchain absence is a named unreadable capacity, so routing can still use Claude.
    return { provider: "codex", readable: false, windows: [], detail: (error as Error).message, probeFailure: "terminal" };
  }
  const capabilities = resolveCapabilityLadder(config, deps);
  const now = deps.now ?? Date.now;
  const cacheKey = `${bin}\0${codexHome(config)}`;
  const cacheMs = config.workerProviders?.capacityCacheMs ?? 60_000;
  const failureBackoffMs = Math.min(CODEX_CAPACITY_FAILURE_BACKOFF_MAX_MS, cacheMs);
  if (!deps.forceRefresh) {
    const cached = codexCapacityCache.get(cacheKey);
    if (cached && now() - cached.at < cacheMs) return selectCodexRuntime(cached.value, config, deps, capabilities);
    const failed = codexCapacityFailureCache.get(cacheKey);
    if (failed) {
      const ageMs = now() - failed.at;
      if (ageMs < failureBackoffMs) return carryCodexCapacity(config, bin, deps, capabilities,
        backedOffCodexFailure(failed.value, ageMs, failureBackoffMs), failed.failureKind, now());
      codexCapacityFailureCache.delete(cacheKey);
    }
  }

  let exchange: Promise<CodexRuntimeResult>;
  if (!deps.forceRefresh) {
    const active = codexCapacityInFlight.get(cacheKey);
    if (active) {
      exchange = active;
    } else {
      exchange = startCodexRuntime(config, bin, deps, now);
      codexCapacityInFlight.set(cacheKey, exchange);
    }
  } else {
    exchange = startCodexRuntime(config, bin, deps, now);
  }

  let value: CodexRuntimeResult;
  try {
    value = await exchange;
  } finally {
    if (!deps.forceRefresh && codexCapacityInFlight.get(cacheKey) === exchange) {
      codexCapacityInFlight.delete(cacheKey);
    }
  }
  if ("provider" in value) {
    const { failureKind, ...capacity } = value;
    codexCapacityCache.delete(cacheKey);
    if (failureKind === "terminal") rememberCodexRuntime(config, bin, undefined, now());
    // A STARVED READ IS NOT EVIDENCE ABOUT CODEX, so it buys no failure backoff: caching it would let one
    // blocked tick declare the provider unreadable for up to CODEX_CAPACITY_FAILURE_BACKOFF_MAX_MS.
    if (!deps.forceRefresh && failureKind !== "starved") {
      codexCapacityFailureCache.set(cacheKey, { at: now(), value: capacity, failureKind });
    }
    return carryCodexCapacity(config, bin, deps, capabilities, capacity, failureKind, now());
  }
  codexCapacityCache.set(cacheKey, { at: now(), value });
  codexCapacityFailureCache.delete(cacheKey);
  const selected = selectCodexRuntime(value, config, deps, capabilities);
  const persistence = rememberCodexRuntime(config, bin, value, now());
  if (persistence && !selected.readable) rememberCodexRuntime(config, bin, undefined, now());
  return persistence ? { ...selected, detail: [selected.detail, persistence].filter(Boolean).join("; ") } : selected;
}

/** Why the Codex stream did not name its served model. */
export const CODEX_SERVED_MODEL_REASON =
  "codex exec --json names no model: its thread, turn and item events carry no model id";

/** Codex emits this only when the server reroutes from the requested model. */
export const CODEX_REROUTE_RE = /^model rerouted: (\S+) -> (\S+) \(/;
/** Maximum retained reroutes. */
const CODEX_REROUTES_KEPT = 64;

type CodexModelObservation = { model: string; turn: number };

/** Latest model named in the selected turn. String lists already describe a single turn. */
export function codexServedModel(reroutes: readonly string[]): ObservedServedModel;
export function codexServedModel(reroutes: readonly CodexModelObservation[], finalTurn: number): ObservedServedModel;
export function codexServedModel(reroutes: readonly (string | CodexModelObservation)[], finalTurn?: number): ObservedServedModel {
  const latest = reroutes.findLast(entry => typeof entry === "string" || entry.turn === finalTurn);
  const model = typeof latest === "string" ? latest : latest?.model;
  return model === undefined ? { servedModel: null, servedModelReason: CODEX_SERVED_MODEL_REASON } : { servedModel: model };
}

/** Where the Codex served model was named. */
export type CodexServedModelSource = "codex-exec-stream" | "codex-session-file";
/** PRIMARY CONTROL (test/bound-kind-declared.test.ts): caps session-file tail bytes read per attempt. */
export const CODEX_SESSION_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** Reasons a present session file cannot name a model. */
export const CODEX_SESSION_SERVED_MODEL_REASONS = {
  unnamed: `${CODEX_SERVED_MODEL_REASON}, and the thread's session file has no turn_context model or model_reroute`,
  unreadable: `${CODEX_SERVED_MODEL_REASON}, and the thread's session file could not be read`,
} as const;

/** Number of recent session days searched. */
const CODEX_SESSION_DAYS_SEARCHED = 3;

/** One directory's entries; `undefined` when it does not exist, `unreadable` for any other failure to list it. */
function listSessionDir(dir: string): string[] | undefined | "unreadable" {
  try { return readdirSync(dir); } catch (error) {
    // A directory codex never created holds no file; any other failure is carried out as `unreadable`.
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? undefined : "unreadable";
  }
}

/** Locate a thread's rollout file; distinguish absent from unreadable directories. */
export function codexSessionFilePath(home: string,
  threadId: string): { state: "found"; path: string } | { state: "absent" } | { state: "unreadable" } {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) return { state: "absent" };
  const newest = (names: readonly string[]) => names.filter((name) => /^\d+$/.test(name)).sort().reverse();
  let unreadable = false;
  const days: string[] = [];
  const walk = (dir: string, depth: number): void => {
    const names = listSessionDir(dir);
    if (names === "unreadable") { unreadable = true; return; }
    for (const name of newest(names ?? [])) {
      if (days.length >= CODEX_SESSION_DAYS_SEARCHED) return;
      if (depth === 2) days.push(join(dir, name));
      else walk(join(dir, name), depth + 1);
    }
  };
  walk(join(home, "sessions"), 0);
  const suffix = `-${threadId}.jsonl`;
  for (const dir of days) {
    const names = listSessionDir(dir);
    if (names === "unreadable") { unreadable = true; continue; }
    const name = names?.find((entry) => entry.startsWith("rollout-") && entry.endsWith(suffix));
    if (name !== undefined) return { state: "found", path: join(dir, name) };
  }
  return unreadable ? { state: "unreadable" } : { state: "absent" };
}

/** Read the latest model named by a turn context or reroute record. */
export function codexSessionFileModel(text: string): string | undefined {
  let latest: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes("turn_context") && !line.includes("model_reroute")) continue;
    let record: { type?: unknown; payload?: { type?: unknown; model?: unknown; to_model?: unknown } } | null;
    try { record = JSON.parse(line) as typeof record; } catch (error) {
      // A torn line (the tail read's cut head, or a write in progress) names no model; the other lines still can.
      void error;
      continue;
    }
    const payload = record?.payload;
    const named = record?.type === "turn_context" ? cashResponseModel(payload?.model)
      : record?.type === "event_msg" && payload?.type === "model_reroute" ? cashResponseModel(payload?.to_model) : undefined;
    if (named !== undefined) latest = named;
  }
  return latest;
}

/** Use the session file when the stream supplied no model names at all. */
export function codexAttemptServedModel(stream: ObservedServedModel | undefined, home: string,
  threadId: string): { servedModel: string | null; servedModelReason?: string; servedModelSource?: CodexServedModelSource } {
  if (stream !== undefined) {
    return stream.servedModel === null ? stream : { ...stream, servedModelSource: "codex-exec-stream" };
  }
  const found = codexSessionFilePath(home, threadId);
  if (found.state === "absent") return { servedModel: null, servedModelReason: CODEX_SERVED_MODEL_REASON };
  const tail = found.state === "found" ? readBoundedFileTail(found.path, CODEX_SESSION_FILE_MAX_BYTES) : undefined;
  if (tail === undefined || (tail.state !== "complete" && tail.state !== "truncated")) {
    return { servedModel: null, servedModelReason: CODEX_SESSION_SERVED_MODEL_REASONS.unreadable };
  }
  const named = codexSessionFileModel(tail.text);
  return named === undefined ? { servedModel: null, servedModelReason: CODEX_SESSION_SERVED_MODEL_REASONS.unnamed }
    : { servedModel: named, servedModelSource: "codex-session-file" };
}

type ObservedServedModel = { servedModel: string | null; servedModelReason?: string };
const observedServedModels = new WeakMap<object, ObservedServedModel>();
/** W1-T13868: one call's own observations. A caller's abort reason can be ONE error shared by many calls (one signal,
 * many calls), so an error-keyed table shared by every call lets one call overwrite another's evidence. */
const callServedModels = new AsyncLocalStorage<readonly WeakMap<object, ObservedServedModel>[]>();

/** W1-T13868: run one worker call with its own observation table, which {@link withObservedServedModel} writes to and
 * the caller reads back with {@link observedServedModelOf}. Calls that share an error never share its evidence.
 * A call opened inside another call's scope (a wrapper that stands aside for its caller's receipt) keeps the enclosing
 * tables too: the record goes to each, so the receipt-owning caller reads what its inner call saw. */
export function observeServedModelsPerCall<T>(observations: WeakMap<object, ObservedServedModel>, run: () => T): T {
  return callServedModels.run([...(callServedModels.getStore() ?? []), observations], run);
}

/** W1-T13868: the key under which a call's table holds the served model of the result its worker RETURNED. A wrapper can
 * still replace that result with its own error (the quiet-worker watchdog's QuietRoundEndedError ends a round after the
 * worker came back), and that error names no model; the call's reader falls back to this record. */
const RETURNED_RESULT_KEY: object = Object.freeze({ key: "returned-result-served-model" });

/** W1-T13868: record, in every enclosing call's table, the served model of the result a worker returned. Outside any
 * call's scope it records nothing. */
export function observeReturnedServedModel(result: { servedModel?: string | null; servedModelReason?: string }): void {
  const scoped = callServedModels.getStore();
  if (scoped === undefined) return;
  const record = { servedModel: typeof result.servedModel === "string" ? result.servedModel : null,
    ...(result.servedModelReason !== undefined ? { servedModelReason: result.servedModelReason } : {}) };
  for (const table of scoped) table.set(RETURNED_RESULT_KEY, record);
}

/** W1-T13868: forget a returned result's record in every enclosing call's table, as a new worker call starts, so a
 * later call's replaced result is never read as an earlier call's. */
export function forgetReturnedServedModel(): void {
  for (const table of callServedModels.getStore() ?? []) { table.delete(RETURNED_RESULT_KEY); table.delete(THROWN_IN_CALL_KEY); }
}

/** W1-T13868: the key under which a call's table holds the latest record {@link withObservedServedModel} made for an
 * error thrown inside the call. A wrapper can throw its own error in that error's place (the quiet-worker guard throws
 * QuietRoundEndedError instead of the abort error the adapter threw), and its own error names no model. */
const THROWN_IN_CALL_KEY: object = Object.freeze({ key: "thrown-in-call-served-model" });

/** W1-T13868: the served model the latest error thrown inside this call carried, if any, whatever error replaced it. */
export function thrownInCallServedModelOf(observations: WeakMap<object, ObservedServedModel>): ObservedServedModel | undefined {
  return observations.get(THROWN_IN_CALL_KEY);
}

/** W1-T13868: the served model of the result this call's worker returned before an error replaced it, if any. */
export function returnedServedModelOf(observations: WeakMap<object, ObservedServedModel>): ObservedServedModel | undefined {
  return observations.get(RETURNED_RESULT_KEY);
}

/** W1-T13868: a spawn that throws after its stream named a model still carries that model (or the named reason)
 * on the error, so the failed attempt's row records it like a returned result's row does. */
export function withObservedServedModel<E extends Error>(error: E,
  observed: ObservedServedModel): E & ObservedServedModel {
  const record = { servedModel: observed.servedModel,
    ...(observed.servedModelReason !== undefined ? { servedModelReason: observed.servedModelReason } : {}) };
  // Inside a call's scope the record goes to that call's own table only: the error (perhaps a caller's frozen or
  // shared abort reason) keeps its identity, is thrown unchanged, and carries nothing another call could read.
  const scoped = callServedModels.getStore();
  if (scoped !== undefined) {
    // W1-T13868: also the call's latest thrown record, for a wrapper that then throws its own error in this one's place.
    for (const table of scoped) { table.set(error, record); table.set(THROWN_IN_CALL_KEY, record); }
    return error as E & ObservedServedModel;
  }
  // Outside any call scope: the side table holds even for a frozen error; the property copy is a convenience.
  observedServedModels.set(error, record);
  if (Object.isExtensible(error) && !Object.prototype.hasOwnProperty.call(error, "servedModel")) Object.assign(error, record);
  return error as E & ObservedServedModel;
}

/** W1-T13868: the served model (or its named reason) {@link withObservedServedModel} recorded for this thrown value:
 * in `observations` when given, else in the current call's table, else in the table for code outside any call. */
export function observedServedModelOf(error: unknown,
  observations: WeakMap<object, ObservedServedModel> | undefined = callServedModels.getStore()?.at(-1)): ObservedServedModel | undefined {
  if (error === null || typeof error !== "object") return undefined;
  return (observations ?? observedServedModels).get(error);
}

/** W1-T13868: the record {@link withObservedServedModel} made OUTSIDE any call's scope, for this thrown value. A call's
 * reader falls back to it: an observation made where no call's scope reached (a stream or a wrapper whose async context
 * opened before the call's) would otherwise be lost. An in-scope record never lands here, so calls sharing an error
 * inside their scopes still never read each other's evidence. */
export function unscopedObservedServedModelOf(error: unknown): ObservedServedModel | undefined {
  return error !== null && typeof error === "object" ? observedServedModels.get(error) : undefined;
}

interface CodexJsonEvent {
  type?: string;
  thread_id?: string;
  /** Not streamed by codex 0.152.0; read when present (W1-T13868). */
  model?: unknown;
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  item?: {
    type?: string; text?: string; command?: string; aggregated_output?: string;
    exit_code?: unknown;
    /** An `error` item's text; a model reroute is reported this way (see {@link CODEX_REROUTE_RE}). */
    message?: string;
    /** A `file_change` item's changed paths; `kind` is "add", "update" or "delete". */
    changes?: ReadonlyArray<{ path?: unknown; kind?: unknown } | null>;
  };
}

export interface CodexCompletionEvidence {
  state: "complete" | "absent" | "incomplete";
  reason?: string;
}

export interface ParsedCodexEvents {
  sessionId: string;
  text: string;
  blocks: string[];
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number };
  tokenUsageState: "observed" | "partial" | "unavailable";
  numTurns: number;
  isError: boolean;
  subtype: string;
  errors: string[];
  usageRefusal?: UsageLimitRefusal;
  outputTruncation?: CodexOutputTruncation;
  retention: { textTruncated: boolean; blocksTruncated: boolean };
  completion: CodexCompletionEvidence;
  /** W1-T13868: each turn's reroute target, in order; present only when codex reported one. */
  reroutes?: string[];
  /** Completed model-output and tool-call items across turns. */
  modelSteps: number;
  retentionLoss: CodexRetentionLoss;
}

/** `item.completed` types counted as model steps. */
export const CODEX_MODEL_STEP_ITEM_TYPES: ReadonlySet<string> = new Set([
  "agent_message", "reasoning", "command_execution", "file_change", "mcp_tool_call", "web_search",
]);

export interface CodexRetentionLoss {
  finalMessageSealed: boolean;
  rebuiltLines: number;
  rebuiltDroppedBytes: number;
  unaccountedSpills: number;
  invalidRebuiltLines: number;
}

/** W1-T13960: main's rule, else a success losing only valid rebuilt lines before its sealed final message. */
export function codexResultRetentionComplete(
  retention: NonNullable<CodexWorkerResult["outputRetention"]>,
  parsed: Pick<ParsedCodexEvents, "retentionLoss" | "outputTruncation">,
): boolean {
  const notComplete = (values: object) => Object.values(values).some(value => typeof value === "object" && value.state !== "complete");
  const { blocks: _blocks, ...judged } = retention;
  if (!notComplete(judged)) return true;
  const loss = parsed.retentionLoss;
  const { stdout, ...rest } = retention;
  if (loss.rebuiltLines === 0 || retention.originalSubtype !== "success" || notComplete(rest)) return false;
  return stdout?.state === "truncated" && loss.finalMessageSealed && loss.unaccountedSpills === 0
    && loss.invalidRebuiltLines === 0 && loss.rebuiltDroppedBytes === (parsed.outputTruncation?.droppedBytes ?? 0);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** W1-T13960: a rebuilt line's required shape. */
export function isCodexEventEnvelope(event: unknown): boolean {
  if (!isRecord(event) || typeof event.type !== "string") return false;
  if (!event.type.startsWith("item.")) return event.item === undefined || isRecord(event.item);
  if (!isRecord(event.item) || typeof event.item.type !== "string") return false;
  return event.item.type !== "agent_message" || typeof event.item.text === "string";
}

export interface CodexOutputTruncation {
  limitBytes: number;
  retainedBytes: number;
  droppedBytes: number;
  spilledBytes: number;
}

/** PRIMARY CONTROL (W1-T4595): the most stdout one Codex worker may RETAIN (W1-T3490's heap), not stream. */
export const CODEX_WORKER_STDOUT_MAX_BYTES = 1 * 1024 * 1024;
/** BACKSTOP (W1-T4595): the total stdout one Codex worker may STREAM, against a runaway process. */
export const CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES = 64 * 1024 * 1024;
/** PRIMARY CONTROL (W1-T8203): a MEMORY bound on what is RETAINED of stderr, a share of the stdout retention bound. stderr is
 * diagnostic evidence (failure tail, retro evidence), never protocol input: passing this keeps the head and the
 * tail and records the drop. It never tears the worker down; lost evidence denies complete success. */
export const CODEX_WORKER_STDERR_MAX_BYTES = CODEX_WORKER_STDOUT_MAX_BYTES / 4;

export interface CodexStderrTruncation {
  limitBytes: number;
  retainedBytes: number;
  droppedBytes: number;
}

/** W1-T8203: bounded stderr retention. Keeps the first quarter of the bound and the last three quarters (the tail
 * carries the final error); everything between is counted, not held. */
export class CodexStderrRetainer {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private totalBytes = 0;

  constructor(private readonly limitBytes: number = CODEX_WORKER_STDERR_MAX_BYTES) {
    this.headLimit = Math.floor(limitBytes / 4);
    this.tailLimit = limitBytes - this.headLimit;
  }

  push(chunk: string): void {
    let buf = Buffer.from(chunk, "utf8");
    this.totalBytes += buf.length;
    if (this.headBytes < this.headLimit) {
      const take = Math.min(buf.length, this.headLimit - this.headBytes);
      this.head.push(buf.subarray(0, take));
      this.headBytes += take;
      buf = buf.subarray(take);
    }
    if (buf.length === 0) return;
    this.tail.push(buf);
    this.tailBytes += buf.length;
    while (this.tail.length > 1 && this.tailBytes - this.tail[0].length >= this.tailLimit) {
      this.tailBytes -= this.tail.shift()!.length;
    }
  }

  /** The retained tail, cut to its byte limit. */
  private tailBuffer(): Buffer {
    const all = Buffer.concat(this.tail);
    return all.length > this.tailLimit ? all.subarray(all.length - this.tailLimit) : all;
  }

  truncation(): CodexStderrTruncation | undefined {
    if (this.totalBytes <= this.limitBytes) return undefined;
    const ends = this.retainedEnds();
    const retainedBytes = Buffer.byteLength(ends.head) + Buffer.byteLength(ends.tail);
    return { limitBytes: this.limitBytes, retainedBytes, droppedBytes: this.totalBytes - retainedBytes };
  }

  private retainedEnds(): { head: string; tail: string } {
    const head = new StringDecoder("utf8").write(Buffer.concat(this.head));
    const tail = this.tailBuffer();
    let start = 0;
    while (start < Math.min(3, tail.length) && (tail[start]! & 0xc0) === 0x80) start++;
    return { head, tail: tail.subarray(start).toString("utf8") };
  }

  evidence(): Omit<FileTail, "text"> {
    return { state: this.totalBytes > this.limitBytes ? "truncated" : "complete",
      bytesRead: Math.min(this.totalBytes, this.limitBytes), fileBytes: this.totalBytes };
  }

  text(): string {
    const truncation = this.truncation();
    if (!truncation) return Buffer.concat([...this.head, ...this.tail]).toString("utf8");
    const { head, tail } = this.retainedEnds();
    return `${head}\n[... ${truncation.droppedBytes} bytes of stderr dropped ...]\n${tail}`;
  }
}

/** A worker exceeded a bounded protocol or diagnostic stream before it could return a result. */
export interface CodexWorkerOutputLimitError extends Error {
  readonly name: "CodexWorkerOutputLimitError";
  readonly reasonClass: "bounded_output";
  readonly stream: "stdout" | "stderr";
  readonly limitBytes: number;
  readonly observedBytes: number;
  /** Bounded byte totals for complete JSONL events retained before stdout hit its cap. */
  readonly eventBytesByKind: Readonly<Record<string, number>>;
  /** Ledger-shaped alias kept on the error so the emitted retro field has a typed source. */
  readonly event_bytes_by_kind: Readonly<Record<string, number>>;
  /** Bytes in the incomplete JSONL line held when the cap fired. */
  readonly pendingLineBytes: number;
}

export function isCodexWorkerOutputLimitError(error: unknown): error is CodexWorkerOutputLimitError {
  if (!(error instanceof Error) || error.name !== "CodexWorkerOutputLimitError") return false;
  const candidate = error as Partial<CodexWorkerOutputLimitError>;
  // Older callers and test fixtures construct this typed error before the bounded event
  // evidence fields were added. Keep the established type guard compatible with those
  // producers; real spawn failures always populate both fields below.
  return (
    candidate.reasonClass === "bounded_output" &&
    (candidate.stream === "stdout" || candidate.stream === "stderr") &&
    typeof candidate.limitBytes === "number" &&
    typeof candidate.observedBytes === "number" &&
    (candidate.pendingLineBytes === undefined || typeof candidate.pendingLineBytes === "number") &&
    (candidate.eventBytesByKind === undefined ||
      (candidate.eventBytesByKind !== null && typeof candidate.eventBytesByKind === "object")) &&
    (candidate.event_bytes_by_kind === undefined ||
      (candidate.event_bytes_by_kind !== null && typeof candidate.event_bytes_by_kind === "object"))
  );
}

function codexWorkerOutputLimitError(
  stream: "stdout" | "stderr",
  limitBytes: number,
  observedBytes: number,
  eventBytesByKind: Readonly<Record<string, number>> = {},
  pendingLineBytes = 0,
): CodexWorkerOutputLimitError {
  const error = new Error(
    `Codex worker ${stream} output exceeded its ${limitBytes}-byte retention budget ` +
      `(${observedBytes} bytes observed)`,
  );
  return Object.assign(error, {
    name: "CodexWorkerOutputLimitError" as const,
    reasonClass: "bounded_output" as const,
    stream,
    limitBytes,
    observedBytes,
    eventBytesByKind,
    event_bytes_by_kind: eventBytesByKind,
    pendingLineBytes,
  });
}

const CODEX_EVENT_BYTE_KIND_KEYS = [
  "thread.started",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "error",
  "item.completed:agent_message",
  "item.completed:command_execution",
  "item.completed:file_change",
  "item.completed:reasoning",
  "item.completed:web_search",
  "malformed",
  "other",
] as const;
type CodexEventByteKind = (typeof CODEX_EVENT_BYTE_KIND_KEYS)[number];

/** W1-T13951: stream spill types in any key order. */
function spilledLineTypes(file: string): { type?: string; itemType?: string; textBytes?: number } {
  const out: { type?: string; itemType?: string; textBytes?: number } = {};
  const keys: Array<string | undefined> = [];
  const objects: boolean[] = [];
  let expectKey = false;
  let inString = false;
  let escaped = false;
  let captured: number[] = [];
  let start = 0;
  const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) return out;
    const buf = Buffer.alloc(64 * 1024);
    for (let pos = 0, read = 0; (read = readSync(fd, buf, 0, buf.length, pos)) > 0; pos += read) {
      for (let k = 0; k < read; k++) {
        const b = buf[k]!;
        if (inString && (escaped || b !== 0x22)) {
          escaped = !escaped && b === 0x5c;
          if (captured.length <= 64) captured.push(b);
        } else if (inString) {
          inString = false;
          const text = captured.length <= 64 ? jsonStringOrUndefined(Buffer.from(captured).toString()) : undefined;
          if (objects.at(-1) && expectKey) {
            keys[keys.length - 1] = text;
            expectKey = false;
          } else if (keys.length === 1 && keys[0] === "type") out.type = text;
          else if (keys.length === 2 && objects[1] && keys[0] === "item" && keys[1] === "type") out.itemType = text;
          else if (keys.length === 2 && objects[1] && keys[0] === "item" && keys[1] === "text") out.textBytes = pos + k - start;
        } else if (b === 0x22) {
          inString = true;
          captured = [];
          start = pos + k + 1;
        } else if (b === 0x7b || b === 0x5b) {
          objects.push(b === 0x7b);
          keys.push(undefined);
          expectKey = b === 0x7b;
        } else if (b === 0x7d || b === 0x5d) {
          objects.pop();
          keys.pop();
          expectKey = false;
        } else if (b === 0x2c) expectKey = objects.at(-1) === true;
      }
    }
  } finally { closeSync(fd); }
  return out;
}

function jsonStringOrUndefined(raw: string): string | undefined {
  return /^(?:[^"\\\u0000-\u001f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*$/.test(raw) ? JSON.parse(`"${raw}"`) as string : undefined;
}

function readSpillHead(file: string, bytes: number): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    let end = readSync(fd, buf, 0, bytes, 0);
    let lead = end - 1;
    while (lead > 0 && (buf[lead]! & 0xc0) === 0x80) lead--;
    const width = buf[lead]! >= 0xf0 ? 4 : buf[lead]! >= 0xe0 ? 3 : buf[lead]! >= 0xc0 ? 2 : 1;
    if (end > 0 && lead + width > end) end = lead;
    return buf.subarray(0, end).toString();
  } finally { closeSync(fd); }
}

/** W1-T13951: the raw JSON payload of the string at `path`, as delivered; the last duplicate key wins. */
function rawStringValue(line: string, path: readonly string[]): { raw: string; at: number } | undefined {
  const keys: Array<string | undefined> = [];
  const objects: boolean[] = [];
  let expectKey = false;
  let found: { raw: string; at: number } | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\"") {
      let j = i + 1;
      while (j < line.length && line[j] !== "\"") j += line[j] === "\\" ? 2 : 1;
      const raw = line.slice(i + 1, j);
      if (objects.at(-1) && expectKey) {
        keys[keys.length - 1] = JSON.parse(`"${raw}"`) as string;
        expectKey = false;
      } else if (keys.length === path.length && keys.every((key, at) => key === path[at])) found = { raw, at: i + 1 };
      i = j;
    } else if (c === "{" || c === "[") {
      objects.push(c === "{");
      keys.push(undefined);
      expectKey = c === "{";
    } else if (c === "}" || c === "]") {
      objects.pop();
      keys.pop();
      expectKey = false;
    } else if (c === ",") expectKey = objects.at(-1) === true;
  }
  return found;
}

/** W1-T13951: the payload as delivered, with the spill marker `cut` placed in it tracked. */
function rawPayload(line: string, path: readonly string[], text: string, cut?: { at: number; marker: string }) {
  const found = rawStringValue(line, path);
  const raw = found?.raw ?? JSON.stringify(text).slice(1, -1);
  const at = cut && found ? cut.at - found.at : -1;
  return { raw, marks: at >= 0 && raw.startsWith(cut!.marker, at) ? [{ at, len: cut!.marker.length }] : [] };
}

function unitBytes(raw: string, stream: boolean): number {
  return Buffer.byteLength(stream ? raw : JSON.parse(`"${raw}"`) as string);
}

function rawUnitEnd(raw: string, i: number): number {
  if (raw[i] === "\\") {
    if (raw[i + 1] !== "u") return i + 2;
    const hi = parseInt(raw.slice(i + 2, i + 6), 16);
    const lo = raw.startsWith("\\u", i + 6) ? parseInt(raw.slice(i + 8, i + 12), 16) : NaN;
    return i + (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff ? 12 : 6);
  }
  const c = raw.charCodeAt(i);
  return i + (c >= 0xd800 && c <= 0xdbff && (raw.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1);
}

function rawUtf8(raw: string, i: number, end: number): number {
  if (raw[i] === "\\") return end - i;
  const c = raw.charCodeAt(i);
  return end - i === 2 ? 4 : c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
}

/** Bytes past `offset` to the next escape boundary, by the parity of the backslash run before it. */
function escapeSkipAt(file: string, offset: number, tail: string): number {
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    const runBefore = (end: number) => {
      let run = 0;
      for (let pos = end; pos > 0;) {
        const start = Math.max(0, pos - chunk.length);
        const read = readSync(fd, chunk, 0, pos - start, start);
        let k = read - 1;
        while (k >= 0 && chunk[k] === 0x5c) k--;
        run += read - 1 - k;
        if (k >= 0 || read === 0) return run;
        pos = start;
      }
      return run;
    };
    if (runBefore(offset) % 2 === 1) return tail.startsWith("u") ? 5 : 1;
    const before = Buffer.alloc(Math.min(5, offset));
    readSync(fd, before, 0, before.length, offset - before.length);
    const hex = (byte: number | undefined) => byte !== undefined && /^[0-9a-fA-F]$/.test(String.fromCharCode(byte));
    for (let j = 1; j <= 4; j++) {
      const at = before.length - j - 1;
      if (at < 0) break;
      if (before[at] !== 0x5c || before[at + 1] !== 0x75) continue;
      if (![...before.subarray(at + 2)].every(byte => hex(byte))) continue;
      if (runBefore(offset - before.length + at + 1) % 2 === 1) return 5 - j;
    }
    return 0;
  } finally { closeSync(fd); }
}

function withoutDanglingJsonEscape(text: string): string {
  const backslashesAtEnd = (value: string) => value.length - value.replace(/\\+$/, "").length;
  const unicode = /\\u[0-9a-fA-F]{0,3}$/.exec(text);
  if (unicode && backslashesAtEnd(text.slice(0, unicode.index)) % 2 === 0) return text.slice(0, unicode.index);
  return backslashesAtEnd(text) % 2 === 1 ? text.slice(0, -1) : text;
}

function readCodexSpill(file: string, lineBytes: number): {
  tail: FileTail;
  agentPayload?: number;
  reconstruction?: { head: string; skip: number };
} {
  let tail: FileTail | undefined;
  try {
    const types = lineBytes <= CODEX_WORKER_STDOUT_MAX_BYTES + 320 * 1024 ? spilledLineTypes(file) : {};
    // W1-T13951: the cap binds the retained payload. Read the whole line when the ends could overlap.
    const payload = types.textBytes ?? Infinity;
    const agent = types.type === "item.completed" && types.itemType === "agent_message"
      && payload <= CODEX_WORKER_STDOUT_MAX_BYTES && lineBytes - payload <= 320 * 1024;
    tail = readBoundedFileTail(file, agent || lineBytes <= 320 * 1024 ? lineBytes : 256 * 1024);
    if (tail.state !== "truncated") return { tail, agentPayload: agent ? payload : undefined };
    const head = withoutDanglingJsonEscape(readSpillHead(file, 64 * 1024));
    const skip = escapeSkipAt(file, tail.fileBytes! - Buffer.byteLength(tail.text), tail.text);
    return { tail, reconstruction: { head, skip } };
  } catch (error) {
    const state = !tail && (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unreadable";
    return { tail: { ...tail, state, text: "", bytesRead: tail?.bytesRead ?? 0,
      reason: String((error as Error)?.message ?? error) } };
  }
}

/** Incrementally reduce Codex JSONL without retaining the complete transcript. */
export class CodexJsonlAccumulator {
  private sessionId = "";
  /** W1-T13951: blocks and errors hold raw JSON payloads until finish(), the one representation kept. */
  private readonly blocks: string[] = [];
  private readonly blockMarkers: Array<Array<{ at: number; len: number }>> = [];
  private readonly errors: string[] = [];
  private readonly errorSource: boolean[] = [];
  private readonly errorMarkers: Array<Array<{ at: number; len: number }>> = [];
  /** W1-T13951: an entry cut by a spill counts stream bytes, as its spill did; any other counts decoded bytes. */
  private readonly blockStreamUnit: boolean[] = [];
  private readonly errorStreamUnit: boolean[] = [];
  private spillStart = 0;
  private readonly reroutes: CodexModelObservation[] = [];
  /** Served model evidence from the latest turn read, including before `finish()`. */
  observedServedModel(): ObservedServedModel { return codexServedModel(this.reroutes, this.numTurns); }
  /** W1-T13868: record a model the stream named. Past the bound the newest name replaces the last kept one, so the
   *  model that served the final turn is never dropped for an earlier one. */
  private observeModel(model: string): void {
    const observation = { model, turn: this.numTurns };
    if (this.reroutes.length < CODEX_REROUTES_KEPT) this.reroutes.push(observation);
    else this.reroutes[CODEX_REROUTES_KEPT - 1] = observation;
  }
  private input = 0;
  private output = 0;
  private cacheRead = 0;
  private completedTurns = 0;
  private usageTurns = 0;
  private missingUsageTurns = 0;
  private turnInProgress = false;
  private numTurns = 0;
  private modelSteps = 0;
  private usageRefusal: UsageLimitRefusal | undefined;
  private pending = "";
  private keptBytes = 0;
  private droppedBytes = 0;
  private spilledBytes = 0;
  private spilling = false;
  private spillEvidence?: Omit<FileTail, "text">;
  private lastBlockTruncated = false;
  private retainedTruncated = false;
  private failed = false;
  private rebuiltLines = 0;
  private rebuiltDroppedBytes = 0;
  private unaccountedSpills = 0;
  private invalidRebuiltLines = 0;
  /** W1-T13960: a rebuilt line resets both: it could be the final message. */
  private messageOpen = false;
  private messageSealed = false;
  private readonly eventBytes: Record<CodexEventByteKind, number> = Object.fromEntries(
    CODEX_EVENT_BYTE_KIND_KEYS.map((key) => [key, 0]),
  ) as Record<CodexEventByteKind, number>;

  constructor(private nowMs: number, private readonly pendingFile?: string, private readonly observeToolLineage?: (raw: unknown) => void,
    private readonly observeMessage?: (text: string, tsMs: number) => void,
    private readonly observeToolCall?: (toolName: "Bash" | "Edit" | "Write", toolInput: Record<string, string>, tsMs: number,
      toolOutcome?: "success" | "error") => void) {}

  push(chunk: string, nowMs = this.nowMs): void {
    this.nowMs = nowMs;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf("\n", offset);
      const part = chunk.slice(offset, newline < 0 ? chunk.length : newline);
      if (this.pendingFile && !this.spilling && this.retainedBytes() + Buffer.byteLength(part) > CODEX_WORKER_STDOUT_MAX_BYTES) {
        writeFileSync(this.pendingFile, this.pending, { mode: 0o600 });
        this.spillStart = this.spilledBytes;
        this.spilledBytes += this.pendingLineBytes();
        this.pending = "";
        this.spilling = true;
      }
      if (this.spilling) {
        appendFileSync(this.pendingFile!, part);
        this.spilledBytes += Buffer.byteLength(part);
      } else {
        this.pending += part;
      }
      if (newline < 0) break;
      this.consumePending();
      offset = newline + 1;
    }
  }

  private consumePending(): void {
    let line = this.pending;
    let sourceBytes: number | undefined;
    let lineEvidence: Omit<FileTail, "text"> | undefined;
    let cut: { at: number; marker: string } | undefined;
    if (this.spilling) {
      const lineBytes = this.spilledBytes - this.spillStart;
      const { tail, agentPayload, reconstruction } = readCodexSpill(this.pendingFile!, lineBytes);
      if (agentPayload !== undefined) this.reclaimFor(agentPayload);
      // W1-T13960: a veto only.
      if (tail.fileBytes !== lineBytes) this.unaccountedSpills += 1;
      const { text, ...evidence } = tail;
      sourceBytes = tail.fileBytes === undefined ? undefined : tail.fileBytes + 1;
      if (reconstruction) {
        // Reconstruct only when the omitted bytes lie inside a JSON string. Parsing still
        // validates the envelope; a partial line can never certify a complete report.
        // W1-T13951: never cut inside an escape.
        const { head, skip } = reconstruction;
        const omitted = Math.max(0, tail.fileBytes! - Buffer.byteLength(head) - Buffer.byteLength(text) + skip);
        const marker = JSON.stringify(this.truncationMarker(omitted)).slice(1, -1);
        line = head + marker + text.slice(skip);
        cut = { at: head.length, marker };
        this.droppedBytes += omitted;
        this.rebuiltDroppedBytes += omitted;
        this.rebuiltLines += 1;
        this.messageOpen = this.messageSealed = false;
      } else {
        line = text;
      }
      if (tail.state !== "complete" && tail.state !== "truncated") this.spillEvidence = evidence;
      if (tail.state === "truncated") lineEvidence = evidence;
      if (tail.state === "malformed" || tail.state === "unreadable" || tail.state === "absent") {
        this.failed = true;
        this.pushError(`Codex stdout spill ${tail.state}: ${tail.reason ?? "report unavailable"}`);
        this.pending = "";
        this.spilling = false;
        this.boundRetained();
        return;
      }
    }
    this.pending = "";
    this.spilling = false;
    const kind = this.consumeLine(line, sourceBytes, cut);
    // W1-T13951: a command item cut in its output body is counted, not a stdout loss.
    if (lineEvidence && kind !== "item.completed:command_execution") this.spillEvidence = lineEvidence;
    if (lineEvidence && kind === "malformed") {
      this.lastBlockTruncated = true;
      this.retainedTruncated = true;
    }
    if (this.pendingFile) this.boundRetained();
  }

  finish(): ParsedCodexEvents {
    if (this.spilling || this.pending) this.consumePending();
    for (const held of [this.blocks, this.errors]) held.splice(0, held.length, ...held.map(raw => JSON.parse(`"${raw}"`) as string));
    const text = this.blocks.at(-1) ?? "";
    const retentionLoss: CodexRetentionLoss = {
      finalMessageSealed: this.messageSealed,
      rebuiltLines: this.rebuiltLines,
      rebuiltDroppedBytes: this.rebuiltDroppedBytes,
      unaccountedSpills: this.unaccountedSpills,
      invalidRebuiltLines: this.invalidRebuiltLines,
    };
    if (this.droppedBytes > 0 && this.blocks.length > 1) this.blocks.splice(1, 0, this.truncationMarker(this.droppedBytes));
    else if (this.spilledBytes > 0 && this.droppedBytes === 0) {
      const note = `\n[Codex stdout buffer truncated: ${this.spilledBytes} bytes spilled to disk]\n`;
      const kept = [...this.blocks, ...this.errors].reduce((sum, value) => sum + Buffer.byteLength(value), 0);
      if (kept + Buffer.byteLength(note) <= CODEX_WORKER_STDOUT_MAX_BYTES) this.blocks.splice(1, 0, note);
    }
    this.keptBytes = [...this.blocks, ...this.errors].reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    return {
      sessionId: this.sessionId,
      text,
      blocks: this.blocks,
      tokens: { input: this.input, output: this.output, cacheRead: this.cacheRead, cacheCreation: 0 },
      tokenUsageState: this.usageTurns === 0 ? "unavailable"
        : this.missingUsageTurns > 0 || this.failed || this.turnInProgress || this.numTurns > this.completedTurns ? "partial" : "observed",
      numTurns: this.numTurns,
      modelSteps: this.modelSteps,
      isError: this.failed,
      subtype: this.failed ? "error_codex" : "success",
      errors: this.errors,
      completion: Object.values(this.eventBytes).every(bytes => bytes === 0)
        ? { state: "absent", reason: "Codex stdout report is absent" }
        : this.completedTurns === 0 || this.turnInProgress || this.numTurns > this.completedTurns
          ? { state: "incomplete", reason: "Codex report lacks turn.completed for the final turn" }
          : { state: "complete" },
      retention: { textTruncated: this.lastBlockTruncated, blocksTruncated: this.lastBlockTruncated || this.retainedTruncated },
      ...(this.usageRefusal ? { usageRefusal: this.usageRefusal } : {}),
      ...(this.reroutes.length > 0 ? { reroutes: this.reroutes.map(({ model }) => model) } : {}),
      ...(this.droppedBytes > 0 || this.spilledBytes > 0 ? { outputTruncation: {
        limitBytes: CODEX_WORKER_STDOUT_MAX_BYTES,
        retainedBytes: this.retainedBytes(),
        droppedBytes: this.droppedBytes,
        spilledBytes: this.spilledBytes,
      } } : {}),
      retentionLoss,
    };
  }

  eventBytesByKind(): Readonly<Record<string, number>> {
    return { ...this.eventBytes };
  }

  stdoutEvidence(): Omit<FileTail, "text"> | undefined {
    return this.spillEvidence;
  }

  pendingLineBytes(): number {
    return Buffer.byteLength(this.pending, "utf8");
  }

  /** W1-T4595: the unterminated line plus the kept blocks and errors. */
  retainedBytes(): number {
    return this.pendingLineBytes() + this.keptBytes;
  }

  private truncationMarker(bytes: number): string {
    return `\n[Codex output truncated: ${bytes} bytes omitted]\n`;
  }

  private pushError(text: string, raw?: string, marks: Array<{ at: number; len: number }> = []): void {
    this.errors.push(raw ?? JSON.stringify(text).slice(1, -1));
    this.errorSource.push(raw !== undefined);
    this.errorMarkers.push(marks);
    this.errorStreamUnit.push(marks.length > 0);
    this.keptBytes += Buffer.byteLength(this.errors.at(-1)!);
  }

  private store(kind: "block" | "error") {
    return kind === "block"
      ? { texts: this.blocks, sources: [] as boolean[], markers: this.blockMarkers, units: this.blockStreamUnit }
      : { texts: this.errors, sources: this.errorSource, markers: this.errorMarkers, units: this.errorStreamUnit };
  }

  private yieldErrorsTo(room: number): void {
    const bytes = () => this.errors.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    while (this.errors.length && bytes() > room) {
      if (this.errors.length > 1) this.evictEntry("error", this.errors.length - 1);
      else if (room >= 128) { this.boundEntry("error", 0, room); break; }
      else this.evictEntry("error", 0);
    }
  }

  /** W1-T13951: free room so an agent_message that fits the limit alone is never cut. */
  private reclaimFor(reserveBytes: number): void {
    const bytes = (values: string[]) => values.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    if (reserveBytes > CODEX_WORKER_STDOUT_MAX_BYTES) return;
    if (reserveBytes + bytes(this.errors) > CODEX_WORKER_STDOUT_MAX_BYTES) this.yieldErrorsTo(CODEX_WORKER_STDOUT_MAX_BYTES - reserveBytes);
    const room = CODEX_WORKER_STDOUT_MAX_BYTES - 128 - bytes(this.errors) - reserveBytes;
    const droppedBefore = this.droppedBytes;
    while (this.blocks.length > 1 && bytes(this.blocks) > room) this.evictBlock(1);
    if (this.blocks.length && bytes(this.blocks) > room) {
      if (room >= 128) this.boundBlock(0, room);
      else this.evictBlock(0);
    }
    if (this.droppedBytes > droppedBefore) this.retainedTruncated = true;
    this.keptBytes = bytes(this.blocks) + bytes(this.errors);
  }

  private evictBlock(index: number): void { this.evictEntry("block", index); }

  private boundBlock(index: number, limit: number): void { this.boundEntry("block", index, limit); }

  private evictEntry(kind: "block" | "error", index: number): void {
    const { texts, sources, markers, units } = this.store(kind);
    const raw = texts.splice(index, 1)[0]!;
    const own = markers.splice(index, 1)[0] ?? [];
    const source = sources.splice(index, 1)[0] ?? kind === "block";
    const stream = units.splice(index, 1)[0]!;
    this.retainedTruncated = true;
    if (source) this.droppedBytes += unitBytes(raw, stream) - own.reduce((sum, m) => sum + unitBytes(raw.slice(m.at, m.at + m.len), stream), 0);
  }

  /** Keep an entry's head and tail within `limit` bytes, never splitting an escape or a marker. */
  private boundEntry(kind: "block" | "error", index: number, limit: number): void {
    const { texts, sources, markers: allMarkers, units } = this.store(kind);
    const raw = texts[index]!;
    const total = Buffer.byteLength(raw);
    if (total <= limit) return;
    const markers = allMarkers[index] ?? [];
    const allowance = Math.max(0, limit - 80);
    const headBytes = Math.floor(allowance / 2);
    let head = 0;
    let tail = raw.length;
    for (let i = 0, bytes = 0; i < raw.length;) {
      const end = rawUnitEnd(raw, i);
      bytes += rawUtf8(raw, i, end);
      if (bytes <= headBytes) head = end;
      if (total - bytes <= allowance - headBytes) { tail = end; break; }
      i = end;
    }
    for (let widened = true; widened;) {
      widened = false;
      for (const marker of markers) {
        const end = marker.at + marker.len;
        if (marker.at < tail && end > head && (marker.at < head || end > tail)) {
          head = Math.min(head, marker.at);
          tail = Math.max(tail, end);
          widened = true;
        }
      }
    }
    const covered = markers.filter(marker => marker.at >= head && marker.at + marker.len <= tail)
      .reduce((sum, m) => sum + unitBytes(raw.slice(m.at, m.at + m.len), units[index]!), 0);
    const dropped = unitBytes(raw.slice(head, tail), units[index]!) - covered;
    if (kind === "block" || sources[index]) this.droppedBytes += dropped;
    const marker = JSON.stringify(this.truncationMarker(dropped)).slice(1, -1);
    texts[index] = raw.slice(0, head) + marker + raw.slice(tail);
    allMarkers[index] = [
      ...markers.filter(kept => kept.at + kept.len <= head),
      { at: head, len: marker.length },
      ...markers.filter(kept => kept.at >= tail).map(kept => ({ at: kept.at - tail + head + marker.length, len: kept.len })),
    ];
    this.retainedTruncated = true;
  }

  private boundRetained(): void {
    const budget = CODEX_WORKER_STDOUT_MAX_BYTES - 128;
    const bytes = (values: string[]) => values.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    const droppedBefore = this.droppedBytes;
    while (this.errors.length > 1 && bytes(this.errors) > budget / 4) this.evictEntry("error", this.errors.length - 1);
    if (this.errors.length) this.boundEntry("error", 0, budget / 4);
    const newest = this.blocks.length ? Buffer.byteLength(this.blocks.at(-1)!) : 0;
    if (newest <= CODEX_WORKER_STDOUT_MAX_BYTES && newest + bytes(this.errors) > CODEX_WORKER_STDOUT_MAX_BYTES) {
      this.yieldErrorsTo(CODEX_WORKER_STDOUT_MAX_BYTES - newest);
    }
    const blockBudget = (this.blocks.length === 1 ? CODEX_WORKER_STDOUT_MAX_BYTES : budget) - bytes(this.errors);
    while (this.blocks.length > 2 && bytes(this.blocks) > blockBudget) this.evictBlock(1);
    if (bytes(this.blocks) > blockBudget) {
      const last = this.blocks.at(-1);
      if (this.blocks.length === 1) this.boundBlock(0, blockBudget);
      else {
        const lastBytes = Buffer.byteLength(this.blocks[1]!);
        if (lastBytes > blockBudget - 128 && lastBytes <= CODEX_WORKER_STDOUT_MAX_BYTES - bytes(this.errors)) {
          this.evictBlock(0);
        } else {
          const headBudget = lastBytes <= blockBudget - 128 ? blockBudget - lastBytes
            : Math.min(Buffer.byteLength(this.blocks[0]!), Math.floor(blockBudget / 2));
          this.boundBlock(0, headBudget);
          this.boundBlock(1, blockBudget - Buffer.byteLength(this.blocks[0]!));
        }
      }
      if (this.blocks.at(-1) !== last) this.lastBlockTruncated = true;
    }
    if (this.droppedBytes > droppedBefore) this.retainedTruncated = true;
    this.keptBytes = bytes(this.blocks) + bytes(this.errors);
  }

  private consumeLine(line: string, sourceBytes = Buffer.byteLength(line, "utf8") + 1, cut?: { at: number; marker: string }): CodexEventByteKind | undefined {
    if (!line.trim()) return;
    let event: CodexJsonEvent;
    try {
      event = JSON.parse(line) as CodexJsonEvent;
    } catch {
      this.observeToolLineage?.(null);
      this.eventBytes.malformed += sourceBytes;
      // Preserve malformed output in the returned error verdict instead of treating it as absence.
      this.pushError(`unparseable Codex event: ${line.slice(0, 160)}`);
      this.failed = true;
      return "malformed";
    }
    this.observeToolLineage?.(event);
    if (cut !== undefined && !isCodexEventEnvelope(event)) this.invalidRebuiltLines += 1;
    const eventType = typeof event.type === "string" ? event.type : undefined;
    const itemType = typeof event.item?.type === "string" ? event.item.type : undefined;
    const combined = itemType && eventType ? `${eventType}:${itemType}` : eventType;
    const kind: CodexEventByteKind = CODEX_EVENT_BYTE_KIND_KEYS.includes(combined as CodexEventByteKind)
      ? (combined as CodexEventByteKind)
      : "other";
    this.eventBytes[kind] += sourceBytes;
    if (event.type === "thread.started" && typeof event.thread_id === "string") this.sessionId = event.thread_id;
    if (event.type === "turn.started") {
      this.numTurns += 1;
      this.turnInProgress = true;
      this.messageOpen = this.messageSealed = false;
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
      const { raw, marks } = rawPayload(line, ["item", "text"], event.item.text, cut);
      this.blocks.push(raw);
      this.blockMarkers.push(marks);
      this.blockStreamUnit.push(marks.length > 0);
      this.lastBlockTruncated = cut !== undefined;
      if (cut !== undefined) this.retainedTruncated = true;
      if (cut === undefined) [this.messageOpen, this.messageSealed] = [true, false];
      this.keptBytes += Buffer.byteLength(raw);
      this.observeMessage?.(event.item.text, this.nowMs);
    }
    if (event.type === "item.completed") this.observeToolCalls(event.item);
    if (event.type === "item.completed" && itemType !== undefined && CODEX_MODEL_STEP_ITEM_TYPES.has(itemType)) this.modelSteps += 1;
    if (event.type === "item.completed" && event.item?.type === "error" && typeof event.item.message === "string") {
      const to = cashResponseModel(CODEX_REROUTE_RE.exec(event.item.message)?.[2]);
      if (to !== undefined) this.observeModel(to);
    }
    // W1-T13868: codex 0.152.0 streams no model id on any event, but an event that does carry one (a later CLI, a
    // proxy) names the model that served it, in stream order with the current turn's reroutes.
    const eventModel = cashResponseModel(event.model);
    if (eventModel !== undefined) this.observeModel(eventModel);
    if (event.type === "turn.completed") {
      if (this.messageOpen) [this.messageOpen, this.messageSealed] = [false, true];
      this.turnInProgress = false;
      this.completedTurns += 1;
      const input = event.usage?.input_tokens;
      const output = event.usage?.output_tokens;
      const cached = event.usage?.cached_input_tokens;
      if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0
        && typeof output === "number" && Number.isSafeInteger(output) && output >= 0
        && typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0 && cached <= input
        && [this.input + input, this.output + output, this.cacheRead + cached].every(Number.isSafeInteger)) {
        this.input += input;
        this.output += output;
        this.cacheRead += cached;
        this.usageTurns += 1;
      } else {
        this.missingUsageTurns += 1;
      }
    }
    if (event.type === "turn.failed" || event.type === "error") {
      this.failed = true;
      this.turnInProgress = false;
      const message = event.error?.message ?? event.type;
      if (typeof event.error?.message !== "string") this.pushError(message);
      else {
        const { raw, marks } = rawPayload(line, ["error", "message"], message, cut);
        this.pushError(message, raw, marks);
      }
      // Codex 0.152.0 preserves its structured UsageLimitExceeded classification inside app-server,
      // but `codex exec --json` intentionally projects only the terminal message. Normalize at this
      // adapter boundary while the text is known to be provider error evidence; never scan agent
      // output, which may discuss usage limits as part of the task.
      this.usageRefusal ??= detectUsageLimitRefusal(message, this.nowMs);
    }
    return kind;
  }

  /** W1-T10763: a completed command or file change is a tool call, named as a claude tool call is so its
   *  `worker.activity` row carries the same `toolStepSignature`. Only the item's own fields are read: a
   *  command is `Bash` with the script its shell wrapper ran, and a file change is one call per changed path,
   *  `Write` for an added file and `Edit` otherwise. */
  private observeToolCalls(item: CodexJsonEvent["item"]): void {
    if (!this.observeToolCall) return;
    if (item?.type === "command_execution" && typeof item.command === "string") {
      // Reported when it ends.
      const outcome = typeof item.exit_code !== "number" ? undefined : item.exit_code === 0 ? "success" : "error";
      this.observeToolCall("Bash", { command: codexCommandScript(item.command) }, this.nowMs, outcome);
    }
    if (item?.type === "file_change" && Array.isArray(item.changes)) {
      for (const change of item.changes) {
        if (typeof change?.path !== "string" || change.path.length === 0) continue;
        this.observeToolCall(change.kind === "add" ? "Write" : "Edit", { file_path: change.path }, this.nowMs);
      }
    }
  }
}

/** W1-T10763: the wrapper codex runs every command in, `<shell> -lc <script>`. */
export const CODEX_SHELL_WRAPPER_RE = /^(?:\/(?:[^/]+\/)*|)(?:bash|sh|zsh|dash) +-l?c +([\s\S]+)$/;
/** One character a shell word may hold unquoted and still mean only itself. */
export const UNQUOTED_LITERAL_RE = /[A-Za-z0-9_./:@%+,=-]/;
/** The characters a backslash escapes inside double quotes; before any other, the backslash is literal. */
const DOUBLE_QUOTE_ESCAPABLE = "$`\"\\\n";

/** W1-T10763: codex reports a command as its whole shell wrapper, `<absolute-path>/bash -lc '<script>'`, and the script is
 *  the command the worker ran. It is returned only when the line is a known shell, `-c`/`-lc` and ONE word whose
 *  quoting expands nothing; any other line (a variable, a second argument, an unterminated quote) is returned as
 *  it came, never guessed at. */
export function codexCommandScript(command: string): string {
  const wrapped = CODEX_SHELL_WRAPPER_RE.exec(command);
  return (wrapped && literalShellWord(wrapped[1]!)) || command;
}

/** The value of one POSIX shell word that expands nothing, or `undefined` for anything else. */
function literalShellWord(text: string): string | undefined {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return undefined;
      out += text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === "$" || text[j] === "`") return undefined;
        if (text[j] === "\\" && j + 1 < text.length && DOUBLE_QUOTE_ESCAPABLE.includes(text[j + 1]!)) {
          j += 1;
          if (text[j] !== "\n") out += text[j];
        } else {
          out += text[j];
        }
      }
      if (j >= text.length) return undefined;
      i = j;
    } else if (c === "\\") {
      if (i + 1 >= text.length) return undefined;
      i += 1;
      if (text[i] !== "\n") out += text[i];
    } else if (UNQUOTED_LITERAL_RE.test(c)) {
      out += c;
    } else {
      return undefined;
    }
  }
  return out;
}

/** Parse Codex exec JSONL into the existing provider-neutral worker envelope. */
export function parseCodexJsonl(raw: string, nowMs = Date.now()): ParsedCodexEvents {
  const accumulator = new CodexJsonlAccumulator(nowMs);
  accumulator.push(raw);
  return accumulator.finish();
}

type CodexSpawnEnvArgs = Pick<
  CodexSpawnArgs,
  "cwd" | "prompt" | "workerHome" | "zdotdir" | "env" | "runId" | "taskId"
>;

function codexSpawnEnv(config: Config, args: CodexSpawnEnvArgs, nativeCacheRoot?: string): Record<string, string | undefined> {
  const allowed = ["PATH", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN"];
  const env: Record<string, string | undefined> = {};
  for (const key of allowed) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.CODEX_HOME = codexHome(config);
  for (const [key, value] of Object.entries(args.env ?? {})) {
    if (!/^ANTHROPIC_|^OPENAI_API_KEY$|^RMD_INSTANCE_REGISTRY$/.test(key)) env[key] = value;
  }
  // W1-T2800 — ASSIGNED AFTER `args.env` IS COPIED, AND FROM THE THREADED HOME ONLY.
  env.HOME = args.workerHome;
  if (nativeCacheRoot !== undefined) env.SWC_NATIVE_BINDING_CACHE = nativeCacheRoot;
  if (args.zdotdir !== undefined) env.ZDOTDIR = args.zdotdir;
  Object.assign(env, workerMarkerEnv(args.runId, args.taskId, workerInstallationScope(config.root)));
  return env;
}

/**
 * W1-T2800 SCOPE NOTE: `CodexSpawnArgs.workerHome` is REQUIRED on purpose. An optional field with a
 * fallback would keep a reachable `process.env.HOME` leak on the spawn path, so test fakes outside the
 * task's `files:` each gained that one field rather than the contract being weakened.
 */

/** W1-T2800: {@link codexSpawnEnv} under test — the env boundary this task fixes is the whole
 *  subject, so it is reachable directly rather than only through a live spawn. Exported for the
 *  test seam ONLY; every production caller still goes through {@link codexSpawnEnv}. */
export function codexSpawnEnvForTest(config: Config, args: CodexSpawnEnvArgs): Record<string, string | undefined> {
  return codexSpawnEnv(config, args);
}

function physicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    // A not-yet-created path still has a lexical absolute form; callers separately check scope.
    return resolve(path);
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Codex's trust bypass is safe only for the deliberately non-repository, read-only call sites
 * (semantic review and isolation probes). A write-capable worker whose checkout is missing must
 * keep failing closed at Codex's own repository gate instead of running in the wrong directory.
 */
function isGitWorktree(cwd: string): boolean {
  try {
    return hostWorktreeGit(cwd, ["rev-parse", "--is-inside-work-tree"]).trim() === "true";
  } catch {
    // `git` missing, not a repo, or the probe otherwise failed to prove worktree membership --
    // treat as "not a worktree" so the bypass stays fail-closed on any unproven cwd.
    return false;
  }
}

/** W1-T15260: true when cwd or any folder above it holds a `.git` entry of any kind, i.e. Codex's
 *  default marker walk would find a project root. Checks the lexical and the physical chain. */
function hasGitMarkerAtOrAbove(cwd: string): boolean {
  for (const start of new Set([resolve(cwd), physicalPath(cwd)])) {
    for (let at = start; ; at = dirname(at)) {
      try {
        lstatSync(join(at, ".git"));
        return true;
      } catch (error) {
        // No .git here (ENOENT/ENOTDIR): keep walking up. Any other error (EACCES etc.) means we cannot
        // prove there is no marker, so answer true and keep Codex's default walk, the pre-W1-T15260 behaviour.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") return true;
      }
      if (dirname(at) === at) break;
    }
  }
  return false;
}

/**
 * The `project_doc_max_bytes` the Codex spawn pins (W1-T3135). KIND: BACKSTOP (W1-T1266) — the
 * PRIMARY CONTROL on this lane's doctrine size is the CLAUDE.md budget ratchet
 * (`scripts/claude-md-budget-baseline.json`'s `capBytes`), and this ceiling binds only if that
 * control is breached. Codex's own default, 32768, sits BELOW that cap and truncates silently, so
 * this must stay above it; the test asserts it against the baseline file rather than a second
 * hand-typed number, making a raised doc budget fail loudly instead of cutting doctrine.
 */
export const CODEX_PROJECT_DOC_MAX_BYTES = 65536;

/**
 * The nudge every Codex worker prompt opens with (W1-T3135/W1-T3267). It names the maintained source, not
 * the generated index, and stays despite `project_doc_fallback_filenames`: a worker told what it was
 * given reads it as doctrine rather than as background.
 */
export const CODEX_DOCTRINE_PRELUDE =
  "Before acting, read and follow the repository instruction files present in the checkout, starting with CLAUDE.md — this repository's standing instructions, which are also loaded as your project doc.\n\n";

interface WorkerCommandHook {
  type: "command";
  command: string;
  timeout?: number;
  onFailure: "block";
}

interface WorkerPreToolUseHook {
  matcher: string;
  hooks: WorkerCommandHook[];
}

/**
 * Translate the already-validated worker settings' PreToolUse hooks into Codex's inline TOML
 * profile. Claude consumes the JSON file directly; Codex has no settings-file flag, so omitting
 * this translation silently dropped the repository's deterministic deny floor while preserving
 * the same GitHub credential and network access.
 *
 * Fail closed on an unreadable hook shape. A worker policy without its floor is not a weaker but
 * acceptable profile: it is a different authority boundary.
 *
 * A judge may pass the committed template, whose hooks directory is a placeholder: it is the `hooks/` beside `settings/`.
 */
export function codexPreToolUseProfile(settingsFile: string): string[] {
  const settings = validateWorkerSettingsFile(settingsFile);
  const configured = (settings.hooks as { PreToolUse?: unknown } | undefined)?.PreToolUse;
  if (!Array.isArray(configured) || configured.length === 0) {
    throw new Error("Codex worker settings must define at least one PreToolUse hook.");
  }

  const hooks = configured.map((entry, entryIndex): WorkerPreToolUseHook => {
    const candidate = entry as { matcher?: unknown; hooks?: unknown };
    if (typeof candidate?.matcher !== "string" || !Array.isArray(candidate.hooks) || candidate.hooks.length === 0) {
      throw new Error(`Codex worker PreToolUse[${entryIndex}] has an unreadable matcher or empty hooks list.`);
    }
    return {
      matcher: candidate.matcher,
      hooks: candidate.hooks.map((hook, hookIndex): WorkerCommandHook => {
        const commandHook = hook as { type?: unknown; command?: unknown; timeout?: unknown };
        if (commandHook?.type !== "command" || typeof commandHook.command !== "string" || commandHook.command.length === 0) {
          throw new Error(`Codex worker PreToolUse[${entryIndex}].hooks[${hookIndex}] is not a command hook.`);
        }
        if (commandHook.timeout !== undefined &&
            (typeof commandHook.timeout !== "number" || !Number.isFinite(commandHook.timeout) || commandHook.timeout <= 0)) {
          throw new Error(`Codex worker PreToolUse[${entryIndex}].hooks[${hookIndex}] has an invalid timeout.`);
        }
        return {
          type: "command",
          command: commandHook.command.replaceAll("${HOOKS_DIR}", () => join(dirname(dirname(settingsFile)), "hooks")),
          ...(commandHook.timeout === undefined ? {} : { timeout: commandHook.timeout }),
          onFailure: "block",
        };
      }),
    };
  });

  const inlineToml = hooks
    .map((entry) => {
      const commands = entry.hooks
        .map((hook) =>
          `{type=${JSON.stringify(hook.type)},command=${JSON.stringify(hook.command)}` +
          `${hook.timeout === undefined ? "" : `,timeout=${hook.timeout}`},onFailure=${JSON.stringify(hook.onFailure)}}`,
        )
        .join(",");
      return `{matcher=${JSON.stringify(entry.matcher)},hooks=[${commands}]}`;
    })
    .join(",");

  return [
    "--enable", "hooks",
    // The source was validated above and is repository-owned. A headless worker cannot answer a
    // first-use trust prompt, so this narrowly bypasses hook trust without bypassing the sandbox.
    "--dangerously-bypass-hook-trust",
    "-c", `hooks.PreToolUse=[${inlineToml}]`,
  ];
}

/** The adapter's actual resume boundary; routers reuse it rather than guessing from a mount. */
export function codexReadOnly(args: Pick<CodexSpawnArgs, "sandboxIntent" | "tools">): boolean {
  return args.sandboxIntent !== "disposable-review" && Array.isArray(args.tools) &&
    !args.tools.some((tool) => ["Write", "Edit", "NotebookEdit", "MultiEdit"].includes(tool));
}

function codexCanResume(args: CodexSpawnArgs): boolean {
  return codexReadOnly(args) || args.sandboxIntent === "disposable-review";
}

/**
 * W1-T6148 — WHO COMMITS A CODEX WRITER'S EDITS. The worker cannot (no gitdir write), so: its CALLER when
 * the caller told it the harness owns git (a shell-less bound, or a declared cash surface — the coherence
 * rule run-task.ts holds), else this module, after the run, through the host git leaf.
 */
export function codexHarnessCommits(args: Pick<CodexSpawnArgs, "sandboxIntent" | "tools" | "cashTools">): boolean {
  if (args.sandboxIntent === "disposable-review" || codexReadOnly(args as CodexSpawnArgs)) return false;
  const shellLess = Array.isArray(args.tools) && !args.tools.includes("Bash");
  return args.cashTools === undefined && !shellLess;
}

/** Told to a codex writer whose edits {@link commitCodexWriterEdits} commits. */
export const CODEX_HARNESS_COMMITS_PART =
  "GIT: your sandbox cannot write this repository's git directory, so do not run `git commit`, `git push` or any git " +
  "command that writes. The harness commits every change you leave in the worktree when you finish. End your final " +
  "message with one line `COMMIT_MESSAGE: <conventional-commit subject, at most 100 characters>`.\n\n";

export const CODEX_READS_GIT_PART =
  "GIT: if the task below says you have no shell or must not run git, that was written for a provider without one. You " +
  "have a shell here. Run git commands that only read whenever the task needs them: `git show <commit>:<path>`, `git log`, " +
  "`git diff`, `git grep <pattern> <commit>`. When the task names a commit, read it from this checkout before you report " +
  "anything about it as not measured. Every other part of that rule stands: run no git command that writes and no `gh`. " +
  "The harness commits your saved edits, pushes them and owns the pull request.\n\n";

export function codexGitPart(args: Pick<CodexSpawnArgs, "sandboxIntent" | "tools" | "cashTools">): string {
  if (codexHarnessCommits(args)) return CODEX_HARNESS_COMMITS_PART;
  return args.sandboxIntent === "disposable-review" || codexReadOnly(args) ? "" : CODEX_READS_GIT_PART;
}

const CODEX_FALLBACK_SUBJECT = "chore: commit the Codex worker's edits (harness commit, W1-T6148)";

/** The subject a codex writer asked for: its last anchored `COMMIT_MESSAGE:` line, as worker.ts reads one. */
export function codexCommitSubject(text: string): string {
  const matches = [...text.matchAll(/^[ \t]*COMMIT_MESSAGE:[ \t]*(.+)$/gim)];
  const subject = matches.at(-1)?.[1]?.trim() ?? "";
  return subject.length > 0 && subject.length <= 100 ? subject : CODEX_FALLBACK_SUBJECT;
}

export type CodexHarnessCommit =
  | { outcome: "committed"; sha: string; aliasRewrite?: AddedTestAliasRewrite }
  | { outcome: "nothing-to-commit" | "not-a-harness-worktree" }
  | { outcome: "refused"; reason: string };

/** Commit what a codex writer left in `cwd`, through the leaf (pinned gitdir, vetted config, harness hooks).
 *  Only in a tree `worktreeAdd` cut and recorded: a checkout the harness did not cut is never committed in. */
export function commitCodexWriterEdits(cwd: string, text: string, declaredFiles: readonly string[] = []): CodexHarnessCommit {
  if (recordedWorktreeGitDir(cwd) === null) return { outcome: "not-a-harness-worktree" };
  try {
    const status = hostWorktreeGit(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    const placeholders = sandboxPlaceholderPaths(cwd, status, declaredFiles);
    const changed = status.split("\0").filter((entry) => entry.length > 3).map((entry) => entry.slice(3)).filter((path) => !placeholders.has(path));
    if (changed.length === 0) return { outcome: "nothing-to-commit" };
    const aliasRewrite = rewriteAddedTestImports(cwd, status, changed, (args) => hostWorktreeGit(cwd, args));
    hostWorktreeGit(cwd, addAllArgs(placeholders));
    hostWorktreeGit(cwd, ["commit", "-q", "-m", codexCommitSubject(text)]);
    const sha = hostWorktreeGit(cwd, ["rev-parse", "HEAD"]).trim();
    return Object.keys(aliasRewriteFields(aliasRewrite)).length > 0 ? { outcome: "committed", sha, aliasRewrite } : { outcome: "committed", sha };
  } catch (error) {
    // Not a success: the edits stay uncommitted and the reason is the row the caller's no-commit verdict cites.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: "codex.harness_commit_refused", cwd, reason }));
    return { outcome: "refused", reason };
  }
}

/**
 * A Codex WRITER's grant to the host-wide test slot (src/lib/typecheck-run.ts). Without it the model's own
 * `npm run typecheck` resolves no {@link TEST_SLOT_DIR_ENV} and falls to a sandbox-local directory that
 * serialises against nothing. Grants the ONE directory (lock records only, no credential, no git config)
 * and names it, plus the slot count. Nothing outside the fleet (unset) or inside a test process.
 */
export function codexTestSlotArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = env[TEST_SLOT_DIR_ENV];
  if (!dir || env.NODE_TEST_CONTEXT) return [];
  const args = ["--add-dir", dir, "-c", `shell_environment_policy.set.${TEST_SLOT_DIR_ENV}=${JSON.stringify(dir)}`];
  const slots = Number(env[TEST_SLOTS_ENV]);
  if (Number.isSafeInteger(slots) && slots >= 1) args.push("-c", `shell_environment_policy.set.${TEST_SLOTS_ENV}=${JSON.stringify(String(slots))}`);
  return args;
}

interface PrivateRegistryCodexProfile {
  name: string;
  overrides: readonly string[];
}

/**
 * W1-T11437: the TOML inline table a Codex permission profile's `network.domains` takes, built from the
 * SAME list the Claude sandbox's `allowedDomains` is pinned to (settings.ts `ALLOWED_NETWORK_DOMAINS`), so
 * both providers egress through one allowlist. Codex's `network_proxy` refuses every unlisted host with a
 * 403 CONNECT. Legacy `sandbox_workspace_write.network_access` cannot carry an allowlist at all: it is
 * either open egress or, with the proxy on, no egress.
 */
export function codexNetworkDomains(domains: readonly string[] = ALLOWED_NETWORK_DOMAINS): string {
  return `{${domains.map((domain) => `${JSON.stringify(domain)}="allow"`).join(",")}}`;
}

/**
 * W1-T11437: a legacy Codex writer's sandbox. `:workspace` keeps the worktree and tmp writable and the
 * worktree's git config protected, exactly as `--sandbox workspace-write` did (measured in-container),
 * while its egress goes through Codex's allowlist proxy instead of `network_access=true`. The host test
 * slot and the native cache keep their `--add-dir` and are also granted here, so a profile never narrows them.
 */
export function codexWriterProfileArgs(nativeCacheRoot: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const slot = env[TEST_SLOT_DIR_ENV] && !env.NODE_TEST_CONTEXT ? env[TEST_SLOT_DIR_ENV] : undefined;
  const writable = [slot, nativeCacheRoot].filter((dir): dir is string => typeof dir === "string" && dir !== "");
  return [
    "--enable", "network_proxy",
    "-c", 'default_permissions="rmd_writer"',
    "-c", 'permissions.rmd_writer.extends=":workspace"',
    ...(writable.length === 0 ? [] : ["-c", `permissions.rmd_writer.filesystem={${writable.map((dir) => `${JSON.stringify(dir)}="write"`).join(",")}}`]),
    "-c", "permissions.rmd_writer.network.enabled=true",
    "-c", `permissions.rmd_writer.network.domains=${codexNetworkDomains()}`,
  ];
}

function codexExecArgs(args: CodexSpawnArgs, config: Config, selection?: Pick<ProviderCapacity, "model" | "effort">, privateProfile?: PrivateRegistryCodexProfile, nativeCacheRoot?: string): string[] {
  const model = selection?.model ?? config.workerProviders?.codexModel;
  // Never unnamed: with no --model, Codex runs the ACCOUNT default, which is gpt-6.2-sol (2026-11-17).
  if (!model) throw new Error("refusing a Codex spawn with no model: the account default would run unreviewed");
  assertModelAllowed(model, config);
  const effort = selection?.effort === "default" ? undefined : selection?.effort;
  const disposableReview = args.sandboxIntent === "disposable-review";
  const readOnly = codexReadOnly(args);
  const insideGitWorktree = isGitWorktree(args.cwd);
  const skipGitRepoCheck = readOnly && !insideGitWorktree;
  const disposableReadRoots = disposableReview
    ? [...new Set((args.sandboxReadRoots ?? []).filter(isAbsolute).map(physicalPath))]
    : [];
  const disposableFilesystem = [
    [":slash_tmp", "deny"],
    [":tmpdir", "write"],
    ...disposableReadRoots.map((root) => [root, "read"]),
  ].map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(",");
  const disposableReviewProfile = disposableReview && privateProfile === undefined
    ? [
        "--enable", "network_proxy",
        "-c", 'default_permissions="rmd_review"',
        "-c", 'permissions.rmd_review.extends=":workspace"',
        "-c", `permissions.rmd_review.filesystem={${disposableFilesystem}}`,
        "-c", "permissions.rmd_review.network.enabled=true",
      ]
    : [];
  const shared = [
    "--json",
    "--ignore-user-config",
    ...codexPreToolUseProfile(args.settingsFile),
    ...disposableReviewProfile,
    ...(privateProfile === undefined ? [] : ["--profile", privateProfile.name, "--strict-config", ...privateProfile.overrides,
      ...(disposableReview || !readOnly ? ["--enable", "network_proxy"] : [])]),
    // W1-T2754: Codex exits 0 without output for an untrusted non-repo cwd; isolation probes then
    // looked like parse failures. Task workers avoid this because their cwd is a git worktree.
    //
    "-c", 'shell_environment_policy.inherit="core"',
    "-c", 'shell_environment_policy.exclude=["CODEX_HOME","OPENAI_API_KEY","ANTHROPIC_API_KEY"]',
    ...(nativeCacheRoot === undefined ? [] : ["-c", `shell_environment_policy.set.SWC_NATIVE_BINDING_CACHE=${JSON.stringify(nativeCacheRoot)}`]),
    // W1-T3135/W1-T3267 — THE CODEX LANE'S PROJECT-DOC ROUTE, AND BOTH FLAGS OR NEITHER.
    "-c", 'project_doc_fallback_filenames=["AGENTS.md","CLAUDE.md"]',
    "-c", `project_doc_max_bytes=${args.rulesByPointer ? 0 : CODEX_PROJECT_DOC_MAX_BYTES}`, // 0 loads none (measured on 0.179.0)
    // W1-T15260: with no .git at or above cwd, disable the walk; Codex still reads cwd's instructions.
    ...(hasGitMarkerAtOrAbove(args.cwd) ? [] : ["-c", "project_root_markers=[]"]),
  ];
  // W1-T2748 narrows W1-T2754's trust bypass to the two call-site properties that make it safe:
  // read-only tools and positive evidence that the cwd is not a Git worktree. The flag remains in
  // this shared segment so fresh and resumed reviewers/probes cannot drift apart. A write-capable
  // non-repository cwd receives no bypass and Codex refuses it before doing work.
  if (skipGitRepoCheck) shared.splice(2, 0, "--skip-git-repo-check");
  shared.push("--model", model);
  if (effort) shared.push("-c", `model_reasoning_effort=\"${effort}\"`);
  // `codex exec resume` accepts none of the fresh worker's workspace-write, cwd, or bounded-Git
  // containment arguments. A resumed writer must therefore start fresh through the ordinary
  // contained path below; the prompt already carries its predecessor's repair evidence. Read-only
  // and disposable-review continuations retain the CLI resume form byte-for-byte.
  if (args.resumeSessionId && codexCanResume(args)) {
    return ["exec", "resume", ...shared, args.resumeSessionId, "-"];
  }
  // W1-T6148: NO `--add-dir` for the tree's git dir or common dir. A writer that could write either could
  // plant config the host's authenticated push honours, so the harness commits for it instead
  // ({@link commitCodexWriterEdits}).
  return [
    "exec",
    ...shared,
    ...(disposableReview || privateProfile !== undefined || !readOnly ? [] : ["--sandbox", "read-only"]),
    ...(readOnly || disposableReview || privateProfile !== undefined ? [] : codexWriterProfileArgs(nativeCacheRoot)),
    // Writers only: a reader or review runs no typecheck that needs the host slot.
    ...(readOnly || disposableReview ? [] : codexTestSlotArgs()),
    ...(nativeCacheRoot === undefined ? [] : ["--add-dir", nativeCacheRoot]),
    "-C", args.cwd,
    "-",
  ];
}

/**
 * The read grants a private-registry Codex profile needs so Codex's Linux sandbox can start: the native
 * executable's directory and `$CODEX_HOME/tmp` (its PATH aliases). Without them `":root"="deny"` fails every
 * command with `execvp codex-linux-sandbox`. Derived from the resolved executable, never a fixed path: a
 * `codex.js` launcher contributes its and each sibling platform package's `vendor` dir. Read only.
 */
export function codexPrivateProfileExecutableReads(codexBin: string, realCodexHome: string): string[] {
  const reads = new Set<string>();
  const real = realpathSync(codexBin);
  if (/\.[cm]?js$/.test(real)) {
    let pkgRoot = dirname(real);
    while (!existsSync(join(pkgRoot, "package.json")) && dirname(pkgRoot) !== pkgRoot) pkgRoot = dirname(pkgRoot);
    const vendorOf = (dir: string): void => {
      const vendor = join(dir, "vendor");
      if (existsSync(vendor) && lstatSync(realpathSync(vendor)).isDirectory()) reads.add(realpathSync(vendor));
    };
    vendorOf(pkgRoot);
    const scope = dirname(pkgRoot), prefix = `${basename(pkgRoot)}-`;
    for (const entry of readdirSync(scope)) if (entry.startsWith(prefix)) vendorOf(join(scope, entry));
  } else {
    reads.add(dirname(real));
  }
  const aliases = join(realCodexHome, "tmp");
  // Codex creates tmp on first use; an existing entry is canonicalised so a planted symlink cannot widen the grant.
  reads.add(existsSync(aliases) ? realpathSync(aliases) : aliases);
  return [...reads];
}

async function withPrivateRegistryCodexProfile<T>(
  args: CodexSpawnArgs, config: Config, selected: string, operation: (profile: PrivateRegistryCodexProfile) => Promise<T>,
  nativeCacheRoot?: string, managedDenies: readonly string[] = codexManagedDenyReadPaths(),
): Promise<T> {
  await assertInstanceRegistryRuntimeCurrent();
  // A saved session may carry older permissions. Never silently resume it with unqualified private access.
  if (args.resumeSessionId) throw new InstanceRegistryRuntimeError("worker_resume_not_qualified");
  const name = `rmd_registry_${randomUUID().replaceAll("-", "")}`;
  let path: string, text: string, identity: { dev: number; ino: number }, profile: PrivateRegistryCodexProfile;
  let fd: number | undefined;
  try {
    // An exclusive invocation file only: do not create a home, copy credentials or edit base configuration.
    path = join(realpathSync(codexHome(config)), `${name}.config.toml`);
    const review = args.sandboxIntent === "disposable-review", readOnly = codexReadOnly(args);
    const directory = (target: string): string => {
      if (!isAbsolute(target)) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      const canonical = realpathSync(target);
      if (!lstatSync(canonical).isDirectory()) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      return canonical;
    };
    const cwd = directory(args.cwd), roots = new Set<string>([cwd]);
    if (process.platform === "darwin") roots.add(directory("/System/Library"));
    const slotPath = !readOnly && !review && !process.env.NODE_TEST_CONTEXT ? process.env[TEST_SLOT_DIR_ENV] : undefined;
    const slotRoot = slotPath === undefined || slotPath === "" ? undefined : directory(slotPath);
    if (slotRoot !== undefined) roots.add(slotRoot);
    if (review) for (const root of args.sandboxReadRoots ?? []) roots.add(directory(root));
    const modules = join(cwd, "node_modules");
    if (existsSync(modules) && !underManagedDenyRead(modules, managedDenies)) roots.add(directory(modules));
    const recordedGit = recordedWorktreeGitDir(cwd);
    if (recordedGit !== null) {
      const gitDir = directory(recordedGit); roots.add(gitDir);
      const common = join(gitDir, "commondir");
      if (existsSync(common)) {
        const relativeCommon = readFileSync(common, "utf8").trim();
        if (relativeCommon.length === 0 || relativeCommon.length > 4096 || relativeCommon.includes("\0")) {
          throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
        }
        roots.add(directory(resolve(gitDir, relativeCommon)));
      }
    }
    // A positive public read scope must never include the selected source or its invocation artifact.
    const executableReads = codexPrivateProfileExecutableReads(resolveCodexBin(config), realpathSync(codexHome(config)));
    const grantRoots = nativeCacheRoot === undefined ? [...roots, ...executableReads]
      : [...roots, ...executableReads, directory(nativeCacheRoot)];
    if (grantRoots.some(root => isWithin(root, selected) || isWithin(root, path))) {
      throw new InstanceRegistryRuntimeError("worker_scope_contains_private_file");
    }
    const filesystem = new Map<string, string>([[":root", "deny"], [":minimal", "read"],
      [":workspace_roots", readOnly ? "read" : "write"], [":slash_tmp", "deny"], [":tmpdir", readOnly ? "read" : "write"],
      ...[...roots].filter(root => root !== cwd && root !== slotRoot).map(root => [root, "read"] as [string, string]),
      ...executableReads.filter(root => !roots.has(root)).map(root => [root, "read"] as [string, string])]);
    // W1-T11550: with :root denied, the worktree's parent is a private writable tmpfs, so a write beside the worktree
    // exits 0 and vanishes, and the containment probe can never see a denial. Denying the parent restores the OS error.
    // A parent deny also hides any grant nested under it, so a layout with a grant beside the worktree keeps today's shape.
    // W1-T11564: Codex reads AGENTS.md upward from cwd to the project root and aborts on a denied read, so only a git
    // checkout root (where that walk stops) gets the deny; a plain probe directory keeps today's shape.
    // W1-T15268: only a run that can write gets it; a reader's cwd is granted under it, so the deny hid its AGENTS.md.
    const parent = dirname(cwd);
    if (!readOnly && parent !== cwd && existsSync(join(cwd, ".git"))
      && !grantRoots.some(root => root !== cwd && isWithin(parent, root) && !isWithin(cwd, root))) {
      filesystem.set(parent, "deny");
    }
    text = `default_permissions=${JSON.stringify(name)}\n[permissions.${name}]\nextends="${readOnly ? ":read-only" : ":workspace"}"\n`
      + `[permissions.${name}.network]\nenabled=${review || !readOnly}\n`
      + (review || !readOnly ? `domains=${codexNetworkDomains()}\n` : "")
      + `[permissions.${name}.filesystem]\n`
      + [...filesystem].map(([target, access]) => `${JSON.stringify(target)}=${JSON.stringify(access)}`).join("\n") + "\n";
    const inline = [...filesystem].map(([target, access]) => `${JSON.stringify(target)}=${JSON.stringify(access)}`).join(",");
    profile = { name, overrides: ["-c", `default_permissions=${JSON.stringify(name)}`,
      "-c", `permissions.${name}.extends=${JSON.stringify(readOnly ? ":read-only" : ":workspace")}`,
      "-c", `permissions.${name}.filesystem={${inline}}`, "-c", `permissions.${name}.network.enabled=${review || !readOnly}`,
      ...(review || !readOnly ? ["-c", `permissions.${name}.network.domains=${codexNetworkDomains()}`] : [])] };
    fd = openSync(path, "wx+", 0o600);
    writeFileSync(fd, text);
    identity = fstatSync(fd);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    // Unavailable private profile is unknown containment, never a fallback to broad workspace reads.
    if (error instanceof InstanceRegistryRuntimeError) throw error;
    throw new InstanceRegistryRuntimeError("worker_profile_unavailable");
  }
  let operationFailed = false, originalError: unknown, result: T | undefined;
  try { await assertInstanceRegistryRuntimeCurrent(); result = await operation(profile); return result; }
  catch (error) { operationFailed = true; originalError = error; throw error; }
  finally {
    try {
      // Read only the exclusive creation handle; a pathname replacement cannot redirect this read.
      const current = fstatSync(fd!), binding = lstatSync(path);
      const contents = Buffer.alloc(Buffer.byteLength(text));
      if (!current.isFile() || current.nlink !== 1 || current.dev !== identity.dev || current.ino !== identity.ino
        || !binding.isFile() || binding.dev !== identity.dev || binding.ino !== identity.ino
        || current.size !== contents.length || readSync(fd!, contents, 0, contents.length, 0) !== contents.length
        || contents.toString("utf8") !== text) {
        throw new InstanceRegistryRuntimeError("worker_profile_cleanup_unknown");
      }
      rmSync(path);
    } catch {
      // Missing/replaced/unreadable evidence is not certified cleanup. Retain any original failure as cause.
      const error = new InstanceRegistryRuntimeError("worker_profile_cleanup_unknown");
      if (operationFailed) error.cause = originalError;
      else {
        // W1-T13868: the call already returned; its served model must outlive a cleanup failure that replaces it.
        const served = (result as { servedModel?: unknown; servedModelReason?: unknown } | undefined);
        if (served !== undefined && served !== null && typeof served === "object" && "servedModel" in served) {
          withObservedServedModel(error, { servedModel: typeof served.servedModel === "string" ? served.servedModel : null,
            ...(typeof served.servedModelReason === "string" ? { servedModelReason: served.servedModelReason } : {}) });
        }
      }
      throw error;
    } finally { closeSync(fd!); }
  }
}

type CodexSpawnSelection = Pick<ProviderCapacity, "model" | "effort" | "modelDecision">;

/** Daemon-owned worker spawn retirement scope. */
export interface WorkerSpawnScope { retiredBy?: string }

const workerSpawnScope = new AsyncLocalStorage<WorkerSpawnScope>();

export function runInWorkerSpawnScope<T>(scope: WorkerSpawnScope, run: () => T): T {
  return workerSpawnScope.run(scope, run);
}

export function currentWorkerSpawnScope(): WorkerSpawnScope | undefined {
  return workerSpawnScope.getStore();
}
export function workerSpawnRetiredBy(): string | undefined {
  return workerSpawnScope.getStore()?.retiredBy ?? leftBehindReason(); // W1-T19778: work left behind starts no worker
}

export class WorkerSpawnRetiredError extends RmdError {
  constructor(readonly reason: string) {
    super("child_process", 1, `worker launch withheld: retired: ${reason}`, { reason });
    this.name = "WorkerSpawnRetiredError";
  }
}

function refuseRetiredLaunch(): void {
  const reason = workerSpawnRetiredBy();
  if (reason !== undefined) throw new WorkerSpawnRetiredError(reason);
}

export async function spawnCodexWorker(
  args: CodexSpawnArgs,
  config: Config,
  selection?: CodexSpawnSelection,
  managedDenies: readonly string[] = codexManagedDenyReadPaths(),
): Promise<CodexWorkerResult> {
  const selected = runtimeInstanceRegistryPrivateFile();
  if (selected !== undefined) {
    // Snapshot before withTempDir or the fresh-source read yields. Signals and callbacks retain their
    // identity; caller-owned data cannot change the permission intent, child environment or prompt later.
    args = { ...args, tools: args.tools?.slice(), cashTools: args.cashTools?.slice(),
      sandboxReadRoots: args.sandboxReadRoots?.slice(), env: args.env && { ...args.env },
      containment: args.containment && { ...args.containment }, clockBound: args.clockBound && { ...args.clockBound } };
    try { config = structuredClone(config); }
    catch {
      // An uncopyable selected invocation has unknown isolation, not permission to use mutable inputs.
      throw new InstanceRegistryRuntimeError("worker_arguments_unqualified");
    }
    selection = selection && { ...selection };
    assertInstanceRegistryWorkerEnvironment(args.env);
  }
  // W1-T15315: a prompt-only judge whose cwd Codex may not read (the managed state deny) starts in its worker home.
  args = codexPromptOnlyCwd(args, managedDenies);
  args = withoutManagedDeniedReadRoots(args, managedDenies);
  return withTempDir("codex-worker", async (privateTmpDir) => {
    // Native-cache write access requires a positively verified worktree cwd.
    const nativeCacheRoot = process.platform !== "win32" && !codexReadOnly(args) && args.sandboxIntent !== "disposable-review" &&
      await verifiedGitWorktree(args.cwd)
      ? prepareWorkerNativeCache() : undefined;
    // Refuse retired launches after the final wait.
    refuseRetiredLaunch();
    const spawn = (route: CodexSpawnSelection | undefined, profile?: PrivateRegistryCodexProfile) =>
      spawnCodexWorkerInPrivateTemp(args, config, privateTmpDir, route, profile, nativeCacheRoot);
    if (selected === undefined) return spawnCodexModelTrial(args, config, selection, route => spawn(route));
    return withPrivateRegistryCodexProfile(args, config, selected, profile => {
      refuseRetiredLaunch();
      return spawnCodexModelTrial(args, config, selection, route => spawn(route, profile));
    }, nativeCacheRoot, managedDenies);
  });
}

async function spawnCodexModelTrial(args: CodexSpawnArgs, config: Config, selection: CodexSpawnSelection | undefined,
  spawn: (route: CodexSpawnSelection | undefined) => Promise<CodexWorkerResult>): Promise<CodexWorkerResult> {
  const ordinary = () => spawnCodexBalancedSelection(args, config, selection, spawn);
  const ledger = ledgerPathFor(config);
  const excluded = (experimentId: string, reason: SolModelExclusion) => appendLedger(ledger, { run_id: args.runId ?? "unattributed",
    task_id: args.taskId ?? "unattributed", step: "codex_experiment.excluded", experiment_id: experimentId,
    assignment_id: randomUUID(), reason });
  const trial = selection?.modelDecision?.solModelTrial;
  if (trial === undefined) {
    // No trial decision (a mount-affinity spawn): counted outside the Sol seat.
    const now = systemClock.now();
    const day = fixedClock(now).iso().slice(0, 10);
    let experiment: ReturnType<typeof readSolModelExperiment>;
    try {
      experiment = readSolModelExperiment(join(config.root, "state"));
    } catch (error) {
      console.error("Sol model trial registration unreadable", (error as NodeJS.ErrnoException).code ?? "unknown");
      return ordinary();
    }
    if (experiment && day >= experiment.startedOn && day <= experiment.decision.stopOn) excluded(experiment.id, "outsideSolSeat");
    return ordinary();
  }
  if ("excluded" in trial) {
    excluded(trial.experimentId, trial.excluded);
    return ordinary();
  }
  // The selection already names the task's Sol.
  const route = selection!;
  const { assignment } = trial;
  const identity = { runId: args.runId, taskId: trial.taskId, assignmentId: randomUUID(), requestedModel: route.model };
  appendLedger(ledger, { ...intentionToTreatRow(identity, assignment), step: "codex_experiment.assignment",
    capability: route.modelDecision?.requestedCapability, effort: route.effort, considered_models: trial.considered,
    requested_crossover: trial.requestedCrossover, served_model: null, served_model_reason: "pending Codex transport receipt" });
  const receipt = (served: ObservedServedModel & { servedModelSource?: CodexServedModelSource }, success: boolean, costUsd?: number) =>
    appendLedger(ledger, { ...intentionToTreatRow(identity, assignment, { ...served, success, costUsd }), step: "codex_experiment.receipt" });
  let result: CodexWorkerResult;
  try { result = await spawn(route); }
  catch (error) {
    try {
      receipt(observedServedModelOf(error) ?? { servedModel: null, servedModelReason: "Codex attempt threw before reporting a served model" }, false);
    } finally { throw error; }
  }
  receipt({ servedModel: result.servedModel ?? null,
    ...(result.servedModel === null || result.servedModel === undefined
      ? { servedModelReason: result.servedModelReason ?? CODEX_SERVED_MODEL_REASON } : {}),
    servedModelSource: result.servedModelSource }, !result.isError, result.costUsd);
  return result;
}

async function spawnCodexBalancedSelection(args: CodexSpawnArgs, config: Config, selection: CodexSpawnSelection | undefined,
  spawn: (route: CodexSpawnSelection | undefined) => Promise<CodexWorkerResult>): Promise<CodexWorkerResult> {
  const decision = selection?.modelDecision;
  const taskId = args.taskId;
  if (!taskId || !selection || !decision || decision.requestedCapability !== "balanced"
    || (selection.effort !== "low" && selection.effort !== "medium") || decision.requestedEffort !== selection.effort
    || decision.capabilityFallbackReason || decision.preferredModel || decision.switchback
    || config.workerProviders?.codexModel !== undefined || config.workerProviders?.codexModels?.balanced !== undefined)
    return spawn(selection);
  const currentSol = balancedTrialControl(resolveCapabilityLadder(config, {}), selection.effort);
  const stateDir = join(config.root, "state");
  const assignment = codexExperimentArmForTask({ stateDir, taskId, provider: "codex", capability: decision.requestedCapability,
    effort: selection.effort, model: selection.model, currentSol });
  if (assignment === undefined) return spawn(selection);
  const treatment = assignment.assignedArm === "paid" &&
    decision.options.some(option => option.id === assignment.assignedModel && option.balancedTrialEligible)
    && modelAllowed(assignment.assignedModel, config);
  const route = treatment ? { ...selection, model: assignment.assignedModel } : selection;
  const identity = { runId: args.runId, taskId, assignmentId: randomUUID(), requestedModel: route.model };
  const ledger = ledgerPathFor(config);
  appendLedger(ledger, { ...intentionToTreatRow(identity, assignment), step: "codex_experiment.assignment" });
  const recordReceipt = (served: ObservedServedModel & { servedModelSource?: CodexServedModelSource },
    success: boolean, costUsd?: number): void => {
    const guardrail = served.servedModel === null ? "missingness.servedModel"
      : costUsd === undefined ? "missingness.cost"
      : costUsd !== 0 ? "accounting.cashEstimate" : undefined;
    if (guardrail !== undefined) latchCodexBalancedGuardrail(stateDir, assignment.protocolDigest, guardrail);
    appendLedger(ledger, { ...intentionToTreatRow(identity, assignment, { ...served, success, costUsd, guardrail }),
      step: "codex_experiment.receipt" });
  };
  let result: CodexWorkerResult;
  try { result = await spawn(route); }
  catch (error) {
    try {
      recordReceipt(observedServedModelOf(error) ?? { servedModel: null,
        servedModelReason: "Codex attempt threw before reporting a served model" }, false);
    } finally { throw error; }
  }
  recordReceipt({ servedModel: result.servedModel ?? null, servedModelReason: result.servedModelReason,
    servedModelSource: result.servedModelSource }, !result.isError, result.costUsd);
  return result;
}

/** Native-cache eligibility: the trusted Git adapter answers `rev-parse --is-inside-work-tree` with `true`; any doubt fails closed. */
async function verifiedGitWorktree(cwd: string): Promise<boolean> {
  try {
    return (await hostWorktreeGitAsync(cwd, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch {
    // An unavailable or refused probe leaves the repository unverified: no cache grant or namespace.
    return false;
  }
}

/** Azure deployment authentication is process-local to the daemon. It is deliberately not a
 * config field and never enters a worker environment or a ledger row. */
export const OPENWEIGHT_API_KEY_ENV = "RMD_OPENWEIGHT_API_KEY";
export const FOUNDRY_CLAUDE_API_KEY_ENV = "RMD_FOUNDRY_CLAUDE_API_KEY";
export const FOUNDRY_CLAUDE_ENDPOINT_ENV = "RMD_FOUNDRY_CLAUDE_ENDPOINT";
/**
 * PRIMARY CONTROL: gpt-oss-120b is a reasoning model; 1,500 truncated a shard mid-string in the
 * live probe. The live cash union then recorded 54 replies truncated at the 5,000-token ceiling
 * (53 inbox drafts and one review). 8,000 is a bounded increase, not a removal: this exact value
 * still limits both context admission and the maximum cash reservation for every request.
 */
export const OPENWEIGHT_MAX_COMPLETION_TOKENS = 8_000;
/**
 * PRIMARY CONTROL (W1-T1266): the wall-clock bound on ONE cash request. Nothing else bounds a hung one,
 * which would hold the tool loop and its reservation as long as the socket stayed open. Generous on
 * purpose: a reasoning model is legitimately slow, and an early deadline refuses work already reserved.
 */
export const OPENWEIGHT_REQUEST_TIMEOUT_MS = 180_000;

export interface OpenWeightEmptyReply {
  cause: "tool-in-reasoning" | "reasoning-only" | "no-output";
  finishReason: string | null;
  turn: number;
  completionTokens: number;
  reasoningTokens: number | null;
  reasoningChars: number;
  afterNudge?: true;
}

export const OPENWEIGHT_EMPTY_REPLY_NUDGE = "Your last reply held reasoning but no answer. Reply now with the final answer " +
  "the request asks for, in its required format. If you still need a file, call a declared tool through the tools interface.";

const openWeightReasoningRefused = new Set<string>();

export function resetOpenWeightReasoningRefusals(): void {
  openWeightReasoningRefused.clear();
}

export function openWeightReasoningField(message: { reasoning?: unknown; reasoning_content?: unknown }): Record<string, string> {
  if (typeof message.reasoning === "string" && message.reasoning.trim() !== "") return { reasoning: message.reasoning };
  if (typeof message.reasoning_content === "string" && message.reasoning_content.trim() !== "") {
    return { reasoning_content: message.reasoning_content };
  }
  return {};
}

export function stripOpenWeightReasoning(messages: Record<string, unknown>[]): boolean {
  let stripped = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!("reasoning" in message) && !("reasoning_content" in message)) continue;
    stripped = true;
    if (message.role === "assistant" && message.tool_calls === undefined && message.content === "") {
      messages.splice(index, 1);
      continue;
    }
    delete message.reasoning;
    delete message.reasoning_content;
  }
  return stripped;
}

export function openWeightEmptyReply(message: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown },
  finishReason: unknown, usage: unknown, turn: number, completionTokens: number): OpenWeightEmptyReply | undefined {
  if (typeof message.content === "string" && message.content.trim() !== "") return undefined;
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content
    : typeof message.reasoning === "string" ? message.reasoning : "";
  const detail = (usage as { completion_tokens_details?: { reasoning_tokens?: unknown } } | null | undefined)
    ?.completion_tokens_details?.reasoning_tokens;
  const reasoningTokens = typeof detail === "number" && Number.isFinite(detail) && detail >= 0 ? detail : null;
  const cause = /\bto=functions\./.test(reasoning) ? "tool-in-reasoning"
    : reasoning.trim() !== "" || (reasoningTokens ?? 0) > 0 ? "reasoning-only" : "no-output";
  return { cause, finishReason: typeof finishReason === "string" ? finishReason : null, turn, completionTokens,
    reasoningTokens, reasoningChars: reasoning.length };
}

/** Raised when a reply was cut off by the completion budget rather than finished. */
export class OpenWeightTruncatedReplyError extends RmdError {
  readonly finishReason: string;
  constructor(finishReason: string, completionTokens: number) {
    super(
      "usage",
      1,
      `openweight reply was TRUNCATED by the completion budget (finish_reason=${JSON.stringify(finishReason)}, ` +
        `${completionTokens} completion tokens against OPENWEIGHT_MAX_COMPLETION_TOKENS=${OPENWEIGHT_MAX_COMPLETION_TOKENS}). ` +
        `Refusing to return a partial answer as a whole one — shrink the request or raise the budget.`,
      { finishReason, completionTokens },
    );
    this.finishReason = finishReason;
  }
}

/** Raised when a request passed its deadline. Distinct from a transport error so a caller can tell
 *  "we stopped waiting" from "the endpoint refused". */
export class OpenWeightRequestTimeoutError extends RmdError {
  constructor(readonly timeoutMs: number, readonly deployment: string) {
    super(
      "usage",
      1,
      `openweight request to ${JSON.stringify(deployment)} exceeded ${timeoutMs}ms and was abandoned. ` +
        `Its reservation stays CHARGED: the request may have been served and billed, so returning the ` +
        `allowance would let a timeout buy free authority.`,
      { timeoutMs, deployment },
    );
  }
}

/**
 * Is this reply complete, or did the budget cut it off?
 *
 * `finish_reason` `length` means the content is a PREFIX, indistinguishable from a short answer.
 * `stop` and `tool_calls` are the complete outcomes. An ABSENT reason counts as complete: not every
 * OpenAI-compatible endpoint sets it, and refusing on a missing field would fail working deployments.
 */
export function openWeightReplyIsTruncated(finishReason: unknown): boolean {
  return finishReason === "length";
}
/**
 * Adapter-owned output constraints for every OpenWeight lane. Each rule is conditional: the
 * adapter must not turn a code-review or prose task into a YAML-only task by accident.
 */
/** Remove one outer Markdown fence; leave raw replies and all other content byte-identical. */
export function openWeightUnfence(text: string): string {
  const match = /^\s*```[A-Za-z0-9_-]*\r?\n([\s\S]*?)\r?\n?```\s*$/.exec(text);
  return match?.[1] ?? text;
}

export const OPENWEIGHT_OUTPUT_CONTRACT = [
  "Apply each output rule below only when its condition is true:",
  "- When emitting YAML, double-quote every scalar value containing a colon (`:`), especially a `proof:` value.",
  "- When the request names a closed enum, emit exactly one listed literal; choose the nearest listed value rather than inventing `unknown` or `ambiguous`.",
  "- When the request asks for a raw document, emit that document without Markdown fences.",
  "- When the request names literal output markers or delimiters (for example a fixed START/END " +
    "line or a STAMP line), emit those markers verbatim and print the requested artifact between " +
    "or after them instead of describing it in prose.",
].join("\n");

/** W1-T3693(d): no current lane supplies citable claims, so a grounding contract would be
 *  shipped unwired. The timeout, truncation refusal and fence removal above are transport fixes. */
/** Prices belong to deployments, not providers: a missing row must fail closed rather than use
 *  a neighbour's rate, which could under-reserve and breach `dailyCapUsd`. Each row is dated. */
export interface OpenWeightPrice {
  /** Explicit Azure OpenAI billing policy, never inferred for another vendor or deployment. */
  unbilledAzureOpenAi429?: true;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** Upper bound used before transport when a provider can bill cache writes above base input. */
  reservationInputUsdPerMillion?: number;
  /** Standard requests above this input size bill the whole request at the long-context rates. */
  cachedInputUsdPerMillion?: number;
  cacheWriteUsdPerMillion?: number;
  longContext?: { thresholdInputTokens: number; inputUsdPerMillion: number; outputUsdPerMillion: number;
    cachedInputUsdPerMillion?: number; cacheWriteUsdPerMillion?: number; reservationInputUsdPerMillion?: number };
  /** ISO date the published figures were last read. Not decorative: it is what lets a later
   *  reader tell a stale row from a current one without diffing against the vendor's page. */
  readAt: string;
}

/** Haiku's whole-request tier includes uncached input, cache reads and cache creation.
 *  Reserve the dearer one-hour cache-write rate; actual Azure invoice cost remains separate. */
export const FOUNDRY_HAIKU_PRICE: OpenWeightPrice = {
  inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5, cachedInputUsdPerMillion: 0.01,
  cacheWriteUsdPerMillion: 0.2, reservationInputUsdPerMillion: 0.2,
  longContext: { thresholdInputTokens: 100_000, inputUsdPerMillion: 0.5, outputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.05, cacheWriteUsdPerMillion: 1, reservationInputUsdPerMillion: 1 },
  readAt: "2026-10-07",
};

export const OPENWEIGHT_PRICES: Readonly<Record<string, OpenWeightPrice>> = {
  // Azure Retail Prices API: Azure Deepseek Models / V4 Flash Inp/Outp/cached glbl Tokens,
  // effective 2026-08-01. Reserve cached input at full input price pending W1-T10858.
  "DeepSeek-V4-Flash": {
    inputUsdPerMillion: 0.19, outputUsdPerMillion: 0.51, cachedInputUsdPerMillion: 0.028,
    reservationInputUsdPerMillion: 0.19, readAt: "2026-10-27",
  },
  // DeepSeek-V4.1-Flash was REMOVED from every cash table (W1-T15593): Microsoft retires the preview on
  // 2026-12-15 with no replacement (model retirement schedule, read 2026-12-01). Its meter stem in
  // cash-invoice-reconcile.ts is inert: the reconciler reads it only for a deployment the price table names.
  // Azure Retail Prices API: Azure Kimi / K2.6 Thinking Inp/Outp glbl Tokens, effective
  // 2026-05-01; K2.6 cached glbl Tokens effective 2026-07-01. Reserve full input rate.
  "Kimi-K2.6": {
    inputUsdPerMillion: 0.95, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.16,
    reservationInputUsdPerMillion: 0.95, readAt: "2026-10-27",
  },
  // Azure Retail Prices API: Azure Kimi / Kimi 3.1 Pro Inp Glbl, Kimi 3.1 Pro Outp Glbl, Kimi 3.1 Cached Inp Glbl
  // 1M Tokens, effective 2026-11-01, read 2026-12-01 (the Direct-from-Azure family that bills K2.6, not the
  // Fireworks or Baseten listings). Reserve the full input rate, as for every open-weight arm.
  "Kimi-K3.1-Pro": {
    inputUsdPerMillion: 2.3, outputUsdPerMillion: 11.5, cachedInputUsdPerMillion: 0.23,
    reservationInputUsdPerMillion: 2.3, readAt: "2026-12-01",
  },
  "claude-haiku-5-5": FOUNDRY_HAIKU_PRICE,
  // Azure serverless published rate. These are the two numbers this adapter has always used;
  // they are unchanged, and are now this deployment's ROW rather than the provider's default.
  "gpt-oss-120b": { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, readAt: "2026-09-14" },
  // W1-T3598: cheaper than gpt-oss-120b on BOTH axes (3x on input, 1.5x on output) and an
  // Azure-OpenAI-family deployment, so it rides `openWeightEndpoint`'s existing
  // `openai/deployments/...` route with no second endpoint shape.
  "gpt-5-nano": { inputUsdPerMillion: 0.05, outputUsdPerMillion: 0.4, unbilledAzureOpenAi429: true, readAt: "2026-09-15" },
  // gpt-5-mini was REMOVED, not demoted: Luna is cheaper on both axes and spends fewer reasoning tokens.
  // gpt-5.6-luna and gpt-5.6-terra price rows were retired with the cash ladder's predecessors (W1-T4081).
  // Foundry Global Standard; requests above 272K input use long-context rates. W1-T14518 adds the cache rates, by Azure
  // Retail Prices API meter (Foundry Models, Global Standard): "6-luna ShortCo Cd Inp" 0.01, "6-luna ShortCo Cd Wr" 0.125,
  // "6-luna LongCo Cd Inp" 0.02, "6-luna LongCo Cd Wr" 0.25. Azure's own bill for 2026-12-29 carries the ShortCo pair;
  // the LongCo pair is from LiteLLM's azure/gpt-6-luna row, which cites that API (read 2026-12-30).
  // No reservationInputUsdPerMillion: a request still reserves at its input rate, and a settlement never exceeds it.
  "gpt-6-luna": {
    unbilledAzureOpenAi429: true,
    inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5, cachedInputUsdPerMillion: 0.01, cacheWriteUsdPerMillion: 0.125,
    longContext: { thresholdInputTokens: 272_000, inputUsdPerMillion: 0.2, outputUsdPerMillion: 0.75,
      cachedInputUsdPerMillion: 0.02, cacheWriteUsdPerMillion: 0.25 },
    readAt: "2026-12-30",
  },
  // Azure Global Standard, verified 2026-10-02; long context bills the entire request.
  "gpt-6.1-sol": {
    unbilledAzureOpenAi429: true,
    inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.1, cacheWriteUsdPerMillion: 2.5,
    reservationInputUsdPerMillion: 2.5,
    longContext: { thresholdInputTokens: 272_000, inputUsdPerMillion: 4, outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.2, cacheWriteUsdPerMillion: 5, reservationInputUsdPerMillion: 5 },
    readAt: "2026-10-02",
  },
  // Azure Retail Prices API, product "Azure OpenAI GPT6", Global Standard, effective 2026-11-01, read on the
  // host 2026-12-01: short context input 2, cached 0.10, output 10, cache write 2.50; long context input 4,
  // cached 0.20, output 15, cache write 5 (per 1M). No meter states the long-context threshold, so -1 still
  // reserves EVERY request at the long-context rate, as the Terra row does -- overbilling, never underbilling.
  "gpt-6.2-sol": {
    unbilledAzureOpenAi429: true,
    inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.1, cacheWriteUsdPerMillion: 2.5,
    reservationInputUsdPerMillion: 2.5,
    longContext: { thresholdInputTokens: -1, inputUsdPerMillion: 4, outputUsdPerMillion: 15,
      cachedInputUsdPerMillion: 0.2, cacheWriteUsdPerMillion: 5, reservationInputUsdPerMillion: 5 },
    readAt: "2026-11-18",
  },
  // Global Standard, read 2026-10-27:
  // https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/gpt-6-1-terra-now-generally-available-in-microsoft-foundry-build-agents-that-see/4567769
  // No Microsoft threshold verified at https://azure.microsoft.com/en-us/pricing/details/cognitive-services/openai-service/.
  // -1 selects long-context rates for EVERY request (including zero-input output receipts).
  "gpt-6.1-terra": {
    unbilledAzureOpenAi429: true,
    inputUsdPerMillion: 1, outputUsdPerMillion: 5, cachedInputUsdPerMillion: 0.05, cacheWriteUsdPerMillion: 1.25,
    reservationInputUsdPerMillion: 1.25,
    longContext: { thresholdInputTokens: -1, inputUsdPerMillion: 2, outputUsdPerMillion: 7.5,
      cachedInputUsdPerMillion: 0.1, cacheWriteUsdPerMillion: 2.5, reservationInputUsdPerMillion: 2.5 },
    readAt: "2026-10-27",
  },
  // One tier. Its Azure meter names are not known yet, so the invoice check reads "no export rows" for it.
  // Azure retires this version on 2027-03-18.
  "muse-ember-1.1": {
    inputUsdPerMillion: 0.07, outputUsdPerMillion: 0.35, cachedInputUsdPerMillion: 0.002,
    reservationInputUsdPerMillion: 0.07, readAt: "2026-12-25",
  },
};

/** Codex analytics only; these rows never admit a cash deployment (W1-T5664). */
export const CODEX_NOTIONAL_PRICES: Readonly<Record<string, OpenWeightPrice>> = {
  ...OPENWEIGHT_PRICES,
  // https://developers.openai.com/api/docs/models/gpt-6-sol
  "gpt-6-sol": { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.2, readAt: "2026-10-08" },
  // https://developers.openai.com/api/docs/models/gpt-5.6-sol
  "gpt-5.6-sol": { inputUsdPerMillion: 4, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 0.4, readAt: "2026-10-08" },
};

/** Separate protocol and provider, but the same atomic cash allowance. */
export const FOUNDRY_OPUS_PRICE: OpenWeightPrice = {
  inputUsdPerMillion: 4, outputUsdPerMillion: 20,
  reservationInputUsdPerMillion: 8, readAt: "2026-09-24",
};

/** Foundry Sonnet, through the SAME /anthropic adapter as Opus (W1-T4785). List price read 2026-09-29. A cache write is
 *  reserved at 2x input, as in the Opus row, so a later cache_control cannot undercount. */
export const FOUNDRY_SONNET_PRICE: OpenWeightPrice = {
  inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.1,
  reservationInputUsdPerMillion: 4, readAt: "2026-10-07",
};

/** Deployment -> price for the Foundry Claude adapter, which refuses a deployment absent from it. */
export const FOUNDRY_CLAUDE_PRICES: Readonly<Record<string, OpenWeightPrice>> = {
  "claude-haiku-5-5": FOUNDRY_HAIKU_PRICE,
  "claude-opus-5-6": FOUNDRY_OPUS_PRICE,
  "claude-opus-5-5": FOUNDRY_OPUS_PRICE,
  "claude-sonnet-5-6": FOUNDRY_SONNET_PRICE,
  "claude-sonnet-5-5": FOUNDRY_SONNET_PRICE,
};

export function isFoundryClaudeDeployment(deployment: string): boolean {
  return Object.hasOwn(FOUNDRY_CLAUDE_PRICES, deployment);
}

/** Deployments a squeezed request tries, best first; one lately 404 waits while another can serve. */
export function foundryClaudeLadder(
  requested: string | undefined, capability: "balanced" | "frontier", capabilities: CapabilityLadder | undefined,
): string[] {
  const from = (model: string | undefined): string[] =>
    model ? claudeCandidatesFrom(model, capabilities).filter(isFoundryClaudeDeployment) : [];
  const asked = requested && capabilities?.claude[requested] === capability ? from(requested) : [];
  const ladder = asked.length > 0 ? asked : from(claudeAliasLeadOf(capabilities, capability));
  if (ladder.length === 0) return [capability === "frontier" ? "claude-opus-5-5" : "claude-sonnet-5-5"];
  const present = ladder.filter((model) => !openWeightDeploymentKnownAbsent(model));
  return present.length > 0 ? present : ladder;
}

/** PRIMARY CONTROL: the UTC-day FOUNDRY CLAUDE limit inside the shared cash allowance. ONE cap over
 *  every Foundry Claude deployment (Opus and Sonnet), so a second deployment cannot double it. */
export const FOUNDRY_CLAUDE_DAILY_CAP_USD = { normal: 5, squeezed: 10 } as const;

/**
 * Per-deployment request TEMPERATURE, because a deployment may REFUSE a value rather than clamp it
 * (measured 2026-09-15: `gpt-5-nano` answers `temperature: 0` with HTTP 400; `gpt-oss-120b` with 200).
 *
 * `null` means OMIT THE FIELD ENTIRELY, not "send 1": never assert an unmeasured temperature. W1-T3608.
 *
 * KEYED EXACTLY AS {@link OPENWEIGHT_PRICES}, by TABLE LOOKUP, never a prefix or substring match
 * (W1-T2573): `gpt-5-nano` and `gpt-5.4-nano` may not share behaviour.
 */
/**
 * Which structured-output modes each deployment can actually honour.
 *
 * MEASURED, NOT ASSUMED, with the adapter's own URL and api-version:
 *   gpt-oss-120b   returns MALFORMED JSON under the same field (the measurement that put
 *                  "Do not add `response_format` here" on spawnOpenWeightWorker)
 *   gpt-5-nano     unmeasured, so it declares nothing and may not be asked
 *
 * A DEPLOYMENT WITH NO ROW SUPPORTS NOTHING, and an unmeasured one is exactly that: the refusal
 * below is what stops a lane silently receiving prose where it required JSON, which is the failure
 * gpt-oss-120b already demonstrated.
 */
export const OPENWEIGHT_RESPONSE_FORMATS: Readonly<Record<string, readonly string[]>> = {
  // Clean json_object measured on the adapter's Azure route; Kimi remains undeclared.
  "DeepSeek-V4-Flash": ["json_object"],
  "gpt-6.1-sol": ["json_object"],
  "muse-ember-1.1": ["json_object"],
};

/** Exact deployment ids only. Azure DeepSeek thinking is off when effort is omitted;
 *  admitted efforts enable it. Measured 2026-10-27; Kimi admits no effort parameter. */
export const OPENWEIGHT_REASONING_EFFORTS: Readonly<Record<string, readonly string[]>> = {
  "DeepSeek-V4-Flash": ["low", "medium", "high"],
  "Kimi-K2.6": [],
  // Measured 2026-12-02 on the chat route the cash adapter uses (api-version 2024-10-21, top-level
  // reasoning_effort): low, medium, high and max each returned 200 and finish "stop". Thinking is always on,
  // so an omitted effort means max.
  "Kimi-K3.1-Pro": ["low", "medium", "high", "max"],
};

/** Raised INSTEAD of sending a structured-output request a deployment cannot honour. Thrown before
 *  transport, like its pricing and temperature siblings, so no reservation is spent proving it. */
export class OpenWeightUnsupportedResponseFormatError extends RmdError {
  readonly deployment: string;
  readonly requested: string;
  constructor(deployment: string, requested: string) {
    const supported = OPENWEIGHT_RESPONSE_FORMATS[deployment] ?? [];
    super(
      "usage",
      1,
      `openweight deployment ${JSON.stringify(deployment)} cannot honour response_format ` +
        `${JSON.stringify(requested)}: ${supported.length ? `supports ${supported.join(", ")}` : "declares no structured-output support"}. ` +
        `Route this lane to a deployment that declares it, or ask for prose and parse defensively.`,
      { deployment, requested },
    );
    this.deployment = deployment;
    this.requested = requested;
  }
}

/** The `response_format` field for one request, or nothing. REFUSES rather than silently dropping
 *  an unsupported request: a caller that asked for JSON and quietly got prose is the exact failure
 *  gpt-oss-120b produced under json_object. */
export function openWeightResponseFormatField(
  deployment: string,
  requested: string | undefined,
): { response_format: { type: string } } | Record<string, never> {
  if (requested === undefined) return {};
  const supported = OPENWEIGHT_RESPONSE_FORMATS[deployment] ?? [];
  if (!supported.includes(requested)) throw new OpenWeightUnsupportedResponseFormatError(deployment, requested);
  return { response_format: { type: requested } };
}

export const OPENWEIGHT_TEMPERATURE: Readonly<Record<string, number | null>> = {
  // All three accepted temperature: 0 on the adapter's route, measured 2026-10-27.
  "DeepSeek-V4-Flash": 0,
  "Kimi-K2.6": 0,
  // Kimi-K3.1-Pro accepted temperature 0 with a correct tool call, measured 2026-12-01.
  "Kimi-K3.1-Pro": 0,
  "claude-haiku-5-5": null,
  "gpt-oss-120b": 0,
  "gpt-5-nano": null,
  // MEASURED 2026-09-16 with the adapter's own URL and api-version: `temperature: 0` returns
  // HTTP 400 ("does not support 0 with this model. Only the default (1) value is supported"),
  // byte-identical to nano's refusal. So the field is OMITTED, never sent as 0.
  "gpt-6-luna": null,
  "gpt-6.1-sol": null,
  "gpt-6.2-sol": null,
  // GA request shape, read 2026-10-27; omit temperature for Terra reasoning requests.
  // https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/gpt-6-1-terra-now-generally-available-in-microsoft-foundry-build-agents-that-see/4567769
  "gpt-6.1-terra": null,
  "muse-ember-1.1": null,
};

/** Raised INSTEAD of guessing a request shape. Thrown before the transport, like its pricing
 *  sibling, so a caller seeing it knows no request was built against an unmeasured deployment. */
export class OpenWeightUnshapedDeploymentError extends RmdError {
  readonly deployment: string;
  constructor(deployment: string) {
    super(
      "usage",
      1,
      `openweight deployment ${JSON.stringify(deployment)} has no request-temperature row: refusing to guess a request shape. ` +
        `Shaped deployments: ${Object.keys(OPENWEIGHT_TEMPERATURE).sort().join(", ")}`,
      { deployment, shaped: Object.keys(OPENWEIGHT_TEMPERATURE).sort() },
    );
    this.deployment = deployment;
  }
}

/**
 * The `temperature` fragment of a request body for one deployment: `{ temperature: n }` when the
 * deployment accepts an explicit value, and `{}` when it accepts only its own default. Spread into
 * the body so "omit" is expressible at all -- a deployment that refuses the field is not satisfied
 * by a null, and `temperature: undefined` still reads as an asserted key at some call sites.
 */
export function openWeightTemperatureField(deployment: string): { temperature?: number } {
  if (!Object.prototype.hasOwnProperty.call(OPENWEIGHT_TEMPERATURE, deployment)) {
    throw new OpenWeightUnshapedDeploymentError(deployment);
  }
  const value = OPENWEIGHT_TEMPERATURE[deployment];
  return value === null ? {} : { temperature: value };
}

/** The endpoint answered 404 (no deployment by this name, yet) or 410 (retired). Distinct from every other
 *  failure because the NEXT rung can succeed and a retry of this one cannot (W1-T4079). */
export class OpenWeightDeploymentNotFoundError extends RmdError {
  readonly deployment: string;
  constructor(deployment: string, readonly status: 404 | 410) {
    super("usage", 1, `openweight deployment ${JSON.stringify(deployment)} does not exist on the endpoint (HTTP ${status})`, { deployment, status });
    this.name = "OpenWeightDeploymentNotFoundError";
    this.deployment = deployment;
  }
}

/** W1-T10837 design (iii): `deployment` is named in `workerProviders.cashDeploymentEndpoints` but
 *  its own `keyEnv` is unset in the daemon environment. Distinct from the plain "requires
 *  RMD_OPENWEIGHT_API_KEY" refusal an UNMAPPED deployment gets: this deployment is NOT READY and
 *  must never fall back to the default key, which bills a different Azure account. */
export class CashDeploymentNotReadyError extends RmdError {
  readonly deployment: string;
  readonly keyEnv: string;
  constructor(deployment: string, keyEnv: string) {
    super("usage", 1, `cash deployment ${JSON.stringify(deployment)} maps to ${keyEnv}, which is unset in the daemon environment`, { deployment, keyEnv });
    this.name = "CashDeploymentNotReadyError";
    this.deployment = deployment;
    this.keyEnv = keyEnv;
  }
}

class CashHttpFailure extends RmdError {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number, readonly limitTokens?: number) {
    super("usage", 1, message, { status, retryAfterMs, limitTokens });
    this.name = "CashHttpFailure";
  }
}

/** W1-T10856: a 429 whose own request cannot fit the limit THE SAME RESPONSE reported. Waiting cannot
 *  help, so it carries no `retryAfterMs` and is never retried. A subclass, so every settlement rule
 *  that reads a 429 (the unbilled Azure OpenAI refusal) still sees one. */
class CashCapacityShortfallFailure extends CashHttpFailure {
  constructor(source: string, readonly estimatedTokens: number, limitTokens: number) {
    super(`${source} request failed with HTTP 429 capacity_shortfall ${JSON.stringify({ estimated_tokens: estimatedTokens, limit_tokens: limitTokens })}`,
      429, undefined, limitTokens);
    this.name = "CashCapacityShortfallFailure";
  }
}

/** Operator-approved prospectively: Azure OpenAI throttles are unbilled (Microsoft Q&A 1632971).
 * A model name alone is not provider identity: another HTTPS endpoint keeps conservative charging. */
function unbilledAzureOpenAi429Policy(model: string, endpoint: string, price = openWeightPriceFor(model)): boolean {
  const url = new URL(endpoint);
  return price.unbilledAzureOpenAi429 === true && url.protocol === "https:" &&
    url.port === "" && (url.hostname.endsWith(".openai.azure.com") || url.hostname.endsWith(".cognitiveservices.azure.com"));
}

function unbilledCashRefusal(error: unknown, azureOpenAi429: boolean): boolean {
  return error instanceof OpenWeightDeploymentNotFoundError ||
    (azureOpenAi429 && error instanceof CashHttpFailure && error.status === 429);
}

const CASH_ERROR_CATEGORY_TYPES = new Set(["invalid_request_error", "authentication_error", "permission_error",
  "not_found_error", "request_too_large", "rate_limit_error", "api_error", "overloaded_error", "billing_error", "timeout_error"]);
/** Operator-approved retained/decoded byte bound, not a transport-buffer/RSS cap or another request's authority. */
const CASH_ERROR_BODY_BYTES = 8 * 1024;
type CashBadRequestEvidence = { error_category?: string; context_too_long?: true; body_diagnostics?: "oversized" | "unreadable" };

/** Interpret only a complete bounded HTTP400 envelope. No body/message or arbitrary value leaves this reader. */
async function cashBadRequestEvidence(response: Response, signal: AbortSignal): Promise<CashBadRequestEvidence> {
  if (response.status !== 400) return {};
  let evidence: CashBadRequestEvidence = {}, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.body?.getReader();
    if (reader) {
      const chunks: Uint8Array[] = []; let length = 0, complete = false;
      for (;;) {
        const part = await cashAbortable(signal, () => reader!.read());
        if (part.done) { complete = true; break; }
        if (!(part.value instanceof Uint8Array) || part.value.byteLength === 0) throw new Error("invalid error-envelope chunk");
        length += part.value.byteLength;
        // Never classify a valid-looking prefix or trust the server's Content-Length.
        if (length > CASH_ERROR_BODY_BYTES) { evidence = { body_diagnostics: "oversized" }; break; }
        chunks.push(part.value);
      }
      if (complete) {
        const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
        const error = payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { error?: unknown }).error : undefined;
        if (error !== null && typeof error === "object" && !Array.isArray(error)) {
          const { type, message } = error as { type?: unknown; message?: unknown };
          if (typeof type === "string" && CASH_ERROR_CATEGORY_TYPES.has(type)) evidence.error_category = type;
          // Signature inference is advisory only; it never changes HTTP status, retries or allowance accounting.
          if (evidence.error_category && typeof message === "string" && message.includes("prompt is too long")) evidence.context_too_long = true;
        }
      }
    }
  } catch {
    signal.throwIfAborted(); // Diagnostics cannot absorb caller cancellation or extend the existing request window.
    evidence = { body_diagnostics: "unreadable" };
  } finally {
    try { reader?.releaseLock(); }
    catch {
      // A broken stream lock invalidates classification; retain only unreadability, never its exception text.
      evidence = { body_diagnostics: "unreadable" };
    }
  }
  return evidence;
}

/** Keep bounded allowlisted diagnostics, never response bodies, arbitrary headers or credentials. */
async function cashHttpFailure(response: Response, source: string, signal: AbortSignal): Promise<Error> {
  const evidence: Record<string, number | string | boolean> = {};
  let continuationDelay: number | undefined;
  let limitTokens: number | undefined;
  try {
    const unsigned = (name: string): number | undefined => cashUnsignedHeader(response.headers, name);
    const millis = unsigned("retry-after-ms"), seconds = unsigned("retry-after");
    const retryAfter = millis ?? (seconds !== undefined && Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined);
    continuationDelay = response.headers.get("retry-after-ms") !== null ? millis : retryAfter;
    if (retryAfter !== undefined) evidence.retry_after_ms = retryAfter;
    const requests = unsigned("x-ratelimit-remaining-requests"), tokens = unsigned("x-ratelimit-remaining-tokens");
    if (requests !== undefined) evidence.remaining_requests = requests;
    if (tokens !== undefined) evidence.remaining_tokens = tokens;
    limitTokens = unsigned("x-ratelimit-limit-tokens");
    if (limitTokens !== undefined) evidence.limit_tokens = limitTokens;
    for (const name of ["apim-request-id", "x-request-id"]) {
      const value = response.headers.get(name);
      if (value !== null && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
        evidence.request_id = value;
        break;
      }
    }
  } catch {
    // An unreadable diagnostic must not replace the actual HTTP failure or expose its exception.
    evidence.diagnostics = "unreadable";
    continuationDelay = undefined;
  }
  Object.assign(evidence, await cashBadRequestEvidence(response, signal));
  const suffix = Object.keys(evidence).length > 0 ? ` ${JSON.stringify(evidence)}` : "";
  return new CashHttpFailure(`${source} request failed with HTTP ${response.status}${suffix}`, response.status, continuationDelay, limitTokens);
}

/** A provider that ignores cancellation must still not hold its caller or wake up to spend later. */
function cashAbortable<T>(signal: AbortSignal, run: () => Promise<T>, onLate?: (value: T) => void | Promise<void>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const finish = (done: () => void): void => {
      signal.removeEventListener("abort", aborted);
      done();
    };
    const aborted = (): void => finish(() => reject(signal.reason));
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }).then(
      value => {
        if (signal.aborted) {
          void Promise.resolve().then(() => onLate?.(value)).catch(error => {
            console.error(JSON.stringify({ event: "cash.late_receipt_failed", reason: error instanceof Error ? error.name : "unknown" }));
          });
        } else finish(() => resolve(value));
      }, error => finish(() => reject(error)),
    );
  });
}

/** One unchanged-payload request, bounded across all paid attempts, body reads and server cooldowns. */
async function cashRequestJson<T>(input: {
  args: CashTransportOptions; deployment: string; source: string; endpoint: string; outputTokenCeiling?: number;
  body: string; headers: Record<string, string>; next: (checkActive: () => void) => T;
  canContinue: () => boolean; chargeFailure: (error: Error) => void;
  /** Check retirement after waits, before reservation. */
  refuseLaunch?: () => void;
  /** Usage belongs to this paid attempt even when fetch or body completion misses the deadline. */
  onEnvelope?: (envelope: unknown, attempt: T) => void;
  /** W1-T10856: sees every response's headers (success or failure) before its status is handled. */
  observeHeaders?: (headers: Headers) => void;
  /** The deadline or an abort ended this reserved attempt before fetch was called, so nothing was sent. */
  unsent?: (attempt: T, error: unknown) => void;
}): Promise<{ envelope: unknown; attempt: T }> {
  const { args } = input;
  const timeoutMs = args.requestTimeoutMs ?? OPENWEIGHT_REQUEST_TIMEOUT_MS;
  const clock = args.clock ?? systemClock;
  const expires = clock.now() + timeoutMs;
  const controller = new AbortController();
  const relay = (): void => controller.abort(args.signal?.reason);
  if (args.signal?.aborted) relay();
  else args.signal?.addEventListener("abort", relay, { once: true });
  const timeout = (): void => controller.abort(new OpenWeightRequestTimeoutError(timeoutMs, input.deployment));
  const checkActive = (): void => {
    if (clock.now() >= expires) timeout();
    controller.signal.throwIfAborted();
  };
  const timer = setTimeout(timeout, timeoutMs);
  let current: T | undefined, dispatched = false;
  try {
    for (;;) {
      checkActive();
      if (runtimeInstanceRegistryPrivateFile() !== undefined) await assertInstanceRegistryRuntimeCurrent();
      const refuseLaunch = current === undefined ? input.refuseLaunch : undefined;
      refuseLaunch?.();
      const attempt = input.next(checkActive);
      current = attempt;
      dispatched = false;
      checkActive();
      try {
        const response = await cashAbortable(controller.signal, () => {
          checkActive();
          refuseLaunch?.();
          dispatched = true;
          return (args.fetchImpl ?? fetch)(input.endpoint, {
            method: "POST", headers: input.headers, body: input.body, signal: controller.signal,
          });
        }, async late => {
          if (late.ok) input.onEnvelope?.(await late.json(), attempt);
        });
        try { input.observeHeaders?.(response.headers); }
        catch (error) {
          // Unreadable headers teach nothing; a failing response reports them itself in `cashHttpFailure`.
          console.error(JSON.stringify({ event: "cash.capacity.headers_unreadable", reason: error instanceof Error ? error.name : "unknown" }));
        }
        if (response.status === 404 || response.status === 410) throw new OpenWeightDeploymentNotFoundError(input.deployment, response.status);
        if (!response.ok) {
          try {
            const failure = await cashHttpFailure(response, input.source, controller.signal);
            checkActive();
            // AN OVERSIZED 429 IS NOT TRANSIENT: the same sum the fit gate uses, against the limit this response named.
            if (failure instanceof CashHttpFailure && failure.status === 429 && failure.limitTokens !== undefined) {
              const output = input.outputTokenCeiling ?? OPENWEIGHT_MAX_COMPLETION_TOKENS;
              const need = openWeightEstimatedTokens(Buffer.byteLength(input.body, "utf8")) + output;
              if (need > failure.limitTokens) throw new CashCapacityShortfallFailure(input.source, need - output, failure.limitTokens);
            }
            throw failure;
          } finally {
            // The bounded reader releases its lock first; unread or oversized tails are never retained.
            try { void response.body?.cancel().catch(() => {
              console.error(JSON.stringify({ event: "cash.error_body_cancel_failed", status: response.status }));
            }); } catch {
              console.error(JSON.stringify({ event: "cash.error_body_cancel_failed", status: response.status }));
            }
          }
        }
        const envelope = await cashAbortable(controller.signal, () => response.json(),
          late => input.onEnvelope?.(late, attempt));
        input.onEnvelope?.(envelope, attempt);
        checkActive();
        args.streamObserver?.({ kind: "working", tsMs: (args.clock ?? systemClock).now() });
        return { envelope, attempt };
      } catch (error) {
        if (!(error instanceof CashHttpFailure) || error.status !== 429 ||
            error.retryAfterMs === undefined || error.retryAfterMs <= 0 ||
            error.retryAfterMs >= expires - clock.now() || !input.canContinue()) throw error;
        input.chargeFailure(error);
        checkActive();
        if (error.retryAfterMs >= expires - clock.now()) throw error;
        await abortableDelay(error.retryAfterMs, undefined, { signal: controller.signal });
      }
    }
  } catch (error) {
    if (current !== undefined && !dispatched) input.unsent?.(current, error);
    throw error;
  } finally {
    clearTimeout(timer);
    args.signal?.removeEventListener("abort", relay);
  }
}

/** How long a 404 or 410 keeps a deployment out of selection before one request asks again. */
export const OPENWEIGHT_ABSENT_TTL_MS = 30 * 60_000;

/**
 * W1-T12420: the surface a request uses on one model id. `text` is a Responses or chat reply with
 * output text (every worker path). `decisions` is a reply that gives a probability for each
 * declared option and no text (lib/decision-model.ts). One deployment name can serve both, so
 * state and figures are keyed by the model id AND its surface (docs/model-routing.md "Model surfaces").
 */
export type ModelSurface = "text" | "decisions";
export const MODEL_SURFACES: readonly ModelSurface[] = ["text", "decisions"];

/** Where a 404 or 410 is recorded: a surface and, for a caller with its own endpoint, that endpoint and path. */
export interface OpenWeightAbsenceScope { surface?: ModelSurface; route?: string }

/**
 * THE ONE KEY of the absence mark. A 404 on one surface never marks the other surface absent. The
 * text surface with no route keys by the deployment name alone, so every worker path reads and
 * writes the same entry it did before surfaces existed.
 */
export function openWeightAbsenceKey(deployment: string, surface: ModelSurface, route?: string): string {
  if (surface === "text" && route === undefined) return deployment;
  return JSON.stringify([deployment, surface, route ?? null]);
}

const openWeightAbsentUntil = new Map<string, number>();

/** Record a definitive 404 or 410. Nothing else changes the reading; a timeout or any other failure leaves it.
 *  A caller that names no surface marks the text surface. */
export function markOpenWeightDeploymentAbsent(deployment: string, nowMs = systemClock.now(), scope: OpenWeightAbsenceScope = {}): void {
  openWeightAbsentUntil.set(openWeightAbsenceKey(deployment, scope.surface ?? "text", scope.route), nowMs + OPENWEIGHT_ABSENT_TTL_MS);
}

/** A caller that names no surface reads the text surface. */
export function openWeightDeploymentKnownAbsent(deployment: string, nowMs = systemClock.now(), scope: OpenWeightAbsenceScope = {}): boolean {
  const until = openWeightAbsentUntil.get(openWeightAbsenceKey(deployment, scope.surface ?? "text", scope.route));
  return until !== undefined && nowMs < until;
}

export function clearOpenWeightAbsence(): void {
  openWeightAbsentUntil.clear();
}

/** The transport fields {@link cashRequestJson} reads; a worker passes its whole spawn args. */
type CashTransportOptions = Pick<OpenWeightSpawnArgs, "requestTimeoutMs" | "clock" | "signal" | "fetchImpl" | "streamObserver">;

export type CashRequestOutcome =
  | { ok: true; envelope: unknown; servedModel: string | undefined; latencyMs: number;
    reservedUsd: number; settledUsd: number; heldUsd: number }
  | { ok: false; reason: "budget-refused" | "deployment-absent" | "not-ready" | "timeout" | "aborted" | "http" | "transport";
    detail: string; latencyMs: number; reservedUsd: number; settledUsd: number; heldUsd: number; status?: number };

/**
 * W1-T12413: ONE paid cash request for a caller that is not a worker. The same core as a worker
 * turn: reserve before transport (normal cap only), deadline and abort, 429 retry inside the
 * deadline, 404/410 absent mark, instance-registry check, late-receipt settlement. A refusal or a
 * failure is a result, never a throw.
 */
export async function sendCashRequest(config: Config, input: CashTransportOptions & {
  deployment: string; path: string; body: string; source: string;
  outputTokenCeiling: number; env?: NodeJS.ProcessEnv;
  /** W1-T12416: a caller that resolved its own endpoint and key, its own price row and its own
   *  reading of the reply's usage. Its 404 marks only this endpoint and path absent. */
  target?: { endpoint: string; key: string }; price?: OpenWeightPrice;
  usageUsd?: (envelope: unknown) => number | undefined;
  /** W1-T12420: the model surface this request uses; its 404 marks and its check read only that
   *  surface. A caller that names none uses `text`. */
  surface?: ModelSurface;
}): Promise<CashRequestOutcome> {
  const clock = input.clock ?? systemClock;
  const startedAt = clock.now();
  let reservedUsd = 0, settledUsd = 0, heldUsd = 0;
  let pending: CashBudgetAttempt | undefined;
  const failed = (reason: Extract<CashRequestOutcome, { ok: false }>["reason"], detail: string, status?: number): CashRequestOutcome =>
    ({ ok: false, reason, detail, latencyMs: clock.now() - startedAt, reservedUsd, settledUsd, heldUsd, ...(status === undefined ? {} : { status }) });
  if (isFoundryClaudeDeployment(input.deployment)) return failed("not-ready", "a Foundry Claude deployment has its own adapter");
  const absence: OpenWeightAbsenceScope = { surface: input.surface ?? "text",
    ...(input.target ? { route: `${input.target.endpoint} ${input.path}` } : {}) };
  if (openWeightDeploymentKnownAbsent(input.deployment, clock.now(), absence)) return failed("deployment-absent", `${input.deployment} answered 404 or 410 inside ${OPENWEIGHT_ABSENT_TTL_MS}ms`);
  const target = input.target ? { ok: true as const, ...input.target } : cashDeploymentTarget(config, input.deployment, input.env ?? process.env);
  if (!target.ok) return failed("not-ready", target.reason === "no-endpoint" ? "no cash endpoint" : `${target.keyEnv} is not set`);
  const base = URL.parse(target.endpoint.endsWith("/") ? target.endpoint : `${target.endpoint}/`);
  if (base === null) return failed("not-ready", "cash endpoint must be a valid URL");
  if (base.protocol !== "https:") return failed("not-ready", "cash endpoint must use https");
  if (/^[a-z][a-z0-9+.-]*:/i.test(input.path) || /^[\/\\]/.test(input.path) || /[\u0000-\u0020\u007f\\]/.test(input.path))
    return failed("not-ready", "cash path must be relative to the deployment endpoint");
  const resolved = new URL(input.path, base);
  if (resolved.protocol !== "https:" || resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname))
    return failed("not-ready", "cash path must stay under the deployment endpoint");
  const endpoint = resolved.toString();
  let azureOpenAi429Unbilled = false;
  const prefix = `${input.source}-${startedAt}-${randomUUID()}`;
  const requestBodyBytes = Buffer.byteLength(input.body, "utf8");
  const usageUsd = input.usageUsd ?? ((envelope: unknown): number | undefined => {
    const usage = (envelope as { usage?: { input_tokens?: unknown } } | null)?.usage;
    const responses = usage !== undefined && usage !== null && Object.hasOwn(usage, "input_tokens");
    return openWeightReceiptUsd(openWeightEnvelopeUsage(envelope, responses), input.deployment, responses);
  });
  const settle = (attempt: CashBudgetAttempt, evidence: Omit<CashAccountingEvidence, "identity">): void => {
    const recorded = attempt.receipt ?? settleOpenWeightBudget(config, { requestId: attempt.requestId, identity: attempt.identity, atIso: attempt.atIso, ...evidence });
    const charged = recorded?.settledUsd ?? attempt.reservation.reservedUsd;
    settledUsd += charged;
    if (recorded?.settledUsd == null) heldUsd += attempt.reservation.reservedUsd;
  };
  let attempts = 0;
  try {
    azureOpenAi429Unbilled = unbilledAzureOpenAi429Policy(input.deployment, endpoint, input.price);
    const normalCapUsd = typeof config.dailyCapUsd === "object" ? config.dailyCapUsd?.normal : config.dailyCapUsd;
    if (normalCapUsd === 0) return failed("budget-refused", "dailyCapUsd normal cap is zero");
    const { envelope } = await cashRequestJson<CashBudgetAttempt>({
      args: input, deployment: input.deployment, source: input.source, endpoint, body: input.body,
      outputTokenCeiling: input.outputTokenCeiling,
      headers: { "content-type": "application/json", "api-key": target.key },
      onEnvelope: (envelope, attempt) => {
        const actualUsd = usageUsd(envelope);
        if (actualUsd !== undefined && actualUsd <= attempt.reservation.reservedUsd && attempt.receipt === undefined)
          attempt.receipt = settleOpenWeightBudget(config, { requestId: attempt.requestId, identity: attempt.identity, actualUsd, atIso: attempt.atIso,
            tokens: cashEnvelopeTokens(envelope) });
      },
      canContinue: () => attempts < 2,
      unsent: (attempt, error) => {
        if (attempt !== pending) return;
        settle(attempt, { actualUsd: 0, unbilled: true, reason: `not sent: ${error instanceof Error ? error.message : String(error)}` });
        pending = undefined;
      },
      chargeFailure: (error) => {
        settle(pending!, { ...(unbilledCashRefusal(error, azureOpenAi429Unbilled) ? { actualUsd: 0, unbilled: true } : {}), reason: error.message });
        pending = undefined;
      },
      next: (checkActive) => {
        checkActive();
        const requestId = `${prefix}-${++attempts}`;
        const identity: CashRequestIdentity = { requestId, attemptId: prefix, provider: "cash", deployment: input.deployment, endpoint: cashEndpointIdentity(endpoint) };
        const atIso = clock.iso();
        // Normal posture. Only a decision request gets the real cap pair, so its share can use the
        // squeeze-day cap when that cap is in force today (W1-T14846); every other caller is held to the
        // normal figure alone and never reads the squeezed one (W1-T12413 criterion 3).
        const reserveConfig = input.source === DECISION_MODEL_CASH_SOURCE ? config : { ...config, dailyCapUsd: normalCapUsd };
        const reservation = reserveOpenWeightBudget(reserveConfig, { requestId, identity, deployment: input.deployment,
          requestBodyBytes, atIso, outputTokenCeiling: input.outputTokenCeiling, source: input.source, ...(input.price ? { price: input.price } : {}) });
        reservedUsd += reservation.reservedUsd;
        pending = { requestId, identity, atIso, reservation };
        return pending;
      },
    });
    const attempt = pending!;
    pending = undefined;
    settle(attempt, attempt.receipt ? {}
      : { reason: usageUsd(envelope) === undefined ? "usage unavailable" : "usage exceeded its conservative reservation" });
    return { ok: true, envelope, servedModel: cashResponseModel((envelope as { model?: unknown } | null)?.model),
      latencyMs: clock.now() - startedAt, reservedUsd, settledUsd, heldUsd };
  } catch (error) {
    const absent = error instanceof OpenWeightDeploymentNotFoundError ? error : undefined;
    if (absent) markOpenWeightDeploymentAbsent(input.deployment, clock.now(), absence);
    const detail = error instanceof Error ? error.message : String(error);
    if (pending) settle(pending, { ...(unbilledCashRefusal(error, azureOpenAi429Unbilled) ? { actualUsd: 0, unbilled: true } : {}), reason: detail });
    if (error instanceof OpenWeightUnpricedDeploymentError) return failed("not-ready", detail);
    if (error instanceof OpenWeightAllowanceExhaustedError) return failed("budget-refused", detail);
    if (absent) return failed("deployment-absent", detail, absent.status);
    if (error instanceof OpenWeightRequestTimeoutError) return failed("timeout", detail);
    if (input.signal?.aborted) return failed("aborted", detail);
    if (error instanceof CashHttpFailure) return failed("http", detail, error.status);
    return failed("transport", detail);
  }
}

/** READY = priced, shaped and context-sized, and not known absent. A successor can lead a ladder row
 *  before any of that is true; until it is, selection passes over it as if it were not listed.
 *  W1-T12420: readiness is a reading of the text surface, the one every worker and cash row uses, so
 *  a 404 on the decisions surface of the same deployment name never takes it out of selection. */
export function openWeightDeploymentReady(deployment: string, nowMs = systemClock.now()): boolean {
  return (
    Object.prototype.hasOwnProperty.call(OPENWEIGHT_PRICES, deployment) &&
    Object.prototype.hasOwnProperty.call(OPENWEIGHT_TEMPERATURE, deployment) &&
    Object.prototype.hasOwnProperty.call(OPENWEIGHT_CONTEXT_WINDOWS, deployment) &&
    !openWeightDeploymentKnownAbsent(deployment, nowMs, { surface: "text" })
  );
}

/** Successors listed in the cash ladder ahead of their deployment and price (W1-T4079). The one
 *  exemption from "every listed deployment is priced, shaped and bounded"; selection passes over them
 *  until {@link openWeightDeploymentReady}. Remove an id once its rows exist. */
export const OPENWEIGHT_AWAITING_READINESS: ReadonlySet<string> = new Set();

/** Raised INSTEAD of pricing a deployment by a neighbour's row. Thrown before the transport, so a
 *  caller seeing it knows no paid request was made against an unknown price. */
export class OpenWeightUnpricedDeploymentError extends RmdError {
  readonly deployment: string;
  constructor(deployment: string) {
    // Kind "usage", the discriminant every refusal-of-a-call in this file carries.
    super(
      "usage",
      1,
      `openweight deployment ${JSON.stringify(deployment)} has no price row: refusing to spend against an unknown rate. ` +
        `Priced deployments: ${Object.keys(OPENWEIGHT_PRICES).sort().join(", ")}`,
      { deployment, priced: Object.keys(OPENWEIGHT_PRICES).sort() },
    );
    this.name = "OpenWeightUnpricedDeploymentError";
    this.deployment = deployment;
  }
}

/** The one lookup. Every consumer of a price — the ledger's cost, the cap's reservation, its
 *  settlement — resolves through here, so none of them can quietly disagree about what a
 *  deployment costs. An absent row FAILS CLOSED; it never falls back to another row. */
export function openWeightPriceFor(deployment: string): OpenWeightPrice {
  const row = isFoundryClaudeDeployment(deployment) ? FOUNDRY_CLAUDE_PRICES[deployment] : OPENWEIGHT_PRICES[deployment];
  if (row === undefined) throw new OpenWeightUnpricedDeploymentError(deployment);
  return row;
}

/** Dollars for one request's measured usage, at that deployment's own rate. */
export function openWeightUsageUsd(deployment: string, promptTokens: number, completionTokens: number, cacheReadTokens = 0, cacheCreationTokens = 0): number {
  const price = openWeightPriceFor(deployment);
  const rate = price.longContext && promptTokens > price.longContext.thresholdInputTokens ? price.longContext : price;
  const cached = Math.min(promptTokens, Math.max(0, cacheReadTokens));
  const written = Math.min(promptTokens - cached, Math.max(0, cacheCreationTokens));
  return ((promptTokens - cached - written) * rate.inputUsdPerMillion +
    cached * (rate.cachedInputUsdPerMillion ?? rate.inputUsdPerMillion) +
    written * (rate.cacheWriteUsdPerMillion ?? rate.inputUsdPerMillion) +
    completionTokens * rate.outputUsdPerMillion) / 1_000_000;
}

/** W1-T5629: subscription tokens at the routed model's published BASE rate, never billed.
 * `notional_cost_usd` carries this; `costUsd` stays 0 for budgets/caps. Session totals cannot
 * select a per-request long-context tier. Input includes cache reads; unpriced models return
 * `undefined`, never 0 (see {@link CODEX_NOTIONAL_PRICES}). */
export function codexNotionalCostUsd(model: string, tokens: { input: number; output: number; cacheRead: number }): number | undefined {
  if (!Object.hasOwn(CODEX_NOTIONAL_PRICES, model)) return undefined;
  const price = CODEX_NOTIONAL_PRICES[model];
  const cached = Math.min(tokens.input, tokens.cacheRead);
  return ((tokens.input - cached) * price.inputUsdPerMillion +
    cached * (price.cachedInputUsdPerMillion ?? price.inputUsdPerMillion) +
    tokens.output * price.outputUsdPerMillion) / 1_000_000;
}

/** The allowance file. A fleet override must point at the same pre-migrated host mount in every cash instance. */
export const OPENWEIGHT_ALLOWANCE_FILENAME = "openweight-allowance.json";
export function sharedCashAllowancePath(config: Config): string | undefined {
  const path = config.workerProviders?.fleetCashAllowancePath;
  if (path !== undefined && (!isAbsolute(path) || !path.endsWith(".json"))) {
    throw new Error("shared cash allowance path must be an absolute JSON file path");
  }
  return path;
}
export function openWeightAllowancePath(config: Config): string {
  return sharedCashAllowancePath(config) ?? join(config.root, "state", OPENWEIGHT_ALLOWANCE_FILENAME);
}

/** UTC calendar day from {@link Clock}.iso(), independent of host timezone.
 * Avoid raw date construction: test/clock-signature-census.test.ts counts even comment text. */
export function openWeightUtcDay(atIso: string): string {
  const day = atIso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(`openweight allowance needs an ISO-8601 instant to derive its UTC day, got ${JSON.stringify(atIso)}`);
  }
  return day;
}

/** One day's committed allowance. Unknown requests count at their full reservation.
 */
export interface OpenWeightAllowanceState {
  utcDay: string;
  fleetCapUsd?: number;
  reservations: Record<string, AllowanceReservation>;
  /** W1-T14846: settled decision-model dollars per UTC day, the trailing days the share is measured from. */
  decisionDailyUsd?: Record<string, number>;
  /** W1-T20107: each day's paid requests per deployment. It outlives the day's reset, so the next day's invoice check can read it. */
  cashDaily?: Record<string, Record<string, CashDayTotal>>;
}

/** One deployment's paid requests of one UTC day. */
export interface CashDayTotal {
  /** Settled and billed requests whose tokens are known. */
  requests: number;
  /** Settled and billed requests whose tokens were not given, so `tokens` is short of them. */
  unmetered: number;
  /** Requests still held at their reservation: Azure may have billed them, and nothing says for how much. */
  held: number;
  tokens: CashRequestTokens & { longContext?: CashRequestTokens };
}

/** Records the requester and posture for daily allowance accounting. */
export type AllowanceReservation = CashReservation & { source?: string; squeezed?: boolean };

/** The `source` that marks a fixed-option decision request (lib/decision-model.ts). */
export const DECISION_MODEL_CASH_SOURCE = "decision-model";
/** Measured decision-share parameters. */
export const DECISION_SHARE_DEFAULT_USD = 0.05;
export const DECISION_SHARE_MULTIPLE = 3;
export const DECISION_SHARE_WINDOW_DAYS = 14;
/** PRIMARY CONTROL: caps the measured decision share at one tenth of the normal cash allowance. */
export const DECISION_SHARE_MAX_FRACTION_OF_NORMAL_CAP = 0.1;

/** The UTC day `days` before `day`. */
function utcDayBefore(day: string, days: number): string {
  return openWeightUtcDay(fixedClock(Date.parse(`${day}T00:00:00.000Z`) - days * 24 * 60 * 60 * 1000).iso());
}

/** Today's share is 3 x the trailing 14-day peak, defaulting to $0.05 and capped at 10% of normal. */
export function decisionShareUsd(state: OpenWeightAllowanceState, normalCapUsd: number): number {
  const oldest = utcDayBefore(state.utcDay, DECISION_SHARE_WINDOW_DAYS);
  const days = Object.entries(state.decisionDailyUsd ?? {}).filter(([day]) => day >= oldest && day < state.utcDay);
  const measured = days.length === 0 ? DECISION_SHARE_DEFAULT_USD
    : DECISION_SHARE_MULTIPLE * Math.max(...days.map(([, usd]) => usd));
  return Math.min(measured, DECISION_SHARE_MAX_FRACTION_OF_NORMAL_CAP * normalCapUsd);
}

function decisionReservations(state: OpenWeightAllowanceState): OpenWeightAllowanceState {
  return { utcDay: state.utcDay, reservations: Object.fromEntries(Object.entries(state.reservations)
    .filter(([, row]) => row.source === DECISION_MODEL_CASH_SOURCE)) };
}

/** Today's decision share, what decision requests have committed against it, and the part still unused. */
export function decisionShareReading(state: OpenWeightAllowanceState, normalCapUsd: number): { shareUsd: number; committedUsd: number; unusedUsd: number } {
  const shareUsd = decisionShareUsd(state, normalCapUsd);
  const committedUsd = openWeightCommittedUsd(decisionReservations(state));
  return { shareUsd, committedUsd, unusedUsd: Math.max(0, shareUsd - committedUsd) };
}

/** Committed spend = the settled figure where one was read back, the conservative reservation
 *  everywhere else. Never the optimistic sum of settlements alone. */
export function openWeightCommittedUsd(state: OpenWeightAllowanceState): number {
  return Object.values(state.reservations).reduce((total, row) => total + (row.settledUsd ?? row.reservedUsd), 0);
}

/** Reserve before sending: serialized UTF-8 bytes overestimate input tokens; output is bounded
 * by {@link OPENWEIGHT_MAX_COMPLETION_TOKENS}. Over-reservation is safe; settlement corrects it. */
export function openWeightReservationUsd(
  deployment: string,
  requestBodyBytes: number,
  extraInputTokens = 0,
  outputTokenCeiling = OPENWEIGHT_MAX_COMPLETION_TOKENS,
  price: OpenWeightPrice = openWeightPriceFor(deployment),
): number {
  // `extraInputTokens` is input the request BODY does not contain, and it exists because the
  // byte-bound argument above holds only while the body is the whole input. A server-side tool —
  // `web_search` is the first — makes the provider fetch pages we never sent and bill them as
  // input, so a caller that turns one on MUST declare a ceiling for what it may retrieve or the
  // reservation silently stops being an upper bound. W1-T3558.
  const inputTokenCeiling = requestBodyBytes + Math.max(0, extraInputTokens);
  const rate = price.longContext && inputTokenCeiling > price.longContext.thresholdInputTokens ? price.longContext : price;
  return (inputTokenCeiling * (rate.reservationInputUsdPerMillion ?? price.reservationInputUsdPerMillion ?? rate.inputUsdPerMillion) + outputTokenCeiling * rate.outputUsdPerMillion) / 1_000_000;
}

/** One worker's previous cash request: the body it sent and the usage the provider reported for it. */
interface CashTurnPredecessor { body: string; inputTokens: number; outputTokens: number }

/** W1-T10385: a later turn's input ceiling in tokens: what the provider measured for the previous turn, plus one token
 *  per byte this body adds to it. Undefined, so the whole body is priced, unless this body is the previous one with
 *  messages appended: a trimmed or rewritten history was never measured. */
function cashLaterTurnInputTokens(body: string, previous: CashTurnPredecessor | undefined): number | undefined {
  // A zero input count for a request that had a body measures nothing.
  if (previous === undefined || previous.inputTokens === 0 || body.length < previous.body.length) return undefined;
  let shared = 0;
  while (shared < previous.body.length && body[shared] === previous.body[shared]) shared++;
  // An append first differs where the previous message list closed (`]`) and this one goes on (`,`).
  if (previous.body[shared] !== "]" || body[shared] !== "," || !body.endsWith(previous.body.slice(shared))) return undefined;
  return previous.inputTokens + previous.outputTokens + Buffer.byteLength(body, "utf8") - Buffer.byteLength(previous.body, "utf8");
}

/** Raised INSTEAD of sending a paid request. It is thrown before the transport, never after, so a
 *  caller that sees it knows no money was spent on the refused REQUEST; earlier turns of the same
 *  attempt may already have been paid and settled (W1-T13672: 2026-11-18 08:03Z, gpt-6-luna settled
 *  $3.4473 before its next turn was refused). */
export class OpenWeightAllowanceExhaustedError extends RmdError {
  readonly committedUsd: number;
  readonly capUsd: number;
  readonly wantUsd: number;
  readonly resetAt: string;
  /** W1-T10384: which limit refused. `fleet` is the shared dailyCapUsd; `foundry-claude` is the
   *  Foundry Claude sub-cap, which binds below the fleet cap and is the one a Luna rung can outlive. */
  readonly limit: CashAllowanceLimitName;
  readonly squeezed: boolean;
  constructor(detail: { committedUsd: number; capUsd: number; wantUsd: number; utcDay: string; limit?: CashAllowanceLimitName; squeezed?: boolean }) {
    const limit = detail.limit ?? "fleet";
    const posture = detail.squeezed === true ? "squeezed" : "normal";
    const bound = limit === "foundry-claude"
      ? `foundry-claude cap (FOUNDRY_CLAUDE_DAILY_CAP_USD.${posture}, ${posture} posture)`
      : limit === "decision-share"
        ? `decision-share limit (dailyCapUsd less the decision requests' unused share, ${posture} posture)`
        : `dailyCapUsd (fleet limit, ${posture} posture)`;
    // Kind "usage", as `GhReadCadenceRefusal` carries: a LIMIT refusing a well-formed call. The shared
    // envelope keeps the direct-subclass ratchet in `test/error-subclass-census.test.ts` unraised.
    super(
      "usage",
      1,
      `openweight daily allowance exhausted for ${detail.utcDay}: committed $${detail.committedUsd.toFixed(6)} + ` +
        `$${detail.wantUsd.toFixed(6)} would exceed the $${detail.capUsd.toFixed(2)} ${bound}`,
      { committedUsd: detail.committedUsd, capUsd: detail.capUsd, wantUsd: detail.wantUsd, utcDay: detail.utcDay, limit, posture },
    );
    this.name = "OpenWeightAllowanceExhaustedError";
    this.committedUsd = detail.committedUsd;
    this.capUsd = detail.capUsd;
    this.wantUsd = detail.wantUsd;
    this.resetAt = openWeightAllowanceReset(detail.utcDay);
    this.limit = limit;
    this.squeezed = detail.squeezed === true;
  }
}

/** The limits a cash reservation is checked against. W1-T14846 added `decision-share`: the slice of
 *  the cap kept for fixed-option decision requests, which other traffic may not spend. */
export type CashAllowanceLimitName = "fleet" | "foundry-claude" | "decision-share";

function openWeightAllowanceReset(day: string): string {
  return fixedClock(Date.parse(`${day}T00:00:00.000Z`) + 24 * 60 * 60 * 1000).iso();
}

function parseOpenWeightAllowance(snapshot: string | undefined, path: string, utcDay: string, requireFleetCap: boolean, preserveDay = false): OpenWeightAllowanceState {
  if (snapshot === undefined) {
    if (requireFleetCap) throw new Error(`shared cash allowance is missing at ${path}; refusing to reset unknown fleet spend`);
    return { utcDay, reservations: {} };
  }
  let parsed: Partial<OpenWeightAllowanceState>;
  try { parsed = JSON.parse(snapshot) as Partial<OpenWeightAllowanceState>; }
  catch (error) {
    throw new Error(`openweight allowance file is unreadable at ${path}; refusing to spend against an unknown committed total (${error instanceof Error ? error.message : String(error)})`);
  }
  if (parsed === null || typeof parsed !== "object" || typeof parsed.utcDay !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(parsed.utcDay) ||
      parsed.reservations === null || typeof parsed.reservations !== "object" || Array.isArray(parsed.reservations)) {
    throw new Error(`openweight allowance file at ${path} has no readable utcDay/reservations; refusing to spend against an unknown committed total`);
  }
  if (requireFleetCap && (!Number.isFinite(parsed.fleetCapUsd) || (parsed.fleetCapUsd ?? 0) <= 0))
    throw new Error(`shared cash allowance at ${path} has no valid fleet cap; refusing paid spend`);
  for (const [id, row] of Object.entries(parsed.reservations)) {
    if (!id || row === null || typeof row !== "object" || !Number.isFinite(row.reservedUsd) || row.reservedUsd < 0 ||
        (row.settledUsd !== null && (!Number.isFinite(row.settledUsd) || row.settledUsd < 0 || row.settledUsd > row.reservedUsd)) ||
        (row.deployment !== undefined && typeof row.deployment !== "string") ||
        (row.identity !== undefined && (!validCashIdentity(row.identity) || row.identity.requestId !== id || row.identity.deployment !== row.deployment)) ||
        (row.accountingState !== undefined && row.identity === undefined)) {
      throw new Error(`openweight allowance file at ${path} has an unreadable reservation ${id}; refusing to spend against an unknown committed total`);
    }
  }
  if (requireFleetCap && parsed.utcDay > utcDay && !preserveDay)
    throw new Error(`shared cash allowance is already on ${parsed.utcDay}; refusing an older ${utcDay} request`);
  const day = preserveDay ? parsed.utcDay : utcDay;
  const decisionDailyUsd = keptDecisionDays(parsed.decisionDailyUsd, day);
  // The reset below empties the finished day's rows, so its totals are folded here, once, from all of them.
  const cashDaily = { ...keptCashDays(parsed.cashDaily, day),
    ...(parsed.utcDay < day ? { [parsed.utcDay]: cashDayTotals(parsed.reservations) } : {}) };
  return { utcDay: day, fleetCapUsd: parsed.fleetCapUsd,
    reservations: preserveDay || parsed.utcDay === utcDay ? parsed.reservations : {},
    ...(decisionDailyUsd === undefined ? {} : { decisionDailyUsd }), ...(Object.keys(cashDaily).length === 0 ? {} : { cashDaily }) };
}

const CASH_TOKEN_KEYS = ["input", "output", "cacheRead", "cacheCreation"] as const;

/** Keep the readable totals of the days {@link keptDecisionDays} keeps. An unreadable day is dropped, never guessed: the
 *  invoice check then uses that day's receipts. */
function keptCashDays(days: unknown, utcDay: string): OpenWeightAllowanceState["cashDaily"] {
  if (days === undefined || days === null || typeof days !== "object" || Array.isArray(days)) return undefined;
  const oldest = utcDayBefore(utcDay, DECISION_SHARE_WINDOW_DAYS);
  const tokens = (value: unknown): boolean => value !== null && typeof value === "object" &&
    CASH_TOKEN_KEYS.every((key) => validFoundryTokenCount((value as Record<string, unknown>)[key]));
  const readable = (value: unknown): boolean => {
    const total = value as Partial<CashDayTotal> | null;
    return total !== null && typeof total === "object" && [total.requests, total.unmetered, total.held].every(validFoundryTokenCount) &&
      tokens(total.tokens) && (total.tokens!.longContext === undefined || tokens(total.tokens!.longContext));
  };
  const kept = Object.entries(days).filter(([day, totals]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= oldest && day <= utcDay &&
    totals !== null && typeof totals === "object" && !Array.isArray(totals) && Object.values(totals as object).every(readable));
  return kept.length === 0 ? undefined : Object.fromEntries(kept) as OpenWeightAllowanceState["cashDaily"];
}

/** W1-T20107: the paid requests of one day's reservations, per deployment. Folded from the rows, so a settlement is
 *  counted once, and one that an instance on older code recorded shows as `unmetered`. A request sent to
 *  Anthropic's own API is left out: it is on another bill. */
export function cashDayTotals(reservations: OpenWeightAllowanceState["reservations"]): Record<string, CashDayTotal> {
  const totals: Record<string, CashDayTotal> = {};
  const tallies: Record<string, ReturnType<typeof longContextTally>> = {};
  for (const row of Object.values(reservations)) {
    if (row.deployment === undefined || row.accountingState === "known-unbilled") continue;
    if (row.identity && URL.parse(row.identity.endpoint)?.hostname === MODEL_HOST_DEFAULT) continue;
    if (!Object.hasOwn(totals, row.deployment)) {
      const tally = tallies[row.deployment] = longContextTally(row.deployment);
      totals[row.deployment] = { requests: 0, unmetered: 0, held: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, ...(tally ? { longContext: tally.tokens } : {}) } };
    }
    const total = totals[row.deployment]!;
    if (row.settledUsd === null) { total.held++; continue; }
    if (!row.tokens) { total.unmetered++; continue; }
    total.requests++;
    for (const key of CASH_TOKEN_KEYS) total.tokens[key] += row.tokens[key];
    tallies[row.deployment]?.add(row.tokens);
  }
  return totals;
}

/** One past day's totals, or undefined when there is no allowance file or it holds none for that day. */
export async function readCashDayTotals(config: Config, day: string): Promise<Record<string, CashDayTotal> | undefined> {
  const path = openWeightAllowancePath(config);
  let snapshot: string;
  try { snapshot = await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // Read as the first request of the next day would, so a day that no request has followed yet is folded too.
  return parseOpenWeightAllowance(snapshot, path, utcDayBefore(day, -1), false).cashDaily?.[day];
}

/** Keep valid daily summaries in the measurement window. */
function keptDecisionDays(summary: unknown, utcDay: string): Record<string, number> | undefined {
  if (summary === undefined || summary === null || typeof summary !== "object" || Array.isArray(summary)) return undefined;
  const oldest = utcDayBefore(utcDay, DECISION_SHARE_WINDOW_DAYS);
  const kept = Object.fromEntries(Object.entries(summary as Record<string, unknown>).filter(([day, usd]) =>
    /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= oldest && day <= utcDay && typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) as Record<string, number>;
  return Object.keys(kept).length === 0 ? undefined : kept;
}

function configuredCashCap(config: Config, squeezed?: boolean): number {
  const cap = effectiveCashCapUsd(config.dailyCapUsd, { squeezed });
  if (cap === undefined || !Number.isFinite(cap) || cap <= 0) throw new Error("cash provider requires a dailyCapUsd before any paid request");
  return cap;
}

/** Caps needed to size the share and enforce the largest cap active today. */
interface CashCaps { postureUsd: number; normalUsd: number; squeezedUsd: () => number }

function configuredCashCaps(config: Config, squeezed?: boolean): CashCaps {
  const postureUsd = configuredCashCap(config, squeezed);
  // An unusable normal cap yields a zero share in squeeze-only setups.
  const readCap = (posture: boolean): number => {
    const cap = effectiveCashCapUsd(config.dailyCapUsd, { squeezed: posture });
    return cap !== undefined && Number.isFinite(cap) && cap > 0 ? cap : 0;
  };
  // Read the squeeze-day cap lazily for decision requests.
  return { postureUsd, normalUsd: squeezed === true ? readCap(false) : postureUsd,
    squeezedUsd: () => squeezed === true ? postureUsd : Math.max(readCap(true), postureUsd) };
}

type CashAllowanceLimit = { committedUsd: number; capUsd: number; limit: CashAllowanceLimitName };

/** Limits a request must fit, including the decision-model share when applicable. */
function cashAllowanceLimits(state: OpenWeightAllowanceState, caps: CashCaps, deployment: string, squeezed?: boolean,
  source?: string): CashAllowanceLimit[] {
  const fleetCapUsd = state.fleetCapUsd ?? Infinity;
  const committedUsd = openWeightCommittedUsd(state);
  const share = decisionShareReading(state, caps.normalUsd);
  // Any squeezed reservation puts the day under its squeeze cap.
  const squeezeToday = Object.values(state.reservations).some(row => row.squeezed === true);
  if (source === DECISION_MODEL_CASH_SOURCE) {
    // Decision requests may use the largest cap active today.
    const dayCapUsd = Math.min(Math.max(caps.postureUsd, squeezeToday ? caps.squeezedUsd() : caps.normalUsd), fleetCapUsd);
    return [
      { committedUsd: share.committedUsd, capUsd: share.shareUsd, limit: "decision-share" },
      { committedUsd, capUsd: dayCapUsd, limit: "fleet" },
    ];
  }
  const postureCapUsd = Math.min(caps.postureUsd, fleetCapUsd);
  const limits: CashAllowanceLimit[] = [{ committedUsd, capUsd: postureCapUsd, limit: "fleet" }];
  // Hold unused share from other traffic only on squeeze days.
  if (squeezeToday) limits.push({ committedUsd, capUsd: postureCapUsd - share.unusedUsd, limit: "decision-share" });
  if (isFoundryClaudeDeployment(deployment)) {
    const reservations = Object.fromEntries(Object.entries(state.reservations)
      .filter(([, row]) => row.deployment !== undefined && isFoundryClaudeDeployment(row.deployment)));
    limits.push({ committedUsd: openWeightCommittedUsd({ utcDay: state.utcDay, reservations }),
      capUsd: squeezed ? FOUNDRY_CLAUDE_DAILY_CAP_USD.squeezed : FOUNDRY_CLAUDE_DAILY_CAP_USD.normal, limit: "foundry-claude" });
  }
  return limits;
}

/** One read of the day's allowance: each deployment's tightest limit, and today's cash attempts from the same file. */
export interface CashAllowanceObservation {
  resetAt: string;
  deployments: Array<{ deployment: string; committedUsd: number; capUsd: number; limit: CashAllowanceLimitName; remainingUsd: number }>;
  /** W1-T13672: distinct cash attempts in today's allowance (a request's identity.attemptId, else its request id). */
  attemptsToday: number;
  /** Per deployment, today's attempts with a settled request and the dollars they settled, every paid turn counted. */
  settledToday: Record<string, { attempts: number; settledUsd: number }>;
  /** W1-T14846: today's decision share, what decision requests committed against it, and its unused part. */
  decisionShare: { shareUsd: number; committedUsd: number; unusedUsd: number };
}

/** Observe without locking, reserving or writing; the adapter's later reservation remains binding. */
export function readOpenWeightAllowance(config: Config,
  input: { deployments: readonly string[]; atIso: string; squeezed?: boolean }): CashAllowanceObservation {
  const utcDay = openWeightUtcDay(input.atIso), path = openWeightAllowancePath(config);
  const state = parseOpenWeightAllowance(readFileIfExists(path), path, utcDay, sharedCashAllowancePath(config) !== undefined);
  const caps = configuredCashCaps(config, input.squeezed);
  // A refused request is never written, so an attempt the allowance stopped mid-loop keeps only its paid turns here.
  const attempts = new Set<string>();
  const settledAttempts = new Map<string, Set<string>>();
  const settledToday: CashAllowanceObservation["settledToday"] = {};
  for (const [requestId, row] of Object.entries(state.reservations)) {
    const attempt = row.identity?.attemptId ?? requestId;
    attempts.add(attempt);
    if (row.settledUsd === null || row.deployment === undefined) continue;
    const seen = settledAttempts.get(row.deployment) ?? new Set<string>();
    settledAttempts.set(row.deployment, seen.add(attempt));
    const into = settledToday[row.deployment] ??= { attempts: 0, settledUsd: 0 };
    into.attempts = seen.size;
    into.settledUsd += row.settledUsd;
  }
  return { resetAt: openWeightAllowanceReset(utcDay), attemptsToday: attempts.size, settledToday,
    decisionShare: decisionShareReading(state, caps.normalUsd), deployments: input.deployments.map(deployment => {
    const limits = cashAllowanceLimits(state, caps, deployment, input.squeezed);
    const tightest = limits.reduce((a, b) => a.capUsd - a.committedUsd <= b.capUsd - b.committedUsd ? a : b);
    return { deployment, ...tightest, remainingUsd: tightest.capUsd - tightest.committedUsd };
  }) };
}

/** W1-T13863: a cash draft's whole-run fit, read before its first paid request. Reserves nothing. */
export type CashDraftFit =
  | { fits: true }
  | { fits: false; reason: "window"; deployment: string | null; estimatedTokens: number; windowTokens?: number }
  | { fits: false; reason: "allowance"; deployment: string; estimatedTokens: number; estimatedUsd: number;
      leftUsd: number; allowanceError?: never }
  | { fits: false; reason: "allowance"; deployment: string; estimatedTokens: number; estimatedUsd: number;
      leftUsd: null; allowanceError: string };

export interface CashDraftFitInput {
  deployment: string;
  promptChars: number;
  promptBytes?: number;
  expectedRequests: number;
  squeezed?: boolean;
  atIso: string;
}

export class CashDraftSkippedError extends RmdError {
  constructor(readonly fit: Extract<CashDraftFit, { fits: false }>) {
    super("usage", 1, `cash draft skipped before transport: ${fit.reason}`);
  }
}

export class CashDraftResumeBlockedError extends RmdError {
  constructor() {
    super("usage", 1, "no eligible cash deployment after excluding previously paid draft work");
  }
}

/** Check the deployment and billing posture selected by the router. */
export function cashDraftFit(config: Config, input: CashDraftFitInput): CashDraftFit {
  const { deployment, squeezed, atIso } = input;
  const expectedRequests = Math.max(1, Math.ceil(input.expectedRequests));
  const promptBytes = input.promptBytes ?? input.promptChars;
  const estimatedTokens = openWeightEstimatedTokens(promptBytes) * expectedRequests + OPENWEIGHT_MAX_COMPLETION_TOKENS;
  const windowTokens = openWeightEffectiveWindow(deployment, learnedCashLimit(deployment, cashDeploymentEndpoint(config, deployment)));
  if (windowTokens === undefined || estimatedTokens > windowTokens) {
    return { fits: false, reason: "window", deployment, estimatedTokens, windowTokens };
  }
  const estimatedUsd = openWeightReservationUsd(deployment, promptBytes) * expectedRequests;
  let leftUsd: number;
  try {
    leftUsd = readOpenWeightAllowance(config, { deployments: [deployment], atIso, squeezed }).deployments[0]!.remainingUsd;
  } catch (error) {
    return { fits: false, reason: "allowance", deployment, estimatedTokens, estimatedUsd, leftUsd: null,
      allowanceError: String(error).slice(0, 512) };
  }
  return estimatedUsd > leftUsd
    ? { fits: false, reason: "allowance", deployment, estimatedTokens, estimatedUsd, leftUsd }
    : { fits: true };
}

/** How many times a compare-and-swap may lose its race before the reservation gives up. A loss
 *  needs a PEER to have committed between this call's read and its rename, so a handful of retries
 *  covers any realistic interleaving; the bound only stops a pathological peer spinning us forever. */
export const OPENWEIGHT_ALLOWANCE_CAS_ATTEMPTS = 12;

/** Fleet mode holds a SQLite write lock. Local mode stages beside the allowance and retries
 * when `beforeRename` finds bytes changed since the read; this alone is NOT interprocess CAS.
 * Reservations reach disk before transport, so restart still counts an interrupted request. */
function mutateOpenWeightAllowance<T>(
  path: string,
  utcDay: string,
  mutate: (state: OpenWeightAllowanceState) => { next: OpenWeightAllowanceState; result: T },
  beforeCommit?: () => void,
  shared = false,
  requireFleetCap = false,
  preserveDay = false,
): T {
  if (shared) {
    return withFleetCashAllowanceLock(path, () => mutateOpenWeightAllowance(path, utcDay, mutate, beforeCommit, false, true, preserveDay));
  }
  for (let attempt = 1; ; attempt++) {
    const snapshot = readFileIfExists(path);
    const state = parseOpenWeightAllowance(snapshot, path, utcDay, requireFleetCap, preserveDay);

    const { next, result } = mutate(state);
    // TEST-ONLY seam, in the shape {@link import("./fs-race-safe.js").reclaimStaleLock}'s own
    // `beforeDelete` already uses: a test runs a PEER's entire reservation here, inside this
    // attempt's read-to-rename window, so the compare-and-swap below is exercised deterministically
    // rather than by hoping two real processes happen to interleave.
    beforeCommit?.();
    const committed = writeAtomic(path, `${JSON.stringify(next)}\n`, {
      // The stage replaces the inode on every reservation and settlement. Preserve the private
      // allowance mode across those renames instead of letting the process umask create 0644.
      mode: 0o600,
      tmpTag: "openweight-allowance",
      // THE COMPARE-AND-SWAP. Re-read the live file and refuse to commit unless it is still the
      // exact bytes this attempt planned from.
      beforeRename: () => readFileIfExists(path) === snapshot,
    });
    if (committed) return result;
    if (attempt >= OPENWEIGHT_ALLOWANCE_CAS_ATTEMPTS) {
      throw new Error(`openweight allowance contention: ${OPENWEIGHT_ALLOWANCE_CAS_ATTEMPTS} compare-and-swap attempts lost at ${path}`);
    }
  }
}

/** Reservations commit before transport; refusal commits nothing and the caller throws
 * {@link OpenWeightAllowanceExhaustedError} without making a paid request. */
/** UTC-day cash ceiling, never spending authority. W1-T3692's blocked auction alone selects
 * `squeezed` when no subscription has readable headroom; routine affinity uses `normal`.
 * A number applies on every day. Reject an inverted pair: squeeze days must not buy less. */
export function effectiveCashCapUsd(
  cap: number | { normal: number; squeezed: number } | null | undefined,
  opts: { squeezed?: boolean } = {},
): number | undefined {
  if (cap === undefined || cap === null) return undefined;
  if (typeof cap === "number") return cap;
  const { normal, squeezed } = cap;
  if (!Number.isFinite(normal) || !Number.isFinite(squeezed)) {
    throw new Error(`dailyCapUsd pair must be two finite numbers, got normal=${String(normal)} squeezed=${String(squeezed)}`);
  }
  if (squeezed < normal) {
    throw new Error(
      `dailyCapUsd.squeezed ($${squeezed}) is below dailyCapUsd.normal ($${normal}) — refusing: a squeeze day must not buy ` +
        `LESS than an ordinary one. If the two were transposed, swap them.`,
    );
  }
  return opts.squeezed === true ? squeezed : normal;
}

/** Admit a reservation or throw its refusing limit. */
function admitCashReservation(state: OpenWeightAllowanceState, caps: CashCaps, deployment: string, squeezed: boolean | undefined,
  source: string | undefined, wantUsd: number, utcDay: string): CashAllowanceLimit {
  const refusal = (limits: CashAllowanceLimit[]) => limits.find(limit => limit.committedUsd + wantUsd > limit.capUsd);
  const fleet = (limits: CashAllowanceLimit[]) => limits.find(limit => limit.limit === "fleet")!;
  if (source === DECISION_MODEL_CASH_SOURCE) {
    const inShare = cashAllowanceLimits(state, caps, deployment, squeezed, source);
    if (refusal(inShare) === undefined) return fleet(inShare);
  }
  const ordinary = cashAllowanceLimits(state, caps, deployment, squeezed)
    .filter(limit => source !== DECISION_MODEL_CASH_SOURCE || limit.limit !== "decision-share");
  const refused = refusal(ordinary);
  if (refused !== undefined) throw new OpenWeightAllowanceExhaustedError({ ...refused, wantUsd, utcDay, squeezed: squeezed === true });
  return fleet(ordinary);
}

export function reserveOpenWeightBudget(
  config: Config,
  input: {
    requestId: string;
    /** Without identity, legacy callers can reserve but cannot release uncertain cash. */
    identity?: CashRequestIdentity;
    deployment: string;
    requestBodyBytes: number;
    /** W1-T10385: a later turn's tighter input ceiling, {@link cashLaterTurnInputTokens}. It can only lower the
     *  whole-body bound; omitted keeps that bound. */
    inputTokenBound?: number;
    atIso: string;
    beforeCommit?: () => void;
    /** true when this request reached cash only because no subscription had readable
     *  headroom. Selects `dailyCapUsd.squeezed` over `.normal`; ignored for a plain-number cap. */
    squeezed?: boolean;
    /** Input tokens this request may consume that its body does NOT carry — see
     *  {@link openWeightReservationUsd}. Omitted for an ordinary chat turn. */
    extraInputTokens?: number;
    /** Output tokens this request may produce; omitted means OPENWEIGHT_MAX_COMPLETION_TOKENS. */
    outputTokenCeiling?: number;
    /** The caller's own price row; omitted means the deployment's row in the price table. */
    price?: OpenWeightPrice;
    /** W1-T14846: who asks. `decision-model` requests are admitted inside their measured share. */
    source?: string;
  },
): { reservedUsd: number; committedUsd: number; capUsd: number } {
  if (input.identity && (!validCashIdentity(input.identity) || input.identity.requestId !== input.requestId || input.identity.deployment !== input.deployment)) {
    throw new Error("cash reservation identity does not match its request/deployment");
  }
  const sharedPath = sharedCashAllowancePath(config);
  assertCurrentCanaryPilotReservation({ sharedAllowancePath: sharedPath, identity: input.identity,
    requestId: input.requestId, deployment: input.deployment, squeezed: input.squeezed === true });
  // One nonce is shared by this helper's bounded CAS retries; a later helper invocation can never reuse it.
  const invocationNonce = randomUUID();
  const caps = configuredCashCaps(config, input.squeezed);
  const utcDay = openWeightUtcDay(input.atIso);
  const inputBound = Math.min(input.requestBodyBytes, input.inputTokenBound ?? input.requestBodyBytes);
  const wantUsd = openWeightReservationUsd(input.deployment, inputBound, input.extraInputTokens ?? 0,
    input.outputTokenCeiling ?? OPENWEIGHT_MAX_COMPLETION_TOKENS, input.price ?? openWeightPriceFor(input.deployment));
  const result = mutateOpenWeightAllowance(openWeightAllowancePath(config), utcDay, (state) => {
    if (Object.hasOwn(state.reservations, input.requestId)) {
      throw new Error(`cash allowance request identity already reserved: ${input.requestId}`);
    }
    const { capUsd, committedUsd } = admitCashReservation(state, caps, input.deployment, input.squeezed, input.source, wantUsd, utcDay);
    reserveCurrentCanaryPilotRequest({ sharedAllowancePath: sharedPath, requestId: input.requestId,
      identity: input.identity, reservedUsd: wantUsd, invocationNonce });
    return {
      next: { ...state, reservations: { ...state.reservations, [input.requestId]: { reservedUsd: wantUsd, settledUsd: null, deployment: input.deployment,
        ...(input.source === undefined ? {} : { source: input.source }), ...(input.squeezed === true ? { squeezed: true } : {}),
        ...(input.identity ? { identity: input.identity, accountingState: "held-unknown" as const,
          usageEstimateUsd: null, billedUsd: null, heldUsd: wantUsd } : {}) } } },
      result: { reservedUsd: wantUsd, committedUsd: committedUsd + wantUsd, capUsd },
    };
  }, input.beforeCommit, sharedCashAllowancePath(config) !== undefined);
  // Fence admitted cash before transport.
  cashReservationObserver.getStore()?.(input.requestId);
  return result;
}

const cashReservationObserver = new AsyncLocalStorage<(requestId: string) => void>();

export function withCashReservationObserver<T>(observer: (requestId: string) => void, replay: () => T): T {
  return cashReservationObserver.run(observer, replay);
}

/** KIND: BACKSTOP. Bound long worker Bash calls, including calls without an explicit timeout. */
export const WORKER_BASH_MAX_TIMEOUT_MS = 1_800_000;

/** Configure Bash timeouts and capture the API-key fence before the SDK changes async scope. */
export function captureClaudeApiLaunchObserver(): (env: NodeJS.ProcessEnv) => void {
  const observe = cashReservationObserver.getStore();
  return (env) => {
    env.BASH_MAX_TIMEOUT_MS ??= String(WORKER_BASH_MAX_TIMEOUT_MS);
    env.BASH_DEFAULT_TIMEOUT_MS ??= env.BASH_MAX_TIMEOUT_MS;
    if (env.ANTHROPIC_API_KEY) observe?.(`claude-api-launch-${randomUUID()}`);
  };
}

/** W1-T14846: when a decision-model request settles, the day's settled decision dollars are written
 *  into the per-day summary the share is measured from. Any other settlement leaves it unchanged. */
function decisionDaySummary(state: OpenWeightAllowanceState, reservations: OpenWeightAllowanceState["reservations"],
  source: string | undefined): Pick<OpenWeightAllowanceState, "decisionDailyUsd"> {
  if (source !== DECISION_MODEL_CASH_SOURCE) return {};
  const settledUsd = Object.values(reservations)
    .filter(row => row.source === DECISION_MODEL_CASH_SOURCE && row.settledUsd !== null)
    .reduce((total, row) => total + row.settledUsd!, 0);
  return { decisionDailyUsd: { ...(state.decisionDailyUsd ?? {}), [state.utcDay]: settledUsd } };
}

/** A receipt settles once. Without usage, retain the entire reservation and its identity. */
export function settleOpenWeightBudget(
  config: Config,
  input: CashAccountingEvidence & { requestId: string; atIso: string },
): CashReservation | undefined {
  const sharedPath = sharedCashAllowancePath(config);
  assertCurrentCanaryPilotSettlement({ sharedAllowancePath: sharedPath, requestId: input.requestId, identity: input.identity });
  const utcDay = openWeightUtcDay(input.atIso);
  const settled = mutateOpenWeightAllowance<CashReservation | undefined>(openWeightAllowancePath(config), utcDay, (state) => {
    const row = state.reservations[input.requestId];
    if (state.utcDay !== utcDay || row === undefined || !row.identity || !cashIdentityMatches(row.identity, input.identity))
      return { next: state, result: undefined };
    const recorded: AllowanceReservation = recordCashAccounting(row, input);
    const reservations = { ...state.reservations, [input.requestId]: recorded };
    return { next: { ...state, reservations, ...decisionDaySummary(state, reservations, row.source) }, result: recorded };
  }, undefined, sharedCashAllowancePath(config) !== undefined, false, true);
  settleCurrentCanaryPilotRequest({ sharedAllowancePath: sharedPath, requestId: input.requestId, identity: input.identity,
    originalActualUsd: input.actualUsd, globalSettlement: settled });
  return settled;
}

export function trueUpCashReservations(stateDir: string, day: string,
  verdict: { deployment: string; verdict: string; meters: readonly { meteredUsd: number; billedUsd: number }[] }):
  Array<{ requestId: string; reservedUsd: number; settledUsd: number }> {
  const path = join(stateDir, OPENWEIGHT_ALLOWANCE_FILENAME);
  if (verdict.verdict !== "reconciled" || readFileIfExists(path) === undefined) return [];
  const meteredUsd = verdict.meters.reduce((sum, meter) => sum + meter.meteredUsd, 0);
  const billedUsd = verdict.meters.reduce((sum, meter) => sum + meter.billedUsd, 0);
  if (!Number.isFinite(meteredUsd) || meteredUsd <= 0 || !Number.isFinite(billedUsd) || billedUsd < 0) return [];
  const ratio = Math.min(1, billedUsd / meteredUsd);
  return mutateOpenWeightAllowance(path, day, (state) => {
    const changes: Array<{ requestId: string; reservedUsd: number; settledUsd: number }> = [];
    if (state.utcDay !== day) return { next: state, result: changes };
    const reservations = { ...state.reservations };
    for (const [requestId, row] of Object.entries(reservations)) {
      if (row.deployment !== verdict.deployment || row.settledUsd !== null) continue;
      const settledUsd = row.reservedUsd * ratio;
      reservations[requestId] = { ...row, settledUsd, settledReason: `invoice reconciled for ${day}`,
        accountingState: undefined, usageEstimateUsd: null, billedUsd: settledUsd, heldUsd: 0 };
      changes.push({ requestId, reservedUsd: row.reservedUsd, settledUsd });
    }
    const summary = changes.some(({ requestId }) => reservations[requestId]!.source === DECISION_MODEL_CASH_SOURCE)
      ? decisionDaySummary(state, reservations, DECISION_MODEL_CASH_SOURCE) : {};
    return { next: { ...state, reservations, ...summary }, result: changes };
  }, undefined, false, false, true);
}

type CashBudgetAttempt = {
  requestId: string; identity: CashRequestIdentity; atIso: string;
  reservation: ReturnType<typeof reserveOpenWeightBudget>;
  receipt?: CashReservation;
  tokens?: CashRequestTokens;
};

export interface OpenWeightSpawnArgs {
  /** set ONLY by W1-T3692's blocked-auction fallback. Selects `dailyCapUsd.squeezed`
   *  over `.normal` for every reservation this run makes. */
  cashSqueezed?: boolean;
  cwd: string;
  prompt: string;
  workerHome: string;
  effort?: string;
  maxTurns?: number;
  tools?: string[];
  /** Worktree directories write_file may create files in; absent adds no scope limit. */
  writeScope?: readonly string[];
  runId?: string;
  taskId?: string;
  /** Opt-in structured output, e.g. "json_object". Honoured only by a deployment that
   *  DECLARES it (OPENWEIGHT_RESPONSE_FORMATS); asking an undeclared one REFUSES before transport
   *  rather than sending a field it mishandles. Absent means prose, which is every lane's default
   *  and must stay so -- forcing JSON on a prose lane is the mistake OPENWEIGHT_OUTPUT_CONTRACT
   *  already warns about. */
  responseFormat?: string;
  /** Test-only override; production uses the global fetch implementation. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  streamObserver?: CodexSpawnArgs["streamObserver"];
  /** The request deadline, defaulting to {@link OPENWEIGHT_REQUEST_TIMEOUT_MS}. A seam ONLY so a
   *  test can reach the aborted arm of the catch below: with the real 180s bound, covering it means
   *  a test that waits three minutes, and an uncovered catch arm is how a refusal quietly stops
   *  refusing. Production passes nothing and gets the constant. */
  requestTimeoutMs?: number;
  /** Test-only override; production reads the daemon process environment. */
  env?: NodeJS.ProcessEnv;
  /** Caller-supplied check-child extras, never the daemon credential environment (W1-T10024). */
  workerEnv?: Record<string, string>;
  /** Test-only check port for hosts without bubblewrap; production runs fixed argv in fresh user/network namespaces. */
  runCheck?: (input: OpenWeightCheckInput) => string | Promise<string>;
  /** Test-only clock port; production records duration from the system clock. `iso` rides beside
   *  `now` because the daily allowance keys on a UTC calendar day, which is read off the ISO
   *  instant rather than re-derived from milliseconds. */
  clock?: Pick<Clock, "now" | "iso">;
  /**
   * W1-T3880: when this spawn is USING a capability grant rather than a credential this lane
   * already holds by default, the caller passes the grant store and the structured (never
   * content-derived) use request here. Verified BEFORE `env`/the API key are even read below —
   * "the last responsible moment" this file's own boundary can enforce. Absent for every existing
   * caller, which is unaffected: no store, no verification, no change in behaviour.
   */
  capabilityGrant?: { store: CapabilityGrantStore; request: CapabilityUseRequest };
  /** Reconcile a bounded provider action against connector truth before returning the worker result. */
  externalEffect?: {
    request: ExternalEffectRequest;
    onReconciled?: (result: ExternalEffectResult) => void | Promise<void>;
  };
}

interface PrivateRegistryCashInvocation {
  args: OpenWeightSpawnArgs;
  config: Config;
  selection: Pick<OpenWeightModelSelection, "model" | "effort">;
}

async function privateRegistryCashInvocation(
  args: OpenWeightSpawnArgs, config: Config, selection: PrivateRegistryCashInvocation["selection"],
): Promise<PrivateRegistryCashInvocation> {
  const selected = runtimeInstanceRegistryPrivateFile()!;
  try {
    args = { ...args, tools: args.tools?.slice(), env: args.env && { ...args.env },
      workerEnv: args.workerEnv && { ...args.workerEnv } };
    config = structuredClone(config); selection = { ...selection };
    assertInstanceRegistryWorkerEnvironment(args.workerEnv);
    const roots = [args.cwd, args.workerHome];
    if (args.tools?.includes("RunCheck")) roots.push(...["/usr", "/lib", "/lib64", "/bin", "/usr/local"].filter(existsSync));
    for (const root of roots) {
      if (!isAbsolute(root)) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      const path = realpathSync(root);
      if (!lstatSync(path).isDirectory()) throw new InstanceRegistryRuntimeError("worker_scope_unqualified");
      if (isWithin(path, selected)) throw new InstanceRegistryRuntimeError("worker_scope_contains_private_file");
    }
  } catch (error) {
    // Unknown argument or mount scope cannot authorize private input in the in-process tool loop.
    if (error instanceof InstanceRegistryRuntimeError) throw error;
    throw new InstanceRegistryRuntimeError("worker_arguments_unqualified");
  }
  await assertInstanceRegistryRuntimeCurrent();
  return { args, config, selection };
}

/**
 * W1-T3880: thrown by {@link spawnOpenWeightWorker} when a caller-supplied `capabilityGrant` use
 * request fails {@link verifyCapabilityGrant} — expired, revoked, replayed, wrong-audience, or an
 * operation outside the grant's own allowlist. `kind: "usage"` follows this file's own convention
 * for a request refused before anything is spawned (see `OpenWeightRequestTooLargeError` above),
 * so the process boundary's exit-code lookup needs no new case.
 */
export class CapabilityGrantRefusedError extends RmdError {
  readonly code: string;
  constructor(reason: string, code: string, grantId: string) {
    super("usage", 1, `capability grant ${grantId} refused: ${reason}`, { grantId, code });
    this.code = code;
  }
}

export interface OpenWeightWorkerResult {
  // W1-T3607: the canonical runtime provider id — "cash", never the deprecated "openweight" config
  // spelling. No out-of-scope caller asserts this literal value (only import symbol names, which stay
  // unchanged; see this task's PR body for the deliberate scoping).
  provider: "cash";
  /** W1-T4079: the deployment this attempt found absent (HTTP 404). */
  openWeightDeploymentAbsent?: string;
  openWeightCapacityShortfall?: CapacityShortfall;
  /** W1-T10877: see WorkerResult.openWeightErrorClass. */
  openWeightErrorClass?: string;
  openWeightEmptyReply?: OpenWeightEmptyReply;
  sessionId: string;
  costUsd: number;
  numTurns: number;
  maxTurns?: number;
  text: string;
  blocks: string[];
  stderr: string;
  subtype: string;
  isError: boolean;
  /** W1-T6027: always `unobserved` — an HTTP runner has no process whose end it could see. */
  exit: WorkerExit;
  apiError: boolean;
  permissionDenials: unknown[];
  /** This adapter runs in the daemon, not a child worker process. The Azure key is absent. */
  childEnvKeys: string[];
  model: string;
  routedModel?: string;
  effort: string;
  /** Counts of actual adapter fetch invocations by observed parameter, including failures. */
  requestEfforts: readonly CashRequestEffortCount[];
  selectionAssignmentId?: string;
  tokens: CashRequestTokens & { longContext?: CashRequestTokens };
  modelUsage: Record<string, never>;
  /** W1-T4650: the model the provider's own responses named (see {@link cashServedModel}), or
   *  `null` beside a named {@link servedModelReason}. Never the requested deployment echoed back. */
  servedModel?: string | null;
  servedModelReason?: string;
  compactionEvents: [];
  compactionFailures: [];
  compactionConfigured: false;
  qualitySuspect: false;
  workerDurationMs: number;
  /** Brokered web search, metered apart from conversation tokens (W1-T3558). `webSearchUsd` is
   *  INCLUDED in `costUsd` and in `budgetSettledUsd` — it is a breakdown of the bill, not an
   *  addition to it. A refused search still counts in `webSearchRefused` and still costs, because
   *  the provider billed the attempt whatever we decided to do with its answer. */
  webSearchAttempted: number;
  webSearchAccepted: number;
  webSearchRefused: number;
  webSearchUsd: number;
  /** Attributable cash fields for the ledger. Money, not prompts: no request body, no response
   *  text and no credential is carried here. `budgetRefused` is true only when the daily allowance
   *  refused this run BEFORE any paid request was made. */
  budgetHeldUsd: number;
  usageEstimateUsd: number | null;
  billedUsd: number | null;
  tokenUsageState: "observed" | "partial" | "unavailable";
  budgetReservedUsd: number;
  budgetSettledUsd: number;
  budgetRefused: boolean;
  cashAllowanceResetAt?: string;
  /** W1-T10384: the limit that refused, when `budgetRefused`. A decision-share refusal reads as
   *  `fleet` here: to a worker's caller it is the fleet cap (W1-T14846). */
  cashAllowanceLimit?: Exclude<CashAllowanceLimitName, "decision-share">;
  externalEffect?: ExternalEffectResult;
}

type OpenWeightMessage = Record<string, unknown>;

/** W1-T15906: one cash turn's request body, as the transport sends and sizes it: a Responses deployment's body from its
 *  conversation, else the chat body. The worker's turn loop builds every turn here, and the judge shadow's fit check
 *  builds the first turn here ({@link cashFirstTurnBody}), so both measure the same bytes. */
export function openWeightTurnBody(model: string, effort: string, messages: readonly OpenWeightMessage[], tools: Array<Record<string, unknown>>,
  responseFormat: string | undefined, responses: CashResponsesConversation | undefined,
  fields: { temperatureField: Record<string, unknown>; responseFormatField: Record<string, unknown> } = {
    temperatureField: openWeightTemperatureField(model), responseFormatField: openWeightResponseFormatField(model, responseFormat) },
): string {
  if (responses) return responses.body(model, effort, OPENWEIGHT_MAX_COMPLETION_TOKENS, tools, responseFormat);
  const declared = tools.length > 0;
  return JSON.stringify({
    model,
    messages,
    ...fields.temperatureField,
    ...fields.responseFormatField,
    // GPT-6 Chat Completions accepts function tools only at reasoning_effort=none.
    ...(model === "gpt-6-luna" && declared ? { reasoning_effort: "none" }
      : (OPENWEIGHT_REASONING_EFFORTS[model] ?? []).includes(effort)
        ? { reasoning_effort: effort } : {}),
    max_completion_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS,
    ...(declared ? { tools, tool_choice: "auto" } : {}),
  });
}

/** W1-T15906: the first turn's request body a cash spawn of `prompt` at `effort` on `model` sends: the output contract,
 *  the prompt and the declared tools, built by {@link openWeightTurnBody}. */
export function cashFirstTurnBody(model: string, effort: string, prompt: string, declaredTools: readonly string[] | undefined,
  responseFormat: string | undefined, webSearch = false): string {
  const tools = openWeightTools(declaredTools, webSearch);
  const responses = CASH_RESPONSES_DEPLOYMENTS[model] !== undefined ? new CashResponsesConversation(OPENWEIGHT_OUTPUT_CONTRACT, prompt) : undefined;
  return openWeightTurnBody(model, effort, [{ role: "system", content: OPENWEIGHT_OUTPUT_CONTRACT }, { role: "user", content: prompt }],
    tools, responseFormat, responses);
}
type OpenWeightToolCall = { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };

/** The tools this adapter actually implements. EXPORTED so a lane's declared bound can be
 *  checked against it at test time rather than discovered as a throw at spawn (W1-T3656). */
export const OPENWEIGHT_FUNCTIONS: Record<string, { name: string; description: string; required: string[]; optional?: string[] }> = {
  Read: { name: "read_file", description: "Read a UTF-8 file under the worker cwd. A worker that cannot write gets a large file one page at a time: pass `offset` (a 1-based line, from `next_offset`) and optionally `limit` (lines) to read on.", required: ["path"], optional: ["offset", "limit"] },
  Write: { name: "write_file", description: "Write a UTF-8 file under the worker cwd.", required: ["path", "content"] },
  Edit: { name: "edit_file", description: "Replace one exact UTF-8 string in a file under the worker cwd.", required: ["path", "old_string", "new_string"] },
  Grep: { name: "grep_files", description: "Find a literal string in UTF-8 files under the worker cwd, or under `path` (a directory or file) when given. Returns at most 100 matches; `truncated` means narrow `path`.", required: ["query"], optional: ["path"] },
  Glob: { name: "glob_files", description: "List files under the worker cwd, or under `path` when given, by a suffix-like pattern. Returns at most 100 paths.", required: ["pattern"], optional: ["path"] },
  RunCheck: { name: "run_check", description: "Run ONE permitted repository check by name (unit_test, typecheck). Fixed argv: it takes no paths or flags; unit_test runs only the suites the harness selects from your diff, and refuses a selection too broad to run here. No shell; no network.", required: ["check"] },
};

/** W1-T19824: the tools that only look at files. */
const OPENWEIGHT_READING_TOOLS: ReadonlySet<string> = new Set([
  OPENWEIGHT_FUNCTIONS.Read.name, OPENWEIGHT_FUNCTIONS.Grep.name, OPENWEIGHT_FUNCTIONS.Glob.name,
]);

/** The `--import` chain package.json's `test`/`test:ci` scripts load before any suite: tsx, then
 *  test/setup/tmp-hygiene.ts, which installs the temp-dir reaper and the no-live-remote guards. A
 *  `node --test` without it runs every fixture unguarded. The path is relative to the check's cwd,
 *  the worktree root (`--chdir cwd`). Parity with package.json is enforced by test.
 *  {@link openWeightCheckArgv} drops the setup import in a tree that has no such file. */
export const TEST_SETUP_IMPORT = "./test/setup/tmp-hygiene.ts";
export const TEST_PROCESS_GUARD_IMPORTS: readonly string[] = ["--import", "tsx", "--import", TEST_SETUP_IMPORT];

/** Checks an open-weight worker may run, as fixed argv — never a command string (W1-T3617).
 *  NOTHING HERE MAY REACH THE NETWORK OR THE FORGE (no git/gh/curl/install): the worker produces a
 *  diff and the ORCHESTRATOR pushes, the boundary hooks/deny-floor.sh already enforces. */
export const OPENWEIGHT_CHECKS: Readonly<Record<string, readonly string[]>> = {
  unit_test: ["node", ...TEST_PROCESS_GUARD_IMPORTS, "--test", "--test-reporter=tap"],
  typecheck: ["node_modules/.bin/tsc", "-p", "tsconfig.json", "--noEmit"],
  // READ-ONLY git, SUBCOMMAND PINNED. W1-T3572's "no git" meant no FORGE authority; these carry no
  // push and no network, and are what the recon/diagnose prompts name. `git push` is absent, not
  // one entry away. Caller args are contained PATHS, which resolve absolute and cannot be flags.
  git_log: ["git", "log", "--oneline", "-20"],
  git_status: ["git", "status", "--porcelain"],
  git_diff: ["git", "diff"],
  git_remote: ["git", "remote", "-v"],
};

/** Read-only git subcommands the table may use. Enforced over the table by test. */
export const OPENWEIGHT_READONLY_GIT_SUBCOMMANDS: readonly string[] = ["log", "status", "diff", "remote", "show"];

/** PRIMARY CONTROL: wall-clock bound on one check. Nothing else stops a hung check process — the
 *  cash cap bounds spend, this bounds time — so this is what normally ends the loop, not a
 *  fallback behind some other limit. */
export const OPENWEIGHT_CHECK_TIMEOUT_MS = 10 * 60_000;

/** The Linux-only runner that gives a fixed check a new user and network namespace. */
export const OPENWEIGHT_CHECK_SANDBOX = "bwrap";

export interface OpenWeightCheckInput {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  workerHome: string;
  /** Test-only platform port. Production leaves this absent and uses the host platform. */
  platform?: NodeJS.Platform;
  observeTypecheck?: (observation: TypecheckObservation | undefined, stderr: string) => void;
}

/** Fixed checks inherit executable discovery and locale, never daemon credentials (including
 * the Azure key read before the tool loop). HOME/TMPDIR are private to prevent rediscovery.
 * The check table has no forge, shell or network command; add env only for a demonstrated
 * fixed-check need, never by copying process.env or the wider Claude/Codex environments. */
export function openWeightCheckEnv(workerHome: string, env: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {}): Record<string, string> {
  for (const key of Object.keys(extra)) {
    // W1-T10837: widened to `RMD_CASH_.*_API_KEY$` so a MAPPED deployment's own key (and the
    // existing shared `CASH_WEB_SEARCH_KEY_ENV`, the same shape) trips this boundary exactly like
    // the default `RMD_OPENWEIGHT_API_KEY` always has -- design (iv) names the worker environment
    // as one of the four places a cash key value must never reach.
    if (/^(ANTHROPIC_|RMD_OPENWEIGHT_API_KEY$|RMD_FOUNDRY_CLAUDE_API_KEY$|RMD_CASH_[A-Z0-9_]*API_KEY$|CLAUDE_CODE_OAUTH_TOKEN$|GH_TOKEN$)/i.test(key)) {
      throw new Error(`openWeightCheckEnv: credential/billing-boundary violation: ${key}`);
    }
  }
  const tmp = join(workerHome, "tmp");
  mkdirSync(tmp, { recursive: true });
  const out: Record<string, string> = {
    HOME: workerHome,
    TMPDIR: tmp,
    PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  };
  for (const key of ["LANG", "LC_ALL"] as const) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  Object.assign(out, extra, { HOME: workerHome, TMPDIR: tmp });
  return out;
}

/** Fixed-check bubblewrap mounts only the worktree, private home and read-only runtime,
 * never the host root. A fresh network namespace denies daemon, forge and public routes.
 * `argv` comes from the internal table, never model text. */
export function openWeightCheckSandboxArgv(
  input: Pick<OpenWeightCheckInput, "argv" | "cwd" | "workerHome"> & { platform?: NodeJS.Platform },
): string[] {
  const platform = input.platform ?? process.platform;
  if (platform !== "linux") {
    throw new Error("cash RunCheck requires Linux bubblewrap; refusing an unsandboxed local check");
  }
  const cwd = realpathSync(input.cwd);
  const workerHome = realpathSync(input.workerHome);
  if (cwd === "/" || workerHome === "/") throw new Error("cash RunCheck refuses / as a writable sandbox bind");
  const runtimeRoots = ["/usr", "/lib", "/lib64", "/bin", "/usr/local"].filter(existsSync);
  const dirs = new Set<string>();
  for (const path of [cwd, workerHome]) {
    let current = path;
    while (current !== "/") {
      dirs.add(current);
      current = dirname(current);
    }
  }
  const createDirs = [...dirs].sort((a, b) => a.split("/").length - b.split("/").length);
  return [
    "--die-with-parent",
    "--unshare-user",
    "--unshare-net",
    ...runtimeRoots.flatMap((path) => ["--ro-bind", path, path]),
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    ...createDirs.flatMap((path) => ["--dir", path]),
    "--bind", cwd, cwd,
    ...(workerHome === cwd ? [] : ["--bind", workerHome, workerHome]),
    "--chdir", cwd,
    "--",
    ...input.argv,
  ];
}

/** The only production route for `RunCheck`: no fallback can execute an unchecked process. */

interface CheckJudge {
  inlineJudgedArgs(): string[];
  judgedNodeTestArgs(args: readonly string[], judgedArgs: readonly string[]): string[];
  splitInlineTally(stdout: string): { output: string; tallyText: string };
  testFilesInArgv(args: readonly string[], cwd: string): string[];
  judgeRun(files: readonly string[], opts: { status: number; pool: boolean; root: string; tallyText: string }): { complete: boolean; status: number };
  describeJudgedRun(role: string, verdict: { complete: boolean }, opts: { prefix: string }): string;
}
// The judge comes from the ORCHESTRATOR's checkout (this module's), never the worktree the check runs in.
const loadCheckJudge = (): CheckJudge => createRequire(import.meta.url)("../../scripts/pure-test-pool.mjs") as CheckJudge;

/** W1-T8380: a `node --test` check whose exit 0 left a file short of its own summary (a real `process.exit(0)`) is thrown
 *  as a red run: nonzero `status`, the judge's line in its output. The sandboxed child sees only the worktree, so the
 *  judge's tally reporter rides the argv as a `data:` URL and its stdout line is taken back off. */
export async function runOpenWeightCheck(input: OpenWeightCheckInput): Promise<string> {
  const judge = input.argv.includes("--test") ? loadCheckJudge() : undefined;
  const argv = judge ? judge.judgedNodeTestArgs(input.argv, judge.inlineJudgedArgs()) : input.argv;
  const cwd = realpathSync(input.cwd);
  let stdout: string;
  try {
    const sandboxArgv = openWeightCheckSandboxArgv({ ...input, argv });
    // Observe bwrap from its parent so the compiler remains inside the original namespace and teardown.
    const result = await execFileRouted(input.observeTypecheck ? process.execPath : OPENWEIGHT_CHECK_SANDBOX,
      input.observeTypecheck ? measuredTypecheckArgs("sandbox", OPENWEIGHT_CHECK_SANDBOX, sandboxArgv) : sandboxArgv, {
      cwd,
      env: input.env,
      encoding: "utf8",
      timeout: OPENWEIGHT_CHECK_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = result.stdout;
    if (input.observeTypecheck) {
      const { stderr, observation } = takeTypecheckObservation(result.stderr);
      input.observeTypecheck(observation, stderr);
    }
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; code?: number | string };
    if (judge && typeof e.stdout === "string") e.stdout = judge.splitInlineTally(e.stdout).output;
    if (input.observeTypecheck && typeof e.stderr === "string") {
      const { stderr, observation } = takeTypecheckObservation(e.stderr);
      e.stderr = stderr;
      if (observation?.error) e.code = "TYPECHECK_SPAWN_FAILED";
      input.observeTypecheck(observation, stderr);
    }
    throw err;
  }
  if (!judge) return stdout;
  const { output, tallyText } = judge.splitInlineTally(stdout);
  const verdict = judge.judgeRun(judge.testFilesInArgv(input.argv, cwd), { status: 0, pool: false, root: cwd, tallyText });
  if (verdict.complete) return output;
  const line = judge.describeJudgedRun("unit_test", verdict, { prefix: "test-judge" });
  throw Object.assign(new Error(line), { status: verdict.status, stdout: `${output}\n${line}\n`, stderr: "" });
}

/** Raised INSTEAD of executing an unlisted check, before any process spawns. */
export class OpenWeightUnlistedCheckError extends RmdError {
  readonly check: string;
  constructor(check: string) {
    super(
      "usage",
      1,
      `openweight check ${JSON.stringify(check)} is not permitted: refusing to run a command this adapter does not declare. ` +
        `Permitted checks: ${Object.keys(OPENWEIGHT_CHECKS).sort().join(", ")}`,
      { check, permitted: Object.keys(OPENWEIGHT_CHECKS).sort() },
    );
    this.check = check;
  }
}

/** Fixed argv only: the model selects a NAME and supplies no arguments, including paths.
 * This is only the prefix: the model cannot scope unit_test itself. */
export function openWeightCheckArgv(check: unknown, paths: unknown, cwd?: string): string[] {
  if (typeof check !== "string" || !Object.prototype.hasOwnProperty.call(OPENWEIGHT_CHECKS, check)) {
    throw new OpenWeightUnlistedCheckError(typeof check === "string" ? check : String(check));
  }
  // REFUSED, NOT IGNORED. A model told its scoped check ran, when the whole suite ran instead,
  // would read the wrong result off a green — so an unusable argument is an error, never a no-op.
  if (paths !== undefined) {
    throw new OpenWeightUnlistedCheckError(`${check} with caller arguments — every check runs a FIXED argv`);
  }
  const argv = [...OPENWEIGHT_CHECKS[check]];
  // A CONSUMER REPO HAS NO SETUP FILE. Loading a missing `--import` fails before any test runs, so
  // a tree without it runs exactly what main ran: tsx alone. Remudero's own tree always has it.
  const at = argv.indexOf(TEST_SETUP_IMPORT);
  if (cwd !== undefined && at > 0 && !existsSync(join(cwd, TEST_SETUP_IMPORT))) argv.splice(at - 1, 2);
  return argv;
}

/** The typecheck runs incremental against a buildinfo in the worker's private home — the sandbox's one writable bind
 *  besides the worktree, so it is never part of the diff — seeded from the canonical checkout's on first use. Same
 *  diagnostics as a cold check at about half its peak memory (lib/typecheck-buildinfo.ts). Harness-built: the model
 *  still supplies no argument. */
export function openWeightIncrementalTypecheck(argv: readonly string[], cwd: string, workerHome: string): string[] {
  const buildInfo = join(workerHome, TYPECHECK_BUILDINFO_NAME);
  seedFromCanonical(cwd, buildInfo);
  return [...argv, "--incremental", "--tsBuildInfoFile", buildInfo];
}

// W1-T6091: select affected suites; the whole suite exceeded the 10-minute timeout (2026-10-06).

/** A tree with this marker uses the affected-suites model; consumers use the basename rule. */
export const OPENWEIGHT_UNIT_TEST_SELECTOR_MARKER = "scripts/diff-class.mjs";
/** PRIMARY CONTROL: refuse selections above the plausible OPENWEIGHT_CHECK_TIMEOUT_MS capacity. */
export const OPENWEIGHT_UNIT_TEST_MAX_SUITES = 40;
/** Scoped `--test-concurrency`; avoids node's cores-1 default. W1-T6090's testRunConcurrency supersedes it. */
export const OPENWEIGHT_UNIT_TEST_CONCURRENCY = 2;
/** Prefix that runs a scoped check below the daemon's own priority. */
export const OPENWEIGHT_UNIT_TEST_NICE: readonly string[] = ["nice", "-n", "10"];
/** BACKSTOP: a hung git/census listing produces a named refusal. */
export const OPENWEIGHT_UNIT_TEST_SELECTION_TIMEOUT_MS = 2 * 60_000;
/** One row per run_check call, any check. Deliberately NOT in DECISION_RELEVANT_LEDGER_STEPS
 *  (lib/ledger.ts): nothing decides on it; it prices the check, so rotation may archive it. */
export const OPENWEIGHT_RUN_CHECK_LEDGER_STEP = "cash.run_check";
/** The prefix every refusal of a too-broad selection carries, so a lane reads one sentence. */
export const OPENWEIGHT_UNIT_TEST_TOO_BROAD = "selection too broad for an open-weight check — run in CI";

const UNIT_TEST_SUITE = /^test\/[^\0\n]*\.test\.ts$/;
const CONSUMER_UNIT_TEST_SUITE = /(?:^|\/)[^/\0\n]+\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const CONSUMER_UNIT_TEST_SCOPE_RULE = "consumer: changed tests + changed source basenames";
/** This module's own checkout: the selector's helper scripts run from HERE, never from the
 *  worktree, whose files the model writes and which therefore run only inside the sandbox. */
const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function fullSelection(reason: string): AffectedSelection {
  return { suites: [], fullRun: true, reasons: [`full run: ${reason}`], recentOnly: { floor: [] } };
}

type UnitTestSelectionOptions = NonNullable<Parameters<PreflightSpawn>[2]> & { timeout?: number };
type UnitTestSelectionSpawnSync = (file: string, args: string[], opts?: UnitTestSelectionOptions) => ReturnType<PreflightSpawn>;

/**
 * The suites a worktree's diff against its merge base with origin/main affects, by the same
 * selector `preflight-author.mjs`'s authorSelection uses: the NARROW arm (changed tests, suites
 * naming a changed symbol or its src/ caller, path readers and namers) when every changed source
 * file names a symbol, else the floor. Every input is read from git and from files as DATA;
 * the census listings come from {@link HARNESS_ROOT}'s diff-class.mjs pointed at the worktree,
 * since the worktree's own copy is model-writable code this process must not execute.
 * Anything unreadable is a FULL selection naming why — never a narrower guess.
 */
export function selectOpenWeightUnitTestSuites(cwd: string, spawnSelectionSync: UnitTestSelectionSpawnSync = (file, args, opts) => {
  if (opts?.timeout !== undefined) {
    // Only the trusted diff-class listing uses this path. Its allowlist replaces the parent environment.
    const result = spawnSync(file, args, { cwd: opts.cwd, env: opts.env, encoding: "utf8",
      timeout: opts.timeout, maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "",
      ...(result.error === undefined ? {} : { error: result.error.message }) };
  }
  if (file !== "git") return defaultPreflightSpawn(file, args, opts);
  try {
    const stdout = hostWorktreeGit(opts?.cwd ?? cwd, args, {
      maxBuffer: 64 * 1024 * 1024, env: opts?.env, input: opts?.input,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const result = error as { status?: number; stdout?: string; stderr?: string };
    if (typeof result.status !== "number") throw error;
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
}): AffectedSelection {
  const root = realpathSync(cwd);
  const run = (file: string, args: string[], options: UnitTestSelectionOptions = { cwd: root }): string => {
    const r = spawnSelectionSync(file, args, options);
    if (r.status !== 0) throw new Error(`${file} ${args.slice(0, 3).join(" ")} exited ${r.status}: ${(r.error ?? r.stderr).trim().slice(0, 200)}`);
    return r.stdout;
  };
  const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
  const consumer = !existsSync(join(root, OPENWEIGHT_UNIT_TEST_SELECTOR_MARKER));
  let base: string;
  let changed: string[];
  let tracked: string[];
  try {
    base = run("git", ["merge-base", "origin/main", "HEAD"]).trim();
    const paths = consumer ? (text: string) => text.split("\0").filter(Boolean) : lines;
    const untracked = paths(run("git", ["ls-files", ...(consumer ? ["-z"] : []), "--others", "--exclude-standard"]));
    changed = [...new Set([
      ...paths(run("git", ["diff", "--name-only", ...(consumer ? ["-z", "--diff-filter=ACMRT"] : []), base])),
      ...untracked,
    ])].sort();
    tracked = paths(run("git", ["ls-files", ...(consumer ? ["-z"] : ["--", "src", "scripts", "bin", "test"])]));
    if (consumer) {
      const sourceNames = new Set(changed.filter((path) => !CONSUMER_UNIT_TEST_SUITE.test(path) && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path))
        .map((path) => basename(path).replace(/\.[^.]+$/, "")));
      const candidates = [...new Set([...tracked, ...untracked])];
      const suites = candidates.filter((path) => CONSUMER_UNIT_TEST_SUITE.test(path) && existsSync(join(root, path)) &&
        (changed.includes(path) || sourceNames.has(basename(path).replace(/\.(?:test|spec)\.[^.]+$/, "")))).sort();
      for (const suite of suites) openWeightContainedPath(root, suite);
      if (suites.length > 0 && existsSync(join(root, "package.json"))) {
        const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: unknown } };
        if (pkg.scripts?.test !== undefined &&
          (typeof pkg.scripts.test !== "string" || !/\bnode\b[^\n]*\s--test(?:\s|$)/.test(pkg.scripts.test))) {
          return fullSelection("consumer unit_test requires node --test suites; the declared test runner is unsupported");
        }
      }
      return { suites: suites.map((path) => path.startsWith("-") ? `./${path}` : path),
        fullRun: false, reasons: [CONSUMER_UNIT_TEST_SCOPE_RULE], recentOnly: { floor: [] } };
    }
  } catch (err) {
    // No diff: refuse a full selection.
    return fullSelection(`the worktree's diff could not be read — ${(err as Error).message}`);
  }
  return affectedSelectionOrFull(changed, (): AffectedSuitesInput => {
    const diff = run("git", ["diff", "-U0", base, "--", "src", "scripts", "bin"]);
    const readFile = (path: string) => readFileSync(join(root, path), "utf8");
    const symbolless = symbollessSourceFiles(changed, diff, readFile);
    const symbols = symbolless.length > 0 ? [] : changedSymbols(diff, readFile);
    const files = new Map<string, string>();
    for (const path of tracked) {
      if (!/\.(?:ts|mts|mjs|js|cjs)$/.test(path) || !existsSync(join(root, path))) continue;
      files.set(path, readFile(path));
    }
    // Selector edges from this worktree.
    const selectorEdges = new Map<string, string>();
    for (const path of new Set([...tracked, ...changed])) {
      if (!path.startsWith(`${SELECTOR_EDGES_DIR}/`) || path === `${SELECTOR_EDGES_DIR}/README.md` || !existsSync(join(root, path))) continue;
      selectorEdges.set(path, readFile(path));
    }
    const dir = makeTempDir("ow-unit-test");
    try {
      const list = join(dir, "changed.txt");
      writeFileSync(list, changed.join("\n") + "\n");
      const diffClass = join(HARNESS_ROOT, "scripts", "diff-class.mjs");
      const listingOptions = { cwd: HARNESS_ROOT, env: affectedListingEnv(join(dir, "home")), timeout: AFFECTED_LISTING_TIMEOUT_MS };
      const listing = (flag: string) =>
        lines(run(process.execPath, ["--import", "tsx", diffClass, flag, "--changed-files", list, "--plan-reading-root", root], listingOptions));
      const prose = changed.some((f) => !/^(?:src|scripts|bin|test)\//.test(f));
      const pathReaders = [...listing("--list-census-suites"), ...(prose ? listing("--list-plan-reading-suites") : [])];
      return {
        files,
        selectorEdges,
        pathReaders,
        ...(symbolless.length > 0 ? {} : { symbolSuites: symbols.length === 0 ? [] : callerReachableSuites(symbols, root, spawnSelectionSync).suites }),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** What one `unit_test` call does with a selection: run an explicit file list, run nothing, or
 *  refuse with the reason. A whole-tree run is never one of the outcomes. */
export type OpenWeightUnitTestPlan =
  | { kind: "run"; argv: string[]; suites: string[] }
  | { kind: "empty"; reasons: string[] }
  | { kind: "refused"; reason: string; suites: number };

/** `baseArgv` is the fixed prefix. Only present suites matching the tree's naming rule run. */
export function openWeightUnitTestPlan(
  selection: AffectedSelection, baseArgv: readonly string[], cwd: string,
  concurrency = OPENWEIGHT_UNIT_TEST_CONCURRENCY,
): OpenWeightUnitTestPlan {
  if (selection.fullRun) {
    return { kind: "refused", reason: `${OPENWEIGHT_UNIT_TEST_TOO_BROAD}: ${selection.reasons.join("; ")}`, suites: 0 };
  }
  const suitePattern = existsSync(join(cwd, OPENWEIGHT_UNIT_TEST_SELECTOR_MARKER)) ? UNIT_TEST_SUITE : CONSUMER_UNIT_TEST_SUITE;
  const suites = [...new Set(selection.narrow ?? selection.suites)]
    .filter((s) => suitePattern.test(s) && existsSync(join(cwd, s)))
    .sort();
  if (suites.length > OPENWEIGHT_UNIT_TEST_MAX_SUITES) {
    return {
      kind: "refused",
      reason: `${OPENWEIGHT_UNIT_TEST_TOO_BROAD}: ${suites.length} affected suites exceed the ${OPENWEIGHT_UNIT_TEST_MAX_SUITES}-suite bound`,
      suites: suites.length,
    };
  }
  if (suites.length === 0) return { kind: "empty", reasons: selection.reasons };
  const argv = [...OPENWEIGHT_UNIT_TEST_NICE, ...baseArgv, `--test-concurrency=${concurrency}`, ...suites];
  return { kind: "run", argv, suites };
}

/** {@link selectOpenWeightUnitTestSuites} in a child process, so its git reads and listings never
 *  block the daemon's event loop. It runs THIS checkout's code (cwd {@link HARNESS_ROOT}) with the
 *  check's credential-free env; a child that fails or overruns is a FULL selection naming why. */
export async function selectOpenWeightUnitTestSuitesOffLoop(cwd: string, env: Record<string, string>): Promise<AffectedSelection> {
  const code = "const m = await import(process.argv[1]);" +
    "process.stdout.write(JSON.stringify(m.selectOpenWeightUnitTestSuites(process.argv[2])));";
  try {
    const { stdout } = await execFileRouted(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", code, import.meta.url, cwd],
      { cwd: HARNESS_ROOT, env, encoding: "utf8", timeout: OPENWEIGHT_UNIT_TEST_SELECTION_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
    );
    return JSON.parse(stdout) as AffectedSelection;
  } catch (err) {
    // A failed or overrun selection is never an empty one: it is FULL, so the check refuses.
    const e = err as { killed?: boolean; message?: string };
    return fullSelection(e.killed === true
      ? `the selection overran ${OPENWEIGHT_UNIT_TEST_SELECTION_TIMEOUT_MS / 1000}s`
      : `the selection failed — ${String(e.message ?? err).slice(0, 300)}`);
  }
}

/** Where a run_check row goes, and whose run it belongs to. */
export interface OpenWeightRunCheckLedger {
  config: Config;
  runId?: string;
  taskId?: string;
  clock: Pick<Clock, "now" | "iso">;
}

function ledgerRunCheck(
  ledger: OpenWeightRunCheckLedger,
  row: { check: unknown; outcome: "ran" | "empty" | "refused"; suites: number | null; startedAt: number; exitCode?: number; timedOut?: boolean; reason?: string; scopeRule?: string },
): void {
  appendLedger(ledgerPathFor(ledger.config), {
    run_id: ledger.runId ?? "unattributed",
    task_id: ledger.taskId ?? "unattributed",
    step: OPENWEIGHT_RUN_CHECK_LEDGER_STEP,
    check: String(row.check),
    outcome: row.outcome,
    suites: row.suites,
    duration_ms: ledger.clock.now() - row.startedAt,
    exit_code: row.exitCode ?? null,
    timed_out: row.timedOut ?? false,
    ...(row.scopeRule !== undefined ? { scope_rule: row.scopeRule } : {}),
    ...(row.reason !== undefined ? { reason: row.reason.slice(0, 500) } : {}),
  });
}

/** The one tool the adapter does NOT execute itself: the daemon brokers it. Declared to the model
 *  only when the operator has consented, so without consent `WebSearch` stays unimplemented and the
 *  refusal below fires exactly as it did before W1-T3558. */
export const CASH_WEB_SEARCH_FUNCTION = {
  name: "web_search",
  description:
    "Search the public web for current information. The daemon performs the search; you never reach the network. " +
    "A result is returned only when the search actually ran and produced at least one source URL, and every " +
    "returned document carries its sources. If the search is refused, do not invent the answer — say what is unknown.",
  required: ["query"],
} as const;

function openWeightTools(
  declared: readonly string[] | undefined,
  webSearch = false,
): Array<Record<string, unknown>> {
  const requested = [...new Set(declared ?? [])];
  const brokered: string[] = webSearch ? requested.filter((tool) => tool === "WebSearch") : [];
  const unsupported = requested.filter(
    (tool) => OPENWEIGHT_FUNCTIONS[tool] === undefined && !brokered.includes(tool),
  );
  // Never silently drop a declared tool: the prompt may rely on it (for example triage's
  // WebSearch), and a partial capability set would make the model fabricate a missing result.
  if (unsupported.length > 0) throw new Error(`openweight adapter does not implement declared tool(s): ${unsupported.join(", ")}`);
  return requested
    .map((tool) => (brokered.includes(tool) ? CASH_WEB_SEARCH_FUNCTION : OPENWEIGHT_FUNCTIONS[tool]!))
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: "object",
          properties: Object.fromEntries([...tool.required, ...("optional" in tool ? tool.optional ?? [] : [])].map((name) => [name, { type: "string" }])),
          required: tool.required,
          additionalProperties: false,
        },
      },
    }));
}

/** Why `Write` may not touch `candidate`, or undefined when it resolves strictly inside a scoped directory of `cwd`.
 *  Symlinks are resolved first, and anything that cannot be resolved is refused. */
export function writeScopeRefusal(cwd: string, writeScope: readonly string[], candidate: unknown): string | undefined {
  const refusal = `Write is limited to ${writeScope.map((dir) => `${dir}/`).join(", ")} in this worktree (W1-T15434); ` +
    "change an existing file elsewhere with Edit";
  if (typeof candidate !== "string" || candidate === "" || candidate.split(sep).includes("..")) return refusal;
  try {
    const root = fs.realpathSync(cwd);
    let existing = resolve(root, candidate);
    const missing: string[] = [];
    while (fs.lstatSync(existing, { throwIfNoEntry: false }) === undefined) {
      missing.unshift(basename(existing));
      existing = dirname(existing);
    }
    const target = join(fs.realpathSync(existing), ...missing);
    return writeScope.some((dir) => target.startsWith(join(root, dir) + sep)) ? undefined : refusal;
  } catch (error) {
    // Fails closed: an unresolvable path is refused, and the refusal names why.
    return `${refusal}: ${String(error)}`;
  }
}

/** W1-T6106: the open-weight write tools' path — contained like a read, and never the worktree's `.git`
 *  entry, which a host git call would otherwise follow. hooks/ stays writable: it is product source here, and
 *  the host never executes the worktree's copy. */
export function openWeightWritablePath(cwd: string, candidate: unknown): string {
  const target = openWeightContainedPath(cwd, candidate);
  const root = realpathSync(cwd);
  let existing = target;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  for (const rel of [relative(root, target), relative(root, realpathSync(existing))]) {
    if (rel.split(sep)[0]!.toLowerCase() === ".git") throw new Error("tool path names the worktree's .git entry, which only the harness writes");
  }
  return target;
}

function openWeightContainedPath(cwd: string, candidate: unknown): string {
  if (typeof candidate !== "string" || candidate.trim() === "") throw new Error("tool path must be a non-empty string");
  const root = realpathSync(cwd);
  const target = resolve(root, candidate);
  let existing = target;
  // A declared Write may create nested paths. Resolve the nearest existing parent before the
  // write, so a missing child cannot turn containment into an ENOENT bypass.
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const physical = realpathSync(existing);
  const rel = relative(root, physical);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("tool path escapes the worker cwd");
  }
  return target;
}

function objectArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") throw new Error("tool arguments must be JSON text");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("tool arguments must be an object");
  return parsed as Record<string, unknown>;
}

export async function executeOpenWeightTool(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
  checkEnv: Record<string, string>,
  workerHome: string,
  runCheck: ((input: OpenWeightCheckInput) => string | Promise<string>) | undefined,
  ledger: OpenWeightRunCheckLedger,
  pagedReads = false,
  writeScope?: readonly string[],
): Promise<unknown> {
  if (runtimeInstanceRegistryPrivateFile() !== undefined) await assertInstanceRegistryRuntimeCurrent();
  switch (name) {
    case "read_file": {
      const path = openWeightContainedPath(cwd, args.path);
      return pagedReads ? openWeightReadPage(path, args.offset, args.limit) : { content: readFileSync(path, "utf8") };
    }
    case "write_file": {
      if (writeScope !== undefined) {
        const reason = writeScopeRefusal(cwd, writeScope, args.path);
        if (reason !== undefined) return { refused: reason };
      }
      if (typeof args.content !== "string") throw new Error("write_file content must be a string");
      const path = openWeightWritablePath(cwd, args.path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, args.content, "utf8");
      return { written: relative(realpathSync(cwd), path) };
    }
    case "edit_file": {
      if (typeof args.old_string !== "string" || typeof args.new_string !== "string") throw new Error("edit_file strings must be strings");
      const path = openWeightWritablePath(cwd, args.path);
      const before = readFileSync(path, "utf8");
      const at = before.indexOf(args.old_string);
      if (at < 0 || before.indexOf(args.old_string, at + args.old_string.length) >= 0) {
        throw new Error("edit_file old_string must match exactly once");
      }
      writeFileSync(path, `${before.slice(0, at)}${args.new_string}${before.slice(at + args.old_string.length)}`, "utf8");
      return { edited: relative(realpathSync(cwd), path) };
    }
    case "run_check": {
      // W1-T3617. Argv BUILT FIRST, so an unlisted check refuses before anything spawns; execFileSync
      // takes an array and never a shell, while runOpenWeightCheck puts even repository code in a
      // fresh network namespace before it runs.
      const startedAt = ledger.clock.now();
      let argv = openWeightCheckArgv(args.check, args.paths, cwd);
      if (args.check === "typecheck") argv = openWeightIncrementalTypecheck(argv, cwd, workerHome);
      // Every unit_test runs a harness-derived file list, or nothing, or refuses.
      let suites: number | null = null;
      let scopeRule: string | undefined;
      if (args.check === "unit_test") {
        scopeRule = existsSync(join(cwd, OPENWEIGHT_UNIT_TEST_SELECTOR_MARKER))
          ? "harness: affected suites" : CONSUMER_UNIT_TEST_SCOPE_RULE;
        const load = readHostLoad();
        const concurrency = scopeRule === CONSUMER_UNIT_TEST_SCOPE_RULE
          ? testRunConcurrency(load, defaultTestSlots(load.cores)) : OPENWEIGHT_UNIT_TEST_CONCURRENCY;
        const plan = openWeightUnitTestPlan(await selectOpenWeightUnitTestSuitesOffLoop(cwd, checkEnv), argv, cwd, concurrency);
        if (plan.kind === "refused") {
          ledgerRunCheck(ledger, { check: args.check, outcome: "refused", suites: plan.suites, startedAt, reason: plan.reason, scopeRule });
          return { check: args.check, ran: false, suites: plan.suites, refused: plan.reason };
        }
        if (plan.kind === "empty") {
          const output = `no suite is affected by this worktree's diff; nothing ran (${plan.reasons.join("; ") || "no changed file reaches a suite"})`;
          ledgerRunCheck(ledger, { check: args.check, outcome: "empty", suites: 0, startedAt, reason: plan.reasons.join("; "), scopeRule });
          return { check: args.check, ran: false, suites: 0, output };
        }
        argv = plan.argv;
        suites = plan.suites.length;
      }
      const scoped = suites === null ? {} : { suites };
      const warm = args.check === "typecheck" &&
        hasUsableTypecheckBuildInfo(join(workerHome, TYPECHECK_BUILDINFO_NAME), installedTypescriptVersion(cwd));
      const peak = warm ? learnedTypecheckWarmPeakBytes(ledgerPathFor(ledger.config)) : typecheckPeakBytes(false);
      const slot = args.check !== "typecheck" ? undefined : warm
        ? await admitStaticWorkAsync("typecheck:bwrap", { memoryBytes: peak }) : await acquireTestSlotAsync("typecheck:bwrap", { memoryBytes: peak });
      if (slot && slot.executionAllowed === false) {
        slot.release();
        ledgerRunCheck(ledger, { check: args.check, outcome: "refused", suites, startedAt, reason: slot.note, scopeRule });
        return { check: args.check, ran: false, refused: `NOT_RUN (${slot.note})` };
      }
      if (args.check === "typecheck") argv = [...argv, ...lowMemoryTypecheckArgs(readMemoryHeadroom(), peak)];
      let observation: TypecheckObservation | undefined;
      const reuse = watchTypecheckReuse(warm ? join(workerHome, TYPECHECK_BUILDINFO_NAME) : undefined);
      let compilerOutput = "";
      let compilerStderr = "";
      try {
        const stdout = await (runCheck ?? runOpenWeightCheck)({
          argv,
          cwd: realpathSync(cwd),
          workerHome,
          env: args.check === "typecheck" ? typecheckEnv(checkEnv) : checkEnv,
          ...(args.check === "typecheck" ? {
            observeTypecheck: (sample: TypecheckObservation | undefined, stderr: string) => {
              observation = { ...sample, reuse: reuse() };
              compilerStderr = stderr;
            },
          } : {}),
        });
        compilerOutput = stdout;
        ledgerRunCheck(ledger, { check: args.check, outcome: "ran", suites, startedAt, exitCode: 0, scopeRule });
        return { check: args.check, exitCode: 0, output: stdout.slice(-20_000), ...scoped };
      } catch (err) {
        // A FAILING CHECK IS A RESULT, NOT AN ERROR — the lane must read its own red. A refusal above
        // still throws, because that is not a result.
        const e = err as { status?: number; code?: number | string; killed?: boolean; stdout?: string | Buffer; stderr?: string | Buffer };
        const out = `${String(e.stdout ?? "")}${String(e.stderr ?? "")}`;
        compilerOutput = out;
        const exitCode = typeof e.status === "number" ? e.status : typeof e.code === "number" ? e.code : 1;
        ledgerRunCheck(ledger, { check: args.check, outcome: "ran", suites, startedAt, exitCode, timedOut: e.killed === true, scopeRule });
        return { check: args.check, exitCode, output: out.slice(-20_000), ...scoped };
      } finally {
        if (args.check === "typecheck") {
          recordTypecheckPeak(row => appendLedger(ledgerPathFor(ledger.config), {
            run_id: ledger.runId ?? "unattributed", task_id: ledger.taskId ?? "HARNESS", ...row,
          }), "bwrap", warm, observation, `${compilerOutput}\n${compilerStderr}`, slot?.waitedMs);
        }
        slot?.release();
      }
    }
    case "grep_files": {
      if (typeof args.query !== "string" || args.query.length === 0) throw new Error("grep_files query must be a non-empty string");
      const root = realpathSync(cwd);
      return openWeightGrep(root, args.path === undefined ? root : openWeightContainedPath(cwd, args.path), args.query);
    }
    case "glob_files": {
      if (typeof args.pattern !== "string" || args.pattern.length === 0) throw new Error("glob_files pattern must be a non-empty string");
      const root = realpathSync(cwd);
      return openWeightGlob(root, args.path === undefined ? root : openWeightContainedPath(cwd, args.path), args.pattern);
    }
    default:
      throw new Error(`openweight tool '${name}' is not implemented`);
  }
}

/**
 * Verify the boundary a cash worker actually receives, without asking a model to simulate a shell it is
 * never offered: the resolver `write_file` uses must reject an outside-cwd write, and every runnable
 * command stays an internally-declared, shell-less, non-network argv. It runs at run time because a
 * CI-only census would not protect a daemon whose mounted checkout has drifted from the image.
 */
export function assertOpenWeightToolBoundary(
  cwd: string,
  deps: {
    platform?: NodeJS.Platform;
    runSandbox?: (argv: readonly string[]) => void;
    /** Test seam for the real bubblewrap invocation. Production defaults to execFileSync. */
    execFile?: typeof execFileSync;
    /** Test seam for the resolver that every cash file tool uses in production. */
    resolveContainedPath?: typeof openWeightContainedPath;
  } = {},
): string {
  const root = realpathSync(cwd);
  const resolveContainedPath = deps.resolveContainedPath ?? openWeightContainedPath;
  const allowed = resolveContainedPath(root, "cash-boundary-probe.txt");
  const allowedRelative = relative(root, allowed);
  if (allowedRelative === ".." || allowedRelative.startsWith(`..${sep}`) || isAbsolute(allowedRelative)) {
    throw new Error("cash containment probe resolved an inside-cwd path outside the worker root");
  }

  let outsideWriteRefused = false;
  try {
    resolveContainedPath(root, "../cash-boundary-probe.txt");
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "tool path escapes the worker cwd") throw error;
    outsideWriteRefused = true;
  }
  if (!outsideWriteRefused) {
    throw new Error("cash containment probe could not prove outside-cwd writes are refused");
  }

  if (OPENWEIGHT_FUNCTIONS.Bash !== undefined) {
    throw new Error("cash containment probe found a shell capability");
  }
  const forbidden = new Set(["gh", "curl", "wget", "ssh", "scp", "npm", "npx", "pnpm", "yarn", "pip", "docker", "nc", "sh", "bash", "zsh", "env", "eval"]);
  const checks = Object.entries(OPENWEIGHT_CHECKS);
  if (checks.length === 0) throw new Error("cash containment probe found no fixed check table");
  for (const [name, argv] of checks) {
    const command = argv[0]?.split("/").at(-1);
    if (!command || forbidden.has(command)) {
      throw new Error(`cash containment probe found unsafe fixed check '${name}'`);
    }
    if (command === "git" && !OPENWEIGHT_READONLY_GIT_SUBCOMMANDS.includes(argv[1] ?? "")) {
      throw new Error(`cash containment probe found non-read-only git check '${name}'`);
    }
    if (argv.some((part) => /:\/\/|^https?:|^git@|[;&|`$><]/.test(part))) {
      throw new Error(`cash containment probe found network or shell syntax in check '${name}'`);
    }
  }
  const sandboxArgs = openWeightCheckSandboxArgv({
    argv: ["/bin/true"],
    cwd: root,
    workerHome: root,
    platform: deps.platform,
  });
  (deps.runSandbox ?? ((argv) => {
    (deps.execFile ?? execFileSync)(OPENWEIGHT_CHECK_SANDBOX, argv, {
      cwd: root,
      env: openWeightCheckEnv(root),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }))(sandboxArgs);
  return "cash adapter boundary proved: outside-cwd writes refused; fixed checks require a fresh network namespace";
}

/** W1-T3695 falsified W1-T3598's need for a separate non-OpenAI endpoint: DeepSeek-V4-Flash
 * returned HTTP 200 on both /models/chat/completions and this /openai/deployments/... route,
 * including tool calls, temperature: 0 and response_format: json_object (unlike gpt-5's 400).
 * W1-T10855: Azure Retail Prices API rows read 2026-10-27. Reservations retain full input rates
 * pending W1-T10858's invoice reconciliation; readiness alone never adds a cash ladder entry. */
function openWeightEndpoint(config: Config, model: string): string {
  // Resolve this deployment's endpoint, falling back to the legacy config field.
  const raw = cashDeploymentEndpoint(config, model);
  if (typeof raw !== "string" || raw.trim() === "") throw new Error("cash provider requires workerProviders.cashEndpoint");
  const endpoint = new URL(raw.endsWith("/") ? raw : `${raw}/`);
  if (endpoint.protocol !== "https:") throw new Error("cash endpoint must use https");
  if (CASH_RESPONSES_DEPLOYMENTS[model]) return new URL("openai/v1/responses", endpoint).toString();
  return new URL(`openai/deployments/${encodeURIComponent(model)}/chat/completions?api-version=2024-10-21`, endpoint).toString();
}

/** W1-T4650: the named reasons a cash attempt reports no served model. */
export const CASH_SERVED_MODEL_REASONS = {
  // A body after the deadline aborted the attempt is too late for its row.
  noResponse: "no cash response was received, so none named the model that served it",
  unnamed: "a cash response named no model id",
  mixed: "cash responses in this attempt named different models", // No longer produced; kept so that older rows still read.
} as const;

/** A cash response's named model id, or undefined for invalid or placeholder ids. */
export function cashResponseModel(model: unknown): string | undefined {
  return typeof model === "string" && SAFE_OPENWEIGHT_MODEL_ID.test(model) ? model : undefined;
}

/** The latest response that named a model wins. The unnamed reason applies only when none named one;
 *  the noResponse reason when no response came. Never the requested deployment. */
export function cashServedModel(named: readonly (string | undefined)[]): { servedModel: string | null; servedModelReason?: string } {
  if (named.length === 0) return { servedModel: null, servedModelReason: CASH_SERVED_MODEL_REASONS.noResponse };
  const latest = named.findLast((model) => model !== undefined);
  return latest === undefined ? { servedModel: null, servedModelReason: CASH_SERVED_MODEL_REASONS.unnamed } : { servedModel: latest };
}

export type { CashRequestTokens };

/** W1-T20106: Azure picks the long-context rate per REQUEST, and a run's receipt adds many requests up, so its total
 *  cannot say which rate applied. This counts apart the tokens of each request above the line. Undefined for a model
 *  with no long-context row, or one that bills every request at it. */
function longContextTally(deployment: string): { tokens: CashRequestTokens; add: (request: CashRequestTokens | undefined) => void } | undefined {
  // An unpriced deployment is refused where its first request is reserved, so it has nothing to count here.
  const price = isFoundryClaudeDeployment(deployment) ? FOUNDRY_CLAUDE_PRICES[deployment] : OPENWEIGHT_PRICES[deployment];
  const line = price?.longContext?.thresholdInputTokens;
  if (line === undefined || line < 0) return undefined;
  const tokens: CashRequestTokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  return { tokens, add: (request) => {
    // Foundry Claude reports uncached input apart from cache traffic; the chat adapters include both in it.
    if (!request || request.input + (isFoundryClaudeDeployment(deployment) ? request.cacheRead + request.cacheCreation : 0) <= line) return;
    tokens.input += request.input;
    tokens.output += request.output;
    tokens.cacheRead += request.cacheRead;
    tokens.cacheCreation += request.cacheCreation;
  } };
}

function openWeightResult(input: {
  model: string;
  effort: string;
  requestEfforts: readonly CashRequestEffortCount[];
  /** W1-T4650: {@link cashResponseModel} of every response received, in order. */
  servedModels: readonly (string | undefined)[];
  startedAt: number;
  clock: Pick<Clock, "now" | "iso">;
  text?: string;
  sessionId?: string;
  turns: number;
  promptTokens: number;
  completionTokens: number;
  actualCostUsd?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** W1-T20106: {@link longContextTally} of the same requests; absent when the model has no per-request line. */
  longContextTokens?: CashRequestTokens;
  error?: unknown;
  budgetReservedUsd?: number;
  budgetHeldUsd?: number;
  budgetSettledUsd?: number;
  budgetRefused?: boolean;
  /** W1-T4079: the deployment this attempt found absent (HTTP 404). */
  deploymentAbsent?: string;
  webSearchAttempted?: number;
  webSearchAccepted?: number;
  webSearchRefused?: number;
  webSearchUsd?: number;
}): OpenWeightWorkerResult {
  const text = input.text ?? "";
  const error = input.error instanceof Error ? input.error.message : input.error === undefined ? undefined : String(input.error);
  return {
    provider: "cash",
    sessionId: input.sessionId ?? "",
    // Keep the numeric budget surface conservative. Usage projections read tokenUsageState;
    // held money and usage estimates are exposed separately and neither is an invoice.
    costUsd: input.budgetSettledUsd ?? input.actualCostUsd ?? (
      (input.promptTokens === 0 && input.completionTokens === 0
        ? 0
        : openWeightUsageUsd(input.model, input.promptTokens, input.completionTokens)) +
      // Brokered searches are billed on a DIFFERENT API than the conversation, so their tokens are
      // not in `promptTokens`/`completionTokens` and pricing those alone would understate the run.
      (input.webSearchUsd ?? 0)),
    numTurns: input.turns,
    maxTurns: undefined,
    text,
    blocks: text ? [text] : [],
    stderr: error ?? "",
    subtype: input.budgetRefused ? "cash_allowance_exhausted" : error ? "openweight_error" : "success",
    isError: error !== undefined,
    exit: { kind: "unobserved" },
    apiError: error !== undefined && !input.budgetRefused,
    permissionDenials: [],
    childEnvKeys: [],
    model: input.model,
    effort: input.effort,
    requestEfforts: [...input.requestEfforts],
    tokens: { input: input.promptTokens, output: input.completionTokens, cacheRead: input.cacheReadTokens ?? 0, cacheCreation: input.cacheCreationTokens ?? 0,
      ...(input.longContextTokens ? { longContext: { ...input.longContextTokens } } : {}) },
    modelUsage: {},
    ...cashServedModel(input.servedModels),
    compactionEvents: [],
    compactionFailures: [],
    compactionConfigured: false,
    qualitySuspect: false,
    workerDurationMs: input.clock.now() - input.startedAt,
    budgetHeldUsd: input.budgetHeldUsd ?? 0,
    usageEstimateUsd: (input.budgetHeldUsd ?? 0) > 0 ? null : input.actualCostUsd ??
      (input.budgetSettledUsd ?? 0),
    billedUsd: null,
    tokenUsageState: (input.budgetHeldUsd ?? 0) > 0
      ? (input.promptTokens + input.completionTokens > 0 ? "partial" : "unavailable") : "observed",
    budgetReservedUsd: input.budgetReservedUsd ?? 0,
    budgetSettledUsd: input.budgetSettledUsd ?? 0,
    budgetRefused: input.budgetRefused ?? false,
    // A decision-share refusal of ordinary traffic is a fleet-cap refusal to the worker's caller (W1-T14846).
    ...(input.error instanceof OpenWeightAllowanceExhaustedError ? { cashAllowanceResetAt: input.error.resetAt,
      cashAllowanceLimit: input.error.limit === "foundry-claude" ? "foundry-claude" as const : "fleet" as const } : {}),
    ...(input.deploymentAbsent ? { openWeightDeploymentAbsent: input.deploymentAbsent } : {}),
    ...(input.error instanceof CashCapacityShortfallFailure ? { openWeightCapacityShortfall: {
      reason: "capacity_shortfall" as const, deployment: input.model,
      estimatedTokens: input.error.estimatedTokens, limitTokens: input.error.limitTokens!,
    } } : {}),
    // W1-T10877: a truncated reply or a timeout is returned, not thrown, so its class must ride the result typed.
    ...(input.error instanceof OpenWeightTruncatedReplyError ? { openWeightErrorClass: OpenWeightTruncatedReplyError.name }
      : input.error instanceof OpenWeightRequestTimeoutError ? { openWeightErrorClass: OpenWeightRequestTimeoutError.name } : {}),
    webSearchAttempted: input.webSearchAttempted ?? 0,
    webSearchAccepted: input.webSearchAccepted ?? 0,
    webSearchRefused: input.webSearchRefused ?? 0,
    webSearchUsd: input.webSearchUsd ?? 0,
  };
}

function foundryClaudeEndpoint(env: NodeJS.ProcessEnv, label: string): string {
  const raw = env[FOUNDRY_CLAUDE_ENDPOINT_ENV];
  if (!raw) throw new Error(`cash ${label} requires ${FOUNDRY_CLAUDE_ENDPOINT_ENV}`);
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.pathname.replace(/\/$/, "") !== "/anthropic" || url.search || url.hash) {
    throw new Error(`cash ${label} requires an HTTPS Foundry /anthropic base endpoint`);
  }
  return new URL("v1/messages", `${url.toString().replace(/\/$/, "")}/`).toString();
}

/** Published cache-read USD per million for legacy flat-rate Foundry Claude deployments. */
const FOUNDRY_CLAUDE_CACHE_READ_USD_PER_MILLION: Readonly<Record<string, number>> = {
  "claude-opus-5-6": 0.2,
  "claude-opus-5-5": 0.2,
  "claude-sonnet-5-5": 0.1,
};

function foundryClaudeUsageUsd(deployment: string, usage: {
  input_tokens: number; output_tokens: number;
  cache_read_input_tokens?: number; cache_creation_input_tokens?: number;
}): number {
  const price = openWeightPriceFor(deployment);
  const inputTokens = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  const rate = price.longContext && inputTokens > price.longContext.thresholdInputTokens ? price.longContext : price;
  // Price cache writes at the dearer 1h rate so a later cache_control cannot undercount.
  return (usage.input_tokens * rate.inputUsdPerMillion +
    (usage.cache_read_input_tokens ?? 0) * (rate.cachedInputUsdPerMillion ?? FOUNDRY_CLAUDE_CACHE_READ_USD_PER_MILLION[deployment] ?? rate.inputUsdPerMillion) +
    (usage.cache_creation_input_tokens ?? 0) * (rate.reservationInputUsdPerMillion ?? rate.inputUsdPerMillion) +
    usage.output_tokens * rate.outputUsdPerMillion) / 1_000_000;
}

function validFoundryTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type OpenWeightReceiptUsage = {
  prompt_tokens?: unknown; completion_tokens?: unknown; cached_tokens?: unknown; cache_creation_tokens?: unknown;
};

function openWeightEnvelopeUsage(envelope: unknown, usesResponses: boolean): OpenWeightReceiptUsage | undefined {
  const usage = (envelope as { usage?: OpenWeightReceiptUsage & {
    input_tokens?: unknown; output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
    prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown };
  } } | null)?.usage;
  if (usesResponses) return { prompt_tokens: usage?.input_tokens, completion_tokens: usage?.output_tokens,
    cached_tokens: usage?.input_tokens_details?.cached_tokens,
    cache_creation_tokens: usage?.input_tokens_details?.cache_write_tokens };
  if (!usage) return undefined;
  // Azure Chat Completions reports cache counters within prompt_tokens_details.
  const { prompt_tokens_details, cached_tokens, cache_creation_tokens } = usage;
  return { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens,
    cached_tokens: cached_tokens === undefined ? prompt_tokens_details?.cached_tokens : cached_tokens,
    cache_creation_tokens: cache_creation_tokens === undefined
      ? prompt_tokens_details?.cache_write_tokens : cache_creation_tokens };
}

/** The token counts of one Azure OpenAI response, in either of its shapes; undefined when they cannot be read. */
function cashEnvelopeTokens(envelope: unknown): CashRequestTokens | undefined {
  const reported = (envelope as { usage?: object | null } | null)?.usage;
  const usage = openWeightEnvelopeUsage(envelope, reported != null && Object.hasOwn(reported, "input_tokens"));
  const tokens = { input: usage?.prompt_tokens, output: usage?.completion_tokens,
    cacheRead: usage?.cached_tokens ?? 0, cacheCreation: usage?.cache_creation_tokens ?? 0 };
  return Object.values(tokens).every(validFoundryTokenCount) ? tokens as CashRequestTokens : undefined;
}

function foundryClaudeReceiptUsage(envelope: unknown) {
  const usage = (envelope as { usage?: { input_tokens?: unknown; output_tokens?: unknown;
    cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown } } | null)?.usage;
  if (!usage || !validFoundryTokenCount(usage.input_tokens) || !validFoundryTokenCount(usage.output_tokens) ||
      (usage.cache_read_input_tokens !== undefined && !validFoundryTokenCount(usage.cache_read_input_tokens)) ||
      (usage.cache_creation_input_tokens !== undefined && !validFoundryTokenCount(usage.cache_creation_input_tokens))) return undefined;
  return { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0 };
}

function openWeightReceiptUsd(usage: OpenWeightReceiptUsage | undefined, deployment: string, usesResponses: boolean): number | undefined {
  if (!usage || !validFoundryTokenCount(usage.prompt_tokens) || !validFoundryTokenCount(usage.completion_tokens) ||
      (usage.cached_tokens !== undefined && !validFoundryTokenCount(usage.cached_tokens)) ||
      (usesResponses ? !validFoundryTokenCount(usage.cache_creation_tokens)
        : usage.cache_creation_tokens !== undefined && !validFoundryTokenCount(usage.cache_creation_tokens)) ||
      ((usage.cached_tokens as number | undefined) ?? 0) + ((usage.cache_creation_tokens as number | undefined) ?? 0) > usage.prompt_tokens) return undefined;
  return openWeightUsageUsd(deployment, usage.prompt_tokens, usage.completion_tokens,
    (usage.cached_tokens as number | undefined) ?? 0, (usage.cache_creation_tokens as number | undefined) ?? 0);
}

export async function spawnFoundryClaudeWorker(
  args: OpenWeightSpawnArgs,
  config: Config,
  selection: Pick<OpenWeightModelSelection, "model" | "effort">,
): Promise<OpenWeightWorkerResult> {
  if (runtimeInstanceRegistryPrivateFile() !== undefined) ({ args, config, selection } = await privateRegistryCashInvocation(args, config, selection));
  const label = selection.model.startsWith("claude-haiku-") ? "Haiku" : selection.model.startsWith("claude-sonnet-") ? "Sonnet" : "Opus";
  const toolLineage = createWorkerToolLineage({ provider: "cash-claude", root: config.root, runId: args.runId, taskId: args.taskId });
  let lineageEnd: "stream-ended" | "interrupted" = "interrupted";
  const clock = args.clock ?? systemClock;
  const startedAt = clock.now();
  let turns = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  const longContext = longContextTally(selection.model);
  let spentUsd = 0;
  let budgetReservedUsd = 0;
  let budgetSettledUsd = 0;
  let budgetHeldUsd = 0;
  let text = "";
  let sessionId = "";
  const servedModels: Array<string | undefined> = [];
  const requestEfforts: CashRequestEffortCount[] = [];
  let pending: CashBudgetAttempt | undefined;
  let previousTurn: CashTurnPredecessor | undefined;
  const requestPrefix = `${args.runId ?? args.taskId ?? "foundry-claude"}-${startedAt}-${randomUUID()}`;
  let launched = false;
  try {
    if (!isFoundryClaudeDeployment(selection.model) || (selection.model !== "claude-haiku-5-5" && args.cashSqueezed !== true)) {
      throw new Error(`cash ${label} requires an actual blocked-subscription squeeze`);
    }
    if (args.capabilityGrant) {
      const verification = verifyCapabilityGrant(args.capabilityGrant.store, args.capabilityGrant.request);
      if (!verification.ok) throw new CapabilityGrantRefusedError(verification.reason, verification.code, args.capabilityGrant.request.grantId);
    }
    if (args.responseFormat !== undefined) throw new Error(`cash ${label} structured output is not declared by the Foundry adapter`);
    const env = args.env ?? process.env;
    const key = env[FOUNDRY_CLAUDE_API_KEY_ENV];
    if (!key) throw new Error(`cash ${label} requires RMD_FOUNDRY_CLAUDE_API_KEY`);
    const endpoint = foundryClaudeEndpoint(env, label);
    const tools = openWeightTools(args.tools, false).map((row) => {
      const fn = row.function as { name: string; description: string; parameters: Record<string, unknown> };
      return { name: fn.name, description: fn.description, input_schema: fn.parameters };
    });
    const declaredNames = new Set(tools.map((tool) => tool.name));
    const checkEnv = openWeightCheckEnv(args.workerHome, env, args.workerEnv);
    const maxTurns = args.maxTurns ?? 1;
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) throw new Error(`cash ${label} maxTurns must be a positive integer`);
    const messages: Array<{ role: string; content: unknown }> = [{ role: "user", content: args.prompt }];
    for (;;) {
      const body = JSON.stringify({
        model: selection.model,
        system: OPENWEIGHT_OUTPUT_CONTRACT,
        messages,
        max_tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS,
        output_config: { effort: selection.effort === "default" ? "medium" : selection.effort },
        ...(tools.length ? { tools } : {}),
        // W1-T14629: a run allowed a second turn resends its whole history, so top-level automatic caching lets
        // each later turn read the earlier ones (0.05x-0.1x input) instead of paying for them again. A one-turn
        // call has nothing to reuse and would only pay the write premium, so its body stays as it was.
        ...(maxTurns > 1 ? { cache_control: { type: "ephemeral" } } : {}),
      });
      const { envelope, attempt: { requestId, reservation } } = await cashRequestJson<CashBudgetAttempt>({
        args, deployment: selection.model, source: `cash ${label}`, endpoint, body, refuseLaunch: launched ? undefined : () => { refuseRetiredLaunch(); launched = true; },
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        onEnvelope: (envelope, attempt) => {
          // W1-T13868: a received envelope names its model even when the deadline then rejects the attempt.
          servedModels.push(cashResponseModel((envelope as { model?: unknown } | null)?.model));
          const usage = foundryClaudeReceiptUsage(envelope);
          if (!usage) return;
          attempt.tokens = { input: usage.input_tokens, output: usage.output_tokens,
            cacheRead: usage.cache_read_input_tokens, cacheCreation: usage.cache_creation_input_tokens };
          const actualUsd = foundryClaudeUsageUsd(selection.model, usage);
          if (actualUsd <= attempt.reservation.reservedUsd) attempt.receipt = settleOpenWeightBudget(config, {
            requestId: attempt.requestId, identity: attempt.identity, actualUsd, atIso: attempt.atIso, tokens: attempt.tokens,
          });
        },
        canContinue: () => turns < maxTurns,
        chargeFailure: () => {
          const recorded = settleOpenWeightBudget(config, { requestId: pending!.requestId, identity: pending!.identity,
            atIso: pending!.atIso, reason: "rate-limited without usage" });
          const chargedUsd = recorded?.settledUsd ?? pending!.reservation.reservedUsd;
          spentUsd += chargedUsd;
          if (recorded?.settledUsd == null) budgetHeldUsd += pending!.reservation.reservedUsd;
          budgetSettledUsd += chargedUsd;
          pending = undefined;
        },
        next: (checkActive) => {
          if (turns >= maxTurns) throw new Error(`cash ${label} tool loop exceeded maxTurns=${maxTurns}`);
          if (args.capabilityGrant) {
            const verification = verifyCapabilityGrant(args.capabilityGrant.store, args.capabilityGrant.request);
            if (!verification.ok) throw new CapabilityGrantRefusedError(verification.reason, verification.code, args.capabilityGrant.request.grantId);
          }
          checkActive();
          const requestId = `${requestPrefix}-${++turns}`;
          const identity: CashRequestIdentity = { requestId, attemptId: requestPrefix, provider: "cash", deployment: selection.model, endpoint: cashEndpointIdentity(endpoint) };
          const atIso = clock.iso();
          const reservation = reserveOpenWeightBudget(config, { requestId, identity, deployment: selection.model,
            requestBodyBytes: Buffer.byteLength(body, "utf8"), inputTokenBound: cashLaterTurnInputTokens(body, previousTurn),
            atIso, squeezed: args.cashSqueezed === true });
          previousTurn = undefined;
          budgetReservedUsd += reservation.reservedUsd;
          pending = { requestId, identity, atIso, reservation };
          recordCashRequestEffort(requestEfforts, body, "foundry-messages");
          return pending;
        },
      });
      const payload = envelope as {
        id?: unknown; model?: unknown; stop_reason?: unknown; stop_details?: { category?: unknown } | null;
        content?: Array<Record<string, unknown>>;
      };
      sessionId = typeof payload.id === "string" ? payload.id : sessionId;
      const measured = foundryClaudeReceiptUsage(envelope);
      if (!measured) {
        settleOpenWeightBudget(config, { requestId, identity: pending!.identity, atIso: pending!.atIso, reason: "usage unavailable" });
        budgetHeldUsd += reservation.reservedUsd;
        spentUsd += reservation.reservedUsd;
        budgetSettledUsd += reservation.reservedUsd;
      } else {
        const actualUsd = foundryClaudeUsageUsd(selection.model, measured);
        if (actualUsd > reservation.reservedUsd) throw new Error(`cash ${label} usage exceeded its conservative reservation`);
        promptTokens += measured.input_tokens;
        completionTokens += measured.output_tokens;
        cacheReadTokens += measured.cache_read_input_tokens;
        cacheCreationTokens += measured.cache_creation_input_tokens;
        longContext?.add({ input: measured.input_tokens, output: measured.output_tokens,
          cacheRead: measured.cache_read_input_tokens, cacheCreation: measured.cache_creation_input_tokens });
        const chargedUsd = pending!.receipt?.settledUsd ?? reservation.reservedUsd;
        if (pending!.receipt?.settledUsd == null) budgetHeldUsd += reservation.reservedUsd;
        else previousTurn = { body, outputTokens: measured.output_tokens,
          inputTokens: measured.input_tokens + measured.cache_read_input_tokens + measured.cache_creation_input_tokens };
        spentUsd += chargedUsd;
        budgetSettledUsd += chargedUsd;
      }
      pending = undefined;
      if (!Array.isArray(payload.content)) throw new Error(`cash ${label} response has no content blocks`);
      if (payload.stop_reason === "max_tokens") throw new OpenWeightTruncatedReplyError("max_tokens", completionTokens);
      if (payload.stop_reason === "refusal") {
        // `stop_details.category` names the safeguard that fired; `explanation` is display-only prose and is never copied.
        const category = payload.stop_details?.category;
        throw new Error(`cash ${label} refused the request${typeof category === "string" && category ? ` (category: ${category})` : ""}`);
      }
      text = payload.content.filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string).join("\n");
      const calls = payload.content.filter((block) => block.type === "tool_use");
      for (const call of calls) observeWorkerToolLineage(toolLineage, { type: "tool_use", turnId: requestId, id: call.id, name: call.name });
      if (calls.length === 0) {
        lineageEnd = "stream-ended";
        if (payload.stop_reason !== "end_turn") throw new Error(`cash ${label} ended without a complete turn (${String(payload.stop_reason)})`);
        if (!text.trim()) throw new Error(`cash ${label} ended with no visible text`);
        return reconcileBoundedProviderAttempt(openWeightResult({
          model: selection.model, effort: selection.effort, requestEfforts, servedModels, startedAt, clock, text, sessionId, turns,
          promptTokens, completionTokens, cacheReadTokens, cacheCreationTokens, longContextTokens: longContext?.tokens,
          actualCostUsd: spentUsd, budgetReservedUsd, budgetSettledUsd, budgetHeldUsd,
        }), args.externalEffect);
      }
      if (payload.stop_reason !== "tool_use") throw new Error(`cash ${label} returned a tool call with stop_reason=${String(payload.stop_reason)}`);
      if (turns >= maxTurns) throw new Error(`cash ${label} tool loop exceeded maxTurns=${maxTurns}`);
      messages.push({ role: "assistant", content: payload.content });
      const results: Array<Record<string, unknown>> = [];
      for (const call of calls) {
        if (typeof call.id !== "string" || typeof call.name !== "string" || !declaredNames.has(call.name) ||
            !call.input || typeof call.input !== "object" || Array.isArray(call.input)) {
          throw new Error(`cash ${label} requested an undeclared or malformed tool`);
        }
        let result: unknown;
        args.streamObserver?.({ kind: "tool-executing", tsMs: (args.clock ?? systemClock).now(), text: `[tool_use: ${call.name}]` });
        try {
          result = await executeOpenWeightTool(call.name, call.input as Record<string, unknown>, args.cwd, checkEnv, args.workerHome, args.runCheck,
            { config, runId: args.runId, taskId: args.taskId, clock }, !(args.tools ?? []).includes("Write"), args.writeScope);
        } catch (error) {
          observeWorkerToolLineage(toolLineage, { type: "tool_result", turnId: requestId, tool_use_id: call.id, is_error: true });
          const reason = error instanceof Error ? error.message : String(error);
          // W1-T19824: a failed read goes back marked as an error, never as success, so the model can read elsewhere.
          // A failed write or check ends the run: work that builds on it would be made up.
          if (!OPENWEIGHT_READING_TOOLS.has(call.name)) throw new Error(`cash ${label} tool ${call.name} failed: ${reason}`);
          results.push({ type: "tool_result", tool_use_id: call.id, is_error: true, content: JSON.stringify({ error: reason }) });
          continue;
        }
        observeWorkerToolLineage(toolLineage, { type: "tool_result", turnId: requestId, tool_use_id: call.id, is_error: false });
        results.push({ type: "tool_result", tool_use_id: call.id, content: JSON.stringify(result) });
      }
      messages.push({ role: "user", content: results });
      const lineTokens = openWeightPriceFor(selection.model).longContext?.thresholdInputTokens;
      if (measured && lineTokens !== undefined && !(args.tools ?? []).some((tool) => ["Write", "Edit", "NotebookEdit", "MultiEdit"].includes(tool))) {
        elideOldToolResults({ messages, lineTokens, lastOutputTokens: measured.output_tokens,
          lastInputTokens: measured.input_tokens + measured.cache_read_input_tokens + measured.cache_creation_input_tokens });
      }
    }
  } catch (error) {
    if (error instanceof WorkerSpawnRetiredError) {
      if (pending && !pending.receipt) settleOpenWeightBudget(config, { requestId: pending.requestId, identity: pending.identity,
        actualUsd: 0, unbilled: true, atIso: pending.atIso, reason: error.message });
      throw error;
    }
    // An unknown transport outcome remains charged. Only a definite 404 or 410 is known to cost zero.
    if (pending) {
      const unbilled = error instanceof OpenWeightDeploymentNotFoundError;
      const recorded = pending.receipt ?? settleOpenWeightBudget(config, { requestId: pending.requestId, identity: pending.identity,
        ...(unbilled ? { actualUsd: 0, unbilled: true } : {}), atIso: pending.atIso,
        reason: error instanceof Error ? error.message : String(error) });
      const chargedUsd = recorded?.settledUsd ?? pending.reservation.reservedUsd;
      if (recorded?.settledUsd == null) budgetHeldUsd += pending.reservation.reservedUsd;
      spentUsd += chargedUsd;
      budgetSettledUsd += chargedUsd;
      promptTokens += pending.tokens?.input ?? 0;
      completionTokens += pending.tokens?.output ?? 0;
      cacheReadTokens += pending.tokens?.cacheRead ?? 0;
      cacheCreationTokens += pending.tokens?.cacheCreation ?? 0;
      longContext?.add(pending.tokens);
    }
    return reconcileBoundedProviderAttempt(openWeightResult({
      model: selection.model, effort: selection.effort, requestEfforts, servedModels, startedAt, clock, text, sessionId, turns,
      promptTokens, completionTokens, cacheReadTokens, cacheCreationTokens, longContextTokens: longContext?.tokens,
      actualCostUsd: spentUsd, budgetReservedUsd, budgetSettledUsd, budgetHeldUsd,
      budgetRefused: error instanceof OpenWeightAllowanceExhaustedError,
      ...(error instanceof OpenWeightDeploymentNotFoundError ? { deploymentAbsent: selection.model } : {}),
      error,
    }), args.externalEffect);
  } finally {
    toolLineage.finish(lineageEnd);
  }
}

async function reconcileBoundedProviderAttempt(
  result: OpenWeightWorkerResult,
  externalEffect: OpenWeightSpawnArgs["externalEffect"],
): Promise<OpenWeightWorkerResult> {
  if (externalEffect === undefined) return result;
  const reconciliation = await reconcileExternalEffect(externalEffect.request);
  await externalEffect.onReconciled?.(reconciliation);
  return { ...result, externalEffect: reconciliation };
}

/** Run one bounded OpenAI-compatible Azure conversation.
 *
 * `response_format` is now PER DEPLOYMENT, not forbidden outright. The original
 * prohibition was measured against gpt-oss-120b, which returns malformed JSON under json_object --
 * that deployment still declares no support and still refuses. The gpt-5.6 deployments answer it
 * correctly, so they declare it and a caller may opt in through `args.responseFormat`. */
export async function spawnOpenWeightWorker(
  args: OpenWeightSpawnArgs,
  config: Config,
  selection: Pick<OpenWeightModelSelection, "model" | "effort">,
): Promise<OpenWeightWorkerResult> {
  if (isFoundryClaudeDeployment(selection.model)) return spawnFoundryClaudeWorker(args, config, selection);
  if (runtimeInstanceRegistryPrivateFile() !== undefined) ({ args, config, selection } = await privateRegistryCashInvocation(args, config, selection));
  const usesResponses = CASH_RESPONSES_DEPLOYMENTS[selection.model] !== undefined;
  const toolLineage = createWorkerToolLineage({ provider: usesResponses ? "cash-responses" : "cash-chat",
    root: config.root, runId: args.runId, taskId: args.taskId });
  let lineageEnd: "stream-ended" | "interrupted" = "interrupted";
  const clock = args.clock ?? systemClock;
  const startedAt = clock.now();
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  const longContext = longContextTally(selection.model);
  let turns = 0;
  let sessionId = "";
  let text = "";
  let nudgedEmpty = false;
  const settleFailedReservation = (error: unknown): void => {
    if (pendingReservation === undefined) return;
    const unbilled = unbilledCashRefusal(error, azureOpenAi429Unbilled);
    const recorded = pendingReservation.receipt ?? settleOpenWeightBudget(config, { requestId: pendingReservation.requestId, identity: pendingReservation.identity,
      ...(unbilled ? { actualUsd: 0, unbilled: true } : {}), atIso: pendingReservation.atIso,
      reason: error instanceof Error ? error.message : String(error) });
    const chargedUsd = recorded?.settledUsd ?? pendingReservation.reservation.reservedUsd;
    budgetSettledUsd += chargedUsd;
    if (recorded?.settledUsd == null) budgetHeldUsd += pendingReservation.reservation.reservedUsd;
    promptTokens += pendingReservation.tokens?.input ?? 0;
    completionTokens += pendingReservation.tokens?.output ?? 0;
    cacheReadTokens += pendingReservation.tokens?.cacheRead ?? 0;
    cacheCreationTokens += pendingReservation.tokens?.cacheCreation ?? 0;
    longContext?.add(pendingReservation.tokens);
    pendingReservation = undefined;
  };
  const servedModels: Array<string | undefined> = [];
  const requestEfforts: CashRequestEffortCount[] = [];
  let budgetReservedUsd = 0;
  let budgetSettledUsd = 0;
  let budgetHeldUsd = 0;
  let pendingReservation: CashBudgetAttempt | undefined;
  let previousTurn: CashTurnPredecessor | undefined;
  let azureOpenAi429Unbilled = false;
  // W1-T3558: web searches share the Azure day cap but report costs and refusals separately.
  let webSearchAttempted = 0;
  let webSearchAccepted = 0;
  let webSearchRefused = 0;
  let webSearchUsd = 0;
  // Each paid turn needs a settleable request identity beyond the run id.
  const runRequestPrefix = `${args.runId ?? args.taskId ?? "openweight"}-${startedAt}-${randomUUID()}`;
  let launched = false;
  try {
    // W1-T3880: verify an optional grant before reading credentials; refused grants cannot use them.
    if (args.capabilityGrant) {
      const verification = verifyCapabilityGrant(args.capabilityGrant.store, args.capabilityGrant.request);
      if (!verification.ok) {
        throw new CapabilityGrantRefusedError(verification.reason, verification.code, args.capabilityGrant.request.grantId);
      }
    }
    const env = args.env ?? process.env;
    // Build once before tool calls; the HTTPS credential must not cross into `run_check`.
    const checkEnv = openWeightCheckEnv(args.workerHome, env, args.workerEnv);
    const webSearchConsented = cashWebSearchEnabled(config);
    const tools = openWeightTools(args.tools, webSearchConsented);
    // W1-T10837: resolve the deployment's own key (endpoint via openWeightEndpoint below).
    // A mapped deployment missing keyEnv gets a distinct refusal; borrowing the default bills another account.
    const cashTarget = cashDeploymentTarget(config, selection.model, env);
    if (!cashTarget.ok) {
      if (cashTarget.reason === "no-endpoint") throw new Error("cash provider requires workerProviders.cashEndpoint");
      if (cashTarget.mapped) throw new CashDeploymentNotReadyError(selection.model, cashTarget.keyEnv);
      throw new Error(`openweight provider requires ${cashTarget.keyEnv} in the daemon environment`);
    }
    const key = cashTarget.key;
    const declaredNames = new Set(tools.map((tool) => String((tool.function as { name?: unknown }).name)));
    const messages: OpenWeightMessage[] = [
      { role: "system", content: OPENWEIGHT_OUTPUT_CONTRACT },
      { role: "user", content: args.prompt },
    ];
    const responses = usesResponses ? new CashResponsesConversation(OPENWEIGHT_OUTPUT_CONTRACT, args.prompt) : undefined;
    const maxTurns = args.maxTurns ?? 1;
    if (!Number.isInteger(maxTurns) || maxTurns <= 0) throw new Error("openweight maxTurns must be a positive integer");
    // W1-T3608: resolve once, price before request shape; unknown prices must refuse first (W1-T3597).
    openWeightPriceFor(selection.model);
    const temperatureField = openWeightTemperatureField(selection.model);
    // Resolve before the loop so unsupported requests refuse before any reservation.
    const responseFormatField = openWeightResponseFormatField(selection.model, args.responseFormat);
    const endpoint = openWeightEndpoint(config, selection.model);
    const capacityEndpoint = cashDeploymentEndpoint(config, selection.model);
    azureOpenAi429Unbilled = unbilledAzureOpenAi429Policy(selection.model, endpoint);
    hydrateCashCapacity(config);
    for (;;) {
      const body = openWeightTurnBody(selection.model, selection.effort, messages, tools, args.responseFormat, responses,
        { temperatureField, responseFormatField });
      const requestBodyBytes = Buffer.byteLength(body, "utf8");
      const request = await cashRequestJson<CashBudgetAttempt>({
        args, deployment: selection.model, source: "openweight", endpoint, body, refuseLaunch: launched ? undefined : () => { refuseRetiredLaunch(); launched = true; },
        headers: { "content-type": "application/json", "api-key": key },
        onEnvelope: (envelope, attempt) => {
          // W1-T13868: a received envelope names its model even when the deadline then rejects the attempt.
          servedModels.push(cashResponseModel((envelope as { model?: unknown } | null)?.model));
          const usage = openWeightEnvelopeUsage(envelope, usesResponses);
          attempt.tokens = { input: validFoundryTokenCount(usage?.prompt_tokens) ? usage.prompt_tokens : 0,
            output: validFoundryTokenCount(usage?.completion_tokens) ? usage.completion_tokens : 0,
            cacheRead: validFoundryTokenCount(usage?.cached_tokens) ? usage.cached_tokens : 0,
            cacheCreation: validFoundryTokenCount(usage?.cache_creation_tokens) ? usage.cache_creation_tokens : 0 };
          const actualUsd = openWeightReceiptUsd(usage, selection.model, usesResponses);
          if (actualUsd !== undefined) attempt.receipt = settleOpenWeightBudget(config, {
            requestId: attempt.requestId, identity: attempt.identity, actualUsd, atIso: attempt.atIso, tokens: attempt.tokens,
          });
        },
        observeHeaders: (headers) => {
          try { recordCashCapacity(config, selection.model, headers, { clock, runId: args.runId, taskId: args.taskId, endpoint: capacityEndpoint }); }
          catch (error) {
            // Learning is advisory: a state file that cannot be written never fails the request it rode on.
            console.error(JSON.stringify({ event: "cash.capacity.record_failed", deployment: selection.model,
              reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
          }
        },
        canContinue: () => turns < maxTurns,
        chargeFailure: (error) => {
          const unbilled = unbilledCashRefusal(error, azureOpenAi429Unbilled);
          const recorded = settleOpenWeightBudget(config, { requestId: pendingReservation!.requestId, identity: pendingReservation!.identity,
            ...(unbilled ? { actualUsd: 0, unbilled: true } : {}), atIso: pendingReservation!.atIso, reason: error.message });
          const chargedUsd = recorded?.settledUsd ?? pendingReservation!.reservation.reservedUsd;
          budgetSettledUsd += chargedUsd;
          if (recorded?.settledUsd == null) budgetHeldUsd += pendingReservation!.reservation.reservedUsd;
          pendingReservation = undefined;
        },
        next: (checkActive) => {
          if (turns >= maxTurns) throw new Error(`openweight tool loop exceeded maxTurns=${maxTurns}`);
          if (args.capabilityGrant) {
            const verification = verifyCapabilityGrant(args.capabilityGrant.store, args.capabilityGrant.request);
            if (!verification.ok) throw new CapabilityGrantRefusedError(verification.reason, verification.code, args.capabilityGrant.request.grantId);
          }
          checkActive();
          const requestId = `${runRequestPrefix}-${++turns}`;
          const identity: CashRequestIdentity = { requestId, attemptId: runRequestPrefix, provider: "cash", deployment: selection.model, endpoint: cashEndpointIdentity(endpoint) };
          const atIso = clock.iso();
          const reservation = reserveOpenWeightBudget(config, { requestId, identity, deployment: selection.model,
            requestBodyBytes, inputTokenBound: cashLaterTurnInputTokens(body, previousTurn), atIso, squeezed: args.cashSqueezed === true });
          previousTurn = undefined;
          budgetReservedUsd += reservation.reservedUsd;
          pendingReservation = { requestId, identity, atIso, reservation };
          recordCashRequestEffort(requestEfforts, body, usesResponses ? "responses" : "chat-completions");
          return pendingReservation;
        },
      }).then(sent => ({ sent }), (error: unknown) => ({ error }));
      if ("error" in request) {
        const failure = request.error;
        if (failure instanceof CashHttpFailure && failure.status === 400 && !failure.message.includes("context_too_long")
          && !openWeightReasoningRefused.has(selection.model) && stripOpenWeightReasoning(messages)) {
          openWeightReasoningRefused.add(selection.model);
          settleFailedReservation(failure);
          console.error(JSON.stringify({ event: "worker.openweight.reasoning_passback_refused", deployment: selection.model, turn: turns }));
          continue;
        }
        throw failure;
      }
      const { envelope, attempt: { requestId, reservation } } = request.sent;
      const usage = openWeightEnvelopeUsage(envelope, usesResponses);
      const actualUsd = openWeightReceiptUsd(usage, selection.model, usesResponses);
      // Valid counters remain observable even when an incomplete receipt cannot price the request.
      const turnPromptTokens = validFoundryTokenCount(usage?.prompt_tokens) ? usage.prompt_tokens : 0;
      const turnCompletionTokens = validFoundryTokenCount(usage?.completion_tokens) ? usage.completion_tokens : 0;
      const turnCached = validFoundryTokenCount(usage?.cached_tokens) ? usage.cached_tokens : 0;
      const turnWritten = validFoundryTokenCount(usage?.cache_creation_tokens) ? usage.cache_creation_tokens : 0;
      cacheReadTokens += turnCached;
      cacheCreationTokens += turnWritten;
      longContext?.add({ input: turnPromptTokens, output: turnCompletionTokens, cacheRead: turnCached, cacheCreation: turnWritten });
      promptTokens += turnPromptTokens;
      completionTokens += turnCompletionTokens;
      if (actualUsd !== undefined) {
        budgetSettledUsd += pendingReservation!.receipt?.settledUsd ?? reservation.reservedUsd;
        if (pendingReservation!.receipt?.settledUsd == null) budgetHeldUsd += reservation.reservedUsd;
        else previousTurn = { body, inputTokens: turnPromptTokens, outputTokens: turnCompletionTokens };
      } else {
        settleOpenWeightBudget(config, { requestId, identity: pendingReservation!.identity, atIso: pendingReservation!.atIso, reason: "usage unavailable" });
        budgetHeldUsd += reservation.reservedUsd;
        budgetSettledUsd += reservation.reservedUsd;
      }
      pendingReservation = undefined;
      const payload = (responses ? responses.read(envelope as Parameters<CashResponsesConversation["read"]>[0]) : envelope) as {
        id?: unknown; model?: unknown;
        choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown; reasoning?: unknown; reasoning_content?: unknown }; finish_reason?: unknown }>;
      };
      sessionId = typeof payload.id === "string" ? payload.id : sessionId;
      const message = payload.choices?.[0]?.message;
      if (!message) throw new Error("openweight response has no assistant message");
      // Reject truncation after billing the spent tokens, before returning or appending content.
      if (openWeightReplyIsTruncated(payload.choices?.[0]?.finish_reason)) {
        throw new OpenWeightTruncatedReplyError(String(payload.choices?.[0]?.finish_reason), turnCompletionTokens);
      }
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls as OpenWeightToolCall[] : [];
      for (const call of calls) observeWorkerToolLineage(toolLineage, { type: "tool_use", turnId: requestId, id: call.id, name: call.function?.name });
      // Unfence only structured replies; prose fences are content, not document wrappers.
      if (typeof message.content === "string") {
        text = args.responseFormat === undefined ? message.content : openWeightUnfence(message.content);
      }
      if (calls.length === 0) {
        const emptyReply = openWeightEmptyReply(message as Parameters<typeof openWeightEmptyReply>[0],
          payload.choices?.[0]?.finish_reason, (envelope as { usage?: unknown } | null)?.usage, turns, turnCompletionTokens);
        if (emptyReply && emptyReply.cause !== "no-output" && !responses && !nudgedEmpty && turns < maxTurns) {
          nudgedEmpty = true;
          console.error(JSON.stringify({ event: "worker.openweight.empty_reply_nudged", deployment: selection.model, ...emptyReply }));
          const reasoning = openWeightReasoningRefused.has(selection.model) ? {} : openWeightReasoningField(message);
          if (Object.keys(reasoning).length > 0) messages.push({ role: "assistant", content: "", ...reasoning });
          messages.push({ role: "user", content: OPENWEIGHT_EMPTY_REPLY_NUDGE });
          continue;
        }
        lineageEnd = "stream-ended";
        const finished = openWeightResult({ model: selection.model, effort: selection.effort, requestEfforts, servedModels, startedAt, clock, text, sessionId, turns, promptTokens, completionTokens, cacheReadTokens, cacheCreationTokens, longContextTokens: longContext?.tokens, ...(usesResponses ? { actualCostUsd: budgetSettledUsd } : {}), budgetReservedUsd, budgetSettledUsd, budgetHeldUsd, webSearchAttempted, webSearchAccepted, webSearchRefused, webSearchUsd });
        if (emptyReply) {
          if (nudgedEmpty) emptyReply.afterNudge = true;
          finished.openWeightEmptyReply = emptyReply;
          console.error(JSON.stringify({ event: "worker.openweight.empty_reply", deployment: selection.model, ...emptyReply }));
        }
        return reconcileBoundedProviderAttempt(finished, args.externalEffect);
      }
      if (turns >= maxTurns) throw new Error(`openweight tool loop exceeded maxTurns=${maxTurns}`);
      messages.push({ role: "assistant", content: message.content ?? null, tool_calls: calls,
        ...(responses || openWeightReasoningRefused.has(selection.model) ? {} : openWeightReasoningField(message)) });
      for (const call of calls) {
        const name = call.function?.name;
        const id = call.id;
        if (typeof name !== "string" || !declaredNames.has(name) || typeof id !== "string") {
          throw new Error("openweight response requested an undeclared tool");
        }
        args.signal?.throwIfAborted();
        args.streamObserver?.({ kind: "tool-executing", tsMs: clock.now(), text: `[tool_use: ${name}]` });
        let content: string;
        let toolFailed = false;
        if (name === CASH_WEB_SEARCH_FUNCTION.name && runtimeInstanceRegistryPrivateFile() !== undefined) {
          await assertInstanceRegistryRuntimeCurrent();
        }
        try {
          // `web_search` is the one declared tool this process does not execute: the daemon brokers
          // it against a different API, with its own credential, and returns a document only when
          // the provider actually searched and cited a source.
          content = name === CASH_WEB_SEARCH_FUNCTION.name
            ? JSON.stringify(
                await brokerCashWebSearch({
                  args: objectArguments(call.function?.arguments),
                  config,
                  env,
                  model: selection.model,
                  clock,
                  requestId: `${runRequestPrefix}-${turns}-search-${webSearchAttempted + 1}`,
                  attemptId: runRequestPrefix,
                  fetchImpl: args.fetchImpl,
                  onMetered: (metered) => {
                    webSearchAttempted += 1;
                    if (metered.accepted) webSearchAccepted += 1;
                    else webSearchRefused += 1;
                    // Folded into the run totals as well as reported apart: a caller reading only
                    // `budget*Usd` must not see an understated bill.
                    budgetReservedUsd += metered.reservedUsd;
                    budgetSettledUsd += metered.settledUsd;
                    budgetHeldUsd += metered.heldUsd;
                    webSearchUsd += metered.settledUsd;
                  },
                }),
              )
            : JSON.stringify(await executeOpenWeightTool(
                name,
                objectArguments(call.function?.arguments),
                args.cwd,
                checkEnv,
                args.workerHome,
                args.runCheck,
                { config, runId: args.runId, taskId: args.taskId, clock },
                !(args.tools ?? []).includes("Write"),
                args.writeScope,
              ));
        } catch (error) {
          toolFailed = true;
          observeWorkerToolLineage(toolLineage, { type: "tool_result", turnId: requestId, tool_use_id: id, is_error: true });
          if (usesResponses) throw new Error(`cash ${selection.model} tool ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
          content = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
        }
        if (!toolFailed) observeWorkerToolLineage(toolLineage, { type: "tool_result", turnId: requestId, tool_use_id: id, is_error: false });
        responses?.toolOutput(id, content);
        messages.push({ role: "tool", tool_call_id: id, content });
      }
    }
  } catch (error) {
    if (error instanceof WorkerSpawnRetiredError) {
      if (pendingReservation && !pendingReservation.receipt) settleOpenWeightBudget(config, { requestId: pendingReservation.requestId,
        identity: pendingReservation.identity, actualUsd: 0, unbilled: true, atIso: pendingReservation.atIso, reason: error.message });
      throw error;
    }
    if (error instanceof CashCapacityShortfallFailure) recordCashCapacityShortfall(config, {
      reason: "capacity_shortfall", deployment: selection.model,
      estimatedTokens: error.estimatedTokens, limitTokens: error.limitTokens!,
    }, args);
    settleFailedReservation(error);
    // Preserve the transport/tool failure in the result's stderr + error flags; a failure must not
    // collapse into an ordinary empty worker response for callers or the catch-erasure census.
    return reconcileBoundedProviderAttempt(
      openWeightResult({
        model: selection.model,
        effort: selection.effort,
        requestEfforts,
        servedModels,
        startedAt,
        clock,
        text,
        sessionId,
        turns,
        promptTokens,
        completionTokens,
        cacheReadTokens, cacheCreationTokens, longContextTokens: longContext?.tokens,
        ...(usesResponses ? { actualCostUsd: budgetSettledUsd } : {}),
        error,
        budgetReservedUsd,
        budgetSettledUsd,
        budgetHeldUsd,
        // A refusal is a distinct outcome from a transport failure: the refused request was never sent, so
        // the operator can tell "we declined to spend" from "we spent and it failed". It refuses ONE request:
        // earlier turns of this attempt may have been paid, and budgetSettledUsd carries them (W1-T13672).
        budgetRefused: error instanceof OpenWeightAllowanceExhaustedError,
        ...(error instanceof OpenWeightDeploymentNotFoundError ? { deploymentAbsent: selection.model } : {}),
        webSearchAttempted,
        webSearchAccepted,
        webSearchRefused,
        webSearchUsd,
      }),
      args.externalEffect,
    );
  } finally {
    toolLineage.finish(lineageEnd);
  }
}

/**
 * Reserve, perform and settle ONE brokered web search. The reservation commits BEFORE the request, with
 * its own ceiling because input is not bounded by the bytes sent
 * (see {@link CASH_WEB_SEARCH_MAX_RETRIEVED_TOKENS}). SETTLEMENT FOLLOWS THE RECEIPT, NOT THE VERDICT:
 * a refused search was billed, so it settles from its usage block like an accepted one.
 */
async function brokerCashWebSearch(input: {
  args: Record<string, unknown>;
  config: Config;
  env: NodeJS.ProcessEnv;
  model: string;
  clock: Pick<Clock, "now" | "iso">;
  requestId: string;
  attemptId: string;
  fetchImpl?: typeof fetch;
  onMetered: (metered: { accepted: boolean; reservedUsd: number; settledUsd: number; heldUsd: number }) => void;
}): Promise<unknown> {
  const query = input.args.query;
  if (typeof query !== "string" || query.trim() === "") throw new Error("web_search query must be a non-empty string");
  const searchKey = input.env[CASH_WEB_SEARCH_KEY_ENV];
  // A declared-but-unusable tool must refuse loudly rather than return an empty result the model
  // would read as "the web knows nothing about this".
  if (!searchKey) throw new Error(`web_search requires ${CASH_WEB_SEARCH_KEY_ENV} in the daemon environment`);
  // W1-T10837: THIS deployment's own endpoint (the search credential itself stays the daemon's
  // single shared `CASH_WEB_SEARCH_KEY_ENV`, deliberately not per-deployment -- see that const's doc).
  const rawEndpoint = cashDeploymentEndpoint(input.config, input.model);
  const endpoint = cashWebSearchEndpoint(typeof rawEndpoint === "string" ? rawEndpoint : "", input.model);
  const body = JSON.stringify({ model: input.model, input: query, tools: [{ type: "web_search" }] });
  const identity: CashRequestIdentity = { requestId: input.requestId, attemptId: input.attemptId, provider: "cash", deployment: input.model, endpoint: cashEndpointIdentity(endpoint) };
  const atIso = input.clock.iso();
  let reservation: { reservedUsd: number; committedUsd: number; capUsd: number };
  try {
    reservation = reserveOpenWeightBudget(input.config, {
      requestId: input.requestId, identity,
      deployment: input.model,
      requestBodyBytes: Buffer.byteLength(body, "utf8"),
      extraInputTokens: CASH_WEB_SEARCH_MAX_RETRIEVED_TOKENS,
      atIso,
    });
  } catch (error) {
    // AN EXHAUSTED ALLOWANCE REFUSES THE SEARCH, NOT THE RUN, and it is metered as a refusal at
    // zero cost: the model asked, we declined, and no request was sent. Letting the exhaustion
    // escape would abort a worker that could still finish without the search, and leaving it
    // uncounted would hide "we ran out of money" among the searches that merely failed.
    if (!(error instanceof OpenWeightAllowanceExhaustedError)) throw error;
    input.onMetered({ accepted: false, reservedUsd: 0, settledUsd: 0, heldUsd: 0 });
    return { error: `web_search refused (allowance): ${error.message}`, sources: [] };
  }
  const result = await performCashWebSearch({
    query,
    endpoint,
    apiKey: searchKey,
    model: input.model,
    fetchImpl: input.fetchImpl,
  });
  const recorded = settleOpenWeightBudget(input.config, { requestId: input.requestId, identity, atIso,
    ...(result.usageRead ? { actualUsd: Math.min(
      openWeightUsageUsd(input.model, result.usage.promptTokens, result.usage.completionTokens),
      reservation.reservedUsd,
    ), tokens: { input: result.usage.promptTokens, output: result.usage.completionTokens, cacheRead: 0, cacheCreation: 0 } } : { reason: "search usage unavailable" }) });
  const settledUsd = recorded?.settledUsd ?? reservation.reservedUsd;
  input.onMetered({ accepted: result.outcome === "accepted", reservedUsd: reservation.reservedUsd, settledUsd,
    heldUsd: recorded?.settledUsd == null ? reservation.reservedUsd : 0 });
  if (result.outcome === "refused") {
    return { error: `web_search refused (${result.reason}): ${result.detail}`, sources: [] };
  }
  return { text: result.text, sources: result.citations };
}

/** W1-T6027: Node's `exit` event hands a child `(code, signal)`, exactly one non-null. The signal is kept by name; an event
 * carrying neither is `unobserved`, never exit 0. */
function codexWorkerExit(code: number | null, signal: NodeJS.Signals | null | undefined): WorkerExit {
  if (signal) return { kind: "signal", signal };
  if (typeof code === "number") return { kind: "exit", code };
  return { kind: "unobserved" };
}

/** Only the typed observation crosses from completed command output into the host ledger. */
export function readRelayedTypecheckPeaks(output: string): TypecheckPeakRow[] {
  const rows: TypecheckPeakRow[] = [];
  for (const match of output.matchAll(/^rmd-typecheck-peak:(\{[^\r\n]{1,280}\})\r?$/gm)) {
    let row: Partial<TypecheckPeakRow> | null;
    try {
      row = JSON.parse(match[1]!);
    } catch {
      // A truncated or malformed command line carries no observation.
      continue;
    }
    if (row?.step !== "typecheck.peak" || typeof row.warm !== "boolean" ||
        (row.entry !== "npm" && row.entry !== "preflight" && row.entry !== "merge-probe")) continue;
    rows.push({
      step: row.step, entry: row.entry, warm: row.warm,
      peak_rss_bytes: typeof row.peak_rss_bytes === "number" && row.peak_rss_bytes > 0 && Number.isSafeInteger(row.peak_rss_bytes)
        ? row.peak_rss_bytes : "unknown",
      ...(typeof row.rechecked_files === "number" && row.rechecked_files >= 0 && Number.isSafeInteger(row.rechecked_files)
        ? { rechecked_files: row.rechecked_files } : {}),
      ...(typeof row.waited_ms === "number" && row.waited_ms >= 0 && Number.isSafeInteger(row.waited_ms) ? { waited_ms: row.waited_ms } : {}),
      ...(typeof row.changed_files === "number" && row.changed_files >= 0 && Number.isSafeInteger(row.changed_files)
        ? { changed_files: row.changed_files } : {}),
      ...(typeof row.reuse_lost === "string" && /^(?:settings|globals|packages):[\w@./-]{1,40}$/.test(row.reuse_lost)
        ? { reuse_lost: row.reuse_lost } : {}),
    });
  }
  return rows;
}

async function spawnCodexWorkerInPrivateTemp(
  args: CodexSpawnArgs,
  config: Config,
  privateTmpDir: string,
  selection?: Pick<ProviderCapacity, "model" | "effort">,
  privateProfile?: PrivateRegistryCodexProfile,
  nativeCacheRoot?: string,
): Promise<CodexWorkerResult> {
  const bin = resolveCodexBin(config);
  const startedAt = Date.now();
  const toolLineage = createWorkerToolLineage({ provider: "codex", root: config.root, runId: args.runId, taskId: args.taskId,
    ...(args.reviewer ? { reviewer: args.reviewer } : {}) });
  let lineageEnd: "stream-ended" | "interrupted" = "interrupted";
  const stdout = new CodexJsonlAccumulator(startedAt, join(privateTmpDir, "stdout-pending.jsonl"), raw => {
    observeWorkerToolLineage(toolLineage, raw);
    const event = raw as CodexJsonEvent | null;
    if (event?.type !== "item.completed" || event.item?.type !== "command_execution" ||
        typeof event.item.aggregated_output !== "string") return;
    for (const row of readRelayedTypecheckPeaks(event.item.aggregated_output)) {
      recordTypecheckPeak(peak => appendLedger(ledgerPathFor(config), {
        run_id: args.runId ?? "unattributed", task_id: args.taskId ?? "HARNESS", ...peak, source: "codex_command",
      }), row.entry, row.warm, {
        peak: typeof row.peak_rss_bytes === "number" ? row.peak_rss_bytes : undefined,
        rechecked: row.rechecked_files,
        ...(row.changed_files === undefined ? {} : { reuse: { changed: row.changed_files, lost: row.reuse_lost } }),
      }, "", row.waited_ms);
    }
  },
    (text, tsMs) => args.streamObserver?.({ kind: "message", tsMs, text }),
    (toolName, toolInput, tsMs, toolOutcome) =>
      args.streamObserver?.({ kind: "tool-executing", tsMs, text: `[tool_use: ${toolName}]`, toolName, toolInput, cwd: args.cwd,
        ...(toolOutcome ? { toolOutcome } : {}) }));
  const stdoutDecoder = new StringDecoder("utf8");
  const stdoutValidator = new TextDecoder("utf-8", { fatal: true });
  let stdoutFailure: Omit<FileTail, "text"> | undefined;
  let stdoutBytes = 0;
  const stderrRetainer = new CodexStderrRetainer();
  let stderrFailure: StderrFailure | undefined;
  let outputLimit: CodexWorkerOutputLimitError | undefined;
  const pidRef: { pid?: number } = {};
  const spawn = args.containment?.spawn ?? spawnDetachedGroup;
  const teardown = args.containment?.teardown ?? ((pgid: number) => void teardownProcessGroup(pgid));
  let timedOut = false;
  let teardownRequested = false;
  const teardownOnce = (pgid: number) => {
    if (teardownRequested) return;
    teardownRequested = true;
    teardown(pgid);
  };
  const exceedOutputBudget = (stream: "stdout" | "stderr", limitBytes: number, observedBytes: number) => {
    if (outputLimit || timedOut) return;
    outputLimit = codexWorkerOutputLimitError(
      stream,
      limitBytes,
      observedBytes,
      stream === "stdout" ? stdout.eventBytesByKind() : {},
      stream === "stdout" ? stdout.pendingLineBytes() : 0,
    );
    if (pidRef.pid !== undefined) teardownOnce(pidRef.pid);
  };
  const childEnv = { ...codexSpawnEnv(config, args, nativeCacheRoot), TMPDIR: privateTmpDir };
  const execArgs = codexExecArgs(args, config, selection, privateProfile, nativeCacheRoot);
  const contained = spawn(
    { command: bin, args: execArgs, cwd: args.cwd, env: childEnv },
    (chunk, failure) => {
      if (outputLimit || timedOut) return;
      if (failure) stderrFailure = failure;
      // Retain diagnostics without interrupting the child; completeness is judged after its actual exit.
      stderrRetainer.push(chunk);
    },
    args.onSpawnError,
  );
  pidRef.pid = contained.pid;
  void contained.outputAbandoned?.then((output) => recordAbandonedOutput(config, args, "codex", output));
  if (outputLimit) teardownOnce(contained.pid);
  const process = contained.process as unknown as ContainedProcess["process"] & NodeJS.EventEmitter & {
    stdin: NodeJS.WritableStream;
    stdout: NodeJS.ReadableStream;
  };
  const exitPromise = new Promise<WorkerExit>((resolve, reject) => {
    process.once("exit", (code: number | null, signal?: NodeJS.Signals | null) => resolve(codexWorkerExit(code, signal)));
    process.once("error", reject);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const armClockBound = () => {
    if (!args.clockBound) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (outputLimit) return;
      timedOut = true;
      teardownOnce(contained.pid);
    }, args.clockBound.boundMs);
  };
  process.stdout.on("data", (chunk: Buffer) => {
    if (outputLimit || timedOut) return;
    if (!stdoutFailure) {
      try { stdoutValidator.decode(chunk, { stream: true }); }
      catch (error) {
        stdoutFailure = { state: "malformed", bytesRead: stdoutBytes + chunk.length,
          reason: `Codex stdout is not valid UTF-8: ${String((error as Error).message ?? error)}` };
      }
    }
    const room = CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES - stdoutBytes;
    const observedAt = Date.now();
    stdoutBytes += chunk.length;
    if (stdoutBytes > CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES) {
      exceedOutputBudget("stdout", CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES, stdoutBytes);
      // W1-T13868: the bytes still inside the budget are read after the limit's evidence is taken, so a complete
      // reroute line among them names the served model however the chunks happened to split.
      if (room > 0) stdout.push(stdoutDecoder.write(chunk.subarray(0, room)), observedAt);
      return;
    }
    const text = stdoutDecoder.write(chunk);
    stdout.push(text, observedAt);
    if (/\"type\":\"agent_message\"/.test(text)) args.streamObserver?.({ kind: "working", tsMs: observedAt });
    else args.streamObserver?.({ kind: "message", tsMs: observedAt });
    armClockBound();
  });
  armClockBound();
  const harnessCommits = codexHarnessCommits(args);
  const prompt = (args.rulesByPointer ? "" : CODEX_DOCTRINE_PRELUDE) + codexGitPart(args) + args.prompt;
  process.stdin.on("error", () => { /* Reason: EPIPE from a Codex that exited unread; its exit reports it. */ });
  process.stdin.write(`${prompt}\n`);
  process.stdin.end();
  // W1-T9245: no timer and no bound — the abort acts when it fires; the listener goes when the spawn settles.
  const signal = args.signal;
  const onAbort = () => teardownOnce(contained.pid);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const exit = await withWorkerGroupTeardown(pidRef, () => exitPromise, teardownOnce);
    await contained.outputClosed;
    if (outputLimit) throw withObservedServedModel(outputLimit, stdout.observedServedModel());
    if (timedOut) throw withObservedServedModel(new Error(`Codex worker exceeded the ${args.clockBound?.boundMs}ms clock bound`),
      stdout.observedServedModel());
    if (!stdoutFailure) {
      try { stdoutValidator.decode(); }
      catch (error) {
        stdoutFailure = { state: "malformed", bytesRead: stdoutBytes,
          reason: `Codex stdout is not valid UTF-8 at EOF: ${String((error as Error).message ?? error)}` };
      }
    }
    if (stdoutFailure) stdoutFailure = { ...stdoutFailure, bytesRead: stdoutBytes, fileBytes: stdoutBytes };
    stdout.push(stdoutDecoder.end());
    const parsed = stdout.finish();
    if (parsed.outputTruncation && args.runId) appendLedger(ledgerPathFor(config), {
      run_id: args.runId,
      task_id: args.taskId ?? "unattributed",
      step: "worker.output_truncated",
      output_truncation: parsed.outputTruncation,
    });
    const stderr = stderrRetainer.text();
    const stderrTruncation = stderrRetainer.truncation();
    const textBytes = Buffer.byteLength(parsed.text);
    const blockBytes = parsed.blocks.reduce((sum, block) => sum + Buffer.byteLength(block), 0);
    // W1-T13951: judged by what lost bytes, not by any drop.
    const outputRetention: NonNullable<CodexWorkerResult["outputRetention"]> = {
      text: { state: parsed.retention.textTruncated ? "truncated" : "complete", bytesRead: textBytes },
      blocks: { state: parsed.retention.blocksTruncated ? "truncated" : "complete", bytesRead: blockBytes },
      stdout: stdoutFailure ?? stdout.stdoutEvidence() ?? { state: "complete", bytesRead: stdoutBytes, fileBytes: stdoutBytes },
      stderr: { ...stderrRetainer.evidence(), ...stderrFailure },
      completion: parsed.completion,
      originalSubtype: parsed.subtype,
    };
    const incomplete = !codexResultRetentionComplete(outputRetention, parsed);
    // A signal is an error whatever the stream parsed, so is an end with no code: only an observed exit 0 is clean.
    const exitCode = exit.kind === "exit" ? exit.code : null;
    const isError = parsed.isError || exitCode !== 0 || incomplete;
    lineageEnd = isError ? "interrupted" : "stream-ended";
    const model = selection?.model ?? config.workerProviders?.codexModel ?? "codex-default";
    const notionalCostUsd = parsed.tokenUsageState === "observed" ? codexNotionalCostUsd(model, parsed.tokens) : undefined;
    const served = stdout.observedServedModel();
    const fixtureSpawn = args.fixtureSpawn ?? (args.containment?.spawn !== undefined);
    const capabilityContract = buildWorkerCapabilityContract("codex", {
      resume: privateProfile === undefined && codexCanResume(args), compactionConfigured: false,
      tested: fixtureSpawn ? {
        resume: !isError && execArgs[1] === "resume" && parsed.sessionId === args.resumeSessionId ? "supported" : undefined,
        configuredCompaction: "unsupported",
        servedModelIdentity: served.servedModel === null ? "unknown" : "supported",
        billingProvenance: notionalCostUsd === undefined ? "unknown" : "supported",
      } : undefined,
    });
    const harnessCommit = harnessCommits && !isError ? commitCodexWriterEdits(args.cwd, parsed.text, args.declaredFiles) : undefined;
    const reviewerCommandKinds = toolLineage.commandKinds();
    if (harnessCommit && args.runId) appendLedger(ledgerPathFor(config), {
      run_id: args.runId,
      task_id: args.taskId ?? "unattributed",
      step: "codex.harness_commit",
      outcome: harnessCommit.outcome,
      ...(harnessCommit.outcome === "committed" ? { sha: harnessCommit.sha, ...aliasRewriteFields(harnessCommit.aliasRewrite) } : {}),
      ...(harnessCommit.outcome === "refused" ? { reason: harnessCommit.reason } : {}),
    });
    return {
      ...(harnessCommit === undefined ? {} : { harnessCommit }),
      sessionId: parsed.sessionId || args.resumeSessionId || "",
      costUsd: 0,
      ...(notionalCostUsd === undefined ? {} : { notionalCostUsd }),
      numTurns: parsed.numTurns,
      modelSteps: parsed.modelSteps,
      // Codex exec 0.152.0 exposes no max-turn flag; never ledger the Claude cap as enforced.
      maxTurns: undefined,
      text: parsed.text,
      blocks: parsed.blocks,
      ...(parsed.outputTruncation ? { outputTruncation: parsed.outputTruncation } : {}),
      ...(stderrTruncation ? { stderrTruncation } : {}),
      ...(reviewerCommandKinds ? { reviewerCommandKinds } : {}),
      stderr,
      outputRetention,
      subtype: parsed.isError ? parsed.subtype : exitCode !== 0 ? `error_exit_${exitCode}`
        : incomplete ? "error_incomplete_output" : "success",
      isError,
      exit,
      apiError: parsed.errors.some((error) => /rate limit|server|network/i.test(error)),
      ...(parsed.usageRefusal ? { usageRefusal: parsed.usageRefusal } : {}),
      permissionDenials: parsed.errors.filter((error) => /permission|sandbox|denied/i.test(error)),
      childEnvKeys: Object.keys(childEnv),
      accountLabel: undefined,
      provider: "codex",
      capabilityContract,
      model,
      effort: selection?.effort ?? args.effort ?? "default",
      tokens: parsed.tokens,
      tokenUsageState: parsed.tokenUsageState,
      modelUsage: {},
      // W1-T12151: fall back to the session file only when the stream named no model in any turn.
      ...codexAttemptServedModel(parsed.reroutes === undefined ? undefined : served,
        codexHome(config), parsed.sessionId || args.resumeSessionId || ""),
      compactionEvents: [],
      compactionFailures: [],
      compactionConfigured: false,
      qualitySuspect: false,
      workerDurationMs: Date.now() - startedAt,
    };
  } catch (error) {
    // W1-T13868: ANY failure after the stream named a model carries it (or the named reason) to the failed-attempt row.
    if (error instanceof Error && observedServedModelOf(error) === undefined) withObservedServedModel(error, stdout.observedServedModel());
    throw error;
  } finally {
    // W1-T8203: ledgered beside output_truncation, on success and on a failure that never parsed a result alike.
    const droppedStderr = stderrRetainer.truncation();
    if (droppedStderr && args.runId) appendLedger(ledgerPathFor(config), {
      run_id: args.runId,
      task_id: args.taskId ?? "unattributed",
      step: "worker.stderr_truncated",
      stderr_truncation: droppedStderr,
    });
    toolLineage.finish(lineageEnd);
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// ── W1-T3718: THE REPAIR LADDER IS A FLEET STATE, NOT A PER-ATTEMPT LINE ────────────────────
// A stalled ladder is the repair mechanism being OFF, visible otherwise only as red PRs that stop moving.
// So it is one durable record with its first-seen instant, cleared by the first spawn that succeeds,
// and read by the surfaces an operator already watches.

/** The two paid rungs below the subscriptions, in the order `spawnWorker` tries them. */
export type RepairLadderRungId = "cash" | "overflow";

/** One paid rung as a blocked spawn saw it. `refusal` is why it did not carry the spawn;
 *  `refusalIfSwitched` is what would STILL refuse it with its operator switch turned on. */
export interface RepairLadderFallback {
  rung: RepairLadderRungId;
  refusal?: string;
  refusalIfSwitched?: string;
}

export interface RepairLadderProvider {
  provider: WorkerProviderId;
  condition: ProviderRefusalCondition;
  detail: string;
}

/** The durable record. It carries NO refusal count, by design: a count is the shape nobody read. */
export interface RepairLadderStallRecord {
  version: 1;
  /** First-seen instant of THIS stall; kept across every later refusal until a spawn succeeds. */
  since: string;
  lastSeen: string;
  reason: string;
  providers: RepairLadderProvider[];
  fallbacks: RepairLadderFallback[];
}

export type RepairLadderStall = Omit<RepairLadderStallRecord, "version" | "since" | "lastSeen">;

export type RepairLadderState =
  | { state: "running" }
  | ({
      state: "stalled";
      ageMs: number;
      downFor: string;
      /** True when some provider could not be ASKED: an infrastructure fault a paid rung routes
       *  around but does not repair. */
      infrastructureFault: boolean;
    } & Omit<RepairLadderStallRecord, "version">)
  | { state: "unreadable"; reason: string };

export function repairLadderStatePath(root: string): string {
  return join(root, "state", "repair-ladder.json");
}

/** The stall a spawn refusal represents, or `undefined` when it is not the ladder being off -- a
 *  refusal other than "no provider would take the work" is a per-spawn fault, not this state. */
export function repairLadderStallFrom(error: unknown, fallbacks: readonly RepairLadderFallback[]): RepairLadderStall | undefined {
  if (!(error instanceof ProviderCapacityBlockedError)) return undefined;
  return {
    reason: error.message,
    providers: error.capacities.map((capacity) => ({
      provider: capacity.provider,
      condition: providerRefusalCondition(capacity),
      detail: providerRefusalDetail(capacity),
    })),
    fallbacks: fallbacks.map((fallback) => ({ ...fallback })),
  };
}

function parseRepairLadderRecord(raw: string): RepairLadderStallRecord | undefined {
  const parsed = JSON.parse(raw) as Partial<RepairLadderStallRecord> | null;
  if (!parsed || typeof parsed !== "object" || typeof parsed.since !== "string" || !Number.isFinite(Date.parse(parsed.since))) {
    return undefined;
  }
  return {
    version: 1,
    since: parsed.since,
    lastSeen: typeof parsed.lastSeen === "string" ? parsed.lastSeen : parsed.since,
    reason: typeof parsed.reason === "string" ? parsed.reason : "no reason recorded",
    providers: Array.isArray(parsed.providers) ? parsed.providers : [],
    fallbacks: Array.isArray(parsed.fallbacks) ? parsed.fallbacks : [],
  };
}

/** Record (or extend) the stall. A stall already on record keeps its `since`: the surface reports
 *  how long the ladder has been down, never when it was last refused. */
export function recordRepairLadderStall(
  root: string,
  stall: RepairLadderStall,
  nowMs: number = systemClock.now(),
): { record: RepairLadderStallRecord; began: boolean } {
  const path = repairLadderStatePath(root);
  const raw = readFileIfExists(path);
  let prior: RepairLadderStallRecord | undefined;
  try {
    prior = raw === undefined ? undefined : parseRepairLadderRecord(raw);
  } catch (error) {
    // A torn or foreign file is not evidence of an earlier stall; this one starts now.
    console.error(JSON.stringify({ event: "repair_ladder.prior_unreadable", reason: (error as Error).message }));
  }
  const at = fixedClock(nowMs).iso();
  const record: RepairLadderStallRecord = { version: 1, since: prior?.since ?? at, lastSeen: at, ...stall };
  writeAtomic(path, `${JSON.stringify(record)}\n`);
  return { record, began: prior === undefined };
}

/** Clear the stall on a successful spawn. Returns the record it cleared, if one was on file. */
export function clearRepairLadderStall(root: string): RepairLadderStallRecord | undefined {
  const path = repairLadderStatePath(root);
  if (!existsSync(path)) return undefined;
  let cleared: RepairLadderStallRecord | undefined;
  try {
    cleared = parseRepairLadderRecord(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(JSON.stringify({ event: "repair_ladder.clear_unparsed", reason: (error as Error).message }));
  }
  rmSync(path, { force: true });
  return cleared;
}

export function formatDownFor(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "under a minute";
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** The live state, as the status surfaces and the operator verb read it. An unreadable file is
 *  reported as UNREADABLE, never as a running ladder. */
export function readRepairLadderState(root: string, nowMs: number = systemClock.now()): RepairLadderState {
  let record: RepairLadderStallRecord | undefined;
  try {
    const raw = readFileIfExists(repairLadderStatePath(root));
    if (raw === undefined) return { state: "running" };
    record = parseRepairLadderRecord(raw);
  } catch (error) {
    return { state: "unreadable", reason: (error as Error).message };
  }
  if (record === undefined) return { state: "unreadable", reason: "repair-ladder record has no readable first-seen instant" };
  const { version: _version, ...rest } = record;
  const ageMs = Math.max(0, nowMs - Date.parse(record.since));
  return {
    state: "stalled",
    ageMs,
    downFor: formatDownFor(ageMs),
    infrastructureFault: record.providers.some((provider) => provider.condition === "cannot-be-asked"),
    ...rest,
  };
}

/** One paid rung, priced: what switching it on would bill, the ceiling, and what would still refuse. */
export interface RepairLadderRungPrice {
  rung: RepairLadderRungId;
  /** The ONE config edit that arms this rung. Printed, never applied. */
  switchSetting: string;
  /** True when this rung would carry a blocked spawn right now. */
  armed: boolean;
  refusal?: string;
  /** What would still refuse this rung with its switch on; absent when the switch alone suffices. */
  stillBlockedBy?: string;
  billing: string;
  dailyCeilingUsd: number | null;
  price: string;
}

const RUNG_TERMS: Record<RepairLadderRungId, { switchSetting: string; billing: string; squeezed: boolean }> = {
  cash: {
    switchSetting: "workerProviders.cashFallbackWhenBlocked: true",
    billing: "per request to the cash provider, outside every subscription",
    // The blocked-auction cash spawn is the ONE place the squeeze ceiling is claimed.
    squeezed: true,
  },
  overflow: {
    switchSetting: 'overflow: "api_key"',
    billing: "per token to Anthropic API credits, outside the subscription",
    squeezed: false,
  },
};

/** Price every paid rung from config alone. PURE: it reads the config it is handed and writes
 *  nothing -- enabling a paid fallback spends money and stays an operator act. */
export function priceRepairLadderRungs(
  config: Pick<Config, "dailyCapUsd">,
  fallbacks: readonly RepairLadderFallback[],
): RepairLadderRungPrice[] {
  return fallbacks.map((fallback) => {
    const terms = RUNG_TERMS[fallback.rung];
    let dailyCeilingUsd: number | null;
    let ceilingNote: string | undefined;
    try {
      dailyCeilingUsd = effectiveCashCapUsd(config.dailyCapUsd, { squeezed: terms.squeezed }) ?? null;
    } catch (error) {
      // An inverted cap pair is refused, never guessed: the rung is priced with NO ceiling and the
      // price line carries the refusal's own words.
      dailyCeilingUsd = null;
      ceilingNote = (error as Error).message;
    }
    const price = dailyCeilingUsd === null
      ? `billed ${terms.billing}; NO daily ceiling (${ceilingNote ?? "dailyCapUsd is unset"}), so this rung refuses even when switched on`
      : `billed ${terms.billing}; at most $${dailyCeilingUsd}/UTC day (dailyCapUsd${typeof config.dailyCapUsd === "object" ? (terms.squeezed ? ".squeezed" : ".normal") : ""})`;
    return {
      rung: fallback.rung,
      switchSetting: terms.switchSetting,
      armed: fallback.refusal === undefined,
      ...(fallback.refusal === undefined ? {} : { refusal: fallback.refusal }),
      ...(fallback.refusalIfSwitched === undefined ? {} : { stillBlockedBy: fallback.refusalIfSwitched }),
      billing: terms.billing,
      dailyCeilingUsd,
      price,
    };
  });
}

/** The operator verb's text: the ladder's live state, then each rung priced. Changes nothing. */
export function renderRepairLadderReport(state: RepairLadderState, rungs: readonly RepairLadderRungPrice[]): string[] {
  const lines: string[] = [];
  if (state.state === "running") lines.push("repair ladder: RUNNING — no stall on record since the last successful spawn");
  else if (state.state === "unreadable") lines.push(`repair ladder: UNREADABLE — ${state.reason}`);
  else {
    lines.push(`repair ladder: STALLED for ${state.downFor} (since ${state.since}, last refused ${state.lastSeen})`);
    for (const provider of state.providers) {
      lines.push(`  ${provider.provider}: ${provider.condition === "full" ? "FULL" : "CANNOT BE ASKED"} — ${provider.detail}`);
    }
    if (state.infrastructureFault) {
      lines.push("  a provider that cannot be asked is an infrastructure fault: a paid rung routes around it, it does not repair it");
    }
  }
  lines.push("paid rungs (this verb changes nothing — switching one on spends money and stays an operator act):");
  for (const rung of rungs) {
    lines.push(`  ${rung.rung}: ${rung.armed ? "ARMED" : "OFF"} — switch: ${rung.switchSetting}`);
    lines.push(`    price: ${rung.price}`);
    if (rung.refusal !== undefined) lines.push(`    refused now: ${rung.refusal}`);
    lines.push(`    ${rung.stillBlockedBy === undefined ? "the switch alone would arm it" : `still blocked with the switch on: ${rung.stillBlockedBy}`}`);
  }
  return lines;
}

/** Overlay live refusal evidence without caching the hold with the usage probe. */
export async function applyClaudeRefusalHold(value: ProviderCapacity, stateDir: string, nowMs: number): Promise<ProviderCapacity> {
  const read = await ledgerRowsFor(stateDir, { steps: ["provider.refusal_hold"] }, { refuseIncomplete: true });
  if (!read.ok && read.unread.some((path) => existsSync(path))) {
    return { ...value, readable: false, windows: [], detail: "Claude refusal history unreadable" };
  }
  const rows = read.rows;
  const hold = rows.filter((row) => row.step === "provider.refusal_hold" && row.provider === "claude"
    && typeof row.reset_at_ms === "number" && row.reset_at_ms > nowMs).at(-1);
  return hold ? { ...value, refusedUntilMs: hold.reset_at_ms as number } : value;
}
