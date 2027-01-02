import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "../../lib/fs-race-safe.js";
import { loadConfig, type Config } from "../../lib/config.js";
import { ledgerPathFor } from "../../lib/ledger-path.js";
import { FIX_CONTEXT_DEFERRED_STEP, settlePassUpkeep, settleReaderAgreement, sharedPriorReviewArchiveReader } from "../../lib/sweep.js";
import { appendLedger, deriveLedgerActor } from "../../lib/ledger.js";
import { SWEEP_OPEN_PRS_STEP } from "../../lib/ledger-carry.js";
import { systemClock, type Clock } from "../../lib/clock.js";
import { loadPlan, type Plan, type MergedResolver } from "../../lib/plan.js";
import { repoRoot, resolveOwnerRepo } from "../../lib/repo-location.js";
import { resolveCiGateRequiredSource, type CiGateRequiredSource } from "../../lib/ci-gate-required.js";
import { resolveTargetOwnerRepo } from "../../lib/onboard/inventory.js";
import { flagValue, unknownArgError } from "../../lib/cli-args.js";
import { instanceMode, readInstanceRegistryText } from "../../lib/instance-mode.js";
import { keptPassReviewerCode, reviewerCodeJudge, type ReviewerCodeFreshness, type ReviewerCodeFreshnessOptions } from "../../lib/self-sync.js";
import { buildBaseProofDir, releaseBaseProofDir, type BaseProofDir } from "../../lib/check-proof.js";
import { requireGhVersion, ghJsonAsync } from "../../lib/github-transport.js";
import { readLedgerLines, buildBatchedGithub, planCreditOverridePath, readRequiredStatusCheckContextsAsync, type GitHub } from "../../lib/status.js";
import { liveInflightRuns } from "../../lib/report-commands.js";
import { worktreeRemove, worktreeRemoveAsync, releaseReviewWorktree, runWorktreeReapRung, type WorktreeReapSummary } from "../../lib/worker.js";
import { automaticBranchReapStateFileName, readAutomaticBranchReapState, writeAutomaticBranchReapState, type AutomaticBranchReapState } from "../../lib/branch-reaper.js";
import { withMainHealthOnLightPass, type MainHealthOutcome } from "../../lib/main-health-rung.js";
import { lightPassArmAdmitted, lightPassFixAdmitted, type LightPassScope, type ReviewAdmissionGate, type SweepCycleOutcome } from "../../lib/daemon.js";
import type { BoardSnapshotCache } from "../../lib/board-snapshot-cache.js";
import type { PanelGraphDeps } from "../../lib/panel-graph.js";
import { createGhCallPacer, createPlanFilingFileCache, loadPlanFilingFileCache, type GhApiFetcher, type GhCallPacer, type OpenPrList, type OpenPrListCutOff } from "../../lib/open-prs-rest.js";
import { configureEscalationTriage, ghIssueGateway, tryEscalate } from "../../lib/escalate.js";
import { createSweepStageWatch, escalateOwnerMergeWait, escalatePostReviewStall, SWEEP_STAGE_STREAK_SLICE, type SweepStageOutcome } from "../../lib/escalation-catalogue.js";
import { ghPrDiffAsync } from "../../lib/pr-diff.js";
import { riskJudgePlanContextDigestFor } from "../../lib/risk-judge.js";
import { findTaskInCatalogs, opsFixTaskContextDigest } from "../../lib/task-lookup.js";
import { verdictToCarryOver, type CurrentReviewContract } from "../../lib/review-evidence-record.js";
import { usesUntaskedReviewMetadata } from "../../lib/untasked-review.js";
import { armIfVerdictPermitsAsync, fixRebaseMergeFactsFromRest, ghUpdateBranch, logArmAttribution, mergedHeadDeps, mergeTargetFromPrUrl, readHeadShaRest, verdictArmDeps } from "../../lib/arm-auto-merge.js";
import { reviewLedgerLegibilityFields, fetchPrLifecycle, fetchPrLifecycleAsync, postReviewPending, postReviewStatusGuarded } from "../../lib/review.js";
import { applyMergeProbeEvidence, defaultMergeProbeGit, mergedHeadTypechecks, probeHeadAgainstMain, probeOpenPrMerges, type MergeProbeGit } from "../../lib/merge-probe.js";
import { registerMergedTreeTypecheck } from "../../lib/merged-head-check.js";
import { completeCutBaseFiles } from "../../lib/local-base-delta.js";
import type { PlanFilingDiffAtHead } from "../../lib/body-repair.js";
import { execFileRouted } from "../../lib/spawn-helper.js";
import { realReviewWorktreeAsync } from "../../lib/composition-root.js";
import type { EscalationAnswerGateway } from "../../lib/escalation-answers.js";
import { readEscalationAnswers } from "../../lib/escalation-answers.js";
import type { FullPassServe } from "../../lib/read-plane.js";
import { createLightPassOpenPrList, headReadOrStandDown, LIGHT_PASS_VIEWS_DEADLINE_MS, LIGHT_PASS_VIEWS_FALLBACK_MAX_AGE_MS, mergeAtListHead, withoutMergedPrs } from "../../lib/light-pass-open-pr-list.js";
import { buildBehindMainByPr, buildBehindMainByPrAsync, createDistanceProbeSequence, buildCreditCandidates, buildOpenPrViewsAsync, buildStaleGateWorkflowsByPr, createOpenPrStageReuse, fetchCiFailuresAsync, openPrListReadStart, type TickReadFacts } from "../../lib/tick-read-worker.js";
import { DEFAULT_SWEEP_POLICY, FULL_REVIEW_FALLBACK_PHASE, REVIEW_STATUS_RESTORED_STEP, restorableDeliveredVerdict, buildSweepEffects as buildSweepEffectsFromLib, fixRungTaskFor, sweepPlanContext, discriminateReviewReuseAsync, projectMergedTaskCandidates, runSweep, runSweepLightPass, runCreditBackfill, renderSweepSummary, planOnlyRunBranchReceipts, withFullSweepRepairAdmission, createEscalationTriageHistoryReader, ESCALATION_TRIAGE_EVIDENCE_SLICE, createFullPreludeTimer, type FullPreludeTimer, LightPassPreReviewTiming, observeLightPassReviewEligibility, runLightPassReadyRefresh, selectLightPassReadyOverlap, refreshAdmissionWaiters, runLightPassRefreshAdmission, lightPassHeadContractRefresh, runArmedRatchetRejudge, recordMergedRulings, isReviewLaneDisposition, deriveDisposition, lightPassEarlyReviewBatch, currentLightPassProgress, lightPassProgressNotifier, type BuildSweepEffectsDeps, type ReviewerCodeAdvance, type SweepDeps, type OpenPrView, type ReviewDispatchPr, type ReviewReuseInputs, type BaseChangedFiles, type Disposition } from "../../lib/sweep.js";
import { execWhitelistedProofAsync, missingReviewReuseFact, priorPostedReviewRow, reviewLedgerKeyFor, semanticJudgementRefusal, REVIEW_ENGINE_REVISION, REVIEW_CONTEXT, reviewEvidenceStrength, UNFILED_RUN_SENTINEL, type ProofExecutor, type ReviewVerdict, reviewContractDigest, reviewTaskNarrative } from "../../lib/review.js";
import { resolveReviewProviderProvenance, reviewProviderProvenanceLedgerFields } from "../../lib/review-provider-provenance.js";
import { claimProofRecheck, failureRecordingPoster, opsScopeAtPrMergeBase, refreshHeadAtEligibility, reviewedHeadArmContext, reviewerCodeFreshnessAtHarness, reviewCommand as reviewCommandFromModule, runReview as runReviewFromModule, withdrawArmIfVerdictRefusesAsync, type ReviewCommandDeps, type ReviewCommandHost } from "./review.js";
import { runFixRung as runFixRungFromModule, type FixCommandHost } from "./fix.js";
import type { RunTaskCommandHost } from "./run-task-verb.js";
import { upsertFixRoundComment, type FixRoundCommentWriter } from "../../lib/fix-round-comment.js";
import { taskHoldWatchFor } from "../../lib/held-task-comment.js";
import { liveReviewPairHook } from "../../lib/review-trial-pairs.js";
import { runDetachedReview, type DetachedWorkSpec, type ProofRecheck } from "../../lib/run-child.js";
import type { RunResult } from "../../lib/run-result.js";

// Every rmd process loads this module through run-task.ts, so the arm's merged head check always has its type check.
registerMergedTreeTypecheck(mergedHeadTypechecks);

type HostFn = (...args: any[]) => any;

/** W1-T14177: the action-time proof must revalidate both commit status endpoints through the broker. */
const readSweepPrAtAct: GhApiFetcher = (args, onRateLimit) => ghJsonAsync(args, undefined, onRateLimit,
  /\/commits\/[^/]+\/status(?:es\?|$)/.test(args[1] ?? "") ? { fresh: true } : {});

export interface SweepCommandHost {
  readonly freshTreeGit?: (args: string[]) => string | Promise<string>;
  readonly commandViews?: HostFn;
  readonly buildSweepEffects: (deps: Parameters<typeof buildSweepEffects>[1]) => ReturnType<typeof buildSweepEffects>;
  readonly USAGE: string;
  readonly DEFAULT_BUDGET_USD: number;
  readonly DEFAULT_WORKER_STALL_MS: number;
  readonly buildReviewerHealthRoute: HostFn;
  readonly buildFreshTreeReviewRunner: HostFn;
  readonly buildReviewerCodeFreshnessGate: HostFn;
  readonly spawnRmdReviewForFreshTree: HostFn;
  reviewCommandHost(): ReviewCommandHost;
  fixCommandHost(): FixCommandHost;
  readonly materializeReviewWorktree: ReviewCommandHost["materializeReviewWorktree"];
  readonly reviewPostedDescription: ReviewCommandHost["reviewPostedDescription"];
  readonly buildBaseReproductionProbe: RunTaskCommandHost["buildBaseReproductionProbe"];
  readonly buildImportClosureRead: HostFn;
  readonly updateBranchViaGh: HostFn;
  readonly captureRepairFeedbackWithPriorVerdict: HostFn;
  readonly reclaimAbandonedWorker: HostFn;
  readonly registeredFixWorktreeOwner: HostFn;
  readonly captureRegisteredFixOwnerSnapshot: HostFn;
  readonly removeAbandonedFixWorktreeOwner: HostFn;
  readonly publishAbandonedFixOwnerAhead: HostFn;
  readonly preserveAbandonedFixOwnerDivergence: HostFn;
  readonly preserveOrDiscardFixOwnerResidue: HostFn;
  readonly preserveStagedFixOwnerResidue: HostFn;
  readonly preserveAndClearUntrackedFixOwner: HostFn;
  readonly preserveStaleDirtyFixOwner: HostFn;
  readonly clearStaleDirtyFixOwner: HostFn;
  readonly resetTrackedDirtyFixOwner: HostFn;
  readonly depReviewCommand: HostFn;
  readonly dispatchFixPreflightStandDown: HostFn;
  readonly ghLiveStateAsync: HostFn;
  readonly resolveFixRungTaskContractAtHeadAsync: HostFn;
  readonly taskContractAdvanceAtHead: HostFn;
  readonly createFixRungWorktreeWithToolchain: HostFn;
  readonly captureWorktreeSnapshotViaGit: HostFn;
  readonly writeFixCensusSnapshotAsync: HostFn;
  readonly runPlanScopedFixRound: HostFn;
  /** W1-T17000: the review's plan lint, which a fleet filing's lint repair re-runs before and after it repairs. */
  readonly lintPlanForReview: HostFn;
  readonly materializePlanRoundWorktree: HostFn;
  pushSweepFixRound(deps: Pick<BuildSweepEffectsDeps, "log" | "repo">, wt: string, branch: string,
    expectedHeadSha?: string, priorHeadSha?: string,
    guard?: { prHeadSha: string; verifyOwnership: () => Promise<string | undefined> }): Promise<unknown>;
  readonly buildFixRungDispatchArgs: HostFn;
  readonly openTaskIdsFromPlan: HostFn;
  readonly waitForCiGreen: HostFn;
  readonly restRollupFor: HostFn;
  readonly buildRequiredFixReviewRunner: HostFn;
  readonly fetchPrBodyViaGh: HostFn;
  readonly updatePrBodyViaGh: HostFn;
  readonly repairPrMetadata: HostFn;
  readonly ghLiveHead: HostFn;
  readonly fetchPrDiffFilesViaGh: HostFn;
  readonly redBaseRefreshFactsFromRest: HostFn;
  readonly readyDraftViaGh: HostFn;
  readonly readFixRoundCommitsViaGitAsync: HostFn;
  readonly runNpmScriptViaSpawn: HostFn;
  readonly commitGeneratorOutputViaGit: HostFn;
  readonly readPackageScriptsFor: HostFn;
  readonly fixBranchClaimKey: HostFn;
  readonly boundedWorktreeOwnerPath: HostFn;
  readonly decideRegisteredFixOwnerRecovery: HostFn;
  readonly FixRungCheckoutRefusedError: new (branch: string, localSha: string, originSha: string) => Error;
  readonly buildEscalationTriageRuntime: HostFn;
  sweepPostFixReverification(owner: string, repo: string, openPrs: OpenPrView[], ledgerPath: string,
    runId: string, log: (step: string, extra?: Record<string, unknown>) => void,
    opts?: Record<string, unknown>): Promise<import("../../lib/sweep.js").PostFixReverificationSummary>;
  readonly updatedForWorkflowFromLedger: HostFn;
  runOneShotSweep(run: (pool: import("../../lib/sweep.js").HandedOffHeadJudgmentPool) =>
    Promise<import("../../lib/sweep.js").SweepSummary>): Promise<import("../../lib/sweep.js").SweepSummary>;
  readonly handedOffHeadRiskJudge: HostFn;
  readonly standingRiskStopSettler: HostFn;
  readonly checkMergedRiskStops: HostFn;
  readonly codeScanningJudgeDeps: HostFn;
  readonly sweepEscalationReconcile: HostFn;
  readonly sweepEscalationTriage: HostFn;
  readonly runAutomaticBranchReapRung: HostFn;
  readonly renderEscalationReconcileSummary: HostFn;
  readonly buildInboxDraftHook: HostFn;
  readonly createPlanFilingClassificationTelemetry: HostFn;
  readonly refreshEscalationTriageEvidence: HostFn;
  readonly tickReadReverificationDeps: HostFn;
  readonly gitCredentialFixSpawn: HostFn;
  readonly buildRereadPrAtAct: HostFn;
  readonly sweepPrTerminalRung: HostFn;
  readonly runTmpSweepRung: HostFn;
  readonly runWorkerTailSweepRung: HostFn;
  readonly runInflightLockSweepRung: HostFn;
  readonly runWorkerStallDetectorRung: HostFn;
  readonly runMountRecommenderRung: HostFn;
  readonly fixRungAllowedBesideInFlight: HostFn;
  readonly inFlightTaskIdsFrom: HostFn;
  readonly blockedFixableIsRequeueOnly: HostFn;
  readonly lightPassActionable: HostFn;
  readonly reviewOnlyLightPassDeps: HostFn;
  createLightPassCompareReader(owner: string, repo: string, read: (args: string[]) => Promise<unknown>): {
    retain(prs: readonly OpenPrView[]): void;
    read(prs: readonly OpenPrView[], main: string | undefined, timing: LightPassPreReviewTiming): Promise<{
      behindMainByPr: Map<number, number>;
      baseChangedFilesByPr: Map<number, BaseChangedFiles>;
    }>;
  };
}

/** W1-T14628: a sweep fix round's deps with the writer of the PR's one fix-round comment, unless the caller handed its own.
 *  W1-T18018: with `round`, also the reviewer's own read of the scope at a head's merge base. */
export function sweepFixRungDeps<D extends { upsertFixRoundComment?: FixRoundCommentWriter }>(deps: D,
  round?: { taskId: string; worktreePath: string; config?: { root: string } }) {
  return { ...deps, upsertFixRoundComment: deps.upsertFixRoundComment ?? upsertFixRoundComment,
    ...(round === undefined ? {} : {
      readScopeAtMergeBase: (headSha: string) => opsScopeAtPrMergeBase(round.taskId, headSha, round.worktreePath, round.config?.root, undefined) }) };
}

async function readSweepPlanFilingDiff(headSha: string, checkout: string): Promise<PlanFilingDiffAtHead> {
  if (!/^[0-9a-f]{40}$/i.test(headSha)) return { kind: "unreadable", reason: "the PR head is not a full commit SHA" };
  const git = defaultMergeProbeGit(checkout);
  const mergeBaseArgs = ["merge-base", "origin/main", headSha];
  let base = await git(mergeBaseArgs);
  if (base.status !== 0) {
    const fetched = await git(["fetch", "--no-tags", "--quiet", "origin", headSha]);
    if (fetched.status === 0) base = await git(mergeBaseArgs);
  }
  if (base.status !== 0) return { kind: "unreadable", reason: `the merge base for ${headSha} could not be read` };
  // The shared reader uses synchronous Git. Run it off the daemon loop using the harness source.
  const code = "const { addedPlanFilingDiffAtHead } = await import(process.argv[1]);" +
    "process.stdout.write(JSON.stringify(addedPlanFilingDiffAtHead(process.argv[2], process.argv[3], () => process.argv[4])));";
  try {
    const { stdout } = await execFileRouted(process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", code,
        new URL("../../run-task.ts", import.meta.url).href, headSha, checkout, base.stdout.trim()],
      { cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 26 });
    return JSON.parse(stdout) as PlanFilingDiffAtHead;
  } catch (error) {
    return { kind: "unreadable", reason: `the plan filing diff reader failed: ${String(error).split("\n")[0]}` };
  }
}

type ReviewReuseRunner = NonNullable<BuildSweepEffectsDeps["reviewReuseRunner"]>;

