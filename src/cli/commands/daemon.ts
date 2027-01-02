import type { LifetimeIndexFailure } from "../../lib/lifetime-identity-index.js";
import { createTargetWipMemory } from "../../lib/target-wip-ownership.js";
import { pendingImprovementActions } from "../../lib/improvement-thread.js";
import type { RatifyCliGateway } from "../../lib/panel-graph.js";
/** The daemon CLI handler moved from src/run-task.ts (W1-T9333). The wrapper supplies DaemonCommandHost. */
import type { DispatchReadPurpose, tickReadProducer, TickReadFacts, TickReadInput, TickReadRequest } from "../../lib/tick-read-worker.js";
import { endLiveGardenPasses, registeredGardenEnabled, registeredGardenTargetArgs } from "../../lib/garden-registry.js";
import { lowerDaemonChild } from "../../lib/daemon-child-priority.js";
import { catalogReferentPlan } from "../../lib/escalation-referent.js";
import { startReadPlane, startReadPlaneTelemetry, onePassPerGeneration, freshReadGeneration, joinableRead, keepLastServe, type ReadGeneration } from "../../lib/read-plane.js";
import { remeasureSettledGoals, withGoalRemeasurement } from "../../lib/goals.js";
import { judgeCiEscalation, productionCiJudgePorts, singleFlightCiJudge, withCiJudgeAfterSweep, type CiJudgeIo } from "../../lib/ci-escalation-judge.js";
import { recyclePauseDetail } from "../../lib/recycle-yield.js";
import { judgeDiskHeadroom, readDiskFreeBytes } from "../../lib/doctor.js";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { execFileRouted } from "../../lib/spawn-helper.js";
import { maintenanceRetryDueAt, repositoryMaintenanceRunning } from "../../lib/object-reaper.js";
import { startedProcessStillRunning } from "../../lib/started-processes.js";
import { GATEWAY_FETCH_TIMEOUT_MS, setDanglingRefRepairLog } from "../../lib/git-fetch-retry.js";
import { productionDispatchBreakJudge, productionFixProgressJudge } from "../../lib/sweep.js";
import { requireGhVersion, ghExec, ghJsonAsync, ghTextAsync, githubInstallationBudget, takeGithubBudgetThrottles } from "../../lib/github-transport.js";
import type { InstallationBudgetThreadInput } from "../../lib/github-installation-budget.js";
import { daemonInstallationRegistry, startProcessInstallationBudget } from "../../lib/installation-budget-start.js";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseInstanceRegistry } from "../../lib/instance-registry.js";
import { isTestRunner } from "../../lib/live-write-guard.js";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, isWorkerProviderId, loadConfig, providerRoutingOwnsHeadroom, resolveHeadroomEnabled, workerHomeDir, type Config } from "../../lib/config.js";
import { cashDeploymentTarget } from "../../lib/config-schema.js";
import { redactAttemptStderr } from "../../lib/benchmark-run.js";
import { ledgerPathFor } from "../../lib/ledger-path.js";
import { daemonCrashSentinel, deliverQuotaExhaustionLate, escalateClaimStall, escalateClaimStallCleared, escalateCrashLoop, escalateDiskHeadroomBreach, escalateHeadroomParkCeiling, escalateHeadroomReserve, escalateQuotaExhaustion, escalateReplayStranded, escalateNoTaskStarted, escalateNoTaskStartedCleared, escalateSreLaneUnresolved, escalateSreLaneUnresolvedCleared, escalateStarvation, escalateStarvationCleared, escalateTargetJobStalled, type SreLaneUnresolvedInfo } from "../../lib/escalation-catalogue.js";
import { lostWorkerProviders, resolveProviderRoutingPolicy, type EffectiveProviderRoutingPolicy } from "../../lib/provider-routing-policy.js";
import {
  FOUNDRY_CLAUDE_API_KEY_ENV,
  FOUNDRY_CLAUDE_ENDPOINT_ENV,
  FOUNDRY_CLAUDE_PRICES,
  OPENWEIGHT_PRICES,
} from "../../lib/worker-provider.js";
import { watchClaudeSignIn } from "../../lib/claude-sign-in-alarm.js";
import { watchProviderReadability, withProviderReadabilityWatch, writeProviderRoutingStatus, type ProviderReadabilityDue, type ProviderRoutingWriteInput } from "../../lib/provider-routing-status.js";
import { OPS_PR_WATCH_LEDGER_STEPS, opsPullRequestHistoryRefusal, readOpsPrJobLog, readOpsPullRequestWatchLines } from "../../lib/ops-pr-watch.js";
import { readFileIfExists } from "../../lib/fs-race-safe.js";
import { mergedInLastDayAsync, type FleetLaneDeps } from "../../lib/fleet-lane.js";
import { DEFAULT_POLL_INTERVAL_MS, DEFAULT_SWEEP_WALL_CLOCK_BOUND_MS, startDaemonSreLane, type LightPassScope, type RestartAdmission, type ReviewAdmissionGate, type SweepCycleOutcome } from "../../lib/daemon.js";
import { REGISTERED_GARDEN_NAMES, createGardenFlightRegistry, gardenAndJudgeUnits, startGardenOffLoop, type GardenPassSpawn, type RegisteredGardenName } from "../../lib/garden-registry.js";
import { gardenPaceFields, gardenSchedule } from "../../lib/garden-registry.js";
import { createGardenerRuntimeWriter } from "../../lib/gardener-runtime.js";
import { idleStaysUpWatch } from "../../lib/idle-stays-up.js";
import { readAlarmTasks } from "../../lib/alarm-incidents.js";
import { daemonSreLaneInput, resolveSreLaneInstance, sreLaneEnabled, sreLaneStartRow, SRE_LANE_FLOW_SLICE, type SreLaneInput } from "../../lib/sre-lane.js";
import { daemonSreRunbookHost, daemonSreRunbookPass, readRunbookReceipts, sreRunbookCatalog } from "../../lib/sre-runbooks.js";
import { daemonBreakerRunbookHost } from "../../lib/breaker-release.js";
import { APPROVAL_JOBS_DIR, approvalFiles, approvalJobsWaiting, approvalStillApplies, publishApprovalJob, queuedJobPath, readApprovalJob, removeApprovalFile, runningJobPath, settleApproval, type ApprovalJob } from "../../lib/approval-jobs.js";
import { inboxThreadStorePath, type RatifyCliHandle } from "../../lib/panel-graph.js";
import { createThreadEventSync, registryThreadItems, type InboxResponderDeps } from "../../lib/inbox-responder.js";
import type { InboxCausalScope } from "../../lib/inbox-thread.js";
import { gitRecommendationEvidence, RECOMMENDATION_SEED_PATH } from "../../lib/inbox-recommendation.js";
import { censusRunDirs } from "../../lib/run-child-contract.js";
import { loadTargetPlanForReload, loadTargetPlanOrEmptyWhenAbsent, plannedSequence, resolveReleasedIds, runDrain, targetPlanRevisionStore, type DrainDeps, type MergedSet, type OpenPrCheck } from "../../lib/drain.js";
import { bootstrapConfirmed, fileTargetJobStore, ghProductBuildTarget, nativeTargetAdmission, readTargetExecution, type ProductBuildInstances } from "../../lib/product-build.js";
import { playReportIntake, type PlayReportsOptions } from "../../lib/play-reports.js";
import { productNotesPlanner, productNotesRunRecorded, type ProductNotesPlannerOptions } from "../../lib/product-notes.js";
import { gardenPrState } from "../../lib/gardener.js";
import { drainedQueuePlanner, findRegisteredProduct, openPullRequestReader, type OpenPullRequestRow, planExpandSpawn, ProductPlanOperationService, refreshProductPlanCheckout, verifyProductPlanCheckout, type ProductPlanOperationOptions } from "../../lib/product-plan-operation.js";
import { ghProductRepositoryProvider } from "../../lib/product-repository.js";
import { operatorIdentityFromFile } from "../../lib/operator-identity-file.js";
import { loadManagedRepos, loadManagedReposWithSource } from "../../lib/managed-repos.js";
import type { RunResult } from "../../lib/run-result.js";
import { runBoundedTargetJob, type BoundedTargetJobPorts, type BoundedTargetJobOutcome, daemonBoot, daemonExitCodeForSummary, resolveFleetControlHold, RESTART_SCORE_LINE, runDaemon, type FleetControlHold, readRestartHistoryLines, RESTART_HISTORY_STEPS, restartHistoryDigests, type BootPhases, type CrashLoopVerdict, type DaemonDeps, type DaemonFreshness, type OpsTaskDispatchRead, type DaemonKick, type DaemonOpts, type DaemonSummary, type SignalDrain, priorUnrecognisedResetStrings, daemonPushTokenSource, receivePackCredentialProbe, type PauseInFlightUnit } from "../../lib/daemon.js";
import { sweepStrandedReviewWorktreesAsync } from "../../lib/review-worktree-reclaim.js";
import { startReviewerTreeReap } from "../../lib/reviewer-tree-reaper.js";
import { sweepReclaimableArtifacts } from "../../lib/disk-artifact-reclaim.js";
import { readGhRateLimitBuckets } from "../../lib/daemon-health.js";
import { defaultListCandidates, defaultReadMarkers, killProcessGroup, sweepOrphanWorkers, workerInstallationScope } from "../../lib/worker-containment.js";
import { sweepStaleStateTempFiles, sweepStaleTempDirs } from "../../lib/tmp.js";
import { sweepStaleWorkerScratch } from "../../lib/worker-scratch.js";
import { changesSummaryWriter, parseSummarySettings, startChangesSummary, summarySettingsPath, type SummaryJob, type SummaryWriter } from "../../lib/changes-summary.js";
import { resolveInstallRoot } from "../../lib/install-root.js";
import { daemonInstanceRegistryPath, pendingCommitTaskReader } from "../../lib/deployer.js";
import { DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS } from "../../lib/dep-review.js";
import { singleFlightSpoolDrain, startSpoolDrainTimer, withEscalationSpoolDrain } from "../../lib/host-escalation-spool.js";
import { instanceMode, readInstanceRegistryText } from "../../lib/instance-mode.js";
import { instanceRegistryRuntimePresent, ledgerSelectedRegistryReadTimeouts, selectedInstanceRegistryEnvPath, withInstanceRegistryRuntime } from "../../lib/instance-registry-selection.js";
import { escalate, escalateWithJudge, escalationIssueRepositories, realEscalationJudge, ghIssueGateway, ghIssueGatewayAsync, tryEscalateAsync, type AsyncIssueGateway, type Escalation, type EscalationJudgeVerdict } from "../../lib/escalate.js";
import { boardPrsRestArgs, createGhCallPacer, openPrsRestArgs, prStateFromRest, singlePrRestArgs, type RestPullRow } from "../../lib/open-prs-rest.js";
import { buildMainHealthRung } from "../../lib/main-health-rung.js";
import { ghEscalationAnswerGateway } from "../../lib/escalation-answers.js";
import { feedbackLandingSweepRungs, stagedTaskFiles, type LandingReviewRequest } from "../../lib/feedback-landing.js";
import { readAffectedSuitesInputAsync } from "../../lib/affected-suites.js";
import { parseProposalRegistry } from "../../lib/inbox.js";
import { appendLedger, markDaemonProcessActor } from "../../lib/ledger.js";
import { clockFromMillisFn, fixedClock, systemClock, type Clock } from "../../lib/clock.js";
import { getHeapStatistics } from "node:v8";
import { sweepInflightLocksWithReceipts } from "../../lib/benchmark-run.js";
import { bookRecordReadsWith, ledgerMemoHolders, readLedgerUnionRecordsSync } from "../../lib/ledger-union.js";
import { runsBundled } from "../../lib/child-entry-argv.js";
import { installOwnBundleStackMap } from "../../lib/bundle-stack-map.js";
import { childMeasurementCadenceSpawn, childWipeTestCadenceSpawn, measurementCadenceChildRunner, wipeTestCadenceChildRunner } from "../../lib/measurement-cadence.js";
import { createLogRequestPass, liveLogRequestPorts } from "../../lib/log-request-answers.js";
import { type Plan } from "../../lib/plan.js";
import { createPlanTaskMover, opsCatalogOutcomeReader, planTaskMovePorts, type PlanTaskMoveFlag, type PlanTaskMoveSwitch } from "../../lib/plan-task-move-janitor.js";
import { catalogFilingReader, opsFilingBinding, type CatalogFilingReaderOpts, type OpsFilingBinding } from "../../lib/dispatch-filing-catalogs.js";
import { filingDatesFromPlanHistory } from "../../lib/dispatch-value.js";
import { PLAN_DESTINATION_KINDS, planDestinationRepository, planDestinationPath, resolvePlanDestination, type PlanDestinationRepository } from "../../lib/plan-destination.js";
import { readOperatorReleaseRecords } from "../../lib/machine-filing-judge.js";
import { readReleaseLedgerLines } from "../../lib/operator-release.js";
import { readRunningReviewHeartbeats } from "../../lib/overdue-restart-hold.js";
import { runnerConfigDigest, terminalPreDispatchRefusalRevisions } from "../../lib/dispatch-repair.js";
import { loadMounts, mountsPath } from "../../lib/mounts.js";
import { DEFAULT_RESTART_BOUND_CAPS } from "../../lib/deploy-judge.js";
import { loadPolicy, policyPath, type FreshnessRestartValues, type Policy } from "../../lib/policy.js";
import { refreshReviewPublisherToken as refreshInstallationToken } from "../../lib/review.js";
import { feedbackStatusOnMain } from "../../lib/auto-triage.js";
import {
  bootSweepDispatchClaimsAsync, dispatchClaimRef, realBootSweepHostProbe, releaseLandedDispatchClaims, listHeldDispatchClaims, claimMintedByRerun, sweepSilentDispatchClaims, gitClaimRunnerAsync, readRunBranchActivity,
  type BootSweepInputs, type DispatchClaimReserverAsync,
} from "../../lib/dispatch-claim.js";
import { type ProjectPlanPhases, loadCreditStore, saveCreditStore, recordCredit, refusesAsPlanOnly, buildCommitTrailerIndex, planCreditOverridePath, projectPlan, independentBlockReleasesFrom, readLedgerLines, readLedgerSnapshot, buildLedgerIndex, createDispatchBreakerCache, evaluateDispatchBreakerCorroboratedDetailed, hasRepeatedTaskAttributableLifetimeDispatches, type LedgerLines, type DispatchBreakerDetail, type GitHub, type PrRef, type StatusProjection, taskIdFromRunBranch } from "../../lib/status.js";
import { addedLinesFromPullFiles, DEFAULT_SWEEP_POLICY, productionFixPressure, readIdleLightCadence, readObservedReviewMedianMs, wakeOnProceedingHandedOffHeadJudgment, watchRiskGoAheads, withSweepTaskReaders, type OpenPrView } from "../../lib/sweep.js";
import { startMainEntryWatch } from "../../lib/main-entry.js";
import { createLiveSetKeeper, createPlanCopyBook, daemonHolderSource, observedPlanSync, startDaemonMemoryCensus } from "../../lib/daemon-memory-census.js";
import { startDaemonHeapProfiler } from "../../lib/daemon-heap-profiler.js";
import { takeRequestedHeapSnapshot } from "../../lib/daemon-heap-snapshot.js";
import { childWorkCount, createEscalationTriageHistoryReader, expeditePastWipHistoryReader, inFlightReviewCount, terminalUnionScans, type EscalationTriageHistoryReader } from "../../lib/sweep.js";
import { createDaemonFootprint, daemonFootprintPath, installDaemonFootprint } from "../../lib/daemon-footprint.js";
import { createBuildShareBook } from "../../lib/product-build-share.js";
import { readHeapAdmissionHoldMode } from "../../lib/daemon-heap-admission-hold.js";
import { applyDaemonMemoryPolicy, createDaemonMemoryGovernor, createDaemonSlackReclaimer, installDaemonSlackReclaimer, readDaemonMemoryPolicy } from "../../lib/daemon-memory-policy.js";
import { workerThreads } from "../../lib/worker-heaps.js";
import { enterKeptRead, keptLedgerReads, keptReads } from "../../lib/kept-reads.js";
import { githubHttpReadStoreSize } from "../../lib/github-http-read.js";
import { createLiveLedgerLineTail, sharedLiveLedgerRowsSize } from "../../lib/live-ledger-tail.js";
import { readCiGateRequiredChecks } from "../../lib/ci-gate-required.js";
import { renderWorkerSettings, activeWorkerCount, inProcessWorkerOwners, resolveClaudeExecutable, claudeExecutableCache, taskInputAnswerWithLedger, currentWorkerSpawnScope, runInWorkerSpawnScope, type WorkerSpawnScope } from "../../lib/worker.js";
import { publishingFootprintIo, sharedDaemonFootprintPath } from "../../lib/shared-daemon-footprint.js";
import { defaultInstance, defaultMemoryLedgerLocation, memoryStoreReadFailure, readMemoryLedger, sweepMemoryReservations } from "../../lib/host-memory-ledger.js";
import { type DispatchGovernorDeps } from "../../lib/dispatch-governor.js";
import { focusGateFor } from "../../lib/focus-gardener.js";
import { captureHeavyNewBuildStartupGate } from "../../lib/heavy-ready-startup.js";
import { hostWorktreeGitAsync } from "../../lib/worktree-git.js";
import { keepCommonDirPointer } from "../../lib/common-dir-pointer.js";
import { startHoldReadinessObserver } from "../../lib/hold-readiness.js";
import { askedOnce, startHoldRelease, type HoldReleasePorts } from "../../lib/hold-release.js";
import { latestViewRetirementReport } from "../../lib/view-retirement-gate.js";
import { landOpsPlanTaskFiles, type ProductionPlanGardenOpsOptions } from "../../lib/plan-gardener.js";
import { mainEvidenceReader } from "../../lib/stall-verifier.js";
import { ensureWorkerKeychain, sweepStaleWorkerHomes, workerKeychainPaths } from "../../lib/worker-home.js";
import { acquireDrainLock, DrainLockError } from "../../lib/drain-lock.js";
import { createLedgerRotationCache } from "../../lib/ledger-rotation-cache.js";
import { abortStandby, acquireLockWhenFree, awaitPromotion, leaveExitCodeForEntrypoint, logPromoted, standbyPorts,
  standbyDir, type StandbyOptions, type StandbyPorts } from "../../lib/daemon-standby.js";
import { createDaemonHandoff, daemonSlotsDir, type DaemonHandoff } from "../../lib/daemon-handoff.js";
import { DAEMON_LABEL } from "../../lib/launchd.js";
import { createSlotPreparer } from "../../lib/serve-slots.js";
import { asyncGit, checkReviewerCodeFreshnessAsync, testRunnerOnItsOwnCheckout } from "../../lib/self-sync.js";
import { withLiveEditLadders } from "../../lib/live-edit-ladder.js";
import { checkSharedPause, checkSharedPauseFresh, disposeSharedPauseRefresh, prepareSharedPause, clearKick, consumeDrainNow, consumeRestartInPlace, clearPrAction, consumeStop, isQuietHours, isRecyclePauseDetail, kickFilePath, pauseDetail, pendingKicks, pendingPrActions, stopDetail } from "../../lib/fleet-control.js";
import { lastClosedWakePath, readSweepWakeMarker, sweepWakeMarkerPath, watchPostedPasses, wireSweepWakeToDaemon, type SweepWakeWiring } from "../../lib/github-event-wake.js";
import { watchMergedHeadPasses } from "../../lib/merged-head-check.js";
import { publishOperatorGithubLogins } from "../../lib/operator-github-logins.js";
import { createLiveMergeHold, createRefillReader, decideRefillRead } from "../../lib/refill-snapshot-reuse.js";
import { startInstallationTokenRefresh } from "../../lib/github-app.js";
import { LEDGER_REQUEST_STEP, realScopedMint, startDaemonGitCredentialSocket, type ScopedTokenMint } from "../../lib/secret-boundary.js";
import { automaticBranchReapStateFileName, orphanRunBranchEvidenceReader } from "../../lib/branch-reaper.js";
import { repoRoot, resolveOwnerRepo, writeDaemonTargetRecord } from "../../lib/repo-location.js";
import { resolveRepoLayout } from "../../lib/repo-layout.js";
import { flagValue, unknownArgError } from "../../lib/cli-args.js";
import { createOpsCatalogShadowSource, defaultOpsCatalogApi, servedAsLastGood, type OpsCatalogApi, type OpsCatalogShadowInput, type OpsCatalogShadowSource } from "../../lib/ops-catalog-source.js";
import { liveInflightRuns, readCheckoutDepth } from "../../lib/report-commands.js";
import { createSharedRunFailureWatch } from "../../lib/shared-run-failure.js";
import { adoptRunChildren, createAdmittedPlanSlot, decideReviewPath, runChildAdoptableAt, runChildModeIsOn, startRunChildProbe, tapPlanSnapshot, type AdoptedRunChild } from "../../lib/run-child.js";
import { loadObservedOverlapMode, loadRunChildMode, type RunChildMode } from "../../lib/policy.js";
import { observedScopeFromOpenPrs } from "../../lib/observed-overlap.js";
import {
  bootRunChildMode, createRunChildModeTracker, readRunChildModeUnion, readRunChildPolicy, RUN_CHILD_MODE_EVIDENCE_STEPS, runChildModeDigests, runChildModeFor,
  type RunChildContractEscalation, type RunChildModeDecision,
} from "../../lib/run-child-mode.js";
import { type TickReadOptions, startTickReadWorker, tickReadWorkerUrl, fetchCiFailuresAsync, mergeLogEvidenceByRoot, planSyncGitRunnerAsync } from "../../lib/tick-read-worker.js";

/** The adapter supplies run-task-local functions and values (W1-T9333). cli-no-run-task prevents a HANDLERS cycle. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HostFn = (...args: any[]) => any;

/** W1-T15897: drained-queue planner for a dedicated, managed target; core, dry, `--plan` and unmanaged runs get none.
 *  Only products saved under this daemon's own root take the product route. */
export function daemonDrainedQueueDeps(ctx: {
  target: { owner: string; repo: string; isSelf: boolean; dryRun?: boolean };
  explicitPlan: boolean;
  engineRoot: string;
  root: string;
  checkout: string;
  ledgerPath: string;
  operatorUserIds: () => readonly string[];
  gateway: RatifyCliHandle;
  expandGateway: (spawnExpand: ReturnType<typeof planExpandSpawn>) => RatifyCliHandle;
  /** Test seams for the product operation's GitHub reads; production omits them. */
  operation?: Partial<ProductPlanOperationOptions>;
  prState?: ProductNotesPlannerOptions["prState"];
  plays?: Partial<PlayReportsOptions>;
  /** This target's open pull requests as last read, and a test seam for the read of their files. */
  openRows?: () => readonly OpenPullRequestRow[] | undefined;
  readPullFiles?: Parameters<typeof openPullRequestReader>[0]["text"];
}): Pick<DaemonDeps, "drainedQueuePlan" | "planProductNotes" | "openPrTitles"> {
  const { target } = ctx;
  if (target.isSelf || target.dryRun || ctx.explicitPlan) return {};
  const wanted = `${target.owner}/${target.repo}`.toLowerCase();
  try {
    if (!loadManagedRepos(ctx.engineRoot).some((entry) => `${entry.owner}/${entry.repo}`.toLowerCase() === wanted)) return {};
  } catch (error) {
    // Enrolment is unknown, so nothing is planned; the drained queue's own row carries why.
    const reason = `managed_set_unreadable: ${String((error as Error)?.message ?? error)}`;
    return { drainedQueuePlan: async () => ({ instance: `${target.owner}/${target.repo}`, outcome: "refused", reason, hold: false }) };
  }
  const repository = { owner: target.owner, name: target.repo };
  const operations = new ProductPlanOperationService({
    root: ctx.root, provider: ghProductRepositoryProvider(), target: ghProductBuildTarget({ repoRoot: ctx.engineRoot }),
    bootstrapConfirmed, gateway: ctx.gateway, ledgerPath: ctx.ledgerPath,
    checkout: async (subject, head) => {
      await refreshProductPlanCheckout(ctx.checkout, subject, head, join(ctx.root, "state", `managed-checkout-${subject.name}.lock`));
      return verifyProductPlanCheckout(ctx.checkout, subject, head);
    },
    ...ctx.operation,
  });
  const stateDir = join(ctx.root, "state");
  const expand = ctx.expandGateway(planExpandSpawn());
  const planNotes = productNotesPlanner({
    repository, stateDir, checkout: ctx.checkout, ledgerPath: ctx.ledgerPath, gateway: ctx.gateway, otherGateways: [expand],
    prState: ctx.prState ?? ((prUrl) => gardenPrState(target.owner, target.repo, prUrl, ghJsonAsync)),
  });
  // W1-T18667: what the fleet saw when it played this game becomes a note too, looked at after everything a person asked.
  const readPlays = playReportIntake({
    repository, stateDir, readJson: (args) => ghJsonAsync(args), startPlay: (args) => ghTextAsync(args),
    readZip: async (args) => Buffer.from(await ghTextAsync(args, { encoding: "latin1" }), "latin1"),
    log: (step, extra) => appendLedger(ctx.ledgerPath, { run_id: `plays-${target.repo}`, task_id: "DAEMON", step, lane: "daemon", ...extra }),
    ...ctx.plays,
  });
  return {
    openPrTitles: ctx.openRows && openPullRequestReader({ repository, rows: ctx.openRows, addedLines: addedLinesFromPullFiles, text: ctx.readPullFiles }),
    // W1-T18324: the operator's notes on this product, planned even while other tasks are queued.
    planProductNotes: async (tick) => {
      const nextLookMs = await readPlays();
      const report = await planNotes(tick);
      return report.outcome === "none" && nextLookMs !== undefined ? { ...report, dueAtMs: nextLookMs } : report;
    },
    drainedQueuePlan: drainedQueuePlanner({
      repository, stateDir, notesRunRecorded: () => productNotesRunRecorded(stateDir), checkout: ctx.checkout, ledgerPath: ctx.ledgerPath,
      findProduct: () => findRegisteredProduct(ctx.root, ctx.operatorUserIds().map((id) => `operator:${id}`), repository),
      proposeProduct: (...request) => operations.execute(...request),
      gateway: ctx.gateway, expand,
    }),
  };
}

export function daemonImprovementActionDeps(stateDir: string, gateway: RatifyCliGateway) {
  return {
    pendingImprovementActions: () => pendingImprovementActions(stateDir),
    handOffImprovementAction: async (target: { operationId: string; stateDir: string; repoRoot: string }) => {
      if (!gateway.improvement) throw new Error("The daemon's fresh-source improvement gateway is unavailable.");
      return gateway.improvement(target);
    },
  };
}

// W1-T17679: an Inbox approval is a fleet job admitted on measured memory. On 2026-12-21 two approvals run by serve
// reached 7.3 of 7.5 GiB and views timed out, so serve only queues (panel-graph.ts queueApprovalJob).

/** The daemon's measured-memory reading: `memoryGovernorGateFor`'s shape, `undefined` when a new run fits. */
export type ApprovalJobAdmission = () => { deferred: boolean; observedAvailableMib: number; floorMib: number; tier?: string } | undefined;

export interface ApprovalJobRunner {
  stateDir: string;
  /** Measured memory, read fresh at each admission. There is no count: running jobs never hold a queued one. */
  admit: ApprovalJobAdmission;
  /** The owned gateway's approve: one `bin/rmd approve` from a fresh origin/main tree, its fate on `ratify.cli_*` rows. */
  approve: (proposalId: string) => Promise<void> | void;
  log: (step: string, extra?: Record<string, unknown>) => void;
  clock?: Clock;
  /** This daemon process, stamped on each claim. A pid cannot say it: a new container reuses the last one's. */
  runner: string;
}

/** Moves the quiet-mode marker (deploy/entrypoint-supervise.sh) to the start of the idle tick, in whole seconds, so the
 *  daemon's own earlier writes cannot wake it. `wakeAtMs` is when clock-parked work comes due. */
export function recordIdleBoundary(stateDir: string, readSinceMs: number, wakeAtMs?: number): void {
  const wakePath = join(stateDir, "idle-starved.wake-at");
  if (wakeAtMs === undefined) rmSync(wakePath, { force: true });
  else writeFileSync(wakePath, `${Math.ceil(wakeAtMs / 1000)}\n`);
  const atS = Math.floor(readSinceMs / 1000), path = join(stateDir, "idle-starved.marker");
  writeFileSync(path, `${fixedClock(atS * 1000).iso()}\n`);
  utimesSync(path, atS, atS);
}

/** Claims the oldest queued job and starts it if measured memory fits; resolves once that is decided.
 *  The caller holds the drain lock, so another runner's claim is a former daemon's: cleared, never rerun, because
 *  its child may already have opened the plan PR. */
export function admitQueuedApprovalJob(runner: ApprovalJobRunner): { state: "idle" | "held" | "started"; proposalId?: string; settled?: Promise<void> } {
  const dir = join(runner.stateDir, APPROVAL_JOBS_DIR);
  const clock = runner.clock ?? systemClock;
  const queued: ApprovalJob[] = [];
  for (const name of approvalFiles(runner.stateDir)) {
    if (name.endsWith(".returned.json")) continue;
    const job = readApprovalJob(join(dir, name));
    if (!job) continue;
    if (!name.endsWith(".running.json")) {
      if (job.notBefore === undefined || Date.parse(job.notBefore) <= clock.now()) queued.push(job);
      continue;
    }
    if (job.runner === runner.runner) continue;
    removeApprovalFile(join(dir, name));
    runner.log("ratify.approval_abandoned", { task_id: job.proposalId, runner: job.runner ?? null });
  }
  const next = queued.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))[0];
  if (!next) return { state: "idle" };
  const held = runner.admit();
  if (held?.deferred) {
    runner.log("ratify.approval_held", { task_id: next.proposalId, observed_available_mib: held.observedAvailableMib,
      memory_floor_mib: held.floorMib, ...(held.tier ? { tier: held.tier } : {}) });
    return { state: "held", proposalId: next.proposalId };
  }
  const from = queuedJobPath(runner.stateDir, next.proposalId), claim = runningJobPath(runner.stateDir, next.proposalId);
  try { renameSync(from, claim); } catch (error) {
    // Another runner claimed it between the read and the rename: it runs there, once.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "idle" };
    throw error;
  }
  const job: ApprovalJob = { ...next, runner: runner.runner, startedAt: clock.iso() };
  publishApprovalJob(claim, job, false);
  runner.log("ratify.approval_admitted", { task_id: next.proposalId, queued_at: next.queuedAt });
  const settled = (async () => {
    let applied = true;
    try {
      // W1-T18005: an approval holds only for what the operator approved, so that is read again before every run.
      const applies = approvalStillApplies(runner, job);
      applied = typeof applies === "boolean" ? applies : await applies;
      if (applied) await runner.approve(next.proposalId);
    } catch (error) {
      // The owned gateway's approve never rejects; were one to, its fate is the hand-off failure the fleet lane reads.
      runner.log("ratify.handoff_failed", { task_id: next.proposalId, verb: "approve", reason: String((error as Error)?.message ?? error) });
    }
    try {
      // Before the claim goes: an unfiled approval is queued again first, so it is never absent from the store.
      if (applied) await settleApproval(runner, job);
      // A successor may have cleared this claim and started a newer approval of the same proposal: leave that one.
      if (readApprovalJob(claim)?.runner === runner.runner) removeApprovalFile(claim);
    } catch (error) {
      runner.log("ratify.approval_claim_unremoved", { task_id: next.proposalId, error: String(error) });
    }
  })();
  return { state: "started", proposalId: next.proposalId, settled };
}

/** Timer over {@link admitQueuedApprovalJob}: starts jobs oldest first on a fresh memory reading each, as runDaemon's
 *  dispatch loop re-checks `checkDispatchGovernors` per candidate. `held()` covers retirement and STOP. */
export function startApprovalJobPump(runner: ApprovalJobRunner & { held?: () => boolean }, intervalMs: number): { stop(): void; settled(): Promise<void> } {
  const started = new Set<Promise<void>>();
  let stopped = false;
  const tick = () => {
    if (stopped || runner.held?.()) return;
    try {
      for (let outcome = admitQueuedApprovalJob(runner); outcome.settled; outcome = admitQueuedApprovalJob(runner)) {
        const s = outcome.settled; started.add(s); void s.finally(() => started.delete(s));
        if (stopped || runner.held?.()) break;
      }
    } catch (error) {
      runner.log("ratify.approval_queue_unreadable", { error: String((error as Error)?.message ?? error) });
    }
  };
  const timer = setInterval(tick, Math.max(1, intervalMs)); timer.unref?.(); tick();
  return { stop: () => { stopped = true; clearInterval(timer); }, settled: async () => { await Promise.all([...started]); } };
}

/** W1-T17679: runs the Console's queued approvals from a fresh origin/main tree, gated by the implement-dispatch
 *  memory gate only. */
export function daemonApprovalJobPump(input: {
  stateDir: string; gateway: Pick<RatifyCliHandle, "approve">; admit: ApprovalJobAdmission; held: () => boolean;
  log: (step: string, extra?: Record<string, unknown>) => void; intervalMs: number;
  runner?: string;
}): ReturnType<typeof startApprovalJobPump> {
  return startApprovalJobPump({ stateDir: input.stateDir, runner: input.runner ?? randomUUID(), admit: input.admit, held: input.held, log: input.log,
    approve: (proposalId) => input.gateway.approve(proposalId) }, input.intervalMs);
}

