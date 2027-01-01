/**
 * W1-T5689 — no NEW daemon-loop path reaches a synchronous spawn.
 *
 * A synchronous `execFileSync`/`spawnSync`/`execSync` (or the sync `ghExec`/`ghJson`, or a blocking
 * `Atomics.wait` sleep) called anywhere on the daemon loop's reach freezes the event loop for as long as
 * the child runs. Every stall so far (the 51 min of 2026-10-04, the 54 min review hang of 2026-10-03) was
 * fixed ONE SITE AT A TIME after it was measured live; test/gh-transport-census asks where `gh` is spawned,
 * not whether the loop can reach it. This census refuses the NEXT reachable site before it ships.
 *
 * Population: every top-level function (declaration, arrow const or, since W1-T9660, object-literal const) whose
 * code-only body (strings and comments blanked) calls a synchronous spawn primitive. Reach: the name-based fixed point of test/no-daemon-loop-path-builds-the-
 * unbatched-gateway, seeded from `daemonCommand` (its DaemonDeps literal and the hook builders). Baseline:
 * SYNC_SPAWN_LOOP_BASELINE, {functionName: count} recorded at build time. The census is EXACT, like the
 * hardened-leaf census: a reachable name ABSENT from the table or a count ABOVE its row fails, and so does a
 * count BELOW its row — a converter lowers that row (or deletes it at 0) in the same PR, so the table never
 * holds slack a later regression could silently refill (operator ruling 2026-10-10).
 */
// @source-text-subject: src/**/*.ts — the claim is a property of EVERY function the loop can reach,
// including paths no single execution drives; the same shape as test/gh-transport-census.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { parkedVerifyHumanCandidateTasks } from "#src/lib/measurement-cadence.js";
import { loadPlan, type Task } from "#src/lib/plan.js";
import { readMergeCreditedTaskIdsAsync } from "#src/lib/status.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { namesIn } from "#test/helpers/daemon-loop-walk.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

import { codeOnly, factoryNames, loopCensusFunctions, loopReachable, MODULE_LOAD, splitObjectLiteral, topLevelFunctions, type Fn } from "./helpers/daemon-loop-walk.js";

/** Loop-reachable functions that still call a synchronous spawn primitive or hand one over as a value,
 *  with the count recorded at build time (2026-10-10, f49ee17d3; re-recorded the same day on e91d490f1
 *  when the handed-over form began to count). A new name, or a count above its row, fails the census;
 *  so does a count BELOW its row: converting a site lowers its row here (or deletes it at 0) in the same PR. */
const SYNC_SPAWN_LOOP_BASELINE: Readonly<Record<string, number>> = {
  applyGhReadCadence: 1,
  assertOpenWeightToolBoundary: 1,
  assertWorkerEgressEnforcerVersion: 1,
  authorBaseRef: 1,
  blobShaAtRef: 1,
  blockingSleep: 1,
  buildBatchedGithub: 1,
  buildCommitTrailerIndex: 1,
  buildProofAmendmentWritePorts: 2,
  buildRegisteredGarden: 3,
  buildSweepEffects: 2, // W1-T7747: the JSON seam default and one reader handed to a sync callee; no direct gh call.
  changeView: 1,
  changedShardProofs: 2,
  checkCliFreshness: 1,
  checkProofAtAuthorTime: 1,
  ciLearningTaskIdMinter: 1,
  codeScanningJudgeDeps: 1,
  createGhCallPacer: 1,
  createHeadRehomePorts: 1,
  createTickReadProducer: 1,
  creditEvidenceRootFor: 1,
  currentBranch: 1,
  daemonCommand: 4,
  daemonSreRunbookHost: 3,
  defaultAdoptionShipDate: 1,
  defaultBinaryPinDeps: 1,
  defaultBlockingSleepSync: 1,
  defaultBranchIsLiveUpstream: 1,
  defaultCanExecute: 1,
  defaultCiAnnotationFetch: 1,
  defaultCiJobLogFetch: 1,
  defaultCountBehind: 1,
  defaultCoverageArtifactGhBuffer: 1,
  defaultCoverageArtifactGhJson: 1,
  defaultDepReviewPrMutations: 2,
  defaultDirtyFleetRebaseGit: 1,
  defaultEmailSpawn: 1,
  defaultExec: 2,
  defaultExecutor: 1,
  defaultGetProcessStartTime: 1,
  defaultGh: 1,
  defaultGhExec: 2,
  defaultGit: 4,
  defaultGitCapture: 1,
  defaultInstallDependencies: 1,
  defaultIsInUse: 1,
  defaultLaneListGit: 1,
  defaultListCandidates: 1,
  defaultListProcesses: 1,
  defaultMeasurementCadenceGitLog: 2,
  defaultMergeEvidenceLog: 2,
  defaultPlanRepairGit: 1,
  defaultPreflightSpawn: 1,
  defaultProbeLiveGitProcess: 1,
  defaultProofRunner: 1,
  defaultPsGroupListing: 1,
  defaultPushExec: 2,
  defaultReadMarkers: 1,
  defaultReadRemoteHead: 1,
  defaultReconGhExec: 1,
  defaultRegistryLockSleep: 1,
  defaultRetroDiffText: 1,
  defaultRetroFetchBody: 1,
  defaultRevListCanonicalBehind: 1,
  defaultRunInstall: 1,
  defaultSecurityRunner: 1,
  defaultSizeBytes: 1,
  defaultSleepSyncMs: 1,
  defaultSweepGhRun: 1,
  defaultSynthesizeGhExec: 1,
  defaultSynthesizeGitExec: 1,
  defaultThrottleProbeRun: 1,
  defaultUpstreamGh: 1,
  defaultUpstreamGit: 1,
  defaultWhich: 1,
  defuseCandidates: 1,
  depReviewCommand: 3,
  discoverLiveLedgerRoot: 1,
  dispatchClaimReserverFor: 1,
  draftProposalBatch: 1,
  ensureDeps: 1,
  ensureInstallFresh: 1,
  ensureTaskTrailer: 2,
  ensureWorktreeConfigEnabled: 2,
  execGhPrReview: 1,
  execWhitelistedProof: 1,
  executeWorktreeRemoval: 1,
  extractReviewFindings: 1,
  fetchMergedCoverageArtifact: 4,
  fetchNewestPrReview: 1,
  fetchPrBodyViaGh: 1,
  fetchPrLifecycle: 1,
  fileLine: 1,
  filingRef: 1,
  fixCommand: 1,
  fixRebaseMergeFactsFromRest: 2,
  fixRungCiFailures: 1,
  ghAlertGateway: 1,
  ghEscalationAnswerGateway: 1,
  ghExec: 4,
  ghExecFile: 4,
  ghIssueGateway: 1,
  ghIssueListGateway: 1,
  ghJson: 2,
  ghLiveHead: 1,
  ghLiveState: 1,
  ghLiveStateByNumber: 1,
  ghPrHeadGateway: 1,
  ghPrMergeSquash: 1,
  ghPrView: 1,
  ghUpdateBranch: 2,
  git: 1,
  githubRepoOfCheckout: 1,
  gitFailureReason: 1,
  gitGrepAnchorTrue: 1,
  grepFilesContaining: 1,
  grepProofHeldAt: 1,
  grepProofHolds: 1,
  handedOffHeadRiskJudge: 1,
  hostWorktreeGit: 1,
  installPinnedChromium: 1,
  interpolatedTitleFiles: 1,
  isPrMergedNow: 1,
  ladderGardenSpec: 1,
  listRegisteredWorktrees: 1,
  localBranchExists: 1,
  localMergeSpawn: 1,
  main: 5,
  mainRecords: 1,
  mainTrailerTaskIds: 1,
  manifestLastCommitMs: 1,
  mergeBaseFor: 1,
  mergeDirectViaRest: 1,
  mergeShaNow: 1,
  mergedTriageSubjects: 1,
  openPrFileScopes: 1,
  openPrMintTexts: 1,
  originUrlAtCut: 1,
  pinnedConfigValue: 1,
  planSafetyGitSync: 1,
  postReviewPending: 1,
  prepareDefuseTaskIds: 1,
  // W1-T9553 (operator yes, 2026-10-25): its sync ghExec runs in the evidence-coverage pass, which the daemon spawns
  // as an off-loop child; only the test-only gardenPassesInProcess seam reaches it by name.
  prepareEvidenceRecordContext: 1,
  probeProofSandbox: 1,
  productionGardenerOverseerPorts: 1,
  productionMachineFilingJudgePorts: 1,
  productionOpportunityOutcomePorts: 1,
  projectionGithub: 1,
  proofLandingCommit: 1,
  proofRepairRoundRefusalInWorktree: 1,
  pruneStaleRuns: 3,
  publishAbandonedFixOwnerAhead: 1,
  readAffectedListings: 1,
  readCheckoutDepth: 2,
  readCiFrictionHandFixes: 2,
  readCiFrictionPlanState: 1,
  readCodeScanningAlerts: 1,
  readHeadShaRest: 2,
  readLadderPlan: 1,
  readLocalOriginRefHead: 1,
  readMainHistory: 1,
  readMergeSubjectsByPr: 1,
  readMergedPathsByPr: 1,
  readMutationVerdictZip: 1,
  readTaskPrecondition: 1,
  readyDraftViaGh: 1,
  realArmDeps: 7, // +1 2026-10-11: the closing-reference guard reads the PR body before a sync arm (ghJson handed over); +1 W1-T9536: the sync own-files compare reader (realArmDepsAsync overrides it)
  realDeployDeps: 1,
  realReviewWorktree: 1,
  realSharedPauseGitDeps: 1,
  reapBranchesSteps: 1,
  referencesOutside: 1,
  refreshKnowledgeAssertions: 2,
  refreshProofToolchain: 1,
  registeredFixWorktreeOwner: 1,
  remotePlanCeilingOnRef: 1,
  renumberPlanPrIds: 1,
  repairPrMetadata: 2,
  requeueActionsJobOutcome: 1,
  reservationBaselineIds: 1,
  reservationPolicyCurrency: 1,
  resolveClaudeBin: 1,
  resolveCodexBin: 1,
  resolveCommitAssignment: 1,
  resolveMergeLogReadOptions: 1,
  resolveOwnerRepoAt: 1,
  reviewCommandHost: 2,
  retroShippedGithubGateway: 1,
  reuseDonor: 1,
  reviewCommand: 1,
  reviewerCodeRecoveryFromLoadedModule: 1,
  run: 1,
  runCoverageImprovementCadence: 1,
  runGhPrCreate: 1,
  runMachineFilingJudge: 1,
  runNpmScriptViaSpawn: 1,
  runPrewarmChannelsSync: 1,
  runSuiteShifted: 1,
  runTaskBody: 2,
  serviceGit: 1,
  sleepSync: 3,
  sourceRepositoryFromCwd: 1,
  spawnPreparedProofSync: 1,
  sreOperatorEscalation: 1,
  stackPrerequisiteFromRest: 1,
  startCheckSync: 1,
  sweepPostFixReverification: 1,
  syncBoardReviewOpenPrs: 1,
  syncPlanFromOrigin: 2,
  taskIdDeclarationsAtRef: 1,
  taskIdOwnershipFindings: 1,
  taskIdsEverFiled: 1,
  testSlotProcessFacts: 1,
  triageCommandLocked: 2,
  vetPinnedConfig: 1,
  worktreeAdd: 5,
  worktreePushExec: 1,
  writePrBodyRest: 1,
};

/** W1-T12753: loop-reachable functions that still scan the ledger synchronously, including W1-T13416's
 *  raw-lines reader, zlib (including the installed nodeGunzipSync alias), and handed-over readers.
 *  Measured on ff7316ef6f: 137 names / 186 sites, up from 88 / 128; no old row lowered. Exact,
 *  like the table above: a new name or a higher count fails, and a converter lowers its row in the same PR. */