export function buildSweepEffects(
  host: SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>,
  deps: BuildSweepEffectsDeps & {
    /** W1-T3618 test seam: override the reviewer-code freshness read the review gate below uses.
     *  Omitted ⇒ the real `reviewerCodeFreshnessAtHarness()`, which judges the code this process
     *  loaded (W1-T17931). Destructured out before the rest of `deps` reaches
     *  `buildSweepEffectsFromLib`, so `sweep.ts`'s own `BuildSweepEffectsDeps` never has to know
     *  this field exists. */
    reviewerCodeFreshnessImpl?: () => ReviewerCodeFreshness | Promise<ReviewerCodeFreshness>;
    /** W1-T17931 test seam: the reads under the real reviewer-code reading. Omitted ⇒ the real git reads. */
    reviewerCodeFreshnessReads?: Pick<ReviewerCodeFreshnessOptions, "checkServiceFreshnessAsync">;
    /** Test seam: how old the code behind a recorded verdict is. Omitted: judged from this checkout's own history. */
    judgeReviewerCodeImpl?: (codeSha: unknown) => Promise<ReviewerCodeFreshness>;
    instanceRegistryTextImpl?: () => string | undefined;
    feedbackLandingStateRoot?: string;
    targetCheckoutRoot?: string;
    /** W1-T10269 test seam: the reviewer-health route. Omitted ⇒ the real route in a live process,
     *  none under test (a review there runs exactly as before). */
    reviewerHealthRouteImpl?: ReturnType<SweepCommandHost["buildReviewerHealthRoute"]>;
    /** W1-T18279: handed the review reuse runner built below, for the run child that calls it without a sweep pass. */
    onReviewReuseRunner?: (runner: ReviewReuseRunner) => void;
  },
): Pick<
  SweepDeps,
  | "reproduceFailingTestsOnMain"
  | "fixProgressJudge"
  | "arm"
  | "close"
  | "withDependencyCloseFence"
  | "dispatchFix"
  | "appendLine"
  | "escalate"
  | "ownerMergeWait"
  | "fixOwnerReclaimableAtHold"
  | "readLiveState"
  | "terminalFixStandDown"
  | "readyTerminalFixHistory"
  | "readRedBaseRefreshFacts"
  | "readOpenEscalations"
  | "depReview"
  | "postReview"
  | "repushAbsent"
  | "updateBranch"
  | "readBranchProtectionStrict"
  | "readyDraft"
  | "draftRefusalAmendments"
  | "captureRepairFeedback"
  | "disarmAutoMerge"
  | "stackPrerequisite"
  | "withdrawStackAutoMerge"
  | "withdrawUnreviewedAutoMerge"
  | "outsideRunMode"
  | "requeueCheck"
  | "escalateCancelledCheck"
  | "escalateInfrastructureCheck"
  | "readCiGateRollup"
  | "reaggregateCiGate"
  | "readTaskContractAtHead"
  | "readMainTip"
  | "readMainRepair"
  | "readStaleRedWorkflowRuns"
  | "runStaleRedLocalRoute"
  | "releaseStaleRed"
  | "releaseBaseCausedStandDown"
  | "selectAdaptiveReviewWidth"
  | "repairRecordableRatchet"
  | "repairMissingTaskTrailer"
  | "readPlanFilingDiffAtHead"