type CashProbeError = { code?: string; param?: string; message?: string };
type CashProbePayload = CashProbeError & { error?: CashProbeError | string; detail?: string };

/** W1-T15769: the three body shapes the empty-messages probe meets: `{error:{...}}`, `{error:"text"}` and the flat
 *  `{message,code,param}` an open-weight serving layer returns. A field of the wrong type reads as absent. */
function cashProbeError(payload: CashProbePayload | null | undefined): CashProbeError | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  const source = payload.error && typeof payload.error === "object" ? payload.error : payload;
  const message = text(source.message) ?? text(payload.detail) ?? text(payload.error);
  const code = text(source.code);
  const param = text(source.param);
  return code === undefined && param === undefined && message === undefined ? undefined : { code, param, message };
}

/** W1-T15769: a reply that proves the deployment exists and failed only on the empty request: a 400 that names the
 *  request's messages, input or empty content, or the 404 `api_not_supported` a deployment answers on a route it does
 *  not serve. DeploymentNotFound, any other status and any other 400 stay unread. */
export function cashProbeReplyReadsReachable(reply: { status: number; error?: CashProbeError }): boolean {
  const error = reply.error;
  if (reply.status === 404) return error?.code === "api_not_supported";
  if (reply.status !== 400) return false;
  return error?.code === "OperationNotSupported" || error?.param === "messages" || error?.param === "input" ||
    /messages|\binput\b|empty (?:request )?content|content (?:is |must be )?(?:empty|required)/i.test(error?.message ?? "");
}

async function readCashProbeReply<Payload, ProbeError>(
  response: Response, readError: (payload: Payload) => ProbeError,
): Promise<{ status: number; error?: ProbeError; badRequestBody?: string }> {
  const { status } = response;
  if (status === 429) return { status };
  if (status !== 400) return { status, error: readError(await response.json() as Payload) };

  const badRequestBody = await response.text();
  let payload: Payload | null;
  try {
    payload = JSON.parse(badRequestBody) as Payload | null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // The raw 400 remains unreadable. Only its redacted body can go in the ledger.
    return { status, badRequestBody };
  }
  return { status, error: payload === null ? undefined : readError(payload), badRequestBody };
}

function cashProbeReplyError(message: string, badRequestBody?: string): Error {
  return new Error(message, { cause: { badRequestBody } });
}

function cashProbeFailureReason(error: unknown, key: string): string {
  const headerKey = key.trim() || key;
  const quotedKey = JSON.stringify(headerKey).slice(1, -1);
  const redactKey = (text: string) => text.replaceAll(quotedKey, "<redacted>").replaceAll(headerKey, "<redacted>");
  const reason = redactKey(String(error));
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  const body = cause && typeof cause === "object" && "badRequestBody" in cause ? cause.badRequestBody : undefined;
  return typeof body !== "string" ? reason : `${reason} | body: ${redactAttemptStderr(redactKey(body)).slice(0, 300)}`;
}

/** W1-T14016 PRIMARY CONTROL: the start in a row at which a known deployment that answers HTTP 429 pages as lost. */
export const CASH_RATE_LIMITED_STARTS_BEFORE_LOST = 3;

/** W1-T16315: a deployment reads reachable, absent, unreadable, TIMED OUT or RATE LIMITED (W1-T14016: HTTP 429, so it
 *  exists). Only a probe that failed with the shared startup signal already aborted timed out. */
async function reachableCashDeployments(config: Config, priorDeployments: string[] = []): Promise<{
  deployments: string[]; unreadableDeployments: string[]; timedOutDeployments: string[]; rateLimitedDeployments: string[];
  confirmedAbsentDeployments: string[]; errors: string[];
}> {
  const deployments: string[] = [];
  const unreadableDeployments = new Set<string>();
  const timedOutDeployments = new Set<string>();
  const rateLimitedDeployments = new Set<string>();
  const confirmedAbsentDeployments = new Set<string>();
  const errors = new Set<string>();
  const priorOpenWeightDeployments = priorDeployments.filter((name) => !Object.hasOwn(FOUNDRY_CLAUDE_PRICES, name));
  const candidates = [...new Set([...(config.workerProviders?.cashEndpoint ?? config.workerProviders?.openweightEndpoint
    ? Object.keys(OPENWEIGHT_PRICES) : []),
    ...Object.keys(config.workerProviders?.cashDeploymentEndpoints ?? {}), ...priorOpenWeightDeployments])];
  // PRIMARY CONTROL: all account controls and deployment checks share one startup deadline.
  const signal = AbortSignal.timeout(GATEWAY_FETCH_TIMEOUT_MS);
  const unread = (name: string) => (signal.aborted ? timedOutDeployments : unreadableDeployments).add(name);
  /** A limited control vouches for nothing at this start: a deployment that answers 429 or answers normally is only
   *  rate limited, and any other answer stays unreadable. */
  type Control = "distinguishes" | "limited" | "cannot-distinguish";
  const controls = new Map<string, Promise<Control>>();
  const ambiguousAccount = "account cannot distinguish an absent deployment from request validation";
  const probe = async (endpoint: string, key: string, name: string) => {
    const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;
    const url = new URL(`openai/deployments/${encodeURIComponent(name)}/chat/completions?api-version=2024-10-21`, base);
    // Missing required inference input: routing/validation only, never a completion request.
    const response = await fetch(url, { method: "POST", headers: { "api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [] }), signal });
    if (response.status !== 400 && response.status !== 404 && response.status !== 429) {
      throw new Error(`deployment check returned HTTP ${response.status}`);
    }
    return readCashProbeReply(response, cashProbeError);
  };
  await Promise.all(candidates.map(async (name) => {
    const target = cashDeploymentTarget(config, name);
    if (!target.ok) {
      if (target.reason === "no-endpoint") confirmedAbsentDeployments.add(name);
      else unreadableDeployments.add(name);
      errors.add(`cash deployment ${name}: ${target.reason}${"keyEnv" in target ? ` (${target.keyEnv})` : ""}`);
      return;
    }
    try {
      const account = JSON.stringify([target.endpoint, target.keyEnv]);
      let control = controls.get(account);
      if (!control) {
        control = probe(target.endpoint, target.key, `rmd-absent-${randomUUID()}`).then((reply) => {
          if (reply.status === 400) throw cashProbeReplyError(ambiguousAccount, reply.badRequestBody);
          return reply.status === 429 ? "limited" : reply.status === 404 && reply.error?.code === "DeploymentNotFound" ? "distinguishes" : "cannot-distinguish";
        });
        controls.set(account, control);
      }
      const controlled = await control;
      const reply = controlled === "cannot-distinguish" ? undefined : await probe(target.endpoint, target.key, name);
      if (reply?.status === 429 || (reply && controlled === "limited" && cashProbeReplyReadsReachable(reply))) {
        rateLimitedDeployments.add(name);
        errors.add(`cash deployment ${name}: rate limited (HTTP 429)`);
        return;
      }
      if (!reply || controlled === "limited") {
        throw cashProbeReplyError(ambiguousAccount, reply?.badRequestBody);
      }
      if (reply.status === 404 && reply.error?.code === "DeploymentNotFound") {
        confirmedAbsentDeployments.add(name);
        return;
      }
      if (cashProbeReplyReadsReachable(reply)) {
        deployments.push(name);
        return;
      }
      throw cashProbeReplyError(`deployment check returned HTTP ${reply.status} (${reply.error?.code ?? "unknown error"})`,
        reply.badRequestBody);
    } catch (error) {
      const reason = cashProbeFailureReason(error, target.key);
      unread(name);
      errors.add(`cash deployment ${name}: ${reason}`);
    }
  }));

  // Foundry Claude has its own Anthropic endpoint and credentials, absent from the OpenAI-compatible mounts and catalog.
  // Probe with empty messages: validation only, no completion or charge.
  const foundryEndpoint = process.env[FOUNDRY_CLAUDE_ENDPOINT_ENV];
  const foundryKey = process.env[FOUNDRY_CLAUDE_API_KEY_ENV];
  if (foundryEndpoint || foundryKey) {
    if (!foundryEndpoint || !foundryKey) {
      for (const name of Object.keys(FOUNDRY_CLAUDE_PRICES)) unreadableDeployments.add(name);
      errors.add(`Foundry Claude cash requires both ${FOUNDRY_CLAUDE_ENDPOINT_ENV} and RMD_FOUNDRY_CLAUDE_API_KEY`);
    } else {
      try {
        const base = new URL(foundryEndpoint);
        if (base.protocol !== "https:" || base.pathname.replace(/\/$/, "") !== "/anthropic" || base.search || base.hash) {
          throw new Error("Foundry Claude requires an HTTPS /anthropic base endpoint");
        }
        const url = new URL("v1/messages", `${base.toString().replace(/\/$/, "")}/`);
        const probeFoundry = async (model: string) => {
          const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": foundryKey, "anthropic-version": "2023-06-01" },
            body: JSON.stringify({ model, messages: [], max_tokens: 1 }),
            signal,
          });
          return readCashProbeReply(response, (payload: { error?: { code?: string; type?: string; message?: string } }) => payload.error);
        };
        const control = await probeFoundry(`rmd-absent-${randomUUID()}`);
        const controlConfirmsAbsence = control.status === 404 &&
          (control.error?.code === "DeploymentNotFound" || control.error?.type === "not_found_error");
        for (const name of Object.keys(FOUNDRY_CLAUDE_PRICES).sort()) {
          try {
            const reply = controlConfirmsAbsence || control.status === 429 ? await probeFoundry(name) : undefined;
            const reads = reply?.status === 400 && /messages/i.test(reply.error?.message ?? "");
            if (reply?.status === 429 || (reads && control.status === 429)) {
              rateLimitedDeployments.add(name);
              errors.add(`Foundry Claude deployment ${name}: rate limited (HTTP 429)`);
              continue;
            }
            if (!reply || !controlConfirmsAbsence) {
              throw cashProbeReplyError("Foundry account cannot distinguish an absent deployment from request validation",
                reply?.badRequestBody ?? control.badRequestBody);
            }
            if (reply.status === 404 && (reply.error?.code === "DeploymentNotFound" || reply.error?.type === "not_found_error")) {
              confirmedAbsentDeployments.add(name);
              continue;
            }
            if (reads) {
              deployments.push(name);
              continue;
            }
            throw cashProbeReplyError(`Foundry deployment check returned HTTP ${reply.status} (${reply.error?.code ?? reply.error?.type ?? "unknown error"})`,
              reply.badRequestBody);
          } catch (error) {
            const reason = cashProbeFailureReason(error, foundryKey);
            unread(name);
            errors.add(`Foundry Claude deployment ${name}: ${reason}`);
          }
        }
      } catch (error) {
        const reason = cashProbeFailureReason(error, foundryKey);
        for (const name of Object.keys(FOUNDRY_CLAUDE_PRICES)) unread(name);
        errors.add(`Foundry Claude endpoint: ${reason}`);
      }
    }
  }
  return {
    deployments: deployments.sort(),
    unreadableDeployments: [...unreadableDeployments].sort(),
    timedOutDeployments: [...timedOutDeployments].sort(),
    rateLimitedDeployments: [...rateLimitedDeployments].sort(),
    confirmedAbsentDeployments: [...confirmedAbsentDeployments].sort(),
    errors: [...errors].sort(),
  };
}

/** W1-T15495: the page for an enabled provider whose capacity stayed unreadable past the bound; one per provider and outage. */
export function providerUnreadableEscalation(due: ProviderReadabilityDue): Escalation {
  const minutes = Math.round(due.unreadableMs / 60_000);
  const fix = `Fix ${due.provider}`;
  return {
    class: "MANUAL",
    taskId: `PROVIDER-UNREADABLE:${due.provider}:${due.firstUnreadableAt}`,
    summary: `Worker provider ${due.provider} capacity unreadable for ${minutes} min (${due.reason})`,
    detail: `Provider: ${due.provider}. Reason class: ${due.reason}. First unreadable: ${due.firstUnreadableAt}. ` +
      `Unreadable for ${minutes} min as of the latest reading. Fix: ${due.fix}`,
    options: [
      { label: fix, detail: due.fix, kind: { type: "operator-only" } },
      { label: "Confirm the provider is meant to be down", detail: "Close this escalation, or disable the provider in the routing policy.", kind: { type: "operator-only" } },
    ],
    recommendation: fix,
    consequence: `Work routes to the remaining providers until ${due.provider} reads again; the daemon writes provider.readable_restored when it does.`,
  };
}

/** W1-T16315: the deployments the previous start recorded as unconfirmed; a row without the field reads as none. */
function previousUnconfirmed(previous: Record<string, unknown> | undefined): string[] {
  return Array.isArray(previous?.cash_unconfirmed_deployments) ? previous.cash_unconfirmed_deployments as string[] : [];
}

/** W1-T14016: how many starts in a row the previous row saw each known deployment rate limited; no or a bad field reads as none. */
function previousRateLimitedStarts(previous: Record<string, unknown> | undefined): Record<string, number> {
  const starts = previous?.cash_rate_limited_starts;
  if (!starts || typeof starts !== "object" || Array.isArray(starts)) return {};
  return Object.fromEntries(Object.entries(starts as Record<string, unknown>).filter((entry): entry is [string, number] =>
    Number.isSafeInteger(entry[1]) && (entry[1] as number) > 0));
}

/** The cash deployments the previous start knew: read as reachable, or forgiven once for a timeout or a rate limit. */
function knownCashDeployments(previous: Record<string, unknown>): string[] {
  return [...new Set([...previous.cash_deployments as string[], ...previousUnconfirmed(previous),
    ...Object.keys(previousRateLimitedStarts(previous))])];
}

/** W1-T17652: the provider-loss pages this instance opened and has not closed yet, keyed by issue URL. */
export function providerLossPagesPath(root: string): string {
  return join(root, "state", "provider-loss-pages.json");
}

/** Absent, unreadable or malformed reads as no open pages: a lost file leaves a page open for the operator, it never closes one. */
function readProviderLossPages(root: string): Record<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(providerLossPagesPath(root), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string[]] =>
      Array.isArray(entry[1]) && entry[1].every((name) => typeof name === "string")));
  } catch {
    // deliberate: no page file means no page this instance owes a close; the escalation stays open for the operator.
    return {};
  }
}

function writeProviderLossPages(root: string, pages: Record<string, string[]>, log: (step: string, extra: Record<string, unknown>) => void): void {
  try {
    mkdirSync(dirname(providerLossPagesPath(root)), { recursive: true });
    writeFileSync(providerLossPagesPath(root), JSON.stringify(pages), { mode: 0o600 });
  } catch (error) {
    log("daemon.worker_providers_pages_write_failed", { reason: String((error as Error)?.message ?? error).slice(0, 300) });
  }
}

/** W1-T17652: closes each provider-loss page whose lost providers all read again at this start. A timed-out provider
 *  keeps its page, and a failed close is retried next start. */