const SYNC_LEDGER_SCAN_LOOP_BASELINE: Readonly<Record<string, number>> = {
  armIfVerdictPermitsAsync: 1,
  assertConfiguredMergeUnheld: 1,
  backlogGardenSpec: 1,
  buildBaseReproductionProbe: 1,
  buildCreditCandidates: 1,
  buildHeadroomRecoveryCandidates: 1,
  buildInboxDraftHook: 1,
  buildMainHealthRung: 6,
  buildQueueJudgeSources: 1,
  buildRedesignSources: 1,
  buildSweepEffects: 9,
  buildSweepLightHook: 2,
  claimLedgerText: 1,
  closeRecoveredEscalation: 1,
  compactWindow: 1,
  compareSnapshot: 1,
  computeBoardSnapshot: 1,
  createIncrementalLedgerUnion: 2,
  createLedgerProjector: 1,
  createLiveLedgerTail: 3,
  createRepoLedgerIndex: 1,
  createTickReadProducer: 1,
  daemonBreakerRunbookHost: 1,
  daemonCommand: 3,
  daemonCrashSentinel: 2,
  daemonDefaultBuildSweepHook: 1,
  daemonEvidenceCoverageInput: 1,
  decompressedSizeOf: 1,
  depReviewCommand: 1,
  deriveStatus: 1,
  disposeDisarm: 1,
  escalateCircuitBreak: 1,
  escalateCrashLoop: 1,
  escalateDiskHeadroomBreach: 1,
  escalateHeadroomParkCeiling: 1,
  escalateHeadroomReserve: 1,
  escalatePostReviewStall: 1,
  escalateQuotaExhaustion: 1,
  escalateReplayStranded: 1,
  escalateStarvation: 1,
  escalateStarvationCleared: 1,
  evaluateDispatchBreakerDetailed: 1,
  fixCommand: 2,
  fixRoundClaimEnded: 1,
  inboxCommand: 1,
  inflateAt: 1,
  judgeDispatchBreak: 1,
  ledgerRotationDigests: 1,
  ledgerRowsForSync: 1, // W1-T16079: review replay's keyed read, in place of its whole-union read
  lightPassHeadContractRefresh: 1,
  looseObject: 1,
  measurementCadenceDigestUnion: 1,
  memoryReadTrackerFor: 1,
  mergeAtListHead: 1,
  observeAdmissionFlow: 1,
  planTaskMovePorts: 1,
  pollAlerts: 1,
  probeOpenPrMerges: 1,
  productionGardenerOverseerPorts: 2,
  productionIssueRevalidationPorts: 1,
  productionMachineFilingJudgePorts: 2,
  productionMechanicalPort: 2,
  projectPlan: 1,
  readBacklogLedgerRecords: 1,
  readCiFrictionLedgerRecords: 1,
  readCompactionBody: 1,
  readConfigGardenLedgerRows: 1,
  readDigestWindow: 1,
  readDocketLedgerCorpus: 1,
  readFixRoundArchiveRows: 1,
  readFlakeIncidentRows: 1,
  readFlowLedger: 2,
  readLadderRecords: 1,
  readLedgerKeyManifestSync: 1, // W1-T16079: the keyed read's manifest, built once per archive
  readLedgerUnionBounded: 2,
  readLedgerUnionRawLinesSync: 1,
  readLedgerUnionRecordsMemoized: 1,
  readLedgerUnionRecordsSync: 2,
  readLiveLedgerRecords: 1,
  readLunaBuildCanaryRows: 1,
  readMeasuredLearningOutcomes: 1,
  readMergeCreditedTaskIdsAsync: 1,
  readOnlyInspectionCommand: 1,
  readOperatorAgentUnion: 1,
  readRestartHistoryLines: 1,
  readReviewReplayLedger: 1,
  readRunChildModeUnion: 1,
  readSelectorShadowObservations: 1,
  readTargetExecution: 1,
  readTestGardenFlakeRows: 1,
  realArchiveFs: 1,
  realDigestFs: 1,
  realFs: 2,
  realLedgerFs: 1,
  realLedgerKeyManifestFs: 1,
  reapBranchesSteps: 1,
  reappendLostReviewPosted: 2,
  receiptOrphanedAssignments: 1,
  recordWorkerProvidersAtStart: 1,
  registryThreadItems: 1,
  releaseBreaker: 1,
  reportSilentHostLocks: 1,
  resolveLedgerUnion: 1,
  reviewCommand: 1,
  rowsToRecarry: 1,
  runAlertLane: 1,
  runDaemon: 7,
  runDeploymentBakeoff: 1,
  runDigestCadenceReport: 1,
  runFixRung: 12,
  runPostFixReverification: 1,
  runReview: 1,
  runTaskBody: 2,
  runWorkerStallDetectorRung: 1,
  scoutGardenSpec: 1,
  settleRunChildBacklog: 1,
  stageSkillLifecycleForAction: 1,
  staleBodyFindingsForTick: 1,
  statusLedgerUnionFsDeps: 1,
  terminalKeysInArchives: 1,
  terminalUncreditableHeads: 1,
  triageClaimSweepForPass: 1,
  triageCommandLocked: 1,
  updatedForWorkflowFromLedger: 1,
  verifyStalledTask: 1,
  windowedRows: 1,
  withRequeueReceipts: 1,
  withdrawArmIfVerdictRefuses: 1,
  withheldReviewsSince: 1,
  writeArchive: 1,
  zipEntryData: 1,
  zipTextMembers: 1,
};

/** W1-T13416: whole-corpus union callers, 97 names / 116 sites measured on ff7316ef6f.
 *  Forwarding wrappers: resolveLedgerUnion, readLedgerUnionRecordsMemoized, readOperatorAgentUnion.
 *  Direct-read wrappers, derived from their bodies by wholeCorpusCounter:
 *  auditRuntimeAdoption, buildInboxDraftHook, buildSweepEffects, consequenceRows, contextRows,
 *  contradictoryPrior, createFollowUpHistoryReader, createIncidentsView, createIncrementalLedgerUnion,
 *  createLatestMeasurementReader, createNowView, emergencyStopRows, latestMeasurementDetail,
 *  ledgerGrepCommand, ledgerRowsOver, measureFeedbackAge, measurementCadenceDigestUnion,
 *  mineAutonomyLedgerLines, mineVerdictRows, observeAdmissionFlow, panelLedgerRows,
 *  primaryShadowOperatorChannel, productionOpportunityOutcomePorts, proposedRequestDigest, readActionRows,
 *  readDelegationProfiles, readDispatchHistory, readExperimentRows, readFixRoundArchiveRows, readFlowLedger,
 *  readFollowUpHistory, readHumanHandoffs, readIntentPlanStates, readLadderRecords, readLockedSkillDraftLedger,
 *  readMergeCreditedTaskIdsAsync, readOperatorAgentUnionAsync, readOperatorPreferenceStates,
 *  readProgressWatchdogDrainRows, readPromotionRows, readReportedAnomalies, readRetainedHumanReleases,
 *  readRetroTriggerLedger, readRows, readSelectorShadowObservations, readSettingsRows, readShadowPairRows,
 *  readStickyReviewerHistory, readTestGardenFlakeRows,
 *  recordWorkerProvidersAtStart, reservationReapJournal, resolveReceiptLedgerLines, resolveReplayLedgerLines,
 *  rowsWithArchivedVerifyHumanVerdicts, ruleEfficacyReport, runDeploymentBakeoff, runKnowledgeMeasurement,
 *  settleRunChildBacklog, stageSkillLifecycleForAction, terminalKeysInArchives, triageOutcomesCommand,
 *  wipeTestSandboxFetchDurations, withdrawLegacyOutcomeOnlyDrafts.
 *  A literal call with since, sinceTs, maxRotations, rotationWindowMs or selectRotation leaves this
 *  table when bounded; nonliteral options remain an upper bound. Every row is exact, as above. */
const WHOLE_CORPUS_LOOP_BASELINE: Readonly<Record<string, number>> = {
  accumulateSelectorShadow: 1,
  buildDaemonInboxDraftHook: 1,
  buildEscalationTriageRuntime: 2,
  buildInboxDraftHook: 1,
  buildSweepEffects: 2,
  buildSweepHook: 2,
  compactRotations: 1,
  conflictRoundHeldHead: 1,
  consequenceRows: 1,
  contradictoryPrior: 1,
  createEscalationTriageHistoryReader: 1,
  createHostHeadroomPage: 3,
  createIncrementalLedgerUnion: 1,
  createLedgerDayRowsReader: 1,
  createWipeTestEvidenceReader: 1,
  daemonCommand: 2,
  decideCashTrial: 1,
  defaultVerifyHumanCadenceResult: 1,
  evaluateForeignPauseDetectors: 1,
  evaluateIdleCapacityDetectors: 1,
  evaluateReviewerHealthNow: 2,
  evaluateStrandedTaskDetectors: 1,
  findDelegation: 1,
  fixCommand: 1,
  fixCommandHost: 1,
  fixLaneGardenSpec: 1,
  fixLearningsInjection: 1,
  flakeEvidence: 1,
  flowGardenSpec: 3,
  independentFigures: 3,
  knowledgeGardenSpec: 1,
  latestConsequenceRows: 1,
  ledgerClassTier: 1,
  ledgerGrepCommand: 1,
  ledgerTaskMergeStates: 1,
  liveShadowPairPorts: 1,
  markArchivedApprovals: 1,
  measurementCadenceDigestUnion: 1,
  mirrorReviewReasons: 1,
  observeAdmissionFlow: 1,
  pairLiveReview: 1,
  primaryShadowOperatorChannel: 1,
  randomisedRecommendationSource: 1,
  readActionRows: 1,
  readDelegationProfiles: 1,
  readDispatchHistory: 1,
  readFixRoundArchiveRows: 1,
  readFixRoutingRows: 1,
  readFlowLedger: 1,
  readLadderRecords: 1,
  readLedgerUnionRecordsMemoized: 1,
  readMergeCreditedTaskIdsAsync: 1,
  readOnlyInspectionCommand: 1,
  readOperatorAgentActions: 1,
  readOperatorAgentUnion: 1,
  readReportedAnomalies: 1,
  readRetroTriggerLedger: 1,
  readRows: 1,
  readSelectorShadowObservations: 1,
  readShadowPairRows: 1,
  readStickyReviewerHistory: 1,
  readTestGardenFlakeRows: 1,
  recentRows: 1,
  reclaimSilentDispatchClaim: 1,
  recordWorkerProvidersAtStart: 1,
  resolveLedgerUnion: 1,
  retroTriggerCheck: 1,
  routeOperatorInterventions: 1,
  runCreditBackfill: 1,
  runDeploymentBakeoff: 1,
  runEvidenceCoverageGardener: 1,
  runFixRung: 1,
  runFlowGardener: 2,
  runGardenerOverseer: 1,
  runKnowledgeMeasurement: 1,
  runMeasurementCadenceReport: 1,
  runMeasurementCadenceReportAsync: 1,
  runPrTerminalReconcile: 1,
  runPreopenGate: 1,
  runSweepBakeoff: 1,
  runSweepPinned: 3,
  scoreShadowPairs: 1,
  scoreShadowPairsFromLedger: 1,
  settleHandoffs: 1,
  settleRunChildBacklog: 1,
  stageSkillLifecycleForAction: 1,
  stuckStatePass: 1,
  sweepTriageClaims: 1,
  terminalKeysInArchives: 1,
  updatePreopenGateAlert: 1,
  watchDispatchSpawn: 1,
};

/** A synchronous spawn or block: the node primitives, the sync gh wrappers (`ghJsonAsync`/`ghExecAsync`
 *  do not match — the `(` must follow the name), the blocking sleep, and `Atomics.wait`. */