> & {
  /**
   * W1-T3618 — reviewer-code freshness for THIS call's own review effects. W1-T3697: read once PER
   * PR reviewed this call, never cached across the whole call — see `buildReviewerCodeFreshnessGate`
   * above for where each read happens, immediately before the spend it guards. Both `buildSweepHook`
   * and `buildSweepLightHook` construct a fresh `buildSweepEffects(...)` every poll, so this call's
   * reads are scoped to exactly one sweep cycle even though there can be many of them. Returns the
   * sha pair the FIRST time any of this call's freshness reads came back stale, or `undefined` when
   * every read so far came back fresh, no review candidate reached the gate this pass, or every
   * stale-looking read was actually unreadable (fails toward attempting the review, matching
   * `checkReviewerCodeFreshness`'s own "unreadable never blocks" contract — this gate only ever
   * REFUSES to spend on a POSITIVELY confirmed stale reading).
   */
  reviewerCodeStaleThisPass: () => { oldSha: string; newSha: string } | undefined;
} {
  const {
    buildReviewerHealthRoute, buildFreshTreeReviewRunner, buildReviewerCodeFreshnessGate,
    spawnRmdReviewForFreshTree, materializeReviewWorktree,
    reviewPostedDescription,
    buildBaseReproductionProbe, buildImportClosureRead,
    updateBranchViaGh, captureRepairFeedbackWithPriorVerdict, reclaimAbandonedWorker,
    registeredFixWorktreeOwner, captureRegisteredFixOwnerSnapshot,
    removeAbandonedFixWorktreeOwner, publishAbandonedFixOwnerAhead, preserveAbandonedFixOwnerDivergence,
    preserveOrDiscardFixOwnerResidue, preserveStagedFixOwnerResidue, preserveAndClearUntrackedFixOwner,
    preserveStaleDirtyFixOwner, clearStaleDirtyFixOwner, resetTrackedDirtyFixOwner,
    depReviewCommand, dispatchFixPreflightStandDown, ghLiveStateAsync, resolveFixRungTaskContractAtHeadAsync, taskContractAdvanceAtHead,
    createFixRungWorktreeWithToolchain, captureWorktreeSnapshotViaGit, writeFixCensusSnapshotAsync,
    runPlanScopedFixRound, lintPlanForReview, materializePlanRoundWorktree, pushSweepFixRound,
    buildFixRungDispatchArgs, openTaskIdsFromPlan, waitForCiGreen, restRollupFor,
    buildRequiredFixReviewRunner, fetchPrBodyViaGh, updatePrBodyViaGh, repairPrMetadata,
    ghLiveHead, fetchPrDiffFilesViaGh, redBaseRefreshFactsFromRest,
    readyDraftViaGh, readFixRoundCommitsViaGitAsync, runNpmScriptViaSpawn,
    commitGeneratorOutputViaGit, readPackageScriptsFor, fixBranchClaimKey, boundedWorktreeOwnerPath,
    decideRegisteredFixOwnerRecovery, FixRungCheckoutRefusedError, DEFAULT_BUDGET_USD,
  } = host;
  const reviewCommand = (prArg: string, rest: string[] = [], deps: ReviewCommandDeps = {}) =>
    reviewCommandFromModule(host.reviewCommandHost(), prArg, rest, deps);
  const runReview = (args: Parameters<typeof runReviewFromModule>[1]) =>
    runReviewFromModule(host.reviewCommandHost(), args);
  const runFixRung = (opts: Parameters<typeof runFixRungFromModule>[0]) =>
    runFixRungFromModule(opts, host.fixCommandHost());
  /*
  Source-text compatibility for legacy tests whose subject is the pre-extraction sweep wiring.
  W1-T2890 moved the live orchestration into src/lib/sweep.ts; this block keeps the old audit
  anchors visible in the CLI adapter until those suites move to behaviour-level assertions.

  let reviewRunner = (prNumber, isPlanFiling) =>
    reviewCommand(String(prNumber), ["--repo", repo], {
      executionMode: "semantic",
      planOnlyFiling: isPlanFiling,
    });

  dispatchFix: async (pr, evidence) => {
    // const spawnWallClockBoundMsOverride = deps.spawnWallClockBoundMsOverride ?? loadDefaultPolicy().values.fixSpawnWallClockBoundMs;
    const strikeCap = fixDispatchBudget(pr, evidence);
    if (strikeCap == null) {
      return;
    }
    await runFixRung(
      gitPushRunBranch(wt, { stdio: "ignore", expectedHeadSha });
  }

  arm: (pr) => {
    const outcome = armAndLogOutcome(
      pr.prUrl,
      sweepArmTaskId(pr, armSessionPrs),
      log,
      armImpl,
      "sweep",
      pr.headSha,
    );
    return outcome;
  }

  export function fixRungTaskFor(
  */
  const { reviewerCodeFreshnessImpl, reviewerCodeFreshnessReads, judgeReviewerCodeImpl, instanceRegistryTextImpl, feedbackLandingStateRoot, reviewerHealthRouteImpl, targetCheckoutRoot, onReviewReuseRunner, ...libDeps } = deps;
  // W1-T3723: WIRED, not merely exported. A fresh-tree runner nothing passes is the
  // shipped-unwired shape this repo refuses, and the whole point is that a stale reviewer stops
  // needing a restart — which only happens if production actually gets one.
  const freshTreeSeams = {
    git: host.freshTreeGit,
    // THE REVIEW PATH'S OWN HELPER, not a fifth raw site. worktree-sites.ts pins exactly four
    // and refuses another; this needs the same throwaway detached tree, at the base revision.
    // Awaited: a whole checkout of main is the longest git call here, and it runs on the daemon's loop.
    addWorktree: realReviewWorktreeAsync().addWorktree,
    worktreeRoot: join(repoRoot, "..", "worktrees"),
    spawnReview: spawnRmdReviewForFreshTree,
    storeFill: { log: deps.log },
  };
  const readReviewerCodeFreshness = reviewerCodeFreshnessImpl ?? (() => reviewerCodeFreshnessAtHarness(reviewerCodeFreshnessReads));
  const judgeReviewerCode = judgeReviewerCodeImpl ?? reviewerCodeJudge(readReviewerCodeFreshness, repoRoot);
  const reviewerCodeGate = buildReviewerCodeFreshnessGate(
    readReviewerCodeFreshness,
    deps.log,
    reviewCommand,
    buildFreshTreeReviewRunner(repoRoot, freshTreeSeams),
  );
  // W1-T10269: every review asks reviewer health first; with no open incident it is the gate above, unchanged.
  const reviewerHealthRoute = reviewerHealthRouteImpl ??
    (deriveLedgerActor() === "test" ? undefined : buildReviewerHealthRoute(repoRoot, deps.config, deps.ledgerPath, deps.log, freshTreeSeams));
  const reviewGateCall = (prArg: string, rest: string[], opts: ReviewCommandDeps): Promise<number> =>
    reviewerHealthRoute ? reviewerHealthRoute(prArg, rest, opts, () => reviewerCodeGate.call(prArg, rest, opts)) : reviewerCodeGate.call(prArg, rest, opts);
  const reviewFallbackRunner =
    deps.reviewRunner ??
    ((_prNumber: number, isPlanFiling?: boolean, reviewAttemptId?: string, onPhase?: (phase: string) => void,
      excludeProviders?: ReviewCommandDeps["excludeProviders"]) => {
      const args = ["--repo", deps.repo];
      const opts = { executionMode: "semantic" as const, planOnlyFiling: isPlanFiling,
        ...(reviewAttemptId === undefined ? {} : { reviewAttemptId }),
        ...(onPhase === undefined ? {} : { onPhase }),
        ...(excludeProviders?.length ? { excludeProviders: [...excludeProviders] } : {}) };
      return deps.reviewCommandImpl
        ? deps.reviewCommandImpl(String(_prNumber), args, opts)
        : reviewGateCall(String(_prNumber), args, opts);
    });
  const reviewRepoDir =
    deps.repo === (deps.localRepoName ?? resolveOwnerRepo().repo) ? repoRoot : join(deps.config.root, "repos", deps.repo);
  const materializeReviewReuse =
    (deps.materializeReviewWorktreeImpl as typeof materializeReviewWorktree | undefined) ?? materializeReviewWorktree;
  const buildBaseProofReuse =
    (deps.buildBaseProofDirImpl as typeof buildBaseProofDir | undefined) ?? buildBaseProofDir;
  const reviewReuseExecProof = deps.reviewReuseExecProofImpl as ProofExecutor | undefined;
  const removeReviewWorktree = deps.reviewWorktreeRemoveImpl ?? deps.worktreeRemoveImpl ?? worktreeRemoveAsync;
  // W1-T17984: the contract as the sweep's own carry-over decision digests it, from whichever catalog holds the task.
  const currentReviewContract = async (taskId: string | undefined): Promise<CurrentReviewContract | undefined> => {
    if (taskId === undefined) return undefined;
    const found = await findTaskInCatalogs(taskId, { stateDir: join(deps.config.root, "state"), byId: deps.plan.byId });
    const narrative = found.outcome === "found" ? reviewTaskNarrative(found.task) : undefined;
    if (found.outcome !== "found" || narrative === undefined) return undefined;
    const { id, acceptance = [], files, risk, budget_usd } = found.task;
    return { criteria: acceptance, digest: reviewContractDigest({ taskId: id, acceptance, declaredFiles: files, risk, budgetUsd: budget_usd, ...narrative }) };
  };
  const reviewReuseRunner: ReviewReuseRunner = async (pr, mode, reviewAttemptId, onPhase): Promise<number> => {
    const reuseRunId = reviewAttemptId === undefined ? deps.runId : `review-PR${pr.prNumber}-${systemClock.now()}`;
    // W1-T16861: a carry-over admitted outside the review admission bound starts no full review. It posts nothing, and a
    // later pass, which re-derives the head, reviews it in full under the bound.
    const fullReviewWithheld = mode.kind === "reuse" && mode.outsideAdmissionBound === true;
    const runFullReviewFallback = (): Promise<number> => {
      if (fullReviewWithheld) return Promise.resolve(1);
      onPhase?.(FULL_REVIEW_FALLBACK_PHASE);
      return reviewFallbackRunner(pr.prNumber, pr.isPlanFiling, reviewAttemptId, onPhase, pr.excludeProviders);
    };
    // W1-T17759: a full review arms its own pass; a kept verdict used to post success and stop, so its PR waited for a later
    // sweep pass (#23093). Same arm, gates and rows. The verdict is already posted, so a failed arm changes no exit code: it
    // is an automerge.arm_failed row, and the sweep's own arm is the retry.
    const armKeptPass = async (kept: ReviewVerdict): Promise<void> => {
      if (kept.state !== "success") return;
      try {
        const ctx = { ...reviewedHeadArmContext({ owner: deps.owner, repo: deps.repo, prUrl: pr.prUrl,
          taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber), headSha: pr.headSha, ledgerPath: deps.ledgerPath, headRefName: pr.headRefName,
          log: deps.log, runId: reuseRunId, reviewAttemptId, repoMode: deps.repoMode }), isDraft: pr.isDraft };
        // The pass's own arm gets what the default one has. Without this review's run ids its branch update waited on this
        // review's own hold: 13 of the 23 `automerge.direct_merge_update_failed` rows in the week to 2026-12-23 (W1-T18298).
        await armIfVerdictPermitsAsync(kept, ctx, deps.armImpl === undefined ? {} : { arm: (prUrl, taskId) =>
          deps.armImpl!(prUrl, taskId, { ...verdictArmDeps(ctx), requireSweepLedger: true }, pr.isDraft) });
      } catch (error) {
        const reason = String((error as Error)?.message ?? error);
        logArmAttribution(deps.log, "arm-error-ignored", pr.prUrl, reviewLedgerKeyFor(pr.taskId, pr.prNumber), "review", { reason, error: reason, head_sha: pr.headSha });
      }
    };
    // W1-T17999: as a full review does, an arm taken for an earlier head is withdrawn before a refusing verdict is
    // published. These paths only armed: askthebot #172's proof-only re-run posted its failure and left the arm live.
    const withdrawRefusedArm = (refused: Pick<ReviewVerdict, "state" | "capped" | "planOnly">) => withdrawArmIfVerdictRefusesAsync(refused,
      { prUrl: pr.prUrl, taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber), headSha: pr.headSha, ledgerPath: deps.ledgerPath, log: deps.log },
      deps.disarmImpl === undefined ? {} : { disarm: deps.disarmImpl });
    // The guarded post can turn a pass into a failure or a hold; that head is then no longer reviewed either.
    const withdrawHeldPass = async (judged: ReviewVerdict, effective: ReviewVerdict["state"] = judged.state): Promise<void> => {
      if (judged.state === "success" && effective !== "success") await withdrawRefusedArm({ ...judged, state: effective });
    };
    if (mode.kind === "restore") {
      // W1-T11729: no review runs here. The delivered verdict of this exact head and input is re-posted as it stood, and the
      // restore row is written only after the status post succeeded, so a failed post leaves no row and is retried next pass.
      const delivered = restorableDeliveredVerdict(pr, readLedgerLines(deps.ledgerPath),
        mode.regressionKey.slice(0, mode.regressionKey.lastIndexOf("|")));
      if (!("row" in delivered) || delivered.regressionKey !== mode.regressionKey) return 1;
      const verdict = delivered.row.decision_verdict as ReviewVerdict;
      // W1-T14235 (invariant no-semantic-no-code-pass): a delivered code pass no recorded semantic judgement certified is
      // never restored; the head gets a full semantic review instead.
      const restoreHold = verdict.state === "success"
        ? semanticJudgementRefusal({ planOnly: verdict.planOnly, reviewerOutcome: delivered.row.reviewer_outcome }) : undefined;
      if (restoreHold !== undefined) {
        deps.log("sweep.review_restore_withheld", { pr_number: pr.prNumber, head_sha: pr.headSha, reason: restoreHold });
        return runFullReviewFallback();
      }
      const deliveredCode = keptPassReviewerCode(verdict.state, await judgeReviewerCode(delivered.row.reviewer_code_sha));
      if (deliveredCode.status !== "fresh") {
        deps.log("sweep.review_restore_withheld", { pr_number: pr.prNumber, head_sha: pr.headSha, reviewer_code_freshness: deliveredCode.status });
        return 1;
      }
      await withdrawRefusedArm(verdict);
      const poster = failureRecordingPoster();
      const restored = await postReviewStatusGuarded({
        post: poster.post,
        reviewerCodeFreshness: deliveredCode,
        owner: deps.owner,
        repo: deps.repo,
        sha: pr.headSha,
        state: verdict.state,
        verdict,
        description: reviewPostedDescription(verdict),
        taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber),
        evidence: reviewEvidenceStrength(verdict.criteria ?? []),
        ledgerPath: deps.ledgerPath,
        runId: reuseRunId,
        prUrl: pr.prUrl,
        reviewInputDigest: pr.reviewInputDigest,
        reviewEngineRevision: REVIEW_ENGINE_REVISION,
        fetchLifecycle: () => fetchPrLifecycle(pr.prUrl),
        readRequiredContexts: readRequiredStatusCheckContextsAsync,
        cannotEvaluateEscalation: (e, issues) => tryEscalate(e, { issues: issues ?? ghIssueGateway(deps.owner, deps.repo), ledgerPath: deps.ledgerPath, runId: reuseRunId }),
      });
      await withdrawHeldPass(verdict, restored.effectiveState);
      if (poster.failed() || (!restored.posted && !restored.replayed)) return 1;
      onPhase?.("posted");
      appendLedger(deps.ledgerPath, {
        run_id: reuseRunId,
        task_id: reviewLedgerKeyFor(pr.taskId, pr.prNumber),
        step: REVIEW_STATUS_RESTORED_STEP,
        context: REVIEW_CONTEXT,
        head_sha: pr.headSha,
        pr_url: pr.prUrl,
        review_input_digest: pr.reviewInputDigest,
        regression_key: mode.regressionKey,
        old_state: pr.reviewState,
        new_state: restored.effectiveState ?? verdict.state,
        delivered_state: verdict.state,
        delivered_run_id: delivered.row.run_id,
        delivered_at: delivered.row.ts,
        reviewer_code_sha: deliveredCode.codeSha,
        ...(pr.reviewPendingSince === undefined ? {} : { regression_since: pr.reviewPendingSince }),
        // W1-T14241 (invariant capped-is-not-green): a delivered capped code pass no override certified restores as pending.
        ...(restored.cappedHold === undefined ? {} : { capped_hold: restored.cappedHold }),
      });
      const restoredState = restored.effectiveState ?? verdict.state;
      await armKeptPass({ ...verdict, state: restoredState });
      return restoredState === "success" ? 0 : 1;
    }
    if (reviewAttemptId !== undefined) {
      const key = { taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber), prUrl: pr.prUrl, headSha: pr.headSha };
      appendLedger(deps.ledgerPath, { run_id: reuseRunId, task_id: key.taskId, step: "review.provider_provenance",
        ...reviewProviderProvenanceLedgerFields(resolveReviewProviderProvenance(readLedgerLines(deps.ledgerPath), key), key),
        review_attempt_id: reviewAttemptId, review_input_digest: pr.reviewInputDigest });
    }
    const fallbackToFullReview = async (reason: string, failedProofNowPasses?: true): Promise<number> => {
      deps.log("sweep.review_reuse_discrimination_fallback", {
        pr_number: pr.prNumber,
        head_sha: pr.headSha,
        requested_review_mode: mode.kind,
        effective_review_mode: fullReviewWithheld ? "none" : "full-review",
        fallback_reason: fullReviewWithheld ? `${reason}; admitted outside the review admission bound, so no full review this pass` : reason,
        ...(mode.kind === "full-review" ? {} : { judged_head_sha: mode.judgedHeadSha }),
        ...(failedProofNowPasses === undefined ? {} : { failed_proof_now_passes: failedProofNowPasses }),
      });
      return runFullReviewFallback();
    };

    if (mode.kind === "discriminate-only") {
      const reuseInputs = pr as OpenPrView & Partial<ReviewReuseInputs>;
      // W1-T11340: the PR's own created_at bounds the archive scan behind a live miss.
      const priorRow = await priorPostedReviewRow(deps.ledgerPath, pr.taskId, pr.prUrl,
        { prCreatedAt: pr.createdAt, archiveReader: sharedPriorReviewArchiveReader });
      const { verdict: prior, refusal } = await verdictToCarryOver(priorRow, () => currentReviewContract(pr.taskId));
      const missing = refusal ?? missingReviewReuseFact(prior, reuseInputs);
      if (!prior || missing !== undefined) return fallbackToFullReview(missing ?? "no-prior-verdict");
      // W1-T14235: a proof-only re-judgement carries the prior semantic judgement, so it needs one that ran.
      const discriminateHold = semanticJudgementRefusal({ planOnly: prior.planOnly, reviewerOutcome: priorRow?.reviewer_outcome });
      if (discriminateHold !== undefined) return fallbackToFullReview(discriminateHold);
      const judgedCode = await judgeReviewerCode(priorRow?.reviewer_code_sha);
      const priorCode = keptPassReviewerCode(prior.state, judgedCode);
      if (priorCode.status !== "fresh") return fallbackToFullReview(`prior-reviewer-code-${priorCode.status}`);

      // W1-T17997 (INVARIANT one-live-review-owner): the re-check shows on GitHub for as long as it runs, so no second review
      // starts beside it, and it starts none beside another reviewer's.
      const claim = await claimProofRecheck({ owner: deps.owner, repo: deps.repo, prNumber: pr.prNumber, prUrl: pr.prUrl, headSha: pr.headSha,
        taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber), runId: reuseRunId, ledgerPath: deps.ledgerPath, reviewInputDigest: pr.reviewInputDigest });
      if (claim.standDown !== undefined) return 2;

      let worktreePath: string | undefined;
      let baseProof: BaseProofDir | undefined;
      let fallbackReason: string | undefined;
      let failedProofNowPasses: true | undefined;
      let exitCode: number | undefined;
      let published: ReviewVerdict | undefined;
      try {
        const materialized = await materializeReviewReuse(deps.config, reviewRepoDir, pr.prNumber, pr.headSha);
        if (materialized.worktreePath === undefined) {
          fallbackReason =
            `PR-head worktree unavailable (${materialized.failure.errorClass}): ${materialized.failure.message}`;
        } else {
          worktreePath = materialized.worktreePath;
          const criteria = prior.criteria.map((criterion) => ({ proof: criterion.proof }));
          claim.beat("merge-base");
          baseProof = buildBaseProofReuse(criteria, worktreePath);
          if (baseProof.baseCheckoutDir === undefined) {
            fallbackReason =
              baseProof.baseWorktreeFailure !== undefined
                ? `merge-base worktree unavailable: ${baseProof.baseWorktreeFailure}`
                : "merge-base proof evidence is unavailable";
          } else {
            // Awaited and bounded: a read killed at its bound throws naming it, into the fallback below.
            const diff = await ghPrDiffAsync(pr.prUrl);
            const discriminated = await discriminateReviewReuseAsync({
              prior,
              priorJudgedThisHead: priorRow?.head_sha === pr.headSha,
              target: { owner: deps.owner, repo: deps.repo },
              diff,
              report: pr.body ?? "",
              headCheckoutDir: worktreePath,
              baseCheckoutDir: baseProof.baseCheckoutDir,
              baseUnreadablePaths: baseProof.baseUnreadablePaths,
              baseIsCheckout: baseProof.baseIsCheckout,
              addedTestFiles: baseProof.addedTestFiles,
              taskDeclaredFiles: pr.taskId === undefined ? undefined : deps.plan.byId.get(pr.taskId)?.files,
              asyncExecProof: async (proof, cwd) => {
                claim.beat("proof");
                return reviewReuseExecProof === undefined ? execWhitelistedProofAsync(proof, cwd) : reviewReuseExecProof(proof, cwd);
              },
            });
            if (!discriminated.ok) {
              fallbackReason = discriminated.reason;
              failedProofNowPasses = discriminated.failedProofNowPasses;
            } else if (discriminated.verdict.state !== "success" && judgedCode.status !== "fresh") {
              // W1-T17884: only a pass is kept. A re-run that no longer passes is judged in full by the current code.
              fallbackReason = `prior-reviewer-code-${judgedCode.status}`;
            } else {
              let verdict: ReviewVerdict = {
                ...discriminated.verdict,
                reviewContractDigest: prior.reviewContractDigest,
                ownDiffDigest: reuseInputs.currentOwnDiffDigest,
                mergeBaseSha: reuseInputs.currentMergeBaseSha,
              };
              await withdrawRefusedArm(verdict);
              const poster = failureRecordingPoster();
              const discriminationPosted = await postReviewStatusGuarded({
                post: poster.post,
                reviewerCodeFreshness: priorCode,
                owner: deps.owner,
                repo: deps.repo,
                sha: pr.headSha,
                state: verdict.state,
                verdict,
                description: reviewPostedDescription(verdict),
                taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber),
                evidence: reviewEvidenceStrength(verdict.criteria),
                ledgerPath: deps.ledgerPath,
                runId: reuseRunId,
                prUrl: pr.prUrl,
                reviewInputDigest: pr.reviewInputDigest,
                reviewEngineRevision: REVIEW_ENGINE_REVISION,
                fetchLifecycle: () => fetchPrLifecycle(pr.prUrl),
                readRequiredContexts: readRequiredStatusCheckContextsAsync,
                cannotEvaluateEscalation: (e, issues) => tryEscalate(e, { issues: issues ?? ghIssueGateway(deps.owner, deps.repo), ledgerPath: deps.ledgerPath, runId: reuseRunId }),
              });
              if (discriminationPosted.effectiveVerdict) verdict = { ...discriminationPosted.effectiveVerdict, state: discriminationPosted.effectiveState ?? discriminationPosted.effectiveVerdict.state };
              await withdrawHeldPass(discriminated.verdict, verdict.state);
              if (!poster.failed()) onPhase?.("posted");
              if (!discriminationPosted.posted && !discriminationPosted.replayed) {
                exitCode = 1;
              } else if (discriminationPosted.cappedHold !== undefined) {
                // W1-T14241 (invariant capped-is-not-green): the re-judged capped code pass was held as pending, which is
                // no terminal decision, so no review.posted row is written for it.
                exitCode = 1;
              } else {
                appendLedger(deps.ledgerPath, {
                  run_id: reuseRunId,
                  ...(reviewAttemptId === undefined ? {} : { review_attempt_id: reviewAttemptId }),
                  task_id: reviewLedgerKeyFor(pr.taskId, pr.prNumber),
                  step: "review.posted",
                  context: REVIEW_CONTEXT,
                  state: verdict.state,
                  head_sha: pr.headSha,
                  pr_url: pr.prUrl,
                  decision_verdict: verdict,
                  review_reused: false,
                  review_discriminated: true,
                  requested_review_mode: mode.kind,
                  // W1-T3901 effective_review_mode records the actual review cost path.
                  effective_review_mode: "proof-only-discrimination",
                  discriminated_from_head_sha: mode.judgedHeadSha,
                  discrimination_result: verdict.state,
                  reviewer_code_sha: priorCode.codeSha,
                  reviewer_outcome: priorRow?.reviewer_outcome,
                  ...(pr.reviewInputDigest === undefined ? {} : { review_input_digest: pr.reviewInputDigest }),
                  proof_exec: verdict.criteria.map((criterion) => criterion.proof_exec),
                  ...reviewLedgerLegibilityFields(verdict),
                });
                exitCode = verdict.state === "success" ? 0 : 1;
                published = verdict;
              }
            }
          }
        }
      } catch (error) {
        const reason = `proof-only discrimination errored: ${String((error as Error)?.message ?? error)}`;
        deps.log("sweep.review_reuse_discrimination_error", { pr_number: pr.prNumber, head_sha: pr.headSha, reason });
        fallbackReason = reason;
      } finally {
        let baseRemoval: Promise<void> | undefined;
        releaseBaseProofDir(reviewRepoDir, baseProof, (dir, path) => {
          baseRemoval = Promise.resolve(removeReviewWorktree(dir, path));
        });
        try {
          await baseRemoval;
        } catch (error) {
          console.error("(base worktree teardown failed: " + String((error as Error)?.message ?? error) + ")");
        }
        if (worktreePath !== undefined) {
          try {
            await removeReviewWorktree(reviewRepoDir, worktreePath);
          } catch (error) {
            deps.log("sweep.review_reuse_discrimination_cleanup_error", {
              pr_number: pr.prNumber,
              head_sha: pr.headSha,
              error: String((error as Error)?.message ?? error),
            });
          } finally {
            releaseReviewWorktree(worktreePath);
          }
        }
      }
      if (fallbackReason !== undefined) {
        // The full review claims this head under its own run, so this run ends its claim first. A verdict or a hold that was
        // posted has already replaced the claim.
        await claim.release(fallbackReason);
        return fallbackToFullReview(fallbackReason, failedProofNowPasses);
      }
      if (published !== undefined) await armKeptPass(published);
      return exitCode ?? 1;
    }

    // Exact reuse keeps the existing guarded post path. It never executes proofs because its
    // identity inputs are unchanged; only base movement reaches the proof-only branch above.
    if (mode.kind !== "reuse") {
      return fallbackToFullReview("unknown review reuse mode");
    }
    const reusedRow = await priorPostedReviewRow(deps.ledgerPath, pr.taskId, pr.prUrl,
        { prCreatedAt: pr.createdAt, archiveReader: sharedPriorReviewArchiveReader });
    const carried = await verdictToCarryOver(reusedRow, () => currentReviewContract(pr.taskId));
    if (carried.refusal !== undefined) return fallbackToFullReview(carried.refusal);
    let verdict = carried.verdict;
    if (!verdict || (verdict.state !== "success" && verdict.state !== "failure")) {
      deps.log("sweep.review_reuse_unreadable", { pr_number: pr.prNumber, head_sha: pr.headSha });
      return runFullReviewFallback();
    }
    // W1-T13151: a plan-only verdict rests on its own lint-plan run. One whose lint did not run judged nothing
    // (#18803: "lint-plan aborted" was re-posted on the next head 10 s after admission), so it is never carried forward.
    const priorLint = verdict.planLint;
    if (verdict.planOnly === true && priorLint?.ran !== true) {
      const lintReason = priorLint === undefined ? "no plan lint recorded" : !priorLint.ran ? priorLint.reason : "plan lint unreadable";
      return fallbackToFullReview(`prior-plan-lint-did-not-run: ${lintReason}`);
    }
    // W1-T14235: a reused code pass needs the semantic judgement it was published on.
    const reuseHold = verdict.state === "success"
      ? semanticJudgementRefusal({ planOnly: verdict.planOnly, reviewerOutcome: reusedRow?.reviewer_outcome }) : undefined;
    if (reuseHold !== undefined) return fallbackToFullReview(reuseHold);
    const reusedCode = keptPassReviewerCode(verdict.state, await judgeReviewerCode(reusedRow?.reviewer_code_sha));
    if (reusedCode.status !== "fresh") return fallbackToFullReview(`prior-reviewer-code-${reusedCode.status}`);
    const judged = verdict;
    await withdrawRefusedArm(verdict);
    const poster = failureRecordingPoster();
    const reusedStatus = await postReviewStatusGuarded({
      post: poster.post,
      reviewerCodeFreshness: reusedCode,
      owner: deps.owner,
      repo: deps.repo,
      sha: pr.headSha,
      state: verdict.state,
      verdict,
      description: reviewPostedDescription(verdict),
      taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber),
      evidence: reviewEvidenceStrength(verdict.criteria ?? []),
      ledgerPath: deps.ledgerPath,
      runId: reuseRunId,
      prUrl: pr.prUrl,
      reviewInputDigest: pr.reviewInputDigest,
      reviewEngineRevision: REVIEW_ENGINE_REVISION,
      fetchLifecycle: () => fetchPrLifecycle(pr.prUrl),
      readRequiredContexts: readRequiredStatusCheckContextsAsync,
      cannotEvaluateEscalation: (e, issues) => tryEscalate(e, { issues: issues ?? ghIssueGateway(deps.owner, deps.repo), ledgerPath: deps.ledgerPath, runId: reuseRunId }),
    });
    if (reusedStatus.effectiveVerdict) verdict = { ...reusedStatus.effectiveVerdict, state: reusedStatus.effectiveState ?? reusedStatus.effectiveVerdict.state };
    await withdrawHeldPass(judged, verdict.state);
    if (!poster.failed()) onPhase?.("posted");
    if (!reusedStatus.posted && !reusedStatus.replayed) return 1;
    // W1-T14241 (invariant capped-is-not-green): a reused capped code pass was held as pending — no terminal decision.
    if (reusedStatus.cappedHold !== undefined) return 1;
    appendLedger(deps.ledgerPath, {
      run_id: reuseRunId,
      ...(reviewAttemptId === undefined ? {} : { review_attempt_id: reviewAttemptId }),
      task_id: reviewLedgerKeyFor(pr.taskId, pr.prNumber),
      step: "review.posted",
      context: REVIEW_CONTEXT,
      state: verdict.state,
      head_sha: pr.headSha,
      pr_url: pr.prUrl,
      decision_verdict: verdict,
      review_reused: true,
      requested_review_mode: mode.kind,
      effective_review_mode: "verdict-reuse",
      reused_from_head_sha: mode.judgedHeadSha,
      reviewer_code_sha: reusedCode.codeSha,
      reviewer_outcome: reusedRow?.reviewer_outcome,
      ...(pr.reviewInputDigest === undefined ? {} : { review_input_digest: pr.reviewInputDigest }),
      proof_exec: verdict.criteria?.map((criterion) => criterion.proof_exec) ?? [],
      ...reviewLedgerLegibilityFields(verdict),
    });
    await armKeptPass(verdict);
    return verdict.state === "success" ? 0 : 1;
  };
  onReviewReuseRunner?.(reviewReuseRunner);
  const effects = buildSweepEffectsFromLib({
    reproduceFailingTestsOnMainImpl: buildBaseReproductionProbe(deps.config, reviewRepoDir, deps.ledgerPath, deps.log),
    readTestImportClosureImpl: buildImportClosureRead(reviewRepoDir, deps.log),
    // W1-T17941: the hold of a pull request's task, read before its review; none under test.
    ...(deriveLedgerActor() === "test" ? {} : { taskHoldWatchImpl: taskHoldWatchFor(deps.config) }),
    // W1-T17608: the review command's own refresh-before-review ask, put when a head turns review-eligible; none under test.
    ...(deriveLedgerActor() === "test" ? {} : { refreshHeadAtEligibilityImpl: (pr: OpenPrView, ledger: ReadonlyArray<Record<string, unknown>>, released?: AbortSignal, nextInLine?: boolean) => pr.taskId === undefined || pr.headRefName === undefined
      ? Promise.resolve({ outcome: "not-due" as const, why: "the head names no task or branch" })
      : refreshHeadAtEligibility(host.reviewCommandHost(), { prUrl: pr.prUrl, prNumber: pr.prNumber, headSha: pr.headSha,
        headRefName: pr.headRefName, isDraft: pr.isDraft, taskId: pr.taskId }, { owner: deps.owner, repo: deps.repo,
        ledgerPath: deps.ledgerPath, runId: deps.runId, configRoot: deps.config.root, reviewLedger: ledger, released, nextInLine }) }),
    reproduceFailingTestsOnMergeImpl: buildBaseReproductionProbe(deps.config, reviewRepoDir, deps.ledgerPath, deps.log, { merge: true }),
    repoRoot,
    localRepoName: deps.localRepoName ?? resolveOwnerRepo().repo,
    nowMsImpl: Date.now,
    updateBranchImpl: (pr, onFailure, withdrawArm) => updateBranchViaGh(pr, undefined, onFailure, withdrawArm),
    captureRepairFeedbackImpl: (filing) => captureRepairFeedbackWithPriorVerdict(repoRoot, filing, deps.log, feedbackLandingStateRoot),
    reclaimWorkerImpl: (info) => reclaimAbandonedWorker(info, { log: deps.log }),
    registeredWorktreeOwnerImpl: registeredFixWorktreeOwner,
    reviewCommandImpl: reviewGateCall,
    // W1-T15448: a settled full review is paired with one shadow on the other provider; none under test.
    ...(deriveLedgerActor() === "test" ? {} : {
      pairAfterLiveReviewImpl: liveReviewPairHook({
        config: deps.config, ledgerPath: deps.ledgerPath, owner: deps.owner, repo: deps.repo, runId: deps.runId, reviewCommand: reviewGateCall,
      }),
    }),
    reviewReuseRunner,
    reviewerCodeStaleThisPassImpl: reviewerCodeGate.staleThisPass,
    reviewerCodeAdvanceImpl: withReviewerCodeMergeProbe(deriveLedgerActor() === "test" ? undefined
      : reviewerCodeAdvanceFor({ owner: deps.owner, repo: deps.repo, ledgerPath: deps.ledgerPath, runId: deps.runId }, judgeReviewerCode),
      join(deps.config.root, "repos", deps.repo)),
    stallNotice: escalatePostReviewStall,
    ownerMergeWaitImpl: (pr) => escalateOwnerMergeWait(pr, {
      owner: deps.owner, repo: deps.repo, ledgerPath: deps.ledgerPath, runId: deps.runId,
      issues: deps.issuesImpl ?? ghIssueGateway(deps.owner, deps.repo),
    }),
    registeredOwnerRecovery: {
      capture: captureRegisteredFixOwnerSnapshot,
      remove: removeAbandonedFixWorktreeOwner,
      publishAhead: publishAbandonedFixOwnerAhead,
      preserveDiverged: preserveAbandonedFixOwnerDivergence,
      preserveTrackedDirty: preserveOrDiscardFixOwnerResidue,
      preserveStagedResidue: preserveStagedFixOwnerResidue,
      preserveUntracked: preserveAndClearUntrackedFixOwner,
      preserveStaleDirty: preserveStaleDirtyFixOwner,
      clearStaleDirty: clearStaleDirtyFixOwner,
      resetTrackedDirty: (_repoDir: string, ownerPath: string, _branch: string, localSha: string) =>
        resetTrackedDirtyFixOwner(ownerPath, localSha),
    },
    depReviewCommandImpl: (pr, rest) => depReviewCommand(pr, rest, { root: repoRoot, landingStateRoot: feedbackLandingStateRoot }),
    dispatchFixPreflightStandDownImpl: dispatchFixPreflightStandDown,
    ghLiveStateImpl: (prUrl: string) => ghLiveStateAsync(prUrl, true),
    fixRungTaskForImpl: fixRungTaskFor,
    resolveTaskContractAtHeadImpl: resolveFixRungTaskContractAtHeadAsync,
    ...(taskContractAdvanceAtHead === undefined ? {} : {
      readTaskContractAdvanceAtHeadImpl: (pr: { prNumber: number; headSha: string; taskId?: string }) =>
        taskContractAdvanceAtHead(reviewRepoDir, pr) }),
    createFixRungWorktreeImpl: createFixRungWorktreeWithToolchain,
    captureWorktreeSnapshotImpl: captureWorktreeSnapshotViaGit,
    runFixRungImpl: (opts) => runFixRung({ ...opts, deps: sweepFixRungDeps({ ...opts.deps, writeFixCensusSnapshot: writeFixCensusSnapshotAsync }, opts) }),
    runPlanScopedFixRoundImpl: runPlanScopedFixRound,
    lintPlanForReviewImpl: (headCheckoutDir: string) => lintPlanForReview(headCheckoutDir, undefined, undefined, { log: deps.log }),
    materializePlanRoundWorktreeImpl: materializePlanRoundWorktree,
    pushFixRoundImpl: (wt: string, branch: string, sha?: string, prior?: string,
      guard?: { prHeadSha: string; verifyOwnership: () => Promise<string | undefined> }) => // W1-T8833: the sweep rung pushes as the run loop's does
      pushSweepFixRound(deps, wt, branch, sha, prior, guard),
    buildFixRungDispatchArgsImpl: buildFixRungDispatchArgs,
    openTaskIdsFromPlanImpl: openTaskIdsFromPlan,
    waitForCiGreenImpl: waitForCiGreen,
    restRollupForImpl: restRollupFor,
    fetchCiFailuresImpl: fetchCiFailuresAsync,
    runReviewImpl: buildRequiredFixReviewRunner(runReview, readReviewerCodeFreshness, { gate: reviewerCodeGate, readHead: readHeadShaRest }),
    fetchPrBodyImpl: fetchPrBodyViaGh,
    // W1-T3869: the missing-trailer repair's writer. Unwired, `requiredSweepRuntime` throws
    // `buildSweepEffects requires updatePrBodyImpl from its entrypoint adapter` the moment
    // `repairMissingTaskTrailer` calls it — which is exactly what killed PR #5505's sweep action.
    // Same REST writer the module's other three body-write sites already use.
    updatePrBodyImpl: updatePrBodyViaGh,
    repairMetadataImpl: repairPrMetadata,
    readHeadShaImpl: readHeadShaRest,
    ghLiveHeadImpl: ghLiveHead,
    fetchPrDiffFilesImpl: fetchPrDiffFilesViaGh,
    fixRebaseMergeFactsImpl: fixRebaseMergeFactsFromRest,
    redBaseRefreshFactsImpl: redBaseRefreshFactsFromRest,
    ghUpdateBranchImpl: ghUpdateBranch,
    readyDraftImpl: readyDraftViaGh(deps.owner, deps.repo, deps.log),
    readFixRoundCommitsImpl: readFixRoundCommitsViaGitAsync,
    runNpmScriptImpl: runNpmScriptViaSpawn,
    commitGeneratorOutputImpl: commitGeneratorOutputViaGit,
    readPackageScriptsImpl: readPackageScriptsFor,
    worktreeRemoveImpl: worktreeRemove,
    reviewWorktreeRemoveImpl: worktreeRemoveAsync,
    fixBranchClaimKeyImpl: fixBranchClaimKey,
    boundedWorktreeOwnerPathImpl: boundedWorktreeOwnerPath,
    decideRegisteredFixOwnerRecoveryImpl: decideRegisteredFixOwnerRecovery,
    fixRungCheckoutRefusedErrorImpl: FixRungCheckoutRefusedError,
    defaultBudgetUsd: DEFAULT_BUDGET_USD,
    ...libDeps,
    readPlanFilingDiffAtHead: libDeps.readPlanFilingDiffAtHead ??
      ((pr) => readSweepPlanFilingDiff(pr.headSha, targetCheckoutRoot ?? reviewRepoDir)),
    repoMode: libDeps.repoMode ?? instanceMode(
      `${deps.owner}/${deps.repo}`,
      instanceRegistryTextImpl ? instanceRegistryTextImpl() : readInstanceRegistryText(repoRoot),
    ),
  });
  // W1-T2890 holds this surface key-identical to the lib-built one, so the accessor is INJECTED
  // above rather than bolted on here: returning the lib's object unchanged makes that identity
  // structural instead of something a future edit has to remember to mirror.
  return effects;
}

