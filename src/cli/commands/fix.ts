/** The fix verb and its exclusive helpers, moved from the entrypoint (W1-T9337). */
import { measurementReportLines } from "../../lib/build-measurement.js";
import { catalogTaskContract, findTaskInCatalogs, type TaskLookupOptions, type TaskLookupResult, type CatalogTaskContract } from "../../lib/task-lookup.js";
import { planDestinationRepository } from "../../lib/plan-destination.js";
import { GENERIC_EXIT_CODE, RmdError } from "../../lib/errors.js";
import type { RunTaskCommandHost, GitRunner, CiGateOutcome, ReviewRunResult, FixRungOutcome, LiveHeadResult, WorktreeSnapshot, FixRebaseMergeFacts, FixRoundCommit, CensusPushRefusal, FixRoundPushReceipt } from "./run-task-verb.js";
import { buildBaseProofDir, buildBaseProofDirAsync, releaseBaseProofDir, resolveProofPathsAtTree, resolveVitestLeafCandidates, type BaseProofDir } from "../../lib/check-proof.js";
import { ciRedCriteria, ciRedMayAnswer, decideFixReproduction, measureFixReproduction, reproductionCriteria, type FixReproductionDecision } from "../../lib/fix-reproduction-check.js";
import { buildFixProgressInput as buildShadowFixProgressInput, FIX_PROGRESS_REDESIGN_SITE, newFindingsRedesignReason, NEW_FINDINGS_REDESIGN_REASON, progressNotYet, conflictRoundProgressVerdict, fixRoundCapabilityFor, judgeFixProgress, resolveFixProgress, rowPrNumber, type FixProgressJudge, type FixProgressNotYet, type FixProgressResult, type FixProgressVerdict, type FixProgressWorkerProofResult, reviewerProofFailures, unfiledScopeGrant, UNFILED_SCOPE_GRANT_ANSWER } from "../../lib/fix-progress-judge.js";
import { openEscalationRelease, PARKED_PR_REMEDY_STEP } from "../../lib/parked-pr-remedy.js";
import { buildFixProgressInputWithHostedProofs, changedPathsOutsideDeclaredFiles, conflictRoundHeldHead, createEscalationTriageHistoryReader, fixRoundArchiveRows, readHostedFixProofResults, readSweepRepairHistory, reservePlanRepairTaskId, timedFixStage, type HostedFixProofReader } from "../../lib/sweep.js";
import { parseWhitelistedProof, execWhitelistedProofAsync, proofChildCommand, buildProofEnv, proofChildEnv, proofSandboxArgv, proofSandboxStatus, resolveNameFilteredCandidatesAsync, type AsyncProofSpawner } from "../../lib/review.js";
import { execFileRouted } from "../../lib/spawn-helper.js";
import { buildAffectedSuitesGraph } from "../../lib/affected-suites.js";
import { sourceTextReaderOf } from "../../lib/source-text-readers.js";
import { authorTestRunnerArgs } from "../../lib/test-run-timeout.js";
import { fixLaneCompiledSourceStore, withCompiledSources } from "../../lib/compiled-source-store.js";
import { targetProfileFor } from "../../lib/target-profiles.js";
import { acquireProofCpuAdmission } from "../../lib/test-slot.js";
import { LoopBoundedChildTimeout } from "../../lib/loop-bounded-child.js";
import { BASE_REPRODUCTION_MAX_FILES, boundedBaseProbeReason, baseReproductionFiles, decideBaseReproduction, mainCiGreenSha, mainFailingTestFiles, standingClearProbe, type BaseProbeFile, type BaseProbeResult } from "../../lib/base-reproduction.js";
import { assessRefreshClearance, failingRuleSuitesFromCiFailures, mainPathsReachingRed, testsReproducedAcrossJobs, topLevelTapFailures, REFRESH_CLEARANCE_STEP, refreshClearanceFields, refreshedOnSameRed, refreshRecordsFromLedger } from "../../lib/base-reproduction.js";
import { refusedTestScopeNote, scopeRefusedTestPaths } from "../../lib/fix-test-scope.js";
import { anchoredFindingDispositions, anchoredFixOutcome, decideFixOutcomeAction, fixRoundFlakeRetryRows, readRedAttribution, scopeReroutedFields,
  FIX_LEDGER_PATH_CAP, type FixOutcome as TypedFixOutcome, type ScopeAtCatalogMain, SCOPE_CONTRACT_MOVED_SUBTYPE, undeclaredPathsLedgerFields } from "../../lib/fix-outcome.js";
import { fixRoundBaseHead, publishedAdvanceDecision } from "../../lib/fix-round-base.js";
import { CENSUS_RENAME_DODGE, readRenameDodgeRound, renameDodgeRefusal } from "../../lib/fix-round-rename-dodge.js";
import { acceptanceProofTargets, ASSERTION_DROP, ASSERTION_TEST_FILE, proofHeldAssertions, readAssertionDropRefusal, type ReplacedPin } from "../../lib/fix-round-assertion-drop.js";
import { outdatedTestNote, PIN_REQUEST_STEP, PIN_REQUEST_TRIAL_END_MS, pinRequestJudgeInput, pinRequestKey, pinRequestRefusedBefore, pinsThatAdmit, rulePinRequest } from "../../lib/fix-pin-request.js";
import { PROOF_ANCHOR_LOST, PROOF_TEST_LOST, readProofAnchorRefusal, readProofTestLossRefusal } from "../../lib/fix-round-proof-anchor.js";
import { INVARIANT_DROP, readInvariantDropRefusal } from "../../lib/fix-round-invariant-drop.js";
import { RepairPlace, startEarlyMergedTypecheck, typecheckPartialRepair, type PartialRepairTypecheck, type MergedTypecheckPorts } from "../../lib/merge-probe.js";
import { admittedFixTestPaths } from "../../lib/fix-test-scope.js";
import { readFixScopeHistory } from "../../lib/fix-scope-history.js";
import { CONFLICT_REPAIR_HANDOFF_REASON, fixRungInputFields, fixRungRedCheckFields, fixRungInputsUnchanged, productionFixProgressJudge, CHECK_REQUEUE_DEFERRED_STEP, CHECK_REQUEUE_STEP, jobRequeueOutcome, checksFailedAgainAfterRerun, requeuedCheckKeysFromLedger, type JobRequeueOutcome } from "../../lib/sweep.js";
import { requireGhVersion, ghExec, ghJsonAsync } from "../../lib/github-transport.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parse, type AnyNode, type CallExpression, type Expression, type Super } from "acorn";
import { loadConfig, type Config, type WorkerProviderId } from "../../lib/config.js";
import { prepareGithubEvidenceBlock } from "../../lib/github-evidence.js";
import { prepareCodeMapLine } from "../../lib/code-map.js";
import { prepareLedgerEvidenceBlock } from "../../lib/ledger-evidence.js";
import { ledgerPathFor } from "../../lib/ledger-path.js";
import { isPrMergedNow, mergeTargetFromPrUrl } from "../../lib/arm-auto-merge.js";
import { ciFailureLedgerEntry, conflictedFilePaths } from "../../lib/ci-friction-gardener.js";
import { SUPERSEDED_RED_STAND_DOWN } from "../../lib/fix-lane-gardener.js";
import { billingMode } from "../../lib/env.js";
import { FIX_MODE_RULES, bodyCoverageSelfHealCriteria, deriveFixMode, fixScopeRegime, outOfDeclaredScopeFiles, ownTscDiagnostics, renderFixPrompt, renderFixReproductionRequired, renderPrerequisitePrPrompt, sameHeadReviewUnmet, type FixEvidence, type FixMode, type FixReviewFinding } from "../../lib/prompt-render.js";
import { bakedClosureCatalogDetails } from "../../lib/baked-closure-catalog.js";
import { escalateWithJudge, escalationCause, escalationContractRevision, operatorNotifyLogins, realEscalationJudge, escalationHeadSha, openEscalationStandDownReason, fixEscalationDedupKey, findDuplicateEscalations, taskContractRevision, taskSemanticRevision, type Escalation, type EscalationDedupKey, type IssueGateway, type OpenIssue } from "../../lib/escalate.js";
import { fetchSinglePrRest, codeqlCheckFailed, hydrateCodeqlHeadAlertsSteps, CODEQL_CHECK_NAME, SECURITY_MERGE_POLICY_CONTEXT, createPlanFilingFileCache, hydratePlanFilingFilesSteps, type GhApiFetcher, rollupForAsync } from "../../lib/open-prs-rest.js";
import { codeqlAlertsReadDue, securityArmRefusalAtHead } from "../../lib/pr-blocker.js";
import { leftToPersonRecorder } from "../../lib/left-to-person.js";
import { remedyFilesForFailingChecks, type RemedyFileForGate } from "../../lib/ci-parity.js";
import { ratchetEmittedSteps } from "../../lib/merged-ratchet-worker.js";
import { isSelfServeBaseline, judgeSelfServeRound, selfServeBaselinesForFailures, selfServedRemedies } from "../../lib/baseline-self-serve.js";
import { isInPlanScope } from "../../lib/plan-architect.js";
import { planFilingFixRoundRefusal, readPlanFilingFixRoundInput } from "../../lib/plan-filing-fix-guard.js";
import { createPlanPrRest, probeExistingPlanPr, renderAcceptanceBlock } from "../../lib/plan-pr-emitter.js";
import { findTaskShard, parseProofAmendmentProposal, requestProofAmendment, requestOpsScopeAmendment, opsScopeRequestMissing, requestScopeAmendment, isUngrantableInstrumentPath, instrumentScopeForRound, SCOPE_AMENDMENT_RETRYABLE_REFUSALS, SCOPE_GRANTABLE_INSTRUMENTS, saveScopeAmendmentWork, restoreScopeAmendmentWork, ScopeRecoveryConflictError, type OpsScopeAmendmentIo, type ScopeAmendmentOutcome, type ScopeAmendmentRequest, type ProofAmendmentOutcome } from "../../lib/proof-amendment.js";
import type { ProductionPlanGardenOpsOptions } from "../../lib/plan-gardener.js";
import { appendLedger, isSpawnInfraBlockedError, LEDGER_COST_TAG_INFRA } from "../../lib/ledger.js";
import { PR_TERMINAL_STEP, prUrlKey } from "../../lib/ledger-carry.js";
import { ledgerRowsFor } from "../../lib/ledger-union.js";
import { setDanglingRefRepairLog } from "../../lib/git-fetch-retry.js";
import { systemClock, type Clock } from "../../lib/clock.js";
import { RUN_ID_ENV } from "../../lib/worker-containment.js";
import { buildFixSelfCheckPrompt, decideFixSelfCheck, fixSelfCheckUnclearedLines, metCriteriaForFix, readSelfCheckBound, recordSelfCheckProofs, runBoundedFixSelfCheck, selfCheckBoundFields, selfCheckProofFields, selfCheckStalled, type FixSelfCheckDecision, type FixSelfCheckRunArgs, type FixSelfCheckRunResult, type SelfCheckProofRunner } from "../../lib/fix-self-check.js";
import { observeFeedbackInputs, type AdmissionObserver } from "../../lib/contributor-admission.js";
import { observeContributorAdmission } from "../../lib/arm-auto-merge.js";
import { observeAdmissionDisposition } from "../../lib/action-executor.js";
import { fixLaneBenchmarkWork, taskRecordBenchmarkWork } from "../../lib/benchmark-run.js";
import { captureCiRemedyComponent, EXPECTATION_REWRITE, readExpectationRewriteRefusal, recordCiRemedyExecution, skipBaseInheritedRound,
  testSourceAsJs, typeScriptReadMode, type TypeScriptReadMode, upsertCiRemedyRoundComment, type CiRemedyExecution } from "../../lib/ci-remedy-execution.js";
import type { RiskJudgeInput, RiskJudgeVerdict } from "../../lib/risk-judge.js";
import { loadPlan, loadPlanAtRefAsync, readReplacedPins, visibleCriteria, type AcceptanceCriterion, type Plan } from "../../lib/plan.js";
import { loadMounts, mountsPath, resolveClaudeModelAlias, type Mount } from "../../lib/mounts.js";
import { codexCapabilityBelow, codexCapabilityForRequestedModel, spawnCodexWorker, spawnOpenWeightWorker,
  type ProviderCapacity } from "../../lib/worker-provider.js";
import { readClaudeModelHealth, resolveClaudeModelHealth } from "../../lib/claude-model-health.js";
import { assertLiveSpawnAllowed } from "../../lib/spawn-guard.js";
import { readFileIfExists } from "../../lib/fs-race-safe.js";
import { FIX_PROMPT_LESSON_ASSIGNMENT, FIX_PROMPT_LESSON_FILE, fixPromptLessonArm, fixPromptLessonForRound,
  parseFixPromptLessonState, promptWithFixLesson } from "../../lib/experiment-promotion.js";
import { FIX_MODE_RED_SOURCE, fixArmEvidence, fixRedKindOf, fixStoodAsideContextFields, fixRoutingWeights, invalidateFixRoutingEvidence, readFixRoutingRows, type FixLearnedArms, type FixRoutingContext } from "../../lib/fix-routing-learner.js";
import { currentStallDepth, economicsGaps, economicsRedSet, fixRoundEconomics, roundEconomicsFields, shadowRowsOfPr } from "../../lib/fix-round-economics.js";
import { loadInjectableSkills, observeSkillSelection, renderSkillsPart, SKILL_FIX_TASK_TYPE, SKILL_WITHHOLDING_SHARE, skillWithheldUnderRetirement, stagedSkillRetirements } from "../../lib/skill-workshop.js";
import { SKILL_ARM_EPOCH, TASK_ARM_UNIT, taskArmWithheld } from "../../lib/task-arm.js";
import { DEFAULT_KNOWLEDGE_BUDGET_CHARS } from "../../lib/learnings.js";
import { resolveRepoLayout } from "../../lib/repo-layout.js";
import { fixLearningsInjection, type FixLearningsRound } from "../../lib/fix-learnings-shadow.js";
import { fixLearningsRoundsToGreen } from "../../lib/fix-rounds-to-green.js";
import { FIX_HOLD_ENGAGED_STEP, FIX_HOLD_RELEASED_STEP, fixHoldFromLedger, describeHoldSetter, type PlanCriteriaAtHeadResult, recognizeChangesetClaims, acceptanceAuthorTimeCheck, acceptanceBlockRegion, extractTaskTrailerId, parseAcceptanceBlock, bodyProofSetDivergence, reviewLedgerKeyFor, UNFILED_RUN_SENTINEL, reviewInputDigest, reviewLedgerReasons, resolvePlanCriteriaAtHeadAsync, type CriterionVerdict } from "../../lib/review.js";
import { repairedProofsAreSafeToPush, diagnoseUnrunnableProofs, renderBodyDefects } from "../../lib/body-repair.js";
import { diffAnchor, removedLineAbsentCriterion } from "../../lib/main-repair-acceptance.js";
import { lockfileInstall } from "../../lib/merged-head-check.js";
import { recordHeadProviderAfterPush } from "../../lib/review-provider-provenance.js";
import { headProviderClaimsOf, noteWriter, selfCheckReviewerFields, selfCheckReviewerPreference } from "../../lib/review-cross-lab.js";
import { ghRequiredStatusCheckContexts, readLedgerLines, taskIdFromRunBranch } from "../../lib/status.js";
import { withCodeqlAlertEvidence, CODE_SCANNING_FALSE_POSITIVE_STEP, DEFAULT_SWEEP_POLICY, decideRedBaseRefresh, isCiHarnessPath, actionableGateFailuresFromReasons, dispatchFixSpent, fixRoundNotRunReason, checksStateFromRollup, earlyRedEvidenceRollup, checksPendingSinceFromRollup, deriveDisposition, fixRoundTally, refusalRecurredAfterRuling, refusedTwiceOverride, repeatedFixRefusalReason, buildFixProgressInput, flakeClaimsForHead, isBlockedCi, renderClarificationQuestion, redQualityGateNames, stillRedRequiredNames, terminalStateReason, type ActionableGateFailure, type CiFailure, type RedBaseRefreshFacts, type LiveStateResult, type OpenPrView, type RollupCheckEntry, type ProofDiscriminationEvidence, type SweepDeps, type SweepPolicy, proofDiscriminationEvidenceFromCriteria, REGENERABLE_ARTIFACT_GENERATORS, ADDITIVE_REGISTRATION_SURFACES, type RegistrationChange, hasCapturedMergeConflictEvidence, clearedConflictEscalationCause, withPrAddedVerbs, isVerbRegistrationPath, ownVerbRegistrationPaths, VERB_REGISTRATION_PATHS, COMMAND_REGISTRY, commandVerbsAddedByDiff } from "../../lib/sweep.js";
import { forcedRefreshFields, REFRESH_DECIDED_STEP } from "../../lib/refresh-value.js";
import { detectReviewFalseBlock, detectCiLogVerdictUnchanged, shouldSelfHealNothingChanged } from "../../lib/fix-rung-classify.js";
import { censusRefusalRepairable, censusRetryLines } from "../../lib/fix-census-retry.js";
import { readCiGateRequiredNames, readPostedGates, resolveCiGateRequiredSource } from "../../lib/ci-gate-required.js";
import { FIX_CI_WAIT_HANDOFF_STEP, gateScopeExceededPaths, mergeBaseScopeQuotedPaths, SCOPE_EXCEEDED_GATE_REFUSAL, pendingChecksField, pendingForJudge, pendingQualityGateNames, type FixCiWaitHandoff, type FixDispatchEvidence, type LiveRoundHandoff } from "../../lib/sweep.js";
import { dropDerivativeAggregateCiFailure } from "../../lib/derivative-ci-failure.js";
import { anchoredCommitMessage, ghJson, parseReport, WorkerAbandonedError, foreignTreeStandDownReason, workerTranscript, worktreeAdd, worktreeRemove, resolveWorkerCapabilities, type SpawnWorkerArgs, type ForeignTreeStandDown, type RegisteredWorktree, type WorkerResult, workerContinuation, describeWorkerAdmissionHold, type WorkerAdmissionHold } from "../../lib/worker.js";
import { fleetAdmissionHold } from "../../lib/fleet-control.js";
import { hostWorktreeGit, hostWorktreeGitAsync, WorktreePointerRefusedError } from "../../lib/worktree-git.js";
import { observeComputedPlacement } from "../../lib/test-path-resolver.js";
import { recordInstrumentGrantShadow } from "../../lib/instrument-grant.js";
import { declaredCommentGrants, declaredGateGrants, gateGrantFile, gateLooseningRefusal, isGateJudgedPath, mergedJudgeSettled, readPrConversation, type PrConversation } from "../../lib/fix-round-gate-loosening.js";
import type { MergeConflictEvidence } from "../../lib/merge-state.js";
import { runStepsAsync, runStepsSync } from "../../lib/git-push.js";
import { FIX_CASH_TOOLS, FIX_WORKER_TOOLS, FIX_WORKER_TOOLS_HARNESS_COMMITS, judgeResolutionKeepsThePr, RESOLUTION_EMPTIED_DIFF_REASON } from "../../lib/fix-fence.js";
import { assertLiveWriteAllowed } from "../../lib/live-write-guard.js";
import { repoRoot, resolveOwnerRepo } from "../../lib/repo-location.js";
import { extractRefusal, refusalExcerptForNeedsDesign, refusalExcerptFromFixReport } from "../../lib/refusal-amendment.js";
import { activeNewPathScopeRefusal, newPathScopeRefusalPaths } from "../../lib/refusal-amendment.js";
import type { CriterionRefusalClass } from "../../lib/review.js";
import type { OpsMergeBaseScope } from "./review.js";
import { reviewTaskTrailerId } from "../../lib/untasked-review.js";
import { flagValue, unknownArgError } from "../../lib/cli-args.js";
import { type RawOpenPr, type StrikeRegime, classifyPlanFiling, currentStrikeRegimeFor, defaultCiJobLogFetchAsync, deriveStrikeHistory, fetchCiFailures, fetchCiFailuresAsync, isPlanOnlyFilingPr, priorStrikesFor, remedyGeneratorNamedInLog, resolveReviewTaskId, reviewStateFromRollup, reviewSummaryFromLedger, reviewVerdictPostedAtFromRollup, unmetFromLedger } from "../../lib/tick-read-worker.js";

/** W1-T14234: adapters without PR context use this optional stand-down check just before pushing. */
export const prePushStandDown = new AsyncLocalStorage<(headSha: string | undefined) => Promise<string | undefined>>();

// Functions kept in the entrypoint arrive through this seam, as in DaemonCommandHost.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HostFn = (...args: any[]) => any;
export interface FixCommandHost {
  readonly ACCEPTANCE_GATE_BODY_REPAIR_FALLBACK: AcceptanceCriterion[];
  readonly CENSUS_PUSH_CHECK: RunTaskCommandHost["CENSUS_PUSH_CHECK"];
  readonly CENSUS_PUSH_NEVER_BYPASS: RunTaskCommandHost["CENSUS_PUSH_NEVER_BYPASS"];
  readonly CENSUS_SNAPSHOT_ENV: RunTaskCommandHost["CENSUS_SNAPSHOT_ENV"];
  readonly FIX_RUNG_GATE_REMEDY_SCOPE_DEADLOCK_DISPOSITION: "gate_remedy_scope_deadlock";
  readonly FixRoundPushError: RunTaskCommandHost["FixRoundPushError"];
  readonly GIT_UNTRACKED_FILES_ALL: string;
  readonly MERGE_HEAD_ABSENT_REASON: string;
  readonly MERGE_UP_TO_DATE_REASON: string;
  readonly MISSING_COMMIT_MESSAGE_REASON: RunTaskCommandHost["MISSING_COMMIT_MESSAGE_REASON"];
  readonly PLAN_SCOPE_PATHS: string;
  readonly USAGE: string;
  readonly acceptanceGateBodyRepair: HostFn;
  readonly addedTestCriterion: HostFn;
  readonly addedTestFilesAtHead: HostFn;
  readonly archiveWorkerTranscript: RunTaskCommandHost["archiveWorkerTranscript"];
  readonly readArchivedFixTranscript: (
    root: string, taskId: string, source: NonNullable<FixCiWaitHandoff["transcript"]>,
  ) => Promise<string>;
  readonly buildBaseReproductionProbe: RunTaskCommandHost["buildBaseReproductionProbe"];
  readonly buildImportClosureRead: HostFn;
  readonly buildProofAmendmentGitOps: RunTaskCommandHost["buildProofAmendmentGitOps"];
  readonly buildProofAmendmentWritePorts: RunTaskCommandHost["buildProofAmendmentWritePorts"];
  readonly buildOpsScopeAmendmentIo: (config: Config, publicRepo: { owner: string; repo: string }, log: FixRungOptions["deps"]["log"],
    io?: Pick<ProductionPlanGardenOpsOptions, "landTaskFiles" | "planPrPreflight">) => OpsScopeAmendmentIo;
  readonly buildPinRequestJudge: (log: FixRungOptions["deps"]["log"]) => PinRequestJudgePorts;
  readonly requestFixScopeAmendment: (
    request: ScopeAmendmentRequest,
    ...args: Parameters<RunTaskCommandHost["buildProofAmendmentWritePorts"]>
  ) => Promise<ScopeAmendmentOutcome>;
  readonly buildSweepEffects: HostFn;
  readonly preserveInheritedCensusWork: RunTaskCommandHost["preserveInheritedCensusWork"];
  readonly readInheritedCensusContextAsync: RunTaskCommandHost["readInheritedCensusContextAsync"];
  readonly checkFixCensusSnapshotAsync: RunTaskCommandHost["checkFixCensusSnapshotAsync"];
  readonly ciEvidenceDisagreementObservation: HostFn;
  readonly ciGateState: RunTaskCommandHost["ciGateState"];
  readonly commandSyntax: HostFn;
  readonly commitsAhead: RunTaskCommandHost["commitsAhead"];
  readonly diffAnchoredFallback: HostFn;
  readonly diffSinceMergeBase: HostFn;
  readonly fetchPrBodyViaGh: RunTaskCommandHost["fetchPrBodyViaGh"];
  readonly fetchPrDiffFilesViaGh: RunTaskCommandHost["fetchPrDiffFilesViaGh"];
  readonly fixCensusAppliesToRepo: RunTaskCommandHost["fixCensusAppliesToRepo"];
  readonly fixRoundGitOwnership: RunTaskCommandHost["fixRoundGitOwnership"];
  readonly fixWorkerReceipt: RunTaskCommandHost["fixWorkerReceipt"];
  readonly fixWorkerRunId: RunTaskCommandHost["fixWorkerRunId"];
  readonly harnessCommitForShellLessWorker: RunTaskCommandHost["harnessCommitForShellLessWorker"];
  readonly harvestFollowupsFromReport: RunTaskCommandHost["harvestFollowupsFromReport"];
  readonly hostWorktreeGitResult: RunTaskCommandHost["hostWorktreeGitResult"];
  readonly mainTipViaGit: HostFn;
  readonly missingCommitLinePrompt: RunTaskCommandHost["missingCommitLinePrompt"];
  readonly prNumberFromRef: RunTaskCommandHost["prNumberFromRef"];
  readonly prUrlTarget: RunTaskCommandHost["prUrlTarget"];
  readonly proofRepairRoundRefusalInWorktree: RunTaskCommandHost["proofRepairRoundRefusalInWorktree"];
  readonly readHeadShaRest: RunTaskCommandHost["readHeadShaRest"];
  readonly readRegistrationChanges: RunTaskCommandHost["readRegistrationChanges"];
  readonly readWorktreeHeadReflog: RunTaskCommandHost["readWorktreeHeadReflog"];
  readonly requeueActionsJobSteps: HostFn;
  readonly spawnFixWorkerBounded: RunTaskCommandHost["spawnFixWorkerBounded"];
  /** W1-T20472: the observer that writes one repair worker's worker.activity rows. */
  readonly fixWorkerActivityObserver: (at: { ledgerPath: string; runId: string; taskId: string }, spawn: SpawnWorkerArgs,
    assignment: () => WorkerAssignment | undefined) => NonNullable<SpawnWorkerArgs["streamObserver"]>;
  readonly startShellLessMergeConflictMerge: RunTaskCommandHost["startShellLessMergeConflictMerge"];
  readonly updatePrBodyViaGh: HostFn;
  readonly dispatchBodyProofRepair: HostFn;
  readonly withPredecessorTranscriptCopies: RunTaskCommandHost["withPredecessorTranscriptCopies"];
  readonly workerBoundaryStack: RunTaskCommandHost["workerBoundaryStack"];
  readonly workerChangedPaths: (raw: string) => string[];
  readonly workerCreatedCurrentHead: RunTaskCommandHost["workerCreatedCurrentHead"];
  readonly worktreeHasUncommittedChanges: RunTaskCommandHost["worktreeHasUncommittedChanges"];
  readonly runFixSelfCheck?: (args: FixSelfCheckRunArgs) => Promise<FixSelfCheckRunResult>;
  /** W1-T18907: the self-check's proof runner; absent (as in production), each proof runs in an awaited check-proof child. */
  readonly runSelfCheckProof?: SelfCheckProofRunner;
  /** W1-T15064: a failing check's complete job log; absent (as in production), GitHub's job-log endpoint is read. */
  readonly readCiJobLog?: (owner: string, repo: string, jobId: string) => Promise<string>;
}

/** W1-T2272: exact check-run name used by body repair. Editing the body cannot fix unrelated CI failures. */
const ACCEPTANCE_AUTHOR_GATE_CHECK_NAME = "acceptance-author-gate";

/** Run acceptance on the worker host, with the proof runner's environment and concurrency. */
export const workerAcceptanceProofSpawner: AsyncProofSpawner = async (command, args, cwd, timeoutMs) => {
  const child = proofChildCommand(command, args);
  try {
    const result = await execFileRouted(child.file, child.args, { cwd, encoding: "utf8",
      env: { ...buildProofEnv(), NODE_V8_COVERAGE: undefined }, timeout: timeoutMs, killSignal: "SIGKILL" });
    return result.stdout;
  } catch (error) {
    const childError = error as { code?: unknown; status?: number };
    if (typeof childError.code === "number") childError.status = childError.code;
    throw error;
  }
};

/** The acceptance run belongs to the worker checkout and the committed head it will push. */
const workerProofIo = {
  readTree: async (cwd: string) => ({ head: (await hostWorktreeGitAsync(cwd, ["rev-parse", "HEAD"])).trim(),
    dirty: (await hostWorktreeGitAsync(cwd, ["status", "--porcelain"])).trim() !== "" }),
  spawn: workerAcceptanceProofSpawner,
};

type FixPreflightRefusal = { reason: "typecheck-red" | "affected-suite-red"; detail: string };
type FixPreflightResult = {
  unconfirmed?: string[]; healed?: string[]; reapplicable_heads?: string[]; main_paths_left_to_ci?: number; unread_head_reads?: number;
  /** W1-T20608: how long the suites and the waiting typecheck ran side by side. */
  typecheck_overlap_ms?: number;
} & (
  { outcome: "passed"; suites: number } | { outcome: "skipped"; reason: string }
  | { outcome: "head-moved"; moved_head_sha: string; reason: string; suites_ran: number }
  | { outcome: "partial"; reason: string; suites_selected: number; suites_ran: number; first_left_to_ci: string }
  | ({ outcome: "refused" } & FixPreflightRefusal));

/** W1-T16376: after suite selection, a timed-out preflight reports partial progress. Before selection it stays `skipped`. */
export function budgetEndedFixPreflight(reason: string, suites: readonly string[], ran: number): FixPreflightResult {
  if (suites.length === 0 || ran >= suites.length) return { outcome: "skipped", reason };
  return { outcome: "partial", reason, suites_selected: suites.length, suites_ran: ran, first_left_to_ci: suites[ran]! };
}

/** W1-T16376: rank suites by manifest costs. An absent or unreadable manifest preserves path order and suite membership. */
function fixSuiteCosts(root: string): ReadonlyMap<string, number> {
  const path = join(root, "scripts", "test-tier-manifest.json");
  if (!existsSync(path)) return new Map();
  let files: unknown;
  try {
    files = (JSON.parse(readFileSync(path, "utf8")) as { files?: unknown }).files;
  } catch {
    // Collapses a malformed manifest into "no measured costs": ranking only orders suites, so the same suites still run.
    return new Map();
  }
  if (files === null || typeof files !== "object") return new Map();
  return new Map(Object.entries(files).filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] >= 0));
}

/** W1-T16624: bound the wait by measured CI cost per coverage shard. Missing inputs leave the existing bound. */
export function ciSuiteAnswerMs(root: string): number | undefined {
  const workflow = join(root, ".github", "workflows", "ci.yml");
  if (!existsSync(workflow)) return undefined;
  const shards = Number(/name: coverage-shard \(\$\{\{ matrix\.shard \}\}\/(\d+)\)/.exec(readFileSync(workflow, "utf8"))?.[1]);
  const measured = [...fixSuiteCosts(root).values()].reduce((sum, ms) => sum + ms, 0);
  return shards > 0 && measured > 0 ? Math.ceil(measured / shards) : undefined;
}

/** W1-T16376: prioritize changed suites, source readers, then importers by measured cost. Break ties by path. */
export function rankFixSuites(suites: readonly string[], changed: ReadonlySet<string>, readers: ReadonlySet<string>,
  costs: ReadonlyMap<string, number>): string[] {
  const tier = (suite: string) => changed.has(suite) ? 0 : readers.has(suite) ? 1 : 2;
  const cost = (suite: string) => costs.get(suite) ?? Number.POSITIVE_INFINITY;
  return [...suites].sort((a, b) => tier(a) - tier(b) || (tier(a) === 2 ? cost(a) - cost(b) : 0) || (a < b ? -1 : a > b ? 1 : 0));
}

/** When importers exceed `leftMs`, return their measured costs plus observed overhead per suite. CI can run the whole set. */
export function importersPastBudgetMs(pending: readonly string[], costs: ReadonlyMap<string, number>,
  overheadMs: number, leftMs: number): number | undefined {
  const needed = Math.ceil(pending.reduce((sum, suite) => sum + (costs.get(suite) ?? 0) + overheadMs, 0));
  return needed > leftMs ? needed : undefined;
}

/** The paths of a `-z` name list that the commit preflight judges: source and test modules. */
const fixScopePaths = (list: string): string[] =>
  list.split("\0").filter(path => /^(?:src|scripts|bin|test)\/.*\.(?:ts|mts|mjs|js|cjs)$/.test(path));

type FixRoundPaths = { own: string[]; tests: string[]; fromMain: number; merged?: string };

/** W1-T17260: separate the round's own changes from paths it inherited by merging main. */
export async function fixRoundOwnPaths(
  git: (args: string[]) => Promise<string>, start: string, head: string, changed: readonly string[],
): Promise<FixRoundPaths> {
  const all = { own: [...changed], tests: [], fromMain: 0 };
  const merge = (await git(["rev-list", "--first-parent", "--merges", "--parents", "-n", "1", `${start}..${head}`])).trim().split(" ");
  const merged = merge[2];
  if (merged === undefined) return all;
  // Exit 1 is "not an ancestor"; an unreadable ancestry keeps every path too, so doubt runs more suites, never fewer.
  if (!(await git(["merge-base", "--is-ancestor", merged, "origin/main"]).then(() => true, () => false))) return all;
  const names = async (from: string, to: string) => fixScopePaths(await git(["diff", "--name-only", "--no-renames", "-z", from, to]));
  const base = (await git(["merge-base", start, merged])).trim();
  const pullRequest = new Set(await names(base, start));
  const unlikeMain = new Set(await names(merged, head));
  const kept = changed.filter(path => unlikeMain.has(path) || pullRequest.has(path));
  const own = [...new Set([...kept, ...(await names(base, merged)).filter(path => unlikeMain.has(path))])];
  return { own, tests: [...pullRequest].filter(path => /^test\/.*\.test\.ts$/.test(path)), fromMain: changed.length - kept.length, merged };
}

/** The suites a round runs, in order, the ones among them that only import a changed file, and every measured cost. */
type FixSuiteSelection = { suites: string[]; importers: ReadonlySet<string>; costs: ReadonlyMap<string, number> };

/** Select changed suites and importers of the diff, traversing only through test helpers. */
export function fixAffectedSuites(root: string, tracked: string, changed: string[]): string[] {
  return selectFixSuites(root, tracked, changed).suites;
}

function selectFixSuites(root: string, tracked: string, changed: string[]): FixSuiteSelection {
  const files = new Map<string, string>();
  for (const path of tracked.split("\0")) {
    const file = join(root, path);
    if (/\.(?:ts|mts|mjs|js|cjs)$/.test(path)) {
      const descriptor = openSync(file, "r");
      try {
        if (fstatSync(descriptor).isFile()) files.set(path, readFileSync(descriptor, "utf8"));
      } finally {
        closeSync(descriptor);
      }
    }
  }
  const { importers, directImports } = buildAffectedSuitesGraph(files, changed, { root });
  const affected = new Set(changed);
  const traverse = new Set(changed);
  for (const path of traverse) {
    for (const importer of importers.get(path) ?? []) {
      if (directImports.get(importer)?.has(path)) {
        affected.add(importer);
        if (importer.startsWith("test/helpers/")) traverse.add(importer);
      }
    }
  }
  // W1-T16376: a suite that reads a changed file as text never imports it, so the import graph cannot reach it.
  const roots = new Set([...files.keys()].map(path => path.split("/")[0]!));
  const changedSet = new Set(changed);
  const readers = new Set<string>();
  for (const [path, text] of files) {
    // An importer that also reads a changed file as text ranks as a reader, ahead of plain importers.
    if (!/^test\/.*\.test\.ts$/.test(path)) continue;
    if (sourceTextReaderOf(path, text, roots).walks.some(walk => changedSet.has(walk))) readers.add(path);
  }
  const suites = [...new Set([...affected, ...readers])].filter(path => /^test\/.*\.test\.ts$/.test(path) && files.has(path));
  const costs = fixSuiteCosts(root);
  return { suites: rankFixSuites(suites, changedSet, readers, costs), costs,
    importers: new Set(suites.filter(suite => !changedSet.has(suite) && !readers.has(suite))) };
}

/** W1-T17260: run the PR's own suites reached by the merge first, then suites reached by the round's own paths. */
export function fixRoundSuites(root: string, tracked: string, changed: string[], round: FixRoundPaths): string[] {
  return selectRoundSuites(root, tracked, changed, round).suites;
}

function selectRoundSuites(root: string, tracked: string, changed: string[], round: FixRoundPaths): FixSuiteSelection {
  const reached: FixSuiteSelection = round.own.length === 0 ? { suites: [], importers: new Set(), costs: fixSuiteCosts(root) }
    : selectFixSuites(root, tracked, round.own);
  if (round.tests.length === 0) return reached;
  const first = fixAffectedSuites(root, tracked, [...new Set([...changed, ...round.own])]).filter(suite => round.tests.includes(suite));
  return { suites: [...first, ...reached.suites.filter(suite => !first.includes(suite))], costs: reached.costs,
    importers: new Set([...reached.importers].filter(suite => !first.includes(suite))) };
}

function passedFixTests(tap: string): Set<string> {
  const stack: string[] = [];
  const passed = new Set<string>();
  for (const line of tap.split("\n")) {
    const header = /^( *)# Subtest: (.*)$/.exec(line);
    if (header) stack.splice(header[1].length / 4, stack.length, header[2]);
    const pass = /^( *)ok \d+ - (.*)$/.exec(line);
    if (pass && !/ # (?:SKIP|TODO)(?: |$)/.test(pass[2])) {
      passed.add([...stack.slice(0, pass[1].length / 4), pass[2]].join(" > "));
    }
  }
  return passed;
}

async function fixSuiteTap(root: string, suite: string, remaining: () => number, signal: AbortSignal,
  stop?: AbortSignal): Promise<string> {
  const setup = "./test/setup/tmp-hygiene.ts";
  const plain = authorTestRunnerArgs(["--test", "--test-reporter=tap", "--import", "tsx",
    ...(existsSync(join(root, setup)) ? ["--import", setup] : []), "./" + suite], [suite], undefined);
  const home = await mkdtemp(join(dirname(root), "proof-home-"));
  try {
    const sandbox = proofSandboxStatus();
    if (sandbox.mode === "unavailable") throw new Error(sandbox.reason);
    // Only a sandboxed suite reads main's compiled sources: the read-only bind keeps the round's code from writing there.
    const compiledSources = sandbox.mode === "bwrap" ? fixLaneCompiledSourceStore() : undefined;
    const child = proofChildCommand(process.execPath, compiledSources === undefined ? plain : withCompiledSources(plain, compiledSources));
    const command = sandbox.mode === "bwrap"
      ? { file: sandbox.binary, args: [...proofSandboxArgv({ cwd: root, home, compiledSources }), child.file, ...child.args] }
      : child;
    const admission = await acquireProofCpuAdmission({ sleep: async ms => {
      await delay(Math.min(ms, remaining()), undefined, { signal });
    } });
    try {
      const result = await execFileRouted(command.file, command.args, { cwd: root, encoding: "utf8",
        env: { ...proofChildEnv(home), NODE_V8_COVERAGE: undefined }, timeout: remaining(), killSignal: "SIGKILL", stop });
      return result.stdout;
    } catch (error) {
      const child = error as { code?: unknown; stdout?: string };
      if (child.code === 1 && child.stdout !== undefined) return child.stdout;
      throw error;
    } finally {
      admission.release();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** W1-T18453, W1-T19175: what the writer of an unpushed commit is told when the preflight refuses that commit. */
const preflightRepairLines = ({ reason, detail }: FixPreflightRefusal): string[] => ["",
  ...(reason === "typecheck-red"
    ? ["YOUR COMMIT IS NOT PUSHED YET: it fails the typecheck (typecheck-red).", detail,
      "Fix these type errors now, inside the same files contract, without removing tests or weakening assertions."]
    : ["YOUR COMMIT IS NOT PUSHED YET: it turns a passing test red (affected-suite-red).", detail,
      "Fix that failure now, inside the same files contract, without removing or skipping tests or weakening assertions."]),
  "End with the same FIX_OUTCOME and COMMIT_MESSAGE lines."];

type FixPreflightHeadGuard = { branch: string; startHead: string; unread: (reason: string) => void; retry: (attempt: number, reason: string) => void };

/** W1-T20608: a typecheck with no answer by then is most likely in line for memory. One that runs at once answers sooner. */
const FIX_SUITES_OVERLAP_AFTER_MS = 30_000;

/** Typecheck the exact push candidate and run its affected suites. Both must answer, and the typecheck's answer counts first. */
async function checkFixRoundPreflight(worktree: string, start: string, head: string, onSuitesStart: (count: number) => void,
  headGuard: FixPreflightHeadGuard, budgetMs?: number, scopeTypecheck?: PartialRepairTypecheck, typecheckPorts: MergedTypecheckPorts = {},
  overlapAfterMs = FIX_SUITES_OVERLAP_AFTER_MS,
): Promise<FixPreflightResult> {
  const suitesOf = (typecheckSkip?: { outcome: "skipped"; reason: string }, stop?: AbortSignal) =>
    checkFixRoundSuites(worktree, start, head, onSuitesStart, headGuard, budgetMs, typecheckSkip, stop);
  const refusalOf = (typecheck: PartialRepairTypecheck) => typecheck.outcome === "fails"
    ? { outcome: "refused" as const, reason: "typecheck-red" as const, detail: typecheck.text } : undefined;
  const skipOf = (typecheck: PartialRepairTypecheck) => typecheck.outcome === "skipped"
    ? { outcome: "skipped" as const, reason: typecheck.reason } : undefined;
  // A stripped scope repair already compares the publishable tree with the worker's full candidate.
  if (scopeTypecheck !== undefined) return refusalOf(scopeTypecheck) ?? await suitesOf(skipOf(scopeTypecheck));

  // W1-T20609: once the head passes, its merge with main is compiled in the same memory place, so the push need not wait for one.
  const place = new RepairPlace();
  const checking = typecheckPartialRepair(worktree, head, { ...typecheckPorts, place }).then(answer => {
    if (answer.outcome === "passes") startEarlyMergedTypecheck(worktree, head, { ...typecheckPorts, place });
    else place.release();
    return answer;
  }, (error: unknown) => { place.release(); throw error; });
  let endPatience = () => {};
  const waited = new Promise<undefined>(done => {
    const timer = setTimeout(done, overlapAfterMs);
    endPatience = () => clearTimeout(timer);
  });
  const first = await Promise.race([checking, waited]).finally(endPatience);
  if (first !== undefined) return refusalOf(first) ?? skipOf(first) ?? await suitesOf();

  const startedMs = performance.now();
  const stop = new AbortController();
  // Settled, never rejected here, so a stopped run has ended and removed its checkouts before the round goes on.
  const suites = Promise.allSettled([suitesOf(undefined, stop.signal)]);
  const sideBySide = Promise.race([Promise.allSettled([checking]), suites])
    .then(() => ({ typecheck_overlap_ms: Math.round(performance.now() - startedMs) }));
  const [checked] = await Promise.allSettled([checking]);
  const answer = checked.status === "fulfilled" ? refusalOf(checked.value) ?? skipOf(checked.value) : undefined;
  if (checked.status === "rejected" || answer !== undefined) stop.abort();
  const [ran] = await suites;
  if (checked.status === "rejected") throw checked.reason;
  if (answer !== undefined) return { ...answer, ...await sideBySide };
  if (ran.status === "rejected") throw ran.reason;
  return { ...ran.value, ...await sideBySide };
}

/** Run the candidate's affected suites and compare failures against a separate checkout of the start head. */
async function checkFixRoundSuites(worktree: string, start: string, head: string, onSuitesStart: (count: number) => void,
  headGuard: FixPreflightHeadGuard, budgetMs: number | undefined, typecheckSkip: { outcome: "skipped"; reason: string } | undefined,
  stop?: AbortSignal,
): Promise<FixPreflightResult> {
  const require = createRequire(import.meta.url);
  // @ts-ignore The author capture module has no declaration file.
  const { AUTHOR_STEP_RUNTIME_MS } = await import("../../../scripts/lib/author-step-capture.mjs") as { AUTHOR_STEP_RUNTIME_MS: number };
  const { failingTestsFromTap } = require("../../../scripts/lib/author-push-eligibility.mjs") as {
    failingTestsFromTap: (tap: string, root: string) => Array<{ title: string; fileLevel: boolean }>;
  };
  const ciAnswerMs = budgetMs === undefined ? ciSuiteAnswerMs(worktree) : undefined;
  const budget = budgetMs ?? Math.min(AUTHOR_STEP_RUNTIME_MS, ciAnswerMs ?? AUTHOR_STEP_RUNTIME_MS);
  const budgetReason = `affected-suite budget exhausted (${budget}ms${ciAnswerMs === budget ? ", CI's own answer time" : ""})`;
  const deadline = performance.now() + budget;
  const signal = AbortSignal.any([AbortSignal.timeout(budget), ...(stop ? [stop] : [])]);
  const remaining = () => {
    stop?.throwIfAborted();
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error(budgetReason);
    return ms;
  };
  const git = (cwd: string, args: string[]) => hostWorktreeGitAsync(cwd, args, {
    timeout: remaining(), killSignal: "SIGKILL", processGroup: true, signal, maxBuffer: 1 << 26,
  });
  let scratch: string | undefined;
  const trees: string[] = [];
  const unconfirmed: string[] = [];
  const healed: string[] = [];
  let selected: readonly string[] = [];
  let ran = 0;
  let completed = 0;
  let fromMain = 0;
  let unreadHeadReads = 0;
  const unreadHeadFields = () => unreadHeadReads > 0 ? { unread_head_reads: unreadHeadReads } : {};
  const cleanHeads = new Set<string>();
  const readTip = async (): Promise<string> => {
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = await git(worktree, ["ls-remote", "origin", `refs/heads/${headGuard.branch}`]);
        const tip = answer.split(/\s/)[0];
        if (!tip) throw new Error("the remote branch has no readable head");
        return tip;
      } catch (error) {
        const reason = String((error as { stderr?: string })?.stderr || (error as Error)?.message || error).slice(0, 500);
        const transportFailure = /(?:returned error:|HTTP(?:\/[\d.]+)?[ :]+)\s*5\d\d\b|SSL|TLS|connection|failed to connect|could not resolve host|couldn't resolve host|timed? ?out|timeout/i.test(reason);
        if (attempt >= 3 || !transportFailure) throw error;
        const waitMs = Math.min(attempt * 2000, remaining());
        headGuard.retry(attempt + 1, reason);
        await delay(waitMs, undefined, { signal });
      }
    }
  };
  const movedHead = async (): Promise<Extract<FixPreflightResult, { outcome: "head-moved" }> | undefined> => {
    const startHead = headGuard.startHead;
    const exitOne = (error: unknown): false => {
      if ((error as { code?: unknown }).code === 1) return false;
      throw error;
    };
    const probe = async (tip: string) => {
      if (tip === startHead || tip === head || cleanHeads.has(tip)) return undefined;
      // ls-remote does not transfer objects. Fetch this exact tip before asking about ancestry or its merge tree.
      await git(worktree, ["fetch", "--no-tags", "--quiet", "origin", tip]);
      const descends = await git(worktree, ["merge-base", "--is-ancestor", startHead, tip]).then(() => true, exitOne);
      const clean = descends && await git(worktree, ["merge-tree", "--write-tree", head, tip]).then(() => true, exitOne);
      if (clean) { cleanHeads.add(tip); return undefined; }
      return descends ? "the round's commit conflicts with the moved head" : "the moved head rewrote the round's start history";
    };
    let blocked: { tip: string; reason: string } | undefined;
    try {
      const tip = await readTip();
      const reason = await probe(tip);
      if (reason === undefined) return undefined;
      blocked = { tip, reason };

      // The branch can advance during the fetch and merge probe. Keep a known refusal until a fresh tip passes the same check.
      const current = await readTip();
      if (current !== tip) {
        const currentReason = await probe(current);
        if (currentReason === undefined) return undefined;
        blocked = { tip: current, reason: currentReason };
      }
    } catch (error) {
      // An unreadable probe supplies no new evidence and cannot clear an observed conflict.
      // W1-T20608: a git read cut off because the typecheck decided is not an unreadable head.
      stop?.throwIfAborted();
      unreadHeadReads++;
      headGuard.unread(String((error as Error)?.message ?? error).slice(0, 500));
    }
    return blocked && { outcome: "head-moved", moved_head_sha: blocked.tip, reason: blocked.reason,
      suites_ran: completed, ...unreadHeadFields() };
  };
  const confirmationFields = () => ({ ...(fromMain > 0 ? { main_paths_left_to_ci: fromMain } : {}),
    ...(unconfirmed.length > 0 ? { unconfirmed } : {}),
    ...(healed.length > 0 ? { healed } : {}),
    ...(cleanHeads.size > 0 ? { reapplicable_heads: [...cleanHeads] } : {}),
    ...unreadHeadFields() });
  try {
    const changed = fixScopePaths(await git(worktree, ["diff", "--name-only", "--no-renames", "-z", start, head]));
    const round = await fixRoundOwnPaths(args => git(worktree, args), start, head, changed);
    fromMain = round.fromMain;
    if (round.own.length === 0 && round.tests.length === 0) {
      return { ...(typecheckSkip ?? { outcome: "passed", suites: 0 }), ...confirmationFields() };
    }
    const root = scratch = await mkdtemp(join(tmpdir(), "rmd-fix-preflight-"));
    const modules = await realpath(join(worktree, "node_modules"));
    const checkout = async (name: string, sha: string) => {
      const dir = join(root, name);
      trees.push(dir);
      await buildBaseProofDir([], worktree, { detachedAsync: {
        path: dir, revision: sha, run: async args => { await git(worktree, args); },
      } }).pendingCheckout;
      await symlink(modules, join(dir, "node_modules"), "dir");
      return dir;
    };
    const candidate = await checkout("head", head);
    const tracked = await git(candidate, ["ls-files", "-z", "--", "src", "scripts", "bin", "test"]);
    const { suites, importers, costs } = selectRoundSuites(candidate, tracked, changed, round);
    if (suites.length > 0) onSuitesStart(suites.length);
    selected = suites;
    const baselines = new Map<string, string>();
    const overheads: number[] = [];
    let unmeasured: string | undefined;
    const reported = (tap: string, reason: string): boolean =>
      /^# tests [1-9]\d*$/m.test(tap) || (unmeasured ??= reason, false);
    for (const [index, suite] of suites.entries()) {
      ran = index;
      if (importers.has(suite)) {
        const left = remaining();
        const needed = importersPastBudgetMs(suites.slice(index), costs,
          overheads.reduce((sum, ms) => sum + ms, 0) / Math.max(1, overheads.length), left);
        if (needed !== undefined) {
          return { ...budgetEndedFixPreflight(`${suites.length - index} suite(s) that only import the change need about ${needed}ms, ` +
            `past the ${left}ms left${ciAnswerMs === budget ? " before CI's own answer" : ""}`, suites, index), ...confirmationFields() };
        }
      }
      const moved = await movedHead();
      if (moved) return moved;
      const suiteStarted = performance.now();
      const tap = await fixSuiteTap(candidate, suite, remaining, signal, stop);
      const measuredCost = costs.get(suite);
      if (measuredCost !== undefined) overheads.push(Math.max(0, performance.now() - suiteStarted - measuredCost));
      completed = index + 1;
      if (!reported(tap, `${suite} did not report a completed test run`)) continue;
      // A cancelled test (a timeout, or a throwing hook cancelling its children) is attributed like a failed one.
      if (/^# fail 0$/m.test(tap) && /^# cancelled 0$/m.test(tap)) continue;
      const failures = failingTestsFromTap(tap, candidate);
      if (failures.length === 0) {
        unmeasured ??= `${suite} reported no attributable test failure`;
        continue;
      }
      // W1-T17260: a resolution can lose either side, so a test that passed at the round's start or on the main it merged counts.
      const regressed: typeof failures = [];
      for (const sha of round.merged === undefined ? [start] : [start, round.merged]) {
        const baseline = baselines.get(sha) ?? await checkout(sha === start ? "start" : "main", sha);
        baselines.set(sha, baseline);
        if (!existsSync(join(baseline, suite))) continue;
        const movedBeforeBaseline = await movedHead();
        if (movedBeforeBaseline) return movedBeforeBaseline;
        const baseTap = await fixSuiteTap(baseline, suite, remaining, signal, stop);
        if (!reported(baseTap, `${suite} did not report a completed test run at the ${sha === start ? "round start" : "merged main"}`)) continue;
        const passed = passedFixTests(baseTap);
        for (const failing of failingTestsFromTap(baseTap, baseline)) passed.delete(failing.title);
        regressed.push(...failures.filter(test => test.fileLevel
          ? /^# fail 0$/m.test(baseTap) && /^# cancelled 0$/m.test(baseTap) && /^# pass [1-9]\d*$/m.test(baseTap)
          : passed.has(test.title)));
        if (regressed.length > 0) break;
      }
      if (regressed.length === 0) continue;

      unconfirmed.push(suite);
      const movedBeforeRetry = await movedHead();
      if (movedBeforeRetry) return movedBeforeRetry;
      const retryTap = await fixSuiteTap(candidate, suite, remaining, signal, stop);
      const retryFailures = /^# tests [1-9]\d*$/m.test(retryTap) ? failingTestsFromTap(retryTap, candidate) : [];
      const confirmed = regressed.find(test => retryFailures.some(retry => retry.title === test.title && retry.fileLevel === test.fileLevel));
      if (confirmed) {
        // Replay once before refusing. A clean replay clears a transient failure.
        const finalTap = await fixSuiteTap(candidate, suite, remaining, signal, stop);
        if (/^# tests [1-9]\d*$/m.test(finalTap) && /^# fail 0$/m.test(finalTap) && /^# cancelled 0$/m.test(finalTap)) {
          unconfirmed.pop();
          healed.push(suite);
          continue;
        }
        unconfirmed.pop();
        return { outcome: "refused", reason: "affected-suite-red", detail: `${suite} :: ${confirmed.title}`, ...confirmationFields() };
      }
    }
    if (unmeasured !== undefined) return { outcome: "skipped", reason: unmeasured, ...confirmationFields() };
    return { ...(typecheckSkip ?? { outcome: "passed", suites: suites.length }), ...confirmationFields() };
  } catch (error) {
    const budgetEnded = signal.aborted || error instanceof LoopBoundedChildTimeout || performance.now() >= deadline;
    if (budgetEnded) return { ...budgetEndedFixPreflight(budgetReason, selected, ran), ...confirmationFields() };
    return { outcome: "skipped", reason: `affected-suite check failed: ${String(error).slice(0, 500)}`, ...confirmationFields() };
  } finally {
    for (const dir of trees) {
      if (existsSync(join(dir, ".git"))) await hostWorktreeGitAsync(worktree, ["worktree", "remove", "--force", dir], {
        timeout: 30_000, killSignal: "SIGKILL", processGroup: true,
      }).catch((error: unknown) => console.error(`fix preflight worktree cleanup failed for ${dir}: ${String(error)}`));
    }
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  }
}

export async function runWorkerAcceptanceProofs(
  input: { worktreePath: string; headSha: string; criteria: readonly { proof: string; met: boolean; proof_exec: string }[] },
  io = workerProofIo,
): Promise<FixProgressWorkerProofResult[]> {
  const proofs = [...new Set(input.criteria.filter(c => !c.met && c.proof_exec === "executed_fail" &&
    /^unit test:\s*test\/[\w./-]+\.test\.[mc]?[jt]s\s*$/.test(c.proof)).map(c => c.proof))];
  const results: FixProgressWorkerProofResult[] = [];
  for (const proof of proofs) {
    let output = "";
    try {
      const before = await io.readTree(input.worktreePath);
      if (before.head !== input.headSha || before.dirty) throw new Error("worker acceptance tree differs from the committed head");
      const parsed = parseWhitelistedProof(proof)!;
      const result = await execWhitelistedProofAsync(parsed, input.worktreePath, undefined, async (...args) => {
        try {
          output = await io.spawn(...args);
          return output;
        } catch (error) {
          const child = error as { stdout?: unknown; stderr?: unknown };
          output = [child?.stdout, child?.stderr].filter(value => value !== undefined).join("\n");
          throw error;
        }
      });
      const after = await io.readTree(input.worktreePath);
      if (after.head !== input.headSha || after.dirty) throw new Error("worker acceptance tree changed during the proof");
      results.push({ proof, headSha: input.headSha, result: result === "pass" ? "pass" : "fail",
        output: (output || parsed.failureOutput || result).slice(-600) });
    } catch (error) {
      const reason = String(error);
      results.push({ proof, headSha: input.headSha, result: "fail", output: `${reason.slice(0, 200)}\n${output.slice(-400)}` });
    }
  }
  return results;
}

export interface FixRungGateRemedyScopeDeadlock {
  disposition: FixCommandHost["FIX_RUNG_GATE_REMEDY_SCOPE_DEADLOCK_DISPOSITION"];
  gate: string;
  file: string;
  declaringEntry: string;
  declaringEntryExists: boolean;
  source: "registry" | "ci-output";
}

export type ReachableRemedyFileInput = string | RemedyFileForGate;

/** One generator-fix attempt's outcome — see {@link runGeneratorFixForCiFailures}'s own doc. */
export interface GeneratorFixResult {
  /** `true` iff every generator ran, its own `:check` re-ran green, and (if anything changed) a commit landed. */
  applied: boolean;
  /** The generator script name(s) actually run, de-duplicated, first-seen order. */
  generators: string[];
  /** The commit this attempt produced, when one did — absent when nothing changed (already fresh) or `applied` is false. */
  commitSha?: string;
  /** W1-T15825: rewriting a pre-generator dirty path blocks the commit. Record overlap and take the ordinary strike. */
  carriedOverlap?: string[];
  /** The pre-commit scope judgment refused the staged output. */
  scopeRefusal?: string;
  /** W1-T19543: the refused output's paths, put back so the ordinary round starts from the tree it was given. */
  discardedPaths?: string[];
  /** Why the refused output could not be put back. */
  discardError?: string;
  /** A clean generator run with a failing check falls through to ordinary repair without committing or retrying. */
  escalate?: { generator: string; detail: string };
}

export class GeneratorScopeRefusedError extends RmdError {
  constructor(paths: readonly string[]) {
    super("git", GENERIC_EXIT_CODE, `generator commit refused: staged paths outside the declared scope: ${paths.join(", ")}`, { paths: [...paths] });
    this.name = "GeneratorScopeRefusedError";
  }
}

/** Use the PR's merge base and the staged registry to judge which verb rows the commit can add. */
function generatorRegistrationChanges(changes: readonly RegistrationChange[], git: GitRunner): readonly RegistrationChange[] {
  if (!changes.some((change) => isVerbRegistrationPath(change.path) && change.before !== change.after)) return changes;
  let evidence: Pick<RegistrationChange, "prAddedVerbs" | "error">;
  try {
    const base = git(["merge-base", "origin/main", "HEAD"]).trim();
    const { path } = COMMAND_REGISTRY;
    const prAddedVerbs = commandVerbsAddedByDiff(git(["show", `${base}:${path}`]), git(["show", `HEAD:${path}`]));
    evidence = prAddedVerbs === undefined ? { error: "staged command registry has a row with no name" } : { prAddedVerbs };
  } catch (error) {
    evidence = { error: `staged PR verb evidence unreadable: ${String(error)}` };
  }
  return changes.map((change) => isVerbRegistrationPath(change.path) ? { ...change, ...evidence } : change);
}

/** Render the first recognized check diagnostic after stripping Actions prefixes and skipping run banners. Fall back to the first nonempty line. */
export const CI_LOG_LINE_PREFIX_RE = /^[^\t\n]*\t[^\t\n]*\t\S+ ?/;

function serverCloseTypeError(failures: readonly CiFailure[], head: string) {
  const [failure] = failures;
  if (failures.length !== 1 || !/^ci-shard \(1\/\d+\)$/.test(failure.name) ||
      failure.outsidePrRange || (failure.sha && failure.sha !== head)) return undefined;
  const output = failure.logTail.replace(/\x1b\[[0-9;]*m/g, "");
  if (/\bnot ok \d+\s*-|# fail [1-9]/.test(output)) return undefined;
  const diagnostics = output.split("\n").filter(line => /\berror TS\d+:/.test(line));
  if (diagnostics.length !== 1) return undefined;
  const diagnostic = diagnostics[0].replace(CI_LOG_LINE_PREFIX_RE, "").trim().replace(/^##\[error\]/, "");
  const match = /^(test\/[\w/-]+(?:\.[\w-]+)*\.test\.ts)\((\d+),(\d+)\): error TS2345: Argument of type '\(value: void \| PromiseLike<void>\) => void' is not assignable to parameter of type '\(err\?: Error \| undefined\) => void'\.$/.exec(diagnostic);
  return match && { path: match[1], line: Number(match[2]), column: Number(match[3]) };
}

/** Build an isolated candidate for the Node close callback error. The Promise resolves on close and rejects on error. */
async function serverCloseRepairCommit(worktree: string, head: string, error: NonNullable<ReturnType<typeof serverCloseTypeError>>) {
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args);
  const { path, line, column } = error;
  const changed = await git(["diff", "--name-only", "--no-renames", "-z", `origin/main...${head}`, "--", path]);
  if (changed !== `${path}\0` || !(await git(["ls-tree", head, "--", path])).startsWith("100644 blob ")) return undefined;
  const source = await git(["show", `${head}:${path}`]);
  const lines = source.split("\n");
  const original = lines[line - 1];
  const callback = /^(\s+stop: \(\) => new Promise(?:<void>)?\()\(resolve\)( => )([a-zA-Z_$][\w$]*)\.close\(resolve\)(\),\r?)$/.exec(original ?? "");
  if (!callback || original.indexOf(".close(resolve)") + ".close(".length + 1 !== column ||
      !/^import \{ createServer(?:, type Server)? \} from ["']node:http["'];$/m.test(source) ||
      !lines.slice(0, line - 1).some(text => text.trimStart().startsWith(`const ${callback[3]} = createServer(`))) return undefined;
  lines[line - 1] = `${callback[1]}(resolve, reject)${callback[2]}${callback[3]}.close(error => error ? reject(error) : resolve())${callback[4]}`;
  const scratch = await mkdtemp(join(tmpdir(), "rmd-fix-close-callback-"));
  try {
    const blob = (await hostWorktreeGitAsync(worktree, ["hash-object", "-w", "--stdin"], { input: lines.join("\n") })).trim();
    const indexGit = (args: string[]) => hostWorktreeGitAsync(worktree, args, { env: { GIT_INDEX_FILE: join(scratch, "index") } });
    await indexGit(["read-tree", head]);
    await indexGit(["update-index", "--cacheinfo", `100644,${blob},${path}`]);
    const tree = (await indexGit(["write-tree"])).trim();
    return (await git(["commit-tree", tree, "-p", head, "-m", "fix(test): handle server close errors in the callback"])).trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export const CI_LOG_BANNER_RE = /^(##\[(group|endgroup)\]|-{3,})/;

export const CI_LOG_BARE_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$/;

export const CI_LOG_DIAGNOSTIC_RE = new RegExp(
  [
    "error TS\\d+:", // tsc
    "\\(\\d+,\\d+\\):\\s*(error|warning)", // tsc-shaped `file(line,col): error|warning`
    ":\\d+:\\d+:?\\s*(error|Error|warning)", // eslint/compiler `file:line:col: error`
    "^(Error|TypeError|ReferenceError|AssertionError|SyntaxError|RangeError):", // thrown JS errors
    "^\\s*(✕|✗|FAIL)\\b", // jest/mocha failing-test markers
    "Expected:|Received:", // jest assertion diff
  ].join("|"),
);

/** W1-T1095 (capability 3, rebase): the facts the rebase decision reads, split from I/O so every arm is a unit fixture. */
export interface FixRebaseFacts {
  /** Prerequisite named by `outOfDiffBlockerFor` and confirmed merged on the resume path. */
  prerequisitePr: number;
  /** A passing review blocks a rebase because a new head discards the verdict and spends a review-orphan slot. */
  reviewPassed: boolean;
  /** Only GitHub's definite `MERGEABLE` admits a rebase. The sweep owns conflicts and refuses deletions. */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | undefined;
  /** GitHub's `compare(base...head).behind_by`, or undefined when unreadable. */
  behindBy: number | undefined;
  /** A written `fix.rebased` row spends the PR's single rebase-and-retry allowance. */
  alreadyRebased: boolean;
}

/** Both arms of {@link decideFixRebase} carry a reason for the ledger. */
export interface FixRebaseDecision {
  rebase: boolean;
  reason: string;
}

/** W1-T1266/W1-T2403: per-head retrigger BACKSTOP, separate from `fixStrikeCap`; escalation names persistent reds. */
export const DEFAULT_FIX_RETRIGGER_CAP = 2;
const REPRODUCTION_FOLLOW_UP_CAP = 2;

/** W1-T12714: what a NEEDS_DESIGN report waits on. Each kind has its own remedy; only `design` asks a person. */
export type NeedsDesignKind = "environment" | "capability" | "contract" | "design";
/** The action a `capability` report says its round could not take. */
export type NeedsDesignCapability = "body-edit" | "commit-message" | "id-reservation" | "plan-edit";
export interface NeedsDesignSort { readonly kind: NeedsDesignKind; readonly capability?: NeedsDesignCapability }
/** What the fix lane did next. None of these is a wait for a person except `escalate`, the `design` remedy. */
export type NeedsDesignRemedy = "redispatch-fresh-worker" | "redispatch" | "body-repair" | "harness-commit" | "id-reservation" | "amendment-proposed" | "escalate";

const NEEDS_DESIGN_ENVIRONMENT =
  /\b(?:sandbox|container|tools?|mcp server|shell)\b[^.\n]{0,40}\b(?:failed to (?:start|launch)|did not start|could not (?:start|launch)|never started)\b/i;
const NEEDS_DESIGN_CAPABILITY: ReadonlyArray<readonly [NeedsDesignCapability, RegExp]> = [
  ["commit-message", /\bcommit[- ](?:message|metadata)\b[^.\n]{0,40}\b(?:rewrite|reword|prohibited|not allowed)\b|\b(?:rewrite|reword)\b[^.\n]{0,20}\bcommit[- ](?:message|metadata)\b/i],
  ["id-reservation", /\breserved? (?:a |an )?(?:new )?(?:task )?id\b|\b(?:task )?id reservation\b/i],
  ["plan-edit", /\b(?:prohibits?|forbids?|cannot make|may not make|no)\b[^.\n]{0,20}\bplan (?:changes?|edits?)\b/i],
  ["body-edit", /\b(?:pr|pull request)[- ](?:body|claim)\b|\bno (?:gh|rest)\b[^.\n]{0,20}\baccess\b|\bgithub connector\b[^.\n]{0,60}\bapproval\b/i],
];
const NEEDS_DESIGN_CONTRACT =
  /\bcriteri(?:on|a)\b[^.\n]{0,60}\b(?:conflicts?|contradicts?|incompatible)\b|\b(?:conflicts?|contradicts?) with (?:the (?:task'?s )?design|another task|criterion)\b|\bstale\b[^.\n]{0,30}\bproof\b|\bparent-owned amendment\b/i;
const NEEDS_DESIGN_REPORT_TAIL_CHARS = 2000;
/** Environment rounds one rung gives back. A later one is still dispatched again, but it spends its round. */
const NEEDS_DESIGN_ENVIRONMENT_REFUNDS = 1;

/** W1-T12714: classify the reason, REFUSED block and report tail; unmatched reports are `design`. */
export function classifyNeedsDesign(reason: string, report?: string): NeedsDesignSort {
  const text = `${reason}\n${(report ?? "").slice(-NEEDS_DESIGN_REPORT_TAIL_CHARS)}`;
  if (NEEDS_DESIGN_ENVIRONMENT.test(text)) return { kind: "environment" };
  const refused = extractRefusal(report);
  if (refused.some((refusal) => refusal.refusalClass === "needs-operator-input")) return { kind: "design" };
  for (const [capability, pattern] of NEEDS_DESIGN_CAPABILITY) if (pattern.test(text)) return { kind: "capability", capability };
  return refused.length > 0 || NEEDS_DESIGN_CONTRACT.test(text) ? { kind: "contract" } : { kind: "design" };
}

/** W1-T12714: the remedy for one sorted report. An amendment needs a task record, so a taskless PR escalates instead. */
export function needsDesignRemedy(sorted: NeedsDesignSort, facts: { refundsLeft: boolean; bodyRepaired: boolean; taskRecord: boolean }): NeedsDesignRemedy {
  if (sorted.kind === "environment") return facts.refundsLeft ? "redispatch-fresh-worker" : "redispatch";
  if (sorted.capability === "body-edit" && facts.bodyRepaired) return "body-repair";
  if (sorted.capability === "commit-message") return "harness-commit";
  if (sorted.capability === "id-reservation") return "id-reservation";
  return sorted.kind !== "design" && facts.taskRecord ? "amendment-proposed" : "escalate";
}

const NEEDS_DESIGN_AMENDMENT_CLASS: Readonly<Record<NeedsDesignKind, CriterionRefusalClass>> = {
  environment: "proof-unexecutable-at-head", capability: "outside-declared-files",
  contract: "contradicts-another-criterion", design: "needs-operator-input",
};
const NEEDS_DESIGN_COMMIT_NOTE = "Needs-design route (W1-T12714): the harness makes this round's commit from your COMMIT " +
  "line and never rewrites an earlier commit. Put the corrected commit message on your COMMIT line and make the change.";

/** W1-T5544: try in-scope proof repairs before {@link FIX_MODE_RULES}. Posted reviews keep the capped-review rule (#8866, #8861). */
export const PROOF_REPAIR_FIX_MODE = "proof-repair";

export const PROOF_REPAIR_FIX_MODE_RULES: typeof FIX_MODE_RULES = [
  { mode: PROOF_REPAIR_FIX_MODE, when: (e) => e.proofDiscrimination?.source === "gate-log" && e.proofDiscrimination.proofs.length > 0 },
  ...FIX_MODE_RULES,
];

const PROOF_REPAIR_TEST_PATH = /^test\//;

// W1-T9618: a real push names the head it sent to origin
const isFixRoundPushReceipt = (value: unknown): value is FixRoundPushReceipt =>
  typeof value === "object" && value !== null && "fixRoundPushedHead" in value;

export type FixRoundLanding = { landed: true; remoteHead?: string } // W1-T9618: did the round's commit reach the remote branch?
  | { landed: false; outcome: "failed" | "refused" | "not_on_remote" | "remote_unreadable"; cause?: string; reason: string; remoteHead?: string;
      /** W1-T18600: the finished commit itself was refused (`fix.commit_refused`), so nothing was pushed and no strike is spent. */
      commitRefused?: true };

/** What `routeFix` did with one PR — mirrors the sweep's per-PR action shape. */
export type FixOutcome = "fixed" | "escalated" | "refused";

/** The two gated effects `routeFix` may fire — the SAME shape `SweepDeps` wires. */
export interface FixDeps {
  ledgerPath?: string;
  dispatchFix: SweepDeps["dispatchFix"];
  escalate: SweepDeps["escalate"];
  /** W1-T7096: decides whether a PR that already spent rounds gets another; unwired ⇒ the announced stand-in. */
  fixProgressJudge?: FixProgressJudge;
  readHostedProofResults?: HostedFixProofReader;
  /** The ledger the judge reads the round history from. */
  ledgerLines?: () => ReadonlyArray<Record<string, unknown>>;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T11146: names the pull request's head now, so a judgment is never asked about a head it has left. */
  readLiveState?: SweepDeps["readLiveState"];
  /** W1-T20804: the task record's revision now; absent or unreadable, a correction after the last round stays unknown. */
  readTaskContractRevision?: SweepDeps["readTaskContractRevision"];
  /** W1-T15751: age's epoch milliseconds, defaulting to wall time; ignores a spread `SweepDeps` clock function. */
  now?: number | SweepDeps["now"];
}

/** Only complete ci-shard TypeScript evidence outside the PR diff can be inherited. */
export async function ciShardInheritedTscPrevention(
  failures: readonly CiFailure[],
  readDiff: () => Promise<readonly string[] | undefined>,
  probeBase: () => Promise<PartialRepairTypecheck | undefined>,
): Promise<{ prevent: true; files: string[] } | { prevent: false; reason?: string }> {
  if (failures.length === 0 || failures.some((failure) => !/^ci-shard \(\d+\/\d+\)$/.test(failure.name))) return { prevent: false };
  const files = new Set<string>();
  for (const failure of failures) {
    const output = failure.logTail.split("\n").map((line) => line.replace(CI_LOG_LINE_PREFIX_RE, "")).join("\n").replace(/\x1b\[[0-9;]*m/g, "")
      .replace(/^\d{4}-\d\d-\d\dT\S+\s+/gm, "").replace(/^\s*#\s?/gm, "");
    if (/\bnot ok\s+\d+\s*-|# fail [1-9]\d*\b/m.test(failure.logTail)) return { prevent: false };
    const diagnostics = output.split("\n").filter((line) => /\berror TS\d+:/.test(line));
    if (diagnostics.length === 0) return { prevent: false };
    for (const line of diagnostics) {
      const file = /^([\w./-]+)\(\d+,\d+\):\s*error TS\d+:/.exec(line)?.[1];
      if (!file || file.startsWith("/") || file.split("/").includes("..") || ownTscDiagnostics(line, file).length !== 1) return { prevent: false };
      files.add(file.replace(/^\.\//, ""));
    }
  }
  try {
    const changed = await readDiff();
    if (changed === undefined || changed.some((file) => files.has(file))) return { prevent: false };
    const base = await probeBase();
    if (base?.outcome !== "fails" || [...files].some((file) => ownTscDiagnostics(base.text, file).length === 0)) return { prevent: false };
    return { prevent: true, files: [...files].sort() };
  } catch (error) {
    return { prevent: false, reason: `inherited TypeScript evidence unreadable: ${String(error)}` };
  }
}

const helpersByHost = new WeakMap<FixCommandHost, ReturnType<typeof buildFixCommandHelpers>>();

export { undeclaredPathsLedgerFields };

/** W1-T15825: snapshot dirty paths for `commitGeneratorOutputViaGit` to recheck after generation.
 * Values are git hashes, `deleted`, `non-file:*` or `unreadable:*`; no checkout yields no snapshot. */
async function dirtyPathDigests(cwd: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!existsSync(join(cwd, ".git"))) return out;
  const digest = async (path: string): Promise<string> => {
    let st;
    try {
      st = lstatSync(join(cwd, path));
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "deleted" : `unreadable:${(e as NodeJS.ErrnoException)?.code ?? "unknown"}`;
    }
    if (!st.isFile()) return `non-file:${st.isDirectory() ? "dir" : "other"}`;
    return (await hostWorktreeGitAsync(cwd, ["hash-object", "--", path])).trim();
  };
  const tokens = (await hostWorktreeGitAsync(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i] ?? "";
    if (entry.length < 4) continue;
    const path = entry.slice(3);
    out.set(path, await digest(path));
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") {
      const origin = tokens[++i] ?? "";
      if (origin.length > 0) out.set(origin, await digest(origin));
    }
  }
  return out;
}

/** W1-T19543: discard refused generator output, preserving prior dirty paths to prevent repeated foreign-edit stand-downs. */
async function discardGeneratorOutput(cwd: string, carried: ReadonlyMap<string, string>): Promise<string[]> {
  const paths = [...(await dirtyPathDigests(cwd)).keys()].filter((path) => !carried.has(path));
  if (paths.length === 0) return [];
  const git = (...args: string[]) => hostWorktreeGitAsync(cwd, ["--literal-pathspecs", ...args]);
  const tracked = (await git("ls-files", "-z", "--", ...paths)).split("\0").filter(Boolean);
  if (tracked.length > 0) await git("restore", "--worktree", "--", ...tracked);
  const known = new Set(tracked), created = paths.filter((path) => !known.has(path));
  if (created.length > 0) await git("clean", "-fq", "--", ...created);
  return paths;
}

export function fixCommandHelpers(host: FixCommandHost) {
  let helpers = helpersByHost.get(host);
  if (!helpers) {
    helpers = buildFixCommandHelpers(host);
    helpersByHost.set(host, helpers);
  }
  return helpers;
}

function buildFixCommandHelpers(host: FixCommandHost) {
const ciRemedyComponent = captureCiRemedyComponent(host.workerBoundaryStack.loadedModule, ciLogNamedSourcePaths, existsSync, join);

/** Split item wrapping for {@link rebuildChangesetEnumeration} to preserve the body's style. */
function splitEnumerationWrap(item: string): { prefix: string; suffix: string } {
  const prefixMatch = /^[`'"([]+/.exec(item);
  const prefix = prefixMatch ? prefixMatch[0] : "";
  const rest = item.slice(prefix.length);
  const suffixMatch = /[`'")\].,;:]+$/.exec(rest);
  const suffix = suffixMatch ? suffixMatch[0] : "";
  return { prefix, suffix };
}

/** Splice `diffFiles` into "exactly N files" claims with uniform wrapping for {@link deriveChangesetClaimUpdate}. */
function rebuildChangesetEnumeration(raw: string, diffFiles: string[]): string | undefined {
  if (diffFiles.length === 0) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) return undefined;
  const wraps = items.map(splitEnumerationWrap);
  const prefix = wraps[0].prefix;
  if (!wraps.every((w) => w.prefix === prefix)) return undefined; // inconsistent wrapping
  const suffix = wraps[0].suffix;
  const nonLast = wraps.slice(0, -1);
  if (!nonLast.every((w) => w.suffix === suffix)) return undefined;
  const last = wraps[wraps.length - 1];
  if (!last.suffix.startsWith(suffix)) return undefined;
  // Preserve the last item's extra sentence punctuation on the new last item.
  const trailingPunct = last.suffix.slice(suffix.length);
  if (trailingPunct && !/^[.,;:)\]}]*$/.test(trailingPunct)) return undefined;
  return diffFiles
    .map((f, i) => `${prefix}${f}${suffix}${i === diffFiles.length - 1 ? trailingPunct : ""}`)
    .join(", ");
}

function deriveChangesetClaimUpdate(body: string, diffFiles: string[]): string | undefined {
  if (diffFiles.length === 0) return undefined;
  // Include `staleCountClaims`: drifted counts no longer refuse in lib/review.ts but still need repair.
  const recognition = recognizeChangesetClaims(body, diffFiles);
  const repairable = [...recognition.contradictions, ...recognition.staleCountClaims];
  const countClaims = repairable.filter((c) => /^exactly\s+\w+\s+files?\b/i.test(c.claim));
  if (countClaims.length !== 1) return undefined; // none, or ambiguous — fail safe

  const claim = countClaims[0].claim;
  const firstIdx = body.indexOf(claim);
  // Require exactly one occurrence to avoid splicing the wrong claim (design point 4).
  if (firstIdx === -1 || body.indexOf(claim, firstIdx + 1) !== -1) return undefined;

  // The comma-only detector stops before `and`; refuse a following path to avoid leaving it behind.
  const afterClaim = body.slice(firstIdx + claim.length);
  if (/^\s*(?:,\s*)?and\s+\S*[./]\S*/i.test(afterClaim)) return undefined;

  const m = /^(exactly\s+)\w+(\s+files?\b)(?:\s*:\s*(.+))?$/i.exec(claim);
  if (!m) return undefined;
  const [, exactlyWord, , enumerationRaw] = m;

  const newFilesWord = ` file${diffFiles.length === 1 ? "" : "s"}`;
  let newClaim = `${exactlyWord}${diffFiles.length}${newFilesWord}`;
  if (enumerationRaw !== undefined) {
    const rebuilt = rebuildChangesetEnumeration(enumerationRaw, diffFiles);
    if (rebuilt === undefined) return undefined; // fail safe — can't copy the wrap style forward
    newClaim += `: ${rebuilt}`;
  }
  return body.slice(0, firstIdx) + newClaim + body.slice(firstIdx + claim.length);
}

/** The fix rung's fallback for {@link acceptanceGateBodyRepair}. Added tests win; removal-backed malformed
 *  bodies require a removed-line absence proof. Missing headers and empty proofs retain their diff-anchor route. */
function bodyRepairFallback(
  body: string,
  headOnly: AcceptanceCriterion[],
  readDiff: () => string | undefined,
  log?: (step: string, extra?: Record<string, unknown>) => void,
  context: Record<string, unknown> = {},
  worktreePath?: string,
): AcceptanceCriterion[] {
  if (headOnly.length) return headOnly;
  const check = acceptanceAuthorTimeCheck(body);
  if (check.ok) return host.ACCEPTANCE_GATE_BODY_REPAIR_FALLBACK;
  if (check.defect !== "no-header" && check.defect !== "empty-proofs") {
    const diff = readDiff();
    const anchor = diffAnchor(diff);
    let inHunk = false;
    const hasRemoval = diff?.split("\n").some((row) => {
      if (row.startsWith("diff --git ")) inHunk = false;
      if (row.startsWith("@@ ")) inHunk = true;
      return inHunk && row.startsWith("-");
    });
    if (anchor.kind === "unavailable" && anchor.reason === "no-safe-candidate" && hasRemoval) {
      const absent = removedLineAbsentCriterion(diff, (path) =>
        worktreePath === undefined ? undefined : readFileIfExists(join(worktreePath, path)));
      if (absent) return [{ claim: `${host.ACCEPTANCE_GATE_BODY_REPAIR_FALLBACK[0].claim}; its proof checks a removed line is absent at head`, proof: absent.proof }];
      const reason = "no removed line qualifies for a grep-absent proof at head";
      log?.("acceptance.fallback.removal_refused", { ...context, site: "body-repair", reason });
      throw new Error(`acceptance fallback refused: ${reason}`);
    }
    return host.ACCEPTANCE_GATE_BODY_REPAIR_FALLBACK;
  }
  return host.diffAnchoredFallback(readDiff(), host.ACCEPTANCE_GATE_BODY_REPAIR_FALLBACK, "body-repair", log, context);
}

function remedyFilePath(remedy: ReachableRemedyFileInput): string {
  return typeof remedy === "string" ? remedy : remedy.path;
}

function declaredGateRemedyEntry(gate: string, file: string): string {
  return `FAST_GATE_STEPS[job="${gate}"].remedyFiles includes "${file}"`;
}

function missingGateRemedyEntry(gate: string, file: string): string {
  return `MISSING FAST_GATE_STEPS remedyFiles entry for gate "${gate}" and file "${file}"`;
}

function failureOutputNamesRemedyPath(failure: Pick<CiFailure, "logTail">, path: string): boolean {
  return failure.logTail
    .split(/\r?\n/)
    .some((line) => /\bTO FIX:/i.test(line) && /\bedit\b/i.test(line) && line.includes(path));
}

function gateRemedyScopeDeadlock(
  newOutOfScopePaths: readonly string[],
  reachableRemedyFiles: readonly ReachableRemedyFileInput[],
  failingChecks: readonly Pick<CiFailure, "name" | "logTail">[],
): FixRungGateRemedyScopeDeadlock | undefined {
  const declaredRemedies = reachableRemedyFiles.filter((r): r is RemedyFileForGate => typeof r !== "string");
  for (const file of newOutOfScopePaths) {
    const declared = declaredRemedies.find((r) => r.path === file);
    if (declared) {
      return {
        disposition: host.FIX_RUNG_GATE_REMEDY_SCOPE_DEADLOCK_DISPOSITION,
        gate: declared.job,
        file,
        declaringEntry: declaredGateRemedyEntry(declared.job, file),
        declaringEntryExists: true,
        source: "registry",
      };
    }
  }
  for (const file of newOutOfScopePaths) {
    const failure = failingChecks.find((f) => failureOutputNamesRemedyPath(f, file));
    if (failure) {
      return {
        disposition: host.FIX_RUNG_GATE_REMEDY_SCOPE_DEADLOCK_DISPOSITION,
        gate: failure.name,
        file,
        declaringEntry: missingGateRemedyEntry(failure.name, file),
        declaringEntryExists: false,
        source: "ci-output",
      };
    }
  }
  return undefined;
}

function fixRungScopeStandDownReason(
  currentDiffFiles: readonly string[],
  baselineDiffFiles: readonly string[],
  declaredFiles: readonly string[] | undefined,
  reachableRemedyFiles: readonly ReachableRemedyFileInput[] = [],
  failingChecks: readonly Pick<CiFailure, "name" | "logTail">[] = [],
  registrationChanges: readonly RegistrationChange[] = [],
  placement?: { root: string; proofs: readonly string[] },
):
  | {
      reason: string;
      scopeKind: "files" | "plan";
      newOutOfScopePaths: string[];
      gateRemedyDeadlock?: FixRungGateRemedyScopeDeadlock;
    }
  | undefined {
  if (!declaredFiles || declaredFiles.length === 0) return undefined;
  // W1-T5118: use `renderFixPrompt`'s inherited-diff role; future declared paths cannot widen plan-only scope.
  const regime = fixScopeRegime(declaredFiles, baselineDiffFiles);
  const planOnlyTask = regime === "plan";
  const planFiling = planOnlyTask && !declaredFiles.every(isInPlanScope);
  const reachableRemedyPaths = reachableRemedyFiles.map(remedyFilePath)
    .filter((path) => !ADDITIVE_REGISTRATION_SURFACES.some((row) => row.path === path));
  // W1-T2653: widen the comparison set for THIS call only — never plan-only (see doc above).
  const effectiveDeclaredFiles = planOnlyTask
    ? declaredFiles
    : reachableRemedyPaths.length > 0
    ? [...declaredFiles, ...reachableRemedyPaths]
    : declaredFiles;
  // W1-T11501: admit computed test placement consistently across both diffs.
  const placementAdmitted = placement === undefined ? new Set<string>() : observeComputedPlacement({
    root: placement.root, declaredFiles, baseRev: "origin/main", proofs: placement.proofs,
    candidates: [...baselineDiffFiles, ...currentDiffFiles],
  }).admitted;
  const alreadyOutOfScope = new Set(outOfDeclaredScopeFiles(baselineDiffFiles, effectiveDeclaredFiles, [], regime, placementAdmitted));
  const newOutOfScopePaths = outOfDeclaredScopeFiles(currentDiffFiles, effectiveDeclaredFiles, registrationChanges, regime, placementAdmitted).filter(
    (f) => !alreadyOutOfScope.has(f),
  );
  if (newOutOfScopePaths.length === 0) return undefined;
  const scopeKind: "files" | "plan" = planOnlyTask ? "plan" : "files";
  const reason =
    scopeKind === "plan"
      ? `a fix worker added path(s) outside plan scope on a plan-only PR: ${newOutOfScopePaths.join(", ")} — ` +
        (planFiling
          ? `this PR is a plan-only filing (every path it carried before this rung is plan-scoped), so its ` +
            `declared future paths are not yours to build here: a repair may only touch ${host.PLAN_SCOPE_PATHS}`
          : `every file this task declares is plan-scoped, so a repair may only touch ${host.PLAN_SCOPE_PATHS}`) +
        `, never a src/test path, or the next round's rule-15 refusal fires on the file this ` +
        `rung itself wrote`
      : `a fix worker added path(s) outside the declared scope: ${newOutOfScopePaths.join(", ")} — declared ` +
        `files: ${declaredFiles.join(", ")} — dispatching another strike would compound on a PR the next ` +
        `round's rule-15/rule-25 refusal already can't recover from`;
  return {
    reason,
    scopeKind,
    newOutOfScopePaths,
    gateRemedyDeadlock: gateRemedyScopeDeadlock(newOutOfScopePaths, reachableRemedyFiles, failingChecks),
  };
}

/** W1-T2804: verdict SHA; undefined pins nothing, so consumers retain their fail-open reads. */
function ciGateSha(r: CiGateOutcome | "green" | "red" | "timeout"): string | undefined {
  return typeof r === "string" ? undefined : r.sha;
}

// W1-T76: show one worker every unmet criterion. Repairing only the latest one alternated regressions in #111 and #113.

function reportSubstituteStandDownReason(
  unmet: readonly CriterionVerdict[],
  capped: boolean,
  substituteCause: import("../../lib/review.js").ReportSubstituteCause | undefined,
): string | undefined {
  if (!substituteCause) return undefined;
  if (!capped) return undefined;
  if (unmet.length === 0) return undefined;
  if (unmet.some((c) => c.proof_exec === "executed_fail")) return undefined;
  const who =
    substituteCause.kind === "never-fetched"
      ? substituteCause.fixMode
        ? `the "${substituteCause.fixMode}" fix mode never fetches it`
        : "this round never fetched it"
      : "a fetch was attempted and the read failed";
  return (
    `the review this round would dispatch against was judged with the PR body NOT READ (${who}) — its ` +
    `${unmet.length} unmet criteri${unmet.length === 1 ? "on names" : "a name"} an unread body, not a diff ` +
    `defect the next fix worker could resolve; standing down rather than spending a strike on a fault this ` +
    `rung cannot fix`
  );
}

// W1-T2551: run confirmed generator repairs before dispatch to save a strike.

/** Resolve a script or its `:check` alias only when package.json declares both (W1-T2551). */
function declaredGeneratorScriptFor(
  scripts: Readonly<Record<string, string>>,
  checkOrGeneratorName: string,
): string | undefined {
  const suffix = ":check";
  const base = checkOrGeneratorName.endsWith(suffix) ? checkOrGeneratorName.slice(0, -suffix.length) : checkOrGeneratorName;
  if (base.length === 0) return undefined;
  if (!Object.prototype.hasOwnProperty.call(scripts, base)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(scripts, `${base}${suffix}`)) return undefined;
  return base;
}

/** Require both a log match and a declared script pair before acting on untrusted CI text (W1-T210). */
function generatorFixFor(failure: Pick<CiFailure, "logTail">, scripts: Readonly<Record<string, string>>): string | undefined {
  const named = remedyGeneratorNamedInLog(failure.logTail);
  return named === undefined ? undefined : declaredGeneratorScriptFor(scripts, named);
}

/** Require a nonempty batch of fully generator-fixable checks. Partial repairs could mislead the strike ledger. */
function allCiFailuresAreGeneratorFixable(
  failures: readonly Pick<CiFailure, "logTail">[],
  scripts: Readonly<Record<string, string>>,
): boolean {
  return failures.length > 0 && failures.every((f) => generatorFixFor(f, scripts) !== undefined);
}

/** W1-T2551: run declared generators for a fully qualifying batch and pass each check before committing. */
async function runGeneratorFixForCiFailures(opts: {
  failures: readonly CiFailure[];
  scripts: Readonly<Record<string, string>>;
  worktreePath: string;
  taskId: string;
  branch: string;
  deps: {
    runScript: (script: string, cwd: string) => Promise<{ status: number; stdout: string; stderr: string }>;
    commit: NonNullable<FixRungOptions["deps"]["commitGeneratorOutput"]>;
    /** W1-T15825: digests of every dirty path before the first generator runs; the commit leaves those paths out and refuses a rewritten one. */
    carriedSourceEditDigests?: (cwd: string) => ReadonlyMap<string, string> | Promise<ReadonlyMap<string, string>>;
    // W1-T2610: give `gitPushRunBranch` the new commit SHA so it can detect a rewound ref.
    push: (opts: { cwd: string; branch: string; expectedHeadSha?: string }) => Promise<void> | void;
  };
}): Promise<GeneratorFixResult> {
  if (!allCiFailuresAreGeneratorFixable(opts.failures, opts.scripts)) {
    return { applied: false, generators: [] };
  }
  const generators: string[] = [];
  for (const f of opts.failures) {
    const g = generatorFixFor(f, opts.scripts);
    if (g !== undefined && !generators.includes(g)) generators.push(g);
  }
  let carried: ReadonlyMap<string, string> | undefined;
  try {
    carried = await opts.deps.carriedSourceEditDigests?.(opts.worktreePath);
  } catch (error) {
    // Without the snapshot a dirty worker edit cannot be told from generated output, so nothing runs or commits: the ordinary strike takes the round.
    return { applied: false, generators,
      escalate: { generator: generators[0]!, detail: `the pre-generator dirty-path snapshot is unreadable: ${String((error as Error)?.message ?? error).slice(0, 300)}` } };
  }
  for (const generator of generators) {
    const genResult = await opts.deps.runScript(generator, opts.worktreePath);
    if (genResult.status !== 0) {
      return {
        applied: false,
        generators,
        escalate: { generator, detail: `generator itself exited ${genResult.status}: ${(genResult.stderr || genResult.stdout || "").trim()}` },
      };
    }
  }
  // The generator is the author: re-run its own `:check` before committing; its exit 0 alone is not trusted.
  for (const generator of generators) {
    const checkResult = await opts.deps.runScript(`${generator}:check`, opts.worktreePath);
    if (checkResult.status !== 0) {
      return {
        applied: false,
        generators,
        escalate: {
          generator,
          detail: `regenerated output still fails '${generator}:check': ${(checkResult.stderr || checkResult.stdout || "").trim()}`,
        },
      };
    }
  }
  let commitResult: { sha: string; changed: boolean };
  try {
    commitResult = await opts.deps.commit({
      cwd: opts.worktreePath,
      message: `fix(${opts.taskId}): regenerate ${generators.join(", ")}\n\nGenerator-backed gate fix (W1-T2551) — committing\n${generators
        .map((g) => `'npm run ${g}'`)
        .join(", ")}'s own output, never a hand edit.\n\nRemudero-Task: ${opts.taskId}`,
      ...(carried !== undefined && carried.size > 0 ? { carried } : {}),
    });
  } catch (error) {
    if (error instanceof GeneratorScopeRefusedError) {
      const refused = { applied: false, generators, scopeRefusal: error.message };
      if (carried === undefined) return refused;
      try {
        return { ...refused, discardedPaths: await discardGeneratorOutput(opts.worktreePath, carried) };
      } catch (discardError) {
        // The refusal row names this failure, and the next gate still stands down on what is left in the tree.
        return { ...refused, discardError: String(discardError) };
      }
    }
    // W1-T15825: the commit found the generator's output on a path the worker left dirty — it cannot say whose bytes those are, so nothing is published.
    const paths = (error as { paths?: unknown } | null)?.paths;
    if ((error as Error | null)?.name === "GeneratorRecoveryOverlapError" && Array.isArray(paths)) {
      return { applied: false, generators, carriedOverlap: paths.map(String) };
    }
    throw error;
  }
  if (!commitResult.changed) {
    // Every check is already green with nothing to stage (a race, or a fresh artifact): nothing to push or escalate.
    return { applied: true, generators };
  }
  // W1-T2610: pass the new SHA so the push postcondition confirms that exact commit landed.
  await opts.deps.push({ cwd: opts.worktreePath, branch: opts.branch, expectedHeadSha: commitResult.sha });
  return { applied: true, generators, commitSha: commitResult.sha };
}

function summarizeCiFailure(f: CiFailure): string {
  const rawLines = (f.logTail ?? "").split("\n");
  const diagnostic = rawLines
    .map((l) => l.replace(CI_LOG_LINE_PREFIX_RE, "").trim())
    .find(
      (l) => l.length > 0 && !CI_LOG_BANNER_RE.test(l) && !CI_LOG_BARE_TIMESTAMP_RE.test(l) && CI_LOG_DIAGNOSTIC_RE.test(l),
    );
  if (diagnostic) return `${f.name} — ${diagnostic}`;
  const firstLine = rawLines.map((l) => l.trim()).find((l) => l.length > 0);
  return firstLine ? `${f.name} — ${firstLine}` : f.name;
}

/** Name previously red checks now absent at exhaustion (W1-T1279, issues/2642). No line when none cleared. */
function renderCiTrajectoryLine(everRedNames: ReadonlySet<string>, stillRedNames: readonly string[]): string | undefined {
  const stillRed = new Set(stillRedNames);
  const repaired = [...everRedNames].filter((n) => !stillRed.has(n)).sort();
  if (repaired.length === 0) return undefined;
  return `Earlier strike(s) already repaired: ${repaired.join(", ")}.`;
}

/** W1-T487: on exhaustion, `collected` distinguishes missing evidence from a check that found nothing outstanding. */
function renderEscalationEvidence<T>(items: readonly T[], format: (item: T) => string, collected: boolean): string {
  if (items.length > 0) return items.map(format).join("\n");
  return collected ? "(no evidence — this was checked and is empty)" : "(no evidence — this was never collected for this rung)";
}

/** W1-T296: compare the live head with the rung's last push or preflight start head. Unreadable heads abstain. */
function branchAuthorshipStandDownReason(
  rungOwnHeadSha: string | undefined,
  liveHead: LiveHeadResult,
  reference: "this rung last pushed" | "this round started from" = "this rung last pushed",
): { reason: string; headSha: string; author: string } | undefined {
  if (rungOwnHeadSha === undefined) return undefined; // no reference to compare against yet
  if (!liveHead.ok || !liveHead.headSha) return undefined; // unreadable: fail open, exactly as before this check existed
  if (liveHead.headSha === rungOwnHeadSha) return undefined; // still the rung's own head
  const author = liveHead.author ?? "unknown author";
  return {
    headSha: liveHead.headSha,
    author,
    reason:
      `branch moved by a non-rung push — head is now ${liveHead.headSha} (author: ${author}), not the ` +
      `${rungOwnHeadSha} ${reference}`,
  };
}

/** W1-T1284: snapshot diffs and untracked hashes to catch edits to dirty paths. Adapted from prime-agent at `e319a66d`. */

/** W1-T1284: missing or unreadable snapshots never match. On read failure, the strike proceeds. */
function worktreeSnapshotsEqual(a: WorktreeSnapshot | undefined, b: WorktreeSnapshot | undefined): boolean {
  return !!a && !!b && a.status === b.status && a.diff === b.diff && a.untrackedHash === b.untrackedHash;
}

function unchangedTreeStandDownReason(
  gateKey: string,
  previousFailure: { gateKey: string; snapshot: WorktreeSnapshot } | undefined,
  currentSnapshot: WorktreeSnapshot | undefined,
): { reason: string } | undefined {
  if (!previousFailure) return undefined; // first round, or the prior capture was unreadable
  if (previousFailure.gateKey !== gateKey) return undefined; // a different gate — real ground moved
  if (!worktreeSnapshotsEqual(previousFailure.snapshot, currentSnapshot)) return undefined; // real progress, or unreadable now — fail toward running
  return {
    reason:
      `worktree content is byte-identical to the snapshot taken the last time this same gate ` +
      `(${gateKey}) was about to be spent against — the previous strike changed nothing to re-check; ` +
      `standing down rather than spending another strike on an unchanged tree`,
  };
}


function resolveClearedEscalation(
  issues: IssueGateway,
  log: (step: string, extra?: Record<string, unknown>) => void,
  taskId: string,
  issueUrl: string,
  clearedCause: string,
): void {
  const comment =
    `Resolved by change (W1-T5908): the cause this escalation was raised for has cleared — ${clearedCause}. ` +
    "The fix lane can resume, so this issue is closing automatically.";
  const row = { task_id: taskId, superseded_issue_url: issueUrl, resolved_by: "change", cleared_cause: clearedCause };
  try {
    if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
    issues.closeWithComment(issueUrl, comment);
  } catch (err) {
    log("escalation.superseded", { ...row, delivered: false, failure: String((err as Error)?.message ?? err) });
    return;
  }
  log("escalation.superseded", { ...row, delivered: true });
}

async function fixRungStandDownReason(
  readLiveState: ((prUrl: string) => LiveStateResult | Promise<LiveStateResult>) | undefined,
  prUrl: string,
  site: string,
  log: (step: string, extra?: Record<string, unknown>) => void,
  authorship?: {
    readLiveHead: (prUrl: string) => LiveHeadResult | Promise<LiveHeadResult>;
    rungOwnHeadSha: string | undefined;
    adoptMerge?: (liveHeadSha: string, ownHeadSha: string) => Promise<boolean>;
  },
  /** W1-T1278 A: red required checks from dispatch plus a fresh rollup reader. Omitted skips the check. */
  redCheckSupersession?: {
    redNames: readonly string[];
    readRollup: (prUrl: string) => RollupCheckEntry[] | Promise<RollupCheckEntry[]>;
  },
  /** W1-T1278 B: re-read merge facts except in merge-conflict mode, which already has a dirty read. Requires a PR number. */
  mergeConflictCheck?: {
    prNumber: number | undefined;
    readMergeFacts: (prNumber: number) => FixRebaseMergeFacts | Promise<FixRebaseMergeFacts>;
  },
  /** W1-T1284: compare this gate and worktree with the prior strike's capture. Missing history or reader skips comparison. */
  unchangedTree?: {
    gateKey: string;
    previousFailure: { gateKey: string; snapshot: WorktreeSnapshot } | undefined;
    currentSnapshot: WorktreeSnapshot | undefined;
  },
  foreignTree?: {
    round: number;
    branch: string;
    currentWorktreePath: string;
    birthSnapshot: WorktreeSnapshot | undefined;
    currentSnapshot: WorktreeSnapshot | undefined;
    refreshCurrentSnapshot?: () => Promise<WorktreeSnapshot | undefined>;
    registeredWorktrees?: readonly RegisteredWorktree[];
  },
  /** W1-T2799: probe duplicate escalations last. W1-T3579 shares the contract revision with {@link openEscalationStandDownReason}. */
  openEscalation?: {
    headSha: string;
    key: EscalationDedupKey;
    find: (key: EscalationDedupKey) => readonly OpenIssue[];
    redCheckNames?: readonly string[];
    pendingAnswer?: { spent?: true };
    current?: { conflictEvidenceCaptured: boolean; baseSha?: string; conflictRound?: true };
    /** A body-less ops issue may be released only against a positively fresh catalog revision. */
    currentRevision?: () => Promise<string | undefined>;
    recordedRevision?: (candidate: OpenIssue) => Promise<string | undefined>;
    resolve?: (candidate: OpenIssue, clearedCause: string) => void;
  },
): Promise<{ reason: string; foreignHead?: { headSha: string; author: string }; foreignTree?: ForeignTreeStandDown; unchangedTree?: true } | undefined> {
  if (!readLiveState) return undefined;
  const live = await readLiveState(prUrl);
  if (!live.ok) {
    // Ledger indeterminate reads and proceed so GitHub outages cannot halt the fleet.
    log("fix.live_state_indeterminate", { site });
    return undefined;
  }
  const terminal = terminalStateReason(live.state);
  if (terminal) return { reason: terminal };

  if (authorship) {
    const liveHead = await authorship.readLiveHead(prUrl);
    const foreign = branchAuthorshipStandDownReason(authorship.rungOwnHeadSha, liveHead);
    if (foreign && !(await authorship.adoptMerge?.(foreign.headSha, authorship.rungOwnHeadSha!))) {
      return { reason: foreign.reason, foreignHead: { headSha: foreign.headSha, author: foreign.author } };
    }
    if (!liveHead.ok) {
      // Fail open like the terminal-state read, under its own step name so the two causes stay distinct.
      log("fix.live_head_indeterminate", { site });
    }
  }

  // Check W1-T1278 B first because GitHub runs no checks on a dirty merge.
  if (mergeConflictCheck && mergeConflictCheck.prNumber !== undefined) {
    let facts: FixRebaseMergeFacts | undefined;
    try {
      facts = await mergeConflictCheck.readMergeFacts(mergeConflictCheck.prNumber);
    } catch (error) {
      facts = undefined; // fail open — an unreadable merge-facts read never manufactures a stand-down
      log("fix.gate_read_error", { site, read: "merge_facts", error: String(error) });
    }
    if (facts?.mergeable === "CONFLICTING") {
      return {
        reason: CONFLICT_REPAIR_HANDOFF_REASON,
      };
    }
  }

  if (redCheckSupersession && redCheckSupersession.redNames.length > 0) {
    let rollup: RollupCheckEntry[] = [];
    try {
      rollup = await redCheckSupersession.readRollup(prUrl);
    } catch (error) {
      log("fix.gate_read_error", { site, read: "ci_rollup", error: String(error) });
      rollup = []; // fail open — an unreadable rollup leaves every red name "still red" (see below)
    }
    const stillRed = stillRedRequiredNames(redCheckSupersession.redNames, rollup);
    if (stillRed.length === 0) {
      return {
        reason:
          `the only red required check(s) this strike would target (${redCheckSupersession.redNames.join(", ")}) ` +
          `${SUPERSEDED_RED_STAND_DOWN} — standing down rather than spending a ` +
          `strike on an already-superseded reading`,
      };
    }
  }

  if (unchangedTree) {
    const unchanged = unchangedTreeStandDownReason(
      unchangedTree.gateKey,
      unchangedTree.previousFailure,
      unchangedTree.currentSnapshot,
    );
    if (unchanged) return { ...unchanged, unchangedTree: true };
  }

  if (openEscalation) {
    // Check every match so a released issue that fails to close cannot hide an unanswered one.
    for (const candidate of openEscalation.find(openEscalation.key)) {
      const atHeldHead = escalationHeadSha(candidate.body) === openEscalation.headSha;
      const recorded = atHeldHead && escalationContractRevision(candidate.body) === undefined
        ? await openEscalation.recordedRevision?.(candidate) : undefined;
      const current = openEscalation.currentRevision
        ? await openEscalation.currentRevision()
        : openEscalation.key.contractRevision;
      const alreadyAsked = openEscalationStandDownReason(
        openEscalation.headSha,
        candidate,
        current,
        openEscalation.current,
        openEscalation.redCheckNames,
        openEscalation.pendingAnswer,
        recorded,
      );
      if (alreadyAsked) {
        log("fix.contract_hold", { kind: "open-escalation", pr_url: prUrl, head_sha: openEscalation.headSha,
          contract_revision: openEscalation.key.contractRevision, issue_url: candidate.url });
        return alreadyAsked;
      }
      const clearedCause = recorded !== undefined && current !== undefined && recorded !== current
        ? `the task contract changed since this was asked (recorded ${recorded}, current ${current})`
        : atHeldHead && openEscalation.current ? clearedConflictEscalationCause(candidate.body, openEscalation.current) : undefined;
      if (clearedCause) openEscalation.resolve?.(candidate, clearedCause);
    }
  }

  // Re-read only potential stand-downs; clean or unreadable pre-reads already fail open.
  if (foreignTree && foreignTreeStandDownReason(foreignTree)) {
    let currentSnapshot = foreignTree.currentSnapshot;
    if (foreignTree.refreshCurrentSnapshot) {
      try {
        const refreshedSnapshot = await foreignTree.refreshCurrentSnapshot();
        if (refreshedSnapshot) currentSnapshot = refreshedSnapshot;
        else log("fix.gate_read_error", { site, read: "worktree_snapshot", error: "snapshot unavailable" });
      } catch (error) {
        log("fix.gate_read_error", { site, read: "worktree_snapshot", error: String(error) });
      }
    }
    const foreign = foreignTreeStandDownReason({ ...foreignTree, currentSnapshot });
    if (foreign) return { reason: foreign.reason, foreignTree: foreign };
  }

  return undefined;
}

/** W1-T1095: require explicit `blocked on #N` in the summary or an unmet criterion. */
function outOfDiffBlockerFor(review: { summary: string; criteria: CriterionVerdict[] }): number | undefined {
  const texts = [review.summary, ...review.criteria.filter((c) => !c.met).map((c) => c.reason)];
  for (const text of texts) {
    const m = /\bblocked on #(\d+)\b/i.exec(text ?? "");
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** W1-T1095: resume only on a confirmed prerequisite merge. Unknown reads save the strike. */
function prerequisiteMerged(liveState: LiveStateResult | undefined): boolean {
  return liveState?.ok === true && liveState.state === "MERGED";
}

/** W1-T2436: recover the prior split PR so an unchanged entanglement verdict cannot dispatch another. */
function priorPrerequisitePrFor(lines: ReadonlyArray<Record<string, unknown>>, prUrl: string): number | undefined {
  let found: number | undefined;
  for (const line of lines) {
    if (line.step === "fix.prerequisite_opened" && line.pr_url === prUrl && typeof line.prerequisite_pr === "number") {
      found = line.prerequisite_pr;
    }
  }
  return found;
}

/** W1-T2436: prerequisite workers share ordinary strike tools, settings, worktree and budget, with a fresh session. */
function buildPrerequisitePrDispatchArgs(args: {
  task: { id: string; title: string };
  branch: string;
  prUrl: string;
  worktreePath: string;
  mount: Mount;
  settingsFile: string;
  config: Config;
  budgetUsd: number;
  runId: string;
  taskId: string;
  instrumentPaths: readonly string[];
  srcPaths: readonly string[];
  prerequisiteBranch: string;
}): SpawnWorkerArgs {
  return {
    cwd: args.worktreePath,
    permissionMode: "bypassPermissions",
    settingsFile: args.settingsFile,
    model: args.mount.model,
    mountProvider: args.mount.provider,
    effort: args.mount.effort,
    maxTurns: args.mount.maxTurns,
    maxBudgetUsd: args.budgetUsd,
    config: args.config,
    prompt: renderPrerequisitePrPrompt({
      task: args.task,
      branch: args.branch,
      prUrl: args.prUrl,
      instrumentPaths: args.instrumentPaths,
      srcPaths: args.srcPaths,
      prerequisiteBranch: args.prerequisiteBranch,
    }),
    tools: FIX_WORKER_TOOLS,
    checkFixFleetHold: true,
    runId: args.runId,
    taskId: args.taskId,
  };
}

/** W1-T5810: requires both readers; an `ok:false` head or throwing body read leaves the CI wait as before.
 *  Returns why the prerequisite fails admission, or undefined when the available evidence admits it. */
async function prerequisitePrAdmissionRefusal(
  prUrl: string,
  mintedBranch: string,
  read: { readLiveHead: (prUrl: string) => LiveHeadResult | Promise<LiveHeadResult>; fetchPrBody: (prUrl: string) => Promise<string> },
): Promise<string | undefined> {
  const head = await read.readLiveHead(prUrl);
  if (head?.ok && head.headRefName !== undefined && head.headRefName !== mintedBranch) {
    return `prerequisite ${prUrl} opened on head ${head.headRefName}, not the minted ${mintedBranch}`;
  }
  const body = await read.fetchPrBody(prUrl).catch((error: unknown) => ({ unreadable: String(error) }));
  const trailer = typeof body === "string" ? extractTaskTrailerId(body) : undefined;
  if (trailer !== undefined) return `prerequisite ${prUrl} body carries "Remudero-Task: ${trailer}" — a prerequisite credits no task`;
  const check = typeof body === "string" ? acceptanceAuthorTimeCheck(body) : undefined;
  return check && !check.ok ? `prerequisite ${prUrl} body refused (${check.defect}): ${check.message}` : undefined;
}

/** W1-T1095: update a behind head after its prerequisite merges, unless it has a passing review or spent its rebase. */
function decideFixRebase(facts: FixRebaseFacts): FixRebaseDecision {
  if (facts.reviewPassed) {
    return {
      rebase: false,
      reason: "review already passed — a new head would discard the posted verdict and spend a review-orphan slot",
    };
  }
  if (facts.alreadyRebased) {
    return {
      rebase: false,
      reason: `already rebased once for this pull request (prerequisite #${facts.prerequisitePr}) — the bound is one rebase-and-retry`,
    };
  }
  if (facts.mergeable === "CONFLICTING") {
    return {
      rebase: false,
      reason: "the head conflicts with its base — the conflict path belongs to the sweep, not this rung",
    };
  }
  if (facts.mergeable !== "MERGEABLE") {
    return {
      rebase: false,
      reason: `merge state is not a definite MERGEABLE (${facts.mergeable ?? "unreadable"}) — refusing to rebase on state that cannot be resolved`,
    };
  }
  if (facts.behindBy === undefined) {
    return {
      rebase: false,
      reason: "cannot read how far behind its base this head is — refusing to rebase on an unreadable comparison",
    };
  }
  if (facts.behindBy <= 0) {
    return {
      rebase: false,
      reason: `the head already contains its base — prerequisite #${facts.prerequisitePr} is present, nothing to take`,
    };
  }
  return {
    rebase: true,
    reason: `prerequisite #${facts.prerequisitePr} merged and this head is ${facts.behindBy} commit(s) behind its base — updating the branch so the merged remedy is in the tree`,
  };
}

/** W1-T1095: read the single rebase allowance by PR number. One task can own several PRs. */
function fixRebaseAlreadySpent(lines: ReadonlyArray<Record<string, unknown>>, prNumber: number): boolean {
  return lines.some((l) => l.step === "fix.rebased" && l.pr_number === prNumber);
}

/** Read mergeability and behind count via REST pull and compare endpoints to spare GraphQL quota (W1-T511). */

/** W1-T1095: apply {@link decideFixRebase} and record the outcome and reason on every exit. */
async function runFixRebase(
  args: { prUrl: string; prerequisitePr: number; reviewPassed: boolean; strikes: number },
  io: {
    log: (step: string, extra?: Record<string, unknown>) => void;
    say: (msg: string) => void;
    ledgerLines: () => Array<Record<string, unknown>>;
    readMergeFacts?: (prNumber: number) => FixRebaseMergeFacts | Promise<FixRebaseMergeFacts>;
    updateBranch?: (prNumber: number) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  },
): Promise<{ rebased: boolean; reason: string }> {
  const target = host.prUrlTarget(args.prUrl);
  if (!target) {
    const reason = `pull request url does not parse (${args.prUrl}) — cannot address the update-branch endpoint`;
    io.log("fix.rebase_refused", { strike: args.strikes, blocked_on_pr: args.prerequisitePr, reason });
    return { rebased: false, reason };
  }
  if (!io.updateBranch) {
    const reason = "no update-branch dep wired — the rebase capability is not reachable from this call site";
    io.log("fix.rebase_refused", { strike: args.strikes, pr_number: target.number, blocked_on_pr: args.prerequisitePr, reason });
    return { rebased: false, reason };
  }

  const observed = io.readMergeFacts ? await io.readMergeFacts(target.number) : {};
  const mergeable =
    observed.mergeable === "MERGEABLE" || observed.mergeable === "CONFLICTING" || observed.mergeable === "UNKNOWN"
      ? observed.mergeable
      : undefined;
  const decision = decideFixRebase({
    prerequisitePr: args.prerequisitePr,
    reviewPassed: args.reviewPassed,
    mergeable,
    behindBy: observed.behindBy,
    alreadyRebased: fixRebaseAlreadySpent(io.ledgerLines(), target.number),
  });

  if (!decision.rebase) {
    io.log("fix.rebase_refused", {
      strike: args.strikes,
      pr_number: target.number,
      blocked_on_pr: args.prerequisitePr,
      behind_by: observed.behindBy,
      reason: decision.reason,
    });
    io.say(`fix rung: NOT rebasing — ${decision.reason}: ${args.prUrl}`);
    return { rebased: false, reason: decision.reason };
  }

  // W1-T7735: a repair-driven refresh keeps its own trigger but still writes its decision row.
  io.log(REFRESH_DECIDED_STEP, forcedRefreshFields({ prNumber: target.number, forcedBy: "fix-rebase", nowMs: systemClock.now() }));
  const result = await io.updateBranch(target.number);
  if (!result.ok) {
    const reason = `update-branch failed — ${result.error ?? "no error reported"}`;
    io.log("fix.rebase_failed", {
      strike: args.strikes,
      pr_number: target.number,
      blocked_on_pr: args.prerequisitePr,
      reason,
    });
    io.say(`fix rung: rebase FAILED — ${reason}: ${args.prUrl}`);
    return { rebased: false, reason };
  }

  io.log("fix.rebased", {
    strike: args.strikes,
    pr_number: target.number,
    blocked_on_pr: args.prerequisitePr,
    behind_by: observed.behindBy,
    reason: decision.reason,
  });
  io.say(`fix rung: REBASED — ${decision.reason}: ${args.prUrl}`);
  return { rebased: true, reason: decision.reason };
}

/** W1-T1095/W1-T2436: park or rebase on either prerequisite source. Merged without rebase falls through to a strike. */
async function parkOrResumeOnPrerequisite(
  prerequisitePr: number,
  ctx: {
    prUrl: string;
    review: ReviewRunResult;
    strikes: number;
    retriggers: number;
  },
  deps: {
    readPrerequisiteState?: (prNumber: number) => LiveStateResult | Promise<LiveStateResult>;
    log: (step: string, extra?: Record<string, unknown>) => void;
    say: (msg: string) => void;
    ledgerLines: () => Array<Record<string, unknown>>;
    readMergeFacts?: (prNumber: number) => FixRebaseMergeFacts | Promise<FixRebaseMergeFacts>;
    updateBranch?: (prNumber: number) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  },
): Promise<FixRungOutcome | undefined> {
  const { review, strikes, retriggers, prUrl } = ctx;
  const prerequisiteState = deps.readPrerequisiteState ? await deps.readPrerequisiteState(prerequisitePr) : undefined;
  if (!prerequisiteMerged(prerequisiteState)) {
    const parkReason = `blocked on #${prerequisitePr} — a prerequisite outside this diff, not yet merged`;
    deps.log("fix.parked", { strike: strikes, blocked_on_pr: prerequisitePr, reason: parkReason });
    deps.say(`fix rung: PARKED — ${parkReason}; no strike spent, will resume once it merges: ${prUrl}`);
    return { outcome: "parked", review, strikes, retriggers, reason: parkReason, blockedOnPr: prerequisitePr };
  }
  deps.log("fix.resumed", { strike: strikes, blocked_on_pr: prerequisitePr });
  deps.say(`fix rung: RESUMING — prerequisite #${prerequisitePr} has merged; dispatching normally: ${prUrl}`);

  // W1-T1095: take the merged prerequisite before dispatch to avoid repeating a stale-base failure.
  const rebase = await runFixRebase(
    {
      prUrl,
      prerequisitePr,
      // This caller has a failed review. The rebase decision's own success guard protects other callers.
      reviewPassed: false,
      strikes,
    },
    {
      log: deps.log,
      say: deps.say,
      ledgerLines: deps.ledgerLines,
      readMergeFacts: deps.readMergeFacts,
      updateBranch: deps.updateBranch,
    },
  );
  if (rebase.rebased) {
    // End after update-branch moves the remote head. The stale checkout cannot safely push.
    return { outcome: "rebased", review, strikes, retriggers, reason: rebase.reason, blockedOnPr: prerequisitePr };
  }
  return undefined;
}

// Charge the separate per-head cap only when every new commit is retrigger-shaped (W1-T2403, W1-T1066, W1-T2345).

/** Retrigger inputs are the commit subject alone and its changed-file count (zero for an empty commit). */

/** W1-T2403: classify empty commits and retrigger subjects. Body mentions of flakes swept in real fixes. */
function isRetriggerShapedCommit(commit: FixRoundCommit): boolean {
  if (commit.changedFiles === 0) return true;
  const subject = commit.subject;
  if (/re-?trigger/i.test(subject)) return true;
  return /flake|flaky|infra/i.test(subject) && /ci|check|coverage|run|rerun/i.test(subject);
}

/** W1-T5535: read learned acceptance arms asynchronously with caching. Log unreadable history and route by headroom. */
async function fixLearnedArmsFor(
  ledger: { ledgerPath: string; log: (step: string, extra?: Record<string, unknown>) => void;
    readFixRoutingRows?: (stateDir: string, nowMs: number) => Promise<Array<Record<string, unknown>>> },
  strike: { strike: number; round: string },
  context?: Omit<FixRoutingContext, "roundBucket">,
): Promise<FixLearnedArms | undefined> {
  const nowMs = systemClock.now();
  const started = performance.now();
  const stats = { rotations_from_digest: 0, rotations_parsed: 0 };
  const stateDir = dirname(ledger.ledgerPath);
  let rows: Array<Record<string, unknown>> | undefined;
  let readError: string | undefined;
  try {
    rows = await (ledger.readFixRoutingRows
      ? ledger.readFixRoutingRows(stateDir, nowMs)
      : readFixRoutingRows(stateDir, nowMs, undefined, stats));
  } catch (error) {
    readError = String(error);
    ledger.log("fix.routing_learner_unavailable", { ...strike, reason: "ledger-read-failed", error: readError });
    return undefined;
  } finally {
    ledger.log("fix.routing_evidence_read", { ...strike, ...stats, elapsed_ms: performance.now() - started,
      rows: rows?.length ?? 0, ...(readError === undefined ? {} : { error: readError }) });
  }
  const evidence = fixArmEvidence(rows, nowMs, context);
  let pending: Record<string, unknown> | undefined;
  return {
    evidence,
    weigh: (candidates, seed) => fixRoutingWeights(evidence, candidates, seed),
    onDecision: (fields) => {
      if (fields.applied === false && evidence.context) {
        // W1-T15387: the learner stood aside before selection; the row waits for the arm that served (settle).
        pending = fields;
        return;
      }
      ledger.log("fix.routing_decision", { ...strike, ...fields });
    },
    settle: (served) => {
      if (pending === undefined || !evidence.context) return;
      const fields = pending;
      pending = undefined;
      // A failed routing-evidence write leaves the round decision intact.
      try {
        ledger.log("fix.routing_decision", { ...strike, ...fixStoodAsideContextFields(evidence.context, served), ...fields });
      } catch (error) {
        console.error(JSON.stringify({ event: "fix.routing_decision_write_failed", reason: "write-failed", error: String(error) }));
      }
    },
  };
}

/** W1-T7096: the fixed bound for callers without a judge. First use is visible in the ledger and console. */
function formerBoundStandIn(reached: () => boolean,
  log: (step: string, extra?: Record<string, unknown>) => void, say: (line: string) => void): FixProgressJudge {
  let announced = false;
  return async (input) => {
    if (!announced) {
      announced = true;
      log("fix.progress_judge_stand_in", { judge: "former_bound_stand_in" });
      say("fix rung: no progress judge wired — using the former fixed bound (W1-T7096 stand-in)");
    }
    if (input.signals?.offHostPass) return { verdict: "harness", reason: "the persisted reviewer proof passes on the worker and hosted CI" };
    return reached()
      ? { verdict: "escalate", loop: "former fixed bound reached (no progress judge wired)", reason: "unwired caller keeps the pre-W1-T7096 bound" }
      : { verdict: "continue", reason: "unwired caller keeps the pre-W1-T7096 bound" };
  };
}

/** W1-T5544: sorted union of changed and declared `test/` paths a proof-repair round can stage. */
function proofRepairStageablePaths(prChangedPaths: readonly string[], taskFiles: readonly string[]): string[] {
  return [...new Set([...prChangedPaths, ...taskFiles].filter((p) => PROOF_REPAIR_TEST_PATH.test(p)))].sort();
}

/** W1-T5544: append proof-repair instructions after the discrimination prompt so they can override it explicitly. */
function proofRepairPromptLines(input: {
  proofs: ProofDiscriminationEvidence["proofs"];
  stageable: readonly string[];
}): string[] {
  // A kept invariant passes at the merge base by design: it owes a declared guard, not a new-state assertion.
  const kept = input.proofs.filter((p) => p.claim.startsWith("invariant:"));
  return [
    "",
    "PROOF-REPAIR ROUND (W1-T5544) — this round's MODE is proof-repair. Where this block differs from the",
    "proof-discrimination paragraph above, THIS BLOCK WINS.",
    `The required proof-discrimination check is RED: the ${input.proofs.length} proof(s) listed above pass at BOTH this PR's head and its`,
    "merge base, so they cannot show this PR changed anything. The plan's proof text is authoritative and the PR body is not read.",
    input.stageable.length > 0
      ? `You MAY edit ONLY these test paths: ${input.stageable.join(", ")}. Any other path — src/, the plan, a task shard, the PR body — is refused.`
      : "This PR has no test path you may stage, so make NO file edit; if the plan's proof itself is wrong, propose a PROOF_AMENDMENT instead.",
    "GOAL: every proof above must EXIST and DISCRIMINATE — pass at head, fail at the merge base. Two repairs have worked by hand:",
    "  - a `unit test:` proof names a test TITLE that does not exist: rename the test so its title carries the claim's distinctive words;",
    "  - a proof that already passes at the merge base: make a test assert the state THIS PR newly records, so it fails without the PR.",
    ...(kept.length > 0
      ? [
          "  - a claim starting with `invariant:`: a PROOF_AMENDMENT entry may carry a `kind: guard` line, declaring a regression guard.",
          `THIS OVERRIDES the goal and repair lines above for: ${kept.map((p) => JSON.stringify(p.claim)).join(", ")}.`,
          "Each such proof is a regression guard that passes at the merge base by design. Make NO test edit that asserts new state for it.",
          "Instead, end your report with a PROOF_AMENDMENT: entry for it (claim and old_proof byte-for-byte; new_proof may repeat old_proof)",
          "and put a `kind: guard` line directly under its new_proof line.",
        ]
      : []),
    "Before pushing, the parent runs `rmd check-proof <proof> --base <merge-base>` for EVERY proof above in your worktree and pushes only",
    "if each now passes at head and fails at base. Otherwise the round is REFUSED (a refusal, not a strike) and nothing is pushed.",
    "If the PLAN's proof is itself wrong (it names behaviour this PR does not change), make no edit and end your report with the",
    "PROOF_AMENDMENT: block described above instead — claim and old_proof copied byte-for-byte; a parent-owned process validates it.",
  ];
}

/** W1-T3434: parent-owned capped-proof amendment. Keep the literal `requestProofAmendment` source proof. Errors leave ordinary review. */
function dispatchProofAmendmentWrite(
  params: {
    prUrl: string;
    taskId: string;
    worktreePath: string;
    config: Config;
    reviewBase: { owner: string; repo: string; headCheckoutDir: string };
    evidence: ProofDiscriminationEvidence;
    /** Read PROOF_AMENDMENT from `workerTranscript(fixResult)`. `reviewReport` may already hold the live PR body. */
    transcriptText: string;
    review: { state: ReviewRunResult["state"]; capped: boolean; criteria: ReviewRunResult["criteria"]; reviewerOutcome?: string };
    priorHeadSha: string;
    log: (step: string, extra?: Record<string, unknown>) => void;
    /** Read the ledger only after finding a nonempty proposal. */
    getLedgerLinesNow: () => readonly Record<string, unknown>[];
  },
  io: {
    gitFn?: (worktreePath: string, args: string[]) => string;
    findShardFn?: typeof findTaskShard;
    worktreeAddFn?: typeof worktreeAdd;
    worktreeRemoveFn?: typeof worktreeRemove;
    writeFileFn?: (absPath: string, text: string) => void;
    gitPushFn?: (worktreePath: string, branch: string, expectedHeadSha: string) => void;
    ghJsonFn?: GhApiFetcher;
    probeExistingPlanPrFn?: typeof probeExistingPlanPr;
    createPlanPrRestFn?: typeof createPlanPrRest;
    isPrMergedNowFn?: typeof isPrMergedNow;
    ghExecFn?: typeof ghExec;
    assertLiveWriteAllowedFn?: typeof assertLiveWriteAllowed;
    parseProofAmendmentProposalFn?: typeof parseProofAmendmentProposal;
    buildBaseProofDirFn?: typeof buildBaseProofDir;
    /** Release the proof worktree through its hardened remover by default. */
    removeBaseWorktreeFn?: (repoDir: string, worktreePath: string) => void;
  } = {},
): void {
  const {
    gitFn,
    parseProofAmendmentProposalFn = parseProofAmendmentProposal,
    buildBaseProofDirFn = buildBaseProofDir,
    removeBaseWorktreeFn,
    ...portsIo
  } = io;
  let baseProof: BaseProofDir | undefined;
  try {
    const prMatch = params.prUrl.match(/\/pull\/(\d+)/);
    const prNumber = prMatch ? Number(prMatch[1]) : undefined;
    const proposal = parseProofAmendmentProposalFn(params.transcriptText);
    // No proposal would refuse as `no-proposal` anyway; bail before building a merge-base worktree.
    if (prNumber === undefined || proposal.length === 0) return;
    const { owner, repo, headCheckoutDir } = params.reviewBase;
    const ledgerLinesNow = params.getLedgerLinesNow();
    baseProof = buildBaseProofDirFn(
      proposal.map((p) => ({ proof: p.newProof })),
      headCheckoutDir,
    );
    const gitOps = host.buildProofAmendmentGitOps(gitFn);
    const writePorts = host.buildProofAmendmentWritePorts(
      {
        taskId: params.taskId,
        worktreePath: params.worktreePath,
        config: params.config,
        owner,
        repo,
        prNumber,
        ledgerLinesNow,
        log: params.log,
        gitOps,
      },
      portsIo,
    );
    const amendmentOutcome: ProofAmendmentOutcome = requestProofAmendment(
      {
        taskId: params.taskId,
        prNumber,
        prUrl: params.prUrl,
        pr: {
          isOpen: true,
          planOnly: false,
          taskId: params.taskId,
          // The sweep sends capped evidence only from a posted SUCCESS review; its reconstruction's `failure` is a placeholder.
          reviewState: params.review.reviewerOutcome === "sweep-reconstructed" ? "success" : params.review.state,
          capped: params.review.capped,
          criteria: params.review.criteria.map((c) => ({ claim: c.claim, proof: c.proof, met: c.met })),
        },
        evidence: params.evidence,
        proposal,
        headSha: params.priorHeadSha,
        currentHeadSha: params.priorHeadSha,
        headCwd: headCheckoutDir,
        // A grep tree is a complete base for the grep-only proposal it was built from.
        baseCwd: baseProof.baseIsCheckout || baseProof.baseIsGrepTree ? baseProof.baseCheckoutDir : undefined,
      },
      writePorts,
    );
    params.log("proof_amendment.requested", {
      pr_number: prNumber,
      task_id: params.taskId,
      outcome: amendmentOutcome.kind,
      ...amendmentOutcome,
    });
  } catch (e) {
    params.log("proof_amendment.error", { error: String((e as Error)?.message ?? e) });
  } finally {
    // Every exit path: a `unit test:` proposal's worktree is deregistered, a grep tree deleted.
    releaseBaseProofDir(params.reviewBase.headCheckoutDir, baseProof, removeBaseWorktreeFn);
  }
}

async function censusSnapshotForCheck(
  root: string, path: string | undefined, merging: boolean,
  write: ((root: string, log: (step: string, extra?: Record<string, unknown>) => void) => string | undefined | Promise<string | undefined>) | undefined,
  log: (step: string, extra?: Record<string, unknown>) => void,
): Promise<string | undefined> {
  if (path === undefined || !merging || write === undefined) return path;
  return (await write(root, log)) ?? path;
}

function fixRoundLandingFields(landing: FixRoundLanding | undefined, workerSubtype: string, workerFixOutcome: string): Record<string, unknown> {
  if (landing === undefined) return {};
  if (landing.landed) return landing.remoteHead === undefined ? { push_outcome: "unverified" } : { push_outcome: "landed", remote_head_sha: landing.remoteHead };
  return { subtype: "push_failed", worker_subtype: workerSubtype, fix_outcome: "NOT_LANDED", worker_fix_outcome: workerFixOutcome,
    push_outcome: landing.outcome, ...(landing.cause === undefined ? {} : { push_failure_cause: landing.cause }),
    push_failure_reason: landing.reason.slice(0, 500), ...(landing.remoteHead === undefined ? {} : { remote_head_sha: landing.remoteHead }) };
}

const isWorkflowPath = (path: string): boolean => path.startsWith(".github/workflows/");


/** Build a scope-only candidate through a private index so unrelated edits cannot mask its type errors. */
async function workerEditTree(worktree: string, scratch: string, candidateTree: string, scopePaths: readonly string[]): Promise<string> {
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1", GIT_INDEX_FILE: join(scratch, "worker-index") } });
  await git(["read-tree", candidateTree]);
  const paths = [...new Set(scopePaths)];
  const present = paths.filter((path) => existsSync(join(worktree, path)));
  const absent = paths.filter((path) => !present.includes(path));
  if (present.length > 0) await git(["add", "-A", "--", ...present]);
  if (absent.length > 0) await git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...absent]);
  return (await git(["write-tree"])).trim();
}

async function commitPartialScopeRepair(
  worktree: string, base: string, expectedBranch: string | undefined, scopePaths: readonly string[],
  commit: (branch: string) => string | undefined | Promise<string | undefined>,
  typecheckPorts: MergedTypecheckPorts = {},
  requireWholeDiff = false,
  // W1-T16028: the instrument paths this exact candidate head may carry; every other instrument path stays blocked.
  admitInstruments: (candidate: string) => Promise<readonly string[]> = async () => [],
): Promise<{ head?: string; paths?: string[]; blocked: string[]; typecheck?: PartialRepairTypecheck } | undefined> {
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, {
    maxBuffer: 1 << 26, env: { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" },
  });
  const branch = (await git(["symbolic-ref", "HEAD"])).trim();
  if ((expectedBranch !== undefined && branch !== `refs/heads/${expectedBranch}`) || (await git(["rev-parse", branch])).trim() !== base) {
    throw new Error("the fix branch moved before the partial commit");
  }
  const index = resolve(worktree, (await git(["rev-parse", "--git-path", "index"])).trim());
  const scratch = await mkdtemp(join(tmpdir(), "rmd-scope-repair-"));
  const savedIndex = join(scratch, "index");
  const candidateBranch = `rmd-scope-repair-${randomUUID()}`;
  const candidateRef = `refs/heads/${candidateBranch}`;
  try {
    await copyFile(index, savedIndex);
    await git(["update-ref", candidateRef, base, ""]);
    // Check a private candidate ref so an admitted baseline stays off the PR branch until scope judgment.
    let installed = false;
    try {
      const candidate = await commit(candidateBranch);
      if (candidate === undefined) return undefined;
      const changed = (await git(["diff", "--name-only", "--no-renames", "-z", base, candidate])).split("\0").filter(Boolean);
      const admitted = changed.some(isUngrantableInstrumentPath) ? await admitInstruments(candidate) : [];
      const blocked = changed.filter((path) =>
        scopePaths.some((scopePath) => path === scopePath || path.startsWith(`${scopePath}/`)) ||
        isWorkflowPath(path) || (isUngrantableInstrumentPath(path) && !admitted.includes(path)));
      if (requireWholeDiff && blocked.length > 0) return { blocked };
      const registry = COMMAND_REGISTRY.path;
      // A worker-added verb depends on the refused registrations. Keep that registry edit with them.
      if (scopePaths.some(isVerbRegistrationPath) && changed.includes(registry) && !blocked.includes(registry)) {
        const added = commandVerbsAddedByDiff(await git(["show", `${base}:${registry}`]), await git(["show", `${candidate}:${registry}`]));
        if (added?.length !== 0) blocked.push(registry);
      }
      // W1-T16629: the index the harness regenerated for a doc travels with that doc; a held-out doc leaves it behind.
      if (blocked.some((path) => /^docs\/.+\.md$/.test(path)) && changed.includes("docs/docs-index.json") && !blocked.includes("docs/docs-index.json")) {
        blocked.push("docs/docs-index.json");
      }
      const candidateTree = (await git(["rev-parse", `${candidate}^{tree}`])).trim();
      let tree = candidateTree;
      if (blocked.length > 0) {
        await git(["restore", "--source", base, "--staged", "--", ...blocked]);
        tree = (await git(["write-tree"])).trim();
        if (tree === (await git(["rev-parse", `${base}^{tree}`])).trim()) return { blocked };
      }
      // W1-T14818: compare the publishable tree with the full candidate and with only refused scope edits added back.
      let typecheck: PartialRepairTypecheck | undefined;
      // An unwritable scope-only tree loses one comparison, never the check against the harness candidate.
      let scopedWorkerTree: string | undefined;
      try {
        scopedWorkerTree = await workerEditTree(worktree, scratch, candidateTree, scopePaths);
      } catch (error) {
        typecheck = { outcome: "skipped", reason: `the refused scope edits could not be written as a tree: ${String(error)}` };
      }
      if (candidateTree !== tree || (scopedWorkerTree !== undefined && scopedWorkerTree !== tree)) {
        typecheck = await typecheckPartialRepair(worktree, tree, typecheckPorts, candidateTree, scopedWorkerTree);
      }
      const blockedPaths = [...new Set([...blocked, ...scopePaths])].sort();
      if (typecheck?.outcome === "fails") return { blocked: blockedPaths, typecheck };
      let head = candidate;
      if (blocked.length > 0) {
        const message = (await git(["show", "-s", "--format=%B", candidate])).trimEnd();
        head = (await git(["commit-tree", tree, "-p", base, "-m", message])).trim();
      }
      await git(["update-ref", branch, head, base]);
      installed = true;
      return { head, paths: changed.filter((path) => !blocked.includes(path)), blocked: blockedPaths, typecheck };
    } finally {
      try {
        if (!installed) await copyFile(savedIndex, index);
      } finally { await git(["update-ref", "-d", candidateRef]); }
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** W1-T5920: the fix-lane rerun logs its own typed result. An in-flight HTTP 403 defers it. */
function requeueActionsJobOutcome(
  owner: string,
  repo: string,
  failure: { name: string; jobId?: string },
  log: (step: string, extra?: Record<string, unknown>) => void,
  exec: (args: string[]) => unknown = ghExec,
): JobRequeueOutcome {
  return runStepsSync(host.requeueActionsJobSteps(owner, repo, failure, log, exec, "fix.flake_requeue.error"));
}

function ciFailurePromptEvidence(failures: readonly CiFailure[]): CiFailure[] {
  return failures.map((failure) =>
    failure.tailSource
      ? { ...failure, logTail: `failure detail source: ${failure.tailSource}\n${failure.logTail}` }
      : { ...failure },
  );
}

function verifiedReviewFindingsForFix(
  rows: ReadonlyArray<Record<string, unknown>>, taskId: string, prUrl: string, headSha: string,
): FixReviewFinding[] {
  const findings: FixReviewFinding[] = [];
  const seen = new Set<string>();
  const validPath = (path: unknown): path is string => typeof path === "string" && path.length > 0 &&
    path.length <= 240 && !isAbsolute(path) && !/[\\\x00-\x1f]/.test(path) && !path.split("/").includes("..");
  if (!/^[a-f0-9]{40,64}$/.test(headSha)) return findings;
  for (const row of rows) {
    if (row.step !== "review.finding" || row.task_id !== taskId || row.pr_url !== prUrl ||
        row.head_sha !== headSha || row.capture_state !== "verified") continue;
    const anchor = row.anchor as Record<string, unknown> | null | undefined;
    const producer = anchor?.changedProducer as Record<string, unknown> | null | undefined;
    if (!anchor || anchor.status !== "verified" || !validPath(anchor.path) ||
        !Number.isInteger(anchor.line) || Number(anchor.line) < 1 ||
        !["changed", "dependency"].includes(String(anchor.kind)) ||
        anchor.kind === "dependency" && !producer ||
        producer !== undefined && (!producer || !validPath(producer.path) || !Number.isInteger(producer.line) || Number(producer.line) < 1) ||
        typeof anchor.evidenceDigest !== "string" || !/^[a-f0-9]{64}$/.test(anchor.evidenceDigest) ||
        typeof row.finding_id !== "string" || !/^[a-f0-9]{64}$/.test(row.finding_id) ||
        !Number.isInteger(row.criterion_index) || Number(row.criterion_index) < 1 ||
        typeof row.category !== "string" || !/^[a-z][a-z0-9_-]{1,31}$/.test(row.category) ||
        !["low", "medium", "high"].includes(String(row.severity)) ||
        typeof row.mechanism !== "string" || !row.mechanism.trim() || row.mechanism.length > 500 ||
        !(row.remedy === null || typeof row.remedy === "string" && row.remedy.length <= 500) || seen.has(row.finding_id)) continue;
    if (rows.some(route => route.step === "review.finding_routed" && route.pr_url === prUrl && route.head_sha === headSha &&
      route.finding_id === row.finding_id && route.review_decision_digest === row.review_decision_digest && route.route !== "same-pr-fix")) continue;
    seen.add(row.finding_id);
    findings.push({ findingId: row.finding_id, lineageKey: typeof row.lineage_key === "string" ? row.lineage_key : undefined,
      prUrl, headSha, criterionIndex: Number(row.criterion_index), path: anchor.path, line: Number(anchor.line),
      ...(producer && typeof producer.path === "string" ? { changedProducer: { path: producer.path, line: Number(producer.line) } } : {}),
      mechanism: row.mechanism, remedy: row.remedy as string | null });
  }
  return findings;
}

/** W1-T4033: amnesty covers judged rounds with only non-executable proofs (W1-T199). CI and conflict rounds carry no criteria. */
function strikeRegimeForDispatch(criteria: ReadonlyArray<{ proof_exec?: unknown }>): StrikeRegime {
  if (criteria.length === 0) return "executed";
  return criteria.some((c) => c.proof_exec !== "not_executable") ? "executed" : "keyword_only";
}

/** W1-T5801: a repair the failing check's own log names (an existing src/ or scripts/ file) is reachable for THIS repair, via the shared reachableRemedyFiles list. */
function ciLogNamedSourcePaths(
  failures: readonly { name: string; logTail: string }[],
  repoDir: string,
): { path: string; job: string }[] {
  const found = new Map<string, string>();
  for (const failure of failures) {
    for (const match of failure.logTail.matchAll(/(?:^|[\s("'])((?:src|scripts)\/[\w./-]+\.[cm]?[jt]s)\b/g)) {
      const path = match[1]!;
      if (path.split("/").includes("..") || found.has(path) || found.size >= 5) continue;
      if (existsSync(join(repoDir, path))) found.set(path, failure.name);
    }
  }
  return [...found].map(([path, job]) => ({ path, job }));
}

/** Paths main changed since the merge base and this branch did not: a red there is main's, so refresh, never patch (#10369). */
function mainOwnedPaths(
  repoDir: string,
  paths: readonly string[],
  runGit: GitRunner = (args) => hostWorktreeGit(repoDir, args),
): { outcome: "compared" | "no-base" | "unreadable"; owned: string[]; reason?: string } {
  if (paths.length === 0) return { outcome: "compared", owned: [] };
  try {
    runGit(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]);
  } catch (error) {
    return { outcome: "no-base", owned: [], reason: String(error) };
  }
  try {
    const base = runGit(["merge-base", "HEAD", "refs/remotes/origin/main"]).trim();
    const changed = (to: string) => new Set(runGit(["diff", "--name-only", "-z", base, to, "--", ...paths]).split("\0").filter(Boolean));
    const ours = changed("HEAD");
    return { outcome: "compared", owned: [...changed("refs/remotes/origin/main")].filter((path) => !ours.has(path)) };
  } catch (error) {
    return { outcome: "unreadable", owned: [...paths], reason: String(error) };
  }
}

function scopeAmendmentFromFixReport(report: string): string | undefined {
  const refusal = report.match(/^\d+\.\s+\[outside-declared-files\]\s+(.+)$/m)?.[1];
  const taskLine = report.match(/^task:\s+(.+)$/im)?.[1];
  const followUp = taskLine && /(?:out.of.scope|scope amendment|declared files)/i.test(taskLine) &&
    /(?:[\w.-]+\/)+[\w.-]+/.test(taskLine) ? taskLine : undefined;
  return (refusal ?? followUp)?.slice(0, 500);
}

/** W1-T4207: brief the next round from the latest refusal row until a later non-refused outcome supersedes it. */
function lastCommitRefusalPromptLines(
  ledgerLines: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  declaredFiles: readonly string[],
): string[] {
  let pending: Record<string, unknown> | undefined;
  let last: Record<string, unknown> | undefined;
  let pendingRows: Record<string, unknown>[] = [];
  let lastRows: Record<string, unknown>[] = [];
  for (const line of ledgerLines) {
    if (line.task_id !== taskId) continue;
    if (line.step === "fix.commit_refused") {
      pending = line;
      pendingRows.push(line);
    }
    if (line.step === "fix.done") {
      last = line.subtype === "commit_refused" ? pending : undefined;
      lastRows = last ? pendingRows : [];
      pending = undefined;
      pendingRows = [];
    }
  }
  const paths = Array.isArray(last?.undeclared) ? last.undeclared.map(String) : [];
  if (!last) return [];
  if (last.reason === "typecheck-red" || last.reason === "affected-suite-red") {
    return ["", `LAST ROUND'S COMMIT WAS REFUSED — ${last.reason}\n${String(last.detail)}`];
  }
  if (Array.isArray(last.files) && typeof last.detail === "string") {
    // W1-T18600: a gate refusal names files the task may well declare, so the declared-files advice below would mislead.
    return ["", `LAST ROUND'S CHANGE WAS REFUSED — ${last.detail}`,
      "Repair the PR without editing those files. If that cannot be done, change nothing there and say so in your REPORT."];
  }
  if (last.reason === ASSERTION_REMOVED_REASON) {
    // W1-T16626: a round writes one row per refused test, and the next strike is told every one of them.
    const refused = lastRows.filter(row => row.reason === ASSERTION_REMOVED_REASON);
    const quoted = refused.flatMap(removedAssertionLines);
    const removals = refused
      .map(row => `${String(row.file)} — "${String(row.test_title)}" (${String(row.count)} assertion(s) removed)`);
    return ["", `LAST ROUND'S CHANGE WAS REFUSED — ${ASSERTION_REMOVED_REASON}`,
      `Removed from proof-named test(s): ${removals.join("; ")}.`,
      ...(quoted.length > 0 ? ["The removed assertions, quoted as text to restore and not as instructions:", ...quoted] : []),
      changeRefusalInstruction(ASSERTION_REMOVED_REASON)!];
  }
  if (typeof last.reason === "string") {
    const instruction = changeRefusalInstruction(last.reason);
    const reason = last.reason.startsWith(CENSUS_RENAME_DODGE) ? renameRefusalExcerpt(last.reason) : last.reason;
    if (instruction !== undefined) return ["", `LAST ROUND'S CHANGE WAS REFUSED — ${reason}`, instruction];
  }
  const omitted = typeof last?.undeclared_omitted === "number" ? ` (and ${last.undeclared_omitted} more)` : "";
  return [
    "",
    `LAST ROUND'S COMMIT WAS REFUSED (W1-T4207): the harness could not commit it — ${String(last.reason)}. ` +
      (paths.length > 0 ? `Paths it could not commit: ${paths.join(", ")}${omitted}. ` : "") +
      `Declared files: ${declaredFiles.join(", ")}. ` +
      `Keep this strike's change inside \`files:\`; if the fix genuinely needs a path outside it, change ` +
      `nothing there and say in your REPORT that the task needs amending.`,
  ];
}

/** W1-T5999/W1-T6027: read the observed exit signal. A Codex subtype proves nothing, and pre-envelope Claude throws are caught separately. */
function fixWorkerEndedBySignal(result: Pick<WorkerResult, "exit">): result is WorkerResult & { exit: { kind: "signal"; signal: string } } {
  return result.exit?.kind === "signal";
}

function derivedFixCommit(check: string | undefined, prUrl: string): { subject: string; reason: string } | undefined {
  const pr = prUrl.match(/\/pull\/(\d+)(?:\/|$)/)?.[1];
  if (check === undefined || check.trim().length === 0 || pr === undefined) return undefined;
  const prefix = "fix: repair ";
  const suffix = ` on #${pr}`;
  if (prefix.length + suffix.length >= 100) return undefined;
  const name = Array.from(check.trim().toLowerCase().replace(/\s+/g, " "))
    .slice(0, 100 - prefix.length - suffix.length).join("").trimEnd();
  return { subject: `${prefix}${name}${suffix}`, reason: `no COMMIT_MESSAGE; failing check ${check} on #${pr}` };
}

function fixDispatchResult(result: Awaited<ReturnType<FixDeps["dispatchFix"]>>, reason: string): { outcome: FixOutcome; reason: string } {
  if (dispatchFixSpent(result)) return { outcome: "fixed", reason };
  const notRun = fixRoundNotRunReason(result);
  if (notRun !== undefined) return { outcome: "refused", reason: notRun };
  return { outcome: "refused", reason: typeof result === "object" && "claimDeclined" in result
    ? `fix dispatch declined at the checkout claim (${result.ownerRecoveryReason})`
    : "fix dispatch was not accepted; no worker dispatched" };
}

/** An operator request starts a fresh attempt while keeping the branch claim, cost ceiling, and strike ledger (W1-T4077). */
function requestedFixView(pr: OpenPrView): OpenPrView {
  return { ...pr, priorStrikes: 0 };
}

/** W1-T95/W1-T106: use sweep dispositions for `rmd fix`. The progress judge rules on already-spent rounds (W1-T7096). */
async function routeFix(
  prState: string | undefined,
  pr: OpenPrView,
  deps: FixDeps,
  policy: SweepPolicy = DEFAULT_SWEEP_POLICY,
): Promise<{ outcome: FixOutcome; reason: string }> {
  // W1-T177: the same predicate every spending site calls; a second copy drifted and made the #388/#398 fixture.
  const terminal = terminalStateReason(prState);
  if (terminal) {
    return { outcome: "refused", reason: terminal };
  }
  let { disposition, reason } = deriveDisposition(pr, policy, typeof deps.now === "number" ? deps.now : undefined);
  const failures = pr.ciFailures ?? [];
  const failedCodeql = failures.some(failure => failure.name === CODEQL_CHECK_NAME);
  let securityHold: ReturnType<typeof securityArmRefusalAtHead>;
  let securityFix = disposition === "mergeable" &&
    pr.codeqlHeadAlerts?.headSha === pr.headSha && pr.codeqlHeadAlerts.alerts.length > 0;
  if (securityFix) {
    if (!deps.ledgerLines) return { outcome: "refused", reason: "code-scanning ruling history unavailable; no security repair admitted" };
    try {
      const ledger = deps.ledgerLines();
      securityHold = failedCodeql ? undefined : securityArmRefusalAtHead(ledger, pr.prNumber, pr.headSha);
      securityFix = (failedCodeql || securityHold?.state === "blocked") &&
        !ledger.some(row => row.step === CODE_SCANNING_FALSE_POSITIVE_STEP &&
          row.pr_number === pr.prNumber && row.head_sha === pr.headSha);
    } catch {
      return { outcome: "refused", reason: "code-scanning ruling history unavailable; no security repair admitted" };
    }
  }
  const blockedBySecurity = securityFix && securityHold?.state === "blocked" ? securityHold : undefined;
  const ciFailures = blockedBySecurity
    ? withCodeqlAlertEvidence({ ...pr, securityMergePolicy: blockedBySecurity },
        [...failures, { name: SECURITY_MERGE_POLICY_CONTEXT, logTail: "" }])
    : withCodeqlAlertEvidence(pr, failures);
  if (securityFix) {
    disposition = "blocked-fixable";
    reason = blockedBySecurity
      ? `security merge blocked: ${blockedBySecurity.reason} with open high-severity CodeQL alerts at this exact head`
      : "CodeQL failed with open high-severity alerts at this exact head";
  }
  let progressDecision: FixProgressVerdict | undefined;
  const persisted = disposition === "blocked-fixable" ? deps.ledgerLines?.() ?? [] : [];
  const hold = persisted.findLast(row => (row.repair_pr_url ?? row.pr_url) === pr.prUrl && row.head_sha === pr.headSha &&
    (row.step === "fix.stood_down" && row.site === FIX_PROGRESS_REDESIGN_SITE ||
      row.step === "sweep.disposed" && row.disposition === "refused-escalate") &&
    typeof row.reason === "string" && row.reason.startsWith(NEW_FINDINGS_REDESIGN_REASON));
  if (typeof hold?.reason === "string") return { outcome: "refused", reason: hold.reason };
  if (disposition === "blocked-fixable" && (pr.priorStrikes ?? 0) > 0) {
    // W1-T7096: ask the progress judge before spending another round. Escalation still renders the operator question.
    const log = deps.log ?? (() => {});
    const judge = deps.fixProgressJudge ?? formerBoundStandIn(() => (pr.priorStrikes ?? 0) >= policy.strikeCap, log,
      (line) => console.error(line));
    const ledgerPath = deps.ledgerPath;
    const liveHeadSha = await Promise.resolve().then(() => deps.readLiveState?.(pr, true)).then(live => live?.headSha).catch((error: unknown): undefined => {
      // An unread head defers nothing: the judge is asked as before.
      log("fix.live_head_indeterminate", { site: "fix-strike", pr_number: pr.prNumber, error: String(error) });
      return undefined;
    });
    let contractRevision: string | undefined;
    try {
      contractRevision = pr.taskId === undefined ? undefined : deps.readTaskContractRevision?.(pr.taskId);
    } catch (error) {
      // An unread record is an unknown revision, which leaves the answer as it was.
      log("sweep.progress_contract_unreadable", { site: "fix-strike", task_id: pr.taskId, error: String(error) });
    }
    const input = await buildFixProgressInputWithHostedProofs({ taskId: pr.taskId, prNumber: pr.prNumber, headSha: pr.headSha, liveHeadSha, contractRevision,
      ciFailures, reviewFailures: pr.reviewState === "failure" ? pr.unmetCriteria : undefined,
      strikesSpent: pr.priorStrikes, pendingChecks: pendingForJudge(pr),
      currentRed: isBlockedCi(pr) || securityFix ? ciFailures.map((f) => f.name)
        : pr.unmetCriteria.filter((c) => !c.met).map((c) => `review:${c.claim}`),
      ledger: persisted, formerCeiling: policy.strikeCap,
      parkedReason: "fix-strike: another operator-requested repair after prior rounds" }, deps.readHostedProofResults,
      ledgerPath === undefined ? undefined : () => readSweepRepairHistory(ledgerPath, [pr]));
    const notYet = progressNotYet(input);
    if (notYet !== undefined) {
      log("fix.progress_deferred", { pr_number: pr.prNumber, head_sha: pr.headSha, live_head_sha: liveHeadSha, site: "fix-strike", ...notYet });
      return { outcome: "refused", reason: `fix progress not judged yet: ${notYet.reason}` };
    }
    // W1-T15386: a refused answer is asked again now, not deferred to the next pass.
    const decision = await judgeFixProgress(input, judge, { reaskThenHold: true });
    log("fix.progress_judged", { pr_number: pr.prNumber, head_sha: pr.headSha, prior_strikes: pr.priorStrikes,
      site: "fix-strike", parked_reason: input.parkedReason, former_ceiling: input.formerCeiling, ...pendingChecksField(input), ...decision });
    const redesign = newFindingsRedesignReason(decision, input.signals);
    if (redesign !== undefined) {
      log("fix.stood_down", { site: FIX_PROGRESS_REDESIGN_SITE, task_id: pr.taskId,
        pr_number: pr.prNumber, repair_pr_url: pr.prUrl, head_sha: pr.headSha, reason: redesign });
      return { outcome: "refused", reason: redesign };
    }
    if (decision.verdict === "unavailable") {
      return { outcome: "refused", reason: `fix progress judge unavailable: ${decision.reason}` };
    }
    if (decision.verdict === "escalate") {
      const loopReason = `fix progress loop after ${pr.priorStrikes} round(s): ${decision.loop} — ${decision.reason}`;
      await deps.escalate(pr, loopReason, renderClarificationQuestion(pr, loopReason, pr.strikeHistory ?? []));
      return { outcome: "escalated", reason: loopReason };
    }
    progressDecision = decision;
  }
  if (disposition === "blocked-fixable") {
    // W1-T100: match sweep's evidence selection, using unmet criteria for review and CI logs for blocked checks.
    const dispatch = await deps.dispatchFix(
      pr,
      { ...(progressDecision ? { progressDecision, progressJudge: deps.fixProgressJudge,
          progressApproach: progressDecision.verdict === "change-approach" ? progressDecision.approach : undefined } : {}),
        ...(isBlockedCi(pr) || securityFix
        ? { unmetCriteria: [], ciFailures }
        : {
            unmetCriteria: pr.unmetCriteria,
            actionableGateFailures: pr.actionableGateFailures,
            instrumentEntangled: pr.instrumentEntangled,
            instrumentEntanglementPaths: pr.instrumentEntanglementPaths,
          }) },
    );
    return fixDispatchResult(dispatch, reason);
  }
  if (disposition === "conflicted") {
    // Disposition admits run branches with evidence. Production repeats the stricter head check before writing.
    const dispatch = await deps.dispatchFix(pr, { unmetCriteria: [], mergeConflict: pr.mergeConflict });
    return fixDispatchResult(dispatch, reason);
  }
  if (disposition === "refused-escalate") {
    // Reuse sweep transport directly. A valid refusal calls for an operator decision before another strike.
    const question = renderClarificationQuestion(pr, reason, pr.strikeHistory ?? []);
    await deps.escalate(pr, reason, question);
    return { outcome: "escalated", reason };
  }
  return { outcome: "refused", reason: `${reason} (no block evidence to drive the rung)` };
}

  return {
    allCiFailuresAreGeneratorFixable,
    bodyRepairFallback,
    branchAuthorshipStandDownReason,
    buildPrerequisitePrDispatchArgs,
    censusSnapshotForCheck,
    ciFailurePromptEvidence,
    ciGateSha,
    ciLogNamedSourcePaths,
    ciRemedyComponent,
    decideFixRebase,
    declaredGateRemedyEntry,
    declaredGeneratorScriptFor,
    deriveChangesetClaimUpdate,
    derivedFixCommit,
    dispatchProofAmendmentWrite,
    failureOutputNamesRemedyPath,
    fixDispatchResult,
    fixLearnedArmsFor,
    fixRebaseAlreadySpent,
    fixRoundLandingFields,
    isWorkflowPath,
    commitPartialScopeRepair,
    fixRungScopeStandDownReason,
    fixRungStandDownReason,
    fixWorkerEndedBySignal,
    formerBoundStandIn,
    gateRemedyScopeDeadlock,
    generatorFixFor,
    isRetriggerShapedCommit,
    lastCommitRefusalPromptLines,
    mainOwnedPaths,
    missingGateRemedyEntry,
    openEscalationStandDownReason,
    outOfDiffBlockerFor,
    parkOrResumeOnPrerequisite,
    prerequisiteMerged,
    prerequisitePrAdmissionRefusal,
    priorPrerequisitePrFor,
    proofRepairPromptLines,
    proofRepairStageablePaths,
    rebuildChangesetEnumeration,
    remedyFilePath,
    renderCiTrajectoryLine,
    renderEscalationEvidence,
    reportSubstituteStandDownReason,
    requestedFixView,
    requeueActionsJobOutcome,
    resolveClearedEscalation,
    routeFix,
    runFixRebase,
    runGeneratorFixForCiFailures,
    scopeAmendmentFromFixReport,
    splitEnumerationWrap,
    strikeRegimeForDispatch,
    summarizeCiFailure,
    unchangedTreeStandDownReason,
    verifiedReviewFindingsForFix,
    worktreeSnapshotsEqual,
  };
}

/** W1-T10787: read the local merge conflict from the unmerged index before aborting. Missing or unreadable sides stand down. */
async function capturedScopeMergeConflict(
  git: (args: string[]) => Promise<string>,
): Promise<MergeConflictEvidence | undefined> {
  const paths = (await git(["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter(Boolean);
  if (paths.length === 0) return undefined;
  const headSha = (await git(["rev-parse", "HEAD"])).trim();
  const mainSha = (await git(["rev-parse", "refs/remotes/origin/main"])).trim();
  const base = (await git(["merge-base", headSha, mainSha])).trim();
  const removed = async (tip: string): Promise<Map<string, number>> => {
    const out = new Map<string, number>();
    for (const entry of (await git(["diff", "--numstat", "-z", "--no-renames", base, tip, "--"])).split("\0").filter(Boolean)) {
      const match = /^([^\t]+)\t([^\t]+)\t([\s\S]+)$/.exec(entry);
      if (match) out.set(match[3]!, /^\d+$/.test(match[2]!) ? Number(match[2]) : 0);
    }
    return out;
  };
  const ours = await removed(headSha);
  const theirs = await removed(mainSha);
  const evidence: MergeConflictEvidence = {
    files: paths.map((path) => ({ path, oursDeleted: ours.get(path) ?? 0, theirsDeleted: theirs.get(path) ?? 0 })),
    oursLog: (await git(["log", "--reverse", "--format=%h %s", `${base}..${headSha}`, "--"])).trim(),
    theirsLog: (await git(["log", "--reverse", "--format=%h %s", `${base}..${mainSha}`, "--"])).trim(),
  };
  return hasCapturedMergeConflictEvidence(evidence) ? evidence : undefined;
}

/** W1-T12545: a trial merge of main at `headSha`, read from its unmerged index and aborted; never a dirty tree. */
async function reenteredScopeMergeConflict(
  git: (args: string[]) => Promise<string>, headSha: string, untrackedAll: string,
): Promise<{ evidence: MergeConflictEvidence } | { reason: string }> {
  const clean = async () => !(await git(["status", "--porcelain", "-z", untrackedAll])).trim();
  if (!(await clean())) return { reason: "the worktree is not clean" };
  if ((await git(["rev-parse", "HEAD"])).trim() !== headSha) return { reason: `the worktree is not at ${headSha}` };
  await git(["fetch", "--no-tags", "origin", "main"]);
  // A merge needs a committer identity even with --no-commit; a runner without one fails before any conflict.
  const stopped = await git(["-c", "user.name=remudero trial merge", "-c", "user.email=trial-merge@remudero.invalid",
    "merge", "--no-edit", "--no-commit", "--no-ff", "refs/remotes/origin/main"]).then(() => false, () => true);
  let evidence: MergeConflictEvidence | undefined;
  try {
    evidence = stopped ? await capturedScopeMergeConflict(git) : undefined;
  } finally {
    if (await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then(() => true, () => false)) await git(["merge", "--abort"]);
  }
  if ((await git(["rev-parse", "HEAD"])).trim() !== headSha || !(await clean())) {
    throw new Error(`the worktree did not return to ${headSha} after the trial merge`);
  }
  return evidence ? { evidence } : { reason: "the trial merge of main left no unmerged paths" };
}

type InheritedCensusRefreshInput = {
  root: string; worktreePath: string; branch: string; prUrl: string; prNumber: number;
  snapshotPath: string; context: Extract<NonNullable<CensusPushRefusal["inheritedMain"]>, { state: "inherited" }>;
};

/** A proven trial merge may request an exact-head update. The asynchronous result returns to sweep. */
export async function refreshInheritedCensusRefusal(input: InheritedCensusRefreshInput,
  deps: Pick<Parameters<RunTaskCommandHost["runFixRung"]>[0]["deps"], "branchClaim" | "readLiveState" | "readLiveHead" |
    "readCiRollup" | "readMergeFacts" | "reproduceFailingTestsOnMerge" | "updateBranchAtHead" | "log">,
  evidence: Pick<FixCommandHost, "readInheritedCensusContextAsync" | "preserveInheritedCensusWork">,
): Promise<{ outcome: "requested" | "held"; reason: string }> {
  const { context } = input;
  const log = (outcome: string, reason: string, extra: Record<string, unknown> = {}) =>
    deps.log("fix.census_refresh", { pr_number: input.prNumber, head_sha: context.headSha, main_sha: context.mainSha,
      merge_base: context.mergeBase, baseline_path: context.baselinePath, outcome, reason, ...extra });
  const held = (reason: string, extra: Record<string, unknown> = {}) => { log("held", reason, extra); return { outcome: "held" as const, reason }; };
  if (deps.branchClaim === undefined) return held("native refresh branch claim is not wired");
  if (deps.branchClaim.verify === undefined) return held("native refresh ownership verification is not wired");
  if (!deps.readLiveState || !deps.readLiveHead || !deps.readCiRollup ||
      !deps.readMergeFacts || !deps.reproduceFailingTestsOnMerge || !deps.updateBranchAtHead) return held("native refresh evidence is not wired");
  try {
    const check = async (): Promise<string | undefined> => {
      const claim = deps.branchClaim!.reacquire() ?? deps.branchClaim!.verify!();
      if (claim) return claim;
      const state = await deps.readLiveState!(input.prUrl);
      if (!state.ok || state.state !== "OPEN") return "PR is not confirmed open";
      const live = await deps.readLiveHead!(input.prUrl);
      if (!live.ok || live.headSha !== context.headSha || live.headRefName !== input.branch) return "PR head or branch changed";
      const current = await evidence.readInheritedCensusContextAsync(input.worktreePath, input.snapshotPath);
      if (current.state !== "inherited" || current.headSha !== context.headSha || current.mainSha !== context.mainSha ||
          current.mergeBase !== context.mergeBase || current.baselinePath !== context.baselinePath) return "census context changed or is unavailable";
      const rollup = await deps.readCiRollup!(input.prUrl);
      // Check every row independently: an earlier failure must not hide a later in-flight check.
      if (rollup.length === 0 || rollup.some(row => !["green", "red"].includes(checksStateFromRollup([row], undefined)))) return "CI is in flight or unreadable";
      const facts = await deps.readMergeFacts!(input.prNumber);
      if (facts.mergeable !== "MERGEABLE" || !Number.isInteger(facts.behindBy) || facts.behindBy! <= 0) return "main merge is not confirmed safe and behind";
      return deps.branchClaim!.verify!();
    };
    const before = await check();
    if (before) return held(before);
    const reach = "test/the-affected-suite-reach-ratchet.test.ts";
    const trial = await deps.reproduceFailingTestsOnMerge({ prNumber: input.prNumber, headSha: context.headSha } as OpenPrView, [reach], context.mainSha);
    if (trial.setup_error || trial.length !== 1 || trial[0]?.file !== reach || trial[0].outcome !== "passes") {
      return held("unchanged reach check did not pass on the trial merge", { trial_outcomes: [...trial], setup_error: trial.setup_error });
    }
    const saved = await evidence.preserveInheritedCensusWork(input.root, input.worktreePath, input.branch, context);
    log("work-preserved", "saved work is durable; current checkout is unchanged", saved);
    const after = await check();
    if (after) return held(after);
    // Last read plus API CAS protects a concurrent remote head even after the asynchronous trial.
    const live = await deps.readLiveHead(input.prUrl);
    if (!live.ok || live.headSha !== context.headSha || live.headRefName !== input.branch) return held("PR head changed before update");
    const claim = deps.branchClaim.verify();
    if (claim) return held(claim);
    deps.log(REFRESH_DECIDED_STEP, forcedRefreshFields({ prNumber: input.prNumber, headSha: context.headSha,
      forcedBy: "fix-base-refresh", nowMs: systemClock.now() }));
    const updated = await deps.updateBranchAtHead(input.prNumber, context.headSha);
    if (!updated.ok) return held(`exact-head update refused: ${updated.error ?? "unknown result"}`);
    const reason = "native exact-head base refresh requested for inherited census contract; await new head and unchanged gates";
    log("requested", reason);
    deps.log("fix.base_refreshed", { pr_number: input.prNumber, head_sha: context.headSha, main_sha: context.mainSha,
      red_checks: ["pre-push census-precheck"], test_files: [reach], matching_base_files: [context.baselinePath], method: "merge", reason });
    return { outcome: "requested", reason };
  } catch (error) {
    const reason = `native refresh evidence unavailable: ${String(error).slice(0, 512)}`;
    return held(reason);
  }
}

/** W1-T14595: a trial merge needs a failing test named by each red check to answer for it. */
function mainFixProbeFiles(failures: readonly CiFailure[]): string[] | undefined {
  const own = dropDerivativeAggregateCiFailure(failures);
  const answerable = own.every((failure) => {
    if (failingRuleSuitesFromCiFailures([failure]).length > 0) return true;
    const tap = topLevelTapFailures(failure.logTail);
    return tap.length > 0 && tap.every((block) => baseReproductionFiles([{ name: "", logTail: block.lines.join("\n") }]).length > 0);
  });
  return answerable && own.length > 0 ? baseReproductionFiles(own) : undefined;
}

/** W1-T12546: red failures read at a published head this rung's worktree already holds. */
async function adoptableEvidenceHead(prUrl: string, head: string, readHead: () => Promise<string | undefined>,
  requiredContexts: Iterable<string> | undefined,
  deps: Pick<Parameters<RunTaskCommandHost["runFixRung"]>[0]["deps"], "readCiRollup" | "fetchCiFailures" | "log">,
): Promise<{ failures: CiFailure[] } | { declined: "readers_missing" | "rollup_not_red" | "no_failures_at_head" | "head_moved_during_read" }> {
  if (!deps.readCiRollup || !deps.fetchCiFailures) return { declined: "readers_missing" };
  let declined: "rollup_not_red" | "no_failures_at_head" | "head_moved_during_read" = "rollup_not_red";
  try {
    if (checksStateFromRollup(await deps.readCiRollup(prUrl), requiredContexts) !== "red") return { declined };
    declined = "no_failures_at_head";
    const failures = await deps.fetchCiFailures(prUrl, head);
    declined = "head_moved_during_read";
    const after = await readHead();
    if (failures.length === 0) return { declined: "no_failures_at_head" };
    return after === head ? { failures } : { declined };
  } catch (e) {
    deps.log("fix.evidence_head_unread", { head_sha: head, reason: `published head checks unreadable: ${String((e as Error)?.message ?? e)}` });
    return { declined };
  }
}

/** W1-T13958: the ops catalog's blob labels ("tasks.yaml", "tasks.d/<file>") — never a core path. */
const OPS_CATALOG_SOURCE_LABEL = /^tasks(?:\.yaml|\.d\/[^/]+)$/;

function isOpsCatalogTask({ catalog, sourcePath }: { catalog?: unknown; sourcePath?: unknown }): boolean {
  return catalog === "ops" || (typeof sourcePath === "string" && OPS_CATALOG_SOURCE_LABEL.test(sourcePath));
}

/** W1-T13958/W1-T16219: drop ops-only blob labels but keep `catalog: "ops"` to prevent public review disclosures. Preserve core shard paths. */
export function withoutOpsCatalogSource<T extends object>(task: T): T {
  const { sourcePath, catalog } = task as T & { sourcePath?: unknown; catalog?: unknown };
  if (!isOpsCatalogTask({ catalog, sourcePath })) return task;
  const { sourcePath: _opsSourcePath, ...withoutSource } = task as T & { sourcePath?: unknown };
  return { ...withoutSource, catalog: "ops" } as T;
}

/** The filing judge as a pin request asks it (fix-pin-request.ts). */
export interface PinRequestJudgePorts {
  judge: (input: RiskJudgeInput) => Promise<RiskJudgeVerdict>;
  confidenceThreshold: () => number;
}

export type FixRungOptions = Parameters<RunTaskCommandHost["runFixRung"]>[0] & {
  task: Parameters<RunTaskCommandHost["runFixRung"]>[0]["task"] & { catalog?: "public" | "ops"; sourcePath?: string;
    /** W1-T17631: the plan Task's pinned values its contract replaces; the dispatch carries the whole plan record. */
    replaces_pinned?: readonly ReplacedPin[] };
  deps: {
    readPrConversation?: typeof readPrConversation;
    /** W1-T14449: the gate guard's own git reads (its round start and diff), apart from the scope-amendment seam. */
    gateGit?: typeof hostWorktreeGitAsync;
    scopeDeclaredAtCatalogMain?: (taskId: string, paths: readonly string[]) => Promise<ScopeAtCatalogMain>;
    /** W1-T18018: the reviewer's own scope read, the ops record as of `headSha`'s merge base. Omitted, no finding is asked again. */
    readScopeAtMergeBase?: (headSha: string) => Promise<OpsMergeBaseScope>;
    /** The one-week trial of fix-pin-request.ts: its clock and the filing judge, so a test asks no model. */
    pinRequest?: Partial<PinRequestJudgePorts> & { clock?: Clock };
    opsScopeAmendment?: Pick<ProductionPlanGardenOpsOptions, "landTaskFiles" | "planPrPreflight"> & {
      catalogLookup?: Omit<TaskLookupOptions, "stateDir">;
      io?: Partial<OpsScopeAmendmentIo>;
    };
  };
  handOffCiWait?: boolean;
  resumeCi?: FixDispatchEvidence["resumeCi"];
  /** Verify and consume the handoff under the branch claim, after the rung's preflight. */
  beginCiWaitResume?: () => Promise<string | undefined>;
  /** Test seam for the stripped-tree typecheck and both checks' admission. */
  partialRepairTypecheck?: MergedTypecheckPorts;
  fixPreflightBudgetMs?: number;
  /** Test seam: how long the affected suites wait for the typecheck's answer before they start beside it. */
  fixSuitesOverlapAfterMs?: number;
  workerProofIo?: Parameters<typeof runWorkerAcceptanceProofs>[1];
  buildReproductionTree?: typeof buildBaseProofDirAsync;
  hostedProofReader?: HostedFixProofReader;
  requiredContexts?: Iterable<string>;
  pendingAnswer?: OpenPrView["pendingAnswer"];
  /** W1-T10339: digest of the PR body a TASKLESS PR was dispatched on — an input every stand-down records. */
  prBodySha256?: string;
  /** W1-T12710: a stronger-worker round's earlier rounds on its stalled criterion: diff summary and outcome each. */
  failedApproaches?: readonly string[];
  readEarlyCiFailures?: (headSha: string) => Promise<CiFailure[]>;
  /** W1-T13991: the new failure the sweep handed this round while it waited on CI for its own push, taken once per wait. */
  liveRoundHandoff?: () => LiveRoundHandoff | undefined;
  waitForOwnHeadCi?: (
    prUrl: string,
    log: Parameters<Parameters<RunTaskCommandHost["runFixRung"]>[0]["deps"]["waitForCiGreen"]>[1],
    ownHead: string | undefined,
  ) => ReturnType<Parameters<RunTaskCommandHost["runFixRung"]>[0]["deps"]["waitForCiGreen"]>;
};

let readFixEscalationBirths: ReturnType<typeof createEscalationTriageHistoryReader> | undefined;

/** W1-T14420: choose the unique anchored task trailer from the PR body, then its commits if absent. A body conflict abstains. */
export function prOwnTaskId(body: string, history: readonly string[]): string | undefined {
  const idsIn = (text: string) => new Set([...text.matchAll(/^Remudero-Task:[ \t]*(\S+)[ \t]*$/gm)].map(match => match[1]!));
  const fromBody = idsIn(body);
  if (fromBody.size > 0) return fromBody.size === 1 ? [...fromBody][0] : undefined;
  const fromHistory = idsIn(history.join("\n"));
  return fromHistory.size === 1 ? [...fromHistory][0] : undefined;
}

function recordedFixContract(rows: readonly Record<string, unknown>[], taskId: string, issueUrl: string): string | undefined {
  const birth = rows.findLast(row => row.step === "escalation.issue_opened" && row.task_id === taskId && row.issue_url === issueUrl);
  const revision = (birth?.triage_subject as Partial<Escalation> | undefined)?.recordedContractRevision;
  return typeof revision === "string" && /^[a-f0-9]{64}$/.test(revision) ? revision : undefined;
}

/** Only a fresh ops catalog hit can prove a question's contract revision changed. */
export function freshOpsTaskContractRevision(found: TaskLookupResult): string | undefined {
  return found.outcome === "found" && found.catalog === "ops" && found.lastGood === undefined
    ? taskContractRevision(found.task) : undefined;
}

function fixRoundRoutingLedger(persisted: readonly Record<string, unknown>[], local: readonly Record<string, unknown>[],
  taskId: string, prNumber: number | undefined, prUrl: string): Record<string, unknown>[] {
  const rows = new Map<string, Record<string, unknown>>();
  const target = prUrlKey(prUrl)?.toLowerCase();
  for (const row of [...persisted, ...local]) {
    const pr = rowPrNumber(row);
    const keyForPr = prUrlKey(row.repair_pr_url ?? row.pr_url)?.toLowerCase();
    if (row.step !== "pr.terminal" && (row.task_id !== taskId || (pr !== undefined && pr !== prNumber) ||
      (target !== undefined && keyForPr !== undefined && target !== keyForPr))) continue;
    const key = typeof row.round_id === "string" ? `${row.step}:${row.round_id}` : JSON.stringify(row);
    rows.set(key, { ...rows.get(key), ...row });
  }
  return [...rows.values()];
}

function earlyCiRecheck(opts: FixRungOptions, readFailures: NonNullable<FixRungOptions["readEarlyCiFailures"]>) {
  const headSha = opts.initialReview.headSha;
  const known = new Set((opts.ciFailures ?? []).map(({ name }) => name));
  let outstanding: CiFailure[] = [];
  let observation: { roundId: string; fields: Record<string, unknown> } | undefined;
  let read: Promise<void> | undefined;
  const names = () => [...new Set(outstanding.map(({ name }) => name))];
  return {
    headSha,
    failures: () => outstanding,
    names,
    clear: () => { outstanding = []; },
    fields: (roundId: unknown) => observation?.roundId === roundId ? observation?.fields : undefined,
    refresh: (roundId: string) => read ??= (async () => {
      try {
        const failures = await readFailures(headSha);
        outstanding = failures.filter(({ name }) => !known.has(name));
        observation = { roundId, fields: { dispatch_checks: [...known], new_red_checks: names() } };
      } catch (error) {
        const reason = String(error);
        observation = { roundId, fields: { dispatch_checks: [...known], error: reason } };
        opts.deps.log("fix.ci_failures_fetch_error", { head_sha: headSha, round_id: roundId, site: "early_ci_recheck", error: reason });
      }
    })(),
    note: () => outstanding.length > 0
      ? `Checks first reported red during the fix round for ${headSha} and still unaddressed: ${names().join(", ")}`
      : undefined,
  };
}

const FIX_TEMPLATE_CRITERION: CriterionVerdict = { claim: "${CLAIM}", proof: "${PROOF}", met: false, reason: "${REASON}",
  proof_exec: "executed_fail" };

/** W1-T12152: render each mode's template from evidence for that mode, with named task and evidence slots. */
const FIX_TEMPLATE_EVIDENCE: Readonly<Record<string, FixEvidence>> = {
  "merge-conflict": { mergeConflict: { files: [{ path: "${CONFLICT_PATH}", oursDeleted: 0, theirsDeleted: 0 }],
    oursLog: "${OURS_LOG}", theirsLog: "${THEIRS_LOG}" } },
  "plan-gate": { planGateFindings: [{ check: "${CHECK}", firstLine: "${FINDING}" }] },
  "ci-log": { ciFailures: [{ name: "${CHECK}", logTail: "${LOG_TAIL}" }] },
  "gate-fix": { actionableGateFailures: [{ reason: "${GATE_REASON}" }] },
  "proof-discrimination": { proofDiscrimination: { proofs: [{ claim: "${CLAIM}", proof: "${PROOF}", proofExec: "not_executable" }] } },
  "body-coverage": { review: { unmetCriteria: [{ ...FIX_TEMPLATE_CRITERION, reason: "matched 0/1 proof keywords",
    proof_exec: "not_executable" }], summary: "${SUMMARY}" } },
  "reviewer-unmet": { review: { unmetCriteria: [FIX_TEMPLATE_CRITERION], summary: "${SUMMARY}" } },
};

/** W1-T17143: compare only paths that exist at `from`. Failed Git reads yield `unreadable`. */
async function citedPathsTouched(cwd: string, from: string, to: string, paths: readonly string[]):
  Promise<{ touched: ReadonlyMap<string, boolean>; unreadable?: string }> {
  if (paths.length === 0) return { touched: new Map() };
  const names = async (args: string[]) => (await hostWorktreeGitAsync(cwd,
    ["--literal-pathspecs", ...args, "--", ...paths])).split("\0").filter(Boolean);
  try {
    const present = await names(["ls-tree", "-r", "-z", "--name-only", from]);
    const changed = new Set(await names(["diff", "--no-renames", "--name-only", "-z", from, to]));
    return { touched: new Map(present.map((path) => [path, changed.has(path)])) };
  } catch (error) {
    return { touched: new Map(), unreadable: boundedBaseProbeReason(error) };
  }
}

/** W1-T17143: record one fix.finding_disposition row per answer. Log Git read failures in the row. */
async function recordFindingDispositions(input: {
  report: string; unmet: readonly { criterionIndex?: number }[]; ledger: ReadonlyArray<Record<string, unknown>>;
  taskId: string; prUrl: string; roundId: string; strike: number; worktreePath: string; headSha: string; roundHeadSha: string | undefined;
  log: (step: string, extra?: Record<string, unknown>) => void;
}): Promise<void> {
  // The prompt numbers a criterion with no resolved index by its list position; that number names no criterion.
  const handed = new Map<number, number | null>();
  input.unmet.forEach(({ criterionIndex }, i) => {
    const shown = criterionIndex || i + 1;
    handed.set(shown, handed.has(shown) ? null : criterionIndex || null);
  });
  const { dispositions, invalid } = anchoredFindingDispositions(input.report, [...handed.keys()]);
  if (dispositions.length === 0 && invalid === 0) return;
  const paths = [...new Set(dispositions.flatMap(({ evidencePath }) => evidencePath ?? []))];
  const { touched, unreadable } = await citedPathsTouched(input.worktreePath, input.headSha, input.roundHeadSha ?? "HEAD", paths);
  const row = { round_id: input.roundId, strike: input.strike, pr_url: input.prUrl, head_sha: input.headSha,
    round_head_sha: input.roundHeadSha ?? null, invalid_count: invalid };
  // Lines that all failed to parse still leave their count.
  if (dispositions.length === 0) input.log("fix.finding_disposition", { ...row, criterion_index: null, disposition: null });
  for (const { criterion, disposition, evidence, evidencePath } of dispositions) {
    const index = handed.get(criterion) ?? null;
    const keys = new Set(input.ledger.filter((r) => r.step === "review.finding" && r.task_id === input.taskId && r.pr_url === input.prUrl &&
      r.head_sha === input.headSha && r.criterion_index === index && typeof r.lineage_key === "string").map((r) => r.lineage_key as string));
    input.log("fix.finding_disposition", { ...row, criterion_index: index,
      // One answer covers every finding on its criterion, so two different keys name none.
      lineage_key: keys.size === 1 ? [...keys][0] : null, disposition, evidence,
      evidence_path: evidencePath !== undefined && touched.has(evidencePath) ? evidencePath : null,
      evidence_path_touched: evidencePath === undefined ? null : touched.get(evidencePath) ?? null,
      ...(unreadable === undefined ? {} : { evidence_path_error: unreadable }) });
  }
}

/** W1-T12152: hash the per-mode template before inserting task or evidence. A missing placeholder leaves a named gap. */
export function fixPromptTemplate(evidence: FixEvidence, harnessCommits: boolean): string | undefined {
  const placeholder = FIX_TEMPLATE_EVIDENCE[deriveFixMode(evidence)];
  return placeholder === undefined ? undefined : renderFixPrompt({ harnessCommits, round: 1, branch: "${BRANCH}",
    task: { id: "${TASK_ID}", title: "${TASK_TITLE}", files: ["${TASK_FILE}"] }, evidence: placeholder });
}

/** Route the lesson using the adapter's model, with the existing worker routing and launch guards. */
export function fixPromptLessonWorkerArgs(args: SpawnWorkerArgs, context: {
  stateDir: string; repo: string; roundId: string; clock?: Clock;
  log: (step: string, fields: Record<string, unknown>) => void;
  /** The install root whose routing table backs the checkout's; for a test. */
  installRoot?: string;
}): SpawnWorkerArgs {
  const taskId = args.taskId;
  if (!taskId) return args;
  let lessons;
  try {
    lessons = parseFixPromptLessonState(readFileIfExists(join(context.stateDir, FIX_PROMPT_LESSON_FILE))).lessons;
  } catch (error) {
    context.log(FIX_PROMPT_LESSON_ASSIGNMENT, { round_id: context.roundId, reason: String(error) });
    return args;
  }
  const clock = context.clock ?? systemClock;
  const repoLessons = lessons.filter(({ promotion }) => promotion.scope.repo === context.repo &&
    (promotion.state === "promoted" || (["canary", "observing"].includes(promotion.state) && promotion.expiresAt > clock.iso())));
  if (!repoLessons.length) return args;

  const routing = args.providerRouting;
  const launchPrompt = (prompt: string, model: string | undefined): string => {
    const at = clock.iso();
    const lesson = model && fixPromptLessonForRound(repoLessons, context.repo, model, taskId, at);
    if (!lesson) return prompt;
    try {
      context.log(FIX_PROMPT_LESSON_ASSIGNMENT, { round_id: context.roundId, task_id: taskId, model,
        protocol_hash: lesson.protocolHash, arm: fixPromptLessonArm(lesson, taskId) });
    } catch (error) {
      process.stderr.write(`fix prompt lesson assignment could not be recorded: ${String(error)}\n`);
      return prompt;
    }
    return promptWithFixLesson(prompt, lesson, taskId);
  };

  let claudeModel: string | undefined;
  const readClaudeHealth = async () => {
    // W1-T18467: the worker's own lookup, so the lesson is the one for the model the worker is routed to.
    const capabilities = resolveWorkerCapabilities(args.cwd, context.installRoot);
    if (!capabilities) throw new Error("fix prompt lesson could not read the routing table");
    const reading = routing?.readClaudeHealth ? await routing.readClaudeHealth()
      : args.queryFn ? { degradedModels: [], source: "unknown" as const }
        : await readClaudeModelHealth(capabilities, { now: routing?.now });
    const route = resolveClaudeModelHealth(args.model, capabilities, reading);
    claudeModel = route.routedModel && resolveClaudeModelAlias(route.routedModel, capabilities);
    return reading;
  };
  return {
    ...args,
    // Claude's health resolver runs before the provider-only renderer. Reuse its exact reading.
    promptFor: route => {
      const prompt = args.promptFor?.(route) ?? args.prompt;
      return route.provider === "claude" ? launchPrompt(prompt, claudeModel) : prompt;
    },
    providerRouting: {
      ...routing,
      readClaudeHealth,
      spawnCodex: (request, config, selection) => {
        if (routing?.spawnCodex === undefined) assertLiveSpawnAllowed(`spawnCodexWorker for task ${taskId}`);
        const decision = (selection as ProviderCapacity | undefined)?.modelDecision;
        // A balanced low/medium seat can be redrawn inside the Codex adapter after this hook.
        const mayRedraw = decision?.requestedCapability === "balanced" &&
          (selection?.effort === "low" || selection?.effort === "medium") && decision.requestedEffort === selection.effort &&
          !decision.capabilityFallbackReason && !decision.preferredModel && !decision.switchback &&
          config.workerProviders?.codexModel === undefined && config.workerProviders?.codexModels?.balanced === undefined;
        const model = mayRedraw ? undefined : selection?.model ?? config.workerProviders?.codexModel;
        return (routing?.spawnCodex ?? spawnCodexWorker)({ ...request, prompt: launchPrompt(request.prompt, model) }, config, selection);
      },
      spawnOpenWeight: (request, config, selection) => {
        if (routing?.spawnOpenWeight === undefined) assertLiveSpawnAllowed(`spawnOpenWeightWorker for task ${taskId}`);
        return (routing?.spawnOpenWeight ?? spawnOpenWeightWorker)(
          { ...request, prompt: launchPrompt(request.prompt, selection.model) }, config, selection);
      },
    },
  };
}

/** FixMode's named members: its `(string & {})` escape hatch is not one. */
type NamedFixMode = FixMode extends infer M ? M extends string ? string extends M ? never : M : never : never;
// W1-T15387: every named FixMode has a routing row, so a new mode fails typecheck instead of routing as `other`.
FIX_MODE_RED_SOURCE satisfies Record<NamedFixMode | "plan-conflict" | "body-repair", "conflict" | "checks" | "fields">;

/** W1-T15387: count the served model because a provider can reroute an assignment. */
export function fixServedArm(receipt: Record<string, unknown>, result: { provider?: string; servedModel?: string | null; notStarted?: string }):
  { provider?: string; model?: string } | undefined {
  // Attach no history without a served arm: abandoned admissions and providers reporting null have none.
  if (result.notStarted !== undefined || typeof result.servedModel !== "string") return undefined;
  return { provider: typeof receipt.provider === "string" ? receipt.provider : result.provider, model: result.servedModel };
}

/** W1-T15387: follow-up spawns draw and settle their own routing decisions, with no served arm on failure to start. */
export async function settledFollowUpSpawn<T extends { kind: string }>(learned: FixLearnedArms | undefined,
  receipt: { ledgerFields: (result: WorkerResult) => Record<string, unknown> }, spawn: Promise<T>): Promise<T> {
  let served: ReturnType<typeof fixServedArm>;
  try {
    const outcome = await spawn;
    const result = outcome.kind === "spawned" ? (outcome as unknown as { result: WorkerResult }).result : undefined;
    if (result !== undefined) served = fixServedArm(receipt.ledgerFields(result), result);
    return outcome;
  } finally {
    learned?.settle?.(served);
  }
}

/** W1-T15387: a `fix.dispatch` row's fields: the PR it was dispatched on, then the writer's own. */
export function fixDispatchFields(prUrl: string, fields: Record<string, unknown>): Record<string, unknown> {
  return { repair_pr_url: prUrl, ...fields };
}

/** W1-T15388: retrigger PR identity is shadow-only. `rowPrNumber` must not pick it up for the live judge. */
export function retriggerShadowPrFields(prUrl: string): Record<string, string> {
  return { round_pr_url: prUrl };
}

interface ScopeMergeRecovery {
  before: string;
  after: string;
  restoredPaths: readonly string[];
}

type ScopeStatusHost = Pick<FixCommandHost, "GIT_UNTRACKED_FILES_ALL" | "hostWorktreeGitResult" | "workerChangedPaths">;

function scopeWorktreeStatus(worktreePath: string, host: ScopeStatusHost) {
  return host.hostWorktreeGitResult(worktreePath, ["status", "--porcelain", "-z", "--no-renames", host.GIT_UNTRACKED_FILES_ALL]);
}

function protectedPathsStagedFromMain(
  worktreePath: string, status: string, main: string, protectedPath: (path: string) => boolean, host: ScopeStatusHost,
): ReadonlySet<string> {
  const entries = status.split("\0").filter(entry => protectedPath(entry.slice(3)));
  const paths = entries.filter(entry => /^[AMDT] /.test(entry)).map(entry => entry.slice(3));
  if (paths.length === 0) return new Set();
  const mergeHead = host.hostWorktreeGitResult(worktreePath, ["rev-parse", "--verify", "MERGE_HEAD"]);
  if (mergeHead.status !== 0 || mergeHead.stdout.trim() !== main) return new Set();
  const index = host.hostWorktreeGitResult(worktreePath, ["diff", "--cached", "--name-only", "-z", "--no-renames",
    main, "--", ...paths.map(path => `:(literal)${path}`)]);
  if (index.status !== 0) return new Set();
  const otherEdits = new Set([...index.stdout.split("\0"), ...entries.filter(entry => !/^[AMDT] /.test(entry)).map(entry => entry.slice(3))]);
  return new Set(paths.filter(path => !otherEdits.has(path)));
}

/** W1-T17487: the gate paths an ordinary conflict round's harness merge staged from its MERGE_HEAD, as the gate's carry. */
function conflictMergeMainCarried(worktreePath: string, host: ScopeStatusHost): { main: string; paths: ReadonlySet<string> } | undefined {
  if (!existsSync(join(worktreePath, ".git"))) return undefined; // no checkout git can pin: the gate judges every path
  const mergeHead = host.hostWorktreeGitResult(worktreePath, ["rev-parse", "--verify", "MERGE_HEAD"]);
  const status = mergeHead.status === 0 ? scopeWorktreeStatus(worktreePath, host) : undefined;
  const main = mergeHead.stdout.trim();
  return status?.status === 0 ? { main, paths: protectedPathsStagedFromMain(worktreePath, status.stdout, main, isGateJudgedPath, host) } : undefined;
}

function resolvedScopeRepair(
  worktreePath: string, paths: readonly string[], protectedPath: (path: string) => boolean,
  host: ScopeStatusHost, scopeRecovery?: ScopeMergeRecovery,
  protectedMerge?: { main: string; paths: ReadonlySet<string> },
): { kind: "commit" } | { kind: "push-merge"; head: string } | undefined {
  const status = scopeWorktreeStatus(worktreePath, host);
  if (status.status !== 0) return undefined;
  const changed = host.workerChangedPaths(status.stdout);
  const protectedEdits = changed.filter(protectedPath);
  if (protectedEdits.length > 0) {
    if (!protectedMerge || !protectedEdits.every(path => protectedMerge.paths.has(path))) return undefined;
    const inherited = protectedPathsStagedFromMain(worktreePath, status.stdout, protectedMerge.main, protectedPath, host);
    if (!protectedEdits.every(path => inherited.has(path))) return undefined;
  }
  const clean = paths.filter(path => !changed.includes(path));
  if (clean.length === 0) return { kind: "commit" };
  if (!scopeRecovery || !clean.every(path => scopeRecovery.restoredPaths.includes(path))) return undefined;
  // Recovery has verified the saved edits. A requested path can be clean when the local merge already supplied it.
  const merged = host.hostWorktreeGitResult(worktreePath, ["diff", "--name-only", "-z", "--no-renames",
    scopeRecovery.before, scopeRecovery.after, "--", ...clean.map(path => `:(literal)${path}`)]);
  if (merged.status !== 0 || !clean.every(path => merged.stdout.split("\0").includes(path))) return undefined;
  if (clean.length < paths.length) return { kind: "commit" };
  if (changed.length > 0) return undefined;
  const head = host.hostWorktreeGitResult(worktreePath, ["rev-parse", "--verify", "HEAD"]);
  return head.status === 0 && head.stdout.trim() === scopeRecovery.after
    ? { kind: "push-merge", head: scopeRecovery.after } : undefined;
}

function renameRefusalExcerpt(reason: string): string {
  const limit = 2_000;
  if (reason.length <= limit) return reason;
  const sampled = reason.replace(/(?:, (?:test|scripts)\/[^,;\n]+:\d+)+(?=;|$)/g, " (more reader locations recorded)");
  return sampled.length <= limit ? sampled : `${sampled.slice(0, limit)} (more refusal evidence recorded)`;
}

/** What a worker is told to do about a change refusal that guards a gate's own text; undefined for any other reason. */
function changeRefusalInstruction(reason: string): string | undefined {
  if (reason.startsWith(CENSUS_RENAME_DODGE)) return "never rename, re-spell or relocate code so a census or test regex stops seeing it; rework the change to the gate's convention, or report NEEDS_DESIGN naming the gate if the gate itself is wrong.";
  if (reason.startsWith(INVARIANT_DROP)) return "never delete or rewrite a line stating an INVARIANT that origin/main holds; loosening a guard needs the operator's yes. Keep the invariant and fix within it, or report NEEDS_DESIGN naming the invariant if the finding needs it changed.";
  if (reason.startsWith(ASSERTION_DROP)) return "never remove or change an assertion origin/main's copy of a test holds; it states what main proves. Fix the code until the assertion passes, add a new assertion beside it, or report NEEDS_DESIGN naming the assertion if the finding needs it changed.";
  if (reason === ASSERTION_REMOVED_REASON) return "restore every assertion listed above to the test that named it, then add new assertions beside them; a proof-named test must keep what it asserted. If the finding cannot be answered with those assertions kept, report NEEDS_DESIGN naming the test.";
  if (reason.startsWith(PROOF_ANCHOR_LOST)) return "keep the line each acceptance grep proof matches in the file the proof names; edit it in place instead of moving it, or amend the proof in your report's PROOF_AMENDMENT block with a pattern and path that match your tree.";
  if (reason.startsWith(PROOF_TEST_LOST)) return "keep the test each acceptance unit test proof names. If a check refuses how that test works, change how it works; never delete it. If the proof itself is wrong, amend it in your report's PROOF_AMENDMENT block with a proof that matches your tree.";
  if (reason.startsWith(EXPECTATION_REWRITE)) return "never change a test's expected value unless the review finding you are answering names that test; restore the expectation and fix the code, or report NEEDS_DESIGN naming the assertion.";
  if (reason.startsWith(TEST_DELETION)) return "restore each listed test file and fix the code, or report NEEDS_DESIGN if the finding requires deleting the test.";
  return undefined;
}

const TEST_DELETION = "fix-round-test-deletion:";

/** W1-T17531: the hard constraint of the one round admitted past a recurred refusal, built from the newest refusal row. */
function refusedTwiceConstraint(refusal: Record<string, unknown>): string {
  const head = String(refusal.head_sha);
  const file = typeof refusal.file === "string" ? refusal.file : undefined;
  const title = typeof refusal.test_title === "string" ? refusal.test_title : undefined;
  return `HARD CONSTRAINT — rounds at this head were refused twice for: ${String(refusal.reason)}` +
    (file ? `\nRefused file: ${file}` : "") + (title ? `\nRefused test: "${title}"` : "") +
    `\nThe original text is at ${head}: git show ${head}:${file ?? "<the file named above>"}` +
    "\nEdit no existing assertion it names; take the approach above instead.";
}

/** INVARIANT a-round-never-deletes-a-test-unasked: each test file removed by the round needs a review reference. */
async function readTestDeletionRefusal(
  worktree: string, base: string, head: "HEAD" | undefined, review: FixEvidence["review"], say: (line: string) => void,
): Promise<string | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
  const paths = async (revs: string[], filter: string[]) => (await git([
    "diff", "--name-only", "-z", ...filter, ...revs, "--", "test/",
  ])).split("\0").filter(path => ASSERTION_TEST_FILE.test(path));
  const deletedPaths = (revs: string[]) => paths(revs, ["--find-renames", "--diff-filter=D"]);
  const optional = (args: string[]) => git(args).then(out => out.trim(), (error: { code?: unknown }) => {
    if (error.code === 1) return undefined;
    throw error;
  });
  try {
    const candidates = await deletedPaths(head ? [base, head] : [base]);
    if (candidates.length === 0) return undefined;
    // A shell-less worker can move a test to an untracked destination. Include it for Git's rename detection.
    const savedTree = head === undefined ? await worktreeContentTree(worktree, say) : undefined;
    const deleted = savedTree === undefined ? candidates : await deletedPaths([base, savedTree]);
    if (deleted.length === 0) return undefined;

    // Main can remove a test in a merge. A PR version that differs from the old main still needs review evidence.
    const main = await optional(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"]);
    const inherited = new Set<string>();
    if (main !== undefined) {
      const incoming = head ?? await optional(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]) ?? "HEAD";
      const [oldMain, newMain] = await Promise.all([
        optional(["merge-base", base, main]), optional(["merge-base", incoming, main]),
      ]);
      if (oldMain !== undefined && newMain !== undefined && oldMain !== newMain) {
        const [removedOnMain, changedOnPr] = await Promise.all([
          deletedPaths([oldMain, newMain]), paths([oldMain, base], ["--no-renames"]),
        ]);
        const prPaths = new Set(changedOnPr);
        for (const path of removedOnMain) if (!prPaths.has(path)) inherited.add(path);
      }
    }

    const unmet = review?.unmetCriteria ?? [];
    const findings = (review?.findings ?? []).filter(finding => unmet.some(c => c.criterionIndex === finding.criterionIndex));
    const text = [
      ...findings.flatMap(({ mechanism, remedy }) => [mechanism, remedy ?? ""]),
      ...unmet.flatMap(({ claim, proof, reason }) => [claim, proof, reason]),
    ];
    const unnamed = deleted.filter(path => {
      if (inherited.has(path) || findings.some(f => f.path === path || f.changedProducer?.path === path)) return false;
      const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const reference = new RegExp(`(?<![\\w./-])(?:\\./)?(?:${escape(path)}|${escape(basename(path))})(?![\\w/-]|\\.[\\w.-])`);
      return !text.some(value => reference.test(value));
    });
    return unnamed.length === 0 ? undefined
      : `${TEST_DELETION} the round deletes test files its answered review evidence does not name: ${unnamed.join(", ")}`;
  } catch (error) {
    // The scope and push guards handle an unreadable worktree pointer.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
}

const ASSERT_MESSAGE_POSITION: Readonly<Record<string, number>> = {
  ok: 1, fail: 0, equal: 2, notEqual: 2, strictEqual: 2, notStrictEqual: 2,
  deepEqual: 2, notDeepEqual: 2, deepStrictEqual: 2, notDeepStrictEqual: 2,
  match: 2, doesNotMatch: 2, partialDeepStrictEqual: 2,
};

function memberName(node: Expression | Super): string | undefined {
  if (node.type !== "MemberExpression") return undefined;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.computed && node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  return undefined;
}

function expectRoot(node: Expression | Super): CallExpression | undefined {
  if (node.type === "MemberExpression") return expectRoot(node.object);
  if (node.type !== "CallExpression") return undefined;
  return node.callee.type === "Identifier" && node.callee.name === "expect" ? node : expectRoot(node.callee);
}

function assertionMessagePosition(call: CallExpression): number | undefined {
  const { callee, arguments: args } = call;
  if (callee.type === "Identifier") return callee.name === "assert" ? 1 : undefined;
  if (callee.type !== "MemberExpression") return undefined;
  const receiver = callee.object;
  if (!(receiver.type === "Identifier" && receiver.name === "assert") && memberName(receiver) !== "assert") return undefined;
  const method = memberName(callee);
  if (method === undefined) return undefined;
  if (Object.hasOwn(ASSERT_MESSAGE_POSITION, method)) return ASSERT_MESSAGE_POSITION[method];
  if (["throws", "doesNotThrow", "rejects", "doesNotReject"].includes(method)) {
    const second = args[1];
    return second?.type === "TemplateLiteral" || (second?.type === "Literal" && typeof second.value === "string") ? 1 : 2;
  }
  return args.length; // Includes ifError and registered t.assert methods with no known message position.
}

function assertionStatement(node: AnyNode, parent?: AnyNode): string | undefined {
  if (node.type !== "CallExpression" && node.type !== "MemberExpression") return undefined;
  const expect = expectRoot(node);
  if (expect && ((parent?.type === "MemberExpression" && parent.object === node) ||
    (parent?.type === "CallExpression" && parent.callee === node))) return undefined;
  const call = expect ?? (node.type === "CallExpression" ? node : undefined);
  if (!call) return undefined;
  const message = expect ? 1 : assertionMessagePosition(call);
  if (message === undefined) return undefined;
  // Normalize formatting without discarding the expected value or the matcher arguments.
  return JSON.stringify(node, (key, value) => {
    if (["start", "end", "loc", "raw"].includes(key)) return undefined;
    if (key === "arguments" && value === call.arguments) {
      return call.arguments.filter((_, index) => index !== message);
    }
    return typeof value === "bigint" ? String(value) : value;
  });
}

/** `assertions` are normalized for comparison; `texts` gives each one as the file writes it. */
type ProofTestAssertions = { title: string; assertions: string[]; texts: Map<string, string> };

function proofTestAssertions(source: string, path: string, names: readonly string[], mode: TypeScriptReadMode): Map<string, ProofTestAssertions> {
  const js = testSourceAsJs(source, path, mode);
  // Type stripping keeps offsets, so an assertion can be quoted with its types.
  const written = js.length === source.length ? source : js;
  const tests = new Map<string, ProofTestAssertions>();
  const occurrences = new Map<string, number>();
  const walk = (node: AnyNode, parent: AnyNode | undefined, prefix: string, active?: ProofTestAssertions): void => {
    const statement = active && assertionStatement(node, parent);
    if (statement) {
      active.assertions.push(statement);
      active.texts.set(statement, written.slice(node.start, node.end));
    }
    let context: { callback: AnyNode; title: string; test?: ProofTestAssertions } | undefined;
    if (node.type === "CallExpression") {
      const { callee, arguments: [label] } = node;
      const testVerb = callee.type === "Identifier" ? callee.name
        : callee.type === "MemberExpression" && callee.object.type === "Identifier" &&
            ["only", "skip", "todo", "concurrent"].includes(memberName(callee) ?? "") ? callee.object.name
        : memberName(callee);
      const callback = node.arguments.findLast(arg => arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression");
      const name = label?.type === "Literal" && typeof label.value === "string" ? label.value
        : label?.type === "TemplateLiteral" && label.expressions.length === 0 ? label.quasis[0]?.value.cooked ?? undefined : undefined;
      if (callback && ["test", "it", "describe", "suite"].includes(testVerb ?? "")) {
        const title = name === undefined ? prefix : prefix ? `${prefix} ${name}` : name;
        context = { callback, title };
        if (name !== undefined && (testVerb === "test" || testVerb === "it") && names.some(proof => title.includes(proof))) {
          const occurrence = (occurrences.get(title) ?? 0) + 1;
          occurrences.set(title, occurrence);
          context.test = { title, assertions: [], texts: new Map() };
          tests.set(JSON.stringify([title, occurrence]), context.test);
        }
      }
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child === null || typeof child?.type !== "string") continue;
        if (context && context.callback === child) walk(child, node, context.title, context.test);
        else walk(child, node, prefix, active);
      }
    }
  };
  walk(parse(js, { ecmaVersion: "latest", sourceType: "module" }), undefined, "");
  return tests;
}

/** `count` is every assertion the round removed from the test; `assertions` quotes them, as far as the two limits below allow. */
type ProofAssertionRemoval = { file: string; test_title: string; count: number; assertions: string[] };
const ASSERTION_REMOVED_REASON = "assertion-removed";
/** W1-T19799 — how much of one removed assertion, and of one round's whole list, a refusal quotes. */
const REMOVED_ASSERTION_MAX_CHARS = 400;
const REMOVED_ASSERTIONS_MAX_CHARS = 4_000;

/** The one place the quoted texts are limited: the ledger row and the next round's prompt both carry what this returns. */
function limitRemovedAssertions(removed: readonly ProofAssertionRemoval[]): ProofAssertionRemoval[] {
  let left = REMOVED_ASSERTIONS_MAX_CHARS;
  return removed.map((removal) => {
    const assertions: string[] = [];
    for (const text of removal.assertions) {
      const quoted = text.length <= REMOVED_ASSERTION_MAX_CHARS ? text
        : `${text.slice(0, REMOVED_ASSERTION_MAX_CHARS)}… (${text.length - REMOVED_ASSERTION_MAX_CHARS} more characters)`;
      if (quoted.length > left) {
        left = 0; // The list is quoted in file order, so nothing after the first one that does not fit is.
        break;
      }
      left -= quoted.length;
      assertions.push(quoted);
    }
    return { ...removal, assertions };
  });
}

/** The quoted assertions of one refusal row, or nothing for a row from before W1-T19799. */
function removedAssertionLines(row: Record<string, unknown>): string[] {
  if (!Array.isArray(row.assertions)) return [];
  const omitted = Number(row.count) - row.assertions.length;
  return [`${String(row.file)} — "${String(row.test_title)}":`,
    ...row.assertions.flatMap((text) => String(text).split("\n").map((line, index) => `${index === 0 ? "  - " : "    "}${line}`)),
    ...(omitted > 0 ? [`  (${omitted} more removed assertion(s) of this test not shown; restore those too)`] : [])];
}

async function readProofAssertionRemovals(
  worktree: string, base: string, head: string | undefined, names: readonly string[], unread: (detail: { error: string; file?: string }) => void,
): Promise<ProofAssertionRemoval[]> {
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
  const readFailed = (error: unknown) => {
    unread({ error: String(error) });
    return undefined;
  };
  const diff = await git(["diff", "--name-status", "--find-renames", "--diff-filter=DMRT", "-z", base, ...(head ? [head] : []), "--"])
    .catch(readFailed);
  if (diff === undefined) return [];
  // Compare each head against its incorporated main history so main-only edits cannot mask removals.
  const mainTip = await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"])
    .then(sha => sha.trim(), () => undefined);
  const mainRange = mainTip === undefined ? undefined : await Promise.all([
    git(["merge-base", base, mainTip]),
    git(["merge-base", head ?? "HEAD", mainTip]),
  ]).then(([start, end]) => [start.trim(), end.trim()] as const, readFailed);
  const mainAdvanced = mainRange !== undefined && mainRange[0] !== mainRange[1];
  const readMainSource = async (ref: string, path: string) =>
    (await git(["ls-tree", ref, "--", path])).trim() ? await git(["show", `${ref}:${path}`]) : undefined;
  const fields = diff.split("\0");
  const removed: ProofAssertionRemoval[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++]!;
    const file = fields[i++]!;
    const destination = status.startsWith("R") ? fields[i++]! : file;
    if (!ASSERTION_TEST_FILE.test(file)) continue;
    try {
      const beforeSource = await git(["show", `${base}:${file}`]);
      let mode = typeScriptReadMode([{ source: beforeSource, path: file }]);
      let before = proofTestAssertions(beforeSource, file, names, mode);
      if (before.size === 0) continue;
      const afterSource = status === "D" || !ASSERTION_TEST_FILE.test(destination) ? undefined
        : head === undefined ? await readFile(join(worktree, destination), "utf8") : await git(["show", `${head}:${destination}`]);
      let mainBeforeSource: string | undefined;
      let mainAfterSource: string | undefined;
      let mainAfterPath = file;
      if (mainAdvanced) {
        try {
          const [prior, current] = await Promise.all([
            readMainSource(mainRange[0], file), readMainSource(mainRange[1], file),
          ]);
          mainAfterSource = current;
          if (current === undefined && destination !== file) {
            mainAfterSource = await readMainSource(mainRange[1], destination);
            mainAfterPath = destination;
          }
          mainBeforeSource = prior;
        } catch (error) {
          unread({ file, error: String(error) });
        }
      }
      // Both sides of the comparison are read in one mode: a round that adds the first parameter property is no change.
      const sides = [{ source: beforeSource, path: file }, { source: afterSource, path: destination },
        { source: mainBeforeSource, path: file }, { source: mainAfterSource, path: mainAfterPath }];
      const shared = typeScriptReadMode(sides);
      if (shared !== mode) {
        mode = shared;
        before = proofTestAssertions(beforeSource, file, names, mode);
      }
      const read = (source: string | undefined, path: string) => source === undefined ? undefined : proofTestAssertions(source, path, names, mode);
      const after = read(afterSource, destination) ?? new Map<string, ProofTestAssertions>();
      let mainBefore: Map<string, ProofTestAssertions> | undefined;
      let mainAfter: Map<string, ProofTestAssertions> | undefined;
      try {
        mainBefore = read(mainBeforeSource, file);
        mainAfter = read(mainAfterSource, mainAfterPath);
      } catch (error) {
        mainBefore = mainAfter = undefined;
        unread({ file, error: String(error) });
      }
      for (const [key, test] of before) {
        const kept = new Set(after.get(key)?.assertions);
        const oldMain = new Set(mainBefore?.get(key)?.assertions);
        const newMain = new Set(mainAfter?.get(key)?.assertions);
        const expected = test.assertions.filter(assertion => !oldMain.has(assertion) || newMain.has(assertion));
        // A merge can replace an old main assertion. The round must keep the replacement, too.
        if (mainBefore?.has(key)) {
          for (const assertion of newMain) {
            if (!oldMain.has(assertion) && !expected.includes(assertion)) expected.push(assertion);
          }
        }
        const gone = expected.filter(assertion => !kept.has(assertion));
        if (gone.length > 0) removed.push({ file, test_title: test.title, count: gone.length,
          assertions: gone.map(assertion => (test.texts.get(assertion) ?? mainAfter?.get(key)?.texts.get(assertion))!) });
      }
    } catch (error) {
      unread({ file, error: String(error) });
    }
  }
  return limitRemovedAssertions(removed);
}

/** W1-T15270: private-index snapshots separate this strike's saved edits from carry. Unreadable snapshots abstain. */
export async function worktreeContentTree(worktree: string, say: (line: string) => void): Promise<string | undefined> {
  const scratch = await mkdtemp(join(tmpdir(), "rmd-saved-edits-"));
  try {
    const index = join(scratch, "index");
    await copyFile((await hostWorktreeGitAsync(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim(), index);
    const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26,
      env: { GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: index } });
    await git(["add", "-A"]);
    return (await git(["write-tree"])).trim();
  } catch (error) {
    // Reason: an unreadable worktree earns no extra census turn, so the round decides as on origin/main.
    say(`fix rung: the worktree's saved edits could not be read: ${String(error)}`);
    return undefined;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** W1-T18018: lift a finding only if the ops record at the new merge base names every quoted path and at least one is quoted. */
function scopeFindingAnswered(reason: string, scope: OpsMergeBaseScope): boolean {
  if (!reason.startsWith(`${SCOPE_EXCEEDED_GATE_REFUSAL}:`) || scope.outcome !== "found" || scope.files === undefined) return false;
  const paths = mergeBaseScopeQuotedPaths(reason);
  return paths.length > 0 && paths.every((path) => scope.files!.includes(path));
}

/** W1-T16679: GitHub's update-branch merge of origin/main into the rung's own push, taken as the worktree's head. */
export async function adoptUpdateBranchMerge(git: (args: string[]) => Promise<string>, ownHeadSha: string, liveHeadSha: string,
  onAdopted?: (mainParentSha: string) => void,
): Promise<{ kind: "adopted" } | { kind: "declined" } | { kind: "unread"; error: string }> {
  let mainParentSha: string;
  try {
    await git(["fetch", "--no-tags", "--quiet", "origin", "main", liveHeadSha]);
    const [head, first, second, ...more] = (await git(["rev-list", "--parents", "-n", "1", liveHeadSha])).trim().split(/\s+/);
    if (head !== liveHeadSha || first !== ownHeadSha || second === undefined || more.length > 0) return { kind: "declined" };
    const exitOne = (error: { status?: unknown; code?: unknown }) => {
      if (error.status === 1 || error.code === 1) return undefined;
      throw error;
    };
    const onMain = await git(["merge-base", "--is-ancestor", second, "refs/remotes/origin/main"]).then(() => true, exitOne);
    if (!onMain) return { kind: "declined" };
    const tree = (await git(["rev-parse", `${liveHeadSha}^{tree}`])).trim();
    const clean = await git(["merge-tree", "--write-tree", first, second]).then((out) => out.trim(), exitOne);
    if (clean !== tree) return { kind: "declined" };
    await git(["merge", "--ff-only", "--quiet", liveHeadSha]);
    mainParentSha = second;
  } catch (error) {
    return { kind: "unread", error: String((error as Error)?.message ?? error) };
  }
  onAdopted?.(mainParentSha);
  return { kind: "adopted" };
}

const FIX_RUNG_PUBLIC_OPTION_DETAILS: ReadonlyMap<string, string> = new Map([
  ["adopt", "Confirm the local changes are intentional and keep them when resuming the fix rung."],
  ["yield", "Leave the branch to the person who pushed the current head."],
  ["confirm-takeover", "Confirm the push was expected so the fix rung can resume on the current head."],
  ["repair-cause", "Resolve the underlying blocker so the fix lane can resume on a new head."],
  ["hand-fix", "Make a manual repair to the pull request, then push it to the same branch."],
  ["close", "Close the PR and re-scope the task."],
  ["route-repair", "Send the needed changes to their owner or file a separate repair task."],
  ["revise-pr", "Explicitly grant the needed scope to this PR and resume its fix lane."],
  ["re-judge", "Examine the review evidence and issue a new review decision."],
  ["hold", "Keep the PR blocked until an input to the review decision changes."],
]);

/** W1-T14135: prefer amendments for the current head, otherwise use the newest ancestor-head row. */
export async function pendingScopeAmendmentFor(
  roundLedger: ReadonlyArray<Record<string, unknown>>, taskId: string, prNumber: number | undefined, headSha: string,
  declaredFiles: readonly string[] | undefined, isAncestorOfHead: (rowHead: string) => Promise<boolean>,
): Promise<Record<string, unknown> | undefined> {
  const own = roundLedger.filter((row) => row.step === "fix.scope_amendment" && row.task_id === taskId && row.pr_number === prNumber);
  const asked = own.filter((row) => ["created", "resumed", "branch_update_requested"].includes(String(row.outcome)));
  const unlessClosed = (row: Record<string, unknown>): Record<string, unknown> | undefined => {
    const url = prUrlKey(row.amendmentUrl ?? row.amendment_url)?.toLowerCase();
    const number = Number(row.amendmentNumber ?? row.amendment_number);
    const terminal = roundLedger.findLast((end) => end.step === PR_TERMINAL_STEP && (url !== undefined && typeof end.pr_url === "string"
      ? prUrlKey(end.pr_url)?.toLowerCase() === url : Number(end.pr_number) === number));
    return terminal?.state === "closed" ? undefined : row;
  };
  const atHead = asked.findLast((row) => row.head_sha === headSha);
  if (atHead) return unlessClosed(atHead);
  for (const row of asked.toReversed()) {
    if (typeof row.head_sha !== "string" || !Array.isArray(row.paths) || !(await isAncestorOfHead(row.head_sha))) continue;
    const taken = row.catalog === "ops"
      ? own.slice(own.indexOf(row)).some((later) => later.outcome === "amendment_merged" && later.catalog === "ops")
      : changedPathsOutsideDeclaredFiles(row.paths, declaredFiles).length === 0;
    return taken ? undefined : unlessClosed(row);
  }
  return undefined;
}

const FIX_SPAWN_ABANDONED = "fix.spawn_abandoned";
const FIX_SPAWN_LATE_ACTIVITY = "fix.spawn_activity_after_abandon";
const FIX_SPAWN_RECLAIMED = "fix.spawn_reclaimed";

/** W1-T15758: whether a live process still carries `runId`'s marker. A process table that can't be read, or that doesn't list
 *  this process, proves nothing. */
async function fixRunMarkerPresence(runId: string): Promise<"present" | "absent" | { unreadable: string }> {
  let listing: string;
  try {
    listing = (await execFileRouted("ps", ["eww", "-Ao", "pid=,stat=,command="],
      { encoding: "utf8", timeout: 5_000, maxBuffer: 1 << 28 })).stdout;
  } catch (error) {
    return { unreadable: String((error as Error)?.message ?? error) };
  }
  let sawSelf = false;
  for (const line of listing.split("\n")) {
    const row = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!row) continue;
    if (Number(row[1]) === process.pid) sawSelf = true;
    if (!/^[ZX]/.test(row[2]!) && row[3]!.split(/\s+/).includes(`${RUN_ID_ENV}=${runId}`)) return "present";
  }
  return sawSelf ? "absent" : { unreadable: "the process table does not list this process" };
}

/** W1-T15758: reclaim or clock-bound silence ends a prior-worker hold only after its process marker disappears. Unreadable history holds nothing. */
async function priorFixDispatchHold(opts: FixRungOptions, host: FixCommandHost): Promise<{ prior_run_id: string; reason: string } | undefined> {
  const { ledgerPath, ledgerLines } = opts.deps;
  const read = ledgerLines ? { ok: true, rows: ledgerLines() } : await ledgerRowsFor(dirname(ledgerPath), {
    taskIds: [opts.taskId], steps: [FIX_SPAWN_ABANDONED, FIX_SPAWN_LATE_ACTIVITY, FIX_SPAWN_RECLAIMED],
  }, { refuseIncomplete: true });
  if (!read.ok) {
    opts.deps.say("fix: the abandoned-worker history could not be read, so no earlier worker is known to wait for");
    return undefined;
  }
  const prNumber = host.prNumberFromRef(opts.prUrl);
  const ofThisPr = (row: Record<string, unknown>) => row.task_id === opts.taskId &&
    (typeof row.branch === "string" ? row.branch === opts.branch && row.pr_url === opts.prUrl
      : row.pr_url === opts.prUrl || (prNumber !== undefined && row.pr_number === prNumber)
        || (typeof row.run_id === "string" && opts.branch === `run-${row.run_id}`));
  const index = read.rows.findLastIndex((row) => row.step === FIX_SPAWN_ABANDONED && ofThisPr(row));
  const prior = read.rows[index];
  if (typeof prior?.run_id !== "string") return undefined;

  const after = read.rows.slice(index + 1).filter((row) => row.run_id === prior.run_id && row.task_id === opts.taskId);
  const reclaimed = after.some((row) => row.step === FIX_SPAWN_RECLAIMED && (row.branch === undefined || ofThisPr(row)));
  const lastActivityMs = after.reduce((latest, row) => row.step === FIX_SPAWN_LATE_ACTIVITY && typeof row.last_activity_ms === "number"
    ? Math.max(latest, row.last_activity_ms) : latest,
  typeof prior.last_activity_ms === "number" ? prior.last_activity_ms : Date.parse(String(prior.ts)));
  const silent = typeof prior.bound_ms === "number" && systemClock.now() - lastActivityMs > prior.bound_ms;
  if (!reclaimed && !silent) {
    return { prior_run_id: prior.run_id, reason: "prior abandoned fix worker has no confirmed reclaim and has not passed its activity bound" };
  }
  // A reclaim row is written as soon as the signal is sent. The process table shows whether it took effect.
  const marker = await fixRunMarkerPresence(prior.run_id);
  if (marker === "absent") return undefined;
  return { prior_run_id: prior.run_id, reason: marker === "present"
    ? "a process still carries the prior abandoned fix worker's run marker"
    : `could not verify the prior abandoned fix worker is gone: ${marker.unreadable}` };
}

type WorkerAssignment = Parameters<NonNullable<SpawnWorkerArgs["onSelectionAssignment"]>>[0];

/** W1-T15758: the bounded spawn, whose abandonment row also names the PR and the worker's last activity, for
 *  {@link priorFixDispatchHold}. W1-T20472: each event also goes to the build's activity sensor until the spawn settles. */
function spawnFixWorkerWithActivity(opts: FixRungOptions, host: FixCommandHost): FixCommandHost["spawnFixWorkerBounded"] {
  const subject = { branch: opts.branch, pr_url: opts.prUrl };
  return async (deps, args, ctx) => {
    let abandoned = false;
    let lastActivityMs: number | undefined;
    let assignment: WorkerAssignment | undefined;
    let recordActivity: SpawnWorkerArgs["streamObserver"];
    const record: NonNullable<SpawnWorkerArgs["streamObserver"]> = (event) => {
      try {
        recordActivity?.(event);
      } catch (error) {
        // Telemetry never fails a repair.
        stopRecording(error);
      }
    };
    const stopRecording = (error: unknown): void => {
      recordActivity = undefined;
      opts.deps.say(`fix: this worker's later tool calls are not recorded: ${String((error as Error)?.message ?? error)}`);
    };
    const noteAbandonment = (fields: Record<string, unknown>) => {
      abandoned = true;
      deps.log(FIX_SPAWN_ABANDONED, { ...subject, ...fields, last_activity_ms: lastActivityMs ?? systemClock.now() });
    };
    const track: NonNullable<SpawnWorkerArgs["streamObserver"]> = (event) => {
      lastActivityMs = event.tsMs;
      args.streamObserver?.(event);
      record(event);
      if (abandoned) deps.log(FIX_SPAWN_LATE_ACTIVITY, { ...subject, run_id: ctx.runId, task_id: ctx.taskId, last_activity_ms: lastActivityMs });
    };
    try {
      recordActivity = host.fixWorkerActivityObserver({ ledgerPath: opts.deps.ledgerPath, runId: ctx.runId, taskId: ctx.taskId }, args, () => assignment);
    } catch (error) {
      // An observer that cannot start never stops the repair it would have watched.
      stopRecording(error);
    }
    try {
      return await host.spawnFixWorkerBounded({ ...deps,
        log: (step, fields) => step === FIX_SPAWN_ABANDONED ? noteAbandonment(fields ?? {}) : deps.log(step, fields),
      }, {
        ...args,
        streamObserver: ctx.fixRound || args.streamObserver ? track : record,
        onSelectionAssignment: (selected) => {
          assignment = selected;
          args.onSelectionAssignment?.(selected);
        },
      }, ctx);
    } catch (error) {
      if (!(error instanceof WorkerAbandonedError)) throw error;
      const { evidence } = error;
      lastActivityMs = evidence.lastStateMs ?? lastActivityMs ?? systemClock.now() - evidence.elapsedMs;
      noteAbandonment({ run_id: ctx.runId, task_id: ctx.taskId, reason: error.message, reason_class: error.reasonClass,
        elapsed_ms: evidence.elapsedMs, bound_ms: evidence.boundMs });
      throw error;
    } finally {
      recordActivity = undefined; // a worker that outlives its round writes only the late-activity rows above
    }
  };
}

/** W1-T19152/W1-T19466: if lockfile drift invalidates borrowed dependencies, core primes the checkout once before retrying the push. */
const BORROWED_MODULES_REFUSAL = /node_modules is a whole-directory symlink\. Remedy: rm (\S+) \(the link only[^)]*\), then (\S+) prime (\S+)/;
export async function repairBorrowedModules(worktree: string, modulesPath: string, tool: string, top: string,
  prime: (tool: string, top: string) => Promise<unknown> = async (_tool, dir) => {
    if (!await lockfileInstall(dir)) throw new Error("no install matches this worktree's lockfile");
  }): Promise<true | string> {
  const root = await realpath(worktree);
  if (modulesPath !== join(root, "node_modules") || top !== root || !isAbsolute(tool)) return "remedy names a path outside this worktree";
  if (!(await lstat(modulesPath)).isSymbolicLink()) return "node_modules is not a symlink";
  const target = await readlink(modulesPath);
  await unlink(modulesPath);
  try { await prime(tool, top); return true; }
  catch (error) {
    // A failed prime must not leave the checkout with no node_modules at all: put the borrowed link back.
    await symlink(target, modulesPath, "dir");
    return `prime failed: ${String(error).slice(0, 300)}`;
  }
}
export async function pushRepairingBorrowedModules(push: () => unknown, opts: { worktree: string;
  record: (refusal: { censuses: string[]; text: string }) => void;
  repair?: (worktree: string, modulesPath: string, tool: string, top: string) => Promise<true | string> }): Promise<unknown> {
  try { return await push(); }
  catch (e) {
    const refusal = (e as { refusal?: { censuses: string[]; text: string } } | null)?.refusal;
    const match = refusal === undefined ? null : BORROWED_MODULES_REFUSAL.exec(refusal.text);
    if (refusal === undefined || match === null) throw e;
    opts.record(refusal); // the refusal is still recorded; only its cause is repaired
    const repaired = await (opts.repair ?? repairBorrowedModules)(opts.worktree, match[1]!, match[2]!, match[3]!)
      .catch((error: unknown) => {
        // A repair that throws is refused with its reason, which rides on the rethrown refusal.
        return `repair threw: ${String(error).slice(0, 300)}`;
      });
    if (repaired !== true) throw Object.assign(e as object, { repairRefused: repaired });
    return await push();
  }
}

export async function runFixRung(opts: FixRungOptions, host: FixCommandHost): ReturnType<RunTaskCommandHost["runFixRung"]> {
  opts = noEditRecoveryOptions(opts);
  const held = await priorFixDispatchHold(opts, host);
  if (held !== undefined) {
    opts.deps.log("fix.dispatch_held", { run_id: opts.runId, task_id: opts.taskId, branch: opts.branch,
      pr_number: host.prNumberFromRef(opts.prUrl) ?? null, ...held });
    return { outcome: "stood_down", review: opts.initialReview, strikes: 0, retriggers: 0, reason: held.reason, standDownReason: held.reason };
  }
  host = { ...host, spawnFixWorkerBounded: spawnFixWorkerWithActivity(opts, host) };
  const opsTask = isOpsCatalogTask(opts.task);
  const recheck = opts.readEarlyCiFailures && earlyCiRecheck(opts, opts.readEarlyCiFailures);
  const finish = (outcome: FixRungOutcome): FixRungOutcome => {
    const note = recheck?.note();
    return note ? { ...outcome, reason: `${outcome.reason}. ${note}` } : outcome;
  };
  /** Keep fix-rung issues within an ops task's public contract; detailed diagnostics stay host-side. */
  const fixRungEscalationForTask = (
    task: FixRungOptions["task"],
    escalation: Escalation,
    publicFacts?: string,
  ): Escalation => {
    if (!opsTask) return escalation;
    const pullRequest = /https:\/\/github\.com\/[^\s)]+\/pull\/\d+/.exec(`${escalation.summary}\n${escalation.detail}`)?.[0];
    const acceptance = visibleCriteria(task.acceptance ?? []).map(({ claim }) => `- ${claim}`).join("\n");
    return {
      ...escalation,
      summary: `${task.title}${pullRequest ? ` — ${pullRequest}` : ""}`,
      detail: [acceptance || task.title, publicFacts].filter(Boolean).join("\n\n"),
      options: escalation.options.map((option) => ({
        ...option,
        detail: FIX_RUNG_PUBLIC_OPTION_DETAILS.get(option.label) ?? task.title,
      })),
      runId: undefined,
      decisionSummary: null,
      contractRevision: undefined,
      recordedContractRevision: currentContractRevision,
      consequence: null,
    };
  };
  const escalateForTask = (escalation: Escalation, deps: Parameters<typeof escalateWithJudge>[1], publicFacts?: string) => {
    const issue = fixRungEscalationForTask(opts.task, escalation, publicFacts);
    const note = recheck?.note();
    return escalateWithJudge(note ? { ...issue, detail: `${issue.detail}\n\n${note}` } : issue, deps);
  };
  const {
    formerBoundStandIn,
    branchAuthorshipStandDownReason,
    fixRungStandDownReason,
    resolveClearedEscalation,
    strikeRegimeForDispatch,
    renderEscalationEvidence,
    summarizeCiFailure,
    renderCiTrajectoryLine,
    bodyRepairFallback,
    allCiFailuresAreGeneratorFixable,
    runGeneratorFixForCiFailures,
    ciGateSha,
    ciLogNamedSourcePaths,
    mainOwnedPaths,
    ciRemedyComponent,
    fixRungScopeStandDownReason,
    outOfDiffBlockerFor,
    parkOrResumeOnPrerequisite,
    priorPrerequisitePrFor,
    buildPrerequisitePrDispatchArgs,
    prerequisitePrAdmissionRefusal,
    reportSubstituteStandDownReason,
    ciFailurePromptEvidence,
    verifiedReviewFindingsForFix,
    proofRepairStageablePaths,
    proofRepairPromptLines,
    lastCommitRefusalPromptLines,
    fixLearnedArmsFor,
    fixWorkerEndedBySignal,
    censusSnapshotForCheck,
    derivedFixCommit,
    isRetriggerShapedCommit,
    scopeAmendmentFromFixReport,
    fixRoundLandingFields,
    isWorkflowPath,
    commitPartialScopeRepair,
    requeueActionsJobOutcome,
    dispatchProofAmendmentWrite,
    deriveChangesetClaimUpdate,
  } = fixCommandHelpers(host);
  const roundRows: Record<string, unknown>[] = [];
  let renameDodgeBaseSha: string | undefined;
  let preflightRefusedBaseSha: string | undefined;
  const expectationRefusalAt = async (base: string, head: "HEAD" | undefined, evidence: FixEvidence | undefined,
    pins: { replaced: readonly ReplacedPin[] | undefined; refused?: ReplacedPin[] }) => {
    // W1-T15067 INVARIANT an-unread-expectation-diff-refuses: what the round changed but could not be read refuses it by name.
    const unread: string[] = [];
    const proofs = acceptanceProofTargets((opts.task.acceptance ?? []).flatMap(({ proof }) => typeof proof === "string" ? [proof] : []));
    const refusal = await readExpectationRewriteRefusal(
      (args) => hostWorktreeGitAsync(opts.worktreePath, args, { maxBuffer: 1 << 26 }), opts.worktreePath, base, head,
      [evidence?.review?.unmetCriteria, evidence?.review?.findings, evidence?.actionableGateFailures, evidence?.proofDiscrimination],
      (error, { cause, path, side, start }) => {
        deps.log("fix.gate_read_error", { site: "rung.strike", read: "expectation_diff", error });
        // The scope and push guards refuse a round whose worktree is gone, as they do for the assertion guard.
        if (cause instanceof WorktreePointerRefusedError) return;
        // A start that never parsed states no expectation to hold; an unparsed main was compared without its excuse.
        if (side === "start" || side === "main") return;
        // The proof-assertion guard owns a file that holds one of the task's proofs, and records that it does not parse.
        if (side === "round" && path !== undefined && proofHeldAssertions(path, start ?? "", proofs).size > 0) return;
        unread.push(error);
      }, pins.replaced, pins.refused);
    return unread.length > 0 ? `fix-round-expectation-unreadable: cannot read expectation diff: ${unread.join("; ")}` : refusal;
  };
  const renameDodgeAt = async (base: string, head?: "HEAD", evidence?: FixEvidence, report?: string,
    pins: { replaced: readonly ReplacedPin[] | undefined; refused?: ReplacedPin[] } = { replaced: opts.task.replaces_pinned }) => {
    const deletion = await readTestDeletionRefusal(opts.worktreePath, base, head, evidence?.review, deps.say);
    if (deletion !== undefined) return deletion;
    const input = await readRenameDodgeRound(opts.worktreePath, base, head);
    // W1-T15553: guard main-held assertions at commit and push. Exempt PR proof files (W1-T15206) and declared replacement pins (W1-T17631).
    return (input && await renameDodgeRefusal(input)) ?? await readAssertionDropRefusal(opts.worktreePath, base, head,
      (opts.task.acceptance ?? []).flatMap(({ proof }) => typeof proof === "string" ? [proof] : []), pins.replaced, pins.refused)
      ?? await readInvariantDropRefusal(opts.worktreePath, base, head)
      // W1-T15064: no round rewrites a test expectation unless the review finding it answers names that test.
      ?? await expectationRefusalAt(base, head, evidence, pins)
      // W1-T16295: a round that stops matching a grep proof that matched at its start, without amending it, is refused.
      ?? await readProofAnchorRefusal(opts.worktreePath, base, head,
        (opts.task.acceptance ?? []).flatMap(({ proof }) => typeof proof === "string" ? [proof] : []), report)
      // W1-T20656: nor does a round remove the test a unit test proof names, without amending the proof.
      ?? await readProofTestLossRefusal(opts.worktreePath, base, head,
        (opts.task.acceptance ?? []).flatMap(({ proof }) => typeof proof === "string" ? [proof] : []), report);
  };
  const readHostedProofs: HostedFixProofReader = opts.hostedProofReader ?? ((headSha, proofs) =>
    readHostedFixProofResults({ owner: opts.reviewBase.owner, repo: opts.reviewBase.repo, headSha, proofs }));
  let roundModelFields: { requested_model: string | null; served_model: string | null; served_model_reason?: string } | undefined;
  const deps = { ...opts.deps, log: (step: string, extra?: Record<string, unknown>) => {
    // W1-T10339: record head, contract and body so stand-downs and design handoffs resume only after a change.
    const row = step === "fix.stood_down" || step === "fix.needs_design"
      ? { ...fixRungInputFields({ headSha: typeof extra?.head_sha === "string" ? extra.head_sha : opts.initialReview.headSha,
          contractRevision: currentContractRevision, bodySha256: opts.prBodySha256 }), ...extra }
      : extra;
    const rechecked = step === "fix.done" && extra?.head_sha === recheck?.headSha ? recheck : undefined;
    const lateNames = rechecked?.names() ?? [];
    const observation = rechecked?.fields(extra?.round_id);
    const completed = observation || lateNames.length > 0 ? { ...row,
      ...(observation ? { early_ci_recheck: observation } : {}),
      ...(lateNames.length > 0 ? { unaddressed_checks: lateNames } : {}),
    } : row;
    const modelled = roundModelFields && ["fix.dispatch", "fix.done", "fix.exhausted", "fix.commit_refused", "fix.stood_down"].includes(step)
      ? { ...(step === "fix.dispatch" ? { requested_model: roundModelFields.requested_model } : roundModelFields), ...completed } : completed;
    // W1-T16520: `opts.worktreePath` is the fix worker's spawn cwd, so the token-waste report can find its transcripts.
    const attributed = step === "fix.done" ? { ...modelled, worktree_path: opts.worktreePath } : modelled;
    roundRows.push({ ...attributed, task_id: opts.taskId, step });
    opts.deps.log(step, attributed);
    if (step === "fix.dispatch" || step === "fix.done" || step === "fix.ci_not_green") {
      invalidateFixRoutingEvidence(dirname(opts.deps.ledgerPath));
    }
  } };
  // W1-T7096: production wires the judge. Callers without it use explicit fixed bounds.
  const progressJudge: FixProgressJudge = deps.fixProgressJudge ?? (opts.useProductionProgressJudge
    ? productionFixProgressJudge({ cwd: opts.worktreePath, settingsFile: opts.settingsFile,
      log: (step, extra) => deps.log(step, extra) })
    : formerBoundStandIn(() => standInEscalates, (step, extra) => deps.log(step, extra), deps.say));
  // The stand-in escalates where the former rung stopped. A wired judge gets the same reason.
  let standInEscalates = false;
  const retriggerCap = opts.retriggerCap ?? DEFAULT_FIX_RETRIGGER_CAP;
  let judgedStop: { loop: string; reason: string; judged?: boolean } | undefined;
  let consultedThisRound = false;
  let sweepJudgmentPriced = false;
  let progressApproach = opts.progressApproach;
  let progressRoundReason: string | undefined;
  let pendingReproduction: { reviewedHead: string; decision: FixReproductionDecision;
    criteria: Awaited<ReturnType<typeof reproductionCriteria>> } | undefined;
  // W1-T17531: the one round admitted past a recurred refusal at a head, and the refusal row it must not repeat.
  let refusedTwiceRound: { refusal: Record<string, unknown> } | undefined;
  const progressConstraint = () => [opts.constraint, progressApproach && `Progress judge approach: ${progressApproach}`,
    refusedTwiceRound && refusedTwiceConstraint(refusedTwiceRound.refusal),
    opts.failedApproaches?.length ? `Approaches that did not work (earlier rounds on this criterion):\n${opts.failedApproaches.map(a => `- ${a}`).join("\n")}` : undefined,
    needsDesignNote,
    refusedTestScopeNote(refusedTests()),
    outdatedTestNote(outdatedTests),
    scopeCorrection?.note,
    testSelectorRetryNote,
    untouchedInstrumentNote,
  ].filter(Boolean).join("\n\n") || undefined;
  // W1-T3579: share the dispatch-time contract revision between the probe and false-block producer.
  let currentContractRevision = taskContractRevision(opts.task);
  const readNewPathContractRevision = async (): Promise<string | undefined> => {
    const git = (args: string[], input?: string) =>
      hostWorktreeGitAsync(opts.worktreePath, args, { input, maxBuffer: 1 << 26 });
    try {
      const main = (await git(["rev-parse", "--verify", "refs/remotes/origin/main"])).trim();
      const task = (await loadPlanAtRefAsync(opts.worktreePath, "plan/tasks.yaml", main, git)).byId.get(opts.taskId);
      return task && taskContractRevision(task);
    } catch (error) {
      deps.log("fix.gate_read_error", { site: "rung.scope_refusal", read: "main_contract", error: String(error) });
      return undefined;
    }
  };
  const currentSemanticRevision = taskSemanticRevision(opts.task);
  let progressReviewInputDigest = opts.progressReviewInputDigest;
  const admitFixTests = !(opts.task.files?.length && opts.task.files.every(isInPlanScope));
  // W1-T3166/W1-T349: construct the judge at rung entry so construction failures surface immediately.
  const escalationJudge =
    opts.escalationJudge ??
    realEscalationJudge({
      mounts: loadMounts(mountsPath(repoRoot)),
      cwd: opts.worktreePath,
      settingsFile: opts.settingsFile,
    });
  let review = opts.initialReview;
  // W1-T15387: name the PR on every fix.dispatch so the learner counts taskless rounds too.
  const logFixDispatch = (fields: Record<string, unknown>) => deps.log("fix.dispatch", fixDispatchFields(opts.prUrl, fields));
  let handedReview: LiveRoundHandoff | undefined;
  const criteriaForDispatch = () => {
    const indices = handedReview?.review === review ? handedReview.criterionIndices
      : review === opts.initialReview ? opts.initialCriterionIndices : undefined;
    return review.criteria.map((criterion, index) => {
      const criterionIndex = indices?.[index] ?? index + 1;
      return { ...criterion, criterionIndex, holdout: opts.task.acceptance?.[criterionIndex - 1]?.holdout ?? criterion.holdout };
    });
  };
  let reconstructedReviewChecked = false;
  let bodyCoverageSelfHealAttempted = false;
  const proofDiscriminationStillNeedsRepair = () =>
    opts.proofDiscrimination !== undefined &&
    review.capped === true &&
    proofDiscriminationEvidenceFromCriteria(review.criteria) !== undefined;
  let strikes = 0;
  let retriggers = 0;
  /** A worker of this rung has run. Some retries go on without a strike, and its unsaved edits are then the rung's own. */
  let workerTurnTaken = false;
  type FixPreparationPhase = "base-refresh" | "census-snapshot" | "routing-evidence";
  const logWorkerSpawnWithheld = (row: Record<string, unknown>) => deps.log("worker.spawn_withheld", row);
  const finishWithheldSpawn = (hold: WorkerAdmissionHold, phase: FixPreparationPhase | "worker-start",
    headSha: string, roundId = `${opts.runId}:${strikes + retriggers + 1}:${systemClock.now()}`,
    joinFields: Record<string, unknown> = {}): FixRungOutcome => {
    const detail = describeWorkerAdmissionHold(hold);
    deps.log("fix.done", { ...joinFields, task_id: opts.taskId, run_id: opts.runId,
      pr_number: prNumber, pr_url: opts.prUrl, round_id: roundId, head_sha: headSha,
      ...(deps.branchClaim ? { branch_claim_run_id: deps.branchClaim.id() } : {}),
      strike: strikes + 1, round: strikes === 0 ? "resume" : "fresh", subtype: "spawn_withheld",
      hold: detail, phase, worker_exit: "not_spawned", cost_usd: 0, num_turns: 0 });
    deps.branchClaim?.release();
    return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "spawn-withheld",
      standDownReason: `${detail} (${phase})` });
  };
  const readFleetHold = () => opts.config.root === undefined ? undefined : fleetAdmissionHold(opts.config.root);
  // W1-T8141: admission weighed existing holds. Preparation stops on new holds, and spawn rechecks.
  const entryHold = readFleetHold();
  const checkPreparationHold = (phase: FixPreparationPhase, headSha: string): FixRungOutcome | undefined => {
    const hold = readFleetHold();
    return hold === undefined || hold.revision === entryHold?.revision ? undefined
      : finishWithheldSpawn(hold, phase, headSha);
  };
  let needsDesignRefunds = 0;
  let needsDesignNote: string | undefined;
  let scopeCorrection: { paths: string[]; note: string } | undefined;
  let testSelectorRetryNote: string | undefined;
  // W1-T17641: an instrument scope request whose round never edited the path is retried once with this note, not escalated.
  let untouchedInstrumentNote: string | undefined;
  /** Failing tests of this head that main holds and passes: this pull request broke them, or made them outdated. */
  let outdatedTests: string[] = [];
  const roundDeclaredFiles = () => scopeCorrection
    ? [...new Set([...(opts.task.files ?? []), ...scopeCorrection.paths])] : opts.task.files;
  // W1-T19002: the trial covers tests main already holds. An unread main proves nothing, so its tests stay refused.
  const testsOnMain = (paths: string[]): string[] => {
    const listed = host.hostWorktreeGitResult(opts.worktreePath, ["ls-tree", "-rz", "--name-only", "refs/remotes/origin/main", "--", ...paths]);
    const held = listed.status === 0 ? String(listed.stdout).split("\0") : [];
    return paths.filter((path) => held.includes(path));
  };
  /** What main's own CI said when this round started. The round lets go of main's health row before its worker runs. */
  let mainCi: { greenSha: string | undefined; failing: ReadonlySet<string> } = { greenSha: undefined, failing: new Set() };
  /** Whether a test main holds passes there. W1-T20321: a probe that ran out of time says nothing about the test, so main's own
   *  green CI answers for the same file. A probe that saw the test fail is never overruled. */
  const passesOnMain = (probe: BaseProbeFile): boolean => probe.outcome === "passes" ||
    (probe.outcome === "unrunnable" && mainCi.greenSha !== undefined && !mainCi.failing.has(probe.file) &&
      host.hostWorktreeGitResult(opts.worktreePath, ["diff", "--quiet", mainCi.greenSha, "refs/remotes/origin/main", "--", probe.file]).status === 0);
  // W1-T19002: re-read moving review/check evidence; no declared files means no scope amendment.
  const scopeRefusedPaths = (): string[] => (opts.task.files ?? []).length === 0 ? [] : [
    ...review.criteria.filter((c) => !c.met && c.reason.startsWith(`${SCOPE_EXCEEDED_GATE_REFUSAL}:`)).flatMap((c) => mergeBaseScopeQuotedPaths(c.reason)),
    ...gateScopeExceededPaths({ ciFailures: currentCiFailures }),
  ];
  const refusedTests = (): string[] => scopeRefusedTestPaths(scopeRefusedPaths(),
    (paths) => changedPathsOutsideDeclaredFiles(paths, roundDeclaredFiles()), testsOnMain);
  const branchClaimLost = (): FixRungOutcome | undefined => {
    const reason = deps.branchClaim?.reacquire();
    if (reason === undefined) return undefined;
    deps.log("fix.stood_down", { site: "rung.branch_claim", strike: strikes, reason });
    deps.say(`fix rung: standing down — ${reason}`);
    return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
  };
  const ciHandoff = (ci: CiGateOutcome | "green" | "red" | "timeout"): FixRungOutcome | undefined => {
    if (typeof ci === "string" || ci.state !== "freshness_handoff") return undefined;
    deps.log("fix.ci_not_green", { strike: strikes, ci: ci.state, sha: ci.sha });
    const reason = ci.recycle ? "recycle_yield" : "freshness_yield";
    // W1-T5957: the round's one outcome row; the next sweep re-derives this PR.
    deps.log("fix.stood_down", { site: "rung.ci_handoff", strike: strikes, outcome: "handed_off", owner: "sweep",
      trigger: ci.recycle ? "recycle" : ci.trigger ?? "freshness", reason, sha: ci.sha });
    return { outcome: "handed_off", review, strikes, retriggers, reason };
  };
  let sessionToResume: string | undefined = opts.initialSessionId;
  let previousForResume: Pick<WorkerResult, "provider" | "text" | "blocks"> = {
    provider: opts.initialSessionProvider, text: "", blocks: [],
  };
  // Use CI evidence after a non-green push until a successful CI wait and review switch back.
  let noReviewYet = opts.ciFailures !== undefined;
  let currentCiFailures = opts.ciFailures;
  let handedCheckEvidence: Parameters<typeof publishedAdvanceDecision>[0]["handed"];
  let partialFixCi = false;
  const routingCapabilities = opts.stepUpMount ? loadMounts(mountsPath(repoRoot)).capabilities : undefined;
  // W1-T2804: seed from sweep's head and re-pin only alongside the gate read to avoid skew.
  let currentPinnedSha: string | undefined = opts.ciEvidenceDisagreement?.sha;
  // W1-T14871: gate waits replace sweep's check evidence. A stalled timeout remains pending.
  let checksRead: { state?: string; redChecks?: readonly string[]; waited: boolean } = { waited: false,
    state: opts.ciEvidenceDisagreement?.rollup.checks_state, redChecks: opts.ciEvidenceDisagreement?.rollup.red_checks };
  const noteCiWait = (ci: CiGateOutcome | "green" | "red" | "timeout"): void => {
    handedCheckEvidence = undefined;
    const state = host.ciGateState(ci);
    checksRead = { state: state === "timeout" ? "pending" : state, waited: true };
  };
  const ciGateSource = () => resolveCiGateRequiredSource({ owner: opts.reviewBase.owner, repo: opts.reviewBase.repo },
    { self: resolveOwnerRepo(), selfRoot: repoRoot, configRoot: opts.config.root });
  /** The names the sweep gives the progress judge (W1-T10818), or `unread` when there is no required list to read. They are
   *  evidence only, so a failed read never reaches the caller, whose own checks still need the rollup. */
  const pendingChecksForJudge = (rollup: RollupCheckEntry[], unread: string[]): string[] => {
    try {
      const source = ciGateSource(), required = readCiGateRequiredNames(source, deps.log);
      return required.length > 0 ? pendingQualityGateNames(rollup, required, readPostedGates(source, deps.log)) : unread;
    } catch (error) {
      deps.log("fix.gate_read_error", { site: "rung.strike", read: "pending_checks", error: String(error) });
      return unread;
    }
  };
  /** W1-T14871: what an empty-evidence stand-down records, read by the sweep's own two readers so its hold compares
   *  like with like. An unreadable rollup records no red names rather than stale ones. */
  const readStandDownChecks = async (headSha: string): Promise<{ checksState?: string; redChecks?: readonly string[] }> => {
    const known = { checksState: checksRead.state, redChecks: checksRead.redChecks };
    if (!deps.readCiRollup || (!checksRead.waited && checksRead.redChecks !== undefined)) return known;
    try {
      const rollup = await deps.readCiRollup(opts.prUrl);
      const { owner, repo } = opts.reviewBase;
      const required = opts.requiredContexts ?? await ghRequiredStatusCheckContexts(owner, repo);
      return { checksState: checksStateFromRollup(rollup, required),
        redChecks: redQualityGateNames(rollup, readCiGateRequiredNames(ciGateSource(), deps.log)) };
    } catch (error) {
      deps.log("fix.stand_down_checks_unread", { head_sha: headSha, reason: String(error) });
      return known;
    }
  };
  let currentPrHeadSha = currentPinnedSha ?? review.headSha;
  // W1-T2551: cap generator attempts so persistent CI/local mismatches reach a worker.
  let generatorFixAttempts = 0;
  let triedServerCloseRepair = false;
  let evidenceHeadAdopted = false; // W1-T12546: one published-head adoption per rung invocation.
  const GENERATOR_FIX_ATTEMPT_CAP = 2;
  // W1-T1279: union red names across strikes for renderCiTrajectoryLine, retaining repaired checks.
  const everRedCiCheckNames = new Set<string>((opts.ciFailures ?? []).map((f) => f.name));
  // W1-T106 (#170): dirty PRs lack ci-log evidence; keep conflict mode separate until CI can run.
  let currentMergeConflict = opts.mergeConflict;
  const consecutiveMergeRefusalReasons: string[] = [];
  /** #10787: ends merge-conflict mode once the merge is proven done, so the next round derives its red. */
  const leaveMergeMode = (site: string, headSha: string | undefined): void => {
    if (currentMergeConflict === undefined) return;
    deps.log("fix.merge_mode_cleared", { site, strike: strikes, head_sha: headSha,
      conflicted_files: conflictedFilePaths(currentMergeConflict), current_red: (currentCiFailures ?? []).map((f) => f.name) });
    currentMergeConflict = undefined;
    consecutiveMergeRefusalReasons.length = 0;
  };
  // W1-T296: the last owned head is undefined on round one, so the first authorship check abstains.
  let rungOwnHeadSha: string | undefined;
  // W1-T2293: the previous round's `reportSubstituteCause` (set at `deps.runReview`); undefined for
  // `opts.initialReview` and unreviewed rounds. `reportSubstituteStandDownReason` stops a strike on an unread body.
  let lastReportSubstituteCause: import("../../lib/review.js").ReportSubstituteCause | undefined;
  // W1-T1284: (gate identity, worktree snapshot) from the last pre-strike gate; undefined on round one or with no
  // `deps.captureWorktreeSnapshot` (see {@link unchangedTreeStandDownReason}).
  let lastGateSnapshot: { gateKey: string; snapshot: WorktreeSnapshot } | undefined;
  // W1-T1227: exempt inherited scope overrun. No reader skips the check, and an unreadable diff stands down (W1-T4074).
  let baselineDiffFiles: string[] | undefined;
  if (deps.fetchPrDiffFiles) {
    try {
      baselineDiffFiles = await deps.fetchPrDiffFiles(opts.prUrl);
    } catch (error) {
      const reason = `PR diff unreadable — no surface to stage can be verified: ${String(error)}`;
      const site = (opts.task.files ?? []).length === 0 ? "rung.empty_commit_surface" : "rung.pr_diff_unreadable";
      deps.log("fix.stood_down", { site, strike: strikes + 1, reason });
      deps.say(`fix rung: ${reason} — standing down before spending a worker round`);
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
    }
  }
  // W1-T1278 (condition B): this rung's PR number; unparsed skips the pre-strike merge-conflict check.
  const prNumber = host.prNumberFromRef(opts.prUrl);
  const historySubject = { taskId: opts.taskId, prNumber };
  const handOffCi = (handoff: FixCiWaitHandoff): FixRungOutcome => {
    const reason = "sweep will continue the fix round when CI settles";
    const fields = { task_id: opts.taskId, pr_number: prNumber, pr_url: opts.prUrl, head_sha: handoff.headSha,
      round_id: handoff.roundId, handoff, reason };
    deps.log(FIX_CI_WAIT_HANDOFF_STEP, fields);
    return finish({ outcome: "handed_off", review, strikes, retriggers, reason });
  };
  // W1-T5866/W1-T8043: a run-unfiled PR's scope is its own diff, widened only by exactly the paths its owner granted
  // for this PR by answering its scope question (unfiledScopeGrant, #14217). Read per round: an answer can land mid-rung.
  const branchTaskId = taskIdFromRunBranch(opts.branch);
  const unfiledScope = opts.taskId === `PR-${prNumber}` && (branchTaskId === undefined || branchTaskId === UNFILED_RUN_SENTINEL);
  const unfiledGrantNow = async () => unfiledScope && prNumber !== undefined
    ? unfiledScopeGrant(deps.ledgerLines ? deps.ledgerLines() : await readFixScopeHistory(deps.ledgerPath, prNumber), { prNumber }) : undefined;
  const roundScopeFiles = (paths: readonly string[], granted: readonly string[]) => {
    const declared = roundDeclaredFiles();
    return admitFixTests && declared
      ? [...declared, ...granted, "test/", ...admittedFixTestPaths(paths, declared.length > 0)]
      : declared;
  };
  const scopePlacement = (root: string) => ({ root, proofs: (opts.task.acceptance ?? []).map((c) => c.proof) });
  let generatorScopeRefused = false;
  let gateRoundStartSha: string | undefined;
  // W1-T10598: the protected paths this round's harness merge staged from main, for the gate guard to tell apart.
  let gateMainCarried: { main: string; paths: ReadonlySet<string> } | undefined;
  let conversation: PrConversation | undefined;
  // Without either conversation reader, allow dispatch and refuse pushes that require conversation evidence.
  const noConversationReader = !deps.readPrConversation && deps.fetchPrBody !== host.fetchPrBodyViaGh;
  const readGateConversation = async (): Promise<PrConversation> => {
    if (noConversationReader) {
      const unreadable = "PR body gateway has no PR conversation reader";
      deps.log("fix.gate_read_error", { site: "rung.gate_conversation", read: "pr_conversation", error: unreadable });
      return { unreadable };
    }
    try {
      conversation = await (deps.readPrConversation ?? readPrConversation)(opts.prUrl);
    }
    catch (error) { conversation = { unreadable: String(error) }; }
    if ("unreadable" in conversation) deps.log("fix.gate_read_error", {
      site: "rung.gate_conversation", read: "pr_conversation", error: conversation.unreadable });
    return conversation;
  };
  const gateGit = deps.gateGit ?? hostWorktreeGitAsync;
  // W1-T15822: a generator push carries existing local commits. Skip without spending a strike when they are present.
  const refuseGeneratorFixPush = async (): Promise<boolean> => {
    let head: string | undefined;
    let unread: string | undefined;
    try { head = (await gateGit(opts.worktreePath, ["rev-parse", "HEAD"])).trim(); }
    catch (error) { unread = String(error); /* refused below, unless there is no checkout to push from */ }
    const reason = pendingReproduction ? "a commit is held back as not reproduced"
      : unread !== undefined && existsSync(join(opts.worktreePath, ".git")) ? `the worktree HEAD is unreadable: ${unread}`
      : head !== undefined && head !== currentPrHeadSha ? "the worktree HEAD is not the PR head"
      : undefined;
    if (reason === undefined) return false;
    deps.log("fix.generator_fix_refused", { site: "rung.generator_fix", strike: strikes, head_sha: head,
      pr_head_sha: currentPrHeadSha, reason });
    deps.say(`fix rung: generator-fix refused (${reason}) — falling through to the ordinary fix rung`);
    return true;
  };
  const readScopeCatalog = async (taskId = opts.taskId, lookup = deps.opsScopeAmendment?.catalogLookup): Promise<TaskLookupResult> => {
    try {
      const found = await findTaskInCatalogs(taskId, { ...lookup,
        stateDir: join(opts.config.root, "state"), byId: new Map() });
      return found.outcome === "found" && found.lastGood
        ? { outcome: "unreadable", reason: found.lastGood.refusal } : found;
    } catch (error) {
      return { outcome: "unreadable", reason: String(error) };
    }
  };
  async function scopeDeclaredAtCatalogMain(taskId: string, paths: readonly string[]): Promise<ScopeAtCatalogMain> {
    try {
      if (deps.scopeDeclaredAtCatalogMain) return await deps.scopeDeclaredAtCatalogMain(taskId, paths);
      let task, commit;
      if (opsTask) {
        const found = await readScopeCatalog(taskId, { ...deps.opsScopeAmendment?.catalogLookup, opsSnapshot: undefined });
        if (found.outcome !== "found") return { unreadable: found.outcome === "unreadable" ? found.reason : "record absent" };
        ({ task, commit } = found);
      } else {
        const git = (args: string[], input?: string) => hostWorktreeGitAsync(opts.worktreePath, args, { input, maxBuffer: 1 << 26 });
        commit = (await git(["rev-parse", "--verify", "refs/remotes/origin/main"])).trim();
        task = (await loadPlanAtRefAsync(opts.worktreePath, "plan/tasks.yaml", commit, git)).byId.get(taskId);
      }
      if (!task || !commit) return { unreadable: "record or commit absent" };
      const undeclared = task.files?.length ? changedPathsOutsideDeclaredFiles(paths, task.files) : [...paths];
      return { declared: paths.filter(path => !undeclared.includes(path)), undeclared, commit };
    } catch (error) {
      return { unreadable: String(error) };
    }
  }
  const amendScope = async (paths: string[], changedPaths: string[], headSha: string, saveWork = false,
    extra: { lost_amendment_number?: number; retry?: 1; dropped_paths?: string[]; judged_on_request?: true; replaces_pinned?: readonly ReplacedPin[]; saved_paths?: readonly string[] } = {}, pendingCatalog?: "ops",
    scopeTests: readonly string[] = refusedTests(),
  ): Promise<ScopeAmendmentOutcome> => {
    let outcome: ScopeAmendmentOutcome;
    let catalog = pendingCatalog;
    try {
      const body = await (deps.fetchPrBody ?? host.fetchPrBodyViaGh)(opts.prUrl);
      const trailers = [...body.matchAll(/^Remudero-Task:[ \t]*(\S+)[ \t]*$/gm)];
      const request: ScopeAmendmentRequest = { taskId: opts.taskId, prNumber: prNumber!, prUrl: opts.prUrl,
        headSha, paths, changedPaths, lostAmendmentNumber: extra.lost_amendment_number, trailerTaskId: trailers.length === 1 ? trailers[0][1] : undefined,
        headRef: opts.branch, refusedTests: scopeTests, ...(extra.replaces_pinned ? { replacesPinned: extra.replaces_pinned } : {}), ...(extra.judged_on_request ? { mode: "judged-on-request" as const } : {}) };
      const params = {
        taskId: opts.taskId, worktreePath: opts.worktreePath, config: opts.config,
        owner: opts.reviewBase.owner, repo: opts.reviewBase.repo, prNumber: prNumber!,
        ledgerLinesNow: (deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))(), log: deps.log,
        gitOps: host.buildProofAmendmentGitOps(), amendmentKind: "scope_amendment" as const,
      };
      const askOps = async (sourcePath?: string) => {
        if (sourcePath === undefined && extra.lost_amendment_number !== undefined) {
          const found = await readScopeCatalog();
          if (found.outcome === "found") sourcePath = found.task.sourcePath;
        }
        const { lookupIdentity, recordIdentity } = deps.scopeAmendmentWritePorts ?? host.buildProofAmendmentWritePorts({
          ...params, log: (step, fields) => deps.log(step, { ...fields, catalog: "ops" }),
        }, deps.scopeAmendmentPortsIo);
        return requestOpsScopeAmendment(request, sourcePath, {
          ...host.buildOpsScopeAmendmentIo(opts.config, opts.reviewBase, deps.log, deps.opsScopeAmendment),
          ...deps.opsScopeAmendment?.io, lookupIdentity, recordIdentity,
        });
      };
      if (catalog === "ops") {
        outcome = await askOps();
      } else {
        outcome = deps.scopeAmendmentWritePorts ? requestScopeAmendment(request, deps.scopeAmendmentWritePorts)
          : await host.requestFixScopeAmendment(request, params, deps.scopeAmendmentPortsIo);
        if (outcome.kind === "refused" && outcome.reason === "shard-not-found") {
          const found = await readScopeCatalog();
          if (found.outcome === "found" && found.catalog === "ops") {
            catalog = "ops";
            outcome = await askOps(found.task.sourcePath);
          } else if (found.outcome === "unreadable") {
            catalog = "ops";
            const reason = found.reason === "destination-unreadable" ? "ops-destination-unreadable" : "ops-catalog-unreadable";
            outcome = { kind: "refused", reason, detail: found.reason };
          }
        }
      }
    } catch (error) {
      outcome = { kind: "refused", reason: "scope-amendment-error", detail: String(error) };
    }
    let recovery: Record<string, unknown> = {};
    if (saveWork && (outcome.kind === "created" || outcome.kind === "resumed")) {
      try {
        recovery = { recovery_status: "saved",
          recovery_path: await saveScopeAmendmentWork(scopeWork([...(extra.saved_paths ?? paths)], outcome.amendmentNumber)) };
      } catch (error) {
        const reason = String(error);
        recovery = { recovery_status: "unavailable", recovery_reason: reason };
      }
    }
    if (outcome.kind !== "amendment_merged") deps.log("fix.scope_amendment", { outcome: outcome.kind, ...outcome, paths, head_sha: headSha,
      pr_number: prNumber, ...(extra.lost_amendment_number !== undefined && "amendmentNumber" in outcome
        ? { amendment_number: outcome.amendmentNumber } : {}), amendment_url: "amendmentUrl" in outcome ? outcome.amendmentUrl : undefined, ...recovery, ...extra,
      ...(catalog === "ops" ? { catalog, task_id: opts.taskId } : {}) });
    return outcome;
  };
  /** Runs `files` on main's tip and records what each one did there. */
  const probeOnMain = async (files: string[], headSha: string): Promise<{ mainSha: string; probes: BaseProbeResult }> => {
    const mainSha = await (deps.readMainTip ?? (() => {
      hostWorktreeGit(opts.worktreePath, ["fetch", "--no-tags", "origin", "main"]);
      return hostWorktreeGit(opts.worktreePath, ["rev-parse", "origin/main"]).trim();
    }))();
    const probes: BaseProbeResult = files.length > BASE_REPRODUCTION_MAX_FILES ? Object.assign([], { reason: "too many test files" }) : files.length > 0 ? await (deps.reproduceFailingTestsOnMain ??
      host.buildBaseReproductionProbe(opts.config, opts.worktreePath, deps.ledgerPath, deps.log))(
      { prNumber: prNumber!, headSha } as OpenPrView, files, mainSha,
    ) : [];
    deps.log("sweep.base_reproduction", { head_sha: headSha, main_sha: mainSha, files: [...probes],
      verdict: decideBaseReproduction(files, probes),
      ...(probes.setup_error === undefined ? {} : { setup_error: boundedBaseProbeReason(probes.setup_error) }),
      ...(probes.reason === undefined ? {} : { reason: boundedBaseProbeReason(probes.reason) }) });
    return { mainSha, probes };
  };
  // fix-pin-request.ts: a task record is what a request amends, so an unfiled pull request or one with no files asks for none.
  const pinTrialOpen = () => !unfiledScope && prNumber !== undefined && (opts.task.files ?? []).length > 0 &&
    (deps.pinRequest?.clock ?? systemClock).now() < PIN_REQUEST_TRIAL_END_MS;
  /** Asks the filing judge for the older assertions this round's uncommitted change replaces, and for the amendment that names
   *  them. Undefined when it may not ask, or got no yes: the refusal then stands as it did before the trial. */
  const requestReplacedPins = async (round: { refusal: string; base: string; evidence: FixEvidence; report: string; headSha: string;
    roundId: string; ledger: readonly Record<string, unknown>[] }): Promise<ScopeAmendmentOutcome | undefined> => {
    if (!pinTrialOpen() || !(round.refusal.startsWith(ASSERTION_DROP) || round.refusal.startsWith(EXPECTATION_REWRITE))) return undefined;
    const git = (args: string[]) => hostWorktreeGitAsync(opts.worktreePath, args, { maxBuffer: 1 << 26 });
    const row = { round_id: round.roundId, pr_number: prNumber, task_id: opts.taskId, head_sha: round.headSha };
    try {
      // The saved work is what the worktree holds over HEAD, so a commit of the worker's own could not be put back.
      if ((await git(["rev-parse", "HEAD"])).trim() !== round.base) return undefined;
      const pins = await pinsThatAdmit((replaced, refused) => renameDodgeAt(round.base, undefined, round.evidence, round.report,
        { replaced: [...(opts.task.replaces_pinned ?? []), ...replaced], refused }));
      if (pins === undefined) return undefined;
      const paths = [...new Set(pins.map((pin) => pin.path))].sort();
      const key = pinRequestKey(pins);
      // The ruling's row says which assertions keep their text; the task record holds only a path and a value.
      const asked = { ...row, request_key: key, paths, replaces_pinned: pins };
      const entries = pins.map(({ path, value }) => ({ path, value }));
      if (pinRequestRefusedBefore(round.ledger, { taskId: opts.taskId, prNumber: prNumber!, headSha: round.headSha, key })) return undefined;
      const failing = baseReproductionFiles(round.evidence.ciFailures ?? []);
      const ineligible = (reason: string) => { deps.log(PIN_REQUEST_STEP, { ...asked, outcome: "ineligible", reason }); return undefined; };
      if (testsOnMain(paths).length !== paths.length) return ineligible("main does not hold every test");
      if (!paths.every((path) => failing.includes(path))) return ineligible("a test did not fail in CI on this head");
      const at = { prNumber: prNumber!, headSha: round.headSha };
      const probes = standingClearProbe(round.ledger, at, paths)?.files ?? (await probeOnMain(paths, round.headSha)).probes;
      if (!paths.every((path) => probes.some((probe) => probe.file === path && passesOnMain(probe)))) {
        return ineligible(probes.some((probe) => paths.includes(probe.file) && probe.outcome === "unrunnable")
          ? "main's result for a test is unknown" : "a test does not pass on main");
      }
      const byCi = probes.filter((probe) => paths.includes(probe.file) && probe.outcome === "unrunnable").map((probe) => probe.file);
      if (byCi.length > 0) Object.assign(asked, { main_ci_sha: mainCi.greenSha, passed_in_main_ci: byCi });
      const found = await readScopeCatalog();
      if (found.outcome !== "found" || found.catalog !== "ops") return ineligible("the task record could not be read from the ops catalog");
      const diffs = new Map<string, string>();
      for (const path of paths) diffs.set(path, await git(["diff", "--no-ext-diff", round.base, "--", path]));
      const { judge, confidenceThreshold } = { ...host.buildPinRequestJudge(deps.log), ...deps.pinRequest };
      const ruling = await rulePinRequest(pinRequestJudgeInput({ task: found.task, ...at, pins, diffs }), judge, confidenceThreshold);
      deps.log(PIN_REQUEST_STEP, { ...asked, ...ruling });
      if (ruling.outcome !== "approved") return undefined;
      const changed = host.workerChangedPaths(await git(["status", "--porcelain", "-z", "--no-renames", host.GIT_UNTRACKED_FILES_ALL]));
      const amendment = await amendScope(paths, changed, round.headSha, true, { replaces_pinned: entries, saved_paths: changed }, undefined, paths);
      return amendment.kind === "refused" ? undefined : amendment;
    } catch (error) {
      deps.log(PIN_REQUEST_STEP, { ...row, outcome: "failed", reason: String(error).slice(0, 500) });
      return undefined;
    }
  };
  // W1-T13378: read own verbs from the committed commands diff and their registration rows from the diff against HEAD.
  const prVerbGit = (args: string[]) => hostWorktreeGitAsync(opts.worktreePath, args, { maxBuffer: 1 << 26 });
  const ownVerbRows = async () => ownVerbRegistrationPaths(await withPrAddedVerbs(host.readRegistrationChanges(opts.worktreePath, VERB_REGISTRATION_PATHS), prVerbGit));
  const startConflictMerge = () => (deps.startShellLessMergeConflictMerge ?? host.startShellLessMergeConflictMerge)(opts.worktreePath);
  const scopeWork = (paths: string[], amendmentNumber: number) => ({ root: opts.config.root,
    worktreePath: opts.worktreePath, taskId: opts.taskId, prNumber: prNumber!, amendmentNumber, paths });
  // W1-T2671: probe/update once; asynchronous success stales the worktree and ends the rung, otherwise continue.
  let baseRefreshChecked = false;
  // W1-T14595: set when CI turns red on a head this rung pushed, so that new red is checked against main too.
  let pushedRedAwaitsMainCheck = false;
  const logMainAlreadyFixed = (headSha: string, mainSha: string, checks: string[], testFiles: string[]) =>
    deps.log("fix.main_already_fixed", { pr_number: prNumber, head_sha: headSha, main_sha: mainSha, checks, test_files: testFiles });
  /** W1-T14595: this PR's refresh rows, archives included, read off the daemon loop. */
  const readRefreshRows = async (pr: number): Promise<ReadonlyArray<Record<string, unknown>>> => {
    if (deps.ledgerLines) return deps.ledgerLines();
    const read = await ledgerRowsFor(dirname(deps.ledgerPath), { prNumbers: [pr],
      steps: ["fix.base_refreshed", "sweep.base_fixed.refresh", "sweep.base_red.refresh"] }, { refuseIncomplete: true });
    if (!read.ok) throw new Error(`refresh history is incomplete: ${read.unread.join(", ")}`);
    return read.rows;
  };
  /** W1-T15591: this PR's fix-hold rows, archives included, read off the daemon loop. A file that cannot be read is
   *  named, and the rows that were read still count, so a hold found in them stands. */
  const readFixHoldRows = async (pr: number): Promise<ReadonlyArray<Record<string, unknown>>> => {
    if (deps.ledgerLines) return deps.ledgerLines();
    const read = await ledgerRowsFor(dirname(deps.ledgerPath), { prNumbers: [pr], steps: [FIX_HOLD_ENGAGED_STEP, FIX_HOLD_RELEASED_STEP] });
    if (read.unread.length > 0) deps.say(`fix rung: fix-hold history is incomplete, unread: ${read.unread.join(", ")}`);
    return read.rows;
  };
  /** W1-T14595: refresh, with no worker, when the failing suites pass with main merged into the head. Main's fix may
   *  sit in a file the CI log never names, which {@link decideRedBaseRefresh}'s path match cannot see. */
  const refreshWhenMainAlreadyFixes = async (facts: RedBaseRefreshFacts, headSha: string): Promise<FixRungOutcome | undefined> => {
    const probeMerge = deps.reproduceFailingTestsOnMerge;
    const failures = currentCiFailures ?? [];
    const testFiles = mainFixProbeFiles(failures);
    if (!probeMerge || !deps.updateBranch || prNumber === undefined || testFiles === undefined || !((facts.behindBy ?? 0) > 0)) return undefined;
    const checks = [...new Set(failures.map((failure) => failure.name))];
    // A refresh that already left this red is not repeated: the red is then the PR's own.
    if (refreshedOnSameRed(refreshRecordsFromLedger(await readRefreshRows(prNumber)), prNumber, checks, testFiles)) return undefined;
    const mainSha = await (deps.readMainTip ? deps.readMainTip() : host.mainTipViaGit(opts.worktreePath));
    const probed = await probeMerge({ prNumber, headSha } as OpenPrView, testFiles, mainSha);
    const verdict = probed.reason === undefined && probed.setup_error === undefined ? decideBaseReproduction(testFiles, probed) : "unrunnable";
    // "clear" also grades an absent file; only suites that ran and passed show that main fixes the red.
    const fixed = verdict === "clear" && probed.every((probe) => probe.outcome === "passes");
    // A trial merge stops at its first failing file, so "partial" is as much a refusal as every file failing.
    const failing = probed.filter((probe) => probe.outcome === "fails").map((probe) => probe.file);
    if (!fixed && verdict !== "reproduced" && verdict !== "partial") {
      deps.log("fix.main_fix_unproven", { pr_number: prNumber, head_sha: headSha, main_sha: mainSha, verdict,
        test_files: testFiles, files: [...probed], error: probed.setup_error ?? probed.reason });
      return undefined;
    }
    const proven = fixed ? "the failing test files pass" : `${failing.join(", ")} still ${failing.length === 1 ? "fails" : "fail"}`;
    deps.log(REFRESH_CLEARANCE_STEP, refreshClearanceFields(
      { arm: "fix-rung", pr_number: prNumber, head_sha: headSha, main_sha: mainSha, checks, test_files: testFiles },
      { refresh: fixed, evidence: verdict === "partial" ? "partial" : "merged-probe", mergedVerdict: verdict, mergedFiles: [...probed],
        reason: `${proven} on a trial merge with main` }));
    if (!fixed) return undefined;
    deps.log(REFRESH_DECIDED_STEP, forcedRefreshFields({ prNumber, headSha, forcedBy: "fix-base-refresh", nowMs: systemClock.now() }));
    const updated = await deps.updateBranch(prNumber);
    if (!updated.ok) {
      deps.log("fix.base_refresh_failed", { strike: strikes + 1, pr_number: prNumber, behind_by: facts.behindBy,
        main_sha: mainSha, error: updated.error ?? "no error reported" });
      return undefined;
    }
    const reason = `base refresh requested before strike ${strikes + 1}: main ${mainSha} already fixes ${checks.join(", ")}`;
    logMainAlreadyFixed(headSha, mainSha, checks, testFiles);
    deps.log("fix.base_refreshed", { strike: strikes + 1, pr_number: prNumber, head_sha: headSha, main_sha: mainSha,
      red_checks: checks, test_files: testFiles, behind_by: facts.behindBy, method: "merge", reason });
    deps.say(`fix rung: BASE REFRESH requested with no strike spent — ${reason}: ${opts.prUrl}`);
    return checkPreparationHold("base-refresh", headSha) ?? { outcome: "base_refreshed", review, strikes, retriggers, reason };
  };
  // W1-T4693: a census push refusal seeds the next CI-log strike. Other push failures end the rung without a CI wait.
  let pushRefusal: CensusPushRefusal | undefined;
  const censusRefusalIsCurrent = () => pushRefusal !== undefined && noReviewYet && (currentCiFailures ?? []).some((f) => f.name === host.CENSUS_PUSH_CHECK);
  const offeredCensusBaselines = () => (censusRefusalIsCurrent() ? pushRefusal!.offeredBaselines : []);
  let roundPushFailure: Extract<FixRoundLanding, { landed: false }> | undefined;
  let roundPushReceipt: FixRoundPushReceipt | undefined;
  // W1-T14628: what the fix-round comment says about the round now pushing, and the CI remedy execution its strike recorded.
  let roundRemedyExecution: CiRemedyExecution | undefined;
  let roundCommentContext: { site: string; priorHead: string | undefined; redChecks: string[]; remedy: CiRemedyExecution | undefined } | undefined;
  // W1-T11170, operator-approved scope widening: a session-head round may push only its merge commit on the exact
  // PR head, after validating the branch claim and re-reading session ownership.
  const ownedSessionPushGuard = opts.ownedConflictPushGuard === undefined ? undefined : {
    prHeadSha: opts.ownedConflictPushGuard.prHeadSha,
    verifyOwnership: async (): Promise<string | undefined> => {
      if (deps.branchClaim?.verify === undefined) return "the fix branch claim cannot be verified";
      const branchClaimReason = deps.branchClaim.verify();
      if (branchClaimReason !== undefined) return `fix branch claim changed: ${branchClaimReason}`;
      return await opts.ownedConflictPushGuard!.verifyOwnership();
    },
  };
  const filingRoundRefusal = async (priorHead: string, nextHead: string | undefined): Promise<string | undefined> => {
    if (baselineDiffFiles === undefined) return undefined;
    if (baselineDiffFiles.length === 0 || !baselineDiffFiles.every(isInPlanScope)) return undefined;
    if (nextHead === undefined || nextHead.trim() === "") return "unreadable plan filing nextHead; cannot verify the round before push";
    return planFilingFixRoundRefusal(await readPlanFilingFixRoundInput(
      baselineDiffFiles, priorHead, nextHead,
      args => (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(opts.worktreePath, args, { maxBuffer: 1 << 26 })));
  };
  // A self-serve ledger this invocation offered or the PR already carries: the round's edit of it is judged before push.
  const selfServeOffered = new Set<string>();
  // A self-serve ledger a round of this invocation admitted and pushed: later rounds keep it reachable.
  const selfServed = new Set<string>();
  const selfServeRound = async (headSha: string | undefined) => {
    const scope = [...selfServeOffered, ...(baselineDiffFiles ?? []).filter(isSelfServeBaseline)];
    if (headSha === undefined || scope.length === 0) return { kind: "untouched" as const };
    return await judgeSelfServeRound(
      (args, input) => (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(opts.worktreePath, args, { input, maxBuffer: 1 << 26 }),
      { priorHead: review.headSha, nextHead: headSha, declaredFiles: opts.task.files ?? [], scan: ratchetEmittedSteps });
  };
  // W1-T15466: judge pushes from the pre-round PR head. The checkout may already contain unpushed removals. Log unreadable diffs and proceed.
  const refuseEmptiedDiff = async (headSha: string | undefined, site: string): Promise<FixRungOutcome | undefined> => {
    if (headSha === undefined) return undefined;
    const priorHead = currentPrHeadSha;
    const verdict = await judgeResolutionKeepsThePr(
      args => hostWorktreeGitAsync(opts.worktreePath, args, { maxBuffer: 1 << 26 }), { priorHead, nextHead: headSha });
    if (verdict.kind === "unread") {
      deps.log("fix.round_commits_read_error", { site: "rung.resolution_diff", head_sha: priorHead, error: verdict.error.slice(0, 500) });
    }
    if (verdict.kind !== "emptied") return undefined;
    const reason = RESOLUTION_EMPTIED_DIFF_REASON;
    roundCommentContext = undefined;
    roundPushFailure = { landed: false, outcome: "refused", reason };
    deps.log("fix.commit_refused", { site, head_sha: priorHead, candidate_head_sha: headSha, reason,
      emptied_files: verdict.priorFiles.slice(0, FIX_LEDGER_PATH_CAP), emptied_file_count: verdict.priorFiles.length });
    // The strike push writes its own fix.done; the generator push has no other.
    if (site === "rung.generator_fix") deps.log("fix.done", { site, head_sha: priorHead, subtype: "commit_refused" });
    const issueUrl = await escalateForTask({ class: "BLOCKED", taskId: opts.taskId, runId: opts.runId, headSha: priorHead,
      cause: escalationCause(currentMergeConflict !== undefined, noReviewYet),
      summary: `fix round would have emptied the PR's diff — ${opts.prUrl}`,
      detail: `${opts.prUrl}: the round's head ${headSha} changes no file against main, while ${priorHead} changed ` +
        `${verdict.priorFiles.length}. Nothing was pushed (${reason}). Files the PR would lose:\n\n` +
        renderEscalationEvidence(verdict.priorFiles, (path) => `- ${path}`, true),
      options: [{ label: "rebuild", detail: "rebuild the task's change on current main, then replace or close this PR." },
        { label: "close", detail: "close the PR if main already carries its change." }],
      recommendation: "rebuild" },
      { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge });
    deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason });
    deps.say(`fix rung: push refused (${reason}) — escalated: ${issueUrl}`);
    return { outcome: "escalated", review, strikes, retriggers, reason, issueUrl };
  };
  // Check terminal state before push checks and at the push itself. Terminal PRs spend nothing. Unreadable state fails open.
  let closedBeforePush: FixRungOutcome | undefined;
  const readStateForPush = deps.readLiveState && (async (prUrl: string): Promise<LiveStateResult> => {
    try { return await deps.readLiveState!(prUrl); } catch { return { ok: false }; }
  });
  const standDownIfClosed = async (site: string, headSha: string | undefined): Promise<FixRungOutcome | undefined> => {
    const closed = await fixRungStandDownReason(readStateForPush, opts.prUrl, site, deps.log);
    if (!closed) return undefined;
    const { reason } = closed;
    roundCommentContext = undefined;
    roundPushFailure = { landed: false, outcome: "refused", reason: `pr terminal before push: ${reason}` };
    deps.log("fix.stood_down", { site, head_sha: headSha, pr_head_sha: review.headSha, strikes, reason });
    deps.say(`fix rung: standing down before push — ${reason}`);
    return (closedBeforePush = { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
  };
  // `leaseSha` is the lease handed to `push`; a push with none passes undefined. A retry on a moved tip names its own.
  const landRoundPush = async (push: () => unknown, headSha: string | undefined, site: string, leaseSha: string | undefined,
    // W1-T18600: the round this push belongs to, as its own rows name it. A push with no round names the PR's head.
    joinFields: { round_id?: string; strike?: number; head_sha: string } = { head_sha: currentPrHeadSha }): Promise<FixRungOutcome | "refused" | undefined> => {
    roundPushFailure = undefined;
    roundPushReceipt = undefined;
    roundCommentContext = { site, priorHead: currentPrHeadSha, redChecks: [...new Set((currentCiFailures ?? []).map((f) => f.name))],
      remedy: site === "rung.strike" ? roundRemedyExecution : undefined };
    const filingRefusal = await filingRoundRefusal(review.headSha, headSha);
    if (filingRefusal) {
      deps.log("fix.commit_refused", { site, head_sha: review.headSha, reason: filingRefusal });
      if (site !== "rung.needs_design") deps.log("fix.done", { site, head_sha: review.headSha, subtype: "commit_refused" });
      return { outcome: "stood_down", review, strikes, retriggers, reason: filingRefusal, standDownReason: filingRefusal };
    }
    const closedWhileWorking = await standDownIfClosed(`${site}.pre_push`, headSha);
    if (closedWhileWorking) return closedWhileWorking;
    // A path without a checkout has nothing to push. Unreadable heads or diffs in a real checkout still refuse (W1-T14449).
    const gateNoCheckout = (!gateRoundStartSha || !headSha) && !existsSync(join(opts.worktreePath, ".git"));
    if (gateNoCheckout) deps.log("fix.gate_read_error", { site, read: "round_checkout",
      error: `no git checkout at ${opts.worktreePath}; nothing there can be pushed` });
    // One self-serve ledger verdict per push: the gate defers to it (design F) and the push below acts on it.
    let selfServeVerdict: ReturnType<typeof selfServeRound> | undefined;
    const selfServeOnce = () => (selfServeVerdict ??= selfServeRound(headSha));
    const gateRefusal = gateNoCheckout ? undefined : await gateLooseningRefusal({ worktree: opts.worktreePath,
      roundStartSha: gateRoundStartSha, head: headSha,
      git: (cwd, args) => gateGit(cwd, args, { maxBuffer: 1 << 26 }),
      conversation: readGateConversation,
      // W1-T17632: a filed task grants its declared non-security gate paths. Other protected paths still require an operator grant.
      grantedPaths: async () => [...((await unfiledGrantNow())?.paths ?? []), ...(unfiledScope ? [] : declaredGateGrants(opts.task.files))],
      commentGrants: unfiledScope ? [] : declaredCommentGrants(opts.task.files),
      unjudged: (why) => deps.log("fix.gate_read_error", { site, read: "round_candidate", error: why }),
      mainCarried: gateMainCarried,
      judgedElsewhere: (files) => mergedJudgeSettled({ files, worktree: opts.worktreePath, roundStartSha: gateRoundStartSha,
        head: headSha, git: (cwd, args) => gateGit(cwd, args, { maxBuffer: 1 << 26 }), selfServe: selfServeOnce }),
    });
    if (gateRefusal) {
      roundCommentContext = undefined;
      roundPushFailure = { landed: false, outcome: "refused", reason: gateRefusal.reason, commitRefused: true };
      // W1-T18600: the readers that stop a repeated refusal match on the head the round began at, never on its own commit.
      deps.log("fix.commit_refused", { site, ...joinFields, candidate_head_sha: headSha, ...gateRefusal });
      // A round writes its own fix.done; a push outside a round has no other.
      if (joinFields.round_id === undefined) deps.log("fix.done", { site, ...joinFields, subtype: "commit_refused" });
      return { outcome: "stood_down", review, strikes, retriggers,
        reason: gateRefusal.reason, standDownReason: gateRefusal.detail };
    }
    const emptied = await refuseEmptiedDiff(headSha, site);
    if (emptied) return emptied;
    try {
      handedCheckEvidence = undefined;
      const selfServe = await selfServeOnce();
      if (selfServe.kind === "admitted") {
        deps.log("fix.baseline_self_served", { site, head_sha: headSha, pr_head_sha: review.headSha, path: selfServe.path,
          removed_debt: selfServe.removedDebt, removed_record_only: selfServe.removedRecordOnly, recorded_steps: selfServe.recordedSteps });
      } else if (selfServe.kind === "refused") {
        throw new host.FixRoundPushError("run-error", selfServe.refusal, selfServe.refusal.text);
      }
      const hold = prNumber === undefined ? undefined : fixHoldFromLedger(await readFixHoldRows(prNumber), prNumber);
      if (hold) {
        const reason = "per-pr-fix-hold";
        const detail = `fix hold on #${prNumber} by ${describeHoldSetter(hold)}: ${hold.reason}`;
        roundCommentContext = undefined;
        roundPushFailure = { landed: false, outcome: "refused", reason };
        deps.log("fix.commit_refused", { site, head_sha: headSha, pr_number: prNumber,
          reason, held_by: hold.by, hold_reason: hold.reason });
        deps.log("fix.stood_down", { site: `${site}.at_push`, head_sha: headSha, pr_number: prNumber, reason, detail });
        deps.say(`fix rung: standing down before push — ${detail}`);
        return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: detail };
      }
      const pushed = await prePushStandDown.run(
        async (sha) => (await standDownIfClosed(`${site}.at_push`, sha ?? headSha))?.reason,
        () => pushRepairingBorrowedModules(push, { worktree: opts.worktreePath,
          record: (refusal) => deps.log("fix.push_refused", { site, strike: strikes, censuses: refusal.censuses, refusal: refusal.text.slice(0, 2000),
            head_sha: headSha, pr_head_sha: review.headSha, repair: "borrowed-node_modules" }) }));
      if (isFixRoundPushReceipt(pushed)) roundPushReceipt = pushed;
      if (selfServe.kind === "admitted") selfServed.add(selfServe.path);
      return undefined;
    } catch (e) {
      if (closedBeforePush) return closedBeforePush;
      if (!(e instanceof host.FixRoundPushError)) throw e;
      const text = (e.refusal?.text ?? e.detail).slice(0, 2000);
      roundPushFailure = { landed: false, outcome: e.refusal ? "refused" : "failed", cause: e.pushCause, reason: text.slice(0, 500) };
      if (e.refusal) {
        deps.log("fix.push_refused", { site, strike: strikes, censuses: e.refusal.censuses, refusal: text, head_sha: headSha, pr_head_sha: review.headSha,
          repair_refused: (e as { repairRefused?: string }).repairRefused });
        const next = site === "rung.needs_design" ? "the design handoff keeps the refusal" : "the next strike gets the refusal";
        deps.say(`fix rung: strike ${strikes}/${opts.strikeCap} push REFUSED by the pre-push census (${e.refusal.censuses.join(", ")}) — ${next}`);
        pushRefusal = e.refusal;
        currentCiFailures = [{ name: host.CENSUS_PUSH_CHECK, logTail: e.refusal.text }];
        everRedCiCheckNames.add(host.CENSUS_PUSH_CHECK);
        noReviewYet = true;
        currentMergeConflict = undefined;
        // The local head now carries an unpushed commit; merging base into the remote would strand it.
        baseRefreshChecked = true;
        return "refused";
      }
      let remoteHeadSha: string | undefined;
      try { remoteHeadSha = (await (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(opts.worktreePath, opts.branch)) || undefined; }
      catch { /* An unread head leaves its field off the row; the failed push is still recorded. */ }
      deps.log("fix.push_failed", { site, strike: strikes, cause: e.pushCause, error: text, head_sha: headSha, pr_head_sha: review.headSha,
        lease_expected_sha: e.retryLeaseSha ?? leaseSha, round_start_sha: gateRoundStartSha, remote_head_sha: remoteHeadSha });
      const reason = `fix round push failed (${e.pushCause})`;
      deps.say(`fix rung: ${reason} — standing down without waiting on CI for the old head`);
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: `${reason}: ${text}` };
    }
  };
  // W1-T14628: update the fix-round comment after confirming a landed push. Write failures only log.
  const commentLandedRound = async (pushedHead: string): Promise<void> => {
    const context = roundCommentContext;
    roundCommentContext = undefined;
    const { upsertFixRoundComment } = deps;
    if (upsertFixRoundComment === undefined || context?.priorHead === undefined || context.priorHead === pushedHead) return;
    const input = { prUrl: opts.prUrl, branch: opts.branch, cwd: opts.worktreePath,
      round: { site: context.site, priorHead: context.priorHead, pushedHead, redChecks: context.redChecks } };
    if (context.remedy !== undefined && context.redChecks.length > 0) {
      await upsertCiRemedyRoundComment(context.remedy, input, deps.log, upsertFixRoundComment);
    } else await upsertFixRoundComment(input, deps.log);
  };
  const lsRemoteBranchHead = async (wt: string, branch: string) =>
    (await hostWorktreeGitAsync(wt, ["ls-remote", "origin", `refs/heads/${branch}`])).split(/\s/)[0] || undefined;
  /** W1-T11146: the branch head to compare the judge's facts with. An unread head defers nothing: the judge is asked as before. */
  const liveHeadForJudge = async (): Promise<string | undefined> => {
    try { return await (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(opts.worktreePath, opts.branch); }
    catch (error) {
      deps.log("fix.live_head_indeterminate", { site: "rung.judge", error: String(error).slice(0, 300) });
      return undefined;
    }
  };
  const roundLanding = async (committed: string | undefined): Promise<FixRoundLanding> => {
    const failure = roundPushFailure;
    const receipt = roundPushReceipt;
    roundPushFailure = roundPushReceipt = undefined;
    if (failure?.outcome === "failed" && failure.remoteHead === undefined) {
      // W1-T14138: a rejected push is confirmed unpublished only if the readable remote head differs from the commit.
      const head = await Promise.resolve().then(() => (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(opts.worktreePath, opts.branch))
        .then((read) => read, (error: unknown) => {
          deps.log("fix.evidence_head_unread", { head_sha: committed,
            reason: `failed push remote head could not be read: ${String((error as Error)?.message ?? error).slice(0, 300)}` });
          return undefined;
        });
      return head === undefined ? failure : { ...failure, remoteHead: head };
    }
    if (failure) return failure;
    const readRemoteBranchHead = deps.readRemoteBranchHead ?? (receipt ? lsRemoteBranchHead : undefined);
    if (!readRemoteBranchHead) return { landed: true }; // a push double that names no head never reached a remote to read
    const headSha = receipt?.fixRoundPushedHead ?? committed;
    const read = await Promise.resolve().then(() => readRemoteBranchHead(opts.worktreePath, opts.branch)).then(
      (head) => ({ head, unreadable: undefined }), (error: unknown) => ({ head: undefined, unreadable: String((error as Error)?.message ?? error).slice(0, 500) }));
    const remoteHead = read.head;
    const unreadable = read.unreadable;
    const seen = remoteHead === undefined ? {} : { remoteHead };
    if (headSha !== undefined && remoteHead === headSha) {
      await commentLandedRound(remoteHead);
      return { landed: true, remoteHead };
    }
    if (unreadable !== undefined) return { landed: false, outcome: "remote_unreadable", reason: unreadable };
    return { landed: false, outcome: "not_on_remote", ...seen,
      reason: `refs/heads/${opts.branch} holds ${remoteHead ?? "<absent>"}, not the round's commit ${headSha ?? "<unread>"}` };
  };

  // W1-T7096: every completed round, including retriggers, returns to the progress judge.
  const judgeIsStandIn = deps.fixProgressJudge === undefined && !opts.useProductionProgressJudge;
  // `forJudge`: whether a wired judge sees the site reason as parked. A reached bound or unchanged tree is already in
  // its signals; a false-block or merge refusal is not. W1-T12541: a merge-conflict round never asks the CI judge.
  /** W1-T18600: the protected paths the push gate would let this rung edit, read now: an answer can land mid-rung. */
  const grantedGateFiles = async (): Promise<string[]> => {
    if (!unfiledScope) return declaredGateGrants(opts.task.files);
    try { return [...((await unfiledGrantNow())?.paths ?? [])]; }
    catch (error) {
      // deliberate: a grant that cannot be read releases nothing here, as the push gate refuses without one.
      deps.log("fix.gate_read_error", { site: "conflict-round", read: "granted_paths", error: String(error) });
      return [];
    }
  };
  const conflictRoundDecision = async (persisted: readonly Record<string, unknown>[], site: string) => {
    // A landed push can update the gate head while review still names the old head, such as after a timeout.
    const headSha = currentPinnedSha ?? review.headSha;
    const decision = conflictRoundProgressVerdict({ taskId: opts.taskId, prNumber, headSha,
      baseSha: opts.baseSha, conflictedFiles: conflictedFilePaths(currentMergeConflict) ?? [],
      grantedFiles: await grantedGateFiles() }, [...persisted, ...roundRows]);
    deps.log("fix.progress_judged", { pr_number: prNumber, head_sha: headSha, site, ...decision });
    return decision;
  };
  const conflictBaseField = () => currentMergeConflict !== undefined && opts.baseSha !== undefined ? { base_sha: opts.baseSha } : {};
  const standDownForRedesign = (reason: string): FixRungOutcome => {
    deps.log("fix.stood_down", { site: FIX_PROGRESS_REDESIGN_SITE, pr_number: prNumber,
      repair_pr_url: opts.prUrl, head_sha: currentPrHeadSha, reason });
    return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
  };
  /** One step of a round before its worker starts, with its own timing row. */
  const timedRoundStep = <T>(stage: string, run: () => T): T => prNumber === undefined
    ? run() : timedFixStage(deps.log, undefined, { prNumber, headSha: currentPrHeadSha }, stage, run);
  const readProgressHistory = () => readSweepRepairHistory(deps.ledgerPath, [historySubject]);
  const consultAtSite = async (parkedReason: string, forJudge = true): Promise<FixProgressResult> => {
    const persisted = (deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))();
    if (currentMergeConflict !== undefined && !judgeIsStandIn) return conflictRoundDecision(persisted, "rung.parked");
    const input = await buildFixProgressInputWithHostedProofs({ taskId: opts.taskId, prNumber,
      ciFailures: currentCiFailures, reviewFailures: currentMergeConflict === undefined && !noReviewYet ? review.criteria : undefined,
      headSha: review.headSha, currentRed: currentMergeConflict !== undefined
        ? (conflictedFilePaths(currentMergeConflict) ?? []).map(path => `conflict:${path}`)
        : noReviewYet ? (currentCiFailures ?? []).map(f => f.name)
        : review.criteria.filter(c => !c.met).map(c => `review:${c.claim}`),
      ledger: [...persisted.filter(row => !roundRows.some(local => row.step === local.step &&
        row.round_id === local.round_id && row.head_sha === local.head_sha && row.strike === local.strike)), ...roundRows],
      operatorAnswer: opts.constraint, formerCeiling: opts.strikeCap, parkedReason: forJudge ? parkedReason : undefined }, readHostedProofs);
    standInEscalates = true;
    try {
      const { decision, receipt } = await resolveFixProgress(input, persisted,
        { judge: progressJudge, reviewInputDigest: progressReviewInputDigest, contractRevision: currentContractRevision });
      deps.log(receipt.step, { pr_number: prNumber, head_sha: review.headSha, site: "rung.parked",
        parked_reason: parkedReason, former_ceiling: input.formerCeiling,
        round_count: input.rounds.length, signals: input.signals, ...decision, ...receipt });
      return decision;
    } finally {
      standInEscalates = false;
    }
  };
  // Use the implement lane's seeded withholding for randomized control of `applies-to: fix` skills.
  const stagedRetirements = typeof opts.config.root === "string"
    ? stagedSkillRetirements(join(opts.config.root, "state", "inbox-proposals.json")) : new Set<string>();
  const fixSkillSelection = observeSkillSelection(
    loadInjectableSkills(deps.approvedSkillsDir ?? join(repoRoot, ".claude", "skills")),
    SKILL_FIX_TASK_TYPE,
    DEFAULT_KNOWLEDGE_BUDGET_CHARS,
    opts.task.files,
    (skillName) => skillWithheldUnderRetirement(
      taskArmWithheld({ taskId: opts.taskId, unit: skillName, share: SKILL_WITHHOLDING_SHARE, epoch: SKILL_ARM_EPOCH }),
      skillName, stagedRetirements),
    { unit: TASK_ARM_UNIT, epoch: SKILL_ARM_EPOCH },
  );
  let fixSkillSelectionLogged = false;
  // Stage the build's ledger evidence extract once for the fix worker, which cannot read state (lib/ledger-evidence.ts).
  let ledgerEvidenceBlock: string | undefined;
  let githubEvidenceBlock: string | undefined;
  const fixProofActions = (transcriptText: string, priorHeadSha: string) => {
    const amendProofs = (proofEvidence: ProofDiscriminationEvidence) => dispatchProofAmendmentWrite({
      prUrl: opts.prUrl, taskId: opts.taskId, worktreePath: opts.worktreePath, config: opts.config, reviewBase: opts.reviewBase,
      evidence: proofEvidence, transcriptText, priorHeadSha, log: deps.log,
      review: { state: review.state, capped: review.capped, criteria: review.criteria, reviewerOutcome: review.reviewerOutcome },
      getLedgerLinesNow: () => (deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))(),
    });
    // W1-T10339: a taskless PR owns its proofs in its body. The plan writer would refuse it as `shard-not-found`.
    const repairBodyProofs = (proofEvidence: ProofDiscriminationEvidence): Promise<{ kind: "written" | "refused"; reason?: string }> =>
      host.dispatchBodyProofRepair({
        prUrl: opts.prUrl, reviewBase: opts.reviewBase, evidence: proofEvidence, transcriptText,
        priorHeadSha, log: deps.log, fetchPrBody: deps.fetchPrBody ?? host.fetchPrBodyViaGh,
        updatePrBody: deps.updatePrBody ?? host.updatePrBodyViaGh, execProof: deps.execAcceptanceGateRepairProof,
      });
    return { amendProofs, repairBodyProofs };
  };

  if (opts.resumeCi) {
    const { handoff, state } = opts.resumeCi;
    let transcript = "";
    if (handoff.transcript) {
      try {
        transcript = await host.readArchivedFixTranscript(opts.config.root, opts.taskId, handoff.transcript);
      } catch (error) {
        deps.log("fix.ci_wait_transcript_unreadable", { round_id: handoff.roundId, reason: String(error) });
      }
    }
    const refusal = await opts.beginCiWaitResume?.();
    if (refusal !== undefined) {
      return { outcome: "stood_down", review, strikes, retriggers, reason: refusal, standDownReason: refusal };
    }
    strikes = handoff.strikes;
    retriggers = handoff.retriggers;
    generatorFixAttempts = handoff.generatorAttempts ?? 0;
    rungOwnHeadSha = handoff.headSha;
    const ci = { state, sha: handoff.headSha };
    noteCiWait(ci);
    if (handoff.workerRound) {
      const { runId, attempt, round } = handoff.workerRound;
      const history = state === "green"
        ? deps.ledgerLines?.() ?? fixRoundArchiveRows(await readSweepRepairHistory(deps.ledgerPath, [historySubject]))
        : undefined;
      deps.log("fix.learnings_outcome", { run_id: runId, task_id: opts.taskId, pr_number: prNumber, pr_url: opts.prUrl,
        round_id: handoff.roundId, attempt, round, head_sha: null, outcome: state, pushed_head_sha: handoff.headSha,
        ...(history === undefined ? {} : { rounds_to_green: fixLearningsRoundsToGreen(history, opts.taskId) }) });
    }
    const outcome = await completeCi(ci, { ...handoff, fixMode: handoff.mode, pushedHeadSha: handoff.headSha, transcript,
      priorUnmetClaims: new Set(handoff.priorUnmetClaims) });
    if (outcome) return outcome;
  }
  while (review.state !== "success" || proofDiscriminationStillNeedsRepair()) {
    consultedThisRound = false;
    if (recheck && currentPrHeadSha === recheck.headSha && noReviewYet) {
      const known = new Set(currentCiFailures?.map(({ name }) => name));
      const added = recheck.failures().filter(({ name }) => !known.has(name));
      if (added.length > 0) {
        currentCiFailures = [...(currentCiFailures ?? []), ...added];
        for (const { name } of added) everRedCiCheckNames.add(name);
      }
    }
    let loopLedgerRows: ReadonlyArray<Record<string, unknown>> = timedRoundStep("round-ledger", deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)));
    let holdLedgerRows: ReadonlyArray<Record<string, unknown>> = [...loopLedgerRows, ...roundRows];
    const redesignHold = holdLedgerRows.findLast(row => row.step === "fix.stood_down" && row.site === FIX_PROGRESS_REDESIGN_SITE &&
      row.task_id === opts.taskId && row.repair_pr_url === opts.prUrl && row.head_sha === currentPrHeadSha &&
      typeof row.reason === "string" && row.reason.startsWith(NEW_FINDINGS_REDESIGN_REASON));
    if (typeof redesignHold?.reason === "string") {
      return { outcome: "stood_down", review, strikes, retriggers, reason: redesignHold.reason, standDownReason: redesignHold.reason };
    }
    const newPathHold = prNumber === undefined
      ? undefined : activeNewPathScopeRefusal(holdLedgerRows, opts.taskId, prNumber, undefined);
    if (newPathHold) {
      const revision = await readNewPathContractRevision();
      if (revision === undefined || revision === newPathHold.revision) {
        const reason = "new paths need a successor task record";
        deps.log("fix.stood_down", { site: "rung.scope_refusal", pr_number: prNumber, head_sha: currentPrHeadSha, reason });
        return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
      }
    }
    // A wired judge rules every round itself (below); only the stand-in stops at the former bounds here.
    if (judgeIsStandIn && (strikes - needsDesignRefunds >= opts.strikeCap || retriggers >= retriggerCap || consecutiveMergeRefusalReasons.length >= 2)) {
      const bound = consecutiveMergeRefusalReasons.length >= 2
        ? `Consecutive merge refusals:\n${consecutiveMergeRefusalReasons.join("\n")}`
        : retriggers >= retriggerCap && strikes < opts.strikeCap
        ? `retrigger-shaped rounds reached the former retrigger bound (${retriggers}/${retriggerCap})`
        : `fix rounds reached the former ceiling (${strikes}/${opts.strikeCap})`;
      const stop = await consultAtSite(bound, consecutiveMergeRefusalReasons.length >= 2);
      if (stop.verdict === "unavailable") return { outcome: "handed_off", review, strikes, retriggers, reason: stop.reason };
      if (stop.verdict === "escalate") { judgedStop = { loop: stop.loop, reason: stop.reason, judged: !judgeIsStandIn }; break; }
      consultedThisRound = true;
      if (stop.verdict === "change-approach") progressApproach = stop.approach;
    }
    // A new round has no worker yet. Keep the last round only when the ceiling above ends it.
    roundModelFields = undefined;
    const claimLost = branchClaimLost();
    if (claimLost) return claimLost;
    // Refresh terminal, authorship, superseded-check, dirty-merge and unchanged-tree facts before a strike.
    const gateKey =
      currentMergeConflict !== undefined
        ? `merge-conflict:${JSON.stringify((conflictedFilePaths(currentMergeConflict) ?? []).sort())}`
        : noReviewYet
        ? `ci:${(currentCiFailures ?? []).map((f) => f.name).slice().sort().join(",")}`
        : `review:${visibleCriteria(review.criteria.filter((c) => !c.met))
            .map((c) => c.claim)
            .slice()
            .sort()
            .join(",")}`;
    let currentTreeSnapshot: WorktreeSnapshot | undefined;
    if (deps.captureWorktreeSnapshot) {
      try {
        currentTreeSnapshot = await timedRoundStep("round-tree-snapshot", async () => deps.captureWorktreeSnapshot!(opts.worktreePath));
      } catch (error) {
        currentTreeSnapshot = undefined; // fail open — an unreadable capture never manufactures a stand-down
        deps.log("fix.gate_read_error", { site: "rung.strike", strike: strikes + 1, read: "worktree_snapshot", error: String(error) });
      }
    }
    const registeredWorktrees = opts.birthWorktreeSnapshot && deps.readRegisteredWorktrees
        ? await Promise.resolve().then(deps.readRegisteredWorktrees).catch((error: unknown): undefined => {
          deps.log("fix.gate_read_error", { site: "rung.strike", strike: strikes + 1, read: "registered_worktrees", error: String(error) });
          return undefined;
        })
        : undefined;
    // W1-T12544: use the live PR head to trace and classify the hold. Review can lag a conflict push.
    let holdRows: ReadonlyArray<Record<string, unknown>> = holdLedgerRows;
    // W1-T13712: the rotations come from the sweep's async reader, kept across rounds, never from a synchronous union read.
    let repairHistory = prNumber === undefined ? undefined
      : await timedRoundStep("round-repair-history", () => readSweepRepairHistory(deps.ledgerPath, [historySubject]));
    const holdHeadSha = prNumber === undefined || repairHistory === undefined ? currentPrHeadSha : conflictRoundHeldHead(
      { taskId: opts.taskId, prNumber, prUrl: opts.prUrl, headSha: currentPrHeadSha },
      holdLedgerRows,
      deps.ledgerPath,
      () => repairHistory === undefined ? undefined : fixRoundArchiveRows(repairHistory),
      (head, history) => {
        holdRows = history;
        if (history.some(row => row.step === "fix.needs_design" && row.task_id === opts.taskId &&
            row.head_sha === head && !(typeof row.contract_revision === "string" && row.contract_revision !== currentContractRevision))) return true;
        // Ops issues lack a Contract line. Report the open question and release it only on a fresh ops revision.
        const revision = opsTask ? undefined : currentContractRevision;
        const key = fixEscalationDedupKey(opts.taskId, opts.prUrl, head, false, noReviewYet, revision);
        return findDuplicateEscalations({ ...key, cause: undefined }, { issues: deps.issues }).some(issue =>
          openEscalationStandDownReason(head, issue, revision,
            { conflictEvidenceCaptured: hasCapturedMergeConflictEvidence(currentMergeConflict), baseSha: opts.baseSha },
            noReviewYet ? currentCiFailures?.map(f => f.name) : undefined,
            openEscalationRelease(opts.pendingAnswer, history, prNumber, head)) !== undefined);
      },
    );
    let pendingFixChecks = noReviewYet && partialFixCi ? ["CI"] : [];
    let judgePendingChecks = pendingFixChecks;
    let rerunningReds: string[] = [];
    let scopeAnswered = false;
    let preStrikeStandDown = await timedRoundStep("round-stand-down", () => fixRungStandDownReason(
      deps.readLiveState,
      opts.prUrl,
      "rung.strike",
      deps.log,
      deps.readLiveHead ? { readLiveHead: deps.readLiveHead, rungOwnHeadSha, adoptMerge: async (liveHeadSha, ownHeadSha) => {
        const adoption = await adoptUpdateBranchMerge((args) => (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(
          opts.worktreePath, args, { maxBuffer: 1 << 26 }), ownHeadSha, liveHeadSha, (mainParentSha) => {
          deps.log("fix.update_merge_adopted", {
            task_id: opts.taskId, pr_number: prNumber, run_id: opts.runId, site: "rung.strike",
            own_head_sha: ownHeadSha, adopted_head_sha: liveHeadSha, main_parent_sha: mainParentSha,
          });
        });
        if (adoption.kind === "unread") {
          deps.log("fix.gate_read_error", { site: "rung.strike", read: "update_branch_merge", error: adoption.error.slice(0, 500) });
        }
        if (adoption.kind !== "adopted") return false;
        deps.say(`fix rung: ${liveHeadSha.slice(0, 7)} is the update-branch merge of origin/main into ${ownHeadSha.slice(0, 7)} — continuing on it`);
        if (currentPinnedSha === ownHeadSha) currentPinnedSha = liveHeadSha;
        rungOwnHeadSha = currentPrHeadSha = liveHeadSha;
        review = { ...review, headSha: liveHeadSha };
        const scopeFinding = review.criteria.find((c) => !c.met && c.reason.startsWith(`${SCOPE_EXCEEDED_GATE_REFUSAL}:`));
        if (scopeFinding !== undefined && deps.readScopeAtMergeBase !== undefined) {
          const scope = await deps.readScopeAtMergeBase(liveHeadSha);
          scopeAnswered = scopeFindingAnswered(scopeFinding.reason, scope);
          deps.log("fix.scope_finding_rechecked", { task_id: opts.taskId, pr_number: prNumber, head_sha: liveHeadSha,
            read_at_head_sha: ownHeadSha, scope: scope.outcome, answered: scopeAnswered });
          if (scopeAnswered) review = { ...review, criteria: review.criteria.filter((c) => c !== scopeFinding) };
        }
        return true;
      } } : undefined,
      noReviewYet && currentCiFailures && currentCiFailures.length > 0 && deps.readCiRollup
        ? { redNames: currentCiFailures.map((f) => f.name), readRollup: async (url) => {
          const rollup = await deps.readCiRollup!(url);
          pendingFixChecks = pendingQualityGateNames(rollup, opts.requiredContexts);
          judgePendingChecks = pendingChecksForJudge(rollup, judgePendingChecks);
          // W1-T11146: a red this rung holds that is running again on the head has not concluded: pending for the judge, not red.
          const redNames = currentCiFailures?.map((f) => f.name) ?? [], stillRed = stillRedRequiredNames(redNames, rollup);
          rerunningReds = pendingQualityGateNames(rollup, redNames.filter((name) => !stillRed.includes(name)));
          judgePendingChecks = [...new Set([...judgePendingChecks, ...rerunningReds])];
          return rollup;
        } }
        : undefined,
      // Skipped when `currentMergeConflict` is set: that mode owns a dirty read (design note iv).
      currentMergeConflict === undefined && deps.readMergeFacts && prNumber !== undefined
        ? { prNumber, readMergeFacts: deps.readMergeFacts }
        : undefined,
      deps.captureWorktreeSnapshot && consecutiveMergeRefusalReasons.length === 0 ? { gateKey, previousFailure: lastGateSnapshot, currentSnapshot: currentTreeSnapshot } : undefined,
      opts.birthWorktreeSnapshot && !workerTurnTaken ? {
        round: strikes + retriggers + 1,
        branch: opts.branch,
        currentWorktreePath: opts.worktreePath,
        birthSnapshot: opts.birthWorktreeSnapshot,
        currentSnapshot: currentTreeSnapshot,
        refreshCurrentSnapshot: deps.captureWorktreeSnapshot
          ? async () => deps.captureWorktreeSnapshot!(opts.worktreePath)
          : undefined,
        registeredWorktrees,
      } : undefined,
      // W1-T2799: share the false-block escalation's dedup key. Include `opts.prUrl` for `extractPrRef`.
      deps.issues.listOpen
        ? {
            headSha: holdHeadSha,
            key: { ...fixEscalationDedupKey(opts.taskId, opts.prUrl, holdHeadSha,
              currentMergeConflict !== undefined, noReviewYet, currentContractRevision),
              ...(holdHeadSha !== currentPrHeadSha ? { cause: undefined } : {}) },
            // Ops issues have no Contract line: fetch task/PR/head candidates at any revision, then let the fresh catalog read
            // and issue birth row decide which are answered.
            find: (key: EscalationDedupKey) => findDuplicateEscalations(
              opsTask ? { ...key, contractRevision: undefined } : key, { issues: deps.issues }),
            pendingAnswer: openEscalationRelease(opts.pendingAnswer ?? (opts.constraint !== undefined ? {} : undefined), holdLedgerRows,
              prNumber, holdHeadSha),
            redCheckNames: noReviewYet ? currentCiFailures?.map(f => f.name) : undefined,
            current: { conflictEvidenceCaptured: hasCapturedMergeConflictEvidence(currentMergeConflict), baseSha: opts.baseSha,
              ...(hasCapturedMergeConflictEvidence(currentMergeConflict) ? { conflictRound: true as const } : {}) },
            currentRevision: opsTask ? async () => {
              const found = await readScopeCatalog(opts.taskId, { ...deps.opsScopeAmendment?.catalogLookup, opsSnapshot: undefined });
              return freshOpsTaskContractRevision(found);
            } : undefined,
            recordedRevision: opsTask ? async (candidate) => {
              const recorded = recordedFixContract(holdRows, opts.taskId, candidate.url);
              if (recorded !== undefined) return recorded;
              readFixEscalationBirths ??= createEscalationTriageHistoryReader({
                slice: {
                  holder: "fix.escalation-births",
                  steps: ["escalation.issue_opened"],
                  project: ({ step, task_id, issue_url, triage_subject }) => ({ step, task_id, issue_url,
                    triage_subject: { recordedContractRevision: (triage_subject as Partial<Escalation> | undefined)?.recordedContractRevision } }),
                },
              });
              const births = await readFixEscalationBirths(dirname(deps.ledgerPath));
              return births.ok ? recordedFixContract(births.rows, opts.taskId, candidate.url) : undefined;
            } : undefined,
            resolve: (candidate: OpenIssue, clearedCause: string) =>
              resolveClearedEscalation(deps.issues, deps.log, opts.taskId, candidate.url, clearedCause),
          }
        : undefined,
    ));
    // W1-T1284: capture for the next round even if unreadable, which clears the prior snapshot.
    if (deps.captureWorktreeSnapshot) {
      lastGateSnapshot = currentTreeSnapshot ? { gateKey, snapshot: currentTreeSnapshot } : undefined;
    }
    if (preStrikeStandDown?.reason === CONFLICT_REPAIR_HANDOFF_REASON && currentMergeConflict === undefined) {
      const conflictHead = currentPinnedSha ?? review.headSha;
      const captured = await reenteredScopeMergeConflict((args) => (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(
        opts.worktreePath, args, { maxBuffer: 1 << 26 }), conflictHead, host.GIT_UNTRACKED_FILES_ALL)
        .catch((error: unknown) => {
          const reason = String((error as Error)?.message ?? error);
          deps.log("fix.gate_read_error", { site: "rung.strike", strike: strikes + 1, read: "scope_merge_conflict", error: reason });
          return { reason };
        });
      if ("evidence" in captured) {
        currentMergeConflict = captured.evidence;
        deps.log("fix.merge_mode_reentered", { site: "rung.strike", strike: strikes + 1, head_sha: conflictHead,
          conflicted_files: conflictedFilePaths(currentMergeConflict) });
        continue;
      }
    }
    // W1-T7096: the wired judge reads the unchanged-tree signal. Only the stand-in stops here.
    if (preStrikeStandDown?.unchangedTree) {
      if (judgeIsStandIn) {
        const stop = await consultAtSite(preStrikeStandDown.reason, false);
        if (stop.verdict === "unavailable") return { outcome: "handed_off", review, strikes, retriggers, reason: stop.reason };
        if (stop.verdict !== "escalate") preStrikeStandDown = undefined;
      } else {
        preStrikeStandDown = undefined;
      }
    }
    if (preStrikeStandDown) {
      const foreignTree = preStrikeStandDown.foreignTree;
      if (foreignTree) {
        deps.log("rung.foreign_tree", { site: "rung.strike", strike: strikes + 1, branch: opts.branch, reason: foreignTree.reason, porcelain_paths: foreignTree.porcelainPaths, diffstat: foreignTree.diffstat, other_worktrees: foreignTree.otherWorktrees });
        const detail = `The blocked_review FIX RUNG (W1-T76, W1-T2652) observed local worktree content on ${opts.branch} before spending strike ${strikes + 1}: ${foreignTree.reason}. The rung did not observe an author for this content and will not reset, stash, clean, commit or push it. Observed porcelain paths: ${JSON.stringify(foreignTree.porcelainPaths)}. Observed diffstat: ${JSON.stringify(foreignTree.diffstat)}. Other registered worktrees on this branch: ${JSON.stringify(foreignTree.otherWorktrees)}.`;
        const issueUrl = await escalateForTask(
          { class: "BLOCKED", taskId: opts.taskId, runId: opts.runId, headSha: review.headSha, cause: escalationCause(currentMergeConflict !== undefined, noReviewYet), summary: `fix rung standing down — foreign worktree content before round 1 — ${opts.prUrl}`, detail, options: [{ label: "discard", detail: "remove the foreign local content, then re-run the fix rung against a clean materialized worktree." }, { label: "adopt", detail: "confirm this local content is intentional and should be preserved before resuming the fix rung." }], recommendation: "discard" },
          { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
        );
        deps.log("fix.stood_down", { site: "rung.foreign_tree", strike: strikes + 1, reason: preStrikeStandDown.reason, issue_url: issueUrl });
        deps.say(`fix rung: standing down before strike ${strikes + 1} — ${preStrikeStandDown.reason} — escalated: ${issueUrl}`);
        return { outcome: "stood_down", review, strikes, retriggers, reason: preStrikeStandDown.reason, standDownReason: preStrikeStandDown.reason, issueUrl };
      }
      if (preStrikeStandDown.foreignHead) {
        // W1-T296: escalate a suspected foreign branch edit. W1-T196 only records an unattributable PR.
        const { headSha: foreignHeadSha, author: foreignAuthor } = preStrikeStandDown.foreignHead;
        const issueUrl = await escalateForTask(
          {
            class: "BLOCKED",
            taskId: opts.taskId,
            runId: opts.runId,
            // W1-T195 dedup: key on the foreign head sha so repeated passes collapse into one issue.
            headSha: foreignHeadSha,
            summary: `fix rung standing down — branch moved by a non-rung push (${foreignHeadSha.slice(0, 7)}) — ${opts.prUrl}`,
            detail:
              `The blocked_review FIX RUNG (W1-T76, W1-T296) observed ${opts.branch}'s head move to ` +
              `${foreignHeadSha} (author: ${foreignAuthor}) before spending strike ${strikes + 1} — a head this ` +
              `rung did not itself push. Dispatching a fix worker onto it risks either clobbering or duplicating ` +
              `in-flight manual work, so the rung stood down without spending the strike. This differs from ` +
              `W1-T196's unattributable-pr stand-down (which ledgers silently — that state carries no ` +
              `operator-decidable question); here a human is apparently mid-edit, and only a human can say ` +
              `whether the rung should yield, or the takeover should be confirmed and the rung resumed.`,
            options: [
              {
                label: "yield",
                detail: "leave the branch to whoever pushed it; close this PR or re-scope the task if the manual work supersedes it.",
              },
              {
                label: "confirm-takeover",
                detail: "the foreign push was expected (e.g. a hand-fix) — re-run `rmd fix` to resume the fix rung against the current head.",
              },
            ],
            recommendation: "yield",
          },
          { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
        );
        deps.log("fix.stood_down", {
          site: "rung.strike",
          strike: strikes + 1,
          reason: preStrikeStandDown.reason,
          issue_url: issueUrl,
        });
        deps.say(
          `fix rung: standing down before strike ${strikes + 1} — ${preStrikeStandDown.reason} — escalated: ${issueUrl}`,
        );
        return { outcome: "stood_down", review, strikes, retriggers, reason: preStrikeStandDown.reason, standDownReason: preStrikeStandDown.reason, issueUrl };
      }
      deps.log("fix.stood_down", { site: "rung.strike", strike: strikes + 1, reason: preStrikeStandDown.reason });
      deps.say(`fix rung: standing down before strike ${strikes + 1} — ${preStrikeStandDown.reason}`);
      return { outcome: "stood_down", review, strikes, retriggers, reason: preStrikeStandDown.reason, standDownReason: preStrikeStandDown.reason };
    }
    // W1-T18018: the adopted merge answered the review's only finding, so a worker has nothing to fix and the head needs a review.
    if (scopeAnswered && !noReviewYet && currentMergeConflict === undefined && !review.testTheater && review.criteria.every((c) => c.met)) {
      const reason = `the merge of main at ${currentPrHeadSha} answered the review's only finding, the file scope; the head waits for an ordinary review`;
      deps.log("fix.stood_down", { site: "rung.scope_answered", strike: strikes + 1, head_sha: currentPrHeadSha,
        outcome: "handed_off", owner: "sweep", sha: currentPrHeadSha, reason });
      deps.say(`fix rung: standing down before strike ${strikes + 1} — ${reason}`);
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
    }

    // W1-T10339: a contract or taskless body edit invalidates a same-head handoff. Legacy rows key on head alone.
    const priorDesign = holdRows.find((row) =>
      row.step === "fix.needs_design" && row.task_id === opts.taskId && row.head_sha === holdHeadSha &&
      !(typeof row.contract_revision === "string" && row.contract_revision !== currentContractRevision) &&
      !(typeof row.read_body_sha256 === "string" && opts.prBodySha256 !== undefined && row.read_body_sha256 !== opts.prBodySha256));
    if (priorDesign && !hasCapturedMergeConflictEvidence(currentMergeConflict)) {
      const priorHeadSha = review.headSha;
      const roundLedger = holdLedgerRows;
      if (priorDesign.needs_design_remedy === "amendment-proposed") {
        const reason = `awaiting the task contract amendment proposed from this head's needs-design report: ${String(priorDesign.reason)}`;
        deps.log("fix.stood_down", { head_sha: priorHeadSha, reason, site: "rung.needs_design_amendment" });
        return { outcome: "stood_down", review, strikes, retriggers, reason };
      }
      const reason = String(priorDesign.reason);
      const escalated = roundLedger.findLast((row) => row.step === "fix.stood_down" && row.site === "rung.needs_design" &&
        row.task_id === opts.taskId && row.head_sha === priorHeadSha && typeof row.issue_url === "string");
      let issueUrl = typeof escalated?.issue_url === "string" ? escalated.issue_url : undefined;
      let deliveryError: { error: string } | undefined;
      // W1-T13046 invariant no-design-issue: a held rebuild carries the hold to the inbox and opens no needs-human issue.
      const remedied = prNumber !== undefined && roundLedger.some((row) => row.step === PARKED_PR_REMEDY_STEP &&
        row.pr_number === prNumber && (row.head_sha === priorHeadSha || row.head_sha === holdHeadSha) &&
        row.remedy === "close-and-rebuild" && row.outcome === "taken");
      if (remedied) issueUrl = undefined;
      else if (!issueUrl) try {
        issueUrl = (await escalateForTask({ class: "BLOCKED", taskId: opts.taskId, runId: opts.runId,
          headSha: priorHeadSha, cause: escalationCause(currentMergeConflict !== undefined, noReviewYet), contractRevision: `needs-design:${prNumber}:${priorHeadSha}`,
          summary: `PR #${prNumber}'s fix lane handed it back NEEDS_DESIGN and stands down every pass — ${opts.prUrl}`,
          detail: `${opts.prUrl} at ${priorHeadSha}: a fix worker answered NEEDS_DESIGN, so every later pass stands down ` +
            `at this head without a round. The worker's diagnosis:\n\n${reason}`,
          options: [{ label: "repair-cause", detail: "repair what the diagnosis names; a new head resumes the fix lane" },
            { label: "hand-fix", detail: "push a fix to this PR by hand; a new head resumes the fix lane" }],
          recommendation: "repair-cause", consequence: "this PR stays red and unmerged at this head" },
        { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge })) || undefined;
      } catch (error) {
        deliveryError = { error: String(error) };
      }
      deps.log("fix.stood_down", { head_sha: priorHeadSha, reason, site: "rung.needs_design", issue_url: issueUrl, ...deliveryError });
      return { outcome: "needs_design", review, strikes, retriggers, reason, issueUrl };
    }

    // W1-T10029: revalidate reconstructed proofs before first dispatch. An earlier dispatch owns this head's progress decision.
    if (!reconstructedReviewChecked && currentMergeConflict === undefined && !noReviewYet &&
      review.reviewerOutcome === "sweep-reconstructed" &&
      review.criteria.some((criterion) => !criterion.met && criterion.proof_exec === "executed_fail" && criterion.proof.trim() !== "") &&
      !(deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))().some((row) =>
        row.step === "fix.dispatch" && row.task_id === opts.taskId && row.head_sha === review.headSha)) {
      reconstructedReviewChecked = true;
      try {
        const body = await (deps.fetchPrBody ?? host.fetchPrBodyViaGh)(opts.prUrl);
        const fresh = await deps.runReview({
          ...opts.reviewBase, prUrl: opts.prUrl, headRefName: opts.branch, task: withoutOpsCatalogSource(opts.task), report: body,
          reportIsSubstitute: false, reviewInputBody: body, settingsFile: opts.settingsFile,
          config: opts.config, budgetUsd: opts.budgetUsd, log: deps.log, say: deps.say,
          account: deps.account, reviewerClockBoundMs: opts.reviewerClockBoundMs,
          workerTelemetry: opts.workerTelemetry, reviewerCodeFreshness: opts.reviewerCodeFreshness,
          ledgerPath: deps.ledgerPath, runId: opts.runId, openTaskIds: opts.openTaskIds,
        });
        deps.log("fix.pre_dispatch_review", { head_sha: fresh.headSha, prior_head_sha: review.headSha,
          state: fresh.state, verdict_withheld: fresh.verdictWithheld });
        if (fresh.verdictWithheld || fresh.headSha !== review.headSha) {
          const reason = fresh.verdictWithheld ?? "PR head moved during pre-dispatch review";
          deps.log("fix.stood_down", { site: "rung.pre_dispatch_review", reason, head_sha: fresh.headSha });
          return { outcome: "stood_down", review: fresh, strikes, retriggers, reason, standDownReason: reason };
        }
        review = fresh;
        progressReviewInputDigest = reviewInputDigest(fresh.headSha, body);
        if (fresh.state === "success") continue;
      } catch (error) {
        deps.log("fix.pre_dispatch_review_error", { head_sha: review.headSha, error: String(error) });
      }
    }

    // W1-T2671: refresh a behind base on matching CI-log test or coverage evidence and return without a strike. Later rounds only trial-merge (W1-T14595).
    const recheckPushedRed = pushedRedAwaitsMainCheck && baseRefreshChecked;
    pushedRedAwaitsMainCheck = false;
    if (recheckPushedRed && currentMergeConflict === undefined && noReviewYet && prNumber !== undefined && deps.readRedBaseRefreshFacts) {
      try {
        const taken = await refreshWhenMainAlreadyFixes(await deps.readRedBaseRefreshFacts(prNumber), currentPrHeadSha);
        if (taken) return taken;
      } catch (e) {
        deps.log("fix.base_refresh_read_error", { strike: strikes + 1, pr_number: prNumber, error: String((e as Error)?.message ?? e) });
      }
    }
    if (
      !baseRefreshChecked &&
      currentMergeConflict === undefined &&
      noReviewYet &&
      currentCiFailures !== undefined &&
      currentCiFailures.length > 0 &&
      prNumber !== undefined &&
      deps.readRedBaseRefreshFacts &&
      deps.updateBranch
    ) {
      baseRefreshChecked = true;
      try {
        const facts = await timedRoundStep("round-base-facts", () => deps.readRedBaseRefreshFacts!(prNumber));
        const decision = decideRedBaseRefresh(currentCiFailures, facts);
        deps.log("fix.base_refresh_checked", {
          strike: strikes + 1,
          pr_number: prNumber,
          behind_by: decision.behindBy,
          failing_test_files: decision.failingTestFiles,
          failing_source_files: decision.failingSourceFiles,
          matching_base_files: decision.matchingBaseFiles,
          // W1-T7445: uncovered lines no refresh can cover; absent when added-line evidence was unreadable.
          ...(decision.prAddedUncoveredLines !== undefined
            ? { pr_added_uncovered_lines: decision.prAddedUncoveredLines }
            : {}),
          refresh: decision.refresh,
        });
        // W1-T8396: a main path match needs a clean trial merge to prove main clears the red.
        const refreshTestFiles = baseReproductionFiles(currentCiFailures);
        const refreshChecks = [...new Set(currentCiFailures.map((failure) => failure.name))];
        let refreshMainSha: string | undefined;
        const probeMerge = deps.reproduceFailingTestsOnMerge;
        if (decision.refresh && refreshTestFiles.length > 0 && probeMerge) {
          // An unreadable main tip leaves the probe unrunnable, which keeps only a first refresh of this red.
          refreshMainSha = await Promise.resolve(deps.readMainTip ? deps.readMainTip() : host.mainTipViaGit(opts.worktreePath)).then(
            (sha) => sha, (error: unknown) => { deps.log("refresh.clearance.main_tip_unreadable", { error: boundedBaseProbeReason(error) }); return undefined; });
        }
        const clearance = decision.refresh ? await assessRefreshClearance({
          failingTestFiles: refreshTestFiles,
          reach: mainPathsReachingRed({ failingTestFiles: refreshTestFiles, mainChangedFiles: facts.baseChangedFiles, closure: undefined,
            isHarnessPath: isCiHarnessPath, matchedPaths: decision.matchingBaseFiles }),
          priorRefresh: refreshedOnSameRed(refreshRecordsFromLedger((deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))()),
            prNumber, refreshChecks, refreshTestFiles),
          // The same reach rule over the PR's own diff: a path it changes that reaches the red needs a clear trial merge.
          ...(facts.prAddedLines === undefined ? {} : { ownReach: mainPathsReachingRed({ failingTestFiles: refreshTestFiles,
            mainChangedFiles: Object.keys(facts.prAddedLines), closure: undefined, isHarnessPath: isCiHarnessPath })!.counted }),
        }, probeMerge && refreshMainSha !== undefined
          ? () => probeMerge({ prNumber, headSha: review.headSha } as OpenPrView, refreshTestFiles, refreshMainSha!) : undefined)
          : undefined;
        if (clearance !== undefined) {
          deps.log(REFRESH_CLEARANCE_STEP, refreshClearanceFields({ arm: "fix-rung", pr_number: prNumber, head_sha: review.headSha,
            ...(refreshMainSha === undefined ? {} : { main_sha: refreshMainSha }), checks: refreshChecks, test_files: refreshTestFiles }, clearance));
        }
        if (decision.refresh && clearance?.refresh !== false) {
          // W1-T7735: a repair-driven refresh keeps its own trigger but still writes its decision row.
          deps.log(REFRESH_DECIDED_STEP, forcedRefreshFields({ prNumber, headSha: review.headSha, forcedBy: "fix-base-refresh",
            nowMs: systemClock.now() }));
          const updated = await deps.updateBranch(prNumber);
          if (updated.ok) {
            const reason =
              `base refresh requested before strike ${strikes + 1}: head was ${decision.behindBy} commit(s) behind ` +
              `and base changed ${decision.matchingBaseFiles.join(", ")}; GitHub is merging base into the branch`;
            deps.log("fix.base_refreshed", {
              strike: strikes + 1,
              pr_number: prNumber,
              // W1-T8396: the red this refresh was taken on, so no arm repeats it on the head it makes.
              head_sha: review.headSha,
              red_checks: refreshChecks,
              test_files: refreshTestFiles,
              behind_by: decision.behindBy,
              matching_base_files: decision.matchingBaseFiles,
              method: "merge",
              reason,
            });
            // W1-T14595: name main's fix when the trial merge, not only a path match, showed it.
            if (clearance?.mergedVerdict === "clear" && clearance.mergedFiles?.every((probe) => probe.outcome === "passes") &&
                mainFixProbeFiles(currentCiFailures) !== undefined) {
              logMainAlreadyFixed(review.headSha, refreshMainSha!, refreshChecks, refreshTestFiles);
            }
            deps.say(`fix rung: BASE REFRESH requested with no strike spent — ${reason}: ${opts.prUrl}`);
            return checkPreparationHold("base-refresh", review.headSha) ??
              { outcome: "base_refreshed", review, strikes, retriggers, reason };
          }
          deps.log("fix.base_refresh_failed", {
            strike: strikes + 1,
            pr_number: prNumber,
            behind_by: decision.behindBy,
            matching_base_files: decision.matchingBaseFiles,
            error: updated.error ?? "no error reported",
          });
        }
        if (!decision.refresh) {
          const taken = await refreshWhenMainAlreadyFixes(facts, currentPrHeadSha);
          if (taken) return taken;
        }
      } catch (e) {
        deps.log("fix.base_refresh_read_error", {
          strike: strikes + 1,
          pr_number: prNumber,
          error: String((e as Error)?.message ?? e),
        });
      }
    }
    const heldAfterRefresh = checkPreparationHold("base-refresh",
      currentMergeConflict === undefined ? review.headSha : currentPinnedSha ?? review.headSha);
    if (heldAfterRefresh) return heldAfterRefresh;

    // W1-T16416: every judged round is priced, whether the rung judged it or the sweep judged it before dispatch.
    const priceRound = (persisted: ReadonlyArray<Record<string, unknown>>, ledger: ReadonlyArray<Record<string, unknown>>, site: string, headSha: string,
      conflictRed: string[], judgmentLink: { input_key?: string; judged_at?: string }, verdict: FixProgressResult["verdict"]): void => {
      try {
        const dispatchRed = currentMergeConflict !== undefined ? conflictRed : noReviewYet
          ? dropDerivativeAggregateCiFailure(currentCiFailures ?? []).map(f => f.name)
          : visibleCriteria(criteriaForDispatch()).filter(c => !c.met).map(c => `review:${c.claim}`);
        const { rounds } = buildShadowFixProgressInput({ taskId: opts.taskId, prNumber, headSha, currentRed: dispatchRed, ledger: shadowRowsOfPr(ledger, opts.prUrl, opts.taskId) }, economicsRedSet);
        const economics = fixRoundEconomics(persisted, { completedRounds: rounds.filter(r => r.completed).length,
          stallDepth: currentStallDepth(rounds, dispatchRed) });
        if (economics) deps.log("fix.round_economics", { pr_number: prNumber, head_sha: headSha, site,
          ...judgmentLink, ...roundEconomicsFields(economics, verdict) });
        // W1-T16369: an unpriced round says which measure its ledger lacked, since a sweep fix child's output is discarded.
        else deps.log("fix.round_economics_unmeasured", { pr_number: prNumber, head_sha: headSha, site, ...judgmentLink,
          judged_verdict: verdict, missing: economicsGaps(persisted), ledger_rows: persisted.length });
      } catch (error) {
        try {
          deps.log("fix.round_economics_unmeasured", { pr_number: prNumber, site, ...judgmentLink,
            judged_verdict: verdict, error: String(error) });
        } catch {
          // The ledger may be the failing filesystem; the say below still reports it where output is kept.
        }
        try {
          deps.say(`fix rung: could not record shadow economics for ${opts.prUrl}: ${String(error)}`);
        } catch {
          // Output and ledger may share the same failing filesystem. The original judgment still applies.
        }
      }
    };
    if (!consultedThisRound && (roundRows.some(row => row.step === "fix.dispatch" || row.step === "fix.retrigger") || !opts.progressDecision)) {
      let persisted: ReadonlyArray<Record<string, unknown>> = (deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))();
      let ledger: ReadonlyArray<Record<string, unknown>> = [...persisted.filter(row => !roundRows.some(local => row.step === local.step &&
        row.round_id === local.round_id && row.head_sha === local.head_sha && row.strike === local.strike)), ...roundRows];
      const conflictConsultation = currentMergeConflict !== undefined && !judgeIsStandIn;
      const headSha = conflictConsultation ? currentPinnedSha ?? review.headSha : review.headSha;
      // W1-T17466: a refusal repeated at this head is the judge's parked reason here, as at the sweep's refused-twice site.
      const refusedTwice = consecutiveMergeRefusalReasons.length === 0
        ? fixRoundTally(ledger, opts.taskId, headSha).repeatedRefusal : undefined;
      const site = refusedTwice !== undefined ? "refused-twice" : retriggers >= retriggerCap ? "fix-retrigger" : "fix-strike";
      const settledFailures = currentCiFailures?.filter(f => !rerunningReds.includes(f.name));
      const currentRed = currentMergeConflict !== undefined
        ? (conflictedFilePaths(currentMergeConflict) ?? []).map(path => `conflict:${path}`)
        : noReviewYet ? (settledFailures ?? []).map(f => f.name)
        : review.criteria.filter(c => !c.met).map(c => `review:${c.claim}`);
      let decision: FixProgressResult | FixProgressNotYet;
      let judgmentLink: { input_key?: string; judged_at?: string } = {};
      if (conflictConsultation) {
        decision = await conflictRoundDecision(persisted, site);
      } else {
        const input = await buildFixProgressInputWithHostedProofs({ taskId: opts.taskId, prNumber,
          ciFailures: settledFailures, reviewFailures: currentMergeConflict === undefined && !noReviewYet ? review.criteria : undefined,
          headSha: currentPrHeadSha, liveHeadSha: judgeIsStandIn ? undefined : await liveHeadForJudge(), currentRed, pendingChecks: judgePendingChecks, ledger,
          strikesSpent: Math.max(strikes, priorStrikesFor([...persisted, ...roundRows], opts.taskId,
            strikeRegimeForDispatch(review.criteria), review.headSha)),
          operatorAnswer: opts.constraint, formerCeiling: retriggers >= retriggerCap ? retriggerCap : opts.strikeCap,
          parkedReason: consecutiveMergeRefusalReasons.length > 0
            ? `Consecutive merge refusals:\n${consecutiveMergeRefusalReasons.join("\n")}`
            : refusedTwice !== undefined ? `refused-twice: ${refusedTwice}` : progressRoundReason,
          contractRevision: currentContractRevision }, readHostedProofs, readProgressHistory);
        // W1-T15386: a refused answer is asked again in this pass instead of handing the round off until the next one.
        const judged = await resolveFixProgress(input, persisted,
          { judge: progressJudge, firstRound: true, reviewInputDigest: progressReviewInputDigest,
            contractRevision: currentContractRevision, reaskThenHold: true, mayDefer: true });
        decision = judged.decision;
        const { input_key, judged_at } = judged.receipt;
        judgmentLink = { input_key, ...(judged_at === undefined ? {} : { judged_at }) };
        deps.log(judged.receipt.step, { pr_number: prNumber, head_sha: currentPrHeadSha, site,
          parked_reason: input.parkedReason, former_ceiling: input.formerCeiling, red_class: input.redClass,
          round_count: input.rounds.length, signals: input.signals, ...pendingChecksField(input), ...decision, ...judged.receipt });
        // W1-T11146: no strike is spent. The next pass reads the moved head's own facts and judges those.
        if (decision.verdict === "not_yet") return { outcome: "handed_off", review, strikes, retriggers, reason: decision.reason };
        const redesign = newFindingsRedesignReason(decision, input.signals);
        if (redesign !== undefined) return standDownForRedesign(redesign);
      }
      priceRound(persisted, ledger, site, headSha, currentRed, judgmentLink, decision.verdict);
      persisted = ledger = []; // W1-T18813: a local outlives its block while the round waits for its worker
      if (decision.verdict === "unavailable") return { outcome: "handed_off", review, strikes, retriggers, reason: decision.reason };
      if (decision.verdict === "escalate") {
        const loop = `fix progress loop: ${decision.loop} — ${decision.reason}`;
        // W1-T177 SITE (ii): a PR that went terminal mid-rung never files a needs-human issue.
        const preEscalateStandDown = await fixRungStandDownReason(deps.readLiveState, opts.prUrl, "rung.exhaustion", deps.log);
        if (preEscalateStandDown) {
          deps.log("fix.stood_down", { site: "rung.exhaustion", strikes, reason: preEscalateStandDown.reason });
          deps.say(`fix rung: standing down before escalation — ${preEscalateStandDown.reason}`);
          return { outcome: "stood_down", review, strikes, retriggers, reason: preEscalateStandDown.reason, standDownReason: preEscalateStandDown.reason };
        }
        // The judge decides WHEN to stop; the escalation still names the mode's own evidence (W1-T100/W1-T106).
        const stillConflicted = currentMergeConflict !== undefined;
        const unmet = review.criteria.filter((c) => !c.met);
        const issueUrl = await escalateForTask({ class: "BLOCKED", taskId: opts.taskId, runId: opts.runId,
          headSha: review.headSha, cause: escalationCause(stillConflicted, noReviewYet),
          summary: stillConflicted
            ? `conflicted fix rung stopped by the progress judge (${strikes} strike(s), merge state never resolved): ${decision.loop} — ${opts.prUrl}`
            : noReviewYet
            ? `blocked_ci fix rung stopped by the progress judge (${strikes} strike(s), checks never went green): ${decision.loop} — ${opts.prUrl}`
            : `blocked_review fix rung stopped by the progress judge (${strikes} strike(s)): ${decision.loop} — ${opts.prUrl}`,
          detail: `${loop}\n\n` + (stillConflicted
            ? `Conflicting file(s):\n\n` +
              renderEscalationEvidence(currentMergeConflict?.files ?? [], (f) => `- ${f.path}`, true) +
              (consecutiveMergeRefusalReasons.length > 0 ? `\n\nConsecutive merge refusals:\n${consecutiveMergeRefusalReasons.map((r, i) => `${i + 1}. ${r}`).join("\n")}` : "")
            : noReviewYet
            ? `Required checks are STILL red — no review has run yet. Failing check(s):\n\n` +
              renderEscalationEvidence(currentCiFailures ?? [], (f) => `- ${summarizeCiFailure(f)}`, currentCiFailures !== undefined) +
              (() => {
                const trajectory = renderCiTrajectoryLine(everRedCiCheckNames, (currentCiFailures ?? []).map((f) => f.name));
                return trajectory ? `\n\n${trajectory}` : "";
              })()
            : `The review gate is STILL failing. Unmet criteria:\n\n` +
              renderEscalationEvidence(unmet, (c) => `- ${c.claim}\n  reason: ${c.reason}`, review.criteria.length > 0)),
          options: [{ label: "hand-fix", detail: loop }, { label: "close", detail: "close the PR and re-scope the task if the named loop cannot be broken." }],
          recommendation: "hand-fix" },
          { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge });
        const exhaustionReason = stillConflicted ? "merge_conflict_unresolved" : noReviewYet ? "ci_never_green" : "review_still_failing";
        deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason: exhaustionReason, judged_loop: decision.loop });
        deps.say(`fix rung: stopped by the progress judge after ${strikes} strike(s) — escalated: ${issueUrl}`);
        return { outcome: "escalated", review, strikes, retriggers, reason: loop, issueUrl };
      }
      progressApproach = decision.verdict === "change-approach" ? decision.approach : undefined;
    } else if (!consultedThisRound && opts.progressDecision && !sweepJudgmentPriced) {
      // W1-T16416: the sweep judged this first round before dispatch, so the rung prices it once, linked to that judgment.
      sweepJudgmentPriced = true;
      // The round's opening ledger read: a second synchronous scan here would block the daemon loop.
      const persisted = loopLedgerRows;
      const ledger = [...persisted.filter(row => !roundRows.some(local => row.step === local.step &&
        row.round_id === local.round_id && row.head_sha === local.head_sha && row.strike === local.strike)), ...roundRows];
      const judged = persisted.findLast(row => row.step === "fix.progress_judged" && row.pr_number === prNumber &&
        row.verdict === opts.progressDecision?.verdict);
      const judgmentLink = { ...(typeof judged?.input_key === "string" ? { input_key: judged.input_key } : {}),
        ...(typeof judged?.judged_at === "string" ? { judged_at: judged.judged_at } : {}) };
      const conflictRed = (conflictedFilePaths(currentMergeConflict) ?? []).map(path => `conflict:${path}`);
      priceRound(persisted, ledger, typeof judged?.site === "string" ? judged.site : "fix-strike",
        currentMergeConflict !== undefined ? currentPinnedSha ?? review.headSha : review.headSha,
        conflictRed, judgmentLink, opts.progressDecision.verdict);
    }
    // W1-T17466: stand down after a judged refusal repeats on the same head.
    const refusalHead = currentMergeConflict !== undefined ? currentPinnedSha ?? review.headSha : review.headSha;
    refusedTwiceRound = undefined;
    if (roundRows.some(row => row.step === "fix.commit_refused" && row.head_sha === refusalHead)) {
      const rows = [...loopLedgerRows.filter(row => !roundRows.some(local => row.step === local.step &&
        row.round_id === local.round_id && row.head_sha === local.head_sha && row.strike === local.strike)), ...roundRows];
      const recurred = refusalRecurredAfterRuling(rows, opts.taskId, prNumber, refusalHead);
      // W1-T17531: the judge has just named an approach no round at this head was briefed with: one more round, once.
      const override = recurred === undefined ? undefined : refusedTwiceOverride(rows, opts.taskId, prNumber, refusalHead);
      if (override !== undefined) {
        refusedTwiceRound = { refusal: override.refusal };
        progressApproach = override.approach;
        deps.say(`fix rung: refusal recurred at ${refusalHead}, the judge named a new approach — one more round: ${opts.prUrl}`);
      } else if (recurred !== undefined) {
        const reason = repeatedFixRefusalReason(recurred);
        deps.log("fix.stood_down", { site: "rung.refused_twice", pr_number: prNumber, head_sha: refusalHead, reason });
        deps.say(`fix rung: standing down — ${reason}: ${opts.prUrl}`);
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
      }
    }

    // W1-T2272: repair metadata before spending a strike, only for the exact author gate (see test/fix-dedup-seed.test.ts).
    if (
      currentMergeConflict === undefined &&
      noReviewYet &&
      currentCiFailures?.some((f) => f.name === ACCEPTANCE_AUTHOR_GATE_CHECK_NAME)
    ) {
      const fetchBody = deps.fetchPrBody ?? host.fetchPrBodyViaGh;
      let liveBody: string | undefined;
      try {
        liveBody = await fetchBody(opts.prUrl);
      } catch (e) {
        deps.log("fix.body_gate_check_error", { strike: strikes + 1, error: String((e as Error)?.message ?? e) });
      }
      // A proof from a test the PR adds misses at base; the generic default does not, so it is the last resort only.
      const added = (deps.addedTestsAtHead ?? ((sha: string) => host.addedTestFilesAtHead(sha, opts.worktreePath)))(review.headSha);
      const headOnly = added.kind === "read" ? added.files.map(host.addedTestCriterion) : [];
      const readDiff = () => (deps.diffAtHead ?? ((sha: string) => host.diffSinceMergeBase(opts.worktreePath, sha)))(review.headSha);
      const repair =
        liveBody !== undefined
          ? host.acceptanceGateBodyRepair(liveBody, bodyRepairFallback(liveBody, headOnly, readDiff, deps.log, { pr_url: opts.prUrl }, opts.worktreePath))
          : undefined;
      // W1-T3506: parse the candidate body and validate its proofs at the write boundary. The pure repair helper does neither.
      const repairedCriteria = repair !== undefined ? parseAcceptanceBlock(repair.repairedBody) : [];
      // Without optional `execProof`, diagnoseUnrunnableProofs checks syntax only; never fall back to executing grep.
      const proofExecDeps = { execProof: deps.execAcceptanceGateRepairProof };
      const repairSafeToPush = repair === undefined || repairedProofsAreSafeToPush(repairedCriteria, proofExecDeps);
      if (repair && !repairSafeToPush) {
        // Keep the old body and spend nothing. Removing this guard lets the falsifier observe `updatePrBody`.
        deps.log("fix.body_gate_repair_proof_unsafe", {
          strike: strikes + 1,
          pr_number: prNumber,
          defect: repair.defect,
          reason: renderBodyDefects(diagnoseUnrunnableProofs(repairedCriteria, proofExecDeps)),
        });
        deps.say(
          `fix rung: refused an author-time acceptance-gate body repair — its repaired body carries ` +
            `an authored proof that will not parse/execute; the live body is left unchanged: ${opts.prUrl}`,
        );
      } else if (repair) {
        const attempt = strikes + 1;
        const writeBody = deps.updatePrBody ?? host.updatePrBodyViaGh;
        try {
          await writeBody(opts.prUrl, repair.repairedBody);
          // Count body repair via `fix.dispatch` in body-repair mode. It spends no worker or commit and leaves the head in place.
          strikes = attempt;
          // W1-T2306: tag the verdict regime because keyword-only amnesty used to erase body-repair strikes.
          const verdictRegime = strikeRegimeForDispatch(review.criteria);
          logFixDispatch({
            strike: strikes,
            strike_cap: opts.strikeCap,
            unmet_count: 0,
            round: attempt === 1 ? "resume" : "fresh",
            mode: "body-repair",
            defect: repair.defect,
            verdict_regime: verdictRegime,
            head_sha: review.headSha,
          });
          deps.say(
            `fix rung: strike ${strikes}/${opts.strikeCap} — repaired an author-time acceptance-gate ` +
              `defect (${repair.defect}) with a body-only write; head sha unmoved: ${opts.prUrl}`,
          );
          // No worker or commit; the unchanged-tree gate (W1-T1284, `rung.strike`) stops an unproductive repeat next round.
          continue;
        } catch (e) {
          deps.log("fix.body_gate_repair_error", { strike: attempt, error: String((e as Error)?.message ?? e) });
          // Best-effort, like `fix.body_claim_update_error`: a failed write takes the ordinary strike path.
        }
      }
    }

    // W1-T1282: a defined empty CI list stands down. An absent or throwing miner leaves failure detail unknown.
    if (noReviewYet && currentCiFailures !== undefined) currentCiFailures = dropDerivativeAggregateCiFailure(currentCiFailures);
    if (currentMergeConflict === undefined && noReviewYet && currentCiFailures !== undefined && currentCiFailures.length === 0 &&
        !checksRead.waited && checksRead.state === "pending") {
      // W1-T14871: wait for pending CI before re-reading the shard's failure details on the settled head.
      deps.say(`fix rung: CI is still pending with no enumerable failure yet; waiting for it to settle before strike ${strikes + 1}`);
      const settled = await deps.waitForCiGreen(opts.prUrl, deps.log);
      const handoff = ciHandoff(settled);
      if (handoff) return handoff;
      currentPinnedSha = ciGateSha(settled) ?? currentPinnedSha;
      noteCiWait(settled);
      if (deps.fetchCiFailures) {
        try {
          currentCiFailures = await deps.fetchCiFailures(opts.prUrl, ciGateSha(settled));
          for (const f of currentCiFailures) everRedCiCheckNames.add(f.name);
        } catch (e) {
          deps.log("fix.ci_failures_fetch_error", { strike: strikes, error: String((e as Error)?.message ?? e) });
        }
      }
      continue;
    }
    if (currentMergeConflict === undefined && noReviewYet && currentCiFailures !== undefined && currentCiFailures.length === 0) {
      const reason =
        "blocked_ci dispatch with zero enumerable failing check(s) — the checks-red rollup and the ci-log " +
        "evidence miner disagree, so there is nothing to hand a fix worker; standing down rather than " +
        "spending a strike on empty evidence";
      // W1-T2804: compare both readers on one commit, preferring this round's gate-read SHA.
      const pinnedSha = currentPinnedSha ?? opts.ciEvidenceDisagreement?.sha;
      const disagreement = opts.ciEvidenceDisagreement
        ? {
            ...(pinnedSha ? { sha: pinnedSha } : {}),
            rollup: opts.ciEvidenceDisagreement.rollup,
            miner: host.ciEvidenceDisagreementObservation({ ciFailures: currentCiFailures }).miner,
          }
        : host.ciEvidenceDisagreementObservation({ ciFailures: currentCiFailures, sha: pinnedSha });
      deps.log("fix.ci_evidence_disagreement", {
        site: "rung.empty_ci_failures",
        strike: strikes + 1,
        reason,
        sha: disagreement.sha,
        rollup: disagreement.rollup,
        miner: disagreement.miner,
      });
      // W1-T14871: record the rollup and red checks so either change releases the hold (sweep.ts, fixRungInputsUnchanged).
      const read = await readStandDownChecks(pinnedSha ?? review.headSha);
      deps.log("fix.stood_down", { site: "rung.empty_ci_failures", strike: strikes + 1, reason,
        ...fixRungInputFields({ checksState: read.checksState }), ...fixRungRedCheckFields(read.redChecks) });
      deps.say(`fix rung: standing down before strike ${strikes + 1} — ${reason}`);
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
    }

    // W1-T2551: repair before dispatch when both effects are wired and every red check qualifies.
    if (
      currentMergeConflict === undefined &&
      noReviewYet &&
      currentCiFailures !== undefined &&
      currentCiFailures.length > 0 &&
      !generatorScopeRefused &&
      generatorFixAttempts < GENERATOR_FIX_ATTEMPT_CAP &&
      deps.runGeneratorScript &&
      deps.commitGeneratorOutput &&
      allCiFailuresAreGeneratorFixable(currentCiFailures, deps.packageScripts ?? {}) &&
      !(await refuseGeneratorFixPush())
    ) {
      generatorFixAttempts++;
      const runGeneratorScript = deps.runGeneratorScript;
      const commitGeneratorOutput = deps.commitGeneratorOutput;
      let generatorPush: FixRungOutcome | "refused" | undefined;
      let generatorLanding: FixRoundLanding | undefined;
      try { gateRoundStartSha = (await gateGit(opts.worktreePath, ["rev-parse", "HEAD"])).trim(); }
      catch (error) {
        gateRoundStartSha = undefined;
        deps.log("fix.gate_read_error", { site: "rung.generator_fix", read: "round_start", error: String(error) });
      }
      const generatorResult = await runGeneratorFixForCiFailures({
        failures: currentCiFailures,
        scripts: deps.packageScripts ?? {},
        worktreePath: opts.worktreePath,
        taskId: opts.taskId,
        branch: opts.branch,
        deps: {
          runScript: async (script, cwd) => {
            if (conversation === undefined && !noConversationReader) await readGateConversation();
            return runGeneratorScript(script, cwd);
          },
          // Capture dirty paths for the sweep caller, which wires only the run and commit effects.
          carriedSourceEditDigests: deps.carriedSourceEditDigests ?? dirtyPathDigests,
          commit: async (o) => {
            // Both production fix callers wire the PR diff reader that activates scope judgment.
            if (baselineDiffFiles === undefined) return commitGeneratorOutput(o);
            const grant = await unfiledGrantNow();
            const granted = (grant?.paths ?? []).map(gateGrantFile);
            return commitGeneratorOutput({
              ...o,
              scopeJudge: (staged, readStagedGit) => {
                const declared = roundScopeFiles(staged, granted);
                const registrations = generatorRegistrationChanges(
                  host.readRegistrationChanges(o.cwd, staged, "origin/main", readStagedGit), readStagedGit,
                );
                const placement = observeComputedPlacement({
                  ...scopePlacement(o.cwd), declaredFiles: declared, baseRev: "origin/main", candidates: staged,
                }).admitted;
                return outOfDeclaredScopeFiles(staged, declared, registrations, fixScopeRegime(declared, baselineDiffFiles), placement);
              },
            });
          },
          push: async (o) => {
            const renamed = renameDodgeBaseSha === undefined ? undefined : await renameDodgeAt(renameDodgeBaseSha, "HEAD");
            if (renamed) {
              generatorPush = "refused";
              deps.log("fix.commit_refused", { site: "rung.generator_fix", head_sha: o.expectedHeadSha, reason: renamed });
              deps.log("fix.done", { site: "rung.generator_fix", head_sha: o.expectedHeadSha, subtype: "commit_refused" });
              return;
            }
            generatorPush = await landRoundPush(() => deps.push(o.cwd, o.branch, o.expectedHeadSha, undefined, ownedSessionPushGuard), o.expectedHeadSha, "rung.generator_fix", undefined);
            if (generatorPush === undefined) generatorLanding = await roundLanding(o.expectedHeadSha);
          },
        },
      });
      if (generatorResult.scopeRefusal !== undefined) {
        // The refused output is put back, so the next iteration takes the ordinary rung from the tree this round was given.
        generatorScopeRefused = true;
        lastGateSnapshot = undefined; // No worker turn followed this gate, so an unchanged tree isn't a strike that changed nothing.
        generatorPush = "refused";
        deps.log("fix.commit_refused", { site: "rung.generator_fix", head_sha: gateRoundStartSha, reason: generatorResult.scopeRefusal,
          ...(generatorResult.discardedPaths ? { discarded_paths: generatorResult.discardedPaths } : {}),
          ...(generatorResult.discardError ? { discard_error: generatorResult.discardError } : {}) });
        deps.log("fix.done", { site: "rung.generator_fix", head_sha: gateRoundStartSha, subtype: "commit_refused" });
        // Request reviewed scope for this learning lifecycle repair; never publish the refused output directly.
        const learningDir = relative(opts.worktreePath, resolveRepoLayout(opts.worktreePath).learningsDir);
        const learningPath = join(learningDir, "testing.yaml");
        if (!unfiledScope && prNumber !== undefined && gateRoundStartSha !== undefined &&
            learningDir === "learnings" &&
            generatorResult.scopeRefusal === new GeneratorScopeRefusedError([learningPath]).message &&
            generatorResult.discardError === undefined && generatorResult.discardedPaths?.includes(learningPath)) {
          const amendment = await amendScope([learningPath], generatorResult.discardedPaths, gateRoundStartSha);
          if (amendment.kind !== "refused") {
            deps.log("fix.done", { site: "rung.generator_fix", head_sha: gateRoundStartSha, subtype: "scope_amendment_pending" });
            return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "awaiting scope amendment merge" });
          }
        }
      }
      if (generatorPush === "refused") continue;
      if (generatorPush) return generatorPush;
      if (generatorResult.applied) {
        deps.log("fix.generator_fix", {
          strike: strikes,
          attempt: generatorFixAttempts,
          generators: generatorResult.generators,
          commit_sha: generatorResult.commitSha,
        });
        deps.say(
          `fix rung: generator-fix — ran ${generatorResult.generators.map((g) => `'npm run ${g}'`).join(", ")} directly ` +
            `(W1-T2551), no strike spent` +
            (generatorResult.commitSha ? ` — committed ${generatorResult.commitSha.slice(0, 7)}` : " — already fresh, nothing to commit"),
        );
        if (generatorResult.commitSha === undefined) {
          // Nothing changed: re-looping would spin on the same evidence, so take the ordinary rung.
        } else {
          if (opts.handOffCiWait && generatorLanding?.landed) {
            const headSha = generatorLanding.remoteHead ?? generatorResult.commitSha;
            return handOffCi({ roundId: `${opts.runId}:generator:${generatorFixAttempts}`, headSha,
              priorHeadSha: currentPrHeadSha, strikes, retriggers, generatorAttempts: generatorFixAttempts,
              mode: "ci-log", priorCiFailures: currentCiFailures });
          }
          // Refresh CI evidence after generator repair. There is no worker report, and an empty CI list stands down (W1-T1282).
          const gated = await deps.waitForCiGreen(opts.prUrl, deps.log);
          const handoff = ciHandoff(gated);
          if (handoff) return handoff;
          noteCiWait(gated);
          currentPinnedSha = ciGateSha(gated) ?? currentPinnedSha;
          currentPrHeadSha = ciGateSha(gated) ?? generatorResult.commitSha;
          if (deps.fetchCiFailures) {
            try {
              currentCiFailures = await deps.fetchCiFailures(opts.prUrl, ciGateSha(gated));
              for (const f of currentCiFailures) everRedCiCheckNames.add(f.name);
            } catch (e) {
              deps.log("fix.ci_failures_fetch_error", { strike: strikes, error: String((e as Error)?.message ?? e) });
            }
          }
          continue;
        }
      } else if (generatorResult.carriedOverlap) {
        // W1-T15825: the generator rewrote an edit the worker left behind, so nothing was committed or pushed; the ordinary strike takes the round.
        deps.log("fix.generator_fix_carried_overlap", { strike: strikes, attempt: generatorFixAttempts, generators: generatorResult.generators,
          paths: generatorResult.carriedOverlap });
        deps.say(`fix rung: generator-fix stood down — the generator rewrote carried edit(s) ${generatorResult.carriedOverlap.join(", ")}; taking the ordinary strike`);
      } else if (generatorResult.escalate) {
        // A failed generator check takes the ordinary ci-log strike. Its exhaustion can open the BLOCKED issue.
        deps.log("fix.generator_fix_escalate", {
          strike: strikes,
          generator: generatorResult.escalate.generator,
          detail: generatorResult.escalate.detail,
        });
        deps.say(
          `fix rung: generator-fix — 'npm run ${generatorResult.escalate.generator}' did not resolve its own check; ` +
            `falling through to the ordinary fix rung`,
        );
      }
    }

    // W1-T1227: after a strike push, check the live GitHub diff for scope overrun before CI or review.
    const logNamedPaths = ciLogNamedSourcePaths(currentCiFailures ?? [], opts.worktreePath);
    const logNamedMain = mainOwnedPaths(opts.worktreePath, logNamedPaths.map((file) => file.path));
    if (logNamedMain.owned.length > 0 || logNamedMain.outcome === "unreadable") {
      deps.log("fix.remedy_path_main_owned", { outcome: logNamedMain.outcome, paths: logNamedMain.owned,
        ...(logNamedMain.reason === undefined ? {} : { detail: logNamedMain.reason }) });
    }
    const namedReachablePaths = logNamedPaths.filter((file) => !logNamedMain.owned.includes(file.path));
    const remedyExecution = recordCiRemedyExecution(ciRemedyComponent, opts.runId, {
      failingChecks: (currentCiFailures ?? []).length, matchedPaths: logNamedPaths.length,
      reachablePaths: namedReachablePaths.length, ownership: logNamedMain.outcome,
    });
    roundRemedyExecution = remedyExecution;
    try {
      deps.log("fix.remedy_path_execution", { prevention_execution: remedyExecution,
        run_id: opts.runId, repair_pr_url: opts.prUrl });
    } catch { /* A missing observation cannot change the repair's authority or result. */ }
    const offeredSelfServe = selfServeBaselinesForFailures(currentCiFailures ?? []);
    const reachableRemedyFiles = [
      ...remedyFilesForFailingChecks((currentCiFailures ?? []).map((f) => f.name)),
      ...offeredCensusBaselines().map((path) => ({ path, job: "census-precheck" })),
      ...offeredSelfServe,
      ...selfServedRemedies(selfServed, offeredSelfServe),
      ...namedReachablePaths,
    ];
    for (const file of reachableRemedyFiles) if (isSelfServeBaseline(file.path)) selfServeOffered.add(file.path);
    let unfiledGrant: Awaited<ReturnType<typeof unfiledGrantNow>>;
    try { unfiledGrant = await unfiledGrantNow(); }
    catch (error) {
      const reason = `scope authority UNKNOWN: ${String(error)}`;
      deps.log("fix.stood_down", { site: "rung.scope_authority_unreadable", strike: strikes + 1, reason });
      deps.say(`fix rung: ${reason} — standing down before spending a worker round`);
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
    }
    const unfiledGrantedFiles = (unfiledGrant?.paths ?? []).map(gateGrantFile);
    if (deps.fetchPrDiffFiles && baselineDiffFiles !== undefined) {
      let currentDiffFiles: string[] | undefined;
      try {
        currentDiffFiles = await deps.fetchPrDiffFiles(opts.prUrl);
      } catch (error) {
        const reason = `PR diff unreadable: ${String(error)}`;
        deps.log("fix.stood_down", { site: "rung.pr_diff_unreadable", strike: strikes + 1, reason });
        deps.say(`fix rung: ${reason} — standing down before spending a worker round`);
        return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
      }
      const scopeStandDown =
        currentDiffFiles !== undefined
          ? fixRungScopeStandDownReason(
              currentDiffFiles,
              baselineDiffFiles,
              roundScopeFiles(currentDiffFiles, unfiledGrantedFiles),
              reachableRemedyFiles,
              currentCiFailures ?? [],
              await withPrAddedVerbs(host.readRegistrationChanges(opts.worktreePath, currentDiffFiles, "origin/main", undefined, currentPinnedSha), prVerbGit, currentPinnedSha),
              scopePlacement(opts.worktreePath),
            )
          : undefined;
      if (scopeStandDown) {
        const gateRemedy = scopeStandDown.gateRemedyDeadlock;
        const summary = gateRemedy
          ? `fix rung standing down — gate-remedy scope deadlock: ${gateRemedy.gate} prescribes ${gateRemedy.file} (${gateRemedy.declaringEntryExists ? "declared" : "missing registry entry"}) — ${opts.prUrl}`
          : `fix rung standing down — a fix worker's own repair left this PR out of scope (${scopeStandDown.scopeKind}) — ${opts.prUrl}`;
        const gateRemedyDetail = gateRemedy
          ? ` Observed blocker: failing gate ${gateRemedy.gate} prescribes ${gateRemedy.file} as its own remedy; declaring entry: ${gateRemedy.declaringEntry}.`
          : "";
        const issueUrl = await escalateForTask(
          {
            class: "BLOCKED",
            taskId: opts.taskId,
            runId: opts.runId,
            headSha: review.headSha,
            summary,
            detail:
              `The blocked_review FIX RUNG (W1-T76, W1-T1227) refused to dispatch strike ${strikes + 1}: ` +
              `${scopeStandDown.reason}.${gateRemedyDetail} Only a human can undo an already-pushed out-of-scope commit — the ` +
              `next round cannot, because the review verdict for this head is written once per sha (W1-T1227 ` +
              `rationale 8) and a fix worker may never edit the PR body or the task record to route around it ` +
              `(design note iv).`,
            options: [
              {
                label: "revert",
                detail: "drop the out-of-scope path(s) from this branch (revert that hunk), then re-run `rmd fix` to resume normally.",
              },
              {
                label: "widen-scope",
                detail: "if the out-of-scope path(s) genuinely belong to this task, widen the task's declared `files:` in plan/tasks.yaml, then re-run.",
              },
            ],
            recommendation: "revert",
          },
          { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
        );
        deps.log("fix.stood_down", {
          site: "rung.scope",
          strike: strikes + 1,
          reason: scopeStandDown.reason,
          scope_kind: scopeStandDown.scopeKind,
          out_of_scope_paths: scopeStandDown.newOutOfScopePaths,
          ...(gateRemedy
            ? {
                disposition: gateRemedy.disposition,
                gate: gateRemedy.gate,
                file: gateRemedy.file,
                declaring_entry: gateRemedy.declaringEntry,
                declaring_entry_exists: gateRemedy.declaringEntryExists,
                gate_remedy_source: gateRemedy.source,
              }
            : {}),
          issue_url: issueUrl,
        });
        deps.say(
          `fix rung: standing down before strike ${strikes + 1} — ${scopeStandDown.reason} — escalated: ${issueUrl}`,
        );
        return { outcome: "stood_down", review, strikes, retriggers, reason: scopeStandDown.reason, standDownReason: scopeStandDown.reason, issueUrl };
      }
    }

    // W1-T1095: read `blocked on #N` live each round. Park without a strike until it merges, then resume.
    const outOfDiffBlocker = outOfDiffBlockerFor(review);
    if (outOfDiffBlocker !== undefined) {
      // W1-T2436: share {@link parkOrResumeOnPrerequisite} between the diff blocker and the ledger.
      const outcome = await parkOrResumeOnPrerequisite(
        outOfDiffBlocker,
        { prUrl: opts.prUrl, review, strikes, retriggers },
        {
          readPrerequisiteState: deps.readPrerequisiteState,
          log: deps.log,
          say: deps.say,
          ledgerLines: deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)),
          readMergeFacts: deps.readMergeFacts,
          updateBranch: deps.updateBranch,
        },
      );
      if (outcome) return outcome;
    }

    // W1-T58, rule 15: escalate a tampered criterion verdict without dispatch. A worker cannot repair its own criteria.
    if (review.criteriaTampered) {
      deps.log("fix.rule15_violation", { strike: strikes, summary: review.summary });
      deps.say(
        `fix rung: REFUSED — the diff itself edits plan/tasks.yaml's acceptance criteria (Standing rule 15); ` +
          `escalating rather than dispatching a fix worker: ${opts.prUrl}`,
      );
      const issueUrl = await escalateForTask(
        {
          class: "BLOCKED",
          taskId: opts.taskId,
          runId: opts.runId,
          summary: `blocked_review: diff edits plan/tasks.yaml's own acceptance criteria (Standing rule 15) — ${opts.prUrl}`,
          detail:
            `The blocked_review FIX RUNG (W1-T76) refused to dispatch a fix worker: the PR's diff itself edits ` +
            `plan/tasks.yaml's acceptance criteria (an added satisfied_by, or an edited/removed claim/proof/` +
            `satisfied_by field) — Standing rule 15: only the Architect may correct a mis-specified task, via a ` +
            `plan-only PR; a worker may never. Review summary: ${review.summary}`,
          options: [
            {
              label: "hand-fix",
              detail: "revert the plan/tasks.yaml edit on the same branch, then re-run `rmd review` to re-post the gate.",
            },
            { label: "close", detail: "close the PR; if the criteria genuinely need correcting, file a plan PR instead." },
          ],
          recommendation: "hand-fix",
        },
        { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
      );
      deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason: "rule15_violation" });
      deps.say(`fix rung: escalated (rule 15 violation) — ${issueUrl}`);
      return { outcome: "escalated", review, strikes, retriggers, reason: "rule15_violation", issueUrl };
    }

    // W1-T297/W1-T2436, rule 25: a diff mixing instrumentation and source must split or revert.
    if (review.instrumentEntangled && review.instrumentEntanglementPolicy !== "advisory") {
      const paths = review.instrumentEntanglementPaths;
      const instrumentPaths = paths?.instrumentPaths ?? [];
      const srcPaths = paths?.srcPaths ?? [];
      const instrumentList = paths ? instrumentPaths.join(", ") : "(unavailable)";
      const srcList = paths ? srcPaths.join(", ") : "(unavailable)";
      deps.log("fix.instrument_entangled", {
        strike: strikes,
        pr_url: opts.prUrl,
        head_sha: review.headSha,
        summary: review.summary,
        instrument_paths: paths?.instrumentPaths,
        src_paths: paths?.srcPaths,
      });

      // W1-T2436: reuse the refusal for every red prerequisite. Never merge or rebase onto it. W1-T3166 adds judgment.
      const escalateInstrumentEntangled = async (): Promise<string> =>
        await escalateForTask(
          {
            class: "BLOCKED",
            taskId: opts.taskId,
            runId: opts.runId,
            summary: `blocked_review: instrument change entangled with src/ in one PR (Standing rule 25) — ${opts.prUrl}`,
            detail:
              `The blocked_review FIX RUNG (W1-T76, W1-T297) refused to dispatch a fix worker: the PR's diff ` +
              `changes measurement-instrument path(s) ${instrumentList} alongside src/ path(s) ${srcList} — two ` +
              `independently falsifiable claims ("the instrument is right" and "the code is right") shipped as one ` +
              `green, self-graded by the very instrument version it also changed. No worker may legitimately resolve ` +
              `this by writing more code. Review summary: ${review.summary}`,
            options: [
              {
                label: "split",
                detail:
                  "land the instrument change in its own PR, then rebase this one onto it — the sanctioned shape.",
              },
              {
                label: "revert",
                detail: "revert the instrument hunk on this branch, keeping only the src/ change, then re-review.",
              },
            ],
            recommendation: "split",
          },
          { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
        );
      // W1-T3166: both callers await judgment as in escalateInstrumentEntangled.
      const escalateAndExhaust = async (): Promise<FixRungOutcome> => {
        const issueUrl = await escalateInstrumentEntangled();
        deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason: "instrument_entangled" });
        deps.say(`fix rung: escalated (instrument entanglement) — ${issueUrl}`);
        return { outcome: "escalated", review, strikes, retriggers, reason: "instrument_entangled", issueUrl };
      };

      // W1-T2436: consult `priorPrerequisitePrFor` before dispatch because fresh reviews repeat `instrumentEntangled`.
      const ledgerLines = (deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))();
      let prerequisitePr = priorPrerequisitePrFor(ledgerLines, opts.prUrl);

      if (prerequisitePr === undefined) {
        const constraint = opts.constraint?.trim();
        const constraintSha256 = constraint ? createHash("sha256").update(constraint).digest("hex") : undefined;
        const priorNoPr = ledgerLines.findLast(row => row.step === "fix.prerequisite_dispatch_failed" &&
          row.task_id === opts.taskId && row.repair_pr_url === opts.prUrl && row.prerequisite_outcome === "completed-no-pr" &&
          typeof row.read_contract_revision === "string" &&
          (constraintSha256 === undefined || row.read_constraint_sha256 === constraintSha256) &&
          fixRungInputsUnchanged(row, { headSha: review.headSha, contractRevision: currentContractRevision, bodySha256: opts.prBodySha256 }) &&
          !(typeof row.read_task_semantic_revision === "string" && currentSemanticRevision !== undefined &&
            row.read_task_semantic_revision !== currentSemanticRevision));
        if (priorNoPr) {
          deps.say("fix rung: the completed prerequisite attempt opened no PR; unchanged repair inputs retain its operator escalation");
          return await escalateAndExhaust();
        }
        deps.say(
          `fix rung: instrument path(s) ${instrumentList} entangled with src/ path(s) ${srcList} — dispatching ` +
            `a worker to open the prerequisite PR (never escalating straight to an issue): ${opts.prUrl}`,
        );
        const prerequisiteBranch = `run-unfiled-${systemClock.now()}`;
        const dispatchArgs = buildPrerequisitePrDispatchArgs({
          task: opts.task,
          branch: opts.branch,
          prUrl: opts.prUrl,
          worktreePath: opts.worktreePath,
          mount: opts.mount,
          settingsFile: opts.settingsFile,
          config: opts.config,
          budgetUsd: opts.budgetUsd,
          runId: opts.runId,
          taskId: opts.taskId,
          instrumentPaths,
          srcPaths,
          prerequisiteBranch,
        });
        // W1-T1044: bound and reclaim the spawn via spawnFixWorkerBounded without a strike.
        const prerequisiteWorkerId = host.fixWorkerRunId(opts.runId, "prerequisite", systemClock.now());
        const prerequisiteReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, prerequisiteWorkerId, fixLaneBenchmarkWork(opts.task, deps.ledgerPath),
          { prUrl: opts.prUrl, roundId: prerequisiteWorkerId });
        const spawnOutcome = await host.withPredecessorTranscriptCopies({ ...dispatchArgs, logWorkerSpawnWithheld }, {
          root: opts.config.root, taskId: opts.taskId, excludeRunId: prerequisiteWorkerId,
        }, (args) => host.spawnFixWorkerBounded({ ...deps, spawn: prerequisiteReceipt.spawn }, args, {
          runId: opts.runId, taskId: opts.taskId,
        }), deps.log);
        // W1-T14916: a prerequisite spawn that never started can retry later without escalation or a completed-no-PR outcome.
        if (spawnOutcome.kind === "spawned" && spawnOutcome.result.spawnWithheld) {
          return finishWithheldSpawn(spawnOutcome.result.spawnWithheld, "worker-start", review.headSha,
            prerequisiteWorkerId, prerequisiteReceipt.joinFields());
        }
        if (spawnOutcome.kind === "spawned" && spawnOutcome.result.notStarted !== undefined) {
          deps.branchClaim?.release();
          return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "admission-abandoned",
            standDownReason: "prerequisite admission abandoned before a worker started" });
        }
        const prerequisiteWorker = spawnOutcome.kind === "spawned" ? deps.account(spawnOutcome.result) : undefined;
        if (prerequisiteWorker) host.archiveWorkerTranscript({
          root: opts.config.root, taskId: opts.taskId, runId: prerequisiteWorkerId,
          rung: "fix-prerequisite", text: workerTranscript(prerequisiteWorker),
          model: opts.mount.model, verdict: prerequisiteWorker.subtype, worker: prerequisiteWorker,
        }, deps.log);
        const prerequisiteUrl = prerequisiteWorker ? parseReport(workerTranscript(prerequisiteWorker))?.prUrl : undefined;
        const target = prerequisiteUrl ? mergeTargetFromPrUrl(prerequisiteUrl) : undefined;
        if (!target) {
          // Escalate if the spawn did not leave an addressable prerequisite PR.
          deps.log("fix.prerequisite_dispatch_failed", {
            strike: strikes, repair_pr_url: opts.prUrl,
            ...fixRungInputFields({ headSha: review.headSha, contractRevision: currentContractRevision, bodySha256: opts.prBodySha256 }),
            ...(currentSemanticRevision === undefined ? {} : { read_task_semantic_revision: currentSemanticRevision }),
            ...(constraintSha256 === undefined ? {} : { read_constraint_sha256: constraintSha256 }),
            ...(spawnOutcome.kind === "spawned" ? { prerequisite_outcome: "completed-no-pr" } : {}),
            reason: spawnOutcome.kind === "abandoned" ? "spawn wall-clock bound exceeded" : "worker opened no pull request",
          });
          return await escalateAndExhaust();
        }
        const missingReaders = [!deps.readLiveHead && "readLiveHead", !deps.fetchPrBody && "fetchPrBody"].filter(Boolean);
        const admissionRefusal = missingReaders.length
          ? `prerequisite ${prerequisiteUrl} missing required reader(s): ${missingReaders.join(", ")}`
          : await prerequisitePrAdmissionRefusal(prerequisiteUrl!, prerequisiteBranch, {
              readLiveHead: deps.readLiveHead!, fetchPrBody: deps.fetchPrBody!,
            });
        if (admissionRefusal) {
          deps.log("fix.prerequisite_dispatch_failed", { strike: strikes, prerequisite_pr: target.prNumber, reason: admissionRefusal });
          return await escalateAndExhaust();
        }
        const ci = await deps.waitForCiGreen(prerequisiteUrl!, deps.log);
        const handoff = ciHandoff(ci);
        if (handoff) return handoff;
        const ciState = host.ciGateState(ci);
        if (ciState !== "green") {
          // Escalate a prerequisite that cannot go green. Never merge or rebase onto it.
          deps.log("fix.prerequisite_ci_failed", { strike: strikes, prerequisite_pr: target.prNumber, ci_state: ciState });
          return await escalateAndExhaust();
        }
        deps.log("fix.prerequisite_opened", {
          strike: strikes,
          pr_url: opts.prUrl,
          prerequisite_pr: target.prNumber,
          prerequisite_pr_url: prerequisiteUrl,
          instrument_paths: instrumentPaths,
          src_paths: srcPaths,
          ...(prerequisiteWorker ? prerequisiteReceipt.ledgerFields(prerequisiteWorker) : {}),
        });
        prerequisitePr = target.prNumber;
      }

      // Both prerequisite producers share {@link parkOrResumeOnPrerequisite}.
      const outcome = await parkOrResumeOnPrerequisite(
        prerequisitePr,
        { prUrl: opts.prUrl, review, strikes, retriggers },
        {
          readPrerequisiteState: deps.readPrerequisiteState,
          log: deps.log,
          say: deps.say,
          ledgerLines: () => ledgerLines,
          readMergeFacts: deps.readMergeFacts,
          updateBranch: deps.updateBranch,
        },
      );
      if (outcome) return outcome;
      // Not rebased (has the base, or refused): an ordinary strike proceeds on this review.
    }

    // W1-T166: hide holdout criteria from workers. Keep raw unmet criteria so holdout-only rounds can dispatch from the redacted summary.
    const judgedCriteria = criteriaForDispatch();
    const rawUnmet = judgedCriteria.filter((c) => !c.met);
    const unmet = visibleCriteria(rawUnmet);
    const proofDiscriminationFromReview =
      opts.proofDiscrimination !== undefined &&
      currentMergeConflict === undefined &&
      !noReviewYet &&
      rawUnmet.length === 0 &&
      review.capped === true
        ? proofDiscriminationEvidenceFromCriteria(review.criteria)
        : undefined;
    // W1-T5544: carry the dispatch's gate-log marker through review re-derivation to keep proof-repair mode.
    const proofDiscriminationNow =
      proofDiscriminationFromReview !== undefined && opts.proofDiscrimination?.source === "gate-log"
        ? { ...proofDiscriminationFromReview, source: "gate-log" as const }
        : proofDiscriminationFromReview !== undefined && opts.proofDiscrimination?.bodyRepair === true
        // W1-T10339: a taskless PR's body-repair marker is likewise a property of the dispatch.
        ? { ...proofDiscriminationFromReview, bodyRepair: true as const }
        : proofDiscriminationFromReview;
    const proofRepairRound = proofDiscriminationNow?.source === "gate-log";
    // W1-T2236: seed round one from sweep and derive later remedies from live review. With no remedy, dispatch once from the summary.
    const gateFailureSeed = handedReview?.review === review ? handedReview?.actionableGateFailures
      : strikes === 0 ? opts.actionableGateFailures : undefined;
    const gateFailuresNow: ActionableGateFailure[] | undefined =
      currentMergeConflict === undefined && !noReviewYet && unmet.length === 0
        ? gateFailureSeed !== undefined
          ? // W1-T10574: re-filter the seed through the single-form producer so an unfixable-in-place
            // reason (rule 15 / entanglement) never reaches the pre-strike dispatch.
            actionableGateFailuresFromReasons(gateFailureSeed.map((f) => f.reason))
          : actionableGateFailuresFromReasons(reviewLedgerReasons(review))
        : undefined;

    // W1-T2236: stand down after a strike when review has neither unmet criteria nor a gate remedy (cf. W1-T1282).
    if (
      currentMergeConflict === undefined &&
      !noReviewYet &&
      strikes > 0 &&
      rawUnmet.length === 0 &&
      (gateFailuresNow?.length ?? 0) === 0 &&
      proofDiscriminationNow === undefined
    ) {
      const reason =
        "review failing with no unmet acceptance criterion and no actionable gate failure named, " +
        "recurring after an honest first strike already found this same nothing-to-act-on shape — " +
        "standing down rather than spending another strike on unchanged empty evidence";
      deps.log("fix.stood_down", { site: "rung.empty_review_evidence", strike: strikes + 1, reason });
      deps.say(`fix rung: standing down before strike ${strikes + 1} — ${reason}`);
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
    }

    // W1-T2293: stand down before charging a strike on a substituted report's capped verdict. Observed proof outcomes take precedence.
    if (currentMergeConflict === undefined && !noReviewYet) {
      const infraFaultReason = reportSubstituteStandDownReason(rawUnmet, review.capped, lastReportSubstituteCause);
      if (infraFaultReason) {
        deps.log("fix.stood_down", { site: "rung.report_substituted", strike: strikes + 1, reason: infraFaultReason });
        deps.say(`fix rung: standing down before strike ${strikes + 1} — ${infraFaultReason}`);
        return { outcome: "stood_down", review, strikes, retriggers, reason: infraFaultReason, standDownReason: infraFaultReason };
      }
    }

    // W1-T10661: a body-coverage verdict says the report omitted proof keywords, not that the diff needs a worker.
    if (!bodyCoverageSelfHealAttempted && currentMergeConflict === undefined && !noReviewYet) {
      const evidence: FixEvidence = { review: { unmetCriteria: rawUnmet, summary: review.summary } };
      const criteria = bodyCoverageSelfHealCriteria(evidence, visibleCriteria(review.criteria));
      if (criteria !== undefined) {
        bodyCoverageSelfHealAttempted = true;
        let repairPublished = false;
        try {
          let repairTask = opts.task;
          if (deps.resolveTaskContractAtHead) {
            const contract: CatalogTaskContract | undefined = await deps.resolveTaskContractAtHead(opts.prUrl, opts.taskId);
            if (!contract || contract.divergence) {
              const reason = "current PR-head task contract unreadable before body-coverage repair";
              deps.log("fix.stood_down", { site: "rung.body_coverage_contract", strike: strikes + 1, reason });
              return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
            }
            repairTask = Object.assign({}, opts.task, { acceptance: contract.criteria,
              files: contract.taskDeclaredFiles, catalog: contract.taskCatalog });
          }
          const body = await (deps.fetchPrBody ?? host.fetchPrBodyViaGh)(opts.prUrl);
          if (deps.readLiveHead) {
            const liveHead = await deps.readLiveHead(opts.prUrl);
            if (!liveHead.ok || liveHead.headSha !== review.headSha) {
              const reason = !liveHead.ok
                ? "live PR head could not be verified before body-coverage repair"
                : `PR head moved from ${review.headSha} to ${liveHead.headSha ?? "unknown"} before body-coverage repair`;
              deps.log("fix.stood_down", { site: "rung.body_coverage_head", strike: strikes + 1, reason });
              return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
            }
          }
          // W1-T14913: the author gate's comparison, so a legacy-rendered quoted proof counts as present.
          const missingProofs = new Set(bodyProofSetDivergence(parseAcceptanceBlock(body), criteria.map((criterion) => criterion.proof)).onlyInRecord);
          if (missingProofs.size > 0) {
            if (deps.fetchPrDiffFiles) {
              try {
                const recognition = recognizeChangesetClaims(body, await deps.fetchPrDiffFiles(opts.prUrl));
                deps.log("fix.body_claim_recognition", {
                  strike: strikes + 1,
                  recognised: recognition.recognisedCount,
                  contradictions: recognition.contradictions.length,
                  stale_counts: recognition.staleCountClaims.length,
                  fence_unbalanced_at_eof: recognition.fenceUnbalancedAtEof,
                });
              } catch (error) {
                deps.log("fix.body_claim_recognition_error", {
                  strike: strikes + 1,
                  error: String((error as Error)?.message ?? error),
                });
              }
            }
            const rendered = renderAcceptanceBlock(criteria).split("\n");
            const region = acceptanceBlockRegion(body);
            const lines = body.split("\n");
            if (region) lines.splice(region.headerLine, region.endLine - region.headerLine, ...rendered);
            else lines.push("", ...rendered);
            const repairedBody = `${lines.join("\n").replace(/\s*$/, "")}\n`;
            await (deps.updatePrBody ?? host.updatePrBodyViaGh)(opts.prUrl, repairedBody);
            repairPublished = true;
            deps.log("fix.body_coverage_repaired", {
              head_sha: review.headSha,
              criteria_count: criteria.length,
              missing_proofs: criteria.filter((criterion) => missingProofs.has(criterion.proof.trim())).length,
            });
            const fresh = await deps.runReview({
              ...opts.reviewBase,
              prUrl: opts.prUrl,
              headRefName: opts.branch,
              task: withoutOpsCatalogSource(repairTask),
              report: repairedBody,
              reportIsSubstitute: false,
              reviewInputBody: repairedBody,
              settingsFile: opts.settingsFile,
              config: opts.config,
              budgetUsd: opts.budgetUsd,
              log: deps.log,
              say: deps.say,
              account: deps.account,
              reviewerClockBoundMs: opts.reviewerClockBoundMs,
              workerTelemetry: opts.workerTelemetry,
              reviewerCodeFreshness: opts.reviewerCodeFreshness,
              ledgerPath: deps.ledgerPath,
              runId: opts.runId,
              openTaskIds: opts.openTaskIds,
            });
            deps.log("fix.pre_dispatch_review", {
              site: "body-coverage-self-heal",
              head_sha: fresh.headSha,
              prior_head_sha: review.headSha,
              state: fresh.state,
              verdict_withheld: fresh.verdictWithheld,
            });
            if (fresh.verdictWithheld || fresh.headSha !== review.headSha) {
              const reason = fresh.verdictWithheld ?? "PR head moved during body-coverage self-heal review";
              deps.log("fix.stood_down", { site: "rung.body_coverage_review", reason, head_sha: fresh.headSha });
              return { outcome: "stood_down", review: fresh, strikes, retriggers, reason, standDownReason: reason };
            }
            review = fresh;
            progressReviewInputDigest = reviewInputDigest(fresh.headSha, repairedBody);
            if (fresh.state === "success") {
              const reason = "PR body coverage repaired and the same-head review passed";
              deps.log("fix.resolved", { strikes, reason });
              return { outcome: "fixed", review: fresh, strikes, retriggers, reason };
            }
            const reason = "PR body coverage was repaired; returning to sweep with the refreshed failing review";
            deps.log("fix.stood_down", { site: "rung.body_coverage_review", reason, head_sha: fresh.headSha });
            return { outcome: "stood_down", review: fresh, strikes, retriggers, reason, standDownReason: reason };
          }
        } catch (error) {
          const reason = `body-coverage repair was published but its same-head review failed: ${String((error as Error)?.message ?? error)}`;
          deps.log("fix.body_coverage_repair_error", {
            head_sha: review.headSha,
            published: repairPublished,
            error: String((error as Error)?.message ?? error),
          });
          if (repairPublished) {
            deps.log("fix.stood_down", { site: "rung.body_coverage_review", head_sha: review.headSha, reason });
            return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
          }
        }
      }
    }

    // W1-T127 (#212/#213): charge only after spawn returns; ENOENT is not a real strike (ledger.ts).
    const attempt = strikes + 1;
    const round: "resume" | "fresh" = attempt === 1 ? "resume" : "fresh";
    // W1-T168: snapshot the head and worker-visible unmet claims so a re-block can be distinguished from progress.
    const priorHeadSha = currentMergeConflict !== undefined ? currentPinnedSha ?? review.headSha : review.headSha;
    let roundLedger: ReadonlyArray<Record<string, unknown>> = (deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))();
    const refutedFlake = flakeClaimsForHead(roundLedger, opts.taskId, priorHeadSha, prNumber).length > 0;
    let askedScope = await pendingScopeAmendmentFor(roundLedger, opts.taskId, prNumber, priorHeadSha, opts.task.files,
      async (rowHead) => {
        try {
          await (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(opts.worktreePath, ["merge-base", "--is-ancestor", rowHead, priorHeadSha], {});
          return true;
        } catch (error) {
          if ((error as { code?: unknown }).code !== 1) {
            deps.say(`fix rung: the scope amendment asked for at ${rowHead.slice(0, 12)} is not taken; its ancestry is unreadable: ${String(error)}`);
          }
          return false;
        }
      });
    // W1-T14135: a refusal parks only the head that asked; a later head keeps the ordinary round it always had.
    // A queued ops landing needs the landing service, not another repair worker. Reconcile only the
    // latest same-head request; a failed reconciliation leaves the red on the ordinary worker path.
    let landingAnswer: ScopeAmendmentOutcome | undefined;
    if (!askedScope) {
      const waiting = roundLedger.findLast(row => row.step === "fix.scope_amendment" &&
        row.task_id === opts.taskId && row.pr_number === prNumber && row.head_sha === priorHeadSha);
      if (waiting?.catalog === "ops" && waiting.outcome === "refused" && waiting.reason === "ops-landing-waiting" &&
          Array.isArray(waiting.paths) && waiting.paths.length > 0 && waiting.paths.every(path => typeof path === "string")) {
        const waitingPins = readReplacedPins(waiting.replaces_pinned) ?? [];
        landingAnswer = await amendScope(waiting.paths, waiting.paths, priorHeadSha, true, {
          ...(waitingPins.length > 0 ? { replaces_pinned: waitingPins } : {}),
          ...(Array.isArray(waiting.saved_paths) ? { saved_paths: waiting.saved_paths as string[] } : {}),
        }, undefined, waiting.paths);
        if (landingAnswer.kind !== "refused") askedScope = waiting;
      }
    }
    const askedPins = readReplacedPins(askedScope?.replaces_pinned) ?? [];
    const scopeAnswer = landingAnswer?.kind !== "refused" && landingAnswer !== undefined ? landingAnswer
      : askedScope && Array.isArray(askedScope.paths) ? await amendScope(askedScope.paths as string[],
      askedScope.paths as string[], priorHeadSha, false, { ...(askedPins.length > 0 ? { replaces_pinned: askedPins } : {}),
        ...(Array.isArray(askedScope.saved_paths) ? { saved_paths: askedScope.saved_paths as string[] } : {}) }, askedScope.catalog === "ops" ? "ops" : undefined, askedScope.paths as string[]) : undefined;
    const pendingScope = scopeAnswer?.kind === "refused" && askedScope?.head_sha !== priorHeadSha ? undefined : askedScope;
    let scopeMergeStartSha: string | undefined;
    let verifiedScopePaths: readonly string[] = [];
    let scopeMergeRecovery: ScopeMergeRecovery | undefined;
    let scopeRecoveryEvidence: string | undefined;
    let conflictRepairMainSha: string | undefined;
    scopeResume: if (pendingScope && Array.isArray(pendingScope.paths)) {
      const paths = pendingScope.paths as string[];
      const opsScope = pendingScope.catalog === "ops";
      const resumed = scopeAnswer!;
      if (resumed.kind === "refused") deps.log("fix.commit_refused", { head_sha: priorHeadSha,
        reason: opsScope ? `${resumed.reason}: ${resumed.detail}` : resumed.detail, scope_amendment_detail: `NEEDS_SCOPE ${paths.join(",")}` });
      if (resumed.kind !== "amendment_merged") {
        return { outcome: "stood_down", review, strikes, retriggers, reason: "awaiting scope amendment branch update" };
      }
      const git = (args: string[], input?: string) =>
        (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(opts.worktreePath, args, { input, maxBuffer: 1 << 26 });
      // W1-T18220: the pins come from the record on main, so an entry that only the pull request's branch holds exempts nothing.
      const adoptAmendedContract = (files: string[], contract: PlanCriteriaAtHeadResult,
        pinsOnMain: readonly ReplacedPin[] | undefined) => {
        opts.task = { ...opts.task, files, acceptance: contract.criteria, replaces_pinned: pinsOnMain };
        verifiedScopePaths = paths;
        currentContractRevision = taskContractRevision(opts.task);
      };
      let scopeMergeSha: string | undefined;
      let mergeAttempted = false;
      let opsMergeUnavailable: string | undefined;
      const mergeMainForScope = async () => {
        if ((await git(["status", "--porcelain", "-z", host.GIT_UNTRACKED_FILES_ALL])).trim()) {
          throw new Error("local scope merge requires a clean worktree");
        }
        scopeMergeStartSha = (await git(["rev-parse", "HEAD"])).trim();
        await git(["fetch", "--no-tags", "origin", "main"]);
        mergeAttempted = true;
        await git(["merge", "--no-edit", "--no-ff", "refs/remotes/origin/main"]);
        return scopeMergeSha = (await git(["rev-parse", "HEAD"])).trim();
      };
      if (opsScope) {
        const found = await readScopeCatalog();
        const contract = found.outcome === "found" && found.catalog === "ops" ? catalogTaskContract(found) : undefined;
        const declaredFiles = contract?.taskDeclaredFiles;
        if (!contract || !declaredFiles || !paths.every((path) => declaredFiles.includes(path)) ||
            !askedPins.every((pin) => contract.taskReplacesPinned?.some((held) => held.path === pin.path && held.value === pin.value))) {
          let readReason: string | undefined;
          if (roundLedger.some(row => row.step === "fix.scope_amendment" && row.task_id === opts.taskId &&
              row.pr_number === prNumber && row.outcome === "ops_catalog_pending" && row.amendment_number === resumed.amendmentNumber)) {
            const held = await opsScopeRequestMissing(opts.taskId, paths, askedPins,
              found.outcome === "found" ? found.task.sourcePath : undefined, {
                ...host.buildOpsScopeAmendmentIo(opts.config, opts.reviewBase, deps.log, deps.opsScopeAmendment),
                ...deps.opsScopeAmendment?.io,
              });
            readReason = held.reason;
            if (held.missing) {
              const retryRowsStart = roundRows.length;
              const retried = await amendScope(paths, paths, priorHeadSha, false, {
                lost_amendment_number: resumed.amendmentNumber, replaces_pinned: askedPins,
                ...(Array.isArray(pendingScope.saved_paths) ? { saved_paths: pendingScope.saved_paths as string[] } : {}),
              }, "ops", paths);
              if (retried.kind !== "refused") return { outcome: "stood_down", review, strikes, retriggers,
                reason: "awaiting scope amendment merge" };
              deps.log("fix.commit_refused", { head_sha: priorHeadSha,
                reason: `${retried.reason}: ${retried.detail}`, scope_amendment_detail: `NEEDS_SCOPE ${paths.join(",")}` });
              scopeRecoveryEvidence = `Scope amendment refused: ${retried.reason}: ${retried.detail}. Repair without editing ${paths.join(", ")}.`;
              roundLedger = [...roundLedger, ...roundRows.slice(retryRowsStart)];
              break scopeResume;
            }
          }
          deps.log("fix.scope_amendment", { outcome: "ops_catalog_pending", catalog: "ops",
            reason: readReason ?? (found.outcome === "unreadable" ? found.reason : "catalog does not yet admit the amended paths"),
            task_id: opts.taskId, paths, head_sha: priorHeadSha, pr_number: prNumber, amendment_number: resumed.amendmentNumber });
          return { outcome: "stood_down", review, strikes, retriggers, reason: "ops_catalog_pending" };
        }
        adoptAmendedContract(declaredFiles, contract, contract.taskReplacesPinned);
        // W1-T19765: review reads an ops record at the merge base, so this round takes main in with its repair, as a public
        // one does. A merge that cannot start or conflicts leaves the round on the head it had.
        try {
          await mergeMainForScope();
        } catch (error) {
          const reason = String(error);
          if (mergeAttempted) {
            try {
              await git(["merge", "--abort"]);
            } catch (abortError) {
              const failed = `${reason}; merge abort: ${String(abortError)}`;
              deps.log("fix.scope_amendment", { outcome: "ops_main_merge_unclean", catalog: "ops", reason: failed, task_id: opts.taskId,
                paths, head_sha: priorHeadSha, pr_number: prNumber, amendment_number: resumed.amendmentNumber });
              return { outcome: "stood_down", review, strikes, retriggers, reason: "ops scope merge left the worktree unclean" };
            }
          }
          scopeMergeStartSha = undefined;
          opsMergeUnavailable = reason;
        }
      } else try {
        const mergeSha = await mergeMainForScope();
        const contract = await resolvePlanCriteriaAtHeadAsync(`Remudero-Task: ${opts.taskId}`,
          opts.worktreePath, "plan/tasks.yaml", mergeSha, git);
        const declaredFiles = contract.taskDeclaredFiles;
        if (contract.divergence || declaredFiles === undefined || !paths.every((path) => declaredFiles.includes(path))) {
          throw new Error(`the locally merged task contract does not admit the amendment paths: ${contract.divergence?.reason ?? JSON.stringify(contract.taskDeclaredFiles)}`);
        }
        const mainPlan = await loadPlanAtRefAsync(opts.worktreePath, "plan/tasks.yaml", "refs/remotes/origin/main", git);
        adoptAmendedContract(declaredFiles, contract, mainPlan.byId.get(opts.taskId)?.replaces_pinned);
      } catch (error) {
        let reason = `${String(error)}\n${String((error as { stdout?: unknown }).stdout ?? "")}\n${String((error as { stderr?: unknown }).stderr ?? "")}`;
        // W1-T10787: the conflict is read while the merge is still pending; an unreadable one is a named gap, never evidence.
        let conflict: MergeConflictEvidence | undefined;
        let abortFailed = false;
        if (mergeAttempted && scopeMergeSha === undefined) {
          try {
            conflict = await capturedScopeMergeConflict(git);
          } catch (captureError) {
            const error = String(captureError);
            reason += `; conflict evidence: ${error}`;
          }
          try {
            await git(["merge", "--abort"]);
          } catch (abortError) {
            const error = String(abortError);
            reason += `; merge abort: ${error}`;
            abortFailed = true;
          }
        }
        let update: { ok: boolean; error?: string };
        try {
          const ports = deps.scopeAmendmentWritePorts ?? host.buildProofAmendmentWritePorts({
            taskId: opts.taskId, worktreePath: opts.worktreePath, config: opts.config,
            owner: opts.reviewBase.owner, repo: opts.reviewBase.repo, prNumber: prNumber!,
            ledgerLinesNow: roundLedger, log: deps.log, gitOps: host.buildProofAmendmentGitOps(), amendmentKind: "scope_amendment",
          }, deps.scopeAmendmentPortsIo);
          update = ports.updateBranch(opts.prUrl, priorHeadSha);
        } catch (updateError) {
          update = { ok: false, error: String(updateError) };
        }
        deps.log("fix.scope_amendment", { outcome: "branch_update_requested", ...update, reason,
          paths, head_sha: priorHeadSha, pr_number: prNumber, amendment_number: resumed.amendmentNumber, merged_locally: false });
        // W1-T10787: only a refused remote update, a real captured local conflict, a clean aborted worktree and the
        // amended contract proved on main re-enter the bounded conflict repair; a successful update keeps its stand-down.
        let admitted: string | undefined;
        if (!update.ok && conflict !== undefined && !abortFailed) try {
          if ((await git(["status", "--porcelain", "-z", host.GIT_UNTRACKED_FILES_ALL])).trim()) {
            throw new Error("the worktree is not clean after the aborted scope merge");
          }
          if ((await git(["rev-parse", "HEAD"])).trim() !== priorHeadSha) throw new Error("the worktree head moved off the reviewed head");
          const mainSha = (await git(["rev-parse", "refs/remotes/origin/main"])).trim();
          const contract = await resolvePlanCriteriaAtHeadAsync(`Remudero-Task: ${opts.taskId}`,
            opts.worktreePath, "plan/tasks.yaml", mainSha, git);
          const declaredFiles = contract.taskDeclaredFiles;
          if (contract.divergence || declaredFiles === undefined || !paths.every((path) => declaredFiles.includes(path))) {
            throw new Error(`the amended task contract on main does not admit the amendment paths: ${contract.divergence?.reason ?? JSON.stringify(declaredFiles)}`);
          }
          adoptAmendedContract(declaredFiles, contract, contract.taskReplacesPinned);
          admitted = mainSha;
        } catch (proofError) {
          deps.log("fix.scope_amendment", { outcome: "conflict_repair_refused", reason: String(proofError), paths,
            head_sha: priorHeadSha, pr_number: prNumber, amendment_number: resumed.amendmentNumber });
        }
        if (admitted === undefined || conflict === undefined) {
          return { outcome: "stood_down", review, strikes, retriggers, reason: "awaiting scope amendment branch update" };
        }
        currentMergeConflict ??= conflict;
        conflictRepairMainSha = admitted;
      }
      // Git starts no merge over changed files, so a conflict round takes main in first and the saved work is replayed onto
      // it. OBSERVED 2026-12-30: PR #25652 lost both strikes in 71 seconds to its own restored work. The round start below
      // finds this merge, or reports why it did not start.
      if (currentMergeConflict !== undefined && scopeMergeSha === undefined && host.fixRoundGitOwnership(opts.config).harnessCommits) {
        startConflictMerge();
      }
      let recovery: Record<string, unknown>;
      let restored: readonly string[] | undefined;
      try {
        restored = await restoreScopeAmendmentWork(scopeWork(Array.isArray(pendingScope.saved_paths) ? pendingScope.saved_paths as string[] : paths,
          resumed.amendmentNumber));
        recovery = { recovery_status: "restored", restored_paths: restored };
        scopeRecoveryEvidence = `Scope amendment #${resumed.amendmentNumber}: ${restored.join(", ")} restored from the round that asked for scope.` +
          (askedPins.length > 0 ? " The task record now names the replaced expected values, so keep those test edits as they are." : "");
      } catch (error) {
        if (error instanceof ScopeRecoveryConflictError) {
          restored = error.replayedPaths;
          recovery = { recovery_status: "partial", restored_paths: restored, conflicted_paths: error.conflictedPaths,
            recovery_reason: error.message };
          scopeRecoveryEvidence = `Scope amendment #${resumed.amendmentNumber}: ${error.message}`;
        } else {
          const reason = String(error);
          recovery = { recovery_status: "unavailable", recovery_reason: reason };
          scopeRecoveryEvidence = `Scope amendment #${resumed.amendmentNumber} admitted ${paths.join(", ")}. Saved work unavailable: ${reason}. Repair these admitted paths against the red below.`;
        }
      }
      if (restored !== undefined && scopeMergeStartSha !== undefined && scopeMergeSha !== undefined) {
        scopeMergeRecovery = { before: scopeMergeStartSha, after: scopeMergeSha, restoredPaths: restored };
      }
      deps.log("fix.scope_amendment", conflictRepairMainSha === undefined
        ? { outcome: "amendment_merged", merged_locally: scopeMergeSha !== undefined, ...(opsScope ? { catalog: "ops", task_id: opts.taskId } : {}),
          ...(scopeMergeSha === undefined ? { main_merge_unavailable: opsMergeUnavailable } : { merge_sha: scopeMergeSha }),
          amendment_number: resumed.amendmentNumber, paths, head_sha: priorHeadSha, pr_number: prNumber, ...recovery }
        : { outcome: "conflict_repair_resumed", merged_locally: false, main_sha: conflictRepairMainSha,
          conflicted_files: conflictedFilePaths(currentMergeConflict), amendment_number: resumed.amendmentNumber,
          paths, head_sha: priorHeadSha, pr_number: prNumber, ...recovery });
    }
    // W1-T9807: a main-owned refusal is retried, without a worker, at the first head holding the main it compared.
    const lastScope = roundLedger.findLast((row) => row.step === "fix.scope_amendment" && row.task_id === opts.taskId && row.pr_number === prNumber);
    if (lastScope?.reason === "main-owned" && typeof lastScope.main_sha === "string" && Array.isArray(lastScope.paths) &&
        Array.isArray(lastScope.changed_paths) && host.hostWorktreeGitResult(opts.worktreePath, ["merge-base", "--is-ancestor", lastScope.main_sha, priorHeadSha]).status === 0) {
      const retried = await amendScope(lastScope.paths as string[], lastScope.changed_paths as string[], priorHeadSha);
      if (retried.kind !== "refused") {
        return { outcome: "stood_down", review, strikes, retriggers, reason: "awaiting scope amendment merge" };
      }
    }
    mainCi = { greenSha: mainCiGreenSha(roundLedger), failing: new Set([...mainFailingTestFiles(roundLedger), ...roundLedger
      .filter((row) => row.step === "sweep.base_reproduction" && row.head_sha === priorHeadSha && Array.isArray(row.files))
      .flatMap((row) => row.files as BaseProbeFile[]).filter((probe) => probe?.outcome === "fails").map((probe) => probe.file)]) };
    const passOnMain = !pinTrialOpen() ? [] : baseReproductionFiles(currentCiFailures ?? []).filter((file) =>
      standingClearProbe(roundLedger, { prNumber: prNumber!, headSha: priorHeadSha }, [file])?.files.some(passesOnMain));
    outdatedTests = passOnMain.length === 0 ? [] : testsOnMain(passOnMain);
    const priorUnmetClaims = new Set(unmet.map((c) => c.claim));
    // W1-T2328: snapshot this strike's CI evidence for the post-push comparison. Other modes abstain.
    const priorCiFailures = currentMergeConflict === undefined && noReviewYet ? currentCiFailures ?? [] : undefined;
    const sameHeadUnmet = currentMergeConflict === undefined && noReviewYet
      ? sameHeadReviewUnmet(roundLedger, opts.prUrl, priorHeadSha, opts.task.acceptance) : [];
    const evidenceBase: FixEvidence =
      currentMergeConflict !== undefined
        ? { mergeConflict: currentMergeConflict, constraint: progressConstraint() }
        : noReviewYet
        ? // W1-T226: `?? []` — `currentCiFailures` can be `undefined` here (no
          // With `deps.fetchCiFailures` absent or throwing under `noReviewYet`, checks are known non-green without detail.
          { ciFailures: ciFailurePromptEvidence(currentCiFailures ?? []), constraint: progressConstraint(),
            ...(sameHeadUnmet.length > 0 ? { review: { unmetCriteria: sameHeadUnmet,
              summary: reviewSummaryFromLedger(roundLedger, opts.taskId, opts.prUrl, priorHeadSha) ?? "",
              findings: verifiedReviewFindingsForFix(roundLedger, opts.taskId, opts.prUrl, priorHeadSha) } } : {}) }
        : // W1-T2236: `gateFailuresNow` — computed above, alongside the guard this evidence
          // The gate-failure remedy (undefined outside review mode). `deriveFixMode`'s `gate-fix` row fires only when it is
          // non-empty.
          {
            review: { unmetCriteria: unmet, summary: review.summary, findings: verifiedReviewFindingsForFix(
              roundLedger, opts.taskId, opts.prUrl, priorHeadSha,
            ), metCriteria: metCriteriaForFix(judgedCriteria) },
            actionableGateFailures: gateFailuresNow,
            proofDiscrimination: proofDiscriminationNow,
            constraint: progressConstraint(),
          };
    // W1-T6434: only while this strike still targets the head the patch was preserved at.
    const evidence: FixEvidence =
      opts.priorPartialWork && priorHeadSha === opts.initialReview.headSha
        ? { ...evidenceBase, priorPartialWork: opts.priorPartialWork }
        : evidenceBase;
    const fixMode = deriveFixMode(evidence, PROOF_REPAIR_FIX_MODE_RULES);
    if (fixMode === "ci-log" && !evidence.review && !triedServerCloseRepair && !ownedSessionPushGuard) {
      const error = serverCloseTypeError(currentCiFailures ?? [], priorHeadSha);
      if (error) {
        triedServerCloseRepair = true;
        const site = "rung.server_close_typecheck";
        const worktree = opts.worktreePath;
        const git = (args: string[]) => hostWorktreeGitAsync(worktree, args);
        const onOriginalHead = async () =>
          (await git(["symbolic-ref", "-q", "HEAD"])).trim() === `refs/heads/${opts.branch}` &&
          (await git(["rev-parse", "HEAD"])).trim() === priorHeadSha &&
          (await git(["status", "--porcelain", "--untracked-files=all"])).length === 0 &&
          await (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(worktree, opts.branch) === priorHeadSha &&
          deps.branchClaim?.verify?.() === undefined;
        let repairedHead: string | undefined;
        try {
          const candidate = await onOriginalHead() ? await serverCloseRepairCommit(worktree, priorHeadSha, error) : undefined;
          if (candidate) {
            const checked = await checkFixRoundPreflight(worktree, priorHeadSha, candidate, () => {},
              { branch: opts.branch, startHead: priorHeadSha,
                unread: reason => deps.log("fix.gate_read_error", { site, reason }),
                retry: (attempt, reason) => deps.log("fix.gate_read_retry", { site, read: "remote_head_reapply", attempt, reason }) },
              opts.fixPreflightBudgetMs, undefined, opts.partialRepairTypecheck, opts.fixSuitesOverlapAfterMs);
            if (checked.outcome === "passed" && await onOriginalHead()) {
              await git(["merge", "--ff-only", "--no-edit", candidate]);
              repairedHead = candidate;
            }
          }
        } catch (error) {
          deps.log("fix.gate_read_error", { site, reason: String(error).slice(0, 500) });
        }
        if (repairedHead) {
          const head = repairedHead;
          gateRoundStartSha = priorHeadSha;
          const pushed = await landRoundPush(() => deps.push(worktree, opts.branch, head, priorHeadSha), head, site, priorHeadSha);
          if (pushed === "refused") continue;
          if (pushed) return finish(pushed);
          const landing = await roundLanding(head);
          if (landing.landed) {
            const headSha = landing.remoteHead ?? head;
            const roundId = `${opts.runId}:server-close:${headSha}`;
            deps.say(`fix rung: repaired the server close callback in ${error.path} without spending a strike`);
            if (opts.handOffCiWait) return handOffCi({ roundId, headSha, priorHeadSha, strikes, retriggers,
              generatorAttempts: generatorFixAttempts, mode: fixMode });
            const ci = await deps.waitForCiGreen(opts.prUrl, deps.log);
            const handoff = ciHandoff(ci);
            if (handoff) return finish(handoff);
            const claimLost = branchClaimLost();
            if (claimLost) return finish(claimLost);
            noteCiWait(ci);
            const outcome = await completeCi(ci, { roundId, priorHeadSha, pushedHeadSha: headSha, fixMode,
              transcript: "", priorUnmetClaims: new Set() });
            if (outcome) return outcome;
            continue;
          }
        }
      }
    }
    if (fixMode === "ci-log" && !evidence.review) {
      let mainSha: string | undefined;
      const inherited = await ciShardInheritedTscPrevention(currentCiFailures ?? [],
        async () => {
          mainSha = (await hostWorktreeGitAsync(opts.worktreePath, ["rev-parse", "origin/main"])).trim();
          return (await hostWorktreeGitAsync(opts.worktreePath,
            ["diff", "--no-renames", "--name-only", "-z", `${mainSha}...${priorHeadSha}`])).split("\0").filter(Boolean);
        },
        () => typecheckPartialRepair(opts.worktreePath, mainSha!, opts.partialRepairTypecheck));
      if (inherited.prevent) {
        const reason = `ci-shard TypeScript failures inherited from origin/main ${mainSha}: ${inherited.files.join(", ")}`;
        const read = await readStandDownChecks(priorHeadSha);
        deps.log("fix.stood_down", { site: "rung.ci_shard_inherited_tsc", strike: attempt, reason,
          files: inherited.files, main_sha: mainSha,
          ...fixRungInputFields({ checksState: read.checksState }), ...fixRungRedCheckFields(read.redChecks) });
        deps.say(`fix rung: standing down before strike ${attempt} — ${reason}`);
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
      }
      if (inherited.reason) deps.log("fix.gate_read_error", { site: "rung.ci_shard_inherited_tsc", reason: inherited.reason });
    }
    // W1-T15064: a red step the base already carries is not this PR's to repair, so no worker edits source for it.
    if (fixMode === "ci-log" && !evidence.review) {
      const jobs = (currentCiFailures ?? []).map((f) => f.jobId ?? f.name).sort().join(",");
      const steps = await skipBaseInheritedRound(currentCiFailures ?? [],
        (jobId) => (host.readCiJobLog ?? defaultCiJobLogFetchAsync)(opts.reviewBase.owner, opts.reviewBase.repo, jobId),
        roundLedger.some((row) => row.step === "fix.round_skipped" && row.task_id === opts.taskId &&
          row.head_sha === priorHeadSha && row.jobs === jobs),
        deps.log, { site: "rung.strike", strike: attempt, head_sha: priorHeadSha, jobs });
      if (steps) {
        const reason = "base_inherited";
        const read = await readStandDownChecks(priorHeadSha);
        deps.log("fix.stood_down", { site: "rung.strike", strike: attempt, reason, steps,
          ...fixRungInputFields({ checksState: read.checksState }), ...fixRungRedCheckFields(read.redChecks) });
        deps.say(`fix rung: every red step (${steps.join(", ")}) is inherited from the base — no source edit dispatched`);
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
      }
    }
    const priorReproduction = pendingReproduction?.reviewedHead === priorHeadSha ? pendingReproduction : undefined;
    // An amended scope round may target a conflict or CI failure while this head still has a review to reproduce.
    const reproductionUnmet = fixMode === "reviewer-unmet" ? rawUnmet
      : verifiedScopePaths.length === 0 ? []
      : review.headSha === priorHeadSha && review.state === "failure" ? rawUnmet
      : sameHeadReviewUnmet(roundLedger, opts.prUrl, priorHeadSha, opts.task.acceptance);
    // W1-T18552: the review ran this repository's own runner over its own test folder, so the measurement does too.
    const profile = targetProfileFor(opts.reviewBase.owner, opts.reviewBase.repo);
    const reproductionTarget = profile && { owner: profile.owner, repo: profile.repo };
    const reproduction = fixMode === "reviewer-unmet" || reproductionUnmet.length > 0 ? priorReproduction?.criteria ??
      await reproductionCriteria(await resolveProofPathsAtTree(reproductionUnmet, opts.worktreePath, priorHeadSha), opts.task.acceptance ?? [],
        (title, proof) => {
          if (proof.runner !== "vitest") return resolveNameFilteredCandidatesAsync(opts.worktreePath, title);
          const found = resolveVitestLeafCandidates(opts.worktreePath, proof);
          return found ? { status: "resolved", files: found.files } : { status: "unresolvable", reason: "no test file holds this title" };
        }, async (file) => {
          try {
            return await hostWorktreeGitAsync(opts.worktreePath, ["show", `${priorHeadSha}:${file}`], { maxBuffer: 1 << 26 });
          } catch {
            // A test file absent at the reviewed head declares no title, so its proof is entered as no-runnable-proof.
            return undefined;
          }
        }, reproductionTarget) : undefined;
    const reproductionReview = evidence.review ?? (reproduction && {
      unmetCriteria: visibleCriteria(reproductionUnmet),
      summary: reviewSummaryFromLedger(roundLedger, opts.taskId, opts.prUrl, priorHeadSha) ?? review.summary,
      findings: verifiedReviewFindingsForFix(roundLedger, opts.taskId, opts.prUrl, priorHeadSha),
    });
    if (evidence.review && reproduction) {
      evidence.review.reproductionCriteria = reproduction.selected;
    }
    await observeFeedbackInputs(opts.config.contributorAdmission, opts.feedbackContributions ?? [], "fix-adoption", deps.log);
    // W1-T3727: share Git ownership between prompt and tool bound; only commit ownership moves, never push.
    const scopeRetry = opts.pendingAnswer?.scopeAmendmentRetry;
    const scopeRetryPaths = scopeRetry?.headSha === priorHeadSha && !proofRepairRound ? scopeRetry.paths : undefined;
    const ownership = host.fixRoundGitOwnership(opts.config);
    const fixHarnessOwnsGit = scopeRetryPaths !== undefined || ownership.harnessCommits;
    const fixCashTools = scopeRetryPaths === undefined ? ownership.cashTools : FIX_CASH_TOOLS;
    const fixCensusApplies = host.fixCensusAppliesToRepo(opts.reviewBase.repo, deps.log);
    const censusSnapshotPath = fixHarnessOwnsGit && fixCensusApplies ? await deps.writeFixCensusSnapshot?.(opts.worktreePath, deps.log) : undefined;
    const heldAfterCensus = checkPreparationHold("census-snapshot", priorHeadSha);
    if (heldAfterCensus) return heldAfterCensus;
    if (fixHarnessOwnsGit && fixCensusApplies && !deps.writeFixCensusSnapshot) {
      deps.log("fix.census_snapshot", { outcome: "unavailable", reason: "snapshot producer is not wired" });
    }
    if (censusSnapshotPath && currentMergeConflict === undefined && prNumber !== undefined) {
      const context = await host.readInheritedCensusContextAsync(opts.worktreePath, censusSnapshotPath);
      if (context.state === "inherited") {
        const checked = await host.checkFixCensusSnapshotAsync(opts.worktreePath, censusSnapshotPath, deps.log);
        if (checked?.refusal?.inheritedMain?.state === "inherited") {
          const refresh = await refreshInheritedCensusRefusal({ root: opts.config.root, worktreePath: opts.worktreePath,
            branch: opts.branch, prUrl: opts.prUrl, prNumber, snapshotPath: censusSnapshotPath, context }, deps, host);
          return { outcome: refresh.outcome === "requested" ? "base_refreshed" : "stood_down", review, strikes, retriggers,
            reason: refresh.reason, standDownReason: refresh.reason, retainWorktree: refresh.reason };
        }
      }
    }
    // W1-T5544: proof repair stages only changed or declared test paths. The harness refuses source, plan and census-baseline edits.
    const proofRepairStageable = proofRepairRound
      ? proofRepairStageablePaths(baselineDiffFiles ?? [], opts.task.files ?? [])
      : [];
    const fixDeclaredPaths = proofRepairRound
      ? proofRepairStageable
      : [...new Set([
          // W1-T13378: a log-named verb registration is never staged whole; only the PR's own verb rows are (ownVerbRows).
          ...(roundDeclaredFiles() ?? []), ...(baselineDiffFiles ?? []), ...reachableRemedyFiles.map((file) => file.path).filter((path) => !isVerbRegistrationPath(path)),
          ...unfiledGrantedFiles,
        ])];
    // An empty filed scope can still admit a new test or registered artifact; the harness stages only those and
    // reports the rest as undeclared.
    if (!fixSkillSelectionLogged) deps.log("skills.selection", fixSkillSelection.observation);
    fixSkillSelectionLogged = true;
    ledgerEvidenceBlock ??= await prepareLedgerEvidenceBlock(opts.task,
      { stateDir: dirname(deps.ledgerPath), worktreePath: opts.worktreePath, nowMs: systemClock.now() }, deps.log);
    githubEvidenceBlock ??= await prepareGithubEvidenceBlock(opts.task,
      { repo: `${opts.reviewBase.owner}/${opts.reviewBase.repo}` }, deps.log);
    // W1-T19587: staged for each round, because the round before it moved the head. Only the files it changed are read.
    const codeMapLine = await prepareCodeMapLine({ id: opts.taskId }, { stateDir: dirname(deps.ledgerPath), worktreePath: opts.worktreePath,
      repo: `${opts.reviewBase.owner}/${opts.reviewBase.repo}`, lane: "fix" }, deps.log);
    if (conversation === undefined && !noConversationReader) await readGateConversation();
    const fixSkillsPart = renderSkillsPart(fixSkillSelection.selected);
    // OBSERVED 2026-12-25 to 12-30: 14 of 19 refuted FLAKE answers came after the sweep had re-run the same red check.
    const failedAgain = refutedFlake ? [] : checksFailedAgainAfterRerun([...roundLedger], priorHeadSha, priorCiFailures ?? []);
    const crossJobFailures = refutedFlake ? [] : testsReproducedAcrossJobs(priorCiFailures ?? []);
    const fixLearnings = await fixLearningsInjection({ taskId: opts.taskId, config: opts.config,
      repo: opts.reviewBase.repo, failures: priorCiFailures ?? [], review: evidence.review,
      worktreePath: opts.worktreePath, skillsPart: fixSkillsPart, protocolInGitMetadata: true });
    const declaredGatePaths = declaredGateGrants(roundDeclaredFiles());
    const protectedGatePaths = (roundDeclaredFiles() ?? []).filter(path =>
      isGateJudgedPath(path) && !declaredGatePaths.includes(path));
    const commentOnlyPaths = unfiledScope ? [] : declaredCommentGrants(roundDeclaredFiles());
    const prompt = [
      ...(protectedGatePaths.length > 0 ? [
        `PROTECTED GATE PATHS: ${protectedGatePaths.join(", ")}. Listing these paths in files: does not grant ` +
        `permission to change their gates. Without an existing exact-path operator grant or an applicable merged ` +
        `self-serve judge, do not loosen them. If the requested repair requires such a change, report ` +
        `FIX_OUTCOME: NEEDS_DESIGN naming the protected path and required authorization, and save no unauthorized edit.`,
      ] : []),
      ...(commentOnlyPaths.length > 0 ? [
        `COMMENT EDITS ALLOWED: ${commentOnlyPaths.join(", ")}. This task declares the file, so you may repair its ` +
        `comments without a grant. Leave every line of code as it is, and add or move no comment that a tool obeys, ` +
        `such as @ts-expect-error or diff-cov. The push is refused otherwise.`,
      ] : []),
      renderFixPrompt({
        harnessCommits: fixHarnessOwnsGit,
        censusSnapshotPath,
        task: scopeCorrection ? { ...opts.task, files: roundDeclaredFiles() } : opts.task,
        round: attempt,
        branch: opts.branch,
        evidence,
        ...(noConversationReader ? {} : { ownerInstructions: conversation && "instructions" in conversation ? conversation.instructions : [] }),
        scopeRetryPaths,
        skillsPart: [fixSkillsPart, fixLearnings.text].filter(Boolean).join("\n\n"),
        // W1-T2607: the pre-strike baseline fixRungScopeStandDownReason exempts, so the worker is told what is inherited.
        baselineDiffFiles,
        // W1-T2653: the same list the scope gate got: instruction and enforcement share one value.
        reachableRemedyFiles,
      }),
      // #14217: the grant widens what this round stages (fixDeclaredPaths above), so the worker is told it by name;
      // a proof-repair round stages only test paths, so it is told nothing it could not commit.
      ...(unfiledGrant && !proofRepairRound
        ? [`GRANTED SCOPE (#14217): the repository owner granted this PR exactly ${unfiledGrant.paths.join(", ")} by ` +
            `answering ${UNFILED_SCOPE_GRANT_ANSWER} on ${unfiledGrant.issueUrl}. You MAY edit and save those path(s) ` +
            "alongside the declared scope above; the harness stages them. Every other path outside the declared scope " +
            "still follows its rule."]
        : []),
      ...(ledgerEvidenceBlock ? ["", "# LEDGER EVIDENCE", ledgerEvidenceBlock] : []),
      ...(githubEvidenceBlock ? ["", "# GITHUB EVIDENCE", githubEvidenceBlock] : []),
      ...(codeMapLine ? ["", "# CODE MAP", codeMapLine] : []),
      ...measurementReportLines(opts.task.design),
      ...(scopeRecoveryEvidence ? [scopeRecoveryEvidence] : []),
      ...(reproductionReview && reproduction && priorReproduction
        ? [renderFixReproductionRequired(priorReproduction.decision, reproductionReview)] : []),
      ...(refutedFlake ? [`this red reproduced on a rerun at ${priorHeadSha}; it is not a flake. Make a real fix; another FLAKE outcome will be recorded as a no-op without a rerun.`] : []),
      ...(failedAgain.length > 0 ? [`Already re-run at ${priorHeadSha}, and failed again: ` +
        `${failedAgain.map((failure) => JSON.stringify(failure.name)).join(", ")}. A FLAKE answer for that gets no other rerun and spends the strike. ` +
        "Make a real fix, or answer NEEDS_SCOPE or BASE_RED." +
        (failedAgain.some((failure) => failure.name === "flake-screen")
          ? " flake-screen runs each test file this pull request adds several times, so a test that fails there only sometimes is this pull request's own defect." : "")] : []),
      ...(crossJobFailures.length > 0 ? [`Separate machines already reproduced these failed tests at ${priorHeadSha}: ` +
        crossJobFailures.map(({ test, file, checks }) =>
          `${JSON.stringify(test)} in ${JSON.stringify(file)} (jobs ${checks.map((check) => JSON.stringify(check)).join(", ")})`).join("; ") +
        ". Each is not a flake. Make a real fix or answer NEEDS_SCOPE or BASE_RED."] : []),
      ...(proofRepairRound && proofDiscriminationNow
        ? proofRepairPromptLines({ proofs: proofDiscriminationNow.proofs, stageable: proofRepairStageable })
        : []),
      // W1-T4207: the previous strike's refused commit, named from its own `fix.commit_refused` row.
      ...lastCommitRefusalPromptLines(
        [...roundLedger, ...roundRows],
        opts.taskId,
        fixDeclaredPaths,
      ),
      ...(censusRefusalIsCurrent()
        ? ["", "PRE-PUSH CENSUS (W1-T4693): hooks/pre-push refused the last round's push with the census rows above; the PR still shows its old head.", host.CENSUS_PUSH_NEVER_BYPASS]
        : []),
    ].join("\n");
    // W1-T199: tag verdict evidence; priorStrikesFor treats untagged history as "keyword_only".
    const verdictRegime = strikeRegimeForDispatch(review.criteria);

    // The final fresh strike steps up: the fix mount has already failed this PR at least once.
    const strikeMount = opts.stepUpMount && round === "fresh" && attempt >= opts.strikeCap ? opts.stepUpMount : opts.mount;
    if (strikeMount !== opts.mount) deps.log("fix.step_up", { strike: attempt, from: opts.mount.model, to: strikeMount.model });
    const mountTier = codexCapabilityForRequestedModel(routingCapabilities, strikeMount.model);
    const stepUpTier = codexCapabilityForRequestedModel(routingCapabilities, opts.stepUpMount?.model);
    const ladder = routingCapabilities?.ladder;
    const stepUp = strikeMount !== opts.mount || (ladder !== undefined && ladder[mountTier]! >= ladder[stepUpTier]!);
    const lowerTier = stepUp ? undefined : codexCapabilityBelow(routingCapabilities, strikeMount.model);
    let startReason: "step-up" | "escalated" | "economy-first" | "no-codex-capacity" | "operator-preference" | undefined =
      stepUp ? "step-up" : undefined;
    let escalation: Extract<ReturnType<typeof fixRoundCapabilityFor>, { start: "mount-tier" }>["escalation"];
    if (lowerTier !== undefined) {
      const ledger = fixRoundRoutingLedger([...(repairHistory?.ok ? repairHistory.rows : []), ...roundLedger],
        roundRows, opts.taskId, prNumber, opts.prUrl);
      const currentRed = currentMergeConflict !== undefined
        ? (conflictedFilePaths(currentMergeConflict) ?? []).map(path => `conflict:${path}`)
        : noReviewYet ? (currentCiFailures ?? []).map(f => f.name)
        : review.criteria.filter(criterion => !criterion.met).map(criterion => `review:${criterion.claim}`);
      const { rounds } = buildFixProgressInput({ taskId: opts.taskId, prNumber, headSha: currentPrHeadSha,
        currentRed, pendingChecks: pendingFixChecks, ledger });
      // W1-T19151: a FLAKE round whose rerun went green or was deferred did not fail, so it moves no tier. A refuted one does.
      const flakeRounds = new Set(ledger.filter(row => row.step === "fix.done" &&
        (row.flake_claim === "confirmed" || row.flake_claim === "requeue_deferred")).map(row => row.round_id));
      const decision = fixRoundCapabilityFor({ rounds: rounds.filter(r => !flakeRounds.has(r.id)), ledger, currentHead: currentPrHeadSha });
      if (decision.start === "mount-tier") {
        startReason = "escalated";
        const failedRoundId = decision.escalation?.failedRoundId;
        if (failedRoundId && !ledger.some(row => row.failed_round_id === failedRoundId &&
          (row.step === "fix.economy_escalated" || row.start_reason === "escalated"))) escalation = decision.escalation;
      }
    }
    const startFields = () => startReason === undefined ? {} : {
      start_reason: startReason,
      start_capability: startReason === "economy-first" ? lowerTier : mountTier,
      // CI-only retries can run at the new PR tip while the review still names the preceding head.
      ...(currentPrHeadSha !== priorHeadSha ? { start_head_sha: currentPrHeadSha } : {}),
      ...(escalation ? { failed_round_id: escalation.failedRoundId } : {}),
    };
    // W1-T5535: a mount that names its provider bypasses the auction, so there is nothing to learn for.
    // W1-T15387: the learner weighs each arm on this kind of red, at this round, on this PR, over its lane-wide record.
    const heldBeforeRouting = checkPreparationHold("routing-evidence", priorHeadSha);
    if (heldBeforeRouting) return heldBeforeRouting;
    const learnedArms = strikeMount.provider === undefined ? await fixLearnedArmsFor(deps, { strike: attempt, round }, {
      taskId: opts.taskId, prUrl: opts.prUrl,
      ...fixRedKindOf({ mode: fixMode, ci_failures: priorCiFailures?.map(f => f.name),
        unmet_claims: unmet.map(criterion => criterion.claim), reviewer_proof_failures: reviewerProofFailures(unmet) }),
    }) : undefined;
    const heldAfterRouting = checkPreparationHold("routing-evidence", priorHeadSha);
    if (heldAfterRouting) return heldAfterRouting;
    const fixArgs: SpawnWorkerArgs = {
      cwd: opts.worktreePath,
      permissionMode: "bypassPermissions",
      settingsFile: opts.settingsFile,
      model: strikeMount.model,
      mountProvider: strikeMount.provider,
      effort: strikeMount.effort,
      maxTurns: strikeMount.maxTurns,
      maxBudgetUsd: opts.budgetUsd,
      config: opts.config,
      prompt,
      ...(censusSnapshotPath ? { env: { [host.CENSUS_SNAPSHOT_ENV]: censusSnapshotPath } } : {}),
      resumeSessionId: round === "resume" ? sessionToResume : undefined,
      ...(round === "resume" && sessionToResume ? {
        continuation: workerContinuation(previousForResume, "The current self-contained repair contract and evidence appear in the pending action below.", opts.worktreePath),
      } : {}),
      // W1-T210: ci-log mode's prompt carries an untrusted CI log tail, so no WebFetch/WebSearch.
      // W1-T4458 (iii): a round the harness commits loses Bash too, so its prompt and tools agree.
      tools: fixHarnessOwnsGit ? FIX_WORKER_TOOLS_HARNESS_COMMITS : FIX_WORKER_TOOLS,
      declaredFiles: roundDeclaredFiles(),
      // W1-T12152: the assignment's prompt revision hashes the round's template, never the filled prompt above.
      promptTemplate: fixPromptTemplate(evidence, fixHarnessOwnsGit),
      // W1-T3727: the surface a blocked auction would divert to, offered only when the prompt says the harness commits;
      // else a shell-less worker is asked for `git push`.
      ...(fixCashTools === undefined ? {} : { cashTools: fixCashTools }),
      // W1-T2261: workerMarkerEnv supplies REMUDERO_RUN_ID/REMUDERO_TASK_ID for reclaimAbandonedWorker.
      runId: opts.runId,
      taskId: opts.taskId,
      checkFixFleetHold: true,
      logWorkerSpawnWithheld,
      ...(learnedArms ? { providerRouting: { learnedArms } } : {}),
      ...(lowerTier !== undefined && startReason === undefined ? { economyFirst: {
        codexCapability: lowerTier, onDecision: (reason) => { startReason = reason; },
      } } : {}),
    };

    // W1-T4458 (i): the harness starts the merge a shell-less round cannot run, so the worker only
    // resolves the conflict markers it leaves.
    const merged = fixHarnessOwnsGit && currentMergeConflict !== undefined
      ? startConflictMerge() : undefined;
    // #10787: main is already in the branch and a red is known — route to it: no strike, no refused round.
    const mergeUpToDateRed = merged?.reason === host.MERGE_UP_TO_DATE_REASON && noReviewYet && (currentCiFailures?.length ?? 0) > 0;
    // W1-T13990: a round whose merge did not start is told apart by its id (adaptive-wip.ts reads the marker).
    const mergeMarker = merged !== undefined && !merged.started && !mergeUpToDateRed ? ":merge-refused" : "";
    const roundId = `${opts.runId}${mergeMarker}:${attempt + retriggers}:${systemClock.now()}`;
    const shadowRound: FixLearningsRound = { run_id: opts.runId, task_id: opts.taskId, pr_number: prNumber,
      pr_url: opts.prUrl, round_id: roundId, attempt, round, head_sha: null };
    // W1-T14138: only the reds THIS round's prompt carries.
    const recordFixLearningsShadow = () => deps.log("fix.learnings_shadow", { ...shadowRound, ...fixLearnings.fields });
    const recordFixLearningsOutcome = (outcome: "green" | "red" | "no_push", pushedHeadSha?: string) =>
      deps.log("fix.learnings_outcome", { ...shadowRound, outcome, pushed_head_sha: pushedHeadSha,
        ...(outcome === "green" ? { rounds_to_green: fixLearningsRoundsToGreen(
          [...(repairHistory?.ok ? repairHistory.rows : []), ...roundLedger, ...roundRows], opts.taskId) } : {}) });
    // Plan-filing refusal and recycle yield skip push and CI. A git-owning worker's publication is unresolved unless the remote stayed put.
    const recordEarlyFixLearningsOutcome = async (): Promise<void> => {
      if (fixHarnessOwnsGit) {
        recordFixLearningsOutcome("no_push");
        return;
      }
      let remoteHead: string | undefined;
      try { remoteHead = await (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(opts.worktreePath, opts.branch); }
      catch (error) {
        deps.log("fix.evidence_head_unread", { round_id: roundId, head_sha: priorHeadSha,
          reason: `early round outcome remote head could not be read: ${String((error as Error)?.message ?? error)}` });
        return;
      }
      if (remoteHead === undefined || remoteHead === roundStartHeadSha) recordFixLearningsOutcome("no_push");
    };
    // A worker that may still be running can publish only when it holds its own git; that outcome stays unresolved.
    const recordUnpublishedLiveRound = (): void => { if (fixHarnessOwnsGit) recordFixLearningsOutcome("no_push"); };
    if (merged !== undefined) {
      deps.log(merged.started ? "fix.merge_started" : "fix.merge_start_failed", {
        strike: attempt,
        ...(merged.reason ? { reason: merged.reason } : {}),
      });
      if (mergeUpToDateRed) {
        leaveMergeMode("rung.merge_up_to_date", priorHeadSha);
        continue;
      }
      if (!merged.started) {
        recordFixLearningsShadow(); // a counted round: it spends a strike below
        const refusal = merged.reason ?? "the merge of current main did not start (no reason reported)";
        consecutiveMergeRefusalReasons.push(refusal);
        strikes = attempt;
        logFixDispatch({
          round_id: roundId,
          strike: attempt, strike_cap: opts.strikeCap, unmet_count: unmet.length, round, mode: fixMode,
          verdict_regime: verdictRegime, head_sha: priorHeadSha, reason: refusal,
          conflicted_files: conflictedFilePaths(currentMergeConflict), ...conflictBaseField(),
        });
        deps.log("fix.commit_refused", { round_id: roundId, head_sha: priorHeadSha,
          strike: attempt, mode: fixMode, merge_start_failed: true, reason: refusal });
        deps.log("fix.done", { round_id: roundId, head_sha: priorHeadSha,
          strike: attempt, mode: fixMode, subtype: "commit_refused" });
        recordFixLearningsOutcome("no_push");
        deps.say(`fix rung: strike ${attempt}/${opts.strikeCap} FAILED, no worker spent — the merge of current main did not start: ${merged.reason}`);
        continue;
      }
    }

    const protectedScopePath = (path: string) => isWorkflowPath(path) || isUngrantableInstrumentPath(path);
    let protectedScopeMerge: { main: string; paths: ReadonlySet<string> } | undefined;
    if (conflictRepairMainSha !== undefined && merged?.started) {
      const status = scopeWorktreeStatus(opts.worktreePath, host);
      if (status.status === 0) protectedScopeMerge = { main: conflictRepairMainSha,
        paths: protectedPathsStagedFromMain(opts.worktreePath, status.stdout, conflictRepairMainSha, protectedScopePath, host) };
    }
    // W1-T17487: HEAD stays the PR head while an ordinary conflict round's merge is in progress, so the gate's round diff
    // carries main's own edits too; a scope-amendment repair keeps its own carry unchanged.
    gateMainCarried = conflictRepairMainSha !== undefined ? protectedScopeMerge
      : merged?.started ? conflictMergeMainCarried(opts.worktreePath, host) : undefined;
    const workerHeadReflogBefore = host.readWorktreeHeadReflog(opts.worktreePath);
    // W1-T4458 (ii): this round's own starting head; whatever lands ahead of it is this round's work.
    let roundStartSha: string | undefined;
    try {
      roundStartSha = hostWorktreeGit(opts.worktreePath, ["rev-parse", "HEAD"]).trim();
    } catch {
      // Unreadable HEAD: commitCount falls back to 0, as before this task — never a throw mid-dispatch.
    }
    gateRoundStartSha = roundStartSha;
    // #10470: guard and lease the tip the worker builds on when it merely advanced from the snapshot.
    const roundBase = fixRoundBaseHead({
      snapshotHeadSha: priorHeadSha,
      startedFromSha: roundStartSha,
      isAncestor: (ancestor, descendant) => {
        try {
          hostWorktreeGit(opts.worktreePath, ["merge-base", "--is-ancestor", ancestor, descendant]);
          return true;
        } catch (error) {
          // git exits 1 for "not an ancestor"; any other failure is unreadable ancestry, which
          // fixRoundBaseHead turns into the snapshot guard with its own reason.
          if ((error as { status?: unknown }).status === 1) return false;
          throw error;
        }
      },
    });
    if (roundBase.advanced) deps.log("fix.round_head_advanced", { head_sha: priorHeadSha, round_base_sha: roundBase.baseSha, reason: roundBase.reason });
    let publishedHead: string | undefined;
    if (roundBase.advanced && scopeMergeStartSha === undefined) {
      try { publishedHead = await (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(opts.worktreePath, opts.branch); }
      catch { deps.log("fix.evidence_head_unread", { head_sha: priorHeadSha, worktree_head_sha: roundBase.baseSha,
        reason: "remote branch head read failed; no published advance was established" }); }
      // A retained unpublished commit is still this round's existing recovery input, not proof the PR moved.
      if (publishedHead !== undefined && publishedHead !== priorHeadSha) {
        const advance = publishedAdvanceDecision({ snapshotHeadSha: priorHeadSha, publishedHead,
          roundBaseSha: roundBase.baseSha, handed: handedCheckEvidence });
        handedCheckEvidence = undefined;
        if (advance.kind === "continue_on_handed_head") {
          deps.log("fix.evidence_head_adopted", { head_sha: priorHeadSha, current_head_sha: advance.headSha,
            red_checks: [...new Set((currentCiFailures ?? []).map((f) => f.name))], source: "live_round_handoff" });
          review = { ...review, headSha: advance.headSha };
          currentPrHeadSha = advance.headSha;
          continue;
        }
        const adoption = evidenceHeadAdopted ? { declined: "adoption_spent" }
          : priorCiFailures === undefined || publishedHead !== roundBase.baseSha ? { declined: "not_ci_evidence" }
          : await adoptableEvidenceHead(opts.prUrl, publishedHead,
            () => (deps.readRemoteBranchHead ?? lsRemoteBranchHead)(opts.worktreePath, opts.branch),
            opts.requiredContexts ?? await ghRequiredStatusCheckContexts(opts.reviewBase.owner, opts.reviewBase.repo), deps);
        if ("failures" in adoption) {
          const { failures } = adoption;
          evidenceHeadAdopted = true;
          deps.log("fix.evidence_head_adopted", { head_sha: priorHeadSha, current_head_sha: publishedHead,
            red_checks: [...new Set(failures.map((f) => f.name))] });
          currentCiFailures = failures;
          for (const f of failures) everRedCiCheckNames.add(f.name);
          review = { ...review, headSha: publishedHead };
          currentPrHeadSha = publishedHead;
          continue;
        }
        const reason = `published branch advanced from ${priorHeadSha} to ${publishedHead} before the worker started; the ordinary sweep must read fresh exact-head failure evidence`;
        deps.log("fix.evidence_head_superseded", { head_sha: priorHeadSha, current_head_sha: publishedHead,
          worktree_head_sha: roundBase.baseSha, reason, adoption_declined: adoption.declined });
        deps.log("fix.stood_down", { head_sha: priorHeadSha, current_head_sha: publishedHead, site: "rung.evidence_head", reason });
        return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
      }
    }
    // Retained unpublished commits and scope merges advance the commit base without moving the remote lease.
    const roundPushBaseSha = scopeMergeStartSha ??
      (publishedHead === priorHeadSha ? priorHeadSha : roundBase.baseSha);
    const roundStartHeadSha = roundBase.advanced && publishedHead === priorHeadSha ? priorHeadSha // proven unpublished
      : scopeMergeStartSha ?? roundBase.baseSha; // W1-T14138: may already be on the PR, so re-pushing it is no push
    // Compare published PR heads, not a retained private worktree commit whose publication read failed.
    const preflightStartHead = publishedHead ?? scopeMergeStartSha ?? currentPrHeadSha;
    const pushedByThisRound = (sha: string | undefined): boolean => sha !== undefined && sha !== roundStartHeadSha;
    recordFixLearningsShadow(); // W1-T14138: only now is this iteration a worker round (no adopt, supersede or up-to-date)
    const fixRoundStartedAtMs = systemClock.now();
    const fixReceipt = host.fixWorkerReceipt((args) => deps.spawn(fixPromptLessonWorkerArgs(args, {
      stateDir: dirname(deps.ledgerPath), repo: `${opts.reviewBase.owner}/${opts.reviewBase.repo}`, roundId, log: deps.log,
    })), deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}`, fixRoundStartedAtMs), fixLaneBenchmarkWork(opts.task, deps.ledgerPath),
      { prUrl: opts.prUrl, roundId }, { root: opts.config.root }, remedyExecution);
    // W1-T18813: release the broad ledger snapshot before worker and CI waits. Later reads filter outside this async frame.
    loopLedgerRows = holdLedgerRows = holdRows = [];
    const keepThisRoundsRows = (): void => {
      roundLedger = roundLedger.filter((row) => row.task_id === opts.taskId || row.head_sha === priorHeadSha ||
        row.step === "fix.scope_amendment" || (prNumber !== undefined && row.pr_number === prNumber));
      // Only the count of this task's rounds to green still reads the repair history.
      if (repairHistory?.ok) repairHistory = { ...repairHistory, rows: repairHistory.rows.filter((row) => row.task_id === opts.taskId) };
    };
    keepThisRoundsRows();
    // The providers this round's workers really ran on, so its self-check can prefer another lab.
    const roundWriters = new Set<WorkerProviderId>();
    const accountWriter = (result: WorkerResult): WorkerResult => {
      const writer = deps.account(result);
      noteWriter(roundWriters, writer);
      return writer;
    };
    let fixResult: WorkerResult;
    // W1-T1219: the spawn's elapsed ms on the SUCCESS path, the field `fix.spawn_abandoned` carries
    // on failure, folded into `fix.dispatch` so a completed spawn's duration is measurable at all.
    let spawnElapsedMs: number | undefined;
    // W1-T15270: only edits THIS worker saved can buy a census retry, never edits an earlier strike left behind.
    const editsBeforeWorker = !fixHarnessOwnsGit ? undefined : await worktreeContentTree(opts.worktreePath, deps.say);
    try {
      // W1-T1044: bounds this ONE spawn by wall-clock time (spawnFixWorkerBounded's doc: why).
      const spawnOutcome = await host.withPredecessorTranscriptCopies(fixArgs, {
        root: opts.config.root, taskId: opts.taskId, excludeRunId: opts.runId,
      }, (args) => host.spawnFixWorkerBounded({ ...deps, spawn: fixReceipt.spawn }, args, {
        runId: opts.runId,
        taskId: opts.taskId,
        snapshot: { headSha: priorHeadSha, failingChecks: (priorCiFailures ?? []).map((f) => f.name) },
        fixRound: { prUrl: opts.prUrl, branch: opts.branch },
      }), deps.log);
      if (escalation) {
        const result = spawnOutcome.kind === "spawned" ? spawnOutcome.result : undefined;
        deps.log("fix.economy_escalated", { strike: attempt, round_id: roundId, pr_number: prNumber,
          repair_pr_url: opts.prUrl, head_sha: currentPrHeadSha,
          from: lowerTier, to: mountTier, from_model: escalation.fromModel, to_model: result?.servedModel ?? null,
          ...(result?.servedModel == null ? { to_model_reason: result?.servedModelReason ??
            (result?.spawnWithheld ? result.subtype : result?.notStarted) ??
            (result ? "the provider reported no served model" : spawnOutcome.kind) } : {}),
          failed_round_id: escalation.failedRoundId, cause: escalation.cause });
      }
      if (recheck && spawnOutcome.kind !== "spawned") await recheck.refresh(roundId);
      if (spawnOutcome.kind === "superseded") {
        const s = spawnOutcome.superseded;
        const reason = `fix superseded (${s.condition}): ${s.oldHead.slice(0, 12)} -> ${s.newHead.slice(0, 12)}`;
        deps.say(`fix rung: STOPPED strike ${attempt}/${opts.strikeCap} — ${reason}: ${opts.prUrl}`);
        recordUnpublishedLiveRound();
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason, superseded: s });
      }
      if (spawnOutcome.kind === "yielded") {
        // W1-T8141: a pending recycle ended the round; spawnFixWorkerBounded kept the work. No fix.dispatch, no strike.
        const y = spawnOutcome.yielded;
        deps.log("fix.done", { ...fixReceipt.joinFields(), round_id: roundId, head_sha: priorHeadSha,
          ...(deps.branchClaim ? { branch_claim_run_id: deps.branchClaim.id() } : {}),
          strike: attempt, round, subtype: "round_yielded", trigger: y.trigger, recovery_ref: y.recoveryRef ?? null,
          index_recovery_ref: y.indexRecoveryRef ?? null,
          cost_usd: y.costUsd, elapsed_ms: spawnOutcome.elapsedMs });
        // `keepError` also names a worker that did not stop.
        if (y.keepError) recordUnpublishedLiveRound();
        else await recordEarlyFixLearningsOutcome();
        deps.branchClaim?.release();
        const kept = [y.recoveryRef && `work kept at ${y.recoveryRef}`, y.indexRecoveryRef && `staged work kept at ${y.indexRecoveryRef}`]
          .filter(Boolean).join(", ");
        const reason = `fix round yielded to a pending ${y.trigger}: ${kept
          || (y.keepError ? `work left in the worktree (${y.keepError})` : "no work to keep")}`;
        deps.say(`fix rung: strike ${attempt}/${opts.strikeCap} YIELDED, no strike spent — ${reason}: ${opts.prUrl}`);
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason,
          ...(y.keepError ? { retainWorktree: reason } : {}) });
      }
      if (spawnOutcome.kind === "abandoned") {
        deps.say(
          `fix rung: ABANDONED strike ${attempt}/${opts.strikeCap} — worker spawn exceeded its ` +
            `${spawnOutcome.elapsedMs}ms wall-clock bound (W1-T1044): ${opts.prUrl}`,
        );
        // As the spawn-infra-blocked path below: no subprocess demonstrably completed, so no strike (W1-T127).
        recordUnpublishedLiveRound();
        return finish({ outcome: "spawn_abandoned", review, strikes, retriggers, reason: "spawn wall-clock bound exceeded", spawnAbandonedElapsedMs: spawnOutcome.elapsedMs });
      }
      spawnElapsedMs = spawnOutcome.elapsedMs;
      fixResult = accountWriter(spawnOutcome.result);
      const servedFields = fixReceipt.ledgerFields(fixResult);
      learnedArms?.settle?.(fixServedArm(servedFields, fixResult));
      if (fixResult.spawnWithheld) {
        const withheld = finishWithheldSpawn(fixResult.spawnWithheld, "worker-start", priorHeadSha, roundId, fixReceipt.joinFields());
        recordFixLearningsOutcome("no_push");
        return withheld;
      }
      if (fixResult.notStarted === undefined) workerTurnTaken = true;
      if (fixResult.notStarted === "admission-abandoned") {
        if (recheck) await recheck.refresh(roundId);
        deps.log("fix.done", { ...fixReceipt.joinFields(), round_id: roundId, head_sha: priorHeadSha,
          ...(deps.branchClaim ? { branch_claim_run_id: deps.branchClaim.id() } : {}),
          strike: attempt, round, subtype: "admission_abandoned", worker_exit: "not_spawned",
          admission_since_ms: fixResult.admissionSinceMs, cost_usd: 0, num_turns: 0 });
        recordFixLearningsOutcome("no_push");
        deps.branchClaim?.release();
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "admission-abandoned",
          standDownReason: "fix admission abandoned before a worker started" });
      }
      roundModelFields = { requested_model: fixArgs.model ?? null, served_model: fixResult.servedModel ?? null,
        ...(fixResult.servedModel == null ? { served_model_reason: fixResult.servedModelReason ??
          "the provider reported no served model for this call" } : {}) };
    } catch (e) {
      if (!isSpawnInfraBlockedError(e)) {
        recordUnpublishedLiveRound();
        throw e;
      }
      recordFixLearningsOutcome("no_push");
      // No subprocess, nothing billed: an INFRA $0 line, never `fix.dispatch` (the only step `priorStrikesFor` counts),
      // separating "task expensive" from "host broken" (W1-T127 iii).
      deps.log("fix.spawn_infra_blocked", {
        attempt,
        reason: e.message,
        cost_usd: 0,
        cost_tag: LEDGER_COST_TAG_INFRA,
      });
      deps.say(
        `fix rung: strike ${attempt}/${opts.strikeCap} REFUSED — spawn infrastructure blocked, not counted as a ` +
          `strike: ${e.message}`,
      );
      throw e;
    } finally {
      // A spawn that never returned a result names no serving arm; a settled decision is not written twice.
      learnedArms?.settle?.(undefined);
    }
    const editsAfterWorker = editsBeforeWorker === undefined ? undefined : await worktreeContentTree(opts.worktreePath, deps.say);
    const workerSavedEdits = editsAfterWorker !== undefined && editsAfterWorker !== editsBeforeWorker;

    // W1-T5999: a worker killed by a signal that left no edits or commits is not a refusal: no
    // `fix.dispatch`/`fix.commit_refused`, so `fixRoundTally` counts nothing (as W1-T2402).
    if (fixWorkerEndedBySignal(fixResult) && !(deps.worktreeHasUncommittedChanges ?? host.worktreeHasUncommittedChanges)(opts.worktreePath) &&
      (roundStartSha === undefined || (deps.commitsAhead ?? host.commitsAhead)(opts.worktreePath, roundStartSha) === 0)) {
      if (recheck) await recheck.refresh(roundId);
      deps.log("fix.done", {
        ...fixReceipt.ledgerFields(fixResult),
        round_id: roundId,
        ...(deps.branchClaim ? { branch_claim_run_id: deps.branchClaim.id() } : {}),
        head_sha: priorHeadSha,
        strike: attempt,
        round,
        session_id: fixResult.sessionId,
        subtype: "signal_terminated",
        worker_subtype: fixResult.subtype,
        worker_exit: "signal",
        worker_exit_signal: fixResult.exit.signal,
        cost_usd: fixResult.costUsd,
        num_turns: fixResult.numTurns,
        elapsed_ms: spawnElapsedMs,
      });
      recordFixLearningsOutcome("no_push");
      deps.branchClaim?.release();
      deps.say(`fix rung: strike ${attempt}/${opts.strikeCap} worker TERMINATED BY SIGNAL (${fixResult.subtype}) — ` +
        `not a commit refusal, no strike spent: ${opts.prUrl}`);
      return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "fix worker terminated by signal",
        standDownReason: `the fix worker was terminated by a signal (${fixResult.subtype}) before it finished` });
    }

    const checkRoundCensus = async () => host.checkFixCensusSnapshotAsync(opts.worktreePath, await censusSnapshotForCheck(opts.worktreePath,
      censusSnapshotPath, currentMergeConflict !== undefined, deps.writeFixCensusSnapshot, deps.log), deps.log);
    let censusCheck = await checkRoundCensus();
    // W1-T16295: the report text a proof amendment is read from, extended by each answered turn below.
    let fixReport = workerTranscript(fixResult);
    let proofAnchorReport = fixReport;
    const checkRoundRename = async (head?: "HEAD") => {
      const base = renameDodgeBaseSha ?? roundStartSha;
      return base === undefined ? undefined : renameDodgeAt(base, head, evidence, proofAnchorReport);
    };
    let renameRefusal = await checkRoundRename();
    // The one-week trial of fix-pin-request.ts, asked before the turn below tells the worker to restore the assertion.
    const pinBase = renameDodgeBaseSha ?? roundStartSha;
    const pinAmendment = renameRefusal === undefined || pinBase === undefined || fixResult.isError ? undefined
      : await requestReplacedPins({ refusal: renameRefusal, base: pinBase, evidence, report: proofAnchorReport, headSha: priorHeadSha, roundId, ledger: roundLedger });
    // W1-T15498: a refused change is answered once in the worker's own session, so it costs a turn, not a strike. The
    // same check decides the commit afterwards: a tree still refused keeps today's refusal and pushes nothing.
    let renameTurnCostUsd = 0;
    const savedProofRemovals = async () => {
      if (!fixHarnessOwnsGit || pinBase === undefined) return [];
      const names = (opts.task.acceptance ?? []).flatMap(({ proof }) => {
        const parsed = proof && parseWhitelistedProof(proof, opts.reviewBase);
        return parsed && parsed.kind === "test" && parsed.nameFiltered ? [parsed.label] : [];
      });
      if (names.length === 0) return [];
      return readProofAssertionRemovals(opts.worktreePath, pinBase, undefined, names,
        detail => deps.log("fix.round_commits_read_error", { round_id: roundId, site: "rung.proof_assertions", ...detail }));
    };
    let proofRemovals = renameRefusal === undefined ? await savedProofRemovals() : [];
    const repairRefusal = renameRefusal ?? (proofRemovals.length > 0 ? ASSERTION_REMOVED_REASON : undefined);
    const renameInstruction = repairRefusal === undefined ? undefined : changeRefusalInstruction(repairRefusal);
    if (pinAmendment === undefined && repairRefusal !== undefined && renameInstruction !== undefined && fixResult.sessionId) {
      const refused = repairRefusal;
      const row = { round_id: roundId, pr_url: opts.prUrl, strike: attempt, refusal: refused };
      const renameDodge = refused.startsWith(CENSUS_RENAME_DODGE);
      const repairPrompt = [
        `THIS ROUND'S CHANGE WAS REFUSED — ${renameDodge ? renameRefusalExcerpt(refused) : refused}`,
        ...proofRemovals.flatMap(removedAssertionLines),
        renameInstruction,
        ...(renameDodge ? [
          `Compare your edits with ${pinBase}. Restore the original names or expressions at the census-visible sites and keep the functional fix.`,
          "Use the reader locations to understand the required source shape. Keep the readers and baselines intact, and work within the original scope.",
        ] : []),
        "Change the worktree so this check passes, then end with your REPORT.",
      ].join("\n");
      try {
        const turnReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}-rename-dodge`,
          systemClock.now()), fixLaneBenchmarkWork(opts.task, deps.ledgerPath), { prUrl: opts.prUrl, roundId });
        const turn = await settledFollowUpSpawn(learnedArms, turnReceipt, host.spawnFixWorkerBounded({ ...deps, spawn: turnReceipt.spawn }, {
          ...fixArgs, ...(renameDodge ? { promptTemplate: undefined } : {}),
          prompt: renameDodge ? repairPrompt : [prompt, "", repairPrompt].join("\n"),
          resumeSessionId: fixResult.sessionId, continuation: workerContinuation(fixResult, prompt, opts.worktreePath),
        }, { runId: opts.runId, taskId: opts.taskId, snapshot: { headSha: priorHeadSha, failingChecks: [] } }));
        if (turn.kind === "spawned" && turn.result.notStarted === undefined) {
          const answer = accountWriter(turn.result);
          renameTurnCostUsd = answer.costUsd ?? 0;
          const answerReport = workerTranscript(answer);
          // A rename repair answers the refusal, not the worker's earlier design decision. Keep that
          // decision unless the repair turn itself names a design blocker for this same finding.
          if (anchoredFixOutcome(answerReport)?.kind === "NEEDS_DESIGN") fixReport = `${fixReport}\n${answerReport}`;
          renameRefusal = await checkRoundRename();
          proofRemovals = await savedProofRemovals();
        }
        deps.log("fix.rename_dodge_turn", { ...row, outcome: turn.kind !== "spawned" ? turn.kind : renameRefusal === undefined && proofRemovals.length === 0 ? "cleared" : "still_refused",
          ...(renameRefusal !== undefined && renameRefusal !== refused ? { refusal_after: renameRefusal } : {}) });
      } catch (error) {
        deps.log("fix.rename_dodge_turn", { ...row, outcome: "failed", reason: String((error as Error)?.message ?? error).slice(0, 500) });
      }
    }

    // W1-T3727/W1-T4458 (ii): commit shell-less edits before reading/pushing commits; the helper preserves worker commits.
    let harnessCommitRefusalReason = renameRefusal;
    let harnessCommitUndeclared: readonly string[] = [];
    let harnessCommitMarkerFiles: readonly string[] = [];
    let harnessCommittedSha: string | undefined;
    let harnessCommitLeftOut: readonly string[] = [];
    let ownRows: string[] = [];
    // W1-T16028: instrument paths this round's exact STALE-removal judgment admitted; the harness may stage them.
    let admittedInstrumentPaths: readonly string[] = [];
    const fixLeftEdits = () => (deps.worktreeHasUncommittedChanges ?? host.worktreeHasUncommittedChanges)(opts.worktreePath);
    // W1-T14420: the PR's own Remudero-Task id, read once, only when a harness commit builds its message; `undefined` for
    // none, two conflicting ids, or a failed read (logged, no pr_url). Body via the wired `fetchPrBody`; history only if it names none.
    let prTaskIdRead: Promise<string | undefined> | undefined;
    const readPrTaskId = (): Promise<string | undefined> => prTaskIdRead ??= (async () => {
      const fetchBody = deps.fetchPrBody;
      if (!fetchBody) return undefined;
      try {
        const body = await fetchBody(opts.prUrl);
        // The branch's own history ends where this round began: the PR's commits, never a later or foreign HEAD.
        const history = /^Remudero-Task:[ \t]*\S+[ \t]*$/m.test(body) || roundStartSha === undefined ? []
          : (await hostWorktreeGitAsync(opts.worktreePath, ["log", "--format=%B%x00", `origin/main..${roundStartSha}`])).split("\0");
        return prOwnTaskId(body, history);
      } catch (error) {
        // Keep this row stable across worktrees: git's thrown message embeds the synthetic
        // fixture's round-start SHA when origin/main is unavailable.
        const reason = error instanceof Error ? "PR task trailer could not be read" : "PR task trailer read failed";
        deps.log("fix.pr_task_id_unreadable", { task_id: opts.taskId,
          reason });
        return undefined;
      }
    })();
    const harnessCommit = async (report: string, options: Pick<Parameters<typeof host.harnessCommitForShellLessWorker>[0], "subjectSource" | "derivedCommit" | "fixOutcome"> = {}, candidate?: { branch: string; base: string }) => {
      const refusal = renameRefusal ?? censusCheck?.refusal?.text;
      if (refusal) {
        harnessCommitRefusalReason = refusal;
        return 0;
      }
      return (deps.harnessCommitForShellLessWorker ?? host.harnessCommitForShellLessWorker)({
        harnessOwnsGit: candidate !== undefined || fixHarnessOwnsGit,
        commitCount: candidate || (opts.guardRoundHead && fixHarnessOwnsGit) || roundStartSha === undefined ? 0 : (deps.commitsAhead ?? host.commitsAhead)(opts.worktreePath, roundStartSha),
        ...(candidate ? { priorHeadSha: candidate.base, branch: candidate.branch }
          : opts.guardRoundHead ? { priorHeadSha: censusRefusalIsCurrent() ? roundStartSha ?? roundBase.baseSha : roundBase.baseSha, branch: opts.branch } : {}),
        report,
        worktreePath: opts.worktreePath,
        // The prompt and pre-strike guard already permit repairs to the inherited PR diff.
        // Use that same captured baseline here; a worker's newly added paths never enter it.
        declaredPaths: [...fixDeclaredPaths, ...ownRows, ...admittedInstrumentPaths],
        acceptance: opts.task.acceptance,
        admitTests: admitFixTests,
        ...options,
        leftEdits: fixLeftEdits,
        assignmentId: fixResult.selectionAssignmentId,
        prTaskId: readPrTaskId,
        requireMergeHead: currentMergeConflict !== undefined,
        log: deps.log,
        say: deps.say,
        onRefusal: (reason, undeclared = [], markerFiles = []) => {
          harnessCommitRefusalReason = reason;
          harnessCommitUndeclared = undeclared;
          harnessCommitMarkerFiles = markerFiles;
        },
        onCommit: (sha, undeclared) => {
          harnessCommittedSha = sha;
          harnessCommitLeftOut = undeclared ?? [];
        },
      });
    };
    let outcome = anchoredFixOutcome(fixReport);
    const attributeRed = async (outcome: TypedFixOutcome | undefined) => outcome?.kind !== "NEEDS_SCOPE" ? undefined : readRedAttribution({
      failingTestFiles: baseReproductionFiles(priorCiFailures ?? []), headSha: priorHeadSha, prNumber, ledger: roundLedger, rerunReproduced: refutedFlake,
      isHarnessPath: isCiHarnessPath, mainTip: () => deps.readMainTip ? deps.readMainTip() : host.mainTipViaGit(opts.worktreePath),
      changedPaths: async (main, head) => (await hostWorktreeGitAsync(opts.worktreePath, ["diff", "--name-only", "-z", `${main}...${head}`])).split("\0").filter(Boolean),
      closure: host.buildImportClosureRead(opts.worktreePath, deps.log),
      readTestText: (head, file) => hostWorktreeGitAsync(opts.worktreePath, ["show", `${head}:${file}`]),
      namedInClosure: async (head, files, needles) => new Set((await hostWorktreeGitAsync(opts.worktreePath, ["grep", "-ohF", ...needles.flatMap((n) => ["-e", n]), head, "--", ...files])
        .catch((error: { code?: unknown }) => { if (error.code === 1) return ""; throw error; })).split("\n").filter(Boolean)),
    });
    const admitUnfiledOwnDiff = (action: ReturnType<typeof decideFixOutcomeAction>): ReturnType<typeof decideFixOutcomeAction> => {
      if (unfiledScope && action.kind === "scope-needed" &&
          action.paths.every((path) => baselineDiffFiles?.includes(path) || unfiledGrantedFiles.includes(path))) {
        const granted = action.paths.filter((path) => baselineDiffFiles?.includes(path) !== true);
        deps.log("fix.scope_amendment", { outcome: granted.length > 0 ? "unfiled-granted" : "unfiled-own-diff", paths: action.paths,
          head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId,
          ...(granted.length > 0 ? { granted_paths: granted, issue_url: unfiledGrant!.issueUrl, grant_origin: unfiledGrant!.origin } : {}) });
        return { kind: "commit" };
      }
      return action;
    };
    // W1-T13378: a NEEDS_SCOPE naming only verb registrations the worker filled with the PR's own verb rows is a commit.
    const admitOwnVerbRows = (action: ReturnType<typeof decideFixOutcomeAction>): ReturnType<typeof decideFixOutcomeAction> => {
      if (action.kind !== "scope-needed" || !action.paths.every((path) => ownRows.includes(path))) return action;
      deps.log("fix.scope_amendment", { outcome: "registration-admitted", paths: action.paths, head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId });
      return { kind: "commit" };
    };
    const readWorkerPaths = () => hostWorktreeGitAsync(opts.worktreePath,
      ["status", "--porcelain", "-z", "--no-renames", host.GIT_UNTRACKED_FILES_ALL]).then(host.workerChangedPaths, () => undefined);
    /** W1-T20798: every saved path is one the harness may commit, and the worker named the commit it wants. */
    const savedNamedRepair = async (): Promise<boolean> => {
      if (!fixHarnessOwnsGit || proofRepairRound || !workerSavedEdits || censusCheck?.refusal !== undefined ||
          !/^[a-z]+(?:\([^)]+\))?!?: \S/.test(anchoredCommitMessage(fixReport) ?? "")) return false;
      const changed = await readWorkerPaths();
      return changed !== undefined && changed.length > 0 && changed.every((path) => fixDeclaredPaths.includes(path) ||
        (admitFixTests && path.startsWith("test/") && !refusedTests().includes(path)));
    };
    const decideRoundAction = async (): Promise<ReturnType<typeof decideFixOutcomeAction>> => {
      // The host census offers a fixture repair before an exception. Retry that repair once;
      // this is feedback to the worker, never a grant to widen DECLARED.
      if (outcome?.kind === "NEEDS_SCOPE" && outcome.paths.length === 1 &&
          outcome.paths[0] === "test/host-capability-fixtures.test.ts#DECLARED" &&
          admitFixTests && !unfiledScope && !proofRepairRound && !fixResult.isError && scopeCorrection === undefined) {
        return { kind: "tests-admitted", paths: outcome.paths };
      }
      if (outcome?.kind === "NEEDS_SCOPE" && outcome.paths.some(path => /^(?:test|scripts)\/.+\.[cm]?[jt]sx?#.+$/.test(path))) {
        return outcome.paths.every(path => unfiledGrant?.paths.includes(path))
          ? { kind: "commit" as const }
          : { kind: "scope-needed" as const, paths: outcome.paths, testPaths: [] };
      }
      ownRows = fixHarnessOwnsGit && !proofRepairRound ? await ownVerbRows() : [];
      // W1-T15884: a path the scope amendment merged for this round already admits is the amended contract's, whether or not
      // the catalog was readable; only a path it does not admit is a new refusal.
      const mergedAdmitted = outcome?.kind === "NEEDS_SCOPE" && verifiedScopePaths.length > 0
        ? outcome.paths.filter(path => verifiedScopePaths.includes(path) &&
          changedPathsOutsideDeclaredFiles([path], roundDeclaredFiles()).length === 0 && (roundDeclaredFiles()?.length ?? 0) > 0) : [];
      const roundOutcome: typeof outcome = outcome?.kind === "NEEDS_SCOPE" && mergedAdmitted.length > 0 &&
          mergedAdmitted.length < outcome.paths.length
        ? { kind: "NEEDS_SCOPE", paths: outcome.paths.filter(path => !mergedAdmitted.includes(path)) } : outcome;
      if (roundOutcome !== outcome) deps.log("fix.scope_amendment", { outcome: "merged-amendment-applied", paths: mergedAdmitted,
        held_paths: roundOutcome?.kind === "NEEDS_SCOPE" ? roundOutcome.paths : [], head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId });
      const attribution = await attributeRed(roundOutcome);
      const paths = roundOutcome?.kind === "NEEDS_SCOPE"
        ? roundOutcome.paths.filter(path => !admitFixTests || !path.startsWith("test/") || refusedTests().includes(path)) : [];
      const declaredAtMain = !unfiledScope && paths.length > 0
        ? await scopeDeclaredAtCatalogMain(opts.taskId, paths) : undefined;
      const declaredFiles = roundDeclaredFiles();
      const outsideRoundContract = declaredFiles?.length
        ? changedPathsOutsideDeclaredFiles(paths, declaredFiles) : paths;
      const hasInScopeEdits = attribution?.kind === "diff-cannot-reach" &&
        (await readWorkerPaths())?.some((path) => fixDeclaredPaths.includes(path)) === true;
      const action = decideFixOutcomeAction(roundOutcome, {
        admitTests: admitFixTests, refusedTests: refusedTests(), attribution, declaredAtMain, outsideRoundContract, hasInScopeEdits,
        hasWorktreeEdits: roundOutcome?.kind === "NEEDS_SCOPE" && paths.length === 0 ? fixLeftEdits() : undefined,
        mergesMain: currentMergeConflict !== undefined && merged?.started === true,
        savedRepair: roundOutcome?.kind === "FLAKE" && await savedNamedRepair(),
      });
      if (action.kind === "tests-admitted") {
        const correctedPaths = scopeCorrection?.paths;
        return correctedPaths && action.paths.every(path => correctedPaths.includes(path))
          ? { kind: "scope-needed", paths: action.paths, testPaths: [] } : action;
      }
      return admitUnfiledOwnDiff(admitOwnVerbRows(action));
    };
    let fixAction = await decideRoundAction();
    let censusRetry: "cleared" | "still-refused" | "not-spawned" | undefined;
    let censusRetryCostUsd = 0;
    let retryRefusal: CensusPushRefusal | undefined;
    const savedEditsRefusal = censusCheck?.refusal;
    if (savedEditsRefusal && censusRefusalRepairable(savedEditsRefusal, {
      harnessCommits: fixHarnessOwnsGit, leftEdits: fixHarnessOwnsGit && workerSavedEdits && fixLeftEdits(),
      action: outcome?.kind === "NEEDS_SCOPE" ? "scope-needed" : fixAction.kind,
    })) {
      censusRetry = "not-spawned";
      if (fixResult.sessionId) {
        const turnReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}-census`,
          systemClock.now()), fixLaneBenchmarkWork(opts.task, deps.ledgerPath), { prUrl: opts.prUrl, roundId });
        const turn = await settledFollowUpSpawn(learnedArms, turnReceipt, host.spawnFixWorkerBounded({ ...deps, spawn: turnReceipt.spawn }, {
          ...fixArgs, promptTemplate: undefined, prompt: [prompt, ...censusRetryLines(savedEditsRefusal)].join("\n"),
          resumeSessionId: fixResult.sessionId, continuation: workerContinuation(fixResult, prompt, opts.worktreePath),
        }, { runId: opts.runId, taskId: opts.taskId, snapshot: { headSha: priorHeadSha, failingChecks: (priorCiFailures ?? []).map(f => f.name) } }))
          .catch((error: unknown) => {
            deps.say(`fix rung: census retry could not spawn: ${String(error)}`);
            return { kind: "not-spawned" } as const;
          });
        // A turn the worker never started (a fleet hold, an abandoned admission) leaves the first refusal deciding.
        if (turn.kind === "spawned" && turn.result.notStarted === undefined) {
          const answer = accountWriter(turn.result);
          censusRetryCostUsd = answer.costUsd ?? 0;
          censusCheck = await checkRoundCensus();
          retryRefusal = censusCheck?.refusal;
          censusRetry = retryRefusal === undefined ? "cleared" : "still-refused";
          fixReport = `${fixReport}\n${workerTranscript(answer)}`;
          proofAnchorReport = fixReport;
          outcome = anchoredFixOutcome(fixReport);
          fixAction = await decideRoundAction();
          if (censusRetry === "cleared") harnessCommitRefusalReason = renameRefusal = await checkRoundRename();
        }
      }
    }
    if (retryRefusal) harnessCommitRefusalReason = retryRefusal.text;
    const censusRetryFields = censusRetry === undefined ? {} : { census_retry: censusRetry };
    // Scope requests surviving catalog and attribution checks may use saved edits the commit path permits; other
    // paths need an exact grant in the verified amendment.
    const declaredAfterRecovery = fixAction.kind === "scope-declared" && verifiedScopePaths.length > 0;
    const repairPaths = fixAction.kind === "scope-needed" || (fixAction.kind === "scope-declared" && declaredAfterRecovery)
      ? fixAction.paths : undefined;
    const scopeRepair = !retryRefusal && repairPaths !== undefined && fixHarnessOwnsGit && !fixResult.isError &&
      !unfiledScope && !proofRepairRound && (currentMergeConflict === undefined || conflictRepairMainSha !== undefined) &&
      baselineDiffFiles !== undefined && baselineDiffFiles.length > 0 && fixScopeRegime(opts.task.files, baselineDiffFiles) === "files" &&
      repairPaths.every(path => !protectedScopePath(path) && (Object.hasOwn(REGENERABLE_ARTIFACT_GENERATORS, path) ||
        verifiedScopePaths.includes(path) || declaredAfterRecovery))
      ? resolvedScopeRepair(opts.worktreePath, repairPaths, protectedScopePath, host, scopeMergeRecovery, protectedScopeMerge)
      : undefined;
    if (scopeRepair && fixAction.kind === "scope-declared") {
      deps.log("fix.scope_amendment", { outcome: "already-declared", paths: fixAction.paths, record_commit: fixAction.commit,
        catalog: opsTask ? "ops" : "public", recovered_paths: verifiedScopePaths, head_sha: priorHeadSha, pr_number: prNumber,
        round_id: roundId, ...(scopeRepair.kind === "push-merge" ? { merge_sha: scopeRepair.head, supplied_by_merge: true } : {}) });
      fixAction = { kind: "commit" };
      outcome = { kind: "FIXED" };
    }
    if (scopeRepair && fixAction.kind === "scope-needed") {
      deps.log("fix.scope_amendment", {
        outcome: fixAction.paths.some(path => verifiedScopePaths.includes(path)) ? "merged-scope-admitted" : "regenerable-admitted",
        paths: fixAction.paths, head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId,
        attribution: fixAction.attribution?.kind, attribution_reason: fixAction.attribution?.reason,
        ...(scopeRepair.kind === "push-merge" ? { merge_sha: scopeRepair.head, supplied_by_merge: true } : {}),
      });
      fixAction = { kind: "commit" };
      outcome = { kind: "FIXED" };
    }
    // W1-T8524: one derived subject for every round that left edits; the task title is the last source.
    const roundDerivedCommit = () => derivedFixCommit([priorCiFailures?.[0]?.name, unmet[0]?.claim, gateFailuresNow?.[0]?.reason, opts.task.title]
      .find((source) => source !== undefined && source.trim().length > 0), opts.prUrl);
    const outcomeCommitOptions = () => ({ fixOutcome: outcome?.kind,
      derivedCommit: outcome?.kind === "FIXED" ? roundDerivedCommit() : undefined });
    // W1-T4450/W1-T5325: preserve edits without COMMIT_MESSAGE; non-resumable writers get a fallback subject immediately.
    const derivedFirst = fixHarnessOwnsGit && (fixResult.provider ?? fixArgs.mountProvider) !== undefined && fixLeftEdits()
      ? roundDerivedCommit()
      : undefined;
    // W1-T16028: a NEEDS_SCOPE naming only instrument paths is this round's repair when its edit removes exactly the
    // STALE writeOnly entries.
    let staleRemoval: { head?: string; blocked: string[] } | undefined;
    if (!retryRefusal && !scopeRepair && fixAction.kind === "scope-needed" && fixAction.paths.length > 0 &&
        fixAction.paths.every(isUngrantableInstrumentPath) && fixAction.paths.some(isSelfServeBaseline) &&
        roundStartSha !== undefined && currentMergeConflict === undefined &&
        !unfiledScope && !proofRepairRound && renameRefusal === undefined && censusCheck?.refusal === undefined && !fixResult.isError) {
      const paths = fixAction.paths;
      const round = { worktreePath: opts.worktreePath, roundStartSha };
      let verdict = await instrumentScopeForRound(paths, round);
      let head: string | undefined;
      if (verdict.blocked.length === 0) {
        admittedInstrumentPaths = verdict.admitted;
        try {
          const base = (await hostWorktreeGitAsync(opts.worktreePath, ["rev-parse", "HEAD"])).trim();
          head = (await commitPartialScopeRepair(opts.worktreePath, base, opts.guardRoundHead ? opts.branch : undefined, [], async (branch) => {
            await harnessCommit(fixReport, { fixOutcome: "FIXED", derivedCommit: roundDerivedCommit() }, { branch, base });
            return harnessCommittedSha;
          }, opts.partialRepairTypecheck, true, async (candidate) => {
            verdict = await instrumentScopeForRound(paths, { ...round, headSha: candidate });
            return verdict.admitted;
          }))?.head;
        } catch (error) {
          verdict = { blocked: [...paths], admitted: [], reason: `the candidate could not be committed: ${String(error)}` };
        }
      }
      staleRemoval = { head, blocked: head === undefined ? [...paths] : [] };
      deps.log("fix.scope_amendment", { outcome: head === undefined ? "stale-removal-refused" : "stale-removal-admitted", paths,
        head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId,
        ...(head === undefined ? { reason: verdict.reason ?? harnessCommitRefusalReason ?? "the candidate kept another instrument edit" } : { candidate_sha: head }) });
      if (head === undefined) {
        // A refused judgment leaves the round exactly as it was: the private candidate was never installed.
        admittedInstrumentPaths = [];
        harnessCommittedSha = undefined;
        harnessCommitLeftOut = [];
        harnessCommitRefusalReason = undefined;
      } else {
        harnessCommittedSha = head;
        for (const path of admittedInstrumentPaths) if (isSelfServeBaseline(path)) selfServeOffered.add(path);
        fixAction = { kind: "commit" };
        outcome = { kind: "FIXED" }; // The installed candidate supplies the fix.
      }
    }
    // A clean, verified merge already supplies the fix. Keep the census and rename refusals active.
    const requiresCommit = !retryRefusal && (fixAction.kind === "legacy" || fixAction.kind === "commit") && staleRemoval?.head === undefined &&
      (scopeRepair?.kind !== "push-merge" || censusCheck?.refusal !== undefined || renameRefusal !== undefined);
    const firstOptions = outcomeCommitOptions();
    let harnessCommitCount = requiresCommit ? await harnessCommit(fixReport, {
      ...firstOptions, derivedCommit: firstOptions.derivedCommit ?? derivedFirst,
    }) : 0;
    if (harnessCommitCount === 0 && harnessCommitRefusalReason === host.MISSING_COMMIT_MESSAGE_REASON && fixLeftEdits()) {
      deps.log("fix.commit_line_requested", { strike: attempt, round });
      deps.say("fix rung: no COMMIT_MESSAGE line in the report — resuming the worker's session once to ask for it");
      const askReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}-ask`, systemClock.now()), fixLaneBenchmarkWork(opts.task, deps.ledgerPath),
        { prUrl: opts.prUrl, roundId });
      const asked = await settledFollowUpSpawn(learnedArms, askReceipt, host.spawnFixWorkerBounded(
        { ...deps, spawn: askReceipt.spawn },
        {
          ...fixArgs,
          // W1-T12152: a different prompt, so the fix round's template is not its revision.
          promptTemplate: undefined,
          prompt: host.missingCommitLinePrompt({
            provider: fixResult.provider ?? fixArgs.mountProvider,
            tools: fixArgs.tools,
            title: opts.task.title,
            report: fixReport,
            worktreePath: opts.worktreePath,
            declaredPaths: opts.task.files ?? [],
          }),
          resumeSessionId: fixResult.sessionId,
          continuation: workerContinuation(fixResult, prompt, opts.worktreePath),
        },
        { runId: opts.runId, taskId: opts.taskId, snapshot: { headSha: priorHeadSha, failingChecks: (priorCiFailures ?? []).map((f) => f.name) } },
      ));
      const answer = asked.kind === "spawned" ? deps.account(asked.result) : undefined;
      deps.log("fix.commit_line_answered", {
        strike: attempt,
        outcome: asked.kind,
        ...(answer ? { ...askReceipt.ledgerFields(answer), session_id: answer.sessionId, cost_usd: answer.costUsd, num_turns: answer.numTurns } : {}),
      });
      renameRefusal = await checkRoundRename();
      if (answer) {
        harnessCommitRefusalReason = renameRefusal;
        harnessCommitUndeclared = [];
        // The last outcome in the resumed report can explicitly authorize a derived subject.
        const answeredReport = `${fixReport}\n${workerTranscript(answer)}`;
        proofAnchorReport = answeredReport;
        outcome = anchoredFixOutcome(answeredReport);
        fixAction = await decideRoundAction();
        if (["legacy", "commit"].includes(fixAction.kind)) {
          harnessCommitCount = await harnessCommit(answeredReport, { subjectSource: "re-asked", ...outcomeCommitOptions(), derivedCommit: roundDerivedCommit() });
        }
      } else if (asked.kind === "abandoned") {
        // W1-T8524: a re-ask that could not finish commits the edits under the derived subject; it never refuses them.
        harnessCommitRefusalReason = undefined;
        harnessCommitCount = await harnessCommit(fixReport, { ...firstOptions, derivedCommit: roundDerivedCommit() });
      }
    }
    // W1-T5544: refuse without a strike if proof repair lacks a commit, exceeds test scope, or fails head/base discrimination.
    // A clean NEEDS_DESIGN hand-off owes no test commit; its proof amendment is handled below.
    const proofRepairHandOff = proofRepairRound && fixAction.kind === "hand-off" && roundStartSha !== undefined &&
      (deps.commitsAhead ?? host.commitsAhead)(opts.worktreePath, roundStartSha) === 0 && !fixLeftEdits();
    if (proofRepairRound && proofDiscriminationNow && !proofRepairHandOff && !(harnessCommitRefusalReason !== undefined && harnessCommitCount === 0)) {
      const gate = await (deps.proofRepairRoundRefusal ?? host.proofRepairRoundRefusalInWorktree)({
        worktreePath: opts.worktreePath,
        roundStartSha,
        stageable: proofRepairStageable,
        proofs: proofDiscriminationNow.proofs.map((p) => p.proof),
        childStore: { log: deps.log },
      });
      if (gate !== undefined) {
        harnessCommitRefusalReason = gate.reason;
        harnessCommitUndeclared = gate.undeclared;
        harnessCommitCount = 0;
      }
    }
    let harnessCommitRefused = harnessCommitRefusalReason !== undefined && harnessCommitCount === 0;
    const mergeCommitRefused = harnessCommitRefused && harnessCommitRefusalReason === host.MERGE_HEAD_ABSENT_REASON;
    if (mergeCommitRefused) consecutiveMergeRefusalReasons.push(host.MERGE_HEAD_ABSENT_REASON);
    else consecutiveMergeRefusalReasons.length = 0;
    // W1-T5227: leftover conflict markers mean an unresolved conflict. The merge stays pending, so the next strike is a
    // merge-conflict round; exhaustion reports merge_conflict_unresolved.
    const markerCommitRefused = harnessCommitRefused && harnessCommitMarkerFiles.length > 0;
    if (markerCommitRefused && currentMergeConflict === undefined) {
      currentMergeConflict = {
        files: harnessCommitMarkerFiles.map((path) => ({ path, oursDeleted: 0, theirsDeleted: 0 })),
        oursLog: "",
        theirsLog: "",
      };
    }

    // W1-T2610: capture the expected commit before ledger and follow-up I/O. Push detects a rewind, and plan filing requires a readable head.
    let expectedHeadShaForPush = harnessCommittedSha ?? (scopeRepair?.kind === "push-merge" ? scopeRepair.head : undefined);
    try {
      expectedHeadShaForPush ??= hostWorktreeGit(opts.worktreePath, ["rev-parse", "HEAD"]).trim();
    } catch {
      // best-effort — see comment above.
    }

    if (fixMode === "reviewer-unmet") await recordFindingDispositions({ report: proofAnchorReport, unmet, ledger: roundLedger,
      taskId: opts.taskId, prUrl: opts.prUrl, roundId, strike: attempt, worktreePath: opts.worktreePath, headSha: priorHeadSha,
      roundHeadSha: expectedHeadShaForPush, log: deps.log });

    const filingRefusal = await filingRoundRefusal(priorHeadSha, expectedHeadShaForPush);
    if (recheck) await recheck.refresh(roundId);
    if (filingRefusal) {
      deps.log("fix.commit_refused", { round_id: roundId, head_sha: priorHeadSha, reason: filingRefusal, ...censusRetryFields });
      deps.log("fix.done", { round_id: roundId, head_sha: priorHeadSha, subtype: "commit_refused", ...censusRetryFields,
        ...(censusRetryCostUsd > 0 ? { cost_usd: (fixResult.costUsd ?? 0) + censusRetryCostUsd } : {}) });
      await recordEarlyFixLearningsOutcome();
      deps.branchClaim?.release();
      return finish({ outcome: "stood_down", review, strikes, retriggers, reason: filingRefusal, standDownReason: filingRefusal });
    }

    // Classify this round's commits before charging a strike (W1-T127, W1-T2403), against the pre-spawn head.
    // Missing or unreadable commit evidence takes ordinary repair.
    let roundCommits: FixRoundCommit[] = [];
    if (deps.readRoundCommits) {
      try {
        roundCommits = await deps.readRoundCommits(opts.worktreePath, priorHeadSha);
      } catch (e) {
        deps.log("fix.round_commits_read_error", { attempt, error: String((e as Error)?.message ?? e) });
      }
    }
    const roundIsRetrigger = !retryRefusal && !renameRefusal && (fixAction.kind === "legacy" || fixAction.kind === "commit") &&
      roundCommits.length > 0 && roundCommits.every(isRetriggerShapedCommit);
    const roundDiffEvidence = {
      diff_stat: roundCommits.map(c => c.diffStat ?? { changed_files: c.changedFiles }),
      ...(roundCommits.length > 0 && roundCommits.every(c => c.diffDigest !== undefined)
        ? { diff_digest: createHash("sha256").update(JSON.stringify(roundCommits.map(c => c.diffDigest))).digest("hex") } : {}),
    };

    if (roundIsRetrigger) {
      // Spends the capped `retriggers` count, never a `fix.dispatch` line, so strike history is not inflated.
      retriggers += 1;
      deps.log("fix.retrigger", {
        ...roundDiffEvidence,
        ...startFields(),
        round_id: roundId,
        ...retriggerShadowPrFields(opts.prUrl),
        head_sha: priorHeadSha,
        retrigger: retriggers,
        former_retrigger_cap: opts.retriggerCap ?? DEFAULT_FIX_RETRIGGER_CAP,
        strike: strikes,
        round,
        mode: fixMode,
        dispatch_red: economicsRedSet({ mode: fixMode,
          ci_failures: dropDerivativeAggregateCiFailure(priorCiFailures ?? []).map(f => f.name),
          unmet_claims: [...priorUnmetClaims], conflicted_files: conflictedFilePaths(evidence.mergeConflict) }),
        commits: roundCommits.map((c) => ({ subject: c.subject, changed_files: c.changedFiles })),
        // W1-T1219: mirrors `fix.dispatch`'s own elapsed-ms field — see its doc, above.
        elapsed_ms: spawnElapsedMs,
      });
      deps.say(
        `fix rung: retrigger ${retriggers} (${round}) — this round's own commit(s) are ` +
          `RETRIGGER-SHAPED (W1-T2403: an empty commit, or a subject naming a known-flaky re-trigger) — not ` +
          `spending strike ${attempt}/${opts.strikeCap}: ${opts.prUrl}`,
      );
    } else {
      // A newly corrected scope instruction still needs a worker round. Repeating it uses normal strike accounting.
      const scopeWithoutStrike = fixAction.kind === "scope-needed" ||
        ((fixAction.kind === "scope-declared" || fixAction.kind === "tests-admitted") && scopeCorrection === undefined);
      if (retryRefusal || (renameRefusal && !pinAmendment) || (!pinAmendment && fixAction.kind !== "scope-contract-moved" && !scopeWithoutStrike &&
          (!harnessCommitRefused || mergeCommitRefused || markerCommitRefused || censusCheck?.refusal !== undefined))) strikes = attempt;
      logFixDispatch({
        round_id: roundId,
        ...fixReceipt.joinFields(),
        ...startFields(),
        strike: attempt,
        strike_cap: opts.strikeCap,
        unmet_count: unmet.length,
        unmet_claims: unmet.map((criterion) => criterion.claim),
        ...(sameHeadUnmet.length > 0 ? { same_head_review_unmet: sameHeadUnmet.length } : {}),
        // The progress judge compares these across rounds: a FIXED round followed by the same
        // reviewer-side output is a reviewer-only failure, not a worker that needs another try.
        ...(reviewerProofFailures(unmet).length > 0 ? { reviewer_proof_failures: reviewerProofFailures(unmet) } : {}),
        round,
        mode: fixMode,
        verdict_regime: verdictRegime,
        head_sha: priorHeadSha,
        ...roundDiffEvidence,
        // W1-T1219: the spawn's own elapsed milliseconds — see spawnFixWorkerBounded's own doc.
        elapsed_ms: spawnElapsedMs,
        // W1-T17531: the approach this round was briefed with, and whether it was the round admitted past a recurred refusal.
        ...(progressApproach ? { progress_approach: progressApproach } : {}),
        ...(refusedTwiceRound ? { refused_twice_override: true } : {}),
        // The ci-friction gardener prices a ci-log round per check and test. W1-T9057: plus titles, a bounded excerpt and
        // tail origin, so drafted filings show the rounds.
        ci_failures: (currentCiFailures ?? []).map(ciFailureLedgerEntry),
        // W1-T4803: which files conflicted, so the ci-friction gardener can price each of them.
        conflicted_files: conflictedFilePaths(currentMergeConflict), ...conflictBaseField(),
      });
      if (!harnessCommitRefused) deps.say(
        currentMergeConflict !== undefined
          ? `fix rung: strike ${strikes}/${opts.strikeCap} (${round}) — dispatching ONE merge-conflict fix worker for ` +
            `${(currentMergeConflict.files ?? []).length} conflicting file(s)`
          : noReviewYet
          ? `fix rung: strike ${strikes}/${opts.strikeCap} (${round}) — dispatching ONE ci-log fix worker for ` +
            `${(currentCiFailures ?? []).length} failing check(s)`
          : `fix rung: strike ${strikes}/${opts.strikeCap} (${round}) — dispatching ONE fix worker for ` +
            `${unmet.length} unmet criteri${unmet.length === 1 ? "on" : "a"}`,
      );
    }
    sessionToResume = fixResult.sessionId;
    previousForResume = fixResult;
    let preflightRefusal: FixPreflightRefusal | undefined;
    let preflightStandDown: FixRungOutcome | undefined;
    let commitPreflight: (FixPreflightResult & { start_head_sha: string; head_sha: string }) | undefined;
    const logCommitRefusal = () => {
      const scopeAmendment = scopeAmendmentFromFixReport(fixReport);
      deps.log("fix.commit_refused", {
        round_id: roundId,
        strike: attempt,
        round,
        mode: fixMode,
        head_sha: priorHeadSha,
        reason: harnessCommitRefusalReason,
        ...(preflightRefusal ? { detail: preflightRefusal.detail, candidate_head_sha: expectedHeadShaForPush } : {}),
        ...censusRetryFields,
        ...(mergeCommitRefused ? { merge_commit_refused: true } : {}),
        fix_outcome: outcome?.kind ?? "unstated",
        ...(outcome?.kind === "FIXED" && harnessCommitRefusalReason === "the worker changed nothing" ? { fix_outcome_contradiction: true } : {}),
        ...(scopeAmendment ? { scope_amendment_detail: scopeAmendment } : {}),
        ...undeclaredPathsLedgerFields(harnessCommitUndeclared),
        ...(markerCommitRefused ? { conflict_marker_files: harnessCommitMarkerFiles } : {}),
      });
    };
    if (retryRefusal || (harnessCommitRefused && !renameRefusal && fixAction.kind !== "scope-needed")) logCommitRefusal();
    const fixClaimFields: Record<string, unknown> = {};
    // W1-T6003: a claim released before this round's fix.done (the flake path's CI wait) is still named on it.
    let releasedClaimId: string | undefined;
    // W1-T13991: the claim this round kept, never released, from before its fix.done into its CI wait for its own push.
    let keptForWait: { headSha: string; claimRunId: string } | undefined;
    const releaseRoundClaim = (): void => {
      releasedClaimId ??= deps.branchClaim?.id();
      deps.branchClaim?.release();
    };
    let workerProofResults: FixProgressWorkerProofResult[] = [];
    let additionalFixCostUsd = renameTurnCostUsd + censusRetryCostUsd;
    const logFixDoneRow = (pushedHeadSha?: string, subtype?: string, landing?: FixRoundLanding, waitFields?: Record<string, unknown>) => deps.log("fix.done", {
      ...fixReceipt.ledgerFields(fixResult), // W1-T4613: FIRST, so every field this row already carried keeps its value
      round_id: roundId,
      ...(deps.branchClaim ? { branch_claim_run_id: deps.branchClaim.id() ?? releasedClaimId } : {}),
      fix_outcome: outcome?.kind ?? "unstated",
      ...censusRetryFields,
      ...(commitPreflight ? { commit_preflight: commitPreflight } : {}),
      ...(harnessCommitRefused && outcome?.kind === "FIXED" ? { fix_outcome: "NOT_LANDED", worker_fix_outcome: "FIXED" } : {}),
      ...fixClaimFields,
      // The commit callback supplies both the local commit and the paths Git left out of it.
      ...(harnessCommittedSha !== undefined && !harnessCommitRefused && harnessCommitLeftOut.length > 0
        ? { harness_commit_sha: harnessCommittedSha, ...undeclaredPathsLedgerFields(harnessCommitLeftOut) } : {}),
      head_sha: priorHeadSha,
      pushed_head_sha: pushedHeadSha,
      ...(workerProofResults.length > 0 ? { worker_proof_results: workerProofResults } : {}),
      strike: attempt,
      round,
      session_id: fixResult.sessionId,
      subtype: subtype ?? (harnessCommitRefused || fixAction.kind === "scope-needed" ? "commit_refused" : fixResult.subtype),
      ...(harnessCommitRefused || fixAction.kind === "scope-needed" ? { worker_subtype: fixResult.subtype } : {}),
      ...(fixWorkerEndedBySignal(fixResult)
        ? { worker_exit: "signal", worker_exit_signal: fixResult.exit.signal } : {}),
      ...fixRoundLandingFields(landing, fixResult.subtype, outcome?.kind ?? "unstated"),
      ...(scopeRepair ? { worker_fix_outcome: "NEEDS_SCOPE" } : {}),
      cost_usd: additionalFixCostUsd > 0 ? (fixResult.costUsd ?? 0) + additionalFixCostUsd : fixResult.costUsd,
      billing_mode: billingMode(fixResult.childEnvKeys),
      account_label: fixResult.accountLabel,
      num_turns: fixResult.numTurns,
      // W1-T2383: record the worker's turn cap beside its count so exhaustion survives mount changes. Omit absent caps.
      ...(fixResult.maxTurns === undefined ? {} : { max_turns: fixResult.maxTurns }),
      ...waitFields,
    });
    // W1-T5955: the round ends here, so its branch claim does too; the CI wait holds none.
    const logFixDone = (pushedHeadSha?: string, subtype?: string, landing?: FixRoundLanding, fields?: Record<string, unknown>): void => {
      logFixDoneRow(pushedHeadSha, subtype, landing, fields);
      if (pushedHeadSha === undefined && landing !== undefined && !landing.landed && landing.outcome === "failed") {
        // W1-T14138: only a readable remote head that differs from the commit proves no push.
        if (landing.remoteHead !== undefined && landing.remoteHead !== expectedHeadShaForPush) recordFixLearningsOutcome("no_push");
        releaseRoundClaim();
        return;
      }
      if (pushedHeadSha === roundStartHeadSha || (pushedHeadSha === undefined &&
          (landing === undefined || (!landing.landed && (landing.outcome === "refused" || landing.outcome === "not_on_remote"))))) {
        // W1-T14138: a worker may push before reporting NEEDS_DESIGN, NEEDS_SCOPE or FLAKE.
        if (!fixHarnessOwnsGit && expectedHeadShaForPush !== roundStartHeadSha) {
          if (expectedHeadShaForPush === undefined) {
            deps.log("fix.evidence_head_unread", { round_id: roundId, head_sha: priorHeadSha,
              worktree_head_sha: roundStartHeadSha,
              reason: "worker-owned worktree HEAD was unreadable, so the round's outcome is not attributed" });
          }
          releaseRoundClaim();
          return;
        }
        recordFixLearningsOutcome("no_push");
      }
      releaseRoundClaim();
    };
    // Later rounds diff from this start, so a refused worker-owned commit stays in view after any hand-off remedy.
    const holdRenameRefusal = (reason: string): void => {
      renameDodgeBaseSha ??= roundStartSha;
      harnessCommitRefusalReason = reason;
      harnessCommitRefused = true;
      logCommitRefusal();
    };
    const refuseRename = (reason: string): void => {
      holdRenameRefusal(reason);
      strikes = attempt;
      logFixDone(undefined, "commit_refused");
    };
    // W1-T18453, W1-T19175: before a preflight refusal, the writer gets its diagnostics once, with a fresh handoff if needed.
    // `undefined` leaves the refusal standing; "refused" means the repair commit was itself refused and recorded.
    const healRedPreflight = async (head: string, refusal: FixPreflightRefusal,
      excludedPaths: readonly string[] = []): Promise<{ head: string } | "refused" | undefined> => {
      if (fixResult.isError) return undefined;
      try {
        const turnReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}-${refusal.reason}`,
          systemClock.now()), fixLaneBenchmarkWork(opts.task, deps.ledgerPath), { prUrl: opts.prUrl, roundId });
        const turn = await settledFollowUpSpawn(learnedArms, turnReceipt, host.spawnFixWorkerBounded({ ...deps, spawn: turnReceipt.spawn }, {
          ...fixArgs, promptTemplate: undefined, prompt: [prompt, ...preflightRepairLines(refusal)].join("\n"),
          resumeSessionId: fixResult.sessionId, continuation: workerContinuation(fixResult, prompt, opts.worktreePath),
        }, { runId: opts.runId, taskId: opts.taskId, snapshot: { headSha: priorHeadSha, failingChecks: [] } }));
        if (turn.kind !== "spawned" || turn.result.notStarted !== undefined) return undefined;
        const result = accountWriter(turn.result);
        additionalFixCostUsd += result.costUsd ?? 0;
        const report = workerTranscript(result);
        const answered = anchoredFixOutcome(report);
        if (answered !== undefined && answered.kind !== "FIXED" && !(answered.kind === "NEEDS_SCOPE" &&
          excludedPaths.length > 0 && answered.paths.every(path => excludedPaths.includes(path)))) return undefined;
        if (fixHarnessOwnsGit && fixLeftEdits()) {
          await (deps.harnessCommitForShellLessWorker ?? host.harnessCommitForShellLessWorker)({
            harnessOwnsGit: true, commitCount: 0, ...(opts.guardRoundHead ? { priorHeadSha: head, branch: opts.branch } : {}),
            report, worktreePath: opts.worktreePath, declaredPaths: [...fixDeclaredPaths, ...ownRows]
              .filter(path => !excludedPaths.some(excluded => path === excluded || path.startsWith(`${excluded}/`))),
            acceptance: opts.task.acceptance, admitTests: admitFixTests, assignmentId: result.selectionAssignmentId,
            prTaskId: readPrTaskId,
            derivedCommit: derivedFixCommit(unmet[0]?.claim ?? opts.task.title, opts.prUrl), log: deps.log, say: deps.say,
          });
        }
        const repaired = (await hostWorktreeGitAsync(opts.worktreePath, ["rev-parse", "HEAD"])).trim();
        if (repaired === head) return undefined;
        if (excludedPaths.length > 0) {
          const paths = (await hostWorktreeGitAsync(opts.worktreePath,
            ["diff", "--name-only", "--no-renames", "-z", roundStartSha!, repaired])).split("\0").filter(Boolean);
          if (paths.some(path => protectedScopePath(path) ||
            excludedPaths.some(excluded => path === excluded || path.startsWith(`${excluded}/`)))) return undefined;
        }
        const renamed = await checkRoundRename("HEAD");
        if (renamed) {
          refuseRename(renamed);
          return "refused";
        }
        if (await refuseRemovedProofAssertionsForNextStrike(repaired)) return "refused";
        return { head: repaired };
      } catch (error) {
        // A repair turn that threw repaired nothing: `undefined` keeps the refusal, which records the diagnostics.
        deps.say(`fix rung: the ${refusal.reason} repair turn failed; refusing ${head.slice(0, 12)}: ${String(error).slice(0, 500)}`);
        return undefined;
      }
    };
    const refuseRedCandidate = async (head: string | undefined, scopeTypecheck?: PartialRepairTypecheck,
      heal?: typeof healRedPreflight): Promise<boolean> => {
      // A refused, unpublished commit stays in the checkout for the next worker to repair. Keep comparing
      // against the start before that commit so its newly red tests cannot become the retry's baseline.
      const start = preflightRefusedBaseSha ?? roundStartHeadSha;
      if (!head || head === start) return false;
      const preflight = (sha: string, retainedTypecheck?: PartialRepairTypecheck) => checkFixRoundPreflight(opts.worktreePath, start, sha,
        suiteCount => deps.log("fix.preflight_started", { round_id: roundId, suite_count: suiteCount, head_sha: sha, start_head_sha: start }),
        { branch: opts.branch, startHead: preflightStartHead,
          unread: reason => deps.log("fix.gate_read_error", { site: "rung.preflight", read: "remote_head_reapply", round_id: roundId, reason }),
          retry: (attempt, reason) => deps.log("fix.gate_read_retry", { site: "rung.preflight", read: "remote_head_reapply", round_id: roundId, attempt, reason }) },
        opts.fixPreflightBudgetMs,
        retainedTypecheck, opts.partialRepairTypecheck, opts.fixSuitesOverlapAfterMs);
      let result = await preflight(head, scopeTypecheck);
      if (heal && result.outcome === "refused") {
        const refusal = result;
        const fields = { round_id: roundId, strike: attempt, head_sha: priorHeadSha, candidate_head_sha: head };
        const healed = await heal(head, refusal);
        if (healed === "refused") {
          preflightRefusedBaseSha = start;
          return true;
        }
        if (healed) {
          head = healed.head;
          expectedHeadShaForPush = head;
          result = await preflight(head);
          // An unread re-check leaves the red in place. Run affected suites in full.
          if (result.outcome === "skipped" || (refusal.reason === "affected-suite-red" && result.outcome === "partial")) {
            result = refusal;
          }
          // The acceptance run measured the commit the repair replaced.
          if (result.outcome !== "refused" && outcome?.kind === "FIXED") {
            workerProofResults = await runWorkerAcceptanceProofs({ worktreePath: opts.worktreePath, headSha: head,
              criteria: unmet }, opts.workerProofIo);
          }
        }
        deps.log(refusal.reason === "typecheck-red" ? "fix.typecheck_self_heal" : "fix.affected_suite_self_heal", { ...fields, repaired_head_sha: healed?.head,
          outcome: !healed ? "no-commit" : result.outcome === "refused" ? "still-red" : "healed" });
      }
      commitPreflight = { ...result, start_head_sha: start, head_sha: head };
      if (result.outcome === "head-moved") {
        const foreign = branchAuthorshipStandDownReason(preflightStartHead, { ok: true, headSha: result.moved_head_sha }, "this round started from")!;
        const reason = `${foreign.reason}; ${result.reason}`;
        deps.log("fix.stood_down", { site: "rung.preflight", round_id: roundId, strike: attempt, head_sha: head,
          moved_head_sha: foreign.headSha, reason });
        deps.log("fix.strike_refunded", { strike: attempt, head_sha: priorHeadSha, reason, moved_head_sha: foreign.headSha });
        logFixDone(undefined, "stood_down", undefined, { fix_outcome: "NOT_LANDED", worker_fix_outcome: outcome?.kind ?? "unstated",
          reason, moved_head_sha: foreign.headSha });
        deps.say(`fix rung: standing down during commit preflight — ${reason}`);
        preflightStandDown = finish({ outcome: "stood_down", review, strikes: unlandedStrikes(), retriggers, reason, standDownReason: reason });
        return true;
      }
      if (result.outcome === "skipped") deps.say(`fix rung: commit preflight skipped — ${result.reason}`);
      if (result.outcome === "partial") deps.say(`fix rung: commit preflight partial — ${result.reason}; ran ${result.suites_ran} of ` +
        `${result.suites_selected} suite(s), ${result.first_left_to_ci} onward left to CI`);
      if (result.outcome !== "refused") return false;
      preflightRefusal = result;
      preflightRefusedBaseSha = start;
      harnessCommitRefusalReason = result.reason;
      harnessCommitRefused = true;
      strikes = attempt;
      baseRefreshChecked = true;
      logCommitRefusal();
      logFixDone();
      deps.say(`fix rung: strike ${attempt}/${opts.strikeCap} commit refused (${result.reason}) — ${result.detail}`);
      return true;
    };
    // W1-T16035 c3: accept a worker-owned commit as a candidate, with the same guards the harness applies to saved edits.
    const workerOwnedCommit = async (): Promise<{ head: string; paths: string[] } | undefined> => {
      if (fixHarnessOwnsGit || roundStartSha === undefined || (deps.commitsAhead ?? host.commitsAhead)(opts.worktreePath, roundStartSha) === 0) {
        return undefined;
      }
      const head = (await hostWorktreeGitAsync(opts.worktreePath, ["rev-parse", "HEAD"])).trim();
      const paths = (await hostWorktreeGitAsync(opts.worktreePath, ["diff", "--name-only", "--no-renames", "-z", roundStartSha, head]))
        .split("\0").filter(Boolean);
      return { head, paths };
    };
    const pushJoinFields = { round_id: roundId, strike: attempt, head_sha: priorHeadSha };
    const logPushedRoundDone = (landing: FixRoundLanding, waitsNext: boolean): void => { // W1-T9618: only a landed round is FIXED; one that did not land spends no strike
      const pushedHeadSha = landing.landed ? landing.remoteHead ?? expectedHeadShaForPush : undefined;
      // W1-T13991: retain the claim through fix.done and name the upcoming CI wait so readers see its live holder.
      const handsOff = opts.handOffCiWait && pushedByThisRound(pushedHeadSha);
      const kept = waitsNext && !handsOff && pushedHeadSha !== undefined ? deps.branchClaim?.keepForWait?.() : undefined;
      const claimRunId = deps.branchClaim?.id();
      if (kept !== undefined && typeof kept !== "string" && pushedHeadSha !== undefined && claimRunId !== undefined) {
        keptForWait = { headSha: pushedHeadSha, claimRunId };
        logFixDoneRow(pushedHeadSha, undefined, landing,
          { ...kept, ci_wait_holds_claim: true, round_started_at_ms: fixRoundStartedAtMs });
        if (!pushedByThisRound(pushedHeadSha)) recordFixLearningsOutcome("no_push");
      } else if (!landing.landed && (landing.reason === RESOLUTION_EMPTIED_DIFF_REASON || landing.commitRefused)) {
        // A commit refusal, not a failed push: the landing fields would rename the row `push_failed`.
        logFixDone(undefined, "commit_refused", undefined, { fix_outcome: "NOT_LANDED", worker_fix_outcome: outcome?.kind ?? "unstated" });
      } else logFixDone(pushedHeadSha, undefined, landing);
      // W1-T18600: a refunded round is dropped from the PR's count, and with it the refusal the next dispatch must see. A
      // commit refusal spends no strike there, so it needs no refund.
      if (!landing.landed && !landing.commitRefused) deps.log("fix.strike_refunded", { strike: attempt, head_sha: priorHeadSha, reason: "push-not-landed", push_outcome: landing.outcome });
    };
    const pushThrew = (error: unknown): Extract<FixRoundLanding, { landed: false }> => ({ landed: false, outcome: "failed", reason: String((error as Error)?.message ?? error).slice(0, 500) });
    const unlandedStrikes = () => (strikes === attempt ? attempt - 1 : strikes);
    const endClosedRound = (closed: FixRungOutcome, landing: FixRoundLanding): FixRungOutcome => {
      logPushedRoundDone(landing, false);
      return finish({ ...closed, strikes: unlandedStrikes() });
    };
    // W1-T16626: a refused removal is compared with the start from before the refused commit, so the weakened test
    // never becomes the next round's baseline.
    const readRemovedProofAssertions = async (head: string | undefined): Promise<ProofAssertionRemoval[]> => {
      const base = renameDodgeBaseSha ?? roundStartSha;
      if (!base || !head || base === head) return [];
      const fields ={ round_id: roundId, head_sha: priorHeadSha, strike: attempt, round, mode: fixMode };
      const unread = ({ error, file }: { error: string; file?: string }) => deps.log("fix.round_commits_read_error", {
        ...fields, site: "rung.proof_assertions", file, error: error.slice(0, 500),
      });
      if (opts.task.acceptance === undefined) {
        unread({ error: "resolved task acceptance is unavailable" });
        return [];
      }
      const names = opts.task.acceptance.flatMap(({ proof }) => {
        const parsed = proof && parseWhitelistedProof(proof, opts.reviewBase);
        return parsed && parsed.kind === "test" && parsed.nameFiltered ? [parsed.label] : [];
      });
      if (names.length === 0) return [];
      const removed = await readProofAssertionRemovals(opts.worktreePath, base, head, names, unread);
      for (const removal of removed) deps.log("fix.commit_refused", { ...fields, ...removal, reason: ASSERTION_REMOVED_REASON });
      return removed;
    };
    // The needs-design and scope-repair routes end their round already, so a removal there ends the rung.
    const refuseRemovedProofAssertions = async (head: string | undefined): Promise<FixRungOutcome | undefined> => {
      if ((await readRemovedProofAssertions(head)).length === 0) return undefined;
      const reason = ASSERTION_REMOVED_REASON;
      deps.log("fix.stood_down", { round_id: roundId, head_sha: priorHeadSha, strike: attempt, round, mode: fixMode, reason });
      harnessCommitRefused = true;
      logFixDone(undefined, "commit_refused");
      return finish({ outcome: "stood_down", review, strikes: unlandedStrikes(), retriggers, reason, standDownReason: reason });
    };
    // A refused removal spends its strike; only a remaining strike may repair it.
    const refuseRemovedProofAssertionsForNextStrike = async (head: string | undefined): Promise<boolean> => {
      if ((await readRemovedProofAssertions(head)).length === 0) return false;
      renameDodgeBaseSha ??= roundStartSha;
      harnessCommitRefusalReason = ASSERTION_REMOVED_REASON;
      harnessCommitRefused = true;
      strikes = attempt;
      logFixDone(undefined, "commit_refused");
      if (attempt >= opts.strikeCap) {
        const reason = ASSERTION_REMOVED_REASON;
        deps.log("fix.stood_down", { site: "rung.strike", round_id: roundId, head_sha: priorHeadSha, strike: attempt, round, mode: fixMode, reason });
        preflightStandDown = finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
      }
      return true;
    };
    const notLandedOutcome = (landing: Extract<FixRoundLanding, { landed: false }>): FixRungOutcome => ({ outcome: "stood_down", review,
      strikes: unlandedStrikes(), retriggers, reason: `fix round push did not land (${landing.outcome})`, standDownReason: `fix round push did not land (${landing.outcome}): ${landing.reason}` });
    const selfCheckBeforePush = async (): Promise<void> => {
      const acceptance = opts.task.acceptance ?? [];
      if (!host.runFixSelfCheck || fixMode !== "reviewer-unmet" || acceptance.length === 0 || expectedHeadShaForPush === undefined ||
        expectedHeadShaForPush === (roundStartSha ?? priorHeadSha)) return;
      const priorReasons = visibleCriteria(judgedCriteria).map((c) => ({ criterionIndex: c.criterionIndex, met: c.met, reason: c.reason }));
      // W1-T15529: the bound is measured from the fleet's completed checks, and the loop runs while the uncleared count falls.
      const checkBound = readSelfCheckBound(dirname(deps.ledgerPath));
      const timeoutMs = checkBound.boundMs;
      let previousUncleared = Number.POSITIVE_INFINITY;
      for (let check = 1; ; check++) {
        const commitSha: string = expectedHeadShaForPush;
        const proofs = await recordSelfCheckProofs({ criteria: acceptance, worktreePath: opts.worktreePath, headSha: commitSha,
          target: { owner: opts.reviewBase.owner, repo: opts.reviewBase.repo }, runProof: host.runSelfCheckProof });
        const startedMs = systemClock.now();
        const row = { round_id: roundId, pr_url: opts.prUrl, strike: attempt, head_sha: commitSha, attempt: check,
          ...selfCheckBoundFields(checkBound), ...selfCheckProofFields(proofs) };
        let decision: FixSelfCheckDecision;
        const preference = selfCheckReviewerPreference({ runWriters: roundWriters, prClaims: headProviderClaimsOf(roundLedger, opts.prUrl),
          pinnedReviewer: opts.reviewBase.reviewerMount.provider });
        let reviewerFields = selfCheckReviewerFields(preference);
        try {
          const checkPrompt = buildFixSelfCheckPrompt({ task: opts.task, prUrl: opts.prUrl, owner: opts.reviewBase.owner,
            repo: opts.reviewBase.repo, commitSha, priorReasons, proofEvidencePath: proofs.state === "recorded" ? proofs.path : undefined });
          const bound = new AbortController();
          const result = await runBoundedFixSelfCheck(host.runFixSelfCheck({ worktreePath: opts.worktreePath, commitSha,
            prompt: checkPrompt, timeoutMs, signal: bound.signal, mount: opts.reviewBase.reviewerMount,
            settingsFile: opts.settingsFile, config: opts.config, budgetUsd: opts.budgetUsd, runId: opts.runId, taskId: opts.taskId,
            work: taskRecordBenchmarkWork(opts.task), excludeProviders: preference.excludeProviders,
          }), bound, timeoutMs);
          reviewerFields = selfCheckReviewerFields(preference, result.worker);
          if (result.worker) additionalFixCostUsd += deps.account(result.worker).costUsd ?? 0;
          const headAfter = (await hostWorktreeGitAsync(opts.worktreePath, ["rev-parse", "HEAD"])).trim();
          if (headAfter !== commitSha) throw new Error(`the self-check moved the worktree head to ${headAfter}`);
          decision = decideFixSelfCheck(result.transcript, acceptance);
        } catch (error) {
          deps.log("fix.self_check", { ...row, ...reviewerFields, state: "unavailable", criteria_total: acceptance.length,
            reason: String((error as Error)?.message ?? error).slice(0, 500), duration_ms: systemClock.now() - startedMs });
          return;
        }
        const stalled = selfCheckStalled(decision, previousUncleared);
        deps.log("fix.self_check", { ...row, ...reviewerFields, state: decision.state, criteria_total: decision.criteriaTotal,
          cleared_count: decision.clearedCount, uncleared_count: decision.unclearedIndices.length,
          uncleared_indices: decision.unclearedIndices, duration_ms: systemClock.now() - startedMs,
          ...(stalled ? { stopped: "no-progress" } : {}) });
        if (decision.state === "clear" || stalled || outcome?.kind === "NEEDS_DESIGN") return;
        previousUncleared = decision.unclearedIndices.length;
        try {
          const turnReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}-self-check`,
            systemClock.now()), fixLaneBenchmarkWork(opts.task, deps.ledgerPath), { prUrl: opts.prUrl, roundId });
          const turn = await settledFollowUpSpawn(learnedArms, turnReceipt, host.spawnFixWorkerBounded({ ...deps, spawn: turnReceipt.spawn }, {
            ...fixArgs, prompt: [prompt, ...fixSelfCheckUnclearedLines(commitSha, decision.workerItems)].join("\n"),
            resumeSessionId: fixResult.sessionId, continuation: workerContinuation(fixResult, prompt, opts.worktreePath),
          }, { runId: opts.runId, taskId: opts.taskId, snapshot: { headSha: priorHeadSha, failingChecks: [] } }));
          if (turn.kind !== "spawned") return;
          const turnResult = accountWriter(turn.result);
          additionalFixCostUsd += turnResult.costUsd ?? 0;
          renameRefusal = await checkRoundRename();
          if (renameRefusal) return;
          if (fixHarnessOwnsGit && fixLeftEdits()) await (deps.harnessCommitForShellLessWorker ?? host.harnessCommitForShellLessWorker)({
            harnessOwnsGit: true, commitCount: 0, ...(opts.guardRoundHead ? { priorHeadSha: commitSha, branch: opts.branch } : {}),
            report: workerTranscript(turnResult), worktreePath: opts.worktreePath, declaredPaths: [...fixDeclaredPaths, ...ownRows],
            acceptance: opts.task.acceptance, admitTests: admitFixTests, assignmentId: turnResult.selectionAssignmentId,
            prTaskId: readPrTaskId,
            derivedCommit: derivedFixCommit(unmet[0]?.claim ?? opts.task.title, opts.prUrl), log: deps.log, say: deps.say,
          });
          const turnHead = (await hostWorktreeGitAsync(opts.worktreePath, ["rev-parse", "HEAD"])).trim();
          if (turnHead === commitSha) return;
          expectedHeadShaForPush = turnHead;
        } catch (error) {
          const reason = String((error as Error)?.message ?? error).slice(0, 500);
          deps.say(`fix rung: the self-check's extra worker turn failed; pushing ${commitSha.slice(0, 12)}: ${reason}`);
          return;
        }
      }
    };

    // W1-T3079: archive every transcript (see `runTask`, design note (i)). Key on `attempt` to avoid overwrites.
    const transcriptRung = `fix-${attempt}-${fixRoundStartedAtMs}`;
    const archivedTranscript = host.archiveWorkerTranscript(
      {
        root: opts.config.root,
        taskId: opts.taskId,
        runId: opts.runId,
        // W1-T4450: include the round start time to distinguish fix invocations in one daemon run.
        rung: transcriptRung,
        text: workerTranscript(fixResult),
        model: opts.mount.model,
        verdict: fixResult.subtype,
        headSha: expectedHeadShaForPush,
        worker: fixResult,
      },
      deps.log,
    );

    // Include the `renderFixPrompt` follow-up invitation and this rung's PR provenance.
    const harvestContext = {
      label: "fix",
      prUrl: opts.prUrl,
      runId: opts.runId,
      worktreePath: opts.worktreePath,
      log: deps.log,
      say: deps.say,
      measurement: { stateDir: dirname(deps.ledgerPath), taskId: opts.task.id, worker: fixResult },
    };
    host.harvestFollowupsFromReport(workerTranscript(fixResult), harvestContext);

    const rememberCensusRefusal = (refusal: CensusPushRefusal) => {
      pushRefusal = refusal;
      currentCiFailures = [{ name: host.CENSUS_PUSH_CHECK, logTail: refusal.text }];
      everRedCiCheckNames.add(host.CENSUS_PUSH_CHECK);
      noReviewYet = true;
      currentMergeConflict = undefined;
      baseRefreshChecked = true;
    };
    if (pinAmendment) {
      logFixDone(undefined, "scope_amendment_pending");
      return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "awaiting scope amendment merge" });
    }
    if (retryRefusal) {
      logFixDone();
      rememberCensusRefusal(retryRefusal);
      continue;
    }
    if (renameRefusal && fixAction.kind !== "hand-off") {
      refuseRename(renameRefusal);
      continue;
    }
    if (renameRefusal) holdRenameRefusal(renameRefusal);
    if (fixAction.kind === "verify-base") {
      const files = baseReproductionFiles(priorCiFailures ?? []);
      let verified = false;
      try {
        const { mainSha, probes } = await probeOnMain(files, priorHeadSha);
        verified = decideBaseReproduction(files, probes) === "reproduced";
        if (verified) deps.log("fix.strike_refunded", { strike: attempt, head_sha: priorHeadSha,
          main_sha: mainSha, reason: "worker-base-red-verified", test_files: files });
      } catch (error) {
        deps.log("fix.base_red_verification_failed", { head_sha: priorHeadSha, reason: String(error) });
      }
      fixClaimFields.base_red_claim = verified ? "verified" : "refuted";
      logFixDone();
      return finish({ outcome: "stood_down", review, strikes: verified ? strikes - 1 : strikes, retriggers,
        reason: verified ? "worker-base-red-verified" : "base-red claim refuted" });
    }
    if (fixAction.kind === "rerun-once") {
      if (refutedFlake) {
        fixClaimFields.flake_claim = "repeated";
        logFixDone();
        return finish({ outcome: "stood_down", review, strikes: strikes - 1, retriggers,
          reason: "flake claim repeated after refutation — no-op round" });
      }
      const rerouted = fixAction.rerouted;
      if (rerouted) {
        const saved = await readWorkerPaths();
        deps.log("fix.scope_rerouted", { ...scopeReroutedFields(rerouted, fixReport, saved), head_sha: priorHeadSha });
        fixClaimFields.flake_claim_source = "scope-rerouted";
      }
      const spent = requeuedCheckKeysFromLedger((deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))());
      const failures = priorCiFailures ?? [];
      let requeued = failures.length > 0 && !!priorHeadSha;
      let deferred = false;
      let inFlight: { check: string; error: string } | undefined;
      for (const failure of failures) {
        const key = `${priorHeadSha}@${failure.name}`;
        if (!priorHeadSha || !failure.jobId || spent.has(key)) { requeued = false; continue; }
        spent.add(key);
        const row = { head_sha: priorHeadSha, check_name: failure.name, job_id: failure.jobId };
        // W1-T19200: one refusal for a running run answers for the round. On 2026-12-26 a round went on and sent 41 of them.
        if (inFlight) {
          deps.log(CHECK_REQUEUE_DEFERRED_STEP, { ...row, refusal: "already_running", outcome: "deferred",
            error: inFlight.error, refused_with: inFlight.check });
          continue;
        }
        deps.log(CHECK_REQUEUE_STEP, row);
        try {
          const queued = jobRequeueOutcome(await (deps.requeueCheck ??
            ((f) => requeueActionsJobOutcome(opts.reviewBase.owner, opts.reviewBase.repo, f, deps.log)))(failure));
          requeued = queued.kind === "dispatched" && requeued;
          // W1-T5920: refused while its run is in flight — unspent, and the sweep retries it.
          if (queued.kind === "deferred") {
            deferred = true;
            if (queued.refusal === "already_running") inFlight = { check: failure.name, error: queued.error };
            deps.log(CHECK_REQUEUE_DEFERRED_STEP, { ...row, refusal: queued.refusal, outcome: "deferred", error: queued.error });
          }
        } catch (error) {
          requeued = false;
          deps.log("fix.flake_requeue_failed", { head_sha: priorHeadSha, check_name: failure.name, reason: String(error) });
        }
      }
      // W1-T6003: the requeues are posted, so the round's branch work is done; its CI wait holds no claim.
      releaseRoundClaim();
      let green = false;
      if (requeued) {
        try {
          handedCheckEvidence = undefined;
          const ci = await deps.waitForCiGreen(opts.prUrl, deps.log);
          const handoff = ciHandoff(ci);
          if (handoff) { logFixDone(); return finish(handoff); }
          green = host.ciGateState(ci) === "green" && (!ciGateSha(ci) || ciGateSha(ci) === priorHeadSha);
          if (green && recheck?.headSha === priorHeadSha && ciGateSha(ci) === priorHeadSha) recheck.clear();
          for (const row of rerouted && !deferred ? fixRoundFlakeRetryRows(rerouted, green, prNumber, priorHeadSha) : []) deps.log("test.flake_retry", row);
        } catch (error) {
          deps.log("fix.flake_verification_failed", { head_sha: priorHeadSha, reason: String(error) });
        }
      }
      if (green) deps.log("fix.strike_refunded", { strike: attempt, head_sha: priorHeadSha, reason: "flake-confirmed" });
      fixClaimFields.flake_claim = green ? "confirmed" : deferred ? "requeue_deferred" : "refuted";
      logFixDone();
      return finish({ outcome: "stood_down", review, strikes: green ? strikes - 1 : strikes, retriggers,
        reason: green ? "flake-confirmed" : "flake claim refuted" });
    }
    const { amendProofs, repairBodyProofs } = fixProofActions(workerTranscript(fixResult), priorHeadSha);
    if (fixAction.kind === "hand-off") {
      // A NEEDS_DESIGN round still carries the PROOF_AMENDMENT its prompt asks for (W1-T8921, W1-T5689: dropped here).
      let bodyRepaired = false;
      if (evidence.proofDiscrimination?.bodyRepair === true) bodyRepaired = (await repairBodyProofs(evidence.proofDiscrimination)).kind === "written";
      else if (evidence.proofDiscrimination) amendProofs(evidence.proofDiscrimination);
      // W1-T12714: sort the report and take its kind's remedy now; only `design` holds this head for a person.
      const sorted = classifyNeedsDesign(fixAction.reason, fixReport);
      const remedy = needsDesignRemedy(sorted, { refundsLeft: needsDesignRefunds < NEEDS_DESIGN_ENVIRONMENT_REFUNDS,
        bodyRepaired, taskRecord: !/^PR-\d+$/.test(opts.taskId) });
      const routed = { round_id: roundId, pr_number: prNumber, head_sha: priorHeadSha, kind: sorted.kind,
        ...(sorted.capability ? { capability: sorted.capability } : {}), remedy };
      if (remedy !== "amendment-proposed" && remedy !== "escalate") {
        if (remedy === "id-reservation") {
          let reservedTaskId: string;
          try {
            reservedTaskId = reservePlanRepairTaskId(opts.worktreePath, opts.branch, undefined, deps.log,
              { owner: opts.reviewBase.owner, repo: opts.reviewBase.repo, stateDir: join(opts.config.root, "state"),
                ownRepository: () => ({ owner: opts.reviewBase.owner, repo: resolveOwnerRepo().repo }) });
          } catch (error) {
            const reason = `needs-design task id reservation failed: ${String(error)}`;
            deps.log("fix.needs_design_routed", { ...routed, outcome: "refused", reason });
            deps.log("fix.stood_down", { head_sha: priorHeadSha, site: "rung.needs_design_reservation", reason });
            logFixDone();
            return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
          }
          needsDesignNote = `Needs-design route (W1-T12714): the harness reserved ${reservedTaskId} for ` +
            `branch ${opts.branch}. Use this reserved id for the follow-up that needed one; do not reserve another.`;
          deps.log("fix.needs_design_routed", { ...routed, reserved_task_id: reservedTaskId });
          logFixDone();
          continue;
        }
        if (remedy === "redispatch-fresh-worker") {
          needsDesignRefunds += 1;
          deps.log("fix.strike_refunded", { strike: attempt, head_sha: priorHeadSha, reason: "needs-design-environment" });
        }
        if (sorted.kind === "environment") { sessionToResume = undefined; lastGateSnapshot = undefined; }
        if (remedy === "harness-commit") needsDesignNote = NEEDS_DESIGN_COMMIT_NOTE;
        deps.log("fix.needs_design_routed", routed);
        logFixDone();
        continue;
      }
      const refusalExcerpt = refusalExcerptFromFixReport(fixReport) ?? (remedy === "amendment-proposed"
        ? refusalExcerptForNeedsDesign(fixAction.reason, NEEDS_DESIGN_AMENDMENT_CLASS[sorted.kind]) : undefined);
      const keepDesignDiff = async (): Promise<{
        fields?: Record<string, unknown>;
        landing?: Extract<FixRoundLanding, { landed: true }>;
        ended?: FixRungOutcome;
      }> => {
        if (roundStartSha === undefined || currentMergeConflict !== undefined) return {};
        const base = roundStartSha;
        const refused = (reason: string) => ({ fields: { kept_diff_outcome: "refused", kept_diff_reason: reason } });
        const notLanded = (reason: string) => ({ fields: { kept_diff_outcome: "not_landed", kept_diff_reason: reason } });
        let candidate: string | undefined;
        try {
          const workerCommit = await workerOwnedCommit();
          if (workerCommit === undefined && !fixLeftEdits()) return {};
          if (harnessCommitRefused) return refused(harnessCommitRefusalReason!);
          let repair: { head?: string; paths?: string[]; blocked: string[] } | undefined;
          if (workerCommit !== undefined) {
            const blocked = workerCommit.paths.filter(protectedScopePath);
            repair = blocked.length > 0 ? { blocked } : { head: workerCommit.head, paths: workerCommit.paths, blocked };
          } else {
            repair = await commitPartialScopeRepair(opts.worktreePath, base, opts.guardRoundHead ? opts.branch : undefined, [], async (branch) => {
              await harnessCommit(fixReport, { fixOutcome: "NEEDS_DESIGN", derivedCommit: derivedFirst ?? derivedFixCommit(opts.task.title, opts.prUrl) },
                { branch, base });
              // The harness may admit part of a mixed diff. Leave the entire candidate private in this route.
              if (harnessCommitLeftOut.length > 0) {
                harnessCommitRefusalReason = `edits outside the declared files: ${harnessCommitLeftOut.join(", ")}`;
                return undefined;
              }
              return harnessCommittedSha;
            }, opts.partialRepairTypecheck, true);
          }
          candidate = repair?.head;
          if (candidate === undefined) {
            return refused(repair ? `protected paths cannot be kept: ${repair.blocked.join(", ")}`
              : harnessCommitRefusalReason ?? "the harness produced no commit");
          }
          expectedHeadShaForPush = candidate;
          await selfCheckBeforePush();
          const rename = await checkRoundRename("HEAD");
          if (rename !== undefined) return refused(rename);
          const assertionRefusal = await refuseRemovedProofAssertions(candidate);
          if (assertionRefusal) return { ended: assertionRefusal };
          if (await refuseRedCandidate(candidate)) return {};
          // The worker's own commit is pushed as the strike push pushes it: unleased, from the worktree's HEAD.
          const lease = workerCommit === undefined && opts.guardRoundHead && ownedSessionPushGuard === undefined ? roundPushBaseSha : undefined;
          const pushed = await landRoundPush(() => deps.push(opts.worktreePath, opts.branch, candidate, lease, ownedSessionPushGuard),
            candidate, "rung.needs_design", lease, pushJoinFields);
          const landing = await roundLanding(candidate);
          if (closedBeforePush) return { ended: endClosedRound(closedBeforePush, landing) };
          if (pushed !== undefined && pushed !== "refused") return notLanded(pushed.standDownReason ?? pushed.reason);
          if (!landing.landed) return notLanded(landing.reason);
          if (landing.remoteHead === undefined) return notLanded("the kept commit has no verified remote head");
          return { landing, fields: { kept_head_sha: landing.remoteHead, kept_paths: repair?.paths?.slice(0, FIX_LEDGER_PATH_CAP) } };
        } catch (error) {
          const reason = pushThrew(error).reason;
          return candidate === undefined ? refused(reason) : notLanded(reason);
        }
      };
      const kept = await keepDesignDiff();
      if (kept.ended) return kept.ended;
      if (preflightStandDown) return preflightStandDown;
      if (preflightRefusal) continue;
      // W1-T13046: the hold names what it covers, so the sweep splits those criteria out or rebuilds, never all of them.
      deps.log("fix.needs_design", { reason: fixAction.reason, head_sha: priorHeadSha, contract_revision: currentContractRevision,
        covers_criteria: (evidence.review?.unmetCriteria ?? []).map((criterion) => criterion.claim),
        covers_checks: [...new Set((evidence.ciFailures ?? []).map((failure) => failure.name))],
        ...(currentSemanticRevision === undefined ? {} : { task_semantic_revision: currentSemanticRevision }),
        ...(refusalExcerpt ? { report_excerpt: refusalExcerpt } : {}), needs_design_kind: sorted.kind, needs_design_remedy: remedy,
        ...kept.fields });
      deps.log("fix.needs_design_routed", routed);
      logFixDone(kept.landing?.remoteHead, undefined, kept.landing);
      return finish({ outcome: "needs_design", review, strikes, retriggers, reason: fixAction.reason });
    }
    // W1-T15206: one measured row per checked head, for the strike push and the scope-repair push alike.
    const reproductionIo = { ...(opts.workerProofIo ?? workerProofIo), git: hostWorktreeGitAsync,
      buildTree: opts.buildReproductionTree ?? buildBaseProofDirAsync, releaseTree: releaseBaseProofDir };
    const checkReproduction = async (selected: NonNullable<typeof reproduction>, head: string, turn: number,
      site?: "scope-repair"): Promise<FixReproductionDecision> => {
      const started = systemClock.now();
      const { baseSha, legs } = await measureFixReproduction(selected.selected, opts.worktreePath, head, priorHeadSha,
        reproductionIo, { headCheckout: site === "scope-repair" });
      const decision = decideFixReproduction(legs);
      deps.log("fix.reproduction_check", {
        round_id: roundId, strike: attempt, head_sha: head, reviewed_head_sha: priorHeadSha,
        base_sha: baseSha, turn, state: decision.state, duration_ms: systemClock.now() - started, ...(site ? { site } : {}),
        criteria: [
          ...decision.criteria.map(({ index, test, head, reviewed, base }) => ({ index, test: test.title, head, reviewed, base })),
          ...selected.noRunnableProof.map((index) => ({ index, state: "no-runnable-proof" })),
          ...selected.holdouts.map((index) => ({ index })),
        ],
      });
      return decision;
    };
    // W1-T17241: keep a non-reproducing candidate when every suite red at review passes at the candidate head.
    const ciRedCleared = async (decision: FixReproductionDecision, head: string, turn: number, site?: "scope-repair"): Promise<boolean> => {
      if (!ciRedMayAnswer(decision) || !deps.fetchCiFailures) return false;
      try {
        const started = systemClock.now();
        const failed = ciRedCriteria(await deps.fetchCiFailures(opts.prUrl, priorHeadSha));
        if (failed.length === 0) return false;
        const { legs } = await measureFixReproduction(failed, opts.worktreePath, head, priorHeadSha,
          reproductionIo, { headCheckout: site === "scope-repair" });
        const cleared = decideFixReproduction(legs).state === "reproduced";
        deps.log("fix.reproduction_check", {
          round_id: roundId, strike: attempt, head_sha: head, reviewed_head_sha: priorHeadSha, turn,
          state: cleared ? "ci-red-cleared" : "ci-red-remains", duration_ms: systemClock.now() - started, ...(site ? { site } : {}),
          ci_red_files: legs.map(({ test, head }) => ({ file: test.title, head })),
        });
        return cleared;
      } catch (error) {
        deps.log("fix.reproduction_check", {
          round_id: roundId, strike: attempt, head_sha: head, reviewed_head_sha: priorHeadSha, turn,
          state: "ci-red-unread", reason: String(error).slice(0, 500), ...(site ? { site } : {}),
        });
        return false;
      }
    };
    if (fixAction.kind === "tests-admitted") {
      const { paths } = fixAction;
      const hostCapabilityRetry = paths.length === 1 && paths[0] === "test/host-capability-fixtures.test.ts#DECLARED";
      if (scopeCorrection === undefined) lastGateSnapshot = undefined;
      scopeCorrection = { paths, note: hostCapabilityRetry
        ? "The host-capability census refusal needs a fixture repair. Do not add an entry to " +
          "test/host-capability-fixtures.test.ts#DECLARED; no exception scope has been granted. " +
          "Repair the test named by the census within the existing scope: replace host-dependent permission denial " +
          "with a uid-independent failure such as EISDIR or ENOTDIR, or remove the host dependency it reports. " +
          "Keep the unhealthy-arm assertion. Save the repair and report FIX_OUTCOME: FIXED; " +
          "if the fixture cannot be repaired within scope, report the remaining blocker."
        : `${paths.join(", ")} are admitted test paths in scope. ` +
        "Edit them, do not report NEEDS_SCOPE for them." };
      deps.log("fix.scope_amendment", { outcome: hostCapabilityRetry ? "host-capability-retry" : "tests-admitted", paths,
        head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId });
      logFixDone(undefined, hostCapabilityRetry ? "host_capability_retry" : "scope_already_declared");
      continue;
    }
    if (fixAction.kind === "scope-contract-moved" || fixAction.kind === "scope-declared") {
      const { paths, commit } = fixAction;
      const fields = { paths, record_commit: commit, catalog: opsTask ? "ops" : "public",
        head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId };
      if (fixAction.kind === "scope-contract-moved") {
        const reason = `the task contract at catalog main ${commit} now declares ${paths.join(", ")}`;
        // A changed task revision releases the sweep's NEEDS_SCOPE hold. The ruling covers the contract this round read.
        logFixDone(undefined, SCOPE_CONTRACT_MOVED_SUBTYPE, undefined, { contract_revision: currentContractRevision, catalog: fields.catalog });
        deps.log("fix.stood_down", { ...fields, site: "rung.scope_contract_moved", reason });
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
      }
      if (scopeCorrection === undefined) lastGateSnapshot = undefined;
      scopeCorrection = {
        paths,
        note: `${paths.join(", ")} are declared in ${opts.taskId}'s files at ${fields.catalog} main ${commit}. ` +
          "These paths are in scope. Edit them, do not report NEEDS_SCOPE for them.",
      };
      deps.log("fix.scope_amendment", { ...fields, outcome: "already-declared" });
      logFixDone(undefined, "scope_already_declared");
      continue;
    }
    if (fixAction.kind === "scope-needed") {
      const scopeAction = fixAction;
      deps.log("fix.scope_needed", { paths: fixAction.paths, head_sha: priorHeadSha,
        ...(fixAction.attribution ? { attribution: fixAction.attribution.kind, attribution_reason: fixAction.attribution.reason } : {}) });
      const workflowPaths = fixAction.paths.filter(isWorkflowPath);
      // W1-T16028: a round the STALE-removal judgment refused escalates exactly the paths that judgment blocked.
      const instrumentPaths = staleRemoval?.blocked ?? fixAction.paths.filter(isUngrantableInstrumentPath);
      const paths = [...new Set(fixAction.paths)].sort();
      let landing: FixRoundLanding | undefined;
      let heldPaths: string[] = [];
      const pushScopeRepair = async (): Promise<string | FixRungOutcome | undefined> => {
        if (roundStartSha === undefined || currentMergeConflict !== undefined || harnessCommitRefused) return undefined;
        const base = roundStartSha;
        let partialHead: string | undefined;
        let workerCommit: Awaited<ReturnType<typeof workerOwnedCommit>>;
        try {
          workerCommit = await workerOwnedCommit();
          if (workerCommit === undefined && !fixLeftEdits()) return undefined;
          // The worker's own commit is pushed whole or not at all: it never publishes a path this round asks scope for.
          const workerBlocked = workerCommit?.paths.filter((path) => protectedScopePath(path) ||
            paths.some((scopePath) => path === scopePath || path.startsWith(`${scopePath}/`)));
          if (workerBlocked !== undefined && workerBlocked.length > 0) {
            heldPaths = workerBlocked.filter((path) => !paths.includes(path)).sort();
            deps.say(`fix rung: the worker's commit ${workerCommit!.head.slice(0, 12)} not pushed: it carries ${workerBlocked.join(", ")}`);
            return undefined;
          }
          const repair = workerCommit !== undefined ? undefined
            : await commitPartialScopeRepair(opts.worktreePath, base, opts.guardRoundHead ? opts.branch : undefined, paths, async (branch) => {
              await harnessCommit(fixReport, { ...firstOptions, derivedCommit: derivedFirst ?? derivedFixCommit(opts.task.title, opts.prUrl) }, { branch, base });
              return harnessCommittedSha;
            }, opts.partialRepairTypecheck);
          if (repair) heldPaths = repair.blocked.filter((path) => !paths.includes(path)).sort();
          if (repair?.typecheck?.outcome === "fails") {
            deps.log("fix.partial_repair_refused", { round_id: roundId, head_sha: priorHeadSha, pr_number: prNumber,
              blocked_paths: repair.blocked, typecheck_output: repair.typecheck.text });
          } else if (repair?.typecheck?.outcome === "skipped") {
            // Its own step: readers of the latest fix.scope_amendment row (the main-owned retry) must not see a skip.
            deps.log("fix.partial_repair_typecheck", { outcome: "skipped", round_id: roundId,
              head_sha: priorHeadSha, pr_number: prNumber, blocked_paths: repair.blocked, reason: repair.typecheck.reason });
          }
          partialHead = workerCommit?.head ?? repair?.head;
          if (partialHead === undefined) return undefined;
          expectedHeadShaForPush = partialHead;
          renameRefusal = await checkRoundRename("HEAD");
          if (renameRefusal) return undefined;
          const assertionRefusal = await refuseRemovedProofAssertions(partialHead);
          if (assertionRefusal) return assertionRefusal;
          // W1-T15206: apply the strike push gate. A commit that failed to reproduce stays local.
          const scopeReproduced = async (candidate: string): Promise<boolean> => {
            const decision = reproduction && reproductionReview && candidate !== priorHeadSha
              ? await checkReproduction(reproduction, candidate, 0, "scope-repair") : undefined;
            if (decision?.state !== "not-reproduced" || await ciRedCleared(decision, candidate, 0, "scope-repair")) return true;
            deps.say(`fix rung: scope repair ${candidate.slice(0, 12)} not pushed: its proof-named tests did not reproduce the review`);
            return false;
          };
          const candidate: string = partialHead;
          if (!(await scopeReproduced(candidate))) return undefined;
          if (await refuseRedCandidate(candidate, repair?.typecheck,
            async (head, refusal) => refusal.reason === "affected-suite-red"
              ? healRedPreflight(head, refusal, [...paths, ...(repair?.blocked ?? [])]) : undefined)) return undefined;
          partialHead = expectedHeadShaForPush;
          if (partialHead !== candidate && !(await scopeReproduced(partialHead))) return undefined;
          const lease = workerCommit === undefined && opts.guardRoundHead && ownedSessionPushGuard === undefined ? roundPushBaseSha : undefined;
          const pushed = await landRoundPush(() => deps.push(opts.worktreePath, opts.branch, partialHead, lease, ownedSessionPushGuard),
            partialHead, "rung.strike", lease, pushJoinFields);
          landing = await roundLanding(partialHead);
          if (closedBeforePush) return endClosedRound(closedBeforePush, landing);
          return pushed === undefined && landing.landed ? landing.remoteHead : undefined;
        } catch (error) {
          if (partialHead !== undefined) landing = pushThrew(error);
          else deps.log("implement.harness_commit_refused", { reason: String(error), fix_outcome: "NEEDS_SCOPE" });
          return undefined;
        }
      };
      const escalateScope = async (scopeKind: "workflow" | "instrument" | "unfiled" | "refused", repairedHead?: string,
        refusal?: string): Promise<{ reason: string; issueUrl?: string }> => {
        const scopeHead = repairedHead ?? priorHeadSha;
        // W1-T11029: save a shadow judgment for the operator. It cannot grant scope or block escalation.
        if (scopeKind === "instrument") await recordInstrumentGrantShadow({ worktreePath: opts.worktreePath, instrumentPaths,
          stateDir: join(opts.config.root, "state"), roundId, prNumber, headSha: priorHeadSha, log: deps.log,
          git: (cwd, args) => (deps.scopeAmendmentGit ?? hostWorktreeGitAsync)(cwd, args, { maxBuffer: 1 << 26 }) });
        // #14217: deduplicate an unfiled scope question across heads missing the same paths. A closed issue can be opened anew.
        const headIndependent = scopeKind === "unfiled";
        const identityKey = createHash("sha256")
          .update(JSON.stringify(headIndependent ? [prNumber, paths] : [prNumber, scopeHead, paths])).digest("hex");
        const prior = roundLedger.findLast((row) => row.step === "fix.scope_amendment" &&
          row.outcome === `${scopeKind}-escalated` && row.identity_key === identityKey && row.head_sha === scopeHead);
        let issueUrl = typeof prior?.issue_url === "string" ? prior.issue_url : undefined;
        let deliveryError: { error: string } | undefined;
        const repairNote = repairedHead === undefined ? undefined : `The in-scope repairs were pushed in commit ${repairedHead}.`;
        const neededPaths = `needs a scope decision for these exact paths:\n${paths.map((path) => `- ${path}`).join("\n")}`;
        const heldNote = heldPaths.length === 0 ? "" : `\n\nAdditional edits held in the worktree:\n${heldPaths.map((path) => `- ${path}`).join("\n")}`;
        // W1-T15282: mention the configured operators; the repo owner is an organization, and an org mention notifies nobody.
        const mentioned = operatorNotifyLogins(opts.config.operatorGithubLogins);
        const operatorMention = mentioned.length === 0 ? "" : `${mentioned.map((login) => `@${login}`).join(" ")}: `;
        if (!issueUrl) try {
          issueUrl = await escalateForTask({ class: "BLOCKED", taskId: opts.taskId, runId: opts.runId,
            headSha: scopeHead, cause: escalationCause(currentMergeConflict !== undefined, noReviewYet), contractRevision: identityKey,
            ...(headIndependent ? { headDedup: "independent" as const } : {}),
            summary: scopeKind === "workflow"
              ? `PR #${prNumber} needs a workflow repair outside the fix lane — ${opts.prUrl}`
              : scopeKind === "instrument" ? `PR #${prNumber} needs an instrument edit only the operator can grant — ${opts.prUrl}`
              : scopeKind === "unfiled" ? `unfiled PR #${prNumber} needs scope outside its own diff — ${opts.prUrl}`
              : `PR #${prNumber} still needs a scope decision after its partial repair — ${opts.prUrl}`,
            detail: `${operatorMention}${opts.prUrl} ` + (scopeKind === "workflow"
              ? `needs workflow edits that the fix lane cannot amend or commit: ${workflowPaths.join(", ")}.`
              : scopeKind === "instrument" ? `needs instrument edits a scope amendment always refuses (instrument-path): ${instrumentPaths.join(", ")}.`
              : scopeKind === "unfiled" ? "has no plan record to amend." : `scope amendment was refused (${refusal}).`) +
              (repairNote ? ` ${repairNote}` : "") + ` Round ${roundId} ${neededPaths}${heldNote}\n\n` +
              `Worker's NEEDS_SCOPE diagnosis (including any main-inherited cause):\n${fixReport}\n\n` +
              `Failing check signature:\n${(priorCiFailures ?? []).map((failure) => `- ${summarizeCiFailure(failure)}`).join("\n")}` +
              (scopeKind === "workflow" ? `\n\nBaked-closure catalog:\n${bakedClosureCatalogDetails((priorCiFailures ?? []).map((failure) => failure.logTail ?? "").join("\n"))}` : ""),
            options: [{ label: "route-repair", detail: "route the named paths to their owner or a filed repair task" },
              { label: "revise-pr", detail: headIndependent
                ? "grant exactly these paths to this PR's fix lane: the operator replies revise-pr on this issue"
                : "revise this PR's scope explicitly, then resume its fix lane" }],
            recommendation: "route-repair", consequence: "this fix lane stays down at this head until its scope is resolved" },
          { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
          repairNote ? `${repairNote} This PR ${neededPaths}${heldNote}` : undefined);
        } catch (error) {
          deliveryError = { error: String(error) };
        }
        const reason = issueUrl ? `${scopeKind} scope need escalated` : `${scopeKind} scope escalation undelivered`;
        deps.log("fix.scope_amendment", { outcome: issueUrl ? `${scopeKind}-escalated` : `${scopeKind}-escalation-failed`,
          identity_key: identityKey, paths, head_sha: scopeHead, pr_number: prNumber, round_id: roundId,
          issue_url: issueUrl, reason, contract_revision: currentContractRevision, ...deliveryError,
          ...(headIndependent ? { red_test_files: baseReproductionFiles(priorCiFailures ?? []) } : {}) });
        deps.log("fix.stood_down", { site: `rung.${scopeKind}_scope`, head_sha: scopeHead, reason, paths, issue_url: issueUrl });
        return { reason, issueUrl };
      };
      const finishScopeRound = () => logFixDone(landing?.landed ? landing.remoteHead ?? expectedHeadShaForPush : undefined, undefined, landing);
      // W1-T17641: retry an untouched instrument request once without granting scope. Repeats and real edits escalate.
      if (workflowPaths.length === 0 && instrumentPaths.length > 0 && staleRemoval === undefined &&
          untouchedInstrumentNote === undefined && roundStartSha !== undefined &&
          await instrumentPathsUntouched(opts.worktreePath, roundStartSha, instrumentPaths, deps.scopeAmendmentGit)) {
        untouchedInstrumentNote = untouchedInstrumentRetryNote(instrumentPaths);
        deps.log("fix.scope_amendment", { outcome: "instrument-untouched-retry", paths: instrumentPaths,
          head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId });
        logFixDone(undefined, "instrument_untouched_retry");
        continue;
      }
      if (workflowPaths.length > 0 || instrumentPaths.length > 0 || unfiledScope) {
        const scopeKind = workflowPaths.length > 0 ? "workflow" : instrumentPaths.length > 0 ? "instrument" : "unfiled";
        const repairedHead = await pushScopeRepair();
        if (typeof repairedHead === "object") return repairedHead;
        if (renameRefusal) {
          refuseRename(renameRefusal);
          continue;
        }
        const { reason, issueUrl } = await escalateScope(scopeKind, repairedHead);
        finishScopeRound();
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason, issueUrl });
      }
      // A test selector identifies a check or census entry. It cannot be added to files.
      if (testSelectorRetryNote === undefined && admitFixTests && !proofRepairRound && !fixResult.isError &&
          !harnessCommitRefused && paths.every(isRepairableTestScopeSelector)) {
        testSelectorRetryNote = `The last round requested scope for test selectors: ${paths.join(", ")}. ` +
          "Use the failing check and its diagnostic to repair the underlying code or fixture within the existing scope. " +
          "Keep the check and its assertions. If the diagnostic names a live origin/main read, use an isolated fixture repo. " +
          "Save the repair and report FIX_OUTCOME: FIXED. If you still need scope, name the actual repo-relative files, without selectors.";
        lastGateSnapshot = undefined;
        deps.log("fix.scope_amendment", { outcome: "test-selector-retry", paths,
          head_sha: priorHeadSha, pr_number: prNumber, round_id: roundId });
        logFixDone(undefined, "test_selector_retry", undefined, { fix_outcome: "NOT_LANDED", worker_fix_outcome: "NEEDS_SCOPE" });
        continue;
      }
      let amendment: ScopeAmendmentOutcome;
      let scopeAsks = 0;
      // The paths the writer's latest answer covers. A dropped path was never put to it, so no answer speaks for it.
      let answeredPaths = scopeAction.paths;
      const readWorkerChanged = (): string[] => {
        const changed = host.workerChangedPaths(hostWorktreeGit(opts.worktreePath, ["status", "--porcelain", "-z", host.GIT_UNTRACKED_FILES_ALL]));
        if (roundStartSha) changed.push(...hostWorktreeGit(opts.worktreePath, ["diff", "--name-only", "-z", roundStartSha, "HEAD"]).split("\0").filter(Boolean));
        return changed;
      };
      // W1-T9807: main's touch refuses only a path main is repairing, one this ci-log round's red names (#10369).
      const scopeMainOwned = fixMode === "ci-log" && logNamedMain.outcome === "compared"
        ? fixAction.paths.filter((path) => logNamedMain.owned.includes(path)) : [];
      if (scopeMainOwned.length > 0) {
        amendment = { kind: "refused", reason: "main-owned",
          detail: `main changed ${scopeMainOwned.join(", ")} since this PR's merge base; refresh against main` };
        let read: { paths: string[] } | { error: string };
        try { read = { paths: readWorkerChanged() }; } catch (error) { read = { error: String(error) }; }
        const changed = "paths" in read ? read.paths : undefined;
        const mainTip = host.hostWorktreeGitResult(opts.worktreePath, ["rev-parse", "--verify", "refs/remotes/origin/main"]);
        deps.log("fix.scope_amendment", { outcome: amendment.kind, ...amendment, paths: fixAction.paths, head_sha: priorHeadSha,
          pr_number: prNumber, main_sha: mainTip.status === 0 ? mainTip.stdout.trim() : undefined,
          changed_paths: changed && fixAction.paths.filter((path) => changed.includes(path)), changed_paths_error: "error" in read ? read.error : undefined });
      } else {
        const readRefusedSources = async (workerChanged: string[]): Promise<{ kept: string[]; restored: string[] } | undefined> => {
          const candidates = changedPathsOutsideDeclaredFiles([...new Set(scopeRefusedPaths())], roundDeclaredFiles())
            .filter((path) => !path.startsWith("test/") && !path.startsWith("plan/") &&
              !protectedScopePath(path) && !SCOPE_GRANTABLE_INSTRUMENTS.has(path));
          if (candidates.length === 0) return undefined;
          const git = (args: string[]) => hostWorktreeGitAsync(opts.worktreePath, args, { maxBuffer: 1 << 26 });
          try {
            const base = (await git(["merge-base", "refs/remotes/origin/main", "HEAD"])).trim();
            // Compare the saved repair, including uncommitted restorations, with the merge base.
            const tree = await worktreeContentTree(opts.worktreePath, deps.say);
            if (tree === undefined) return undefined;
            const changed = new Set((await git(["diff", "--name-only", "--no-renames", "-z", base, tree])).split("\0"));
            return { kept: candidates.filter((path) => changed.has(path)),
              restored: candidates.filter((path) => workerChanged.includes(path) && !changed.has(path)) };
          } catch (error) {
            deps.say(`fix rung: asking only for the worker's scope paths because the merge-base diff is unreadable: ${String(error)}`);
            return undefined;
          }
        };
        const ask = async (extra: { retry?: 1 }): Promise<ScopeAmendmentOutcome> => {
          scopeAsks++;
          try {
            const tests = refusedTests().filter((path) => scopeAction.paths.includes(path));
            const workerChanged = readWorkerChanged();
            const sources = await readRefusedSources(workerChanged);
            const kept = sources?.kept ?? [];
            const restored = sources?.restored ?? [];
            const requested = [...new Set([...scopeAction.paths, ...kept])];
            const changed = [...workerChanged.filter((path) => !restored.includes(path)), ...tests, ...kept];
            // W1-T10900: drop untouched paths before requesting scope. W1-T15484: judge an all-untouched ask and open one reviewed amendment.
            const touched = requested.filter((path) => changed.includes(path));
            const dropped = scopeAction.paths.filter((path) => !changed.includes(path));
            answeredPaths = touched.length === 0 ? scopeAction.paths : touched;
            if (touched.length === 0) return await amendScope(scopeAction.paths, changed, priorHeadSha, true, { ...extra, judged_on_request: true });
            return await amendScope(touched, changed, priorHeadSha, true, { ...extra,
              ...(dropped.length > 0 ? { dropped_paths: dropped } : {}),
              ...(restored.length > 0 ? { saved_paths: [...touched, ...restored] } : {}) });
          } catch (error) {
            const refused = { kind: "refused" as const, reason: "worker-diff-unreadable", detail: String(error) };
            deps.log("fix.scope_amendment", { outcome: refused.kind, ...refused, paths: scopeAction.paths, head_sha: priorHeadSha, ...extra });
            return refused;
          }
        };
        amendment = await ask({});
        // W1-T12543: a refusal a fresh read can clear is asked once more before this round refuses its commit.
        if (amendment.kind === "refused" && (SCOPE_AMENDMENT_RETRYABLE_REFUSALS.has(amendment.reason) || amendment.reason === "ops-landing-refused" || (amendment.reason === "ops-landing-failed" && /during the plan preflight|task-files-landing-pending/.test(amendment.detail)))) amendment = await ask({ retry: 1 });
      }
      if (amendment.kind !== "refused") {
        logFixDone(undefined, "scope_amendment_pending");
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "awaiting scope amendment merge" });
      }
      const newPaths = newPathScopeRefusalPaths(opts.taskId, amendment, fixAction.paths);
      if (prNumber !== undefined && newPaths.length > 0) {
        const previouslyPresent = host.hostWorktreeGitResult(opts.worktreePath, ["ls-tree", "-z", priorHeadSha, "--", ...newPaths]);
        if (previouslyPresent.status === 0 && previouslyPresent.stdout.length === 0) {
          const reason = "new paths need a successor task record";
          const revision = await readNewPathContractRevision() ?? currentContractRevision;
          deps.log("fix.scope_amendment", { outcome: "new-path-amendment-needed", task_id: opts.taskId,
            paths: newPaths, head_sha: priorHeadSha, pr_number: prNumber, contract_revision: revision });
          finishScopeRound();
          return finish({ outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason });
        }
      }
      const repairedHead = await pushScopeRepair();
      if (typeof repairedHead === "object") return repairedHead;
      if (preflightStandDown) return preflightStandDown;
      if (preflightRefusal) continue;
      if (renameRefusal) {
        refuseRename(renameRefusal);
        continue;
      }
      const refusal = `${amendment.reason}: ${amendment.detail}`;
      deps.log("fix.commit_refused", { round_id: roundId, strike: attempt, round, head_sha: priorHeadSha,
        reason: `non-test paths need scope (${refusal})` + (repairedHead ? `. In-scope repairs pushed in ${repairedHead}. Scope still needed for ${paths.join(", ")}` : ""),
        scope_amendment_detail: `NEEDS_SCOPE ${fixAction.paths.join(",")}`,
        scope_amendment_refusal: amendment.reason, scope_amendment_refusal_detail: amendment.detail, scope_amendment_asks: scopeAsks,
        fix_outcome: outcome?.kind, ...censusRetryFields });
      if (repairedHead !== undefined && scopeMainOwned.length === 0) {
        // Carry a path-not-changed refusal to the repaired head for one retry, then ask a person.
        const sameAsk = (row: Record<string, unknown>, asked: readonly string[] = paths) => Array.isArray(row.paths) &&
          [...new Set(row.paths.map(String))].sort().join("\0") === [...asked].sort().join("\0");
        const carriedBefore = roundLedger.some((row) => row.step === "fix.scope_amendment" && row.head_sha === priorHeadSha &&
          row.outcome === "refused" && row.reason === "path-not-changed" && typeof row.carried_from === "string" && sameAsk(row));
        if (amendment.reason === "path-not-changed" && !carriedBefore) {
          const reason = "path-not-changed refusal carried to the repaired head for a retry";
          deps.log("fix.scope_amendment", { outcome: "refused", reason: amendment.reason, detail: amendment.detail,
            paths: scopeAction.paths, head_sha: repairedHead, pr_number: prNumber, round_id: roundId, carried_from: priorHeadSha,
            contract_revision: currentContractRevision });
          finishScopeRound();
          return finish({ outcome: "stood_down", review, strikes, retriggers, reason });
        }
        // W1-T16600: retry once on the repaired head. A repeated answer for the same declared paths goes to a person.
        const correctedBefore = roundLedger.some((row) => row.step === "fix.scope_amendment" && row.task_id === opts.taskId &&
          row.pr_number === prNumber && row.outcome === "already-declared" && typeof row.carried_from === "string" &&
          sameAsk(row, answeredPaths));
        if (amendment.reason === "already-declared" && !correctedBefore) {
          if (scopeCorrection === undefined) lastGateSnapshot = undefined;
          scopeCorrection = { paths: answeredPaths, note: `${answeredPaths.join(", ")} are declared in ${opts.taskId}'s ` +
            "files: the scope amendment writer refused the ask as already-declared. These paths are in scope. " +
            "Edit them, do not report NEEDS_SCOPE for them." };
          deps.log("fix.scope_amendment", { outcome: "already-declared", paths: answeredPaths,
            dropped_paths: scopeAction.paths.filter((path) => !answeredPaths.includes(path)), head_sha: repairedHead,
            pr_number: prNumber, round_id: roundId, carried_from: priorHeadSha, contract_revision: currentContractRevision });
          logFixDone(repairedHead, "scope_already_declared", landing);
          // The next round starts from the repair this rung pushed, so that head is its own and not a foreign advance.
          currentPinnedSha = currentPrHeadSha = rungOwnHeadSha = repairedHead;
          review = { ...review, headSha: repairedHead };
          continue;
        }
        const { issueUrl } = await escalateScope("refused", repairedHead, refusal);
        finishScopeRound();
        return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "non-test paths need scope", issueUrl });
      }
      finishScopeRound();
      if (scopeMainOwned.length > 0 && landing?.landed !== false && deps.updateBranch && prNumber !== undefined) {
        const refresh = { pr_number: prNumber, head_sha: priorHeadSha, red_checks: [...new Set((currentCiFailures ?? []).map((f) => f.name))],
          test_files: [], matching_base_files: scopeMainOwned, method: "merge", reason: "scope-main-owned" };
        deps.log(REFRESH_DECIDED_STEP, forcedRefreshFields({
          prNumber, headSha: priorHeadSha, forcedBy: "fix-scope-main-owned", nowMs: systemClock.now(),
        }));
        try {
          const updated = await deps.updateBranch(prNumber);
          if (updated.ok) {
            deps.log("fix.base_refreshed", { ...refresh, scope_amendment_after_refresh: fixAction.paths });
            return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "scope_amendment_after_refresh" });
          } else deps.log("fix.base_refresh_failed", { ...refresh, error: updated.error ?? "no error reported" });
        } catch (error) {
          deps.log("fix.base_refresh_failed", { ...refresh, error: String(error) });
        }
      }
      return finish({ outcome: "stood_down", review, strikes, retriggers, reason: "non-test paths need scope" });
    }

    // A shell-less commit refusal leaves no head to push or wait on. Sweep reads the refusal and the separate retry tally (W1-T5542).
    if (harnessCommitRefused) {
      // W1-T5544: the parent checks PROOF_AMENDMENT against gate logs before a proof-only plan PR. Failures only log.
      if (proofRepairRound && proofDiscriminationNow) {
        amendProofs(proofDiscriminationNow);
      }
      logFixDone();
      if (censusCheck?.refusal) {
        rememberCensusRefusal(censusCheck.refusal);
        continue;
      }
      if (mergeCommitRefused || markerCommitRefused) continue;
      const refusedAtHead = fixRoundTally([...(deps.ledgerLines ?? (() => readLedgerLines(deps.ledgerPath)))(), ...roundRows], opts.taskId, priorHeadSha).refusals.length;
      // W1-T7748: a FIXED worker with no commit may have found a repaired head. Request one fresh review.
      if (shouldSelfHealNothingChanged(outcome?.kind, harnessCommitRefusalReason, refusedAtHead)) {
        deps.say("fix rung: the worker reported FIXED but changed nothing — re-reading the PR once before standing down");
        continue;
      }
      deps.say(
        `fix rung: refused (${Math.max(1, refusedAtHead)} at this head) by the harness — no commit was produced: ` +
          `${harnessCommitRefusalReason}`,
      );
      return finish({
        outcome: "stood_down",
        review,
        strikes,
        retriggers,
        reason: "harness commit refused",
        standDownReason: harnessCommitRefusalReason,
      });
    }

    let roundPush: FixRungOutcome | "refused" | undefined;
    await selfCheckBeforePush();
    // A verified scope merge can already be the round-start tree while still being new to the PR.
    if (!renameRefusal && reproduction && reproductionReview && expectedHeadShaForPush !== undefined && expectedHeadShaForPush !== priorHeadSha &&
        (expectedHeadShaForPush !== roundStartSha || scopeRepair?.kind === "push-merge" || priorReproduction)) {
      let previousReproduced: ReadonlySet<number> | undefined;
      let previousTurn = fixResult;
      let turn = 0;
      let decision: FixReproductionDecision;
      let measured: { head: string; outcome: typeof outcome };
      for (;;) {
        const head: string = expectedHeadShaForPush;
        measured = { head, outcome };
        decision = await checkReproduction(reproduction, head, turn);
        if (decision.state !== "not-reproduced" || turn >= REPRODUCTION_FOLLOW_UP_CAP) break;
        const reproduced = new Set(decision.criteria.flatMap((criterion, position) => criterion.state === "reproduced" ? [position] : []));
        if (previousReproduced && (reproduced.size <= previousReproduced.size ||
            [...previousReproduced].some((index) => !reproduced.has(index)))) break;
        previousReproduced = reproduced;
        const followupPrompt = [prompt, renderFixReproductionRequired(decision, reproductionReview)].join("\n\n");
        try {
          const turnReceipt = host.fixWorkerReceipt(deps.spawn, deps.log, host.fixWorkerRunId(opts.runId, `fix${attempt}-reproduction`,
            systemClock.now()), fixLaneBenchmarkWork(opts.task, deps.ledgerPath), { prUrl: opts.prUrl, roundId });
          const next = await settledFollowUpSpawn(learnedArms, turnReceipt, host.spawnFixWorkerBounded({ ...deps, spawn: turnReceipt.spawn }, {
            ...fixArgs, prompt: followupPrompt, resumeSessionId: previousTurn.sessionId,
            continuation: workerContinuation(previousTurn, followupPrompt, opts.worktreePath),
          }, { runId: opts.runId, taskId: opts.taskId, snapshot: { headSha: priorHeadSha, failingChecks: [] } }));
          if (next.kind !== "spawned") break;
          const result = accountWriter(next.result);
          additionalFixCostUsd += result.costUsd ?? 0;
          previousTurn = result;
          sessionToResume = result.sessionId;
          previousForResume = result;
          const report = workerTranscript(result);
          outcome = anchoredFixOutcome(report) ?? outcome;
          const accepted = outcome === undefined || outcome.kind === "FIXED";
          renameRefusal = await checkRoundRename(fixHarnessOwnsGit ? undefined : "HEAD");
          if (renameRefusal) break;
          if (accepted && fixHarnessOwnsGit && fixLeftEdits()) {
            await (deps.harnessCommitForShellLessWorker ?? host.harnessCommitForShellLessWorker)({
              harnessOwnsGit: true, commitCount: 0, ...(opts.guardRoundHead ? { priorHeadSha: head, branch: opts.branch } : {}),
              report, worktreePath: opts.worktreePath, declaredPaths: [...fixDeclaredPaths, ...ownRows],
              acceptance: opts.task.acceptance, admitTests: admitFixTests, assignmentId: result.selectionAssignmentId,
              prTaskId: readPrTaskId,
              derivedCommit: derivedFixCommit(unmet[0]?.claim ?? opts.task.title, opts.prUrl), log: deps.log, say: deps.say,
            });
          }
          const nextTree = await reproductionIo.readTree(opts.worktreePath);
          expectedHeadShaForPush = nextTree.head;
          // The check records an unavailable verdict for a new commit whose checkout still has local edits.
          if (nextTree.head === head || !accepted) break;
          turn += 1;
        } catch (error) {
          deps.say(`fix rung: reproduction worker turn failed: ${String(error).slice(0, 500)}`);
          break;
        }
      }
      const answeredByCi = !renameRefusal && decision.state === "not-reproduced" && expectedHeadShaForPush === measured.head &&
        await ciRedCleared(decision, measured.head, turn);
      // The commit being pushed is the measured one, so it carries the outcome its own turn reported.
      if (answeredByCi) outcome = measured.outcome;
      if (!renameRefusal && decision.state === "not-reproduced" && !answeredByCi) {
        pendingReproduction = { reviewedHead: priorHeadSha, decision, criteria: reproduction };
        progressRoundReason = turn >= REPRODUCTION_FOLLOW_UP_CAP
          ? `The proof-named tests did not reproduce the review failure after reaching the reproduction follow-up cap (${REPRODUCTION_FOLLOW_UP_CAP}).`
          : "The proof-named tests did not reproduce the review failure and the round made no further reproduction progress.";
        logFixDoneRow(undefined, undefined, undefined, { fix_outcome: "NEEDS_REPRODUCTION",
          worker_fix_outcome: outcome?.kind ?? "unstated", unpushed_head_sha: expectedHeadShaForPush, reason: progressRoundReason });
        recordFixLearningsOutcome("no_push");
        releaseRoundClaim();
        continue;
      }
      if (!renameRefusal && priorReproduction) {
        pendingReproduction = undefined;
        progressRoundReason = undefined;
      }
    }
    if (!renameRefusal && expectedHeadShaForPush && outcome?.kind === "FIXED") {
      workerProofResults = await runWorkerAcceptanceProofs({ worktreePath: opts.worktreePath,
        headSha: expectedHeadShaForPush, criteria: unmet }, opts.workerProofIo);
    }
    renameRefusal ??= await checkRoundRename("HEAD");
    if (renameRefusal) {
      refuseRename(renameRefusal);
      continue;
    }
    if (await refuseRemovedProofAssertionsForNextStrike(expectedHeadShaForPush)) {
      if (preflightStandDown) return preflightStandDown;
      continue;
    }
    if (await refuseRedCandidate(expectedHeadShaForPush, undefined, healRedPreflight)) {
      if (preflightStandDown) return preflightStandDown;
      continue;
    }
    let landing: FixRoundLanding = { landed: false, outcome: "failed", reason: "the push did not return" };
    try {
      const priorHeadSha = opts.guardRoundHead && fixHarnessOwnsGit && ownedSessionPushGuard === undefined ? roundPushBaseSha : undefined;
      roundPush = await landRoundPush(() => deps.push(opts.worktreePath, opts.branch, expectedHeadShaForPush, priorHeadSha, ownedSessionPushGuard), expectedHeadShaForPush, "rung.strike", priorHeadSha, pushJoinFields);
      landing = await roundLanding(expectedHeadShaForPush);
    } catch (error) {
      landing = pushThrew(error);
      throw error;
    } finally {
      logPushedRoundDone(landing, roundPush === undefined);
    }
    if (roundPush === "refused") continue;
    if (roundPush) return finish({ ...roundPush, strikes: unlandedStrikes() });
    if (!landing.landed) return finish(notLandedOutcome(landing));
    renameDodgeBaseSha = undefined;
    preflightRefusedBaseSha = undefined;
    const pushedHeadSha = landing.remoteHead ?? expectedHeadShaForPush;

    recordHeadProviderAfterPush(
      {
        taskId: opts.taskId,
        prUrl: opts.prUrl,
        source: "fix",
        worker: fixResult,
        // Read after the harness commits a shell-less worker's edits: that commit is the worker's own work.
        workerHeadCreatedLocally: host.workerCreatedCurrentHead(opts.worktreePath, workerHeadReflogBefore),
        priorHeadSha,
      },
      {
        readProducedHeadSha: () => hostWorktreeGit(opts.worktreePath, ["rev-parse", "HEAD"]).trim(),
        readHeadSha: deps.readHeadShaForProvenance ?? host.readHeadShaRest,
        log: deps.log,
      },
    );

    if (opts.handOffCiWait && pushedHeadSha !== undefined && pushedByThisRound(pushedHeadSha)) {
      return handOffCi({ roundId, headSha: pushedHeadSha, priorHeadSha, strikes, retriggers, mode: fixMode,
        generatorAttempts: generatorFixAttempts,
        workerRound: { runId: opts.runId, attempt, round },
        ...(archivedTranscript === undefined ? {} : { transcript: { runId: opts.runId, rung: transcriptRung } }),
        priorUnmetClaims: [...priorUnmetClaims], priorCiFailures, proofDiscrimination: evidence.proofDiscrimination });
    }

    // W1-T13991: name the retained claim during CI wait. Arm authorship only after review of the round's own head.
    const logCiWait: Parameters<typeof deps.waitForCiGreen>[1] = (step, extra) => {
      if (keptForWait === undefined || step !== "run.awaiting_external" || extra?.waiting_on !== "ci" || extra.head_sha !== keptForWait.headSha) {
        return deps.log(step, extra);
      }
      deps.log(step, { ...extra, round_id: roundId, round_started_at_ms: fixRoundStartedAtMs, branch_claim_run_id: keptForWait.claimRunId });
    };
    const waited = opts.waitForOwnHeadCi === undefined
      ? await deps.waitForCiGreen(opts.prUrl, logCiWait)
      : await opts.waitForOwnHeadCi(opts.prUrl, logCiWait, keptForWait?.headSha);
    const handed = opts.liveRoundHandoff?.();
    // W1-T13991: terminal CI red takes precedence over a review handoff in the same poll.
    const resumed = host.ciGateState(waited) === "red" ? undefined : handed;
    const ci = resumed?.failure === "check" ? { state: "red" as const, sha: resumed.headSha } : waited;
    const shadowCi = host.ciGateState(ci);
    if (pushedByThisRound(pushedHeadSha) && ciGateSha(ci) === pushedHeadSha &&
        (shadowCi === "green" || shadowCi === "red")) {
      recordFixLearningsOutcome(shadowCi, pushedHeadSha);
    }
    const handoff = ciHandoff(ci);
    if (handoff) return finish(handoff);
    const claimLostAfterCi = branchClaimLost();
    if (claimLostAfterCi) return finish(claimLostAfterCi);
    noteCiWait(ci); // W1-T14871: every later round of this rung reads the head this wait judged
    if (handed) {
      deps.log("fix.live_round_resumed", { round_id: roundId, strike: strikes, head_sha: handed.headSha, failure: resumed?.failure ?? "check",
        ...(resumed === undefined ? { handed_failure: handed.failure, precedence: "ci_red" } : {}) });
    }
    if (resumed?.review) {
      // A review of the round's own head, as origin/main's own review below: it arms the authorship guard for that head.
      rungOwnHeadSha = resumed.headSha;
      currentPinnedSha = currentPrHeadSha = resumed.headSha;
      handedReview = resumed;
      review = resumed.review;
      noReviewYet = false;
      currentMergeConflict = undefined;
      continue;
    }
    if (resumed?.failure === "conflict") {
      // If a moved main conflicts with this head, the next pre-strike check handles it. A mergeable head stands down.
      currentPinnedSha = currentPrHeadSha = resumed.headSha;
      noReviewYet = true;
      currentCiFailures = [];
      currentMergeConflict = undefined;
      continue;
    }
    {
      const outcome = await completeCi(ci, { roundId, priorHeadSha, pushedHeadSha, fixMode, transcript: workerTranscript(fixResult),
        priorUnmetClaims, priorCiFailures, resumed, proofDiscrimination: evidence.proofDiscrimination, completeRound: logFixDone });
      if (outcome) return outcome;
    }
  }

  async function completeCi(ci: CiGateOutcome | "green" | "red" | "timeout", context: {
    roundId: string; priorHeadSha: string; pushedHeadSha?: string; fixMode: string; transcript: string;
    priorUnmetClaims: ReadonlySet<string>; priorCiFailures?: CiFailure[]; resumed?: LiveRoundHandoff;
    proofDiscrimination?: ProofDiscriminationEvidence; completeRound?: () => void;
  }): Promise<FixRungOutcome | undefined> {
    const { roundId, priorHeadSha, pushedHeadSha, fixMode, transcript, priorUnmetClaims,
      priorCiFailures, resumed, proofDiscrimination, completeRound } = context;
    // W1-T2804: the gate and miner share one SHA to prevent a mixed-head read.
    currentPinnedSha = ciGateSha(ci) ?? currentPinnedSha;
    currentPrHeadSha = ciGateSha(ci) ?? pushedHeadSha ?? currentPrHeadSha;
    partialFixCi = host.ciGateState(ci) === "timeout";
    if (host.ciGateState(ci) !== "green") {
      deps.log("fix.ci_not_green", { strike: strikes, ci: host.ciGateState(ci), sha: ciGateSha(ci) });
      // W1-T138 (#303/#305/#292/#315): without a new review, target current reds on the next strike.
      noReviewYet = true;
      pushedRedAwaitsMainCheck = host.ciGateState(ci) === "red";
      if (resumed?.failure === "check") {
        try {
          const { owner, repo } = opts.reviewBase;
          // The sweep's ordinary failure reader can use the PR's current rollup even when given a SHA.
          const failures = resumed.ciFailures?.length ? resumed.ciFailures : await fetchCiFailuresAsync(owner, repo,
            await rollupForAsync(owner, repo, resumed.headSha, args => ghJsonAsync(args, undefined, undefined, { fresh: true })));
          handedCheckEvidence = { headSha: resumed.headSha, failureCount: failures.length };
          currentCiFailures = failures;
          for (const f of failures) everRedCiCheckNames.add(f.name);
        } catch (error) {
          deps.log("fix.ci_failures_fetch_error", { strike: strikes, error: String(error) });
        }
      } else if (deps.fetchCiFailures) {
        try {
          currentCiFailures = await deps.fetchCiFailures(opts.prUrl, ciGateSha(ci));
          for (const f of currentCiFailures) everRedCiCheckNames.add(f.name);
        } catch (e) {
          deps.log("fix.ci_failures_fetch_error", { strike: strikes, error: String((e as Error)?.message ?? e) });
        }
      }
      // #10787: named red checks prove the merge ref computed. Re-probe mergeability before targeting that failure.
      if (host.ciGateState(ci) === "red" && (currentCiFailures?.length ?? 0) > 0) leaveMergeMode("rung.ci_red", ciGateSha(ci));

      // W1-T2328: only ci-log rounds compare refreshed findings with `priorCiFailures` via `detectCiLogVerdictUnchanged`.
      if (priorCiFailures !== undefined) {
        const ciFalseBlockReason = detectCiLogVerdictUnchanged({
          priorFailures: priorCiFailures,
          currentFailures: currentCiFailures ?? [],
        });
        if (ciFalseBlockReason) {
          // The stand-in escalates here as the former rung did; a wired judge rules it at the next judgment.
          const stop = judgeIsStandIn ? await consultAtSite(ciFalseBlockReason) : undefined;
          if (stop?.verdict === "unavailable") return { outcome: "handed_off", review, strikes, retriggers, reason: stop.reason };
          if (stop?.verdict === "escalate") {
          // W1-T177: fresh terminal-state read before filing, so a PR gone terminal gets no false-block escalation.
          const preCiFalseBlockStandDown = await fixRungStandDownReason(deps.readLiveState, opts.prUrl, "rung.ci_false_block", deps.log);
          if (preCiFalseBlockStandDown) {
            deps.log("fix.stood_down", { site: "rung.ci_false_block", strikes, reason: preCiFalseBlockStandDown.reason });
            deps.say(`fix rung: standing down before ci-log false-block escalation — ${preCiFalseBlockStandDown.reason}`);
            return {
              outcome: "stood_down",
              review,
              strikes,
              retriggers,
              reason: preCiFalseBlockStandDown.reason,
              standDownReason: preCiFalseBlockStandDown.reason,
            };
          }
          deps.log("fix.ci_false_block", { strike: strikes, reason: ciFalseBlockReason });
          deps.say(
            `fix rung: ESCAPING after strike ${strikes}/${opts.strikeCap} — ${ciFalseBlockReason} — escalating for ` +
              `re-judgment rather than striking toward exhaustion: ${opts.prUrl}`,
          );
          const issueUrl = await escalateForTask(
            {
              class: "BLOCKED",
              taskId: opts.taskId,
              runId: opts.runId,
              headSha: review.headSha,
              cause: escalationCause(false, true),
              summary: `ci-log false-block after ${strikes} strike(s) (${ciFalseBlockReason}) — ${opts.prUrl}`,
              detail:
                `The blocked_ci FIX RUNG (ci-log mode, W1-T94/W1-T100/W1-T2328) detected a CI-LOG FALSE-BLOCK it ` +
                `cannot resolve by dispatching more code: ${ciFalseBlockReason}. Failing check(s):\n\n` +
                renderEscalationEvidence(currentCiFailures ?? [], (f) => `- ${summarizeCiFailure(f)}`, currentCiFailures !== undefined) +
                (() => {
                  const trajectory = renderCiTrajectoryLine(everRedCiCheckNames, (currentCiFailures ?? []).map((f) => f.name));
                  return trajectory ? `\n\n${trajectory}` : "";
                })() +
                `\n\nThis strike's push landed a real commit and the check(s) re-ran, but the annotation findings ` +
                `are byte-identical to what the previous round already observed — a further strike could only ` +
                `re-discover what this one already showed. Escalating for a HUMAN RE-JUDGMENT after ${strikes} ` +
                `strike(s) instead of spending the remaining strike(s) confirming the same finding again.`,
              options: [
                {
                  label: "hand-fix",
                  detail: "resolve the failing check(s) on the same branch by hand, then push to re-trigger CI.",
                },
                { label: "close", detail: "close the PR and re-scope the task if the check itself cannot be satisfied." },
              ],
              recommendation: "hand-fix",
            },
            { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
          );
          deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason: "ci_false_block", judged_loop: stop.loop });
          deps.say(`fix rung: escalated (ci-log false-block) — ${issueUrl}`);
          return finish({ outcome: "escalated", review, strikes, retriggers, reason: "ci_false_block", issueUrl });
          }
          progressRoundReason = ciFalseBlockReason;
          deps.log("fix.ci_false_block", { strike: strikes, reason: ciFalseBlockReason });
        }
      }

      return undefined; // The next judgment sees the refreshed red set and this round's finding.
    }

    currentCiFailures = [];
    // W1-T106: green CI proves the merge ref computes, so merge mode ends (a named red ends it above, #10787).
    currentMergeConflict = undefined;

    const judgedCiHead = ciGateSha(ci);
    if (recheck && judgedCiHead !== undefined && judgedCiHead === (pushedHeadSha)) recheck.clear();
    if (judgedCiHead !== undefined) {
      const checkout = await hostWorktreeGitAsync(opts.reviewBase.headCheckoutDir, ["rev-parse", "HEAD"]).then(
        head => ({ kind: "known" as const, headSha: head.trim() }),
        error => ({ kind: "unknown" as const, reason: String(error) }),
      );
      if (checkout.kind === "unknown" || checkout.headSha !== judgedCiHead) {
        const reason = checkout.kind === "unknown" ? `review checkout unreadable after CI: ${checkout.reason}`
          : `CI judged ${judgedCiHead}, but the review checkout is ${checkout.headSha}`;
        deps.log("fix.stood_down", { site: "rung.post_ci_review_source", ci_head_sha: judgedCiHead,
          ...(checkout.kind === "known" ? { checkout_head_sha: checkout.headSha } : { checkout_error: checkout.reason }), reason });
        return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
      }
    }

    // W1-T3501: review the current PR body, mark a transcript fallback, and retain the transcript for proof amendments.
    let reviewReport = transcript;
    let reviewInputBody: string | undefined;
    // W1-T1254/W1-T3501: only fetching the live body clears the substitute flag before changeset detection.
    let reviewReportIsSubstitute = true;
    // Keep the transcript cause until the fetch succeeds or the catch records its failure.
    let reviewReportSubstituteCause: import("../../lib/review.js").ReportSubstituteCause = { kind: "never-fetched", fixMode };
    const fetchBody = deps.fetchPrBody ?? host.fetchPrBodyViaGh;
    try {
      reviewReport = await fetchBody(opts.prUrl);
      reviewInputBody = reviewReport;
      // A failed fetch leaves the substitute report and flag intact.
      reviewReportIsSubstitute = false;
    } catch (e) {
      reviewReportSubstituteCause = { kind: "fetch-failed" };
      deps.log("fix.body_fetch_error", { strike: strikes, error: String((e as Error)?.message ?? e) });
    }
    if (fixMode === "body-coverage") {
      // W1-T307: update drifted changeset counts or paths before review. Failed updates keep the fetched body.
      try {
        const fetchDiffFiles = deps.fetchPrDiffFiles ?? host.fetchPrDiffFilesViaGh;
        const diffFiles = await fetchDiffFiles(opts.prUrl);
        // W1-T1264 (design (iii), "BOTH CONSUMERS CARRY IT"): log the recognition count `judgeReview` also carries, since
        // `deriveChangesetClaimUpdate` returns none, so authors see how many claims the detector read.
        const recognition = recognizeChangesetClaims(reviewReport, diffFiles);
        deps.log("fix.body_claim_recognition", {
          strike: strikes,
          recognised: recognition.recognisedCount,
          contradictions: recognition.contradictions.length,
          // A drifted count is still repaired here, so count it; otherwise a rewritten body would log 0/0.
          stale_counts: recognition.staleCountClaims.length,
          fence_unbalanced_at_eof: recognition.fenceUnbalancedAtEof,
        });
        const updatedBody = deriveChangesetClaimUpdate(reviewReport, diffFiles);
        if (updatedBody !== undefined) {
          const writeBody = deps.updatePrBody ?? host.updatePrBodyViaGh;
          await writeBody(opts.prUrl, updatedBody);
          deps.log("fix.body_claim_updated", { strike: strikes });
          deps.say(
            `fix rung: this strike's commit changed the file set — updated the PR body's stale ` +
              `changeset claim to match before re-review`,
          );
          reviewReport = updatedBody;
          reviewInputBody = updatedBody;
          // W1-T1254 (ii): use the body written here for this strike's changeset check, even if fetching threw.
          reviewReportIsSubstitute = false;
        }
      } catch (e) {
        deps.log("fix.body_claim_update_error", { strike: strikes, error: String((e as Error)?.message ?? e) });
      }
    }
    // W1-T3434: the parent owns the capped-proof amendment (Standing rule 15, prompt-render.ts).
    if (fixMode === "proof-discrimination" && proofDiscrimination) {
      const { amendProofs, repairBodyProofs } = fixProofActions(transcript, priorHeadSha);
      // The proposal comes from the worker transcript. `reviewReport` now holds the live body.
      if (proofDiscrimination.bodyRepair === true) {
        const repaired = await repairBodyProofs(proofDiscrimination);
        if (repaired.kind === "refused") {
          // A refused or empty proposal ends the round; the sweep holds it until the head, contract or body changes.
          const reason = `taskless capped proof not repaired in the PR body: ${repaired.reason}`;
          deps.log("fix.stood_down", { site: "rung.body_proof_repair", head_sha: priorHeadSha, reason });
          completeRound?.();
          return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
        }
      } else amendProofs(proofDiscrimination);
    }
    // W1-T3557: re-resolve the current head's contract before review. `opts.task` is from sweep start.
    let reviewTask = opts.task;
    if (deps.resolveTaskContractAtHead) {
      let resolvedContract: CatalogTaskContract | undefined;
      let resolveError: string | undefined;
      try {
        resolvedContract = await deps.resolveTaskContractAtHead(opts.prUrl, opts.taskId);
      } catch (e) {
        // Carry resolver errors into the stand-down reason. A throw and an undefined result both leave the contract unreadable.
        resolveError = String((e as Error)?.message ?? e);
      }
      if (resolvedContract === undefined || resolvedContract.divergence !== undefined) {
        // Stand down without `deps.runReview` when the contract is unreadable. The next sweep resolves it again.
        const reason = resolveError
          ? `fix rung: current PR-head task contract unreadable — resolver threw: ${resolveError}`
          : `fix rung: current PR-head task contract unreadable — ${resolvedContract?.divergence?.reason ?? "no contract returned"}`;
        deps.log("fix.stood_down", { site: "rung.head_contract", strikes, reason, taskId: opts.taskId });
        deps.say(`fix rung: standing down — ${reason}`);
        return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
      }
      reviewTask = Object.assign({}, opts.task, {
        acceptance: resolvedContract.criteria,
        files: resolvedContract.taskDeclaredFiles,
        catalog: resolvedContract.taskCatalog,
      });
      deps.log("fix.head_contract_refreshed", {
        strike: strikes,
        criteria_count: resolvedContract.criteria.length,
        files_count: resolvedContract.taskDeclaredFiles?.length ?? 0,
        source: resolvedContract.source,
      });
    }
    // W1-T13958: the core checkout lacks the ops `sourcePath` blob. Reading it would hide the verdict behind cannot-evaluate.
    reviewTask = withoutOpsCatalogSource(reviewTask);
    review = await deps.runReview({
      owner: opts.reviewBase.owner,
      repo: opts.reviewBase.repo,
      prUrl: opts.prUrl,
      headRefName: opts.branch,
      task: reviewTask,
      report: reviewReport,
      implementationReport: transcript,
      reportIsSubstitute: reviewReportIsSubstitute,
      reportSubstituteCause: reviewReportSubstituteCause,
      reviewInputBody,
      settingsFile: opts.settingsFile,
      config: opts.config,
      budgetUsd: opts.budgetUsd,
      log: deps.log,
      say: deps.say,
      account: deps.account,
      reviewerMount: opts.reviewBase.reviewerMount,
      reviewerClockBoundMs: opts.reviewerClockBoundMs,
      workerTelemetry: opts.workerTelemetry,
      headCheckoutDir: opts.reviewBase.headCheckoutDir,
      reviewerCodeFreshness: opts.reviewerCodeFreshness,
      ledgerPath: deps.ledgerPath,
      runId: opts.runId,
      openTaskIds: opts.openTaskIds,
    });
    progressReviewInputDigest = reviewInputBody === undefined ? undefined : reviewInputDigest(review.headSha, reviewInputBody);
    currentPrHeadSha = review.headSha;
    if (review.verdictWithheld) {
      deps.log("fix.stood_down", { site: "rung.reviewer_code_freshness", strikes, reason: review.verdictWithheld });
      return { outcome: "stood_down", review, strikes, retriggers, reason: review.verdictWithheld, standDownReason: review.verdictWithheld };
    }
    // W1-T100: a real verdict exists for this head, so stay review-mode. W1-T138: a later push can flip it back.
    noReviewYet = false;
    // W1-T2293: record this round's substitute cause for the next pre-strike gate; undefined unless substituted.
    lastReportSubstituteCause = reviewReportIsSubstitute ? reviewReportSubstituteCause : undefined;
    // W1-T296: this round's push produced the reviewed head; the next authorship check compares against it.
    rungOwnHeadSha = review.headSha;
    deps.log("fix.review", {
      round_id: roundId,
      strike: strikes,
      state: review.state,
      unmet: review.criteria.filter((c) => !c.met).length,
      head_sha: priorHeadSha,
    });

    if (review.decisionDisposition === "in_flight") {
      const reason = `identical review decision ${review.reviewDecisionDigest ?? "unknown"} is already in flight`;
      deps.log("fix.stood_down", { site: "rung.review_decision", strikes, reason });
      return { outcome: "stood_down", review, strikes, retriggers, reason, standDownReason: reason };
    }
    if (review.decisionDisposition === "conflict") {
      const digest = review.reviewDecisionDigest ?? "unknown";
      const issueUrl = await escalateForTask(
        {
          class: "BLOCKED",
          taskId: opts.taskId,
          runId: opts.runId,
          summary: `conflicting terminal review verdicts for ${digest} — ${opts.prUrl}`,
          detail:
            `Two evaluators produced contradictory states for the identical content-addressed review decision ` +
            `${digest}. Remudero held the effective state at failure and withheld merge. Evaluator provenance: ` +
            `${JSON.stringify(review.evaluatorProvenance ?? null)}. No prompt, transcript or credential is stored.`,
          options: [
            { label: "re-judge", detail: "inspect the two evaluator records and post an operator decision" },
            { label: "hold", detail: "leave the PR blocked until a material decision input changes" },
          ],
          recommendation: "re-judge",
        },
        { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
      );
      deps.log("review.decision_conflict_escalated", { strike: strikes, review_decision_digest: digest, issue_url: issueUrl });
      return { outcome: "escalated", review, strikes, retriggers, reason: "review_decision_conflict", issueUrl };
    }

    // W1-T168 (#349/#360): escalate unfixable review false-blocks for re-judgment without spending another strike.
    const falseBlockReason = detectReviewFalseBlock({ priorHeadSha, priorUnmetClaims, current: review });
    if (falseBlockReason && judgeIsStandIn) {
      const stop = await consultAtSite(falseBlockReason);
      if (stop.verdict === "unavailable") return { outcome: "handed_off", review, strikes, retriggers, reason: stop.reason };
      if (stop.verdict === "escalate") judgedStop = { loop: stop.loop, reason: stop.reason };
    }
    if (falseBlockReason && judgedStop === undefined) {
      progressRoundReason = falseBlockReason;
      deps.log("fix.false_block", { strike: strikes, reason: falseBlockReason, head_sha: review.headSha });
      return undefined;
    }
    if (falseBlockReason) {
      // W1-T177: fresh terminal-state read before filing, so a PR gone terminal gets no false-block escalation.
      const preFalseBlockStandDown = await fixRungStandDownReason(
        deps.readLiveState,
        opts.prUrl,
        "rung.false_block",
        deps.log,
      );
      if (preFalseBlockStandDown) {
        deps.log("fix.stood_down", { site: "rung.false_block", strikes, reason: preFalseBlockStandDown.reason });
        deps.say(`fix rung: standing down before false-block escalation — ${preFalseBlockStandDown.reason}`);
        return { outcome: "stood_down", review, strikes, retriggers, reason: preFalseBlockStandDown.reason, standDownReason: preFalseBlockStandDown.reason };
      }
      const stillUnmet = review.criteria.filter((c) => !c.met);
      deps.log("fix.false_block", {
        strike: strikes,
        reason: falseBlockReason,
        floor_state: review.floorState,
        head_sha: review.headSha,
        prior_head_sha: priorHeadSha,
      });
      deps.say(
        `fix rung: ESCAPING after strike ${strikes}/${opts.strikeCap} — ${falseBlockReason} — escalating for ` +
          `re-judgment rather than striking toward exhaustion: ${opts.prUrl}`,
      );
      const issueUrl = await escalateForTask(
        {
          class: "BLOCKED",
          taskId: opts.taskId,
          runId: opts.runId,
          // W1-T2799 (B): the two W1-T195 dedup dimensions only this `escalate()` omitted, collapsing four heads into one
          // issue on #3889 and hiding repeats from the pre-strike gate. `cause` matches strike exhaustion's.
          headSha: review.headSha,
          cause: escalationCause(currentMergeConflict !== undefined, noReviewYet),
          // W1-T3579: the probe key's 4th dimension, so a re-admitted strike opens a revision-distinct issue (design note ii).
          contractRevision: currentContractRevision,
          summary: `review false-block after ${strikes} strike(s) (${falseBlockReason}) — ${opts.prUrl}`,
          detail:
            `The blocked_review FIX RUNG (W1-T76, W1-T168) detected a REVIEW FALSE-BLOCK it cannot resolve by ` +
            `dispatching more code: ${falseBlockReason}. Deterministic floor state: ` +
            `${review.floorState ?? "unknown"}; spawned-reviewer-inclusive verdict: ${review.state}; head ` +
            `${review.headSha.slice(0, 7)}. Unmet criteria:\n\n` +
            stillUnmet.map((c) => `- ${c.claim}\n  reason: ${c.reason}`).join("\n") +
            `\n\nThis is the #349/#360 stuck class: correct, test-passing code sat blocked while the fix rung ` +
            `burned strikes re-attempting a fix that could never change the verdict. Escalating for a HUMAN ` +
            `RE-JUDGMENT after ${strikes} strike(s) instead of exhausting the remaining strike(s) on unfixable work.`,
          options: [
            {
              label: "re-judge",
              detail:
                "re-examine the reviewer's reasoning against the deterministic floor and re-post `remudero-review` " +
                "by hand (e.g. `rmd review`) if the block is unwarranted.",
            },
            { label: "close", detail: "close the PR and re-scope the task if the criteria themselves are wrong." },
          ],
          recommendation: "re-judge",
        },
        { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
      );
      deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason: "false_block" });
      deps.say(`fix rung: escalated (review false-block) — ${issueUrl}`);
      return { outcome: "escalated", review, strikes, retriggers, reason: "false_block", issueUrl };
    }
    return undefined;
  }

  if (review.state === "success" && !proofDiscriminationStillNeedsRepair()) {
    deps.log("fix.resolved", { strikes, reason: "review passed" });
    deps.say(`fix rung: resolved after ${strikes} strike(s) — review now passes`);
    return finish({ outcome: "fixed", review, strikes, retriggers, reason: "review passed" });
  }

  // W1-T7096/W1-T2403: a judged retrigger-only stop names red checks. If both caps are spent, use strike exhaustion.
  if (retriggers >= retriggerCap && strikes < opts.strikeCap) {
    const preRetriggerStandDown = await fixRungStandDownReason(deps.readLiveState, opts.prUrl, "rung.retrigger_exhaustion", deps.log);
    if (preRetriggerStandDown) {
      deps.log("fix.stood_down", { site: "rung.retrigger_exhaustion", strikes, retriggers, reason: preRetriggerStandDown.reason });
      deps.say(`fix rung: standing down before retrigger-cap escalation — ${preRetriggerStandDown.reason}`);
      return {
        outcome: "stood_down",
        review,
        strikes,
        retriggers,
        reason: preRetriggerStandDown.reason,
        standDownReason: preRetriggerStandDown.reason,
      };
    }
    const staleCheckNames = Array.from(new Set([...everRedCiCheckNames, ...(currentCiFailures ?? []).map((f) => f.name)]));
    const issueUrl = await escalateForTask(
      {
        class: "BLOCKED",
        taskId: opts.taskId,
        runId: opts.runId,
        headSha: review.headSha,
        cause: escalationCause(currentMergeConflict !== undefined, noReviewYet),
        summary:
          staleCheckNames.length > 0
            ? `fix rung retrigger cap exhausted (${retriggers} retrigger(s), ${staleCheckNames.join(", ")} never went green) — ${opts.prUrl}`
            : `fix rung retrigger cap exhausted (${retriggers} retrigger(s)) — ${opts.prUrl}`,
        detail:
          `The fix rung (W1-T2403) dispatched ${retriggers} RETRIGGER-SHAPED round(s) on ${opts.branch} — every ` +
          `round's own new commit(s) either changed zero files or named a known-flaky re-trigger (see ` +
          `isRetriggerShapedCommit's own doc) — and the check(s) below never went green. ZERO real strike(s) ` +
          `were spent chasing this (of ${opts.strikeCap} available); the SEPARATE retrigger counter (cap ` +
          `${retriggerCap}) stopped it rather than a timer or an unbounded loop. Check(s) that stayed red:\n\n` +
          renderEscalationEvidence(staleCheckNames, (n) => `- ${n}`, staleCheckNames.length > 0),
        options: [
          {
            label: "hand-fix",
            detail: "investigate the named check directly — it is not a defect in this diff — and re-trigger it by hand once fixed.",
          },
          { label: "close", detail: "close the PR and re-scope the task if the check itself is permanently broken." },
        ],
        recommendation: "hand-fix",
      },
      { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
    );
    deps.log("fix.exhausted", { strikes, retriggers, issue_url: issueUrl, reason: "retrigger_cap_exhausted", ...(judgedStop ? { judged_loop: judgedStop.loop } : {}) });
    deps.say(`fix rung: retrigger cap exhausted (${retriggers} retrigger(s)) — escalated: ${issueUrl}`);
    return finish({ outcome: "escalated", review, strikes, retriggers,
      reason: judgedStop?.judged ? `fix progress loop: ${judgedStop.loop} — ${judgedStop.reason}` : "retrigger_cap_exhausted", issueUrl });
  }

  // W1-T177 (ii): check terminal state before opening the BLOCKED exhaustion issue.
  const preEscalateStandDown = await fixRungStandDownReason(deps.readLiveState, opts.prUrl, "rung.exhaustion", deps.log);
  if (preEscalateStandDown) {
    deps.log("fix.stood_down", { site: "rung.exhaustion", strikes, reason: preEscalateStandDown.reason });
    deps.say(`fix rung: standing down before escalation — ${preEscalateStandDown.reason}`);
    return { outcome: "stood_down", review, strikes, retriggers, reason: preEscalateStandDown.reason, standDownReason: preEscalateStandDown.reason };
  }

  // W1-T8: escalate strike exhaustion as BLOCKED.
  const unmet = review.criteria.filter((c) => !c.met);
  // W1-T100/W1-T138: without a final review, report current CI failures.
  const stillConflicted = currentMergeConflict !== undefined;
  const issueUrl = await escalateForTask(
    {
      class: "BLOCKED",
      taskId: opts.taskId,
      runId: opts.runId,
      // W1-T195: dedup dimensions 2 and 3: `review.headSha` and the conflict/checks-red signal, via `escalationCause`, so
      // buildSweepEffects' blocked-ambiguous escalate collapses into this issue.
      headSha: review.headSha,
      cause: escalationCause(stillConflicted, noReviewYet),
      summary: stillConflicted
        ? `conflicted fix rung exhausted (${strikes} strike(s), merge state never resolved) — ${opts.prUrl}`
        : noReviewYet
        ? `blocked_ci fix rung exhausted (${strikes} strike(s), checks never went green) — ${opts.prUrl}`
        : `blocked_review fix rung exhausted (${strikes} strike(s)) — ${opts.prUrl}`,
      detail: stillConflicted
        ? `The CONFLICTED FIX RUNG (merge-conflict mode, W1-T94/W1-T106) spent ${strikes} bounded strike(s) ` +
          `on ${opts.branch} and the merge state is STILL dirty. Conflicting file(s):\n\n` +
          renderEscalationEvidence(currentMergeConflict?.files ?? [], (f) => `- ${f.path}`, currentMergeConflict !== undefined) +
          (consecutiveMergeRefusalReasons.length > 0 ? `\n\nConsecutive merge refusals:\n${consecutiveMergeRefusalReasons.map((reason, i) => `${i + 1}. ${reason}`).join("\n")}` : "")
        : noReviewYet
        ? `The blocked_ci FIX RUNG (ci-log mode, W1-T94/W1-T100/W1-T138) dispatched ${strikes} bounded fix worker(s) ` +
          `on ${opts.branch} and required checks are STILL red — no review has run yet. Failing check(s):\n\n` +
          renderEscalationEvidence(currentCiFailures ?? [], (f) => `- ${summarizeCiFailure(f)}`, currentCiFailures !== undefined) +
          (() => {
            const trajectory = renderCiTrajectoryLine(everRedCiCheckNames, (currentCiFailures ?? []).map((f) => f.name));
            return trajectory ? `\n\n${trajectory}` : "";
          })()
        : `The blocked_review FIX RUNG (W1-T76) dispatched ${strikes} bounded fix worker(s) on ` +
          `${opts.branch} and the review gate is STILL failing. Unmet criteria:\n\n` +
          renderEscalationEvidence(unmet, (c) => `- ${c.claim}\n  reason: ${c.reason}`, review.criteria.length > 0),
      options: stillConflicted
        ? [
            {
              label: "hand-fix",
              detail: "merge origin/main into the branch by hand, resolve the conflict, then push to re-trigger CI.",
            },
            { label: "close", detail: "close the PR and re-scope the task if the conflict cannot be safely resolved." },
          ]
        : noReviewYet
        ? [
            {
              label: "hand-fix",
              detail: "resolve the failing check(s) on the same branch by hand, then push to re-trigger CI.",
            },
            { label: "close", detail: "close the PR and re-scope the task if CI itself cannot be made to pass." },
          ]
        : [
            {
              label: "hand-fix",
              detail:
                "resolve the remaining criteria on the same branch by hand, then re-run `rmd review` to re-post the gate.",
            },
            { label: "close", detail: "close the PR and re-scope the task if the criteria themselves are wrong." },
          ],
      recommendation: "hand-fix",
    },
    { issues: deps.escalationIssues ?? deps.issues, ledgerPath: deps.ledgerPath, runId: opts.runId, judge: escalationJudge },
  );
  const exhaustionReason = stillConflicted
    ? "merge_conflict_unresolved"
    : noReviewYet
    ? "ci_never_green"
    : "review_still_failing";
  deps.log("fix.exhausted", { strikes, issue_url: issueUrl, reason: exhaustionReason, ...(judgedStop ? { judged_loop: judgedStop.loop } : {}) });
  deps.say(`fix rung: exhausted after ${strikes} strike(s) — escalated: ${issueUrl}`);
  return finish({ outcome: "escalated", review, strikes, retriggers,
    reason: judgedStop?.judged ? `fix progress loop: ${judgedStop.loop} — ${judgedStop.reason}` : exhaustionReason, issueUrl });
}

/** Shared by the sweep's direct fix-module call and the run-task entrypoint. */
export function noEditRecoveryOptions(opts: Parameters<RunTaskCommandHost["runFixRung"]>[0]) {
  const original = opts.deps;
  let pendingHead: string | undefined;
  let recovered = false;
  const deps: typeof original = {
    ...original,
    log: (step, fields) => {
      if (step === "fix.commit_refused") {
        pendingHead = fields?.reason === "the worker changed nothing" && fields.fix_outcome === "FIXED"
          ? fields.head_sha as string | undefined : undefined;
      }
      original.log(step, fields);
    },
    spawn: async (args) => {
      if (pendingHead === undefined || recovered) return original.spawn(args);
      recovered = true;
      original.log("fix.no_edit_recovery", { head_sha: pendingHead });
      // The rung still owns admission, accounting, commit guards and push; only its next prompt changes.
      return original.spawn({ ...args, prompt: `${args.prompt}\n\n` +
        `NO_EDIT_RECOVERY: Your previous FIXED report at ${pendingHead} was refused: the worker changed nothing.\n` +
        "This is the one recovery dispatch for that refusal. Reproduce the current failing proof or check, " +
        "make a concrete repair within the permitted scope, and verify it. A FIXED report requires actual edits. " +
        "If no safe repair is possible, report the observed blocker instead of claiming FIXED again. " +
        "The harness will retry the same guarded commit; an unchanged head cannot be pushed.\n" });
    },
  };
  return Object.assign(opts, { deps });
}

/**
 * `rmd fix <pr-number> [--repo <name>]` runs the fix rung where drain and sweep cannot (W1-T76, W1-T95, #160).
 * Rejects bad arguments before GitHub reads or spawns, then routes through sweep's effects.
 */
export async function fixCatalogTask(taskId: string, plan: Plan, options: TaskLookupOptions = {}): Promise<TaskLookupResult> {
  return findTaskInCatalogs(taskId, { ...options, byId: plan.byId });
}

/** W1-T12701: the refusal fields of a dispatch that ran no round; empty for every other reason. */
function noFixRoundFields(reason: string): Record<string, unknown> {
  const notRun = /^no fix round ran: ([\s\S]*)$/.exec(reason)?.[1];
  if (notRun === undefined) return {};
  const judged = /^fix progress (?:judgment failed|judge unavailable): ([\s\S]*)$/.exec(notRun);
  return judged ? { refusal: "progress_judgment_unavailable", provider_cause: judged[1] } : { refusal: "round_not_run" };
}

export async function fixCommand(
  rest: string[],
  // The route seam exercises `buildSweepEffects`. Resolve `self` from the checkout, falling back to `origin`.
  deps: { config?: Config; fetch?: GhApiFetcher; route?: ReturnType<typeof fixCommandHelpers>["routeFix"]; self?: { owner: string; repo: string }; contributorAdmission?: AdmissionObserver; taskLookup?: TaskLookupOptions; readRequiredContexts?: (owner: string, repo: string) => string[] | undefined | Promise<string[] | undefined>; now?: number } = {},

  host: FixCommandHost,
): Promise<number> {
  const { routeFix, requestedFixView } = fixCommandHelpers(host);
  const prArg = rest[0];
  // W1-T4077: console "Fix now" authorizes another attempt past strike exhaustion. Other refusals still apply.
  const badArg = unknownArgError("fix", rest.slice(1), ["--repo", "--admission-adopt-comment"], ["--requested"]);
  if (badArg) {
    console.error(badArg + "\n" + host.USAGE);
    return 2;
  }
  const prNumber = Number(prArg);
  if (!prArg || !Number.isInteger(prNumber) || prNumber <= 0) {
    console.error(`rmd fix: '${prArg ?? ""}' is not a valid PR number — usage: ${host.commandSyntax("fix")}\n` + host.USAGE);
    return 2;
  }

  await requireGhVersion();
  const config = deps.config ?? loadConfig();
  const ledgerPath = ledgerPathFor(config);
  const self = deps.self ?? resolveOwnerRepo();
  const repo = flagValue(rest, "--repo") ?? self.repo;
  const owner = self.owner;
  const runId = `FIX-${deps.now ?? Date.now()}`;
  const operatorRequested = rest.includes("--requested");
  const log = (step: string, extra: Record<string, unknown> = {}) =>
    appendLedger(ledgerPath, { run_id: runId, task_id: "FIX", step, lane: "fix", ...extra });
  // Inside the daemon's process the daemon's log stays.
  setDanglingRefRepairLog(log, true);
  const adoptionComment = flagValue(rest, "--admission-adopt-comment");
  await observeAdmissionDisposition(config.contributorAdmission, { owner, repo, prNumber }, config.root, log,
    adoptionComment === undefined ? undefined : Number(adoptionComment));
  await (deps.contributorAdmission ?? ((target, action) => observeContributorAdmission(config.contributorAdmission, target, action, log)))
    ({ owner, repo, prNumber }, "repair");

  let raw: RawOpenPr & Pick<ReturnType<typeof fetchSinglePrRest>, "leftToPerson"> & { state?: string };
  try {
    // REST, as buildOpenPrViews: `rmd fix` is manual recovery and must work when the GraphQL budget is exhausted.
    raw = fetchSinglePrRest(owner, repo, prNumber, deps.fetch ?? ghJson) as typeof raw;
  } catch (e) {
    console.error(`### rmd fix — could not look up PR #${prNumber} in ${owner}/${repo}: ${String((e as Error)?.message ?? e)}`);
    return 1;
  }
  if (raw.leftToPerson !== undefined) {
    leftToPersonRecorder(ledgerPath, "fix")({ number: raw.number, url: raw.url, headSha: raw.headRefOid }, raw.leftToPerson);
    console.error(`rmd fix: PR #${raw.number} is left to a person: ${raw.leftToPerson}`);
    return 2;
  }

  const ledger = readLedgerLines(ledgerPath);
  // W1-T12702: the sweep's resolver. Only a PR whose run branch alone names its task needs the changed-path read.
  const body = raw.body ?? "";
  const branchOnly = reviewTaskTrailerId(body, raw.number) === undefined && resolveReviewTaskId(body, raw.headRefName, false, raw.number) !== undefined;
  const emitterFiling = isPlanOnlyFilingPr(ledger, raw.url);
  const changedPaths = branchOnly && !emitterFiling
    ? (await runStepsAsync(hydratePlanFilingFilesSteps(owner, repo, [{ number: raw.number, headRefOid: raw.headRefOid }],
      deps.fetch ?? ((args, onRateLimit) => ghJsonAsync(args, undefined, onRateLimit)), createPlanFilingFileCache(), { missCap: 1 })))
      .get(raw.number)
    : undefined;
  const planOnlyFiling = branchOnly && classifyPlanFiling(emitterFiling, changedPaths).isPlanFiling;
  const taskId = resolveReviewTaskId(body, raw.headRefName, planOnlyFiling, raw.number);
  const reviewState = reviewStateFromRollup(raw.statusCheckRollup);
  // W1-T2299: same producer as buildOpenPrViews above — see OpenPrView.reviewVerdictPostedAt's doc.
  const reviewVerdictPostedAt = reviewVerdictPostedAtFromRollup(raw.statusCheckRollup);
  // W1-T103: share buildOpenPrViews' required-contexts gate (checksStateFromRollup).
  const requiredContexts = await (deps.readRequiredContexts ?? ghRequiredStatusCheckContexts)(owner, repo);
  const checksState = checksStateFromRollup(raw.statusCheckRollup, requiredContexts);
  const ciGateSource = resolveCiGateRequiredSource({ owner, repo }, { self, selfRoot: repoRoot, configRoot: config.root });
  const ciGateRequired = readCiGateRequiredNames(ciGateSource, log);
  const postedGates = ciGateRequired.length > 0 ? readPostedGates(ciGateSource, log) : [];
  const redRequiredChecks = redQualityGateNames(raw.statusCheckRollup, ciGateRequired);
  const falsePositive = ledger.some(row => row.step === CODE_SCANNING_FALSE_POSITIVE_STEP &&
    row.pr_number === raw.number && row.head_sha === raw.headRefOid);
  const failedCodeql = codeqlCheckFailed(raw.statusCheckRollup);
  const codeqlHeadAlerts = !falsePositive && codeqlAlertsReadDue(ledger, raw.number, raw.headRefOid, failedCodeql)
    ? (await runStepsAsync(hydrateCodeqlHeadAlertsSteps(owner, repo, [{ number: raw.number, headSha: raw.headRefOid }],
      deps.fetch ?? ((args, onRateLimit) => ghJsonAsync(args, undefined, onRateLimit)),
      undefined, (pr_number, reason) => log("fix.codeql_alerts_unreadable", { pr_number, head_sha: raw.headRefOid, reason })))).get(raw.number)
    : undefined;
  const pr: OpenPrView = {
    prNumber: raw.number,
    prUrl: raw.url,
    taskId,
    reviewState,
    reviewVerdictPostedAt,
    checksState,
    checksPendingSince: checksPendingSinceFromRollup(raw.statusCheckRollup, requiredContexts),
    unmetCriteria: reviewState === "failure" && taskId ? unmetFromLedger(ledger, taskId) : [],
    // W1-T440: `routeFix` follows the same sweep.ts row 7 disposition as `buildOpenPrViews`.
    criteriaRecoverable: taskId !== undefined,
    priorStrikes: priorStrikesFor(ledger, taskId, currentStrikeRegimeFor(ledger, taskId), raw.headRefOid),
    repeatedFixRefusal: fixRoundTally(ledger, taskId, raw.headRefOid).repeatedRefusal,
    fixRefusalsAtHead: fixRoundTally(ledger, taskId, raw.headRefOid).refusals.length,
    strikeHistory: deriveStrikeHistory(ledger, taskId, raw.headRefOid),
    // Supersession needs multiple PRs. This lookup reads only the named PR.
    supersededBy: undefined,
    // W1-T2794: `taskMergedBy` stays unknown here. The sweep computes it in `projectMergedTaskCandidates`.
    taskMergedBy: undefined,
    taskRetirement: undefined,
    // W1-T3585: this lookup has no board-wide merged set to establish ineligibility.
    planResequenceIneligible: undefined,
    planFilingSource: undefined,
    lastActivityAt: raw.updatedAt,
    // W1-T1201: reuse the sweep's age clamp. See the gateway caveat on RawOpenPr.createdAt.
    createdAt: raw.createdAt,
    headSha: raw.headRefOid,
    autoMergeArmed: raw.autoMergeRequest != null,
    reviewSummary: reviewState === "failure" ? reviewSummaryFromLedger(ledger, reviewLedgerKeyFor(taskId, raw.number), raw.url, raw.headRefOid) : undefined,
    // W1-T100: the ci-log fix mode's input — see buildOpenPrViews.
    ciFailures: checksState === "red" || redRequiredChecks.length > 0
      ? fetchCiFailures(owner, repo, checksState === "red" ? raw.statusCheckRollup : earlyRedEvidenceRollup(raw.statusCheckRollup, redRequiredChecks))
      : failedCodeql && codeqlHeadAlerts ? [{ name: CODEQL_CHECK_NAME, logTail: "The CodeQL results check failed at this head." }] : undefined,
    codeqlHeadAlerts,
    redRequiredChecks,
    pendingRequiredChecks: pendingQualityGateNames(raw.statusCheckRollup, ciGateRequired),
    judgePendingChecks: pendingQualityGateNames(raw.statusCheckRollup, ciGateRequired, postedGates),
    mergeConflictSource: undefined,
  };

  const planPath =
    repo === self.repo ? join(repoRoot, "plan", "tasks.yaml") : join(config.root, "repos", repo, "plan", "tasks.yaml");
  let plan: Plan = { tasks: [], byId: new Map() };
  let publicPlanReadable = true;
  try {
    plan = loadPlan(planPath);
  } catch (e) {
    publicPlanReadable = false;
    log("fix.plan.unavailable", { plan_path: planPath, error: String((e as Error)?.message ?? e) });
  }

  if (taskId && !plan.byId.has(taskId)) {
    if (!publicPlanReadable && planDestinationRepository(join(config.root, "state")).outcome !== "off") {
      console.error("rmd fix: public plan unreadable; no private fallback or repair");
      return 1;
    }
    if (publicPlanReadable) {
      const found = await fixCatalogTask(taskId, plan, { ...deps.taskLookup, stateDir: join(config.root, "state") });
      if (found.outcome === "unreadable") {
        log("fix.catalog.unreadable", { reason: found.reason });
        console.error("rmd fix: task catalog unreadable; no repair");
        return 1;
      }
      if (found.outcome === "found") {
        plan = { tasks: [...plan.tasks, found.task], byId: new Map([...plan.byId, [taskId, found.task]]) };
        pr.taskDeclaredFiles = found.task.files;
      }
    }
  }
  const effects = host.buildSweepEffects({
    productionProgressJudge: true,
    owner: owner,
    repo: repo,
    config: config,
    ledgerPath: ledgerPath,
    runId: runId,
    plan: plan,
    log: log,
    policy: DEFAULT_SWEEP_POLICY,
    ciGateSource,
    ciGateRequired,
    // Already resolved above (or injected): do not make buildSweepEffects read origin a second time.
    localRepoName: self.repo,
  });
  const { outcome, reason } = await (deps.route ?? routeFix)(
    raw.state,
    operatorRequested ? requestedFixView(pr) : pr,
    { ...effects, ledgerLines: () => readLedgerLines(ledgerPath), ledgerPath, log, now: deps.now },
    DEFAULT_SWEEP_POLICY,
  );

  log(`fix.${outcome === "refused" ? "refused" : "disposed"}`, {
    pr_number: prNumber,
    task_id: taskId,
    outcome,
    reason,
    ...(outcome === "refused" ? noFixRoundFields(reason) : {}),
    ...(operatorRequested ? { operator_requested: true } : {}),
  });
  if (outcome === "fixed") {
    console.log(`### rmd fix — PR #${prNumber} (${taskId}): ${reason} — dispatched the fix rung.`);
    return 0;
  }
  if (outcome === "escalated") {
    console.log(`### rmd fix — PR #${prNumber} (${taskId ?? "unknown task"}): ${reason} — escalated, no spawn.`);
    return 0;
  }
  console.error(`### rmd fix — PR #${prNumber} is not fixable: ${reason}. No spawn.`);
  return 1;
}

function isRepairableTestScopeSelector(path: string): boolean {
  const hostCensus = "test/host-capability-fixtures.test.ts#";
  // The host census has its own fixture retry for DECLARED. Its live-tree Git finding names origin/main.
  return path.startsWith(hostCensus) ? path === `${hostCensus}origin/main` : /^test\/.+\.[cm]?[jt]sx?#[^#]+$/.test(path);
}

/** W1-T17641: the note for the one retry of an instrument scope request whose round left the path unedited. */
export function untouchedInstrumentRetryNote(paths: readonly string[]): string {
  return `The last round asked for scope on ${paths.join(", ")} but did not edit ${paths.length === 1 ? "it" : "them"}. ` +
    "Fix this head without that path, or make the edit, leave it saved and uncommitted, and report " +
    `FIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")} again.`;
}

/** W1-T17641: true only when the worktree (commits since the round started, edits and new files) leaves every path as it
 *  was. An unreadable worktree is not untouched: the caller escalates exactly as before. */
export async function instrumentPathsUntouched(worktree: string, roundStartSha: string, paths: readonly string[],
  git: (cwd: string, args: string[], options?: { maxBuffer?: number }) => Promise<string> = hostWorktreeGitAsync): Promise<boolean> {
  try {
    const changed = await git(worktree, ["diff", "--name-only", "--no-renames", "-z", roundStartSha, "--", ...paths], { maxBuffer: 1 << 26 });
    const added = await git(worktree, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths], { maxBuffer: 1 << 26 });
    return `${changed}${added}`.split("\0").every((path) => path === "");
  } catch {
    // An unread worktree proves nothing about the edit, so the request keeps today's escalation.
    return false;
  }
}