const SYNC_SPAWN_CALL =
  /\b(?:execFileSync|spawnSync|execSync|ghExec|ghExecFile|ghJson|defaultBlockingSleepSync)\(|\bAtomics\.wait\(/g;

/** The same primitives handed over as a VALUE: a seam's default (`exec = execFileSync`), a fallback
 *  (`deps.run ?? spawnSync`), an argument (`fetchOpenPrsRest(o, r, ghJson)`). The call then happens
 *  under a name {@link SYNC_SPAWN_CALL} cannot see. On 2026-10-10 `checkFixCensusSnapshot`
 *  (`run: typeof spawnSync = spawnSync`, up to 5.9 s) and `mergeDirectViaRest` (`= execFileSync`,
 *  2.7 s) held the daemon loop while this census counted both at zero. `typeof X`, a string and a
 *  comparison (`exec === execFileSync`) hand nothing over. */
const SYNC_SPAWN_VALUE =
  /(?:(?<![=!<>])=|\?\?|\|\||[(,:])\s*(?:execFileSync|spawnSync|execSync|ghExec|ghExecFile|ghJson|defaultBlockingSleepSync)(?![\w$])(?!\s*\()/g;

/** Calls and handed-over primitives in one body; the sleep's own definition is not a call site. */
function syncSpawnCalls(fn: Fn): number {
  const defines = /^(?:export\s+)?function\s+defaultBlockingSleepSync\(/.test(fn.body) ? 1 : 0;
  return (fn.body.match(SYNC_SPAWN_CALL) ?? []).length + (fn.body.match(SYNC_SPAWN_VALUE) ?? []).length - defines;
}

const countsByBody = new WeakMap<(fn: Fn) => number, Map<string, number>>();
/** `count(fn)`, worked out once per body: every counter here reads the body alone, and the censuses walk the same tree
 *  many times over. A counter built for one tree is its own key, so what it answered never reaches another. */
function counted(count: (fn: Fn) => number, fn: Fn): number {
  let counts = countsByBody.get(count);
  if (counts === undefined) countsByBody.set(count, counts = new Map());
  let n = counts.get(fn.body);
  if (n === undefined) counts.set(fn.body, n = count(fn));
  return n;
}

/** Synchronous-spawn calls per function NAME (same-named functions in different files sum). */
function population(fns: Fn[], count: (fn: Fn) => number = syncSpawnCalls): Map<string, number> {
  const pop = new Map<string, number>();
  for (const f of fns) {
    const n = counted(count, f);
    if (n > 0) pop.set(f.name, (pop.get(f.name) ?? 0) + n);
  }
  return pop;
}

/** W1-T12753: a synchronous ledger scan — the whole live file read at once, or a sync union read over the archives.
 *  The async readers (`ledgerRowsFor`, `readLedgerUnionRecords`) do not match: the `(` must follow the name. */
const SYNC_LEDGER_SCAN_PRIMITIVES = "readLedgerUnionRecordsSync|readLedgerUnionRawLinesSync|ledgerRowsForSync|readLedgerLines|gunzipSync|gzipSync|inflateSync|deflateSync|inflateRawSync|deflateRawSync|brotliCompressSync|brotliDecompressSync|nodeGunzipSync";
const SYNC_LEDGER_SCAN_CALL = new RegExp(`\\b(?:${SYNC_LEDGER_SCAN_PRIMITIVES})\\s*\\(`, "g");
// Keep the spawn literal available to the serve census's parity check, and reuse its handoff shape.
const SYNC_LEDGER_SCAN_VALUE = new RegExp(SYNC_SPAWN_VALUE.source.replace(
  "execFileSync|spawnSync|execSync|ghExec|ghExecFile|ghJson|defaultBlockingSleepSync",
  `(?:[A-Za-z_$][\\w$]*\\.)*(?:${SYNC_LEDGER_SCAN_PRIMITIVES})(?!\\s*[:?=!<>])`,
), "g");

/** Sync ledger scans in one body; a reader's own definition is not a call site. */
function syncScanCalls(fn: Fn): number {
  const body = codeOnly(fn.body);
  const defines = new RegExp(`^(?:export\\s+)?function\\s+(?:${SYNC_LEDGER_SCAN_PRIMITIVES})\\s*\\(`).test(body) ? 1 : 0;
  return (body.match(SYNC_LEDGER_SCAN_CALL) ?? []).length + (body.match(SYNC_LEDGER_SCAN_VALUE) ?? []).length - defines;
}

/** Union APIs and the options argument they forward: resolveLedgerUnion forwards argument 4 to the
 *  raw-lines union; readLedgerUnionRecordsMemoized forwards argument 3 to the synchronous records union.
 *  readOperatorAgentUnion forwards argument 2. Unknown/nonliteral options stay conservatively whole-corpus.
 *  ledgerRowsForSync installs selectRotation; readLedgerUnionBounded installs rotationWindowMs, so neither
 *  is a whole-corpus wrapper. A memo, pattern, step or satisfied predicate is not one of the five bounds. */
const WHOLE_CORPUS_READERS: Readonly<Record<string, number>> = {
  readLedgerUnionRecordsSync: 1,
  readLedgerUnionRawLinesSync: 1,
  resolveLedgerUnion: 3,
  readLedgerUnionRecordsMemoized: 2,
  readOperatorAgentUnion: 1,
};

/** Split arguments or object members only at their own depth; nested callbacks and options do not
 *  supply the outer call's bound. Input is codeOnly, so strings cannot open delimiters. */
function splitAtOwnDepth(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if ("({[".includes(text[i]!)) depth++;
    else if (")}]".includes(text[i]!)) depth--;
    else if (text[i] === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

function wholeCorpusCalls(fn: Fn): number {
  const body = codeOnly(fn.body);
  const calls = new RegExp(`\\b(${Object.keys(WHOLE_CORPUS_READERS).join("|")})\\s*\\(`, "g");
  let count = 0;
  for (const call of body.matchAll(calls)) {
    if (/^(?:export\s+)?(?:async\s+)?function\s*$/.test(body.slice(0, call.index))) continue;
    const start = call.index + call[0].length;
    let end = start;
    for (let depth = 1; end < body.length; end++) {
      if (body[end] === "(") depth++;
      else if (body[end] === ")" && --depth === 0) break;
    }
    const options = splitAtOwnDepth(body.slice(start, end))[WHOLE_CORPUS_READERS[call[1]!]!]?.trim();
    const bounded = options?.startsWith("{") && options.endsWith("}") &&
      splitAtOwnDepth(options.slice(1, -1)).some((member) => /^\s*(?:since|sinceTs|maxRotations|rotationWindowMs|selectRotation)\s*(?::|$)/.test(member));
    if (!bounded) count++;
  }
  return count;
}

/** One exact census: what it counts, the table it is held to, and how its refusals read. */
interface Census {
  count: (fn: Fn) => number;
  prepare?: (fns: Fn[]) => (fn: Fn) => number;
  table: string;
  noun: string;
  remedy: string;
}

const SPAWN_CENSUS: Census = { count: syncSpawnCalls, table: "SYNC_SPAWN_LOOP_BASELINE", noun: "synchronous spawn call(s)", remedy: "await an async seam instead" };
const LEDGER_SCAN_CENSUS: Census = { count: syncScanCalls, table: "SYNC_LEDGER_SCAN_LOOP_BASELINE", noun: "synchronous ledger scan(s)", remedy: "await an async ledger reader instead" };
/** A wrapper is any function making a whole-corpus union read, including a specialised reader such
 *  as readFlowLedger. Derive this from the same bodies, so bounding its read also retires its callers'
 *  rows. One wrapper layer: arbitrary transitive callers are reach, not additional reader wrappers. */
function wholeCorpusCounter(fns: Fn[]): (fn: Fn) => number {
  const wrappers = new Set(fns.filter((f) => counted(wholeCorpusCalls, f) > 0 && !Object.hasOwn(WHOLE_CORPUS_READERS, f.name)).map((f) => f.name));
  if (wrappers.size === 0) return wholeCorpusCalls;
  const calls = new RegExp(`\\b(?:${[...wrappers].map((name) => name.replace(/\$/g, "\\$")).join("|")})\\s*\\(`, "g");
  return (fn) => {
    const body = codeOnly(fn.body);
    const defines = [...body.matchAll(calls)].filter((m) => !/^(?:export\s+)?(?:async\s+)?function\s*$/.test(body.slice(0, m.index)));
    return counted(wholeCorpusCalls, fn) + defines.length;
  };
}

const WHOLE_CORPUS_CENSUS: Census = { count: wholeCorpusCalls, prepare: wholeCorpusCounter, table: "WHOLE_CORPUS_LOOP_BASELINE", noun: "whole-corpus ledger read(s)", remedy: "bound the union read or await an async ledger reader instead" };

/** The file holding SYNC_SPAWN_LOOP_BASELINE, named in every shrink refusal so a converter knows where to edit. */
const BASELINE_FILE = "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts";

/** Every loop-reachable name whose count differs from its row, with both numbers. EXACT, like the
 *  hardened-leaf census (test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf): growth is
 *  refused, and so is shrinkage until the row is lowered (or deleted at 0) in the same PR, so the table
 *  never holds slack a later regression could refill unseen. A row whose name the loop no longer reaches
 *  counts 0. */
function refusals(fns: Fn[], baseline: Readonly<Record<string, number>>, census: Census = SPAWN_CENSUS): string[] {
  const reach = loopReachable(fns, "daemonCommand");
  const pop = population(fns, census.prepare?.(fns) ?? census.count);
  const { table, noun, remedy } = census;
  const names = new Set([...pop.keys()].filter((n) => reach.has(n)));
  for (const n of Object.keys(baseline)) names.add(n);
  const out: string[] = [];
  for (const name of [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const count = reach.has(name) ? pop.get(name) ?? 0 : 0;
    const row = Object.hasOwn(baseline, name) ? baseline[name]! : undefined;
    if (row === undefined) {
      out.push(`${name} makes ${count} ${noun} and is reachable from the daemon loop (daemonCommand), but is not in ${table} — ${remedy}`);
    } else if (count > row) {
      out.push(`${name} makes ${count} ${noun} on the daemon loop, above its ${table} row of ${row} — ${remedy}`);
    } else if (count < row) {
      out.push(count === 0
        ? `${name} makes 0 ${noun} on the daemon loop < row ${row} — delete the \`${name}\` row from ${table} (${BASELINE_FILE}) in this PR`
        : `${name} makes ${count} ${noun} on the daemon loop < row ${row} — lower ${table} \`${name}\` to ${count} (${BASELINE_FILE}) in this PR`);
    }
  }
  return out;
}

function loweredRows(previous: Readonly<Record<string, number>>, next: Readonly<Record<string, number>>): string[] {
  return Object.keys(previous).filter((name) => !Object.hasOwn(next, name) || next[name]! < previous[name]!);
}

/** W1-T12791: the functions repairPrMetadata's production plan reader runs, which must await the async git leaf. */
const MERGE_PLAN_READERS = ["planCriteriaAtMergeForRepair", "mergeCommitForRepair", "repairCheckoutTopLevel"] as const;
const SYNC_GIT_LEAF_CALL = /\bhostWorktreeGit(?:AtTopLevel|Result)?\(/g;

/** Each merge-plan reader that calls a synchronous spawn or the synchronous git leaf, named under repairPrMetadata. */
function mergePlanReadRefusals(fns: Fn[]): string[] {
  const out: string[] = [];
  for (const name of MERGE_PLAN_READERS) {
    const fn = fns.find((f) => f.name === name);
    if (fn === undefined) { out.push(`repairPrMetadata's plan reader ${name} is missing`); continue; }
    const count = (fn.body.match(SYNC_GIT_LEAF_CALL) ?? []).length + syncSpawnCalls(fn);
    if (count > 0) out.push(`repairPrMetadata's plan reader ${name} makes ${count} synchronous git call(s) — await hostWorktreeGitAsync instead`);
  }
  return out;
}

test("census: the seed and the population are real, so the walk cannot pass vacuously", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  assert.ok(fns.some((f) => f.name === "daemonCommand"), "the walk must find daemonCommand to seed from");
  const pop = population(fns);
  const reach = loopReachable(fns, "daemonCommand");
  // Positive controls: a sync-spawning function the loop reaches, and a function the loop reaches whose
  // spawns W1-T5672 moved off the loop (it must stay REACHED so a regression there is named).
  assert.ok(pop.has("syncPlanFromOrigin") && reach.has("syncPlanFromOrigin"), "syncPlanFromOrigin is a reachable sync spawner");
  assert.ok(pop.has("defaultGit") && reach.has("defaultGit"), "defaultGit is a reachable sync spawner");
  assert.ok(reach.has("sweepLandingSteps"), "the loop reaches sweepLandingSteps");
  assert.ok(!pop.has("sweepLandingSteps"), "sweepLandingSteps awaits its network verbs (W1-T5672): no sync spawn of its own");
  assert.ok(pop.size > 100, `the scan must see the sync-spawning functions across src; saw ${pop.size}`);
});

test("unit test: test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts — the census names a loop-reachable function that gains a synchronous spawn", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  assert.deepEqual(refusals(fns, SYNC_SPAWN_LOOP_BASELINE), [], "a new daemon-loop path reaches a synchronous spawn");

  // Falsifier, driven on the real source: a loop-reached function with NO row gains execFileSync.
  const planted = fns.map((f) =>
    f.name === "sweepLandingSteps" ? { ...f, body: f.body + '\n  execFileSync("git", ["fetch"]);' } : f,
  );
  const named = refusals(planted, SYNC_SPAWN_LOOP_BASELINE);
  assert.equal(named.length, 1);
  assert.match(named[0]!, /^sweepLandingSteps makes 1 synchronous spawn call\(s\) and is reachable from the daemon loop/);

  // A function with a row gains one more call: named, with both numbers.
  const grown = fns.map((f) =>
    f.name === "syncPlanFromOrigin" ? { ...f, body: f.body + '\n  spawnSync("git", ["fetch"]);' } : f,
  );
  const above = refusals(grown, SYNC_SPAWN_LOOP_BASELINE);
  assert.equal(above.length, 1);
  assert.match(above[0]!, /^syncPlanFromOrigin makes 3 synchronous spawn call\(s\) on the daemon loop, above its SYNC_SPAWN_LOOP_BASELINE row of 2/);

  // The sync gh wrappers and the blocking sleeps count; their awaited forms do not.
  for (const call of ["ghExec(a)", "ghExecFile(a)", "ghJson(a)", "Atomics.wait(a, 0, 0, 1)", "defaultBlockingSleepSync(1)", "execSync(a)"]) {
    assert.equal(syncSpawnCalls({ name: "x", file: "x", body: `  ${call};` }), 1, call);
  }
  for (const call of ["ghExecAsync(a)", "ghJsonAsync(a)", "execFile(a)", "spawn(a)"]) {
    assert.equal(syncSpawnCalls({ name: "x", file: "x", body: `  ${call};` }), 0, call);
  }

  // A function the loop does NOT reach may spawn freely (CLI-only).
  const offLoop = [...fns, { name: "someCliOnlyVerb", file: "x", body: 'function someCliOnlyVerb() { execSync("x"); }' }];
  assert.deepEqual(refusals(offLoop, SYNC_SPAWN_LOOP_BASELINE), []);
});

test("W1-T19064: a planted call is refused in every form the rules accept, though each body is read once", () => {
  const plant = (fns: Fn[], text: string): Fn[] => fns.map((f) => (f.name === "sweepLandingSteps" ? { ...f, body: `${f.body}\n${text}` } : f));
  const fns = loopCensusFunctions({ valueReferences: true });
  const before = refusals(fns, SYNC_SPAWN_LOOP_BASELINE);
  assert.deepEqual(before, []);
  const spawns = {
    "one line": '  execFileSync("git", ["fetch"]);',
    "across lines": '  execFileSync(\n    "git",\n    ["fetch"],\n  );',
    "handed over, across lines": "  const exec\n    =\n    execFileSync;",
    "handed over, wide spacing": "  f(  a,   spawnSync  );",
    "inside a template": '  const s = `${execFileSync("git", ["log"])}`;',
  };
  for (const [form, text] of Object.entries(spawns)) {
    const named = refusals(plant(fns, text), SYNC_SPAWN_LOOP_BASELINE);
    assert.equal(named.length, 1, form);
    assert.match(named[0]!, /^sweepLandingSteps makes 1 synchronous spawn call\(s\) and is reachable/, form);
  }
  assert.deepEqual(refusals(fns, SYNC_SPAWN_LOOP_BASELINE), before, "a planted body leaves nothing behind for the tree it was not in");

  // The ledger scans read a body with its text blanked: a call on either side of any text it blanks is still counted.
  const scans = {
    "wide spacing, across lines": "  readLedgerLines\n    (path);",
    "after a string that holds a comment mark": '  const u = "https://x"; readLedgerLines(path);',
    "after a string that holds a quote": `  const q = 'it\\'s "so"'; readLedgerLines(path);`,
    "after a comment that holds a quote": "  /* don't { */ readLedgerLines(path); // it's",
    "after a regular expression that holds a quote": '  x.replace(/["`{]/g, ""); readLedgerLines(path);',
    "after a division": "  const r = a / b; const s = c / d; readLedgerLines(path);",
    "inside a template, past its own braces": "  const s = `a ${[1].map(() => { return { n: `${1}` }; })} ${readLedgerLines(path).length} b`;",
    "after a template": "  const s = `} ${a} {`; if (s) { readLedgerLines(path); }",
  };
  for (const [form, body] of Object.entries(scans)) {
    assert.equal(syncScanCalls({ name: "x", file: "x", body }), 1, form);
    assert.equal(population([{ name: "x", file: "x", body }], syncScanCalls).get("x"), 1, form);
  }
  // Text is still not code, in the same places.
  for (const body of ['  const s = "readLedgerLines(path)";', "  const s = `readLedgerLines(path) ${a}`;", "  // readLedgerLines(path)", "  /* {\n readLedgerLines(path) } */"]) {
    assert.equal(syncScanCalls({ name: "x", file: "x", body }), 0, body);
  }

  // The walk reads each body's names once: a caller planted in one copy of a body reaches only through that copy.
  const walk = (body: string) => loopReachable([{ name: "seed", file: "a", body }, { name: "far", file: "b", body: "leaf();" }, { name: "leaf", file: "c", body: "" }], "seed");
  assert.deepEqual([...walk("near();")], ["seed"]);
  assert.deepEqual([...walk("near();\nfar\n  ();")].sort(), ["far", "leaf", "seed"]);
  assert.deepEqual([...walk("near();")], ["seed"]);
});

test("unit test: test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts — a count below its row fails and names the row to lower", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  // Exact on the real source: no row holds slack today.
  assert.deepEqual(refusals(fns, SYNC_SPAWN_LOOP_BASELINE), [], "every row equals its loop-reachable count");

  // A slack row (above the real count) is refused, naming the row, its new value and the file to edit.
  const real = population(fns).get("syncPlanFromOrigin")!;
  const slack = refusals(fns, { ...SYNC_SPAWN_LOOP_BASELINE, syncPlanFromOrigin: real + 7 });
  assert.deepEqual(slack, [
    `syncPlanFromOrigin makes ${real} synchronous spawn call(s) on the daemon loop < row ${real + 7} — lower SYNC_SPAWN_LOOP_BASELINE \`syncPlanFromOrigin\` to ${real} (test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts) in this PR`,
  ]);

  // A converter that awaits ONE of the real sites, and leaves the row alone, is told to lower it by one.
  const converted = fns.map((f) =>
    f.name === "syncPlanFromOrigin" ? { ...f, body: f.body.replace("execFileSync(", "execFileAsync(") } : f,
  );
  const lowered = refusals(converted, SYNC_SPAWN_LOOP_BASELINE);
  assert.equal(lowered.length, 1);
  assert.match(lowered[0]!, new RegExp(`^syncPlanFromOrigin makes ${real - 1} synchronous spawn call\\(s\\) on the daemon loop < row ${real} — lower SYNC_SPAWN_LOOP_BASELINE \`syncPlanFromOrigin\` to ${real - 1} `));

  // A converter that awaits EVERY site is told to delete the row, not to lower it to 0.
  const emptied = fns.map((f) =>
    f.name === "syncPlanFromOrigin" ? { ...f, body: f.body.replace(SYNC_SPAWN_CALL, "noop(").replace(SYNC_SPAWN_VALUE, " noop") } : f,
  );
  assert.deepEqual(refusals(emptied, SYNC_SPAWN_LOOP_BASELINE), [
    `syncPlanFromOrigin makes 0 synchronous spawn call(s) on the daemon loop < row ${real} — delete the \`syncPlanFromOrigin\` row from SYNC_SPAWN_LOOP_BASELINE (test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts) in this PR`,
  ]);

  // A row whose function the loop no longer reaches counts 0 there, so its row is deleted too.
  const offLoop = [...fns, { name: "someCliOnlyVerb", file: "x", body: 'function someCliOnlyVerb() { execSync("x"); }' }];
  assert.deepEqual(refusals(offLoop, { ...SYNC_SPAWN_LOOP_BASELINE, someCliOnlyVerb: 1 }), [
    "someCliOnlyVerb makes 0 synchronous spawn call(s) on the daemon loop < row 1 — delete the `someCliOnlyVerb` row from SYNC_SPAWN_LOOP_BASELINE (test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts) in this PR",
  ]);
});

test("unit test: test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts — a sync primitive handed over as a seam default counts", () => {
  // A primitive handed over as a value counts where it is handed over; a type, a string or a comparison does not.
  for (const handed of ["exec = execFileSync,", "run: typeof spawnSync = spawnSync", "(deps.execFile ?? execFileSync)(a)",
    "fetchOpenPrsRest(o, r, ghJson)", "ensureDeps(cwd, execFileSync, runner)", "{ exec: execSync }", "deps.git || ghExec"]) {
    assert.equal(syncSpawnCalls({ name: "x", file: "x", body: `  ${handed};` }), 1, handed);
  }
  for (const inert of ["exec?: typeof execFileSync", "if (exec === execFileSync) return", 'const names = ["execFileSync", "spawnSync"]',
    "exec !== spawnSync", "execFileSyncFn(a)", "ghJsonAsync"]) {
    assert.equal(syncSpawnCalls({ name: "x", file: "x", body: `  ${inert};` }), 0, inert);
  }

  // The two loop stalls of 2026-10-10 that spawned through a seam default are counted and reached, never zero.
  const fns = loopCensusFunctions({ valueReferences: true });
  const pop = population(fns);
  const reach = loopReachable(fns, "daemonCommand");
  assert.ok((pop.get("mergeDirectViaRest") ?? 0) > 0 && reach.has("mergeDirectViaRest"), "mergeDirectViaRest hands a sync primitive to its own call and is reached");
  // W1-T7744: checkFixCensusSnapshot keeps its spawnSync seam default, and the census still counts it, but the fix rung
  // and the census-push repair now await checkFixCensusSnapshotAsync, so the loop no longer reaches the sync form.
  assert.ok((pop.get("checkFixCensusSnapshot") ?? 0) > 0, "the sync census check's seam default is still counted");
  assert.ok(!reach.has("checkFixCensusSnapshot"), "no daemon-loop path reaches the sync census check (W1-T7744)");

  // Falsifier on the real source: a reached function with no row gains a seam that defaults to the primitive.
  const seamed = fns.map((f) =>
    f.name === "sweepLandingSteps" ? { ...f, body: f.body + "\n  const run = deps.run ?? spawnSync;" } : f,
  );
  const named = refusals(seamed, SYNC_SPAWN_LOOP_BASELINE);
  assert.equal(named.length, 1);
  assert.match(named[0]!, /^sweepLandingSteps makes 1 synchronous spawn call\(s\) and is reachable from the daemon loop/);

  // The garden idle checks that froze the loop for up to 17.9 s hold no row: a sync HEAD read there is refused.
  for (const spec of ["ciFrictionGardenSpec", "gateGardenSpec"]) {
    assert.ok(reach.has(spec) && !(spec in SYNC_SPAWN_LOOP_BASELINE), `${spec} is reached and holds no sync-spawn row`);
  }
});

test("an emptied population scan fails the positive control", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const blind = fns.map((f) => ({ ...f, body: f.body.replace(SYNC_SPAWN_CALL, "noop(").replace(SYNC_SPAWN_VALUE, " noop") }));
  assert.ok(!population(blind).has("syncPlanFromOrigin"), "a scan that matches nothing finds no population");
  assert.ok(population(fns).has("syncPlanFromOrigin"), "the real scan finds the positive control");
});

test("the baseline records only positive counts for real functions", () => {
  const names = new Set(loopCensusFunctions().map((f) => f.name));
  for (const [name, count] of Object.entries(SYNC_SPAWN_LOOP_BASELINE)) {
    assert.ok(Number.isInteger(count) && count > 0, `${name} must carry a positive count`);
    assert.ok(names.has(name), `${name} no longer exists — delete its baseline row`);
  }
});

/** The sync landing chain W1-T9615 measured: captureFeedback -> landFeedback -> syncPreflightOf -> planPrPreflightAtCommit,
 *  whose in-tree checks spawnSync in runInTree (lint-plan-precheck, task-id-existence-check, the shard census). */
const SYNC_PREFLIGHT_CHAIN = ["landFeedback", "syncPreflightOf", "planPrPreflightAtCommit", "runInTree"] as const;

test("W1-T9615: the SRE lane's daemon input reaches no synchronous plan-PR preflight", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  // Positive controls: this walk sees the whole chain from the inline capture, and the census's own walk cannot see runInTree.
  const fromCapture = loopReachable(fns, "captureFeedback");
  assert.deepEqual(SYNC_PREFLIGHT_CHAIN.filter((name) => !fromCapture.has(name)), [], "captureFeedback reaches the sync preflight chain");
  assert.ok((population(fns).get("runInTree") ?? 0) > 0, "runInTree is a sync spawner");
  assert.ok(!loopReachable(topLevelFunctions(), "captureFeedback").has("runInTree"), "the function-only walk is blind to runInTree");
  assert.equal(codeOnly('git(["show", `origin/main:${rel(a)}`]); // main'), 'git(["",  rel(a) ""]); ', "only code is left");

  const pass = loopReachable(fns, "runSreLanePass");
  assert.ok(pass.has("stageFeedbackCaptureAsync") && pass.has("readLandedFeedbackEntryAsync"), "the pass reaches its staging capture and its landed read");
  // W1-T13368: both are the awaited forms; the pass names neither synchronous one.
  assert.ok(!pass.has("stageFeedbackCapture") && !pass.has("readLandedFeedbackEntry"), "the pass reaches a synchronous capture or landed read");
  for (const seed of ["runSreLanePass", "daemonSreLaneInput"]) {
    const reach = loopReachable(fns, seed);
    assert.deepEqual(SYNC_PREFLIGHT_CHAIN.filter((name) => reach.has(name)), [], `${seed} reaches the synchronous plan-PR preflight`);
  }
});

/** W1-T12790: the triage status landing the daemon's idle branch drives (runAutoTriage -> triageCommand ->
 *  triageCommandLocked), and the synchronous plan-PR preflight it ran on the loop until it awaited the async landing. */
const TRIAGE_LANDING_SEEDS = ["landTriageStatusOutcome", "landPrivateTriageStatus"] as const;
const TRIAGE_SYNC_PREFLIGHT = ["planPrPreflightAtCommit", "runInTree"] as const;

/** The first path, as names, from `seed` to a name in `targets` that crosses none of `around`; undefined when none. */
function pathAround(fns: Fn[], seed: string, targets: readonly string[], around: ReadonlySet<string>): string[] | undefined {
  const byName = new Map<string, Fn[]>();
  for (const f of fns) byName.set(f.name, [...(byName.get(f.name) ?? []), f]);
  const parent = new Map<string, string | undefined>([[seed, undefined]]);
  const queue = [seed];
  while (queue.length) {
    const name = queue.shift()!;
    if ((targets as readonly string[]).includes(name)) {
      const path = [name];
      for (let up = parent.get(name); up !== undefined; up = parent.get(up)) path.unshift(up);
      return path;
    }
    for (const f of byName.get(name) ?? []) {
      for (const id of namesIn(f)) {
        if (byName.has(id) && !parent.has(id) && !around.has(id)) {
          parent.set(id, name);
          queue.push(id);
        }
      }
    }
  }
  return undefined;
}

/** One refusal per seed whose walk reaches the synchronous plan-PR preflight, naming the seed and the path. */
function triageLandingRefusals(fns: Fn[]): string[] {
  return TRIAGE_LANDING_SEEDS.flatMap((seed) => {
    const path = pathAround(fns, seed, TRIAGE_SYNC_PREFLIGHT, new Set());
    return path === undefined ? [] : [`${seed} reaches the synchronous plan-PR preflight: ${path.join(" > ")}`];
  });
}

test("W1-T12790 criterion 4: the triage status landing reaches no synchronous plan-PR preflight, and no census row rises", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const daemon = loopReachable(fns, "daemonCommand");
  for (const seed of TRIAGE_LANDING_SEEDS) assert.ok(daemon.has(seed), `positive control: the daemon loop reaches ${seed}`);
  assert.deepEqual(triageLandingRefusals(fns), [], "a triage status landing runs the synchronous plan-PR preflight on the loop");
  // Positive control: the inline status writer still runs that preflight, and neither seed reaches it.
  assert.ok(pathAround(fns, "setFeedbackStatus", TRIAGE_SYNC_PREFLIGHT, new Set()) !== undefined, "the walk sees the status writer's inline branch");
  for (const seed of TRIAGE_LANDING_SEEDS) {
    const reverted = fns.map((f) => (f.name === seed ? { ...f, body: `${f.body}\nlandFeedbackStatusContent(root, relPath, content, opts);` } : f));
    const found = triageLandingRefusals(reverted);
    const named = `${seed} reaches the synchronous plan-PR preflight: ${seed} > landFeedbackStatusContent > `;
    assert.ok(found.some((m) => m.startsWith(named)), `the reverted ${seed} is refused by name: ${found.join(" | ")}`);
  }
  assert.deepEqual(refusals(fns, SYNC_SPAWN_LOOP_BASELINE), [], "no SYNC_SPAWN_LOOP_BASELINE row rises and no name is added");
});

/** W1-T9696: daemon-loop captures that now stage for the async sweep, and so never name captureFeedback. */
const STAGED_CAPTURE_SEEDS = ["pollIssues", "pollAlerts", "productionIssueRevalidationPorts", "feedbackEvidenceCoverageFiler"] as const;

test("W1-T9696: the staged daemon-loop captures reach no inline captureFeedback", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  // Positive control: the CLI verbs inject the inline capture, and this walk sees it.
  assert.ok(loopReachable(fns, "issuesCommand").has("captureFeedback") && loopReachable(fns, "opsCommand").has("captureFeedback"));
  for (const seed of STAGED_CAPTURE_SEEDS) {
    const reach = loopReachable(fns, seed);
    assert.ok(reach.has("stageFeedbackCapture"), `${seed} reaches its staging capture`);
    assert.ok(!reach.has("captureFeedback"), `${seed} reaches the inline captureFeedback`);
  }
});

test("W1-T9660: the daemon-wide census reaches a sync spawner named only inside an object-literal const", () => {
  const functions: Fn[] = [
    { name: "daemonCommand", file: "fixture.ts", body: "startLoop(loopDeps);" },
    { name: "syncThing", file: "fixture.ts", body: "function syncThing() { spawnSync(cmd); }" },
  ];
  const source = "const loopDeps = { run: () => syncThing() };";
  const { reach } = splitObjectLiteral(source, source.indexOf("{"));
  const fns = [...functions, { name: "loopDeps", file: "fixture.ts", body: reach }];
  assert.deepEqual(refusals(functions, {}), []);
  assert.deepEqual(refusals(fns, { syncThing: 1 }), []);
  assert.deepEqual(refusals(fns, {}), [
    "syncThing makes 1 synchronous spawn call(s) and is reachable from the daemon loop (daemonCommand), but is not in SYNC_SPAWN_LOOP_BASELINE — await an async seam instead",
  ]);
});

const SYNC_REFERENCE_FIXTURE: Fn = {
  name: "syncThing", file: "fixture.ts", body: "function syncThing() { spawnSync(cmd); }",
};

test("W1-T9736: a property sharing a sync function name is not loop reach", () => {
  for (const body of [
    "await deps.syncThing();",
    "deps?.syncThing?.();",
    "class Deps { #syncThing() {} call() { this.#syncThing(); } }",
    "const opts = { syncThing: runAsync };",
    'const opts = { "syncThing": runAsync };',
    'deps["syncThing"]();',
    "interface Deps { syncThing?: () => void }",
    "function caller(deps: { syncThing?: () => void }) { deps.syncThing?.(); }",
    "type Result = ReturnType<typeof syncThing>;",
    "const callback = runAsync satisfies typeof syncThing;",
    'const label = "réécriture"; deps.syncThing();',
    "const { syncThing } = opts; syncThing();",
    "const { run: syncThing = runAsync } = opts; syncThing();",
    "function caller(syncThing?: () => void) { syncThing?.(); }",
  ]) {
    const fns = [{ name: "caller", file: "caller.ts", body }, SYNC_REFERENCE_FIXTURE];
    assert.ok(!loopReachable(fns, "caller").has("syncThing"), body);
  }
});

test("W1-T9736: a value-position name and a bare call still reach", () => {
  const propertyOnly: Fn = {
    name: "propertyOnly", file: "fixture.ts", body: "function propertyOnly() { spawnSync(cmd); }",
  };
  for (const body of [
    "const opts = { fallback: syncThing };",
    'const opts = { "fallback": syncThing };',
    "const opts = { syncThing: syncThing };",
    "const opts = { syncThing };",
    "syncThing();",
    "const run = deps.syncThing ?? syncThing;",
    "const { run: delegated = syncThing } = deps; delegated();",
    "function nested() { const { run: syncThing } = deps; syncThing(); } syncThing();",
    "const run = deps[syncThing];",
    "const run = ready ? syncThing : runAsync;",
    'const callable = typeof syncThing === "function";',
  ]) {
    const caller: Fn = { name: "caller", file: "caller.ts", body: `${body}\nawait deps.propertyOnly();` };
    const fns = [caller, SYNC_REFERENCE_FIXTURE, propertyOnly];
    assert.deepEqual(loopReachable(fns, "caller"), new Set(["caller", "syncThing"]), body);
  }
});

test("W1-T9736: the daemon landing callbacks reach the async sweep and preflight default", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const reach = loopReachable(fns, "daemonCommand");
  assert.ok(reach.has("feedbackLandingSweepRungs") && reach.has("sweepFeedbackLandingAsync"));
  assert.ok(!reach.has("sweepFeedbackLanding"), "the per-poll dependency is supplied by the async rung");

  const land = fns.find((fn) => fn.name === "landContentAsync");
  assert.ok(land);
  const names = namesIn(land);
  assert.ok(names.includes("planPrPreflightAtCommitAsync"), "the async preflight is the fallback value");
  assert.ok(!names.includes("planPrPreflight"), "the injected preflight is a locally bound option");
  const landingReach = loopReachable(fns, land.name);
  assert.ok(landingReach.has("runInTreeAsync"), "the async landing reaches the awaited in-tree runner");
  assert.ok(!landingReach.has("runInTree"), "the async landing reaches no synchronous in-tree runner");
});

test("W1-T9736: the daemon loop no longer reaches runInTree", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const reach = loopReachable(fns, "daemonCommand");
  if (reach.has("runInTree")) {
    const path = pathAround(fns, "daemonCommand", ["runInTree"], new Set());
    assert.fail(`The daemon loop reaches runInTree through ${path?.join(" > ") ?? "an unreported path"}`);
  }
  assert.ok(!Object.hasOwn(SYNC_SPAWN_LOOP_BASELINE, "runInTree"), "delete the unreachable runInTree row");
});