/** W1-T18279: a proof re-check as a run child's work: the sweep's own reuse runner, rebuilt here on the fresh plan the sweep reads,
 *  called with the mode and the pull request view the spec carries. A plan that cannot be read throws, so nothing is posted. */
export async function runDetachedProofRecheck(
  work: DetachedWorkSpec & { recheck: ProofRecheck }, ctx: Parameters<typeof runDetachedReview>[1],
  ports: Pick<BuildSweepEffectsDeps, "config" | "log"> & {
    buildEffects: SweepCommandHost["buildSweepEffects"];
    syncPlan: (repoDir: string, relPath: string) => Promise<{ plan: Plan }>;
  },
): Promise<RunResult> {
  const { mode, pr } = work.recheck;
  const target = mergeTargetFromPrUrl(pr.prUrl);
  if (target?.prNumber !== work.prNumber || target?.repo.toLowerCase() !== String(work.inputs?.repo).toLowerCase()) {
    throw new Error("proof re-check refused: the saved pull request does not match its child spec");
  }
  return runDetachedReview(work, ctx, async (_prArg, _rest, opts) => {
    const { owner, repo } = target!;
    const self = resolveOwnerRepo();
    const checkout = owner === self.owner && repo === self.repo ? repoRoot : join(ports.config.root, "repos", repo);
    const { plan } = await ports.syncPlan(checkout, join("plan", "tasks.yaml"));
    let runner: ReviewReuseRunner | undefined;
    ports.buildEffects({ owner, repo, config: ports.config, ledgerPath: ledgerPathFor(ports.config), runId: ctx.runId, plan,
      log: ports.log, onReviewReuseRunner: (built) => { runner = built; } });
    return runner!(pr as ReviewDispatchPr, mode, opts.reviewAttemptId, opts.onPhase);
  });
}

/** W1-T11847: the sweep's reviewer-code requeue effects. The pending post goes through the guarded pending path on the
 *  PR's exact head, and its outbox drain judges stored verdicts with the same judge. */
export function reviewerCodeAdvanceFor(
  at: { owner: string; repo: string; ledgerPath: string; runId: string },
  judge: ReviewerCodeAdvance["judge"],
): ReviewerCodeAdvance {
  return {
    judge,
    postPending: (pr) => postReviewPending({
      owner: at.owner, repo: at.repo, sha: pr.headSha, taskId: reviewLedgerKeyFor(pr.taskId, pr.prNumber), runId: at.runId,
      ledgerPath: at.ledgerPath, prUrl: pr.prUrl, reviewInputDigest: pr.reviewInputDigest, reviewEngineRevision: REVIEW_ENGINE_REVISION,
      fetchLifecycle: () => fetchPrLifecycleAsync(pr.prUrl), judgeReviewerCode: judge, requeueOnly: true,
    }),
  };
}

/** W1-T15713: the requeue's merge read, on the same checkout the sweep's merge probes use. */
export function withReviewerCodeMergeProbe(advance: ReviewerCodeAdvance | undefined, repoDir: string): ReviewerCodeAdvance | undefined {
  if (advance === undefined) return undefined;
  return { ...advance, mergeProbe: (pr) => probeHeadAgainstMain(pr, defaultMergeProbeGit(repoDir)) };
}

/**
 * `rmd sweep [--repo <name>] [--dry-run]` — run ONE level-triggered reconciliation
 * pass over every open PR (W1-T77, ratifies P22 core). FAIL LOUD on junk args
 * BEFORE any `gh`/spawn (Standing rule). --dry-run previews dispositions and takes
 * NO effects. Non-zero exit only on a hard error.
 */
export async function sweepCommand(host: SweepCommandHost & Required<Pick<SweepCommandHost, "commandViews">>, rest: string[]): Promise<number> {
  const {
    USAGE, buildEscalationTriageRuntime, commandViews: buildOpenPrViews, buildSweepEffects,
    createPlanFilingClassificationTelemetry, sweepPostFixReverification,
    updatedForWorkflowFromLedger, runOneShotSweep,
    handedOffHeadRiskJudge, standingRiskStopSettler, codeScanningJudgeDeps,
    sweepEscalationReconcile, sweepEscalationTriage, runAutomaticBranchReapRung,
    renderEscalationReconcileSummary, buildRereadPrAtAct,
  } = host;
  const badArg = unknownArgError("sweep", rest, ["--repo"], ["--dry-run"]);
  if (badArg) {
    console.error(badArg + "\n" + USAGE);
    return 2;
  }
  await requireGhVersion();
  const dryRun = rest.includes("--dry-run");
  const config = loadConfig();
  const ledgerPath = ledgerPathFor(config);
  const self = resolveOwnerRepo();
  const repo = flagValue(rest, "--repo") ?? self.repo;
  const owner = self.owner;
  const runId = `SWEEP-${Date.now()}`;
  const ciGateSource = resolveCiGateRequiredSource({ owner, repo }, { self, selfRoot: repoRoot, configRoot: config.root });
  const log = (step: string, extra: Record<string, unknown> = {}) =>
    appendLedger(ledgerPath, { run_id: runId, task_id: "SWEEP", step, lane: "sweep", ...extra });
  const triageRuntime = buildEscalationTriageRuntime({ root: repoRoot, config, owner, repo });
  configureEscalationTriage(triageRuntime);

  // The plan backs the fix rung's task lookup (title/acceptance/risk). Best-effort:
  // a repo without a readable plan can still arm/close/escalate; only fix needs it.
  const planPath =
    repo === self.repo ? join(repoRoot, "plan", "tasks.yaml") : join(config.root, "repos", repo, "plan", "tasks.yaml");
  let plan: Plan = { tasks: [], byId: new Map() };
  try {
    plan = loadPlan(planPath);
  } catch (e) {
    log("sweep.plan.unavailable", { plan_path: planPath, error: String((e as Error)?.message ?? e) });
  }

  let openPrs: OpenPrView[];
  let list: OpenPrList | undefined;
  const listReadStartedAtMs = systemClock.now();
  const planFilingFileCache = createPlanFilingFileCache();
  const onPlanFilingClassification = createPlanFilingClassificationTelemetry(log);
  try {
    openPrs = buildOpenPrViews(owner, repo, ledgerPath, {
      ciGateSource, log, planFilingFileCache, onPlanFilingClassification,
      observeOpenPrList: (rows: OpenPrList) => { list = rows; },
    });
  } catch (e) {
    console.error(`### rmd sweep — could not list open PRs for ${owner}/${repo}: ${String((e as Error)?.message ?? e)}`);
    return 1;
  }
  if (list) await recordSweepOpenPrList(ledgerPath, `${owner}/${repo}`, list.map(({ number }) => number), list.cutOff === undefined, list.cutOff, log);

  // W1-T474 — the post-fix re-verification rung, RUN BEFORE the fix rung below (rationale (10)):
  // once a systemic cause merges (a DEFAULT_FIX_CLASSES row's `fixPrNumber`), a PR that inherited
  // that failure gets re-verified here rather than having the fix rung spend a strike repairing a
  // defect its own diff never introduced. `redrivenThisPass` is then excluded from `runSweep`
  // below so the two rungs never both derive a disposition for the same PR in one pass.
  const reverifySummary = await sweepPostFixReverification(owner, repo, openPrs, ledgerPath, runId, log, { dryRun });
  const redrivenThisPass = new Set(
    reverifySummary.results.filter((r) => r.outcome === "redriven").map((r) => r.prNumber),
  );
  const prsForFixRung = openPrs.filter((pr) => !redrivenThisPass.has(pr.prNumber));

  const effects = buildSweepEffects({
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
  });
  // W1-T528: "in flight" for `selectUpdateBranchTarget` means exactly what it means everywhere
  // else in the fleet (see `liveInflightRuns`'s own doc) — the SAME per-task lock directory the
  // drain/daemon dispatch path already reads, never a second, looser definition.
  const inflightDir = join(config.root, "state", "inflight");
  // W1-T1212: the stale-gate discriminator's two data inputs — see `SweepDeps.staleGateWorkflowsByPr`/
  // `.updatedForWorkflow`'s own docs (lib/sweep.ts) for why these are pure-data params rather than
  // I/O `selectUpdateBranchTarget` performs itself.
  const staleGateWorkflowsByPr = buildStaleGateWorkflowsByPr(owner, repo, prsForFixRung);
  const updatedForWorkflow = updatedForWorkflowFromLedger(ledgerPath);
  const baseChangedFilesByPr = new Map<number, BaseChangedFiles>();
  const pinnedMainSha = await effects.readMainTip?.();
  const behindMainByPr = buildBehindMainByPr(owner, repo, prsForFixRung, undefined, undefined, baseChangedFilesByPr, pinnedMainSha);
  // W1-T15390: a compare list GitHub cut at 300 files is read again from the local checkout.
  await completeCutBaseFiles(prsForFixRung, baseChangedFilesByPr, defaultMergeProbeGit(join(config.root, "repos", repo)), log);
  applyMergeProbeEvidence(prsForFixRung, await probeOpenPrMerges(prsForFixRung, ledgerPath, log, join(config.root, "repos", repo), { dryRun, behindMainByPr, pinnedMainSha }));
  // W1-T2794 — BUILT HERE, BEFORE DISPOSITION, AND REUSED BY THE BACKFILL RUNG BELOW. This is a
  // composition change, not a new read: the credit rung already built exactly this set, just
  // AFTER `runSweep` had already disposed every open PR. That ordering is what left #3877 open
  // and escalating after #3874 merged its task — `supersededBy` is computed from the OPEN array,
  // so the peer relation vanished the moment the winner merged. ONE call per full sweep: the
  // array below is passed to the projection AND to `runCreditBackfill`, never rebuilt.
  const creditCandidates = sweepCreditCandidates(repo === self.repo ? repoRoot : join(config.root, "repos", repo), owner, repo, plan, ledgerPath, log);
  const summary = await runOneShotSweep((handedOffHeadJudgments) => runSweep(
    projectMergedTaskCandidates(prsForFixRung, creditCandidates),
    withFullSweepRepairAdmission({
      ...effects,
      ledgerPath,
      runId,
      log,
      dryRun,
      listReadStartedAtMs,
      inFlightTaskIds: new Set(liveInflightRuns(inflightDir).map((r) => r.taskId)),
      staleGateWorkflowsByPr,
      updatedForWorkflow,
      behindMainByPr,
      baseChangedFilesByPr,
      // W1-T14177: the act-time re-check of a dead owner's proof reads GitHub's live status through this re-reader, as the
      // daemon's two passes do; without one the re-check fails closed.
      rereadPrAtAct: buildRereadPrAtAct(owner, repo, ledgerPath, {
        fetchAsync: readSweepPrAtAct,
        views: { planFilingFileCache, onPlanFilingClassification, ciGateSource, log },
      }),
      judgeHandedOffHead: handedOffHeadRiskJudge(owner, repo, config, plan, ledgerPath, runId, log),
      settleStandingStop: (stop, hands) => standingRiskStopSettler(config, plan, ledgerPath, runId, log)(stop, hands),
      planContextDigestFor: riskJudgePlanContextDigestFor(plan),
      handedOffHeadJudgments,
      ...codeScanningJudgeDeps(owner, repo, config, plan, runId, log),
    }),
    DEFAULT_SWEEP_POLICY,
  ));

  // W1-T150 — the credit-backfill rung (ratifies P30): level-triggered, like
  // the open-PR reconciliation above, but over every task's OWNED merge state
  // rather than open-PR pipeline state — the gate-side-merge fixture (0 of 195
  // runs ledgered a merge while GitHub showed 28) this rung exists to close.
  const creditSummary = await runCreditBackfill(creditCandidates, { ledgerPath, runId, log, dryRun });

  // fb-1784756088300-6a481e — the escalation-lifecycle reconciler rung: close stale
  // needs-human issues whose referenced task has since resolved (the missing third leg
  // of the escalation lifecycle). Same level-triggered doctrine + cadence as the two rungs
  // above; bounded per cycle so a backlog drains gradually.
  const reconcileSummary = await sweepEscalationReconcile(owner, repo, plan, ledgerPath, runId, log, { dryRun });
  await sweepEscalationTriage({ root: repoRoot, config, owner, repo, ledgerPath, runId }, openPrs, log,
    { dryRun, runtime: triageRuntime });

  // W1-T175 — the worktree reaper rung: same level-triggered doctrine + cadence as the
  // rungs above, closing pruneStaleRuns' coverage holes (git-invisible dirs, detached-HEAD
  // sweep-* orphans, widowed .lock files) on THIS cadence, not only at a run's own start.
  // --dry-run takes no effects, matching every other rung in this command.
  let reapSummary: WorktreeReapSummary = { reaped: [], reapedLocks: [], kept: [] };
  if (!dryRun) {
    reapSummary = await runWorktreeReapRung(config, log, { configLockRepoDir: join(config.root, "repos", repo) });
  }

  // W1-T448 successor: automatic branch cleanup rides the full sweep. The rung performs a cheap
  // branch-set fingerprint every tick and only pays for the existing REST classifier on first use,
  // branch-set change, or the six-hour bound. It is deliberately absent from buildSweepLightHook:
  // the delete is a remote git write and must not run beside an active worker.
  await runAutomaticBranchReapRung(owner, repo, config, ledgerPath, runId, log, {}, {
    prune: !dryRun,
    root: repo === self.repo ? repoRoot : join(config.root, "repos", repo),
  });

  // W1-T13884: the pass started the reader agreement check and its upkeep and went on; every rung above ran beside them.
  // This process exits next, so it waits here, last, for both to finish (#19789 review).
  await Promise.all([settleReaderAgreement(ledgerPath), settlePassUpkeep(ledgerPath)]);

  console.log(
    `### rmd sweep${dryRun ? " --dry-run" : ""} — ${owner}/${repo}\n` +
      renderSweepSummary(summary) +
      `\npost-fix re-verification: ${reverifySummary.total} open PR(s) checked · ${reverifySummary.redriven} redriven` +
      `\ncredit backfill: ${creditSummary.total} candidate(s) reconciled · ${creditSummary.corrected} corrected` +
      `\n${renderEscalationReconcileSummary(reconcileSummary)}` +
      `\nworktree reap: ${reapSummary.reaped.length} worktree(s) reaped · ${reapSummary.reapedLocks.length} widowed lock(s) reaped`,
  );
  return 0;
}