async function closeRestoredProviderLossPages(opts: {
  root: string; present: ReadonlySet<string>; at: string;
  close?: (url: string, comment: string) => void | Promise<void>;
  log: (step: string, extra: Record<string, unknown>) => void;
}): Promise<void> {
  const pages = readProviderLossPages(opts.root);
  const restored = Object.entries(pages).filter(([, lost]) => lost.length > 0 && lost.every((name) => opts.present.has(name)));
  if (restored.length === 0 || !opts.close) return;
  for (const [url, lost] of restored) {
    try {
      await opts.close(url, `W1-T17652: every provider this page named reads again at the daemon start at ${opts.at} ` +
        `(${lost.join(", ")}). Closing automatically; a fresh loss opens its own page.`);
      delete pages[url];
      opts.log("daemon.worker_providers_page_closed", { issue_url: url, restored_providers: lost });
    } catch (error) {
      opts.log("daemon.worker_providers_page_close_failed", { issue_url: url, reason: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }
  writeProviderLossPages(opts.root, pages, opts.log);
}

export async function recordWorkerProvidersAtStart(opts: {
  config: Config;
  policy: EffectiveProviderRoutingPolicy;
  at: string;
  log: (step: string, extra: Record<string, unknown>) => void;
  raise: (escalation: Escalation) => string | Promise<string>;
  /** W1-T17652: closes a provider-loss page once its providers read again; absent, pages stay open as before. */
  close?: (url: string, comment: string) => void | Promise<void>;
}): Promise<void> {
  const step = "daemon.worker_providers";
  const enabled = [...new Set(opts.policy.committed.enabledProviders)].sort();
  const file = configPath();
  let previous: Record<string, unknown> | undefined;
  let comparisonReason: string | undefined;
  try {
    const read = readLedgerUnionRecordsSync(dirname(ledgerPathFor(opts.config)), {
      step: "daemon.worker_providers", refuseIncomplete: true, liveFirst: true, order: "newest-first",
      satisfied: (seen) => seen.has(step),
    });
    if (!read.ok || read.torn || read.unclassified.length) {
      throw new Error(`provider startup history unreadable: ${[...read.unread, ...read.unclassified].join(", ")}; torn=${read.torn}`);
    }
    previous = read.rows.filter((row) => row.step === step).sort((a, b) => Date.parse(String(b.ts)) - Date.parse(String(a.ts)))[0];
    const previousCashUnreadableValid = previous?.cash_unreadable_deployments === undefined ||
      (Array.isArray(previous.cash_unreadable_deployments) && previous.cash_unreadable_deployments.every((name) => typeof name === "string"));
    const previousCashUnconfirmedValid = previous?.cash_unconfirmed_deployments === undefined ||
      (Array.isArray(previous.cash_unconfirmed_deployments) && previous.cash_unconfirmed_deployments.every((name) => typeof name === "string"));
    if (previous && (typeof previous.ts !== "string" || !Number.isFinite(Date.parse(previous.ts)) ||
      !Array.isArray(previous.enabled_providers) || !previous.enabled_providers.every(isWorkerProviderId) ||
      !Array.isArray(previous.cash_deployments) || !previous.cash_deployments.every((name) => typeof name === "string") ||
      !previousCashUnreadableValid || !previousCashUnconfirmedValid)) {
      throw new Error("provider startup history contains a malformed snapshot");
    }
  } catch (error) {
    previous = undefined;
    const reason = String(error);
    comparisonReason = reason;
  }
  let cash: string[] = [];
  let cashUnreadable: string[] = [];
  let cashConfirmedAbsent: string[] = [];
  let cashTimedOut: string[] = [];
  let cashRateLimited: string[] = [];
  const cashErrors: string[] = [];
  if (enabled.includes("cash")) {
    // Only legacy unreadable rows lack the unreadable list; newer partial snapshots keep confirmed IDs in cash_deployments.
    const previousCashComparable = previous?.cash_read === "readable" ||
      Array.isArray(previous?.cash_unreadable_deployments);
    const priorCash = previousCashComparable && Array.isArray(previous?.cash_deployments)
      ? knownCashDeployments(previous) : [];
    const reading = await reachableCashDeployments(opts.config, priorCash);
    cash = reading.deployments;
    cashUnreadable = reading.unreadableDeployments;
    cashConfirmedAbsent = reading.confirmedAbsentDeployments;
    cashTimedOut = reading.timedOutDeployments;
    cashRateLimited = reading.rateLimitedDeployments;
    cashErrors.push(...reading.errors);
  }
  // Unconfirmed: known at the previous start (reachable or itself unconfirmed) and timed out at this one.
  const knownBefore = previous && (previous.cash_read === "readable" || Array.isArray(previous.cash_unreadable_deployments))
    ? new Set(knownCashDeployments(previous)) : new Set<string>();
  const cashUnconfirmed = cashTimedOut.filter((name) => knownBefore.has(name));
  const earlierRateLimited = previousRateLimitedStarts(previous);
  const cashRateLimitedStarts = Object.fromEntries(cashRateLimited.filter((name) => knownBefore.has(name))
    .map((name) => [name, (earlierRateLimited[name] ?? 0) + 1]));
  const comparison = comparisonReason ? "skipped" : previous ? "compared" : "first-start";
  opts.log(step, { ts: opts.at, config_file: file, enabled_providers: enabled,
    cash_deployments: cash, cash_read: cashErrors.length ? "unreadable" : "readable",
    cash_unreadable_deployments: cashUnreadable,
    cash_unconfirmed_deployments: cashUnconfirmed,
    cash_rate_limited_starts: cashRateLimitedStarts,
    cash_confirmed_absent_deployments: cashConfirmedAbsent,
    ...(cashErrors.length ? { cash_read_error: cashErrors.join("; ") } : {}),
    comparison, ...(comparisonReason ? { comparison_reason: comparisonReason } : {}),
  });
  await closeRestoredProviderLossPages({ root: opts.config.root, at: opts.at, close: opts.close, log: opts.log,
    present: new Set([...enabled, ...cash.map((name) => `cash:${name}`)]) });
  if (!previous) return;
  const earlier = previous.enabled_providers as string[];
  const lost = lostWorkerProviders(earlier, enabled);
  const previousCashComparable = previous.cash_read === "readable" ||
    Array.isArray(previous.cash_unreadable_deployments);
  const earlierUnconfirmed = previousUnconfirmed(previous);
  const twice: string[] = [];
  const stillLimited: string[] = [];
  if (previousCashComparable) {
    const lostCash = lostWorkerProviders(knownCashDeployments(previous), cash);
    for (const name of lostCash) {
      if (cashRateLimited.includes(name)) {
        if ((cashRateLimitedStarts[name] ?? 0) < CASH_RATE_LIMITED_STARTS_BEFORE_LOST) continue;
        stillLimited.push(`cash:${name}`);
      }
      if (!cashTimedOut.includes(name)) lost.push(`cash:${name}`);
      else if (earlierUnconfirmed.includes(name)) { lost.push(`cash:${name}`); twice.push(`cash:${name}`); }
    }
  }
  if (lost.length === 0) return;
  const priorSet = [...earlier, ...knownCashDeployments(previous).map((name) => `cash:${name}`)].sort();
  const key = createHash("sha256").update(JSON.stringify([priorSet, lost.sort()])).digest("hex");
  const restore = "Restore the provider configuration";
  try {
    const url = await opts.raise({ class: "MANUAL", taskId: `DAEMON-PROVIDERS:${key}`,
      summary: `Worker providers lost at startup: ${lost.join(", ")}`,
      detail: `Lost: ${lost.join(", ")}. Config file: ${file}. Last start with these providers: ${previous.ts}. ` +
        (stillLimited.length ? `Rate limited (HTTP 429) at ${CASH_RATE_LIMITED_STARTS_BEFORE_LOST} starts in a row: ` +
          `${stillLimited.join(", ")}. These exist: free their quota or raise it. ` : "") +
        (twice.length ? `Unconfirmed at two starts in a row (the startup probe timed out at both): ${twice.join(", ")}. ` : "") +
        "An intentional removal also raises this escalation; close it if the removal was intended.",
      options: [
        { label: restore, detail: `Check ${file} and restore the missing providers and cash deployment access.`, kind: { type: "operator-only" } },
        { label: "Confirm the intentional removal", detail: "Close this escalation if the smaller provider set was intended.", kind: { type: "operator-only" } },
      ],
      recommendation: restore,
      consequence: "The daemon continues with fewer worker providers until configuration or access is restored.",
    });
    if (typeof url === "string" && url.startsWith("https://")) {
      writeProviderLossPages(opts.config.root, { ...readProviderLossPages(opts.config.root), [url]: [...lost] }, opts.log);
    }
  } catch (error) {
    opts.log("daemon.worker_providers_escalation_failed", { reason: String(error), lost_providers: lost });
  }
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HostValue = any;
export interface DaemonCommandHost {
  readonly USAGE: string;
  readonly auditedLifetimeTalliesFromArchives: HostFn;
  readonly baseReproductionHostCache: HostValue;
  readonly boardReviewHooksForTick: HostFn;
  readonly breakerDetailDep: HostFn;
  readonly breakerGateFor: HostFn;
  readonly buildAutoTriageDaemonHooks: HostFn;
  readonly buildBenchmarkCohortDaemonHooks: HostFn;
  readonly buildCiLearningDaemonHooks: HostFn;
  readonly buildCoverageNightlyDaemonHook: HostFn;
  readonly buildDaemonReadRefresher: HostFn;
  readonly buildDigestCadenceDaemonHooks: HostFn;
  readonly buildGithubPostureDaemonHooks: HostFn;
  readonly buildIntakeRungsDaemonHooks: HostFn;
  readonly buildLedgerCompactionDaemonHooks: HostFn;
  readonly buildMeasurementCadenceDaemonHooks: HostFn;
  readonly buildRetroDaemonHooks: HostFn;
  readonly buildSweepHook: HostFn;
  readonly buildSweepLightHook: HostFn;
  readonly buildWipeTestCadenceCheck: HostFn;
  readonly costGovernorGateFor: HostFn;
  readonly createDaemonGatewayFactory: HostFn;
  readonly createOpenPrCountObservation: HostFn;
  readonly createPlanSyncCoalescer: HostFn;
  readonly daemonDefaultBuildSweepHook: HostFn;
  readonly daemonDefaultBuildSweepLightHook: HostFn;
  readonly daemonFreshnessReads: HostFn;
  readonly daemonRunChildContract: HostFn;
  readonly daemonGardenPassSpawn: HostFn;
  readonly daemonMemoryTelemetryReader: HostFn;
  readonly daemonPlanReaders: HostFn;
  readonly dailyCostCeilingReloader: HostFn;
  readonly dispatchClaimReserverAsyncFor: HostFn;
  readonly dispatchClaimReserverFor: HostFn;
  readonly dispatchFilingCache: HostValue;
  readonly dispatchFilingPrefetch: HostValue;
  readonly dispatchValueContextForSelection: HostFn;
  readonly escalationSpoolDrainWiring: HostFn;
  readonly fixCommand: HostFn;
  readonly fleetLaneSamenessJudge: HostFn;
  readonly fleetRatifyGateway: HostFn;
  readonly ghLiveStateByNumber: HostFn;
  readonly headroomPolicyFromCurve: HostFn;
  readonly inboxRecommendationWriter: HostFn;
  readonly inboxThreadDecider: HostFn;
  readonly liveEditLadderWiring: HostFn;
  readonly loadDaemonPlan: HostFn;
  readonly mainRepairLaneFor: HostFn;
  readonly makeLandingReviewRequest: HostFn;
  readonly memoiseBoardSnapshotByRepo: HostFn;
  readonly memoiseGatewayByRepo: HostFn;
  readonly memoryGovernorGateFor: HostFn;
  readonly memoryReadTrackerFor: HostFn;
  readonly onCircuitBreakWithVerifier: HostFn;
  readonly openSiblingObservation: HostFn;
  readonly orphanSweepRunActive: HostFn;
  readonly orphanWorkerKillLedger: HostFn;
  readonly plainInboxWriter: HostFn;
  readonly productionLifetimePressureHook: HostFn;
  readonly quarantineReporter: HostFn;
  readonly queueGovernorGateFor: HostFn;
  readonly readMainCeilingVerdictAsync: HostFn;
  readonly readPushedRunBranchesOutputAsync: HostFn;
  readonly readUsageSnapshotPreferSdk: HostFn;
  readonly realDeps: HostFn;
  readonly registeredGardenDueProbe: HostFn;
  readonly requeueActionsJobAsync: HostFn;
  readonly resequenceMergedResolver: HostFn;
  readonly resolveDaemonTarget: HostFn;
  readonly resolveReloadPlan: HostFn;
  readonly reviewCommand: HostFn;
  readonly reviewerCodeRecoveryFromLoadedModule: HostFn;
  readonly runInChildWhenOn: HostFn;
  readonly runInflightLockSweepRung: HostFn;
  readonly runRegisteredGardenPass: HostFn;
  readonly runRepositoryMaintenanceRung: HostFn;
  readonly runTask: HostFn;
  readonly servedTickRead: HostFn;
  readonly shardRepairRequester: HostFn;
  readonly syncPlanOrRefuseAsync: HostFn;
  readonly unwireOwnCheckoutCredentialHelper: HostFn;
  readonly writeSyncLine: HostFn;
}

/** The sweep-hook builders' types, as the host supplies them. */
type DaemonSweepHookBuilder = DaemonCommandHost["buildSweepHook"];
type DaemonSweepLightHookBuilder = DaemonCommandHost["buildSweepLightHook"];

/** What {@link buildRegisteredGarden} builds a garden over: the daemon's own config, repo and ledger writers. */
export interface GardenBuildContext {
  codeSha?: string;
  pollIntervalMs?: number;
  config: Config;
  repoRoot: string;
  owner: string;
  repo: string;
  log: (step: string, extra?: Record<string, unknown>) => void;
  raiseDuplicate: (e: Escalation) => string;
  /** False for a per-target garden built over a non-self managed target (`owner`/`repo` name it); absent is self. */
  isSelf?: boolean;
  /** That target's checkout, whose origin/main the garden reads; absent, `repoRoot`. */
  targetRoot?: string;
  /** That target's plan file, the one its daemon reads (an explicit `--plan` included); absent, `targetRoot`'s layout. */
  planPath?: string;
  /** W1-T15247: the self target's cached ops catalog view, for the machine judge. Never a refresh or a catalog read. */
  opsCatalog?: () => OpsCatalogShadowInput | undefined;
}

/** W1-T15247: the daemon sets this on a judge child's argv when its ops view answers ok; a getter cannot cross into a
 *  child, so the child rebuilds that view from the kept last good snapshot. */
export const GARDEN_OPS_CACHE_FLAG = "--ops-cache";
/** W1-T18933: what the two sweep passes take as a boot plan. They ask for the current plan on every pass and keep this one. */
const NO_BOOT_PLAN: Plan = { tasks: [], byId: new Map() };

/** W1-T15247: the feed's cached view, only while the named plan destination is the repository the feed reads.
 *  Undefined before the feed exists. */
export function destinationOpsCatalog(
  stateDir: string, feed: () => { repository: string | undefined; current: () => OpsCatalogShadowInput | undefined } | undefined,
): () => OpsCatalogShadowInput | undefined {
  return () => {
    const served = feed();
    if (served === undefined) return undefined;
    const named = planDestinationRepository(stateDir);
    return named.outcome === "named" && `${named.owner}/${named.repo}` === served.repository ? served.current() : undefined;
  };
}

/**
 * With the host switch on, provisions a plan checkout at boot (W1-T12200); a clone failure is recorded and retried next
 * boot. The outcome omits repository names, paths under repos/ and clone output (W1-T11768).
 */
async function bootPlanDestination(
  stateDir: string,
  publicRepository: PlanDestinationRepository,
  log: (step: string, extra?: Record<string, unknown>) => void,
  opsSelection: OpsDispatchSelection,
): Promise<void> {
  const named = planDestinationRepository(stateDir);
  if (named.outcome === "off") return;
  const dispatch = { dispatch_ops: opsSelection.outcome, dispatch_ops_reason: opsSelectionReason(opsSelection) };
  if (named.outcome === "unreadable") {
    log("daemon.plan_destination", { outcome: "unreadable", kinds: [], reason: named.reason, ...dispatch });
    return;
  }
  const kinds = PLAN_DESTINATION_KINDS.filter((kind) => resolvePlanDestination(kind, stateDir, publicRepository).outcome === "destination");
  if (existsSync(join(named.checkoutDir, ".git"))) {
    log("daemon.plan_destination", { outcome: "named", kinds, checkout: "present", ...dispatch });
    return;
  }
  try {
    mkdirSync(dirname(named.checkoutDir), { recursive: true });
    // Same awaited clone as a target job's, so the event loop is not blocked. `gh` output reaches no row or log.
    await ghTextAsync(["repo", "clone", `${named.owner}/${named.repo}`, named.checkoutDir], { timeout: 300_000 });
    log("daemon.plan_destination", { outcome: "named", kinds, checkout: "cloned", ...dispatch });
  } catch (e) {
    // The message holds the command line, which names the repository. The row keeps the exit status or the error code only.
    const { code } = e as { code?: unknown };
    const cause = typeof code === "number" ? `exit ${code}` : typeof code === "string" ? code : "error";
    log("daemon.plan_destination", { outcome: "named", kinds, checkout: "clone_failed", reason: `gh repo clone failed (${cause})`, ...dispatch });
  }
}

/** One production composition, using the boot's existing gateway and its in-flight ownership. */
export function createDaemonInboxResponder(opts: {
  root: string;
  ledgerPath: string;
  scope: InboxCausalScope;
  ratify: Pick<RatifyCliHandle, "reframe">;
  decide: InboxResponderDeps["decide"];
  log: (step: string, extra?: Record<string, unknown>) => void;
}): InboxResponderDeps {
  const scope = { ...opts.scope }, threadStorePath = inboxThreadStorePath(opts.root);
  return {
    scope, threadStorePath, ledgerPath: opts.ledgerPath,
    readItems: () => registryThreadItems(join(opts.root, "state"), opts.ledgerPath, scope),
    reframe: (proposalId, feedback, input) => opts.ratify.reframe(proposalId, feedback, input),
    syncEvents: createThreadEventSync({ ledgerPath: opts.ledgerPath, threadStorePath, stateDir: join(opts.root, "state"), log: opts.log }).sync,
    decide: opts.decide,
  };
}

/** A scoped kick belongs to its target daemon; only self takes legacy unscoped kicks (W1-T10615). A filename/body
 *  mismatch stays on disk for the operator. */
export function daemonKickPort(root: string, target: { repo: string; isSelf: boolean }): {
  pendingKicks: () => DaemonKick[];
  clearKick: (taskId: string, repo?: string) => void;
} {
  const addressed = (kick: DaemonKick) => kick.repo === undefined ? target.isSelf : kick.repo.toLowerCase() === target.repo.toLowerCase();
  return {
    pendingKicks: () => pendingKicks(root).filter((kick) => addressed(kick) && existsSync(kickFilePath(root, kick.taskId, kick.repo))),
    clearKick: (taskId, repo) => { clearKick(root, taskId, repo); },
  };
}

/** W1-T10799: foreign repo-scoped markers and unfinished durable jobs under the CORE root, for
 *  {@link createNativeTargetJobRunner} only. Durable recovery survives a missing marker. */
export function daemonTargetJobPort(root: string, self: { repo: string }): {
  pendingTargetJobs: () => Array<DaemonKick & { repo: string; requestedAt?: string }>;
} {
  return {
    pendingTargetJobs: () => {
      const marked = pendingKicks(root).flatMap((kick) =>
        kick.repo !== undefined && kick.repo.toLowerCase() !== self.repo.toLowerCase() && existsSync(kickFilePath(root, kick.taskId, kick.repo))
          // W1-T14576: the marker's request time travels with it, so a waiting job's deferral row can say how long it waited.
          ? [{ taskId: kick.taskId, origin: kick.origin, repo: kick.repo, requestedAt: kick.requestedAt }] : []);
      const durable = fileTargetJobStore(root).readAll().filter((job) => job.status === "admitted" && job.repo.toLowerCase() !== self.repo.toLowerCase());
      return [...marked, ...durable.filter((job) => !marked.some((kick) => kick.origin === job.origin))];
    },
  };
}

/** Host governors and contract-pinned releases remain shared; repository decision reads are target-scoped. */
const TARGET_JOB_DAEMON_DEPS = [
  "checkStop", "checkPause", "checkCostGovernor", "checkQueueGovernor", "checkMemoryGovernor", "memoryReadTracker", "readMemoryStoreFailure",
  "checkQuietHours", "checkHeavyNewBuild", "readUsage", "readLedgerLines", "readDurableReleases",
  // W1-T15171: the core ledger's expedite history, so a target job's drain and core count one build in flight.
  "readExpeditePastWipHistory",
] as const satisfies readonly (keyof DrainDeps & keyof DaemonDeps)[];

/** Repository reads for one bounded target; host capacity still belongs to the Core daemon. */
export function createNativeTargetRepository(root: string, owner: string, repo: string, github: GitHub, _core: Partial<DaemonDeps> = {}) {
  const ledgerPath = ledgerPathFor({ root });
  const state = join(root, "state", "target-repositories", encodeURIComponent(owner.toLowerCase()), encodeURIComponent(repo.toLowerCase()));
  const cache = createDispatchBreakerCache();
  let snapshot: ReturnType<typeof readLedgerSnapshot> | undefined;
  let details = new Map<string, DispatchBreakerDetail>();
  let branches: ReturnType<NonNullable<GitHub["listOpenHeadBranches"]>> | undefined;
  let branchesRead = false;
  const current = () => {
    if (snapshot !== undefined) return snapshot;
    const source = readLedgerSnapshot(ledgerPath);
    const runRepos = new Map<string, Set<string>>();
    for (const row of source.lines) {
      if (row.step !== "run.start" || typeof row.run_id !== "string" || typeof row.repo !== "string") continue;
      const repos = runRepos.get(row.run_id) ?? new Set<string>();
      repos.add(row.repo.toLowerCase());
      runRepos.set(row.run_id, repos);
    }
    const rows = source.lines.filter((row) => {
      if (typeof row.repo === "string") return row.repo.toLowerCase() === repo.toLowerCase();
      const repos = typeof row.run_id === "string" ? runRepos.get(row.run_id) : undefined;
      return repos?.size === 1 && repos.has(repo.toLowerCase());
    });
    const lines = Object.defineProperties(rows, {
      torn: { value: source.lines.torn }, present: { value: source.lines.present },
    }) as LedgerLines;
    snapshot = { lines, index: buildLedgerIndex(lines) };
    return snapshot;
  };
  const detailFor = (id: string) => {
    let detail = details.get(id);
    if (detail === undefined) {
      detail = evaluateDispatchBreakerCorroboratedDetailed(ledgerPath, id, cache, () => {
        if (!branchesRead) { branches = github.listOpenHeadBranches?.(); branchesRead = true; }
        return branches;
      }, { snapshot: current() });
      details.set(id, detail);
    }
    return detail;
  };
  const governors = {
    beginSelectionPass: () => { snapshot = undefined; details = new Map(); branchesRead = false; },
    isCircuitTripped: (id: string) => detailFor(id).state === "tripped",
    isIndeterminate: (id: string) => detailFor(id).state === "indeterminate",
    breakerDetail: (id: string) => ({ ...detailFor(id) }),
    isLifetimeCapExceeded: (id: string) => hasRepeatedTaskAttributableLifetimeDispatches(current().lines, id, current().index),
  } satisfies Partial<DrainDeps>;
  return {
    persistCredit: (task: Plan["tasks"][number], pr: { number: number; url: string }, files: readonly string[] | undefined) => {
      if (files === undefined || files.length === 0) return "unreadable" as const;
      if (refusesAsPlanOnly(task, files)) return "plan-only" as const;
      const path = join(state, "credits.json");
      saveCreditStore(path, recordCredit(loadCreditStore(path), task.id, {
        source: "trailer", prUrl: pr.url, prNumber: pr.number, prState: "MERGED",
      }));
      return "recorded" as const;
    },
    project: (plan: Plan) => {
      governors.beginSelectionPass();
      github.resetFailureFlags?.();
      return projectPlan(plan, { ledgerPath, github, readLedger: () => current().lines,
        creditStorePath: join(state, "credits.json"), creditOverridePath: join(state, "credit-overrides.yaml"),
        skipUncreditedBuildWarning: true }, join(state, "status.json"));
    },
    governors,
  };
}

/** Keep each target's decision cache for this daemon lifetime, with no cross-repository aliasing. */
export function nativeTargetRepositoryResolver(root: string, githubFor: (owner: string, repo: string) => GitHub) {
  const scopes = new Map<string, ReturnType<typeof createNativeTargetRepository>>();
  return (owner: string, repo: string) => {
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    let scope = scopes.get(key);
    if (scope === undefined) {
      scope = createNativeTargetRepository(root, owner, repo, githubFor(owner, repo));
      scopes.set(key, scope);
    }
    return scope;
  };
}

export interface NativeTargetJobContext {
  /** The core daemon's config root: its ledger, its kick markers and the job records live under it. */
  root: string;
  /** The checkout whose reviewed managed set enrolls targets and whose registry names their live daemons. */
  repoRoot: string;
  log: (step: string, extra?: Record<string, unknown>) => void;
  nowMs: () => number;
  instances?: ProductBuildInstances;
  /** The target clone's plan path, derived exactly as `resolveDaemonTarget` derives it; undefined refuses to start. */
  planPathFor: (owner: string, repo: string) => string | undefined;
  /** Clone-if-absent, then sync that plan from origin/main through the existing plan-sync refusal. */
  syncPlan: (planPath: string, owner: string, repo: string) => Promise<{ plan: Plan } | { error: string }>;
  /** The merged/open-PR projection bound to the TARGET owner and repository, never the core repository's closures. */
  project: (plan: Plan, owner: string, repo: string) => Map<string, StatusProjection>;
  repositoryDeps: (owner: string, repo: string, core: DaemonDeps) => Partial<DrainDeps>;
  runTask: (taskId: string, target: { planPath: string; owner: string; repo: string; plan: Plan; onRunCreated: (runId: string) => void }) => Promise<RunResult>;
  claimHeld: BoundedTargetJobPorts["claimHeld"];
  runDrain?: typeof runDrain;
}

/** The Core daemon runs one managed-target job inline in its reserved lane (W1-T10799). */
export function createNativeTargetJobRunner(ctx: NativeTargetJobContext): (kick: DaemonKick & { repo: string }, daemonDeps: DaemonDeps, onDispatch?: () => void) => Promise<BoundedTargetJobOutcome> {
  const store = fileTargetJobStore(ctx.root);
  const stateDir = join(ctx.root, "state");
  let reserved = false;
  return async (kick, daemonDeps, chargeDispatch) => {
    if (reserved) {
      ctx.log("target_job.capacity_deferred", { task: kick.taskId, origin: kick.origin, repo: kick.repo, reason: "core lane reserved by another job" });
      return { state: "held", reason: "core lane reserved by another job" };
    }
    reserved = true;
    try {
      let owner = "";
      let planPath = "";
      let projection = new Map<string, StatusProjection>();
      const governors = Object.fromEntries(TARGET_JOB_DAEMON_DEPS.flatMap((key) => (daemonDeps[key] === undefined ? [] : [[key, daemonDeps[key]]]))) as Partial<DrainDeps>;
      const jobDeps: BoundedTargetJobPorts = {
        readJob: store.read,
        writeJob: store.write,
        admit: (repo) => nativeTargetAdmission(repo, { ...ctx.instances, repoRoot: ctx.repoRoot }),
        syncPlan: async (targetOwner, repo) => {
          const path = ctx.planPathFor(targetOwner, repo);
          if (path === undefined) return { error: "no target clone path" };
          owner = targetOwner;
          planPath = path;
          return ctx.syncPlan(path, targetOwner, repo);
        },
        claimHeld: ctx.claimHeld,
        // The core ledger's own receipts for THIS origin, read from the dispatch time the durable record kept.
        execution: (record) => readTargetExecution(stateDir, { taskId: record.taskId, origin: record.origin, repo: record.repo,
          requestedAt: fixedClock(Date.parse(record.updatedAt) - 60_000).iso(), nowMs: ctx.nowMs(), runId: record.runId }),
        drain: (plan, opts, onDispatch) => {
          const repository = ctx.repositoryDeps(owner, kick.repo, daemonDeps);
          return (ctx.runDrain ?? runDrain)(plan, {
          ...governors,
          ...repository,
          refreshMerged: () => {
            projection = ctx.project(plan, owner, kick.repo);
            return (id) => projection.get(id)?.merged ?? false;
          },
          isOpenPr: (id) => { const row = projection.get(id); return row?.prState === "OPEN" ? row.prNumber : undefined; },
          isCreditIndeterminate: (id) => projection.get(id)?.indeterminate === true,
          isIndeterminate: (id) => projection.get(id)?.indeterminate === true || repository.isIndeterminate?.(id) === true,
          isIndependentFailureBlocked: (id) => projection.get(id)?.independentFailureBlocked === true,
          runOne: async (id) => {
            onDispatch();
            chargeDispatch?.();
            return ctx.runTask(id, { planPath, owner, repo: kick.repo, plan, onRunCreated: (runId) => {
              const read = store.read(kick.origin);
              if (read.state !== "found" || read.record.status !== "admitted" || read.record.runId !== undefined) throw new Error("native job identity unavailable");
              store.write({ ...read.record, runId });
              ctx.log("console.kick_dispatched", { task: id, origin: kick.origin, repo: kick.repo, native_run_id: runId });
            } });
          },
          log: (step, extra) => ctx.log(step, { ...extra, owner, repo: kick.repo }),
        }, opts);
        },
        clearKick: (taskId, repo) => { clearKick(ctx.root, taskId, repo); },
        log: ctx.log,
        nowIso: () => clockFromMillisFn(ctx.nowMs).iso(),
      };
      return await runBoundedTargetJob(kick, jobDeps);
    } finally { reserved = false; }
  };
}

/** W1-T15823: the plan and ops readers that both the full and the light sweep hooks run under. */
export function daemonSweepTaskReaders(o: {
  activePlanRef: { readonly current: Plan };
  opsRepository: () => string | undefined;
  currentOpsCatalog: () => OpsCatalogShadowInput | undefined;
}) {
  return {
    reloadPlanForFixImpl: () => o.activePlanRef.current,
    opsCatalogForContract: { get repository() { return o.opsRepository(); }, current: o.currentOpsCatalog },
  };
}

/** W1-T10897: the checkout whose `origin` is the target repo: this one for self, else the clone under `repos/`. */
export function daemonTargetCheckoutRoot(target: { repo: string; isSelf: boolean }, configRoot: string, selfRoot: string = repoRoot): string {
  return target.isSelf ? selfRoot : join(configRoot, "repos", target.repo);
}

/** Reads raw run-* refs once per pass, spending no API budget (W1-T916). The sync reader fails open with an empty
 *  result, tested offline through the injected exec. */
type RunBranchSyncExec = (cmd: string, args: string[], opts: { encoding: "utf8"; cwd: string }) => string;
type RunBranchAsyncExec = (cmd: string, args: string[], opts: { encoding: "utf8"; cwd: string; timeout: number; killSignal: "SIGKILL" }) => Promise<{ stdout: string }>;

/** The production ports of {@link releaseFinishedHolds}: the sealed ops landing, core's pull requests and the operator's alerts. */
export function daemonHoldRelease(o: {
  destination: HoldReleasePorts["destination"]; openPullRequests: HoldReleasePorts["openPullRequests"]; openPullRequestsReadAtMs: HoldReleasePorts["openPullRequestsReadAtMs"]; coreCheckout: string; stateRoot: string; owner: string; repo: string;
  ledgerPath: string; runId: string; log: HoldReleasePorts["log"];
}, io: Pick<ProductionPlanGardenOpsOptions, "landTaskFiles" | "planPrPreflight"> & { issues?: AsyncIssueGateway; fetch?: (args: string[]) => Promise<unknown> } = {}): HoldReleasePorts {
  const { issues, fetch = ghJsonAsync, ...landing } = io;
  return {
    destination: o.destination, openPullRequests: o.openPullRequests, openPullRequestsReadAtMs: o.openPullRequestsReadAtMs, coreCheckout: o.coreCheckout, log: o.log,
    readOpenPullRequests: async () => {
      try {
        const rows = await fetch(openPrsRestArgs(o.owner, o.repo)) as RestPullRow[];
        return rows.map((row) => ({ number: row.number, headRefName: row.head?.ref }));
      } catch {
        return undefined; // unreadable: this pass goes by the daemon's older list
      }
    },
    pullRequest: async (number) => {
      try {
        const row = await fetch(singlePrRestArgs(o.owner, o.repo, number)) as RestPullRow;
        return { state: prStateFromRest(row), branch: row.head?.ref ?? "", draft: row.draft !== false,
          ownRepository: row.head?.repo?.full_name?.toLowerCase() === `${o.owner}/${o.repo}`.toLowerCase() };
      } catch {
        return undefined; // unreadable: the hold stays and the next pass asks again
      }
    },
    branchMovedAtMs: async (task, branch) => {
      const listed = await readRunBranchActivity(task, gitClaimRunnerAsync(o.coreCheckout));
      return listed.ok ? listed.branches.find(({ ref }) => ref === `refs/heads/${branch}`)?.atMs ?? null : undefined;
    },
    viewRetirement: (task) => latestViewRetirementReport(dirname(o.ledgerPath), task),
    staged: () => new Set(stagedTaskFiles(o.stateRoot).map(({ relPath }) => relPath)),
    land: (at, inputs, pin) => landOpsPlanTaskFiles({ repoRoot: o.coreCheckout, stateRoot: o.stateRoot, log: o.log, ...landing }, at, inputs, pin),
    report: askedOnce(join(o.stateRoot, "hold-questions-asked.json"), (escalation) =>
      tryEscalateAsync(escalation, { issues: issues ?? ghIssueGatewayAsync(o.owner, o.repo), ledgerPath: o.ledgerPath, runId: o.runId })),
  };
}

/** W1-T13671: the tick's live PR state, the REST row and fold of run-task.ts's ghLiveStateByNumberAsync; a failed read
 *  is `undefined`. */
export function daemonLiveStateReader(owner: string, repo: string): (taskId: string, prNumber: number) => Promise<string | undefined> {
  return async (_taskId, prNumber) => {
    try {
      return prStateFromRest((await ghJsonAsync(singlePrRestArgs(owner, repo, prNumber))) as Parameters<typeof prStateFromRest>[0]);
    } catch (e) {
      void e; // unreadable => undefined; the tick ledgers dispatch.live_state_indeterminate
      return undefined;
    }
  };
}

/** W1-T10897: a leading checkout path names the repo whose `origin` is listed; without one it is this engine checkout. */
export function readPushedRunBranchesOutput(checkout: string, exec?: RunBranchSyncExec): string;
export function readPushedRunBranchesOutput(exec?: RunBranchSyncExec): string;
export function readPushedRunBranchesOutput(...args: [(string | RunBranchSyncExec)?, RunBranchSyncExec?]): string {
  const [cwd, exec = execFileSync as never] = typeof args[0] === "string" ? [args[0], args[1]] : [repoRoot, args[0]];
  try {
    return exec("git", ["ls-remote", "--heads", "origin", "run-*"], { encoding: "utf8", cwd });
  } catch {
    // Deliberate fail-open: unreadable refs and no refs both leave dispatch eligible (W1-T916).
    return "";
  }
}

/** W1-T5805: the awaited form for each tick and lane refill. It is killed past `timeoutMs` and REJECTS on failure, so
 *  the daemon ledgers it and fails open. The rejection names the checkout, a consumer's target (W1-T10897). */
export function readPushedRunBranchesOutputAsync(checkout: string, exec?: RunBranchAsyncExec, timeoutMs?: number): Promise<string>;
export function readPushedRunBranchesOutputAsync(exec?: RunBranchAsyncExec, timeoutMs?: number): Promise<string>;
export async function readPushedRunBranchesOutputAsync(
  ...args: [(string | RunBranchAsyncExec)?, (RunBranchAsyncExec | number)?, number?]
): Promise<string> {
  const [cwd, exec = execFileRouted, timeoutMs = GATEWAY_FETCH_TIMEOUT_MS] = typeof args[0] === "string"
    ? [args[0], args[1] as RunBranchAsyncExec | undefined, args[2]]
    : [repoRoot, args[0], args[1] as number | undefined];
  const opts = { encoding: "utf8", cwd, timeout: timeoutMs, killSignal: "SIGKILL" } as const;
  try {
    return (await exec("git", ["ls-remote", "--heads", "origin", "run-*"], opts)).stdout;
  } catch (error) {
    throw new Error(`run-branch listing in ${cwd}: ${String((error as Error)?.message ?? error)}`, { cause: error });
  }
}

/** The drain reader's page bound; W1-T9243 owns replacing it. */
const CLOSED_RUN_BRANCH_PR_MAX_PAGES = 8;

type PrListRow = { number?: number; head?: { ref?: string }; merged_at?: string | null; updated_at?: string };
type PrListFetch = (args: string[]) => Promise<unknown>;
const ghPrListFetch: PrListFetch = (args) => ghJsonAsync(args);

/** Newest-updated-first PR pages up to a short page, `maxPages` or `last`; REJECTS on a failed or malformed page. */
async function walkPrList(owner: string, repo: string, state: "open" | "closed", fetch: PrListFetch, maxPages: number,
  last: (rows: readonly PrListRow[]) => boolean = () => false): Promise<PrListRow[]> {
  const all: PrListRow[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = await fetch(boardPrsRestArgs(owner, repo, state, page, 100));
    if (!Array.isArray(rows)) throw new Error(`${state} pull-request page ${page} of ${owner}/${repo} is not a list`);
    all.push(...rows as PrListRow[]);
    if (rows.length < 100 || last(all)) break;
  }
  return all;
}

const closedPrLines = (rows: readonly PrListRow[]): string =>
  rows.filter((row) => row.head?.ref).map((row) => `${row.head!.ref}\t${row.merged_at == null}`).join("\n");

/** W1-T14233: awaited closed-PR listing; REJECTS on a failed or malformed page, so every ref keeps blocking. */
export async function readClosedRunBranchPrsOutputAsync(
  owner: string, repo: string, fetch: PrListFetch = ghPrListFetch,
): Promise<string> {
  return closedPrLines(await walkPrList(owner, repo, "closed", fetch, CLOSED_RUN_BRANCH_PR_MAX_PAGES));
}

/** W1-T17125: the per-refill form. It holds what it read and stops at the page passing the newest held update (an equal
 *  time does not stop it). Reopened PRs leave the closed list silently, so held rows are filtered by open heads; with
 *  nothing held or heads unread, it walks the whole bound.
 *  INVARIANT: only a completed walk is held, so a failed page releases no branch. */
export function createClosedRunBranchPrReader(owner: string, repo: string, fetch: PrListFetch = ghPrListFetch): () => Promise<string> {
  const held = new Map<number, PrListRow>();
  const updatedAtMs = (row: PrListRow): number => Date.parse(row.updated_at ?? "");
  const holdable = (row: PrListRow): row is PrListRow & { number: number } => row.number !== undefined && Number.isFinite(updatedAtMs(row));
  const openHeads = async (): Promise<ReadonlySet<string> | undefined> => {
    try {
      return new Set((await walkPrList(owner, repo, "open", fetch, Number.POSITIVE_INFINITY)).flatMap((row) => row.head?.ref ?? []));
    } catch (error) {
      void error; // Reason: without the open heads a held row may be stale, so the caller walks the whole bound instead.
      return undefined;
    }
  };
  return async () => {
    const open = held.size > 0 ? await openHeads() : undefined;
    const newestMs = Math.max(...[...held.values()].map(updatedAtMs));
    const walked = await walkPrList(owner, repo, "closed", fetch, CLOSED_RUN_BRANCH_PR_MAX_PAGES,
      (rows) => open !== undefined && rows.every(holdable) && updatedAtMs(rows.at(-1)!) < newestMs);
    for (const row of walked) {
      const before = holdable(row) ? held.get(row.number) : undefined;
      if (holdable(row) && !(before && updatedAtMs(before) > updatedAtMs(row))) held.set(row.number, row);
    }
    if (open === undefined || !walked.every(holdable)) return closedPrLines(walked);
    return closedPrLines([...held.values()].filter(({ head }) => head?.ref !== undefined && !open.has(head.ref)));
  };
}

/** Render a {@link DaemonSummary} — "what happened, or is happening" — at a glance. */
function renderDaemonSummary(s: DaemonSummary): string {
  return [
    "── daemon summary ────────────────────────────────────────",
    `attempted : ${s.attempted.length ? s.attempted.join(", ") : "(none)"}`,
    `merged    : ${s.merged.length ? s.merged.join(", ") : "(none)"}`,
    `stopped   : ${s.stopReason}${s.stopDetail ? ` — ${s.stopDetail}` : ""}`,
    `idle ticks: ${s.ticks}`,
    `cost      : notional $${s.costUsd.toFixed(4)}`,
    "──────────────────────────────────────────────────────────",
  ].join("\n");
}

/** W1-T13367: the SRE lane's history reader for the daemon's lifetime; loads off the loop, keeps a digest of each
 *  rotation and reads only new live bytes. */
let sreLaneFlowHistory: EscalationTriageHistoryReader | undefined;

export function startBoundedDaemonSreLane(
  input: (mergedLastDay: number) => Promise<SreLaneInput>,
  mergedLastDay: () => Promise<number>,
  log: (step: string, extra?: Record<string, unknown>) => void,
): ReturnType<typeof startDaemonSreLane> {
  return intervalMs => {
    let current: SreLaneInput;
    return startDaemonSreLane(() => current, async () => {
      const rate = await mergedLastDay();
      current = await input(rate);
      return rate;
    }, log)(intervalMs);
  };
}

/** W1-T19207: the daily summary's ports: this daemon's own saved list, the settings file and the summarize lane's worker. */
export function dailyChangesSummary(config: Config, checkout: string, repository: string): { job: SummaryJob; write: SummaryWriter } {
  return {
    job: { root: config.root, repository, readSettings: () => parseSummarySettings(readFileSync(summarySettingsPath(checkout), "utf8")) },
    write: changesSummaryWriter({ cwd: config.root, settingsFile: () => {
      const install = resolveInstallRoot(config);
      return renderWorkerSettings({ templatePath: join(install, "settings", "worker.json"), hooksDir: join(install, "hooks"),
        outPath: join(config.root, "tmp", "changes-summary-settings.json") });
    } }),
  };
}

export async function daemonSreLaneEnabled(
  stateRoot: string,
  installRoot: string,
  log: (step: string, extra?: Record<string, unknown>) => void,
  unresolved?: SreLaneUnresolvedPage,
  /** W1-T14649: the boot passes this so the page, a whole-ledger-union read, settles off the boot path; it never rejects. */
  background?: (paged: Promise<void>) => void,
): Promise<boolean> {
  const registryPath = process.env.RMD_SELECTED_INSTANCE_REGISTRY !== undefined
    ? process.env.RMD_SELECTED_INSTANCE_REGISTRY.trim()
    : process.env.RMD_INSTANCE_REGISTRY?.trim() || daemonInstanceRegistryPath(installRoot);
  const sreLane = {
    instance: await resolveSreLaneInstance({ stateRoot, registryPath }),
    env: { RMD_SRE_LANE: process.env.RMD_SRE_LANE },
  };
  const row = sreLaneStartRow(sreLane);
  log(row.step, row.fields);
  const enabled = sreLaneEnabled(sreLane);
  if (unresolved !== undefined) {
    const registryFromEnv = process.env.RMD_SELECTED_INSTANCE_REGISTRY !== undefined || Boolean(process.env.RMD_INSTANCE_REGISTRY?.trim());
    const paged = pageUnresolvedSreLane(sreLane, enabled, { stateRoot, registryPath, registryFromEnv }, unresolved, log);
    if (background !== undefined) background(paged);
    else await paged;
  }
  return enabled;
}

/** W1-T14611: the page a primary daemon's unresolved SRE lane raises, and the clear its next start sends. */
export interface SreLaneUnresolvedPage {
  escalate: (info: SreLaneUnresolvedInfo) => Promise<void>;
  clear: (info: { stateRoot: string; instance: string | null }) => Promise<void>;
}

/** Pages on ANY state root, container or host: only disabled, unresolved, not RMD_SRE_LANE=0, and one live primary. */
async function pageUnresolvedSreLane(
  sreLane: Parameters<typeof sreLaneEnabled>[0],
  enabled: boolean,
  where: { stateRoot: string; registryPath: string; registryFromEnv: boolean },
  unresolved: SreLaneUnresolvedPage,
  log: (step: string, extra?: Record<string, unknown>) => void,
): Promise<void> {
  const { instance } = sreLane;
  try {
    if (enabled) {
      await unresolved.clear({ stateRoot: where.stateRoot, instance: instance.resolved ? instance.name : null });
      return;
    }
    if (instance.resolved || sreLane.env.RMD_SRE_LANE?.trim() === "0") return;
    const primaries = await livePrimaryNames(where.registryPath);
    if (!("names" in primaries) || primaries.names.length !== 1) return;
    // Under the test runner only a fixture registry named by env under tmpdir is read: a checkout copied there would
    // otherwise page the real primary (W1-T14611).
    const fixture = where.registryFromEnv && realpathSync(where.registryPath).startsWith(realpathSync(tmpdir()) + sep);
    if (isTestRunner() && !fixture) return;
    await unresolved.escalate({ primary: primaries.names[0]!, stateRoot: where.stateRoot, registry: where.registryPath, reason: instance.why });
  } catch (error) {
    log("daemon.escalation.failed", { task: "daemon", error: String((error as Error)?.message ?? error) });
  }
}

async function livePrimaryNames(registryPath: string): Promise<{ names: string[] } | { unreadable: string }> {
  try {
    return { names: parseInstanceRegistry(await readFile(registryPath, "utf8")).instances
      .filter((row) => row.live && row.primary === true).map((row) => row.name) };
  } catch (error) {
    return { unreadable: String((error as Error)?.message ?? error) };
  }
}

/** W1-T12236/W1-T13709/W1-T13831: any pass may use a fresh, clean tick read, except refills and other callers that
 *  omit the read kind; boot callers may omit it. */
export function servedOpenPrViews(
  published: () => ReadGeneration<TickReadFacts> | undefined,
  tickStartedAtMs: () => number | undefined,
): (scope?: LightPassScope, read?: "pass" | "refill") => (Promise<OpenPrView[]> & { servedReadStartedAtMs?: number }) | undefined {
  return (scope, read = scope?.scope === "boot" ? "pass" : "refill") => {
    const generation = published();
    const startedAtMs = tickStartedAtMs();
    if (read !== "pass" || !generation || startedAtMs === undefined) return undefined;
    if (generation.readStartedAtMs < startedAtMs || generation.facts.openPrError !== undefined) return undefined;
    return Object.assign(Promise.resolve(structuredClone(generation.facts.openPrViews)), { servedReadStartedAtMs: generation.readStartedAtMs });
  };
}

/** W1-T11770: one GitHub `<owner>/<name>`: no path, URL, `.` or `..` segment. */
function isOpsCatalogSlug(slug: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(slug) && !/\/\.{1,2}$/.test(slug) && !slug.includes("..");
}

/** W1-T11770: the tick reads `current` synchronously, getting the last completed refresh; each read starts at most one
 *  refresh behind it (the W1-T7744 filing-prefetch shape). */
/** BACKSTOP: completed private evidence expires even if a successor refresh hangs. W1-T14564: an expired ok snapshot
 *  is still served, marked last good; only evidence with no snapshot is held. */
export const OPS_DISPATCH_SOURCE_MAX_AGE_MS = 120_000;

/** W1-T13052: the daemon refreshes on its own timer, so evidence stays younger than the bound between slow cycles. */
export const OPS_DISPATCH_SOURCE_REFRESH_MS = 45_000;

/** W1-T13705: one row per completed refresh, saying why a catalog is unreadable, with no URL, body or token.
 *  W1-T14374: plus shard and byte counts and any derived bound. */
export const OPS_CATALOG_REFRESHED_STEP = "dispatch.ops_catalog_refreshed";
/** W1-T14707: the boot's union read also carries these rows, so rotation keeps the ops wait's full-read sample. */
const OPS_RESTART_HISTORY_STEPS: readonly string[] = [OPS_CATALOG_REFRESHED_STEP];
const DAEMON_RESTART_HISTORY_STEPS: readonly string[] = [...RESTART_HISTORY_STEPS, ...OPS_RESTART_HISTORY_STEPS];

const OPS_FULL_REFRESH_WINDOW = 40;

function opsFullRefreshDuration(row: Record<string, unknown>): number | undefined {
  const ms = row.duration_ms;
  return row.kind === "full" && typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

/** W1-T14707: earlier processes' newest full refreshes, oldest first. A row read twice counts once, and this run's own
 *  rows are skipped because they are counted as they complete. */
export function recentOpsFullRefreshes(rows: readonly unknown[], ownRunId?: string): number[] {
  const seen = new Set<string>();
  const found: Array<{ at: number; ms: number }> = [];
  for (const entry of rows) {
    let row: unknown = entry;
    if (typeof entry === "string") {
      if (!entry.includes(OPS_CATALOG_REFRESHED_STEP)) continue;
      try { row = JSON.parse(entry); } catch (error) { void error; /* a torn row records no duration */ continue; }
    }
    if (row === null || typeof row !== "object") continue;
    const fields = row as Record<string, unknown>;
    if (fields.step !== OPS_CATALOG_REFRESHED_STEP || (ownRunId !== undefined && fields.run_id === ownRunId)) continue;
    const ms = opsFullRefreshDuration(fields);
    if (ms === undefined) continue;
    const key = JSON.stringify([fields.ts, fields.run_id, ms]);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = typeof fields.ts === "string" ? Date.parse(fields.ts) : Number.NaN;
    found.push({ at: Number.isFinite(at) ? at : 0, ms });
  }
  // A stable sort keeps the read order among rows with no readable time.
  return found.sort((a, b) => a.at - b.at).slice(-OPS_FULL_REFRESH_WINDOW).map(({ ms }) => ms);
}

export function opsCatalogShadowFeed(
  source: OpsCatalogShadowSource, clock: Clock = systemClock,
  opts: {
    refreshEveryMs?: number; log?: (step: string, fields: Record<string, unknown>) => void;
    /** W1-T14218: told each settled refresh, after it is the evidence and its row is written. */
    onSettled?: (input: OpsCatalogShadowInput) => void;
  } = {},
): {
  current(): OpsCatalogShadowInput | undefined;
  forDispatch(): OpsCatalogShadowInput | undefined;
  pending(): Promise<void> | undefined;
  stop(): void;
} {
  let latest: OpsCatalogShadowInput | undefined;
  /** W1-T14564: the newest ok evidence and its age origin, kept while a later refresh fails. */
  let latestOk: { input: OpsCatalogShadowInput; at: number } | undefined;
  let inFlight: Promise<void> | undefined;
  // Only closed labels and numbers are copied: the input's private plan handle never reaches the row.
  const logRefresh = (served: OpsCatalogShadowInput, durationMs: number): void => {
    if (!opts.log) return;
    // W1-T14564: a refresh the kept snapshot answered reports its refusal in the row's own fields, as before.
    const input = served.refused ?? served;
    try {
      opts.log(OPS_CATALOG_REFRESHED_STEP, {
        outcome: input.outcome, refusal_stage: input.refusalStage ?? null, duration_ms: durationMs,
        kind: input.kind ?? null, http_status_class: input.httpStatusClass ?? null,
        // W1-T14374: counts and the bound's three numbers; each is copied by name, so no other field of either reaches the row.
        shards: input.counts?.shards ?? null, bytes: input.counts?.bytes ?? null,
        bound: input.bound ? { reason: input.bound.reason, observed: input.bound.observed, allowed: input.bound.allowed } : null,
        // W1-T14564: a kept-snapshot answer adds the refusal and snapshot age; other rows keep exactly their fields.
        ...(served.lastGood ? { refusal: served.lastGood.refusal, snapshot_age_ms: served.lastGood.snapshotAgeMs } : {}),
      });
    } catch {
      // A diagnostic row that cannot be written never changes the evidence the refresh produced.
    }
  };
  const start = (): void => {
    if (inFlight) return;
    const startedAt = clock.now();
    let finalRefStartedAt = startedAt;
    // refresh() answers failure as an outcome; an unexpected rejection remains unreadable.
    inFlight = source.refresh(() => { finalRefStartedAt = clock.now(); }).then((input) => {
      latest = input;
      // A failed closing ref cannot refresh the age of a last-good answer.
      if (input.outcome === "ok") latestOk = { input, at: input.lastGood ? startedAt : finalRefStartedAt };
    }, (error: unknown) => {
      latest = { outcome: "unreadable", refusalStage: "source_refresh" }; void error;
    }).then(() => {
      if (!latest) return;
      logRefresh(latest, clock.now() - startedAt);
      try {
        opts.onSettled?.(latest);
      } catch (error) {
        // A listener that throws never changes the evidence the refresh produced, nor its row.
        void error;
      }
    }).finally(() => { inFlight = undefined; });
  };
  const timer = opts.refreshEveryMs === undefined ? undefined : setInterval(start, opts.refreshEveryMs);
  timer?.unref();
  return {
    current: () => { start(); return latest; },
    pending: () => inFlight,
    forDispatch: () => {
      // W1-T14564 (operator ruling 2026-11-23): any ok evidence is served, current or marked last good. With no snapshot,
      // a failure or the bound holds dispatch: never an empty catalog.
      if (latestOk === undefined) return latest;
      const age = clock.now() - latestOk.at;
      const current = latest === latestOk.input && Number.isFinite(age) && age >= 0 && age < OPS_DISPATCH_SOURCE_MAX_AGE_MS;
      if (current) return latestOk.input;
      const refusal = latest !== undefined && latest.outcome !== "ok" ? latest : { outcome: "stale" as const, refusalStage: "snapshot_age" as const };
      const snapshotAgeMs = (Number.isFinite(age) && age >= 0 ? age : 0) + (latestOk.input.lastGood?.snapshotAgeMs ?? 0);
      return servedAsLastGood(latestOk.input, { refusal: refusal.outcome, ...(refusal.refusalStage ? { refusalStage: refusal.refusalStage } : {}), snapshotAgeMs });
    },
    stop: () => { if (timer !== undefined) clearInterval(timer); },
  };
}

/** Warms filing history off-loop on settled ops snapshots, so the first post-boot selection can date tasks
 *  (W1-T14214, W1-T14218). */
export function opsCatalogFilingFeeds(
  source: OpsCatalogShadowSource | undefined, clock: Clock,
  feed: { refreshEveryMs?: number; log?: (step: string, fields: Record<string, unknown>) => void },
  filing: Omit<CatalogFilingReaderOpts, "ops"> & { ops: (latest: OpsCatalogShadowInput | undefined) => OpsFilingBinding | undefined },
) {
  function warmOpsFiling(input: OpsCatalogShadowInput): void {
    if (input.outcome !== "ok") return;
    // A warm-up that cannot read leaves the selection's own prefetch-behind read, which names any refusal.
    datedFiling.refresh().then(undefined, (error: unknown) => { void error; });
  }
  let opsShadow: ReturnType<typeof opsCatalogShadowFeed> | undefined;
  const datedFiling = catalogFilingReader({ ...filing, ops: () => filing.ops(opsShadow?.forDispatch()) });
  const stopSource = () => {
    opsShadow?.stop();
    opsShadow = undefined;
  };
  const startSource = (next: NonNullable<typeof source>) => {
    stopSource();
    opsShadow = opsCatalogShadowFeed(next, clock, { ...feed, onSettled: warmOpsFiling });
    return opsShadow;
  };
  if (source !== undefined) startSource(source);
  return { get opsShadow() { return opsShadow; }, datedFiling, startSource, stopSource };
}

/** W1-T14360: a task's declared expedite from the public plan, or the last ops snapshot while ok and young. It reads no
 *  catalog, so adds no GitHub read; otherwise it declares none. */
export function catalogTaskExpedite(
  publicPlan: () => Plan | undefined, ops: () => OpsCatalogShadowInput | undefined,
): (taskId: string) => string | undefined {
  return (taskId) => {
    const declared = publicPlan()?.byId.get(taskId)?.expedite;
    if (declared !== undefined && declared.trim() !== "") return declared;
    const snapshot = ops();
    return snapshot?.outcome === "ok" ? snapshot.plan?.byId.get(taskId)?.expedite : undefined;
  };
}

/** The facts one full pass is served. Its own read covers both catalogs, as a served dispatch read does: with the
 *  public plan alone, 62 of 63 passes (2026-12-28/29) recorded no merge of a task that only the ops catalog holds. */
export function fullPassTickRead(o: {
  published: () => ReadGeneration<TickReadFacts> | undefined;
  read: Parameters<typeof onePassPerGeneration<TickReadInput, TickReadFacts>>[1];
  publicPlan: () => Plan; ops: () => OpsCatalogShadowInput | undefined;
  previous: () => ReadonlyMap<string, StatusProjection> | undefined;
  stamp: HostFn; // run-task.ts's servedTickRead, which this module may not import
  log: (step: string, extra?: Record<string, unknown>) => void;
}) {
  const ownInput = (): TickReadInput => {
    const previous = o.previous();
    return { plan: catalogReferentPlan(o.publicPlan(), o.ops()), previousProjection: previous ? [...previous] : undefined };
  };
  return keepLastServe(onePassPerGeneration(o.published, o.read, ownInput, { log: o.log }),
    (fullPass) => o.stamp(fullPass, o.published));
}

/** W1-T15462: a task's `ends_incidents`, like {@link catalogTaskExpedite}: public plan first, then an ok ops snapshot. */
export function catalogTaskEndsIncidents(
  publicPlan: () => Plan | undefined, ops: () => OpsCatalogShadowInput | undefined,
): (taskId: string) => readonly string[] | undefined {
  return (taskId) => {
    const declared = publicPlan()?.byId.get(taskId)?.ends_incidents;
    if (declared?.length) return declared;
    const snapshot = ops();
    return snapshot?.outcome === "ok" ? snapshot.plan?.byId.get(taskId)?.ends_incidents : undefined;
  };
}

/** W1-T14360: the freshness reading, with each pending commit tagged with the tasks its own Remudero-Task lines name. */
export function withPendingCommitTasks(
  read: () => Promise<DaemonFreshness>, git: (args: string[]) => Promise<string>,
): () => Promise<DaemonFreshness> {
  const tag = pendingCommitTaskReader(git);
  return async () => {
    const freshness = await read();
    if (!freshness.stale || freshness.changes === undefined) return freshness;
    const changes = await tag(freshness.changes);
    return changes.every((change, index) => change === freshness.changes![index]) ? freshness : { ...freshness, changes };
  };
}

type OpsDispatchSelection = PlanTaskMoveFlag;

/** Read one flag of the selection file, reusing canonical repository validation and refusing a changed file. */
function planDestinationFlag(stateDir: string, name: "dispatch_ops_tasks" | "move_public_tasks", invalid: string,
  readFile: (path: string) => string | undefined = readFileIfExists): OpsDispatchSelection {
  try {
    const path = planDestinationPath(stateDir), before = readFile(path);
    if (before === undefined) return { outcome: "off" };
    const record: unknown = JSON.parse(before);
    if (record === null || typeof record !== "object" || Array.isArray(record)) return { outcome: "unavailable", reason: "selection_unreadable" };
    const flag = (record as Record<string, unknown>)[name];
    if (flag === undefined || flag === false) return { outcome: "off" };
    if (flag !== true) return { outcome: "unavailable", reason: invalid };
    const named = planDestinationRepository(stateDir);
    if (before !== readFile(path)) return { outcome: "unavailable", reason: "selection_changed" };
    if (named.outcome !== "named" || (record as Record<string, unknown>).repository !== `${named.owner}/${named.repo}`) {
      return { outcome: "unavailable", reason: "selection_unreadable" };
    }
    return { outcome: "on", repository: `${named.owner}/${named.repo}`, checkoutDir: named.checkoutDir };
  } catch (error) {
    // A local selection failure is UNKNOWN, never a public fallback for a private task.
    void error;
    return { outcome: "unavailable", reason: "selection_unreadable" };
  }
}

function opsDispatchSelection(stateDir: string): OpsDispatchSelection {
  return planDestinationFlag(stateDir, "dispatch_ops_tasks", "invalid_dispatch_flag");
}

function opsSelectionReason(selection: OpsDispatchSelection): string | undefined {
  return selection.outcome === "unavailable" ? selection.reason : undefined;
}

/** W1-T13681: `move_public_tasks` beside `dispatch_ops_tasks`, each read with the same rules on every tick. */
export function planTaskMoveSwitch(stateDir: string, readFile?: (path: string) => string | undefined): PlanTaskMoveSwitch {
  return { move: planDestinationFlag(stateDir, "move_public_tasks", "invalid_move_flag", readFile),
    dispatch: planDestinationFlag(stateDir, "dispatch_ops_tasks", "invalid_dispatch_flag", readFile) };
}

/** W1-T12244: the parts of the time from the process start to the first tick, on the daemon clock. */
function startBootPhases(clock: Pick<Clock, "now">, uptimeMs: number): BootPhases {
  const startedAtMs = clock.now() - uptimeMs;
  const parts: Record<string, number> = {};
  let lastMs = startedAtMs;
  let taken = false;
  return {
    mark: (name) => {
      const atMs = clock.now();
      parts[`${name}_ms`] = (parts[`${name}_ms`] ?? 0) + atMs - lastMs;
      lastMs = atMs;
    },
    firstTick: (log) => {
      if (taken) return;
      taken = true;
      const totalMs = clock.now() - startedAtMs;
      const namedMs = Object.values(parts).reduce((sum, ms) => sum + ms, 0);
      try {
        log("daemon.boot_phases", { ...parts, other_ms: totalMs - namedMs, total_ms: totalMs });
      } catch {
        // A timing row that cannot be written never stops the start; the tick row before it was written.
      }
    },
  };
}

/** W1-T12228: `plan/policy.yaml`'s `freshnessRestart` rows as the daemon's options, beside `sweepWallClockBoundMs`. */
export function freshnessRestartOpts(rows: FreshnessRestartValues, bounds: Policy["bounds"] = {}): Pick<DaemonOpts,
  "freshnessScoreLimit" | "freshnessStalenessHorizonMs" | "freshnessQuietWindowMs" | "freshnessMinLifetimeMs" |
  "freshnessLikelyFraction" | "freshnessMaxDrainWaitMs" | "freshnessLoopOnlyHorizonMs" | "freshnessRestartCaps"> {
  return {
    freshnessScoreLimit: rows.scoreLimit,
    freshnessStalenessHorizonMs: rows.stalenessHorizonMs,
    freshnessQuietWindowMs: rows.quietWindowMs,
    freshnessMinLifetimeMs: rows.minLifetimeMs,
    freshnessRestartCaps: {
      minLifetimeMs: bounds["freshnessRestart.minLifetimeMs"]?.max ?? DEFAULT_RESTART_BOUND_CAPS.minLifetimeMs,
      scoreLimit: bounds["freshnessRestart.scoreLimit"]?.max ?? DEFAULT_RESTART_BOUND_CAPS.scoreLimit,
      loopOnlyHorizonMs: bounds["freshnessRestart.loopOnlyHorizonMs"]?.max ?? DEFAULT_RESTART_BOUND_CAPS.loopOnlyHorizonMs,
    },
    ...(rows.likelyFraction === undefined ? {} : { freshnessLikelyFraction: rows.likelyFraction }),
    ...(rows.maxDrainWaitMs === undefined ? {} : { freshnessMaxDrainWaitMs: rows.maxDrainWaitMs }),
    // W1-T12230: the loop-only horizon reaches the daemon; absent, it keeps one horizon for both classes.
    ...(rows.loopOnlyHorizonMs === undefined ? {} : { freshnessLoopOnlyHorizonMs: rows.loopOnlyHorizonMs }),
  };
}

/** W1-T12228: the live-edit ladder weighs pressure with the daemon's own score limit and staleness horizon. */
export function freshnessRestartLadder(rows: FreshnessRestartValues): { scoreLimit: number; stalenessHorizonMs: number } {
  return { scoreLimit: rows.scoreLimit, stalenessHorizonMs: rows.stalenessHorizonMs };
}

/** W1-T12239: starts the first tick's read now; the first call for the same plan takes it while fresh, and writes one
 *  `daemon.first_tick_read` row (`done`). W1-T18559: private tasks give each tick a new plan object, so
 *  `earlyForOtherPlan` offers the early read to review and merging once, and dispatch reads again. */
function firstTickReadOf<I extends { plan: Plan }, T extends { openPrError?: string }>(
  read: (input: I) => Promise<ReadGeneration<T>>, bootPlan: Plan, log: (step: string, extra?: Record<string, unknown>) => void,
  clock: Clock, onEarlyRead: (startedAtMs: number) => void,
): ((input: I) => Promise<ReadGeneration<T>>) & {
  earlyForOtherPlan: (other: Plan) => Promise<{ generation: ReadGeneration<T>; done: () => void } | undefined>;
} {
  const startedAtMs = clock.now();
  let settledAtMs: number | undefined;
  // W1-T18933: this lives as long as the daemon, so it drops the plan and the read once the read has been taken.
  let boot: { plan: Plan; early: Promise<{ generation?: ReadGeneration<T>; reason?: string }> } | undefined = {
    plan: bootPlan,
    early: read({ plan: bootPlan } as I)
      .then((generation) => ({ generation }))
      .catch((error: unknown) => ({ reason: String((error as Error)?.message ?? error).slice(0, 300) }))
      .finally(() => { settledAtMs = clock.now(); }),
  };
  let firstAskedAtMs: number | undefined;
  const writeRow = (askedAtMs: number, source: string, extra: Record<string, unknown>) =>
    log("daemon.first_tick_read", { source, first_tick_read_ms: clock.now() - askedAtMs,
      first_tick_read_overlap_ms: Math.max(0, Math.min(settledAtMs ?? askedAtMs, askedAtMs) - startedAtMs), ...extra });
  const firstRead = async (input: I): Promise<ReadGeneration<T>> => {
    if (boot === undefined) return read(input);
    const { plan, early } = boot;
    boot = undefined;
    const askedAtMs = firstAskedAtMs ??= clock.now();
    let source = "plan_changed";
    let reason: string | undefined;
    try {
      if (input.plan !== plan) return await read(input);
      const outcome = await early;
      reason = outcome.reason;
      const fresh = freshReadGeneration(outcome.generation, { consumer: "first_tick_read", clock, log });
      source = fresh ? "early" : reason === undefined ? "early_stale" : "early_failed";
      if (fresh) onEarlyRead(startedAtMs);
      return fresh ?? await read(input);
    } finally {
      writeRow(askedAtMs, source, reason === undefined ? {} : { reason });
    }
  };
  return Object.assign(firstRead, {
    earlyForOtherPlan: async (other: Plan) => {
      if (boot === undefined || other === boot.plan) return undefined;
      const askedAtMs = firstAskedAtMs ??= clock.now();
      const generation = freshReadGeneration((await boot.early).generation, { consumer: "first_tick_read", clock, log });
      // A read whose open list failed has nothing for review: the full read below tries that list again.
      if (boot === undefined || !generation || generation.facts.openPrError !== undefined) return undefined;
      boot = undefined;
      onEarlyRead(startedAtMs);
      return { generation, done: () => writeRow(askedAtMs, "plan_changed", { early_published: true }) };
    },
  });
}

/** Keep auto-triage on the last published open-PR facts while a replacement read is in flight. */
export function autoTriageRepairReadGeneration<T>(
  current: ReadGeneration<T> | undefined,
  lastPublished: ReadGeneration<T> | undefined,
  log?: (step: string, extra?: Record<string, unknown>) => void,
  clock?: Clock,
): ReadGeneration<T> | undefined {
  const bound = { consumer: "auto_triage_repair", log, clock, maxAgeMs: DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS };
  // W1-T19103: a current read whose open-PR list failed carries no PR views; the last good publish still does.
  const fresh = freshReadGeneration(current ?? lastPublished, bound);
  const openPrFailed = (g: ReadGeneration<T> | undefined) => (g?.facts as { openPrError?: unknown } | undefined)?.openPrError;
  if (fresh && openPrFailed(fresh) && lastPublished && lastPublished !== fresh && !openPrFailed(lastPublished)) {
    return freshReadGeneration(lastPublished, bound) ?? fresh;
  }
  return fresh;
}


/** W1-T14544: what a `--standby` boot carries from its prepare to its promotion; undefined for a normal boot. */
interface StandbyBoot { startedAtMs: number; ports?: StandbyPorts; promoted: boolean }

/** W1-T14544: a `--standby` boot failing before promotion records `daemon.standby_aborted` and exits 1, holding no
 *  lock to release. */
async function daemonStandbyCommand(rest: string[], deps: NonNullable<Parameters<typeof daemonCommand>[1]>, host: DaemonCommandHost): Promise<number> {
  const standby: StandbyBoot = { startedAtMs: (deps.standby?.clock ?? systemClock).now(), promoted: false };
  try {
    return await daemonCommand(rest, deps, host, standby);
  } catch (error) {
    if (standby.promoted || !standby.ports) throw error;
    abortStandby(standby.ports, { criterion: "prepare_failed", detail: String((error as Error)?.message ?? error) }, standby.startedAtMs);
    return 1;
  }
}

/** W1-T14635: the standby reads the rotations the boot's two union reads walk, while the active daemon still works. */
function warmStandbyRotations(stateDir: string, cache: ReturnType<typeof createLedgerRotationCache>): void {
  readRunChildModeUnion(stateDir, undefined, cache.hook([...RUN_CHILD_MODE_EVIDENCE_STEPS], runChildModeDigests(stateDir)));
  readRestartHistoryLines(stateDir, undefined, cache.hook(DAEMON_RESTART_HISTORY_STEPS, restartHistoryDigests(stateDir, OPS_RESTART_HISTORY_STEPS)),
    OPS_RESTART_HISTORY_STEPS);
}

/** W1-T17475: a proceeding risk judgment on a handed-off head wakes the daemon's sleep, so the arming pass runs at
 *  once. Returns the unwiring. */
export function wakeTheSweepOnAProceedingJudgment(ledgerPath: string, wiring: Pick<SweepWakeWiring, "wakeLocal">): () => void {
  return wakeOnProceedingHandedOffHeadJudgment(ledgerPath, () => wiring.wakeLocal?.());
}

export async function daemonCommand(
  rest: string[],
  deps: {
    /** W1-T14544: the standby's bounds and clock; production omits it and gets the module defaults. */
    standby?: StandbyOptions;
    /** W1-T14544: where a plan quarantine's escalation goes; production omits it and opens or comments on a GitHub issue. */
    raiseEscalation?: (e: Escalation) => string;
    /** W1-T14545: the blue-green handoff; production omits it and gets {@link createDaemonHandoff}. */
    handoff?: DaemonHandoff;
    /** Defaults to {@link buildBatchedGithub}, whose non-search PR list works during GraphQL search throttling. */
    githubFactory?: (owner: string, repo: string) => GitHub;
    /** Explicit fixture configuration; production keeps the existing config loader. */
    config?: Config;
    /** Self-target fixtures can exercise W1-T143's sync refusal/warning with a local origin and no --plan. */
    repoRoot?: string;
    /** W1-T160 tests capture the self-target retro hooks without running the unbounded {@link runDaemon} loop. */
    runDaemon?: typeof runDaemon;
    /** W1-T14233: the transport under the closed-PR reader; production uses the async gh transport. */
    closedRunBranchPrFetch?: (args: string[]) => Promise<unknown>;
    runTask?: DaemonCommandHost["runTask"];
    readRunChildMode?: () => RunChildMode;
    /** Stand-in for `sweep.observedOverlap.mode` (policy.ts); absent reads the installation's policy. */
    readObservedOverlapMode?: () => "shadow" | "enforce";
    /** W1-T9089: delivers `run_child.contract_failing`'s escalation; production raises it through `escalate`. */
    runChildContractEscalate?: (escalation: RunChildContractEscalation) => string | null | undefined;
    /** Command seams for the PR-action wiring test; production keeps the real fix/review implementations. */
    fixCommand?: DaemonCommandHost["fixCommand"];
    reviewCommand?: DaemonCommandHost["reviewCommand"];
    /** Lets a test read the options, and so the review request, the landing sweep is handed (W1-T17088). */
    feedbackLandingSweepRungs?: typeof feedbackLandingSweepRungs;
    /** W1-T17931 test seam: the sha of the code this daemon loaded; absent reads this module's checkout at start. */
    loadedCodeSha?: string;
    /** Lets tests observe immutable reviewer-code provenance in both sweep builders. */
    buildSweepHook?: DaemonSweepHookBuilder;
    buildSweepLightHook?: DaemonSweepLightHookBuilder;
    /** Composition seam: observe the cache-only triage input without starting a read worker. */
    buildAutoTriageHooks?: DaemonCommandHost["buildAutoTriageDaemonHooks"];
    /** Injectable boot routine, so tests can prove a held fleet skips daemonBoot's sweeps and keychain work. */
    daemonBoot?: typeof daemonBoot;
    /** Control readers for wiring tests; production reads the canonical local and shared fleet controls. */
    checkStop?: () => string | undefined;
    checkPause?: () => string | undefined;
    /** Tests observe watcher closure before SIGINT/SIGTERM is re-raised without signalling the runner (W1-T2568). */
    wireSweepWake?: typeof wireSweepWakeToDaemon;
    startGitCredentialSocket?: typeof startDaemonGitCredentialSocket;
    startReadPlane?: typeof startReadPlane;
    startLoopTelemetry?: typeof startReadPlaneTelemetry;
    startMemoryCensus?: typeof startDaemonMemoryCensus;
    /** The live heap's allocating stacks (`daemon.heap_profile`); production samples on the daemon's own thread. */
    startHeapProfiler?: typeof startDaemonHeapProfiler;
    processKill?: (pid: number, signal: NodeJS.Signals) => boolean;
    /** Best-effort boot projection for provider routing; production writes one bounded state file. */
    writeProviderRoutingStatus?: (root: string, input: ProviderRoutingWriteInput) => void;
    bootClaimReserver?: DispatchClaimReserverAsync;
    hostProbe?: BootSweepInputs["hostProbe"];
    tickClaimReserver?: DispatchClaimReserverAsync;
    /** W1-T14874: the tick sweep's silence pass; production uses {@link sweepSilentDispatchClaims}. */
    sweepSilentClaims?: typeof sweepSilentDispatchClaims;
    /** Opt-in NEW-build reservation reader; production uses the private-dir environment adapter. */
    checkHeavyNewBuild?: DispatchGovernorDeps["checkHeavyNewBuild"];
    /** Injectable clock for the daily-cost consultation. Production keeps the real clock. */
    now?: () => number;
    /** W1-T5347: `MemAvailable` seam, as in drainCommand; production reads `/proc/meminfo`. */
    readAvailableMemoryMib?: () => number;
    readQueuePressure?: typeof productionFixPressure;
    /** Tests exercise W1-T3401's block escalation without the real cheapest-mount, no-tools judge. */
    escalationJudge?: (e: Escalation) => Promise<EscalationJudgeVerdict>;
    gardenPassesInProcess?: boolean;
    /** W1-T5361 test seam: the garden pass spawn every registered garden runs through, instead of the child. */
    gardenPassSpawn?: GardenPassSpawn;
    /** W1-T5115 seams: the App refresh whose `ready` gates the git credential socket, and an in-process mint for it.
     *  Production uses the real refresh and a socket on its own thread. */
    startGithubAppRefresh?: typeof startInstallationTokenRefresh;
    gitCredentialMint?: ScopedTokenMint;
    ciJudgeIo?: CiJudgeIo;
    /** GC tuning (daemon-memory-policy.ts); tests record the call without retuning the runner's V8. */
    applyMemoryPolicy?: typeof applyDaemonMemoryPolicy;
    /** W1-T17903: how this main's stacks are mapped. Production reads the bundle's own map; a test injects a recorder. */
    installStackMap?: typeof installOwnBundleStackMap;
    /** W1-T11770: the GET-only api behind `--shadow-ops-catalog`. Production omits it and gets the source's default. */
    opsCatalogApi?: OpsCatalogApi;
    /** W1-T14860: dispatch's filing reader; production uses the process's one prefetch. */
    filingPrefetch?: { refresh(planPath: string): Promise<unknown> };
    /** W1-T14879: standby rotation warm read; injectable to check the filing read starts first. */
    standbyWarm?: (stateDir: string, cache: ReturnType<typeof createLedgerRotationCache>) => void;
  } = {},
  host: DaemonCommandHost,
  standby?: StandbyBoot,
): Promise<number> {
  bookRecordReadsWith((rows, size) => enterKeptRead("record-read", rows, size));
  // W1-T17903: before the first stack, since Node keeps a map for good once it has parsed it.
  (deps.installStackMap ?? installOwnBundleStackMap)(runsBundled());
  if (standby === undefined && rest.includes("--standby")) return daemonStandbyCommand(rest, deps, host);
  if (currentWorkerSpawnScope() === undefined) return inDaemonSpawnScope(() => daemonCommand(rest, deps, host, standby));
  if (selectedInstanceRegistryEnvPath() !== undefined && !instanceRegistryRuntimePresent()) {
    return withInstanceRegistryRuntime(() => daemonCommand(rest, deps, host, standby));
  }
  const bootPhases = startBootPhases(clockFromMillisFn(deps.now), Math.round(process.uptime() * 1000));
  bootPhases.mark("module_load");
  const {
    USAGE,
    auditedLifetimeTalliesFromArchives,
    baseReproductionHostCache,
    boardReviewHooksForTick,
    breakerDetailDep,
    breakerGateFor,
    buildAutoTriageDaemonHooks,
    buildBenchmarkCohortDaemonHooks,
    buildCiLearningDaemonHooks,
    buildCoverageNightlyDaemonHook,
    buildDaemonReadRefresher,
    buildDigestCadenceDaemonHooks,
    buildGithubPostureDaemonHooks,
    buildIntakeRungsDaemonHooks,
    buildLedgerCompactionDaemonHooks,
    buildMeasurementCadenceDaemonHooks,
    buildRetroDaemonHooks,
    buildWipeTestCadenceCheck,
    costGovernorGateFor,
    createDaemonGatewayFactory,
    createOpenPrCountObservation,
    createPlanSyncCoalescer,
    daemonDefaultBuildSweepHook,
    daemonDefaultBuildSweepLightHook,
    daemonFreshnessReads,
    daemonGardenPassSpawn,
    daemonMemoryTelemetryReader,
    daemonPlanReaders,
    dailyCostCeilingReloader,
    dispatchClaimReserverAsyncFor,
    dispatchFilingCache,
    dispatchFilingPrefetch,
    dispatchValueContextForSelection,
    escalationSpoolDrainWiring,
    fixCommand,
    fleetLaneSamenessJudge,
    fleetRatifyGateway,
    ghLiveStateByNumber,
    headroomPolicyFromCurve,
    inboxRecommendationWriter,
    inboxThreadDecider,
    liveEditLadderWiring,
    loadDaemonPlan,
    mainRepairLaneFor,
    makeLandingReviewRequest,
    memoiseBoardSnapshotByRepo,
    memoiseGatewayByRepo,
    memoryGovernorGateFor,
    memoryReadTrackerFor,
    onCircuitBreakWithVerifier,
    openSiblingObservation,
    orphanSweepRunActive,
    orphanWorkerKillLedger,
    plainInboxWriter,
    productionLifetimePressureHook,
    quarantineReporter,
    queueGovernorGateFor,
    readMainCeilingVerdictAsync,
    readPushedRunBranchesOutputAsync,
    readUsageSnapshotPreferSdk,
    realDeps,
    registeredGardenDueProbe,
    requeueActionsJobAsync,
    resequenceMergedResolver,
    resolveDaemonTarget,
    resolveReloadPlan,
    reviewCommand,
    reviewerCodeRecoveryFromLoadedModule,
    runInChildWhenOn,
    runInflightLockSweepRung,
    runRegisteredGardenPass,
    runRepositoryMaintenanceRung,
    runTask,
    servedTickRead,
    shardRepairRequester,
    syncPlanOrRefuseAsync,
    unwireOwnCheckoutCredentialHelper,
    writeSyncLine,
  } = host;
  // Set GC policy before allocations and drop the inherited child heap cap (2026-10-10).
  // An invalid policy boots on defaults, recorded on daemon.memory_policy.
  const memoryPolicyRead = readDaemonMemoryPolicy(policyPath(deps.repoRoot ?? repoRoot));
  const memoryPolicyApplied = (deps.applyMemoryPolicy ?? applyDaemonMemoryPolicy)(memoryPolicyRead.policy);
  const heapHoldMode = readHeapAdmissionHoldMode(policyPath(deps.repoRoot ?? repoRoot));
  // Mark the process before its first ledger write (W1-T2697); deriveLedgerActor (ledger.ts) still marks workers.
  markDaemonProcessActor();
  // W1-T7092: subscribe worker-heaps before any thread spawns, so daemon.alive can size every isolate.
  workerThreads();

  // FAIL LOUD on junk args BEFORE any spawn or lock: `rmd daemon install --dry-run` once ignored both words, ran the
  // daemon and drained W1-T15.
  const badArg = unknownArgError(
    "daemon",
    rest,
    ["--max", "--poll-ms", "--repo", "--plan", "--shadow-ops-catalog"],
    ["--dry-run", "--allow-self-target", "--allow-stale", "--standby"],
  );
  if (badArg) {
    writeSyncLine(2, badArg + "\n" + USAGE);
    return 2;
  }
  const shadowOpsCatalog = rest.includes("--shadow-ops-catalog") ? flagValue(rest, "--shadow-ops-catalog") ?? "" : undefined;
  if (shadowOpsCatalog !== undefined && !isOpsCatalogSlug(shadowOpsCatalog)) {
    writeSyncLine(2, "rmd daemon: --shadow-ops-catalog takes <owner>/<name>\n" + USAGE);
    return 2;
  }
  await requireGhVersion();
  const allowStale = rest.includes("--allow-stale");
  const maxIdx = rest.indexOf("--max");
  const pollIdx = rest.indexOf("--poll-ms");
  // Real invocations take poll cadence and headroom from plan/policy.yaml (W1-T253, P37).
  const policy = loadPolicy(policyPath(repoRoot));
  const opts: DaemonOpts = {
    max: maxIdx >= 0 ? Number(rest[maxIdx + 1]) : undefined,
    pollIntervalMs: pollIdx >= 0 ? Number(rest[pollIdx + 1]) : policy.values.pollIntervalMs,
    headroomPolicy: headroomPolicyFromCurve(policy.values.headroom.curve),
    // Daemon and drain share SweepPolicy's lane rows; change concurrency in policy data (W1-T343).
    laneCount: DEFAULT_SWEEP_POLICY.dispatchLanes,
    wipLimit: DEFAULT_SWEEP_POLICY.wipLimit,
    // W1-T15547: this checkout's `sweep.buildBackoff*` rows, read at start like pollIntervalMs above.
    buildBackoff: policy.values.sweep.buildBackoff,
    // This bounds the awaited sweep (W1-T1044). Fix-worker spawns have their own policy row (W1-T1219).
    sweepWallClockBoundMs: policy.values.sweepWallClockBoundMs,
    // W1-T12228: the four freshnessRestart rows (plan/policy.yaml); read at start, so an edit applies after the next restart.
    ...freshnessRestartOpts(policy.values.freshnessRestart, policy.bounds),
  };
  const config = deps.config ?? loadConfig();
  // Resolve the live headroom switch here. It defaults on since 2026-07-25, after ruling fb-1784894405468-a4153e.
  opts.headroomEnabled = resolveHeadroomEnabled(config) && !providerRoutingOwnsHeadroom(config);
  const ledgerPath = ledgerPathFor(config);
  const statusPath = join(config.root, "state", "status.json");
  const self = resolveOwnerRepo();
  const reposDir = join(config.root, "repos");
  // deps.repoRoot's doc (above, W1-T143) explains why this is injectable at all.
  const effectiveRepoRoot = deps.repoRoot ?? repoRoot;
  // Pin the loaded code SHA (W1-T3581), resolved from this module (W1-T9333); the checkout may advance.
  const daemonModuleRepoDir = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
  const daemonLoadedCodeSha = deps.loadedCodeSha ?? (() => {
    try {
      return execFileSync("git", ["-C", daemonModuleRepoDir, "rev-parse", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // No git or no checkout here: the loaded code identity is unknown, which the freshness check reads as undefined.
      return undefined;
    }
  })();
  const reviewerCodeRecovery = {
    ...reviewerCodeRecoveryFromLoadedModule(daemonModuleRepoDir, daemonLoadedCodeSha),
    freshTreeReviewAvailable: true,
  };
  // Bind gateway and plan to the explicit target: a hardcoded self gateway once drained the wrong repo (W1-T12d).
  const resolved = resolveDaemonTarget(
    { selfOwner: self.owner, selfRepo: self.repo, repoRoot: effectiveRepoRoot, reposDir },
    rest,
  );
  if ("error" in resolved) {
    writeSyncLine(2, resolved.error + "\n" + USAGE);
    return 2;
  }
  const target = resolved.target;

  const runId = process.env.REMUDERO_RUN_ID ?? `DAEMON-${Date.now()}`;
  let lastReadPlaneStep: string | undefined;
  let onMainEntryStep: ((step: string) => void) | undefined;
  const log = (step: string, extra: Record<string, unknown> = {}) => {
    for (const { step: budgetStep, ...budgetRow } of takeGithubBudgetThrottles()) {
      appendLedger(ledgerPath, { run_id: runId, task_id: "DAEMON", step: budgetStep, lane: "daemon", ...budgetRow });
    }
    lastReadPlaneStep = step;
    appendLedger(ledgerPath, { run_id: runId, task_id: "DAEMON", step, lane: "daemon", ...extra });
    onMainEntryStep?.(step);
  };
  ledgerSelectedRegistryReadTimeouts(log);
  setDanglingRefRepairLog(log);
  // W1-T14544: from here a standby can say why it stopped; before it took nothing to undo.
  if (standby) standby.ports = standbyPorts({ stateDir: join(config.root, "state"), runId, sha: daemonLoadedCodeSha, pid: process.pid, log }, deps.standby);
  startDaemonInstallationBudget(() => daemonInstallationRegistry(repoRoot), process.env, log, systemClock, `${target.owner}/${target.repo}`, opts.pollIntervalMs);
  // bundlemain: which entry this main started from (bin/rmd's choice), and a bundled main's first tick settles it.
  onMainEntryStep = startMainEntryWatch({ log, root: daemonModuleRepoDir });
  // W1-T9065: the lane's approve and the responder's reframe run from a tree at origin/main.
  const fleetRatify = fleetRatifyGateway(repoRoot, join(config.root, "state", "logs"), ledgerPath, { stateRoot: config.root });
  const ciJudgeIo = deps.ciJudgeIo ?? (deps.repoRoot === undefined ? {} : undefined);
  const singleFlightKick = ciJudgeIo && singleFlightCiJudge(() => judgeCiEscalation(productionCiJudgePorts({
    owner: self.owner, repo: self.repo, repoRoot: effectiveRepoRoot, stateDir: join(config.root, "state"), log, ...ciJudgeIo,
  })), log);
  // W1-T12939: a paused daemon's census counts the judge call until it settles; only the starting kick gets the
  // single-flight promise, which never rejects.
  let ciJudgeStartedMs: number | undefined;
  const kickCiJudge = singleFlightKick && (() => {
    const call = singleFlightKick();
    if (call) {
      ciJudgeStartedMs = systemClock.now();
      const done = (): void => { ciJudgeStartedMs = undefined; };
      call.then(done, done);
    }
    return call;
  });
  // W1-T12939: every garden's off-loop enters its passes here, so a paused daemon can name the garden children it owns.
  const gardenFlight = createGardenFlightRegistry();
  const pauseInFlight = (): PauseInFlightUnit[] => gardenAndJudgeUnits(gardenFlight, ciJudgeStartedMs, systemClock.now());
  log("daemon.memory_policy", {
    ...memoryPolicyApplied,
    tighten_share: memoryPolicyRead.policy.tightenShare,
    restart_share: memoryPolicyRead.policy.restartShare,
    heap_size_limit: getHeapStatistics().heap_size_limit,
    ...(memoryPolicyRead.error ? { policy_error: memoryPolicyRead.error } : {}),
  });
  log("daemon.target", {
    repo: target.repo,
    gateway: `${target.owner}/${target.repo}`,
    instance_mode: instanceMode(`${target.owner}/${target.repo}`, readInstanceRegistryText(repoRoot)),
    plan_path: target.planPath,
    self_host: target.isSelf,
    dry_run: target.dryRun,
  });
  // Print and ledger canonical paths even on a dry run (W1-T143); see writeSyncLine.
  const outLogPath = join(config.root, "state", "logs", "daemon.out.log");
  const errLogPath = join(config.root, "state", "logs", "daemon.err.log");
  log("daemon.paths", { ledger_path: ledgerPath, out_log: outLogPath, err_log: errLogPath });
  writeSyncLine(
    1,
    `### rmd daemon — ledger: ${ledgerPath} | stdout: ${outLogPath} | stderr: ${errLogPath}`,
  );

  // W1-T1024: the fleet authenticates as the GitHub App (github-app.ts), whose rate pool is separate from an operator's.
  // Refreshed once here into process.env, which every GH_TOKEN consumer reads at call or spawn time.
  //
  // Gated on config: an unconfigured host is unchanged (no rows, no timers). A failed mint retries after
  // `REFRESH_MARGIN_MS`: degrade, never refuse.
  //
  // Accepted limit: a running worker keeps its spawn-time token, so a run outliving its one-hour life can still fail.

  // W1-T2554: await the first mint before the first board read, which once ran 1.9s early and failed `auth`.
  // `ready` exists only when `armed` and never rejects, so this only delays the first sweep.
  bootPhases.mark("setup");
  const githubAppRefresh = (deps.startGithubAppRefresh ?? startInstallationTokenRefresh)({ log, refresh: refreshInstallationToken });
  if (githubAppRefresh.ready) {
    await githubAppRefresh.ready;
  }
  bootPhases.mark("token_mint");

  // A non-self target without --plan reads from its clone, synced to the default branch so the plan is current.
  let plan!: Plan;
  const raiseDuplicate = (e: Escalation): string => deps.raiseEscalation
    ? deps.raiseEscalation({ ...e, runId })
    : escalate({ ...e, runId }, { issues: ghIssueGateway(target.owner, target.repo), ledgerPath, runId });
  // W1-T14544: a standby's pre-lock read raises nothing on GitHub; syncBootPlan raises it after the lock.
  const deferUntilLocked = (): string => "deferred-until-lock";
  const requestShardRepair = shardRepairRequester(join(config.root, "state"), log);
  const reportPlanQuarantine = quarantineReporter(log, raiseDuplicate, requestShardRepair);
  // W1-T14712: a foreign target's lane runs sync through a store that keeps another repository's unseen dependency.
  const planReaders = daemonPlanReaders(target.planPath, reportPlanQuarantine, undefined,
    targetPlanRevisionStore(target.isSelf ? undefined : `${target.owner}/${target.repo}`));
  // W1-T15247: the ops feed is created far below; the getter reads through this holder once it is set.
  const judgeOpsFeed: { view?: NonNullable<Parameters<typeof withSweepTaskReaders>[0]["opsCatalogForContract"]> } = {};
  const gardenContext: GardenBuildContext = { config, repoRoot: effectiveRepoRoot, owner: self.owner, repo: self.repo, log, raiseDuplicate, pollIntervalMs: opts.pollIntervalMs, codeSha: daemonLoadedCodeSha,
    ...(target.isSelf ? { opsCatalog: destinationOpsCatalog(join(config.root, "state"), () => judgeOpsFeed.view) } : {}) };
  // A per-target garden on a non-self target reads THAT repository and its checkout; every other garden reads self.
  const gardenContextFor = (name: RegisteredGardenName): GardenBuildContext => registeredGardenTargetArgs(name, target).length === 0 ? gardenContext
    : { ...gardenContext, owner: target.owner, repo: target.repo, isSelf: false, targetRoot: daemonTargetCheckoutRoot(target, config.root), planPath: resolve(target.planPath) };
  const injectedPassSpawn: GardenPassSpawn | undefined = deps.gardenPassSpawn
    ?? (deps.gardenPassesInProcess ? (name, args, signal) => runRegisteredGardenPass(name, args, gardenContextFor(name), signal) : undefined);
  const boundedPassSpawn = daemonGardenPassSpawn(log, injectedPassSpawn, undefined, join(config.root, "state"));
  const opsCacheArgs = (name: RegisteredGardenName): string[] =>
    name === "machine-judge" && gardenContextFor(name).opsCatalog?.()?.outcome === "ok" ? [GARDEN_OPS_CACHE_FLAG] : [];
  const gardenPassSpawn: GardenPassSpawn = (name, args, signal) =>
    boundedPassSpawn(name, [...args, ...registeredGardenTargetArgs(name, target), ...opsCacheArgs(name)], signal);
  const gardenerRuntime = createGardenerRuntimeWriter({ stateDir: join(config.root, "state"), repository: `${target.owner}/${target.repo}`,
    daemonRunId: runId, codeSha: daemonLoadedCodeSha, log,
    gardens: REGISTERED_GARDEN_NAMES.map((name) => ({ name, enabled: registeredGardenEnabled(name, target.isSelf),
      cadenceMs: Math.max(gardenSchedule(name).intervalFor(opts.pollIntervalMs ?? 60_000), gardenSchedule(name).minIntervalMs),
      scope: name === "host-resource" ? "host" : name === "overseer" ? "fleet" : "repository" })) });
  const offLoopGarden = (name: RegisteredGardenName) => (intervalMs: number) =>
    registeredGardenEnabled(name, target.isSelf)
      ? startGardenOffLoop(name, intervalMs, { flight: gardenFlight, spawnPass: gardenPassSpawn, log, observe: (event) => gardenerRuntime.record(event),
        // W1-T16662: a container-recycle PAUSE starts no garden pass; the recycle waits for every pass it lets start.
        recyclePaused: () => isRecyclePauseDetail(pauseDetail(config.root)), ...(injectedPassSpawn ? {} : { due: registeredGardenDueProbe(name, gardenContextFor(name)) }),
        ...(target.isSelf ? { pace: (startedMs) => gardenPaceFields(join(config.root, "state"), name, startedMs) } : {}) })
      : { stop() {} };
  // W1-T13585: a foreign plan may name unseen dependencies. W1-T14575: a maintain-only target boots on an empty plan.
  let absentPlanReported = false;
  const foreignTargetPlanLoad = (path: string) => loadTargetPlanOrEmptyWhenAbsent(path, `${target.owner}/${target.repo}`, (step, extra) => {
    if (step === "daemon.plan_absent") {
      if (absentPlanReported) return;
      absentPlanReported = true;
    }
    log(step, extra);
  });
  // The boot plan read: a managed target's checkout is synced first, unless --plan names a file. Undefined: refused.
  const readBootPlan = async (): Promise<Plan | undefined> => {
    if (!target.isSelf && !flagValue(rest, "--plan")) {
      const repoDir = join(reposDir, target.repo);
      if (!existsSync(repoDir)) {
        mkdirSync(dirname(repoDir), { recursive: true });
        ghExec(["repo", "clone", `${target.owner}/${target.repo}`, repoDir], { stdio: "inherit" });
      } else {
        keepCommonDirPointer(join(repoDir, ".git")); // a worker killed with the last daemon may have left an empty one
        execFileSync("git", ["-C", repoDir, "fetch", "--quiet", "origin"], { stdio: "pipe" });
        execFileSync("git", ["-C", repoDir, "reset", "--hard", "--quiet", "origin/main"], { stdio: "pipe" });
      }
      return loadDaemonPlan(target.planPath, log, raiseDuplicate, foreignTargetPlanLoad);
    }
    if (target.isSelf && !flagValue(rest, "--plan")) {
      // GIT SELF-SYNC (W1-T60): never read the daemon's working tree; same fail-closed gate as drain (syncPlanOrRefuse).
      const synced = await syncPlanOrRefuseAsync(target.planPath, {
        allowStale,
        log,
        say: (msg: string) => writeSyncLine(2, `### rmd daemon — ${msg}`),
        quarantine: reportPlanQuarantine,
        planSnapshot: planReaders.boot,
      });
      if ("error" in synced) return undefined;
      return synced.plan;
    }
    // An explicit --plan overrides the derived path — read it literally, no git sync.
    return target.isSelf ? loadDaemonPlan(target.planPath, log, raiseDuplicate) : loadDaemonPlan(target.planPath, log, raiseDuplicate, foreignTargetPlanLoad);
  };
  /** W1-T18933: false is a refusal. The plan is set in here, because a local of this command would hold it for good. */
  const syncBootPlan = async (): Promise<boolean> => {
    const fresh = await readBootPlan();
    if (fresh !== undefined) plan = fresh;
    return fresh !== undefined;
  };
  if (standby) {
    // W1-T14544: a standby reads the plan as it stands and syncs only once it holds the lock.
    plan = target.isSelf ? loadDaemonPlan(target.planPath, log, deferUntilLocked) : loadDaemonPlan(target.planPath, log, deferUntilLocked, foreignTargetPlanLoad);
  } else {
    if (!await syncBootPlan()) return 1;
  }
  bootPhases.mark("plan_load");

  // `lastProj` also backs `isOpenPr` (W1-T80 dispatch dedup): the same projection, no second GitHub read.
  let lastProj: Map<string, StatusProjection> | undefined;
  let tickReadGeneration: ReadGeneration<TickReadFacts> | undefined;
  // Auto-triage keeps this published generation while the next read is in flight.
  let lastRepairSnapshotGeneration: ReadGeneration<TickReadFacts> | undefined;
  let tickReadStartedAtMs: number | undefined;
  const boardSnapshotFor = memoiseBoardSnapshotByRepo(config.root, log);
  const targetCheckoutRoot = daemonTargetCheckoutRoot(target, config.root);
  // W1-T12200: the host switch for new plan files. With no host file this writes no row and calls nothing.
  const opsStateDir = join(config.root, "state");
  const bootOpsSelection = opsDispatchSelection(opsStateDir);
  // W1-T14544: both write shared state, so a standby runs them only once it holds the lock.
  const writeBootTargetState = async (): Promise<void> => {
    const targetRecordWrite = writeDaemonTargetRecord(join(config.root, "state"),
      { owner: target.owner, repo: target.repo, isSelf: target.isSelf, checkoutRoot: targetCheckoutRoot });
    if (!targetRecordWrite.written) log("daemon.target_record_failed", { reason: targetRecordWrite.reason });
    await bootPlanDestination(opsStateDir, { owner: self.owner, repo: self.repo, checkoutDir: effectiveRepoRoot }, log, bootOpsSelection);
  };
  if (!standby) await writeBootTargetState();
  // W1-T14302: the reader itself, not a wrapper, so the gateway also gets its revert read.
  const targetCommitTrailerIndex = buildCommitTrailerIndex({ slug: `${target.owner}/${target.repo}`, cwd: targetCheckoutRoot });
  const gatewayFor = createDaemonGatewayFactory(config.root, log, {
    snapshotFor: boardSnapshotFor,
    trailerIndexFor: (o: string, r: string) => (o === target.owner && r === target.repo ? targetCommitTrailerIndex : undefined),
  });
  const githubFactory = deps.githubFactory ?? gatewayFor;

  // One lane gateway per owner/repo for the daemon's lifetime (W1-T2509, R-24); lanes refresh on TTL.
  const laneGithubFor = memoiseGatewayByRepo((o: string, r: string) => (deps.githubFactory ? deps.githubFactory(o, r) : gatewayFor(o, r)));
  const targetRepositoryFor = nativeTargetRepositoryResolver(config.root, laneGithubFor);
  // W1-T9647/W1-T9763: the plans held are counted on `daemon.memory`; one revision is one instance there.
  const daemonPlanCopies = createPlanCopyBook({ refs: () => [plan, activePlanRef.current, tickReadGeneration?.facts.plan],
    reads: () => keptReads("plan-read") });
  const planSyncCoalescer = createPlanSyncCoalescer(target.planPath, observedPlanSync(planReaders.sync, daemonPlanCopies.observe));
  // Keep the projection gateway warm across ticks (R-24, docs/audits/recon-2026-09-05.md): rebuilding forced a cold
  // closed-PR walk. resetFailureFlags clears failed verdicts and keeps the delta cache.
  let lastReviewProjection: Map<string, StatusProjection> | undefined;
  // W1-T17123: the read lastReviewProjection came from; a lane refill's carries no sweep facts, so it is kept apart.
  let lastReviewSnapshot: ReadGeneration<TickReadFacts> | undefined;
  const activePlanRef: { current: Plan } = { current: plan };
  const projectionGithub = githubFactory(target.owner, target.repo);
  const boardOpenPrCount = createOpenPrCountObservation();
  // Open rows from this pass for observed scope: the same batch the WIP governor counts.
  let lastOpenRows: readonly PrRef[] | undefined;
  let lastOpenRowsAtMs: number | undefined;
  const refreshMerged: (planOverride?: Plan) => MergedSet = (planOverride = activePlanRef.current) => {
    if (freshReadGeneration(tickReadGeneration, { consumer: "refresh_merged", log })) {
      const projection = lastProj;
      return (id) => projection?.get(id)?.merged ?? false;
    }
    // R-24: once per tick, as `refreshMerged` is called once at the top of runDaemon's loop.
    projectionGithub.resetFailureFlags?.();
    boardOpenPrCount.reset();
    lastOpenRows = undefined;
    const proj = projectPlan(
      planOverride,
      { ledgerPath, github: projectionGithub, skipUncreditedBuildWarning: true,
        creditOverridePath: planCreditOverridePath(targetCheckoutRoot),
        observeOpenPrCount: (rows) => { lastOpenRows = rows; lastOpenRowsAtMs = systemClock.now(); boardOpenPrCount.observe(rows); } },
      statusPath,
    );
    lastProj = proj;
    lastReviewProjection = proj;
    return (id: string) => proj.get(id)?.merged ?? false;
  };
  const isOpenPr: OpenPrCheck = (id) => {
    const p = lastProj?.get(id);
    return p?.prState === "OPEN" ? p.prNumber : undefined;
  };
  // Reuse lastProj and hold dispatch on indeterminate credit (W1-T2675). A failed read and no credit differ.
  const isCreditIndeterminate = (id: string): boolean => lastProj?.get(id)?.indeterminate === true;
  const isIndependentFailureBlocked = (id: string): boolean =>
    lastProj?.get(id)?.independentFailureBlocked === true;
  // Dispatch dedup reuses lastProj (W1-T2397). W1-T2387 produced #3109 while #3102 was still open.
  const { openSiblingBuildFor, onOpenSiblingBuild } = openSiblingObservation("daemon", () => lastProj, log);
  // W1-T3144/W1-T4465: as drainCommand, board depth split by fleet ownership from one batch read.
  // A refused managed-target read reuses the last good count or holds dispatch.
  const readTargetWip = createTargetWipMemory();
  const openPrOwnership = () => {
    const own = boardOpenPrCount.readOwnership(() => {
      let projected = 0;
      for (const p of lastProj?.values() ?? []) if (p.prState === "OPEN") projected++;
      return projected;
    });
    if (!target.isSelf) return own;
    const jobs = fileTargetJobStore(config.root).readAll();
    let owned = own.owned;
    let foreign = own.foreign;
    for (const managed of loadManagedRepos(effectiveRepoRoot)) {
      if (managed.repo.toLowerCase() === target.repo.toLowerCase()) continue;
      const admission = nativeTargetAdmission(managed.repo, { repoRoot: effectiveRepoRoot });
      if (admission.state !== "native" && admission.state !== "unreadable") continue;
      const reading = readTargetWip(managed.repo, () => {
        if (admission.state === "unreadable") return undefined;
        // A new board snapshot sees a PR just handed off, even while the lane gateway's cache is warm.
        const github = githubFactory(managed.owner, managed.repo);
        const rows = github.listOpenHeadBranches?.();
        if (!rows) return undefined;
        const observation = createOpenPrCountObservation();
        observation.observe(rows);
        const counts = observation.readOwnership(() => 0);
        let targetOwned = counts.owned;
        for (const job of jobs) {
          if (job.status !== "admitted" || job.repo.toLowerCase() !== managed.repo.toLowerCase()) continue;
          if (rows.some((pr: PrRef) => taskIdFromRunBranch(pr.headRefName ?? "") === job.taskId)) continue;
          const execution = readTargetExecution(join(config.root, "state"), { taskId: job.taskId, origin: job.origin, repo: job.repo,
            requestedAt: fixedClock(Date.parse(job.updatedAt) - 60_000).iso(), nowMs: (deps.now ?? Date.now)(), runId: job.runId });
          if (execution.state !== "ended") targetOwned++;
        }
        return { owned: targetOwned, foreign: counts.foreign };
      });
      if (reading.source !== "fresh") {
        log("daemon.target_wip_unreadable", { repo: managed.repo, source: reading.source, admission: admission.state });
      }
      owned += reading.counts.owned;
      foreign += reading.counts.foreign;
    }
    // Target PR numbers have their own namespace; Core's adaptive flow must retain only Core's numbers.
    return { ...own, owned, foreign };
  };
  const openPrCount = () => openPrOwnership().owned;
  const openBoardCount = () => {
    const board = openPrOwnership();
    return board.owned + board.foreign;
  };
  // W1-T11026/W1-T13990: the focus gardener holds new tasks while the stuck stack is deep; a hold with no fix round lifts.
  const governorGate = queueGovernorGateFor(openPrOwnership, ledgerPath, runId, undefined, deps.now, deps.readQueuePressure);
  const queueGate = focusGateFor(governorGate,
    { stateDir: dirname(ledgerPath), log, clock: clockFromMillisFn(deps.now), readFixRounds: governorGate.readFixRounds });
  // DRY-RUN: preview the resolved target + planned sequence, spawn NOTHING, take NO lock.
  if (target.dryRun) {
    // W1-T253: drain.max from the loaded policy, not drain.ts's literal default.
    const seq = plannedSequence(plan, refreshMerged(), { max: opts.max ?? policy.values.drain.max });
    writeSyncLine(1, `### rmd daemon --dry-run — target ${target.owner}/${target.repo} · plan ${target.planPath}`);
    writeSyncLine(1, seq.length ? seq.map((id, i) => `  ${i + 1}. ${id}`).join("\n") : "  (nothing runnable now)");
    if (target.isSelf) writeSyncLine(2, "  ⚠️ SELF-HOSTING target — the daemon's own source repo.");
    return 0;
  }
  // W1-T12239: the first tick's read starts early; the outer finally stops a plane the cleanup list never took.
  const budgetInput = daemonInstallationBudgetWorkerInput();
  const readOptions: TickReadOptions = {
    owner: target.owner, repo: target.repo, config, ledgerPath, checkoutRoot: targetCheckoutRoot,
    ...(budgetInput === undefined ? {} : { githubInstallationBudget: budgetInput }),
  };
  let inlineProducer: ReturnType<typeof tickReadProducer> | undefined;
  const readPlane = deps.githubFactory ? undefined : (deps.startReadPlane ?? startReadPlane)({
    // W1-T9722: the worker starts from the narrow tick-read entry (a current bundle when one is vouched for).
    workerUrl: tickReadWorkerUrl(), workerInput: readOptions, log, spawn: () => startTickReadWorker(readOptions),
    inline: (input: TickReadRequest) => (inlineProducer ??= planReaders.inlineTickRead(readOptions, { log }))(input),
  });
  let readPlaneStopped: Promise<void> | undefined;
  const stopReadPlane = (): Promise<void> => (readPlaneStopped ??= readPlane ? readPlane.stop() : Promise.resolve());
  // W1-T12754: a full pass that misses the published generation joins the tick's read in flight.
  const readTickFacts = readPlane && planReaders.tickRead(readPlane.read);
  const readTick = readTickFacts && joinableRead(readTickFacts, clockFromMillisFn(deps.now));
  const checkStop = deps.checkStop ?? (() => stopDetail(config.root));
  // A loop that ends before its first read (max 0, or STOP at the start) gets no early read.
  const earlyRead = readTick !== undefined && opts.max !== 0 && !checkStop();
  const tickReadClock = clockFromMillisFn(deps.now);
  const ownFirstRead = readTick && earlyRead ? firstTickReadOf(readTick, plan, log, tickReadClock, (startedAtMs) => {
    tickReadStartedAtMs = Math.min(tickReadStartedAtMs ?? startedAtMs, startedAtMs);
  }) : undefined;
  const firstTickRead = ownFirstRead ?? readTick;

  // Open-branch read memoised per boot (W1-T414), lazy to keep a board walk off boot (W1-T2318).
  // Breaker and feedback guard share it; closed credit uses the same gateway (W1-T377).
  let openHeadBranchesMemo: ReadonlyArray<PrRef> | null | undefined;
  let openHeadBranchesRead = false;
  const openHeadBranchesForBreaker = (): ReadonlyArray<PrRef> | null | undefined => {
    if (!openHeadBranchesRead) {
      // R-24: the same gateway `refreshMerged` reads, as in drainCommand.
      openHeadBranchesMemo = projectionGithub.listOpenHeadBranches?.();
      openHeadBranchesRead = true;
    }
    return openHeadBranchesMemo;
  };
  // W1-T3758: one bounded archive scan before dispatch; unread history means live-only.
  bootPhases.mark("wiring");
  const archivedLifetime = await auditedLifetimeTalliesFromArchives(dirname(ledgerPath), undefined,
    (failure: LifetimeIndexFailure) => log("dispatch.lifetime_history_unavailable", { ...failure, phase: "index" }))
    .catch(async (error: unknown) => { await stopReadPlane(); throw error; });
  bootPhases.mark("lifetime_history");
  try {
  if (archivedLifetime.history === undefined) {
    log("dispatch.lifetime_history_unavailable", {
      archive_count: archivedLifetime.archiveCount,
      unread_archives: archivedLifetime.unread,
      reason: archivedLifetime.unavailableReason,
      ...(archivedLifetime.indexError === undefined ? {} : { detail: archivedLifetime.indexError }),
    });
  } else {
    log("dispatch.lifetime_history_loaded", archivedLifetime.loaded);
  }
  // W1-T206: see breakerGateFor's doc — ONE cache for this whole `rmd daemon` invocation.
  const breakerGate = breakerGateFor(ledgerPath, openHeadBranchesForBreaker, archivedLifetime.history);
  // Reuse lastProj (W1-T119). A torn or rotated breaker read is indeterminate (W1-T206): skip and retry.
  const isIndeterminate = (id: string) =>
    lastProj?.get(id)?.indeterminate === true || breakerGate.isIndeterminate(id);

  if (target.isSelf) {
    writeSyncLine(
      2,
      `### rmd daemon — SELF-HOSTING: draining the daemon's own source repo '${target.repo}' (--allow-self-target).`,
    );
  }

  // Single-instance lock shared with `rmd drain` (docs/archive/DIAGNOSIS.md diag/drain-concurrency);
  // a stale dead-pid lock is reclaimed.
  const drainLockPath = join(config.root, "state", "drain.lock");
  let drainLock;
  let standbyPromotion: { prepareMs: number; waitMs: number; lockWaitMs: number; takeoverStartMs: number } | undefined;
  const filingPrefetch = deps.filingPrefetch ?? dispatchFilingPrefetch;
  let standbyFilingRead: Promise<unknown> | undefined;
  // Warm rotations while the active daemon runs (W1-T14635), starting filing history first so they overlap
  // (W1-T14860, W1-T14879). A post-lock plan change is seen one selection later (W1-T7744).
  if (standby?.ports) standbyFilingRead = filingPrefetch.refresh(target.planPath);
  const rotationCache = standby?.ports ? createLedgerRotationCache() : undefined;
  if (rotationCache) {
    const stateDir = join(config.root, "state");
    try {
      (deps.standbyWarm ?? warmStandbyRotations)(stateDir, rotationCache);
    } catch (warmError) {
      // A failed warm read decides nothing: the boot runs the same two reads and refuses or records there.
      void warmError;
    }
    bootPhases.mark("standby_warm");
  }
  if (standby?.ports) {
    // W1-T14544: ready, then wait for the hand-over; the lock is taken only once its live holder has let go.
    const promotion = await awaitPromotion(standby.ports, standby.startedAtMs);
    if ("criterion" in promotion) { await stopReadPlane(); return 1; }
    // W1-T14674: the standby's hand-over wait is its own phase, not wiring and not dark time.
    bootPhases.mark("promote_wait");
    const locked = await acquireLockWhenFree(standby.ports, () => acquireDrainLock(drainLockPath));
    if ("refused" in locked) { await stopReadPlane(); return 1; }
    bootPhases.mark("lock_wait");
    drainLock = locked.handle;
    standby.promoted = true;
    leaveExitCodeForEntrypoint(join(config.root, "state"), process.pid);
    standbyPromotion = { ...promotion, lockWaitMs: locked.lockWaitMs, takeoverStartMs: standby.ports.clock.now() };
    await writeBootTargetState();
  } else try {
    drainLock = acquireDrainLock(drainLockPath);
  } catch (e) {
    if (e instanceof DrainLockError) {
      writeSyncLine(
        2,
        `### rmd daemon REFUSED — a drain/daemon is already running ` +
          `(pid ${e.holder.pid} on ${e.holder.host}, started ${e.holder.startedAt}).\n` +
          `If that process is dead, remove ${drainLockPath} and retry.`,
      );
      return 1;
    }
    throw e;
  }
  // Register each release only after acquisition; boot and the loop share this finally.
  const cleanup: Array<{ resource: string; close: () => void | Promise<void> }> = [
    { resource: "drain_lock", close: () => drainLock.release() },
    { resource: "stop_marker", close: () => { consumeStop(config.root); } },
    ...(readPlane ? [{ resource: "read_plane", close: stopReadPlane }] : []),
  ];
  // W1-T14873: the SRE lane page reads the whole ledger union; the exit waits for it only after the lock is released.
  const afterRelease: AfterReleaseWork[] = [];
  // W1-T15431: the boot SRE lane page; an exit still reading it hands it to the successor's boot instead of waiting.
  const srePage = sreLanePageHandoff();
  const launchdJob = isLaunchdDaemonJob(process.env, BOOT_PPID);
  // W1-T14916: after the release, the in-flight page still finishes but no new sweep pass or worker starts.
  const retirement = createDaemonRetirement(log);
  // W1-T15427 (#21395): pending while a signal drain holds the exit, so cleanup cannot release the lock first.
  let signalExit: Promise<void> | undefined;
  let releaseSignalExit = (): void => {};
  try {
  if (standbyPromotion) {
    // W1-T14544: the checkout sync a standby skipped runs now that it holds the lock; a refusal releases it.
    if (!await syncBootPlan()) return 1;
    activePlanRef.current = plan;
    bootPhases.mark("plan_sync");
    // W1-T15431: the predecessor's exit may now leave its still-reading SRE lane page to this boot.
    if (standby?.ports) {
      try { writeFileSync(standbySyncedPath(standby.ports.stateDir, standby.ports.runId), `${process.pid}\n`); }
      catch (error) { log("daemon.cleanup_failed", { resource: "standby_synced_marker", error: String(error) }); }
    }
  }
  bootPhases.mark("wiring");
  const bootClaimLock = fixedClock(clockFromMillisFn(deps.now).now());
  const landedClaimRerunReported = new Set<string>();
  // W1-T10896: also ends this host's pre-restart claims. W1-T12238: only first selection and lock release wait.
  const claimSweepSettled: Promise<void> = (async () => {
    await bootSweepDispatchClaimsAsync(deps.bootClaimReserver ?? dispatchClaimReserverAsyncFor(join(config.root, "repos", target.repo)), {
      hostProbe: deps.hostProbe ?? realBootSweepHostProbe,
      lockHeldSinceMs: bootClaimLock.now(),
      lockHeldSinceIso: bootClaimLock.iso(),
      stateDir: dirname(ledgerPath),
      log,
    });
  })().catch((error: unknown) => {
    log("dispatch.claim_sweep_failed", { surface: "boot-sweep", error: String((error as Error)?.message ?? error).slice(0, 300) });
  });
  cleanup.push({ resource: "claim_sweep", close: () => claimSweepSettled });
  // W1-T17679: Console approvals queued by serve start here, as many as measured memory admits.
  const approvalJobs = daemonApprovalJobPump({ stateDir: dirname(ledgerPath), gateway: fleetRatify,
    admit: memoryGovernorGateFor(ledgerPath, runId, undefined, deps.readAvailableMemoryMib),
    held: () => retirement.retired() || checkStop() !== undefined, log, intervalMs: opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS });
  cleanup.push({ resource: "approval_jobs", close: () => approvalJobs.stop() });
  bootPhases.mark("claim_sweep");
  // Publish only once this process holds the lock, so dry runs and refused daemons replace nothing.
  // Telemetry only: a disk failure must not stop startup.
  const bootProviderRoutingPolicy = resolveProviderRoutingPolicy(config.root, config);
  if (bootProviderRoutingPolicy.fallback) {
    log("daemon.provider_routing_policy_fallback", { reason: bootProviderRoutingPolicy.fallback.reason });
  }
  await recordWorkerProvidersAtStart({ config, policy: bootProviderRoutingPolicy,
    at: clockFromMillisFn(deps.now).iso(), log, raise: raiseDuplicate,
    // An injected raise files nowhere real, so nothing it returned is a page this process may close on GitHub.
    close: deps.raiseEscalation ? undefined : (url, comment) => ghIssueGateway(target.owner, target.repo).closeWithComment?.(url, comment) });
  try {
    (deps.writeProviderRoutingStatus ?? writeProviderRoutingStatus)(config.root, {
      state: "not-probed",
      enabledProviders: bootProviderRoutingPolicy.routableProviders,
      reservePercent: bootProviderRoutingPolicy.reservePercent,
      observedAtMs: Date.now(),
      cacheValidMs: config.workerProviders?.capacityCacheMs ?? 60_000,
      policy: bootProviderRoutingPolicy,
    });
  } catch {
    log("daemon.provider_routing_status_write_failed", { reason: "write-failed" });
  }
  // W1-T2787: one observer shared by the full sweep and the settled-check callback, so both spend one GitHub read.
  // Serve only writes the signed marker.
  const mainHealthRung = buildMainHealthRung(target.owner, target.repo, {
    fetch: (args) => ghJsonAsync(args),
    issues: ghIssueGatewayAsync(target.owner, target.repo),
    ledgerPath,
    runId,
    log,
    freshMs: policy.values.githubEventWake.checkSettleMs,
    readCiFailures: (rollup) => fetchCiFailuresAsync(target.owner, target.repo, [...(rollup ?? [])]),
    requeueCheck: (failure) => requeueActionsJobAsync(target.owner, target.repo, failure, log),
    // An attempt at a red that ended without a fix asks this judge for another; the dedupe is the red.
    judgeRepairProgress: productionFixProgressJudge({ cwd: effectiveRepoRoot, settingsFile: join(effectiveRepoRoot, "settings", "worker.json"), log }),
    // W1-T4056: judge only merge-gating checks; scheduled monitors caused 65 of 83 "main is red" issues and are now
    // ledgered as `advisory_failing_checks`. [] on an unreadable contract means judge every check.
    readRequiredChecks: () => readCiGateRequiredChecks(targetCheckoutRoot),
    // W1-T6403: a located red is repaired through a priority fix PR, then a revert PR, never a push.
    repair: mainRepairLaneFor(target.owner, target.repo, config, ledgerPath, runId),
    // A red that is only a ratified ceiling is read from the failing shard's own log, then recorded.
    readCeilingVerdict: (check) => readMainCeilingVerdictAsync(target.owner, target.repo, check),
    // W1-T9665: which failing tests each merge since green reaches, over this checkout's import graph.
    readAffectedInput: (changed) => readAffectedSuitesInputAsync(targetCheckoutRoot, changed),
  });
  // W1-T2568: consumes webhook wake markers and interrupts top-level sleeps; close the watcher or Node stays alive.
  const githubEventWake = (deps.wireSweepWake ?? wireSweepWakeToDaemon)(config.root, log, undefined, {
    checkSettleMs: policy.values.githubEventWake.checkSettleMs,
    // W1-T2787: fires when a check burst settles, even while an older sweep still runs.
    onCheckBurstSettled: () => void mainHealthRung(),
  });
  cleanup.push({ resource: "github_event_wake", close: () => githubEventWake.close() });
  cleanup.push({ resource: "risk_judgment_wake", close: wakeTheSweepOnAProceedingJudgment(ledgerPath, githubEventWake) });
  // W1-T15280: serve mounts this state but not this config, so it reads the operator list from here (operator-github-logins.ts).
  publishOperatorGithubLogins(config.root, config.operatorGithubLogins, log);
  const processKill = deps.processKill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  // W1-T15427: a signal takes runDaemon's drain (drainForSignal) only while its loop runs; otherwise it exits at once.
  let signalDrain: SignalDrain | undefined;
  let signalled = false;
  const exitOnSignal = (sig: NodeJS.Signals) => {
    releaseSignalExit();
    archivedLifetime.history?.close?.();
    endLiveGardenPasses(); // W1-T16903: signal the passes before a successor can take the lock or the daemon re-raises
    drainLock.release();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    processKill(process.pid, sig); // re-raise with the default handler now cleared
  };
  const onSignal = (sig: NodeJS.Signals) => {
    // A second signal during the drain is an insistence: it exits at once, exactly as the first did before W1-T15427.
    if (signalled) { exitOnSignal(sig); return; }
    signalled = true;
    const drain = sig === "SIGTERM" ? signalDrain : undefined;
    // W1-T11421: log before the drain, so a container killed mid-drain still reads as a deliberate signal stop.
    log("daemon.signal_exit", { signal: sig, drain: drain ? "begun" : "not_run" });
    githubEventWake.close();
    consumeStop(config.root); // one-shot STOP: consumed on the daemon's terminal (see drainCommand)
    if (!drain) { exitOnSignal(sig); return; }
    // Hold the lock through the drain; a kill mid-drain leaves it to stale-holder reclaim (isHolderStale).
    signalExit = new Promise<void>((resolve) => { releaseSignalExit = resolve; });
    void drain(sig).catch((error: unknown) => log("daemon.signal_drain.failed", { signal: sig, error: String(error) }))
      .finally(() => exitOnSignal(sig));
  };
  process.on("SIGINT", onSignal);
  cleanup.push({ resource: "sigint_listener", close: () => { process.removeListener("SIGINT", onSignal); } });
  process.on("SIGTERM", onSignal);
  cleanup.push({ resource: "sigterm_listener", close: () => { process.removeListener("SIGTERM", onSignal); } });
  // Core's queued tasks live in its private catalog, so its holds are read there; one daemon ends them, so no two race.
  const holdCatalog = (): PlanDestinationRepository | undefined => {
    const named = target.isSelf ? planDestinationRepository(join(config.root, "state")) : undefined;
    return named?.outcome === "named" ? named : undefined;
  };
  const holdReadiness = startHoldReadinessObserver({
    planCheckout: holdCatalog()?.checkoutDir ?? daemonTargetCheckoutRoot(target, config.root), creditCheckouts: [repoRoot], log,
  });
  const holdRelease = startHoldRelease(daemonHoldRelease({ destination: holdCatalog, openPullRequests: () => lastOpenRows, openPullRequestsReadAtMs: () => lastOpenRowsAtMs,
    coreCheckout: repoRoot, stateRoot: config.root, owner: self.owner, repo: self.repo, ledgerPath, runId, log }));
  cleanup.push({ resource: "hold_readiness_observer", close: () => holdReadiness.close() }, { resource: "hold_release", close: () => holdRelease.close() });

  log("daemon.start", {
    max: opts.max ?? null,
    poll_interval_ms: opts.pollIntervalMs,
    lock_pid: drainLock.info.pid,
    repo: target.repo,
    // Ruling fb-1784894405468-a4153e: the resolved governor posture, legible each boot.
    headroom_enabled: opts.headroomEnabled,
  });
  {
    let fields;
    try {
      const { source, repos } = loadManagedReposWithSource(effectiveRepoRoot);
      fields = { source, repo_count: repos.length };
    } catch (error) {
      fields = { source: "unreadable", repo_count: 0, reason: String(error).slice(0, 240) };
    }
    log("managed_repos.source", fields);
  }
  // The contract census precedes adoption and boot sweeps; an unreadable corpus is reported, never counted as empty.
  try {
    log("run_child.boot_census", { ...censusRunDirs(join(config.root, "state")) });
  } catch (censusError) {
    log("run_child.boot_census_failed", { error: String((censusError as Error)?.message ?? censusError).slice(0, 240) });
  }
  // W1-T9087: `auto` decides from the ledger since the previous boot, then counts `childLog` rows. W1-T9816: a UNION read,
  // because rotation prunes the live file; before adoption, so that pass folds once.
  bootPhases.mark("wiring");
  const bootLedger: { lines: ReadonlyArray<Record<string, unknown>> } = { lines: readLedgerLines(ledgerPath) };
  bootPhases.mark("ledger_read");
  const childPolicy = deps.readRunChildMode ?? (() => loadRunChildMode());
  const bootChildPolicy = readRunChildPolicy(childPolicy);
  // `auto` adopts whatever it decides: a child an earlier `on` started outlives a demotion and must still be adopted.
  const childMode = bootChildPolicy.mode === "on" || bootChildPolicy.mode === "auto";
  const childBoot = childMode
    ? bootRunChildMode({ stateDir: dirname(ledgerPath), auto: bootChildPolicy.mode === "auto", liveRows: bootLedger.lines, log,
      ...(rotationCache ? { rotationRecords: rotationCache.hook([...RUN_CHILD_MODE_EVIDENCE_STEPS], runChildModeDigests(dirname(ledgerPath))) } : {}) }) : undefined;
  const childModeTracker = childBoot?.tracker ?? createRunChildModeTracker(bootLedger.lines);
  const childLog = (step: string, extra: Record<string, unknown> = {}): void => {
    log(step, extra);
    childModeTracker.observe(step, extra);
  };
  const adoptedRunIds = new Set<string>();
  const adoptedChildren: AdoptedRunChild[] = childBoot ? adoptRunChildren({
    stateRoot: join(config.root, "state"), instance: defaultInstance(config.root).name, log: childLog,
    settledRunIds: childBoot.settledRunIds,
  }) : [];
  // W1-T18045: the same error on several tasks raises one notice, whichever way each run was started.
  const runFailureWatch = createSharedRunFailureWatch({ owner: target.owner, repo: target.repo, ledgerPath, runId });
  for (const child of adoptedChildren) {
    adoptedRunIds.add(child.runId);
    if (child.work === undefined) void runFailureWatch.watch(child.taskId, () => child.settled);
    void child.settled.then(() => adoptedRunIds.delete(child.runId), () => adoptedRunIds.delete(child.runId));
  }
  bootPhases.mark("run_child_adoption");
  // W1-T14662: would a successor booting now adopt this run child? Mode is read now; off, shadow or unreadable adopts none.
  const runChildAdoptable = runChildAdoptableAt({ stateRoot: join(config.root, "state"), readMode: () => readRunChildPolicy(childPolicy).mode,
    instance: () => defaultInstance(config.root).name, settledRunIds: childBoot?.settledRunIds ?? new Set<string>() });
  // W1-T9089: a failing contract under `on` no longer demotes; it escalates once per evidence window.
  const childContract: (decision: RunChildModeDecision | undefined) => boolean =
    host.daemonRunChildContract(deps.runChildContractEscalate ?? raiseDuplicate, log);
  // Once per boot, after the adoption pass the decision reads: `auto` ledgers what it decided and why.
  if (bootChildPolicy.mode === "auto") {
    const bootDecision = runChildModeFor("auto", childModeTracker.evidence()).decision;
    childModeTracker.record(bootDecision, log, true);
    childContract(bootDecision);
  }
  // W1-T215: snapshot prior boots BEFORE daemonBoot writes this boot's row, for crashLoopCheck.
  const priorDaemonBootTs = bootLedger.lines
    .filter((l) => l.step === "daemon.boot")
    .map((l) => String(l.ts ?? ""))
    .filter(Boolean)
    .slice(-200);
  // Boot and poll share the orphan sweep (W1-T117, W1-T356); a lock-only check missed lockless reviews and fixes (W1-T5998).
  const inflightDir = join(config.root, "state", "inflight");
  const orphanWorkerScope = workerInstallationScope(config.root);
  const sweepOrphans = () =>
    sweepOrphanWorkers({
      expectedScope: orphanWorkerScope,
      listCandidates: defaultListCandidates,
      readMarkers: defaultReadMarkers,
      isRunActive: orphanSweepRunActive(runId, inflightDir, undefined, adoptedRunIds),
      kill: (pid) => killProcessGroup(pid),
      ledger: orphanWorkerKillLedger(ledgerPath),
    });
  // A landing PR goes to review at once (W1-T3990, W1-T3995); a failed request leaves it open for retry.
  // W1-T17088: code behind main starts no reviewer, since its verdict would be refused; the sweep reviews it.
  const leftToSweep = new Set<string>();
  const requestLandingReview: LandingReviewRequest = makeLandingReviewRequest(
    log,
    (prArg: string, rest: string[], opts: Record<string, unknown>) =>
      decideReviewPath(() => checkReviewerCodeFreshnessAsync(effectiveRepoRoot, process.env, { loadedCodeSha: daemonLoadedCodeSha ?? null }),
        (reviewStartFreshness) => (deps.reviewCommand ?? reviewCommand)(prArg, rest, { ...opts, reviewStartFreshness }),
        async (stale) => {
          const key = `${prArg}@${stale.originMainSha}`;
          if (!leftToSweep.has(key)) {
            log("feedback.landing_review.left_to_sweep", { pr_number: Number(prArg), code_sha: stale.codeSha, origin_main_sha: stale.originMainSha });
          }
          leftToSweep.add(key);
          return 0;
        }),
    `${target.owner}/${target.repo}`,
  );
  // W1-T5620: the per-poll rung awaits its plan-PR preflight off the loop; W1-T9695: so does the boot pass.
  const { perPoll: sweepFeedbackLandingRung } = (deps.feedbackLandingSweepRungs ?? feedbackLandingSweepRungs)(repoRoot, {
    log,
    ...(config.contributorAdmission === undefined ? {} : { publication: { mode: "shadow" as const, record: log } }),
    ledgerLines: () => readLedgerLines(ledgerPath),
    // W1-T16840: a foreign daemon can publish its staged captures only in the plan destination.
    ...(target.isSelf ? { requestReview: requestLandingReview } : { destinationOnlyFor: [target, self] }),
    stateRoot: config.root,
    planDestinationStateDir: join(config.root, "state"),
  });
  const withDestinationFeedback = (sweep: NonNullable<DaemonDeps["sweep"]>): NonNullable<DaemonDeps["sweep"]> => {
    if (target.isSelf) return sweep;
    // The target sweep can queue own-red feedback. Publish it in the destination after reconciliation.
    return async (continueReviewAdmissions) => {
      try {
        return await sweep(continueReviewAdmissions);
      } finally {
        try {
          await sweepFeedbackLandingRung();
        } catch (error) {
          log("daemon.feedback_landing_sweep.failed", { error: String((error as Error)?.message ?? error) });
        }
      }
    };
  };
  // Assert a clean ANTHROPIC env before the loop (W1-T12b). The W1-T115 temp sweep is the ENOSPC backstop.
  // Injected loops use fixture holds unless checkPause is supplied.
  const checkPause = deps.checkPause ?? (deps.runDaemon ? () => pauseDetail(config.root) : () => checkSharedPause(config.root, realDeps().sharedPauseGit));
  if (!deps.checkPause && !deps.runDaemon) {
    cleanup.push({ resource: "shared_pause_refresh", close: () => disposeSharedPauseRefresh(realDeps().sharedPauseGit) });
    if (!checkStop()) await prepareSharedPause(config.root, realDeps().sharedPauseGit);
  }
  if (target.isSelf && !deps.runDaemon) unwireOwnCheckoutCredentialHelper(repoRoot, log);
  const invokeDaemonBoot: typeof daemonBoot = (...args) => daemonBoot(...args);
  const bootHold = resolveFleetControlHold({ checkStop, checkPause });
  bootPhases.mark("wiring");
  if (bootHold) {
    log("daemon.boot_held", {
      ...(daemonLoadedCodeSha ? { head_sha: daemonLoadedCodeSha } : {}),
      control: bootHold.control,
      detail: bootHold.detail,
      reason: `fleet ${bootHold.control} hold: ${bootHold.detail}`,
    });
    // W1-T4194: a held loop never sweeps, so clear a replaced container's dead-holder locks here.
    runInflightLockSweepRung(config, log);
  } else {
    await (deps.daemonBoot ?? invokeDaemonBoot)(
    log,
    process.env,
    () => {
      // Reap scratchpads left by crashed orchestrators after 24h. Log separately from the tmp summary.
      const scratch = sweepStaleWorkerScratch();
      if (scratch.removed.length) {
        log("daemon.scratch_sweep", { removed: scratch.removed.length, sample: scratch.removed.slice(0, 5) });
      }
      // W1-T170 reaps abandoned worker homes after 24h. Materialization refreshes their age to spare live homes.
      const homes = sweepStaleWorkerHomes(workerHomeDir(config), { stateRoot: config.root });
      if (homes.removed.length) {
        log("daemon.worker_home_sweep", { removed: homes.removed.length, sample: homes.removed.slice(0, 5) });
      }
      // W1-T320: the age ceiling is policy data (sweep.tmpMaxAgeMs) from the same `policy` read above.
      const dirs = sweepStaleTempDirs({ maxAgeMs: policy.values.sweep.tmpMaxAgeMs });
      const files = sweepStaleStateTempFiles(join(config.root, "state"));
      return { ...dirs, removed: [...dirs.removed, ...files.removed], kept: [...dirs.kept, ...files.kept] };
    },
    () => sweepInflightLocksWithReceipts(join(config.root, "state", "inflight"), ledgerPath),
    // W1-T235: ledgered boot keychain unlock (`daemon.worker_keychain`), macOS only.
    process.platform === "darwin"
      ? () =>
          ensureWorkerKeychain({
            ...workerKeychainPaths(join(config.root, "state")),
            loginKeychainPath: join(
              process.env.HOME ?? homedir(),
              "Library",
              "Keychains",
              "login.keychain-db",
            ),
            grantApps: [config.claudeBin, "/usr/bin/security"],
          })
      : undefined,
    // Pre-boot snapshot excludes this boot (W1-T215, #590, ENOSPC storm); bounded tail, rows kept across rotation (W1-T244).
    {
      priorBoots: () => priorDaemonBootTs,
      onBreach: (verdict: CrashLoopVerdict) =>
        escalateCrashLoop(verdict, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
      // W1-T11421: the same pre-boot snapshot, judged against this instance's learned clean lifetime.
      sentinel: daemonCrashSentinel(bootLedger.lines, { owner: target.owner, repo: target.repo, ledgerPath, runId }, {
        onArmed: (cancel) => cleanup.push({ resource: "crashloop_clear_timer", close: cancel }),
      }),
    },
    // W1-T357: the resolver and cache spawnWorker uses, so daemon.claude_bin logs the binary that will run.
    () => resolveClaudeExecutable(claudeExecutableCache),
    // §9 overflow valve (W1-T258): daemon.boot reports `api` iff draining on API credits (the key must also be in env).
    config.overflow === "api_key",
    // W1-T356: boot half of the W1-T117 orphan sweep.
    sweepOrphans,
    // Load-time SHA: a live reread would always match the checkout. Without Git, the supervisor restarts at an idle gap.
    daemonLoadedCodeSha,
    // W1-T14787: no boot feedback-landing pass; the first tick's runs off-loop. Awaiting it held a standby dark 34.6s.
    undefined,
    // W1-T991: `undefined` takes daemonBoot's default, this process's execPath and version.
    undefined,
    // W1-T991: the .nvmrc pin, read relative to THIS MODULE since cwd varies; unreadable omits only the version check.
    (() => {
      try {
        return readFileSync(fileURLToPath(new URL("../../../.nvmrc", import.meta.url)), "utf8").trim();
      } catch {
        // An unreadable .nvmrc leaves the pinned runtime unknown; the account/roots check above still runs.
        return undefined;
      }
    })(),
    // W1-T2332: history depth at the root bootHeadSha used. A failed read omits it; shallow is advisory, doctor fails it (T197).
    // Keep this positional argument last.
    readCheckoutDepth(daemonModuleRepoDir),
    );
  }
  bootPhases.mark("boot_sweeps");

  const runDaemonUnscoped = deps.runDaemon ?? runDaemon;
  // W1-T14916: every pass, timer and worker start runDaemon makes inherits the retirement's spawn scope.
  const openPasses = trackOpenSweepPasses();
  const runDaemonFn: typeof runDaemonUnscoped = (daemonPlan, daemonDeps, ...rest) => retirement.inSpawnScope(() =>
    runDaemonUnscoped(daemonPlan, daemonDeps.sweep ? { ...daemonDeps, sweep: openPasses.track(daemonDeps.sweep) } : daemonDeps, ...rest));
  const runTaskFn = deps.runTask ?? runTask;
  // W1-T160: the retro cadence hooks (self-target only) — see buildRetroDaemonHooks.
  const retroHooks = target.isSelf ? buildRetroDaemonHooks() : undefined;
  // impl-DM: auto-triage producer, self-target only because it reads and writes THIS repo's plan. Without it the rung is
  // dead code, as #1066 merged.
  const autoTriageHooks = target.isSelf ? (deps.buildAutoTriageHooks ?? buildAutoTriageDaemonHooks)({ config, repairSnapshot: () => {
    const generation = autoTriageRepairReadGeneration(tickReadGeneration, lastRepairSnapshotGeneration, log, tickReadClock);
    if (!generation || generation.facts.openPrError) {
      log("auto_triage.repair_snapshot_unavailable", {
        reasonCode: tickReadGeneration === undefined ? "unpublished-generation" : !generation ? "stale-generation" : "open-pr-read-error",
        generation: tickReadGeneration?.generation ?? null,
        read_started_at_ms: tickReadGeneration?.readStartedAtMs ?? null,
        settled_at_ms: tickReadGeneration?.settledAtMs ?? null,
      });
      return undefined;
    }
    return { owner: target.owner, repo: target.repo, asOfMs: generation.readStartedAtMs, prs: generation.facts.openPrViews };
  } }) : undefined;
  // W1-T1040: posture drift check, self-target only: its baseline lives under this `config.root`.
  const githubPostureHooks = target.isSelf ? buildGithubPostureDaemonHooks({ config }) : undefined;
  // W1-T1259: joins local ledger and checkout history, so self only. Keep the producer wired (#1066).
  const measurementCadenceHooks = target.isSelf ? buildMeasurementCadenceDaemonHooks({ config }) : undefined;
  // W1-T5723: the cadence runs in a child that a daemon restart adopts rather than kills.
  const measurementCadenceChild = target.isSelf ? measurementCadenceChildRunner({
    statePath: join(config.root, "state", "measurement-cadence-child.json"),
    spawn: childMeasurementCadenceSpawn({
      entry: fileURLToPath(new URL(`../../measurement-cadence-child${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url)),
      cwd: repoRoot,
      config,
    }),
  }) : undefined;
  const wipeTestCadenceChild = target.isSelf ? wipeTestCadenceChildRunner({
    statePath: join(config.root, "state", "wipe-test-cadence-child.json"),
    spawn: childWipeTestCadenceSpawn({
      entry: fileURLToPath(new URL(`../../wipe-test-cadence-child${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url)),
      cwd: repoRoot,
      execArgv: runsBundled() ? [...process.execArgv, "--import", import.meta.resolve("tsx")] : undefined,
      config,
    }),
  }) : undefined;
  // W1-T18063: every instance's daemon answers the log requests that name it, each from its own ledger.
  const answerLogRequests = createLogRequestPass(liveLogRequestPorts({
    stateDir: join(config.root, "state"), owner: target.owner, repo: target.repo, primary: target.isSelf,
    entry: fileURLToPath(new URL(`../../log-request-child${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url)),
    execArgv: runsBundled() ? [...process.execArgv, "--import", import.meta.resolve("tsx")] : undefined,
    taskIds: { repoRoot, entry: fileURLToPath(new URL(`../../run-task${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url)) },
    gh: (args) => ghJsonAsync(args), clock: systemClock, log,
  }));
  // W1-T2277: digest cadence, self-target only (config.root). Without it the rung is dead code (#1066).
  const digestCadenceHooks = target.isSelf ? buildDigestCadenceDaemonHooks({ config }) : undefined;
  // W1-T3368: compaction is self-target only, or it would compact the fleet ledger against another repo's plan.
  const ledgerCompactionHooks = target.isSelf ? buildLedgerCompactionDaemonHooks({ config }) : undefined;
  // Each enrolled daemon owns its local ledger, including site/console target instances.
  const benchmarkCohortHooks = buildBenchmarkCohortDaemonHooks({ config });
  // W1-T2923: policy-gated repository-intake rungs, self-target only since every runner writes this checkout.
  const intakeRungHooks = target.isSelf ? buildIntakeRungsDaemonHooks({ config }) : undefined;
  // W1-T2304: self only (config.root); #2952 shipped without this producer. Reuses the tick's projection and plan (W1-T4051).
  const boardReviewHooks = target.isSelf
    ? boardReviewHooksForTick(config, { projection: () => lastProj, plan: () => activePlanRef.current })
    : undefined;
  boardReviewHooks?.bindCheckItems(() => freshReadGeneration(tickReadGeneration, { consumer: "board_items", log })?.facts.boardItems);
  // W1-T2659: wipe-test cadence, self-target only (config.root); the pair targets the sandbox (resolveWipeTestTarget).
  const checkWipeTestCadence = target.isSelf ? buildWipeTestCadenceCheck({ config }) : undefined;
  // W1-T2972: CI-failure learning, self-target only (config.root). Without this line the rung is dead (W1-T2959).
  const ciLearningHooks = target.isSelf ? buildCiLearningDaemonHooks({ config }) : undefined;
  // W1-T5115: the one git credential socket, on App hosts after the first mint. `undefined` leaves task and sweep fix
  // workers on the ambient helper.
  const gitCredentialSocket = await (deps.startGitCredentialSocket ?? startDaemonGitCredentialSocket)({
    ready: githubAppRefresh.ready,
    stateDir: join(config.root, "state"),
    log,
    mint: deps.gitCredentialMint,
  });
  if (gitCredentialSocket) cleanup.push({ resource: "git_credential_socket", close: () => gitCredentialSocket.close() });
  const loopTelemetry = (deps.startLoopTelemetry ?? startReadPlaneTelemetry)({ onChildStarted: lowerDaemonChild });
  cleanup.push({ resource: "loop_telemetry", close: () => loopTelemetry.stop() });
  // W1-T18601: rss+swap samples kept across restarts for the memory budget, and published to other instances.
  const daemonFootprint = createDaemonFootprint(daemonFootprintPath(join(config.root, "state")), publishingFootprintIo(
    () => sharedDaemonFootprintPath(defaultMemoryLedgerLocation().dir, defaultInstance(config.root).name)));
  installDaemonFootprint(daemonFootprint);
  // W1-T8401: before a container-short hold, one paced collection reclaims slack and ledgers a shadow heap ceiling.
  const daemonMemoryGovernor = createDaemonMemoryGovernor({ policy: memoryPolicyRead.policy });
  const daemonLiveSet = createLiveSetKeeper();
  const slackReclaimer = createDaemonSlackReclaimer({
    policy: memoryPolicyRead.policy,
    inForcePercent: () => daemonMemoryGovernor.inForcePercent?.() ?? memoryPolicyRead.policy.heapGrowingPercent,
    footprintBytes: () => daemonFootprint.samples().map((sample) => sample.bytes),
    log: (record) => log("daemon.slack_reclaim", { ...daemonLiveSet.keep(record) }),
  });
  installDaemonSlackReclaimer(slackReclaimer);
  // W1-T9647: heap census on an unref'd timer, read against the last live set; no snapshot or forced collection.
  const stopMemoryCensus = (deps.startMemoryCensus ?? startDaemonMemoryCensus)({
    holders: daemonHolderSource({
      planCopies: daemonPlanCopies,
      sizedMemos: { terminalUnionScans: terminalUnionScans.size, mergeLogEvidenceByRoot: mergeLogEvidenceByRoot.size,
        dispatchFilingCache: dispatchFilingCache.size, baseReproductionHostCache: baseReproductionHostCache.size,
        liveLedgerRows: sharedLiveLedgerRowsSize, githubReads: githubHttpReadStoreSize },
      boardSnapshots: boardSnapshotFor.built,
      tickRead: () => tickReadGeneration?.facts,
      ledgerMemos: ledgerMemoHolders,
      keptReads: keptLedgerReads,
      sourceMapsEnabled: () => process.sourceMapsEnabled,
    }),
    log, liveSet: daemonLiveSet.read, bootHeadSha: daemonLoadedCodeSha,
  });
  cleanup.push({ resource: "memory_census", close: stopMemoryCensus });
  // What the census cannot name: the stacks that allocated what the heap still holds, sampled by V8 (operator, 2026-12-04).
  const stopHeapProfiler = (deps.startHeapProfiler ?? startDaemonHeapProfiler)({ log });
  cleanup.push({ resource: "heap_profiler", close: stopHeapProfiler });
  log("daemon.heap_ceiling_shadow", { basis: "boot", ...slackReclaimer.derivedCeiling() });
    try { await gardenerRuntime.flush(); } catch { log("garden.telemetry_failed", { reason: "runtime-inventory-write-failed" }); }
    // W1-T7744: the filing read is awaited here, before the loop, and behind each selection after — never on the loop.
    bootPhases.mark("loop_wiring");
    await (standbyFilingRead ?? filingPrefetch.refresh(target.planPath));
    bootPhases.mark("filing_prefetch");
    const opsClock = clockFromMillisFn(deps.now);
    const readOpsSelection = () => opsDispatchSelection(opsStateDir);
    let previousOpsSelection = bootOpsSelection;
    let opsSourceRepository = shadowOpsCatalog;
    const explicitShadow = shadowOpsCatalog === undefined ? undefined
      : opsCatalogShadowFeed(createOpsCatalogShadowSource({ repository: shadowOpsCatalog }, deps.opsCatalogApi), opsClock);
    // W1-T14707: seeded now and again from the boot's union read (readRestartHistory).
    // W1-T18813: this command never returns while running, so drop rows only the second seed does not need.
    bootLedger.lines = bootLedger.lines.filter((row) => row.step === OPS_CATALOG_REFRESHED_STEP);
    let seededFullRefreshes = recentOpsFullRefreshes(bootLedger.lines);
    const fullRefreshes: number[] = [];
    // W1-T14214/W1-T14218: ops tasks are dated from ops history at the captured commit; each ok snapshot starts that read.
    const filingFeeds = opsCatalogFilingFeeds(undefined, opsClock, {
      refreshEveryMs: OPS_DISPATCH_SOURCE_REFRESH_MS,
      log: (step, fields) => {
        const ms = opsFullRefreshDuration(fields);
        if (ms !== undefined) {
          fullRefreshes.push(ms);
          if (fullRefreshes.length > OPS_FULL_REFRESH_WINDOW) fullRefreshes.shift();
        }
        if (!explicitShadow) log(step, fields);
      },
    }, { publicReader: dispatchFilingPrefetch, log,
      ports: { parseFilingDates: filingDatesFromPlanHistory, gitFor: planSyncGitRunnerAsync },
      ops: (latest) => opsFilingBinding(readOpsSelection(), opsSourceRepository, latest) });
    cleanup.push({ resource: "ops_catalog_refresh", close: () => { filingFeeds.stopSource(); explicitShadow?.stop(); } });
    const readOpsTaskDispatch = (publicPlan: Plan): OpsTaskDispatchRead => {
      const current = readOpsSelection();
      const fromReason = opsSelectionReason(previousOpsSelection), toReason = opsSelectionReason(current);
      if (current.outcome !== previousOpsSelection.outcome || fromReason !== toReason) {
        log("dispatch.ops_selection_changed", {
          from: previousOpsSelection.outcome, to: current.outcome, from_reason: fromReason, to_reason: toReason,
        });
      }
      previousOpsSelection = current;
      if (current.outcome !== "on") {
        filingFeeds.stopSource();
        return current;
      }
      opsSourceRepository ??= current.repository;
      if (current.repository !== opsSourceRepository) {
        filingFeeds.stopSource();
        return { outcome: "unavailable", reason: "selection_changed" };
      }
      let opsShadow = filingFeeds.opsShadow;
      if (opsShadow === undefined) {
        const repository = current.repository;
        const source = createOpsCatalogShadowSource({ repository }, deps.opsCatalogApi);
        opsShadow = filingFeeds.startSource({ refresh: (onFinalRefStart) => {
          const selection = readOpsSelection();
          return selection.outcome === "on" && selection.repository === repository
            ? source.refresh(onFinalRefStart) : Promise.resolve({ outcome: "stale" as const });
        } });
      }
      opsShadow.current();
      const input = opsShadow.forDispatch();
      if (input === undefined) return { outcome: "unavailable", reason: "source_pending" };
      if (input.outcome !== "ok") return { outcome: "unavailable", reason: input.outcome, source: input };
      const publicCommit = planReaders.revisions.revisionOf(publicPlan)?.commit;
      if (publicCommit === undefined) return { outcome: "unavailable", reason: "primary_revision_unknown", source: input };
      return { outcome: "selected", source: input, publicCommit };
    };
    readOpsTaskDispatch(plan);
    if (filingFeeds.opsShadow === undefined) explicitShadow?.current();
    const currentOpsCatalog = () => filingFeeds.opsShadow?.forDispatch() ?? explicitShadow?.forDispatch();
    // W1-T14643: one answer reader for dispatch and for the censored tier-wait sample, so both hold back the same records.
    const dispatchInputAnswer = taskInputAnswerWithLedger(effectiveRepoRoot, ledgerPathFor(config));
    const sweepTaskReaders = daemonSweepTaskReaders({ activePlanRef, opsRepository: () => opsSourceRepository, currentOpsCatalog });
    judgeOpsFeed.view = sweepTaskReaders.opsCatalogForContract;
    const buildSweepHook: DaemonSweepHookBuilder = (...args) => {
      const sweep: (continueReviewAdmissions?: ReviewAdmissionGate) => Promise<SweepCycleOutcome | void> =
        (deps.buildSweepHook ?? daemonDefaultBuildSweepHook)(...args);
      const reconcile = withGoalRemeasurement(
        withCiJudgeAfterSweep(withSweepTaskReaders(sweepTaskReaders, sweep), retiringCiJudgeKick(retirement, () => target.isSelf ? kickCiJudge?.() : undefined)),
        () => remeasureSettledGoals({ repoRoot: target.isSelf ? effectiveRepoRoot : targetCheckoutRoot, stateDir: join(config.root, "state"),
          tasks: activePlanRef.current.tasks, settled: (id) => lastProj?.get(id)?.indeterminate ? undefined : lastProj?.get(id)?.merged,
          log }), log);
      return retirement.refuse("sweep", withDestinationFeedback(reconcile));
    };
    const buildSweepLightHook: DaemonSweepLightHookBuilder = (...args) => {
      const light = withSweepTaskReaders(sweepTaskReaders, (deps.buildSweepLightHook ?? daemonDefaultBuildSweepLightHook)(...args));
      return retirement.refuse("sweep_light", (scope?: LightPassScope) => light(retirement.lightPassScope(scope)));
    };
    if (standby?.ports && standbyPromotion) logPromoted(standby.ports, standbyPromotion);
    // W1-T14644: the latest refresh's projection phases, held until the selection timing row takes them.
    let pendingRefreshMergedPhases: ProjectPlanPhases | undefined;
    // W1-T14883: the same read's stage timings, held and taken the same way.
    let pendingTickReadStages: Readonly<Record<string, number>> | undefined;
    // W1-T14893: the last published tick read, which `invalidate` does not clear, and the refill reader that may reuse it.
    let lastPublishedRead: { atMs: number; merged: ReadonlySet<string> } | undefined;
    const publishDispatchProjection = (snapshot: ReadGeneration<TickReadFacts>, projection: Map<string, StatusProjection>): void => {
      lastProj = projection;
      boardOpenPrCount.reset();
      lastOpenRows = snapshot.facts.openBranches;
      lastOpenRowsAtMs = snapshot.readStartedAtMs;
      boardOpenPrCount.observe(lastOpenRows);
      lastPublishedRead = { atMs: snapshot.readStartedAtMs,
        merged: new Set(snapshot.facts.projection.filter(([, value]) => value.merged).map(([id]) => id)) };
    };
    const restorePublicDispatchProjection = (): MergedSet | undefined => {
      const projection = lastReviewProjection;
      if (!lastReviewSnapshot || !projection) return undefined;
      if (lastProj !== projection) publishDispatchProjection(lastReviewSnapshot, projection);
      return id => projection.get(id)?.merged ?? false;
    };
    const wakeMarkerPath = sweepWakeMarkerPath(config.root);
    const tickRefresher = firstTickRead ? buildDaemonReadRefresher({
      read: firstTickRead,
      // Never the joinable tick read: a full pass that joined a dispatch-only one would be served empty views.
      readForDispatch: readTickFacts,
      earlyForOtherPlan: ownFirstRead?.earlyForOtherPlan,
      plan: () => activePlanRef.current, previous: () => lastProj,
      observePhases: (phases: ProjectPlanPhases) => { pendingRefreshMergedPhases = phases; },
      invalidate: () => { tickReadGeneration = undefined; tickReadStartedAtMs = tickReadClock.now(); },
      publish: (snapshot: ReadGeneration<TickReadFacts>, purpose?: DispatchReadPurpose) => {
        const projection = new Map(snapshot.facts.projection);
        publishDispatchProjection(snapshot, projection);
        if (purpose !== "catalog-reselection") {
          lastReviewSnapshot = snapshot;
          lastReviewProjection = projection;
        }
        // No dispatch-only projection replaces the generation served to review and repair.
        if (purpose === undefined) {
          tickReadGeneration = snapshot;
          // W1-T19103: a failed open-PR read must not displace the last good snapshot repair falls back to.
          if (snapshot.facts.openPrError === undefined || lastRepairSnapshotGeneration === undefined) lastRepairSnapshotGeneration = snapshot;
          refillReader?.observeRead(snapshot.settledAtMs ?? tickReadClock.now());
        }
        pendingTickReadStages = snapshot.facts.readStageMs;
      },
      ledgerPath, statusPath, log,
    }) : undefined;
    const refillReader = tickRefresher ? createRefillReader<Plan | undefined>({
      read: (plan) => tickRefresher(plan, "lane-refill"),
      published: () => {
        // W1-T14893: the coalesced marker and the newest pull_request closed wake, which no later delivery overwrites.
        refillReader?.observeWake(readSweepWakeMarker(wakeMarkerPath));
        refillReader?.observeWake(readSweepWakeMarker(lastClosedWakePath(wakeMarkerPath)));
        return lastPublishedRead;
      },
      clock: tickReadClock,
      log,
      decide: (input) => decideRefillRead(input),
      stateDir: join(config.root, "state"),
    }) : undefined;
    // W1-T17124: a merge this daemon saw live is a closed wake too, so the next refill reads the list that decides it.
    const isLiveMergeCredited = createLiveMergeHold({ listReadAtMs: () => lastPublishedRead?.atMs, clock: tickReadClock,
      onSighted: (prNumber) => refillReader?.observeWake({ deliveryId: `live-merge-${prNumber}`, event: "pull_request", action: "closed", receivedAtIso: tickReadClock.iso() }) });
    // 2026-12-12: the spool drain also has its own timer, so a paused or long tick cannot strand a host alert.
    const spoolDrain = testRunnerOnItsOwnCheckout(repoRoot) ? undefined : singleFlightSpoolDrain(escalationSpoolDrainWiring(config));
    if (spoolDrain) cleanup.push({ resource: "escalation_spool_drain_timer", close: startSpoolDrainTimer(spoolDrain, opts.pollIntervalMs ?? 60_000) });
    const summary = await runDaemonFn(
      plan,
      {
        // W1-T988: the same target ledgered on `daemon.target`, never resolved twice.
        targetRepo: target.repo,
        targetRepository: `${target.owner}/${target.repo}`,
        claimSweepSettled,
        bootPhases,
        registerSignalDrain: (drain) => {
          signalDrain = drain;
          return () => { if (signalDrain === drain) signalDrain = undefined; };
        },
        refreshMerged,
        refreshMergedAsync: tickRefresher,
        restorePublicDispatchProjection,
        // W1-T14893: the refill reuses the published tick read unless it is stale or a merge or push wake came since.
        refreshMergedForRefill: refillReader ? (plan) => refillReader.refill(plan) : undefined,
        takeRefreshMergedPhases: () => { const taken = pendingRefreshMergedPhases; pendingRefreshMergedPhases = undefined; return taken; },
        takeTickReadStages: () => { const taken = pendingTickReadStages; pendingTickReadStages = undefined; return taken; },
        readLoopTelemetry: loopTelemetry.sample,
        readMemoryTelemetry: daemonMemoryTelemetryReader(daemonLoadedCodeSha, { generation: runId, footprint: daemonFootprint }),
        memoryGovernor: daemonMemoryGovernor,
        lastStepBeforeBlock: () => lastReadPlaneStep,
        idleStarvedSupervised: process.env.RMD_IDLE_STARVED_SUPERVISED === "1" && !target.isSelf && !flagValue(rest, "--plan"),
        approvalJobsWaiting: () => approvalJobsWaiting(dirname(ledgerPath)),
        startedProcessStillRunning,
        recordIdleBoundary: (readSinceMs, wakeAtMs) => recordIdleBoundary(dirname(ledgerPath), readSinceMs, wakeAtMs),
        heldPageDueAtMs: mainHealthRung.heldPageDueAtMs,
        independentFailureRetryAtMs: (id) => lastProj?.get(id)?.independentFailureRetryAtMs,
        confirmedOpenPrCount: boardOpenPrCount.readConfirmed,
        onPlanReload: (fresh) => {
          // W1-T18933: this command waits here for the daemon's whole life, so its own name must not keep the boot plan.
          plan = fresh;
          activePlanRef.current = fresh;
          daemonPlanCopies.observe(fresh);
        },
        readOpsTaskDispatch,
        pendingOpsCatalogAnswer: () => {
          const settled = filingFeeds.opsShadow?.pending();
          if (settled === undefined) return undefined;
          const durations = [...seededFullRefreshes, ...fullRefreshes].slice(-OPS_FULL_REFRESH_WINDOW).sort((a, b) => a - b);
          const boundMs = durations[Math.ceil(0.9 * durations.length) - 1] ?? OPS_DISPATCH_SOURCE_REFRESH_MS;
          return { settled, boundMs };
        },
        // W1-T14865: the ops catalog's open pull requests are watched for a required check left red on an unchanged head.
        opsPullRequestWatch: {
          repository: () => opsSourceRepository,
          api: deps.opsCatalogApi ?? defaultOpsCatalogApi(),
          readJobLog: readOpsPrJobLog,
          // Live ledger plus rotations; an unreadable archive refuses the pass rather than forget an escalation.
          ledgerLines: async () => {
            const read = await readOpsPullRequestWatchLines(dirname(ledgerPathFor(config)));
            if (!read.ok) throw new Error(opsPullRequestHistoryRefusal(read, OPS_PR_WATCH_LEDGER_STEPS));
            return read.rawLines;
          },
          escalate: raiseDuplicate,
        },
        // W1-T13681: the move janitor reads move_public_tasks on every tick; absent or false, it does nothing.
        planTaskMover: createPlanTaskMover(planTaskMovePorts({
          publicRoot: targetCheckoutRoot, publicRepository: `${target.owner}/${target.repo}`,
          readSwitch: () => planTaskMoveSwitch(join(config.root, "state")),
          readOpsCatalog: opsCatalogOutcomeReader({ forDispatch: currentOpsCatalog }),
          // W1-T14448: read once, here, before the loop: a restart resumes the wait on the step the last process opened.
          readLedgerLines: () => readReleaseLedgerLines(ledgerPathFor(config)),
          cliEntry: fileURLToPath(new URL(`../../run-task${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url)),
        })),
        ...(explicitShadow ? {
          secondaryCatalogShadowSource: explicitShadow.current,
          primaryPlanCommit: () => planReaders.revisions.revisionOf(activePlanRef.current)?.commit,
        } : {}),
        // W1-T3412: the drain's complete-union calibration; a refusal keeps historic ordering.
        buildDispatchValueContext: (dispatchPlan, merged) =>
          dispatchValueContextForSelection(dispatchPlan, merged, dirname(ledgerPath), log, target.planPath, undefined, filingFeeds.datedFiling(dispatchPlan), {
            releasedIds: () => resolveReleasedIds({
              readLedgerLines: () => readReleaseLedgerLines(ledgerPathFor(config)),
              readDurableReleases: () => readOperatorReleaseRecords(dirname(ledgerPathFor(config))),
            }, dispatchPlan),
            inputAnswer: dispatchInputAnswer,
          }),
        isOpenPr,
        isCreditIndeterminate,
        // W1-T3216: the producer on the dispatching lane (omitted as in W1-T534/W1-T916 and #4715).
        readLedgerLines: () => readReleaseLedgerLines(ledgerPathFor(config)),
        readRestartScoreLines: createLiveLedgerLineTail(ledgerPathFor(config), RESTART_SCORE_LINE),
        // W1-T10348: the operator releases rotation cannot shed, beside the ledger they were written to.
        readDurableReleases: () => readOperatorReleaseRecords(dirname(ledgerPathFor(config))),
        readReviewHeartbeats: () => readRunningReviewHeartbeats(ledgerPathFor(config), systemClock.now()),
        readRestartHistory: () => {
          // W1-T14635: a standby's warm rows answer the boot's last union read and are dropped after it.
          const warm = rotationCache?.hook(DAEMON_RESTART_HISTORY_STEPS, restartHistoryDigests(dirname(ledgerPathFor(config)), OPS_RESTART_HISTORY_STEPS));
          let lines: readonly string[];
          try { lines = readRestartHistoryLines(dirname(ledgerPathFor(config)), undefined, warm, OPS_RESTART_HISTORY_STEPS); }
          finally { rotationCache?.dispose(); }
          // W1-T14707: the full refreshes rotation archived seed the ops wait's bound beside the live file's.
          seededFullRefreshes = recentOpsFullRefreshes([...lines, ...bootLedger.lines], runId);
          bootLedger.lines = [];
          return lines;
        },
        taskInputAnswer: dispatchInputAnswer,
        // W1-T9680: a worker push's token — the credential socket's own scoped mint, else the ambient GH_TOKEN.
        probeFleetPushCredential: receivePackCredentialProbe({ originUrl: `https://github.com/${target.owner}/${target.repo}.git`,
          token: daemonPushTokenSource(`${target.owner}/${target.repo}`, gitCredentialSocket ? (deps.gitCredentialMint ?? realScopedMint(log)) : undefined) }),
        // W1-T2397: the dispatching lane's half of #3125's wiring.
        openSiblingBuildFor,
        onOpenSiblingBuild,
        // Feeds the pushed-branch guard (W1-T534, W1-T916) from the target checkout (W1-T10897) without API budget.
        // A failed read is recorded and leaves dispatch eligible (W1-T5805).
        readPushedRunBranches: () => readPushedRunBranchesOutputAsync(targetCheckoutRoot),
        // W1-T14233: without it the W1-T1207 closed-unmerged exemption never applies in the daemon.
        readClosedRunBranchPrs: createClosedRunBranchPrReader(target.owner, target.repo, deps.closedRunBranchPrFetch),
        readOrphanRunBranchEvidence: orphanRunBranchEvidenceReader(
          join(config.root, "state", automaticBranchReapStateFileName(target.repo)),
          () => liveInflightRuns(inflightDir).map((r) => r.taskId),
          systemClock,
        ),
        // W1-T177: fresh PR re-read, only when isOpenPr reports in-flight (NextRunnableOpts.readLiveState).
        readLiveState: daemonLiveStateReader(target.owner, target.repo),
        isLiveMergeCredited,
        isIndeterminate,
        releaseLandedClaims: (isMerged) => {
          const claimDir = join(config.root, "repos", target.repo);
          const reserver = deps.tickClaimReserver ?? dispatchClaimReserverAsyncFor(claimDir);
          // W1-T13356: one listing feeds both this sweep and selection's claim-held deferral lift.
          const listing = listHeldDispatchClaims(reserver);
          const landed = releaseLandedDispatchClaims(reserver, {
            listing,
            isMerged,
            isIndeterminate,
            prUrlFor: (id) => lastProj?.get(id)?.prUrl,
            isRerunClaim: (id, anchor) => claimMintedByRerun(dirname(ledgerPath), id, anchor),
            reportedRerun: landedClaimRerunReported,
            localHost: hostname(),
            log,
          });
          // W1-T14874: claims left over get the W1-T9432 silence judge; one silent for 2W is dropped.
          return Object.assign(landed.then(async (released) => [...released, ...(await (deps.sweepSilentClaims ?? sweepSilentDispatchClaims)(reserver, await listing, {
            run: gitClaimRunnerAsync(claimDir), stateDir: dirname(ledgerPath), log, localHost: hostname(), hostProbe: realBootSweepHostProbe,
            skip: new Set(released.filter((r) => r.dropped).map((r) => r.taskId)),
          }))]), { listing });
        },
        isIndependentFailureBlocked,
        independentBlockReleases: () => independentBlockReleasesFrom(lastProj), // W1-T8676: ledgered by the selection pass
        // Per-task dispatch circuit breaker (P29(ii)), re-derived from the ledger so it survives restarts. W1-T206: a torn read
        // reports "indeterminate", never a false "clear".
        beginSelectionPass: breakerGate.beginSelectionPass,
        isCircuitTripped: (taskId) => breakerGate.isTripped(taskId),
        // W1-T314: the row records what the breaker saw, from the same memoised evaluation.
        breakerDetail: breakerDetailDep(breakerGate),
        // W1-T4678: reads the evidence before paging — see onCircuitBreakWithVerifier's own doc.
        onCircuitBreak: onCircuitBreakWithVerifier(breakerGate, (id: string) => lastProj?.get(id), {
          owner: target.owner,
          repo: target.repo,
          ledgerPath,
          runId,
          judge: productionDispatchBreakJudge({ cwd: repoRoot, settingsFile: join(repoRoot, "settings", "worker.json") }),
          mainEvidence: mainEvidenceReader(daemonTargetCheckoutRoot(target, config.root)),
        }),
        // W1-T4025: repeated lifetime pressure is a sensor, not a wall; flushed after the pass, and a failure holds nothing.
        isLifetimeCapExceeded: (taskId) => breakerGate.isLifetimeCapExceeded(taskId),
        onLifetimePressure: productionLifetimePressureHook({ plan: () => activePlanRef.current, root: repoRoot, config, ledgerPath, runId }),
        // DAILY COST CEILING (W1-T317): re-derived from the ledger each consultation; see costGovernorGateFor.
        checkCostGovernor: costGovernorGateFor(ledgerPath, runId, deps.now),
        // W1-T331: reload the ceiling each tick so live policy edits apply.
        reloadDailyCostCeilingUsd: dailyCostCeilingReloader(),
        // WIP CEILING (W1-T321, W1-T121 incident): the same batch as `openPrCount`, split by ownership (W1-T4465).
        checkQueueGovernor: queueGate,
        readQueueAdmission: queueGate.readAdmission,
        // W1-T15171: one expedited build past a WIP-only hold, counted from the ledger union so a restart keeps it.
        readExpeditePastWipHistory: expeditePastWipHistoryReader(ledgerPath),
        // HOST MEMORY FLOOR (W1-T5347, W1-T1038): fresh reading per lane; holds only new implement dispatch.
        checkMemoryGovernor: memoryGovernorGateFor(ledgerPath, runId, undefined, deps.readAvailableMemoryMib),
        // W1-T7720: an unreadable probe / reservation store is tiered by how long it lasts.
        memoryReadTracker: memoryReadTrackerFor(ledgerPath, runId, target.owner, target.repo),
        readMemoryStoreFailure: () => memoryStoreReadFailure(readMemoryLedger()),
        checkQuietHours: () =>
          isQuietHours(config.root) ? { deferred: true, detail: "QUIET_HOURS file present" } : undefined,
        // Separate from tick/retro/triage/SRE governors; consulted only at NEW implement start.
        checkHeavyNewBuild: deps.checkHeavyNewBuild ?? captureHeavyNewBuildStartupGate(log, config),
        openPrCount, // W1-T343: laneDispatchBudget's other input on the multi-lane path, mirroring drainCommand.
        // W1-T15547: the whole board, owned plus foreign, from the same reading, for the open-PR build backoff.
        boardOpenPrCount: openBoardCount,
        // Observed scope from this pass's open rows and cached head file lists; no new read.
        observedOpenPrScope: () => observedScopeFromOpenPrs(lastOpenRows, (url, pr) => projectionGithub.changedFiles?.(url, pr)),
        observedOverlapMode: deps.readObservedOverlapMode ?? (() => loadObservedOverlapMode()),
        // W1-T1062: `owner: target.owner` must reach `runTask`, or a foreign run opens its PR here (test/owner-dispatch-threading).
        // W1-T9924: the same mode read as `runInChildWhenOn`.
        pauseInFlight,
        ...(childMode ? {
          adoptRunChildren: () => adoptedChildren,
          refillRunsAsChild: () => runChildModeIsOn(childPolicy, childModeTracker.evidence).on && !flagValue(rest, "--plan"),
        } : {}),
        runOne: (taskId, runOptions) => runFailureWatch.watch(taskId, async () => {
          const childOptions = { planPath: target.planPath, owner: target.owner, allowStale, skipGitSync: !!flagValue(rest, "--plan"), handOffAtPrOpen: true, pairedTrialHost: "daemon",
            ...(runOptions?.comparisonHold === undefined ? {} : { comparisonHold: runOptions.comparisonHold }),
            ...(runOptions?.reviewsWaiting === undefined ? {} : { reviewsWaiting: runOptions.reviewsWaiting }) } as const;
          // W1-T9087: each dispatch asks the mode; under `auto` that is the evidence's current answer, ledgered when it changes.
          const dispatchPolicy = readRunChildPolicy(childPolicy);
          const dispatchMode = dispatchPolicy.mode === undefined ? undefined : runChildModeFor(dispatchPolicy.mode, childModeTracker.evidence());
          childModeTracker.record(dispatchMode?.decision, log);
          childContract(dispatchMode?.decision);
          // W1-T9085: under sweep.runChild.mode on the run executes in a detached child; a child that cannot start runs in-process.
          let selectedRegistryIntent: import("../../lib/run-child-contract.js").RunChildSpecOptions["selectedRegistryIntent"];
          const inChild = await runInChildWhenOn({
            taskId, config, repoDir: effectiveRepoRoot, allowStale, options: childOptions, log: childLog, planSync: planSyncCoalescer.sync,
            onSelectedRegistryIntent: (intent: typeof selectedRegistryIntent) => { selectedRegistryIntent = intent; },
            onPending: runOptions?.onChildPending, mayRunInProcess: runOptions?.mayRunInProcess,
          }, { readMode: childPolicy, evidence: childModeTracker.evidence });
          if (inChild) {
            runOptions?.onChild?.(inChild);
            return inChild.settled;
          }
          // W1-T9082: under mode shadow an unawaited, never-rejecting probe child measures a run child's cost beside this run.
          const admittedPlan = createAdmittedPlanSlot();
          void startRunChildProbe({
            taskId, stateRoot: join(config.root, "state"), repoDir: effectiveRepoRoot, root: config.root, plan: admittedPlan.promise, log: childLog,
            options: { ...childOptions, selectedRegistryIntent },
          }, dispatchMode ? { readMode: () => dispatchMode.mode } : {});
          return runTaskFn(taskId, {
            selectedRegistryIntent,
            planPath: target.planPath,
            config,
            allowStale,
            pairedTrialHost: "daemon",
            comparisonHold: runOptions?.comparisonHold,
            reviewsWaiting: runOptions?.reviewsWaiting,
            skipGitSync: !!flagValue(rest, "--plan"),
            owner: target.owner,
            onRunCreated: runOptions?.onRunCreated,
            // W1-T2509: lanes share one gateway per owner/repo; cold ones serialised lane starts 78s apart (`laneGithubFor`).
            githubFor: laneGithubFor,
            // W1-T2513/W1-T9763: the coalescer above, over the daemon's plan store; inert under `skipGitSync`.
            planSnapshot: tapPlanSnapshot(admittedPlan, planSyncCoalescer.sync),
            // W1-T3793/W1-T18536: a run yields only to a restart this daemon would not defer.
            externalWaitFreshness: runOptions?.restartAwaitsRun,
            externalWaitRecycle: () => recyclePauseDetail(config.root),
            // W1-T5345: a daemon lane is free once its PR is open — the sweep owns CI wait and review.
            handOffAtPrOpen: true,
            ...(gitCredentialSocket ? { gitCredentialSocketPath: gitCredentialSocket.socketPath } : {}),
          });
        }),
        readUsage: (onUnreadable) => readUsageSnapshotPreferSdk(config, { onUnreadable }),
        // The ledger is the dedup (impl-FL): seeded once at construction so a restart does not re-announce.
        priorUnrecognisedResets: priorUnrecognisedResetStrings(readLedgerLines(ledgerPath)),
        // P34(c), W1-T249: reserve-gate notification; dispatch is already idle.
        onHeadroomBreach: (info) => escalateHeadroomReserve(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        onHeadroomParkCeiling: (info) =>
          escalateHeadroomParkCeiling(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        // W1-T372: both rate_limit buckets, read fresh each tick.
        readGhQuota: () => readGhRateLimitBuckets(),
        // W1-T372: surface only; dispatch is not paused (see escalateQuotaExhaustion).
        onQuotaExhausted: (info) => escalateQuotaExhaustion(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        // W1-T13690: a notice that could not be sent at the exhaustion is sent once after the reset.
        onQuotaRecovered: (info) => deliverQuotaExhaustionLate(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        // W1-T1082: free space on the daemon.alive cadence, with `rmd doctor`'s root and judgeDiskHeadroom threshold.
        readDiskHeadroom: () => {
          const freeBytes = readDiskFreeBytes(config.root);
          return { freeBytes, verdict: judgeDiskHeadroom(freeBytes).verdict };
        },
        // Surface, do not gate; dedup is in escalateDiskHeadroomBreach.
        onDiskHeadroomBreach: (info) =>
          escalateDiskHeadroomBreach(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        // W1-T3378: supplies the real effect so the `review-PR*` reclaimer is live.
        sweepStrandedReviewWorktrees: async () => {
          await sweepStrandedReviewWorktreesAsync(config, log);
          startReviewerTreeReap(config, log); // W1-T14148: retired reviewer trees; W1-T18105: the tick never waits for it
        },
        // W1-T3528: frees regenerable build output inside checkouts that must be kept.
        sweepReclaimableArtifacts: () => sweepReclaimableArtifacts(config, log),
        // W1-T11941: live checkout for the report-only shadow worktree janitor.
        worktreeRetire: { operatorCheckout: effectiveRepoRoot },
        // W1-T7093: report-only worker-tree ledger upkeep; a failure never alters dispatch.
        sweepHostMemoryReservations: () => {
          const swept = sweepMemoryReservations({ root: config.root, log: (event) => log(String(event.event ?? "host_memory_ledger.diagnostic"), event) });
          if (swept) {
            log("daemon.host_memory_reservations.swept", {
              state: swept.reading.state,
              scope: swept.reading.scope,
              live: swept.reading.entries.length,
              released: swept.released.length,
              uncertain: swept.reading.counts.uncertain,
              incomplete_walk: swept.reading.counts.incompleteWalk,
              reserved_mib: swept.reading.reservedMib,
            });
          }
        },
        // oper#queue-starvation-2026-08-03: starvation notification; dispatch is already idle.
        onStarvation: (census) => escalateStarvation(census, { owner: target.owner, repo: target.repo, ledgerPath, runId,
          mode: instanceMode(`${target.owner}/${target.repo}`, readInstanceRegistryText(repoRoot)) }),
        // This task: the cleared half closes the `escalateStarvation` issue on the edge that resets `starvationEscalated`.
        onStarvationCleared: (info) => escalateStarvationCleared(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        // W1-T13248: the page for a fleet whose slots go only to refused runs, and its close on the next claim-passing run.
        idleStaysUp: idleStaysUpWatch({ path: join(dirname(ledgerPath), "idle-stays-up.json"), clock: systemClock,
          owner: target.owner, repo: target.repo, ledgerPath, runId }),
        onClaimStall: (info) => escalateClaimStall(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        onClaimStallCleared: (info) => escalateClaimStallCleared(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        onTargetJobStalled: (info) => escalateTargetJobStalled(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        onNoTaskStarted: (info) => escalateNoTaskStarted(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        onNoTaskStartedCleared: (info) => escalateNoTaskStartedCleared(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
        checkStop,
        // W1-T1216: local pause first, then the shared `refs/rmd-pause/hold`; UNREACHABLE reads held (checkSharedPause).
        checkPause,
        // W1-T14707: the cycle top's ops wait ends on a shared read begun after it; an injected PAUSE reads as before.
        ...(deps.checkPause || deps.runDaemon ? {} : { checkPauseFresh: () => checkSharedPauseFresh(config.root, realDeps().sharedPauseGit) }),
        workerAdmissionHold: () => retirement.admissionHold(() => resolveFleetControlHold({ checkStop, checkPause })),
        // W1-T17943: a review child counts as a worker from start; an in-process review only while its reviewer runs.
        readWorkerPlaces: () => {
          const own = inProcessWorkerOwners(), reviewChildren = childWorkCount("review");
          return { active: activeWorkerCount(join(config.root, "state")), reviewWorkers: reviewChildren + own.reviewWorkers,
            reviewRuns: reviewChildren + inFlightReviewCount(), workerTasks: own.tasks };
        },
        buildShare: createBuildShareBook({ repo: target.repo, root: config.root, policy: policy.values.sweep.productBuildShare, log }),
        heapAdmissionHoldMode: heapHoldMode.mode,
        ...(heapHoldMode.error ? { heapAdmissionHoldModeError: heapHoldMode.error } : {}),
        // W1-T126: freshness was unwired, leaving Azure stale. Checked between iterations; running dispatches finish
        // (test/daemon-freshness-wiring.test.ts). Dirty checkouts can defer every refresh. It drains the escalation spool,
        // tags pending commits (W1-T14360) and carries the provider-readability watch (W1-T15495).
        checkFreshness: withProviderReadabilityWatch(testRunnerOnItsOwnCheckout(repoRoot)
          ? withPendingCommitTasks(daemonFreshnessReads(repoRoot, process.env, { loadedCodeSha: daemonLoadedCodeSha }).checkFreshness, asyncGit(repoRoot))
          : withEscalationSpoolDrain(withLiveEditLadders(withPendingCommitTasks(daemonFreshnessReads(repoRoot, process.env, { loadedCodeSha: daemonLoadedCodeSha }).checkFreshness, asyncGit(repoRoot)), { ...liveEditLadderWiring(config), ...freshnessRestartLadder(policy.values.freshnessRestart) }), spoolDrain ?? escalationSpoolDrainWiring(config)),
          async () => {
            const home = process.env.HOME ?? homedir();
            const close = deps.raiseEscalation ? undefined : (url: string, comment: string) => ghIssueGateway(target.owner, target.repo).closeWithComment?.(url, comment);
            await watchClaudeSignIn({ realHome: home, log, raise: raiseDuplicate, close, clock: clockFromMillisFn(deps.now) }); // W1-T19822: never throws
            await watchProviderReadability({ root: config.root, log, home, raise: (due) => raiseDuplicate(providerUnreadableEscalation(due)), close });
          },
          { clock: clockFromMillisFn(deps.now), onFault: (error) => log("provider.readability_watch_failed", { reason: String((error as Error)?.message ?? error).slice(0, 300) }) }),
        taskExpedite: catalogTaskExpedite(() => activePlanRef.current, currentOpsCatalog),
        taskEndsIncidents: catalogTaskEndsIncidents(() => activePlanRef.current, currentOpsCatalog),
        // W1-T10919: read main's tree directly; a config-only fetch need not reset the consumer checkout.
        readTerminalPreDispatchRefusalRevisions: () => terminalPreDispatchRefusalRevisions(join(config.root, "state"), () => runnerConfigDigest(targetCheckoutRoot, "origin/main")),
        categorizedRefusalRejoinFor: (id) => lastProj?.get(id)?.categorizedRefusalRejoin,
        // Reload the boot's origin/main plan; --plan stays fixed (impl-FZ, W1-T3554). The tree SHA skips unchanged shards, and
        // a dedicated target fetches its own origin/main (resolveReloadPlan).
        reloadPlan: flagValue(rest, "--plan") ? undefined : resolveReloadPlan(target, allowStale, log,
          { load: planReaders.reload }, { load: (path: string) => loadTargetPlanForReload(path, `${target.owner}/${target.repo}`) }),
        // Console UP NEXT markers (fb-1784988460437-9daa9b): kicks pass assertRunnable and "drain now" is honoured.
        // W1-T10615: only this target's kicks, each cleared by its exact marker.
        ...daemonKickPort(config.root, target),
        ...daemonDrainedQueueDeps({
          target, explicitPlan: flagValue(rest, "--plan") !== undefined, engineRoot: effectiveRepoRoot, root: config.root,
          checkout: targetCheckoutRoot, ledgerPath, gateway: fleetRatify, openRows: () => lastOpenRows,
          operatorUserIds: () => (config.serve?.operatorIdentity ?? operatorIdentityFromFile())?.operatorUserIds ?? [],
          expandGateway: (spawnExpand) => fleetRatifyGateway(repoRoot, join(config.root, "state", "logs"), ledgerPath, { spawn: spawnExpand }),
        }),
        // W1-T10799: only the CORE daemon owns a bounded native job for a managed target with no daemon of its own.
        ...(target.isSelf ? {
          ...daemonTargetJobPort(config.root, target),
          runTargetJob: createNativeTargetJobRunner({
            root: config.root, repoRoot: effectiveRepoRoot, log, nowMs: deps.now ?? Date.now,
            planPathFor: (owner, repo) => {
              const resolvedJob = resolveDaemonTarget({ selfOwner: self.owner, selfRepo: self.repo, repoRoot: effectiveRepoRoot, reposDir }, ["--repo", `${owner}/${repo}`]);
              return "error" in resolvedJob ? undefined : resolvedJob.target.planPath;
            },
            syncPlan: async (planPath, owner, repo) => {
              const repoDir = join(reposDir, repo);
              if (!existsSync(repoDir)) {
                mkdirSync(dirname(repoDir), { recursive: true });
                await ghTextAsync(["repo", "clone", `${owner}/${repo}`, repoDir], { timeout: 300_000 });
              }
              const synced = await syncPlanOrRefuseAsync(planPath, { allowStale: false, log, say: (msg: string) => writeSyncLine(2, `### rmd daemon — ${msg}`), quarantine: reportPlanQuarantine });
              return "error" in synced ? { error: String(synced.error) } : { plan: synced.plan };
            },
            project: (jobPlan, owner, repo) => targetRepositoryFor(owner, repo).project(jobPlan),
            repositoryDeps: (owner, repo) => targetRepositoryFor(owner, repo).governors,
            runTask: (taskId, job) => runTaskFn(taskId, {
              planPath: job.planPath, config, allowStale: false, pairedTrialHost: "daemon", owner: job.owner, githubFor: laneGithubFor, handOffAtPrOpen: true,
              planSnapshot: async () => ({ plan: job.plan, staleDispatch: false }),
              onRunCreated: job.onRunCreated,
              repositoryState: targetRepositoryFor(job.owner, job.repo),
              ...(gitCredentialSocket ? { gitCredentialSocketPath: gitCredentialSocket.socketPath } : {}),
            }),
            claimHeld: async (taskId, repo) => {
              try {
                return (await hostWorktreeGitAsync(join(reposDir, repo), ["ls-remote", "origin", dispatchClaimRef(taskId)])).trim() !== "";
              } catch (error) {
                // An unreachable remote is an unknown claim, which a job treats as held; it is never "free".
                void error; return undefined;
              }
            },
          }),
        } : {}),
        consumeDrainNow: () => consumeDrainNow(config.root),
        runChildAdoptable,
        loadedCodeSha: daemonLoadedCodeSha,
        // W1-T11327: watchdog restart-in-place. W1-T14545: off unless state/daemon-handoff.on exists.
        handoff: deps.handoff ?? createDaemonHandoff({ stateDir: join(config.root, "state"),
          activeDir: effectiveRepoRoot, activeSha: daemonLoadedCodeSha, daemonArgs: rest,
          // W1-T15431: a yield to a ready standby means a successor is running, and its boot pages the SRE lane.
          log: successorMarkingLog(srePage, log, join(config.root, "state")),
          prepareSlot: createSlotPreparer({ repoDir: effectiveRepoRoot, gensDir: daemonSlotsDir(join(config.root, "state")),
            log: (step, extra) => log(step.replace(/^serve\./, "daemon."), extra) }) }),
        takeRequestedHeapSnapshot: () => { takeRequestedHeapSnapshot({ stateDir: join(config.root, "state"), log }); },
        consumeRestartRequest: () => {
          const request = consumeRestartInPlace(config.root);
          return request && { ...request, ...(daemonLoadedCodeSha ? { codeSha: daemonLoadedCodeSha } : {}) };
        },
        // W1-T3989: the HTTP surface only writes markers; the CLI commands' own gates remain the authority.
        pendingPrActions: () => pendingPrActions(config.root),
        ...daemonImprovementActionDeps(join(config.root, "state"), fleetRatify),
        livenessPulse: true,
        ...(target.isSelf
          ? {
              // W1-T4111: the plan queue proposes its own duplicates and dead tasks for operator review.
              gardens: [
                // W1-T5361: the machine-filing judge is one of them, so its git work runs in a child too.
                ...REGISTERED_GARDEN_NAMES.map(offLoopGarden),
                // SRE lane (W1-T4385): the registry's primary by default (W1-T8232); RMD_SRE_LANE=0/1 overrides, state/SRE_LANE_OFF
                // pauses. It ledgers started/disabled.
                ...(await daemonSreLaneEnabled(config.root, repoRoot, log, {
                  escalate: (info) => escalateSreLaneUnresolved(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }, srePage.mayWrite),
                  clear: (info) => escalateSreLaneUnresolvedCleared(info, { owner: target.owner, repo: target.repo, ledgerPath, runId }, srePage.mayWrite),
                }, (paged) => { afterRelease.push({ resource: "sre_lane_page", settled: srePage.track(paged), handOff: srePage.handOff,
                  handOffPollMs: SUCCESSOR_PROOF_POLL_MS }); }) ? [
                  startBoundedDaemonSreLane(
                    (mergedLastDay) => daemonSreLaneInput({
                      stateDir: join(config.root, "state"),
                      root: repoRoot,
                      ledgerPath,
                      owner: self.owner,
                      repo: self.repo,
                      mergedLastDay: () => mergedLastDay,
                      log,
                      flowHistory: (sreLaneFlowHistory ??= createEscalationTriageHistoryReader({ slice: SRE_LANE_FLOW_SLICE })),
                      // W1-T20001: what an alarm that was filed before stands on, from both plans and main's history.
                      alarmTasks: (entry) => readAlarmTasks(entry, activePlanRef.current, currentOpsCatalog(), asyncGit(repoRoot, { maxBuffer: 1 << 26 })),
                      // W1-T4386: the allowlisted, reversible runbooks each incident meets first.
                      runbookPass: daemonSreRunbookPass(
                        sreRunbookCatalog(
                          {
                            ...daemonSreRunbookHost({ root: config.root, repoDir: repoRoot, owner: self.owner, repo: self.repo }),
                            // W1-T8241: release-non-worker-breaker reads this ledger and writes through releaseBreaker.
                            breakers: daemonBreakerRunbookHost({
                              ledgerPath,
                              owner: self.owner,
                              repo: self.repo,
                              closeIssue: (repo) => ghIssueGatewayAsync(self.owner, repo).closeWithComment,
                            }),
                          },
                          () => readRunbookReceipts(ledgerPath),
                        ),
                        ledgerPath,
                        self.owner,
                        self.repo,
                        log,
                        config.operatorGithubLogins,
                      ),
                    }),
                    () => mergedInLastDayAsync(repoRoot),
                    log,
                  ),
                ] : []),
              ],
            }
          // Operator 2026-11-01: a managed target runs its per-target gardens (the issue-revalidation garden, shadow).
          : { gardens: REGISTERED_GARDEN_NAMES.filter((name) => registeredGardenEnabled(name, false)).map(offLoopGarden) }),
        clearPrAction: (action, prNumber) => clearPrAction(config.root, action, prNumber),
        plainBackfill: {
          stateDir: join(config.root, "state"),
          readProposals: () => parseProposalRegistry(readFileIfExists(join(config.root, "state", "inbox-proposals.json"))),
          summarize: plainInboxWriter(config, log),
        },
        recommendationBackfill: {
          stateDir: join(config.root, "state"),
          readProposals: () => parseProposalRegistry(readFileIfExists(join(config.root, "state", "inbox-proposals.json"))),
          evidence: gitRecommendationEvidence((args) => hostWorktreeGitAsync(targetCheckoutRoot, args, { maxBuffer: 1 << 26 }), {
            planDir: relative(targetCheckoutRoot, resolveRepoLayout(targetCheckoutRoot).planDir),
            planMonolith: relative(targetCheckoutRoot, resolveRepoLayout(targetCheckoutRoot).planMonolith),
          }, { repository: `${target.owner}/${target.repo}`, checkoutRoot: targetCheckoutRoot }),
          summarize: inboxRecommendationWriter(config, log),
          readSeed: () => readFileIfExists(join(targetCheckoutRoot, RECOMMENDATION_SEED_PATH)),
        },
        changesSummary: (intervalMs) => {
          const { job, write } = dailyChangesSummary(config, repoRoot, `${target.owner}/${target.repo}`);
          return startChangesSummary(job, write, intervalMs);
        },
        fleetLane: retiringFleetLane(retirement, {
          stateDir: join(config.root, "state"),
          ledgerPath,
          mergedLastDay: () => mergedInLastDayAsync(repoRoot),
          approve: (proposalId) => void fleetRatify.approve(proposalId),
          approveEach: (proposalIds) => void fleetRatify.approveEach?.(proposalIds),
          escalateReplayStranded: (stranded) => escalateReplayStranded(stranded, { owner: target.owner, repo: target.repo, ledgerPath, runId }),
          handoffInFlight: (proposalId) => fleetRatify.inFlight(proposalId),
          sameFinding: fleetLaneSamenessJudge(config, log),
          originMainSha: async () => (await hostWorktreeGitAsync(repoRoot, ["rev-parse", "origin/main"])).trim(),
        }),
        inboxResponder: createDaemonInboxResponder({ root: config.root, ledgerPath, scope: { repository: `${target.owner}/${target.repo}` },
          ratify: fleetRatify, decide: inboxThreadDecider(config, log), log }),
        runPrAction: async (request) => {
          const args = [String(request.prNumber), "--repo", target.repo];
          const exitCode = request.action === "fix"
            ? await (deps.fixCommand ?? fixCommand)([...args, "--requested"])
            : await (deps.reviewCommand ?? reviewCommand)(String(request.prNumber), ["--repo", target.repo]);
          return exitCode === 0
            ? { outcome: "completed", detail: `${request.action} command accepted PR #${request.prNumber}` }
            : { outcome: "refused", detail: `${request.action} command refused PR #${request.prNumber} (exit ${exitCode})` };
        },
        // W1-T2568: interrupt only top-level poll waits; a shared interruptible clock could consume a wake unreconciled.
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        sleepUntilSweepWake: githubEventWake.sleep,
        // W1-T18328; W1-T18721, W1-T19205: a head whose merge with main just passed its check, or that the risk judge let go, takes the same lane.
        watchPostedPasses: (onPass) => { const posted = watchPostedPasses(config.root, onPass, log), unwatch = watchMergedHeadPasses(onPass), goAheads = watchRiskGoAheads(ledgerPath, onPass); return () => { posted.close(); unwatch(); goAheads(); }; },
        acknowledgeSweepWake: () => {
          // W1-T14893: the refill reader sees each wake the full sweep consumes.
          refillReader?.observeWake(readSweepWakeMarker(wakeMarkerPath));
          githubEventWake.acknowledge();
        },
        // Real clock for the time-aware headroom ceiling (HeadroomPolicy); explicit although it is the default.
        now: () => new Date(),
        // Full PR reconciler every poll (#111/#113/#123, W1-T77), boot's temp policy (W1-T320), and a shared-pacer board
        // gateway by leaving github undefined (W1-T468).
        sweep: buildSweepHook(
          target.owner,
          target.repo,
          config,
          ledgerPath,
          runId,
          NO_BOOT_PLAN,
          log,
          policy.values.sweep.tmpMaxAgeMs,
          undefined,
          createGhCallPacer(),
          // W1-T943: quiet threshold from policy `workerStall` (see runWorkerStallDetectorRung).
          policy.values.workerStall,
          mainHealthRung,
          boardSnapshotFor(target.owner, target.repo),
          reviewerCodeRecovery,
          // W1-T3585: full and light sweeps share one projection.
          resequenceMergedResolver(() => lastReviewProjection),
          undefined,
          targetCheckoutRoot,
          () => activePlanRef.current,
          // W1-T4471: owner-reply reader. W1-T14998: reads where escalations are filed, else the code repo's legacy issues.
          (function () {
            const repositories = escalationIssueRepositories(target.owner, target.repo);
            const [answerOwner, answerRepo] = repositories[0]!.split("/");
            return ghEscalationAnswerGateway(answerOwner!, answerRepo!, undefined, config.operatorGithubLogins,
              config.contributorAdmission === undefined ? undefined : { settings: config.contributorAdmission },
              `${target.owner}/${target.repo}`, repositories.slice(1));
          })(),
          gitCredentialSocket?.socketPath,
          fullPassTickRead({ published: () => tickReadGeneration, read: readTick, publicPlan: () => activePlanRef.current,
            ops: currentOpsCatalog, previous: () => lastReviewProjection, stamp: servedTickRead, log }),
          target.isSelf ? { root: repoRoot, inboxRoot: config.root, feedbackLand: {} } : undefined,
        ),
        // W1-T254 (#707): light sweep re-posts an absent review while `runOne` runs; fix/close/arm/escalate stay serial.
        sweepLight: buildSweepLightHook(
          target.owner,
          target.repo,
          config,
          ledgerPath,
          runId,
          NO_BOOT_PLAN,
          log,
          reviewerCodeRecovery,
          // W1-T3585 — the same projection accessor as the full sweep.
          resequenceMergedResolver(() => lastReviewProjection),
          undefined,
          () => activePlanRef.current,
          // A run in flight starves the full sweep, so the light pass also watches main.
          mainHealthRung,
          { openPrViews: servedOpenPrViews(() => freshReadGeneration(tickReadGeneration,
              { consumer: "sweep_light", clock: tickReadClock }), () => tickReadStartedAtMs),
            sweepWallClockBoundMs: opts.sweepWallClockBoundMs },
        ),
        // W1-T7734: idle sleep runs the light pass while review demand waits (in-process memo).
        readIdleReviewDemand: () => readIdleLightCadence(systemClock.now()),
        readReviewMedianMs: readObservedReviewMedianMs,
        // W1-T117/W1-T356: per-poll half of the boot's orphan sweep.
        sweepOrphans,
        // W1-T16426: the operator's alert-poll switch, read from the loaded policy at start.
        alertPollEnabled: policy.values.alertPoll.enabled,
        repositoryMaintenanceRunning: () => repositoryMaintenanceRunning(),
        maintenanceRetryDueAtMs: () => maintenanceRetryDueAt(config.root, policy.values.objectReap),
        repositoryMaintenance: (context) => runRepositoryMaintenanceRung(config, log, context, policy.values.objectReap),
        // W1-T530: per-poll feedback-landing sweep, off the loop (W1-T5620).
        answerLogRequests,
        sweepFeedbackLanding: target.isSelf ? sweepFeedbackLandingRung : undefined,
        // RETRO CADENCE (W1-T160), self-target only: the retro writes this repo. Its exit code is ignored; it ledgers itself.
        checkRetroTrigger: retroHooks?.checkRetroTrigger,
        // Wrapped so this boot's `log` reaches the subprocess adapter.
        runRetroTrigger: retroHooks ? (decision) => retroHooks.runRetroTrigger(decision, log) : undefined,
        // AUTO-TRIAGE (impl-DJ, impl-DM): default off in policy; this only makes the switch reachable.
        checkAutoTriage: autoTriageHooks?.checkAutoTriage,
        runAutoTriage: autoTriageHooks ? retirement.refuse("auto_triage", autoTriageHooks.runAutoTriage) : undefined,
        // W1-T1040: daily GitHub posture drift check against state/github-posture.json; never gates dispatch.
        checkGithubPosture: githubPostureHooks ? buildCoverageNightlyDaemonHook({
          ledgerPath, ...self, next: githubPostureHooks.checkGithubPosture,
        }) : undefined,
        // MEASUREMENT CADENCE (W1-T1259): on by policy; writes nothing unless `escalate` is opted in.
        checkMeasurementCadence: measurementCadenceHooks?.checkMeasurementCadence,
        runMeasurementCadence: measurementCadenceHooks?.runMeasurementCadence,
        measurementCadenceChild,
        // DIGEST CADENCE (W1-T2277): on by policy; a digest spends and writes nothing (Law 5).
        checkDigestCadence: digestCadenceHooks?.checkDigestCadence,
        runDigestCadence: digestCadenceHooks?.runDigestCadence,
        // W1-T3368: the production edge the feature omitted; undefined lets the corpus grow until union reads OOM the fleet.
        checkLedgerCompaction: ledgerCompactionHooks?.checkLedgerCompaction,
        runLedgerCompaction: ledgerCompactionHooks?.runLedgerCompaction,
        checkBenchmarkCohort: benchmarkCohortHooks.checkBenchmarkCohort,
        runBenchmarkCohortPass: benchmarkCohortHooks.runBenchmarkCohortPass,
        checkIntakeRungs: intakeRungHooks?.checkIntakeRungs,
        runIntakeRung: intakeRungHooks?.runIntakeRung,
        // BOARD REVIEW (W1-T2304): on by policy; writes a report and registry proposals, files no task (§12 rule 27, W1-T2456).
        checkBoardReview: boardReviewHooks?.checkBoardReview,
        runBoardReview: boardReviewHooks?.runBoardReview,
        prefetchBoardReview: boardReviewHooks?.prefetchBoardReview,
        checkWipeTestCadence,
        wipeTestCadenceChild,
        // CI LEARNING (W1-T2972): default off in policy, since it drafts records.
        checkCiLearningCadence: ciLearningHooks?.checkCiLearningCadence,
        runCiLearningCadence: ciLearningHooks?.runCiLearningCadence,
        // W1-T1019: both halves of W1-T300's in-flight guard, matching `TRIAGE-<feedbackId>` (taskIdFromRunBranch).
        isFeedbackOpenPr: (feedbackId) => {
          const wantTaskId = `TRIAGE-${feedbackId}`;
          const hit = (openHeadBranchesForBreaker() ?? [])
            .filter((pr) => pr.state.toUpperCase() === "OPEN" && taskIdFromRunBranch(pr.headRefName) === wantTaskId)
            .sort((a, b) => b.number - a.number)[0];
          return hit?.number;
        },
        // Same live re-read as `readLiveState`, so a merged cached OPEN cannot park feedback forever (W1-T177).
        readFeedbackLiveState: (_feedbackId, prNumber) => ghLiveStateByNumber(target.owner, target.repo, prNumber),
        readFeedbackStatusOnMain: (feedbackId) => feedbackStatusOnMain(repoRoot, feedbackId),
        // A downstream blocker opens an issue naming dependents (W1-T46, W1-T8), after the residual judge (W1-T3401).
        // An error, timeout or unparseable verdict fails open to deliver.
        escalateBlock: async ({ task, result, dependents }) => {
          await escalateWithJudge(
            {
              class: "BLOCKED",
              taskId: task.id,
              runId,
              summary: `${task.id} blocked (${result.verdict}) — ${dependents.length} task(s) transitively need it`,
              detail:
                `W1-T46 block-reasoning: ${task.id} did not merge (${result.verdict}` +
                `${result.prUrl ? `, ${result.prUrl}` : ""}). Real downstream work transitively depends on it ` +
                `(${dependents.join(", ")}), so the daemon halted rather than continue into the gap.`,
              options: [
                {
                  label: "fix and resume",
                  detail: `Resolve ${task.id}'s block (\`rmd fix\` or a manual patch), then \`rmd daemon\`/\`rmd drain\` to continue.`,
                },
                {
                  label: "unblock the dependents",
                  detail: `If ${task.id} is not a real prerequisite for ${dependents.join(", ")}, edit plan/tasks.yaml's depends_on and resume.`,
                },
              ],
              recommendation: "fix and resume",
            },
            {
              issues: ghIssueGatewayAsync(target.owner, target.repo),
              ledgerPath,
              runId,
              judge:
                deps.escalationJudge ??
                realEscalationJudge({
                  mounts: loadMounts(mountsPath(effectiveRepoRoot)),
                  cwd: effectiveRepoRoot,
                  settingsFile: join(effectiveRepoRoot, "settings", "worker.json"),
                }),
            },
          );
        },
        log,
      },
      opts,
    );
    // W1-T19108: a run that ends for good has no successor to redo its open pass, and the cleanup below closes the read plane
    // under it. A restart has decided on its own which pass it waits for.
    if (summary.stopReason === "max_reached" || summary.stopReason === "blocked" || summary.stopReason === "error")
      await openPasses.settled(opts.sweepWallClockBoundMs ?? DEFAULT_SWEEP_WALL_CLOCK_BOUND_MS);
    writeSyncLine(1, "\n" + renderDaemonSummary(summary));
    // daemonExitCode: zero for clean stops, nonzero for holds or errors (Rule 18, W1-T12b); environmental errors spare
    // the container crash budget (W1-T2546).
    const exitCode = daemonExitCodeForSummary(summary);
    // W1-T15431: launchd restarts its own job's restart exit, so that successor's boot pages the SRE lane.
    if (restartSuccessorProven(exitCode, launchdJob)) srePage.successorFollows();
    return exitCode;
  } finally {
    // W1-T15427: a loop that ended beside a running signal drain leaves the lock to that drain's exit (onSignal).
    if (signalExit) await signalExit;
    await closeDaemonCleanup(cleanup, log, clockFromMillisFn(deps.now), afterRelease, retirement.retire);
  }
  } finally {
    archivedLifetime.history?.close?.();
    if (!readPlaneStopped) {
      await stopReadPlane().catch((error: unknown) => log("daemon.cleanup_failed", { resource: "read_plane", error: String(error) }));
    }
  }
}

/** Closes resources in reverse, releasing the drain lock last. W1-T14762: one daemon.exit_cleanup row times every
 *  close before that release, after a 67s hand-over (11-24) that no row explained. */
export async function closeDaemonCleanup(
  cleanup: Array<{ resource: string; close: () => void | Promise<void> }>,
  log: (step: string, extra?: Record<string, unknown>) => void,
  clock: Pick<Clock, "now">,
  /** W1-T14873: work the exit still finishes, but only after the drain lock is released, so no successor waits on it. */
  afterRelease: AfterReleaseWork[] = [],
  /** W1-T14916: called once every resource, the drain lock last, is released, before the after-release work settles. */
  onReleased?: () => void,
): Promise<void> {
  const ordered = [...cleanup].reverse();
  const closesMs: Record<string, number> = {};
  const startMs = clock.now();
  let releasedInStep = false;
  for (const [index, { resource, close }] of ordered.entries()) {
    if (index === ordered.length - 1) {
      try {
        log("daemon.exit_cleanup", { ...closesMs, total_ms: clock.now() - startMs, released_last: resource });
      } catch {
        // A timing row that cannot be written never holds the last release.
      }
    }
    const closeStartMs = clock.now();
    try {
      const closing = close();
      // A synchronous last release (the drain lock) marks retirement in the same step: no microtask sits between them.
      if (index === ordered.length - 1 && !(closing instanceof Promise)) { releasedInStep = true; onReleased?.(); }
      await closing;
    } catch (error) {
      try {
        log("daemon.cleanup_failed", { resource, error: String(error) });
        if (resource === "git_credential_socket") log(LEDGER_REQUEST_STEP, {
          host: "github.com", decision: "refuse", status: "error", reason: `git credential socket did not close: ${String(error)}`,
        });
      } catch (logError) {
        // A failed ledger cannot replace the boot/loop error or skip sibling releases.
        console.error("daemon cleanup reporting failed", { resource, error: String(error), reason: String(logError) });
      }
    }
    const key = `${resource}_ms`;
    closesMs[key] = (closesMs[key] ?? 0) + clock.now() - closeStartMs;
  }
  if (!releasedInStep) onReleased?.();
  if (afterRelease.length === 0) return;
  const afterMs: Record<string, number | boolean> = {};
  const afterStartMs = clock.now();
  for (const { resource, settled, handOff, handOffPollMs } of afterRelease) {
    // W1-T15431: work still in a phase a successor repeats is handed off, never waited on; its row says so.
    if (handOff?.() === true) { afterMs[`${resource}_handed_off`] = true; continue; }
    const settleStartMs = clock.now();
    let done = false;
    const waited = settled.then(() => "settled" as const, (error: unknown) => {
      console.error("daemon after-release work failed", { resource, error: String(error) });
      return "settled" as const;
    }).finally(() => { done = true; });
    const handedOff = handOff === undefined || handOffPollMs === undefined ? undefined : (async () => {
      while (!done) {
        await new Promise((resolve) => setTimeout(resolve, handOffPollMs));
        if (!done && handOff()) return "handed_off" as const;
      }
      return "settled" as const;
    })();
    const outcome = await (handedOff === undefined ? waited : Promise.race([waited, handedOff]));
    if (outcome === "handed_off") { afterMs[`${resource}_handed_off`] = true; continue; }
    afterMs[`${resource}_ms`] = clock.now() - settleStartMs;
  }
  try {
    log("daemon.exit_after_release", { ...afterMs, total_ms: clock.now() - afterStartMs });
  } catch (error) {
    // A timing row that cannot be written changes nothing: the lock is already released.
    console.error("daemon after-release reporting failed", { error: String(error) });
  }
}

/**
 * W1-T15431: proof a successor will page the SRE lane, so an exit may leave a still-reading page to it.
 * A yield (`daemon.handoff_yielded`) proves nothing: the standby can still fail its post-lock sync, so its proof is the
 * {@link standbySyncedPath} marker. A restart exit (75) is proven only under launchd (`KeepAlive`, src/lib/launchd.ts);
 * the container supervisor's retry budget is unreadable, so there the exit waits.
 */
export const SUCCESSOR_PROOF_STEP = "daemon.handoff_yielded" as const;
/** How often a waiting exit re-reads its successor proof (the standby's sync marker). */
export const SUCCESSOR_PROOF_POLL_MS = 1_000;
/** This process's parent at module load: launchd (pid 1) for launchd's own job, the spawning daemon for a standby. */
const BOOT_PPID = process.ppid;
export function successorProvenBy(step: string): boolean {
  return step === SUCCESSOR_PROOF_STEP;
}

/** The marker a promoted standby writes once its post-lock plan sync succeeded. */
export const standbySyncedPath = (stateDir: string, runId: string): string => join(standbyDir(stateDir), `${runId}.synced`);

/** The restart exit code launchd's KeepAlive restarts (stale code or heap pressure). */
export const RESTART_EXIT_CODE = 75;

/** True only for launchd's own daemon job: a spawned standby inherits XPC_SERVICE_NAME but not the parent. */
export function isLaunchdDaemonJob(env: NodeJS.ProcessEnv, bootPpid: number): boolean {
  return env.XPC_SERVICE_NAME === DAEMON_LABEL && bootPpid === 1;
}

/** Whether a successor is proven to follow this exit code: a restart exit of launchd's own daemon job. */
export function restartSuccessorProven(code: number, launchdJob: boolean): boolean {
  return launchdJob && code === RESTART_EXIT_CODE;
}

/** W1-T15431: daemonCommand's handoff logger: a yield registers the standby's sync marker as proof, then logs. */
export function successorMarkingLog(
  page: { successorWhen: (proven: () => boolean) => void },
  log: (step: string, extra?: Record<string, unknown>) => void,
  stateDir: string,
): (step: string, extra?: Record<string, unknown>) => void {
  return (step, extra) => {
    const runId = extra?.standby_run_id;
    if (successorProvenBy(step) && typeof runId === "string") page.successorWhen(() => existsSync(standbySyncedPath(stateDir, runId)));
    log(step, extra);
  };
}

/** W1-T14873 / W1-T15431: work an exit finishes after the drain lock is released. */
export interface AfterReleaseWork {
  resource: string;
  settled: Promise<void>;
  /** True when the work is still in a phase its successor repeats: the exit then stops waiting for it. */
  handOff?: () => boolean;
  /** W1-T15431: `handOff` is re-asked at this interval, so a successor proven after the exit began still takes over. */
  handOffPollMs?: number;
}

/** W1-T15431: hands a still-reading SRE page to a proven successor, which repeats the read; otherwise awaits it,
 *  including any write, so no issue is left half done (11-30 delayed exits). */
export function sreLanePageHandoff(): {
  mayWrite: () => boolean;
  handOff: () => boolean;
  track: (paged: Promise<void>) => Promise<void>;
  successorFollows: () => void;
  /** A successor proven only later: the page may be handed off once `proven` reads true. */
  successorWhen: (proven: () => boolean) => void;
} {
  let phase: "reading" | "writing" | "settled" | "handed_off" = "reading";
  // Only an exit a successor is proven to follow may leave the page to it.
  let successor = false;
  let provers: Array<() => boolean> = [];
  const follows = (): boolean => {
    if (!successor) {
      successor = provers.some((proven) => {
        try { return proven(); } catch {
          // A prover that throws has proven nothing: the page stays on this run, the fail-closed default.
          return false;
        }
      });
    }
    return successor;
  };
  return {
    successorFollows: () => { successor = true; },
    successorWhen: (proven) => { provers = [...provers, proven]; },
    mayWrite: () => {
      if (phase === "handed_off") return false;
      phase = "writing";
      return true;
    },
    handOff: () => {
      if (phase !== "reading" || !follows()) return false;
      phase = "handed_off";
      return true;
    },
    track: (paged) => paged.finally(() => { if (phase !== "handed_off") phase = "settled"; }),
  };
}

/** W1-T14916: once a retiring daemon releases its drain lock, the successor owns the sweeps and their workers. */
export interface DaemonRetirement {
  /** Marks this process retired; called once the drain lock is released. */
  retire: () => void;
  retired: () => boolean;
  /** Wraps a hook that starts a sweep pass or spawns a worker: once retired it starts nothing and says so. */
  refuse: <A extends unknown[], R>(hook: string, start: (...args: A) => R) => (...args: A) => Promise<Awaited<R> | undefined>;
  /** False once retired, ledgering the refusal; a running pass asks at each start, so it adds no workers. */
  allows: (hook: string) => boolean;
  /** A latched light pass asks `admit` before each review or fix; retired answers no. An unlatched pass gets no
   *  `admit`, because one also keeps closed refills closed. */
  lightPassScope: <S extends LightPassScope | undefined>(scope: S) => S;
  /** The worker admission hold: once retired, a STOP hold, so a pass still running admits no fix or review worker. */
  admissionHold: <H>(fallback: () => H | undefined) => H | FleetControlHold | undefined;
  /** Runs work in this retirement's spawn scope: once retired, its spawnWorker calls return not-started (worker.ts). */
  inSpawnScope: <T>(run: () => T) => T;
}

/** W1-T19108: the full passes the loop started and that still read, so the command can wait for them after the loop returns. */
export function trackOpenSweepPasses() {
  const open = new Map<Promise<unknown>, number | undefined>();
  return {
    track: <A extends [gate?: ReviewAdmissionGate], R>(sweep: (...args: A) => R) => (...args: A): R => {
      const pass = sweep(...args);
      const settled: Promise<unknown> = Promise.resolve(pass).then(() => undefined, () => undefined).finally(() => { open.delete(settled); });
      open.set(settled, args[0]?.boundMs);
      return pass;
    },
    /** Resolves once every open pass has settled, or at the longest bound an open pass runs under. */
    settled: async (fallbackMs: number): Promise<void> => {
      if (open.size === 0) return;
      const boundMs = Math.min(2 ** 31 - 1, Math.max(...[...open.values()].map((bound) => bound ?? fallbackMs)));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.all(open.keys()), new Promise<void>((resolve) => { timer = setTimeout(resolve, boundMs); })]);
      } finally { clearTimeout(timer); }
    },
  };
}

const RETIRED_DETAIL = "drain lock released; the successor owns this work";

/** W1-T14916: the whole daemon run is one spawn scope, so the wake and timers inherit its retirement. */
export function inDaemonSpawnScope<T>(run: () => T): T {
  return currentWorkerSpawnScope() === undefined ? runInWorkerSpawnScope({}, run) : run();
}

export function createDaemonRetirement(log: (step: string, extra?: Record<string, unknown>) => void): DaemonRetirement {
  let retired = false;
  const spawnScope: WorkerSpawnScope = currentWorkerSpawnScope() ?? {};
  const allows = (hook: string): boolean => {
    if (!retired) return true;
    log("daemon.retired_start_refused", { hook, reason: RETIRED_DETAIL });
    return false;
  };
  return {
    retire: () => { retired = true; spawnScope.retiredBy ??= RETIRED_DETAIL; },
    inSpawnScope: (run) => runInWorkerSpawnScope(spawnScope, run),
    retired: () => retired,
    allows,
    lightPassScope: <S extends LightPassScope | undefined>(scope: S): S => {
      const admit = scope?.admit;
      if (!scope || !admit) return scope;
      const retiring = (...args: Parameters<RestartAdmission>): boolean => allows("light_pass_admission") && admit(...args);
      Object.defineProperty(retiring, "heldBy", { get: () => (retired ? `retired: ${RETIRED_DETAIL}` : admit.heldBy) });
      if (admit.recycleWait) Object.defineProperty(retiring, "recycleWait", { value: true });
      if (admit.decided) Object.defineProperty(retiring, "decided", { value: true });
      return { ...scope, admit: retiring as RestartAdmission };
    },
    admissionHold: (fallback) => (retired ? { control: "STOP", detail: `retired: ${RETIRED_DETAIL}` } : fallback()),
    refuse: <A extends unknown[], R>(hook: string, start: (...args: A) => R) => async (...args: A): Promise<Awaited<R> | undefined> => {
      if (!allows(hook)) return undefined;
      return await start(...args);
    },
  };
}

/** W1-T14916: a pass settling after the release must not have its kick spawn a CI judge worker. */
export function retiringCiJudgeKick(retirement: Pick<DaemonRetirement, "allows">, kick: () => unknown): () => unknown {
  return () => (retirement.allows("ci_judge_kick") ? kick() : undefined);
}

/** W1-T14916: a retired pass finds no filing room and its hand-off is refused, so the successor files each finding once
 *  (the unrecorded pending hand-off frees it). */
export function retiringFleetLane(retirement: Pick<DaemonRetirement, "allows">,
  deps: FleetLaneDeps<number | Promise<number>>): FleetLaneDeps<number | Promise<number>> {
  return {
    ...deps,
    mergedLastDay: async () => {
      const merged = await deps.mergedLastDay();
      return retirement.allows("fleet_lane_file") ? merged : 0;
    },
    approve: (proposalId: string) => { if (retirement.allows("fleet_lane_file")) deps.approve(proposalId); },
    ...(deps.approveEach ? { approveEach: (proposalIds: readonly string[]) => { if (retirement.allows("fleet_lane_file")) deps.approveEach!(proposalIds); } } : {}),
  };
}

/** The daemon sends the same atomic budget to its read worker in the existing worker input. */
export function daemonInstallationBudgetWorkerInput(): InstallationBudgetThreadInput | undefined {
  return githubInstallationBudget().threadInput();
}

export { daemonInstallationRegistry };

/** W1-T12553 — give this daemon its share of the GitHub App installation; the row says why when there is none. */
export function startDaemonInstallationBudget(
  readRegistry: () => ReturnType<typeof daemonInstallationRegistry>,
  env: NodeJS.ProcessEnv,
  log: (step: string, extra?: Record<string, unknown>) => void,
  clock: Clock = systemClock,
  targetRepo?: string,
  maxWaitMs?: number,
): void {
  startProcessInstallationBudget({ role: "daemon", readRegistry, env, log, clock, targetRepo, maxWaitMs });
}