/** W1-T9736: the other rows this rule removes, each with the name through which the identifier walk still reaches it. */
const VALUE_WALK_LOST_ROWS = {
  defaultReadRemoteHeadSha: "sweepStrandedReviewWorktrees",
  gardenCheckout: "buildRegisteredGarden",
  planPrPreflightAtCommit: "syncPreflightOf",
} as const;

test("W1-T9736: every other row that leaves the census lost a named path, and no value reference to it remains", () => {
  const byText = loopCensusFunctions();
  const byValue = loopCensusFunctions({ valueReferences: true });
  const textReach = loopReachable(byText, "daemonCommand");
  const valueReach = loopReachable(byValue, "daemonCommand");
  for (const [row, via] of Object.entries(VALUE_WALK_LOST_ROWS)) {
    assert.ok((population(byText).get(row) ?? 0) > 0, `${row} still spawns synchronously, so losing its row matters`);
    assert.ok(textReach.has(via) && byText.some((fn) => fn.name === via && namesIn(fn).includes(row)), `the identifier walk reaches ${row} through ${via}`);
    assert.ok(!valueReach.has(row), `the daemon loop reaches ${row} by value`);
    assert.ok(!Object.hasOwn(SYNC_SPAWN_LOOP_BASELINE, row), `${row} holds no row`);
  }
});