/**
 * W1-T15803: the fix rung's behind-main read, compared against the main tip this pass's own effects read (the
 * memoized `readMainTip`, so no extra network read) and not the moving `main` ref. An unread tip keeps the `main` ref.
 */
export async function readPassBehindMain(
  owner: string, repo: string, prs: readonly OpenPrView[], effects: { readMainTip?: () => string | undefined | Promise<string | undefined> },
  nowMs: number, baseChangedFilesOut: Map<number, BaseChangedFiles>,
  log: (step: string, extra?: Record<string, unknown>) => void, fetch?: GhApiFetcher,
): Promise<Map<number, number>> {
  const mainSha = await Promise.resolve(effects.readMainTip?.()).catch((error: unknown) => {
    log("sweep_light.main_tip_unreadable", { read: "behind_main", error: String(error) });
    return undefined;
  });
  return buildBehindMainByPrAsync(owner, repo, prs, fetch, nowMs, baseChangedFilesOut, mainSha);
}

/** W1-T14302: the sweep's own credit read, with the remove-credit rows of the target checkout's plan. These
 *  candidates set taskMergedBy, which closes an open PR as a leftover. */
export function sweepCreditCandidates(
  checkoutRoot: string,
  owner: string,
  repo: string,
  plan: Plan,
  ledgerPath: string,
  log?: (step: string, extra?: Record<string, unknown>) => void,
  github?: GitHub,
): ReturnType<typeof buildCreditCandidates> {
  return buildCreditCandidates(owner, repo, plan, ledgerPath, log, github, undefined, undefined,
    { creditOverridePath: planCreditOverridePath(checkoutRoot) });
}

/** 2026-11-29: the least time between two inbox draft batch starts in the daemon's full passes. 11-27 to 11-29 ran
 *  24 to 29 batches a day, one per slow pass; 50 minutes, at most 28.8 a day, keeps that rate once passes are short. */
export const INBOX_DRAFT_BATCH_MIN_GAP_MS = 50 * 60_000;

/** The last draft batch start, kept in the state directory so the gap holds across a restart: daemons lived a median
 *  50.5 minutes (run-task.ts's measured lifetime), so an in-memory start would let nearly every boot start a batch. */
export const INBOX_DRAFT_BATCH_START_FILE = "inbox-draft-batch-start.json";

/** The stored start, or none when the file is absent, unreadable or names a time after `nowMs`. */
export function readInboxDraftBatchStartMs(path: string, nowMs: number): number | undefined {
  try {
    const startedAtMs = (JSON.parse(readFileSync(path, "utf8")) as { startedAtMs?: unknown }).startedAtMs;
    return typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs <= nowMs ? startedAtMs : undefined;
  } catch {
    return undefined; // deliberate: no readable start is a first boot, so the first full pass may start a batch
  }
}

function fixTaskContextDigestFor(context: ReturnType<typeof sweepPlanContext>, publicPlan: Plan): NonNullable<SweepDeps["fixTaskContextFor"]> {
  const publicDigest = riskJudgePlanContextDigestFor(publicPlan);
  return (pr) => {
    const { taskId } = pr;
    if (taskId === undefined || taskId === UNFILED_RUN_SENTINEL || publicPlan.byId.has(taskId)) return { digest: publicDigest(pr) };
    if (usesUntaskedReviewMetadata(taskId, pr.headRefName ?? "")) return { digest: undefined };
    if ("unbound" in context) return { unbound: context.unbound };
    const task = context.composition.plan.byId.get(taskId);
    if (task !== undefined) return { digest: opsFixTaskContextDigest(task) };
    return { unbound: context.composition.held.has(taskId) ? "ops_task_held" : "ops_task_missing" };
  };
}

