import { logText } from "../../lib/log-text.js";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { findTaskInCatalogs, catalogTaskContract, type TaskLookupOptions, type TaskLookupResult } from "../../lib/task-lookup.js";
import { TASK_ID_SHAPE } from "../../lib/untasked-review.js";
import type { WorkerStreamEvent } from "../../lib/worker.js";
import type { GhApiFetcher } from "../../lib/open-prs-rest.js";
import { type WorkerStateSensor, type ReviewRunResult, type MaterializationErrorClass, type MaterializationFailure, type CensusChildResult } from "./run-task-verb.js";
import { buildBaseProofDirAsync, hostWorktreeGitAtTopLevelAsync, type BaseProofDir } from "../../lib/check-proof.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { checksStateFromRollup, currentReviewSignal, reportReviewPhase, withheldReviewRefusalRow, readHostedFixProofResults, type HostedFixProofReader } from "../../lib/sweep.js";
import { MOVER_BRANCH_PREFIX, movedFromCommit, parseMoverReceipts, verifyMoverRemoval, type MoverOpsRead, verifyMoverRemovalPublic, type MoverRemovalVerdict, parseReviewerHistoryEvidence, parseWhitelistedProof, reviewRowNamesPr, resolveProofTestPath, resolveNameFilteredCandidatesAsync, publicTaskHoldDescription, taskHoldRefusal, type TaskHoldReading, type ProofExecOutcome } from "../../lib/review.js";
// @ts-expect-error executable gate module has no declaration file.
import { canonicalScopeRefusal as gateCanonicalScopeRefusal, isPlanOnlyDiff, readOpsScopeAtMergeBase } from "../../../scripts/acceptance-author-gate.mjs";
import { changedFilesInDiff } from "../../lib/dep-review.js";
import { extractReviewFindings, recordReviewFindings, type FindingCapture } from "../../lib/review-findings.js";
import {
  fileReviewFollowUps, liveReviewFollowUpFilingPorts, reviewFollowUpEntryId, type ReviewFollowUpFilingInput, type ReviewFollowUpFilingResult,
} from "../../lib/review-follow-up-filing.js";
import { feedbackEntryRepoPath, instanceStateDir } from "../../lib/feedback.js";
import { liveInlineNotePorts, postInlineNotes, reviewNoteFindings, type InlineNotePorts } from "../../lib/review-inline-notes.js";
import { ghMirrorApi } from "../../lib/review-reasons-mirror.js";
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { prepareCodeMapLine } from "../../lib/code-map.js";
import { isWorkerProviderId, loadConfig, type Config, type WorkerProviderId } from "../../lib/config.js";
import { ledgerPathFor } from "../../lib/ledger-path.js";
import { disarmOutcomeWithdrawn, disarmAutoMerge, disarmAutoMergeAsync, realArmDepsAsync, readOutsideRunModeAsync, armIfVerdictPermitsAsync, mergeTargetFromPrUrl, refreshHeadBeforeReview, type ArmOutcome, type BeforeReviewRefresh, type DisarmOutcome, type DisarmRenewal } from "../../lib/arm-auto-merge.js";
import { reviewOwnRunIds } from "../../lib/branch-update.js";
import { type ComposedRealGraph, type ReviewWorktreeDeps } from "../../lib/composition-root.js";
import { opsPublicUnmetReason, readReviewEvidenceRecord, writeReviewEvidenceRecord } from "../../lib/review-evidence-record.js";
import { SPECIALIST_TOOLS } from "../../lib/specialist-panel.js";
import { REVIEW_POST_RECORD_FLAG, REVIEW_RECORD_ONLY_FLAG, REVIEW_RECORDED_STEP, readReviewDecisionRecord, recordWithheldReason, recordedDecisionRefusal, recordedReviewerCodeRefusal, reviewDecisionRecord, shadowVerdictWithheld, writeReviewDecisionRecord, type ReviewDecisionRecord, type ReviewDecisionRequest, type ReviewerCodeReading, type ShadowReviewResult } from "../../lib/review-record.js";
import { REVIEWER_INCIDENT_FLAG, REVIEWER_SHADOW_FLAG, REVIEWER_SHADOW_VERDICT_STEP, loadedReviewerCodeSha, reviewerHealthEvidence, reviewerHealthRowFields, reviewerShadowStep } from "../../lib/reviewer-health.js";
import { decideGatePosture, type GatePostureRuntime } from "../../lib/gate-posture.js";
import { CALIBRATION_HEAD_FLAG, calibrationPorts, isCalibrationCaseOf, readCalibrationAttemptRows, reviewerModelPin, scoreReviewersAgainstKnownAnswers,
  REVIEW_CALIBRATION_CASE_STEP, REVIEW_CALIBRATION_RESULT_STEP } from "../../lib/reviewer-calibration.js";
import { recycleYieldSignal } from "../../lib/recycle-yield.js";
import { REVIEW_SHADOW_HEAD_MOVED_STEP } from "../../lib/review-shadow-pairs.js";
import { codexCandidatesForCapability, codexCapabilityBelow, readCodexCapacity } from "../../lib/worker-provider.js";
import { compareReviewerReplay, indexReviewerHistory, readReviewerReplayCases, readReviewerStartRows, REVIEWER_ECONOMY_ESCALATED, REVIEWER_ECONOMY_MODEL,
  reviewerStartTier, type EconomyReplayCase, type EconomyReplaySample, type ReviewerHistoryReader } from "../../lib/reviewer-start-tier.js";
import { resolveProviderRoutingPolicy } from "../../lib/provider-routing-policy.js";
import { reviewerPreferenceAt } from "../../lib/reviewer-accuracy-preference.js";
import { withTempDir } from "../../lib/tmp.js";
import { systemClock, type Clock } from "../../lib/clock.js";
import { reapWorkerScratch } from "../../lib/worker-scratch.js";
import type { ReviewerCommandCall } from "../../lib/worker-tool-lineage.js";
import { resolveInstallRoot } from "../../lib/install-root.js";
import { ghIssueGatewayAsync, tryEscalateAsync, type AsyncIssueGateway } from "../../lib/escalate.js";
import { combinedStatusRestArgs, compareRestArgs, headRepositoryRefusal, mapRestPr, rollupForAsync, tryFetchReviewReuseFacts, type OpenPrRest, type ReviewReuseFacts, type RestPullRow } from "../../lib/open-prs-rest.js";
import { leftToPersonRecorder } from "../../lib/left-to-person.js";
import { ghJsonAsync, ghLinesAsync, ghTextAsync, type GhAsyncExecutor } from "../../lib/github-transport.js";
import { appendLedger, appendLedgerWhole, deriveLedgerActor, type LedgerLine, REVIEW_LANE_ABORTED_STEP } from "../../lib/ledger.js";
import { NO_CRITERIA_FAIL_SUMMARY, NO_CRITERIA_REVIEWER_OUTCOME, requiredSemanticDecisionDigest, UNTASKED_NO_CRITERIA_FAIL_SUMMARY } from "../../lib/required-semantic-review.js";
import { deriveTaskClass } from "../../lib/task-class.js";
import { withReceiptWork } from "../../lib/benchmark-run.js";
import { answeredFindings, earlierDigestToCompare, earlierFindingFields, earlierFindingLines, unchangedCodeFindings,
  type EarlierFinding } from "../../lib/review-earlier-findings.js";
import { REVIEW_VERDICT_SETTLED_STEP, sampleFails, samplesAgree, semanticSample, settledRequiresCompleteVerdicts as settledRequiresCompleteVerdictsOf,
  settleSemanticSamples } from "../../lib/review-verdict-settle.js";
import { escalatedReviewerTailBound, REVIEWER_DURATION_TAIL, REVIEWER_TAIL_STOPPED_STEP, reviewerDurationTail, reviewerTailHistory, reviewerTailHistorySteps, withheldReviewRows } from "../../lib/reviewer-duration-tail.js";
import { classifyReviewOutcome, DOWNGRADE_UNCLASSIFIED, recordedReviewVerdictLines, reviewReplayLedgerFields, unclassifiedDowngrades, type ReviewReplayInput, type ReviewOutcomeDecision } from "../../lib/review-outcome-class.js";
import { type AdmissionObserver } from "../../lib/contributor-admission.js";
import { observeContributorAdmission } from "../../lib/arm-auto-merge.js";
import { observeAdmissionDisposition } from "../../lib/action-executor.js";
import { ledgerLineDigests, listedLedgerFiles, readLedgerUnionRawLinesAsync, readLedgerUnionRecords } from "../../lib/ledger-union.js";
import { defaultGitRunnerAsync, visibleCriteria, type AcceptanceCriterion, DEFAULT_RISK, type TaskRisk } from "../../lib/plan.js";
import { planDestinationRepository } from "../../lib/plan-destination.js";
import {
  landReviewFindingsAsync, planDestinationCheckoutPresent, queuedRecordHome, reviewFindingsRelPath, type LandFeedbackResult,
} from "../../lib/feedback-landing.js";
import { defaultOpsCatalogApi, readOpsRecordAsOf, type OpsCatalogApi } from "../../lib/ops-catalog-source.js";
import { resolveClaudeModelAlias, resolveMount, type Mount } from "../../lib/mounts.js";
import { realRiskJudge, resolveRiskJudgeMount } from "../../lib/risk-judge.js";
import { riskJudgmentAtHead, riskJudgmentHold, type RulingRule } from "../../lib/risk-judgment-gate.js";
import { runShadowJudge, SHADOW_JUDGE_MAX_BUDGET_USD } from "../../lib/shadow-judge.js";
import { reviewMounts, type ReviewTriagePullRequest } from "../../lib/review-triage.js";
import { CI_RISK_SCORED_STEP, ciRiskRowForHead, type CiRiskDiffReader } from "../../lib/ci-risk.js";
import { ghUnauthorizedError, holdReviewRunLive, keepReviewClaimRenewed, renewReviewClaimOnGitHub, renewReviewPublisherToken, reviewClaimTakenOverBy, type ReviewIssueGateway,
  type ReviewTokenRenewal } from "../../lib/review.js";
import { countingProofWaits, REVIEW_DECISION_STEP, REVIEWER_CHECKOUT_VANISHED_REASON, reviewHeartbeat, reviewOutboxEntryPath, reviewProofWaits, watchReviewerCheckout } from "../../lib/review.js";
import { ensureDepsAsync, PROOF_INSTALL_ARGS, proofInstallEnv, SYNTHETIC_TASK_ID_PREFIX } from "../../lib/review.js";
import { readSyntheticRecord } from "../../lib/synthetic-tasks.js";
import { execFileRouted } from "../../lib/spawn-helper.js";
import { targetProfileFor } from "../../lib/target-profiles.js";
import { isTestRunner } from "../../lib/live-write-guard.js";
import { REVIEW_CONTEXT, REVIEW_ENGINE_REVISION, settleReviewOutboxEntry, type PostReviewPendingResult, applyVerdictStability, applyReviewStatusHistoryGuard, readReviewStatusHistory, type ReviewStatusHistoryReader, buildReviewPrompt, reviewVisualEvidence, reviewScopeContext, reviewPlacementAdmitted, admittedProofTests, cappedAnnotation, cappedOverrideFromLedger, UNCERTIFIED_PASS_HELD, cappedWordingApplies, decideAutoMergeArm, fetchPrLifecycle, fetchPrLifecycleAsync, floorDegradedAnnotation, judgeRubric, rubricAdvisorySection, scopeAdvisorySection, inverseScopeAdvisorySection, unwiredExportAdvisorySection, keywordOnlyAnnotation, markUnbackedBodyGuards, parseAcceptanceBlock, parseReviewerUnable, parseReviewerVerdictClauses, parseReviewerVerdicts, postReviewCommentGuarded, postReviewPending, postReviewStatus, postReviewStatusGuarded, postUnreadTaskHoldGuarded, reviewDescriptionWithCodeProvenance, reviewCodeShaFromDescription, semanticJudgementRefusal, reviewPendingDescriptionWithOwner, reviewLiveStatusWriterRun, reviewStatusOwnerRun, reviewFollowUps, followUpFindingsSection, readReviewStatusEntry, reviewStatusEntryFromCombined, priorReviewVerdictFromLedger, priorHeadFindingsFromLedger, priorHeadReviewRows, reviewLedgerKeyFor, UNFILED_RUN_SENTINEL, planOnlyDiff, reviewerOutcome, reviewerRerunDecision, reviewerVerdictContract, reviewEvidenceStrength, claimReviewDecision, preparePromisedReviewDecision, reviewTaskIdEvidenceAsync, satelliteReservationRead, reviewContractDigest, reviewTaskNarrative, type ReviewTaskNarrativeInput, reviewInputDigest, reviewLedgerLegibilityFields, reviewLedgerReasons, unmetReviewCriteria, proofConcludedNothing, failedRecordCleanupRefusal, releaseWithheldReviewClaim, type ReleaseReviewClaimIo, resolvePlanCriteriaAtHeadAsync, type PlanCriteriaAtHeadDivergence, type CriterionVerdict, type ReviewVerdict, type PlanLintOutcome, type ReviewEvaluatorProvenance, type ReviewStatusHistory, type ReviewAdmission, type PostReviewStatusGuardedOpts, recordNotesOnlyDiff } from "../../lib/review.js";
import { resolveReviewProviderProvenance, reviewProviderProvenanceLedgerFields } from "../../lib/review-provider-provenance.js";
import { coAuthorsOrUnread, CROSS_LAB_REVIEWER_STEP, crossLabReviewerPreference, headProviderClaimsOf, readPrCoAuthors } from "../../lib/review-cross-lab.js";
import { validateWorkerSettingsFile } from "../../lib/settings.js";
import { readLedgerLines, readRequiredStatusCheckContextsAsync } from "../../lib/status.js";
import { holdReviewOfHead, isDispatchedRunBranch } from "../../lib/sweep.js";
import { headLacksOwnTaskRecord, OWN_TASK_RECORD_MISSING_CAUSE } from "../../lib/sweep.js";
import { readRuntimeImageSha, REVIEW_REQUEUED_STEP, reviewerImageDecisionDigest } from "../../lib/sweep.js";
import { REVIEW_RUN_SETTLED_STEPS, REVIEWER_START_FAILED_OUTCOME, withheldEvaluatorsForInput } from "../../lib/sweep.js";
import { ghJson, renderWorkerSettings, cashDivertSpawnFields, cashPinSpawnFields, readClaudeProviderCapacity, spawnWorker, workerHeadroomTiming, workerLedgerFields, workerTranscript, excludeNodeModulesFromGit, linkWorktreeNodeModules, resolveNodeModulesSource, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment, WorkerAbandonedError, workerSpawnRetiredBy, WorkerSpawnRetiredError, worktreeRemoveAsync } from "../../lib/worker.js";
import { codexManagedDenyReadPaths, underManagedDenyRead } from "../../lib/codex-prompt-only-cwd.js";
import { engineModules, listEngines, workerWritableRoots } from "../../lib/engine-tree.js";
import { hashInstallInputs } from "../../lib/install-hash.js";
import { hostWorktreeGitAsync } from "../../lib/worktree-git.js";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/merged-ratchet-verdict.ts imports its siblings.
import { PROOF_DISCRIMINATION_JOB, PROOF_DISCRIMINATION_WORKFLOW, RECORD_SANDBOXED, RESULT_FORMAT, RESULT_MARKER, bodyDigest, decidesProofSetup, discriminationProofs, proofDiscriminationDigests } from "../../../scripts/proof-discrimination-gate.mjs";
import { releaseReviewWorktree } from "../../lib/review-worktree-reclaim.js";
import { acquireDrainLock, type DrainLockHandle } from "../../lib/drain-lock.js";
import { taskTargetsRepo } from "../../lib/drain.js";
import { asyncGit, checkHarnessReviewerCodeFreshnessAsync, harnessCheckoutRoot, type ReviewerCodeFreshness, type ReviewerCodeFreshnessOptions } from "../../lib/self-sync.js";
import { acquireInflightLock, readInflightLock, sweepStaleInflightLocks } from "../../lib/inflight-lock.js";
import { defaultIsPidAlive } from "../../lib/drain-lock.js";
import { isHolderStale } from "../../lib/fs-race-safe.js";
import { repoRoot, resolveOwnerRepo } from "../../lib/repo-location.js";
import { instanceMode, readInstanceRegistryText } from "../../lib/instance-mode.js";
import { fetchPrDiff, localPrDiffAsync, PR_DIFF_READ_TIMEOUT_MS, prDiffSourceAsync, type PrDiffSource } from "../../lib/pr-diff.js";
import { asOwnerRepoUnresolvable } from "../../lib/owner-repo.js";
import { flagValue } from "../../lib/cli-args.js";
import { resolveReviewTarget, reviewTaskIdFromBody, reviewPrNumber, reviewViewArgs } from "../../lib/report-commands.js";
import { managedCheckoutInstallEscalation, stagedInstall, type StagedInstallFailure } from "../../lib/staged-install.js";
import { UNTASKED_REVIEW_BUDGET_USD, isPlanOnlyFilingPr, resolveReviewTaskId, reviewStateFromRollup, reviewStatusHistoryFromRest, usesUntaskedReviewMetadata } from "../../lib/tick-read-worker.js";
import { freshPullRowRead, resolvePullRequestTaskSubject, type PullRequestTaskSubject } from "../../lib/task-dispatch-hold.js";
import { execWhitelistedProofAsync, memoizeAsyncProofExecutor, type WhitelistedProof } from "../../lib/review.js";
import { admittedOutsideScope } from "../../lib/review-scope-admission.js";
import { isReusableOutcome, proofReuseAuditShare } from "../../lib/proof-reuse-audit.js";
import { ledgerColdReach } from "../../lib/ledger-cold-index.js";

export interface ReviewCommandHost {
  readonly GIT_UNTRACKED_FILES_ALL: string;
  readonly JUDGE_AT_OWN_START_FLAG: string;
  acceptedReviewAttemptId(value: unknown, prNumber?: number): string | undefined;
  attributeWorkerStreamEvent(event: WorkerStreamEvent, assignment: Pick<WorkerSelectionAssignment, "id" | "selected"> | undefined): WorkerStreamEvent;
  ledgeredNonDispatchSpawn(lane: string, raw?: typeof spawnWorker): typeof spawnWorker;
  lintPlanForReview(
    headCheckoutDir: string | undefined,
    git?: (cwd: string, args: string[]) => string | Promise<string>,
    run?: (argv: string[], options: { cwd: string; signal?: AbortSignal }) => Promise<CensusChildResult>,
    options?: { signal?: AbortSignal; log?: (step: string, extra?: Record<string, unknown>) => void; codeRoot?: string },
  ): Promise<PlanLintOutcome>;
  readonly liveWorkerRunIds: Set<string>;
  materializeReviewWorktree(config: Config, repoDir: string, prNumber: number, headSha: string, deps?: ReviewWorktreeDeps<string | Promise<string>, void | Promise<void>>): MaterializeReviewWorktreeResult | Promise<MaterializeReviewWorktreeResult>;
  readonly reviewWorktreeAsync?: ReviewWorktreeDeps<string | Promise<string>, void | Promise<void>>;
  /** The PR's live head over REST. The daemon's host awaits it, so a review's head check leaves the loop free. */
  readHeadShaRest(prUrl: string): string | Promise<string>;
  readMainPlanTreeSha(repoDir: string): string;
  realDeps(): ComposedRealGraph;
  reviewPostedDescription(verdict: Pick<ReviewVerdict, "summary" | "capped"> & Partial<Pick<ReviewVerdict, "criteria">>, materializationFailure?: MaterializationFailure): string;
  reviewWorkerLockId(runId: string): string;
  reviewerClockBoundMs(override?: number): number;
  reviewSubjectGit(repoDir: string, argv: string[]): string;
  /** W1-T12419: the shadow decision-model triage of a pull request before its review. Absent ⇒ no triage. */
  triagePullRequest?(config: Config, pr: ReviewTriagePullRequest): Promise<unknown>;
  /** W1-T16022 test seam: reads the reviewed head's own diff for the advisory CI-risk row. Default {@link readCiRiskDiff}. */
  readCiRiskDiff?: CiRiskDiffReader;
  /** W1-T15389: the fix round's branch claim key (run-task's fixBranchClaimKey). Absent ⇒ no fix claim is read. */
  fixBranchClaimKey?(owner: string, repo: string, branch: string): string;
}

/** W1-T15389: the stand-down reason when a write to this PR's head is in flight as the review takes its hold. */
export const HEAD_WRITE_IN_FLIGHT = "head-write-in-flight";

/** W1-T15389: take the head hold before checking the fix claim. The push leaf checks after
 * taking its claim too, so at least one side sees a race. isHolderStale judges the holder.
 * standDownOnMovedHead catches an already-moved head during claim publication. */
export function headWriteInFlight(opts: {
  inflightDir: string; owner: string; repo: string; headRefName: string;
  claimKey?: (owner: string, repo: string, branch: string) => string;
  isPidAlive?: (pid: number) => boolean;
  /** The process whose fix round asked for this review and waits for it. Its own claim is no write in flight. */
  askedByFixPid?: number;
}): string | undefined {
  const key = opts.claimKey?.(opts.owner, opts.repo, opts.headRefName);
  const claim = key === undefined ? null : readInflightLock(opts.inflightDir, key);
  if (claim !== null && claim.pid !== opts.askedByFixPid && !isHolderStale(claim, { isPidAlive: opts.isPidAlive ?? defaultIsPidAlive })) {
    return `fix round ${claim.run_id} (pid ${claim.pid}) holds ${opts.headRefName}`;
  }
  return undefined;
}

/** W1-T17021: the stand-down reason when main had already changed the PR's files, so the branch was refreshed, not reviewed. */
export const REFRESHED_BEFORE_REVIEW = "refreshed-before-review";

/** W1-T17021: why a head due a refresh is reviewed as it stands: a red check means a fix round is about to replace it, and
 *  another reviewer's claim is settled by the claim step. One rollup read, made only for a head already due a refresh. */
async function refreshHeldAtHead(owner: string, repo: string, sha: string, runId: string,
  ledger: ReadonlyArray<Record<string, unknown>>, read: GhApiFetcher): Promise<string | undefined> {
  const rollup = await rollupForAsync(owner, repo, sha, (args) => read(args));
  if (checksStateFromRollup(rollup, undefined) === "red") return "a check is red at this head";
  const claim = rollup.find((entry) => entry.context === REVIEW_CONTEXT && entry.state === "PENDING");
  return claim === undefined ? undefined : pendingClaimHeldByAnotherRun({ posted: false, reason: claim.description }, runId, ledger, sha);
}

/** W1-T17608: what the refresh-before-review ask (W1-T17021/W1-T17037) is asked about one head. */
export type BeforeReviewRefreshContext = Parameters<typeof refreshHeadBeforeReview>[0];

/** W1-T17608 (invariant same-ruling): THE ONE context the refresh-before-review ask runs on. `rmd review` builds it once its
 *  slot opens, and the sweep builds it through {@link refreshHeadAtEligibility} when it first records the head
 *  review-eligible, so both put the same question to the same rule. Neither holds a review claim when it asks, so the last
 *  word before an update is the same: a red check or another reviewer's pending claim at this head (refreshHeldAtHead),
 *  then a fix round writing the head (headWriteInFlight). */
export function beforeReviewRefreshContext(at: {
  owner: string; repo: string; prUrl: string; reviewKey: string; headSha: string; headRefName: string; isDraft: boolean;
  ledgerPath: string; log: (step: string, extra?: Record<string, unknown>) => void; runId: string; reviewAttemptId?: string;
  reviewLedger: ReadonlyArray<Record<string, unknown>>; fetchPendingStatus?: GhApiFetcher; readHeadWrite: () => string | undefined;
}): BeforeReviewRefreshContext {
  const { owner, repo, prUrl, headSha, runId } = at;
  return { prUrl, taskId: at.reviewKey, headSha, ledgerPath: at.ledgerPath, log: at.log, headRefName: at.headRefName, isDraft: at.isDraft,
    repoMode: instanceMode(`${owner}/${repo}`, readInstanceRegistryText(repoRoot)),
    ownReviewRunIds: reviewOwnRunIds(runId, at.reviewAttemptId),
    heldBecause: async () => await refreshHeldAtHead(owner, repo, headSha, runId, at.reviewLedger,
      at.fetchPendingStatus ?? ((args) => ghJsonAsync(args, undefined, undefined, { fresh: true }))) ?? at.readHeadWrite() };
}

/** W1-T17608 — the refresh-before-review ask, put when the sweep first records a head review-eligible rather than when a
 *  reviewer slot opens: a head main must refresh is updated while it would have queued for a slot anyway, and its new CI
 *  runs meanwhile. Same context ({@link beforeReviewRefreshContext}), same rule, same rows (`automerge.direct_merge_updated`
 *  with before_review), and `rmd review` still asks at its own start as the backstop. Like `rmd review`, it asks only for
 *  a head that names a task in a catalog it can read. Any failed read answers `unread`, and the head is reviewed as it stands. */
export async function refreshHeadAtEligibility(host: Pick<ReviewCommandHost, "fixBranchClaimKey">, pr: {
  prUrl: string; prNumber: number; headSha: string; headRefName: string; isDraft?: boolean; taskId: string;
}, at: { owner: string; repo: string; ledgerPath: string; runId: string; configRoot: string;
  refreshBeforeReview?: typeof refreshHeadBeforeReview; findTask?: (taskId: string) => Promise<TaskLookupResult>;
  fetchPendingStatus?: GhApiFetcher; taskLookup?: TaskLookupOptions;
  /** The calling pass's own ledger read: this ask scans no ledger itself (W1-T12753 daemon-loop census). */
  reviewLedger: ReadonlyArray<Record<string, unknown>>;
  /** W1-T17750: aborted once the sweep stops holding the head's review for this ask, which may then no longer write. */
  released?: AbortSignal;
  /** W1-T17850: the sweep ranks this head among the next to be reviewed. */
  nextInLine?: boolean;
  appendLine?: (path: string, row: Record<string, unknown>) => void }): Promise<BeforeReviewRefresh> {
  const reviewKey = reviewLedgerKeyFor(pr.taskId, pr.prNumber);
  const append = at.appendLine ?? appendLedger;
  const log = (step: string, extra: Record<string, unknown> = {}) =>
    append(at.ledgerPath, { run_id: at.runId, task_id: reviewKey, step, lane: "sweep", ...extra });
  try {
    const found = await (at.findTask ?? ((taskId: string) => findTaskInCatalogs(taskId,
      { ...at.taskLookup, stateDir: join(at.configRoot, "state"), byId: new Map() })))(pr.taskId);
    // `rmd review` reviews nothing for a task whose catalog it cannot read, so it would never ask either.
    if (found.outcome === "unreadable") return { outcome: "unread", why: `task catalog unreadable (${found.reason})` };
    const ctx = beforeReviewRefreshContext({ owner: at.owner, repo: at.repo, prUrl: pr.prUrl, reviewKey, headSha: pr.headSha,
      headRefName: pr.headRefName, isDraft: pr.isDraft === true, ledgerPath: at.ledgerPath, log, runId: at.runId,
      reviewLedger: at.reviewLedger, fetchPendingStatus: at.fetchPendingStatus,
      readHeadWrite: () => headWriteInFlight({ inflightDir: join(at.configRoot, "state", "inflight"), owner: at.owner, repo: at.repo,
        headRefName: pr.headRefName, claimKey: host.fixBranchClaimKey?.bind(host) }) });
    // Checked at the update request itself: the checks before it can take minutes, and a review may have started since.
    return await (at.refreshBeforeReview ?? refreshHeadBeforeReview)(at.nextInLine === true ? { ...ctx, nextInLine: true } : ctx, undefined, async (args) => {
      at.released?.throwIfAborted();
      return await ghTextAsync(args);
    });
  } catch (e) {
    const why = String((e as Error)?.message ?? e);
    console.error(`rmd sweep: ${pr.taskId} refresh-before-review ask threw for PR #${pr.prNumber}: ${why}`);
    return { outcome: "unread", why };
  }
}

export const PLAN_LINT_RETRY_FLAG = "--plan-lint-retry";

function repeatedFlagValues(rest: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < rest.length - 1; i++) {
    if (rest[i] === flag) values.push(rest[++i]!);
  }
  return values;
}

/** W1-T12152: the review lane's prompt template — {@link buildReviewPrompt} and {@link reviewerVerdictContract} over a
 *  placeholder task with one criterion, every task, PR and evidence slot a named marker. It is rendered before any task
 *  text is filled in, so two PRs reviewed under one contract record one prompt revision. */
export function reviewPromptTemplate(): string {
  return buildReviewPrompt({ task: { id: "${TASK_ID}", acceptance: [{ claim: "${CLAIM}", proof: "${PROOF}" }] },
    prUrl: "${PR_URL}", owner: "${OWNER}", repo: "${REPO}", headSha: "${HEAD_SHA}", evidencePath: "${EVIDENCE_PATH}",
    proofEvidencePath: "${PROOF_EVIDENCE_PATH}", declaredFiles: ["${DECLARED_PATH}"], changedFiles: ["${CHANGED_PATH}"],
    widenedFiles: [] }) + "\n" + reviewerVerdictContract(1);
}

/** W1-T18278 — how a fresh-tree review is told {@link ReviewCommandDeps.noPassWhenChosen}. */
const NO_PASS_WHEN_CHOSEN_FLAG = "--no-pass-when-chosen";
/** How a fresh-tree review is told {@link ReviewCommandDeps.askedByFixPid}. */
const ASKED_BY_FIX_PID_FLAG = "--asked-by-fix-pid";

export function reviewOptionFlags(host: ReviewCommandHost, opts: Pick<ReviewCommandDeps, "planOnlyFiling" | "executionMode" | "reviewAttemptId" | "excludeProviders" | "noPassWhenChosen" | "askedByFixPid">): string[] {
  const attemptId = host.acceptedReviewAttemptId(opts.reviewAttemptId);
  return [
    ...(opts.planOnlyFiling === undefined ? [] : [opts.planOnlyFiling ? "--plan-only-filing" : "--not-plan-only-filing"]),
    ...(opts.executionMode === undefined ? [] : ["--execution-mode", opts.executionMode]),
    ...(attemptId === undefined ? [] : ["--review-attempt-id", attemptId]),
    ...(opts.excludeProviders?.length ? ["--exclude-providers", [...new Set(opts.excludeProviders)].join(",")] : []),
    ...(opts.noPassWhenChosen === true ? [NO_PASS_WHEN_CHOSEN_FLAG] : []),
    ...(opts.askedByFixPid === undefined ? [] : [ASKED_BY_FIX_PID_FLAG, String(opts.askedByFixPid)]),
  ];
}

export function reviewOptionsFromFlags(host: ReviewCommandHost, rest: string[]): Pick<ReviewCommandDeps, "planOnlyFiling" | "executionMode" | "judgeAtOwnStart" | "reviewAttemptId" | "excludeProviders" | "noPassWhenChosen" | "planLintRetryHead" | "askedByFixPid"> {
  const { JUDGE_AT_OWN_START_FLAG, acceptedReviewAttemptId } = host;
  const mode = flagValue(rest, "--execution-mode");
  const reviewAttemptId = acceptedReviewAttemptId(flagValue(rest, "--review-attempt-id"));
  const planLintRetryHead = flagValue(rest, PLAN_LINT_RETRY_FLAG);
  const askedByFixPid = flagValue(rest, ASKED_BY_FIX_PID_FLAG);
  const excludeProviders = [...new Set([
    ...repeatedFlagValues(rest, "--exclude-provider"),
    ...(flagValue(rest, "--exclude-providers") ?? "").split(","),
  ].map((provider) => provider.toLowerCase()).filter((provider): provider is WorkerProviderId => isWorkerProviderId(provider)))];
  return {
    ...(rest.includes(JUDGE_AT_OWN_START_FLAG) ? { judgeAtOwnStart: true } : {}),
    ...(rest.includes("--plan-only-filing") ? { planOnlyFiling: true } : rest.includes("--not-plan-only-filing") ? { planOnlyFiling: false } : {}),
    ...(mode === "semantic" || mode === "deterministic" ? { executionMode: mode } : {}),
    ...(reviewAttemptId === undefined ? {} : { reviewAttemptId }),
    ...(planLintRetryHead !== undefined && /^[a-f0-9]{40}$/i.test(planLintRetryHead) ? { planLintRetryHead } : {}),
    ...(excludeProviders.length ? { excludeProviders } : {}),
    ...(rest.includes(NO_PASS_WHEN_CHOSEN_FLAG) ? { noPassWhenChosen: true } : {}),
    ...(askedByFixPid !== undefined && /^[1-9]\d*$/.test(askedByFixPid) ? { askedByFixPid: Number(askedByFixPid) } : {}),
  };
}

/** The run-id shape of a reviewer's own claim (`rmd review`'s `review-PR<n>-<ms>`, and the dependency reviewer's). */
const REVIEWER_RUN_ID = /^(?:dep-)?review-PR\d+-/;
/** The rows a record-only judge marks `record_only: true` under their shadow names: its withhold, which PR-21708 counts at
 *  the input, and its reviewer calls and duration-tail stops, which train the duration tail. */
const RECORD_ONLY_MARKED_STEPS = new Set(["review.semantic_incomplete", "review.reviewer", REVIEWER_TAIL_STOPPED_STEP, "review.stood_down"]);

/** W1-T14177 (INVARIANT one-live-review-owner) — postReviewPending's refusal because ANOTHER live REVIEWER holds this
 * head's claim. The run's latest claim or {@link REVIEW_RUN_SETTLED_STEPS} row decides whether it settled.
 * A claim without a row can be a takeover GitHub accepted before append. Handoff claims,
 * idempotent no-ops, lifecycle and outbox refusals follow their own paths. */
export function pendingClaimHeldByAnotherRun(
  result: { posted: boolean; reason?: string; lifecycle?: unknown; outbox?: unknown }, runId: string,
  ledger: ReadonlyArray<Record<string, unknown>>, headSha: string,
): string | undefined {
  if (result.posted || result.lifecycle !== undefined || result.outbox !== undefined) return undefined;
  const holder = /\(owned by run ([^)]+)\)/.exec(result.reason ?? "")?.[1];
  if (holder === undefined || holder === runId || !REVIEWER_RUN_ID.test(holder)) return undefined;
  const newest = ledger.findLast((line) => line.run_id === holder && line.head_sha === headSha &&
    (line.step === "review.pending_posted" || (typeof line.step === "string" && REVIEW_RUN_SETTLED_STEPS.has(line.step))));
  if (newest !== undefined && newest.step !== "review.pending_posted") return undefined;
  // The holder id is read from GitHub and the ledger: only run-id characters reach a log line.
  return `another reviewer run (${holder.replace(/[^A-Za-z0-9._:-]/g, "")}) holds this head's remudero-review claim`;
}

/** The pull request head one proof re-check judges, and the run that judges it. */
export interface ProofRecheckAt {
  owner: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  headSha: string;
  taskId: string;
  runId: string;
  ledgerPath: string;
  reviewInputDigest?: string;
}

/** What a proof re-check may do next: run under its claim, or leave the head to the run that already reviews it. */
export type ProofRecheckClaim =
  | { standDown: string }
  | {
      standDown?: undefined;
      /** One heartbeat for the claim. A phase that lasts beats once a minute; without a claim it writes nothing. */
      beat: (phase: string) => void;
      /** Ends a claim that no verdict settled, so the full review that follows can take the head at once. */
      release: (why: string) => Promise<void>;
    };

/**
 * W1-T17997 (INVARIANT one-live-review-owner): a proof re-check claims its head on GitHub, as a full review does. On 2026-12-22 the re-check of #23254 ran for 44 minutes
 * with nothing on GitHub to show it; a review by hand saw a free head, started beside it, and the two posted opposite verdicts.
 *
 * Only another live REVIEWER's claim, or a head that moved, stands the re-check down. A claim that could not be posted changes nothing: the re-check runs as it did
 * before, and its own verdict post keeps every guard it has.
 */
export async function claimProofRecheck(at: ProofRecheckAt): Promise<ProofRecheckClaim> {
  const { owner, repo, prUrl, headSha, taskId, runId, ledgerPath, reviewInputDigest } = at;
  const log = (step: string, fields: Record<string, unknown>): void =>
    void appendLedger(ledgerPath, { run_id: runId, task_id: taskId, step, pr_url: prUrl, head_sha: headSha, ...fields });
  const standDown = (reason: string): ProofRecheckClaim => {
    log("review.stood_down", { review_input_digest: reviewInputDigest, reason });
    return { standDown: reason };
  };
  let claimed = false;
  let underDaemonsClaim = false;
  try {
    // Read off the event loop: the default reader inside postReviewPending is synchronous, and the daemon runs this.
    const status = await ghJsonAsync(combinedStatusRestArgs(owner, repo, headSha), undefined, undefined, { fresh: true });
    const claim = await postReviewPending({
      owner, repo, sha: headSha, taskId, runId, ledgerPath, prUrl, reviewInputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION,
      fetchLifecycle: () => fetchPrLifecycleAsync(prUrl), fetchStatus: () => status, standDownOnMovedHead: true,
    });
    claimed = claim.posted;
    // W1-T12053: a kept verdict was posted or is still held, so nothing is left to re-check.
    if (claim.headMoved !== undefined || claim.outbox !== undefined) return standDown(claim.reason!);
    // The live rows only, off the event loop: a holder whose rows are gone reads as still reviewing.
    const claimRows = await readLedgerUnionRecords(dirname(ledgerPath), { selectRotation: () => false,
      step: ["review.pending_posted", ...REVIEW_RUN_SETTLED_STEPS], where: (row) => row.head_sha === headSha });
    const heldBy = pendingClaimHeldByAnotherRun(claim, runId, claimRows, headSha);
    if (heldBy !== undefined) return standDown(heldBy);
    underDaemonsClaim = claim.heldByRun !== undefined;
  } catch (error) {
    log("review.pending_post.error", { error: String((error as Error)?.message ?? error) });
  }
  if (!claimed && !underDaemonsClaim) return { beat: () => {}, release: async () => {} };

  const beat = reviewHeartbeat(({ step, ...fields }) => log(String(step), fields), () => systemClock.now(),
    { runId, headSha, prNumber: at.prNumber });
  beat("claimed");
  // W1-T18807: it shows signs of life under its daemon's claim, and leaves the end of that claim to the daemon.
  if (!claimed) return { beat, release: async () => {} };
  return {
    beat,
    release: async (why) => {
      log("review.stood_down", { review_input_digest: reviewInputDigest, reason: why });
      try {
        await postReviewStatusGuarded({
          post: failureRecordingPoster().post, owner, repo, sha: headSha, state: "pending", description: noReviewRunningDescription(runId),
          taskId, evidence: "no_evidence", ledgerPath, runId, prUrl, reviewInputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION,
          fetchLifecycle: () => fetchPrLifecycleAsync(prUrl), claimLost: () => reviewClaimLost(ledgerPath, runId, headSha, prUrl),
        });
      } catch (error) {
        log("review.pending_post.error", { error: String((error as Error)?.message ?? error) });
      }
    },
  };
}

/** W1-T17997: did a reviewer the fleet trusts record a pass for this exact head and input? It is the read the sweep adopts a
 *  posted verdict by. A read that fails trusts nobody, so this review goes on. */
async function passRecordedOnGitHub(prUrl: string, headSha: string, reviewInputDigest: string,
  read: typeof readReviewEvidenceRecord = readReviewEvidenceRecord): Promise<boolean> {
  try {
    return await read({ prUrl, headSha, reviewInputDigest, reviewState: "success" }) !== undefined;
  } catch (error) {
    console.error(`rmd review: the posted pass's record was not read: ${JSON.stringify(String((error as Error)?.message ?? error))}`);
    return false;
  }
}

/** W1-T14177: check the current post against history before invoking the takeover publisher. */
async function readBoundPendingClaimStatus(owner: string, repo: string, sha: string, read: GhApiFetcher):
  Promise<{ combined: unknown; reason?: never } | { reason: string; combined?: never }> {
  try {
    const combined = await read(combinedStatusRestArgs(owner, repo, sha)) as { statuses?: unknown } | null;
    const current = reviewStatusEntryFromCombined(combined);
    const live = reviewStatusHistoryFromRest(combined?.statuses)?.[0];
    const newest = reviewStatusHistoryFromRest(await read(["api", `repos/${owner}/${repo}/commits/${sha}/statuses?per_page=100`]))?.[0];
    if (current && live?.id !== undefined && live.id === newest?.id) return { combined };
    return { reason: "GitHub's live remudero-review status id does not match its newest history entry" };
  } catch (error) {
    return { reason: `GitHub's live remudero-review status could not be verified: ${String(error)}` };
  }
}

/** W1-T18515: the head's status as GitHub has it now. Undefined when that read fails: the claim then makes its own plain read. */
async function readFreshStatusForClaim(owner: string, repo: string, sha: string, read: GhApiFetcher):
  Promise<{ combined: unknown; reason?: never } | undefined> {
  try {
    return { combined: await read(combinedStatusRestArgs(owner, repo, sha)) };
  } catch (error) {
    console.error(`rmd review: the fresh review status was not read: ${JSON.stringify(String((error as Error)?.message ?? error))}`);
    return undefined;
  }
}

/** W1-T14156: the `rmd review` verb runs the model reviewer unless its caller chose a mode. */
export function operatorReviewArgs(rest: string[]): string[] {
  return rest.includes("--execution-mode") ? rest : [...rest, "--execution-mode", "semantic"];
}

export const REVIEW_EXIT_CAUSE_FLAG = "--exit-cause-file";
/** W1-T17843: the file beside the exit cause where a fresh-tree review child writes its current phase, one whole line at a time. */
export const reviewPhaseFileFor = (exitCauseFile: string): string => `${exitCauseFile}.phase`;

function writeReviewSidecar(directory: string, name: "cause" | "cause.phase", content: string): void {
  if (!lstatSync(resolve(directory)).isDirectory()) throw new Error("review sidecar directory is not a real directory");
  const fd = openSync(join(directory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) throw new Error("review sidecar must be a private regular file");
    ftruncateSync(fd, 0);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/** W1-T17843: a fresh-tree child has no observer in its own process, so its phases go to its parent's file. No flag, no writer. */
function reviewPhaseFileWriter(rest: string[]): ((phase: string) => void) | undefined {
  const exitCauseFile = flagValue(rest.slice(rest.lastIndexOf(REVIEW_EXIT_CAUSE_FLAG)), REVIEW_EXIT_CAUSE_FLAG);
  if (exitCauseFile === undefined) return undefined;
  return (phase) => {
    try {
      if (basename(exitCauseFile) !== "cause") throw new Error("invalid review exit filename");
      writeReviewSidecar(dirname(exitCauseFile), "cause.phase", `${phase}\n`);
    } catch (e) {
      // The parent keeps the last phase it read, which holds the slot until this process ends, as before.
      console.error(`rmd review: phase ${phase} was not written: ${String((e as Error)?.message ?? e)}`);
    }
  };
}

const REVIEW_EXIT_STEPS = ["view", "setup", "materialize", "review", "publish"] as const;
export const REVIEW_EXIT_CAUSES = [
  "repo-unresolvable", "closed-before-review", "left-to-person", "subject-refused", "task-narrative-unavailable",
  "task-metadata-unavailable", "semantic-setup-unavailable", "own-task-record-missing",
  "shadow-verdict-withheld", "replayed-verdict-withheld", "verdict-not-posted",
  "verdict-failure", "verdict-pending", "verdict-not-success", "review-claim-held", "reviewer-stale-at-start",
  "shadow-head-moved",
  "record-withheld", "record-unwritten", "record-unreadable",
  ...REVIEW_EXIT_STEPS.map((step) => `threw-in-${step}` as const),
] as const;
export type ReviewExitCause = (typeof REVIEW_EXIT_CAUSES)[number];
type ReviewExit = { step: (typeof REVIEW_EXIT_STEPS)[number]; as: (cause: ReviewExitCause) => void; release?: () => void };

function writeReviewExitCause(rest: string[], cause: ReviewExitCause, error?: unknown): void {
  const path = flagValue(rest.slice(rest.lastIndexOf(REVIEW_EXIT_CAUSE_FLAG)), REVIEW_EXIT_CAUSE_FLAG);
  if (path === undefined) return;
  const errorClass = error === undefined ? "" : `\t${error instanceof Error ? error.constructor.name : typeof error}`;
  try {
    const directory = dirname(path);
    if (basename(path) !== "cause" || !/^rmd-review-exit-[a-zA-Z0-9]+$/.test(basename(directory))
      || realpathSync(dirname(directory)) !== realpathSync(tmpdir())) {
      throw new Error("invalid fresh-tree review exit destination");
    }
    writeReviewSidecar(directory, "cause", `${cause}${errorClass}\n`);
  } catch (e) {
    console.error(`rmd review: exit cause ${cause} was not written: ${String((e as Error)?.message ?? e)}`);
  }
}

async function reportingReviewExit(rest: string[], run: (exit: ReviewExit) => Promise<number>): Promise<number> {
  const exit: ReviewExit = { step: "view", as: (cause) => writeReviewExitCause(rest, cause) };
  try {
    return await run(exit);
  } catch (error) {
    writeReviewExitCause(rest, `threw-in-${exit.step}`, error);
    throw error;
  } finally {
    exit.release?.();
  }
}

/** Publication uses reviewer freshness at start (2026-10-06 ruling, W1-T3337).
 * A mid-run merge can otherwise withhold a fairly judged verdict. Absent or unreadable
 * start evidence falls back to a publication-time read. */
export function reviewerFreshnessForPublication(
  atStart: ReviewerCodeFreshness | undefined,
  justInTime: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>,
): () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness> {
  if (atStart === undefined || atStart.status === "unreadable") return justInTime;
  return () => atStart;
}

/** W1-T9727 — a review's own start reading; a throw is an unreadable reading, so the just-in-time read decides. */
export async function ownStartFreshness(
  read: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>,
): Promise<ReviewerCodeFreshness> {
  try {
    return await read();
  } catch (e) {
    return { status: "unreadable", reason: `own start reading threw: ${String((e as Error)?.message ?? e)}` };
  }
}

/** Preserve the watchdog's measured abandonment evidence when the advisory reviewer fails.
 * The catch arm must publish the values captured by the worker, rather than re-reading policy
 * after the fact: policy may change between the worker trip and the ledger write. */
export function reviewerAbandonmentLedgerFields(error: Pick<WorkerAbandonedError, "reasonClass" | "evidence">): Record<string, unknown> {
  return {
    reason_class: error.reasonClass,
    elapsed_ms: error.evidence.elapsedMs,
    bound_ms: error.evidence.boundMs,
    last_state: error.evidence.lastState ?? null,
    last_state_ms: error.evidence.lastStateMs ?? null,
  };
}

/** W1-T16050: the bound that ended a reviewer run, as a closed label on its `review.reviewer` row. Recording only: the run
 * still stops at the clock, turn and budget bounds it always did. A clock-bound stop never returns a result envelope, so it
 * comes from the abandonment path ({@link reviewerAbandonmentLedgerFields}), not from a subtype. */
export type ReviewerStoppedBy = "clock-bound" | "turn-cap" | "budget-cap" | "completed" | "other";

export function reviewerStoppedBy(subtype: string | undefined): ReviewerStoppedBy {
  if (subtype === "error_max_turns") return "turn-cap";
  if (subtype === "error_max_budget_usd") return "budget-cap";
  return subtype === "success" ? "completed" : "other";
}

/** impl-BF: withdraw an arm before posting a verdict that refuses to arm. #831 blocked new
 * arms, but #969 merged on a capped success because the {@link armAutoMergeAtOpen} arm was live.
 * Reuse {@link decideAutoMergeArm} to retain W1-T205's plan-only carve-out.
 * {@link disarmAutoMerge} tolerates an unarmed PR, saving a pre-read. */
/** W1-T1085 / W1-T14241: the command that releases a capped code pass, printed where a CAPPED verdict was judged. */
function cappedOverrideHint(prNumber: number): string {
  return `NOTE: a CAPPED verdict cannot arm auto-merge without executed proof or an operator override: ` +
    `rmd review ${prNumber} --override-capped-by <name> --override-capped-reason <text>`;
}

export function withdrawArmIfVerdictRefuses(
  verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">,
  ctx: {
    prUrl: string;
    taskId: string;
    headSha: string;
    ledgerPath: string;
    log: (step: string, extra?: Record<string, unknown>) => void;
  },
  deps: { disarm?: (prUrl: string) => DisarmOutcome | void; ledgerLines?: () => Array<Record<string, unknown>> } = {},
): boolean {
  const refusal = armWithdrawalReason(verdict, ctx, deps.ledgerLines ?? (() => readLedgerLines(ctx.ledgerPath)));
  if (refusal === undefined) return false;
  const outcome = (deps.disarm ?? disarmAutoMerge)(ctx.prUrl);
  logArmWithdrawal(ctx, refusal, outcome);
  return true;
}

type ArmWithdrawalCtx = Parameters<typeof withdrawArmIfVerdictRefuses>[1];

/** Why the verdict refuses an arm, so one taken at open is withdrawn; undefined when it permits one. */
function armWithdrawalReason(verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">, ctx: ArmWithdrawalCtx,
  ledgerLines: () => ReadonlyArray<Record<string, unknown>>): string | undefined {
  const override = verdict.capped
    ? cappedOverrideFromLedger([...ledgerLines()], ctx.taskId, ctx.headSha, ctx.prUrl)
    : undefined;
  const decision = decideAutoMergeArm(verdict, false, override);
  return decision.arm ? undefined : decision.reason;
}

const RISK_HOLD_STEPS = ["verdict", "risk_judge.decision", "risk_judge.escalated", "automerge.risk_override_observed",
  "automerge.capped_override_granted"];

/** W1-T19072: GitHub keeps an auto-merge through a push, so an arm taken at an earlier head merges a new head the moment
 *  this pass is posted. Why any such arm must go first, or undefined once the risk judge let this head go. It asks no
 *  ledger row whether an arm stands: the run's own arm row names no pull request, and GitHub answers a needless
 *  withdrawal with "not armed". A ledger that cannot be read withdraws too; the sweep arms the head again. */
type OutsideRunModeRead = (prUrl: string) => RulingRule | undefined | Promise<RulingRule | undefined>;
async function unjudgedPassHold(verdict: Pick<ReviewVerdict, "state">, ctx: ArmWithdrawalCtx,
  injected?: () => ReadonlyArray<Record<string, unknown>>, readMode: OutsideRunModeRead = readOutsideRunModeAsync): Promise<string | undefined> {
  const prNumber = mergeTargetFromPrUrl(ctx.prUrl)?.prNumber;
  if (verdict.state !== "success" || prNumber === undefined) return undefined;
  let lines: ReadonlyArray<Record<string, unknown>>;
  try {
    lines = injected?.() ?? await readLedgerUnionRecords(dirname(ctx.ledgerPath), { selectRotation: () => false, step: RISK_HOLD_STEPS,
      where: (row) => row.pr_url === ctx.prUrl || row.pr_number === prNumber || row.head_sha === ctx.headSha,
      onUnreadLive: (path) => { throw new Error(`unread: ${path}`); } });
  } catch (error) {
    const reason = `the ledger could not be read for the risk judge's ruling: ${String((error as Error)?.message ?? error)}`;
    return reason;
  }
  const head = { prNumber, prUrl: ctx.prUrl, headSha: ctx.headSha };
  const outsideRuns = riskJudgmentAtHead(lines, head).state === "not-covered" ? await readMode(ctx.prUrl) : undefined;
  return riskJudgmentHold(lines, head,
    cappedOverrideFromLedger([...lines], ctx.taskId, ctx.headSha, ctx.prUrl) !== undefined, () => outsideRuns);
}

/** W1-T1056: ledger the withdrawal outcome. A failed withdrawal can leave the arm live. */
function logArmWithdrawal(ctx: ArmWithdrawalCtx, refusal: string, outcome: DisarmOutcome | void): void {
  ctx.log(disarmOutcomeWithdrawn(outcome) ? "automerge.disarmed" : "automerge.disarm_skipped", {
    reason: `verdict refuses auto-merge: ${refusal}`,
    outcome,
    head_sha: ctx.headSha,
  });
}

/** W1-T15030 — {@link withdrawArmIfVerdictRefuses} with the disarm awaited, so a disarm GitHub refuses with HTTP 401
 *  renews the token once and retries once. The same decision and the same rows; `token_unrenewable` is returned for the
 *  caller to stop on. */
export async function withdrawArmIfVerdictRefusesAsync(
  verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">,
  ctx: Parameters<typeof withdrawArmIfVerdictRefuses>[1],
  deps: Omit<NonNullable<Parameters<typeof withdrawArmIfVerdictRefuses>[2]>, "disarm"> & DisarmRenewal & {
    disarm?: (prUrl: string) => DisarmOutcome | void | Promise<DisarmOutcome | void>;
    outsideRunMode?: OutsideRunModeRead;
  } = {},
): Promise<{ withdrawn: boolean; outcome?: DisarmOutcome | void }> {
  // Only a capped verdict reads its operator override here; a pass reads the risk judge's ruling below. Both reads are awaited.
  const rows = !verdict.capped ? [] : deps.ledgerLines?.() ??
    await readLedgerUnionRecords(dirname(ctx.ledgerPath), { selectRotation: () => false,
      step: ["automerge.capped_override_granted"], where: (row) => row.head_sha === ctx.headSha });
  const refusal = armWithdrawalReason(verdict, ctx, () => rows) ?? await unjudgedPassHold(verdict, ctx, deps.ledgerLines, deps.outsideRunMode);
  if (refusal === undefined) return { withdrawn: false };
  const renewToken = deps.renewToken ?? (() => renewReviewPublisherToken({ force: true }));
  const outcome = await (deps.disarm ?? ((prUrl: string) => disarmAutoMergeAsync(prUrl, realArmDepsAsync(), { renewToken })))(ctx.prUrl);
  logArmWithdrawal(ctx, refusal, outcome);
  return { withdrawn: true, outcome };
}

/** W1-T15030: the claim this run holds at `headSha` was taken over by another run, read from the ledger. */
export async function reviewClaimLost(ledgerPath: string, runId: string, headSha: string, prUrl: string): Promise<string | undefined> {
  try {
    const claims = await readLedgerUnionRecords(dirname(ledgerPath), { selectRotation: () => false, step: ["review.pending_posted"],
      where: (row) => row.head_sha === headSha });
    return reviewClaimTakenOverBy(claims, runId, headSha, prUrl);
  } catch {
    // An unreadable ledger proves no takeover; the guarded post's own lock and lifecycle reads still decide.
    return undefined;
  }
}

/** W1-T15030: an escalation's issue gateway whose every GitHub write and read renews a refused token once and retries
 *  once, as the status posts and disarms do. A second 401 records `review.post_refused` reason `token_unrenewable`
 *  (phase `escalation`) and fails the call as before, so tryEscalateAsync ledgers it and nothing is filed. */
export function renewingIssueGateway(gateway: AsyncIssueGateway | ReviewIssueGateway, ctx: {
  log: (step: string, extra?: Record<string, unknown>) => void; prUrl?: string; headSha?: string;
  renewToken?: () => Promise<unknown>;
}): AsyncIssueGateway {
  // Every own key, symbols included: escalate.ts marks a gateway's route (and why it files nowhere) on symbol
  // properties, and a wrapper that drops them turns an unfiled escalation's ledger row into a thrown create.
  const wrapped: Record<PropertyKey, unknown> = {};
  for (const name of Reflect.ownKeys(gateway)) {
    const member: unknown = (gateway as Record<PropertyKey, unknown>)[name];
    if (typeof member !== "function") { wrapped[name] = member; continue; }
    const call = (args: unknown[]) => (member as (...a: unknown[]) => unknown).apply(gateway, args);
    wrapped[name] = async (...args: unknown[]) => {
      try {
        return await call(args);
      } catch (first) {
        if (!ghUnauthorizedError(first)) throw first;
      }
      await (ctx.renewToken ?? (() => renewReviewPublisherToken({ force: true })))();
      try {
        return await call(args);
      } catch (second) {
        if (ghUnauthorizedError(second)) {
          ctx.log("review.post_refused", { pr_url: ctx.prUrl, head_sha: ctx.headSha, reason: "token_unrenewable", phase: "escalation",
            gateway_call: String(name) });
        }
        throw second;
      }
    };
  }
  return wrapped as AsyncIssueGateway;
}

/** W1-T15030: an awaited withdrawal once this run may already have published. The claim is re-read first (a run that
 *  lost it disarms nothing), and a disarm GitHub refused twice is recorded `token_unrenewable`, never discarded. */
export async function withdrawAfterPublication(
  verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">,
  ctx: ArmWithdrawalCtx & { runId: string },
  deps: Parameters<typeof withdrawArmIfVerdictRefusesAsync>[2] & { claimLost?: () => Promise<string | undefined> } = {},
): Promise<"claim_lost" | "token_unrenewable" | undefined> {
  const { claimLost, ...withdrawDeps } = deps;
  const taker = await (claimLost ?? (() => reviewClaimLost(ctx.ledgerPath, ctx.runId, ctx.headSha, ctx.prUrl)))();
  if (taker !== undefined) {
    ctx.log("review.post_refused", { pr_url: ctx.prUrl, head_sha: ctx.headSha, attempted_state: verdict.state, reason: "claim_lost",
      phase: "arm_withdrawal", taken_over_by_run_id: taker });
    return "claim_lost";
  }
  const withdrawal = await withdrawArmIfVerdictRefusesAsync(verdict, ctx, withdrawDeps);
  if (withdrawal.outcome !== "token_unrenewable") return undefined;
  ctx.log("review.post_refused", { pr_url: ctx.prUrl, head_sha: ctx.headSha, attempted_state: verdict.state,
    reason: "token_unrenewable", phase: "arm_withdrawal" });
  return "token_unrenewable";
}

/** W1-T2205: join once with {@link workerTranscript} to avoid duplicating the final message
 * before {@link parseReviewerVerdicts}. The reviewerQueryFn seam in worker.test.ts drives this path. */
function reviewerSemanticVerdicts(
  reviewer: Pick<WorkerResult, "text" | "blocks">,
  criteriaCount: number,
): (boolean | undefined)[] {
  return parseReviewerVerdicts(workerTranscript(reviewer), criteriaCount);
}

/** W1-T14946: `checkout_removed` is its own phase: a checkout the reviewer deleted is not one that could not be read. */
type ReviewerSnapshotPhase = "materialization" | "integrity" | "checkout_removed";

export class ReviewerSnapshotError extends Error {
  constructor(
    readonly phase: ReviewerSnapshotPhase,
    readonly reason: "source-unavailable" | "head-mismatch" | "clone-failed" | "unreadable" | "dirty" | "checkout-removed",
    message: string,
    /** W1-T14938: why an integrity read failed — the git subcommand, its error and whether the checkout path exists. */
    readonly unreadable?: { gitCommand: string; gitError: string; checkoutExists: boolean },
    /** W1-T14946: a removed checkout's path and the last command call the reviewer made (none when it made none). */
    readonly removed?: { checkoutPath: string; lastCall?: ReviewerCommandCall },
  ) {
    super(message);
    this.name = "ReviewerSnapshotError";
  }
}

/** W1-T14938: the `review.reviewer.<phase>_error` row's fields, naming the failed git read when there was one. */
export function reviewerSnapshotErrorRow(e: ReviewerSnapshotError): Record<string, unknown> {
  return {
    reason: e.reason,
    error: e.message,
    ...(e.unreadable ? { git_command: e.unreadable.gitCommand, git_error: e.unreadable.gitError, checkout_exists: e.unreadable.checkoutExists } : {}),
    ...(e.removed ? { checkout_path: e.removed.checkoutPath, last_tool_call: e.removed.lastCall
      ? { tool: e.removed.lastCall.tool, command_kind: e.removed.lastCall.commandKind,
        command_digest: e.removed.lastCall.commandDigest, cwd: e.removed.lastCall.cwd ?? null } : null } : {}),
  };
}

/** W1-T14946: the ledger step a snapshot refusal is recorded under; a removed checkout is `review.reviewer.checkout_removed`. */
export function reviewerSnapshotErrorStep(e: ReviewerSnapshotError): string {
  return e.phase === "checkout_removed" ? "review.reviewer.checkout_removed" : `review.reviewer.${e.phase}_error`;
}

/** W1-T14938: record the failed git-read phase before runShadowJudge maps the error to shadow_judge.unavailable. */
export async function assertShadowSnapshotIntegrity(
  host: Pick<ReviewCommandHost, "GIT_UNTRACKED_FILES_ALL">, cwd: string, expectedHeadSha: string,
  log: (step: string, fields: Record<string, unknown>) => void,
  removal?: ReviewerRemovalContext,
): Promise<void> {
  try {
    await assertReviewerSnapshotIntegrity(host, cwd, expectedHeadSha, removal);
  } catch (e) {
    // The row is diagnostic: a failed append (a full disk) must never replace the checkout refusal, so the original ReviewerSnapshotError is always the one rethrown.
    if (e instanceof ReviewerSnapshotError) {
      try { log(reviewerSnapshotErrorStep(e), reviewerSnapshotErrorRow(e)); } catch { /* the refusal below still stands */ }
    }
    throw e;
  }
}

/** W1-T17012: where the dependency folder a reviewer's checkout links came from. `denied`: a managed Codex rule covers it and
 *  no readable install matches, so a Claude reviewer reads it as before and a Codex one starts without it. */
export type ReviewerDependencySource = "checkout" | "install-root" | "deps" | "engine" | "denied" | "none";

/** W1-T17012: the dependency folder a reviewer's checkout links. A slot daemon's own install sits under the state folder, which
 *  the managed Codex rules deny, so a checkout with no install of its own takes an EXISTING install of the same package.json
 *  and package-lock.json outside every deny: the lockfile-keyed tree, else the one a published engine links. Never installs:
 *  this runs on the daemon's event loop. */
export function reviewerDependencyFolder(
  sourceDir: string, stateDir: string | undefined, denies: readonly string[], installRoot?: string,
): { root: string | undefined; source: ReviewerDependencySource } {
  let root: string;
  let source: ReviewerDependencySource;
  try {
    const found = resolveNodeModulesSource(sourceDir, installRoot);
    if (found === undefined) return { root: undefined, source: "none" };
    root = realpathSync(found);
    source = found === join(sourceDir, "node_modules") ? "checkout" : "install-root";
  } catch {
    // No source earns no grant.
    return { root: undefined, source: "none" };
  }
  if (!underManagedDenyRead(root, denies)) return { root, source };
  if (stateDir === undefined) return { root, source: "denied" };
  const wanted = hashInstallInputs(dirname(root));
  const readable = (folder: string): string | undefined => {
    if (!existsSync(folder)) return undefined;
    const real = realpathSync(folder);
    return !underManagedDenyRead(real, denies) && hashInstallInputs(dirname(real)) === wanted ? real : undefined;
  };
  try {
    const trees = join(dirname(stateDir), "deps");
    for (const name of existsSync(trees) ? readdirSync(trees) : []) {
      const tree = readable(join(trees, name, wanted, "node_modules"));
      if (tree !== undefined) return { root: tree, source: "deps" };
    }
    const untrusted = workerWritableRoots(stateDir);
    for (const engine of listEngines(stateDir)) {
      const modules = engineModules(engine.root, engine.nodeModulesTarget, untrusted);
      const install = modules.kind === "trusted" ? readable(modules.target) : undefined;
      if (install !== undefined) return { root: install, source: "engine" };
    }
  } catch {
    // An unreadable candidate store offers no replacement; the folder stays the denied one, named as such.
  }
  return { root, source: "denied" };
}

export function writeMaterializedReviewEvidence(checkout: string, kind: "input" | "proofs", payload: unknown): string {
  const root = realpathSync(checkout);
  const gitDir = join(root, ".git");
  if (!lstatSync(resolve(checkout)).isDirectory() || !lstatSync(gitDir).isDirectory()) {
    throw new Error("review evidence requires a real checkout and Git directory");
  }
  const filename = kind === "input" ? "rmd-review-input.json" : "rmd-review-proofs.json";
  writeFileSync(join(gitDir, filename), JSON.stringify(payload), { flag: "wx", mode: 0o600 });
  return join(checkout, ".git", filename);
}

/** Clone the exact proof checkout with independent Git metadata and shared immutable objects.
 * The caller's withTempDir owns cleanup on every exit. Every git step is awaited: the daemon runs reviews in-process,
 * and the synchronous clone, checkout and reads held its loop for each review (about 18 s an hour on 2026-12-15). */
export async function materializeReviewerSnapshot(
  reviewRoot: string,
  sourceDir: string | undefined,
  expectedHeadSha: string,
  dependencies: { stateDir?: string; denies?: readonly string[]; installRoot?: string } = {},
): Promise<{ cwd: string; nodeModules: ReturnType<typeof linkWorktreeNodeModules>; dependencySource: ReviewerDependencySource;
  dependencyReadRoots: string[]; originMain: string | null }> {
  if (!sourceDir || !existsSync(sourceDir)) {
    throw new ReviewerSnapshotError(
      "materialization",
      "source-unavailable",
      "semantic reviewer source checkout is unavailable",
    );
  }

  // `rev-parse` ascends to the enclosing work tree but `git clone <dir>` does not, so a `sourceDir` below its top level (a Stryker sandbox under `.stryker-tmp-*/`)
  // passed the HEAD check and then failed the clone. Both steps now name the same repository: the top level.
  let sourceHead: string;
  let sourceRepo: string;
  try {
    [sourceRepo, sourceHead] = (await hostWorktreeGitAtTopLevelAsync(sourceDir, ["rev-parse", "--show-toplevel", "HEAD"])).trim().split("\n");
  } catch {
    throw new ReviewerSnapshotError(
      "materialization",
      "source-unavailable",
      "semantic reviewer source checkout is not a readable Git repository",
    );
  }
  if (sourceHead !== expectedHeadSha) {
    throw new ReviewerSnapshotError(
      "materialization",
      "head-mismatch",
      "semantic reviewer source checkout does not match the PR head",
    );
  }

  const cwd = join(reviewRoot, "checkout");
  let originMain: string | null;
  try {
    await new Promise<void>((resolveClone, rejectClone) => {
      execFile("git", ["clone", "--quiet", "--shared", "--no-checkout", "--", sourceRepo, cwd], {},
        (error) => (error ? rejectClone(error) : resolveClone()));
    });
    // W1-T11343: a clone maps the source's LOCAL main, which the daemon never moves, to origin/main.
    originMain = (await hostWorktreeGitAsync(sourceRepo, ["for-each-ref", "--format=%(objectname)", "refs/remotes/origin/main"])).trim() || null;
    await hostWorktreeGitAsync(cwd, originMain ? ["update-ref", "refs/remotes/origin/main", originMain] : ["update-ref", "-d", "refs/remotes/origin/main"]);
    await hostWorktreeGitAsync(cwd, ["checkout", "--quiet", "--detach", "--force", expectedHeadSha]);
  } catch {
    throw new ReviewerSnapshotError(
      "materialization",
      "clone-failed",
      "semantic reviewer disposable checkout could not be created",
    );
  }

  let materializedHead: string;
  try {
    materializedHead = (await hostWorktreeGitAsync(cwd, ["rev-parse", "HEAD"])).trim();
  } catch {
    throw new ReviewerSnapshotError("materialization", "unreadable", "semantic reviewer checkout HEAD is unreadable");
  }
  if (materializedHead !== expectedHeadSha) {
    throw new ReviewerSnapshotError(
      "materialization",
      "head-mismatch",
      "semantic reviewer disposable checkout does not match the PR head",
    );
  }

  // Only the clone's exclude changes, so a linked dependency tree stays invisible to the post-review cleanliness proof even where .gitignore omits node_modules.
  // Dependency roots outside the checkout reach Codex read-only; the source checkout gets no broader writable sandbox grant.
  const commonDir = await hostWorktreeGitAsync(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    .then((out) => ({ out: out.trim() }), (error: unknown) => ({ error }));
  excludeNodeModulesFromGit(cwd, { commonDir: () => { if ("error" in commonDir) throw commonDir.error; return commonDir.out; } });
  const { root: dependencyRoot, source: dependencySource } = reviewerDependencyFolder(sourceDir, dependencies.stateDir,
    dependencies.denies ?? codexManagedDenyReadPaths(), dependencies.installRoot);
  const nodeModules = linkWorktreeNodeModules(sourceDir, cwd, dependencyRoot ? { resolveSource: () => dependencyRoot } : {});
  const dependencyRelative = dependencyRoot ? relative(cwd, dependencyRoot) : "";
  const dependencyReadRoots = dependencyRoot && (dependencyRelative === ".." || dependencyRelative.startsWith(`..${sep}`) || isAbsolute(dependencyRelative)) ? [dependencyRoot] : [];
  return { cwd, nodeModules, dependencySource, dependencyReadRoots, originMain };
}

/** W1-T14946: passed by a review that watches its reviewer, so a checkout the reviewer deleted is named as removed, with the
 *  last command call the reviewer made. Without it a missing checkout reads as unreadable, as before. */
export interface ReviewerRemovalContext { lastCall: ReviewerCommandCall | undefined }

/** A semantic result is usable only while the disposable checkout remains exact and clean. */
export async function assertReviewerSnapshotIntegrity(host: Pick<ReviewCommandHost, "GIT_UNTRACKED_FILES_ALL">, cwd: string, expectedHeadSha: string,
  removal?: ReviewerRemovalContext): Promise<void> {
  const { GIT_UNTRACKED_FILES_ALL } = host;
  if (removal !== undefined && !existsSync(cwd)) {
    throw new ReviewerSnapshotError("checkout_removed", "checkout-removed", "semantic reviewer removed its own checkout", undefined,
      { checkoutPath: cwd, ...(removal.lastCall === undefined ? {} : { lastCall: removal.lastCall }) });
  }
  // W1-T14938: each read runs alone, so a refusal names the subcommand that failed, its error and whether the path exists.
  const unreadable = (gitCommand: string, e: unknown) => new ReviewerSnapshotError(
    "integrity", "unreadable", "semantic reviewer checkout integrity is unreadable",
    { gitCommand, gitError: String((e as Error)?.message ?? e), checkoutExists: existsSync(cwd) },
  );
  let actualHead: string;
  try {
    actualHead = (await hostWorktreeGitAsync(cwd, ["rev-parse", "HEAD"])).trim();
  } catch (e) {
    throw unreadable("rev-parse", e);
  }
  let status: string;
  try {
    // W1-T14939: no output bound — Node's 1 MiB default turned a large dirty tree into ENOBUFS, read as "unreadable".
    status = await hostWorktreeGitAsync(cwd, ["status", "--porcelain=v1", GIT_UNTRACKED_FILES_ALL], { maxBuffer: Infinity });
  } catch (e) {
    throw unreadable("status", e);
  }
  if (actualHead !== expectedHeadSha) {
    throw new ReviewerSnapshotError("integrity", "head-mismatch", "semantic reviewer changed the checkout HEAD");
  }
  if (status.length > 0) {
    throw new ReviewerSnapshotError("integrity", "dirty", "semantic reviewer changed the disposable checkout");
  }
}

/** What {@link reappendLostReviewPosted} found: THIS run's `review.posted` row in the ledger the arm
 *  gate reads, a row it had to re-append, or a ledger it could not re-read (nothing appended). */
export type ReviewPostedRecheck = "present" | "reappended" | "unreadable" | "append_failed";

/** W1-T15940: what {@link tailSafeAppend} made of one multi-row append. */
export type TailSafeAppendResult = { ok: true } | { ok: false; error: string; restored: boolean };

/** W1-T15940: run `write` (one or more ledger appends) and, if it throws, put the ledger back to the exact bytes it held
 *  before — a partial write (ENOSPC mid-row) must not leave a torn tail for the next row to be swallowed by. The restore
 *  only truncates the SAME file (inode) at or past the recorded size; a replaced or shrunk ledger is left alone and
 *  reported as `restored: false`. `truncate` is a seam for the restore's own failure arm. */
export function tailSafeAppend(ledgerPath: string, write: () => void,
  truncate: (path: string, size: number) => void = truncateSync): TailSafeAppendResult {
  let before: { size: number; ino: number } | undefined;
  try {
    const st = statSync(ledgerPath);
    before = { size: st.size, ino: st.ino };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ok: false, error: `could not stat the ledger before the re-append: ${String((e as Error)?.message ?? e)}`, restored: false };
    }
  }
  try {
    write();
    return { ok: true };
  } catch (writeError) {
    const error = String((writeError as Error)?.message ?? writeError);
    try {
      if (before === undefined) {
        rmSync(ledgerPath, { force: true });
        return { ok: false, error, restored: true };
      }
      const now = statSync(ledgerPath);
      if (now.ino !== before.ino || now.size < before.size) {
        return { ok: false, error: `${error}; the ledger was replaced, so the tail was not restored`, restored: false };
      }
      if (now.size > before.size) truncate(ledgerPath, before.size);
      return { ok: false, error, restored: true };
    } catch (restoreError) {
      return { ok: false, error: `${error}; restoring the ledger tail failed: ${String((restoreError as Error)?.message ?? restoreError)}`, restored: false };
    }
  }
}

/** W1-T5516 — re-read the ledger for THIS run's `review.posted` (run, head, decision digest) and
 *  re-append `row` plus a `review.posted_reappended` row when it is gone, so a row lost by any cause
 *  costs one re-read, not a second review. It never consults GitHub's status (W1-T230). */
export function reappendLostReviewPosted(
  ctx: {
    ledgerPath: string;
    runId: string;
    headSha: string;
    decisionDigest: string;
    prUrl: string;
    row: Record<string, unknown>;
    log: (step: string, extra?: Record<string, unknown>) => void;
    say: (msg: string) => void;
  },
  readLines: (path: string) => ReadonlyArray<Record<string, unknown>> = readLedgerLines,
  appendTailSafe: (ledgerPath: string, write: () => void) => TailSafeAppendResult = tailSafeAppend,
): ReviewPostedRecheck {
  let lines: ReadonlyArray<Record<string, unknown>>;
  try {
    lines = readLines(ctx.ledgerPath);
  } catch (e) {
    const reason = `review.posted re-read failed for ${ctx.headSha.slice(0, 7)}: ${String((e as Error)?.message ?? e)}`;
    ctx.say(`${reason} — nothing re-appended; the arm gate decides as written (W1-T5516)`);
    return "unreadable";
  }
  const present = lines.some(
    (l) =>
      l.step === "review.posted" &&
      l.run_id === ctx.runId &&
      l.head_sha === ctx.headSha &&
      l.review_decision_digest === ctx.decisionDigest,
  );
  if (present) return "present";
  // W1-T15940: both rows land or neither does; a failed write is its own outcome, never a re-append.
  const appended = appendTailSafe(ctx.ledgerPath, () => {
    ctx.log("review.posted", ctx.row);
    ctx.log("review.posted_reappended", {
      head_sha: ctx.headSha,
      pr_url: ctx.prUrl,
      review_decision_digest: ctx.decisionDigest,
      reason: "this run's review.posted row was not in the ledger the arm gate reads",
    });
  });
  if (!appended.ok) {
    ctx.say(`remudero-review: re-appending review.posted for ${ctx.headSha.slice(0, 7)} failed (${appended.error}); ` +
      `${appended.restored ? "the ledger tail was restored" : "the ledger tail could not be restored"} — the arm gate fails closed (W1-T15940)`);
    return "append_failed";
  }
  ctx.say(`remudero-review: review.posted for ${ctx.headSha.slice(0, 7)} was missing from the ledger — re-appended (W1-T5516)`);
  return "reappended";
}

/** W1-T13849: an earlier downgrade-unclassified hold at this head and input digest (else decision digest). History
 *  that cannot be read counts as held, so the FAIL folds as origin/main does and is never withheld again blindly. */
export async function unclassifiedHoldRecorded(ledgerPath: string | undefined, headSha: string,
  inputDigest: string | undefined, decisionDigest: string, shadow = false): Promise<boolean> {
  if (!ledgerPath) return true;
  const stateDir = dirname(ledgerPath);
  const step = reviewerShadowStep("review.semantic_incomplete", shadow);
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = await readLedgerUnionRawLinesAsync(stateDir, { step, refuseIncomplete: true,
      keep: (line) => line.includes(headSha) && line.includes(DOWNGRADE_UNCLASSIFIED) });
    if (!read.ok || read.rawLines.some((line) => {
      // The union's exact step filter already verified each line as a JSON object.
      const row = JSON.parse(line) as Record<string, unknown>;
      return row.reason === DOWNGRADE_UNCLASSIFIED && row.head_sha === headSha && (inputDigest !== undefined
        ? row.review_input_digest === inputDigest : row.review_decision_digest === decisionDigest);
    })) return true;
    // Rotation publishes its archive before replacing the live file. A second listing after a miss
    // detects an archive that landed between the first listing and the live read.
    let listed = true;
    const { rotations } = listedLedgerFiles(stateDir, { readdirSync }, () => { listed = false; });
    if (!listed) return true;
    if (rotations.length === read.archiveFiles.length && rotations.every((entry, i) => entry.path === read.archiveFiles[i])) return false;
  }
  return true; // Repeated rotation leaves history uncertain, just like an unreadable ledger.
}

/** W1-T1C/W1-T1D: publish the authoritative head verdict before the caller arms auto-merge. A missing
 * required status deadlocks merges. {@link judgeReview} sets the deterministic floor (rules 2/4/12).
 * A fresh read-only worker in a disposable checkout may downgrade via {@link parseReviewerVerdicts}.
 * Spawn failures, including the Field Finding 12 self-updater race, leave the floor in force. */

/** W1-T16994: the {@link armIfVerdictPermitsAsync} context of one reviewed head, the same for a fresh verdict and a replayed one.
 *  The arm itself reads this head's `review.posted` row, refuses a capped or non-success verdict, and re-reads the live head. */
export function reviewedHeadArmContext({ owner, repo, runId, reviewAttemptId, ...head }: {
  owner: string; repo: string; prUrl: string; taskId: string; headSha: string; ledgerPath: string; headRefName?: string;
  log: (step: string, extra?: Record<string, unknown>) => void; runId: string; reviewAttemptId?: string; repoMode?: "shadow" | "live";
}): Parameters<typeof armIfVerdictPermitsAsync>[1] {
  return { ...head,
    // W1-T13698: a shadow instance reviews and posts exactly as live does, but arms and merges nothing —
    // the arm refuses it (`automerge.shadow_refused`), as the sweep's does.
    repoMode: head.repoMode ?? instanceMode(`${owner}/${repo}`, readInstanceRegistryText(repoRoot)),
    readChecksGreenReviewed: (_url: string, sha: string) => readChecksGreenReviewedAtHead(owner, repo, sha),
    ownReviewRunIds: reviewOwnRunIds(runId, reviewAttemptId) };
}

/** W1-T11163 — this head's required checks green (branch protection's own list) and its review success, read fresh. */
export async function readChecksGreenReviewedAtHead(
  owner: string,
  repo: string,
  headSha: string,
  readJson: (args: string[]) => unknown = ghJsonAsync,
  readText: (args: string[]) => Promise<string> = ghTextAsync,
): Promise<boolean> {
  const required = await readRequiredStatusCheckContextsAsync(owner, repo, "main", readText);
  if (required.kind !== "contexts") return false;
  const rollup = await rollupForAsync(owner, repo, headSha, readJson);
  return checksStateFromRollup(rollup, required.contexts) === "green" && reviewStateFromRollup(rollup) === "success";
}

/** W1-T11151: the raw status poster, recording whether a publication threw. That is the one non-terminal outcome (the
 *  guarded post ledgers `review.post_failed`), so it alone keeps the review's slot until it settles; a posted, refused,
 *  withheld or replayed verdict is terminal and reports `posted`. */
export { readReviewStatusHistory, type ReviewStatusHistoryReader } from "../../lib/review.js";

/** W1-T14179: the writer a review comment names, hidden in the rendered text, so another host can tell its runs apart. */
const REVIEW_WRITER_MARKER = /<!-- remudero-review writer run=(\S+) input=(\S+) code=(\S+) -->/;
export function reviewWriterMarker(runId: string, inputDigest: string | undefined, codeSha: string | undefined): string {
  return `<!-- remudero-review writer run=${runId} input=${inputDigest ?? "none"} code=${codeSha ?? "none"} -->`;
}

/** W1-T14179: the newest terminal remudero-review status at a head when it is a FAIL, with what its comment names. */
export interface StandingReviewFailure {
  headSha: string;
  runId?: string;
  inputDigest?: string;
  codeSha?: string;
  unmet: { claim: string; reason: string }[];
}
type SharedReviewStatusHistory = ReviewStatusHistory & { standingFailure?: StandingReviewFailure };
export interface ReviewPassDispute { reason: string; description: string; failRunId?: string; unanswered: string[]; standing: StandingReviewFailure }
type ReviewWriter = { runId: string; inputDigest?: string; codeSha?: string };

export function standingReviewFailureFromHistory(statuses: readonly unknown[], reviews: readonly unknown[], headSha: string): StandingReviewFailure | undefined {
  const field = (row: unknown, key: string): unknown => (row as Record<string, unknown> | null)?.[key];
  const terminal = statuses.find((row) => field(row, "context") === REVIEW_CONTEXT && String(field(row, "state")).toLowerCase() !== "pending");
  if (terminal === undefined || String(field(terminal, "state")).toLowerCase() !== "failure") return undefined;
  const bodies = reviews.filter((row) => field(row, "commit_id") === headSha && typeof field(row, "body") === "string" &&
    /^\s*\*\*remudero-review=failure\*\*/.test(String(field(row, "body"))))
    .sort((a, b) => String(field(a, "submitted_at") ?? "").localeCompare(String(field(b, "submitted_at") ?? "")));
  const body = String(field(bodies.at(-1), "body") ?? "");
  const marker = REVIEW_WRITER_MARKER.exec(body);
  const named = (value: string | undefined): string | undefined => value === undefined || value === "none" ? undefined : value;
  const unmet: { claim: string; reason: string }[] = [];
  for (const line of body.split(/\r?\n---\s*(?:\r?\n|$)/)[0]!.split(/\r?\n/)) {
    const item = /^(?:\d+\.|-)\s+(.+)$/.exec(line);
    if (item) unmet.push({ claim: item[1]!.trim(), reason: "" });
    else if (unmet.length > 0 && /^\s+\S/.test(line)) unmet.at(-1)!.reason += `${line.trim().replace(/^- /, "")}\n`;
  }
  const runId = named(marker?.[1]), inputDigest = named(marker?.[2]);
  const codeSha = named(marker?.[3]) ?? reviewCodeShaFromDescription(field(terminal, "description"));
  return { headSha, ...(runId ? { runId } : {}), ...(inputDigest ? { inputDigest } : {}), ...(codeSha ? { codeSha } : {}),
    unmet: unmet.map((criterion) => ({ claim: criterion.claim, reason: criterion.reason.trim() })) };
}

async function readReviewHistoryPages(readJson: (args: string[], options: { fresh: true }) => unknown | Promise<unknown>, endpoint: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const value = await readJson(["api", `${endpoint}?per_page=100&page=${page}`], { fresh: true });
    if (!Array.isArray(value)) throw new Error("GitHub returned a non-list response");
    rows.push(...value.flat());
    if (value.flat().length < 100) return rows;
  }
  throw new Error("GitHub history still full after 10 pages");
}

/** W1-T14179: {@link readReviewStatusHistory} plus the standing FAIL, from the same GitHub reads. Any read error is unreadable. */
async function readSharedReviewStatusHistory(owner: string, repo: string, prUrl: string, headSha: string,
  readJson: (args: string[], options: { fresh: true }) => unknown | Promise<unknown> =
    (args, options) => ghJsonAsync(args, undefined, undefined, options)): Promise<SharedReviewStatusHistory> {
  const reads = new Map<string, Promise<unknown>>();
  const once = (args: string[], options: { fresh: true }): Promise<unknown> => {
    const key = args.join("\0");
    if (!reads.has(key)) reads.set(key, Promise.resolve().then(() => readJson(args, options)));
    return reads.get(key)!;
  };
  const history = await readReviewStatusHistory(owner, repo, prUrl, headSha, once);
  if (history.kind === "unreadable") return history;
  try {
    const statuses = await readReviewHistoryPages(once, `repos/${owner}/${repo}/commits/${headSha}/statuses`);
    const failed = standingReviewFailureFromHistory(statuses, [], headSha);
    if (failed === undefined) return history;
    const number = /\/pull\/([1-9]\d*)\/?$/.exec(prUrl)?.[1];
    if (number === undefined) throw new Error("PR number is unavailable from review URL");
    const reviews = await readReviewHistoryPages(once, `repos/${owner}/${repo}/pulls/${number}/reviews`);
    return { ...history, standingFailure: standingReviewFailureFromHistory(statuses, reviews, headSha) };
  } catch (error) {
    return { kind: "unreadable", reason: `GitHub remudero-review standing failure unreadable: ${String((error as Error)?.message ?? error)}` };
  }
}

/** W1-T14179 (invariant no-silent-override): why a PASS may not replace another run's standing FAIL on this head,
 *  input and reviewer code (an unknown code on either side counts as the same). A criterion is answered when its own proof executed and passed where the FAIL's proof did not, or when the
 *  reproduced-failure rule recorded it addressed. A FAIL whose criteria are unreadable is never answered. */
export function passDisputesStandingFailure(verdict: Pick<ReviewVerdict, "state" | "criteria">, headSha: string, writer: ReviewWriter,
  history: ReviewStatusHistory, answeredClaims: ReadonlySet<string> = new Set()): ReviewPassDispute | undefined {
  if (verdict.state !== "success" || history.kind !== "readable") return undefined;
  const standing = (history as SharedReviewStatusHistory).standingFailure;
  if (standing === undefined || standing.headSha !== headSha || standing.runId === writer.runId) return undefined;
  if (standing.inputDigest !== undefined && writer.inputDigest !== undefined && standing.inputDigest !== writer.inputDigest) return undefined;
  if (standing.codeSha !== undefined && writer.codeSha !== undefined && standing.codeSha !== writer.codeSha) return undefined;
  const answers = (failed: { claim: string; reason: string }): boolean => {
    const matches = verdict.criteria.filter((criterion) => criterion.claim.trim() === failed.claim);
    return answeredClaims.has(failed.claim) || (matches.length === 1 && matches[0]!.met && matches[0]!.proof_exec === "executed_pass" &&
      failed.reason !== "" && !/proof executed and PASSED/i.test(failed.reason));
  };
  const unanswered = standing.unmet.length === 0 ? ["the FAIL names no readable criterion"]
    : standing.unmet.filter((failed) => !answers(failed)).map((failed) => failed.claim);
  if (unanswered.length === 0) return undefined;
  const failRun = standing.runId ?? "unknown";
  return { reason: `PASS of run ${writer.runId} disputes the standing FAIL of run ${failRun} on ${headSha.slice(0, 7)}; ` +
      `${unanswered.length} unmet criteria unanswered`,
    description: `remudero-review: pending — PASS disputes FAIL of run ${failRun}`, ...(standing.runId ? { failRunId: standing.runId } : {}),
    unanswered, standing };
}

/** W1-T14179: the publish path's history read, refusing a disputed PASS. The reproduced-failure rule and the semantic
 *  rule decide first; a plan-only pass has no semantic judgement to dispute. */
function disputeGuardedHistoryReader(read: ReviewStatusHistoryReader, verdict: ReviewVerdict, writer: ReviewWriter,
  judgement: { planOnly?: unknown; reviewerOutcome?: unknown }, onDispute: (dispute: ReviewPassDispute) => void,
  evidence?: Parameters<typeof applyReviewStatusHistoryGuard>[3], presentedFailureIds: readonly string[] = []): ReviewStatusHistoryReader {
  if (judgement.planOnly === true || semanticJudgementRefusal(judgement) !== undefined) return read;
  return async (owner, repo, prUrl, headSha) => {
    const history = await read(owner, repo, prUrl, headSha);
    const reproduction = applyReviewStatusHistoryGuard(verdict, headSha, history, evidence, undefined, presentedFailureIds);
    if (history.kind !== "readable" || reproduction.verdict.state !== "success") return history;
    const addressed = new Set(reproduction.verdict.reproducedFailureIdsAddressed ?? []);
    const answered = new Set(history.failures.filter((failure) => failure.headSha === headSha && addressed.has(failure.id))
      .map((failure) => failure.finding.split(/\r?\n/, 1)[0]!.replace(/^\s*\d+\.\s*/, "").trim()));
    const dispute = passDisputesStandingFailure(verdict, headSha, writer, history, answered);
    if (dispute === undefined) return history;
    onDispute(dispute);
    return { kind: "unreadable", reason: dispute.reason };
  };
}

/** W1-T14179: a disputed PASS posts pending naming both runs, withdraws any arm and raises one escalation. */
async function holdDisputedPass(dispute: ReviewPassDispute, verdict: ReviewVerdict, ctx: {
  owner: string; repo: string; prUrl: string; headSha: string; taskId: string; runId: string; ledgerPath: string;
  catalog?: "public" | "ops"; log: (step: string, extra?: Record<string, unknown>) => void;
  disarm?: (prUrl: string) => DisarmOutcome | void; renewToken?: () => Promise<unknown>;
  publish: (held: ReviewVerdict, description: string, claimLost: () => Promise<string | undefined>) => Promise<{ posted: boolean; claimLost?: string }>;
}): Promise<ReviewVerdict & { verdictWithheld: string }> {
  const held: ReviewVerdict = { ...verdict, state: "pending", summary: dispute.description };
  // W1-T15030: a run that lost its claim disarms nothing, posts nothing and opens no escalation.
  const taker = await reviewClaimLost(ctx.ledgerPath, ctx.runId, ctx.headSha, ctx.prUrl);
  if (taker !== undefined) {
    ctx.log("review.post_refused", { pr_url: ctx.prUrl, head_sha: ctx.headSha, attempted_state: "success", outcome: "disputed_pass_held",
      reason: "claim_lost", taken_over_by_run_id: taker });
    return { ...held, verdictWithheld: "claim_lost" };
  }
  const claimLost = () => reviewClaimLost(ctx.ledgerPath, ctx.runId, ctx.headSha, ctx.prUrl);
  const withdrawn = await withdrawAfterPublication(held, { prUrl: ctx.prUrl, taskId: ctx.taskId, headSha: ctx.headSha,
    ledgerPath: ctx.ledgerPath, log: ctx.log, runId: ctx.runId },
    { disarm: ctx.disarm, claimLost, ...(ctx.renewToken ? { renewToken: ctx.renewToken } : {}) });
  if (withdrawn !== undefined) return { ...held, verdictWithheld: withdrawn };
  const published = await ctx.publish(held, dispute.description, claimLost);
  // W1-T15030: the post re-read the claim under its lock; a run that lost it there opens no escalation.
  if (published.claimLost !== undefined) return { ...held, verdictWithheld: "claim_lost" };
  const ops = ctx.catalog === "ops";
  const issueUrl = await tryEscalateAsync({
    class: "MANUAL", taskId: ctx.taskId, runId: ctx.runId, headSha: ctx.headSha, cause: "review",
    summary: `PR ${ctx.prUrl} has a PASS that disputes a standing FAIL`,
    detail: ops ? "Two reviews disagree on this head; detailed evidence is retained on the host."
      : `${dispute.reason}. Unanswered: ${dispute.unanswered.join("; ")}.`,
    options: [
      { label: "Run a third review", detail: "Run one more semantic review of this head to settle the disagreement." },
      { label: "Decide by hand", detail: "Read both reviews, then post the verdict this head deserves." },
    ],
    recommendation: "Run a third review",
    consequence: "The required review remains pending and the PR cannot merge.",
  }, { issues: renewingIssueGateway(ghIssueGatewayAsync(ctx.owner, ctx.repo), { log: ctx.log, prUrl: ctx.prUrl, headSha: ctx.headSha,
    ...(ctx.renewToken ? { renewToken: ctx.renewToken } : {}) }), ledgerPath: ctx.ledgerPath, runId: ctx.runId });
  ctx.log("review.post_refused", {
    pr_url: ctx.prUrl, head_sha: ctx.headSha, attempted_state: "success", outcome: "disputed_pass_held", reason: dispute.reason,
    pass_run_id: ctx.runId, fail_run_id: dispute.failRunId ?? null, fail_review_input_digest: dispute.standing.inputDigest ?? null,
    unanswered_criteria: ops ? dispute.unanswered.length : dispute.unanswered, pending_posted: published.posted, escalation_issue_url: issueUrl,
  });
  return { ...held, verdictWithheld: dispute.reason };
}

export function failureRecordingPoster(): { post: (o: Parameters<typeof postReviewStatus>[0]) => Promise<void>; failed: () => boolean; published: () => boolean } {
  let threw = false;
  let published = false;
  return {
    post: async (o) => {
      try {
        // W1-T15030: the guarded publisher's postRenewingOnce owns the one renewal and retry; no re-mint runs in here.
        await postReviewStatus(o);
        published = true;
        // W1-T15030: a retry that published clears the failure an earlier attempt recorded.
        threw = false;
      } catch (error) {
        threw = true;
        throw error;
      }
    },
    failed: () => threw,
    published: () => published,
  };
}

/** W1-T12053: the verdict this run's pending step just posted from the outbox, read back from the row that step wrote. */
async function keptVerdictPosted(ledgerPath: string, runId: string, headSha: string): Promise<ReviewRunResult | undefined> {
  // The live rows only, off the event loop: this process wrote the row a moment ago.
  const row = (await readLedgerUnionRecords(dirname(ledgerPath), { selectRotation: () => false, step: ["review.posted"],
    where: (line) => line.run_id === runId && line.head_sha === headSha && line.outbox_run_id !== undefined })).at(-1);
  if (row === undefined) return undefined;
  return { ...row.decision_verdict as ReviewVerdict, headSha, reviewerOutcome: String(row.reviewer_outcome ?? "unrecorded"),
    reviewDecisionDigest: String(row.review_decision_digest), decisionDisposition: "replayed",
    evaluatorProvenance: row.evaluator_provenance as ReviewEvaluatorProvenance | undefined };
}

/** W1-T12053: why a review ends at a kept verdict it has no posted row for. */
const keptVerdictReason = (pending: PostReviewPendingResult): string => pending.outbox === "held"
  ? `a kept verdict is still held: ${pending.reason}` : `a kept verdict was posted, but its row could not be read back: ${pending.reason}`;

async function readReviewHostedJobLog(argv: string[]): Promise<string> {
  const lines: string[] = [];
  await ghLinesAsync(argv, line => {
    // Keep the shared parser's receipts, test locations and failure section marker in order.
    if (line.includes("RMD-TEST-FILE-DIAGNOSTIC ") || line.includes(".test.") || line.includes("✖ failing tests:")) {
      lines.push(line);
    }
  });
  return lines.join("\n");
}

/** W1-T18311: the transient read failures the ledger recorded as `review.hosted_ci.unavailable`. */
const TRANSIENT_HOSTED_READ = /in-process read failed to reach GitHub|HTTP 5\d\d|TLS handshake timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;
/** Retry one idempotent GET; a failure that persists, or is not transient, throws to the caller's recording catch. */
async function retryHostedRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= 3 || !TRANSIENT_HOSTED_READ.test(String(error))) throw error;
      await new Promise(done => setTimeout(done, 500 * attempt));
    }
  }
}

/** W1-T11200: share the fix lane's exact-head, file-receipt reader with the review judge. */
export async function reviewHostedCiFileEvidence(
  args: { owner: string; repo: string; headSha: string; criteria: readonly AcceptanceCriterion[];
    headCheckoutDir?: string; log: (step: string, extra?: Record<string, unknown>) => void },
  read: HostedFixProofReader = (headSha, proofs) => readHostedFixProofResults({
    owner: args.owner, repo: args.repo, headSha, proofs,
  }, { json: argv => retryHostedRead(() => ghJsonAsync(argv)), text: argv => retryHostedRead(() => readReviewHostedJobLog(argv)) }),
): Promise<ReadonlyMap<string, "passed" | "failed"> | undefined> {
  try {
    const files = new Set<string>();
    for (const criterion of visibleCriteria([...args.criteria])) {
      const text = args.headCheckoutDir
        ? resolveProofTestPath(criterion.proof, args.headCheckoutDir, { target: args }).proof : criterion.proof;
      const proof = parseWhitelistedProof(text, args);
      if (proof?.kind !== "test") continue;
      if (!proof.nameFiltered) files.add(proof.label);
      else if (args.headCheckoutDir && proof.runner !== "vitest") {
        const resolution = await resolveNameFilteredCandidatesAsync(args.headCheckoutDir, proof.label);
        if (resolution.status === "resolved") for (const file of resolution.files) files.add(file);
      }
    }
    if (files.size === 0) return undefined;
    const results = await read(args.headSha, [...files].map(file => `unit test: ${file}`));
    const evidence = new Map<string, "passed" | "failed">();
    for (const result of results) {
      if (result.headSha !== args.headSha || !files.has(result.testFile)) continue;
      if (result.result === "fail") evidence.set(result.testFile, "failed");
      else if (!evidence.has(result.testFile)) evidence.set(result.testFile, "passed");
    }
    return evidence.size > 0 ? evidence : undefined;
  } catch (error) {
    args.log("review.hosted_ci.unavailable", { head_sha: args.headSha, reason: String(error) });
    return undefined;
  }
}

// CI's proof-discrimination record is authenticated by the successful workflow job at the exact head.

/** One row per proof phase with the hosted eligibility, comparisons, reuse and audit results. */
export const PROOF_REUSE_SHADOW_STEP = "review.proof_reuse_shadow";

interface HostedProofOutcome { proof: string; head: string; base: string; verdict: string }
interface ProofDiscriminationRecord {
  format?: string; head_sha?: string; base_sha?: string; body_digest?: string; criteria_source?: string;
  executor_digest?: string | null; workflow_digest?: string | null; proof_sandbox?: string; check_sha?: string; too_large?: boolean; proofs?: HostedProofOutcome[];
}
export type ProofDiscriminationRecordRead =
  | { kind: "record"; record: ProofDiscriminationRecord; runId: number; jobId: number }
  | { kind: "ineligible"; reason: string };
interface ProofRecordIo {
  json: (args: string[]) => Promise<unknown>;
  lines: (args: string[], onLine: (line: string) => void) => Promise<void>;
}

const WORKFLOW_PATH: string = PROOF_DISCRIMINATION_WORKFLOW;

/** The record for `headSha`: the latest successful pull_request run of the workflow at that head, its successful
 *  proof-discrimination job, and the one record line in that job's log. Three App-gateway reads. */
export async function readProofDiscriminationRecord(
  target: { owner: string; repo: string; headSha: string },
  io: ProofRecordIo = { json: ghJsonAsync, lines: ghLinesAsync },
): Promise<ProofDiscriminationRecordRead> {
  const repoPath = `repos/${target.owner}/${target.repo}`;
  const workflowFile = WORKFLOW_PATH.slice(WORKFLOW_PATH.lastIndexOf("/") + 1);
  const listed = await io.json(["api", `${repoPath}/actions/workflows/${workflowFile}/runs?head_sha=${target.headSha}&status=success&per_page=20`]) as
    { workflow_runs?: Array<{ id?: unknown; head_sha?: unknown; path?: unknown; conclusion?: unknown; event?: unknown }> } | undefined;
  const runIds = (listed?.workflow_runs ?? []).filter(run => typeof run.id === "number" && run.head_sha === target.headSha &&
    run.conclusion === "success" && run.event === "pull_request" &&
    (run.path === WORKFLOW_PATH || String(run.path).startsWith(`${WORKFLOW_PATH}@`))).map(run => run.id as number);
  if (runIds.length === 0) return { kind: "ineligible", reason: "no successful proof-discrimination run at this head" };
  const runId = Math.max(...runIds);
  const listedJobs = await io.json(["api", `${repoPath}/actions/runs/${runId}/jobs?per_page=50`]) as
    { jobs?: Array<{ id?: unknown; name?: unknown; head_sha?: unknown; conclusion?: unknown; run_id?: unknown }> } | undefined;
  const job = (listedJobs?.jobs ?? []).find(entry => typeof entry.id === "number" && entry.name === PROOF_DISCRIMINATION_JOB &&
    entry.head_sha === target.headSha && entry.conclusion === "success" && entry.run_id === runId);
  if (job === undefined) return { kind: "ineligible", reason: `run ${runId} has no successful ${PROOF_DISCRIMINATION_JOB} job at this head` };
  const jobId = job.id as number;
  const recordLines: string[] = [];
  await io.lines(["api", `${repoPath}/actions/jobs/${jobId}/logs`], line => {
    const text = line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\r$/, "");
    if (text.startsWith(RESULT_MARKER)) recordLines.push(text.slice(RESULT_MARKER.length));
  });
  if (recordLines.length !== 1) {
    return { kind: "ineligible", reason: `job ${jobId} published ${recordLines.length} result records, not one` };
  }
  let record: ProofDiscriminationRecord;
  try {
    record = JSON.parse(recordLines[0]!) as ProofDiscriminationRecord;
  } catch (error) {
    return { kind: "ineligible", reason: `result record unreadable: ${String(error).slice(0, 200)}` };
  }
  if (record?.format !== RESULT_FORMAT) return { kind: "ineligible", reason: `result record format ${String(record?.format)} is not ${RESULT_FORMAT}` };
  return { kind: "record", record, runId, jobId };
}

/** Every path a unified diff names, both sides of a rename or copy included. */
export function diffTouchedPaths(diff: string): string[] {
  const paths = new Set<string>();
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      paths.add(header[1]!);
      paths.add(header[2]!);
      continue;
    }
    const moved = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (moved) paths.add(moved[1]!);
  }
  return [...paths];
}

/** check-proof's verdict names as the host's proof outcomes; an unmapped verdict never agrees. */
const HOSTED_VERDICT_AS_HOST: Readonly<Record<string, CriterionVerdict["proof_exec"]>> = {
  pass: "executed_pass", fail: "executed_fail", executed_stale: "executed_stale",
};

async function trackedPathsAsync(dir: string): Promise<string[]> {
  return (await hostWorktreeGitAsync(dir, ["ls-files", "-z"], { maxBuffer: 1 << 26 })).split("\0").filter(Boolean);
}

/** Whether main, as this checkout last fetched it, holds `sha`. Any other answer, an unknown commit included, is no. */
async function isCommitOnMain(dir: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return false;
  try {
    await hostWorktreeGitAsync(dir, ["merge-base", "--is-ancestor", sha, "origin/main"]);
    return true;
  } catch (error) {
    return false; // exit 1: not on main; exit 128: a commit this checkout lacks. Both leave the proofs to the host.
  }
}

interface ProofReuseShadowInput {
  prUrl: string; headSha: string; diff: string; body: string | undefined; criteria: readonly AcceptanceCriterion[];
  headCheckoutDir: string; hostCriteria: readonly Pick<CriterionVerdict, "proof" | "proof_exec">[]; hostProofMs: number;
  listTracked?: (dir: string) => Promise<string[]>;
  isOnMain?: (dir: string, sha: string) => Promise<boolean>;
}

type ProofReuseInput = Omit<ProofReuseShadowInput, "hostCriteria" | "hostProofMs">;
type ProofReuseComparison = { eligible: false; reason: string; hosted_run_id?: number; hosted_job_id?: number } |
  { eligible: true; record: ProofDiscriminationRecord; hosted_run_id: number; hosted_job_id: number; hosted_check_sha?: string };

export async function proofReuseShadowRow(read: ProofDiscriminationRecordRead, input: ProofReuseShadowInput): Promise<Record<string, unknown>> {
  try {
    return await proofReuseLogRow(await compareProofReuse(read, input), input);
  } catch (error) {
    return proofReuseLogRow({ eligible: false, reason: proofReuseComparisonError(error) }, input);
  }
}

function proofReuseComparisonError(error: unknown): string {
  return `shadow comparison failed: ${String((error as Error)?.message ?? error).slice(0, 300)}`;
}

async function compareProofReuse(read: ProofDiscriminationRecordRead, input: ProofReuseInput): Promise<ProofReuseComparison> {
  const hosted = read.kind === "record" ? { hosted_run_id: read.runId, hosted_job_id: read.jobId } : {};
  const ineligible = (reason: string) => ({ eligible: false as const, reason, ...hosted });
  if (read.kind === "ineligible") return ineligible(read.reason);
  const record = read.record;
  if (record.head_sha !== input.headSha) return ineligible("result record names another head");
  if (record.too_large === true) return ineligible("record too large");
  if (record.proof_sandbox !== RECORD_SANDBOXED) return ineligible(`hosted proofs ran without the proof sandbox: ${record.proof_sandbox ?? "not recorded"}`);
  if (input.body === undefined) return ineligible("no PR body snapshot to compare");
  if (record.body_digest !== bodyDigest(input.body)) return ineligible("body digest mismatch");
  const hostProofs: string[] = discriminationProofs(input.criteria);
  const hostedProofs = (record.proofs ?? []).map(outcome => outcome.proof);
  if (JSON.stringify([...hostProofs].sort()) !== JSON.stringify([...hostedProofs].sort())) {
    return ineligible(`criteria mismatch: ${hostedProofs.length} hosted proof(s), ${hostProofs.length} at the host`);
  }
  // W1-T18429: main's copy judged this head, so the pull request's own change to the check had no part in the result.
  if (record.check_sha !== undefined && record.check_sha !== record.head_sha) {
    const setup = diffTouchedPaths(input.diff).filter(decidesProofSetup);
    if (setup.length > 0) return ineligible(`diff touches the proof setup: ${setup.slice(0, 5).join(", ")}`);
    if (!await (input.isOnMain ?? isCommitOnMain)(input.headCheckoutDir, record.check_sha)) return ineligible("the check's copy is not a commit of main");
    return { eligible: true, record, hosted_run_id: read.runId, hosted_job_id: read.jobId, hosted_check_sha: record.check_sha };
  }
  let digests: { files: string[]; executor_digest: string; workflow_digest: string | null };
  try {
    const tracked = await (input.listTracked ?? trackedPathsAsync)(input.headCheckoutDir);
    digests = proofDiscriminationDigests(tracked, (path: string) => readFileSync(join(input.headCheckoutDir, path)));
  } catch (error) {
    return ineligible(`executor digest unreadable: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
  }
  const executor = new Set(digests.files);
  const touched = diffTouchedPaths(input.diff).filter(path => executor.has(path) || path === WORKFLOW_PATH || path.startsWith("test/setup/"));
  if (touched.length > 0) return ineligible(`diff touches the executor: ${touched.slice(0, 5).join(", ")}${touched.length > 5 ? ` and ${touched.length - 5} more` : ""}`);
  if (digests.executor_digest !== record.executor_digest) return ineligible("executor digest mismatch");
  if (digests.workflow_digest !== record.workflow_digest) return ineligible("workflow digest mismatch");
  return { eligible: true, record, hosted_run_id: read.runId, hosted_job_id: read.jobId };
}

interface ProofAuditActivity {
  reused: ReadonlySet<string>;
  audited: ReadonlySet<string>;
  share: number;
  savedMs: number;
  unavailable?: string;
}

/** Each archive's matching rows are kept once. A caller without the entire local history must keep its safe default. */
async function proofReuseAgreementHistory(stateDir: string, steps = [PROOF_REUSE_SHADOW_STEP], prUrl?: string) {
  let unread = false;
  const onUnread = () => { unread = true; };
  const holder = steps.length === 1 && steps[0] === PROOF_REUSE_SHADOW_STEP ? "proof-reuse-agreement" : `review-history:${steps[0]}`;
  const rows = await readLedgerUnionRecords(stateDir, { step: steps, rotationLines: ledgerLineDigests(stateDir, { holder, version: "1", steps }),
    onUnreadArchive: onUnread, onUnreadLive: onUnread, onUnreadDirectory: onUnread,
    ...(prUrl === undefined ? {} : { where: (row: Record<string, unknown>) => row.pr_url === prUrl }) });
  // Checked after the read, so an archive moved to cold storage during it counts too.
  if (unread || ledgerColdReach(listedLedgerFiles(stateDir, { readdirSync }).cold, undefined) !== undefined) return undefined;
  return rows;
}

export const readReviewHistory: ReviewerHistoryReader = proofReuseAgreementHistory;

function proofReuseAgreements(rows: readonly Record<string, unknown>[]) {
  // Compaction can put older rows in a newer rotation. Equal timestamps retain their ledger order.
  return rows.filter(row => row.eligible === true)
    .sort((a, b) => String(a.ts ?? "").localeCompare(String(b.ts ?? "")))
    .flatMap(row => Array.isArray(row.proofs)
      ? (row.proofs as ({ agree?: unknown } | null)[]).flatMap(proof => typeof proof?.agree === "boolean" ? [{ agree: proof.agree }] : [])
      : []);
}

async function proofReuseLogRow(comparison: ProofReuseComparison, input: ProofReuseShadowInput, activity?: ProofAuditActivity,
  ledgerPath?: string): Promise<Record<string, unknown>> {
  const row = { pr_url: input.prUrl, head_sha: input.headSha, host_proof_ms: input.hostProofMs,
    reused_proofs: [...(activity?.reused ?? [])], audited_proofs: [...(activity?.audited ?? [])], saved_ms: activity?.savedMs ?? 0 };
  if (!comparison.eligible) return { ...row, ...comparison, would_save_ms: 0 };
  const { record, ...hosted } = comparison;
  const proofs = (record.proofs ?? []).map(outcome => {
    const identity = { proof: outcome.proof, hosted: outcome.verdict, hosted_head: outcome.head, hosted_base: outcome.base };
    if (activity?.reused.has(outcome.proof)) return { ...identity, reused: true, agree: undefined };
    const host = input.hostCriteria.find(criterion => criterion.proof.trim() === outcome.proof)?.proof_exec ?? "not_judged";
    return { ...identity, host, agree: proofConcludedNothing(host as ProofExecOutcome) ? undefined : HOSTED_VERDICT_AS_HOST[outcome.verdict] === host };
  });
  const agreed = proofs.filter(proof => proof.agree).length;
  const history = ledgerPath === undefined ? []
    : proofReuseAgreements(await proofReuseAgreementHistory(dirname(ledgerPath)) ?? []);
  return { ...row, ...hosted, criteria_source: record.criteria_source,
    ...(activity?.reused.size ? {} : { would_save_ms: input.hostProofMs }), audit_share: activity?.share,
    recorded_audit_share: proofReuseAuditShare(history),
    // The flags use the same order as proofs, including repeated proof text.
    proof_reusability: proofs.map(proof => isReusableOutcome(proof.hosted, proof.agree)),
    ...(activity?.unavailable ? { audit_unavailable: activity.unavailable } : {}),
    agreed, disagreed: proofs.filter(proof => proof.agree === false).length,
    no_result: proofs.filter(proof => "host" in proof && proof.agree === undefined).length, proofs };
}

function proofAuditTransaction<T>(path: string, act: (db: DatabaseSync) => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5_000 });
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS epoch (generation INTEGER NOT NULL);
      INSERT INTO epoch SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM epoch);
      CREATE TABLE IF NOT EXISTS samples (head TEXT PRIMARY KEY, agreements INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS agreements (head TEXT, proof TEXT, elapsed_ms REAL NOT NULL, PRIMARY KEY (head, proof));
    `);
    const result = act(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function startProofAudit(path: string, head: string) {
  return proofAuditTransaction(path, db => {
    const { generation } = db.prepare("SELECT generation FROM epoch").get() as { generation: number };
    const totals = db.prepare("SELECT count(*) AS agreements, coalesce(avg(elapsed_ms), 0) AS mean_ms FROM agreements").get() as
      { agreements: number; mean_ms: number };
    db.prepare("INSERT OR IGNORE INTO samples VALUES (?, ?)").run(head, totals.agreements);
    const { agreements } = db.prepare("SELECT agreements FROM samples WHERE head = ?").get(head) as { agreements: number };
    // With zero disagreements since the reset, the Beta(1, agreements + 1) mean is 1/(agreements + 2).
    return { generation, share: 2 / (agreements + 2), meanMs: totals.mean_ms };
  });
}

function settleProofAudit(path: string, generation: number, head: string, agreements: ReadonlyMap<string, number>, disagreement: boolean): boolean {
  return proofAuditTransaction(path, db => {
    if (disagreement) {
      db.exec("UPDATE epoch SET generation = generation + 1; DELETE FROM samples; DELETE FROM agreements;");
      db.prepare("INSERT INTO samples VALUES (?, 0)").run(head);
      return false;
    }
    if (db.prepare("SELECT generation FROM epoch").get()?.generation !== generation) return false;
    const insert = db.prepare("INSERT OR IGNORE INTO agreements VALUES (?, ?, ?)");
    for (const [proof, elapsedMs] of agreements) insert.run(head, proof, elapsedMs);
    return true;
  });
}

function auditSelects(head: string, proof: string, share: number): boolean {
  const draw = createHash("sha256").update(JSON.stringify([head, proof])).digest().readUInt32BE();
  return draw / 2 ** 32 < share;
}

function proofCommandKey(cwd: string, proof: WhitelistedProof): string {
  return JSON.stringify([cwd, proof.command, proof.args]);
}

type PreparedReview = Awaited<ReturnType<typeof preparePromisedReviewDecision>>;

async function prepareHostedProofs(comparison: Extract<ProofReuseComparison, { eligible: true }>, input: ProofReuseInput,
  args: Pick<Parameters<typeof runReview>[1], "owner" | "repo" | "ledgerPath" | "baseCheckoutDir" | "baseIsCheckout" | "baseIsGrepTree" | "log">) {
  const hostedOutcomes = new Map<string, Array<NonNullable<typeof comparison.record.proofs>[number]>>();
  for (const outcome of comparison.record.proofs ?? []) {
    const proof = outcome.proof.trim();
    hostedOutcomes.set(proof, [...(hostedOutcomes.get(proof) ?? []), outcome]);
  }
  const passes = new Map<string, NonNullable<typeof comparison.record.proofs>[number]>(
    [...hostedOutcomes].filter(([, outcomes]) => outcomes.length > 0 && outcomes.every(outcome => outcome.verdict === "pass"))
      .map(([proof, outcomes]) => [proof, outcomes[0]!] as const));
  if (passes.size === 0) return undefined;
  const repository = `${args.owner}/${args.repo}`.toLowerCase();
  const path = join(dirname(args.ledgerPath), "review-proof-audit", createHash("sha256").update(repository).digest("hex") + ".sqlite");
  const target = { owner: args.owner, repo: args.repo };
  const head = input.headCheckoutDir, base = args.baseCheckoutDir;
  const baseMatches = base === undefined || args.baseIsCheckout === true &&
    (await hostWorktreeGitAsync(base, ["rev-parse", "HEAD"])).trim() === comparison.record.base_sha ||
    args.baseIsGrepTree === true && (await hostWorktreeGitAsync(head, ["merge-base", "origin/main", "HEAD"])).trim() === comparison.record.base_sha;
  const byCommand = new Map<string, string>();
  const shared = new Set<string>();
  for (const criterion of input.criteria) {
    const proof = criterion.proof.trim();
    const resolved = resolveProofTestPath(proof, head, { target });
    const command = parseWhitelistedProof(resolved.proof, target);
    if (!command) continue;
    const keys = [proofCommandKey(head, command)];
    if (base !== undefined) {
      const atBase = resolved.note === undefined ? command :
        parseWhitelistedProof(resolveProofTestPath(proof, base, { target }).proof, target) ?? command;
      keys.push(proofCommandKey(base, atBase));
    }
    for (const key of keys) {
      const previous = byCommand.get(key);
      if (previous !== undefined && previous !== proof) { shared.add(previous); shared.add(proof); }
      byCommand.set(key, proof);
    }
  }
  const snapshot = startProofAudit(path, input.headSha);
  const reuse = new Set([...passes].filter(([proof, outcome]) => !shared.has(proof) && baseMatches &&
    (base === undefined || ["fail", "no-match", "ABSENT", "COULD NOT LINK"].includes(outcome.base)) &&
    !auditSelects(input.headSha, proof, snapshot.share)).map(([proof]) => proof));
  const elapsed = new Map<string, number>(), inconclusive = new Set<string>(), audited = new Set<string>(), reused = new Set<string>();
  const reported = new Set<string>();
  let auditAll = false;
  let unavailable: string | undefined;
  let withinFoldReuses = 0;
  const host = memoizeAsyncProofExecutor(async (proof, cwd) => {
    const name = byCommand.get(proofCommandKey(cwd, proof));
    if (name === undefined || !passes.has(name) || shared.has(name)) return execWhitelistedProofAsync(proof, cwd);
    const started = performance.now();
    audited.add(name);
    try {
      return await execWhitelistedProofAsync(proof, cwd);
    } finally {
      elapsed.set(name, (elapsed.get(name) ?? 0) + (performance.now() - started));
    }
  });
  const execute = async (proof: WhitelistedProof, cwd: string) => {
    const name = byCommand.get(proofCommandKey(cwd, proof));
    if (auditAll || name === undefined || !reuse.has(name)) return host(proof, cwd);
    reused.add(name);
    return cwd === head ? "pass" as const : "no-match" as const;
  };
  const disagreements = (result: ReviewVerdict) => {
    const byProof = new Map<string, CriterionVerdict>();
    for (const criterion of result.criteria) {
      const proof = criterion.proof.trim();
      if (!audited.has(proof)) continue;
      // W1-T18403: a run that ended without a result contradicts nothing and confirms nothing. The criterion stays
      // unproven, and the shadow row names it, but it neither resets the audit share nor counts as an agreement.
      if (proofConcludedNothing(criterion.proof_exec)) inconclusive.add(proof);
      else if (criterion.proof_exec !== "executed_pass" && !reported.has(proof)) {
        byProof.set(proof, criterion);
      }
    }
    return [...byProof.values()];
  };
  const record = (unmatched: CriterionVerdict[]) => {
    for (const { proof, proof_exec } of unmatched) {
      reported.add(proof.trim());
      args.log("proof_reuse.disagreement", { pr_url: input.prUrl, pr_number: reviewPrNumber(input.prUrl), head_sha: input.headSha, proof: proof.trim(),
        hosted: "pass", host: proof_exec, hosted_run_id: comparison.hosted_run_id, hosted_job_id: comparison.hosted_job_id });
    }
  };
  const settle = (unmatched: CriterionVerdict[]) => {
    try {
      const agreements = new Map([...elapsed].filter(([proof]) => !inconclusive.has(proof)));
      return settleProofAudit(path, snapshot.generation, input.headSha, agreements, unmatched.length > 0);
    } catch (error) {
      const reason = String(error);
      unavailable = reason;
      return false;
    }
  };
  return {
    // A reset invalidates earlier hosted receipts and forces the next decision through the audit.
    receipt: reuse.size === 0 && snapshot.generation === 0 ? undefined :
      [snapshot.generation, comparison.hosted_run_id, comparison.hosted_job_id, [...reuse]],
    executions: host.observations,
    // The skipped calls have no current timings. Estimate from the measured head/base host work in this epoch.
    activity: (): ProofAuditActivity => ({ reused, audited, share: auditAll ? 1 : snapshot.share,
      savedMs: Math.round(snapshot.meanMs * reused.size), unavailable }),
    judge: async (judge: PreparedReview["judge"], evidence: Parameters<PreparedReview["judge"]>[0]) => {
      const judgeWithAudit = () => judge({ ...evidence, asyncExecProof: execute });
      let result = await judgeWithAudit();
      const unmatched = disagreements(result);
      if ((!auditAll || unmatched.length > 0) && !settle(unmatched)) {
        auditAll = true;
        if (reused.size > 0) {
          reused.clear();
          result = await judgeWithAudit();
          if (unmatched.length === 0) {
            const newlyUnmatched = disagreements(result);
            if (newlyUnmatched.length > 0) settle(newlyUnmatched);
          }
        }
      }
      record(disagreements(result));
      withinFoldReuses += result.proofReuses ?? 0;
      const marker = `reused hosted proof PASS (run ${comparison.hosted_run_id}, job ${comparison.hosted_job_id})`;
      return { ...result, proofUniqueRuns: host.uniqueRuns(), proofReuses: withinFoldReuses + host.reuses(),
        criteria: result.criteria.map(c => reused.has(c.proof.trim()) && c.proof_exec === "executed_pass" ? { ...c,
          reason: c.reason.replace("proof executed and PASSED on the PR head", marker)
            .replace("also re-run against the PR's merge-base and did NOT pass there", "hosted proof did not pass at the PR's merge-base") } : c) };
    },
  };
}

/** W1-T17193: the pending a run whose review ended with no verdict posts over its own claim. It opens as a claim does, so
 *  the sweep reads whose status it is, proves that run ended and re-admits the head. `why` is for a public task only. */
export const noReviewRunningDescription = (runId: string, why?: string): string =>
  `pending (owned by run ${runId}) — no review running${why === undefined ? "; re-review due" : `: ${why}`}`;

/** The public status text of an ops task's verdict: its reasons stay on the host. */
const opsVerdictDescription = (state: string, codeSha: string | undefined): string => {
  const description = `remudero-review: ${state} — detailed evidence retained on host`;
  return codeSha ? reviewDescriptionWithCodeProvenance(description, codeSha) : description;
};

// Project at the final write: status guards may replace a description with a private failure reason.
export function catalogReviewPoster(catalog: "public" | "ops" | undefined, post: typeof postReviewStatus, codeSha?: string): typeof postReviewStatus {
  return catalog !== "ops" ? post : async options => {
    // W1-T14902: a task hold keeps a public-safe description naming the hold, so an ops task's PR says why it waits.
    const held = options.state === "pending" ? publicTaskHoldDescription(options.description) : undefined;
    // W1-T17193: the redaction below names no claim, so the sweep read an ended review as an unknown owner's and waited.
    const ended = options.state === "pending" ? reviewLiveStatusWriterRun(options.description) : undefined;
    if (ended !== undefined && options.description?.startsWith(noReviewRunningDescription(ended, ""))) {
      await post({ ...options, description: noReviewRunningDescription(ended) });
      return;
    }
    const description = held ?? opsVerdictDescription(options.state, undefined);
    const owner = options.state === "pending" ? reviewStatusOwnerRun(options.description) : undefined;
    await post({ ...options, description: owner !== undefined ? reviewPendingDescriptionWithOwner(description, owner)
      : codeSha ? reviewDescriptionWithCodeProvenance(description, codeSha) : description });
  };
}

/** W1-T14581: the ops-task review comment. Publication permits only acceptance text (W1-T12207), so each visible
 *  claim carries its verdict mark — PASS, FAIL, or UNDETERMINED for a proof that reached no conclusion — and no reason,
 *  proof output, path or measurement. A reader of the PR can see WHICH claim failed. W1-T14859: a FAIL mark is followed
 *  by one nested line, its public reason built only from fixed category strings ({@link opsPublicUnmetReason}). */
export function opsReviewCommentBody(state: string, acceptance: readonly AcceptanceCriterion[],
  criteria: ReadonlyArray<Pick<CriterionVerdict, "claim" | "met" | "proof_exec"> &
    Partial<Pick<CriterionVerdict, "floorMet" | "downgrade_class" | "proof_skip" | "reviewerUnmet">>>): string {
  const marks = visibleCriteria([...acceptance]).map(criterion => {
    const index = acceptance.indexOf(criterion);
    const judged = criteria[index]?.claim === criterion.claim ? criteria[index] : criteria.find(c => c.claim === criterion.claim);
    const mark = judged === undefined || !judged.met && proofConcludedNothing(judged.proof_exec) ? "UNDETERMINED"
      : judged.met ? "PASS" : "FAIL";
    return mark === "FAIL" ? `- ${mark}: ${criterion.claim}\n  - ${opsPublicUnmetReason(judged!)}` : `- ${mark}: ${criterion.claim}`;
  });
  return `**remudero-review=${state}** — detailed evidence retained on host\n\n${marks.join("\n")}`;
}

/** W1-T14581: the host-side review record of one reviewed head of an ops-catalog task — the full criterion reasons
 *  and every reviewer finding (mechanism, remedy, anchor) its PR may not show. Console's PR view and the fix lane
 *  read it through the `review_record_path` its `review.posted` row carries. Holdout criteria (W1-T166) and their
 *  findings never enter it: the fix lane is worker-readable. */
export interface OpsReviewRecord {
  version: 1;
  task_id: string;
  pr_url: string;
  head_sha: string;
  state: string;
  review_decision_digest: string;
  criteria: Array<{ index: number; claim: string; met: boolean; proof_exec: string; proof: string; reason: string;
    proof_failure_output?: string;
    /** W1-T15100: a failed sandbox start check's stderr, exit code or signal, and each bind source's state. */
    sandbox_start_failure?: { stderr: string; exit_code: number | null; signal: string | null; bind_sources: Array<{ path: string; existed: boolean }> } }>;
  reasons: string[];
  findings: Array<{ criterion_index: number; category: string; severity: string; mechanism: string; remedy: string | null;
    anchor: FindingCapture["findings"][number]["anchor"] }>;
}

export function opsReviewRecord(input: { taskId: string; prUrl: string; headSha: string; state: string; decisionDigest: string;
  criteria: readonly CriterionVerdict[]; reasons: readonly string[]; findings: FindingCapture["findings"] }): OpsReviewRecord {
  return {
    version: 1, task_id: input.taskId, pr_url: input.prUrl, head_sha: input.headSha, state: input.state,
    review_decision_digest: input.decisionDigest,
    criteria: input.criteria.flatMap((c, i) => c.holdout ? [] : [{ index: i + 1, claim: c.claim, met: c.met,
      proof_exec: c.proof_exec, proof: c.proof, reason: c.reason,
      ...(c.proofFailureOutput !== undefined ? { proof_failure_output: c.proofFailureOutput } : {}),
      ...(c.sandboxStartFailure !== undefined ? { sandbox_start_failure: { stderr: c.sandboxStartFailure.stderr,
        exit_code: c.sandboxStartFailure.exitCode ?? null, signal: c.sandboxStartFailure.signal ?? null,
        bind_sources: c.sandboxStartFailure.bindSources.map((b) => ({ path: b.path, existed: b.existed })) } } : {}) }]),
    reasons: [...input.reasons],
    findings: input.findings.filter(f => input.criteria[f.criterion - 1]?.holdout !== true).map(f => ({
      criterion_index: f.criterion, category: f.category, severity: f.severity, mechanism: f.mechanism, remedy: f.remedy,
      anchor: f.anchor })),
  };
}

/** W1-T15077: the private page of a failed or capped ops-task review: each criterion's reason, and each finding's
 *  file:line, mechanism, remedy and status. It lands only in the plan destination, never on the public PR. */
export function opsReviewFindingsMarkdown(record: OpsReviewRecord): string {
  const one = (text: string | null): string => (text ?? "none").replace(/\s+/g, " ").trim();
  return [`# Review of ${record.pr_url} at ${record.head_sha}`, "", `Task: ${record.task_id}. State: ${record.state}.`, "",
    "## Criteria", ...record.criteria.map(c => `- ${c.index}. ${c.met ? "PASS" : "FAIL"} (${c.proof_exec}): ${one(c.claim)}\n` +
      `  reason: ${one(c.reason)}`), "", "## Findings",
    ...(record.findings.length === 0 ? ["- none"] : record.findings.map(f => `- ${f.anchor.path}:${f.anchor.line} ` +
      `(criterion ${f.criterion_index}, ${f.severity} ${f.category}, ${f.anchor.status})\n` +
      `  mechanism: ${one(f.mechanism)}\n  remedy: ${one(f.remedy)}`)),
    ...(record.reasons.length === 0 ? [] : ["", "## Reasons", ...record.reasons.map(r => `- ${one(r)}`)]), ""].join("\n");
}

/** W1-T15077: a failed or capped ops-task verdict lands its findings in remudero-ops. A refused landing changes no
 *  status: its cause is ledgered as review.record_write_failed beside the host record, and nothing else. */
/** W1-T15491: files one review's follow-ups; see {@link fileReviewFollowUps}. */
export type ReviewFollowUpFiler = (input: ReviewFollowUpFilingInput) => Promise<ReviewFollowUpFilingResult>;

/** W1-T15491: the live filer, into this checkout's plan/feedback through the landing queue beside the ledger's state
 *  dir. Under test (deriveLedgerActor() === "test") it is `null`, so a test that injects no filer files nothing. */
export function defaultReviewFollowUpFiler(ledgerPath: string): ReviewFollowUpFiler | null {
  if (deriveLedgerActor() === "test") return null;
  const ports = liveReviewFollowUpFilingPorts(repoRoot, dirname(dirname(ledgerPath)));
  return (input) => fileReviewFollowUps(input, ports);
}

/** W1-T15995: why an ops-catalog task's follow-ups would not stay private on this host, or undefined when they would.
 *  It asks the landing sweep's own rule (sweepWithPlanDestination, queuedRecordHome), so the two cannot disagree:
 *  feedback routes to the destination only while it is named, takes the feedback kind and has a checkout, and an
 *  entry the public checkout or its origin/main already holds keeps landing there. */
export async function opsFollowUpsWithheldReason(stateDir: string, publicRoot: string, entryIds: readonly string[]): Promise<string | undefined> {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome === "off") return "the plan destination is off, so queued feedback lands in the public repository";
  if (destination.outcome === "unreadable" || !planDestinationCheckoutPresent(destination.checkoutDir)) {
    return "the plan destination could not be determined, so where the feedback would land is unknown";
  }
  if (!destination.kinds.includes("feedback")) {
    return "the plan destination does not take the feedback kind, so queued feedback lands in the public repository";
  }
  for (const id of entryIds) {
    if (await queuedRecordHome(publicRoot, destination.checkoutDir, feedbackEntryRepoPath(id), true) === "public") {
      return "an entry for this pull request is already held by the public repository, so an update would land there";
    }
  }
  return undefined;
}

/** W1-T15491: runs after the status and comment post, so it can change no verdict. A review without follow-ups, or
 *  without a pull request number, files nothing; a failure is one row, never thrown. */
export async function fileFollowUpsAfterPost(filer: ReviewFollowUpFiler | null, input: Omit<ReviewFollowUpFilingInput, "prNumber"> & {
  prNumber: number | undefined;
  /** W1-T15995: an ops-catalog task's follow-ups file only where `opsWithheld` finds a private destination. */
  catalog?: "public" | "ops";
  opsWithheld?: (entryIds: readonly string[]) => Promise<string | undefined>;
}, log: (step: string, extra?: Record<string, unknown>) => void): Promise<void> {
  const { prNumber, catalog, opsWithheld, ...filing } = input;
  if (filer === null || input.followUps.length === 0 || prNumber === undefined) return;
  if (catalog === "ops") {
    const ids = [...new Set(input.followUps.map((f) => reviewFollowUpEntryId(input.owner, input.repo, prNumber, f.criterion)))];
    let withheld: string | undefined;
    try {
      withheld = opsWithheld === undefined ? "no private plan destination check was given" : await opsWithheld(ids);
    } catch (error) {
      // A check that cannot answer withholds: the follow-ups stay private, and the reason carries the error.
      withheld = `the plan destination check failed (${String((error as Error)?.message ?? error)})`;
    }
    if (withheld !== undefined) {
      log(REVIEW_FOLLOW_UP_FILING_FAILED_STEP, { pr_number: prNumber, head_sha: input.headSha, follow_ups: input.followUps.length,
        withheld: true, reason: `withheld: ${withheld}; an ops-catalog task's follow-ups stay in their private review.follow_up_finding rows` });
      return;
    }
  }
  try {
    const result = await filer({ ...filing, prNumber });
    log(REVIEW_FOLLOW_UP_FILED_STEP, { pr_number: prNumber, head_sha: input.headSha, ...result });
  } catch (error) {
    log(REVIEW_FOLLOW_UP_FILING_FAILED_STEP, { pr_number: prNumber, head_sha: input.headSha, follow_ups: input.followUps.length,
      reason: "the follow-ups stay in their review.follow_up_finding rows and the comment; the verdict is already posted",
      error: String((error as Error)?.message ?? error) });
  }
}

/** W1-T15992: the live inline-note calls over `gh api`. Under test (deriveLedgerActor() === "test") it is `null`, so a test that injects no ports posts nothing. */
export function defaultReviewNotePorts(owner: string, repo: string, prNumber: number): InlineNotePorts | null {
  if (deriveLedgerActor() === "test") return null;
  return liveInlineNotePorts(owner, repo, prNumber, ghMirrorApi((args) => ghJsonAsync(args)));
}

/** W1-T15992 (Craig's 2026-12-03 ruling, R2): after the post, a review's notes (verified, changed-line, low or medium
 *  REVIEW_FINDING records) reach the author as inline comments on the PR. An ops-catalog task's review text stays off
 *  the public PR (W1-T12207), so its notes are never posted or filed: they stay in the private review.finding rows this
 *  review already wrote, and one row says so. Runs after the status and comment post, so it changes no verdict; a
 *  failure is one row, never thrown. */
export async function deliverReviewNotesAfterPost(input: {
  catalog: "public" | "ops" | undefined; prNumber: number | undefined; owner: string; repo: string; headSha: string;
  notes: ReturnType<typeof reviewNoteFindings>; ports: InlineNotePorts | null | undefined;
}, log: (step: string, extra?: Record<string, unknown>) => void): Promise<void> {
  const { prNumber, notes } = input;
  if (notes.length === 0 || prNumber === undefined) return;
  if (input.catalog === "ops") {
    log(REVIEW_NOTES_DELIVERED_STEP, { pr_number: prNumber, head_sha: input.headSha, where: "private-findings",
      notes: notes.length, reason: "an ops-catalog task's review text stays off the public PR; its notes stay in its review.finding rows" });
    return;
  }
  try {
    const ports = input.ports === undefined ? defaultReviewNotePorts(input.owner, input.repo, prNumber) : input.ports;
    if (ports === null) return;
    const result = await postInlineNotes(input.headSha, notes, ports);
    log(REVIEW_NOTES_DELIVERED_STEP, { pr_number: prNumber, head_sha: input.headSha, where: "inline", notes: notes.length, ...result });
  } catch (error) {
    log(REVIEW_NOTES_FAILED_STEP, { pr_number: prNumber, head_sha: input.headSha, where: "inline", notes: notes.length,
      reason: "the notes stay in their review findings rows; the verdict is already posted",
      error: String((error as Error)?.message ?? error) });
  }
}

/** W1-T15992: one row per delivered set of review notes, and one per failed delivery. */
export const REVIEW_NOTES_DELIVERED_STEP = "review.notes_delivered";
export const REVIEW_NOTES_FAILED_STEP = "review.notes_failed";

/** W1-T15491: one row per filing pass, and one per failed pass. */
export const REVIEW_FOLLOW_UP_FILED_STEP = "review.follow_up_filed";
export const REVIEW_FOLLOW_UP_FILING_FAILED_STEP = "review.follow_up_filing_failed";

/** W1-T18309: undefined when the destination's origin/main holds exactly this page, else why that was not shown. A
 *  re-review that renders a landed page again leaves the landing nothing to push, which is not a failed write. */
async function destinationPageUnproven(stateDir: string, relPath: string, content: string): Promise<string | undefined> {
  const named = planDestinationRepository(stateDir);
  if (named.outcome !== "named") return "no private plan destination is named";
  try {
    const held = await hostWorktreeGitAsync(named.checkoutDir, ["cat-file", "blob", `origin/main:${relPath}`], { maxBuffer: 64 * 1024 * 1024 });
    return held === content ? undefined : "its main holds a different page";
  } catch (error) {
    // Unread is not held: the refusal is recorded, carrying why.
    return `its main could not be read (${String((error as Error)?.message ?? error).trim()})`;
  }
}

export async function publishOpsReviewFindings(stateDir: string, record: OpsReviewRecord,
  target: { prNumber: number | undefined; capped: boolean }, log: (step: string, extra?: Record<string, unknown>) => void,
  land: typeof landReviewFindingsAsync = landReviewFindingsAsync, say?: (line: string) => void): Promise<"landed" | "queued" | "refused" | "not_failed"> {
  if (record.state !== "failure" && !target.capped) return "not_failed";
  const refuse = (reason: string): "refused" => {
    log("review.record_write_failed", { pr_number: target.prNumber ?? null, head_sha: record.head_sha, destination: "plan_destination", reason });
    return "refused";
  };
  if (target.prNumber === undefined) return refuse("the review names no pull request number");
  const content = opsReviewFindingsMarkdown(record);
  const landed = await land(stateDir, { prNumber: target.prNumber, headSha: record.head_sha, content }).catch((error: unknown): LandFeedbackResult => ({ landed: false, files: [], error: String(error) }));
  const expectedPath = reviewFindingsRelPath(target.prNumber, record.head_sha);
  const pathRefusal = landed.refused?.find(refusal => refusal.path === expectedPath);
  if (pathRefusal !== undefined) return refuse(pathRefusal.reason);
  if (landed.queued?.includes(expectedPath)) {
    say?.(`remudero-review: findings for ${record.head_sha.slice(0, 7)} wait for the daemon's next private landing`);
    return "queued";
  }
  if (!landed.landed) {
    if (landed.error !== undefined) return refuse(landed.error);
    const unproven = await destinationPageUnproven(stateDir, expectedPath, content);
    if (unproven !== undefined) return refuse(`the findings landing produced no pull request, and ${unproven}`);
  }
  say?.(`remudero-review: findings for ${record.head_sha.slice(0, 7)} landed privately${landed.prUrl ? ` (${landed.prUrl})` : ""}`);
  return "landed";
}

const SAFE_SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** W1-T14581: where a head's record lives under the state dir — one file per repo, PR and head; `undefined` when a segment could escape the record tree. */
export function opsReviewRecordPath(stateDir: string, target: { owner: string; repo: string; prNumber: number | string | undefined; headSha: string }): string | undefined {
  const pr = String(target.prNumber);
  if (!SAFE_SEGMENT.test(target.owner) || !SAFE_SEGMENT.test(target.repo) || !/^[1-9]\d{0,9}$/.test(pr) ||
      !/^[a-f0-9]{7,64}$/.test(target.headSha)) return undefined;
  return join(stateDir, "review-records", target.owner, target.repo, `pr-${pr}`, `${target.headSha}.json`);
}

/** W1-T14581: write a head's record atomically. A failure is returned, never thrown: the verdict is already decided,
 *  and the caller ledgers why the row carries no record path. */
export function writeOpsReviewRecord(stateDir: string, target: Parameters<typeof opsReviewRecordPath>[1], record: OpsReviewRecord):
  { path: string } | { error: string } {
  const path = opsReviewRecordPath(stateDir, target);
  if (path === undefined) return { error: "review record target has an unsafe path segment" };
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(temp, path);
    return { path };
  } catch (error) {
    return { error: String((error as Error)?.message ?? error) };
  }
}

export type OpsReviewRecordRead = { status: "found"; record: OpsReviewRecord } | { status: "absent" } | { status: "unreadable"; reason: string };

/** W1-T14581: the fix lane's and Console's read of a head's record. Absent (no record was linked, or its file is gone)
 *  and unreadable (a record exists but cannot be trusted) are different answers: only the second is a defect. */
export function readOpsReviewRecord(path: string, read: (path: string) => string = p => readFileSync(p, "utf8")): OpsReviewRecordRead {
  let text: string;
  try {
    text = read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "absent" };
    return { status: "unreadable", reason: String((error as Error)?.message ?? error) };
  }
  try {
    const record = JSON.parse(text) as Partial<OpsReviewRecord>;
    if (record?.version !== 1 || typeof record.pr_url !== "string" || typeof record.head_sha !== "string" ||
        !Array.isArray(record.criteria) || !Array.isArray(record.findings) || !Array.isArray(record.reasons)) {
      return { status: "unreadable", reason: "review record has an unknown shape" };
    }
    return { status: "found", record: record as OpsReviewRecord };
  } catch (error) {
    return { status: "unreadable", reason: String((error as Error)?.message ?? error) };
  }
}

/** W1-T14581: the record the NEWEST `review.posted` row for this PR head links. A newer row without a link (a public
 *  review, or a record that failed to write) answers absent: an older head's or older verdict's record never stands
 *  in for the current one. */
export function opsReviewRecordForHead(rows: ReadonlyArray<Record<string, unknown>>, prUrl: string, headSha: string,
  read?: (path: string) => string): OpsReviewRecordRead {
  const posted = rows.filter(row => row.step === "review.posted" && row.pr_url === prUrl && row.head_sha === headSha).at(-1);
  if (typeof posted?.review_record_path !== "string") return { status: "absent" };
  const found = readOpsReviewRecord(posted.review_record_path, read);
  return found.status === "found" && (found.record.pr_url !== prUrl || found.record.head_sha !== headSha)
    ? { status: "unreadable", reason: "review record names another pull request head" } : found;
}

/** W1-T14146: what the reviewer's assignment receipt records of the reviewed work — the class of the PR's plan task,
 *  `deriveTaskClass` of its files as its implement run records it — and nothing when the review has no plan task
 *  (untasked, or its task unresolved at head), so the receipt names no class rather than the default one. */
export function reviewedTaskWork(task: { files?: string[] }, setup: Pick<ReviewReplayInput, "untasked" | "head_task_resolved">): { taskClass?: string } {
  return setup.untasked || !setup.head_task_resolved ? {} : { taskClass: deriveTaskClass({ files: task.files }) };
}

/** W1-T15782: the pull request and head a `review.reviewer` row is about; 1,403 of 1,500 rows on 2026-12-02 named neither. */
export function reviewerRowIdentity(prUrl: string, headSha: string): { pr_url: string; pr_number?: number; head_sha: string } {
  const prNumber = reviewPrNumber(prUrl);
  return { pr_url: prUrl, ...(prNumber === undefined ? {} : { pr_number: prNumber }), head_sha: headSha };
}

/** W1-T14974: the gate's CanonicalTaskScope as the merge-base read answers it. */
export type OpsMergeBaseScope = { outcome: "found"; files: readonly string[] | undefined } | { outcome: "absent" | "unreadable" };

/** W1-T14974: the gate's merge-base ops reader with the catalog modules this file links statically. `rmd review` runs
 *  from the run-task bundle under plain node, where the gate's own runtime load of those .ts modules finds no loader. */
export function readOpsScopeForReview(taskId: string, mergeBase: string, root: string, stateDir: string,
  api: OpsCatalogApi | undefined): Promise<OpsMergeBaseScope> {
  return readOpsScopeAtMergeBase(taskId, mergeBase, root, stateDir, api,
    { instanceStateDir, planDestinationRepository, findTaskInCatalogs, defaultOpsCatalogApi }) as Promise<OpsMergeBaseScope>;
}

/** W1-T16871: the replay class's refusal for a FAIL {@link unsandboxedProofFailWithheld} keeps off GitHub. */
export const UNSANDBOXED_PROOF_FAIL_REFUSAL = "unsandboxed-proof-fail-off-linux";
/** W1-T16992: the replay class's refusal for a lint-unrun FAIL {@link lintUnrunFailYieldsToStandingVerdict} keeps off GitHub. */
export const LINT_UNRUN_FAIL_YIELDED = "lint-unrun-fail-yielded-to-standing-verdict";

/** W1-T16871: why a review on a non-Linux host withholds `verdict`, or undefined when it publishes as before. Off Linux
 *  a proof runs outside the bwrap sandbox ({@link ReviewVerdict.proofSandboxDegraded}), where a host difference such as
 *  a GNU-only tool can fail it; so a FAIL with any unmet criterion whose proof executed and failed is left to the Linux
 *  review. A PASS, a FAIL over passing or unexecuted proofs, a sandboxed verdict and every Linux verdict are unchanged. */
export function unsandboxedProofFailWithheld(
  verdict: Pick<ReviewVerdict, "state" | "criteria" | "proofSandboxDegraded">, platform: NodeJS.Platform,
): string | undefined {
  if (platform === "linux" || verdict.state !== "failure" || verdict.proofSandboxDegraded === undefined) return undefined;
  const failed = verdict.criteria.filter((criterion) => !criterion.met && criterion.proof_exec === "executed_fail").length;
  if (failed === 0) return undefined;
  return `FAIL not posted from this ${platform} host: ${failed} unmet criterion proof(s) failed outside the proof sandbox; ` +
    "the Linux review judges this head";
}

/** W1-T16992: the newest terminal `remudero-review` status at a head, with the run and input its writer marker names. */
export interface StandingReviewTerminal { state: "success" | "failure"; runId?: string; inputDigest?: string }

/** W1-T16992 — A LINT THAT COULD NOT RUN IS NOT A JUDGEMENT. Site #350 (12-13): a plan run reviewing its own PR could not
 *  start its lint child and posted "lint-plan could not run" 56 s after another run's PASS on the same head and input, and
 *  the PR sat on that FAIL; on #377 the same post hid a real lint FAIL's reason. Why this run withholds `verdict`, or
 *  undefined when it posts as before: only a plan-only FAIL whose every criterion is met and whose own lint did not run
 *  (and was not aborted) yields, and only to another run's terminal verdict on this head and input. With no such
 *  verdict, or one this run cannot read, the FAIL posts: the lint gate stays closed. */
export function lintUnrunFailYieldsToStandingVerdict(
  verdict: Pick<ReviewVerdict, "state" | "planOnly" | "criteria">, planLint: PlanLintOutcome | undefined,
  writer: { runId: string; inputDigest?: string }, standing: StandingReviewTerminal | undefined,
): string | undefined {
  if (!lintUnrunFailMayYield(verdict, planLint) || planLint === undefined || planLint.ran) return undefined;
  if (standing === undefined || standing.runId === undefined || standing.runId === writer.runId) return undefined;
  if (writer.inputDigest === undefined || standing.inputDigest !== writer.inputDigest) return undefined;
  return `FAIL not posted: this run's plan lint could not run (${planLint.reason}); run ${standing.runId}'s ` +
    `${standing.state} on the same head and input stands`;
}

/** W1-T16992: the verdict shape that may yield at all, so no other verdict reads GitHub for it. */
export function lintUnrunFailMayYield(verdict: Pick<ReviewVerdict, "state" | "planOnly" | "criteria">,
  planLint: PlanLintOutcome | undefined): boolean {
  return verdict.state === "failure" && verdict.planOnly && planLint !== undefined && !planLint.ran && planLint.aborted !== true &&
    verdict.criteria.every((criterion) => criterion.met);
}

/** W1-T16992: {@link StandingReviewTerminal} from GitHub; undefined when there is none or any read fails. The writer is
 *  the newest review at the head carrying a writer marker ({@link reviewWriterMarker}). */
export async function readStandingReviewTerminal(owner: string, repo: string, prUrl: string, headSha: string,
  readJson: (args: string[], options: { fresh: true }) => unknown | Promise<unknown> =
    (args, options) => ghJsonAsync(args, undefined, undefined, options)): Promise<StandingReviewTerminal | undefined> {
  try {
    const field = (row: unknown, key: string): unknown => (row as Record<string, unknown> | null)?.[key];
    const statuses = await readReviewHistoryPages(readJson, `repos/${owner}/${repo}/commits/${headSha}/statuses`);
    const terminal = statuses.find((row) => field(row, "context") === REVIEW_CONTEXT && String(field(row, "state")).toLowerCase() !== "pending");
    const state = String(field(terminal, "state") ?? "").toLowerCase();
    if (state !== "success" && state !== "failure") return undefined;
    const number = /\/pull\/([1-9]\d*)\/?$/.exec(prUrl)?.[1];
    if (number === undefined) return undefined;
    const reviews = await readReviewHistoryPages(readJson, `repos/${owner}/${repo}/pulls/${number}/reviews`);
    const marked = reviews.filter((row) => field(row, "commit_id") === headSha && REVIEW_WRITER_MARKER.test(String(field(row, "body") ?? "")))
      .sort((a, b) => String(field(a, "submitted_at") ?? "").localeCompare(String(field(b, "submitted_at") ?? "")));
    const marker = REVIEW_WRITER_MARKER.exec(String(field(marked.at(-1), "body") ?? ""));
    const named = (value: string | undefined): string | undefined => value === undefined || value === "none" ? undefined : value;
    const runId = named(marker?.[1]), inputDigest = named(marker?.[2]);
    return { state, ...(runId ? { runId } : {}), ...(inputDigest ? { inputDigest } : {}) };
  } catch {
    return undefined; // deliberate: an unreadable history yields to nothing, so the FAIL posts as before
  }
}

/** W1-T17779: the scope from the task's own record at the merge base's time, in seven reads. The whole catalog of
 *  that time costs one read for every record amended since. Undefined when the one record cannot settle it. */
async function oneOpsRecordScope(taskId: string, mergeBase: string, root: string, stateDir: string,
  api: OpsCatalogApi | undefined): Promise<OpsMergeBaseScope | undefined> {
  const destination = planDestinationRepository(stateDir);
  if (destination.outcome !== "named") return undefined;
  const until = (await hostWorktreeGitAsync(root, ["show", "-s", "--format=%cI", mergeBase])).trim();
  const record = await readOpsRecordAsOf({ repository: `${destination.owner}/${destination.repo}` }, taskId, until, api ?? defaultOpsCatalogApi());
  if (record.outcome === "found") return { outcome: "found", files: record.task.files };
  return record.outcome === "absent" ? { outcome: "absent" } : undefined;
}

/** W1-T14974: an ops task's files: at the PR merge base, from its one record ({@link oneOpsRecordScope}) or, when that
 *  cannot settle it, through the gate's shared catalog reader ({@link readOpsScopeAtMergeBase}: ops main as of the merge
 *  base's commit time). Any read it cannot make answers `unreadable`, which the caller names as an unenforced scope and
 *  never refuses on. */
export async function opsScopeAtPrMergeBase(taskId: string, headSha: string, headCheckoutDir: string | undefined,
  configRoot: string | undefined, api: OpsCatalogApi | undefined): Promise<OpsMergeBaseScope> {
  if (headCheckoutDir === undefined || configRoot === undefined) return { outcome: "unreadable" };
  return hostWorktreeGitAsync(headCheckoutDir, ["merge-base", "origin/main", headSha])
    .then(async (answer) => {
      const read = [taskId, answer.trim(), headCheckoutDir, join(configRoot, "state"), api] as const;
      return await oneOpsRecordScope(...read) ?? await readOpsScopeForReview(...read);
    })
    .catch(() => /* git and catalog errors can carry private catalog details; unreadable is named by the caller */ ({ outcome: "unreadable" as const }));
}

/** W1-T17470: the paths of this diff outside the record's plain files: whose edit a merged judge admits, read in the
 *  head checkout against its merge base with main. An unread merge base admits nothing and says so. */
async function opsScopeAdmission(files: readonly string[], diffPaths: readonly string[], headSha: string,
  headCheckoutDir: string | undefined, diff: string, criteria: readonly AcceptanceCriterion[]): Promise<{ paths: Set<string>; notes: string[] }> {
  if (headCheckoutDir === undefined || !diffPaths.some((path) => !files.includes(path))) return { paths: new Set(), notes: [] };
  const git = (argv: string[], input?: string) => hostWorktreeGitAsync(headCheckoutDir, argv, { input, maxBuffer: 1 << 26 });
  try {
    const mergeBase = (await git(["merge-base", "origin/main", headSha])).trim();
    // W1-T17883: the placement rule reads the files: that bound this diff, never the current record's; a failed read admits no test.
    const placedTests = reviewPlacementAdmitted(diff, headCheckoutDir, files, criteria);
    return await admittedOutsideScope({ files, diffPaths, mergeBase, headSha, git, placedTests, proofTests: admittedProofTests(diff, criteria) });
  } catch (error) {
    // An unread merge base admits nothing: every path is judged by the plain files: filter, as before W1-T17470.
    return { paths: new Set(), notes: [`scope admission unread: ${String((error as Error)?.message ?? error).slice(0, 200)}`] };
  }
}

/** W1-T14974: the gate's refusal of an ops task's diff against `scope`. Only a found record that declares files judges it. */
function opsScopeRefusal(taskId: string, scope: OpsMergeBaseScope | undefined, diffPaths: readonly string[]): { defect: string; message: string } | undefined {
  return scope?.outcome === "found" && (scope.files?.length ?? 0) > 0 ? gateCanonicalScopeRefusal(taskId, scope, diffPaths, false) : undefined;
}

/** W1-T18401: the record that bounds an ops task's diff. The merge-base record does, unless it refuses a path and the
 *  record as ops main holds it now declares every changed path: then that one does, at once. A branch cannot supply it,
 *  since ops is another repository, and merging main in only to move the merge base's date brought the same record. */
function boundingOpsScope(taskId: string, atMergeBase: OpsMergeBaseScope | undefined, currentFiles: readonly string[] | undefined,
  diffPaths: readonly string[]): { scope: OpsMergeBaseScope | undefined; corrected: string[] } {
  const asFiled = { scope: atMergeBase, corrected: [] };
  if (atMergeBase?.outcome !== "found" || (currentFiles?.length ?? 0) === 0 || opsScopeRefusal(taskId, atMergeBase, diffPaths) === undefined) return asFiled;
  const current: OpsMergeBaseScope = { outcome: "found", files: [...currentFiles!] };
  if (opsScopeRefusal(taskId, current, diffPaths) !== undefined) return asFiled;
  return { scope: current, corrected: diffPaths.filter((path) => opsScopeRefusal(taskId, atMergeBase, [path]) !== undefined) };
}

export async function runReview(host: ReviewCommandHost, args: {
  owner: string;
  repo: string;
  prUrl: string;
  /** W1-T15438 C2: a diff source pinned to the head the review input was hashed over (a record-only review). */
  diffSource?: PrDiffSource;
  onPhase?: (phase: string) => void;
  /** W1-T10269: judge, then stop before any arm, status or comment — the reviewer-health shadow. */
  shadow?: boolean;
  /** W1-T18708: the head a comparison shadow judges after its pull request has moved on, in place of the one GitHub names now. */
  comparedHeadSha?: string;
  /** W1-T12145: a calibration case review. Its shadow judge never starts, so a case spends nothing outside the pass's idle gate and evaluator cap. */
  calibrationCase?: boolean;
  /** The comparison command's shadow can request the candidate before enablement. */
  economyReplay?: "mount-tier" | "economy-first";
  recordOnly?: boolean;
  planLintRetryHead?: string;
  reviewReplaySetupInput?: ReviewReplayInput;
  /** W1-T9970 test seam: the reviewer's image; `null` is off-container. Default {@link readRuntimeImageSha}. */
  runtimeImageSha?: string | null;
  /** `files` (W1-T322): the task's declared scope — see {@link "../../lib/review.js".ReviewEvidence.taskDeclaredFiles}'s
   *  doc. Every real caller already passes the full plan `Task`, so this widens for free. */
  task: { catalog?: "public" | "ops"; id: string; repo?: string; title?: string; acceptance?: AcceptanceCriterion[]; files?: string[]; risk?: TaskRisk; budget_usd?: number; sourcePath?: string;
    /** W1-T16860: the risk and budget_usd the record itself declares, when `risk`/`budget_usd` carry the defaults the
     *  reviewer runs with. The contract digest hashes these, as the sweep does; absent, it hashes `risk`/`budget_usd`. */
    declaredContract?: { risk?: TaskRisk; budget_usd?: number } } & ReviewTaskNarrativeInput;
  /** W1-T14902 test seam: the named task's `dispatch_hold` reading. Omitted, the guarded poster reads it at main. */
  taskHold?: TaskHoldReading;
  /** Whether the command resolved the acceptance criteria from the task record at this head. */
  criteriaFromTaskRecord?: boolean;
  /** W1-T3704: produce the review.posted reuse pair via a best-effort compare against main.
   * Tests can inject a stub. Undefined means unreadable and forces full review. */
  readReviewReuseFacts?: () => ReviewReuseFacts | undefined;
  /** Shared GitHub status/review history; injected so review tests never contact the network. */
  readReviewStatusHistory?: ReviewStatusHistoryReader;
  /** W1-T16992: the standing terminal verdict a lint-unrun plan-only FAIL yields to; injected so tests never contact the network. */
  readStandingReviewTerminal?: typeof readStandingReviewTerminal;
  /** Creation time from the PR view, when the caller already has it. */
  prCreatedAt?: string;
  report: string;
  /** The implementation worker's complete final report. Kept separate from `report`, which must
   * remain the PR body for body/diff integrity. `judgeReview` reads this only for the strict,
   * criterion-indexed `REFUSED:` channel. */
  implementationReport?: string;
  /** W1-T1100: true for a worker transcript substituted after a failed PR-body fetch.
   * See {@link "../../lib/review.js".ReviewEvidence.reportIsSubstitute}. Absent trusts the report as the PR body. */
  reportIsSubstitute?: boolean;
  /** Actual PR body snapshot used to key retry/backoff and bind published evidence. This stays separate from
   * `report`: several fix modes intentionally review a worker transcript, but that substitute is
   * not a material PR input. When omitted, a non-substitute report remains the body-compatible
   * fallback for existing callers. */
  reviewInputBody?: string;
  /** (2026-08-25) WHY it is a substitute, threaded into `judgeReview`'s evidence so the refusal
   *  can name the never-fetched case instead of asserting a fetch failure that did not happen. */
  reportSubstituteCause?: import("../../lib/review.js").ReportSubstituteCause;
  settingsFile: string;
  config: Config;
  budgetUsd?: number;
  log: (step: string, extra?: Record<string, unknown>) => void;
  say: (msg: string) => void;
  account: (r: WorkerResult) => WorkerResult;
  /** false ⇒ deterministic floor only, no LLM spawn (used by the live proofs). */
  spawnReviewer?: boolean;
  /** Explicit semantic mode must complete before the deterministic floor can publish or arm. */
  requireSemanticReview?: boolean;
  /** W1-T2205: override the SDK query to exercise the reviewer without a live spawn.
   * The default SDK query invokes the guard in {@link SpawnWorkerArgs.queryFn}. See worker.test.ts. */
  reviewerQueryFn?: SpawnWorkerArgs["queryFn"];
  /** W1-T2829: replace the shared provider router to inspect spawn arguments and drive the Codex adapter offline. */
  reviewerSpawnWorker?: typeof spawnWorker;
  /** Providers to avoid when this review is re-admitted after its reviewer was unable to inspect. */
  excludeProviders?: SpawnWorkerArgs["excludeProviders"];
  /** W1-T16623: `excludeProviders` is the cross-lab reviewer preference, which Codex credits may honour. */
  crossLabExclusion?: SpawnWorkerArgs["crossLabExclusion"];
  /** Reuses the parent run's bounded sensor so advisory review workers are visible in the same
   *  task lane instead of disappearing behind the final `review.reviewer` ledger row. */
  workerTelemetry?: WorkerStateSensor;
  /** The (task_type="reviewer" × the under-review task's risk) mount (§9,
   * W1-T63) — MOUNT-GOVERNED, never a hardcoded literal. Only consulted when a
   * reviewer is actually spawned (spawnReviewer!==false && criteria.length>0). */
  reviewerMount?: Mount;
  /** Resolved worker-abandon bound for the advisory reviewer. Production callers that already
   *  resolved the run policy pass it through; the fallback keeps direct review invocations on
   *  the same policy row without inventing a second timeout. */
  reviewerClockBoundMs?: number;
  /** W1-T14872 test seam: how often the reviewer checkout is polled while the judge runs. Default once a minute. */
  reviewerCheckoutPollMs?: number;
  signal?: AbortSignal;
  /** W1-T65/P15: run whitelisted proofs in the PR-head checkout. An absent checkout leaves keyword-only judging. */
  headCheckoutDir?: string;
  /** impl-GE: merge-base blobs for the staleness check — see buildBaseProofDir. */
  baseCheckoutDir?: string;
  /** W1-T460: the paths whose base blob could not be READ — see buildBaseProofDir. */
  baseUnreadablePaths?: ReadonlySet<string>;
  /** R-11: true when `baseCheckoutDir` is a real merge-base worktree — see buildBaseProofDir. */
  baseIsCheckout?: boolean;
  /** A grep-only tree has no git metadata; verify its recorded merge-base through the head checkout. */
  baseIsGrepTree?: boolean;
  /** (W1-T3190) see {@link BaseProofDir.addedTestFiles}. */
  addedTestFiles?: ReadonlySet<string>;
  /** W1-T233: failed materialization's named cause in the capped description and review.posted
   * degraded_reason/degraded_reason_class. Absent when materialization was never attempted. */
  materializationFailure?: MaterializationFailure;
  /** W1-T11162: how long the caller's head and base trees took, for a plan-only review's phase row. */
  materializeMs?: number;
  /** impl-BF: inject withdrawal so tests can observe it directly. Defaults to {@link disarmAutoMerge}. */
  disarm?: (prUrl: string) => DisarmOutcome | void;
  /** W1-T15030: renews this run's GitHub token before it publishes, and after a 401. Default {@link renewReviewPublisherToken}. */
  renewToken?: (opts?: { force?: boolean }) => Promise<ReviewTokenRenewal>;
  /** Head ref of the PR under review — used ONLY to exclude `dependabot/` heads from the
   *  post-verdict arm, which the dep-review lane owns. Absent ⇒ not a dependabot PR. */
  headRefName?: string;
  /** W1-T14195: the verified-or-refused mover removal this head is, when it is mover-shaped and carries no criteria. */
  moverRemoval?: MoverRemovalVerdict;
  /** W1-T13817: core's checkout when the PR is a satellite's; its origin holds W1 reservations the satellite's lacks. */
  reservationHomeDir?: string;
  /** Injectable arm (impl-BG), awaited (W1-T9549). Default: the awaited {@link armAutoMergeDetailedAsync}. */
  arm?: (prUrl: string, taskId: string) => ArmOutcome | Promise<ArmOutcome>;
  /** W1-T15077: lands a failed ops-task review's findings privately. Default {@link landReviewFindingsAsync}. */
  landReviewFindings?: typeof landReviewFindingsAsync;
  /** W1-T15491: files the posted review's follow-up findings as feedback entries. Default {@link defaultReviewFollowUpFiler}; `null` files nothing. */
  fileReviewFollowUps?: ReviewFollowUpFiler | null;
  /** W1-T15992: the GitHub calls that post review notes inline; `null` posts none. Omitted takes the live calls. */
  reviewNotePorts?: InlineNotePorts | null;
  /** W1-T13698: the repository's instance mode. Absent ⇒ read from the instance registry (unknown ⇒ live). */
  repoMode?: "shadow" | "live";
  /** W1-T178: {@link applyVerdictStability} reads the last verdict for semantic downgrades on an
   * unchanged head with a passing floor. W1-T228: {@link postReviewStatusGuarded} reads prior
   * evidence here and takes its per-task lock in the sibling review-status-locks directory. */
  ledgerPath: string;
  /** W1-T228: attribute review.post_refused to this run via {@link postReviewStatusGuarded}. */
  runId: string;
  /** W1-T16615: the sweep's attempt id for this review, under which the daemon holds this head for it. */
  reviewAttemptId?: string;
  /** W1-T359: default {@link judgeRubric} is deterministic and ordinarily completes without throwing. An injected judge lets a test reach the advisory catch. */
  judgeRubricFn?: typeof judgeRubric;
  /** W1-T15804 test seam: this run's own claim post. Default {@link postReviewPending}, the only value any production caller reaches. */
  postReviewPendingFn?: typeof postReviewPending;
  /** W1-T4423: the plan-only lint seam; absent runs the real {@link lintPlanForReview}. */
  lintPlanForReviewFn?: ReviewCommandHost["lintPlanForReview"];
  planLintCodeRoot?: string;
  /** W1-T322: open task IDs. Undefined makes SHIPS-UNWIRED markers ineligible. See {@link "../../lib/review.js".ReviewEvidence.openTaskIds}. */
  openTaskIds?: ReadonlySet<string>;
  /** Freshly observes the module graph that will publish this run's terminal verdict. Production
   * call sites supply it immediately before posting; test-only direct calls retain their existing
   * isolated status-poster contract. */
  reviewerCodeFreshness?: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>;
  /** W1-T12227: the path that admitted this review, named on `review.refused_after_finished_review`. */
  admission?: ReviewAdmission;
  /** W1-T15559 test seam: the poster that retires this run's superseded pending. Default {@link postReviewStatus}. */
  retireSupersededReview?: PostReviewStatusGuardedOpts["retireOnSubjectChange"];
  /** W1-T17032 test seam: the GitHub reads and the post that give a withheld review's claim back. Default: live GitHub. */
  releaseWithheldClaim?: ReleaseReviewClaimIo;
  /** W1-T15439: a decision another host judged (`--record-only`). This run posts it in place of its own proofs and
   *  reviewer, after the same claims, stability and history guards, and only for the recorded head and reviewer code. */
  recordedDecision?: ReviewDecisionRecord;
  /** W1-T15439 test seam: the paths changed between the recording host's reviewer code and this host's. Default: git. */
  recordedCodeChangedPaths?: (from: string, to: string) => Promise<readonly string[] | undefined>;
  /** W1-T16871 test seam: the platform this review runs on. Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** W1-T14974: the ops catalog api the merge-base scope read takes. Omitted, the shared reader's default api. */
  opsCatalogApi?: OpsCatalogApi;
  /** W1-T18401: `task` is the record this command just read from ops main, not a kept snapshot or a run's older copy. */
  opsRecordIsCurrent?: boolean;
}): Promise<ReviewRunResult> {
  // W1-T15030: the run is held live in this process for its whole claimed span, whichever caller runs it (reviewCommand,
  // runTask, the fix lane), so the orphan judge never reads a running review's silence as a dead owner.
  const releaseLive = holdReviewRunLive(args.runId);
  try {
    return await countingProofWaits(claimedReviewSpan);
  } finally {
    releaseLive();
  }
  async function claimedReviewSpan(): Promise<ReviewRunResult> {
  const phases: Record<string, number> = { started: systemClock.now() };
  // W1-T16875: each awaited step from the claim to the decision claim writes one row as it starts, so a review that stops
  // making progress names the step it sits in (#22209 sat 3 h 28 min with no row after its pending claim).
  const markDecisionStep = (name: string): void => {
    log(REVIEW_DECISION_STEP, { head_sha: headSha, decision_step: name, since_start_ms: systemClock.now() - phases.started! });
  };
  // W1-T11149: the phase reaches the CPU bound (setup, proofs) or the provider bound (judge, posting), in process or as a child.
  let planPhase = false;
  // W1-T14872: set once this run holds the head's claim; each phase change, and streamed judge output, beats it.
  let heartbeat: ((phase: string) => boolean) | undefined;
  const reportPhase = (phase: string): void => {
    heartbeat?.(phase);
    // Preserve the exact head in each subsequent phase, including across a detached review.
    (args.onPhase ?? reportReviewPhase)(planPhase ? "plan-only:" + headSha + ":" + phase : phase);
  };
  reportPhase("setup");
  const { attributeWorkerStreamEvent, ledgeredNonDispatchSpawn, lintPlanForReview, readHeadShaRest, reviewPostedDescription } = host;
  const { owner, repo, prUrl, task, report, log: writeRow, say } = args;
  const laneSignal = currentReviewSignal();
  const signal = args.signal && laneSignal ? AbortSignal.any([args.signal, laneSignal]) : args.signal ?? laneSignal;
  const headSha = args.shadow && args.comparedHeadSha !== undefined ? args.comparedHeadSha : await readHeadShaRest(prUrl);
  // W1-T15782: every review.reviewer row this review writes names its pull request and head, whichever site writes it;
  // the duration-tail stop's row was the one the per-site spreads missed (32 of 887 rows, 2026-12-03..05).
  const log: typeof writeRow = (step, extra) =>
    writeRow(step, step === "review.reviewer" ? { ...reviewerRowIdentity(prUrl, headSha), ...extra } : extra);
  const recorded = args.recordedDecision;
  let replayInput: ReviewReplayInput = args.reviewReplaySetupInput ?? {
    stage: "setup", plan_only: false, required_semantic: args.requireSemanticReview === true,
    criteria_count: task.acceptance?.length ?? 0, risk_present: task.risk !== undefined,
    budget_present: task.budget_usd !== undefined, untasked: false, head_task_resolved: true,
    own_task_record_missing: false, reviewer_outcome: "not_attempted", verdict_lines: [],
  };
  let replayReviewerCodeSha: string | undefined;
  const recordReplay = (decision: ReviewOutcomeDecision): void => {
    if (args.shadow) return;
    const sha = replayReviewerCodeSha ?? reviewerHealthRowFields("review.posted", undefined).reviewer_code_sha;
    log("review.replay_input", reviewReplayLedgerFields(replayInput, decision, {
      pr_url: prUrl, head_sha: headSha, reviewer_code_sha: typeof sha === "string" ? sha : null,
    }));
  };
  const narrative = reviewTaskNarrative(task);
  if (narrative === undefined) {
    const reason = "head-task-narrative-unavailable";
    replayInput = { ...replayInput, stage: "setup", setup_unavailable: true };
    recordReplay(classifyReviewOutcome(replayInput));
    log("review.reviewer.skipped", { reason, head_sha: headSha, pr_url: prUrl });
    return {
      state: "failure", criteria: [], testTheater: false,
      summary: "review stood down: task design or amendment is unavailable",
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: "not_attempted_task_narrative_unavailable", verdictWithheld: reason,
    };
  }
  // A substituted worker transcript is not a material PR input. Production fix-rung callers supply the independently fetched body. Without either body snapshot, leave
  // this input eligible for retry and withhold terminal publication.
  const inputBody = args.reviewInputBody ?? (args.reportIsSubstitute ? undefined : report);
  const inputDigest = inputBody === undefined ? undefined : reviewInputDigest(headSha, inputBody);
  // W1-T15005: daemon task reviews call runReview directly, without reviewCommand's claim hook, and their pending claim names this process's pid, which the sweep sharing
  // this process cannot judge. Hold the exact head from before that claim until every return or throw from this attempt has settled. Holds are counted, so the hold an
  // enclosing reviewCommand already took on this head stays in place for its own outer finally.
  const releaseHeadClaim = args.shadow ? undefined : holdReviewOfHead({ prUrl, headSha }, { ledgerPath: args.ledgerPath, runId: args.runId });
  // W1-T15804: set once THIS run's own claim posted, so a throw after it ends the claim with a row (never before a claim).
  let ownClaimPosted = false;
  try {
  // W1-T913 (fb-1784901239119-1be356, #707): post pending before review setup so GitHub shows
  // active review. postReviewPending uses the guarded post. A closed lifecycle stops early.
  let prCreatedAt = args.prCreatedAt;
  // W1-T14916: a review in a retired daemon's scope (its drain lock released) claims nothing and records no withheld
  // attempt; the successor reviews this head. The stand-down settles any claim this run already posted.
  const retiredStandDown = (retiredBy: string): ReviewRunResult => {
    const reason = `retired: ${retiredBy}`;
    log("review.stood_down", { context: REVIEW_CONTEXT, state: "pending", head_sha: headSha, pr_url: prUrl, reason });
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${reason}`);
    reportPhase("posted");
    return {
      state: "pending", criteria: [], testTheater: false, summary: "review stood down: this daemon retired",
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: "not_attempted_retired", verdictWithheld: reason,
    };
  };
  const retiredBeforeClaim = workerSpawnRetiredBy();
  if (retiredBeforeClaim !== undefined) return retiredStandDown(retiredBeforeClaim);
  // W1-T15439: a recorded decision judged another head; this run claims nothing and posts nothing for it.
  const recordRefusal = recorded === undefined ? undefined : recordedDecisionRefusal(recorded, { owner, repo, prUrl, headSha });
  if (recordRefusal !== undefined) {
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, reason: recordRefusal, recorded_head_sha: recorded!.head_sha,
      recorded_host: recorded!.recorded_host });
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${recordRefusal}`);
    reportPhase("posted");
    return {
      state: "pending", criteria: [], testTheater: false, summary: recordRefusal,
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: recorded!.reviewer_outcome, verdictWithheld: recordRefusal,
    };
  }
  let keptVerdict: PostReviewPendingResult | undefined;
  if (!args.shadow) try {
    const pending = await (args.postReviewPendingFn ?? postReviewPending)({
      owner,
      repo,
      sha: headSha,
      taskId: task.id,
      runId: args.runId,
      ledgerPath: args.ledgerPath,
      signal,
      prUrl,
      reviewInputDigest: inputDigest,
      reviewEngineRevision: REVIEW_ENGINE_REVISION,
      fetchLifecycle: async () => {
        const lifecycle = await fetchPrLifecycleAsync(prUrl);
        prCreatedAt ??= lifecycle.createdAt;
        return lifecycle;
      },
    });
    ownClaimPosted = pending.posted === true;
    if (pending.outbox !== undefined) keptVerdict = pending;
    // W1-T14872: this run holds the claim when it posted it, or when its own reviewCommand already had (a same-run no-op).
    // W1-T18807: it also beats under the claim of the daemon that started it. reviewCommand has stood down for another reviewer's.
    if (pending.posted || pending.heldByRun !== undefined) {
      // Each beat is one review.heartbeat row naming this run, its pull request, its head and the phase.
      heartbeat = reviewHeartbeat(({ step: _step, ...fields }) => log("review.heartbeat", fields), () => systemClock.now(),
        { runId: args.runId, headSha, prNumber: reviewPrNumber(prUrl) });
      heartbeat("claimed");
    }
    if (!pending.posted && pending.lifecycle !== undefined) {
      const reason = `pr_${pending.lifecycle}`;
      replayInput = { ...replayInput, publication_refusal: "pr-lifecycle-stood-down" };
      recordReplay(classifyReviewOutcome(replayInput));
      log("review.stood_down", { reason, head_sha: headSha, pr_url: prUrl });
      return {
        state: "failure", criteria: [], testTheater: false,
        summary: `review stood down: PR already ${pending.lifecycle}`,
        floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
        headSha, reviewerOutcome: `not_attempted_${reason}`, verdictWithheld: reason,
      };
    }
  } catch (e) {
    // An aborted lane posted no pending (postReviewPending refused it) and is not thrown here: the proof phase, the reviewer start and the plan lint each read the same
    // signal, and the first of them returns the lane-aborted result (W1-T13151 keeps its review.lane_aborted row; W1-T16176 starts no proof or reviewer).
    log("review.pending_post.error", { error: String((e as Error)?.message ?? e) });
  }
  // W1-T12053: the pending step posted a kept verdict, or its post failed again. Either way no second reviewer starts.
  if (keptVerdict !== undefined) {
    const kept = keptVerdict.outbox === "posted" ? await keptVerdictPosted(args.ledgerPath, args.runId, headSha) : undefined;
    if (kept !== undefined) {
      reportPhase("posted");
      say(`remudero-review=${kept.state} for ${headSha.slice(0, 7)} — ${keptVerdict.reason}`);
      return kept;
    }
    const reason = keptVerdictReason(keptVerdict);
    log("review.stood_down", { context: REVIEW_CONTEXT, state: "pending", head_sha: headSha, pr_url: prUrl, reason });
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${reason}`);
    return {
      state: "pending", criteria: [], testTheater: false, summary: `review stood down: ${reason}`,
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: "not_attempted_verdict_kept", verdictWithheld: reason,
    };
  }
  const readStatusHistory = args.readReviewStatusHistory ?? readSharedReviewStatusHistory;
  if (!args.shadow) markDecisionStep("status-history");
  const initialStatusHistory: ReviewStatusHistory = args.shadow
    ? { kind: "readable", failures: [] }
    : await readStatusHistory(owner, repo, prUrl, headSha);
  if (initialStatusHistory.kind === "unreadable") {
    const reason = `pending: ${initialStatusHistory.reason}`;
    log("review.stood_down", { context: REVIEW_CONTEXT, state: "pending", head_sha: headSha, pr_url: prUrl, reason });
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${reason}`);
    reportPhase("posted");
    return {
      state: "pending", criteria: [], testTheater: false, summary: "review stood down: shared status history unreadable",
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: "not_attempted_status_history_unreadable", verdictWithheld: reason,
    };
  }
  // Source-text compatibility for the pre-existing W1-T913 ordering proof: execFileSync("gh", ["pr", "diff", prUrl]) W1-T3093: `gh pr diff` is refused above 300 files;
  // only that size case falls back to a local comparison.
  markDecisionStep("pr-diff");
  phases.diffStart = systemClock.now();
  const diffOutcome = await fetchPrDiff(prUrl, headSha, args.diffSource ?? prDiffSourceAsync(repoRoot));
  phases.diff = systemClock.now();
  if (diffOutcome.kind === "refused") {
    replayInput = { ...replayInput, publication_refusal: "diff-unreadable" };
    recordReplay(classifyReviewOutcome(replayInput));
    // The pending status remains unsatisfied. Record a named refusal and return a withheld
    // result so both the CLI and sweep can retry or escalate without losing this attempt.
    log("review.diff_unreadable", { pr_url: prUrl, head_sha: headSha, reason: diffOutcome.reason });
    log("review.stood_down", { pr_url: prUrl, head_sha: headSha, reason: diffOutcome.reason });
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${diffOutcome.reason}`);
    return {
      state: "failure", criteria: [], testTheater: false,
      summary: `review stood down: ${diffOutcome.reason}`,
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: "not_attempted_diff_unreadable", verdictWithheld: diffOutcome.reason,
    };
  }
  if (diffOutcome.source === "local") log("review.diff_local_fallback", { pr_url: prUrl, head_sha: headSha });
  const diff = diffOutcome.diff;
  // W1-T12419: one shadow triage request about THIS pull request, started before the reviewer spawns and
  // never awaited. The review neither waits for nor reads it; its decision.answered row is the whole record.
  if (!args.shadow && host.triagePullRequest) {
    void host.triagePullRequest(args.config, { prUrl, headSha, title: task.title ?? task.id, diff }).catch((error: unknown) => {
      process.stderr.write(`review triage unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }
  // W1-T16022: an advisory first-CI risk score for this head, recorded beside the triage. Shadow only: nothing reads it.
  if (!args.shadow) {
    void ciRiskRowForHead({ prUrl, headSha, headRefName: args.headRefName, checkoutDir: args.headCheckoutDir }, host.readCiRiskDiff)
      .then((row) => log(CI_RISK_SCORED_STEP, row));
  }
  const scopeContext = reviewScopeContext(diff, task.files, reviewPlacementAdmitted(diff, args.headCheckoutDir, task.files, task.acceptance ?? []));
  // W1-T14974: the hosted gate bounds a public task's diff by its files: but cannot read the ops catalog, and this lane can. An ops-catalog task's diff takes the gate's
  // own refusal, on the same path list and plan-only rule, against the ops record AT THE PR MERGE BASE read through the gate's shared catalog reader. W1-T18401: a later
  // correction counts only when the record on ops main now declares every changed path (boundingOpsScope). Only a declared scope and a readable path list are judged; an
  // unread or absent record is named as an unenforced scope, never a refusal of its own (invariant public-scope-unchanged).
  const decisionStep = <T>(name: string, work: () => Promise<T>): Promise<T> => { markDecisionStep(name); return work(); };
  const diffPaths = changedFilesInDiff(diff);
  const opsScopeAtMergeBase = task.catalog !== "ops" || diffPaths.length === 0 || isPlanOnlyDiff(diffPaths) ? undefined
    : await decisionStep("ops-scope", () => opsScopeAtPrMergeBase(task.id, headSha, args.headCheckoutDir, args.config?.root, args.opsCatalogApi));
  // A record filed after the PR's merge base (a hand-built task, cut before its filing merged) has no merge-base scope to judge, yet this review already judges the
  // record it read from ops main: that record's files: bound the diff. An unreadable read stays unenforced.
  const absentAtMergeBase = opsScopeAtMergeBase?.outcome === "absent" && (task.files?.length ?? 0) > 0;
  const { scope: opsScope, corrected } = absentAtMergeBase ? { scope: { outcome: "found" as const, files: task.files }, corrected: [] }
    : boundingOpsScope(task.id, opsScopeAtMergeBase, args.opsRecordIsCurrent === true ? task.files : undefined, diffPaths);
  if (corrected.length > 0) say(`rmd review: ${task.id} its diff is bounded by the corrected record on ops main, which now declares ${corrected.join(", ")}`);
  if (absentAtMergeBase) say(`rmd review: ${task.id} ops record absent at the merge base: its diff is bounded by the record this review judges`);
  if (opsScope !== undefined && opsScope.outcome !== "found") say(`rmd review: ${task.id} scope unenforced: ops record ${opsScope.outcome} at the merge base`);
  // W1-T17470: a path outside the plain files: leaves the check only when a merged judge admits its edit; each note says why.
  const scopeAdmission = opsScope?.outcome === "found" && (opsScope.files?.length ?? 0) > 0
    ? await decisionStep("ops-scope-admission", () => opsScopeAdmission(opsScope.files!, diffPaths, headSha, args.headCheckoutDir, diff, task.acceptance ?? [])) : undefined;
  for (const note of scopeAdmission?.notes ?? []) say(`rmd review: ${task.id} ${note}`);
  const admittedPaths: ReadonlySet<string> = scopeAdmission?.paths ?? new Set();
  const judgedPaths = diffPaths.filter((path) => !admittedPaths.has(path));
  const canonicalScopeRefusal = judgedPaths.length === 0 ? undefined : opsScopeRefusal(task.id, opsScope, judgedPaths);
  const criteria = task.acceptance ?? [];
  const taskIdEvidence = await decisionStep("task-id-evidence", () => reviewTaskIdEvidenceAsync(diff, args.headRefName, args.headCheckoutDir,
    args.reservationHomeDir && args.headCheckoutDir ? satelliteReservationRead(args.headCheckoutDir, args.reservationHomeDir) : undefined));
  const ownership = taskIdEvidence.ownership;
  const proofReuseInput = args.headCheckoutDir !== undefined && discriminationProofs(criteria).length > 0
    ? { prUrl, headSha, diff, body: inputBody, criteria, headCheckoutDir: args.headCheckoutDir }
    : undefined;
  const proofReuseRead = proofReuseInput === undefined ? undefined : readProofDiscriminationRecord({ owner, repo, headSha })
    .catch((error: unknown): ProofDiscriminationRecordRead =>
      ({ kind: "ineligible", reason: `record unreadable: ${String((error as Error)?.message ?? error).slice(0, 300)}` }));
  markDecisionStep("prepare-decision");
  const syntheticRecord = task.id.startsWith(SYNTHETIC_TASK_ID_PREFIX) ? readSyntheticRecord(dirname(args.ledgerPath), task.id) : undefined;
  const preparedDecision = await preparePromisedReviewDecision({
    input: { headSha, diff, report, implementationReport: args.implementationReport, body: inputBody, acceptance: criteria, declaredFiles: task.files, ownership, moverRemoval: args.moverRemoval,
      sharedReviewHistory: initialStatusHistory.kind === "readable" ? {
        failureIds: initialStatusHistory.failures.filter((finding) => finding.headSha === headSha).map((finding) => finding.id),
        revision: initialStatusHistory.revision,
      } : undefined, ...narrative },
    // W1-T16881: a review with no lane store (a feedback landing) bounds its prior-verdict archive scan by this lifetime.
    headCheckoutDir: args.headCheckoutDir, task, ledgerPath: args.ledgerPath, prUrl, prCreatedAt,
    ...(syntheticRecord?.state === "found" ? { synthetic: syntheticRecord.record } : {}),
    runId: args.runId, onStep: markDecisionStep,
  });
  const comparison = proofReuseRead === undefined ? undefined :
    await decisionStep("proof-reuse-compare", async () => compareProofReuse(await proofReuseRead, proofReuseInput!)).catch(error =>
      ({ eligible: false as const, reason: proofReuseComparisonError(error) }));
  let proofAuditUnavailable: string | undefined;
  const hostedProofs = comparison?.eligible !== true || args.calibrationCase ? undefined :
    await decisionStep("hosted-proofs", () => prepareHostedProofs(comparison, proofReuseInput!, args)).catch(error => {
      const reason = String(error);
      proofAuditUnavailable = reason;
      return undefined;
    });
  if (hostedProofs !== undefined) {
    const hostJudge = preparedDecision.judge;
    Object.assign(preparedDecision, { judge: (evidence: Parameters<PreparedReview["judge"]>[0]) =>
      hostedProofs.judge(hostJudge, evidence) });
  }
  // W1-T15439: a recorded decision's verdict is the binding one; its proofs ran where it was judged, so this host's judge returns it unchanged and runs no proof.
  if (recorded !== undefined) Object.assign(preparedDecision, { judge: async () => structuredClone(recorded.verdict) });
  const proofExecutions = hostedProofs?.executions ?? preparedDecision.proofExecutions;
  // W1-T9970: read once per review; a reviewer-image re-review of this head is its own decision.
  const runtimeImageSha = args.runtimeImageSha === undefined ? readRuntimeImageSha() : args.runtimeImageSha ?? undefined;
  const requeues = runtimeImageSha === undefined ? [] : (await decisionStep("requeue-read", () => readLedgerUnionRawLinesAsync(dirname(args.ledgerPath),
    { maxRotations: 0, step: REVIEW_REQUEUED_STEP, keep: (line) => line.includes(headSha) }))).rawLines.flatMap((line) => {
    try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; /* deliberate: a torn line requests nothing */ }
  });
  let decisionDigest = reviewerImageDecisionDigest(requiredSemanticDecisionDigest(preparedDecision.decisionDigest,
    args.requireSemanticReview === true), { headSha, runtimeImageSha, requeues });
  if (hostedProofs?.receipt !== undefined) decisionDigest = hostedProofDecisionDigest(decisionDigest, hostedProofs.receipt);
  decisionDigest = opsScopeDecisionDigest(decisionDigest, opsScope);
  let planLintRetry: Parameters<typeof claimReviewDecision>[0]["planLintRetry"];
  let retryReuseFacts: ReviewReuseFacts | undefined;
  if (args.planLintRetryHead !== undefined && !args.shadow) {
    try {
      if (args.planLintRetryHead !== headSha) throw new Error("requested head differs from the PR head");
      const readView = async () => {
        const view = await ghJsonAsync(["api", `repos/${owner}/${repo}/pulls/${reviewPrNumber(prUrl)}`]) as { head?: { sha?: string }; base?: { ref?: string } };
        const liveHead = view.head?.sha;
        const baseRef = view.base?.ref;
        if (typeof liveHead !== "string" || liveHead.length === 0 || typeof baseRef !== "string" || baseRef.length === 0) {
          throw new Error("retry head or base branch is unreadable");
        }
        return { headSha: liveHead, baseRef };
      };
      const readRetryReuseFacts = async (baseRef: string, head: string) => {
        const compare = await ghJsonAsync(compareRestArgs(owner, repo, baseRef, head));
        return tryFetchReviewReuseFacts(owner, repo, baseRef, head, () => compare);
      };
      const captured = await readView();
      if (captured.headSha !== headSha) throw new Error("PR head moved while capturing the retry");
      retryReuseFacts = await (args.readReviewReuseFacts ?? (() => readRetryReuseFacts(captured.baseRef, headSha)))();
      if (!retryReuseFacts) throw new Error("retry merge base is unreadable");
      planLintRetry = {
        attemptId: `review-PR${reviewPrNumber(prUrl)}-${randomUUID()}`,
        runId: args.runId, headSha: args.planLintRetryHead, mergeBaseSha: retryReuseFacts.mergeBaseSha,
        owner, repo, readRequiredContexts: readRequiredStatusCheckContextsAsync,
        observe: async () => {
          const live = await readView();
          const facts = await readRetryReuseFacts(live.baseRef, live.headSha);
          if (!facts) throw new Error("retry merge base is unreadable");
          const required = await readRequiredStatusCheckContextsAsync(owner, repo, encodeURIComponent(live.baseRef));
          const rollup = await rollupForAsync(owner, repo, live.headSha, ghJsonAsync);
          const complete = required.kind === "contexts" && required.contexts.filter(context => context !== REVIEW_CONTEXT)
            .every(context => rollup.some(check => check.name === context || check.context === context));
          return { ...live, mergeBaseSha: facts.mergeBaseSha, checks: {
            headSha: live.headSha, fresh: live.headSha === headSha, complete,
            passing: checksStateFromRollup(rollup, required.kind === "contexts" ? required.contexts : undefined) === "green",
          } };
        },
      };
    } catch (error) {
      // PR coordinates keep this diagnostic out of gatherRuns' PR-credit fallback.
      log("review.plan_lint_retry_not_requested", {
        pr_number: reviewPrNumber(prUrl), owner, repo, head_sha: headSha,
        requested_head_sha: args.planLintRetryHead, reason: String(error),
      });
    }
  }
  // A shadow measures a fresh verdict for the same inputs without joining live adjudication: it owns a claim it never
  // took, so it neither replays nor waits on the live decision and releases nothing.
  const decisionClaim: Awaited<ReturnType<typeof claimReviewDecision>> = args.shadow ? { kind: "owned", release: () => {} } : await decisionStep("decision-claim", () => claimReviewDecision({
    ledgerPath: args.ledgerPath, taskId: task.id, prUrl, digest: decisionDigest, headCheckoutDir: args.headCheckoutDir,
    ...(planLintRetry === undefined ? {} : { planLintRetry }),
  }));
  phases.decision = systemClock.now();
  if (decisionClaim.kind === "replay") {
    const priorVerdict = decisionClaim.terminal.verdict;
    const replayHistory = priorVerdict.state !== "success"
      ? initialStatusHistory : await readStatusHistory(owner, repo, prUrl, headSha);
    const guarded = applyReviewStatusHistoryGuard(priorVerdict, headSha, replayHistory);
    if (guarded.kind === "pending") {
      const reason = `pending: ${guarded.reason}`;
      log("review.stood_down", { context: REVIEW_CONTEXT, state: "pending", head_sha: headSha, pr_url: prUrl, reason });
      say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${reason}`);
      reportPhase("posted");
      return {
        ...guarded.verdict, headSha, verdictWithheld: reason,
        reviewerOutcome: decisionClaim.terminal.reviewerOutcome,
        evaluatorProvenance: decisionClaim.terminal.evaluatorProvenance,
        reviewDecisionDigest: decisionDigest, decisionDisposition: "replayed",
      };
    }
    const replayDigest = guarded.verdict.state !== priorVerdict.state && replayHistory.kind === "readable"
      ? createHash("sha256").update(JSON.stringify({
        kind: "shared-review-history-guard-v1", priorDecisionDigest: decisionDigest, headSha,
        failureIds: replayHistory.failures.filter(finding => finding.headSha === headSha).map(finding => finding.id).sort(),
        historyRevision: replayHistory.revision ?? null,
      })).digest("hex") : decisionDigest;
    return {
      ...guarded.verdict, headSha,
      reviewerOutcome: decisionClaim.terminal.reviewerOutcome,
      evaluatorProvenance: decisionClaim.terminal.evaluatorProvenance,
      reviewDecisionDigest: replayDigest, decisionDisposition: "replayed",
    };
  }
  if (decisionClaim.kind === "in_flight") {
    const held: ReviewVerdict = {
      state: "failure",
      criteria: criteria.map((c) => ({ ...c, met: false, floorMet: false, reason: "identical review decision is already in flight", proof_exec: "not_executable" })),
      testTheater: false, summary: "identical review decision is already in flight",
      floorDegraded: false, capped: true, keywordOnly: true, planOnly: planOnlyDiff(diff),
    };
    log("review.stood_down", {
      context: REVIEW_CONTEXT,
      state: held.state,
      head_sha: headSha,
      pr_url: prUrl,
      review_decision_digest: decisionDigest,
      decision_verdict: held,
      reviewer_outcome: "not_attempted_decision_in_flight",
      ...reviewLedgerReasonFields({ decisionDisposition: "in_flight" }),
    });
    return { ...held, headSha, reviewerOutcome: "not_attempted_decision_in_flight", reviewDecisionDigest: decisionDigest, decisionDisposition: "in_flight" };
  }
  try {

  let priorReviewSnapshot: ReturnType<typeof readLedgerLines> | undefined;
  // ledger-read-intent: live — stability uses the same live rows as the earlier-head prompt.
  const priorReviewRows = () => priorReviewSnapshot ??= readLedgerLines(args.ledgerPath);

  // Advisory semantic layer — a FRESH read-only reviewer (no session inheritance), in a throwaway cwd so it cannot touch the worktree/diff under review.
  let semantic: (boolean | undefined)[] | undefined;
  let semanticClauses: (string | undefined)[] | undefined;
  let reviewerUnable: (string | undefined)[] | undefined;
  // W1-T2472: planOnlyDiff skips the semantic spawn. judgeReview snapshots floorMet before
  // semantic downgrades, so the plan verdict still comes from the floor, lint and plan emitter.
  const planOnlySkip = planOnlyDiff(diff);
  if (planOnlySkip) {
    planPhase = true;
    reportPhase("classified");
  }
  // W1-T13151: the lane's signal aborted (or the lint says its own run was aborted), so this review judged nothing.
  const laneAbortedResult = (phase: "proofs" | "reviewer" | "plan-lint" | "posting", lint?: PlanLintOutcome): ReviewRunResult | undefined => {
    const lintAborted = lint !== undefined && !lint.ran && lint.aborted === true;
    if (signal?.aborted !== true && !lintAborted) return undefined;
    const reason = lintAborted ? lint.reason : args.shadow && typeof signal?.reason === "string" ? signal.reason : "lane signal aborted";
    log(REVIEW_LANE_ABORTED_STEP, {
      pr_number: reviewPrNumber(prUrl), pr_url: prUrl, head_sha: headSha, phase, reason,
      review_decision_digest: decisionDigest, ...(args.shadow ? { shadow: true } : {}),
    });
    say(`remudero-review: lane aborted for ${headSha.slice(0, 7)} (${phase}) — ${reason}; no verdict posted`);
    return {
      state: "pending", criteria: [], testTheater: false,
      summary: `review lane aborted (${phase}): ${reason}; no verdict posted`,
      floorDegraded: false, capped: false, keywordOnly: false, planOnly: planOnlySkip,
      ...(lint === undefined ? {} : { planLint: lint }),
      headSha, reviewerOutcome: `not_judged_lane_aborted_${phase}`, verdictWithheld: `lane aborted: ${reason}`,
      reviewDecisionDigest: decisionDigest,
    };
  };
  // Snapshot the optional mount before entering the async temp-dir callback. Besides making the optional semantic-sweep path type-safe, this keeps the spawn's three
  // controls visibly sourced from the resolved reviewer mount — the mount-wiring ratchet intentionally checks these exact assignments so a future edit cannot smuggle
  // hardcoded model/effort/turn values back in.
  const reviewerSpawnMount = args.reviewerMount === undefined ? undefined : {
    model: args.reviewerMount.model,
    effort: args.reviewerMount.effort,
    maxTurns: args.reviewerMount.maxTurns,
    provider: args.reviewerMount.provider,
  };
  let evaluatorProvenance: ReviewEvaluatorProvenance = {
    provider: null,
    requestedModel: reviewerSpawnMount?.model ?? null,
    servedModel: null,
    effort: reviewerSpawnMount?.effort ?? null,
    sessionId: null,
  };
  // W1-T13868: review.finding rows name why a reviewer's served model is null; the provenance type stays unchanged.
  let reviewerServedModelReason: string | undefined;
  const reviewerDue = recorded === undefined && args.spawnReviewer !== false && reviewerSpawnMount !== undefined &&
    criteria.length > 0 && !planOnlySkip;
  // W1-T17819: every later decision fold shares the one read, and a review whose proofs all pass never starts it.
  let hostedCiFiles: ReturnType<typeof reviewHostedCiFileEvidence> | undefined;
  const readHostedCiFiles = () => hostedCiFiles ??= reviewHostedCiFileEvidence({ owner, repo, headSha, criteria,
    headCheckoutDir: args.headCheckoutDir, log });
  const proofEvidence: Parameters<typeof preparedDecision.judge>[0] = {
    signal,
    readHostedCiFiles,
    diff,
    report,
    headRefName: args.headRefName,
    reservationOwnership: ownership,
    baseTaskIdDeclarations: taskIdEvidence.baseDeclarations,
    implementationReport: args.implementationReport,
    target: { owner, repo },
    filingTaskRepo: task.repo,
    // W1-T1100: threaded straight from this call's own args — see this arg's own doc.
    reportIsSubstitute: args.reportIsSubstitute,
    reportSubstituteCause: args.reportSubstituteCause,
    headCheckoutDir: args.headCheckoutDir,
    baseCheckoutDir: args.baseCheckoutDir,
    baseUnreadablePaths: args.baseUnreadablePaths,
    baseIsCheckout: args.baseIsCheckout,
    addedTestFiles: args.addedTestFiles,
    // W1-T322: advisory-only inputs — see ReviewEvidence's own doc for both fields.
    taskDeclaredFiles: task.files,
    canonicalScopeRefusal,
    criteriaFromTaskRecord: args.criteriaFromTaskRecord,
    openTaskIds: args.openTaskIds,
    moverRemoval: args.moverRemoval,
  };
  // The proofs run here when a reviewer follows, else in the binding judge below; either way the CPU work starts now.
  const onProofAbort = (error: unknown): undefined => {
    if (signal?.aborted === true && error === signal.reason) return undefined;
    throw error;
  };
  reportPhase("proofs");
  const preliminaryStartedAt = systemClock.now();
  const preliminaryProofs = reviewerDue ? await preparedDecision.judge(proofEvidence).catch(onProofAbort) : undefined;
  if (reviewerDue && preliminaryProofs === undefined) return laneAbortedResult("proofs")!;
  // W1-T18397: only records changed and every proof ran and passed. Any other result goes on to the reviewer.
  const recordNotesSkip = preliminaryProofs?.floorState === "success" &&
    preliminaryProofs.criteria.every((criterion) => criterion.proof_exec === "executed_pass") && recordNotesOnlyDiff(diff);
  const attemptReviewer = reviewerDue && !recordNotesSkip;
  const preliminaryProofMs = systemClock.now() - preliminaryStartedAt;
  let economyStartFields: { review_attempt_id: string; start_capability: "economy" } | undefined;
  let reviewerSubtype: string | undefined;
  // W1-T14872: the reviewer checkout disappeared under the judge (watchReviewerCheckout, below).
  let checkoutVanished = false;
  // W1-T14946: the reviewer's last command call, kept for the row that names a checkout the reviewer removed.
  const reviewerLast: { call?: ReviewerCommandCall; checkoutPath?: string } = {};
  let reviewerExit: WorkerResult["exit"];
  let reviewerSpawnFailed = false;
  let reviewerTailStop: { assignment: WorkerSelectionAssignment; bound_ms: number; observed_duration_ms: number;
    prior_tail_stops: number } | undefined;
  // W1-T15439: a recorded decision carries its reviewer's text, so findings and follow-ups are kept on this host.
  let reviewerFindingText: string | undefined = recorded?.reviewer_finding_text ?? undefined;
  if (recorded?.evaluator_provenance) evaluatorProvenance = recorded.evaluator_provenance;
  // W1-T15413: the settled verdict's own lines, when a failing first sample was sampled again.
  let settledVerdictLines: string[] | undefined;
  let settledHistoryEvidence: ReturnType<typeof semanticSample>["historyEvidence"] | undefined;
  let settledRequiresCompleteVerdicts = false;
  // W1-T18547: what earlier reviews found in this same code, and every sample's transcript to read the answers from.
  let earlierFindings: EarlierFinding[] = [];
  const reviewerSamples: { transcript: string; semantic: readonly (boolean | undefined)[] }[] = [];
  let reuseFactsRead = retryReuseFacts;
  const readReuseFacts = async (): Promise<ReviewReuseFacts | undefined> => reuseFactsRead ??= await (args.readReviewReuseFacts ?? (async () => {
    // A failed read is thrown inside tryFetchReviewReuseFacts, which answers undefined: a full review.
    const compare = await ghJsonAsync(compareRestArgs(owner, repo, "main", headSha)).then((read) => () => read, (error: unknown) => () => { throw error; });
    return tryFetchReviewReuseFacts(owner, repo, "main", headSha, compare);
  }))();
  if (planOnlySkip) {
    // The ledger must say WHICH PATH RAN. Without this row a skipped review and a completed one
    // differ only by the ABSENCE of `review.reviewer`, which is not something a query can count.
    log("review.reviewer.skipped", { reason: "plan-only", criteria: criteria.length });
  }
  if (recordNotesSkip) log("review.reviewer.skipped", { reason: "record-notes", criteria: criteria.length });
  if (attemptReviewer) {
    // The proofs are done; the LLM judge waits on its provider, not this host's CPU (the binding judge after it reuses them).
    reportPhase("judge");
    const abortedBeforeReviewer = laneAbortedResult("reviewer");
    if (abortedBeforeReviewer !== undefined) return abortedBeforeReviewer;
    try {
      const reviewerHistory = priorReviewRows();
      const earlierRows = await priorHeadReviewRows(args.ledgerPath, reviewerHistory, task.id, prUrl, { prCreatedAt, signal });
      const priorHeadFindings = priorHeadFindingsFromLedger(earlierRows, task.id, prUrl, headSha);
      earlierFindings = unchangedCodeFindings(earlierRows, { taskId: task.id, prUrl, headSha, criteria,
        ownDiffDigest: earlierDigestToCompare(earlierRows, task.id, prUrl, headSha) ? (await readReuseFacts())?.ownDiffDigest : undefined });
      // W1-T115: withTempDir cleans up after throws too. Leaked rmd-review-* dirs drove the ENOSPC incident.
      await withTempDir("review", async (reviewRoot) => {
        const snapshot = await materializeReviewerSnapshot(reviewRoot, args.headCheckoutDir, headSha, { stateDir: dirname(args.ledgerPath) });
        reviewerLast.checkoutPath = snapshot.cwd;
        log("review.reviewer.materialized", {
          head_sha: headSha,
          node_modules: snapshot.nodeModules,
          node_modules_source: snapshot.dependencySource,
          origin_main: snapshot.originMain,
        });
        const evidencePath = writeMaterializedReviewEvidence(snapshot.cwd, "input", {
          headSha, diff, report, reportIsSubstitute: args.reportIsSubstitute === true,
          ...(args.implementationReport === undefined ? {} : { implementationReport: args.implementationReport }),
        });
        const proofEvidencePath = writeMaterializedReviewEvidence(snapshot.cwd, "proofs", {
          headSha, phase: "pre-semantic", mergeVerdict: false,
          baseProvided: args.baseCheckoutDir !== undefined, baseIsCheckout: args.baseIsCheckout === true,
          executions: proofExecutions().map(({ cwd, ...execution }) => ({ ...execution,
            side: cwd === args.headCheckoutDir ? "head" : cwd === args.baseCheckoutDir ? "base" : "other" })),
          capped: preliminaryProofs!.capped, floorDegraded: preliminaryProofs!.floorDegraded,
          criteria: preliminaryProofs!.criteria.map((criterion, index) => ({ index: index + 1,
            proof: criterion.proof, proof_exec: criterion.proof_exec, floorMet: criterion.floorMet, reason: criterion.reason })),
        });
        // W1-T15816: a config that declares a preview surface gets base/head screenshots of the touched routes, stored
        // beside the review input; any other config yields undefined and the prompt is unchanged. Never throws.
        const visualEvidence = await reviewVisualEvidence({
          diff, config: args.config, outDir: join(snapshot.cwd, ".git", "rmd-review-visual"),
          headCheckoutDir: args.headCheckoutDir, baseCheckoutDir: args.baseCheckoutDir,
        });
        // W1-T19587: the map of this head, beside the build's own; the clone's exclude keeps the checkout clean.
        const codeMapLine = await prepareCodeMapLine(task,
          { stateDir: dirname(args.ledgerPath), worktreePath: snapshot.cwd, repo: `${owner}/${repo}`, lane: "review" }, log);
        const prompt =
          buildReviewPrompt({
            codeMapLine,
            task: { id: task.id, acceptance: criteria, ...narrative },
            prUrl,
            owner,
            repo,
            headSha,
            evidencePath,
            proofEvidencePath,
            ...(visualEvidence === undefined ? {} : { visualEvidence }),
            ...scopeContext,
            priorReproducedFailures: initialStatusHistory.kind === "readable" ? initialStatusHistory.failures : [],
            priorHeadFindings,
            earlierFindingLines: earlierFindingLines(earlierFindings),
          }) +
          "\n" +
          reviewerVerdictContract(criteria.length);
        // W1-T12152: the assignment's prompt revision hashes this template, never the filled prompt above.
        const promptTemplate = reviewPromptTemplate();
        const stopTelemetry = args.workerTelemetry?.startPolling();
        let reviewer: WorkerResult;
        const reviewerClockBoundMs =
          host.reviewerClockBoundMs(args.reviewerClockBoundMs);
        const reviewerClockBound = { clockBound: { boundMs: reviewerClockBoundMs } };
        // PR-21708: each duration-tail stop already withheld at this PR, head and input doubles the tail bound (none is armed
        // once it reaches the clock bound), so a large change's repeat review gets room to finish instead of holding.
        const shadowIncomplete = reviewerShadowStep("review.semantic_incomplete", true);
        const tailHistory = await reviewerTailHistory(args.ledgerPath, reviewerHistory, prUrl,
          reviewerTailHistorySteps(shadowIncomplete, REVIEW_RECORDED_STEP), { prCreatedAt, signal });
        const withheldRows = withheldReviewRows(tailHistory, shadowIncomplete, REVIEW_RECORDED_STEP);
        // A record-only judge's completions and stops train the duration tail like the posting host's own.
        const reviewerTailRecordOnlyNames = { shadowStep: (step: string) => reviewerShadowStep(step, true), receiptStep: REVIEW_RECORDED_STEP };
        const priorTailStops = withheldEvaluatorsForInput({ prUrl, headSha, reviewInputDigest: inputDigest }, withheldRows)
          .attempts.filter((attempt) => attempt.cause === REVIEWER_DURATION_TAIL).length;
        const reviewerSpawn = args.reviewerSpawnWorker ?? ledgeredNonDispatchSpawn("review");
        const capabilities = reviewMounts(repoRoot, resolveInstallRoot(args.config)).capabilities;
        const lowerTier = codexCapabilityBelow(capabilities, reviewerSpawnMount!.model);
        const baseline = resolveClaudeModelAlias(reviewerSpawnMount!.model, capabilities);
        const routingRisk = task.declaredContract === undefined ? task.risk : task.declaredContract.risk;
        const start = args.shadow && !args.recordOnly
          ? { start: args.economyReplay ?? "mount-tier" } as const
          : reviewerStartTier({ taskRisk: routingRisk, ledgerRows: await readReviewerStartRows(args.ledgerPath, baseline, prUrl, readReviewHistory)
            .catch((error: unknown) => {
              say(`Reviewer economy evidence unreadable: ${String(error)}`);
              return [];
            }), prUrl, headSha });
        const tryEconomy = start.start === "economy-first" && lowerTier !== undefined;
        const economyAttemptId = tryEconomy ? args.reviewAttemptId ?? `review-PR${reviewPrNumber(prUrl)}-${randomUUID()}` : undefined;
        // Give the shared router capacity for the measured model only. Its second read uses the original mount and config.
        const readReviewerCodex: NonNullable<NonNullable<SpawnWorkerArgs["providerRouting"]>["readCodex"]> = (config, request) => {
          if (request.codexCapability !== lowerTier || lowerTier === undefined) return readCodexCapacity(config, request);
          const candidates = config.workerProviders?.codexModels?.[lowerTier] ??
            codexCandidatesForCapability(capabilities, lowerTier, request.requestedEffort);
          if (!candidates.includes(REVIEWER_ECONOMY_MODEL)) return Promise.resolve({
            provider: "codex", readable: false, windows: [], detail: "Luna is outside the configured economy candidates",
          });
          return readCodexCapacity({ ...config, workerProviders: { ...config.workerProviders,
            codexModels: { ...config.workerProviders?.codexModels, [lowerTier]: [REVIEWER_ECONOMY_MODEL] } } }, request);
        };
        // W1-T14146: every reviewer call, the judge's and its shadow's, carries the reviewed work, so its assignment receipt records the plan task's class.
        const reviewedWork = reviewedTaskWork(task, replayInput);
        const reviewerPreference = reviewerSpawnMount!.provider === undefined && !args.shadow && task.risk !== undefined
          ? await reviewerPreferenceAt(args.ledgerPath, args.runId, systemClock, task.risk) : undefined;
        const reviewerSpawnWithReceipt: typeof spawnWorker = (spawnArgs) => {
          signal?.throwIfAborted();
          const workerSignal = signal && spawnArgs.signal ? AbortSignal.any([signal, spawnArgs.signal]) : signal ?? spawnArgs.signal;
          return reviewerSpawn(withReceiptWork(
            { ...spawnArgs, signal: workerSignal, ...(reviewerPreference ? { reviewerPreference } : {}) }, reviewedWork));
        };
        // The calibration case reports its total separately; its call rows supply that total.
        const calibrationSpend = args.calibrationCase ? { spend_role: "restated" } : {};
        // W1-T4615: assigned before the provider call, so every later stream event names the routed model.
        let reviewerAssignment: WorkerSelectionAssignment | undefined;
        let economyAdmitted = false;
        let escalationRecorded = false;
        const reviewerSpawnWorker = async (spawnArgs: SpawnWorkerArgs, tailDoublings: number): Promise<WorkerResult> => {
          const stop = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          // W1-T14872: a reviewer whose checkout disappears is stopped at once, and the run stands down below.
          const stopCheckoutWatch = watchReviewerCheckout(snapshot.cwd, () => {
            checkoutVanished = true;
            stop.abort(new Error(REVIEWER_CHECKOUT_VANISHED_REASON));
          }, args.reviewerCheckoutPollMs);
          try {
            const result = args.account(await reviewerSpawnWithReceipt({
              ...spawnArgs,
              signal: stop.signal,
              onSelectionAssignment: (assignment) => {
                if (stop.signal.aborted) return;
                reviewerAssignment = assignment;
                if (economyAdmitted && economyAttemptId !== undefined && economyStartFields === undefined &&
                  assignment.selected.provider === "codex" && assignment.selected.model === REVIEWER_ECONOMY_MODEL) {
                  economyStartFields = { review_attempt_id: economyAttemptId, start_capability: "economy" };
                }
                clearTimeout(timer);
                const model = assignment.selected.model;
                const boundMs = model === undefined ? undefined
                  : escalatedReviewerTailBound(
                    reviewerDurationTail(reviewerHistory, model, reviewerTailRecordOnlyNames), tailDoublings, reviewerClockBoundMs);
                if (boundMs === undefined) return;
                const startedAt = systemClock.now();
                timer = setTimeout(() => {
                  reviewerTailStop = { assignment, bound_ms: boundMs, observed_duration_ms: systemClock.now() - startedAt,
                    prior_tail_stops: priorTailStops };
                  stop.abort(new Error(REVIEWER_DURATION_TAIL));
                }, Math.floor(boundMs) + 1);
                timer.unref();
              },
            }));
            if (reviewerTailStop !== undefined) {
              const { assignment } = reviewerTailStop;
              log("review.reviewer", { ...workerLedgerFields(result), session_id: result.sessionId,
                subtype: REVIEWER_DURATION_TAIL, verdict: REVIEWER_DURATION_TAIL, ...calibrationSpend,
                provider: assignment.selected.provider, routed_model: assignment.selected.model,
                selection_assignment_id: assignment.id,
                ...(assignment.routing.exclusion_unhonoured ? { exclusion_unhonoured: assignment.routing.exclusion_unhonoured } : {}) });
              stop.signal.throwIfAborted();
            }
            if (checkoutVanished) stop.signal.throwIfAborted();
            return result;
          } finally {
            stopCheckoutWatch();
            clearTimeout(timer);
            if (stop.signal.aborted || signal?.aborted) reapWorkerScratch(snapshot.cwd);
          }
        };
        // W1-T14037: the proofs the orchestrator recorded at this head; a reviewer command call that re-runs one is its own
        // kind in worker.tool_lineage. Recorded only: nothing reads the kind to decide anything.
        const recordedProofCommands = proofExecutions()
          .filter((execution) => execution.cwd === args.headCheckoutDir)
          .map(({ command, args: argv, cwd }) => ({ command, args: [...argv], cwd }));
        // W1-T15413: one semantic sample of this exact input, run again (fresh) by the flip settle below.
        const askReviewer = async (extraSample = false): Promise<WorkerResult> => {
          let reviewer: WorkerResult;
          let priorSignal: string | undefined;
          for (;;) {
            reviewerAssignment = undefined as WorkerSelectionAssignment | undefined;
            economyAdmitted = false;
            reviewer = await reviewerSpawnWorker({
              cwd: snapshot.cwd,
              permissionMode: "bypassPermissions",
              settingsFile: args.settingsFile,
              // §9/W1-T63/P10: the reviewer mount sets model, effort and turns. A hardcoded cap
              // produced error_max_turns and floor-only PASSes. reviewerOutcome distinguishes them.
              model: reviewerSpawnMount!.model,
              mountProvider: reviewerSpawnMount!.provider,
              excludeProviders: args.excludeProviders,
              ...(args.crossLabExclusion ? { crossLabExclusion: true } : {}),
              effort: reviewerSpawnMount!.effort,
              maxTurns: reviewerSpawnMount!.maxTurns,
              ...(tryEconomy ? { economyFirst: { codexCapability: lowerTier,
                onDecision: (reason) => { economyAdmitted = reason === "economy-first"; } },
                providerRouting: { readCodex: readReviewerCodex } } : {}),
              maxBudgetUsd: args.budgetUsd,
              config: args.config,
              queryFn: args.reviewerQueryFn, // W1-T2205: absent ⇒ the real SDK query(), unchanged.
              // W1-T2829/W1-T2946: preserve read-only tools while granting Codex narrow TMPDIR writes and dependency reads.
              tools: SPECIALIST_TOOLS, sandboxIntent: "disposable-review", sandboxReadRoots: snapshot.dependencyReadRoots,
              // REVIEW-CASH-DIVERT: cashDivertSpawnFields supplies the tool surface the auction needs.
              ...cashDivertSpawnFields("review"),
              ...cashPinSpawnFields("review", args.shadow === true ? reviewerSpawnMount! : {}),
              runId: args.runId,
              taskId: task.id,
              // Reviews are admission-gating work. Give the advisory worker the same idle-activity watchdog as dispatch workers so a provider/SDK stall cannot hold the
              // decision claim (and leave `remudero-review=pending`) forever. The deterministic floor still posts a terminal verdict when this bound trips.
              ...reviewerClockBound,
              // W1-T14872: streamed judge output beats the claim's heartbeat (at most once a minute for one phase).
              streamObserver: (event) => {
                heartbeat?.("judge");
                args.workerTelemetry?.observer(attributeWorkerStreamEvent({ ...event, workerRole: "reviewer", cwd: snapshot.cwd, provider: reviewerSpawnMount!.provider, requestedModel: reviewerSpawnMount!.model }, reviewerAssignment));
              },
              reviewer: { recordedProofCommands, cwd: snapshot.cwd, onCommand: (call) => { reviewerLast.call = call; } },
              promptTemplate,
              prompt, // NEVER resumeSessionId, NEVER forkSession — fresh by construction.
            }, priorTailStops + (extraSample ? 1 : 0));
            const routedModel = reviewer.routedModel ?? reviewer.servedModel ?? reviewer.model;
            if (economyAdmitted && economyAttemptId !== undefined && reviewer.provider === "codex" && routedModel === REVIEWER_ECONOMY_MODEL) {
              economyStartFields ??= { review_attempt_id: economyAttemptId, start_capability: "economy" };
            }
            if ("escalation" in start && start.escalation !== undefined && !escalationRecorded) {
              log(REVIEWER_ECONOMY_ESCALATED, { ...reviewerRowIdentity(prUrl, headSha),
                prior_attempt_id: start.escalation.priorAttemptId, from_model: start.escalation.fromModel,
                to_model: reviewer.servedModel ?? routedModel, cause: start.escalation.cause });
              escalationRecorded = true;
            }
            await assertReviewerSnapshotIntegrity(host, snapshot.cwd, headSha, { lastCall: reviewerLast.call });
            if (priorSignal !== undefined && reviewer.exit?.kind === "signal") {
              log("review.reviewer.signal_ended_twice", {
                first_signal: priorSignal, second_signal: reviewer.exit.signal,
              });
            }
            if (reviewerRerunDecision(reviewer, priorSignal) === "accept") break;
            priorSignal = (reviewer.exit as { kind: "signal"; signal: string }).signal;
            // A signal-ended spawn is billed even though askReviewer retries it. Keep its cost in the same
            // attempt-scoped population the calibration evaluator sums; the final result is logged by its caller.
            const retryFields = workerLedgerFields(reviewer);
            log("review.reviewer.rerun", {
              pr_url: prUrl, first_signal: priorSignal, session_id: reviewer.sessionId, ...retryFields,
              total_cost_usd: retryFields.total_cost_usd,
              ...calibrationSpend,
              ...(reviewerAssignment ? { selection_assignment_id: reviewerAssignment.id } : {}),
            });
          }
          const retiredReviewer = reviewer.notStarted ? workerSpawnRetiredBy() : undefined;
          if (retiredReviewer !== undefined) throw new WorkerSpawnRetiredError(retiredReviewer);
          return reviewer;
        };
        try {
          reviewer = await askReviewer();
        } finally {
          stopTelemetry?.();
        }
        const candidateSemantic = reviewerSemanticVerdicts(reviewer, criteria.length);
        semantic = candidateSemantic;
        reviewerFindingText = workerTranscript(reviewer);
        semanticClauses = parseReviewerVerdictClauses(reviewerFindingText, criteria.length);
        reviewerUnable = parseReviewerUnable(reviewerFindingText, criteria.length);
        // A success envelope can precede a terminal SDK error; preserve that failure evidence.
        const terminalError = reviewer.apiError ? "api_error" : reviewer.isError ? "worker_error" : undefined;
        reviewerSubtype = reviewer.subtype === "success" && terminalError ? terminalError : reviewer.subtype;
        reviewerExit = reviewer.exit;
        const reviewerFields = workerLedgerFields(reviewer);
        reviewerServedModelReason = reviewerFields.served_model_reason;
        evaluatorProvenance = {
          provider: reviewerFields.provider ?? null,
          requestedModel: reviewerFields.model,
          servedModel: reviewerFields.served_model,
          effort: reviewerFields.effort,
          sessionId: reviewer.sessionId ?? null,
          routedModel: reviewerFields.routed_model ?? reviewerAssignment?.selected.model ?? null,
          selectionAssignmentId: reviewerFields.selection_assignment_id ?? reviewerAssignment?.id ?? null,
        };
        log("review.reviewer", {
          // W1-T15782: the row names the pull request and head it reviewed, so it joins without its run_id.
          session_id: reviewer.sessionId,
          subtype: reviewer.subtype,
          stopped_by: reviewerStoppedBy(reviewerSubtype),
          downgrades: semantic.filter((s) => s === false).length,
          // W1-T11428: criteria this reviewer could not inspect; W1-T11432 reads the provider beside it.
          unable: reviewerUnable.filter((u) => u !== undefined).length,
          // W1-T14037: reviewer command calls by kind; `proof-rerun` re-ran a proof the orchestrator recorded at this head.
          ...(reviewer.reviewerCommandKinds ? { command_kinds: reviewer.reviewerCommandKinds } : {}),
          ...(args.excludeProviders?.length ? { exclude_providers: [...args.excludeProviders] } : {}),
          ...(reviewerAssignment?.routing.exclusion_unhonoured
            ? { exclusion_unhonoured: reviewerAssignment.routing.exclusion_unhonoured } : {}),
          // W1-T6: the advisory reviewer is a BRAIN-PLANE call — same telemetry shape as a worker call, so ledger lines are queryable uniformly.
          ...reviewerFields,
          ...economyStartFields,
          ...calibrationSpend,
          ...(reviewerFields.selection_assignment_id ? {}
            : reviewerAssignment ? { selection_assignment_id: reviewerAssignment.id }
            : { assignment_unavailable_reason: "assignment-not-observed" }),
          ...(reviewerFields.routed_model || !reviewerAssignment ? {} : { routed_model: reviewerAssignment.selected.model }),
        });
        // W1-T12145: a calibration case starts no shadow judge; its spend would skip the pass's idle gate and cap.
        if (!args.calibrationCase && args.economyReplay === undefined) await runShadowJudge({
          surface: "review", key: `${prUrl}:${headSha}:${decisionDigest}`,
          primaryMount: args.reviewerMount!, primaryDecision: candidateSemantic,
          primaryServedModel: reviewer.servedModel ?? reviewer.routedModel ?? null,
          mounts: () => [args.reviewerMount!, resolveRiskJudgeMount(reviewMounts(repoRoot, resolveInstallRoot(args.config)))],
          log,
          judge: async (mount) => {
            // W1-T14946: the shadow's own command observer. Its lineage rows carry their digest and cwd, and a shadow that
            // deletes its checkout is named by ITS last call, never the primary reviewer's.
            const shadowLast: { call?: ReviewerCommandCall } = {};
            const shadow = args.account(await reviewerSpawnWithReceipt({
              cwd: snapshot.cwd, permissionMode: "bypassPermissions", settingsFile: args.settingsFile,
              model: mount.model, mountProvider: mount.provider, effort: mount.effort,
              maxTurns: Math.min(mount.maxTurns, 12), maxBudgetUsd: SHADOW_JUDGE_MAX_BUDGET_USD,
              config: args.config, queryFn: args.reviewerQueryFn,
              tools: ["Read", "Grep", "Glob"], sandboxIntent: "disposable-review",
              sandboxReadRoots: snapshot.dependencyReadRoots,
              runId: args.runId, taskId: task.id,
              clockBound: { boundMs: Math.min(reviewerClockBoundMs, 60_000) },
              reviewer: { recordedProofCommands, cwd: snapshot.cwd, onCommand: (call) => { shadowLast.call = call; } },
              promptTemplate,
              prompt,
            }));
            await assertShadowSnapshotIntegrity(host, snapshot.cwd, headSha, log, { lastCall: shadowLast.call });
            return {
              decision: reviewerSemanticVerdicts(shadow, criteria.length),
              servedModel: shadow.servedModel ?? shadow.routedModel ?? null,
            };
          },
        });
        // W1-T15413 (owner ruling 2026-11-30, "Third review on a flip, majority wins"): a failing semantic judgment is asked again on this same snapshot, prompt and
        // proofs before anything posts; a disagreement takes a third sample and each criterion's majority stands. Two samples on a fail and three on a flip ARE the
        // ruling, not a tunable bound. Only the semantic judgment is sampled: the proofs already ran and stand.
        const usable = (result: WorkerResult) => result.subtype === "success" && !result.apiError && !result.isError;
        const first = semanticSample(reviewerFindingText, criteria.length, usable(reviewer));
        reviewerSamples.push({ transcript: reviewerFindingText, semantic: first.semantic });
        if (usable(reviewer) && sampleFails(first)) {
          const samples = [first];
          const sessions: (string | null)[] = [reviewer.sessionId ?? null];
          const errors: (string | null)[] = [null];
          const takeSample = async () => {
            const stopSampleTelemetry = args.workerTelemetry?.startPolling();
            try {
              const extra = await askReviewer(true);
              const extraTranscript = workerTranscript(extra);
              const extraSemantic = semanticSample(extraTranscript, criteria.length, usable(extra));
              samples.push(extraSemantic);
              reviewerSamples.push({ transcript: extraTranscript, semantic: extraSemantic.semantic });
              sessions.push(extra.sessionId ?? null);
              errors.push(usable(extra) ? null : String(extra.subtype));
              // Calibration prices each reviewer call by summing `review.reviewer` rows carrying its attempt id.
              log("review.reviewer", {
                      session_id: extra.sessionId,
                subtype: extra.subtype,
                stopped_by: reviewerStoppedBy(extra.subtype),
                downgrades: extraSemantic.semantic.filter((vote) => vote === false).length,
                unable: parseReviewerUnable(extraTranscript, criteria.length).filter((vote) => vote !== undefined).length,
                ...workerLedgerFields(extra),
                ...calibrationSpend,
                ...(reviewerAssignment
                  ? { selection_assignment_id: reviewerAssignment.id }
                  : {}),
              });
            } catch (error) {
              if (reviewerTailStop !== undefined || error instanceof WorkerSpawnRetiredError) throw error;
              if (error instanceof WorkerAbandonedError) {
                log("review.reviewer", {
                  stopped_by: "clock-bound",
                  ...reviewerAbandonmentLedgerFields(error),
                  ...calibrationSpend,
                  ...(reviewerAssignment ? { selection_assignment_id: reviewerAssignment.id } : {}),
                });
              }
              // An extra sample that could not run casts no vote; the first sample's evidence still stands.
              samples.push(semanticSample("", criteria.length, false));
              sessions.push(null);
              errors.push(String((error as Error)?.message ?? error).slice(0, 300));
            } finally {
              stopSampleTelemetry?.();
            }
          };
          await takeSample();
          if (!samplesAgree(samples[0]!, samples[1]!)) await takeSample();
          const settled = settleSemanticSamples(samples);
          // One row per settle: `votes[i]` is criterion i+1's vote in each sample, `settled[i]` the one that stands.
          log(REVIEW_VERDICT_SETTLED_STEP, {
            pr_url: prUrl, head_sha: headSha, review_decision_digest: decisionDigest,
            ...(inputDigest !== undefined ? { review_input_digest: inputDigest } : {}),
            samples: samples.length, flip: settled.flip, votes: settled.votes, settled: settled.settledVotes,
            session_ids: sessions, sample_errors: errors,
          });
          semantic = settled.semantic;
          semanticClauses = settled.clauses;
          reviewerUnable = settled.unable;
          settledVerdictLines = settled.lines.flat();
          settledHistoryEvidence = settled.historyEvidence;
          // A disputed criterion with no majority verdict always needs another review, beside a peer FAIL too.
          settledRequiresCompleteVerdicts = settledRequiresCompleteVerdictsOf(settled);
        }
        // The reviewer is fresh (no resume) — reap its SDK scratchpad now, before withTempDir removes reviewCwd. Best-effort, guarded (lib/worker-scratch).
        reapWorkerScratch(snapshot.cwd);
      });
    } catch (e) {
      const abortedAtReviewer = laneAbortedResult("reviewer");
      if (abortedAtReviewer !== undefined) return abortedAtReviewer;
      if (checkoutVanished) {
        // W1-T14872: no verdict is judged without the checkout. The stand-down row settles this run's claim (a
        // REVIEW_CLAIM_SETTLING_STEPS member), so the next sweep re-runs the head on a fresh checkout.
        await proofReuseRead; // settled first, so no gh read outlives this review (it never rejects)
        const reason = REVIEWER_CHECKOUT_VANISHED_REASON;
        // W1-T14946: the watcher stopped the reviewer before any result, so the row names the last call its lineage saw.
        if (reviewerLast.checkoutPath !== undefined) {
          const removed = new ReviewerSnapshotError("checkout_removed", "checkout-removed", "semantic reviewer removed its own checkout",
            undefined, { checkoutPath: reviewerLast.checkoutPath, ...(reviewerLast.call === undefined ? {} : { lastCall: reviewerLast.call }) });
          log(reviewerSnapshotErrorStep(removed), reviewerSnapshotErrorRow(removed));
        }
        log("review.stood_down", { context: REVIEW_CONTEXT, state: "pending", head_sha: headSha, pr_url: prUrl, reason,
          ...economyStartFields, ...(economyStartFields ? { economy_outcome: "incomplete" } : {}) });
        say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${reason}`);
        reportPhase("posted");
        return {
          state: "pending", criteria: [], testTheater: false, summary: "review stood down: the reviewer checkout vanished",
          floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
          headSha, reviewerOutcome: "not_attempted_checkout_vanished", verdictWithheld: reason,
        };
      }
      if (e instanceof WorkerSpawnRetiredError) {
        await proofReuseRead; // settled before the stand-down, so no gh read outlives this review (it never rejects)
        return retiredStandDown(e.reason);
      }
      if (reviewerTailStop !== undefined) {
        const { assignment, ...duration } = reviewerTailStop;
        evaluatorProvenance = { ...evaluatorProvenance, provider: assignment.selected.provider,
          routedModel: assignment.selected.model, selectionAssignmentId: assignment.id, servedModel: null, sessionId: null };
        log("review.reviewer.tail_stopped", { reason: REVIEWER_DURATION_TAIL, outcome: REVIEWER_DURATION_TAIL,
          head_sha: headSha, provider: assignment.selected.provider, routed_model: assignment.selected.model,
          selection_assignment_id: assignment.id, ...duration });
        semantic = semanticClauses = reviewerUnable = reviewerFindingText = undefined;
      } else {
        // Advisory only — the deterministic floor still binds and posts below.
        reviewerSpawnFailed = true;
        if (e instanceof WorkerAbandonedError) {
          log("review.reviewer.abandoned", reviewerAbandonmentLedgerFields(e));
          // W1-T16050: the abandoned run has no result envelope, so its review.reviewer row is written here.
          log("review.reviewer", { stopped_by: "clock-bound", ...reviewerAbandonmentLedgerFields(e) });
        }
        if (e instanceof ReviewerSnapshotError) {
          log(reviewerSnapshotErrorStep(e), reviewerSnapshotErrorRow(e));
        }
        log("review.reviewer.error", { error: String((e as Error)?.message ?? e) });
      }
    }
  }
  // W1-T63/P10-a: distinguish a floor-only result from a completed reviewer in console and ledger.
  const noCriteriaFinal = args.requireSemanticReview === true && criteria.length === 0 && !planOnlySkip && !attemptReviewer &&
    args.moverRemoval?.verified !== true;
  const outcome = reviewerTailStop !== undefined ? REVIEWER_DURATION_TAIL
    : recorded !== undefined ? recorded.reviewer_outcome : noCriteriaFinal ? NO_CRITERIA_REVIEWER_OUTCOME : reviewerOutcome({
    attempted: attemptReviewer,
    subtype: reviewerSubtype,
    exit: reviewerExit,
    spawnError: reviewerSpawnFailed,
    // A plan-only skip describes whether the spawn actually ran. The plan classification alone cannot prove it.
    planOnlySkip: planOnlySkip && !attemptReviewer,
    recordNotesSkip,
    // Only when criteria exist: a review with none has no semantic work to skip, so it keeps the bare `not_attempted` ("no criteria") value it always reported.
    deterministicMode: args.spawnReviewer === false && criteria.length > 0,
  });
  // A completed deterministic failure still binds when the reviewer timed out.
  const tailFloorFailure = reviewerTailStop !== undefined && preliminaryProofs?.floorState === "failure";
  replayInput = { ...replayInput, stage: "semantic", plan_only: planOnlySkip,
    required_semantic: !tailFloorFailure && (args.requireSemanticReview === true || settledRequiresCompleteVerdicts),
    criteria_count: criteria.length, reviewer_outcome: outcome,
    verdict_lines: settledVerdictLines ?? recordedReviewVerdictLines(reviewerFindingText ?? "", criteria.length) };
  const completionDecision = classifyReviewOutcome(replayInput);
  const noteIncompleteSemantic = (semanticRefusal: string): void => {
    log("review.semantic_incomplete", { reason: semanticRefusal, head_sha: headSha, pr_url: prUrl,
      reviewer_outcome: outcome, review_decision_digest: decisionDigest,
      ...economyStartFields,
      ...(economyStartFields && semanticRefusal === "required-semantic-incomplete-verdicts" ? { economy_outcome: "incomplete" } : {}),
      // W1-T13945: the evaluator that withheld, so a repeat withhold at this input is re-run on another provider.
      ...(evaluatorProvenance.provider !== null ? { provider: evaluatorProvenance.provider } : {}),
      ...(evaluatorProvenance.routedModel ? { routed_model: evaluatorProvenance.routedModel } : {}),
      ...(inputDigest !== undefined ? { review_input_digest: inputDigest } : {}),
      ...(reviewerTailStop === undefined ? {} : { bound_ms: reviewerTailStop.bound_ms,
        observed_duration_ms: reviewerTailStop.observed_duration_ms, prior_tail_stops: reviewerTailStop.prior_tail_stops }),
      ...(semanticRefusal === DOWNGRADE_UNCLASSIFIED ? { downgrade_unclassified: replayInput.downgrade_unclassified } : {}) });
  };
  const withholdSemanticVerdict = (decision: ReviewOutcomeDecision): ReviewRunResult => {
    const semanticRefusal = reviewerTailStop === undefined ? decision.reason : REVIEWER_DURATION_TAIL;
    recordReplay(decision);
    noteIncompleteSemantic(semanticRefusal);
    say(`remudero-review: verdict WITHHELD — ${semanticRefusal}; no verdict publication or merge effect`);
    return { state: "failure", criteria: [], cannotEvaluate: true, testTheater: false,
      summary: semanticRefusal, floorDegraded: true, capped: true, keywordOnly: false, planOnly: false,
      headSha, reviewerOutcome: outcome, verdictWithheld: semanticRefusal,
      reviewDecisionDigest: decisionDigest, evaluatorProvenance };
  };
  if (completionDecision.class !== "posted") return withholdSemanticVerdict(completionDecision);
  if (reviewerTailStop !== undefined) noteIncompleteSemantic(REVIEWER_DURATION_TAIL);
  // A missing envelope is UNKNOWN, not a measured zero. Parse is bounded and purely advisory; a filesystem/telemetry problem cannot become a review failure.
  let findingCapture: FindingCapture = { state: "unavailable", findings: [], verifiedCount: 0, invalidCount: 0, droppedCount: 0 };
  if (outcome === "success" && reviewerFindingText !== undefined && args.headCheckoutDir) {
    try {
      findingCapture = extractReviewFindings({ owner, repo, prUrl, headSha, root: args.headCheckoutDir, diff,
        criteriaCount: criteria.length, text: reviewerFindingText });
    } catch { /* The existing reviewer verdict and status still proceed. */ }
  }

  // W1-T65/P15: the binding floor runs whitelisted proofs at the PR head independently of the reviewer.
  phases.lintStart = systemClock.now();
  const planLint = planOnlySkip ? await (args.lintPlanForReviewFn ?? lintPlanForReview)(args.headCheckoutDir,
    undefined, undefined, { signal, log, ...(args.planLintCodeRoot === undefined ? {} : { codeRoot: args.planLintCodeRoot }) }) : undefined;
  phases.lint = systemClock.now();
  // W1-T13151 (invariant aborted-is-not-judged): a lane the restart drain aborted keeps running, and its lint
  // returned "lint-plan aborted". Judging that would post a binding FAILURE nothing judged (#18803, 2026-11-16).
  const abortedAtLint = planOnlySkip ? laneAbortedResult("plan-lint", planLint) : undefined;
  if (abortedAtLint !== undefined) return abortedAtLint;
  const computed = await preparedDecision.judge({
    ...proofEvidence, planLint, semantic, semanticClauses, reviewerUnable,
    // W1-T16350 (Craig, 2026-12-07): record whether a FAIL over a passing proof names its producer (shadow).
    producerAnchor: true,
    diff, report,
    target: { owner, repo },
    headCheckoutDir: args.headCheckoutDir,
    baseCheckoutDir: args.baseCheckoutDir,
    taskDeclaredFiles: task.files,
    openTaskIds: args.openTaskIds,
  }).catch(onProofAbort);
  if (computed === undefined) return laneAbortedResult("proofs")!;
  phases.judge = systemClock.now();
  if (comparison !== undefined && recorded === undefined) {
    log(PROOF_REUSE_SHADOW_STEP, { ...await proofReuseLogRow(comparison, { ...proofReuseInput!, hostCriteria: computed.criteria,
      hostProofMs: preliminaryProofMs + phases.judge - phases.lint }, hostedProofs?.activity(), args.ledgerPath),
      ...(proofAuditUnavailable ? { audit_unavailable: proofAuditUnavailable } : {}) });
  }

  // W1-T359: the rubric reads the same evidence after the floor is computed. It can only add
  // advisory text. A stub or throw must leave the binding verdict and arm decision identical.
  let rubric: ReturnType<typeof judgeRubric> | undefined;
  try {
    // W1-T385: reviewCommand supplies GitHub's head ref to distinguish hand-authored plan PRs.
    const rubricInput = {
      diff,
      report,
      headCheckoutDir: args.headCheckoutDir,
      planOnly: computed.planOnly,
      humanAuthored: args.headRefName !== undefined && !isDispatchedRunBranch(args.headRefName),
    };
    // The default branch keeps the literal `judgeRubric(...)` call — this task's own structural
    // test asserts that text is present in runReview's body, and the seam must not weaken it.
    rubric = args.judgeRubricFn ? args.judgeRubricFn(rubricInput) : judgeRubric(rubricInput);
  } catch (e) {
    log("review.rubric.error", { error: String((e as Error)?.message ?? e) });
  }

  // W1-T178: suppress semantic noise only for the same known head, body and contract.
  const declared = task.declaredContract ?? task;
  const contractDigest = reviewContractDigest({
    taskId: task.id,
    acceptance: task.acceptance ?? [],
    declaredFiles: task.files,
    risk: declared.risk,
    budgetUsd: declared.budget_usd,
    ...narrative,
  });
  const prior = !args.shadow && args.ledgerPath && inputDigest !== undefined
    ? priorReviewVerdictFromLedger(priorReviewRows().filter((line) => line.review_input_digest === inputDigest), task.id, args.prUrl)
    : undefined;
  let { verdict, suppressed } = applyVerdictStability(computed, headSha,
    prior?.reviewContractDigest === contractDigest ? prior : undefined);
  verdict = { ...verdict, reviewContractDigest: contractDigest };
  const untaskedNoCriteria = noCriteriaFinal && replayInput.untasked && !replayInput.head_task_resolved;
  if (verdict.state === "failure" && (untaskedNoCriteria || outcome === NO_CRITERIA_REVIEWER_OUTCOME)) {
    verdict = { ...verdict, summary: untaskedNoCriteria ? UNTASKED_NO_CRITERIA_FAIL_SUMMARY : NO_CRITERIA_FAIL_SUMMARY };
  }

  // Ask again once per head and input when an unclassified downgrade survives stability and the floor did not fail.
  const downgradeUnclassified = suppressed || preliminaryProofs?.floorState === "failure" ? []
    : unclassifiedDowngrades(semantic, semanticClauses, preliminaryProofs?.criteria);
  if (downgradeUnclassified.length > 0) {
    replayInput = { ...replayInput, downgrade_unclassified: downgradeUnclassified,
      downgrade_unclassified_withheld: await unclassifiedHoldRecorded(args.ledgerPath, headSha, inputDigest, decisionDigest, args.shadow) };
  }
  const replayDecision = classifyReviewOutcome(replayInput);
  if (replayDecision.class !== "posted") return withholdSemanticVerdict(replayDecision);

  // W1-T3704: attach reuse provenance after applyVerdictStability so it cannot change the verdict.
  const reuseFacts = await readReuseFacts();
  if (reuseFacts) verdict = { ...verdict, ...reuseFacts };

  let decisionDisposition: "computed" | "conflict" = "computed";

  // W1-T10269: the shadow's would-be terminal. It reached publication and publishes nothing.
  const economyOutcome = economyStartFields === undefined ? {} : {
    ...economyStartFields,
    economy_outcome: outcome !== "success" || criteria.some((_, i) => semantic?.[i] === undefined) ? "incomplete"
      : criteria.some((_, i) => computed.criteria[i]?.floorMet !== undefined &&
        computed.criteria[i]!.floorMet !== semantic?.[i]) ? "floor-contradicted" : "complete",
  };
  if (args.shadow) {
    // W1-T15448: each criterion's met value, so a live-and-shadow pair names the criteria the two reviews read differently.
    log(REVIEWER_SHADOW_VERDICT_STEP, { state: verdict.state, head_sha: headSha, pr_url: prUrl, reviewer_outcome: outcome,
      review_decision_digest: decisionDigest, criteria: verdict.criteria.map((c) => ({ claim: c.claim, met: c.met })),
      ...(args.recordOnly && economyStartFields ? { ...economyOutcome, record_only: true } : {}) });
    // W1-T15438 A: the shadow stops before the task-id hold below, so an unreadable reservation's withhold rides along.
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: shadowVerdictWithheld(verdict),
      reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance,
      ...(reviewerFindingText !== undefined ? { reviewerFindingText } : {}) };
  }



  // W1-T233: keep the published description aligned with the final guarded verdict.
  const description = reviewPostedDescription(verdict, args.materializationFailure);

  // impl-BF: withdraw an existing arm before postReviewStatusGuarded can satisfy the check (#831, #969).
  const renewToken = args.renewToken ?? ((o?: { force?: boolean }) => renewReviewPublisherToken(o));
  await renewToken();
  const withdrawDeps = { disarm: args.disarm, renewToken: () => renewToken({ force: true }) };
  const readClaimLost = () => reviewClaimLost(args.ledgerPath, args.runId, headSha, prUrl);
  const claimLostResult = (taker: string): ReviewRunResult => {
    reportPhase("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — claim_lost: run ${taker} took this review over`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: "claim_lost", reviewDecisionDigest: decisionDigest,
      decisionDisposition, evaluatorProvenance };
  };
  const claimLost = async (): Promise<ReviewRunResult | undefined> => {
    const taker = await readClaimLost();
    if (taker === undefined) return undefined;
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, attempted_state: verdict.state, reason: "claim_lost",
      taken_over_by_run_id: taker });
    return claimLostResult(taker);
  };
  // W1-T15030: every withdrawal once the status may be up re-reads the claim and records a twice-refused disarm.
  const withdrawPosted = (v: ReviewVerdict) => withdrawAfterPublication(v,
    { prUrl, taskId: task.id, headSha, ledgerPath: args.ledgerPath, log, runId: args.runId }, { ...withdrawDeps, claimLost: readClaimLost });
  const lostAtPost = await claimLost();
  if (lostAtPost !== undefined) return lostAtPost;
  // W1-T16871: a FAIL resting on a proof that failed outside the sandbox is withheld before any arm is withdrawn or status posted. The refusal row settles this run's
  // claim here; W1-T17032 gives the claim back on GitHub too, because the host that judges the head next cannot read this ledger.
  const platform = args.platform ?? process.platform;
  const proofSandboxDegraded = verdict.proofSandboxDegraded ?? preliminaryProofs?.proofSandboxDegraded;
  const unsandboxedFail = unsandboxedProofFailWithheld({ ...verdict, proofSandboxDegraded }, platform);
  if (unsandboxedFail !== undefined) {
    replayInput = { ...replayInput, publication_refusal: UNSANDBOXED_PROOF_FAIL_REFUSAL };
    recordReplay(classifyReviewOutcome(replayInput));
    const claimKept = await releaseWithheldReviewClaim({ owner, repo, sha: headSha, taskId: task.id, runId: args.runId,
      ledgerPath: args.ledgerPath, withheld: unsandboxedFail, claimLost: readClaimLost,
      renewToken: withdrawDeps.renewToken, io: args.releaseWithheldClaim });
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, attempted_state: verdict.state, reason: unsandboxedFail,
      host_platform: platform, proof_sandbox_degraded: proofSandboxDegraded, claim_released: claimKept === undefined,
      ...(claimKept !== undefined ? { claim_kept: claimKept } : {}),
      ...(inputDigest !== undefined ? { review_input_digest: inputDigest } : {}) });
    reportPhase("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${unsandboxedFail}`);
    say(claimKept === undefined ? "remudero-review: this run's claim was given back; the head can be reviewed now"
      : `remudero-review: this run's claim was kept: ${claimKept}`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: unsandboxedFail, reviewDecisionDigest: decisionDigest,
      decisionDisposition, evaluatorProvenance };
  }
  // W1-T16992: a plan-only FAIL whose own lint could not run yields to another run's terminal verdict on this head and
  // input, before any arm is withdrawn. Read only for that shape, so every other verdict posts exactly as before.
  const lintUnrunYield = !lintUnrunFailMayYield(verdict, planLint) ? undefined
    : lintUnrunFailYieldsToStandingVerdict(verdict, planLint, { runId: args.runId, inputDigest },
      await (args.readStandingReviewTerminal ?? readStandingReviewTerminal)(owner, repo, prUrl, headSha));
  if (lintUnrunYield !== undefined) {
    replayInput = { ...replayInput, publication_refusal: LINT_UNRUN_FAIL_YIELDED };
    recordReplay(classifyReviewOutcome(replayInput));
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, attempted_state: verdict.state, reason: lintUnrunYield,
      ...(inputDigest !== undefined ? { review_input_digest: inputDigest } : {}) });
    reportPhase("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${lintUnrunYield}`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: lintUnrunYield, reviewDecisionDigest: decisionDigest,
      decisionDisposition, evaluatorProvenance };
  }
  const disarmedAtPost = await withdrawArmIfVerdictRefusesAsync(
    verdict,
    { prUrl, taskId: task.id, headSha, ledgerPath: args.ledgerPath, log },
    withdrawDeps,
  );
  if (disarmedAtPost.outcome === "token_unrenewable") {
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, attempted_state: verdict.state, reason: "token_unrenewable" });
    reportPhase("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — token_unrenewable: the disarm was refused twice`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: "token_unrenewable", reviewDecisionDigest: decisionDigest,
      decisionDisposition, evaluatorProvenance };
  }

  // W1-T228: the guarded publisher re-reads prior evidence and PR lifecycle under the task lock.
  if (verdict.taskIdOwnershipWithheld) {
    replayInput = { ...replayInput, publication_refusal: "task-id-ownership-withheld" };
    recordReplay(classifyReviewOutcome(replayInput));
    // W1-T4414: an unreadable reservation holds the verdict — no terminal status, the same channel every caller honours.
    log("review.post_refused", withheldReviewRefusalRow({ headSha, prUrl, reason: verdict.taskIdOwnershipWithheld, ownership: verdict.taskIdOwnership, inputDigest }));
    // W1-T11151: a withheld verdict is terminal (its review.post_refused row is written), so it reports `posted`.
    (args.onPhase ?? reportReviewPhase)("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${verdict.taskIdOwnershipWithheld}`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: verdict.taskIdOwnershipWithheld, reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  if (inputDigest === undefined && verdict.state !== "pending") {
    const reason = "PR body unavailable for the review evidence input digest";
    replayInput = { ...replayInput, publication_refusal: reason };
    recordReplay(classifyReviewOutcome(replayInput));
    log("review.evidence_write_failed", { pr_number: reviewPrNumber(prUrl), head_sha: headSha, reason });
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, attempted_state: verdict.state, reason });
    reportPhase("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${reason}`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: reason, reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  let reviewerCodeFreshness: ReviewerCodeFreshness | undefined;
  try {
    reviewerCodeFreshness = await args.reviewerCodeFreshness?.();
  } catch (error) {
    reviewerCodeFreshness = { status: "unreadable", reason: `could not assess reviewer code freshness: ${String(error)}` };
  }
  // Publication already assessed this loaded reviewer; bundled code need not have a checkout HEAD.
  if (reviewerCodeFreshness !== undefined && reviewerCodeFreshness.status !== "unreadable") {
    replayReviewerCodeSha = reviewerCodeFreshness.codeSha;
  }
  // W1-T15439: a recorded decision is posted only when it was judged by the code this host would judge with now.
  const recordedCodeRefusal = recorded === undefined ? undefined : await recordedReviewerCodeRefusal(recorded, reviewerCodeFreshness,
    args.recordedCodeChangedPaths ?? (async (from, to) => (await asyncGit(harnessCheckoutRoot())(["diff", "--name-only", `${from}..${to}`]))
      .split("\n").map((line) => line.trim()).filter(Boolean)));
  if (recordedCodeRefusal !== undefined) {
    log("review.post_refused", { pr_url: prUrl, head_sha: headSha, attempted_state: verdict.state, reason: recordedCodeRefusal,
      recorded_host: recorded!.recorded_host });
    reportPhase("posted");
    say(`remudero-review: verdict WITHHELD for ${headSha.slice(0, 7)} — ${recordedCodeRefusal}`);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: recordedCodeRefusal, reviewDecisionDigest: decisionDigest,
      decisionDisposition, evaluatorProvenance };
  }
  // W1-T13151: the drain can abort the lane while the verdict is judged; an aborted lane posts nothing binding.
  const abortedAtPost = laneAbortedResult("posting", planLint);
  if (abortedAtPost !== undefined) return abortedAtPost;
  phases.postStart = systemClock.now();
  reportPhase("posting");
  const poster = failureRecordingPoster();
  const publishingState = verdict.state;
  const codeSha = reviewerCodeFreshness?.status === "fresh" ? reviewerCodeFreshness.codeSha : undefined;
  const historyEvidence = settledHistoryEvidence ?? (reviewerFindingText === undefined ? undefined
    : parseReviewerHistoryEvidence(reviewerFindingText, criteria.length));
  const presentedFailureIds = initialStatusHistory.kind === "readable" ? initialStatusHistory.failures.map(finding => finding.id) : [];
  let dispute: ReviewPassDispute | undefined;
  // W1-T15077: land private failed or capped findings once per run following publication, including published holds and terminal posts. Shadow, replay and
  // pre-publication refusals leave the findings to the next review of the head.
  let findingsLanded = false;
  const landFindings = async (capped: boolean): Promise<void> => {
    if (task.catalog !== "ops" || findingsLanded) return;
    findingsLanded = true;
    const record = opsReviewRecord({ taskId: task.id, prUrl, headSha, state: verdict.state, decisionDigest, criteria: verdict.criteria,
      reasons: reviewUnmetFields(verdict).reasons, findings: findingCapture.findings });
    await publishOpsReviewFindings(dirname(args.ledgerPath), record, { prNumber: reviewPrNumber(prUrl), capped: capped || verdict.capped === true },
      log, args.landReviewFindings, say);
  };
  // The pull request comment for `verdict`. W1-T12053: built before the post too, so a verdict that is kept takes it along.
  const reviewComment = (verdict: ReviewVerdict): string => {
    const { visibleUnmet, unmetClaims, reasons } = reviewUnmetFields(verdict);
    const hasUnmet = verdict.state !== "success" && (unmetClaims.length > 0 || verdict.testTheater);
    // W1-T359: advisories share one best-effort PR comment and remain visible on passing reviews.
    const rubricSection = rubric ? rubricAdvisorySection(rubric) : undefined;
    // W1-T434: render the same scope advisories already ledgered, including passing verdicts (W1-T401).
    const scopeSection = scopeAdvisorySection(verdict.unwiredAdvisories);
    // Render the ledgered unwired_export advisory in the same comment. Blocking awaits W1-T323.
    const unwiredSection = unwiredExportAdvisorySection(verdict.unwiredAdvisories);
    // Render the ledgered inverse-scope advisory as well. unresolved_task_scope has no producer (see inverseScopeAdvisorySection). Blocking awaits W1-T323.
    const inverseScopeSection = inverseScopeAdvisorySection(verdict.unwiredAdvisories);
    const parts: string[] = [];
    if (hasUnmet) {
      parts.push(
        `**remudero-review=failure** — the following acceptance ${unmetClaims.length === 1 ? "criterion is" : "criteria are"} unmet:\n\n` +
          visibleUnmet.map((c, i) => {
            const tail = c.failureTail?.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
            return `${i + 1}. ${c.claim}\n   - ${reasons[i]}` + (tail
              ? `\n\n   <details>\n   <summary>Proof failure output</summary>\n\n   <pre>${tail}</pre>\n   </details>\n`
              : "");
          }).join("\n") +
          (verdict.testTheater ? `\n\n_Also: test theater — added tests assert nothing._` : "") +
          `\n\nAdd the missing work (or escalate). Do NOT edit the acceptance criteria to match the diff.`,
      );
    }
    // The standing-FAIL lookup reads only a comment that opens as a failure, so every failure opens as one. Behind an
    // advisory section it was skipped, and the lookup answered from an older failure's input instead.
    const failsWithoutCriterion = verdict.state === "failure" && !hasUnmet;
    if (failsWithoutCriterion) parts.push(`**remudero-review=failure** — ${verdict.summary}`);
    if (rubricSection) parts.push(rubricSection);
    if (scopeSection) parts.push(scopeSection);
    if (unwiredSection) parts.push(unwiredSection);
    if (inverseScopeSection) parts.push(inverseScopeSection);
    const hasAdvisory = parts.length > 1;
    if (parts.length === 0) parts.push(`**remudero-review=${verdict.state}** — ${verdict.summary}`);
    // A holdout criterion's text never reaches a worker-readable surface (W1-T166), so its follow-ups stay host-side.
    const followUpSection = followUpFindingsSection(reviewFollowUps(verdict.criteria, reviewerFindingText).filter((f) => verdict.criteria[f.criterion - 1]?.holdout !== true));
    if (followUpSection) parts.push(followUpSection);
    // Ops publication permits only acceptance text and fixed-category reasons (W1-T14859); record reasons, proof output and scope stay local.
    const body = task.catalog === "ops" ? opsReviewCommentBody(verdict.state, task.acceptance ?? [], verdict.criteria)
      : parts.join("\n\n---\n\n");
    // W1-T19494: both kinds name their writer; the marker is a run id and two hashes, so it shows no private text.
    return `${body}\n\n${reviewWriterMarker(args.runId,
      // An edited body answers missing criteria, never another finding, so a failure carrying one names no input to move
      // past. Any other failure behind an advisory section named none that the lookup could read, and still names none.
      verdict.noCriteriaFailure === "with_other_findings" ||
        (failsWithoutCriterion && hasAdvisory && verdict.noCriteriaFailure !== "alone") ? undefined : inputDigest, codeSha)}`;
  };
  const posted = await postReviewStatusGuarded({
    post: catalogReviewPoster(task.catalog, poster.post, codeSha),
    outboxBeforePost: true,
    commentBody: reviewComment,
    ...(task.catalog === "ops" ? { keptDescription: (state) => opsVerdictDescription(state, codeSha) } : {}),
    owner,
    repo,
    sha: headSha,
    state: verdict.state,
    verdict,
    reviewerHistoryEvidence: historyEvidence,
    presentedFailureIds,
    readReviewStatusHistory: disputeGuardedHistoryReader(readStatusHistory, verdict, { runId: args.runId, inputDigest, codeSha },
      { planOnly: planOnlySkip, reviewerOutcome: outcome }, (found) => { dispute = found; }, historyEvidence, presentedFailureIds),
    description,
    taskId: task.id,
    evidence: reviewEvidenceStrength(verdict.criteria),
    ledgerPath: args.ledgerPath,
    runId: args.runId,
    prUrl,
    reviewInputDigest: inputDigest,
    reviewDecisionDigest: decisionDigest,
    reopenedDegradedTerminal: decisionClaim.reopenedDegradedTerminal,
    ...(decisionClaim.reopenedDegradedTerminal && planLintRetry !== undefined
      ? { planLintRetry: { ...planLintRetry, outcome: planLint } } : {}),
    reviewEngineRevision: REVIEW_ENGINE_REVISION,
    evaluatorProvenance,
    reviewerCodeFreshness,
    renewToken: () => renewToken({ force: true }),
    claimLost: readClaimLost,
    finishedReview: { admission: args.admission ?? "direct", reviewerMs: phases.postStart - phases.started },
    fetchLifecycle: () => fetchPrLifecycleAsync(prUrl),
    readRequiredContexts: readRequiredStatusCheckContextsAsync,
    cannotEvaluateEscalation: (e, issues) => tryEscalateAsync(task.catalog === "ops" ? { ...e, detail: "Review cannot evaluate this head; detailed evidence is retained on the host." } : e,
      { issues: renewingIssueGateway(issues ?? ghIssueGatewayAsync(owner, repo), { log, prUrl, headSha, renewToken: withdrawDeps.renewToken }),
        ledgerPath: args.ledgerPath, runId: args.runId }),
    // W1-T14235 (invariant no-semantic-no-code-pass): a code pass publishes only on this run's own semantic judgement.
    semanticJudgement: { planOnly: planOnlySkip, reviewerOutcome: outcome },
    ...(args.taskHold !== undefined ? { taskHold: args.taskHold } : {}),
    // W1-T15559: a subject-freshness refusal retires this run's own pending on this head and requeues the current head.
    retireOnSubjectChange: args.retireSupersededReview ?? {},
  });
  phases.post = systemClock.now();
  // W1-T11151: `posted` releases admission once the outcome is terminal: posted, refused (review.post_refused) or a
  // replayed terminal. Only a publication that threw (review.post_failed) holds its slot until the review settles.
  if (!poster.failed()) (args.onPhase ?? reportReviewPhase)("posted");
  // W1-T15030: the guarded post re-read the claim under its lock and refused (its row is written): nothing more is done.
  if (posted.claimLost !== undefined) return claimLostResult(posted.claimLost);
  decisionDigest = posted.effectiveReviewDecisionDigest ?? decisionDigest;
  if (posted.effectiveVerdict) verdict = { ...verdict, ...posted.effectiveVerdict, state: posted.effectiveState ?? posted.effectiveVerdict.state };
  if (dispute !== undefined && posted.effectiveState === "pending") {
    const lostAtHold = await claimLost();
    if (lostAtHold !== undefined) return lostAtHold;
    const held = await holdDisputedPass(dispute, verdict, { owner, repo, prUrl, headSha, taskId: task.id, runId: args.runId,
      ledgerPath: args.ledgerPath, catalog: task.catalog, log, disarm: args.disarm, renewToken: withdrawDeps.renewToken,
      publish: (pending, pendingDescription, heldClaimLost) => postReviewStatusGuarded({ post: catalogReviewPoster(task.catalog, poster.post),
        claimLost: heldClaimLost,
        owner, repo, sha: headSha, state: "pending", verdict: pending, description: pendingDescription, taskId: task.id,
        evidence: reviewEvidenceStrength(pending.criteria), ledgerPath: args.ledgerPath, runId: args.runId, prUrl,
        reviewInputDigest: inputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION, reviewerCodeFreshness,
        fetchLifecycle: () => fetchPrLifecycleAsync(prUrl), readRequiredContexts: readRequiredStatusCheckContextsAsync }) });
    say(`remudero-review: PASS NOT PUBLISHED for ${headSha.slice(0, 7)} — ${held.verdictWithheld}`);
    await landFindings(false);
    return { ...held, headSha, reviewerOutcome: outcome, reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  if (posted.semanticHold !== undefined) {
    // W1-T14235: the pass was held (pending, or a standing failure left standing), so an arm taken at open is withdrawn.
    await withdrawPosted(verdict);
    say(`remudero-review: PASS NOT PUBLISHED for ${headSha.slice(0, 7)} — ${posted.reason ?? posted.semanticHold}`);
    await landFindings(false);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: posted.reason ?? posted.semanticHold,
      reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  if (posted.taskHold !== undefined) {
    // W1-T14902: the pass was held as pending until the operator releases the task's hold, so an arm taken at open is withdrawn.
    await withdrawPosted(verdict);
    say(`remudero-review: PASS NOT PUBLISHED for ${headSha.slice(0, 7)} — ${posted.taskHold}`);
    await landFindings(false);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: posted.taskHold,
      reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  if (posted.cappedHold !== undefined) {
    // W1-T14241 (invariant capped-is-not-green): the capped pass was held as pending, so an arm taken at open is withdrawn.
    await withdrawPosted(verdict);
    say(`remudero-review: CAPPED PASS NOT PUBLISHED for ${headSha.slice(0, 7)} — ${posted.cappedHold}`);
    await landFindings(true);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: posted.cappedHold,
      reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  if (posted.effectiveState === "pending") {
    await landFindings(false);
    return { ...verdict, headSha, reviewerOutcome: outcome, verdictWithheld: posted.reason,
      reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
  }
  if (suppressed && verdict.state === "success") {
    // VISIBLE, not silently swallowed: names the sha + both verdicts + the floor result a suppression relied on, distinct from the review.posted line below (which now
    // carries the SUCCESS actually posted).
    log("review.downgrade_suppressed", {
      head_sha: headSha,
      predecessor_state: prior!.state,
      suppressed_state: computed.state,
      floor_state: computed.floorState,
    });
    say(
      `remudero-review: semantic downgrade SUPPRESSED on unchanged head ${headSha.slice(0, 7)} — ` +
        `deterministic floor still passes; prior verdict (success) stands (verdict-stability, W1-T178)`,
    );
  }

  if (publishingState === "success" && verdict.state === "failure") await withdrawPosted(verdict);
  if (posted.conflict) {
    decisionDisposition = "conflict";
    verdict = {
      ...verdict,
      state: "failure",
      summary: `review verdict conflict for decision ${decisionDigest.slice(0, 11)} — operator adjudication required`,
    };
    await withdrawPosted(verdict);
    if (!posted.posted) {
      replayInput = { ...replayInput, publication_refusal: "conflict-hold-publication-failed" };
      recordReplay(classifyReviewOutcome(replayInput));
      say(`remudero-review: conflict hold FAILED to post for ${headSha.slice(0, 7)} — ${posted.reason}`);
      return { ...verdict, headSha, reviewerOutcome: outcome, reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance };
    }
  } else if (!posted.posted) {
    replayInput = { ...replayInput, publication_refusal: "terminal-publication-refused" };
    recordReplay(classifyReviewOutcome(replayInput));
    // W1-T15077: terminal status failures are outboxed for retry. Publish this head's private evidence now as well, so a later drain that posts the status cannot leave
    // it behind. W1-T15030: a post GitHub refused twice (token_unrenewable) leaves the same outbox entry, so it lands the evidence too.
    if (task.catalog === "ops" && (posted.reason?.startsWith("posting remudero-review failed and was not applied") === true ||
        posted.reason?.startsWith("token_unrenewable:") === true)) {
      await landFindings(verdict.capped === true);
    }
    // REFUSED, NOT SWALLOWED: postReviewStatusGuarded already ledgered `review.post_refused` with the full reason; this is the loud console twin so a refusal is as
    // visible as an ordinary posted verdict is.
    say(
      `remudero-review: post REFUSED for ${headSha.slice(0, 7)} (verdict computed: ${verdict.state}) — ` +
        `${posted.reason} (W1-T228 — see the review.post_refused ledger line)`,
    );
    if (posted.subjectChanged !== undefined) {
      const moved = posted.subjectChanged.newHeadSha?.slice(0, 7) ?? "the current head";
      say(`remudero-review: ${moved} requeued for review (W1-T15559); this run's pending on ${headSha.slice(0, 7)} ` +
        (posted.subjectChanged.statusReplaced ? "was replaced" : `was kept: ${posted.subjectChanged.statusKept}`));
    }
    return {
      ...verdict,
      headSha,
      reviewerOutcome: outcome,
      ...(reviewerCodeFreshness !== undefined && reviewerCodeFreshness.status !== "fresh"
        ? { verdictWithheld: posted.reason ?? "reviewer code freshness withheld the terminal verdict" }
        : {}),
      reviewDecisionDigest: decisionDigest,
      decisionDisposition,
      evaluatorProvenance,
    };
  }
  // W1-T166: holdout criteria affect judgment but stay out of worker-visible ledger reasons (read by unmetFromLedger) and PR comments. W1-T1016: reviewLedgerReasons also
  // covers changeset contradictions so a blocked-fixable verdict has reasons.
  const { unmetClaims, reasons } = reviewUnmetFields(verdict);
  // W1-T65: proof_exec distinguishes execution, keyword judging and runner errors.
  const proofExec = verdict.criteria.map((c) => c.proof_exec);
  // The gate TEACHES: the FULL list of unmet criteria goes to the ledger (and the PR comment below) — the status description names only the first (length-capped).
  const opsRecordBody = task.catalog !== "ops" ? undefined : opsReviewRecord({ taskId: task.id, prUrl, headSha,
    state: verdict.state, decisionDigest, criteria: verdict.criteria, reasons, findings: findingCapture.findings });
  const opsRecord = opsRecordBody === undefined ? undefined
    : writeOpsReviewRecord(dirname(args.ledgerPath), { owner, repo, prNumber: reviewPrNumber(prUrl), headSha }, opsRecordBody);
  if (opsRecord !== undefined && "error" in opsRecord) log("review.record_write_failed", { pr_number: reviewPrNumber(prUrl), head_sha: headSha, reason: opsRecord.error });
  const reviewPostedRow = {
    context: REVIEW_CONTEXT,
    state: verdict.state,
    head_sha: headSha,
    pr_url: prUrl,
    ...(opsRecord !== undefined && "path" in opsRecord ? { review_record_path: opsRecord.path } : {}),
    ...(corrected.length > 0 ? { scope_corrected_files: corrected } : {}),
    ...(inputDigest !== undefined ? { review_input_digest: inputDigest } : {}),
    review_engine_revision: REVIEW_ENGINE_REVISION,
    ...(runtimeImageSha !== undefined ? { runtime_image_sha: runtimeImageSha } : {}),
    review_decision_digest: decisionDigest,
    decision_verdict: verdict,
    ...(task.risk === undefined ? {} : { task_risk: task.declaredContract === undefined ? task.risk : task.declaredContract.risk }),
    ...economyOutcome,
    evaluator_provenance: evaluatorProvenance,
    ...(reviewerCodeFreshness?.status === "fresh" ? { reviewer_code_sha: reviewerCodeFreshness.codeSha } : {}),
    ...(reviewerCodeFreshness !== undefined ? { reviewer_code_provenance: reviewerCodeFreshness } : {}),
    test_theater: verdict.testTheater,
    unmet_criteria: unmetClaims,
    reasons,
    // W1-T63/P10-a: makes a floor-only PASS LEGIBLE — never byte-identical to a review the LLM reviewer actually completed.
    reviewer_outcome: outcome,
    finding_capture_state: findingCapture.state,
    finding_verified_count: findingCapture.verifiedCount,
    finding_unverified_count: findingCapture.findings.length - findingCapture.verifiedCount,
    finding_invalid_count: findingCapture.invalidCount,
    finding_dropped_count: findingCapture.droppedCount,
    ...earlierFindingFields(answeredFindings(earlierFindings, reviewerSamples, semantic)),
    // W1-T65/P15: per-criterion proof_exec, index-aligned to verdict.criteria.
    proof_exec: proofExec,
    // The review width judges how long reviews take without this time (review-capacity.ts summarizeReviewSettlements).
    proof_wait_ms: Math.round(reviewProofWaits()!.stoodStillMs()),
    // W1-T72 (W1-T65 follow-up): LOUD legibility — true when execution fell back to the keyword floor on EVERY criterion while at least one proof was WRITTEN to be
    // runnable (house dialect); NO blocking-behavior change.
    floor_degraded: verdict.floorDegraded,
    // W1-T233: degradedReasonLedgerFields records the cause and class of an attempted materialization failure.
    ...reviewLedgerReasonFields({ decisionDisposition, materializationFailure: args.materializationFailure }),
    // W1-T185 C5: reviewLedgerLegibilityFields keeps capped and keyword_only aligned with the post.
    ...reviewLedgerLegibilityFields(verdict),
    // W1-T178: the deterministic anchor `state` was checked against, and whether this line's `state` is a suppressed downgrade rather than a review that genuinely passed
    // — always present, never inferred.
    floor_state: computed.floorState,
    downgrade_suppressed: suppressed,
    // W1-T166: the reward-hacking measurement — visible-pass-rate minus holdout-pass-rate for this run, `null` when not measurable (no holdout criteria declared). See
    // ReviewVerdict.rewardHackingGap's doc.
    reward_hacking_gap: verdict.rewardHackingGap,
    // W1-T1118: reachabilityScanned counts examined exports. Zero means no added exports.
    reachability_scanned: verdict.reachabilityScanned ?? null,
    // W1-T1264 (i)/(iii): distinguish an empty contradiction list after checking claims from
    // one without claims. Null mirrors withholding for a substitute report. See CHANGESET_CLAIM_FALSIFIER_NOTE.
    changeset_claims_recognised: verdict.changesetClaimsRecognised ?? null,
    // W1-T1264 design (iv): true when the quote-stripping pass reached end-of-body still inside an open fence, silently starving the count above — named rather than left
    // to read as a mundane zero.
    changeset_fence_unbalanced_at_eof: verdict.changesetFenceUnbalancedAtEof ?? null,
    ...(recorded !== undefined ? { recorded_decision: { host: recorded.recorded_host, recorded_at: recorded.recorded_at,
      review_decision_digest: recorded.review_decision_digest } } : {}),
  };
  // W1-T15384: append findings after publication and before review.posted so fix progress can
  // classify re-raised keys on settled heads (REVIEW_RUN_SETTLED_STEPS). Use the final decision digest.
  recordReviewFindings(findingCapture, { taskId: task.id, prUrl, headSha, decisionDigest,
    provenance: { ...evaluatorProvenance, servedModelReason: reviewerServedModelReason }, log });
  log("review.posted", reviewPostedRow);
  if (inputDigest !== undefined) settleReviewOutboxEntry(args.ledgerPath, prUrl, inputDigest);
  await writeReviewEvidenceRecord(reviewPostedRow, task.catalog).catch(error => {
    log("review.evidence_write_failed", { pr_number: reviewPrNumber(prUrl), head_sha: headSha, reason: String(error) });
  });
  recordReplay(replayDecision);
  // W1-T322: one review.unwired_advisory row per reason and PR head feeds W1-T323's corpus.
  for (const advisory of verdict.unwiredAdvisories ?? []) {
    log("review.unwired_advisory", {
      pr_url: prUrl,
      head_sha: headSha,
      reason_code: advisory.reasonCode,
      symbols: advisory.symbols,
      detail: advisory.detail,
    });
  }
  // impl-BL/W1-T230: arm only after review.posted for this task and head (PR-977).
  phases.armStart = systemClock.now();
  reappendLostReviewPosted({ ledgerPath: args.ledgerPath, runId: args.runId, headSha, decisionDigest, prUrl,
    row: reviewPostedRow, log, say });
  const armCtx = reviewedHeadArmContext({ owner, repo, prUrl, taskId: task.id, headSha, ledgerPath: args.ledgerPath,
    headRefName: args.headRefName, log, runId: args.runId, reviewAttemptId: args.reviewAttemptId, repoMode: args.repoMode });
  // W1-T9549: AWAITED. The daemon runs this review (`trackInFlightReview`), so the arm's gh and git leave its loop free.
  await armIfVerdictPermitsAsync(verdict, armCtx, { arm: args.arm });
  await landFindings(false);
  if (planOnlySkip) log("review.plan_only_phases", { head_sha: headSha, ...planOnlyPhaseFields(phases, systemClock.now(), args.materializeMs) });
  const followUps = reviewFollowUps(verdict.criteria, reviewerFindingText);
  for (const followUp of followUps) {
    log("review.follow_up_finding", { ...followUp, provider: evaluatorProvenance.provider,
      model: evaluatorProvenance.servedModel ?? evaluatorProvenance.routedModel ?? evaluatorProvenance.requestedModel,
      head_sha: headSha, review_decision_digest: decisionDigest,
      ...(inputDigest !== undefined ? { review_input_digest: inputDigest } : {}) });
  }
  await fileFollowUpsAfterPost(args.fileReviewFollowUps ?? defaultReviewFollowUpFiler(args.ledgerPath), {
    owner, repo, prNumber: reviewPrNumber(prUrl), headSha, provider: evaluatorProvenance.provider ?? "unknown",
    model: evaluatorProvenance.servedModel ?? evaluatorProvenance.routedModel ?? evaluatorProvenance.requestedModel ?? "unknown",
    followUps: followUps.filter((f) => verdict.criteria[f.criterion - 1]?.holdout !== true), catalog: task.catalog,
    opsWithheld: (ids) => opsFollowUpsWithheldReason(dirname(args.ledgerPath), repoRoot, ids) }, log);
  await deliverReviewNotesAfterPost({
    catalog: task.catalog, owner, repo, prNumber: reviewPrNumber(prUrl), headSha,
    notes: reviewNoteFindings(findingCapture.findings, (n) => verdict.criteria[n - 1]?.holdout === true),
    ports: args.reviewNotePorts,
  }, log);
  if (verdict.capped) {
    // W1-T1085: the annotation gets the SAME `planOnly` fact the status three-ways on, so one run
    // stops emitting two contradictory sentences about one verdict. No decision changes here.
    say(cappedAnnotation(proofExec.length, verdict.planOnly === true));
  } else if (verdict.floorDegraded) {
    say(floorDegradedAnnotation(proofExec.length));
  }
  if (verdict.keywordOnly && !verdict.capped) {
    say(keywordOnlyAnnotation());
  }
  const body = reviewComment(verdict);
  postReviewCommentGuarded(prUrl, body, { commitSha: headSha });
  // W1-T63/P10-a and W1-T65/P15: show reviewer completion and proof execution separately from keyword judging.
  const executed = proofExec.filter((p) => p === "executed_pass" || p === "executed_fail").length;
  say(
    `remudero-review=${verdict.state} posted to ${headSha.slice(0, 7)} — ${verdict.summary} ` +
      `(reviewer_outcome: ${outcome}; proof_exec: ${executed}/${proofExec.length} observed on the PR head)`,
  );
  return {
    ...verdict, headSha, reviewerOutcome: outcome,
    reviewDecisionDigest: decisionDigest, decisionDisposition, evaluatorProvenance,
  };
  } finally {
    decisionClaim.release();
  }
  } catch (e) {
    // W1-T15804: ends this run's claim with one row when its claim posted, then rethrows `e` unchanged.
    return endClaimOnThrow(e, ownClaimPosted, { ledgerPath: args.ledgerPath, runId: args.runId, taskId: task.id, prUrl, headSha,
      reviewInputDigest: inputDigest });
  } finally {
    releaseHeadClaim?.();
  }
}
}

/** W1-T4933: stage the managed checkout's linked dependencies under its checkout lock.
 * A stale lockfile broke review proofs on #1866. A busy lock or install failure is ledgered
 * and the review proceeds with the existing tree. Dispatch uses {@link refreshManagedCheckout}. */
export function refreshReviewSubjectInstall(
  repoDir: string,
  lockPath: string,
  log: (step: string, extra?: Record<string, unknown>) => void,
  escalate?: (failure: StagedInstallFailure) => void,
  install: (repoDir: string) => void = (dir) => void stagedInstall(dir, { log, escalate }),
): void {
  if (!existsSync(join(repoDir, "node_modules"))) return;
  let lock: DrainLockHandle;
  try {
    lock = acquireDrainLock(lockPath);
  } catch (error) {
    log("review.subject_install_skipped", { reason: `another dispatch holds ${lockPath} (${String((error as Error)?.message ?? error)})` });
    return;
  }
  try {
    install(repoDir);
  } catch (error) {
    log("review.subject_install_kept_stale", { reason: String((error as Error)?.message ?? error).slice(0, 512) });
  } finally {
    lock.release();
  }
}

/** W1-T15030: {@link refreshReviewSubjectInstall} whose escalation is ASYNC and awaited before this returns. staged-install
 *  marks a lockfile hash escalated once, so an issue a quick review exit cut short would never be filed again.
 *  `install` receives the recording escalation, as the default staged install does. */
export async function refreshReviewSubjectInstallAsync(
  repoDir: string,
  lockPath: string,
  log: (step: string, extra?: Record<string, unknown>) => void,
  escalate: (failure: StagedInstallFailure) => Promise<unknown>,
  install?: (repoDir: string, escalate: (failure: StagedInstallFailure) => void) => void,
): Promise<void> {
  const escalations: Promise<unknown>[] = [];
  const recordEscalation = (failure: StagedInstallFailure): void => { escalations.push(escalate(failure)); };
  refreshReviewSubjectInstall(repoDir, lockPath, log, recordEscalation,
    install === undefined ? undefined : (dir) => install(dir, recordEscalation));
  await Promise.all(escalations);
}

/** One commit by its sha. GitHub serves a commit that a pull request once held after its branch moves or is rewritten. */
export async function fetchReviewCommit(repoDir: string, sha: string): Promise<void> {
  await hostWorktreeGitAsync(repoDir, ["fetch", "--quiet", "--no-write-fetch-head", "origin", sha]);
}

/** Result of {@link materializeReviewWorktree}: either a usable path, or a clean workspace (nothing left behind) plus the named reason it failed. */
export type MaterializeReviewWorktreeResult =
  | { worktreePath: string; failure?: undefined }
  | { worktreePath: undefined; failure: MaterializationFailure };

/** The core Node suite also invokes checkout-local binaries from its tests and npm scripts. */
const CORE_PROOF_BINS = [".bin/tsx", ".bin/tsc", ".bin/commitlint", ".bin/depcruise"];

async function prepareReviewWorktreeDependencies(
  cwd: string, criteria: readonly AcceptanceCriterion[], target: { owner: string; repo: string },
  log: (step: string, fields: Record<string, unknown>) => void, signal?: AbortSignal,
): Promise<string[]> {
  if (!existsSync(join(cwd, "package.json"))) return [];
  const required = new Set<string>();
  for (const criterion of criteria) {
    if (criterion.satisfied_by !== undefined) continue;
    const proof = parseWhitelistedProof(criterion.proof, target);
    if (proof?.kind !== "test") continue;
    if (proof.runner === "vitest") required.add("vitest/vitest.mjs");
    else required.add("tsx/package.json");
  }
  if (required.size === 0) return [];
  if (required.has("tsx/package.json") && targetProfileFor(target.owner, target.repo)?.preflight?.kind === "core") {
    for (const bin of CORE_PROOF_BINS) required.add(bin);
  }

  const modules = join(cwd, "node_modules");
  const missingEntries = () => [...required].filter(entry => !existsSync(join(modules, entry)));
  // Detached review heads normally start without dependencies. Use the same priming policy as the proof runner
  // first, then inspect its output as well as any install that was already present on the worktree.
  const primed = lstatSync(modules, { throwIfNoEntry: false }) !== undefined
    || await ensureDepsAsync(cwd, undefined, { proofTree: true });
  signal?.throwIfAborted();
  const missing = missingEntries();
  if (!primed || missing.length === 0) return missing;

  let error: string | undefined;
  try {
    // A seed generation or canonical install may be shared with other worktrees. Detach only our link.
    if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules);
    await execFileRouted("npm", PROOF_INSTALL_ARGS, {
      cwd, env: proofInstallEnv(), encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", signal,
    });
  } catch (failure) {
    // A failed installation can leave a partial tree. Keep the error with the reinstall row and check what survived.
    error = failure instanceof Error ? failure.message.split("\n")[0] : String(failure);
  }
  const remaining = missingEntries();
  log("review.worktree_reinstalled", { missing, remaining, ...(error === undefined ? {} : { error }) });
  signal?.throwIfAborted();
  return remaining;
}

/** Worker-visible publication fields, excluding proofs that reached no conclusion. */
export function reviewUnmetFields(verdict: ReviewVerdict) {
  const visibleUnmet = visibleCriteria(unmetReviewCriteria(verdict.criteria));
  return {
    visibleUnmet,
    unmetClaims: visibleUnmet.map(c => c.claim),
    reasons: reviewLedgerReasons(verdict),
  };
}

/** Manual review cause annotation; an in-flight claim is not a missing PR-head checkout. */
export function reviewVerdictAnnotation(
  verdict: Pick<ReviewVerdict, "keywordOnly"> & Partial<Pick<ReviewRunResult, "decisionDisposition">>,
): string {
  if (verdict.decisionDisposition === "in_flight") return "HELD: identical review decision is already in flight";
  return verdict.keywordOnly ? "KEYWORD-ONLY: no proof was executed (no PR-head checkout)" : "";
}

/** W1-T233: shared ledger projection for the degraded reason and class. Both fields are absent
 * when materialization was never attempted. See {@link reviewLedgerLegibilityFields}. */
export function degradedReasonLedgerFields(materializationFailure?: MaterializationFailure): {
  degraded_reason?: string;
  degraded_reason_class?: MaterializationErrorClass;
} {
  return {
    degraded_reason: materializationFailure?.message,
    degraded_reason_class: materializationFailure?.errorClass,
  };
}

/** Stable, countable causes for review degradation or a held decision. */
export function reviewLedgerReasonFields(args: {
  decisionDisposition?: ReviewRunResult["decisionDisposition"];
  materializationFailure?: MaterializationFailure;
}): {
  review_reason?: "decision_in_flight" | "materialization_failure";
  review_reason_detail?: string;
  decision_disposition?: "in_flight";
  degraded_reason?: string;
  degraded_reason_class?: MaterializationErrorClass;
} {
  if (args.decisionDisposition === "in_flight") {
    return {
      review_reason: "decision_in_flight",
      review_reason_detail: "identical review decision is already in flight",
      decision_disposition: "in_flight",
    };
  }
  if (args.materializationFailure) {
    return {
      review_reason: "materialization_failure",
      review_reason_detail: `${args.materializationFailure.errorClass}: ${args.materializationFailure.message}`,
      ...degradedReasonLedgerFields(args.materializationFailure),
    };
  }
  return {};
}

/** W1-T14195: verify the local removal diff and, via ops, the receipt's record, its commit's
 * reachability from main and the moved_from blob. Unreadable evidence yields a named refusal. */
export async function readMoverRemoval(args: {
  headRefName: string; headRefOid: string; repoDir: string; stateDir: string;
  /** Test seams: the git runner over the subject checkout, the ops API, and the base ref the merge base is cut from. */
  git?: (args: string[]) => Promise<string>; api?: OpsCatalogApi; baseRef?: string;
}): Promise<MoverRemovalVerdict> {
  const run = args.git ?? defaultGitRunnerAsync(args.repoDir);
  const attempt = (gitArgs: string[]): Promise<string | undefined> => run(gitArgs).then(out => out, () => undefined);
  const mergeBase = (await attempt(["merge-base", args.baseRef ?? "origin/main", args.headRefOid]))?.trim();
  const log = mergeBase ? await attempt(["log", "-z", "--format=%B", `${mergeBase}..${args.headRefOid}`]) : undefined;
  const status = mergeBase ? await attempt(["diff", "--name-status", "-z", "--no-renames", mergeBase, args.headRefOid]) : undefined;
  const message = (log ?? "").split("\0").join("\n");
  const fields = status === undefined ? undefined : status.split("\0").filter(Boolean);
  const entries = fields !== undefined && fields.length % 2 === 0
    ? Array.from({ length: fields.length / 2 }, (_, i) => ({ status: fields[2 * i]!, path: fields[2 * i + 1]! })) : undefined;
  const parsed = parseMoverReceipts(message);
  // One merge-base blob read per receipt, taken before the sync verifier runs.
  const baseBlobs = new Map<string, string | undefined>();
  if ("receipts" in parsed && mergeBase) {
    for (const receipt of parsed.receipts) baseBlobs.set(receipt.path, (await attempt(["rev-parse", "--verify", `${mergeBase}:${receipt.path}`]))?.trim());
  }
  const publicHalf = { headRefName: args.headRefName, message, entries, baseBlobAt: (path: string) => baseBlobs.get(path) };
  const pub = verifyMoverRemovalPublic(publicHalf);
  if (!pub.ok) return { verified: false, reason: pub.reason, ...(pub.id === undefined ? {} : { id: pub.id }) };
  const destination = planDestinationRepository(args.stateDir);
  const named = destination.outcome === "named" ? `${destination.owner}/${destination.repo}` : undefined;
  // Every receipt must name the plan destination; only then is the ops repository read at all.
  if (pub.receipts.some(receipt => receipt.repository !== named)) return verifyMoverRemoval({ public: publicHalf, ops: { destination: named } });
  const api = args.api ?? defaultOpsCatalogApi();
  const reads: Record<string, MoverOpsRead> = {};
  const reachable = new Map<string, boolean>();
  for (const receipt of pub.receipts) {
    try {
      const file = await api(`repos/${named}/contents/${receipt.path}?ref=${receipt.commit}`) as { type?: unknown; encoding?: unknown; content?: unknown; sha?: unknown };
      if (!reachable.has(receipt.commit)) {
        const compare = await api(`repos/${named}/compare/${receipt.commit}...main`) as { status?: unknown };
        reachable.set(receipt.commit, compare.status === "ahead" || compare.status === "identical");
      }
      const isFile = file.type === "file" && file.encoding === "base64" && typeof file.content === "string";
      const text = isFile ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(file.content as string, "base64")) : undefined;
      if (text !== undefined && createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex") !== file.sha) throw new Error("ops blob differs from its sha");
      const movedFrom = text === undefined ? undefined : movedFromCommit(text);
      const publicBlob = movedFrom === undefined ? undefined : (await attempt(["rev-parse", "--verify", `${movedFrom}:${receipt.path}`]))?.trim();
      reads[receipt.id] = { text, reachableFromMain: reachable.get(receipt.commit) === true, publicBlobAtMovedFrom: publicBlob };
    } catch (error) {
      // Any failed read is `ops-read-unreadable`, a refusal: the error text may carry private ops paths, so it is not kept.
      void error;
      reads[receipt.id] = "unreadable";
    }
  }
  return verifyMoverRemoval({ public: publicHalf, ops: { destination: named, reads } });
}

/** W1-T70: inject reviewCommand's GitHub, config, worktree and review boundaries to test
 * criteria resolution offline. Spread overrides onto existing production bindings so coverage
 * does not acquire an unreachable default branch or wrapper. */
export interface ReviewCommandDeps {
  economyReplay?: { entry: EconomyReplayCase; tier: "mount-tier" | "economy-first" };

  gatePosture?: GatePostureRuntime & { spawn?: typeof spawnWorker };
  /** W1-T15005: test seam for the claim's process-local liveness key; the outer command releases it in finally. */
  onReviewClaim?: (release: () => void) => void;
  taskLookup?: TaskLookupOptions;
  /** W1-T14195: the mover-removal read; the real two-repository read by default. */
  readMoverRemoval?: typeof readMoverRemoval;
  disarm?: (prUrl: string) => DisarmOutcome | void;
  /** W1-T16994: the review's arm and instance mode, for a fresh and a replayed pass alike; the live ones by default. */
  arm?: (prUrl: string, taskId: string) => ArmOutcome | Promise<ArmOutcome>;
  repoMode?: "shadow" | "live";
  onPhase?: (phase: string) => void;
  planLintRetryHead?: string;
  /** Bounded admission identity, separate from the existing worker/run and ownership conventions. */
  reviewAttemptId?: string;
  /** Test-only path for start-phase rows emitted before config is available or when its ledger is unreadable. */
  startPhasesLedgerPath?: string;
  contributorAdmission?: AdmissionObserver;
  fetchView?: (args: string[]) => unknown;
  /** W1-T15438: the record-only path's code-sha read (called once, first), post-judge head read, record-row append and
   *  pinned diff read; injectable so tests stay offline. */
  loadedCodeSha?: () => string | null;
  rereadHeadSha?: (prUrl: string) => string | Promise<string>;
  appendLedgerWhole?: typeof appendLedgerWhole;
  pinnedDiffExec?: GhAsyncExecutor;
  /** Shared status/review history reader, injectable so command tests stay offline. */
  readReviewStatusHistory?: ReviewStatusHistoryReader;
  loadConfig?: () => Config;
  materialize?: ReviewCommandHost["materializeReviewWorktree"];
  withMaterialized?: typeof withMaterializedWorktree;
  /** W1-T11341: awaited by default, so an in-process review's base git never holds the daemon loop; a sync fake still fits. */
  buildBaseProof?: (criteria: Parameters<typeof buildBaseProofDirAsync>[0], headCheckoutDir: string) => BaseProofDir | Promise<BaseProofDir>;
  runReview?: (args: Parameters<typeof runReview>[1]) => ReturnType<typeof runReview>;
  /** W1-T15439 test seam: reads `--post-record`'s file. Default {@link readReviewDecisionRecord}. */
  readDecisionRecord?: (path: string, request: ReviewDecisionRequest) => ReturnType<typeof readReviewDecisionRecord>;
  postStatus?: typeof postReviewStatusGuarded;
  /** W1-T14902: posts pending naming an unread task hold when the task catalog is unreadable. Under the test runner the
   *  default posts nothing, so a fixture that reaches this exit never shells out to the real `gh`; inject to observe it. */
  publishUnreadHold?: typeof publishUnreadTaskCatalogHold;
  /** W1-T17021: the arm step's refresh, asked before the reviewer. Off under the test runner unless injected, as above. */
  refreshBeforeReview?: typeof refreshHeadBeforeReview;
  reviewerCodeFreshness?: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>;
  /** W1-T913: injectable so a test can observe the pending post without a real `gh` spawn — see
   *  `postReviewPending`'s call site below. Defaults to the real {@link postReviewPending}. */
  postReviewPending?: typeof postReviewPending;
  /** W1-T18701: keeps this command's claim renewed on GitHub until the returned call. Off under the test runner unless
   *  injected; otherwise {@link claimRenewalForLogin} decides. */
  renewClaim?: RenewReviewClaim;
  /** W1-T17997 test seam: the trusted read of a posted verdict's record. Default {@link readReviewEvidenceRecord}. */
  readReviewEvidenceRecord?: typeof readReviewEvidenceRecord;
  /** REST reader for the pending claim's combined status and newest history entry. */
  fetchPendingStatus?: GhApiFetcher;
  /** W1-T2511: fetch before criteria resolution. {@link ReviewWorktreeDeps.fetch} uses the same
   * default, so materialization can repeat a successful fetch without another full fetch. */
  fetchHead?: (repoDir: string, prNumber: number, headSha?: string) => unknown;
  /** W1-T18708: fetch one commit that the pull request may no longer hold. Default {@link fetchReviewCommit}. */
  fetchCommit?: (repoDir: string, sha: string) => unknown;
  /** The CLI verb defaults to semantic through operatorReviewArgs; internal callers that pass no flag stay deterministic. */
  executionMode?: "deterministic" | "semantic";
  /** Providers to avoid on a re-admitted review after a reviewer-unavailable result. */
  excludeProviders?: SpawnWorkerArgs["excludeProviders"];
  /** W1-T18278: the sweep's reading showed no pass on this head when it chose this review (#23387: that reading was three
   *  minutes old at the start), so any pass found now is newer than the choice and only its trust decides. */
  noPassWhenChosen?: boolean;
  /** Set when a fix round asked for this review and waits for it: the round's process, whose own branch claim must not
   *  stand the review down. A claim that any other process holds still does. */
  askedByFixPid?: number;
  /** The pull request's own commits' `Co-authored-by` values, for the cross-lab reviewer; default {@link readPrCoAuthors}. */
  readCoAuthors?: (repoDir: string, headSha: string) => Promise<string[]>;
  /** W1-T3115: the sweep already proved this from GitHub's complete material file list. Carry
   *  that fact across the process boundary instead of making reviewCommand reclassify with the
   *  narrower emitter-ledger evidence available here. Undefined preserves the operator CLI. */
  planOnlyFiling?: boolean;
  /** Test-only escape hatch for older injected reviewCommand fixtures that use `--repo` merely to
   * avoid the live `resolveOwnerRepo()` read. Production callers never set this; explicit target
   * reviews validate the managed clone before target data is read. */
  enforceReviewSubjectCheckout?: boolean;
  resolveOwnerRepo?: typeof resolveOwnerRepo;
  /** W1-T4933: brings an explicit target's managed checkout install in line with its lockfile before proofs run; default {@link stagedInstall}. */
  refreshSubjectInstall?: (repoDir: string) => void;
  /** The freshness gate's reading taken immediately before this review began; see
   *  {@link reviewerFreshnessForPublication}. Absent, a review judged by this code takes its own at start. */
  reviewStartFreshness?: ReviewerCodeFreshness;
  /** W1-T9727: set by `--judge-at-own-start` (the fresh-tree child); names its admission on the refusal row. */
  judgeAtOwnStart?: boolean;
  /** W1-T19296: ends a comparison review when a container restart waits. A review that publishes never has one. */
  comparisonRestart?: AbortSignal;
}

type ReviewSubjectFailureReason =
  | "review-subject-missing"
  | "review-subject-not-git"
  | "review-subject-origin-mismatch";

export type ReviewSubjectCheckout =
  | { ok: true; repoDir: string; explicitTarget: boolean }
  | { ok: false; reason: ReviewSubjectFailureReason; message: string; repoDir: string; explicitTarget: true };

function parseOwnerRepoFromOriginUrl(url: string): { owner: string; repo: string } | undefined {
  const m = url.trim().match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/);
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

function ownerRepoEqual(a: { owner: string; repo: string }, b: { owner: string; repo: string }): boolean {
  return a.owner === b.owner && a.repo === b.repo;
}

/** A satellite catalog holding this repository's tasks needs its public plan to resolve dependencies. */
export function planLintCodeRootFor(args: {
  satelliteTarget: boolean; reviewerRepository: string | undefined; headTaskRepos: readonly string[]; reviewerCheckout: string;
}): string | undefined {
  return args.satelliteTarget && args.reviewerRepository?.trim() &&
    args.headTaskRepos.some(repo => taskTargetsRepo(repo, args.reviewerRepository)) ? args.reviewerCheckout : undefined;
}

export function resolveReviewSubjectCheckout(host: ReviewCommandHost, args: {
  config: Config;
  rest: string[];
  self: { owner: string; repo: string };
  target: { owner: string; repo: string };
  controllerRepoRoot?: string;
  git?: (repoDir: string, argv: string[]) => string;
  exists?: (path: string) => boolean;
  isDirectory?: (path: string) => boolean;
}): ReviewSubjectCheckout {
  const controllerRepoRoot = args.controllerRepoRoot ?? repoRoot;
  const explicitRepo = flagValue(args.rest, "--repo") !== undefined;
  if (!explicitRepo || ownerRepoEqual(args.self, args.target)) {
    return { ok: true, repoDir: controllerRepoRoot, explicitTarget: explicitRepo };
  }

  const repoDir = join(args.config.root, "repos", args.target.repo);
  const exists = args.exists ?? existsSync;
  const isDirectory =
    args.isDirectory ??
    ((path: string) => {
      try {
        return lstatSync(path).isDirectory();
      } catch (e) {
        // Unstatable is equivalent to absent for this clone validation.
        return false;
      }
    });
  const git = args.git ?? host.reviewSubjectGit;

  if (!exists(repoDir) || !isDirectory(repoDir)) {
    return {
      ok: false,
      reason: "review-subject-missing",
      message: `explicit review target ${args.target.owner}/${args.target.repo} has no managed checkout at ${repoDir}`,
      repoDir,
      explicitTarget: true,
    };
  }

  try {
    if (git(repoDir, ["rev-parse", "--is-inside-work-tree"]).trim() !== "true") {
      return {
        ok: false,
        reason: "review-subject-not-git",
        message: `explicit review target ${args.target.owner}/${args.target.repo} checkout at ${repoDir} is not a git work tree`,
        repoDir,
        explicitTarget: true,
      };
    }
  } catch (e) {
    return {
      ok: false,
      reason: "review-subject-not-git",
      message:
        `explicit review target ${args.target.owner}/${args.target.repo} checkout at ${repoDir} is not readable as a git work tree: ` +
        String((e as Error)?.message ?? e),
      repoDir,
      explicitTarget: true,
    };
  }

  let origin;
  try {
    origin = parseOwnerRepoFromOriginUrl(git(repoDir, ["config", "--get", "remote.origin.url"]));
  } catch (e) {
    // An unreadable origin is reported below as an origin mismatch, never a controller fallback.
    origin = undefined;
  }
  if (!origin || !ownerRepoEqual(origin, args.target)) {
    const observed = origin ? `${origin.owner}/${origin.repo}` : "unreadable";
    return {
      ok: false,
      reason: "review-subject-origin-mismatch",
      message:
        `explicit review target ${args.target.owner}/${args.target.repo} checkout at ${repoDir} has origin ${observed}`,
      repoDir,
      explicitTarget: true,
    };
  }

  return { ok: true, repoDir, explicitTarget: true };
}

export function reviewSubjectFallbackAllowed(deps: ReviewCommandDeps): boolean {
  if (deps.enforceReviewSubjectCheckout === true) return false;
  return (
    deps.fetchView !== undefined ||
    deps.fetchHead !== undefined ||
    deps.materialize !== undefined ||
    deps.runReview !== undefined ||
    deps.postReviewPending !== undefined
  );
}

/** Compare the resolver's recorded plan tree with origin/main. Use the existing PR identity from resolvePlanCriteriaAtHead so only main needs a new git read. */
export function planTreeIsBehindMain(host: ReviewCommandHost, source: string, repoDir: string): boolean {
  const planTreeSha = /(?:^|\s)plan\/tasks\.d\/@([0-9a-f]{12,40})(?:\s|$)/.exec(source)?.[1];
  if (!planTreeSha) return false;

  try {
    const mainPlanTreeSha = host.readMainPlanTreeSha(repoDir);
    return !mainPlanTreeSha.startsWith(planTreeSha);
  } catch {
    // The advisory must not turn an otherwise reviewable PR into a failure when main is unreadable.
    return false;
  }
}

/** W1-T15438: removes a record this run wrote but could not row. A removal that fails is named on stderr: the run exits 1 regardless. */
function removeRecord(path: string, remove: (path: string) => void = (p) => rmSync(p, { force: true })): void {
  try {
    remove(path);
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    console.error(`rmd review: the record at ${path} could not be removed (${reason})`);
  }
}

/** W1-T15438 C4: the sha of the code this process loaded, read as this module is evaluated: in a bundle, right after
 *  the one file holding every module was read, and before any verb runs or awaits. A checkout fast-forwarded later
 *  (during startup, a GitHub read or the judge) cannot change it, as a later first read would. */
export const REVIEW_CODE_SHA_AT_LOAD: string | null = loadedReviewerCodeSha();
const codeShaAtLoad = (): string | null => REVIEW_CODE_SHA_AT_LOAD;

/** W1-T15438 C4: the freshness of the code that judged (`loaded`), from a reading of the checkout and origin/main.
 *  The reading's own verdict applies only when the checkout it read IS the loaded code; otherwise the loaded code is
 *  compared with origin/main directly, and any difference is stale. A later checkout read never vouches for it. */
export function loadedReviewerCode(loaded: string | null, read: ReviewerCodeFreshness): ReviewerCodeReading {
  if (read.status === "unreadable") return { status: "unreadable", reason: read.reason };
  if (loaded === null) return { status: "unreadable", reason: "the sha of the code this process loaded is unreadable" };
  if (loaded === read.originMainSha || (read.codeSha === loaded && read.status === "fresh")) return { status: "fresh", codeSha: loaded };
  if (read.codeSha === loaded) return { status: "stale", codeSha: loaded, reason: `origin/main is ${read.originMainSha}` };
  return { status: "stale", codeSha: loaded, reason: `this process judged with ${loaded.slice(0, 12)}; the checkout moved to ` +
    `${read.codeSha.slice(0, 12)} and origin/main is ${read.originMainSha.slice(0, 12)}` };
}

/** W1-T15438 C1: the PR's base sha from either PR read: REST's `base.sha` (a number or URL) or `gh pr view`'s
 *  `baseRefOid` (a branch name). Anything but a full sha is no base sha. */
export function prBaseSha(raw: unknown): string | undefined {
  const row = raw as { base?: { sha?: unknown }; baseRefOid?: unknown } | null;
  const sha = row?.base?.sha ?? row?.baseRefOid;
  return typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

/** W1-T15438 C1: the PR read a record-only review issues. A branch name is read with `gh pr view --json`, whose field
 *  list names no base sha, so the pinned diff would be refused: the record-only read asks for `baseRefOid` too. */
export function recordOnlyViewArgs(args: string[]): string[] {
  const at = args.indexOf("--json");
  if (args[0] !== "pr" || at < 0 || args[at + 1] === undefined) return args;
  const fields = args[at + 1]!.split(",");
  return fields.includes("baseRefOid") ? args
    : [...args.slice(0, at + 1), [...fields, "baseRefOid"].join(","), ...args.slice(at + 2)];
}

/** A decision digest bound to a hosted-proof receipt: the bare sha-256 hex a record carries (W1-T15438 B). */
export function hostedProofDecisionDigest(decisionDigest: string, hostedProofReceipt: unknown): string {
  return createHash("sha256").update(JSON.stringify({ decisionDigest, hostedProofReceipt })).digest("hex");
}

/** W1-T14974: a decision digest bound to the ops task's merge-base scope read. A verdict recorded while that scope was
 *  unenforced (unreadable or absent) is another decision than one judged against the record, so a retry after ops
 *  history becomes readable judges afresh instead of replaying it. No read (a public task, a plan-only or empty diff)
 *  keeps the digest exactly as it was. */
export function opsScopeDecisionDigest(decisionDigest: string, scope: OpsMergeBaseScope | undefined): string {
  if (scope === undefined) return decisionDigest;
  const files = scope.outcome === "found" ? [...(scope.files ?? [])].sort() : null;
  return createHash("sha256").update(JSON.stringify({ kind: "ops-merge-base-scope-v1", decisionDigest, outcome: scope.outcome, files }))
    .digest("hex");
}

/** W1-T15438 C2: a record-only review's diff, pinned at both ends: GitHub's compare of the PR's base sha with the head
 *  the review input was hashed over. `gh pr diff` reads whatever the head is when it runs, so a push and a force-push
 *  back between the head reads could give the judge another head's diff. No base sha, no unpinned fallback: refused. */
export function pinnedPrDiffSource(input: { owner: string; repo: string; baseSha: string | undefined; headSha: string;
  repoRoot: string; exec?: GhAsyncExecutor }): PrDiffSource {
  return {
    api: async () => {
      if (input.baseSha === undefined) throw new Error("the PR read named no base sha, so no pinned diff can be read");
      return await ghTextAsync(["api", "-H", "Accept: application/vnd.github.diff",
        `repos/${input.owner}/${input.repo}/compare/${input.baseSha}...${input.headSha}`],
      { maxBuffer: 1 << 26, timeout: PR_DIFF_READ_TIMEOUT_MS }, input.exec);
    },
    local: () => localPrDiffAsync(input.repoRoot, input.headSha),
  };
}

/** W1-T15438: save the head, verdict, digests and publication-time code freshness for a posting host.
 * review.recorded distinguishes a postable verdict (0), a withhold (2) and a failed write (1). */
export async function writeRecordOnlyReview(args: {
  path: string;
  result: ShadowReviewResult;
  prUrl: string;
  owner: string;
  repo: string;
  prNumber: number;
  taskId: string;
  inputDigest: string;
  /** The head the input digest was computed over (the command's PR read). */
  hashedHeadSha: string;
  freshness: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>;
  /** The sha of the code this process loaded and judged with ({@link REVIEW_CODE_SHA_AT_LOAD}); a live HEAD read cannot vouch for it. */
  loadedCodeSha?: () => string | null;
  /** W1-T15438 C2: the PR's head re-read after the judge. The judge's diff read follows both earlier head reads, so a
   *  push between them gives a diff of another head; the head read after the judge then names that head. */
  rereadHeadSha?: () => string | Promise<string>;
  log: (step: string, extra?: Record<string, unknown>) => void;
  exit: Pick<ReviewExit, "as">;
  clock?: Pick<Clock, "date">;
  write?: typeof writeReviewDecisionRecord;
  remove?: (path: string) => void;
}): Promise<number> {
  let reviewerCode: ReviewerCodeReading;
  const disposition = (args.result as { decisionDisposition?: unknown }).decisionDisposition;
  const postable = recordWithheldReason(args.result) === null;
  // An identical decision in flight elsewhere judged nothing here: the record withholds, naming why. A head that moved
  // between the input digest and the judge's own read pairs one head's digest with another's verdict: withheld too.
  let after: string | undefined;
  let afterError: string | undefined;
  if (postable && args.rereadHeadSha !== undefined) {
    try { after = await args.rereadHeadSha(); } catch (error) {
      // Carried, not erased: a failed reread withholds the verdict below, naming this reason.
      afterError = String((error as Error)?.message ?? error);
    }
  }
  const result = disposition === "in_flight" && postable ? { ...args.result, verdictWithheld: args.result.summary }
    : args.result.headSha !== args.hashedHeadSha && postable
      ? { ...args.result, verdictWithheld: `the judged head ${args.result.headSha.slice(0, 12)} is not the head ` +
        `${args.hashedHeadSha.slice(0, 12)} the review input was hashed over; the PR moved during the review` }
    : afterError !== undefined && postable
      ? { ...args.result, verdictWithheld: `the head could not be re-read after the judge (${afterError}); the judged diff is unproven` }
    : after !== undefined && after !== args.result.headSha && postable
      ? { ...args.result, verdictWithheld: `the PR head moved to ${after.slice(0, 12)} after the judge read ` +
        `${args.result.headSha.slice(0, 12)}; the diff it judged may be the newer head's` }
      : args.result;
  try {
    // A replayed decision was judged by an earlier run, whose code this process cannot vouch for.
    if (disposition === "replayed") throw new Error("replayed an earlier decision; this process did not judge it");
    // The freshness read sees the checkout's live HEAD; only the code this process loaded judged the verdict.
    reviewerCode = loadedReviewerCode((args.loadedCodeSha ?? codeShaAtLoad)(), await args.freshness());
  } catch (error) {
    reviewerCode = { status: "unreadable", reason: String((error as Error)?.message ?? error) };
  }
  // W1-T15438 C5: the record is bound to the request it answers, so a reader serving any other request refuses it.
  const record = reviewDecisionRecord({ result, prUrl: args.prUrl, request: { owner: args.owner, repo: args.repo,
    prNumber: args.prNumber, headSha: args.hashedHeadSha, inputDigest: args.inputDigest }, taskId: args.taskId, reviewerCode,
  now: (args.clock ?? systemClock).date() });
  const fields = { pr_url: args.prUrl, head_sha: record.head_sha, request_head_sha: record.request_head_sha,
    state: record.verdict.state, withheld: record.withheld, reviewer_code_status: reviewerCode.status,
    review_decision_digest: record.review_decision_digest, record_path: args.path };
  try {
    (args.write ?? writeReviewDecisionRecord)(args.path, record);
  } catch (error) {
    args.exit.as("record-unwritten");
    // W1-T15919: the path is left alone. The write is whole or nothing, so any record there is an earlier complete decision, readable only for its own request (W1-T15438
    // C5). ENOSPC can refuse the ledger append too (one filesystem): the command still exits 1, naming both on stderr. W1-T15925: a stage the failed write could not
    // remove stays on disk; name it beside the record path.
    const { stage, stageError } = error as { stage?: unknown; stageError?: unknown };
    const refusal = typeof stage === "string" ? failedRecordCleanupRefusal(args.path, stage, String(stageError ?? "")) : undefined;
    const leftover = typeof stage === "string" ? { leftover_stage: stage, leftover_stage_error: String(stageError ?? ""),
      ...(refusal === undefined ? {} : { cleanup_refusal: refusal }) } : {};
    const leftoverNote = typeof stage !== "string" ? ""
      : `; ${refusal ?? `the staging file ${stage} could not be removed (${String(stageError ?? "")})`}`;
    try {
      args.log(REVIEW_RECORDED_STEP, { ...fields, written: false, error: String((error as Error)?.message ?? error), ...leftover });
    } catch (logError) {
      console.error(`rmd review: the record was not written (${String((error as Error)?.message ?? error)}) and its ` +
        `${REVIEW_RECORDED_STEP} row was refused too (${String((logError as Error)?.message ?? logError)})`);
    }
    if (typeof stage === "string") console.error(`rmd review: the record at ${args.path} was not written${leftoverNote}`);
    return 1;
  }
  try {
    args.log(REVIEW_RECORDED_STEP, { ...fields, written: true });
  } catch (logError) {
    // A record without its row is evidence the posting host cannot vouch for: neither stays, and the command exits 1.
    args.exit.as("record-unwritten");
    removeRecord(args.path, args.remove);
    console.error(`rmd review: the record's ${REVIEW_RECORDED_STEP} row was refused ` +
      `(${String((logError as Error)?.message ?? logError)}); the record at ${args.path} was removed`);
    return 1;
  }
  if (record.withheld !== null) { args.exit.as("record-withheld"); return 2; }
  return 0;
}

/** Run body and tear down its worktree even if body throws (W1-T175 leak class).
 * An absent path needs no cleanup, per {@link materializeReviewWorktree}. The injected teardown
 * lets a unit fixture exercise the throw path without live git (criterion 6). */
export async function withMaterializedWorktree<T>(
  worktreePath: string | undefined,
  repoDir: string,
  body: () => Promise<T>,
  remove: (repoDir: string, worktreePath: string) => void | Promise<void> = worktreeRemoveAsync,
): Promise<T> {
  try {
    return await body();
  } finally {
    if (worktreePath) {
      try {
        await remove(repoDir, worktreePath);
      } catch (e) {
        // Best-effort teardown: a removal failure must never mask `body`'s own result or throw — the ledger/console already carry the review's outcome; a stranded
        // worktree here is a startup-prune concern (pruneStaleRuns), never this command's job to retry.
        console.error(`(worktree teardown failed for ${worktreePath}: ${String((e as Error)?.message ?? e)})`);
      } finally {
        releaseReviewWorktree(worktreePath);
      }
    }
  }
}

type RenewReviewClaim = (claim: Omit<Parameters<typeof renewReviewClaimOnGitHub>[0], "io" | "lockOpts">) => () => void;

/** W1-T18701: a review that posts under a person's login keeps its claim renewed. The fleet's own app does not need it: its
 *  reviews write their heartbeats into the ledger the sweep reads. */
export function claimRenewalForLogin(env: NodeJS.ProcessEnv): RenewReviewClaim | undefined {
  if (env.GH_APP_ID) return undefined;
  return (claim) => keepReviewClaimRenewed(() => renewReviewClaimOnGitHub(claim),
    (reason) => console.log(`rmd review: the claim on ${claim.sha.slice(0, 7)} was not renewed — ${reason}`));
}

/** W1-T16993: `rmd review`'s default reviewer-code reading, of the harness checkout even when `--repo-root` names a product.
 *  W1-T17931: it judges the code this process loaded. A daemon's checkout can move under it, and a reading of that HEAD
 *  called old code fresh, ran the review here and signed its verdict with the newer commit. */
export function reviewerCodeFreshnessAtHarness(deps: ReviewerCodeFreshnessOptions = {}): Promise<ReviewerCodeFreshness> {
  return checkHarnessReviewerCodeFreshnessAsync(process.env, { loadedCodeSha: REVIEW_CODE_SHA_AT_LOAD, ...deps });
}

/** W1-T19296: a comparison review gates nothing, so it ends when a container restart waits for it. A review that posts its
 *  verdict, here or through a record another host posts, reads no such signal. `release` ends the polling with the review. */
export function comparisonRestartSignal(rest: string[], root: () => string, release: AbortSignal): AbortSignal | undefined {
  if (!rest.includes(REVIEWER_SHADOW_FLAG) || flagValue(rest, REVIEW_RECORD_ONLY_FLAG) !== undefined) return undefined;
  return recycleYieldSignal(root(), { release });
}

async function reviewerEconomyCommand(host: ReviewCommandHost, config: Config, calibrate: boolean): Promise<number> {
  const mounts = reviewMounts(repoRoot, resolveInstallRoot(config));
  const baseline = resolveClaudeModelAlias(resolveMount(mounts, "reviewer", "low").model, mounts.capabilities);
  const ledgerPath = ledgerPathFor(config);
  const stateDir = dirname(ledgerPath);
  if (calibrate) {
    const runId = `REVIEWER-CALIBRATION-${randomUUID()}`;
    const ports = calibrationPorts({
      stateDir, config, clock: systemClock, checkoutDir: repoRoot, ownStartFlag: host.JUDGE_AT_OWN_START_FLAG,
      spawnReview: (_, [pr, ...flags]) => reviewCommand(host, pr!, flags, { loadConfig: () => config }),
      optionFlags: opts => reviewOptionFlags(host, opts),
      async readUsage(config) {
        const capacity = await readClaudeProviderCapacity(config);
        return capacity.readable && capacity.windows.length > 0 ? { billingMode: "subscription",
          weekly: capacity.windows.map(window => ({ label: window.name, percentUsed: window.usedPercent,
            ...(typeof window.resetsAt === "string" ? { resetsAt: window.resetsAt } : {}) })) } : undefined;
      },
      readCapacity: (config, provider) => provider === "codex" ? readCodexCapacity(config)
        : provider === "claude" ? readClaudeProviderCapacity(config) : Promise.resolve(undefined),
      reservePercent: resolveProviderRoutingPolicy(config.root, config).reservePercent,
      headroomTiming: () => workerHeadroomTiming(systemClock.now()),
      splitPriorRows(rows) {
        const byStep = indexReviewerHistory(rows);
        return { cases: byStep.get(REVIEW_CALIBRATION_CASE_STEP) ?? [], results: byStep.get(REVIEW_CALIBRATION_RESULT_STEP) ?? [] };
      },
      log: row => appendLedger(ledgerPath, { run_id: runId, task_id: "REVIEWER-CALIBRATION",
        lane: "measurement-cadence", ...row, step: String(row.step) }),
      cashCaseReserveUsd: 1,
      casesPerPass: 2,
    });
    const result = await scoreReviewersAgainstKnownAnswers({ ...ports, models: async () => [
      { provider: "claude", model: baseline }, { provider: "codex", model: REVIEWER_ECONOMY_MODEL },
    ] });
    console.log(JSON.stringify(result, null, 2));
    return result.ran > 0 ? 0 : 2;
  }
  const cases = await readReviewerReplayCases(stateDir, 10, readReviewHistory);
  const replay = await compareReviewerReplay(cases, async (entry, tier): Promise<EconomyReplaySample> => {
    const started = systemClock.now();
    const since = systemClock.iso();
    const [owner, repo, , number] = new URL(entry.prUrl).pathname.split("/").slice(1);
    const attemptId = `review-PR${number}-${randomUUID()}`;
    const code = await reviewCommand(host, number!, ["--repo", `${owner}/${repo}`, REVIEWER_SHADOW_FLAG,
      CALIBRATION_HEAD_FLAG, entry.headSha], {
      loadConfig: () => config, executionMode: "semantic", reviewAttemptId: attemptId, economyReplay: { entry, tier },
    });
    const rows = await readCalibrationAttemptRows(stateDir, attemptId, since);
    const calls = rows.filter(row => row.step === reviewerShadowStep("review.reviewer", true));
    const verdict = rows.findLast(row => row.step === reviewerShadowStep(REVIEWER_SHADOW_VERDICT_STEP, true));
    const ranExpected = calls.length > 0 && (tier === "mount-tier" || calls.every(row => row.provider === "codex" &&
      (row.served_model ?? row.routed_model ?? row.model) === REVIEWER_ECONOMY_MODEL));
    const criteria = (code === 0 || code === 2) && ranExpected && verdict?.reviewer_outcome === "success" && verdict.state !== "pending"
      ? verdict.criteria as EconomyReplaySample["criteria"] : undefined;
    return { criteria, durationMs: systemClock.now() - started };
  });
  const enabled = replay.passes ? await readReviewerStartRows(ledgerPath, baseline, "", readReviewHistory, replay) : [];
  console.log([
    `| Replay (${replay.replay_size} heads, ${replay.compared_criteria} criterion comparisons) | Disagreement | Withheld | Duration (ms) |`,
    "| --- | --- | --- | --- |",
    `| Mount tier | ${replay.mount_disagreement_rate ?? "unmeasured"} | ${replay.mount_withheld} | ${replay.mount_duration_ms.join(", ")} |`,
    `| Luna | ${replay.luna_disagreement_rate ?? "unmeasured"} | ${replay.luna_withheld} | ${replay.luna_duration_ms.join(", ")} |`,
  ].join("\n"));
  if (!replay.passes) console.log("Reviewer economy replay did not pass.");
  else if (enabled.length === 0) console.log("Reviewer economy remains disabled. A fresh passing calibration is required.");
  return enabled.length > 0 ? 0 : 2;
}

export async function reviewCommand(host: ReviewCommandHost, prArg: string, rest: string[] = [], deps: ReviewCommandDeps = {}, exit?: ReviewExit): Promise<number> {
  // W1-T15438 C4: a record-only review reads the sha of the code this process loaded FIRST, before any await, and
  // carries the value: a checkout fast-forwarded during any later read is then recorded as moved, never as the judge.
  if (exit === undefined && flagValue(rest, REVIEW_RECORD_ONLY_FLAG) !== undefined) {
    const loaded = (deps.loadedCodeSha ?? codeShaAtLoad)();
    deps = { ...deps, loadedCodeSha: () => loaded };
  }
  if (exit === undefined && (prArg === "economy-replay" || prArg === "economy-calibrate")) {
    return reviewerEconomyCommand(host, (deps.loadConfig ?? loadConfig)(), prArg === "economy-calibrate");
  }
  if (exit === undefined) {
    let releaseReview: (() => void) | undefined;
    const ended = new AbortController();
    try {
      const comparisonRestart = deps.comparisonRestart ?? comparisonRestartSignal(rest, () => (deps.loadConfig ?? loadConfig)().root, ended.signal);
      return await reportingReviewExit(rest, (opened) => reviewCommand(host, prArg, rest,
        { ...deps, ...(comparisonRestart === undefined ? {} : { comparisonRestart }), onReviewClaim: (release) => { releaseReview = release; deps.onReviewClaim?.(release); } }, opened));
    } finally {
      ended.abort();
      releaseReview?.();
    }
  }
  const { acceptedReviewAttemptId, materializeReviewWorktree, realDeps, reviewPostedDescription } = host;
  const laneSignal = currentReviewSignal();
  const restart = deps.comparisonRestart;
  const signal = laneSignal && restart ? AbortSignal.any([laneSignal, restart]) : laneSignal ?? restart;
  // W1-T11261: time every step before the first ledger row; a step that throws still records its elapsed time and error class.
  const commandStartedAt = systemClock.now();
  const startPhases: Record<string, unknown> = {};
  const recordStartPhase = (name: string, startedAt: number, error?: unknown): void => {
    startPhases[`${name}_ms`] = systemClock.now() - startedAt;
    if (error !== undefined) startPhases[`${name}_error`] = error instanceof Error ? error.constructor.name : typeof error;
  };
  deps = { ...reviewOptionsFromFlags(host, rest), ...deps };
  const phaseFileWriter = deps.onPhase === undefined ? reviewPhaseFileWriter(rest) : undefined;
  if (phaseFileWriter !== undefined) deps = { ...deps, onPhase: phaseFileWriter };
  const {
    fetchView,
    loadConfig: loadConfigDep,
    materialize,
    withMaterialized,
    buildBaseProof,
    runReview: runReviewDep,
    postStatus: postStatusDep,
    reviewerCodeFreshness: reviewerCodeFreshnessDep,
    postReviewPending: postReviewPendingDep,
    fetchHead,
    executionMode,
    planOnlyFiling,
    excludeProviders: callerExcludeProviders,
    noPassWhenChosen,
    readCoAuthors,
    readMoverRemoval: readMoverRemovalDep,
  } = {
    fetchView: ghJson,
    loadConfig,
    materialize: materializeReviewWorktree,
    withMaterialized: withMaterializedWorktree,
    buildBaseProof: buildBaseProofDirAsync,
    runReview: runReview.bind(null, host),
    postStatus: postReviewStatusGuarded,
    reviewerCodeFreshness: () => reviewerCodeFreshnessAtHarness(),
    postReviewPending,
    fetchHead: host.reviewWorktreeAsync?.fetch ?? realDeps().reviewWorktree.fetch,
    executionMode: "deterministic" as const,
    readMoverRemoval,
    readCoAuthors: readPrCoAuthors,
    ...deps,
  };

  // W1-T12d: --repo selects the target owner and repository. Otherwise both the status target
  // and the PR read default to this checkout, which prevented gating sandbox PRs.
  let defaults: { owner: string; repo: string } | undefined;
  let defaultsFailure: ReturnType<typeof asOwnerRepoUnresolvable> | undefined;
  try {
    defaults = (deps.resolveOwnerRepo ?? resolveOwnerRepo)();
  } catch (e) {
    const reason = asOwnerRepoUnresolvable(e, repoRoot);
    defaultsFailure = reason;
  }
  if (defaultsFailure && !(flagValue(rest, "--repo") ?? "").includes("/")) {
    console.error(`rmd review: ${defaultsFailure.message}`);
    exit.as("repo-unresolvable");
    return 1;
  }
  const selfTarget = defaults ?? { owner: "", repo: "" };
  const { owner, repo } = resolveReviewTarget(selfTarget, rest);
  // W1-T265: reviewViewArgs selects REST when possible. mapRestPr normalizes those rows to the
  // same fields as gh pr view, which still serves bare branches. W1-T15438 C1 requests the base for recording.
  const args = reviewViewArgs(owner, repo, prArg);
  const readArgs = flagValue(rest, REVIEW_RECORD_ONLY_FLAG) === undefined ? args : recordOnlyViewArgs(args);
  // W1-T15037: the own-start reading comes before the first gh read, whose read-cadence lock can wait for many minutes; main moving during that wait is the same case as
  // the W1-T9727 admission wait, not stale code. W1-T19230: a review with no gate before it takes one too, or a merge during its reviewer's minutes refuses the finished
  // verdict. A caller that replaces the worktree or the reviewer and names no reader runs its own steps; this code's age is moot.
  const judgedByThisCode = deps.judgeAtOwnStart === true || deps.reviewerCodeFreshness !== undefined ||
    (deps.materialize === undefined && deps.runReview === undefined);
  const ownStartReading = deps.reviewStartFreshness ??
    (judgedByThisCode ? await ownStartFreshness(reviewerCodeFreshnessDep) : undefined);
  const raw = await (deps.fetchView ?? ghJsonAsync)(readArgs);
  exit.step = "setup";
  // Reject closed PRs from the live REST row before building a worktree. The guarded post checks again.
  const calibrationCase = reviewPrNumber(prArg) !== undefined && isCalibrationCaseOf(rest, raw as RestPullRow);
  if (reviewPrNumber(prArg) !== undefined && (raw as RestPullRow).state === "closed" && !calibrationCase) {
    // The decline is a review outcome too: ledger it so a skipped closed PR is not a silent gap.
    const closed = raw as RestPullRow;
    appendLedger(ledgerPathFor(loadConfigDep()), {
      run_id: `review-PR${closed.number}-${Date.now()}`, task_id: `PR-${closed.number}`, lane: "review",
      step: "review.skipped_closed_before_review", pr_number: closed.number, pr_url: closed.html_url,
      head_sha: closed.head?.sha, merged: typeof closed.merged_at === "string",
    });
    console.log(`rmd review: PR #${prArg} closed before review; no verdict posted`);
    exit.as("closed-before-review");
    return 2;
  }
  const refusal = headRepositoryRefusal(raw as object, owner, repo);
  if (refusal !== undefined) {
    const pr = reviewPrNumber(prArg) !== undefined ? mapRestPr(raw as RestPullRow) : raw as Pick<OpenPrRest, "number" | "url" | "headRefOid">;
    leftToPersonRecorder(ledgerPathFor(loadConfigDep()), "review")({ number: pr.number, url: pr.url, headSha: pr.headRefOid }, refusal);
    console.error(`rmd review: PR #${pr.number} is left to a person: ${refusal}; no verdict posted`);
    exit.as("left-to-person");
    return 2;
  }
  const view = (reviewPrNumber(prArg) !== undefined ? mapRestPr(raw as RestPullRow) : raw) as {
    createdAt?: string;
    headRefOid: string;
    headRefName: string;
    body: string;
    url: string;
    number: number;
  };
  let body = view.body ?? "";
  const reportBody = body;
  const runId = `review-PR${view.number}-${Date.now()}`;
  // W1-T15030: while this command runs, its run is live in this process, so its claim is never read as orphaned.
  exit.release?.();
  exit.release = holdReviewRunLive(runId);
  const reviewAttemptId = acceptedReviewAttemptId(deps.reviewAttemptId, view.number);
  // W1-T15438: a record-only review judges as the shadow does and writes the decision for another host to post.
  const recordOnlyPath = flagValue(rest, REVIEW_RECORD_ONLY_FLAG);
  const shadow = rest.includes(REVIEWER_SHADOW_FLAG) || recordOnlyPath !== undefined;
  // W1-T15438 C4: the code sha this process loaded (REVIEW_CODE_SHA_AT_LOAD, or the command's seam, read at its entry),
  // carried from here to the record: a checkout moved during the review never stands in for the code that judged.
  const loadedAtStart = recordOnlyPath !== undefined ? (deps.loadedCodeSha ?? codeShaAtLoad)() : null;
  // W1-T15448: a shadow pinned to a head judges that head or nothing. GitHub can advance an open pull request after the live review it shadows posted, and this command
  // reads the CURRENT head. W1-T18708: a comparison shadow then judges its own head, with that head's commit and diff, and records the comparison only. A record-only
  // review, whose decision another host posts, still judges nothing.
  const pinnedHead = shadow ? flagValue(rest, CALIBRATION_HEAD_FLAG) : undefined;
  const judgesMovedHead = pinnedHead !== undefined && /^[0-9a-f]{40}$/i.test(pinnedHead) && pinnedHead !== view.headRefOid && recordOnlyPath === undefined;
  if (pinnedHead !== undefined && pinnedHead !== view.headRefOid) {
    appendLedger(ledgerPathFor(loadConfigDep()), {
      run_id: runId, task_id: `PR-${view.number}`, lane: "review", step: reviewerShadowStep(REVIEW_SHADOW_HEAD_MOVED_STEP, true),
      pr_number: view.number, pinned_head_sha: pinnedHead, current_head_sha: view.headRefOid, judged: judgesMovedHead,
      ...(reviewAttemptId === undefined ? {} : { review_attempt_id: reviewAttemptId }),
    });
    if (!judgesMovedHead) {
      console.log(`rmd review: PR #${view.number} moved from ${pinnedHead} to ${view.headRefOid}; the pinned shadow judged nothing`);
      exit.as("shadow-head-moved");
      return 2;
    }
    view.headRefOid = pinnedHead;
  }
  const startPhasesStep = reviewerShadowStep("review.start_phases", shadow);
  const inputDigest = reviewInputDigest(view.headRefOid, body);
  if (deps.economyReplay && (view.headRefOid !== deps.economyReplay.entry.headSha ||
    inputDigest !== deps.economyReplay.entry.inputDigest)) {
    console.log(`rmd review: PR #${view.number} has different replay inputs`);
    return 2;
  }
  // W1-T15439: a decision judged elsewhere, posted here after this host's own claims and guards. Never with a shadow.
  const postRecordPath = flagValue(rest, REVIEW_POST_RECORD_FLAG);
  let recordedDecision: ReviewDecisionRecord | undefined;
  if (postRecordPath !== undefined) {
    const request = { owner, repo, prNumber: view.number, headSha: view.headRefOid, inputDigest };
    const read = shadow ? { ok: false as const, reason: `${REVIEW_POST_RECORD_FLAG} cannot run with a shadow or ${REVIEW_RECORD_ONLY_FLAG}` }
      : (deps.readDecisionRecord ?? readReviewDecisionRecord)(postRecordPath, request);
    if (!read.ok) {
      console.error(`rmd review: ${REVIEW_POST_RECORD_FLAG} ${postRecordPath} refused: ${read.reason}`);
      exit.as("record-unreadable");
      return 1;
    }
    recordedDecision = read.record;
  }
  const fallbackStartPhasesLedgerPath = deps.startPhasesLedgerPath ?? ledgerPathFor({ root: join(homedir(), "Remudero") });
  let startPhasesRowWritten = false;
  const writeStartPhases = (path: string, taskId: string): void => {
    if (startPhasesRowWritten) return;
    const row = {
      run_id: runId, task_id: taskId, step: startPhasesStep, lane: "review",
      ...(reviewAttemptId === undefined ? {} : { review_attempt_id: reviewAttemptId, review_input_digest: inputDigest }),
      head_sha: view.headRefOid, total_ms: systemClock.now() - commandStartedAt, ...startPhases,
      ...reviewerHealthRowFields("review.start_phases", flagValue(rest, REVIEWER_INCIDENT_FLAG)),
    };
    try {
      appendLedger(path, row);
    } catch (error) {
      if (path === fallbackStartPhasesLedgerPath) throw error;
      appendLedger(fallbackStartPhasesLedgerPath, row);
    }
    startPhasesRowWritten = true;
  };
  const startPhaseHandlers = <T>(name: string, startedAt: number, path: string, taskId: string): [(value: T) => T, (error: unknown) => never] => [
    value => { recordStartPhase(name, startedAt); return value; },
    error => { recordStartPhase(name, startedAt, error ?? "thrown"); writeStartPhases(path, taskId); throw error; },
  ];
  const configLoadStartedAt = systemClock.now();
  let config: Config;
  try {
    config = loadConfigDep();
    recordStartPhase("config_load", configLoadStartedAt);
  } catch (e) {
    recordStartPhase("config_load", configLoadStartedAt, e ?? "thrown");
    writeStartPhases(fallbackStartPhasesLedgerPath, `PR-${view.number}`);
    throw e;
  }
  const ledgerPath = ledgerPathFor(config);
  // W1-T14947: before anything else this run does, reap the review locks whose owner this container proves gone, so a
  // recycle refusal that named one settles (see reclaimDeadReviewLocks).
  if (!shadow) reclaimDeadReviewLocks(join(config.root, "state", "inflight"));
  const ledgerReadStartedAt = systemClock.now();
  let reviewLedger: ReturnType<typeof readLedgerLines>;
  try {
    reviewLedger = readLedgerLines(ledgerPath);
    recordStartPhase("ledger_read", ledgerReadStartedAt);
  } catch (e) {
    recordStartPhase("ledger_read", ledgerReadStartedAt, e ?? "thrown");
    writeStartPhases(ledgerPath, `PR-${view.number}`);
    throw e;
  }

  // Criteria: task trailer → tasks.yaml; else the PR body's Acceptance: block.
  let criteria: AcceptanceCriterion[] = [];
  let source = "NONE (fail closed — nothing to judge is never a pass)";
  const reviewPlanOnlyFiling = planOnlyFiling ?? isPlanOnlyFilingPr(reviewLedger, view.url);
  let taskId = resolveReviewTaskId(
    body,
    view.headRefName,
    reviewPlanOnlyFiling,
  );
  let reviewKey = reviewLedgerKeyFor(taskId, view.number);
  // W1-T10269: a shadow review publishes nothing and its rows are renamed; every terminal row names the judging code's sha.
  let startFailure: string | undefined;
  let semanticIncomplete: string | undefined;
  const log = (step: string, extra: Record<string, unknown> = {}) => {
    if (step === "review.semantic_incomplete" && extra.reviewer_outcome === REVIEWER_START_FAILED_OUTCOME) startFailure = String(extra.reason);
    if (step === "review.semantic_incomplete") semanticIncomplete = String(extra.reason);
    // W1-T15438: the record-only row is the posting host's evidence, not a shadow row, so it keeps its name.
    const whole = (step === REVIEW_RECORDED_STEP ? deps.appendLedgerWhole ?? appendLedgerWhole : appendLedgerWhole)(ledgerPath, {
      run_id: runId, task_id: reviewKey, step: step === REVIEW_RECORDED_STEP || step === REVIEWER_ECONOMY_ESCALATED ? step : reviewerShadowStep(step, shadow), lane: "review",
      ...(reviewAttemptId === undefined ? {} : { review_attempt_id: reviewAttemptId, review_input_digest: inputDigest }), ...extra,
      // PR-21708: a record-only judge's withhold is a real review attempt; a comparison shadow's is only a diagnostic.
      ...(recordOnlyPath !== undefined && RECORD_ONLY_MARKED_STEPS.has(step) ? { record_only: true } : {}),
      ...reviewerHealthRowFields(step, flagValue(rest, REVIEWER_INCIDENT_FLAG)) });
    if (step === REVIEW_RECORDED_STEP && !whole) {
      throw new Error(`the ${REVIEW_RECORDED_STEP} row was written short to ${ledgerPath}; it may be torn`);
    }
  };
  const adoptionComment = flagValue(rest, "--admission-adopt-comment");
  if (!shadow) {
    await observeAdmissionDisposition(config.contributorAdmission,
      { owner, repo, prNumber: view.number, headSha: view.headRefOid }, config.root, log,
      adoptionComment === undefined ? undefined : Number(adoptionComment));
    await (deps.contributorAdmission ?? ((target, action) => observeContributorAdmission(config.contributorAdmission, target, action, log)))
      ({ owner, repo, prNumber: view.number, headSha: view.headRefOid }, "review");
  }
  const reviewSubject = resolveReviewSubjectCheckout(host, {
    config,
    rest,
    self: selfTarget,
    target: { owner, repo },
  });
  const subjectCheckout = reviewSubject.ok || reviewSubjectFallbackAllowed(deps)
    ? { ok: true as const, repoDir: reviewSubject.ok ? reviewSubject.repoDir : repoRoot, explicitTarget: reviewSubject.explicitTarget }
    : reviewSubject;
  if (!subjectCheckout.ok) {
    log("review.subject_refused", {
      reason: subjectCheckout.reason,
      message: subjectCheckout.message,
      subject_repo_dir: subjectCheckout.repoDir,
      target_owner: owner,
      target_repo: repo,
    });
    await decideGatePosture({
      finding: { gate: "review:subject", finding: subjectCheckout.reason, evidence: [subjectCheckout.message],
        recoverability: "recoverable", currentConsequence: "STOP", binding: true },
      gatesState: { reviewer_health: reviewerHealthEvidence(join(config.root, "state")) },
      prNumber: view.number, headSha: view.headRefOid,
    }, {
      ...deps.gatePosture, log,
      judge: deps.gatePosture?.judge ?? (async (input) => {
        if (isTestRunner() && deps.gatePosture?.spawn === undefined) throw new Error("live gate-posture judge disabled under the test runner");
        const installRoot = resolveInstallRoot(config);
        const settingsFile = renderWorkerSettings({ templatePath: join(installRoot, "settings", "worker.json"),
          hooksDir: join(installRoot, "hooks"), outPath: join(config.root, "tmp", `gate-posture-settings-${runId}.json`) });
        validateWorkerSettingsFile(settingsFile);
        return realRiskJudge({ mount: resolveRiskJudgeMount(reviewMounts(repoRoot, installRoot)), cwd: repoRoot,
          settingsFile, signal, log, spawn: deps.gatePosture?.spawn })(input);
      }),
    });
    // W1-T4410: a refusal about THIS machine's checkout judges nothing about the PR, so no status is posted.
    console.error(
      `rmd review: REFUSED — ${subjectCheckout.message}. No status was posted on the PR; ` +
        `run the review where ${owner}/${repo} is checked out (that repo's own daemon reviews it).`,
    );
    exit.as("subject-refused");
    return 1;
  }
  const subjectRepoDir = subjectCheckout.repoDir;
  // W1-T4933: a satellite's managed checkout is the reviewer's install source too; only a validated one (never the test fallback).
  if (subjectCheckout.explicitTarget && subjectRepoDir !== repoRoot && (reviewSubject.ok || deps.refreshSubjectInstall !== undefined)) {
    // W1-T15030: the async escalation is awaited, so a quick review exit cannot end the process before the issue exists.
    await refreshReviewSubjectInstallAsync(
      subjectRepoDir,
      join(config.root, "state", `managed-checkout-${repo}.lock`),
      log,
      (failure) => tryEscalateAsync(managedCheckoutInstallEscalation(failure, reviewKey, runId),
        { issues: renewingIssueGateway(ghIssueGatewayAsync(owner, repo), { log }), ledgerPath, runId }),
      deps.refreshSubjectInstall,
    );
  }
  // W1-T322: the same plan lookup this block already does for `criteria` also carries the task's declared scope — an advisory-only input judgeReview needs. Stays
  // `undefined` on ANY read/parse failure (see the catch below), exactly like `criteria` degrading to the body's Acceptance: block — never a reason to fail the review.
  let taskCatalog: "public" | "ops" | undefined;
  let taskDeclaredFiles: string[] | undefined;
  let taskRepo: string | undefined;
  let taskRisk: TaskRisk | undefined;
  let taskBudgetUsd: number | undefined;
  let taskNarrative: ReviewTaskNarrativeInput = {};
  // W1-T2623: resolvePlanCriteriaAtHead has no openTaskIds projection. An absent set is
  // equivalent to the previous resolver's projection-less empty set (resolver-swap-field-parity.test.ts).
  const openTaskIds: Set<string> | undefined = undefined;
  // W1-T2462/W1-T2432: read plan criteria from the PR head so the checked-out plan cannot hide a new shard.
  const fetchHeadStartedAt = systemClock.now();
  let fetchHeadError: unknown;
  try {
    await fetchHead(subjectRepoDir, view.number, view.headRefOid);
  } catch (e) {
    // Best effort: the materializer's own fetch names a real outage.
    fetchHeadError = e ?? "thrown";
  }
  if (judgesMovedHead) {
    // The pinned commit may still be available by SHA after the PR ref moves or its fetch fails.
    try {
      await (deps.fetchCommit ?? fetchReviewCommit)(subjectRepoDir, view.headRefOid);
    } catch (e) {
      // The phase records one error class, so keep the original PR-ref failure if both fetches failed.
      fetchHeadError ??= e ?? "thrown";
    }
  }
  recordStartPhase("fetch_head", fetchHeadStartedAt, fetchHeadError);
  let resolverDivergence: PlanCriteriaAtHeadDivergence | undefined;
  let mainPlanDivergence: PlanCriteriaAtHeadDivergence | undefined;
  let ownTaskRecordMissing = false, headTaskResolved = false;
  let publicTaskAbsent = false;
  let opsRecord: Extract<TaskLookupResult, { outcome: "found" }> | undefined;
  // W1-T2846: a fleet PR can lose its trailer while retaining the task-bearing run branch.
  if (taskId && !reviewTaskIdFromBody(body)) body = `Remudero-Task: ${taskId}`;
  const headCriteriaStartedAt = systemClock.now();
  const [recordHeadSuccess, recordHeadFailure] = startPhaseHandlers<Awaited<ReturnType<typeof resolvePlanCriteriaAtHeadAsync>>>(
    "head_criteria", headCriteriaStartedAt, ledgerPath, reviewKey,
  );
  // W1-T13794: a satellite target's catalog (remudero-ops) holds other repositories' tasks naming dependencies it cannot
  // hold; the strict read threw on the first one and every task of that repository was refused review. Its own tasks stay strict.
  const keepsUnseenDependency = subjectCheckout.explicitTarget && subjectRepoDir !== repoRoot
    ? (task: { repo: string }) => !taskTargetsRepo(task.repo, `${owner}/${repo}`) : undefined;
  let headTaskRepos: string[] = [];
  if (keepsUnseenDependency && defaults !== undefined) {
    try {
      const repos = await hostWorktreeGitAsync(subjectRepoDir, ["grep", "-h", "^  repo:", view.headRefOid, "--", "plan/"]);
      headTaskRepos = repos.split(/\r?\n/).flatMap(line => {
        const repo = parseYaml(line)?.repo;
        return typeof repo === "string" ? [repo] : [];
      });
    } catch (error) {
      // No matches or an unreadable head selects nothing, retaining the original lint arguments.
      void error;
    }
  }
  const planLintCodeRoot = planLintCodeRootFor({ satelliteTarget: keepsUnseenDependency !== undefined,
    reviewerRepository: defaults === undefined ? undefined : `${defaults.owner}/${defaults.repo}`,
    headTaskRepos, reviewerCheckout: repoRoot });
  if (taskId) {
    const resolved = await resolvePlanCriteriaAtHeadAsync(body, subjectRepoDir, "plan/tasks.yaml", view.headRefOid, undefined,
      keepsUnseenDependency, calibrationCase)
      .then(recordHeadSuccess, recordHeadFailure);
    criteria = resolved.criteria;
    if (resolved.source) source = resolved.source;
    taskDeclaredFiles = resolved.taskDeclaredFiles;
    taskRepo = resolved.taskRepo;
    taskRisk = resolved.taskRisk;
    taskBudgetUsd = resolved.taskBudgetUsd;
    taskNarrative = resolved.taskNarrative ?? {};
    resolverDivergence = resolved.divergence;
    headTaskResolved = resolved.divergence === undefined && resolved.criteria.length > 0;
    // W1-T9232: a head cut before its own shard merged is pending a refresh from main, not a plan fault. Only a task
    // origin/main HAS qualifies; one absent from both, or a TRIAGE-/main-repair/unfiled identity, keeps today's path.
    if (taskId !== UNFILED_RUN_SENTINEL && resolved.divergence === undefined && resolved.criteria.length === 0 &&
      resolved.taskRisk === undefined && resolved.taskBudgetUsd === undefined) {
      const mainCriteriaStartedAt = systemClock.now();
      const [recordMainSuccess, recordMainFailure] = startPhaseHandlers<Awaited<ReturnType<typeof resolvePlanCriteriaAtHeadAsync>>>(
        "main_criteria", mainCriteriaStartedAt, ledgerPath, reviewKey,
      );
      const atMain = await resolvePlanCriteriaAtHeadAsync(body, subjectRepoDir, "plan/tasks.yaml", "origin/main", undefined,
        keepsUnseenDependency)
        .then(recordMainSuccess, recordMainFailure);
      ownTaskRecordMissing = headLacksOwnTaskRecord(resolved, atMain);
      mainPlanDivergence = atMain.divergence;
      publicTaskAbsent = atMain.divergence === undefined && atMain.criteria.length === 0 &&
        atMain.taskDeclaredFiles === undefined && atMain.taskRisk === undefined && atMain.taskBudgetUsd === undefined;
    }
  }
  // W1-T14902 (invariant an-unread-hold-holds): THE ONE unread-hold exit. Every path that leaves this review without a verdict for a named task whose record could not be
  // read replaces a success already on this head with pending naming the unread hold, projected as an ops task's status is. A shadow posts nothing.
  const publishUnreadHoldFor = async (source: string, reason: string): Promise<void> => {
    // The review lane's own untasked classification of this id on this head (a main-repair or other generated lane's
    // synthetic trailer on its own run branch names no task); the publisher re-checks the live PR through the resolver.
    if (shadow || !taskId || usesUntaskedReviewMetadata(taskId, view.headRefName)) return;
    await (deps.publishUnreadHold ?? (isTestRunner() ? async () => {} : publishUnreadTaskCatalogHold))({
      post: catalogReviewPoster("ops", postReviewStatus), owner, repo, sha: view.headRefOid, taskId, reviewKey, source, reason, planOnlyFiling: reviewPlanOnlyFiling,
      ledgerPath, runId, prUrl: view.url, reviewInputDigest: inputDigest, fetchLifecycle: () => fetchPrLifecycleAsync(view.url), log });
  };
  // The public plan at origin/main could not be read for a task the head's plan lacks: neither its hold nor its catalog
  // is known, so the hold is unread before anything else runs.
  if (mainPlanDivergence !== undefined) await publishUnreadHoldFor("public plan at origin/main", mainPlanDivergence.reason);
  if (taskId && publicTaskAbsent) {
    const catalogTaskId = taskId;
    const lookUp = () => findTaskInCatalogs(catalogTaskId, { ...deps.taskLookup, stateDir: join(config.root, "state"), byId: new Map() });
    let found = await lookUp();
    // W1-T12226: a push to the ops branch during the read refuses it; the next read sees the new commit. One retry only.
    if (found.outcome === "unreadable" && found.reason === "ops-ref_moved") found = await lookUp();
    if (found.outcome === "unreadable") {
      log("review.catalog.unreadable", { reason: found.reason });
      await publishUnreadHoldFor("task catalog", found.reason);
      console.error("rmd review: task catalog unreadable; no body fallback or review effect");
      exit.as("task-metadata-unavailable");
      return 2;
    }
    if (found.outcome === "found") {
      const contract = catalogTaskContract(found);
      taskCatalog = found.catalog;
      if (found.catalog === "ops") opsRecord = found;
      if (contract.criteria.length === 0) {
        console.error("rmd review: catalog task has no acceptance criteria; no body fallback or review effect");
        exit.as("task-metadata-unavailable");
        return 2;
      }
      criteria = contract.criteria;
      taskDeclaredFiles = contract.taskDeclaredFiles;
      taskRepo = found.task.repo;
      taskRisk = contract.taskRisk;
      taskBudgetUsd = contract.taskBudgetUsd;
      taskNarrative = contract.taskNarrative ?? {};
      source = contract.source ?? source;
      headTaskResolved = true;
    }
    if (found.outcome === "absent" && !reviewTaskIdFromBody(reportBody) && !TASK_ID_SHAPE.test(taskId) &&
        !usesUntaskedReviewMetadata(taskId, view.headRefName)) {
      const branchTaskId = taskId;
      taskId = undefined;
      reviewKey = reviewLedgerKeyFor(taskId, view.number);
      log("review.branch_task_id_ignored", { branch_task_id: branchTaskId, reason: "absent-nonminted-branch-id" });
    }
  }
  let criteriaFromBody = false;
  if (criteria.length === 0) {
    const fromBody = parseAcceptanceBlock(reportBody);
    if (fromBody.length) {
      criteria = fromBody;
      source = `PR body Acceptance: block (${fromBody.length} criteria)`;
      criteriaFromBody = true;
    }
  }
  // W1-T14627: proof-discrimination took the body's `kind: guard` on trust; a guard no record declares is refused here.
  const guardCheck = markUnbackedBodyGuards(criteria, parseAcceptanceBlock(reportBody), criteriaFromBody);
  if (guardCheck.unbacked.length > 0) {
    criteria = guardCheck.criteria;
    log("review.body_guard_unbacked", { head_sha: view.headRefOid, count: guardCheck.unbacked.length });
  }
  // W1-T14195: the mover's REMOVE pull request carries neither a trailer nor an Acceptance block on purpose. A head that is mover-shaped and still has no criteria is
  // verified against both repositories; any failure leaves the no-criteria refusal in place, and the reason is ledgered, never posted.
  let moverRemoval: MoverRemovalVerdict | undefined;
  if (criteria.length === 0 && !taskId && view.headRefName.startsWith(MOVER_BRANCH_PREFIX)) {
    moverRemoval = await readMoverRemovalDep({ headRefName: view.headRefName, headRefOid: view.headRefOid,
      repoDir: subjectRepoDir, stateDir: join(config.root, "state") });
    log("review.mover_removal", moverRemoval.verified ? { verified: true, tasks: moverRemoval.receipts.map(r => r.id) } : { verified: false, reason: moverRemoval.reason, task: moverRemoval.id ?? null });
    if (moverRemoval.verified) source = `verified mover removal of ${moverRemoval.receipts.map(r => r.id).join(", ")}`;
  }

  writeStartPhases(ledgerPath, reviewKey);
  const provenanceKey = { taskId: reviewKey, prUrl: view.url, headSha: view.headRefOid };
  const provenance = resolveReviewProviderProvenance(reviewLedger, provenanceKey);
  log("review.provider_provenance", reviewProviderProvenanceLedgerFields(provenance, provenanceKey));
  // Operator 2026-12-03: prefer a reviewer from another lab than the pull request's writer, unless the caller chose an exclusion.
  const coAuthorRead = await coAuthorsOrUnread(readCoAuthors, subjectRepoDir, view.headRefOid);
  const crossLab = crossLabReviewerPreference({ exactHead: provenance, prClaims: headProviderClaimsOf(reviewLedger, view.url),
    coAuthors: coAuthorRead.coAuthors, callerExclusion: callerExcludeProviders });
  const excludeProviders = callerExcludeProviders?.length ? callerExcludeProviders
    : crossLab.excludeProviders.length ? crossLab.excludeProviders : callerExcludeProviders;
  // W1-T16623 (operator 2026-12-11): only this preference's own exclusion may be honoured by Codex credits.
  const crossLabExclusion = (callerExcludeProviders?.length ?? 0) === 0 && crossLab.excludeProviders.length > 0;
  // `reviewer_exclude_providers` is the exclusion the reviewer spawn receives: the caller's, else this preference's.
  log(CROSS_LAB_REVIEWER_STEP, { pr_url: view.url, head_sha: view.headRefOid, author_labs: crossLab.authorLabs,
    sources: crossLab.sources, exclude_providers: crossLab.excludeProviders, reviewer_exclude_providers: excludeProviders ?? [],
    reviewer_credits_lane: crossLabExclusion, reason: crossLab.reason, ...("reason" in coAuthorRead ? { co_authors_unread: coAuthorRead.reason } : {}) });

  let spawnReviewer = false, reviewerMount: Mount | undefined;
  let settingsFile = "";
  const replaySetupInput: ReviewReplayInput = {
    stage: "setup", plan_only: false, required_semantic: executionMode === "semantic",
    criteria_count: criteria.length, risk_present: taskRisk !== undefined, budget_present: taskBudgetUsd !== undefined,
    untasked: (!taskId || taskId === UNFILED_RUN_SENTINEL) ||
      (resolverDivergence === undefined && usesUntaskedReviewMetadata(taskId, view.headRefName)),
    head_task_resolved: headTaskResolved, own_task_record_missing: ownTaskRecordMissing,
    reviewer_outcome: "not_attempted", verdict_lines: [],
  };
  const recordSetupReplay = (input: ReviewReplayInput, decision: ReviewOutcomeDecision): void => {
    const sha = reviewerHealthRowFields("review.posted", flagValue(rest, REVIEWER_INCIDENT_FLAG)).reviewer_code_sha;
    log("review.replay_input", reviewReplayLedgerFields(input, decision, {
      pr_url: view.url, head_sha: view.headRefOid, reviewer_code_sha: typeof sha === "string" ? sha : null,
    }));
  };
  if (reviewTaskNarrative(taskNarrative) === undefined) {
    const unavailableInput = { ...replaySetupInput, setup_unavailable: true };
    recordSetupReplay(unavailableInput, classifyReviewOutcome(unavailableInput));
    log("review.reviewer.skipped", { reason: "head-task-narrative-unavailable", head_sha: view.headRefOid, pr_url: view.url });
    console.error("rmd review: head task design or amendment unavailable; no pending status, verdict or merge effect");
    exit.as("task-narrative-unavailable");
    return 2;
  }
  const setupDecision = classifyReviewOutcome(replaySetupInput);
  let declaredContract: { risk?: TaskRisk; budget_usd?: number } | undefined;
  if (executionMode === "semantic") {
    // Unfiled PRs and exact generated lanes use bounded defaults; semantic review remains required.
    if ((!taskId || taskId === UNFILED_RUN_SENTINEL) ||
        (resolverDivergence === undefined && usesUntaskedReviewMetadata(taskId, view.headRefName))) {
      taskRisk ??= DEFAULT_RISK;
      taskBudgetUsd ??= UNTASKED_REVIEW_BUDGET_USD;
      log("review.reviewer.untasked_defaults", { task_risk: taskRisk, hard_cap_usd: taskBudgetUsd });
    }
    // W1-T16860: an untasked PR's contract is its body with these defaults (bodyReviewContractDigest); a task record's
    // is what it declares, so the metadata defaults below set only the reviewer's cap and tier.
    declaredContract = { risk: taskRisk, budget_usd: taskBudgetUsd };
    const missing = [taskRisk === undefined ? "risk" : undefined, taskBudgetUsd === undefined ? "budget_usd" : undefined].filter(Boolean);
    if (headTaskResolved && missing.length > 0) {
      taskRisk ??= DEFAULT_RISK;
      taskBudgetUsd ??= UNTASKED_REVIEW_BUDGET_USD;
      log("review.reviewer.metadata_defaults", { task: taskId, missing, task_risk: taskRisk, hard_cap_usd: taskBudgetUsd });
    }
    if (taskRisk === undefined || taskBudgetUsd === undefined) {
      // Only a derived task id whose shard did not resolve at this head reaches here: a plan-resolution fault, not an untasked PR.
      log("review.reviewer.skipped", { reason: "head-task-metadata-unavailable", missing });
      if (setupDecision.class === "refused") {
        recordSetupReplay(replaySetupInput, setupDecision);
        log("review.semantic_setup_refused", { reason: "head-task-metadata-unavailable", head_sha: view.headRefOid, pr_url: view.url });
        await publishUnreadHoldFor("task record at the PR head", `missing ${missing.join(", ")}`);
        console.error("rmd review: semantic review unavailable (head task metadata); no verdict or merge effect");
        exit.as("task-metadata-unavailable");
        return 2;
      }
    } else {
      try {
        reviewerMount = resolveMount(reviewMounts(repoRoot, resolveInstallRoot(config)), "reviewer", taskRisk);
        // W1-T12145: a calibration case pins the reviewer model under test; reviewerModelPin is undefined outside shadow.
        const pin = reviewerModelPin(rest);
        if (pin !== undefined) reviewerMount = { ...reviewerMount, provider: pin.provider, model: pin.model };
        settingsFile = renderWorkerSettings({
          templatePath: join(resolveInstallRoot(config), "settings", "worker.json"),
          hooksDir: join(resolveInstallRoot(config), "hooks"),
          outPath: join(config.root, "tmp", `reviewer-settings-${runId}.json`),
        });
        validateWorkerSettingsFile(settingsFile);
        spawnReviewer = true;
        log("review.semantic_mode", { task_risk: taskRisk, hard_cap_usd: taskBudgetUsd });
      } catch (e) {
        reviewerMount = undefined;
        settingsFile = "";
        const unavailableInput = { ...replaySetupInput, setup_unavailable: true };
        recordSetupReplay(unavailableInput, classifyReviewOutcome(unavailableInput));
        log("review.reviewer.skipped", {
          reason: "semantic-setup-unavailable",
          error: String((e as Error)?.message ?? e),
        });
        // An explicitly selected semantic review must not become a deterministic PASS that
        // runReview can auto-arm. Refuse before either pending poster or materializer runs.
        log("review.semantic_setup_refused", { reason: "semantic-setup-unavailable", head_sha: view.headRefOid, pr_url: view.url });
        console.error("rmd review: semantic setup unavailable; no pending status, verdict or merge effect");
        exit.as("semantic-setup-unavailable");
        return 2;
      }
    }
  }

  // W1-T2315: ledger the task ID and plan load error so an unreadable plan is distinguishable from an untrailered PR when judging the body fallback.
  if (resolverDivergence) {
    log("review.resolver_divergence", { task_id: resolverDivergence.taskId, reason: resolverDivergence.reason });
    console.log(
      `### rmd review: plan resolver diverged from the CI gate for ${resolverDivergence.taskId} — ` +
        `${resolverDivergence.reason} (falling back to the PR body; see review.resolver_divergence in the ledger)`,
    );
  }

  console.log(`### rmd review PR #${view.number} — criteria from ${source}`);

  // W1-T913: post pending ahead of worktree setup. The exact-input check dedupes runReviewDep's second attempt. A transient failure leaves terminal review intact.
  const startFreshness = ownStartReading;
  // The start reading could not prove freshness: say so, then fall back to the JIT read.
  if (startFreshness?.status === "unreadable") {
    log("review.reviewer_freshness_unreadable_at_start", {
      pr_url: view.url, head_sha: view.headRefOid, review_input_digest: inputDigest,
      reason: startFreshness.reason,
    });
  }
  // W1-T12227: a review stale at its own start ends before its pending status and its reviewer; a gate retries its child.
  if (!shadow && deps.reviewStartFreshness === undefined && startFreshness?.status === "stale") {
    console.error(`rmd review: reviewer code ${startFreshness.codeSha.slice(0, 12)} is behind origin/main ` +
      `${startFreshness.originMainSha.slice(0, 12)} at its own start; no pending status and no reviewer`);
    exit.as("reviewer-stale-at-start");
    return 2;
  }
  const publicationFreshness = reviewerFreshnessForPublication(startFreshness, reviewerCodeFreshnessDep);
  // W1-T14947: one lock under state/inflight/reviews from before the pending post until after the terminal row — the
  // claim, materialization, base proof, the review and any replayed or restored post — released on every exit path, so
  // a container recycle's drain waits for an in-flight review. A shadow review posts nothing and takes none.
  const reviewLock = shadow ? undefined : acquireInflightLock(join(config.root, "state", "inflight", REVIEW_INFLIGHT_DIR),
    host.reviewWorkerLockId(runId), { run_id: runId, reclaim: false });
  // W1-T15804: declared outside the try so the catch below sees whether this command's own claim posted.
  let claimPosted = false;
  let stopRenewing: (() => void) | undefined;
  let worktreeAwaitingReview: string | undefined;
  try {
    let claimHeld: string | undefined;
    let headMovedBeforeClaim: string | undefined;
    let keptVerdict: PostReviewPendingResult | undefined;
    // W1-T15005: held from before the claim is posted, so no read of the ledger ever finds this claim unheld; released
    // in the outer command's finally, after materialization and the review.
    if (!shadow) deps.onReviewClaim?.(holdReviewOfHead({ headSha: view.headRefOid, prUrl: view.url }, { ledgerPath, runId }));
    // Asked without a pid, by the branch refresh below, it also names the claim of the fix round that asked for this review.
    const readHeadWrite = (askedByFixPid?: number) => headWriteInFlight({
      inflightDir: join(config.root, "state", "inflight"), owner, repo, headRefName: view.headRefName, askedByFixPid,
      claimKey: "fixBranchClaimKey" in host ? host.fixBranchClaimKey?.bind(host) : undefined });
    const headWrite = shadow || reviewPrNumber(String(view.number)) === undefined ? undefined : readHeadWrite(deps.askedByFixPid);
    if (headWrite !== undefined) {
      log("review.stood_down", { pr_url: view.url, head_sha: view.headRefOid, review_input_digest: inputDigest, reason: HEAD_WRITE_IN_FLIGHT,
        detail: headWrite });
      console.log(`rmd review: PR #${view.number} not reviewed — ${headWrite}`);
      exit.as("review-claim-held");
      return 2;
    }
    // W1-T17021: a PASS on a head whose files main already changed could only refresh the branch, so ask the arm step's rule
    // before spending a reviewer. Only a review that would spawn one, with no verdict recorded for this input, asks.
    const refreshBeforeReview = deps.refreshBeforeReview ?? (isTestRunner() ? undefined : refreshHeadBeforeReview);
    const verdictRecorded = () => recordedDecision !== undefined || deps.planLintRetryHead !== undefined ||
      existsSync(reviewOutboxEntryPath(ledgerPath, view.url, inputDigest)) ||
      reviewLedger.some((row) => row.step === "review.posted" && row.head_sha === view.headRefOid &&
        row.review_input_digest === inputDigest && reviewRowNamesPr(row, reviewKey, view.url));
    if (refreshBeforeReview && spawnReviewer && !shadow && !reviewPlanOnlyFiling && !ownTaskRecordMissing && !verdictRecorded()) {
      const refresh = await refreshBeforeReview(beforeReviewRefreshContext({ owner, repo, prUrl: view.url, reviewKey,
        headSha: view.headRefOid, headRefName: view.headRefName, isDraft: (raw as RestPullRow).draft === true, ledgerPath, log,
        runId, reviewAttemptId, reviewLedger, fetchPendingStatus: deps.fetchPendingStatus, readHeadWrite }));
      signal?.throwIfAborted();
      if (refresh.outcome === "refreshed") {
        log("review.stood_down", { pr_url: view.url, head_sha: view.headRefOid, review_input_digest: inputDigest, reason: REFRESHED_BEFORE_REVIEW,
          cause: refresh.cause, main_changed_files: refresh.files, branch_updated: refresh.updated });
        console.log(`rmd review: PR #${view.number} not reviewed — main already changed ${refresh.files.join(", ")} (${refresh.cause}); ` +
          `${refresh.updated ? "branch updated" : "this head was already refreshed"}, its new head is reviewed instead`);
        exit.as("review-claim-held");
        return 2;
      }
      if (refresh.outcome === "unread") console.log(`rmd review: PR #${view.number} reviewed as it stands — refresh rule unread: ${refresh.why}`);
    }
    if (!shadow) try {
      const claimLedger = await readLedgerUnionRecords(dirname(ledgerPath), {
        selectRotation: () => false,
        step: ["review.pending_posted", ...REVIEW_RUN_SETTLED_STEPS],
        where: (row) => row.head_sha === view.headRefOid && reviewRowNamesPr(row, reviewKey, view.url),
        onUnreadLive: () => { claimHeld = "the action-time review ledger could not be read"; },
      });
      const hasClaim = claimLedger.some(row => row.step === "review.pending_posted");
      const readFresh: GhApiFetcher = deps.fetchPendingStatus ?? ((args) => ghJsonAsync(args, undefined, undefined, { fresh: true }));
      // W1-T18515: a claim made on another machine leaves no row here, so the status is read fresh without one too.
      const checkedStatus = hasClaim ? await readBoundPendingClaimStatus(owner, repo, view.headRefOid, readFresh)
        : deps.fetchPendingStatus === undefined && isTestRunner() ? undefined
        : await readFreshStatusForClaim(owner, repo, view.headRefOid, readFresh);
      claimHeld ??= checkedStatus?.reason;
      const claim = claimHeld !== undefined ? undefined : await postReviewPendingDep({
        owner,
        repo,
        sha: view.headRefOid,
        taskId: reviewKey,
        runId,
        ledgerPath,
        signal,
        prUrl: view.url,
        reviewInputDigest: inputDigest,
        reviewEngineRevision: REVIEW_ENGINE_REVISION,
        fetchLifecycle: () => fetchPrLifecycleAsync(view.url),
        standDownOnMovedHead: true,
        // The command's own start: a pass that arrives while the first GitHub read waits its turn is a fresh one.
        keepPassPosted: { sinceMs: noPassWhenChosen === true ? 0 : commandStartedAt, trusted: () => passRecordedOnGitHub(view.url, view.headRefOid, inputDigest, deps.readReviewEvidenceRecord) },
        fetchStatus: checkedStatus === undefined ? undefined : () => checkedStatus.combined,
      });
      claimPosted = claim?.posted === true;
      if (claim?.outbox !== undefined) keptVerdict = claim;
      // W1-T14872: the claim beats from its post; runReview's own beats follow from its first phase.
      // W1-T18807: a daemon that admits a re-review posts the claim itself, and the review that runs under it beats as well.
      const underDaemonsClaim = claim?.heldByRun !== undefined && pendingClaimHeldByAnotherRun(claim, runId, claimLedger, view.headRefOid) === undefined;
      if (claimPosted || underDaemonsClaim) log("review.heartbeat", { pr_number: view.number, head_sha: view.headRefOid, phase: "materialize" });
      // W1-T18701: a review under a person's login runs where core reads no heartbeat, so its claim on GitHub is renewed.
      const renewClaim = deps.renewClaim ?? (isTestRunner() ? undefined : claimRenewalForLogin(process.env));
      if (claimPosted) stopRenewing = renewClaim?.({ owner, repo, sha: view.headRefOid, taskId: reviewKey, runId, ledgerPath });
      // The live sha comes from GitHub: keep only hex digits before it reaches a log line.
      if (claim?.headMoved !== undefined) headMovedBeforeClaim = `the head moved from ${view.headRefOid.replace(/[^0-9a-f]/gi, "")} to ${claim.headMoved.replace(/[^0-9a-f]/gi, "")}`;
      else if (claim !== undefined) claimHeld = claim.passKept ? claim.reason : pendingClaimHeldByAnotherRun(claim, runId, claimLedger, view.headRefOid);
    } catch (e) {
      if (signal?.aborted) {
        const reason = signal.reason;
        log(REVIEW_LANE_ABORTED_STEP, {
          pr_number: view.number, pr_url: view.url, head_sha: view.headRefOid,
          phase: "pending-post", reason: String((reason as Error)?.message ?? reason),
        });
      }
      signal?.throwIfAborted();
      log("review.pending_post.error", { error: String((e as Error)?.message ?? e) });
    }
    signal?.throwIfAborted();
    // W1-T15389: a head write landed after this review read its view; the claim post refused the old head.
    if (headMovedBeforeClaim !== undefined) {
      log("review.stood_down", { pr_url: view.url, head_sha: view.headRefOid, review_input_digest: inputDigest, reason: HEAD_WRITE_IN_FLIGHT,
        detail: headMovedBeforeClaim });
      console.log(`rmd review: PR #${view.number} not reviewed — ${logText(headMovedBeforeClaim)}`);
      exit.as("review-claim-held");
      return 2;
    }
    // W1-T14177: a claim refusal is returned, never discarded — another run's live claim holds this head.
    if (claimHeld !== undefined) {
      log("review.stood_down", { pr_url: view.url, head_sha: view.headRefOid, review_input_digest: inputDigest, reason: claimHeld });
      console.log(`rmd review: PR #${view.number} not reviewed — ${logText(claimHeld)}`);
      exit.as("review-claim-held");
      return 2;
    }

    // W1-T12053: the pending step posted a kept verdict, or its post failed again. A posted one ends the command as that
    // verdict ends any review: the same arm, exit code and cause. A held one is a review with nothing to post yet.
    if (keptVerdict !== undefined) {
      const kept = keptVerdict.outbox === "posted" ? await keptVerdictPosted(ledgerPath, runId, view.headRefOid) : undefined;
      if (kept === undefined) {
        const reason = keptVerdictReason(keptVerdict);
        log("review.stood_down", { pr_url: view.url, head_sha: view.headRefOid, review_input_digest: inputDigest, reason });
        console.log(`rmd review: PR #${view.number} not reviewed — ${logText(reason)}`);
        exit.as("review-claim-held");
        return 2;
      }
      console.log(`rmd review: PR #${view.number} not reviewed again — ${logText(keptVerdict.reason)}`);
      (deps.onPhase ?? reportReviewPhase)("posted");
      await armIfVerdictPermitsAsync(kept, reviewedHeadArmContext({ owner, repo, prUrl: view.url, taskId: reviewKey,
        headSha: view.headRefOid, ledgerPath, headRefName: view.headRefName, log, runId, reviewAttemptId, repoMode: deps.repoMode }),
        { arm: deps.arm });
      if (kept.state === "success") return 0;
      exit.as("verdict-failure");
      return 1;
    }

    // W1-T9232: the pending status just posted STANDS — no verdict is judged on a plan that lacks the task's own record.
    if (ownTaskRecordMissing) {
      const withheldInput = { ...replaySetupInput, publication_refusal: OWN_TASK_RECORD_MISSING_CAUSE };
      recordSetupReplay(withheldInput, classifyReviewOutcome(withheldInput));
      log("review.reviewer.skipped", {
        reason: OWN_TASK_RECORD_MISSING_CAUSE, pr_number: view.number, pr_url: view.url, head_sha: view.headRefOid,
        derived_repair: "refresh the branch from main", missing: ["risk", "budget_usd", "criteria"],
      });
      console.log(
        `rmd review PR #${view.number}: ${taskId} has no record at head ${view.headRefOid.slice(0, 7)} but origin/main has it ` +
          `(${OWN_TASK_RECORD_MISSING_CAUSE}) — pending; refresh the branch from main, then re-review`,
      );
      exit.as("own-task-record-missing");
      return 2;
    }

    // W1-T185 C4/C5: use a throwaway PR-head worktree to execute the same proofs as the fix lane.
    exit.step = "materialize";
    const materializeStartedMs = systemClock.now();
    const materialized = await materialize(config, subjectRepoDir, view.number, view.headRefOid);
    if (materialized.worktreePath === undefined) {
      console.log(
        `(worktree materialization failed [${materialized.failure.errorClass}]: ` +
          `${materialized.failure.message} — this verdict will post keyword-only)`,
      );
    }
    const worktreePath = materialized.worktreePath;
    worktreeAwaitingReview = worktreePath;
    if (judgesMovedHead && worktreePath === undefined) {
      // The live review ran its proofs, so a keyword-only one is no comparison.
      log("review.reviewer.skipped", { reason: "moved-head-unavailable", pr_url: view.url, pr_number: view.number, head_sha: view.headRefOid,
        detail: materialized.failure.message });
      exit.as("shadow-head-moved");
      return 2;
    }
    if (worktreePath !== undefined && recordedDecision === undefined) {
      const missing = await prepareReviewWorktreeDependencies(worktreePath, criteria, { owner, repo },
        (step, fields) => log(step, { pr_number: view.number, head_sha: view.headRefOid, ...fields }), signal);
      if (missing.length > 0) {
        const reason = `missing ${missing.join(", ")}`;
        log("review.reviewer.skipped", { pr_url: view.url, pr_number: view.number, head_sha: view.headRefOid, reason, missing });
        if (!shadow) {
          const statusReason = `missing ${missing.map(entry => entry === "tsx/package.json" ? "tsx" : entry).join(",")}`;
          await postStatusDep({ post: catalogReviewPoster(taskCatalog, postReviewStatus), owner, repo, sha: view.headRefOid,
            state: "pending", description: noReviewRunningDescription(runId, statusReason),
            taskId: reviewKey, evidence: "no_evidence", ledgerPath, runId, prUrl: view.url, signal,
            reviewInputDigest: inputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION, fetchLifecycle: () => fetchPrLifecycleAsync(view.url),
            claimLost: () => reviewClaimLost(ledgerPath, runId, view.headRefOid, view.url) });
        }
        console.log(`rmd review: PR #${view.number} pending — ${reason} in the proof install`);
        exit.as("verdict-pending");
        return 2;
      }
    }

    // impl-GE/R-11: compare proofs at the merge base so pre-existing passes become executed_stale.
    const baseProof = worktreePath ? await buildBaseProof(criteria, worktreePath) : undefined;
    // W1-T18472: such a base run can't find its test, so say it instead of reading its miss as evidence.
    if (baseProof?.namedTestsNotCopied) {
      log("review.base_tests_not_copied", { head_sha: view.headRefOid, pr_number: view.number, tests: baseProof.namedTestsNotCopied });
      for (const t of baseProof.namedTestsNotCopied) {
        console.error(`rmd review: the new test "${t.title}" in ${t.file} was not copied to the merge-base checkout: ${t.why}`);
      }
    }
    const materializeMs = systemClock.now() - materializeStartedMs;

    // W1-T185 C6: nested withMaterializedWorktree scopes remove the head before the base on every exit.
    const overrideBy = flagValue(rest, "--override-capped-by");
    const overrideReason = flagValue(rest, "--override-capped-reason");
    if (overrideBy && overrideReason && !shadow) {
      if (!taskId) {
        console.error(
          "--override-capped-by/--override-capped-reason need a resolvable task (a Remudero-Task: trailer) " +
            "— not recorded.",
        );
      } else {
        // W1-T219: BIND the grant to the head it is reviewed against — cappedOverrideFromLedger refuses to honour it against any other head.
        log("automerge.capped_override_granted", {
          by: overrideBy,
          reason: overrideReason,
          pr_url: view.url,
          head_sha: view.headRefOid,
        });
        console.log(
          `CAPPED override recorded — by ${overrideBy}: ${overrideReason} (task ${taskId}, head ${view.headRefOid.slice(0, 7)})`,
        );
      }
    }
    exit.step = "review";
    worktreeAwaitingReview = undefined;
    let verdict = await withMaterialized(
      baseProof?.baseIsCheckout || baseProof?.baseIsGrepTree ? baseProof.baseCheckoutDir : undefined,
      subjectRepoDir,
      () =>
        withMaterialized(worktreePath, subjectRepoDir, () => whileWorkerRunLive(host, runId, () =>
          runReviewDep({
            onPhase: deps.onPhase,
            ...(restart === undefined ? {} : { signal: restart }),
            ...(deps.planLintRetryHead === undefined ? {} : { planLintRetryHead: deps.planLintRetryHead }),
            reviewReplaySetupInput: replaySetupInput,
            criteriaFromTaskRecord: headTaskResolved && !criteriaFromBody,
            owner,
            repo,
            prUrl: view.url,
            // impl-BG: excludes dependabot heads from the post-verdict arm (the dep-review lane owns those).
            headRefName: view.headRefName,
            ...(keepsUnseenDependency ? { reservationHomeDir: repoRoot } : {}),
            ...(planLintCodeRoot === undefined ? {} : { planLintCodeRoot }),
            task: {
              id: reviewKey,
              catalog: taskCatalog,
              repo: taskRepo,
              acceptance: criteria,
              files: taskDeclaredFiles,
              risk: taskRisk,
              budget_usd: taskBudgetUsd,
              ...(declaredContract === undefined ? {} : { declaredContract }),
              ...taskNarrative,
            },
            report: reportBody, // the PR body is the manual author's REPORT (proofs are pasted here)
            settingsFile,
            config,
            budgetUsd: spawnReviewer ? taskBudgetUsd : undefined,
            log,
            say: (m) => console.log(m),
            account: (r) => r,
            spawnReviewer,
            requireSemanticReview: executionMode === "semantic",
            reviewerMount,
            excludeProviders,
            ...(crossLabExclusion ? { crossLabExclusion } : {}),
            // W1-T185 C5: the fix and manual lanes share the headCheckoutDir proof input.
            headCheckoutDir: worktreePath,
            reviewerCodeFreshness: publicationFreshness,
            admission: deps.reviewStartFreshness !== undefined ? "start-gate" : deps.judgeAtOwnStart === true ? "fresh-tree-child" : "operator",
            prCreatedAt: view.createdAt,
            readReviewStatusHistory: deps.readReviewStatusHistory,
            // The three base facts, threaded by NAME so a reader (and test/preexisting-proof-hits-wiring) can see each one reach the evidence: the dir, the per-proof
            // unreadable set (W1-T460), and whether the dir is a checkout a `unit test:` proof may honestly be re-run in (R-11).
            baseCheckoutDir: baseProof?.baseCheckoutDir,
            baseUnreadablePaths: baseProof?.baseUnreadablePaths,
            baseIsCheckout: baseProof?.baseIsCheckout,
            baseIsGrepTree: baseProof?.baseIsGrepTree,
            addedTestFiles: baseProof?.addedTestFiles,
            // W1-T233: the named reason materialization failed (absent ⇒ it was never attempted at all) — carried onto the posted CAPPED description and the
            // review.posted ledger line's degraded_reason fields.
            materializationFailure: materialized.failure,
            materializeMs,
            ledgerPath,
            runId,
            ...(reviewAttemptId === undefined ? {} : { reviewAttemptId }),
            openTaskIds,
            ...(moverRemoval === undefined ? {} : { moverRemoval }),
            ...(shadow ? { shadow: true } : {}),
            ...(recordOnlyPath === undefined ? {} : { recordOnly: true }),
            ...(judgesMovedHead ? { comparedHeadSha: view.headRefOid } : {}),
            ...(recordOnlyPath === undefined && !judgesMovedHead ? {} : { diffSource: pinnedPrDiffSource({ owner, repo,
              baseSha: prBaseSha(raw), headSha: view.headRefOid,
              repoRoot, ...(deps.pinnedDiffExec === undefined ? {} : { exec: deps.pinnedDiffExec }) }) }),
            ...(calibrationCase && !deps.economyReplay ? { calibrationCase: true } : {}),
            ...(deps.economyReplay ? { economyReplay: deps.economyReplay.tier } : {}),
            ...(recordedDecision !== undefined ? { recordedDecision } : {}),
            opsCatalogApi: deps.taskLookup?.api,
            opsRecordIsCurrent: opsRecord !== undefined && opsRecord.lastGood === undefined,
            ...(deps.arm === undefined ? {} : { arm: deps.arm }),
            ...(deps.repoMode === undefined ? {} : { repoMode: deps.repoMode }),
          }), join(config.root, "state", "inflight")),
        ),
      baseProof?.baseIsGrepTree ? (_repo, tree) => rmSync(tree, { recursive: true, force: true }) : undefined,
    );
    // W1-T10269: a shadow review ends at its verdict: no restore, no status, no comment, no arm.
    exit.step = "publish";
    if (recordOnlyPath !== undefined) {
      return await writeRecordOnlyReview({ path: recordOnlyPath, result: verdict, prUrl: view.url, owner, repo,
        prNumber: view.number, taskId: reviewKey, inputDigest, hashedHeadSha: view.headRefOid, freshness: publicationFreshness, log, exit,
        loadedCodeSha: () => loadedAtStart, rereadHeadSha: () => deps.rereadHeadSha !== undefined ? deps.rereadHeadSha(view.url) : host.readHeadShaRest(view.url) });
    }
    if (shadow && verdict.verdictWithheld) exit.as("shadow-verdict-withheld");
    if (shadow) return verdict.verdictWithheld ? 2 : 0;
    // W1-T13380: a reviewer that never started leaves no review running, so this run replaces its own claim with the truth.
    const noReviewRunning = startFailure !== undefined ? `the reviewer failed to start (${startFailure}); retry due`
      : semanticIncomplete !== undefined && verdict.verdictWithheld === semanticIncomplete
        ? `the verdict was withheld (${semanticIncomplete}); re-review due` : undefined;
    if (claimPosted && noReviewRunning !== undefined) {
      try {
        await postStatusDep({ post: catalogReviewPoster(taskCatalog, failureRecordingPoster().post), owner, repo, sha: view.headRefOid,
          state: "pending", description: noReviewRunningDescription(runId, noReviewRunning),
          taskId: reviewKey, evidence: "no_evidence", ledgerPath, runId, prUrl: view.url,
          reviewInputDigest: inputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION, fetchLifecycle: () => fetchPrLifecycleAsync(view.url),
          // W1-T15030: a run another run took over replaces nothing: the post is refused claim_lost under its lock.
          claimLost: () => reviewClaimLost(ledgerPath, runId, view.headRefOid, view.url) });
      } catch (e) {
        log("review.pending_post.error", { error: String((e as Error)?.message ?? e) });
      }
    }

    // A final review decision is immutable, but GitHub's commit status is last-write-wins. A stale daemon may have posted pending after that decision; replay must check
    // the live context and restore the already-judged terminal status instead of reporting a success that GitHub cannot see.
    let replayStatusAction: "restored" | "confirmed" | undefined;
    if (verdict.decisionDisposition === "replayed" && verdict.reviewDecisionDigest) {
      if (verdict.verdictWithheld) exit.as("replayed-verdict-withheld");
      if (verdict.verdictWithheld) return 2;
      const restorePoster = failureRecordingPoster();
      const restoringState = verdict.state;
      const restoringFreshness = await publicationFreshness();
      const restoringCode = restoringFreshness.status === "fresh" ? restoringFreshness.codeSha : undefined;
      // W1-T15030: replay withdrawals renew refused tokens and check the claim before disarming.
      const replayClaimLost = () => reviewClaimLost(ledgerPath, runId, view.headRefOid, view.url);
      const withdrawReplayed = (v: ReviewVerdict) => withdrawAfterPublication(v,
        { prUrl: view.url, taskId: reviewKey, headSha: view.headRefOid, ledgerPath, log, runId },
        { disarm: deps.disarm, claimLost: replayClaimLost });
      let replayDispute: ReviewPassDispute | undefined;
      const restored = await postStatusDep({
        post: catalogReviewPoster(taskCatalog, restorePoster.post, restoringCode),
        ...(taskCatalog === "ops" ? { keptDescription: (state: string) => opsVerdictDescription(state, restoringCode),
          commentBody: (kept: ReviewVerdict) => opsReviewCommentBody(kept.state, criteria, kept.criteria) } : {}),
        owner, repo, sha: view.headRefOid, state: verdict.state, verdict,
        readReviewStatusHistory: disputeGuardedHistoryReader(deps.readReviewStatusHistory ?? readSharedReviewStatusHistory, verdict,
          { runId, inputDigest, codeSha: restoringFreshness.status === "fresh" ? restoringFreshness.codeSha : undefined },
          { planOnly: verdict.planOnly, reviewerOutcome: verdict.reviewerOutcome }, (found) => { replayDispute = found; }),
        description: reviewPostedDescription(verdict),
        taskId: reviewKey, evidence: reviewEvidenceStrength(verdict.criteria),
        ledgerPath, runId, prUrl: view.url, reviewInputDigest: inputDigest,
        reviewDecisionDigest: verdict.reviewDecisionDigest,
        reviewEngineRevision: REVIEW_ENGINE_REVISION,
        reviewerCodeFreshness: restoringFreshness,
        fetchLifecycle: () => fetchPrLifecycle(view.url),
        fetchCurrentStatus: () => reviewStatusEntryFromCombined(fetchView(combinedStatusRestArgs(owner, repo, view.headRefOid)))?.state,
        fetchCurrentStatusEntry: () => readReviewStatusEntry(owner, repo, view.headRefOid, deps.fetchView),
        fetchPublisher: deps.fetchView,
        readRequiredContexts: readRequiredStatusCheckContextsAsync,
        cannotEvaluateEscalation: (e, issues) => tryEscalateAsync(taskCatalog === "ops" ? { ...e, detail: "Review cannot evaluate this head; detailed evidence is retained on the host." } : e,
          { issues: renewingIssueGateway(issues ?? ghIssueGatewayAsync(owner, repo), { log, prUrl: view.url, headSha: view.headRefOid }), ledgerPath, runId }),
        // W1-T14235: a replayed decision re-publishes a code pass only when its recorded judgement was semantic.
        semanticJudgement: { planOnly: verdict.planOnly, reviewerOutcome: verdict.reviewerOutcome },
        claimLost: replayClaimLost,
      });
      verdict.reviewDecisionDigest = restored.effectiveReviewDecisionDigest ?? verdict.reviewDecisionDigest;
      if (restored.effectiveVerdict) verdict = { ...verdict, ...restored.effectiveVerdict, state: restored.effectiveState ?? restored.effectiveVerdict.state };
      if (restored.claimLost !== undefined) verdict.verdictWithheld = "claim_lost";
      else if (restoringState === "success" && verdict.state === "failure") await withdrawReplayed(verdict);
      if (restored.claimLost !== undefined) {
        // W1-T15030: refused claim_lost under the lock; nothing is disarmed, held or escalated.
      } else if (replayDispute !== undefined && restored.effectiveState === "pending") {
        verdict = { ...verdict, ...await holdDisputedPass(replayDispute, verdict, { owner, repo, prUrl: view.url, headSha: view.headRefOid,
          taskId: reviewKey, runId, ledgerPath, catalog: taskCatalog, log, disarm: deps.disarm,
          publish: (pending, pendingDescription, heldClaimLost) => postStatusDep({ post: catalogReviewPoster(taskCatalog, restorePoster.post), owner, repo,
            claimLost: heldClaimLost,
            sha: view.headRefOid, state: "pending", verdict: pending, description: pendingDescription, taskId: reviewKey,
            evidence: reviewEvidenceStrength(pending.criteria), ledgerPath, runId, prUrl: view.url, reviewInputDigest: inputDigest,
            reviewEngineRevision: REVIEW_ENGINE_REVISION, reviewerCodeFreshness: restoringFreshness,
            fetchLifecycle: () => fetchPrLifecycle(view.url), readRequiredContexts: readRequiredStatusCheckContextsAsync }) }) };
      } else if (restored.semanticHold !== undefined) {
        if (verdict.state === "pending") await withdrawReplayed(verdict);
        verdict.verdictWithheld = restored.reason ?? restored.semanticHold;
      } else if (restored.cappedHold !== undefined) {
        // W1-T14241: a replayed capped code pass no override certified is restored as pending, never as success.
        await withdrawReplayed(verdict);
        verdict.verdictWithheld = restored.cappedHold;
      } else if (restored.posted) {
        replayStatusAction = "restored";
        const { unmetClaims, reasons } = reviewUnmetFields(verdict);
        const reviewPostedRow = {
          context: REVIEW_CONTEXT, state: verdict.state, head_sha: view.headRefOid, pr_url: view.url,
          review_input_digest: inputDigest, review_engine_revision: REVIEW_ENGINE_REVISION,
          review_decision_digest: verdict.reviewDecisionDigest, decision_verdict: verdict,
          evaluator_provenance: verdict.evaluatorProvenance,
          ...(restoringFreshness.status === "fresh" ? { reviewer_code_sha: restoringFreshness.codeSha } : {}),
          reviewer_outcome: verdict.reviewerOutcome, proof_exec: verdict.criteria.map((criterion) => criterion.proof_exec),
          unmet_criteria: unmetClaims, reasons, ...reviewLedgerLegibilityFields(verdict),
          status_recovered: true,
          status_publisher: restored.publisherEvidence,
        };
        log("review.posted", reviewPostedRow);
        if (restorePoster.published()) {
          await writeReviewEvidenceRecord(reviewPostedRow, taskCatalog).catch(error => {
            log("review.evidence_write_failed", { pr_number: view.number, head_sha: view.headRefOid, reason: String(error) });
          });
        }
      } else if (restored.replayed) {
        replayStatusAction = "confirmed";
        // W1-T5726: nothing posted, but this input WAS judged; no row leaves the attempt count 0 and the sweep re-reviews (#9138).
        log("review.posted", {
          context: REVIEW_CONTEXT, state: verdict.state, head_sha: view.headRefOid, pr_url: view.url,
          review_input_digest: inputDigest, review_engine_revision: REVIEW_ENGINE_REVISION,
          review_decision_digest: verdict.reviewDecisionDigest, decision_verdict: verdict,
          evaluator_provenance: verdict.evaluatorProvenance,
          reviewer_outcome: verdict.reviewerOutcome, proof_exec: verdict.criteria.map((criterion) => criterion.proof_exec),
          status_confirmed: true,
          status_publisher: restored.publisherEvidence,
        });
      } else {
        verdict.verdictWithheld = restored.reason ?? "could not restore the live remudero-review status";
      }
      // W1-T11151: a restored, confirmed or refused replay is terminal; only a restore whose publication threw holds its slot.
      if (!restorePoster.failed()) (deps.onPhase ?? reportReviewPhase)("posted");
      // W1-T16994: the first review's arm can fail for a reason that clears by itself (#22367: the security scan had not
      // reported). Re-running the review is the retry, so a pass this replay published or confirmed tries the arm again.
      if (replayStatusAction !== undefined && !verdict.verdictWithheld) {
        await armIfVerdictPermitsAsync(verdict, reviewedHeadArmContext({ owner, repo, prUrl: view.url, taskId: reviewKey,
          headSha: view.headRefOid, ledgerPath, headRefName: view.headRefName, log, runId, reviewAttemptId, repoMode: deps.repoMode }),
          { arm: deps.arm });
      }
    }

    console.log(
      `\nremudero-review=${verdict.state} ${verdict.verdictWithheld ? "WITHHELD" : replayStatusAction ?? "posted"} to ${logText(view.url)} (head ${verdict.headSha.slice(0, 7)})` +
        (verdict.verdictWithheld ? ` — ${logText(verdict.verdictWithheld)}` : "") +
        (reviewVerdictAnnotation(verdict) ? ` — ${logText(reviewVerdictAnnotation(verdict))}` : "") +
        // W1-T1085: the same three-way fact the status itself renders — a plan-only PR is not a
        // degraded one, and saying "not certified" here contradicts the status posted seconds ago.
        (cappedWordingApplies(verdict) ? " — CAPPED: not certified (0 proofs executed)" : ""),
    );
    // W1-T14241: a capped code pass held as pending is withheld, yet the override that releases it is still followable.
    const cappedHoldWithheld = verdict.verdictWithheld?.startsWith(UNCERTIFIED_PASS_HELD) === true;
    if (cappedHoldWithheld && !(overrideBy && overrideReason) && cappedWordingApplies(verdict)) {
      console.log(cappedOverrideHint(view.number));
    }
    if (verdict.verdictWithheld) exit.as("verdict-not-posted");
    if (verdict.verdictWithheld) return 2;

    if (verdict.criteria.some((criterion) => !criterion.met) && planTreeIsBehindMain(host, source, subjectRepoDir)) {
      console.log(
        "NOTE: the criteria came from a plan tree older than origin/main; merge origin/main into the branch " +
          "before treating this unmet verdict as a diff defect",
      );
    }

    // W1-T185 C2/W1-T229/W1-T14241: show the override hint here. The earlier
    // --override-capped-by block records the attributed grant before guarded publication, regardless of TDD tier.
    if (!(overrideBy && overrideReason) && cappedWordingApplies(verdict) && !cappedHoldWithheld) {
      // W1-T1085: a SEPARATE call site from the capped annotation above, with the same defect — gated on `capped` alone. For a plan-only verdict both halves are false:
      // it arms, and the override is structurally unreachable, so the hint is advice that cannot be followed. The status this run posts already states the truth, so
      // nothing replaces it here.
      console.log(cappedOverrideHint(view.number));
    }

    if (verdict.state !== "success") exit.as(REVIEW_EXIT_CAUSES.find((cause) => cause === `verdict-${verdict.state}`) ?? "verdict-not-success");
    return verdict.state === "success" ? 0 : 1;
  } catch (e) {
    // W1-T15804: the command's own claim ends with one row when it posted (a runReview catch may have written it), then `e` rethrows.
    return endClaimOnThrow(e, claimPosted, { ledgerPath, runId, taskId: reviewKey, prUrl: view.url, headSha: view.headRefOid,
      reviewInputDigest: inputDigest, reviewAttemptId });
  } finally {
    stopRenewing?.();
    try {
      if (worktreeAwaitingReview !== undefined) await withMaterialized(worktreeAwaitingReview, subjectRepoDir, async () => {});
    } finally {
      reviewLock?.release();
    }
  }
}

/** W1-T15804: the step a review writes when it throws after its claim posted. It is the claim's ENDING row, not an outcome:
 *  it carries no verdict `state`, no status is posted from it, and `review.posted` is never restored from it. */
export const REVIEW_RUN_THREW_STEP = "review.run_threw";

/** The runs whose ending row is written, so a throw seen at both claim sites (runReview's catch, then reviewCommand's) writes ONE row. */
const runsEndedByThrow = new Set<string>();

/** W1-T15804: a review that threw after its claim posted appends ONE {@link REVIEW_RUN_THREW_STEP} row under the claim's
 *  own run_id, so the claim it leaves is settled rather than held until the stale reclaim, then rethrows the ORIGINAL error.
 *  The row names the error's constructor only, never its message. A failing append is logged and swallowed: it must never
 *  mask the original throw. A throw before any claim posted writes nothing. */
export function endClaimOnThrow(error: unknown, claimPosted: boolean, row: {
  ledgerPath: string; runId: string; taskId: string; prUrl: string; headSha: string;
  reviewInputDigest?: string; reviewAttemptId?: string;
}, append: (path: string, line: LedgerLine) => void = appendLedger): never {
  const key = `${row.runId}\0${row.headSha}`;
  if (claimPosted && !runsEndedByThrow.has(key)) {
    runsEndedByThrow.add(key);
    if (runsEndedByThrow.size > 256) runsEndedByThrow.delete(runsEndedByThrow.values().next().value as string);
    try {
      append(row.ledgerPath, {
        run_id: row.runId, task_id: row.taskId, step: REVIEW_RUN_THREW_STEP, lane: "review",
        pr_url: row.prUrl, head_sha: row.headSha,
        ...(row.reviewInputDigest === undefined ? {} : { review_input_digest: row.reviewInputDigest }),
        ...(row.reviewAttemptId === undefined ? {} : { review_attempt_id: row.reviewAttemptId }),
        error_class: error instanceof Error ? error.constructor.name : typeof error,
      });
    } catch (appendError) {
      console.error(`rmd review: the ${REVIEW_RUN_THREW_STEP} row was not written: ${String((appendError as Error)?.message ?? appendError)}`);
    }
  }
  throw error;
}

/** W1-T14947: the in-flight lock directory a review holds from its claim to its result, read by deploy/recycle-container.sh's
 *  drain. Task dispatch and the orphan sweep read only the top-level `state/inflight/*.lock` files, so a review lock is never
 *  a task run (invariant one-lock-per-review). */
export const REVIEW_INFLIGHT_DIR = "reviews";

/** W1-T14947: return the IDs of abandoned review locks. isHolderStale uses a dead or reused
 * PID on this host, and the boot sweep's rule for other hosts. Reap here because a blocked
 * automatic recycle cannot reach deploy/recycle-container.sh's reclaim. An unreadable directory
 * returns an error so the review continues. */
export function reclaimDeadReviewLocks(
  inflightDir: string, opts: Parameters<typeof sweepStaleInflightLocks>[1] = {},
): { reaped: string[]; error?: string } {
  try {
    const { reaped } = sweepStaleInflightLocks(join(inflightDir, REVIEW_INFLIGHT_DIR), opts);
    if (reaped.length > 0) console.log(`rmd review: reclaimed review lock(s) whose owner is gone: ${reaped.join(", ")}`);
    return { reaped };
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    console.error(`rmd review: review locks not swept (${error}); a dead one stays until a later run reaps it`);
    return { reaped: [], error };
  }
}

/** W1-T5998 — hold `runId` in {@link liveWorkerRunIds} for as long as `spawn` runs its worker. */
export async function whileWorkerRunLive<T>(host: ReviewCommandHost, runId: string, spawn: () => Promise<T>, inflightDir?: string): Promise<T> {
  const { liveWorkerRunIds, reviewWorkerLockId } = host;
  const held = inflightDir === undefined ? undefined : acquireInflightLock(join(inflightDir, "review-workers"),
    reviewWorkerLockId(runId), { run_id: runId, reclaim: false });
  liveWorkerRunIds.add(runId);
  try {
    return await spawn();
  } finally {
    liveWorkerRunIds.delete(runId);
    held?.release();
  }
}

/** W1-T11162 — a plan-only review's own phases, in milliseconds, from the marks {@link runReview} takes. */
export function planOnlyPhaseFields(marks: Record<string, number>, armedAt: number, materializeMs?: number): Record<string, number> {
  const span = (from: string, to: string): number => Math.max(0, (marks[to] ?? marks[from] ?? 0) - (marks[from] ?? 0));
  return {
    ...(materializeMs === undefined ? {} : { materialize_ms: materializeMs }),
    diff_ms: span("diffStart", "diff"), decision_ms: span("diff", "decision"), lint_ms: span("lintStart", "lint"),
    judge_ms: span("lint", "judge"), post_ms: span("postStart", "post"),
    arm_ms: Math.max(0, armedAt - (marks.armStart ?? armedAt)), total_ms: Math.max(0, armedAt - (marks.started ?? armedAt)),
  };
}

/** W1-T14902: an unreadable task catalog leaves dispatch_hold unresolved, even after an earlier success.
 * {@link postUnreadTaskHoldGuarded} can only post pending and records the result. Throws are ledgered before exit. */
export async function publishUnreadTaskCatalogHold(args: {
  publish?: typeof postUnreadTaskHoldGuarded;
  post: Parameters<typeof postReviewStatusGuarded>[0]["post"];
  owner: string; repo: string; sha: string; taskId: string; reviewKey: string; reason: string;
  /** What could not be read. Default: the task catalog. */
  source?: string;
  ledgerPath: string; runId: string; prUrl: string; reviewInputDigest: string;
  fetchLifecycle: Parameters<typeof postReviewStatusGuarded>[0]["fetchLifecycle"];
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** Whether this review identified the PR as a plan-only filing (its run branch then names no task). */
  planOnlyFiling?: boolean;
  /** The one PR task resolver. Default: {@link resolvePullRequestTaskSubject}, one fresh read of the live PR. */
  resolveSubject?: (prUrl: string) => Promise<PullRequestTaskSubject>;
}): Promise<void> {
  // W1-T14902: the hold belongs to the task the LIVE PR names, classified on its live head. An untasked PR (a generated
  // lane's synthetic trailer on its own run branch) has no hold to be unread, so a success standing on it stays.
  let taskId = args.taskId;
  let inputDigest = args.reviewInputDigest;
  try {
    const subject = await (args.resolveSubject ??
      ((url: string) => resolvePullRequestTaskSubject(url, freshPullRowRead, () => args.planOnlyFiling === true)))(args.prUrl);
    if (subject.untasked) {
      args.log("review.dispatch_hold_untasked", { task_id: subject.taskId ?? null, head_ref: subject.headRefName });
      return;
    }
    taskId = subject.taskId ?? taskId;
    // Round-8 C1: the pending write names the body the hold was read from, so the freshness rule judges it against the
    // live PR rather than the body this review started from.
    inputDigest = reviewInputDigest(args.sha, subject.snapshot.body, REVIEW_ENGINE_REVISION);
  } catch (e) {
    args.log("review.dispatch_hold_subject_unreadable", { error: String((e as Error)?.message ?? e) });
  }
  const refusal = taskHoldRefusal({ outcome: "unread", taskId, reason: `${args.source ?? "task catalog"} ${args.reason}` })!;
  try {
    await (args.publish ?? postUnreadTaskHoldGuarded)({ post: args.post, owner: args.owner, repo: args.repo, sha: args.sha,
      refusal, taskId: args.reviewKey, ledgerPath: args.ledgerPath, runId: args.runId, prUrl: args.prUrl,
      reviewInputDigest: inputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION, fetchLifecycle: args.fetchLifecycle });
  } catch (e) {
    args.log("review.pending_post.error", { error: String((e as Error)?.message ?? e) });
  }
}