/** Rows the loop "reached" only through a word in a string or a comment (drainCommand is named in daemonCommand's comments). */
const TEXT_ONLY_ROWS = ["imessageChannel", "listRuleSuites", "readPushedRunBranchesOutput", "readRunBranchClosedPrsOutput"] as const;

test("W1-T9660: the daemon-wide census ignores an identifier that appears only in a string or a comment", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const reach = loopReachable(fns, "daemonCommand");
  // Positive control: the same walk with text kept reaches drainCommand from daemonCommand; the census walk does not.
  assert.ok(loopReachable(topLevelFunctions({ objectLiterals: true }), "daemonCommand").has("drainCommand"), "text-keeping walk reaches drainCommand");
  assert.ok(!reach.has("drainCommand"), "daemonCommand names drainCommand only in comments");
  for (const name of TEXT_ONLY_ROWS) {
    assert.ok(!reach.has(name) && !Object.hasOwn(SYNC_SPAWN_LOOP_BASELINE, name), `${name} is unreached and holds no row`);
    assert.deepEqual(refusals(fns, { ...SYNC_SPAWN_LOOP_BASELINE, [name]: 1 }), [
      `${name} makes 0 synchronous spawn call(s) on the daemon loop < row 1 — delete the \`${name}\` row from SYNC_SPAWN_LOOP_BASELINE (${BASELINE_FILE}) in this PR`,
    ]);
  }
  // A backtick inside a regex literal opens no template: the code after it, and its spawn, stay visible.
  assert.equal(codeOnly("x(/[;&|`$]/.test(p)); a / b / c; /* `t */ (e ?? execFileSync)(z);"), 'x("".test(p)); a / b / c;   (e ?? execFileSync)(z);');
  assert.ok(reach.has("assertOpenWeightToolBoundary") && (population(fns).get("assertOpenWeightToolBoundary") ?? 0) > 0, "runTask's cash-containment default stays a counted, reached spawner");
});

/** W1-T9701: evaluated once while run-task.ts and benchmark-run.ts load, before daemonCommand runs. */
const MODULE_LOAD_CAPTURES = ["captureImportedModule", "executingHarnessRevision"] as const;

test("W1-T9701: the census attributes a const initializer call to module load, not the loop", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const reach = loopReachable(fns, "daemonCommand");
  const pop = population(fns);
  const atLoad = loopReachable(fns, MODULE_LOAD);
  assert.ok(reach.has("runTask") && reach.has("workerBoundaryStack"), "positive control: the loop still reaches runTask and the const it names");
  for (const name of MODULE_LOAD_CAPTURES) {
    assert.ok((pop.get(name) ?? 0) > 0, `${name} is still a counted sync spawner`);
    assert.ok(!reach.has(name), `${name} runs at module load, not on the daemon loop`);
    assert.ok(atLoad.has(name), `the module-load node holds ${name}`);
    assert.ok(!Object.hasOwn(SYNC_SPAWN_LOOP_BASELINE, name), `${name} holds no row`);
  }
  // The node is not identifier-shaped, so no body names it and no daemon path reaches it.
  assert.ok(!reach.has(MODULE_LOAD));
  // Falsifier: walked without the split, the loop reaches both again through runTask > workerBoundaryStack.
  const unsplit = fns.map((f) => (f.name === "workerBoundaryStack" ? { ...f, body: `${f.body}\n${fns.filter((g) => g.name === MODULE_LOAD && g.file === f.file).map((g) => g.body).join("\n")}` } : f));
  assert.ok(loopReachable(unsplit, "daemonCommand").has("captureImportedModule"));
});