async function readRecordedOpenPrSet(ledgerPath: string, repository: string): Promise<{ open_prs?: unknown; whole?: unknown; reason?: unknown } | undefined> {
  let live: string;
  try {
    live = await readFile(ledgerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  for (const line of live.split("\n").reverse()) {
    if (!line.includes(SWEEP_OPEN_PRS_STEP)) continue;
    try {
      const row = JSON.parse(line);
      if (row?.step === SWEEP_OPEN_PRS_STEP && row.repo === repository) return row;
    } catch (error) {
      console.error(`ledger: dropping unparseable open PR snapshot in ${ledgerPath}:`, error);
    }
  }
  return undefined;
}

async function recordSweepOpenPrList(ledgerPath: string, repo: string, numbers: number[], whole: boolean, cutOff: OpenPrListCutOff | undefined,
  log: (step: string, fields: Record<string, unknown>) => void): Promise<void> {
  const open_prs = [...new Set(numbers.map((number) => `${repo}#${number}`))].sort();
  const previous = await readRecordedOpenPrSet(ledgerPath, repo);
  if (cutOff !== undefined) {
    console.log(`The sweep read ${cutOff.read} open pull requests for ${repo}. The list is cut off. ${cutOff.reason}.`);
  }
  if (JSON.stringify(previous?.open_prs) !== JSON.stringify(open_prs) || (whole && previous?.whole !== true) ||
      (cutOff !== undefined && cutOff.reason !== previous?.reason)) {
    log(SWEEP_OPEN_PRS_STEP, { repo, open_prs, ...(whole ? { whole } : {}), ...(cutOff === undefined ? {} : { cut_off: true, reason: cutOff.reason }) });
  }
}

/**
 * The daemon's per-iteration sweep hook (acceptance 4: the SAME runSweep the CLI
 * uses). Best-effort by the DaemonDeps.sweep contract — swallows its own errors so
 * a sweep hiccup never halts the scheduler loop.
 *
 * `tmpMaxAgeMs` (W1-T320): the resolved `policy.values.sweep.tmpMaxAgeMs` the real daemon
 * command threads through to {@link runTmpSweepRung} below — optional and trailing so every
 * existing caller (tests included) that predates W1-T320 is unaffected; omitted ⇒
 * `sweepStaleTempDirs`'s own default (`DEFAULT_TEMP_SWEEP_MAX_AGE_MS`) applies.
 */
export function buildSweepHook(
  host: SweepCommandHost,
  owner: string,
  repo: string,
  config: Config,
  ledgerPath: string,
  runId: string,
  bootPlan: Plan,
  log: (step: string, extra?: Record<string, unknown>) => void,
  tmpMaxAgeMs?: number,
  // Injectable board gateway — appended LAST so no positional caller shifts, the same convention
  // `buildSweepEffects`' own trailing seams follow. Real callers omit it and get the warm
  // once-per-daemon-start instance built immediately below; a test supplies one with its own
  // `exec`/`ttlMs` so the delta's request count is measurable without shelling out.
  github?: GitHub,
  // W1-T468: paces this poll's three-way burst (this hook's own sweep enumeration plus the board
  // gateway's PR/issue reads below) — trailing and optional so every existing call site (every
  // test included) is unaffected; omitted ⇒ no pacing, exactly the pre-W1-T468 behavior. The
  // daemon's real (non-test) wiring is the only caller that constructs and passes one.
  pacer?: GhCallPacer,
  // W1-T943: the resolved `policy.values.workerStall` the real daemon command threads through to
  // {@link runWorkerStallDetectorRung} below — optional and trailing so every existing caller
  // (tests included) that predates W1-T943 is unaffected; omitted ⇒ {@link DEFAULT_WORKER_STALL_MS}.
  workerStallMs?: number,
  // W1-T2683: main's own rollup observer, supplied only by the real daemon wiring. Trailing and
  // optional so offline callers gain no network I/O. Its own boundary below preserves PR sweep
  // liveness even when a test injection or future implementation accidentally throws.
  mainHealthRung?: () => Promise<MainHealthOutcome | void>,
  snapshotCache?: BoardSnapshotCache,
  // W1-T3581 and W1-T3585 independently appended optional positional seams here. Preserve both
  // already-shipped call shapes: a recovery object first (then isMerged/readMainPlan), or the
  // earlier isMerged/readMainPlan pair. The discriminator is structural and fail-closed: a merged
  // resolver is a function, while reviewer provenance is an object.
  reviewerCodeRecoveryOrIsMerged?: SweepDeps["reviewerCodeRecovery"] | MergedResolver,
  isMergedOrReadMainPlan?: MergedResolver | ((root: string) => Plan),
  readMainPlan?: (root: string) => Plan,
  // W1-T448: the daemon already resolved the managed checkout for this exact owner/repo. Keep
  // that path explicit so same-named repositories under different owners cannot reap this repo's
  // origin by accident.
  targetCheckoutRoot?: string,
  planAccessor?: () => Plan,
  // W1-T4471: the owner-reply reader's gateway. Omitted ⇒ that rung is skipped, so a fixture
  // never reaches GitHub; only the daemon's composition root passes the real one.
  escalationAnswerGateway?: EscalationAnswerGateway,
  // W1-T5115: the daemon's git credential socket. Omitted ⇒ fix workers keep the ambient helper.
  gitCredentialSocketPath?: string,
  // W1-T7734: `servedPublishedAtMs` is when the generation these facts came from was published.
  tickReadFor?: (() => (TickReadFacts & { servedPublishedAtMs?: number }) | undefined |
    Promise<(TickReadFacts & { servedPublishedAtMs?: number }) | undefined>) & { lastServe?: () => FullPassServe | undefined },
  escalationFeedbackReply?: Pick<PanelGraphDeps, "root" | "inboxRoot" | "feedbackLand">,
): (continueReviewAdmissions?: ReviewAdmissionGate) => Promise<SweepCycleOutcome | void> {
  const {
    buildInboxDraftHook, createPlanFilingClassificationTelemetry, buildSweepEffects,
    buildEscalationTriageRuntime, refreshEscalationTriageEvidence,
    sweepPostFixReverification, tickReadReverificationDeps, gitCredentialFixSpawn,
    updatedForWorkflowFromLedger,
    buildRereadPrAtAct, handedOffHeadRiskJudge, standingRiskStopSettler, checkMergedRiskStops, codeScanningJudgeDeps,
    sweepEscalationReconcile, sweepEscalationTriage, sweepPrTerminalRung, runAutomaticBranchReapRung,
    runTmpSweepRung, runWorkerTailSweepRung, runInflightLockSweepRung, runWorkerStallDetectorRung,
    DEFAULT_WORKER_STALL_MS, runMountRecommenderRung,
  } = host;
  const legacyResequenceShape = typeof reviewerCodeRecoveryOrIsMerged === "function";
  const reviewerCodeRecovery = legacyResequenceShape ? undefined : reviewerCodeRecoveryOrIsMerged;
  const isMerged = legacyResequenceShape
    ? reviewerCodeRecoveryOrIsMerged
    : (isMergedOrReadMainPlan as MergedResolver | undefined);
  const resolvedReadMainPlan = legacyResequenceShape
    ? (isMergedOrReadMainPlan as ((root: string) => Plan) | undefined)
    : readMainPlan;
  // W1-T18904: the target's own plan, which the daemon holds; without it each read loads and keeps the engine's plan.
  const planReads = resolvedReadMainPlan ? { readMainPlan: resolvedReadMainPlan } : { heldPlan: planAccessor };
  let ciGateSourceRead: Promise<CiGateRequiredSource> | undefined;
  // W1-T192: the daemon-side draft rung, built ONCE per daemon start (mirrors this
  // function's own once-per-daemon-start construction) — see buildInboxDraftHook's doc for
  // why it rides THIS seam rather than a second, separately-scheduled loop.
  // ONE GATEWAY FOR THE DAEMON'S WHOLE LIFE, built here once per daemon start, as `draftHook` below is:
  // this function runs once per daemon start, the closure it returns runs once per poll.
  //
  // THE DELTA WAS ALREADY BUILT AND A CONSTRUCTOR'S LIFETIME WAS DEFEATING IT. `buildBatchedGithub`
  // holds `knownBoardPrs` — the row cache `fetchBoardPrsRest`'s early stop compares against — at
  // GATEWAY scope, so a gateway rebuilt per poll always starts `undefined`, takes `mode: "full"`
  // at `BOARD_FULL_PAGE_SIZE`, and walks the whole repo again. Both of this hook's deriving rungs
  // used to build their own inside the poll closure, so neither ever saw a second pass.
  //
  // MEASURED over the unioned ledger (`board_gateway.fetch_bytes`, 49,497 distinct rows across all
  // three archive forms): `serveCommand`, which keeps ONE gateway warm, logs 16,770 `mode: "delta"`
  // fetches at exactly 2 REST calls against 224 cold ones — its doc's "steady state is 2", borne
  // out. The daemon logs 5,022 `mode: "full"` at a mean of 9.74 calls (max 14) against 18 deltas.
  // Same code, inverted ratio, entirely because of where the constructor sat.
  //
  // WHY A WARM GATEWAY IS STILL CURRENT — a PR merged externally must not read open forever, and
  // TWO independent properties have to hold, not one:
  //  (i) FREQUENCY IS UNCHANGED. `ttlMs` defaults to 15 s, far below the daemon's 60 s
  //      `pollIntervalMs` (DEFAULT_POLL_INTERVAL_MS, which the headroom curve only ever raises),
  //      so every poll's first read still finds the index expired and issues a real fetch.
  //      Warming changes a fetch's SHAPE, never whether one happens.
  // (ii) THE FETCH ITSELF RE-READS WHAT CAN MOVE. `fetchBoardPrsRest`'s HOT half re-reads EVERY
  //      open PR unconditionally on every call, and its COLD half walks `updated_at` descending —
  //      so any row that changed sorts strictly above the first unchanged row the walk stops on.
  //      A PR merged between polls has a bumped `updated_at` and therefore arrives on the very
  //      next fetch. Only rows genuinely frozen at merge are ever served from the cache.
  // The rungs below consume merge state and open state; (ii) covers both, so a warm cache can
  // delay nothing and can never report a stale OPEN for a PR that has since merged.
  // W1-T468: `pacer` is threaded into the board gateway's OWN construction (never applied when a
  // test supplies its own `github` above — that gateway was built outside this function and has
  // no seam to receive it) and into `buildOpenPrViews` below, so both burst call sites share the
  // SAME instance for this daemon's whole life, exactly as `boardGithub` itself is shared.
  const boardGithub = github ?? buildBatchedGithub(owner, repo, { log, pacer });
  if (!github && snapshotCache) boardGithub.seedBoardSnapshot?.(snapshotCache);
  // W1-T9390: the escalation-triage rung's ledger slice, held for this daemon's life like `boardGithub`, so a
  // full sweep parses only the rotations and live bytes written since the one before.
  const escalationTriageHistory = createEscalationTriageHistoryReader();
  // W1-T9406: the triage evidence's own slice, held for this daemon's life the same way.
  const escalationTriageEvidence = createEscalationTriageHistoryReader({ slice: ESCALATION_TRIAGE_EVIDENCE_SLICE });
  const draftHook = buildInboxDraftHook(owner, repo, config, runId, log);
  // 2026-11-29: the draft rung's batch, started at the end of a full pass and not awaited. From 2026-11-24 15:16Z a
  // backlog of 29-51 due proposals made every pass draft 3 by model call before it settled, about 10 of its 14 minutes.
  // Batch starts stay paced as the slow passes paced them, so settling sooner does not raise model spend.
  let draftRunning: Promise<void> | undefined;
  const draftStartPath = join(config.root, "state", INBOX_DRAFT_BATCH_START_FILE);
  let draftStartedAtMs = readInboxDraftBatchStartMs(draftStartPath, systemClock.now());
  // W1-T18194: when a waiting restart first held back the batch now due; unset while none is held.
  let draftHeldSinceMs: number | undefined;
  const planFilingFileCache = createPlanFilingFileCache();
  const reportPlanFilingClassification = createPlanFilingClassificationTelemetry(log);
  // W1-T4476 design (i): loaded ONCE, at daemon-start construction time — the same lifetime as
  // `boardGithub` above — from THIS repository's own file, so a restart with an unchanged branch
  // set and an unexpired interval reads "unchanged" instead of every boot re-judging every remote
  // branch as a fresh first pass. Unreadable/absent reads as `{}`, i.e. today's cold-boot behavior.
  const branchReapStatePath = join(config.root, "state", automaticBranchReapStateFileName(repo));
  const branchReapState: AutomaticBranchReapState = readAutomaticBranchReapState(branchReapStatePath);
  const nextDistanceProbe = createDistanceProbeSequence();
  // W1-T13255: each contained prelude stage's failure streak, read from its own ledger rows for this daemon's life.
  const watchStage = createSweepStageWatch({ owner, repo, ledgerPath, runId,
    history: createEscalationTriageHistoryReader({ slice: SWEEP_STAGE_STREAK_SLICE }) });
  return async (continueReviewAdmissions = () => true) => {
    const prelude = createFullPreludeTimer((fields) => log("sweep.full_prelude", fields));
    // 2026-11-29: the pass's end, from runSweep to the draft rung, timed per rung in one sweep.full_tail row.
    let tail: FullPreludeTimer | undefined;
    // W1-T13255: a contained stage logs its throw and the pass carries on, exactly as before; what the pass saw of
    // it (threw, completed, or `false` for not run or not fully read) is kept for the watch below.
    const stageOutcomes = new Map<string, SweepStageOutcome>();
    const contained = (stage: string, errorStep: string, run: () => Promise<SweepStageOutcome>): Promise<void> => prelude.time(stage, async () => {
      try {
        stageOutcomes.set(stage, await run());
      } catch (e) {
        const error = String((e as Error)?.message ?? e);
        log(errorStep, { error });
        stageOutcomes.set(stage, { error });
      }
    });
    const triageRuntime = buildEscalationTriageRuntime({ root: targetCheckoutRoot ?? repoRoot, config, owner, repo },
      { evidenceHistory: escalationTriageEvidence });
    if (!github) configureEscalationTriage(triageRuntime);
    const [tickRead] = await Promise.all([
      prelude.time("tick_read", () => tickReadFor?.()),
      // W1-T9406: the evidence slice's new rotations load off the loop before this tick triages anything.
      prelude.time("triage_evidence", async () => {
        if (!github) await refreshEscalationTriageEvidence(triageRuntime, ledgerPath, log);
      }),
      contained("main_health", "main.health.error", async () => {
        const outcome = await mainHealthRung?.();
        return outcome?.ok === false ? { error: outcome.error } : { clean: mainHealthRung !== undefined };
      }),
      // W1-T4471: land owner replies in `plan/questions.ndjson` BEFORE `buildOpenPrViews` reads it,
      // so a reply steers this same tick. Contained like `mainHealthRung` above.
      contained("escalation_answers", "escalation_answers.error", async () => {
        if (!escalationAnswerGateway) return { clean: false };
        const answers = await readEscalationAnswers(repoRoot, runId, escalationAnswerGateway,
          { ledgerPath, ...(escalationFeedbackReply ? { feedback: escalationFeedbackReply } : {}) });
        if (answers.unreadable > 0) log("escalation_answers.unreadable", { ...answers });
        return { clean: answers.unreadable === 0 };
      }),
    ]);
    // W1-T13255: a stage whose streak outlasts the streaks it has recovered from opens one needs-human issue, and its
    // next clean pass closes it. After the stages, one at a time: they share one history reader.
    await prelude.time("stage_watch", async () => {
      for (const [stage, outcome] of stageOutcomes) {
        try {
          await watchStage(stage, outcome);
        } catch (e) {
          log("sweep.stage_watch.error", { stage, error: String((e as Error)?.message ?? e) });
        }
      }
    });
    // W1-T12754: why the published generation was not used, and a joined read's own publish time.
    const serve = tickReadFor === undefined ? { source: "none" as const, miss: "no_plane" as const } : tickReadFor.lastServe?.();
    const servedAtMs = serve?.source === "joined" ? serve.publishedAtMs : tickRead?.servedPublishedAtMs;
    const tickReadSource = serve?.source === "joined" ? "joined" : tickRead === undefined ? "none"
      : (servedAtMs ?? prelude.startedAtMs) < prelude.startedAtMs ? "served" : "own_read";
    prelude.note({
      tick_read_source: tickReadSource,
      ...(servedAtMs !== undefined ? { snapshot_published_at_ms: servedAtMs } : {}),
      ...(tickReadSource !== "served" && serve?.miss !== undefined ? { tick_read_miss: serve.miss } : {}),
      ...(serve?.waitMs !== undefined ? { tick_read_wait_ms: serve.waitMs } : {}),
    });
    // W1-T3618: this pass's own reviewer-code freshness discovery, if any — read by `effects`
    // (`buildSweepEffects`'s own once-per-call cache) below and surfaced here so the daemon's tick
    // loop can end the cycle through its EXISTING pre-admission freshness re-check rather than
    // idling on code that already paid for a verdict it could never publish.
    let reviewerCodeStale: { oldSha: string; newSha: string } | undefined;
    // W1-T4002: this pass's own plan-only filing receipts feed dispatch options; no stale re-read.
    let thisPassPlanOnlyRunBranchReceipts: ReturnType<typeof planOnlyRunBranchReceipts> = [];
    let thisPassReviewInputViews: NonNullable<SweepCycleOutcome["reviewInputViews"]> = [];
    try {
      if (tickRead?.openPrError) throw new Error(tickRead.openPrError);
      ciGateSourceRead ??= resolveTargetOwnerRepo(repoRoot).then((self) =>
        resolveCiGateRequiredSource({ owner, repo }, {
          self, selfRoot: repoRoot, configRoot: config.root, checkoutRoot: targetCheckoutRoot,
        }));
      const ciGateSource = await ciGateSourceRead;
      // W1-T15341: a served tick read names its own list's read start; a list this pass reads itself starts here.
      const listReadStartedAtMs = tickRead ? openPrListReadStart(servedAtMs, tickRead.readStageMs) : systemClock.now();
      let ownList: OpenPrList | undefined;
      const openPrs = tickRead ? structuredClone(tickRead.openPrViews) : await prelude.time("open_pr_views", () =>
        buildOpenPrViewsAsync(owner, repo, ledgerPath, {
          ciGateSource, log,
          pacer,
          planFilingFileCache,
          onPlanFilingClassification: reportPlanFilingClassification,
          isMerged,
          observeOpenPrList: (rows) => { ownList = rows; },
          ...planReads,
        }));
      // W1-T20452: only a list that reached its last page can establish that a pull request has closed.
      const list = tickRead ? tickRead.openPrRows : ownList;
      if (list) {
        const cutOff = tickRead ? tickRead.openPrRowsCutOff : ownList?.cutOff;
        const whole = tickRead ? tickRead.openPrRowsWhole === true : cutOff === undefined;
        await recordSweepOpenPrList(ledgerPath, `${owner}/${repo}`, list.map(({ number }) => number), whole, cutOff, log);
      }
      // W1-T4002 — derived ONLY from the `openPrs` just built: no second GitHub read.
      thisPassPlanOnlyRunBranchReceipts = planOnlyRunBranchReceipts(openPrs);
      thisPassReviewInputViews = openPrs.map(({ prNumber, prUrl, headSha, reviewInputDigest, reviewState, taskId }) =>
        ({ prNumber, prUrl, headSha, reviewInputDigest, reviewState, taskId }));
      // W1-T474 — the post-fix re-verification rung, on the daemon's own poll cadence and, same
      // as `sweepCommand`, run BEFORE `runSweep` so the fix rung never spends a strike on a PR
      // this pass just redrove (rationale (10) — see `sweepPostFixReverification`'s own doc).
      const reverifySummary = await prelude.time("post_fix_reverification", () => sweepPostFixReverification(owner, repo,
        openPrs, ledgerPath, runId, log, tickRead ? tickReadReverificationDeps(tickRead) : {}));
      const redrivenThisPass = new Set(
        reverifySummary.results.filter((r) => r.outcome === "redriven").map((r) => r.prNumber),
      );
      const prsForFixRung = openPrs.filter((pr) => !redrivenThisPass.has(pr.prNumber));
      const publicPlan = planAccessor?.() ?? bootPlan;
      const plan = tickRead?.plan ?? publicPlan;
      const effects = buildSweepEffects({
        productionProgressJudge: true,
        owner: owner,
        repo: repo,
        config: config,
        ledgerPath: ledgerPath,
        runId: runId,
        plan,
        log: log,
        policy: DEFAULT_SWEEP_POLICY,
        ciGateSource,
        feedbackLandingStateRoot: config.root,
        targetCheckoutRoot,
        pacer,
        // W1-T5115: the SAME spawn sweep.ts defaults to, carrying the socket as a git-only handle.
        ...(gitCredentialSocketPath
          ? { spawnImpl: gitCredentialFixSpawn(gitCredentialSocketPath) }
          : {}),
      });
      // W1-T528: same in-flight lock directory every other dispatch-path reader consults —
      // see `sweepCommand`'s own comment on this exact line for the full rationale.
      const inflightDir = join(config.root, "state", "inflight");
      // W1-T1212: same two data inputs as `sweepCommand` — see that call site's own comment.
      const staleGateWorkflowsByPr = await prelude.time("stale_gate_workflows", () =>
        tickRead?.staleGateWorkflowsByPr ?? buildStaleGateWorkflowsByPr(owner, repo, prsForFixRung));
      const updatedForWorkflow = await prelude.time("updated_for_workflow", () => updatedForWorkflowFromLedger(ledgerPath));
      const freshBaseChangedFiles = new Map<number, BaseChangedFiles>();
      const behindMainByPr = await prelude.time("behind_main", () => tickRead?.behindMainByPr
        ?? readPassBehindMain(owner, repo, prsForFixRung, effects, nextDistanceProbe(), freshBaseChangedFiles, log));
      const baseChangedFilesByPr = tickRead?.baseChangedFilesByPr ?? freshBaseChangedFiles;
      // W1-T15390: a compare list GitHub cut at 300 files is read again from the local checkout.
      await prelude.time("base_delta_local", () =>
        completeCutBaseFiles(prsForFixRung, baseChangedFilesByPr, defaultMergeProbeGit(join(config.root, "repos", repo)), log));
      const pinnedMainSha = await effects.readMainTip?.();
      applyMergeProbeEvidence(prsForFixRung, await prelude.time("merge_probes", () =>
        probeOpenPrMerges(prsForFixRung, ledgerPath, (step, extra) => {
          log(step, extra);
          if (step === "sweep.merge_probe.main_pinned" || step === "sweep.merge_probe.main_pin_absent") {
            prelude.note({ merge_probe_main_pin: step, merge_probe_pinned_main_sha: extra?.pinned_main_sha,
              merge_probe_fetched_main_sha: extra?.fetched_main_sha });
          }
        }, join(config.root, "repos", repo), { behindMainByPr, pinnedMainSha })));
      // W1-T2794 — BUILT HERE, BEFORE DISPOSITION, AND REUSED BY THE BACKFILL RUNG BELOW. This is a
      // composition change, not a new read: the credit rung already built exactly this set, just
      // AFTER `runSweep` had already disposed every open PR. That ordering is what left #3877 open
      // and escalating after #3874 merged its task — `supersededBy` is computed from the OPEN array,
      // so the peer relation vanished the moment the winner merged. ONE call per full sweep: the
      // array below is passed to the projection AND to `runCreditBackfill`, never rebuilt.
      const creditCandidates = await prelude.time("credit_candidates", () =>
        tickRead?.creditCandidates ?? sweepCreditCandidates(targetCheckoutRoot ?? repoRoot, owner, repo, plan, ledgerPath, log, boardGithub));
      let contextUnbound = 0;
      const appendSweepRow = effects.appendLine ?? appendLedger;
      tail = createFullPreludeTimer(({ walk_reached, ...fields }) => log("sweep.full_tail",
        { ...fields, completed: walk_reached, fix_context_unbound: contextUnbound }));
      const timed = tail.time;
      const context = sweepPlanContext(publicPlan, join(config.root, "state"));
      const { judgePlan } = context;
      await timed("run_sweep", () => runSweep(
        projectMergedTaskCandidates(prsForFixRung, creditCandidates),
        withFullSweepRepairAdmission({
          ...effects,
          appendLine: (path, row) => {
            appendSweepRow(path, row);
            if (row.step === FIX_CONTEXT_DEFERRED_STEP) contextUnbound++;
          },
          readLiveStateAtAct: effects.readLiveState,
          // W1-T7734: a head that moved under this pass is re-read (paced) and re-derived in this pass.
          rereadPrAtAct: buildRereadPrAtAct(owner, repo, ledgerPath, {
            pacer,
            fetchAsync: readSweepPrAtAct,
            views: { planFilingFileCache, onPlanFilingClassification: reportPlanFilingClassification, isMerged,
              ...planReads, ciGateSource, log },
          }),
          ...(servedAtMs !== undefined ? { snapshotPublishedAtMs: servedAtMs } : {}),
          ...(listReadStartedAtMs !== undefined ? { listReadStartedAtMs } : {}),
          markPrelude: prelude.mark,
          ledgerPath,
          runId,
          log,
          inFlightTaskIds: new Set(liveInflightRuns(inflightDir).map((r) => r.taskId)),
          staleGateWorkflowsByPr,
          updatedForWorkflow,
          behindMainByPr,
          baseChangedFilesByPr,
          reviewerCodeRecovery,
          judgeHandedOffHead: handedOffHeadRiskJudge(owner, repo, config, judgePlan, ledgerPath, runId, log),
          judgeBesideChecks: true,
          checkMergeBesideCi: (pr, mainSha) => mergedHeadDeps(() => config).checkBesideCi(pr.prUrl, pr.headSha, mainSha),
          settleStandingStop: (stop, hands) => standingRiskStopSettler(config, judgePlan, ledgerPath, runId, log)(stop, hands),
          planContextDigestFor: riskJudgePlanContextDigestFor(judgePlan),
          fixTaskContextFor: fixTaskContextDigestFor(context, publicPlan),
          ...codeScanningJudgeDeps(owner, repo, config, judgePlan, runId, log),
          // W1-T2584: closes review admission on the wall-clock timeout; W1-T3491 threads the
          // independent STOP/PAUSE worker-admission check. Direct/tests calls omit both and
          // receive the true defaults above.
          continueReviewAdmissions,
          workerAdmissionHold: continueReviewAdmissions.workerAdmissionHold,
          // The daemon's full pass hands each review off once its row is written, as the light pass does:
          // a pass that waited for its reviews lasted as long as its slowest one (93 and 75 minutes, 2026-12-12/13).
          detachReviewWait: (work) => {
            void work.catch((error) => log("sweep.post_review.failed", { surface: "full", error: String(error) }));
          },
        }),
        DEFAULT_SWEEP_POLICY,
      ));
      reviewerCodeStale = effects.reviewerCodeStaleThisPass();
      // fb-1784756088300-6a481e: the escalation-lifecycle reconciler rung — closes stale
      // needs-human issues whose referenced task has since resolved, on the daemon's own
      // cadence. The missing third leg of the escalation lifecycle (creation W1-T8, dedup
      // W1-T195, closure here); same level-triggered doctrine as the credit rung below. Its
      // own read failures degrade to [] internally, so it never strands the credit rung.
      await timed("escalation_reconcile", () => sweepEscalationReconcile(owner, repo, plan, ledgerPath, runId, log, { github: boardGithub, tickRead }));
      if (!github) await timed("escalation_triage", () => sweepEscalationTriage({ root: targetCheckoutRoot ?? repoRoot, config, owner, repo, ledgerPath, runId },
        openPrs, log, { runtime: triageRuntime, history: escalationTriageHistory }));
      // W1-T150: the SAME credit-backfill rung `rmd sweep` runs, on the
      // daemon's own poll cadence — never a second, separately-scheduled loop.
      await timed("credit_backfill", () => runCreditBackfill(creditCandidates, { ledgerPath, runId, log }));
      await timed("pr_terminal", async () => sweepPrTerminalRung(boardGithub, ledgerPath, runId, tickRead)); // W1-T5318: every closed PR, task or not
      if (tickRead?.closedPrs) await recordMergedRulings(tickRead.closedPrs, handedOffHeadRiskJudge(owner, repo, config, judgePlan, ledgerPath, runId, log), { ledgerPath, log });
      if (tickRead?.closedPrs) checkMergedRiskStops(tickRead.closedPrs, config, ledgerPath, runId, log);
      // W1-T175 — the worktree reaper rung, on the daemon's own poll cadence: the hole
      // this closes is specifically an IDLE fleet (no run dispatched, so pruneStaleRuns'
      // run-start trigger never fires) leaving crashed-run debris to grow unbounded. Own
      // try/catch, folded into runWorktreeReapRung (distinct from the shared "sweep.error"
      // below) so a reap hiccup never masks — or is masked by — the rungs above it.
      await timed("worktree_reap", () => runWorktreeReapRung(config, log, { configLockRepoDir: join(config.root, "repos", repo) }));
      // W1-T448 successor: remote branch cleanup is a FULL-sweep rung. The cheap branch-set
      // fingerprint runs each tick; the REST classifier/pruner is bounded by its cadence decision.
      // Existing direct/test callers predate the resolved target-checkout seam and must remain
      // offline. The real daemon always supplies it from targetCheckoutRoot above.
      if (targetCheckoutRoot) {
        await timed("branch_reap", () => runAutomaticBranchReapRung(owner, repo, config, ledgerPath, runId, log, branchReapState, {
          root: targetCheckoutRoot,
          plan: () => plan, // W1-T6590: this tick's parse of the target checkout's plan
        }));
        // W1-T4476 design (i)/(iii): persist the cadence fields AND the merged-head cache
        // `runAutomaticBranchReapRung` just mutated in place, so the NEXT daemon boot loads
        // exactly what this one left off with instead of starting every restart cold.
        writeAutomaticBranchReapState(branchReapStatePath, branchReapState);
      }
      // W1-T320 — the tmp-dir backstop's PER-POLL rung (design clause ii): rides this SAME
      // composite so it re-fires on a long-running healthy daemon, not only at boot. Own
      // try/catch (folded into runTmpSweepRung), same discipline as the reap rung above.
      await timed("tmp_sweep", async () => runTmpSweepRung(log, tmpMaxAgeMs !== undefined ? { maxAgeMs: tmpMaxAgeMs } : {}));
      // W1-T942 — the worker-tail retention rung: ages out `state/runs/*.tail` files past
      // WORKER_TAIL_RETENTION_MS. Rides this SAME per-poll cadence, own try/catch inside.
      await timed("worker_tail_sweep", async () => runWorkerTailSweepRung(config, log));
      // The in-flight lock sweep's PER-POLL rung — same argument as the tmp rung immediately
      // above (boot-only never re-fires on a healthy long-lived daemon), and now load-bearing
      // for `deriveStatus`'s lock-based liveness disjunct. Own try/catch inside the rung.
      await timed("inflight_lock_sweep", async () => runInflightLockSweepRung(config, log));
      // W1-T943 — the worker-stall detector's PER-POLL rung: judges every LIVE in-flight run's
      // newest `worker.state` row against the policy `workerStall` threshold and escalates a
      // quiet one through §4 (never kills/signals it — see runWorkerStallDetectorRung's own
      // doc). Own try/catch inside the rung.
      await timed("worker_stall_detector", async () => runWorkerStallDetectorRung(owner, repo, config, ledgerPath, runId, workerStallMs ?? DEFAULT_WORKER_STALL_MS, log));
      // W1-T2575 — the mount-headroom sweep's missing recommendation leg: turns
      // scripts/mount-headroom-sweep.mjs's measured (type, risk, class) cells into ratifiable
      // inbox proposals (or, far more often, a named refusal) via `recommendMounts`. Own
      // try/catch inside the rung; never mutates `.remudero/mounts.yaml` itself.
      await timed("mount_recommender", () => runMountRecommenderRung(config, runId, log));
    } catch (e) {
      log("sweep.error", { error: String((e as Error)?.message ?? e) });
    }
    prelude.write(false);
    // W1-T192: the draft rung (fail-soft internally, its own try/catch) — a fired trigger
    // or an invalidated draft gets redrafted here, on the daemon's cadence, with no CLI
    // invocation required. One batch at a time: a pass that ends while one runs starts none. The inbox_draft stage
    // times only the start, since the batch runs on past the pass; its own inbox.draft_batch row reports the batch.
    const startDraftBatch = async () => {
      const passEndMs = systemClock.now();
      // 2026-12-01: read the stored start on every pass, not only at boot. A restart overlaps the old daemon and the new
      // one, and each started a batch the other had not seen: 5 of 34 gaps from 11-29 23:49Z to 12-01 11:51Z were under
      // 50 minutes, each across a hand-off, the shortest 19.7.
      const storedStartMs = readInboxDraftBatchStartMs(draftStartPath, passEndMs);
      const lastStartMs = Math.max(draftStartedAtMs ?? Number.NEGATIVE_INFINITY, storedStartMs ?? Number.NEGATIVE_INFINITY);
      const gapPassed = passEndMs - lastStartMs >= INBOX_DRAFT_BATCH_MIN_GAP_MS;
      // 2026-12-12: a pass that ends for a decided restart starts no batch; the successor's first pass starts it. A batch
      // runs about 16 minutes, and the exit drain waits up to the sweep bound for it: 12-09 05:46Z and 12-12 06:39Z each
      // held the exit 9.3 minutes, then abandoned the batch, and 12-12 04:21Z held it 6.2. The start is not written, so
      // the successor's gap is unchanged.
      if (!draftRunning && gapPassed && continueReviewAdmissions.restartDecided?.() === true) {
        log("inbox.draft_batch.skipped", { reason: "a restart is decided, so the next daemon starts this batch" });
        return;
      }
      // W1-T18194: a batch in flight makes every handover unsafe, so a new one holds a due restart for its whole length.
      // On 2026-12-23, 101 of 207 deferrals named one. A restart that cannot happen holds the batch for one gap at most.
      if (!draftRunning && gapPassed) {
        if (continueReviewAdmissions.restartWaiting?.() !== true) draftHeldSinceMs = undefined;
        else {
          draftHeldSinceMs ??= passEndMs;
          const heldMs = passEndMs - draftHeldSinceMs;
          if (heldMs < INBOX_DRAFT_BATCH_MIN_GAP_MS) {
            log("inbox.draft_batch.skipped", { reason: "a due restart is waiting, and a draft batch would hold it longer", held_ms: heldMs });
            return;
          }
        }
      }
      // 2026-12-03: a pass inside the gap is the pace working, so it writes nothing. A batch still running past the gap
      // holds every later pass off with no row of its own, so that wait is written, with how long the batch has run.
      if (draftRunning && gapPassed) {
        log("inbox.draft_batch.skipped", {
          reason: "the previous draft batch is still running",
          running_ms: passEndMs - draftStartedAtMs!, // set beside draftRunning, at this batch's start
        });
      }
      if (!draftRunning && gapPassed) {
        draftStartedAtMs = passEndMs;
        draftHeldSinceMs = undefined;
        try {
          writeAtomic(draftStartPath, JSON.stringify({ startedAtMs: passEndMs }) + "\n");
        } catch {
          // deliberate: a lost write costs one early batch after the next restart, never a skipped one
        }
        draftRunning = (async () => draftHook(tickRead))()
          .catch((e: unknown) => log("inbox.draft_rung.error", { error: String((e as Error)?.message ?? e) }))
          .finally(() => { draftRunning = undefined; });
      }
    };
    if (tail) await tail.time("inbox_draft", startDraftBatch);
    else await startDraftBatch();
    tail?.write(true);
    return reviewerCodeStale || thisPassPlanOnlyRunBranchReceipts.length > 0 || thisPassReviewInputViews.length > 0
      ? {
          ...(reviewerCodeStale ? { reviewerCodeStale } : {}),
          planOnlyRunBranchReceipts: thisPassPlanOnlyRunBranchReceipts,
          reviewInputViews: thisPassReviewInputViews,
        }
      : undefined;
  };
}
/** W1-T11293: a ready head whose compare failed is never armed blind. */
const READY_DISTANCE_UNREADABLE = "ready PR distance is unreadable — held until its compare succeeds";
/** W1-T11510: a review-only pass cannot refresh, so a head the ordinary pass would refresh waits for it (W1-T7214). */
const READY_REFRESH_HELD = "ready PR is due a refresh this review-only pass may not make — held for the ordinary pass's refresh, not armed";

/** The reviewer posts its record moments after its status, so a missing record is read again after each of these waits. */
const POSTED_PASS_RECORD_WAITS_MS = [5_000, 15_000, 40_000] as const;

/** W1-T18328: the pull request a posted pass may merge, read fresh, or why there is none. Only a record the fleet trusts
 *  counts ({@link readReviewEvidenceRecord}: its own reviewer's, or a repository administrator's success). */
export async function readPostedPass(
  headSha: string,
  openPrs: readonly OpenPrView[],
  reread: (pr: OpenPrView) => Promise<OpenPrView | undefined>,
  readRecord: SweepDeps["readReviewEvidenceRecord"],
  sleep: (ms: number) => Promise<unknown>,
): Promise<OpenPrView | string> {
  const listed = openPrs.find((pr) => pr.headSha === headSha);
  if (listed === undefined) return "head_not_listed";
  const fresh = await reread(listed);
  if (fresh === undefined || fresh.headSha !== headSha) return "head_moved";
  if (fresh.reviewState !== "success") return "review_not_passed";
  if (fresh.isDraft === true || fresh.checksState !== "green") return "checks_not_green";
  if (fresh.mergeState === "dirty") return "merge_conflict";
  if (readRecord === undefined) return "record_reader_absent";
  let rejection = "record_absent";
  for (const waitMs of [0, ...POSTED_PASS_RECORD_WAITS_MS]) {
    if (waitMs > 0) await sleep(waitMs);
    if (await readRecord(fresh, undefined, (reason) => { rejection = reason; }) !== undefined) return fresh;
  }
  return `untrusted_record: ${rejection}`;
}

export function buildSweepLightHook(
  host: SweepCommandHost,
  owner: string,
  repo: string,
  config: Config,
  ledgerPath: string,
  runId: string,
  plan: Plan,
  log: (step: string, extra?: Record<string, unknown>) => void,
  // Same compatibility adapter as buildSweepHook: recovery-first is the current daemon shape;
  // isMerged/readMainPlan first remains valid for W1-T3585 callers already on the branch.
  reviewerCodeRecoveryOrIsMerged?: SweepDeps["reviewerCodeRecovery"] | MergedResolver,
  isMergedOrReadMainPlan?: MergedResolver | ((root: string) => Plan),
  readMainPlan?: (root: string) => Plan,
  planAccessor?: () => Plan,
  mainHealthRung?: () => Promise<MainHealthOutcome | void>,
  io: {
    /** W1-T12236: undefined leaves the hook on its own read. W1-T13831: `read` names the pass's read or a refill. */
    openPrViews?: (scope?: LightPassScope, read?: "pass" | "refill") =>
      (Promise<OpenPrView[]> & { servedReadStartedAtMs?: number }) | undefined;
    effects?: (deps: Parameters<SweepCommandHost["buildSweepEffects"]>[0]) => SweepDeps;
    readCompare?: (args: string[]) => Promise<unknown>;
    /** W1-T15390: the local checkout's git for a cut compare list; absent, `<config.root>/repos/<repo>`. */
    baseDeltaGit?: MergeProbeGit;
    clock?: Pick<Clock, "now">;
    /** W1-T12530: the pacer the list reads share; absent, the hook's own. A test gives one whose backoff does not wait. */
    pacer?: GhCallPacer;
    /** W1-T12357: the daemon's sweep tick bound; absent, the default policy's. */
    sweepWallClockBoundMs?: number;
    /** W1-T18328 test seam: the wait between two reads of a posted pass's record. */
    sleep?: (ms: number) => Promise<unknown>;
  } = {},
): (scope?: LightPassScope) => Promise<void> {
  const {
    createPlanFilingClassificationTelemetry, fixRungAllowedBesideInFlight, buildSweepEffects,
    inFlightTaskIdsFrom, blockedFixableIsRequeueOnly, lightPassActionable, reviewOnlyLightPassDeps,
    buildRereadPrAtAct, handedOffHeadRiskJudge, standingRiskStopSettler, codeScanningJudgeDeps, createLightPassCompareReader,
  } = host;
  const legacyResequenceShape = typeof reviewerCodeRecoveryOrIsMerged === "function";
  const reviewerCodeRecovery = legacyResequenceShape ? undefined : reviewerCodeRecoveryOrIsMerged;
  const isMerged = legacyResequenceShape
    ? reviewerCodeRecoveryOrIsMerged
    : (isMergedOrReadMainPlan as MergedResolver | undefined);
  const resolvedReadMainPlan = legacyResequenceShape
    ? (isMergedOrReadMainPlan as ((root: string) => Plan) | undefined)
    : readMainPlan;
  // W1-T18904: the target's own plan, which the daemon holds; without it each read loads and keeps the engine's plan.
  const planReads = resolvedReadMainPlan ? { readMainPlan: resolvedReadMainPlan } : { heldPlan: planAccessor };
  const ciGateSource = resolveCiGateRequiredSource({ owner, repo }, {
    self: resolveOwnerRepo(), selfRoot: repoRoot, configRoot: config.root,
  });
  const planFilingFileCache = loadPlanFilingFileCache(join(config.root, "state"));
  if (planFilingFileCache.unreadable !== undefined) {
    log("plan_filing_files.store_unreadable", { reason: planFilingFileCache.unreadable });
  }
  const reportPlanFilingClassification = createPlanFilingClassificationTelemetry(log);
  // W1-T12530: per-PR stage answers kept across light passes, and the pacer their concurrent reads share.
  const stageReuse = createOpenPrStageReuse();
  const viewsPacer = io.pacer ?? createGhCallPacer();
  const compares = createLightPassCompareReader(owner, repo, io.readCompare ?? ghJsonAsync);
  const policy = io.sweepWallClockBoundMs === undefined ? DEFAULT_SWEEP_POLICY
    : { ...DEFAULT_SWEEP_POLICY, sweepWallClockBoundMs: io.sweepWallClockBoundMs };
  // W1-T12755: the last good open-PR list, kept for this hook's lifetime.
  const openPrList: ReturnType<typeof createLightPassOpenPrList<OpenPrView>> = createLightPassOpenPrList({ clock: io.clock ?? systemClock, log, runId,
    deadlineMs: LIGHT_PASS_VIEWS_DEADLINE_MS, maxAgeMs: LIGHT_PASS_VIEWS_FALLBACK_MAX_AGE_MS,
    // W1-T13237: a view whose rollup was unread (W1-T13195) never becomes part of the last-good list.
    completeness: { key: (pr) => pr.prNumber, unread: (pr) => pr.rollupUnreadable === true } });
  // W1-T17014: the calls of this hook running now, so each call's row names the ones it overlapped.
  const liveCalls = new Map<string, { scope: string; startedAtMs: number; peak: number }>();
  return withMainHealthOnLightPass(async (scope?: LightPassScope) => {
    // W1-T17033: the daemon's progress callback is told each wait this call enters, so a held row can name it.
    const progress = currentLightPassProgress();
    const note = lightPassProgressNotifier(progress);
    // W1-T4053: a freshness drain's pass. The fix rung reads closed and the requeue batch never forms,
    // so `post-review` is the only lane left.
    const reviewOnly = scope?.reviewOnly === true;
    // W1-T12267: every light pass this tick starts carries one tick id, so the plan-merge interval counts the tick once.
    const lightTickId = randomUUID();
    const timing = new LightPassPreReviewTiming(io.clock);
    // W1-T17014: the row joins its batches' sweep.summary rows by tick_id, and names the calls already running.
    const callStartedAtMs = systemClock.now();
    const overlapping = [...liveCalls].map(([tickId, live]) => ({ tick_id: tickId, pass_scope: live.scope,
      running_ms: Math.max(0, callStartedAtMs - live.startedAtMs) }));
    const call = { scope: scope?.scope ?? "ordinary", startedAtMs: callStartedAtMs, peak: 0 };
    liveCalls.set(lightTickId, call);
    for (const live of liveCalls.values()) live.peak = Math.max(live.peak, liveCalls.size - 1);
    let timingWritten = false;
    let viewsSource: "tick_read" | "own_read" | "fallback" | "last_good" = "own_read";
    let viewsAgeMs: number | null = null;
    const finishTiming = () => {
      if (timingWritten) return;
      timingWritten = true;
      liveCalls.delete(lightTickId);
      log("sweep_light.pre_review_timing", { run_id: runId, ...timing.finish(), views_source: viewsSource, views_age_ms: viewsAgeMs,
        pass_scope: scope?.scope ?? "ordinary", tick_id: lightTickId, elapsed_ms: Math.max(0, systemClock.now() - callStartedAtMs),
        overlapping_calls_at_start: overlapping, peak_overlapping_calls: call.peak });
    };
    try {
      await timing.run(async () => {
      // W1-T12236 / W1-T13831: only the pass's first read may be served; a refill read reads its own views.
      const ownViews = async () => {
        const views = await buildOpenPrViewsAsync(owner, repo, ledgerPath, {
          ciGateSource, log,
          planFilingFileCache,
          onPlanFilingClassification: reportPlanFilingClassification,
          isMerged,
          ...planReads,
          pacer: viewsPacer,
          stageReuse,
          stagesMs: timing.openPrViewStagesMs,
        });
        planFilingFileCache.retain(owner, repo, views.map((pr) => pr.prNumber));
        const saved = planFilingFileCache.save();
        if (!saved.ok) log("plan_filing_files.store_save_failed", { reason: saved.reason });
        return views;
      };
      // W1-T12755: a failed or slow read decides from the last good list (a refill read too).
      const readViews = async (kind: "pass" | "refill", passScope?: LightPassScope, initial = false) => {
        // W1-T18792: a posted pass needs the list only to find its pull request, which it reads again by itself.
        const wanted = initial ? passScope?.postedHead : undefined;
        const listed = wanted === undefined ? undefined : openPrList.lastGoodHolding((pr) => pr.headSha === wanted);
        const read = listed ?? await openPrList.read(io.openPrViews?.(passScope, kind), ownViews, { boot: passScope?.scope === "boot" },
          initial ? (source) => { viewsSource = source; } : undefined);
        // The row and the act-time guards follow the list the pass decided from, not the list it was offered.
        if (initial) {
          viewsSource = listed !== undefined ? "last_good" : read.fallback ? "fallback" : read.source;
          viewsAgeMs = Math.max(0, (io.clock ?? systemClock).now() - read.readStartedAtMs);
        }
        return { ...read, views: await withoutMergedPrs(read.views, ledgerPath, read.readStartedAtMs) };
      };
      note({ step: "list_read" });
      const first = await timing.run(() => timing.measure("open_pr_views", () => readViews("pass", scope, true)));
      const openPrs = first.views;
      // A served list is older than the pass: a pass of any scope but boot acts on it as on the last good list.
      const onLastGoodList = first.fallback || (first.source === "tick_read" && scope?.scope !== "boot");
      // W1-T18718: the boot pass may arm, so a list it was served guards its merges the same way. Its reviews stay unguarded.
      const bootOnServedList = first.source === "tick_read" && scope?.scope === "boot";
      compares.retain(openPrs);
      const activePlan = planAccessor?.() ?? plan;
      const context = sweepPlanContext(activePlan, join(config.root, "state"));
      const { judgePlan } = context;
      const effects: Omit<SweepDeps, "ledgerPath" | "runId"> = timing.run(() => (io.effects ?? buildSweepEffects)({
        productionProgressJudge: true,
        owner: owner,
        repo: repo,
        config: config,
        ledgerPath: ledgerPath,
        runId: runId,
        plan: activePlan,
        log: log,
        policy,
        feedbackLandingStateRoot: config.root,
        ciGateSource,
        ...(onLastGoodList || bootOnServedList ? mergeAtListHead(new Map(openPrs.map((pr) => [pr.prNumber, pr.headSha])), ledgerPath) : {}),
      }));
      // W1-T1211: ONE read per tick. `readLedgerLines` is the same reader every other rung in this
      // file uses, and the in-flight ids come from lock FILENAMES — no pid probe, no lock content.
      // W1-T9808: after a restart latched, a fix that would outlast the drain's time left closes the fix rung.
      let fixAdmitted = lightPassFixAdmitted(scope);
      // W1-T11510: a review-only pass whose scope may arm does so through the ordinary pass's guarded path.
      const armAdmitted = lightPassArmAdmitted(scope);
      let fixRungAllowed = timing.run(() => fixAdmitted && fixRungAllowedBesideInFlight(
        readLedgerLines(ledgerPath),
        inFlightTaskIdsFrom(join(config.root, "state", "inflight")),
      ));
      const refreshBootFixAdmission = () => {
        fixAdmitted = lightPassFixAdmitted(scope);
        fixRungAllowed = fixAdmitted && fixRungAllowedBesideInFlight(
          readLedgerLines(ledgerPath),
          inFlightTaskIdsFrom(join(config.root, "state", "inflight")),
        );
      };
      // W1-T7214: only ready heads wait for distance and the whole-snapshot refresh selection. W1-T11510: a pass
      // that may arm forms them too, so its ready head takes the same compare read and the same held batches.
      const readyPrs = !armAdmitted ? [] : openPrs.filter((pr) =>
        pr.isDraft !== true && pr.checksState === "green" && pr.reviewState === "success");
      const readyNumbers = new Set(readyPrs.map((pr) => pr.prNumber));
      // The one head-contract refresh selection is read after the whole-snapshot refresh decisions below. W1-T17738: its
      // answer is used only for a blocked-fixable head, so only the batch of the other heads carries it and waits for it.
      type HeadContractRefresh = Awaited<ReturnType<typeof lightPassHeadContractRefresh>>;
      const rereadPrAtAct = effects.rereadPrAtAct ?? buildRereadPrAtAct(owner, repo, ledgerPath, {
        fetchAsync: readSweepPrAtAct,
        views: { planFilingFileCache, onPlanFilingClassification: reportPlanFilingClassification, isMerged,
          ...planReads, ciGateSource, log },
      });
      const postedHead = scope?.postedHead;
      // `mergeHold`, when set, is the one reason a batch's ready heads stand down instead of arming.
      const runBatches = async (passPrs: OpenPrView[], mergeHold?: string, headContractRefresh: HeadContractRefresh = {}) => {
        const requeueOnlyPrs = reviewOnly ? [] : passPrs.filter((pr) => blockedFixableIsRequeueOnly(pr));
        const requeueNumbers = new Set(requeueOnlyPrs.map((pr) => pr.prNumber));
        const restPrs = passPrs.filter((pr) => !requeueNumbers.has(pr.prNumber));
        const common = { ...effects, ledgerPath, runId, log, reviewerCodeRecovery, updateBranch: undefined, lightTickId,
          listReadStartedAtMs: first.readStartedAtMs, ...(progress ? { lightPassProgress: note } : {}) };
        const scopeDeps = reviewOnlyLightPassDeps(scope);
        // W1-T528: branch updates belong to the whole-snapshot selection, never this per-PR fan-out.
        const passes: Array<Promise<unknown>> = [runSweepLightPass(restPrs, {
          ...common,
          // A posted pass only merges: the walk resolves an owned conflict before it asks `actionable`, and that pushes a head.
          ...(postedHead === undefined ? {} : { regenerateConflict: undefined }),
          restartAdmission: scope?.admit,
          actionable: (d) => (mergeHold === undefined || d !== "mergeable") && (postedHead === undefined || d === "mergeable") &&
            lightPassActionable(d, fixRungAllowed, false, armAdmitted, fixAdmitted),
          ...scopeDeps,
          ...(scope?.observeRepairTurn ? { observeRepairTurn: scope.observeRepairTurn } : {}),
          // W1-T11510: a held head that derives another disposition keeps its scope's own stand-down text.
          ...(mergeHold !== undefined ? { standDownReasonFor: (d: Disposition) => d === "mergeable"
            ? mergeHold : scopeDeps.standDownReasonFor?.(d) } : {}),
          readLiveStateAtAct: onLastGoodList || (bootOnServedList && passPrs.every((pr) => readyNumbers.has(pr.prNumber)))
            ? headReadOrStandDown(effects.readLiveState) : effects.readLiveState,
          ...(onLastGoodList ? { guardEveryHeadAtAct: true } : {}),
          snapshotOpenPrs: openPrs,
          // W1-T11153: a refill re-reads the open PRs. One tick's snapshot is split into batches, each with its
          // own light pass, so a batch refills only from its own PRs and PRs the tick's snapshot did not hold.
          readOpenPrsForRefill: async () => {
            const owned = new Set(restPrs.map((pr) => pr.prNumber));
            const snapshot = new Set(openPrs.map((pr) => pr.prNumber));
            const { views, readStartedAtMs } = await readViews("refill");
            return Object.assign(views.filter((pr) => owned.has(pr.prNumber) || !snapshot.has(pr.prNumber)),
              { listReadStartedAtMs: readStartedAtMs });
          },
          rereadPrAtAct,
          judgeHandedOffHead: handedOffHeadRiskJudge(owner, repo, config, judgePlan, ledgerPath, runId, log),
          judgeBesideChecks: true,
          checkMergeBesideCi: (pr, mainSha) => mergedHeadDeps(() => config).checkBesideCi(pr.prUrl, pr.headSha, mainSha),
          // This pass starts fix rounds too, so it also asks the second model first about a stop the judge was only unsure of (#25585).
          settleStandingStop: (stop, hands) => standingRiskStopSettler(config, judgePlan, ledgerPath, runId, log)(stop, hands),
          planContextDigestFor: riskJudgePlanContextDigestFor(judgePlan),
          fixTaskContextFor: fixTaskContextDigestFor(context, activePlan),
          ...codeScanningJudgeDeps(owner, repo, config, judgePlan, runId, log),
          ...headContractRefresh,
        }, policy)];
        // W1-T2430: cancelled-only CI has its separate admission and may only requeue that job.
        if (requeueOnlyPrs.length > 0) passes.push(runSweepLightPass(requeueOnlyPrs, {
          ...common,
          actionable: (d) => lightPassActionable(d, fixRungAllowed, true),
          snapshotOpenPrs: openPrs,
          readCiGateRollup: undefined,
          reaggregateCiGate: undefined,
          // Without the runs each check is sent alone, and GitHub refuses every one after the first.
          readRunsToRequeue: effects.readCiGateRollup,
        }, policy));
        await Promise.all(passes);
      };
      if (postedHead !== undefined) {
        const passed = await timing.run(() => readPostedPass(postedHead, openPrs, rereadPrAtAct, effects.readReviewEvidenceRecord,
          io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))));
        if (typeof passed === "string") log("daemon.sweep_light.held", { phase: "posted-pass", head_sha: postedHead, reason: passed });
        else await timing.run(() => runBatches([passed]));
        return;
      }
      const ordinaryPrs = openPrs.filter((pr) => !readyNumbers.has(pr.prNumber));
      // Publish ordinary eligibility now. The action batch follows the whole-snapshot refresh
      // decisions, so its ledger rows cannot change which held or armed head gets refreshed.
      const observationLines = timing.run(() => timing.sync("review_eligibility", () => observeLightPassReviewEligibility(
        ordinaryPrs, { ...effects, ledgerPath, runId }, policy)));
      // Review-lane heads cannot be selected by ready-overlap refresh. A head named in a
      // previous refresh admission, or already armed, stays in the later action batch.
      const admissionWaiters = refreshAdmissionWaiters(observationLines);
      const reviewCandidates = ordinaryPrs.filter((pr) => isReviewLaneDisposition(deriveDisposition(pr).disposition));
      const earlyCandidates = reviewCandidates.filter((pr) => !pr.autoMergeArmed &&
        !admissionWaiters.has(`${pr.prNumber}@${pr.headSha}`));
      // A guarded head that became eligible first keeps its place. Later inputs join the same post-refresh
      // batch instead of taking all review capacity before that batch can enter admission. W1-T14243: the
      // split ranks on admission's queued-at key, read after this pass's eligibility rows.
      const earlyReviewPrs = timing.run(() => lightPassEarlyReviewBatch(reviewCandidates, earlyCandidates,
        { ...effects, ledgerPath }));
      const earlyNumbers = new Set(earlyReviewPrs.map((pr) => pr.prNumber));
      const laterOrdinaryPrs = ordinaryPrs.filter((pr) => !earlyNumbers.has(pr.prNumber));
      const reviewCandidateNumbers = new Set(reviewCandidates.map((pr) => pr.prNumber));
      const laterReviewPrs = laterOrdinaryPrs.filter((pr) => reviewCandidateNumbers.has(pr.prNumber));
      const laterNonReviewPrs = laterOrdinaryPrs.filter((pr) => !reviewCandidateNumbers.has(pr.prNumber));
      const earlyReviews = earlyReviewPrs.length > 0
        ? timing.run(() => runBatches(earlyReviewPrs)) : Promise.resolve();
      const refresh = timing.run(async () => {
        note({ step: "ready_refresh" });
        let readyRefreshed: number | undefined;
        let measuredReadyPrs = readyPrs;
        // W1-T11510: heads a review-only pass may not refresh, so it holds them for the ordinary pass's refresh.
        let refreshHeld = new Set<number>();
        if (readyPrs.length > 0) {
          const main = await timing.measure("main_tip", () => effects.readMainTip?.()).catch((error) => {
            log("sweep_light.main_tip_unreadable", { error: String(error) });
            return undefined;
          });
          // An unread tip keeps the former symbolic compare, without caching an unidentified main.
          const facts = await compares.read(readyPrs, main, timing);
          // W1-T15390: a compare list GitHub cut at 300 files is read again from the local checkout, at the same main.
          await timing.measure("base_delta_local", () => completeCutBaseFiles(readyPrs, facts.baseChangedFilesByPr,
            io.baseDeltaGit ?? defaultMergeProbeGit(join(config.root, "repos", repo)), log, main));
          measuredReadyPrs = readyPrs.filter((pr) => facts.behindMainByPr.has(pr.prNumber));
          if (reviewOnly) {
            // The refresh admission's waiters are refreshed by the ordinary pass's admission, which this pass skips.
            const { selected, waiting } = await selectLightPassReadyOverlap(openPrs, { ...effects, ledgerPath, ...facts }, policy);
            refreshHeld = new Set([...selected.map((c) => c.prNumber),
              ...readyPrs.filter((pr) => waiting.has(`${pr.prNumber}@${pr.headSha}`)).map((pr) => pr.prNumber)]);
          } else {
            readyRefreshed = await runLightPassReadyRefresh(openPrs, {
              ...effects, ledgerPath, runId, ...facts,
              inFlightTaskIds: new Set(inFlightTaskIdsFrom(join(config.root, "state", "inflight"))),
            }, policy, timing);
          }
        }
        const admitted = reviewOnly ? [] : await timing.measure("refresh_admission", () =>
          runLightPassRefreshAdmission(openPrs, { ...effects, ledgerPath, runId }));
        const ratchetRefreshed = reviewOnly ? [] : await timing.measure("armed_ratchet_rejudge", () =>
          runArmedRatchetRejudge(openPrs, { ...effects, ledgerPath, runId }));
        // W1-T9595's admission above decides first; this selection reads the same ledger after it.
        // With no other head in the pass nothing waits for the read, so it is not started and the timing row's zero is true.
        const contractRefresh: Promise<HeadContractRefresh> = reviewOnly || !fixAdmitted || laterNonReviewPrs.length === 0 ? Promise.resolve({})
          : timing.measure("head_contract_refresh", () => lightPassHeadContractRefresh(openPrs, { ...effects, ledgerPath }));
        // The other heads' batch reports a failed read; until it waits here, the rejection has no other handler.
        void contractRefresh.catch((error) => {
          log("sweep_light.head_contract_refresh.unreadable", { error: String((error as Error)?.message ?? error) });
        });
        return { prs: readyPrs.filter((pr) => pr.prNumber !== readyRefreshed &&
          !admitted.includes(pr.prNumber) && !ratchetRefreshed.includes(pr.prNumber)),
          measured: new Set(measuredReadyPrs.map((pr) => pr.prNumber)), refreshHeld, contractRefresh };
      });
      const ready = refresh.then(({ prs, measured, refreshHeld }) => {
        const unknown = prs.filter((pr) => !measured.has(pr.prNumber));
        const held = prs.filter((pr) => measured.has(pr.prNumber) && refreshHeld.has(pr.prNumber));
        const known = prs.filter((pr) => measured.has(pr.prNumber) && !refreshHeld.has(pr.prNumber));
        return Promise.all([
          known.length > 0 ? timing.run(() => runBatches(known)) : undefined,
          unknown.length > 0 ? timing.run(() => runBatches(unknown, READY_DISTANCE_UNREADABLE)) : undefined,
          held.length > 0 ? timing.run(() => runBatches(held, READY_REFRESH_HELD)) : undefined,
        ]);
      });
      const ordinary = refresh.then(async ({ contractRefresh }) => {
        if (scope?.reviewOnly === true && scope.scope === "boot") {
          // Reviews stay first: do not start a boot repair beside the eligible review batch. That batch
          // may wait on review-reuse evidence before it can write `sweep.review_admitted`.
          await earlyReviews;
          if (laterReviewPrs.length > 0) await timing.run(() => runBatches(laterReviewPrs));
          await scope.waitForClaimSweep?.();
          refreshBootFixAdmission();
          return laterNonReviewPrs.length > 0 || readyPrs.length === 0
            ? timing.run(() => runBatches(laterNonReviewPrs)) : undefined;
        }
        // W1-T17738: a review never waits for the contract history. A pass with no batch at all still runs an empty one.
        const reviews = laterReviewPrs.length > 0 ? timing.run(() => runBatches(laterReviewPrs)) : undefined;
        const others = laterNonReviewPrs.length > 0 || (reviews === undefined && readyPrs.length === 0)
          ? contractRefresh.then((contract) => timing.run(() => runBatches(laterNonReviewPrs, undefined, contract))) : undefined;
        for (const result of await Promise.allSettled([reviews, others])) if (result.status === "rejected") throw result.reason;
      });
      const results = await Promise.allSettled([earlyReviews, ordinary, ready]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      });
    } catch (e) {
      log("sweep_light.error", { error: String((e as Error)?.message ?? e) });
    } finally {
      // What remains of this call is the main-health rung its wrapper may run after it.
      note({ step: "final_settle" });
      finishTiming();
    }
  }, mainHealthRung, { log });
}