test("W1-T9701: an object literal member function is still loop reach", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  // Arrow members: plan-pr-emitter's defaultPreflightChecks still reaches the in-tree spawn its arrows call.
  assert.ok(loopReachable(fns, "defaultPreflightChecks").has("runInTree"), "an arrow member's callee is reached");
  // Handed-over values: REAL_ALERT_FIX_DISPATCH_DEPS still reaches the seams it hands the dispatch.
  const deps = loopReachable(fns, "REAL_ALERT_FIX_DISPATCH_DEPS");
  assert.ok(deps.has("worktreeAddAsync") && deps.has("ensureTaskTrailer"), "a handed-over member is reached");

  // Synthetic: a literal with a call-valued member, an arrow member, a handed-over member, a call passed a function,
  // a method, and a column-0 statement after it. Only what the initializer evaluates goes to module load.
  const source = [
    "const fixture = {",
    "  pinned: atLoad(fileURLToPath(import.meta.url)),",
    "  run: (a) => onLoop(a),",
    "  handed: handedOver,",
    "  wrapped: memoize(() => wrappedOnLoop()),",
    "  method(x) { return inMethod(x); },",
    "};",
    "fixture.later = afterLiteral(fixture.pinned);",
  ].join("\n");
  const { reach, load } = splitObjectLiteral(source, source.indexOf("{"));
  assert.equal(reach.length, source.length, "both halves keep the body's length");
  const synthetic: Fn[] = [
    { name: "seed", file: "x", body: "function seed() { fixture; }" },
    { name: "fixture", file: "x", body: reach },
    { name: MODULE_LOAD, file: "x", body: load },
    ...["atLoad", "onLoop", "handedOver", "memoize", "wrappedOnLoop", "inMethod", "afterLiteral"].map((name) => ({ name, file: "x", body: `function ${name}() {}` })),
  ];
  const fromSeed = loopReachable(synthetic, "seed");
  assert.deepEqual(["onLoop", "handedOver", "memoize", "wrappedOnLoop", "inMethod"].filter((n) => !fromSeed.has(n)), [], "functions and handed-over values stay reached");
  assert.deepEqual(["atLoad", "afterLiteral"].filter((n) => fromSeed.has(n)), [], "initializer calls are not reached from the seed");
  assert.deepEqual(["atLoad", "afterLiteral"].filter((n) => !loopReachable(synthetic, MODULE_LOAD).has(n)), [], "the module-load node holds them");
});

test("W1-T9737: a factory member of a const initializer stays loop reach", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const factories = factoryNames(fns);
  // The real seam: a factory whose declared return type is `typeof spawnWorker`, handed to the alert-fix dispatch.
  assert.ok(factories.has("ledgeredNonDispatchSpawn"), "a `typeof <function>` return type makes a factory");
  const real = fns.find((f) => f.name === "REAL_ALERT_FIX_DISPATCH_DEPS");
  assert.ok(real && /spawn:\s*ledgeredNonDispatchSpawn\(/.test(real.body), "REAL_ALERT_FIX_DISPATCH_DEPS.spawn is reach, not module load");
  assert.ok(loopReachable(fns, "REAL_ALERT_FIX_DISPATCH_DEPS").has("ledgeredNonDispatchSpawn"));
  // The data-returning captures still move to module load (W1-T9701).
  for (const name of MODULE_LOAD_CAPTURES) assert.ok(!factories.has(name), `${name} returns data`);

  // Synthetic: each of the three forms makes a factory; a closure's sync spawn is reached from a function naming the literal.
  const source = ["const D = {", '  spawn: makeSpawner("x"),', "};"].join("\n");
  const sources: Record<string, string> = {
    makeSpawner: 'function makeSpawner(lane) {\n  return (cmd) => spawnSync(cmd, [lane]);\n}',
    viaIdentifier: "function viaIdentifier(lane) {\n  const run = (cmd) => spawnSync(cmd, [lane]);\n  return run;\n}",
    viaType: "function viaType(lane): typeof spawnSync {\n  return pick(lane);\n}",
    viaFunctionType: "function viaFunctionType(lane): (cmd: string) => number {\n  return pick(lane);\n}",
  };
  const defs: Fn[] = Object.entries(sources).map(([name, body]) => ({ name, file: "x", body }));
  defs.push({ name: "spawnSync", file: "x", body: "function spawnSync() {}" });
  const set = factoryNames(defs);
  for (const name of Object.keys(sources)) assert.ok(set.has(name), `${name} is a factory`);
  const split = splitObjectLiteral(source, source.indexOf("{"), set);
  const synthetic: Fn[] = [
    { name: "seed", file: "x", body: "function seed() { D; }" },
    { name: "D", file: "x", body: split.reach },
    { name: MODULE_LOAD, file: "x", body: split.load },
    ...defs,
  ];
  assert.ok(loopReachable(synthetic, "seed").has("spawnSync"), "a sync spawn inside the factory's returned closure is loop reach");
  // Falsifier: without the factory index the member moves to module load and the spawn escapes the loop walk.
  const blind = splitObjectLiteral(source, source.indexOf("{"));
  const unaware = synthetic.map((f) => (f.name === "D" ? { ...f, body: blind.reach } : f.name === MODULE_LOAD ? { ...f, body: blind.load } : f));
  assert.ok(!loopReachable(unaware, "seed").has("spawnSync"));
});

test("W1-T9737: a data-returning initializer call stays module load", () => {
  const source = ["const D = {", '  id: captureId("x"),', '  made: new Thing("y"),', "};"].join("\n");
  const defs: Fn[] = [
    { name: "captureId", file: "x", body: "function captureId(x) {\n  return `${x}-id`;\n}" },
    { name: "Thing", file: "x", body: "function Thing(y) {\n  return pick(y);\n}" },
    { name: "pick", file: "x", body: "function pick(y) { return y; }" },
  ];
  const factories = factoryNames(defs);
  assert.ok(!factories.has("captureId") && !factories.has("pick"), "a callee returning data is no factory");
  const { reach, load } = splitObjectLiteral(source, source.indexOf("{"), factories);
  const synthetic: Fn[] = [{ name: "seed", file: "x", body: "function seed() { D; }" }, { name: "D", file: "x", body: reach }, { name: MODULE_LOAD, file: "x", body: load }, ...defs];
  const fromSeed = loopReachable(synthetic, "seed");
  assert.ok(!fromSeed.has("captureId") && !fromSeed.has("Thing"), "data-returning calls are not loop reach");
  assert.ok(loopReachable(synthetic, MODULE_LOAD).has("captureId"), "the module-load node holds the call");
});

test("W1-T12791 criterion 4: repairPrMetadata's merge-plan read awaits the async git leaf and no row rises", () => {
  const fns = loopCensusFunctions({ valueReferences: true });
  const reach = loopReachable(fns, "daemonCommand");
  assert.ok(reach.has("repairPrMetadata"), "the daemon loop reaches repairPrMetadata");
  for (const name of MERGE_PLAN_READERS) assert.ok(reach.has(name), `the daemon loop reaches ${name} through repairPrMetadata`);
  assert.ok(SYNC_SPAWN_LOOP_BASELINE.repairPrMetadata! <= 2, "the repairPrMetadata row does not rise");
  assert.ok((population(fns).get("repairPrMetadata") ?? 0) <= 2, "repairPrMetadata itself makes no new synchronous call");
  assert.deepEqual(mergePlanReadRefusals(fns), [], "the merge-plan read is awaited");
  assert.deepEqual(refusals(fns, SYNC_SPAWN_LOOP_BASELINE).filter((r) => /repairPrMetadata|ForRepair|repairCheckoutTopLevel/.test(r)), []);

  // Falsifier on the real source: the merge read moved to the synchronous leaf is named under repairPrMetadata.
  const synchronous = fns.map((f) =>
    f.name === "mergeCommitForRepair" ? { ...f, body: f.body.replace(/await hostWorktreeGitAsync\(/g, "hostWorktreeGit(") } : f,
  );
  const named = mergePlanReadRefusals(synchronous);
  assert.equal(named.length, 1);
  assert.match(named[0]!, /^repairPrMetadata's plan reader mergeCommitForRepair makes 4 synchronous git call\(s\)/);
});

test("W1-T12753 criterion 5: the census counts synchronous ledger scans and names a loop function that gains one", () => {
  const fns = loopCensusFunctions();
  assert.deepEqual(refusals(fns, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS), [], "a new daemon-loop path scans the ledger synchronously");
  const reach = loopReachable(fns, "daemonCommand");
  const pop = population(fns, syncScanCalls);
  // Positive control: a reachable sync scanner, so the walk cannot pass vacuously.
  assert.ok(reach.has("readBacklogLedgerRecords") && (pop.get("readBacklogLedgerRecords") ?? 0) > 0, "readBacklogLedgerRecords is a reachable sync scanner");
  // The lifetime-pressure route and the sync verdict reader hold no row: the route reads through the async readers.
  for (const name of ["routeAdaptiveLifetimePressure", "rowsWithArchivedVerifyHumanVerdicts"]) {
    assert.ok(!Object.hasOwn(SYNC_LEDGER_SCAN_LOOP_BASELINE, name), `${name} holds no sync-ledger-scan row`);
  }
  assert.ok(reach.has("routeAdaptiveLifetimePressure") && !pop.has("routeAdaptiveLifetimePressure"), "the route is reached and scans nothing synchronously");
  assert.ok(!reach.has("rowsWithArchivedVerifyHumanVerdicts"), "no daemon-loop path reaches the sync verdict reader");

  // Each primitive counts once; the async readers and a definition do not.
  for (const call of ["readLedgerUnionRecordsSync(d)", "ledgerRowsForSync(d, q)", "readLedgerLines(p)"]) {
    assert.equal(syncScanCalls({ name: "x", file: "x", body: `  ${call};` }), 1, call);
  }
  for (const call of ["ledgerRowsFor(d, q)", "readLedgerUnionRecords(d)", "readLedgerLinesAsync(p)"]) {
    assert.equal(syncScanCalls({ name: "x", file: "x", body: `  ${call};` }), 0, call);
  }
  assert.equal(syncScanCalls({ name: "readLedgerLines", file: "x", body: "export function readLedgerLines(path) {}" }), 0);

  // Falsifier, driven on the real source: the route gains a sync live read and is named.
  const planted = fns.map((f) => (f.name === "routeAdaptiveLifetimePressure" ? { ...f, body: `${f.body}\n  readLedgerLines(deps.ledgerPath);` } : f));
  const named = refusals(planted, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS);
  assert.equal(named.length, 1);
  assert.match(named[0]!, /^routeAdaptiveLifetimePressure makes 1 synchronous ledger scan\(s\) and is reachable from the daemon loop \(daemonCommand\), but is not in SYNC_LEDGER_SCAN_LOOP_BASELINE/);
  // A row that holds slack is refused too, so no row can rise unseen later.
  const real = pop.get("readBacklogLedgerRecords")!;
  assert.deepEqual(refusals(fns, { ...SYNC_LEDGER_SCAN_LOOP_BASELINE, readBacklogLedgerRecords: real + 1 }, LEDGER_SCAN_CENSUS), [
    `readBacklogLedgerRecords makes ${real} synchronous ledger scan(s) on the daemon loop < row ${real + 1} — lower SYNC_LEDGER_SCAN_LOOP_BASELINE \`readBacklogLedgerRecords\` to ${real} (${BASELINE_FILE}) in this PR`,
  ]);
  for (const [name, count] of Object.entries(SYNC_LEDGER_SCAN_LOOP_BASELINE)) {
    assert.ok(Number.isInteger(count) && count > 0, `${name} must carry a positive count`);
  }
});

test("W1-T15738 criterion 4: the daemon-loop merge-credit baseline row equals the serve-path call sites removed", () => {
  const fns = loopCensusFunctions();
  // The serve pass's own file: the functions its sliced inbox pass reaches, read by their bodies.
  const panel = fns.filter((f) => f.file.endsWith("src/lib/panel-graph.ts"));
  const serve = loopReachable(panel, "classifyAllProposalsSliced");
  const reads = (name: string) => panel.filter((f) => serve.has(f.name) && new RegExp(`\\b${name}\\s*\\(`).test(codeOnly(f.body))).map((f) => f.name);
  // The serve path's unmerged ops-ask credit read is the sliced async reader; the whole-archive walk is not on it.
  assert.deepEqual(reads("readMergeCreditedTaskIdsAsync"), ["inboxFingerprintSliced"], "the serve pass reads merge credit through the sliced async reader");
  assert.deepEqual(reads("readMergeCreditedTaskIds"), [], "no serve-path caller reaches the synchronous whole-archive walk");
  // W1-T19212 removed the remaining daemon-loop path to the synchronous reader.
  assert.ok(!loopReachable(fns, "daemonCommand").has("readMergeCreditedTaskIds"));
  assert.ok(!Object.hasOwn(SYNC_LEDGER_SCAN_LOOP_BASELINE, "readMergeCreditedTaskIds"));
});

test("W1-T12753 criterion 4: the daemon's verify-human cadence reads its ledger rows through the async readers", () => {
  const fns = loopCensusFunctions();
  const reach = loopReachable(fns, "daemonCommand");
  assert.ok(reach.has("defaultVerifyHumanCadenceResult"), "the loop reaches the verify-human cadence");
  assert.ok(!Object.hasOwn(SYNC_LEDGER_SCAN_LOOP_BASELINE, "defaultVerifyHumanCadenceResult"), "the cadence holds no sync-ledger-scan row");
  assert.equal(population(fns, syncScanCalls).get("defaultVerifyHumanCadenceResult") ?? 0, 0);
  for (const name of ["rowsWithArchivedVerifyHumanVerdictsAsync", "parkedVerifyHumanShardsAsync"]) {
    assert.ok(reach.has(name), `the loop reaches ${name}`);
  }
  // The sync src/ citation grep is no longer on the loop, so its sync-spawn row is gone (criterion 3's census half).
  assert.ok(!Object.hasOwn(SYNC_SPAWN_LOOP_BASELINE, "idCitedInSrc") && !reach.has("idCitedInSrcSync"), "no daemon-loop path reaches the sync citation grep");
  // Falsifier: the cadence's sync live read put back is named.
  const planted = fns.map((f) => (f.name === "defaultVerifyHumanCadenceResult" ? { ...f, body: `${f.body}\n  readLedgerLines(ledgerPath);` } : f));
  assert.deepEqual(refusals(planted, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS), [
    "defaultVerifyHumanCadenceResult makes 1 synchronous ledger scan(s) and is reachable from the daemon loop (daemonCommand), but is not in SYNC_LEDGER_SCAN_LOOP_BASELINE — await an async ledger reader instead",
  ]);
});

test("W1-T19220 criterion 1: the verify-human cadence body makes no synchronous merge-credit read", () => {
  const fns = loopCensusFunctions();
  const cadence = fns.find((f) => f.name === "defaultVerifyHumanCadenceResult");
  assert.ok(cadence);
  assert.ok(loopReachable(fns, "daemonCommand").has(cadence.name));
  assert.doesNotMatch(cadence.body, /\breadMergeCreditedTaskIds\b/);
  assert.match(cadence.body, /const\s*\{\s*credited\s*\}\s*=\s*await\s+readMergeCreditedTaskIdsAsync\(ledgerPath\)/);
});

test("W1-T19220 criterion 2: a merge-credited parked task is still judged merged by the verify-human cadence", async (t) => {
  const { defaultVerifyHumanCadenceResult } = await import("#test/helpers/run-task-test.js");
  for (const form of ["live", "plain", "gzip"] as const) {
    const root = mkdtempSync(join(tmpdir(), "rmd-w1-t19220-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const checkout = join(root, "checkout");
    mkdirSync(join(checkout, "plan", "tasks.d"), { recursive: true });
    mkdirSync(join(checkout, ".remudero"), { recursive: true });
    copyFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(checkout, ".remudero", "mounts.yaml"));
    const planPath = join(checkout, "plan", "tasks.yaml");
    const id = "W1-T192200";
    writeFileSync(planPath, `- id: ${id}\n  title: parked ruling\n  repo: remudero\n  type: implement\n  verify: human\n  files: [DECISIONS.md]\n  status: queued\n  depends_on: []\n`);
    const plan = loadPlan(planPath);
    assert.deepEqual(parkedVerifyHumanCandidateTasks(plan).map((task) => task.id), [id], "without credit this queued shard needs judgment");
    const credit = { step: "verdict.merged", task_id: id, run_id: "MERGED", ts: new Date().toISOString() };
    writeLedger(form === "live" ? [credit] : [], {
      dir: join(root, "state"),
      rotations: form === "live" ? [] : [{ at: credit.ts, rows: [credit], gz: form === "gzip" }],
    });
    const result = await defaultVerifyHumanCadenceResult(checkout, { root, claudeBin: "/unused" } as Config, "VH-CREDIT");
    assert.notEqual(result.status, "refused", result.refusedReason);
    assert.equal(result.parked, 0, `${form} merge credit removes the queued shard from judgment`);
    assert.equal(result.judged, 0);
    assert.deepEqual(result.judgeFailed, []);
  }
});

test("W1-T12954 criterion 6: the sweep's repair-history read lowers its sync-ledger-scan row and no row rises", () => {
  const fns = loopCensusFunctions();
  const reach = loopReachable(fns, "daemonCommand");
  const pop = population(fns, syncScanCalls);
  assert.ok(reach.has("runSweep") && reach.has("readSweepRepairHistory") && reach.has("readOpenEscalationHistory"),
    "the loop reaches the sweep, its repair-history reader and its open-escalation history reader");
  // W1-T13969: the open-escalation read awaits readOpenEscalationHistory, the last synchronous scan in runSweep, so its row is gone.
  assert.equal(Object.hasOwn(SYNC_LEDGER_SCAN_LOOP_BASELINE, "runSweep"), false, "the sweep has no sync-ledger-scan row");
  assert.equal(pop.get("runSweep") ?? 0, 0, "runSweep makes no synchronous ledger-union scan");
  assert.equal(pop.get("readOpenEscalationHistory") ?? 0, 0, "the open-escalation history reader scans nothing synchronously");
  assert.equal(pop.get("readSweepRepairHistory") ?? 0, 0, "the repair-history reader scans nothing synchronously");
  assert.deepEqual(refusals(fns, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS), [], "no row rises");
  // Falsifier: the sync union read put back in the reader is named.
  const planted = fns.map((f) => (f.name === "readSweepRepairHistory" ? { ...f, body: `${f.body}\n  readLedgerUnionRecordsSync(stateDir);` } : f));
  const named = refusals(planted, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS);
  assert.equal(named.length, 1);
  assert.match(named[0]!, /^readSweepRepairHistory makes 1 synchronous ledger scan\(s\) and is reachable from the daemon loop/);
  // Falsifier: a new synchronous union read in runSweep is named, now that the sweep has no row to absorb it.
  const inSweep = fns.map((f) => (f.name === "runSweep" ? { ...f, body: `${f.body}\n  readLedgerUnionRecordsSync(stateDir);` } : f));
  const sweepNamed = refusals(inSweep, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS);
  assert.equal(sweepNamed.length, 1);
  assert.match(sweepNamed[0]!, /^runSweep makes 1 synchronous ledger scan\(s\) and is reachable from the daemon loop/);
});

test("W1-T13416 criterion 1: raw-lines and synchronous zlib calls count and a new loop scanner is named", () => {
  const fns = loopCensusFunctions();
  assert.deepEqual(refusals(fns, SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS), []);
  const primitives = ["readLedgerUnionRawLinesSync", "gunzipSync", "gzipSync", "inflateSync", "deflateSync",
    "brotliCompressSync", "brotliDecompressSync", "nodeGunzipSync", "inflateRawSync", "deflateRawSync"];
  for (const primitive of primitives) {
    assert.equal(syncScanCalls({ name: "x", file: "x", body: `${primitive}(input);` }), 1, primitive);
    const planted: Fn[] = [
      { name: "daemonCommand", file: "x", body: "newScanner();" },
      { name: "newScanner", file: "x", body: `fs.${primitive} (input);` },
    ];
    assert.deepEqual(refusals(planted, {}, LEDGER_SCAN_CENSUS), [
      "newScanner makes 1 synchronous ledger scan(s) and is reachable from the daemon loop (daemonCommand), but is not in SYNC_LEDGER_SCAN_LOOP_BASELINE — await an async ledger reader instead",
    ], primitive);
  }
  const pop = population(fns, syncScanCalls);
  for (const name of ["windowedRows", "resolveLedgerUnion", "readLedgerUnionRawLinesSync", "realLedgerFs", "createLedgerProjector"]) {
    assert.ok(loopReachable(fns, "daemonCommand").has(name) && pop.get(name)! > 0, `${name} is a real reachable producer`);
  }
});

test("W1-T13416 criterion 2: handed-over readers count at the handoff and typeof, strings and comparisons do not", () => {
  const readers = ["readLedgerUnionRecordsSync", "readLedgerUnionRawLinesSync", "ledgerRowsForSync", "readLedgerLines"];
  for (const reader of readers) {
    for (const body of [`function x(read = ${reader}) {}`, `const read = deps.read ?? ${reader};`, `consume(o, ${reader});`,
      `const deps = { read: ${reader} };`, `const read = deps.read || ${reader};`, `const read = deps.${reader};`]) {
      assert.equal(syncScanCalls({ name: "x", file: "x", body }), 1, body);
      assert.deepEqual(refusals([
        { name: "daemonCommand", file: "x", body: "handoff();" }, { name: "handoff", file: "x", body },
      ], {}, LEDGER_SCAN_CENSUS), [
        "handoff makes 1 synchronous ledger scan(s) and is reachable from the daemon loop (daemonCommand), but is not in SYNC_LEDGER_SCAN_LOOP_BASELINE — await an async ledger reader instead",
      ]);
    }
    for (const body of [`type R = typeof ${reader};`, `const text = "${reader}";`, `const text = \`${reader}\`;`,
      `read === ${reader};`, `read !== ${reader};`, `read <= ${reader};`, `if (${reader} === read) {}`,
      `const deps = { ${reader}: other };`, `// ${reader}(p)`, `function ${reader}(p) {}`]) {
      assert.equal(syncScanCalls({ name: reader, file: "x", body }), 0, body);
    }
  }
  const fns = loopCensusFunctions();
  const reader = fns.find((f) => f.name === "readBacklogLedgerRecords");
  assert.ok(reader && loopReachable(fns, "daemonCommand").has(reader.name));
  assert.equal(syncScanCalls(reader), 1, "the production default reader reaches the counter");
  assert.equal(syncScanCalls({ ...reader, body: reader.body.replace(/readLedgerUnionRecordsSync/g, "readLedgerUnionRecords") }), 0);
});

test("W1-T13416 criterion 3: whole-corpus callers have an exact table and a new caller is refused by name", () => {
  const fns = loopCensusFunctions();
  assert.deepEqual(refusals(fns, WHOLE_CORPUS_LOOP_BASELINE, WHOLE_CORPUS_CENSUS), []);
  const count = (body: string) => wholeCorpusCalls({ name: "x", file: "x", body });
  for (const [reader, optionIndex] of Object.entries(WHOLE_CORPUS_READERS)) {
    const args = Array.from({ length: optionIndex }, () => "input");
    assert.equal(count(`${reader}(${args.join(", ")});`), 1, `${reader}: no options`);
    assert.equal(count(`${reader}(${[...args, "opts"].join(", ")});`), 1, `${reader}: nonliteral options`);
    for (const bound of ["since", "sinceTs", "maxRotations", "rotationWindowMs", "selectRotation"]) {
      assert.equal(count(`${reader}(${[...args, `{ ${bound}: value }`].join(", ")});`), 0, `${reader}: ${bound}`);
      assert.equal(count(`${reader}(${[...args, `{ ${bound} }`].join(", ")});`), 0, `${reader}: shorthand ${bound}`);
      assert.equal(count(`${reader}(${[...args, `{ keep: (row) => test(row, { ${bound}: value }), step: steps }`].join(", ")});`), 1,
        `${reader}: a nested property is not a bound`);
    }
    assert.equal(count(`${reader}(${[...args, "{ pattern, step, satisfied: (seen) => seen.has(step), rotationRecords }"].join(", ")});`), 1);
    assert.equal(count(`export function ${reader}(input) {}`), 0, "a definition hands nothing over");
    const planted = fns.map((f) => f.name === "routeAdaptiveLifetimePressure"
      ? { ...f, body: `${f.body}\n ${reader}(${args.join(", ")});` } : f);
    const named = refusals(planted, WHOLE_CORPUS_LOOP_BASELINE, WHOLE_CORPUS_CENSUS);
    assert.ok(named.some((r) => /^routeAdaptiveLifetimePressure makes 1 whole-corpus ledger read\(s\).*not in WHOLE_CORPUS_LOOP_BASELINE/.test(r)), reader);
  }
  const viaWrapper = fns.map((f) => f.name === "routeAdaptiveLifetimePressure" ? { ...f, body: `${f.body}\n readFlowLedger(stateDir, since);` } : f);
  assert.match(refusals(viaWrapper, WHOLE_CORPUS_LOOP_BASELINE, WHOLE_CORPUS_CENSUS).join("\n"), /^routeAdaptiveLifetimePressure makes 1 whole-corpus ledger read\(s\)/);
  assert.ok(WHOLE_CORPUS_LOOP_BASELINE.readFlowLedger! > 0, "a real unbounded caller holds a row");
  const bounded = fns.map((f) => f.name === "readFlowLedger" ? { ...f, body: "readLedgerUnionRecordsSync(stateDir, { sinceTs });" } : f);
  const reach = loopReachable(bounded, "daemonCommand");
  const lowered = Object.fromEntries([...population(bounded, wholeCorpusCounter(bounded))].filter(([name]) => reach.has(name)));
  assert.ok(!Object.hasOwn(lowered, "readFlowLedger"), "bounding the wrapper retires its row");
  assert.equal(lowered.runFlowGardener, WHOLE_CORPUS_LOOP_BASELINE.runFlowGardener! - 1, "its caller loses only that whole-corpus call");
  assert.deepEqual(refusals(bounded, lowered, WHOLE_CORPUS_CENSUS), [], "bounding the call removes its row in the same change");
});

test("W1-T13416 criterion 4: measured rows are exact and no build-base row from origin/main is lowered or removed", () => {
  const fns = loopCensusFunctions();
  const reach = loopReachable(fns, "daemonCommand");
  for (const [table, census] of [[SYNC_LEDGER_SCAN_LOOP_BASELINE, LEDGER_SCAN_CENSUS], [WHOLE_CORPUS_LOOP_BASELINE, WHOLE_CORPUS_CENSUS]] as const) {
    const measured = Object.fromEntries([...population(fns, census.prepare?.(fns) ?? census.count)].filter(([name]) => reach.has(name)));
    assert.deepEqual(table, measured, `${census.table} starts at today's measured counts`);
    for (const [name, row] of Object.entries(table)) assert.ok(Number.isInteger(row) && row > 0, name);
    const [name, row] = Object.entries(table)[0]!;
    assert.match(refusals(fns, { ...table, [name]: row + 1 }, census).join("\n"), new RegExp(`^${name} makes .* < row ${row + 1}`));
    assert.match(refusals(fns, { ...table, [name]: row - 1 }, census).join("\n"), new RegExp(`^${name} makes .*above its ${census.table} row`));
    const { [name]: _removed, ...without } = table;
    assert.match(refusals(fns, without, census).join("\n"), new RegExp(`^${name} makes .*not in ${census.table}`));
  }
  // Preservation fixture copied from origin/main at build base ff7316ef6fa80f1c6f2b55071d61fb8b1c938f55:
  // 88 names / 128 sites. Frozen evidence avoids depending on a runner's refs or fetch depth.
  const previous: Readonly<Record<string, number>> = {
    armIfVerdictPermitsAsync: 1,
    assertConfiguredMergeUnheld: 1,
    buildHeadroomRecoveryCandidates: 1,
    buildInboxDraftHook: 1,
    buildMainHealthRung: 6,
    buildQueueJudgeSources: 1,
    buildRedesignSources: 1,
    buildSweepEffects: 10,
    buildSweepLightHook: 2,
    closeRecoveredEscalation: 1,
    createIncrementalLedgerUnion: 2,
    createLiveLedgerTail: 3,
    daemonBreakerRunbookHost: 1,
    daemonCommand: 3,
    daemonCrashSentinel: 2,
    daemonDefaultBuildSweepHook: 1,
    daemonEvidenceCoverageInput: 1,
    depReviewCommand: 1,
    disposeDisarm: 1,
    escalateCircuitBreak: 1,
    escalateCrashLoop: 1,
    escalateDiskHeadroomBreach: 1,
    escalateHeadroomParkCeiling: 1,
    escalateHeadroomReserve: 1,
    escalatePostReviewStall: 1,
    escalateQuotaExhaustion: 1,
    escalateReplayStranded: 1,
    escalateStarvation: 1,
    escalateStarvationCleared: 1,
    evaluateDispatchBreakerDetailed: 1,
    fixCommand: 2,
    fixRoundClaimEnded: 1,
    inboxCommand: 1,
    judgeDispatchBreak: 1,
    ledgerClassTier: 1,
    memoryReadTrackerFor: 1,
    mergeAtListHead: 1,
    observeAdmissionFlow: 1,
    openPrViewSteps: 1,
    probeOpenPrMerges: 1,
    productionGardenerOverseerPorts: 2,
    productionIssueRevalidationPorts: 1,
    productionMachineFilingJudgePorts: 2,
    productionMechanicalPort: 1,
    productionOpportunityOutcomePorts: 1,
    queueGovernorGateFor: 1,
    readDocketLedgerCorpus: 1,
    readFixRoundArchiveRows: 1,
    readFlakeIncidentRows: 1,
    readFlowLedger: 2,
    readLadderRecords: 1,
    readLedgerUnionBounded: 2,
    readLedgerUnionRecordsMemoized: 1,
    readLiveLedgerRecords: 1,
    readMergeCreditedTaskIds: 2,
    readMergeCreditedTaskIdsAsync: 1,
    readOperatorAgentUnion: 1,
    readRestartHistoryLines: 1,
    readSelectorShadowObservations: 1,
    readTargetExecution: 1,
    readTestGardenFlakeRows: 1,
    realArmDeps: 1,
    reapBranchesSteps: 1,
    receiptOrphanedAssignments: 1,
    recordRoutingExperimentResults: 1,
    recordWorkerProvidersAtStart: 1,
    registryThreadItems: 1,
    releaseBreaker: 1,
    reportSilentHostLocks: 1,
    reviewCommand: 1,
    runDaemon: 2,
    runDeploymentBakeoff: 1,
    runDigestCadenceReport: 1,
    runFixRung: 12,
    runReview: 1,
    runTaskBody: 2,
    runWorkerStallDetectorRung: 1,
    stageSkillLifecycleForAction: 1,
    staleBodyFindingsForTick: 1,
    terminalKeysInArchives: 1,
    terminalUncreditableHeads: 1,
    triageClaimSweepForPass: 1,
    triageCommandLocked: 1,
    updatedForWorkflowFromLedger: 1,
    verifyStalledTask: 1,
    withRequeueReceipts: 1,
    withdrawArmIfVerdictRefuses: 1,
    withheldReviewsSince: 1,
  };
  assert.equal(Object.values(previous).reduce((sum, n) => sum + n, 0), 128, "the frozen corpus matches its measured total");
  // W1-T18902: the exact census above has such a function's row deleted, so it is named here instead.
  // W1-T18962: the queue governor takes the sweep's incremental rows and scans no whole ledger either.
  // W1-T18978: the open pull request views and the arm step take those rows too, and so does one read of buildSweepEffects.
  // An escalation's class tier comes from kept rows as well: one repair spent 8 min 41 s on that scan (2026-12-28).
  const scansNow: Readonly<Record<string, number>> = {
    buildSweepEffects: 9, ledgerClassTier: 0, openPrViewSteps: 0, productionOpportunityOutcomePorts: 0,
    queueGovernorGateFor: 0, readMergeCreditedTaskIds: 0, realArmDeps: 0, recordRoutingExperimentResults: 0,
  };
  const awaited = Object.keys(scansNow);
  assert.deepEqual(loweredRows(previous, SYNC_LEDGER_SCAN_LOOP_BASELINE), awaited, "every original ledger row is preserved, except those whose function makes fewer synchronous scans now");
  const measured = population(fns, syncScanCalls);
  for (const name of awaited) {
    assert.equal(reach.has(name) ? measured.get(name) ?? 0 : 0, scansNow[name], `${name} makes ${scansNow[name]} synchronous ledger scans on the loop`);
  }
  const first = Object.keys(previous)[0]!;
  assert.deepEqual(loweredRows(previous, { ...SYNC_LEDGER_SCAN_LOOP_BASELINE, [first]: previous[first]! - 1 }), [first, ...awaited], "a lowered old row fails");
  const { [first]: _removed, ...without } = SYNC_LEDGER_SCAN_LOOP_BASELINE;
  assert.deepEqual(loweredRows(previous, without), [first, ...awaited], "a removed old row fails");
});

test("W1-T19211 criterion 1: openPrViewSteps names no synchronous merge-credit reader", () => {
  const views = loopCensusFunctions().find((fn) => fn.name === "openPrViewSteps");
  assert.ok(views);
  assert.doesNotMatch(codeOnly(views.body), /\breadMergeCreditedTaskIds\b/);
});

test("W1-T19212 criterion 1: reap-branches names no synchronous merge-credit reader and has no synchronous wrapper", () => {
  const fns = loopCensusFunctions();
  const reap = fns.find((fn) => fn.name === "reapBranchesSteps");
  assert.ok(reap);
  const body = codeOnly(reap.body);
  assert.equal(body.match(/\breadMergeCreditedTaskIds\b/)?.[0], undefined, "the steps name only the injected reader");
  assert.ok(/\bopts\.readCredit\(/.test(body), "the steps call the injected reader");
  assert.ok(!fns.some((fn) => fn.name === "reapBranchesCommand"));
});

test("W1-T19212 criterion 2: the reap-branches command entry awaits reapBranchesCommandAsync", () => {
  const source = readFileSync(join(REPO_ROOT, "src/run-task.ts"), "utf8");
  const entry = source.match(/^\s*\["reap-branches",.*$/m)?.[0].trim();
  assert.equal(entry, '["reap-branches", async (rest) => await reapBranchesCommandAsync(rest)],');
});

function openPrCreditFixture() {
  const task = (id: string, depends_on: string[] = [], status: Task["status"] = "queued"): Task => ({
    id, title: id, repo: "r", depends_on, status, type: "implement", verify: "auto", risk: "medium", attempts: 0,
  });
  const subjects = [
    task("W1-T192111", ["W1-T192115", "W1-T192116"]),
    task("W1-T192112", ["W1-T192115", "W1-T192117"]),
    task("W1-T192113", ["W1-T192118"], "blocked"),
    task("W1-T192114", ["W1-T192116"]),
  ];
  const tasks = [...subjects, ...[5, 6, 7, 8].map((n) => task(`W1-T19211${n}`)),
    task("W1-T192119", ["W1-T192120"])];
  const openPrRows = subjects.map(({ id }, i) => ({
    number: i + 1, url: `https://github.com/o/r/pull/${i + 1}`,
    headRefName: `run-${id}-1790522000000`, headRefOid: String(i + 1).repeat(40),
    updatedAt: new Date().toISOString(), body: `Remudero-Task: ${id}`, autoMergeRequest: null,
  }));
  return {
    openPrRows,
    heldPlan: () => ({ tasks, byId: new Map(tasks.map((t) => [t.id, t])) }),
    isMerged: (t: Task) => t.id === "W1-T192116",
    fetchAsync: async () => [],
    requiredContexts: () => ["ci-gate"],
    readCiGateRequired: () => [],
  };
}

test("W1-T19211 criterion 2: the batched credit read names only ids a subject's corroboration asks for", async () => {
  const ledgerPath = join(tmpdir(), "unused-w1-t19211-ledger.ndjson");
  const fixture = openPrCreditFixture();
  const reads: string[][] = [];
  const readCredited = async (path: string, { candidates }: { candidates: ReadonlySet<string> }) => {
    assert.equal(path, ledgerPath);
    reads.push([...candidates].sort());
    return { credited: new Set<string>() };
  };
  const views = await buildOpenPrViewsAsync("o", "r", ledgerPath, { ...fixture, readCredited });
  assert.equal(views.length, 4);
  assert.deepEqual(reads, [["W1-T192115", "W1-T192117"]]);
  await buildOpenPrViewsAsync("o", "r", ledgerPath, { ...fixture, isMerged: () => true, readCredited });
  assert.equal(reads.length, 1, "an empty union skips the reader");
});

test("W1-T19211 criterion 3: a credited unmet dependency clears the resequence reason as before", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t19211-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, JSON.stringify({ step: "verdict.merged", task_id: "W1-T192115" }) + "\n");
  const fixture = openPrCreditFixture();
  const expected = [
    [undefined, undefined],
    ["unmet dependency in the current plan: W1-T192117", ["W1-T192117"]],
    ["blocked in the current plan", undefined],
    [undefined, undefined],
  ];
  const reasons = (views: Awaited<ReturnType<typeof buildOpenPrViewsAsync>>) =>
    views.map((view) => [view.planResequenceIneligible, view.planResequenceUnmetDependencies]);
  assert.deepEqual(reasons(await buildOpenPrViewsAsync("o", "r", ledgerPath, fixture)), expected);
  let reads = 0;
  const views = await buildOpenPrViewsAsync("o", "r", ledgerPath, {
    ...fixture,
    readCredited: async (path, opts) => {
      reads += 1;
      return await readMergeCreditedTaskIdsAsync(path, opts);
    },
  });
  assert.equal(reads, 1);
  assert.deepEqual(reasons(views), expected);
});
