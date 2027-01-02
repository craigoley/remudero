import { threadName } from "./thread-names.js";
import { hydrateDependencyMainIdentitiesSteps } from "./dependency-main-identity.js";
/** W1-T9722/W1-T4075: narrow read-plane entry; run-task.ts re-exports it, never import that CLI transitively. Only
 * read-plane workers install the producer. Falsifier: test/the-read-plane-worker-starts-from-a-narrow-entry.test.ts.
 * startWorker picks a current bundle or tsx .ts entry (W1-T8777/W1-T9370); read_plane.worker_started records it. */
import { relative } from "node:path";
import { boundChildByLoopTime } from "./loop-bounded-child.js";
import { GIT_FETCH_KILL_GRACE_MS } from "./git-fetch-retry.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { fileURLToPath } from "node:url";
import { SHARE_ENV, Worker, workerData as threadData, type WorkerOptions } from "node:worker_threads";
import { READ_PLANE_KIND, revisionedProducer, type RevisionedRequest } from "./read-plane.js";
import { createPlanRevisionStore, type PlanRevision, type PlanRevisionStore, type RevisionLoad } from "./plan-revision-store.js";
export { createPlanRevisionStore, type PlanRevision, type PlanRevisionStore, type RevisionLoad } from "./plan-revision-store.js";
import { readPlaneWorkerInput, readPlaneWorkerLog, runReadPlaneWorker } from "./read-plane.worker.js";
import { runsBundled, startWorker } from "./child-entry-argv.js";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { ghExec, ghJsonAsync, ghLinesAsync, ghTextAsync, githubInstallationBudget, ghReadCadenceWindowS, GhPaceFloorStandDownError } from "./github-transport.js";
import type { InstallationBudgetThreadInput } from "./github-installation-budget.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadConfig, type Config } from "./config.js";
import { ledgerPathFor } from "./ledger-path.js";
import { createBoardSnapshotCache } from "./board-snapshot-cache.js";
import { createChangedFilesCache } from "./changed-files-cache.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { escalationIssueClass, escalationListingIsRouted, escalationRecommendedNoEffect, escalationTaskId, issueGatewayRepository, issueUrlRepository, pooledIssueIsCodeRepositorys, ghIssueGateway, ghIssueGatewayAsync, ghIssueGatewayGraphql, type AsyncIssueGateway, type IssueGateway, type OpenIssue, prReferentFromIssueText, escalationHeadSha } from "./escalate.js";
import { checkRunsRestArgs, rememberCheckRunPages, createGhCallPacer, fetchOpenPrsRest, fetchOpenPrsRestSteps, openPrPageFailure, type OpenPrList, type OpenPrListCutOff, type OpenPrRest, hydrateMergeConflictEvidenceSteps, hydratePlanFilingFilesSteps, hydrateSupersessionVerdictsSteps, hydrateWorkflowRunsSteps, runsWithUnfinishedJobs, hydrateMergeStateObservationsSteps, hydrateScannerBlockerObservationsSteps, hydrateCodeqlHeadAlertsSteps, codeqlCheckFailed, securityMergePolicyRefusal, isHumanHoldCandidate, isScannerBlockerCandidate, isReviewQueueHoldCandidate, classifyChangesRequested, pullReviewsRestArgs, paceGhEntryAsync, hydrateReviewReuseFactsSteps, type GhApiFetcher, type GhCallPacer, createPlanFilingFileCache, loadPlanFilingFileCache, PLAN_FILING_FILE_CACHE_MAX_ENTRIES, derivePlanFilingFileMissCap, planFilingFileReadCost, type PlanFilingFileCache, type PlanFilingFileObservation, combinedStatusRestArgs, MERGE_STATE_HYDRATION_CAP, SCANNER_BLOCKER_HYDRATION_CAP, REVIEW_QUEUE_HOLD_READ_CAP, CODEQL_HEAD_ALERT_HYDRATION_CAP, WORKFLOW_RUN_HYDRATION_CAP, type MergeStateObservation, createHeadReadGate, recordHeadReadCounts, withHeadsInView, type HeadReadGate, headRepositoryRefusal, type LeftToPerson, type RestPullRow, OPEN_PRS_PAGE_SIZE } from "./open-prs-rest.js";
import { leftToPersonRecorder } from "./left-to-person.js";
import { peekChangedHeads, pruneAcknowledgedChangedHeads } from "./github-event-wake.js";
import { readDrainLock } from "./drain-lock.js";
import { DEFAULT_GITHUB_EVENT_WAKE_HEAD_RECHECK_MS, loadDefaultPolicy, type Policy } from "./policy.js";
import { createHash } from "node:crypto";
import { codeqlAlertsReadDue } from "./pr-blocker.js";
import { planFilesIdentity } from "./thread-plan.js";
import { isInPlanScope } from "./plan-architect.js";
import { appendLedger, appendLedgerWhole } from "./ledger.js";
import { isUnreadHoldRefusal, pullRequestOfUrl, readTaskDispatchHold } from "./task-dispatch-hold.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { classifyLogFetchFailure, logFetchRetryAtMs, readCheckRunOutputAsync } from "./ci-incidents.js";
import { createSizedMemo } from "./ledger-union.js";
import { liveLedgerRowsNow } from "./live-ledger-tail.js";
import { type BoardItem } from "./board-review.js";
import { loadPlan, unmetDependencies, DEFAULT_RISK, readBlobsAtRefAsync, type MergedResolver, type Plan, type Task } from "./plan.js";
import { cappedOverrideFromLedger, postedArmFactsFromLedger, lastPendingReviewStatusFromLedger, assessPendingReviewOwner, priorReviewVerdictFromLedger, reviewClaimUnseenHere, reviewLedgerKeyFor, reviewLiveStatusWriterRun, reviewRowNamesPr, reviewRunThrew, reviewStatusEndedRun, UNFILED_RUN_SENTINEL, planFilingFromChangedFiles, bodyReviewContractDigest, reviewContractDigest, reviewTaskNarrative, reviewInputDigest, isCriterionRefusal, type PendingReviewOwnerAssessment, type PendingReviewStatusRecord, type CriterionVerdict, type CriterionRefusal } from "./review.js";
import { type ProjectPlanPhases, buildBatchedGithub, defaultCreditStorePath, loadCreditStore, buildCommitTrailerIndex, planCreditOverridePath, type CommitTrailerIndexReader, deriveStatus, isGhRateLimitError, projectPlan, readLedgerLines, type DeriveDeps, type GitHub, isBookkeepingOnlyChangeset, type PrRef, type StatusProjection, taskIdFromRunBranch, creditsByAnchoredTrailer, readMergeCreditedTaskIdsAsync, readRequiredStatusCheckContextsAsync, isPlanTextDeliverable, type RequiredContextsRead } from "./status.js";
import { RUNNER_TIMEOUT_LINE, actionableGateFailuresFromReasons, cancelledRequiredCheckNames, withoutDownstreamGateFailure, earlyRedEvidenceRollup, checksStateFromRollup, checksPendingSinceFromRollup, checksGreenSinceFromRollup, ciStartedAtFromRollup, dedupeRollupByLatestAttempt, fixLedgerRowsForHead, fixRoundTally, listRetirableEscalationIssues, listRetirableEscalationIssuesAsync, operatorVerdictEvidence, REQUIRED_CHECK_FAIL, closedPrFacts, type ClosedPrFact, redQualityGateNames, pendingQualityGateNames, dependabotCheckStates, usableInstrumentEntanglementPaths, type ActionableGateFailure, type CancelledRequiredCheck, type CiFailure, type CiLogUnavailableCause, MAX_CI_LOG_FAILURE_DETAIL, type CiTailSource, type CiAnnotationFallback, type CreditCandidate, type EscalationReconcileCandidate, type EscalationConditionEvidence, escalationNamedChecks, escalationAsksOnlyAboutTask, MAX_ESCALATION_CLOSES_PER_CYCLE, type InstrumentEntanglementPaths, type OpenPrView, type StrikeAttempt, DEFAULT_FIX_CLASSES, checkJobId, corroboratedIneligibility, creditSubjectIsImplementation, isPostReviewDiffCeilingRefusal, isRetryableReviewThrow, codeScanningHeadSettled, reviewInputLoopFacts, REVIEW_INPUT_ADMISSION_BACKSTOP, type ReviewSetupRefusal, type BaseChangedFiles } from "./sweep.js";
import { loadedReviewerCodeSha } from "./reviewer-health.js";
import { readCiGateRequiredNames, readPostedGates, resolveCiGateRequiredSource, type CiGateRequiredSource } from "./ci-gate-required.js";
import { ghJson } from "./worker.js";
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { repoRoot, resolveOwnerRepo } from "./repo-location.js";
import { OwnerRepoUnresolvableError } from "./owner-repo.js";
import { isFleetObservationText, recordFleetDefaultAnswer } from "./escalation-answers.js";
import { dueFleetDefault, installFleetDefaultAnswerSink, isPrimaryShadowEpisodeTask } from "./sweep.js";
import { catalogReferentPlan, readEscalationOpsSnapshot } from "./escalation-referent.js";
import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { isPlanOnlyFilingPr, PR_PENDING_PLACEHOLDER, resolveReviewTaskId, usesUntaskedReviewMetadata } from "./untasked-review.js";
import { unfinishedFileRetention } from "./unfinished-test-file.js";

/** REST rollups preserve check-run order: keep external_id and exact head/outcome per row; shared mapper unchanged. */
export function attachPostedGateIds<T extends object>(
  rollup: T[],
  response: unknown,
): T[] {
  const runs = (response as { check_runs?: Array<{ external_id?: unknown; head_sha?: unknown; output?: { summary?: unknown } }> } | undefined)?.check_runs;
  runs?.forEach((run, index) => {
    if (typeof run.external_id === "string" && rollup[index]) {
      (rollup[index] as T & { externalId?: string }).externalId = run.external_id;
    }
    if (rollup[index] && typeof run.head_sha === "string" && /^[a-f0-9]{40}$/.test(run.head_sha)) {
      (rollup[index] as T & { headSha?: string }).headSha = run.head_sha;
      const name = (rollup[index] as T & { name?: string }).name;
      const summary = typeof name === "string"
        ? `W1-T4399: reported by this job's ${name} step(s) (outcome(s): cancelled)` : undefined;
      if (summary !== undefined && run.output?.summary === summary) {
        (rollup[index] as T & { outputSummary?: string }).outputSummary = summary;
      }
    }
  });
  return rollup;
}

export function* openPrsWithPostedIdsSteps(owner: string, repo: string, fetch: GhApiFetcher, left?: LeftToPerson,
  prefetch?: (rows: RestPullRow[]) => void): Steps<OpenPrList> {
  const checkRuns = new Map<string, unknown>();
  const combined = new Map<string, unknown>();
  const prs = yield* fetchOpenPrsRestSteps(owner, repo, (args, onRateLimit) => {
    const remember = (response: unknown) => {
      rememberCheckRunPages(checkRuns, args, response);
      if (args[1]?.endsWith("/status")) combined.set(args[1], response);
      return response;
    };
    const response = fetch(args, onRateLimit);
    return response instanceof Promise ? response.then(remember) : remember(response);
  }, left, prefetch);
  for (const pr of prs) {
    if (pr.statusCheckRollup) {
      attachPostedGateIds(pr.statusCheckRollup, checkRuns.get(checkRunsRestArgs(owner, repo, pr.headRefOid)[1]));
      attachReviewStatusId(pr.statusCheckRollup, combined.get(`repos/${owner}/${repo}/commits/${pr.headRefOid}/status`));
    }
  }
  return prs;
}

/** W1-T14035: the live `remudero-review` status's GitHub id, so an owner proof off the head's history binds to that
 *  one post, not another with equal text. Absent when GitHub gave none. */
export function attachReviewStatusId<T extends object>(rollup: T[], response: unknown): void {
  const statuses = (response as { statuses?: unknown } | undefined)?.statuses;
  const status = Array.isArray(statuses) ? statuses.find((candidate) => candidate?.context === REVIEW_CTX) : undefined;
  const entry = rollup.find((c) => (c as { context?: string }).context === REVIEW_CTX) as (T & RollupCheck) | undefined;
  if (entry === undefined) return;
  // The single-PR reader supplies a second combined response. An incompatible post invalidates the rollup's proof.
  if (!status || (status.description || undefined) !== entry.description || (status.created_at || undefined) !== entry.startedAt ||
      (typeof status.state === "string" ? status.state.toUpperCase() : undefined) !== entry.state) {
    entry.statusId = null;
  } else if (validReviewStatusId(status.id)) entry.statusId = status.id;
}

function validReviewStatusId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

/** Only the failing log's explicit `Run 'npm run <name>' and commit the result.` qualifies; other failures stay
 * outside deterministic repair (rationale (5a)). */
export function remedyGeneratorNamedInLog(logTail: string): string | undefined {
  const m = /Run 'npm run ([\w:@./-]+)' and commit the result\.?/.exec(logTail ?? "");
  return m ? m[1] : undefined;
}

/** W1-T2733: BACKSTOP on distinct off-tail remedies; {@link allCiFailuresAreGeneratorFixable} needs one per check. */
export const MAX_RETAINED_REMEDY_LINES = 5;

/** W1-T2733: marks lines not from the tail; present only when retained, else the log is byte-identical. */
export const RETAINED_REMEDY_HEADER = "--- generator remedy line(s) retained from earlier in this job (W1-T2733) ---";

/** W1-T3387: the semantic reviewer's hard cap for a PR with no task id (and so no declared `budget_usd`). */
export const UNTASKED_REVIEW_BUDGET_USD = 15;

/** W1-T3084/#4461: require merge plus positive implementation evidence, like sweep.ts's destructive consumers.
 * false/unknown cannot credit a filing. */
export function creditIsReconcilable(c: { merged?: boolean; creditIsImplementation?: boolean; creditHasBuildDiff?: boolean; creditHasOtherBuildMerge?: boolean }): boolean {
  return c.merged === true && (c.creditIsImplementation === true || c.creditHasBuildDiff === true || c.creditHasOtherBuildMerge === true);
}

/** W1-T2304: pure BoardItem mapping; {@link defaultBoardReviewItems} reads. Missing inputs fail OPEN (zero, no
 * escalation, not self-produced W1-T2465), so uncertainty never hides real findings.
 * Why: docs/forensics/tick-read-worker.md#boarditemescalationinfo */
export interface BoardItemEscalationInfo {
  title?: string;
  issueUrl?: string;
  unverified?: true;
  /** W1-T2466: `StatusProjection.escalationOpenedAt`, when it became needs-human; threaded like title/issueUrl. */
  openedAt?: string;
}

/** W1-T2465: matches board-review.ts's stale/escalation origins and inbox.ts's deriveLegacyReferent; duplicated
 *  to avoid an import cycle. */
const BOARD_REVIEW_PROPOSAL_ORIGIN_PATTERN = /^board-review:(?:stale|escalation):.+$/;

export function boardItemsFromOpenPrs(
  prs: readonly OpenPrRest[],
  now: Date,
  escalationsByPrNumber: ReadonlyMap<number, BoardItemEscalationInfo> = new Map(),
  originByPrNumber: ReadonlyMap<number, string> = new Map(),
): BoardItem[] {
  return prs.map((pr) => {
    const openedMs = pr.createdAt ? Date.parse(pr.createdAt) : Number.NaN;
    const ageHours = Number.isNaN(openedMs) ? 0 : Math.max(0, (now.getTime() - openedMs) / 3_600_000);
    const red = (pr.statusCheckRollup ?? []).filter((e) => e.conclusion === "FAILURE" || e.conclusion === "TIMED_OUT").length;
    const escalation = escalationsByPrNumber.get(pr.number);
    const originatesFromProposalId = originByPrNumber.get(pr.number);
    return {
      id: `#${pr.number}`,
      isDraft: pr.isDraft === true,
      status: "open" as const,
      ageHours,
      redCheckCount: red,
      unhandledEscalations: escalation ? 1 : 0,
      ...(escalation?.title !== undefined ? { escalationTitle: escalation.title } : {}),
      ...(escalation?.issueUrl !== undefined ? { escalationIssueUrl: escalation.issueUrl } : {}),
      ...(escalation?.unverified ? { escalationUnverified: true as const } : {}),
      ...(escalation?.openedAt !== undefined ? { escalationOpenedAt: escalation.openedAt } : {}),
      ...(originatesFromProposalId !== undefined ? { originatesFromProposalId } : {}),
    };
  });
}

/** Injectable read bundle for {@link defaultBoardReviewItems}, like {@link PlanLifecycleCountsIo}. */
export interface BoardReviewItemsIo {
  fetchOpenPrs?: (owner: string, repo: string) => OpenPrRest[];
  resolveOwnerRepo?: () => { owner: string; repo: string };
  loadPlan?: (path: string) => Plan;
  projectPlan?: (plan: Plan, deps: DeriveDeps, cachePath?: string) => Map<string, StatusProjection>;
  now?: () => Date;
}

/** The synchronous open-PR read {@link defaultBoardReviewItems} defaults to. */
export const syncBoardReviewOpenPrs = (o: string, r: string): OpenPrRest[] => fetchOpenPrsRest(o, r, ghJson);

/** W1-T5481: daemon-prefetched board read reusing REST rollups. Never throws: outages yield no items/fire:false. */
export function defaultBoardReviewItems(config: Config, io: BoardReviewItemsIo = {}): BoardItem[] {
  try {
    const { owner, repo } = (io.resolveOwnerRepo ?? resolveOwnerRepo)();
    const prs = (io.fetchOpenPrs ?? syncBoardReviewOpenPrs)(owner, repo);
    let escalations = new Map<number, BoardItemEscalationInfo>();
    let originByPrNumber = new Map<number, string>();
    try {
      const plan = (io.loadPlan ?? loadPlan)(join(repoRoot, "plan", "tasks.yaml"));
      const proj = (io.projectPlan ?? projectPlan)(
        plan,
        { ledgerPath: ledgerPathFor(config), github: buildBatchedGithub(owner, repo) },
        join(config.root, "state", "status.json"),
      );
      // W1-T2453/W1-T2466: reuse projected escalation title/URL/verification/openedAt; no second read.
      escalations = new Map(
        [...proj.values()]
          .filter((p) => p.needsHuman && p.prNumber !== undefined)
          .map((p) => [
            p.prNumber!,
            {
              title: p.escalationTitle,
              issueUrl: p.escalationIssueUrl,
              unverified: p.escalationUnverified,
              openedAt: p.escalationOpenedAt,
            },
          ] as const),
      );
      // W1-T2465: join taskId to the same plan; missing index/task means not-self-produced, never throw.
      originByPrNumber = new Map(
        [...proj.values()]
          .filter((p) => p.prNumber !== undefined)
          .map((p) => [p.prNumber!, plan.byId?.get(p.taskId)?.origin] as const)
          .filter((entry): entry is [number, string] => BOARD_REVIEW_PROPOSAL_ORIGIN_PATTERN.test(entry[1] ?? "")),
      );
    } catch {
      // Escalation/origin failures keep the open-PR list (qualified 2026-08-26).
    }
    return boardItemsFromOpenPrs(prs, io.now?.() ?? systemClock.date(), escalations, originByPrNumber);
  } catch {
    // No items means fire:false for one minIntervalMinutes; check supplies board_review.skipped's reason.
    return [];
  }
}

export interface TickReadOptions {
  owner: string;
  repo: string;
  config: Config;
  ledgerPath: string;
  checkoutRoot: string;
  /** W1-T12555: the main thread's budget state, so the worker's reads take their share of it. */
  githubInstallationBudget?: InstallationBudgetThreadInput;
}

/** W1-T15341: when the open-PR list read began: read start plus the preceding stage. Undefined if either is unknown,
 *  so a skipped list read never gets the generation's time. */
export function openPrListReadStart(readStartedAtMs: number | undefined, stages: Record<string, number> | undefined): number | undefined {
  const before = stages?.before_open_pr_list;
  return readStartedAtMs === undefined || before === undefined ? undefined : readStartedAtMs + before;
}

export function createTickReadProducer(options: TickReadOptions, io: {
  fetch?: GhApiFetcher;
  github?: GitHub;
  issues?: IssueGateway;
  changedFilesFetch?: (prNumber: string) => Promise<string[] | undefined>;
  commitTrailerIndex?: CommitTrailerIndexReader;
  evidenceRootFor?: (owner: string, repo: string) => string | undefined;
  viewsDeps?: Parameters<typeof buildOpenPrViewsAsync>[3];
  /** W1-T6591: the open-PR reads' async transport; absent, `fetch` or `ghJsonAsync` answers them. */
  fetchAsync?: GhApiFetcher;
  pacer?: GhCallPacer;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T14809: the head-read gate's seams; absent, the real `git ls-remote`, clock and policy answer. */
  headReads?: HeadReadSweepIo;
} = {}) {
  const { owner, repo, config, ledgerPath, checkoutRoot } = options;
  const log = io.log ?? (() => {});
  const ciGateSource = { repository: `${owner}/${repo}`, checkoutRoot, isSelf: resolve(checkoutRoot) === resolve(repoRoot) };
  const pacer = io.pacer ?? createGhCallPacer();
  const nextDistanceProbe = createDistanceProbeSequence();
  const snapshotCache = createBoardSnapshotCache(config.root, owner, repo, { log });
  const fileOptions = { log, ...(io.changedFilesFetch ? { fetch: io.changedFilesFetch } : {}) };
  const files = createChangedFilesCache(config.root, owner, repo, fileOptions);
  let openFiles = files;
  const filingFiles = loadPlanFilingFileCache(join(config.root, "state"));
  const stageReuse = createOpenPrStageReuse();
  // W1-T10334: this producer outlives its generations, so each PR writes a row only when its head or source changes.
  const recordedPlanFilings = new Map<number, string>();
  const onPlanFilingClassification = ({ prNumber, headSha, source }: PlanFilingClassificationEvent) => {
    if (recordedPlanFilings.get(prNumber) === `${headSha} ${source}`) return;
    recordedPlanFilings.set(prNumber, `${headSha} ${source}`);
    log("sweep.plan_filing_classified", { pr_number: prNumber, head_sha: headSha, classification_source: source });
  };
  const headReadSweeper = createHeadReadSweeper();
  const headReadGate = headReadSweeper.gate;
  if (filingFiles.unreadable !== undefined) log("plan_filing_files.store_unreadable", { reason: filingFiles.unreadable });
  let reads = new Map<string, unknown>();
  let generationClock = 0;
  const closedAt = new Map<number, string>();
  let closedRows: ReadonlyArray<{ number: number; url: string; state: string; headRefOid?: string; authorLogin?: string; headRefName?: string; body?: string }> = [];
  const readKey = (args: string[]) => {
    const endpoint = args.find((arg) => arg.startsWith(`repos/${owner}/${repo}/`));
    let key = args.join("\0");
    if (endpoint?.includes("/pulls?") && endpoint.includes("state=open")) {
      const url = new URL(endpoint, "https://api.github.com/");
      if (!url.searchParams.has("page")) url.searchParams.set("page", "1");
      url.searchParams.sort();
      key = url.pathname + url.search;
      if (url.searchParams.get("page") === "1") {
        url.searchParams.delete("sort");
        url.searchParams.delete("direction");
        const shared = url.pathname + url.search;
        const held = reads.get(shared);
        // A short first page holds the same PRs in either order. Full pages must stay in their own order.
        if (!Array.isArray(held) || held.length < OPEN_PRS_PAGE_SIZE) key = shared;
      }
    }
    return { endpoint, key };
  };
  const remember = (endpoint: string | undefined, key: string, answer: unknown) => {
    reads.set(key, answer);
    if (endpoint?.includes("state=closed") && Array.isArray(answer)) { // W1-T5318: GitHub's own terminal times
      for (const pr of answer as Array<{ number?: unknown; merged_at?: unknown; closed_at?: unknown }>) {
        const at = pr.merged_at ?? pr.closed_at;
        if (typeof pr.number === "number" && typeof at === "string") closedAt.set(pr.number, at);
      }
    }
    return answer;
  };
  const fetch: GhApiFetcher = (args, budget) => {
    const { endpoint, key } = readKey(args);
    return reads.has(key) ? reads.get(key) : remember(endpoint, key, (io.fetch ?? ghJson)(args, budget));
  };
  const fetchAsync: GhApiFetcher = async (args, budget) => {
    const { endpoint, key } = readKey(args);
    if (reads.has(key)) return reads.get(key);
    const read: GhApiFetcher = io.fetchAsync ?? io.fetch ?? ((a, b) => ghJsonAsync(a, undefined, b));
    return remember(endpoint, key, await read(args, budget));
  };
  const github = io.github ?? buildBatchedGithub(owner, repo, {
    log, pacer, snapshotCache: {
      ...snapshotCache,
      closedSeed: () => { const seed = snapshotCache.closedSeed(); if (seed) closedRows = [...seed.values()]; return seed; },
      commitClosed: (rows) => { closedRows = rows; return snapshotCache.commitClosed(rows); },
      commitOpen: (rows) => snapshotCache.commitOpen?.(rows, systemClock.now()) ?? false,
    }, changedFilesCache: {
      lookup: (url, state, headRefOid) => (state === "MERGED" || state === "CLOSED" ? files : openFiles).lookup(url, state, headRefOid),
      evidence: (url, state, headRefOid) => (state === "MERGED" || state === "CLOSED" ? files : openFiles).evidence!(url, state, headRefOid),
      settle: async () => { await files.settle(); await openFiles.settle(); },
    },
    // Logical clock expires both halves once per generation; persisted snapshots keep real time.
    now: () => generationClock, ttlMs: 1, mergedTtlMs: 1,
    // Generation-memoised JSON fetch; changed-files cache answers the gateway's --jq read before exec.
    exec: (args) => JSON.stringify(fetch(args)),
    commitTrailerIndex: io.commitTrailerIndex ?? buildCommitTrailerIndex({ slug: `${owner}/${repo}`, cwd: checkoutRoot }),
  });
  return async (request: { plan: Plan; previousProjection?: Array<[string, StatusProjection]>; purpose?: DispatchReadPurpose }) => {
    const { plan, purpose } = request;
    // W1-T14883: contiguous laps on one clock, so the stages sum to the read's own elapsed time.
    const readStageMs: Record<string, number> = {};
    let lapAt = systemClock.now();
    const lap = (stage: string) => { const at = systemClock.now(); readStageMs[stage] = at - lapAt; lapAt = at; };
    reads = new Map();
    openFiles = createChangedFilesCache(config.root, owner, repo, fileOptions);
    generationClock++;
    github.resetFailureFlags?.();
    let openPrRows: OpenPrRest[] | undefined;
    let openPrListState: { openPrRowsWhole?: true; openPrRowsCutOff?: OpenPrListCutOff } = {};
    let openPrError: string | undefined;
    if (purpose === undefined) {
      await headReadSweeper.begin(config.root, checkoutRoot, io.headReads);
      // W1-T15341: the list read starts where this stage ends; openPrListReadStart dates it from here.
      lap("before_open_pr_list");
      try {
        const list = await fetchTickOpenPrs(owner, repo, fetchAsync, pacer, headReadGate, leftToPersonRecorder(ledgerPath, "listing"));
        openPrRows = list;
        openPrListState = list.cutOff === undefined ? { openPrRowsWhole: true } : { openPrRowsCutOff: list.cutOff };
      }
      catch (error) {
        openPrError = String(error);
        log("read_plane.open_failed", { reason: openPrError });
      }
      recordHeadReadCounts(dirname(ledgerPath), withHeadsInView(headReadGate.takeCounts(), openPrRows));
    }
    lap("open_pr_reads");
    let prior = request.previousProjection;
    if (!prior) {
      const stored = readFileIfExists(join(config.root, "state", "status.json"));
      if (stored) {
        try {
          const parsed = JSON.parse(stored) as { tasks?: Record<string, StatusProjection> };
          if (parsed.tasks && typeof parsed.tasks === "object") prior = Object.entries(parsed.tasks);
        } catch (error) { log("read_plane.previous_unreadable", { reason: String(error) }); }
      }
    }
    const previous = new Map(prior);
    const creditBefore = loadCreditStore(defaultCreditStorePath(ledgerPath));
    let credits = creditBefore;
    const creditIo: Pick<DeriveDeps, "readCreditStore" | "writeCreditStore" | "creditOverridePath"> = {
      readCreditStore: () => credits,
      writeCreditStore: (store) => { credits = store; },
      // W1-T14302: the target checkout's own plan holds the override rows; config.root/plan does not exist on the fleet.
      creditOverridePath: planCreditOverridePath(checkoutRoot),
    };
    lap("prior_reads");
    let openBranches: PrRef[] | undefined;
    // W1-T14644: the settled derivation's phases, the last one written, ride the facts to the selection timing row.
    let projectionPhases: ProjectPlanPhases | undefined;
    const derive = () => projectPlan(plan, {
      ledgerPath, github, skipUncreditedBuildWarning: true, ...creditIo,
      previousProjection: (id) => previous.get(id),
      observeOpenPrCount: (rows) => { openBranches = rows ? [...rows] : undefined; },
      observePhases: (phases) => { projectionPhases = phases; },
    });
    let projection = derive();
    lap("projection_warm");
    await files.settle();
    await openFiles.settle();
    lap("projection_file_settle");
    // Warm-up credit precedes its file evidence; only the settled derivation may publish it.
    credits = creditBefore;
    projection = derive();
    lap("projection_settled");
    const changedCredits = () => Object.entries(credits)
      .filter(([id, value]) => JSON.stringify(value) !== JSON.stringify(creditBefore[id]))
      .map(([id, after]) => ({ id, before: creditBefore[id], after }));
    // The dispatch-only projection must not consume review cohorts, head reads or stage reuse.
    if (purpose !== undefined) {
      return { plan, projection: [...projection], openBranches, openPrRows, ...openPrListState, openPrError, projectionPhases, readStageMs,
        openPrViews: [], creditUpdates: purpose === "lane-refill" ? changedCredits() : [], creditCandidates: [], escalationCandidates: [], boardItems: [],
        staleGateWorkflowsByPr: new Map<number, readonly string[]>(), behindMainByPr: new Map<number, number>(),
        baseChangedFilesByPr: new Map<number, BaseChangedFiles>(), mergedFixPrNumbers: [] as number[],
        postFixCiFailuresByPr: new Map<number, CiFailure[] | undefined>(), closedPrs: [], escalationIntake: undefined };
    }
    const openPrViews = openPrRows ? await buildOpenPrViewsAsync(owner, repo, ledgerPath, {
      ciGateSource, log, onPlanFilingClassification, ...io.viewsDeps, fetchAsync, pacer, planFilingFileCache: filingFiles, openPrRows, stageReuse,
      heldPlan: () => plan, isMerged: (task) => projection.get(task.id)?.merged ?? false,
    }) : [];
    if (openPrRows) {
      filingFiles.retain(owner, repo, openPrRows.map((pr) => pr.number));
      const saved = filingFiles.save();
      if (!saved.ok) log("plan_filing_files.store_save_failed", { reason: saved.reason });
    }
    lap("open_pr_views");
    const evidenceRootFor = io.evidenceRootFor ?? (() => checkoutRoot);
    const credit = () => buildCreditCandidates(owner, repo, plan, ledgerPath, log, github, evidenceRootFor, readLedgerLines, creditIo);
    const beforeCreditRead = credits;
    credit();
    lap("credit_warm");
    await files.settle();
    await openFiles.settle();
    lap("credit_file_settle");
    credits = beforeCreditRead;
    const creditCandidates = credit();
    lap("credit_settled");
    let escalationIntake: EscalationIntake | undefined;
    const escalationCandidates = await buildEscalationReconcileCandidatesAsync(owner, repo, plan, ledgerPath, log, {
      github, issues: io.issues, evidenceRootFor, creditIo, opsStateDir: join(config.root, "state"),
      onIntake: (intake) => { escalationIntake = intake; },
      openPrRows, read: fetchAsync,
    });
    lap("escalation_reads");
    const boardItems = openPrRows ? defaultBoardReviewItems(config, {
      resolveOwnerRepo: () => ({ owner, repo }), fetchOpenPrs: () => openPrRows,
      loadPlan: () => plan, projectPlan: () => projection,
    }) : [];
    const staleGateWorkflowsByPr = buildStaleGateWorkflowsByPr(owner, repo, openPrViews);
    lap("board_and_gate_views");
    const baseChangedFilesByPr = new Map<number, BaseChangedFiles>();
    const behindMainByPr = await buildBehindMainByPrAsync(owner, repo, openPrViews, fetchAsync, nextDistanceProbe(), baseChangedFilesByPr);
    lap("behind_main_probes");
    const mergedFixPrNumbers = [...new Set(DEFAULT_FIX_CLASSES.map((entry) => entry.fixPrNumber))]
      .filter((number) => github.prByRef(number)?.state === "MERGED");
    const rawByNumber = new Map(openPrRows?.map((pr) => [pr.number, pr]));
    const postFixCiFailuresByPr = new Map<number, CiFailure[] | undefined>();
    for (const pr of openPrViews) {
      const raw = rawByNumber.get(pr.prNumber);
      const syncRead = io.viewsDeps?.fetchCiFailureEvidence;
      postFixCiFailuresByPr.set(pr.prNumber, pr.checksState === "pending" && raw && !raw.rollupUnreadable
        ? (syncRead ? syncRead(owner, repo, raw.statusCheckRollup)
          : await (io.viewsDeps?.fetchCiFailureEvidenceAsync ?? fetchCiFailuresAsync)(owner, repo, raw.statusCheckRollup))
        : pr.ciFailures);
    }
    lap("ci_failure_reads");
    const creditUpdates = changedCredits();
    const closedPrs: ClosedPrFact[] = closedPrFacts(closedRows, closedAt, new Set(openPrRows?.map((pr) => pr.number)));
    lap("assembly");
    return { plan, projection: [...projection], openBranches, openPrRows, ...openPrListState, openPrViews, openPrError, creditUpdates,
      creditCandidates, escalationCandidates, escalationIntake, boardItems,
      staleGateWorkflowsByPr, behindMainByPr, baseChangedFilesByPr, mergedFixPrNumbers, postFixCiFailuresByPr, closedPrs, projectionPhases,
      readStageMs };
  };
}

// W1-T2888: LiveInflightRun/liveInflightRuns live in report-commands.ts; imported/re-exported below.

/** W1-T1212/#2477: explicit stale-gate context→workflow map; unmapped names yield no signal (design vi: never
 * broaden). remudero-review is a commit status, excluded by checksStateFromRollup too. */
const STALE_GATE_WORKFLOW_FILE: Readonly<Record<string, string>> = {
  "ci-gate": ".github/workflows/ci-gate.yml",
};

/** W1-T1212 (design i): contents-API blob SHA; any failure means unknown, never stale evidence or an abort. */
function blobShaAtRef(owner: string, repo: string, path: string, ref: string): string | undefined {
  try {
    const out = ghExec(["api", `repos/${owner}/${repo}/contents/${path}`, "-f", `ref=${ref}`, "--jq", ".sha"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const sha = out.trim();
    return sha.length > 0 ? sha : undefined;
  } catch {
    // Every failure above is no stale-gate evidence, never an absent blob: the lane adds none.
    return undefined;
  }
}

/** W1-T1212 (design i): compare failed workflows at pull/<n>/merge (frozen at synchronize) with main; unmapped
 * or unreadable fails toward not stale. */
function staleGateFailureNames(owner: string, repo: string, pr: OpenPrView): string[] {
  const out: string[] = [];
  for (const failure of pr.ciFailures ?? []) {
    const path = STALE_GATE_WORKFLOW_FILE[failure.name];
    if (!path) continue;
    const prSha = blobShaAtRef(owner, repo, path, `pull/${pr.prNumber}/merge`);
    const mainSha = blobShaAtRef(owner, repo, path, "main");
    if (prSha !== undefined && mainSha !== undefined && prSha !== mainSha) out.push(failure.name);
  }
  return out;
}

/** W1-T1212: {@link SweepDeps.staleGateWorkflowsByPr} wiring; only red PRs with stale-gate names cost reads. */
export function buildStaleGateWorkflowsByPr(
  owner: string,
  repo: string,
  openPrs: readonly OpenPrView[],
): Map<number, readonly string[]> {
  const out = new Map<number, string[]>();
  for (const pr of openPrs) {
    if (pr.checksState !== "red") continue;
    const names = staleGateFailureNames(owner, repo, pr);
    if (names.length > 0) out.set(pr.prNumber, names);
  }
  return out;
}

/** PRIMARY CONTROL: three serial graph reads per five-minute rotation cover eligible PRs. Ignore mergeable_state:
 * open-prs-rest.ts maps behind→clean, and GitHub's clean can contradict compare's distance. */
export const DISTANCE_REFRESH_PROBE_LIMIT = 3;

export const DISTANCE_REFRESH_ROTATION_MS = 5 * 60_000;

/** Advances once per producer pass so wall-clock cadence cannot repeat a slice; each scheduler starts oldest. */
export function createDistanceProbeSequence(): () => number {
  let window = 0;
  return () => window++ * DISTANCE_REFRESH_ROTATION_MS;
}

/** W1-T3277: stable activity order plus rotating offset prevents starvation; drafts/conflicts can't update-branch. */
export function distanceRefreshProbeTargets(
  openPrs: readonly OpenPrView[],
  nowMs: number = systemClock.now(),
): OpenPrView[] {
  const eligible = openPrs
    .filter((pr) => pr.isDraft !== true && pr.mergeState !== "dirty" && pr.mergeable !== false)
    .slice()
    .sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt) || a.prNumber - b.prNumber);
  if (eligible.length <= DISTANCE_REFRESH_PROBE_LIMIT) return eligible;
  const window = Math.floor(nowMs / DISTANCE_REFRESH_ROTATION_MS);
  const start = (window * DISTANCE_REFRESH_PROBE_LIMIT) % eligible.length;
  return Array.from(
    { length: DISTANCE_REFRESH_PROBE_LIMIT },
    (_, index) => eligible[(start + index) % eligible.length]!,
  );
}

/** W1-T3277: sweep.ts receives measured compare distances, never mergeable_state's labels. */
/** GitHub's compare endpoint lists at most this many files; a list this long may be cut short. */
const BASE_COMPARE_FILES_CAP = 300;

export function buildBehindMainByPr(
  owner: string, repo: string, openPrs: readonly OpenPrView[], fetch: GhApiFetcher = ghJson,
  nowMs: number = systemClock.now(), baseChangedFilesOut?: Map<number, BaseChangedFiles>, mainSha?: string,
): Map<number, number> {
  return runStepsSync(behindMainByPrSteps(owner, repo, openPrs, fetch, nowMs, baseChangedFilesOut, mainSha));
}

export function buildBehindMainByPrAsync(
  owner: string, repo: string, openPrs: readonly OpenPrView[],
  fetch: GhApiFetcher = (args, budget) => ghJsonAsync(args, undefined, budget),
  nowMs: number = systemClock.now(), baseChangedFilesOut?: Map<number, BaseChangedFiles>, mainSha?: string,
): Promise<Map<number, number>> {
  return runStepsAsync(behindMainByPrSteps(owner, repo, openPrs, fetch, nowMs, baseChangedFilesOut, mainSha));
}

function* behindMainByPrSteps(
  owner: string,
  repo: string,
  openPrs: readonly OpenPrView[],
  fetch: GhApiFetcher,
  nowMs: number = systemClock.now(),
  baseChangedFilesOut?: Map<number, BaseChangedFiles>,
  /** W1-T15803: the main tip the caller's own pass read; absent, each head is compared against the `main` ref. */
  mainSha?: string,
): Steps<Map<number, number>> {
  const out = new Map<number, number>();
  const against = mainSha ?? "main";
  for (const pr of distanceRefreshProbeTargets(openPrs, nowMs)) {
    try {
      const compare = (yield* step(() => fetch(["api", `repos/${owner}/${repo}/compare/${pr.headSha}...${against}`]))) as {
        ahead_by?: unknown;
        files?: unknown;
      };
      if (typeof compare?.ahead_by === "number" && Number.isFinite(compare.ahead_by)) {
        out.set(pr.prNumber, compare.ahead_by);
        // W1-T5696: the same response's files[] is the base-side change list (capped at 300); none recorded reads as unknown.
        if (baseChangedFilesOut !== undefined && Array.isArray(compare.files)) {
          const files = compare.files.flatMap((f) =>
            typeof (f as { filename?: unknown } | null)?.filename === "string" ? [(f as { filename: string }).filename] : [],
          );
          baseChangedFilesOut.set(pr.prNumber, { files, truncated: compare.files.length >= BASE_COMPARE_FILES_CAP });
        }
      }
    } catch {
      // Best-effort distance: an unreadable compare omits this PR from the distance rung.
    }
  }
  return out;
}

// W1-T77/P22: real gh/ledger wiring for sweep.ts's idempotent core; daemon's buildSweepHook shares runSweep.

/** One rollup check entry as `gh pr list --json statusCheckRollup` returns it. */
export interface RollupCheck {
  /** The actual refusing gate posted by a bundled check, preserved from REST output.title. */
  title?: string;
  /** Exact REST identity and posted constituent outcome; absent on unreadable/GraphQL-only rows. */
  headSha?: string;
  outputSummary?: string;
  checkRunId?: number;
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  /** The check's GitHub Actions job URL, when GitHub has not rewritten it to a check-run URL. */
  detailsUrl?: string;
  /** Checks API posts retain `job:<id>` here when GitHub rewrites their details URL. */
  externalId?: string;
  /** When this attempt started; feeds {@link dedupeRollupByLatestAttempt} (W1-T457, see {@link RollupCheckEntry}). */
  startedAt?: string;
  /** Terminal completion time; `fetchCiFailures` keeps it only for the newest deduped failure (W1-T3422). */
  completedAt?: string;
  /** A status context's own description, verbatim from REST (`securityMergePolicyRefusal` reads it). */
  description?: string;
  /** GitHub's `remudero-review` status id. Null records a disagreement between the rollup and the next combined read. */
  statusId?: number | null;
}

export interface RawOpenPr {
  number: number;
  url: string;
  headRefName: string;
  headRefOid: string;
  updatedAt: string;
  body: string;
  autoMergeRequest: unknown;
  contributionOrigin?: OpenPrRest["contributionOrigin"];
  statusCheckRollup?: RollupCheck[];
  /** W1-T521: the rollup read failed (lib/open-prs-rest.ts), distinct from an observed empty rollup. */
  rollupUnreadable?: true;
  /** W1-T528: GitHub's `draft`, carried by `mapRestPr` (lib/open-prs-rest.ts). */
  isDraft?: boolean;
  /** W1-T1201: feeds deriveDisposition's age clamp; undefined (no created_at) fails toward unclamped. */
  createdAt?: string;
  authorLogin?: string;
}

export const REVIEW_CTX = "remudero-review";

/** `remudero-review` rollup entry to reviewState. W1-T17032: `error` is no verdict (replaceOwnPending writes it
 *  over a run's claim), so the head reads as not judged. */
export function reviewStateFromRollup(rollup: RollupCheck[] | undefined): OpenPrView["reviewState"] {
  const r = (rollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX);
  if (!r) return "none";
  const s = (r.state ?? r.conclusion ?? r.status ?? "").toUpperCase();
  if (s === "SUCCESS") return "success";
  if (s === "FAILURE") return "failure";
  if (s === "ERROR") return "none";
  return "pending";
}

/** W1-T2299: review startedAt supplies reviewVerdictPostedAt; missing/undateable fails toward not superseded. */
export function reviewVerdictPostedAtFromRollup(rollup: RollupCheck[] | undefined): string | undefined {
  const r = (rollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX);
  return r?.startedAt;
}

/** W1-T14035: the claim shapes postReviewPending posts, each opening with its writer. A hold can quote another run's
 *  "owned by run <id>)", so only a claim shape names its writer; other pending posts need the status history. */
const REVIEW_CLAIM_SHAPE = /^(?:remudero-review: review in progress|pending) \(owned by run ([^\s)]+)\)/;

/** W1-T14035: the run whose claim the live `remudero-review` status is, read off the claim's opening; absent for a hold. */
export function reviewStatusRunIdFromRollup(rollup: RollupCheck[] | undefined): string | undefined {
  const r = (rollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX);
  return REVIEW_CLAIM_SHAPE.exec(r?.description ?? "")?.[1];
}

/** W1-T14035: the redaction a reviewer deployed before every pending post named its run gave an ops hold: one text for every run. */
const LEGACY_OPS_HOLD = /^remudero-review: pending — detailed evidence retained on host(?: \[review code [0-9a-f]+\])?$/;

/** W1-T14035: heads whose status history one pass reads, so legacy holds on many heads cannot flood GitHub. */
const REVIEW_STATUS_HISTORY_READ_CAP = 20;

/** W1-T14035: one `remudero-review` entry of the head's status history, newest first, as GitHub lists it. */
export interface ReviewStatusHistoryEntry { id?: number; state?: string; description?: string }

/** W1-T14035: the head's `remudero-review` statuses, newest first by GitHub's order; undefined if unreadable. */
export function reviewStatusHistoryFromRest(rows: unknown): ReviewStatusHistoryEntry[] | undefined {
  if (!Array.isArray(rows) || rows.some((row) => typeof row !== "object" || row === null)) return undefined;
  return (rows as Array<Record<string, unknown>>).filter((row) => row.context === REVIEW_CTX).map((row) => ({
    id: validReviewStatusId(row.id) ? row.id : undefined,
    state: typeof row.state === "string" ? row.state : undefined,
    description: typeof row.description === "string" ? row.description : undefined,
  }));
}

/** W1-T14035: the run that published a live pending `remudero-review` status. A claim names its writer by its opening.
 *  A hold may not (older ones name none, any can quote another run, identical text can come from a newer run), and
 *  GitHub and host clocks differ, so a hold is run R only when: the history's newest post is the live status (same id),
 *  its newest claim is R's, every later post is a pending hold matching R's `review.posted` pending row count since
 *  that claim, no other run has a claim or hold row on this head after R's, a trailing "owned by run" marker names R,
 *  and the remaining text is R's summary or the ops redaction. Otherwise (unread history included) it is unknown,
 *  and an unknown run waits. */
export function reviewPendingStatusRunId(
  rollup: RollupCheck[] | undefined,
  history: ReadonlyArray<ReviewStatusHistoryEntry> | undefined,
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskKey: string,
  prUrl: string,
  headSha: string,
): string | undefined {
  const live = (rollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX);
  const description = live?.description;
  const claimant = reviewStatusRunIdFromRollup(rollup);
  if (live?.statusId === null || (history !== undefined && history[0]?.id !== live?.statusId)) return undefined;
  if (claimant !== undefined) return claimant;
  // The history's newest post must BE the live status, by GitHub's id: equal text from another post proves nothing.
  if (!description || history === undefined || live?.statusId === undefined || history[0]?.id !== live.statusId ||
    history[0]?.description !== description) return undefined;
  const claimAt = history.findIndex((entry) => REVIEW_CLAIM_SHAPE.test(entry.description ?? ""));
  const run = claimAt > 0 ? REVIEW_CLAIM_SHAPE.exec(history[claimAt]!.description!)?.[1] : undefined;
  if (run === undefined || history.slice(0, claimAt).some((entry) => entry.state !== "pending")) return undefined;
  let claimed = false;
  let holds: Array<Record<string, unknown>> = [];
  for (const line of ledger) {
    if (line.head_sha !== headSha || !reviewRowNamesPr(line, taskKey, prUrl)) continue;
    const hold = line.step === "review.posted" && line.state === "pending";
    if (line.step !== "review.pending_posted" && !hold) continue;
    if (line.run_id !== run) { if (claimed) return undefined; continue; }
    if (hold) holds.push(line);
    else { claimed = true; holds = []; }
  }
  const trailing = / \(owned by run ([^\s)]+)\)$/.exec(description);
  if (trailing !== null && trailing[1] !== run) return undefined;
  const text = trailing === null ? description : description.slice(0, trailing.index);
  const summary = (holds.at(-1)?.decision_verdict as { summary?: unknown } | undefined)?.summary;
  const wording = LEGACY_OPS_HOLD.test(text) || (typeof summary === "string" && text !== "" &&
    (text === description ? summary.slice(0, 140) === text : summary.startsWith(text)));
  return claimed && holds.length === claimAt && wording ? run : undefined;
}

/** Dedup refusals by task/synthetic key + PR URL + head + body digest. Ignore transient review.post_failed (must
 * retry) and review.posted (the live rollup carries it). */
function reviewPostRefusedFor(
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  prUrl: string,
  headSha: string,
  inputDigest: string,
): boolean {
  return ledger.some(
    (l) =>
      l.step === "review.post_refused" &&
      reviewRowNamesPr(l, taskId, prUrl) &&
      l.head_sha === headSha &&
      l.review_input_digest === inputDigest &&
      // A thrown post (401, timeout) is the bounded retry clock, not a refusal; only the diff-ceiling throw is final (W1-T2753).
      (!isRetryableReviewThrow(l.reason) || isPostReviewDiffCeilingRefusal(l.reason)),
  );
}

const MISSING_REVIEW_METADATA = "head-task-metadata-unavailable";
const REVIEW_METADATA_RECOVERED = "review.task_metadata_recovered";

interface ReviewSetupRefusalState {
  held: ReviewSetupRefusal | undefined;
  withoutMissingMetadata: ReviewSetupRefusal | undefined;
  /** W1-T17691: the runs refused at this input because the task record did not read, whatever reviewer code they ran. */
  missingMetadataRuns: ReadonlySet<unknown>;
  recovery: "untried" | "recorded" | "refused";
}

/** W1-T13193: group setup refusals by reason at the current PR, head, body digest and reviewer code. A genuine
 * pending or terminal post starts a new episode. Refusals from a known healed tree count too. */
function reviewSetupRefusalState(
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  prUrl: string,
  headSha: string,
  inputDigest: string,
  runningReviewerCodeSha: string | null,
): ReviewSetupRefusalState {
  const groups = new Map<string, ReviewSetupRefusal>();
  const healedShas = new Set<string>();
  const missingMetadataRuns = new Set<unknown>();
  const pull = pullRequestOfUrl(prUrl);
  const recoveryRepository = pull === undefined ? undefined : `${pull.owner}/${pull.repo}`.toLowerCase();
  let recovery: ReviewSetupRefusalState["recovery"] = "untried";
  for (const row of ledger) {
    if (row.step === "review.ran_from_healed_tree" && typeof row.healed_sha === "string") healedShas.add(row.healed_sha);
  }
  for (const row of ledger) {
    if ((row.step === "review.pending_posted" || row.step === "review.posted") && reviewRowNamesPr(row, taskId, prUrl)) {
      groups.clear();
      missingMetadataRuns.clear();
      recovery = "untried";
      continue;
    }
    if (row.head_sha !== headSha || row.review_input_digest !== inputDigest) continue;
    if (row.step === REVIEW_METADATA_RECOVERED) {
      // A concurrent observation cannot grant a fresh retry after the first one was refused.
      if (recovery === "untried" && pull !== undefined && row.pr_number === pull.number &&
          row.repository === recoveryRepository && row.task_id === taskId && row.reviewer_code_sha === runningReviewerCodeSha) {
        recovery = "recorded";
      }
      continue;
    }
    if (row.step !== "review.semantic_setup_refused" || row.pr_url !== prUrl || typeof row.reason !== "string") continue;
    if (row.reason === MISSING_REVIEW_METADATA) {
      // W1-T17691: before the code check, since a review run from a fresh tree carries a sha this process does not know.
      missingMetadataRuns.add(row.run_id);
      if (recovery === "recorded") recovery = "refused";
    }
    const codeSha = typeof row.reviewer_code_sha === "string" ? row.reviewer_code_sha : null;
    if (codeSha !== runningReviewerCodeSha && (codeSha === null || !healedShas.has(codeSha))) continue;
    const group = groups.get(row.reason) ?? { reason: row.reason, count: 0, reviewerCodeSha: runningReviewerCodeSha, runningReviewerCodeSha };
    group.count++;
    groups.set(row.reason, group);
  }
  let held: ReviewSetupRefusal | undefined;
  let withoutMissingMetadata: ReviewSetupRefusal | undefined;
  for (const group of groups.values()) {
    if (group.count < REVIEW_INPUT_ADMISSION_BACKSTOP) continue;
    if (held === undefined || group.count > held.count) held = group;
    if (group.reason !== MISSING_REVIEW_METADATA && (withoutMissingMetadata === undefined || group.count > withoutMissingMetadata.count)) {
      withoutMissingMetadata = group;
    }
  }
  return { held, withoutMissingMetadata, missingMetadataRuns, recovery };
}

export function reviewSetupRefusalsFor(
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  prUrl: string,
  headSha: string,
  inputDigest: string,
  runningReviewerCodeSha: string | null,
): ReviewSetupRefusal | undefined {
  return reviewSetupRefusalState(ledger, taskId, prUrl, headSha, inputDigest, runningReviewerCodeSha).held;
}

/** W1-T17691: is the live pending status the hold one of `runs` posted for an unread task record? Wording and writer
 *  decide, never age. */
function isUnreadRecordHold(rollup: RollupCheck[] | undefined, runs: ReadonlySet<unknown>): boolean {
  if (reviewStateFromRollup(rollup) !== "pending") return false;
  const description = (rollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX)?.description ?? "";
  const writer = reviewLiveStatusWriterRun(description);
  return writer !== undefined && runs.has(writer) && isUnreadHoldRefusal(description);
}

async function readReviewMetadataRecovery(
  ledgerPath: string,
  subject: { taskId: string; pr: RawOpenPr; inputDigest: string; reviewerCodeSha: string | null; recorded: boolean },
  repository: { owner: string; repo: string },
  read: typeof readTaskDispatchHold,
  log?: (step: string, fields: Record<string, unknown>) => void,
): Promise<boolean> {
  const { taskId, pr, inputDigest, reviewerCodeSha } = subject;
  const pull = pullRequestOfUrl(pr.url);
  const repositoryKey = `${repository.owner}/${repository.repo}`.toLowerCase();
  if (pull === undefined || pull.number !== pr.number || `${pull.owner}/${pull.repo}`.toLowerCase() !== repositoryKey) return false;
  try {
    const result = await read(taskId, { stateDir: dirname(ledgerPath), repository, headRefName: pr.headRefName });
    if (result.outcome !== "clear") return false;
    if (subject.recorded) return true;
    return appendLedgerWhole(ledgerPath, {
      run_id: `sweep-review-metadata-${systemClock.now()}`, task_id: taskId, lane: "review",
      step: REVIEW_METADATA_RECOVERED, reason: "the named task record is readable and its dispatch hold is clear",
      repository: repositoryKey, pr_number: pr.number, head_sha: pr.headRefOid,
      review_input_digest: inputDigest, reviewer_code_sha: reviewerCodeSha,
    });
  } catch (error) {
    log?.("review.task_metadata_recovery_unavailable", {
      repository: repositoryKey, pr_number: pr.number, head_sha: pr.headRefOid, reason: String(error),
    });
    return false;
  }
}

/** Retry/backoff facts: only completed review.posted judgments matching task/PR/head/body digest count; refusals
 * and identity-less legacy rows cannot block. The orphan scan below has a different scope. */
export interface ReviewInputAttemptFacts {
  attempts: number;
  lastAttemptAt?: string;
}

export function reviewAttemptsForInput(
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskId: string,
  prUrl: string,
  headSha: string,
  inputDigest: string,
): ReviewInputAttemptFacts {
  let attempts = 0;
  let latestTs = -Infinity;
  for (const line of ledger) {
    if (line.step !== "review.posted") continue;
    if (!reviewRowNamesPr(line, taskId, prUrl)) continue;
    if (line.head_sha !== headSha || line.review_input_digest !== inputDigest) continue;
    attempts++;
    const parsed = typeof line.ts === "string" ? Date.parse(line.ts) : NaN;
    if (!Number.isNaN(parsed) && parsed > latestTs) latestTs = parsed;
  }
  const lastAttemptAt = Number.isFinite(latestTs) ? new Date(latestTs).toISOString() : undefined;
  return lastAttemptAt === undefined ? { attempts } : { attempts, lastAttemptAt };
}

/**
 * Keep direct step comparisons: test/ledger-rotation.test.ts scans these for DECISION_RELEVANT_LEDGER_STEPS
 * membership. A typeof guard misled it; it also reads comments, so avoid compared-literal prose.
 * reviewAttemptsForInput separately bounds retries for the current input.
 */
function isReviewPostedStep(step: unknown): boolean {
  return step === "review.posted" || step === "review.post_refused";
}

/** W1-T1015: the head a successful sweep update superseded. Non-success siblings (W1-T5949) are read so rotation
 * keeps their evidence but never suppress: they minted no replacement head. */
function sweepUpdatedHeadsForTask(ledger: ReadonlyArray<Record<string, unknown>>, taskId: string, prUrl?: string): Set<string> {
  const updatedHeads = new Set<string>();
  for (const line of ledger) {
    if (prUrl === undefined ? line.task_id !== taskId : !reviewRowNamesPr(line, taskId, prUrl)) continue;
    if (
      line.step !== "sweep.update_branch.attempted" &&
      line.step !== "sweep.update_branch.updated" &&
      line.step !== "sweep.update_branch.conflict" &&
      line.step !== "sweep.update_branch.error" &&
      line.step !== "sweep.update_branch.head-moved" &&
      line.step !== "sweep.update_branch.up-to-date"
    ) continue;
    if (line.step !== "sweep.update_branch.updated") continue;
    if (typeof line.head_sha !== "string" || line.head_sha.length === 0) continue;
    updatedHeads.add(line.head_sha);
  }
  return updatedHeads;
}

/** Historical-head facts used to distinguish an orphaned review from a first review. */
interface ReviewOrphanFacts {
  /** True iff this PR was reviewed on a head that is no longer the current one. */
  orphanedByPush: boolean;
  /**
   * Distinct reviewable prior heads with an outcome; diagnostic only, not the retry cap. With `diffDigestForHead`,
   * equal digests count ONCE: a base-repair merge leaving the PR diff unchanged is not a retry.
   */
  priorOrphans: number;
  /** Latest ledger timestamp among qualifying historical-head outcomes; diagnostic only, the live backoff clock is
   * {@link reviewAttemptsForInput}. `undefined` without a parseable `ts`; omitted with no prior heads. */
  lastAttemptAt?: string;
}

/**
 * W1-T225: {@link reviewOrphansFor} reads from the held ledger whether a review was posted at another head (never
 * a row with no `head_sha`). Only `orphanedByPush` drives a disposition.
 * Why: docs/forensics/tick-read-worker.md#revieworphansfor
 */
/**
 * Capped-arm warning from decideSweepArm's same two reads, to prevent drift. true: capped, non-plan-only, no
 * override, terminal until new head/override. false: uncapped, overridden, or plan-only (W1-T205).
 * undefined: no recoverable verdict; arming treats absence as armable, so a rotated ledger never escalates.
 */
export function terminalArmRefusal(
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskId: string | undefined,
  headSha: string | undefined,
  prUrl?: string,
): boolean | undefined {
  const facts = postedArmFactsFromLedger(ledger, taskId, headSha, prUrl);
  if (!facts) return undefined;
  if (!facts.capped || facts.planOnly) return false;
  return cappedOverrideFromLedger(ledger, taskId!, headSha!, prUrl) === undefined;
}

export function reviewOrphansFor(
  ledger: ReadonlyArray<Record<string, unknown>>,
  taskId: string | undefined,
  headSha: string,
  diffDigestForHead?: (sha: string) => string | undefined,
  prUrl?: string,
): ReviewOrphanFacts {
  if (!taskId || !headSha) return { orphanedByPush: false, priorOrphans: 0 };
  const sweepUpdatedHeads = sweepUpdatedHeadsForTask(ledger, taskId, prUrl);
  const priorHeads = new Map<string, number>(); // sha -> latest parseable ts (ms since epoch)
  // W1-T5713: a sweep-superseded head is an orphan the reuse rows must see but not a foreign push, so it joins
  // neither `priorHeads` (count) nor `lastAttemptAt` (clock).
  let sweepSuperseded = false;
  for (const l of ledger) {
    if (!isReviewPostedStep(l.step)) continue;
    if (prUrl === undefined ? l.task_id !== taskId : !reviewRowNamesPr(l, taskId, prUrl)) continue;
    const sha = typeof l.head_sha === "string" ? l.head_sha : "";
    if (!sha || sha === headSha) continue; // absent sha, or the CURRENT head — neither is an orphan
    if (sweepUpdatedHeads.has(sha)) { sweepSuperseded = true; continue; } // the sweep itself superseded this reviewed head
    const parsed = typeof l.ts === "string" ? Date.parse(l.ts) : NaN;
    const prior = priorHeads.get(sha);
    if (prior === undefined) {
      priorHeads.set(sha, parsed); // first sighting always registers the sha, even with an unparseable/absent ts
    } else if (!Number.isNaN(parsed) && (Number.isNaN(prior) || parsed > prior)) {
      priorHeads.set(sha, parsed); // a later, parseable ts wins over an earlier missing/older one
    }
  }
  if (priorHeads.size === 0) return { orphanedByPush: sweepSuperseded, priorOrphans: 0 };

  let priorOrphans: number;
  if (diffDigestForHead) {
    const seenDigests = new Set<string>();
    priorOrphans = 0;
    for (const sha of priorHeads.keys()) {
      const digest = diffDigestForHead(sha);
      // An unreadable digest never merges (fail toward counting): keyed on the sha so it cannot collide with a real one.
      const key = digest ?? `unreadable:${sha}`;
      if (!seenDigests.has(key)) {
        seenDigests.add(key);
        priorOrphans++;
      }
    }
  } else {
    priorOrphans = priorHeads.size;
  }

  let latestTs = -Infinity;
  for (const ts of priorHeads.values()) if (!Number.isNaN(ts) && ts > latestTs) latestTs = ts;
  const lastAttemptAt = Number.isFinite(latestTs) ? new Date(latestTs).toISOString() : undefined;

  return lastAttemptAt === undefined
    ? { orphanedByPush: true, priorOrphans }
    : { orphanedByPush: true, priorOrphans, lastAttemptAt };
}

/**
 * W1-T100: {@link fetchCiFailures} names each failing required check with a log tail, the ci-log fix mode's only
 * input. An unreadable log degrades to an empty tail with a {@link CiLogUnavailableCause}, never a throw.
 * `owner`/`repo` pass as `--repo`, never gh's cwd inference. Dedupe ({@link dedupeRollupByLatestAttempt}) and
 * filter ({@link REQUIRED_CHECK_FAIL}) match `checksStateFromRollup` by construction (W1-T457, #1728).
 * Why: docs/forensics/tick-read-worker.md#fetchcifailures
 */
/**
 * Check-run ANNOTATION messages, the fallback source for the log tail. Uses the REST annotations endpoint: on this
 * repo's proxy the job-log reads (`/actions/jobs/<id>/logs`, `gh run view --log-failed`) answer 403 while
 * annotations answer 200. INJECTABLE, appended LAST so no positional caller shifts; the default really shells out.
 */
export type CiAnnotationFetch = (owner: string, repo: string, checkRunId: string) => string[];

export type CiJobLogFetch = (owner: string, repo: string, jobId: string) => string;

/** The runner's own exit line: says only THAT a step failed, never WHY. */
const BARE_EXIT_CODE_LINE = /^(?:Error: )?Process completed with exit code \d+\.?$/;

export function isBareExitCodeAnnotation(message: string): boolean {
  return BARE_EXIT_CODE_LINE.test(message.trim());
}

/** PRIMARY CONTROL: per pass, this is the default ceiling on annotation API reads. */
export const DEFAULT_CI_ANNOTATION_READ_LIMIT = 8;

export interface CiFailureFetchOptions {
  fetchAnnotations?: CiAnnotationFetch;
  fetchJobLog?: CiJobLogFetch;
  annotationReadLimit?: number;
}

function ciFetchOptions(options: CiAnnotationFetch | CiFailureFetchOptions | undefined): CiFailureReads {
  if (typeof options === "function") {
    return {
      fetchAnnotations: options,
      fetchJobLog: defaultCiJobLogFetch,
      annotationReadLimit: DEFAULT_CI_ANNOTATION_READ_LIMIT,
    };
  }
  return {
    fetchAnnotations: options?.fetchAnnotations ?? defaultCiAnnotationFetch,
    fetchJobLog: options?.fetchJobLog ?? defaultCiJobLogFetch,
    annotationReadLimit: options?.annotationReadLimit ?? DEFAULT_CI_ANNOTATION_READ_LIMIT,
  };
}

/** W1-T12713: one pass's failing-check reads. `readCheckOutput` is async only (the sync path keeps inline output)
 *  and, like `readJobLogRegion`, absent when the caller injects its own log read. */
type CiFailureReads = Required<Omit<CiFailureFetchOptionsAsync, "keptJobEvidence">> & {
  readCheckOutput?: (owner: string, repo: string, checkRunId: string, tailLines: number) => string | Promise<string>;
  readJobLogRegion?: (owner: string, repo: string, jobId: string, tailLines: number) => Promise<string>;
  keptJobEvidence?: KeptJobEvidence;
};

/** What a finished Actions job's log and annotations said. */
type JobEvidence = Pick<CiFailure, "logTail" | "tailSource" | "annotationFallback" | "annotations">;
export type KeptJobEvidence = Map<string, JobEvidence>;

/** A rerun gets a new job id, so a finished job's log and annotations never change and are read once per process. */
const keptJobEvidence: KeptJobEvidence = new Map();
/** BACKSTOP: jobs kept; the one used longest ago goes first, and is read again if it comes back. */
const KEPT_JOB_EVIDENCE_ENTRIES = 512;

/** The key of a job whose evidence is final, or undefined. A posted gate names a job that may still be running; only
 *  a check run that is the job itself (same id) has finished when it has a conclusion. */
function finishedJobKey(owner: string, repo: string, c: RollupCheck, jobId: string | undefined, tailLines: number): string | undefined {
  return jobId !== undefined && c.checkRunId?.toString() === jobId ? `${owner}/${repo}#${jobId}@${tailLines}` : undefined;
}

/** Keep only what both reads answered in full: a failed or skipped read, or an empty log, is read again next time. */
function keepJobEvidence(kept: KeptJobEvidence, key: string, evidence: JobEvidence): void {
  const outcome = evidence.annotationFallback?.outcome;
  if (evidence.logTail.trim() === "" || outcome === undefined || outcome === "failed" || outcome === "skipped-limit") return;
  kept.delete(key);
  kept.set(key, structuredClone(evidence));
  if (kept.size > KEPT_JOB_EVIDENCE_ENTRIES) kept.delete(kept.keys().next().value!);
}

/** W1-T12713: per process, job logs that failed on rate limit or server error: consecutive failures and next due. */
const logReadBackoff = new Map<string, { failures: number; untilMs: number; cause: "rate-limit" | "transient"; detail: string }>();
/** BACKSTOP: entries kept; the oldest goes first. One entry per failing job, cleared when its log reads. */
const LOG_READ_BACKOFF_ENTRIES = 512;
/** PRIMARY CONTROL: failed retries before the check run's output stands in for the log. */
export const LOG_READ_RETRIES_BEFORE_FALLBACK = 2;

/** After a failed log read: defer it to its retry time, or read the check run's output in its place. */
function logReadAfterFailure(key: string, err: unknown, detail: string, nowMs: number):
    { deferred?: { cause: "rate-limit" | "transient"; until: string; detail: string }; checkOutput: boolean } {
  const prior = logReadBackoff.get(key);
  const defer = (e: { failures: number; untilMs: number; cause: "rate-limit" | "transient"; detail: string }) =>
    e.failures > LOG_READ_RETRIES_BEFORE_FALLBACK ? { checkOutput: true }
      : { deferred: { cause: e.cause, until: fixedClock(e.untilMs).iso(), detail: e.detail }, checkOutput: false };
  if ((err as { logReadWaiting?: true } | null)?.logReadWaiting && prior !== undefined) return defer(prior);
  const failure = classifyLogFetchFailure(err);
  if (failure.kind !== "rate-limit" && failure.kind !== "transient") {
    logReadBackoff.delete(key);
    return { checkOutput: failure.kind === "absent" };
  }
  const failures = (prior?.failures ?? 0) + 1;
  const entry = { failures, untilMs: logFetchRetryAtMs(failure, failures, nowMs), cause: failure.kind, detail };
  logReadBackoff.delete(key);
  logReadBackoff.set(key, entry);
  if (logReadBackoff.size > LOG_READ_BACKOFF_ENTRIES) logReadBackoff.delete(logReadBackoff.keys().next().value!);
  return defer(entry);
}

/** The check run's own output when the log is absent or there is no Actions job id (a commit status has none).
 *  Inline REST title/summary stand in when no read is made, it fails, or the budget is spent. */
function* checkOutputTail(owner: string, repo: string, c: RollupCheck, checkRunId: string | undefined, tailLines: number,
  fetch: CiFailureReads, budget: { left: number }): Steps<string> {
  if (c.context) return "";
  const inline = [c.title, c.outputSummary].filter((p): p is string => typeof p === "string" && p.trim() !== "").join("\n");
  const read = fetch.readCheckOutput;
  if (read === undefined || checkRunId === undefined || budget.left <= 0) return inline.split("\n").slice(0, tailLines).join("\n");
  budget.left -= 1;
  try {
    const text = yield* step(() => read(owner, repo, checkRunId, tailLines));
    return (text.trim() !== "" ? text : inline).split("\n").slice(0, tailLines).join("\n");
  } catch {
    // Best-effort: the inline output stands in, and the caller names the log's own failure when it is empty.
    return inline.split("\n").slice(0, tailLines).join("\n");
  }
}

/** The real annotations read via `gh api`. Only FAILURE-level ones: each ubuntu-latest job also carries a
 *  runner-image `notice` that was handed to fix workers as the failure. */
export function defaultCiAnnotationFetch(owner: string, repo: string, checkRunId: string): string[] {
  const out = ghExec(["api", `repos/${owner}/${repo}/check-runs/${checkRunId}/annotations`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  return failureAnnotationLines(out);
}

export async function defaultCiAnnotationFetchAsync(owner: string, repo: string, checkRunId: string): Promise<string[]> {
  return failureAnnotationLines(await ghTextAsync(["api", `repos/${owner}/${repo}/check-runs/${checkRunId}/annotations`]));
}

function failureAnnotationLines(out: string): string[] {
  const annotations = JSON.parse(out) as Array<{ annotation_level?: string; message?: string }>;
  return annotations
    .filter((a) => a.annotation_level === "failure" && typeof a.message === "string")
    .flatMap((a) => (a.message as string).split("\n"))
    .filter((l) => l.trim() !== "");
}

/** The real Actions job-log read. This endpoint stayed readable when `gh run view --log` returned zero bytes. */
export function defaultCiJobLogFetch(owner: string, repo: string, jobId: string): string {
  // W1-T12713: stderr is kept so a failed read names its HTTP status for classifyLogFetchFailure.
  return ghExec(["api", `repos/${owner}/${repo}/actions/jobs/${jobId}/logs`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 22,
  });
}

export function defaultCiJobLogFetchAsync(owner: string, repo: string, jobId: string): Promise<string> {
  return ghTextAsync(["api", `repos/${owner}/${repo}/actions/jobs/${jobId}/logs`], { maxBuffer: 1 << 22 });
}

/** GitHub's job-log endpoint stamps output; anchored line patterns below run after that prefix. */
const ACTIONS_LOG_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;

/** PRIMARY CONTROL: context lines before a step error and continuation lines after a stamped error. */
export const CI_STEP_ERROR_CONTEXT_LINES = 8;

const CI_STEP_GROUP_LINE = /^##\[(?:end)?group\]/;

const CI_TAP_FAILURE_LINE = /^\s*not ok \d+ - /;

const CI_TAP_BLOCK_END_LINE = /^\s*\.\.\.\s*$/;

const CI_FLAKE_RETRY_LINE = /FLAKE-RETRY(?:-RECOVERED)?\s*:/;

/** A run whose tests passed but whose coverage report died names the cause only here, far above `##[error]` (#10400). */
const CI_COVERAGE_REPORT_FAILED_LINE = /Could not report code coverage|COVERAGE-REPORT-FAILED:/;

const CI_FAILING_TESTS_LINE = /(?:✖|✕|✗|x)\s+failing tests:/i;

const CI_TEST_SUMMARY_LINE = /^\s*(?:#|ℹ)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/;

function continuesMessage(raw: string | undefined): boolean {
  return raw !== undefined && raw !== "" && !ACTIONS_LOG_TIMESTAMP.test(raw) &&
    !raw.startsWith("##[") && !CI_FLAKE_RETRY_LINE.test(raw);
}

/** Each failed step's context before its error marker and the start of a stamped multiline message. */
function stepErrorContext(lines: readonly string[], rawLines: readonly string[]): number[] {
  const kept: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].startsWith("##[error]")) continue;
    let start = index;
    while (start > 0 && index - start < CI_STEP_ERROR_CONTEXT_LINES && !CI_STEP_GROUP_LINE.test(lines[start - 1])) start -= 1;
    for (let at = start; at <= index; at += 1) kept.push(at);
    if (ACTIONS_LOG_TIMESTAMP.test(rawLines[index])) {
      for (let at = index + 1; at <= index + CI_STEP_ERROR_CONTEXT_LINES && continuesMessage(rawLines[at]); at += 1) kept.push(at);
    }
  }
  return kept;
}

export function extractCiFailureRegion(log: string, tailLines: number): string {
  const pool = poolVerdictRetention();
  const rule = ruleSuitesRetention();
  const summary = testSummaryRetention();
  const unfinished = unfinishedFileRetention();
  for (const line of log.split("\n")) {
    unfinished.push(line.replace(ACTIONS_LOG_TIMESTAMP, "").trim());
    pool.push(line);
    rule.push(line);
    summary.push(line);
  }
  return unfinished.wrap(rule.wrap(pool.wrap(summary.wrap(extractCiFailureRegionBase(log, tailLines)))));
}

function extractCiFailureRegionBase(log: string, tailLines: number): string {
  const rawLines = log.split("\n");
  const lines = rawLines.map((line) => line.replace(ACTIONS_LOG_TIMESTAMP, ""));
  const kept = new Set<number>();
  const isRetryLine = (line: string) => CI_FLAKE_RETRY_LINE.test(line);
  const isCoverageReportLine = (line: string) => CI_COVERAGE_REPORT_FAILED_LINE.test(line);
  const coverageReport: number[] = [];
  let inTapFailure = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (CI_TAP_FAILURE_LINE.test(line)) inTapFailure = true;
    if (inTapFailure) kept.add(index);
    if (inTapFailure && CI_TAP_BLOCK_END_LINE.test(line)) inTapFailure = false;
    if (isRetryLine(line)) kept.add(index);
    if (isCoverageReportLine(line)) coverageReport.push(index);
  }
  const stepErrors = stepErrorContext(lines, rawLines);
  // One copy of each retry/coverage-report line: shards repeat them, and node prints the warning once per reporter.
  const region = (indexes: Iterable<number>) => {
    const repeatSeen = new Set<string>();
    return [...new Set(indexes)]
      .sort((a, b) => a - b)
      .filter((index) => {
        if (!isRetryLine(lines[index]) && !isCoverageReportLine(lines[index])) return true;
        const key = lines[index].trim().replace(/^(?:ℹ|#)\s+/, "");
        const seen = repeatSeen.has(key);
        repeatSeen.add(key);
        return !seen;
      })
      .slice(-Math.max(1, tailLines))
      .map((index) => lines[index])
      .join("\n")
      .trim();
  };
  if (kept.size > 0) return region([...kept, ...stepErrors, ...coverageReport]);
  const failingTestsAt = lines.findIndex((line) => CI_FAILING_TESTS_LINE.test(line.trim()));
  if (failingTestsAt >= 0) {
    const summaryAt = lines.findIndex(
      (line, index) =>
        index > failingTestsAt && CI_TEST_SUMMARY_LINE.test(line),
    );
    const end = summaryAt >= 0 ? summaryAt : failingTestsAt + tailLines;
    return lines.slice(failingTestsAt, Math.min(end, failingTestsAt + tailLines)).join("\n").trim();
  }
  if (stepErrors.length > 0) return region([...stepErrors, ...coverageReport]);
  return lines.slice(-tailLines).join("\n").trim();
}

function retainGeneratorRemediesForRegion(fullLog: string, region: string): string {
  const regionLines = region.split("\n");
  const seen = new Set(regionLines.map((l) => l.trim()).filter((l) => remedyGeneratorNamedInLog(l) !== undefined));
  const retained: string[] = [];
  for (const line of (fullLog ?? "").split("\n")) {
    if (remedyGeneratorNamedInLog(line) === undefined) continue;
    const trimmed = line.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    retained.push(trimmed);
    if (retained.length >= MAX_RETAINED_REMEDY_LINES) break;
  }
  if (retained.length === 0) return region;
  return [RETAINED_REMEDY_HEADER, ...retained, "", region].join("\n");
}

const PROOF_DISCRIMINATION_FAIL_LINE = /proof-discrimination: FAIL — \d+ proof\(s\) pass at both PR head and merge base/;

const PROOF_DISCRIMINATION_PROOF_LINE = /^\s*proof: \S/;

/** PRIMARY CONTROL: the gate's FAIL header plus the stale proofs it names, kept wherever they sit in the job. */
export const MAX_RETAINED_VERDICT_LINES = 64;

export const RETAINED_VERDICT_HEADER = "--- proof-discrimination verdict line(s) retained from earlier in this job ---";

/** The proof-discrimination gate prints stale proofs' output AFTER naming them, so the region ending at `##[error]`
 *  lost the names (#10234 escalated, unrepaired). Verdict lines ride along like remedies. */
export function gateVerdictRetention(): { push(line: string): void; wrap(region: string): string } {
  const kept: string[] = [];
  let open = false;
  return {
    push(line) {
      if (PROOF_DISCRIMINATION_FAIL_LINE.test(line)) open = true;
      else if (!open || !PROOF_DISCRIMINATION_PROOF_LINE.test(line)) return;
      const trimmed = line.trim();
      if (kept.length < MAX_RETAINED_VERDICT_LINES && !kept.includes(trimmed)) kept.push(trimmed);
    },
    wrap(region) {
      return kept.every((line) => region.includes(line)) ? region : [RETAINED_VERDICT_HEADER, ...kept, "", region].join("\n");
    },
  };
}

/** W1-T8038: pure-test-pool verdict lines (pool failed, isolation results, POOL DEFECT, complete/FAILED), not
 *  locate-probe chatter. */
const CI_POOL_VERDICT_LINE =
  /^pure-test-pool: (?:the pool of \d+ file\(s\) failed|the pooled files also fail|every pooled file passes|POOL DEFECT|[A-Za-z]+ run complete|[A-Za-z]+ RUN )/;

/** PRIMARY CONTROL: pool verdict lines kept, one copy each. A shard prints a handful; this only bounds a runaway. */
export const MAX_RETAINED_POOL_LINES = 24;

export const RETAINED_POOL_HEADER = "--- pure-test-pool verdict line(s) retained from earlier in this job ---";

/** Like {@link gateVerdictRetention}: a shard cancelled at its ceiling prints pool verdicts far above the
 *  cancel marker. */
export function poolVerdictRetention(): { push(line: string): void; wrap(region: string): string } {
  const kept: string[] = [];
  return {
    push(line) {
      const trimmed = line.replace(ACTIONS_LOG_TIMESTAMP, "").trim();
      if (CI_POOL_VERDICT_LINE.test(trimmed) && kept.length < MAX_RETAINED_POOL_LINES && !kept.includes(trimmed)) kept.push(trimmed);
    },
    wrap(region) {
      const have = new Set(region.split("\n").map((l) => l.trim()));
      const missing = kept.filter((line) => !have.has(line));
      return missing.length === 0 ? region : [RETAINED_POOL_HEADER, ...missing, "", region].join("\n");
    },
  };
}

/** W1-T7848: the rule-checks runner's closing failed-suites line, far below node 24's first `failing tests:` block. */
const CI_RULE_SUITES_FAILED_LINE = /^rule-checks: failed suites: \S/;

export const RETAINED_RULE_SUITES_HEADER = "--- rule-checks failed-suites line retained from this job ---";

export function ruleSuitesRetention(): { push(line: string): void; wrap(region: string): string } {
  let kept: string | undefined;
  return {
    push(line) {
      const trimmed = line.replace(ACTIONS_LOG_TIMESTAMP, "").trim();
      if (CI_RULE_SUITES_FAILED_LINE.test(trimmed)) kept = trimmed;
    },
    wrap(region) {
      return kept === undefined || region.split("\n").some((l) => l.trim() === kept) ? region
        : [RETAINED_RULE_SUITES_HEADER, kept, "", region].join("\n");
    },
  };
}

/** W1-T9932: an artifact finalize failure annotates only itself and the self-hosted hint (#12415), so the job log
 *  is read for the region naming them. */
const ARTIFACT_FINALIZE_ANNOTATION_LINE = /^(?:Failed to FinalizeArtifact:|If you are using self-hosted runners, )/;

/** W1-T9932: the runner's closing counts and the tier manifest's "K/M file(s) reported" line. */
const CI_RUNNER_COUNT_LINE = /^# (tests|pass|fail) \d+$/;
const CI_MANIFEST_COMPLETE_LINE = /^test-tier-manifest: .* run complete — (\d+)\/(\d+) file\(s\) reported/;

export const RETAINED_TEST_SUMMARY_HEADER = "--- test-runner summary line(s) retained from earlier in this job ---";

/** W1-T9932: a step-error region starts at that step, losing an earlier passing summary (#12415). The last counts,
 *  every failing/partial-manifest line and the failed step header ride along, so a classifier fails closed. */
export function testSummaryRetention(): { push(line: string): void; wrap(region: string): string } {
  const last = new Map<string, string>();
  const failing: string[] = [];
  let stepHeader: string | undefined;
  let failedStep: string | undefined;
  let stepError = false;
  return {
    push(line) {
      const trimmed = line.replace(ACTIONS_LOG_TIMESTAMP, "").trim();
      if (trimmed.startsWith("##[group]Run ")) stepHeader = trimmed;
      if (trimmed.startsWith("##[error]") && !stepError) [stepError, failedStep] = [true, stepHeader];
      const count = CI_RUNNER_COUNT_LINE.exec(trimmed);
      const manifest = CI_MANIFEST_COMPLETE_LINE.exec(trimmed);
      if (count) last.set(count[1], trimmed);
      if (manifest) last.set("manifest", trimmed);
      const bad = (count?.[1] === "fail" && !trimmed.endsWith(" 0")) || (manifest && manifest[1] !== manifest[2]);
      if (bad && !failing.includes(trimmed)) failing.push(trimmed);
    },
    wrap(region) {
      const have = new Set(region.split("\n").map((l) => l.trim()));
      const missing = [...new Set([...failing, ...last.values()])].filter((line) => !have.has(line));
      if (!stepError || missing.length === 0) return region;
      const step = failedStep !== undefined && !have.has(failedStep) ? [failedStep] : [];
      return [RETAINED_TEST_SUMMARY_HEADER, ...missing, ...step, "", region].join("\n");
    },
  };
}

export function ciFailureRegionReducer(tailLines: number): { push(rawLine: string): void; finish(): string } {
  const regionCap = Math.max(1, tailLines);
  const remedyCap = MAX_RETAINED_REMEDY_LINES + regionCap;
  const selected: Array<{ index: number; line: string }> = [];
  const recent: Array<{ index: number; line: string }> = [];
  const tail: string[] = [];
  const failingTests: string[] = [];
  const retrySeen = new Set<string>();
  const remedies: string[] = [];
  let index = -1;
  let kept = 0;
  let stepErrors = 0;
  let messageLinesLeft = 0;
  let inTapFailure = false;
  let failingTestsState: "unseen" | "open" | "closed" = "unseen";
  const verdict = gateVerdictRetention();
  const pool = poolVerdictRetention();
  const rule = ruleSuitesRetention();
  const summary = testSummaryRetention();
  const unfinished = unfinishedFileRetention();
  const select = (at: number, line: string): void => {
    let slot = selected.length;
    while (slot > 0 && selected[slot - 1].index >= at) {
      if (selected[slot - 1].index === at) return;
      slot -= 1;
    }
    selected.splice(slot, 0, { index: at, line });
    if (selected.length > regionCap) selected.shift();
  };
  return {
    push(rawLine: string): void {
      index += 1;
      const line = rawLine.replace(ACTIONS_LOG_TIMESTAMP, "");
      if (messageLinesLeft > 0 && continuesMessage(rawLine)) {
        select(index, line);
        messageLinesLeft -= 1;
      } else messageLinesLeft = 0;
      verdict.push(line);
      pool.push(line);
      rule.push(line);
      summary.push(line);
      unfinished.push(line.trim());
      const trimmedRaw = rawLine.trim();
      if (remedies.length < remedyCap && remedyGeneratorNamedInLog(rawLine) !== undefined && !remedies.includes(trimmedRaw)) {
        remedies.push(trimmedRaw);
      }
      if (CI_TAP_FAILURE_LINE.test(line)) inTapFailure = true;
      const retry = CI_FLAKE_RETRY_LINE.test(line);
      if (inTapFailure || retry) kept += 1;
      if (retry && !retrySeen.has(line.trim())) select(index, line);
      if (retry) retrySeen.add(line.trim());
      if (inTapFailure && !retry) select(index, line);
      if (inTapFailure && CI_TAP_BLOCK_END_LINE.test(line)) inTapFailure = false;
      if (line.startsWith("##[error]")) {
        messageLinesLeft = ACTIONS_LOG_TIMESTAMP.test(rawLine) ? CI_STEP_ERROR_CONTEXT_LINES : 0;
        stepErrors += 1;
        let start = recent.length;
        while (start > 0 && !CI_STEP_GROUP_LINE.test(recent[start - 1].line)) start -= 1;
        for (const prior of recent.slice(start)) if (!CI_FLAKE_RETRY_LINE.test(prior.line)) select(prior.index, prior.line);
        if (!retry) select(index, line);
      }
      recent.push({ index, line });
      if (recent.length > CI_STEP_ERROR_CONTEXT_LINES) recent.shift();
      if (failingTestsState === "unseen" && CI_FAILING_TESTS_LINE.test(line.trim())) failingTestsState = "open";
      else if (failingTestsState === "open" && CI_TEST_SUMMARY_LINE.test(line)) failingTestsState = "closed";
      if (failingTestsState === "open" && failingTests.length < tailLines) failingTests.push(line);
      tail.push(line);
      if (tail.length > tailLines) tail.shift();
    },
    finish(): string {
      const region = summary.wrap(
        kept === 0 && failingTestsState !== "unseen"
          ? failingTests.join("\n").trim()
          : kept > 0 || stepErrors > 0
            ? selected.map((entry) => entry.line).join("\n").trim()
            : tail.join("\n").trim());
      const seen = new Set(region.split("\n").map((l) => l.trim()).filter((l) => remedyGeneratorNamedInLog(l) !== undefined));
      const retained = remedies.filter((l) => !seen.has(l)).slice(0, MAX_RETAINED_REMEDY_LINES);
      return unfinished.wrap(verdict.wrap(rule.wrap(pool.wrap(retained.length === 0 ? region : [RETAINED_REMEDY_HEADER, ...retained, "", region].join("\n")))));
    },
  };
}

export async function defaultCiJobLogRegionAsync(owner: string, repo: string, jobId: string, tailLines: number): Promise<string> {
  const reducer = ciFailureRegionReducer(tailLines);
  await ghLinesAsync(["api", `repos/${owner}/${repo}/actions/jobs/${jobId}/logs`], (line) => reducer.push(line));
  return reducer.finish();
}

// Delay only annotation lines until their TAP verdict; keep the rest of a large job streaming.
function annotationLogReducer(annotations: NonNullable<CiFailure["annotations"]>, tailLines: number) {
  const reducer = ciFailureRegionReducer(tailLines);
  const retention = [gateVerdictRetention(), ruleSuitesRetention(), poolVerdictRetention(), testSummaryRetention()];
  const frames: Array<{ indent: number; seen: Set<number>; lines: Set<string> }> = [];
  const passed = new Set<number>();
  const failed = new Set<number>();
  const primary: string[] = [];
  let inFailure = false;
  let inSpecFailure = false;
  let lastError: string | undefined;
  let hasFailure = false;
  const emit = (line: string, rawLine: string) => {
    const tap = CI_TAP_FAILURE_LINE.test(line);
    const fail = /^\s*FAIL\b/.test(line) || CI_FAILING_TESTS_LINE.test(line.trim());
    if (tap) inFailure = true;
    if (CI_FAILING_TESTS_LINE.test(line.trim())) inSpecFailure = true;
    if (CI_TEST_SUMMARY_LINE.test(line)) inSpecFailure = false;
    if (tap || fail || inFailure || inSpecFailure) {
      if (primary.length < Math.max(1, tailLines)) primary.push(line);
    }
    if (inFailure && CI_TAP_BLOCK_END_LINE.test(line)) inFailure = false;
    if (line.startsWith("##[error]")) lastError = line;
    if (tap || fail || (line.startsWith("##[error]") && !isBareExitCodeAnnotation(line.slice(9)))) hasFailure = true;
    reducer.push(rawLine);
    for (const retainer of retention) retainer.push(line);
  };
  const close = (passing: boolean) => {
    const frame = frames.pop()!;
    for (const index of frame.seen) {
      (passing ? passed : failed).add(index);
      annotations[index].from_passing_test = passed.has(index) && !failed.has(index);
    }
    if (!passing) for (const line of frame.lines) {
      emit(line, `1970-01-01T00:00:00Z ${line}`);
      if (primary.length < Math.max(1, tailLines)) primary.push(line);
    }
  };
  return {
    push(rawLine: string) {
      const line = rawLine.replace(ACTIONS_LOG_TIMESTAMP, "");
      const start = /^(\s*)# Subtest:/.exec(line);
      const verdict = /^(\s*)(not )?ok \d+ - /.exec(line);
      if (start) {
        while (frames.length && frames.at(-1)!.indent >= start[1].length) close(false);
        frames.push({ indent: start[1].length, seen: new Set(), lines: new Set() });
      }
      if (verdict) {
        while (frames.length && frames.at(-1)!.indent > verdict[1].length) close(false);
        if (frames.at(-1)?.indent === verdict[1].length) close(verdict[2] === undefined);
      }
      const matches = annotations.flatMap((annotation, index) => line.includes(annotation.message) ? [index] : []);
      const frame = frames.at(-1);
      if (matches.length && frame) {
        for (const index of matches) frame.seen.add(index);
        frame.lines.add(line);
        if (frame.lines.size > Math.max(1, tailLines)) frame.lines.delete(frame.lines.values().next().value!);
      } else {
        for (const index of matches) {
          failed.add(index);
          annotations[index].from_passing_test = false;
        }
        emit(line, rawLine);
      }
    },
    finish() {
      while (frames.length) close(false);
      // Step context can crowd a distant test out of the ordinary region. Keep that test first.
      const region = primary.length ? [...primary, ...(lastError && !primary.includes(lastError) ? [lastError] : [])]
        .slice(0, Math.max(1, tailLines)).join("\n") : reducer.finish();
      return {
        region: retention.reduceRight((text, retainer) => retainer.wrap(text),
          retainGeneratorRemediesForRegion(reducer.finish(), region)),
        hasFailure, lastError,
      };
    },
  };
}

export { classifyLogFetchFailure };

export function fetchCiFailures(
  owner: string,
  repo: string,
  rollup: RollupCheck[] | undefined,
  tailLines = 60,
  options: CiAnnotationFetch | CiFailureFetchOptions = {},
): CiFailure[] {
  return runStepsSync(ciFailuresSteps(owner, repo, rollup, tailLines, ciFetchOptions(options)));
}

export interface CiFailureFetchOptionsAsync {
  fetchAnnotations?: (owner: string, repo: string, checkRunId: string) => string[] | Promise<string[]>;
  fetchJobLog?: (owner: string, repo: string, jobId: string) => string | Promise<string>;
  annotationReadLimit?: number;
  /** Evidence of finished jobs kept between calls; absent, this process's own when both reads are the defaults. */
  keptJobEvidence?: KeptJobEvidence;
}

export function fetchCiFailuresAsync(
  owner: string,
  repo: string,
  rollup: RollupCheck[] | undefined,
  tailLines = 60,
  options: CiFailureFetchOptionsAsync = {},
): Promise<CiFailure[]> {
  return runStepsAsync(
    ciFailuresSteps(owner, repo, rollup, tailLines, {
      fetchAnnotations: options.fetchAnnotations ?? defaultCiAnnotationFetchAsync,
      fetchJobLog: options.fetchJobLog ?? defaultCiJobLogFetchAsync,
      annotationReadLimit: options.annotationReadLimit ?? DEFAULT_CI_ANNOTATION_READ_LIMIT,
      readJobLogRegion: options.fetchJobLog ? undefined : defaultCiJobLogRegionAsync,
      readCheckOutput: options.fetchJobLog ? undefined
        : (owner, repo, checkRunId, tailLines) => readCheckRunOutputAsync(`${owner}/${repo}`, checkRunId, tailLines),
      keptJobEvidence: options.keptJobEvidence ??
        (options.fetchAnnotations || options.fetchJobLog ? undefined : keptJobEvidence),
    }),
  );
}

function* ciFailuresSteps(
  owner: string,
  repo: string,
  rollup: RollupCheck[] | undefined,
  tailLines: number,
  fetch: CiFailureReads,
): Steps<CiFailure[]> {
  let annotationReads = 0;
  const checkOutputBudget = { left: fetch.annotationReadLimit };
  const failing = dedupeRollupByLatestAttempt(rollup ?? []).filter((c) => {
    const s = (c.state ?? c.conclusion ?? c.status ?? "").toUpperCase();
    return REQUIRED_CHECK_FAIL.has(s);
  });
  const failures: CiFailure[] = [];
  for (const c of failing) {
    const name = c.name ?? c.context ?? "unknown";
    let logTail = "";
    // The named outcome for an empty tail. STILL BEST-EFFORT: every path leaves a cause assigned and NONE rethrows,
    // so an unreadable log never takes down the fix attempt; the reason now SURVIVES the read.
    let logUnavailable: CiLogUnavailableCause | undefined = { kind: "no-job-id" };
    let tailSource: CiTailSource | undefined;
    // W1-T2298: native job and check-run ids match; posted gates keep their job id in externalId. Hoisted out of the
    // `try` so the fallback can reach it after the read failed.
    const jobId = checkJobId(c);
    let annotationFallback: CiAnnotationFallback | undefined;
    let runnerTimeoutLines: string | undefined;
    let finalizeAnnotation: string | undefined;
    let annotations: NonNullable<CiFailure["annotations"]> = [];
    const finishedKey = finishedJobKey(owner, repo, c, jobId, tailLines);
    const kept = finishedKey === undefined ? undefined : fetch.keptJobEvidence?.get(finishedKey);
    let logRead = false;
    if (kept !== undefined) {
      // Handed out as it is: keeping it again below stores a copy.
      ({ logTail, tailSource, annotationFallback, annotations = [] } = kept);
      logUnavailable = undefined;
    } else if (jobId && annotationReads < fetch.annotationReadLimit) {
      try {
        annotationReads += 1;
        const messages = (yield* step(() => fetch.fetchAnnotations(owner, repo, jobId))).filter((m) => m.trim() !== "");
        const evidence = messages.filter((m) => !isBareExitCodeAnnotation(m));
        annotations = evidence.map((message) => ({ message, from_passing_test: false }));
        const bareExitOnly = messages.length > 0 && evidence.length === 0;
        // W1-T8038: a ceiling-killed job annotates only timeout lines, naming no test; keep them and read the log too.
        if (evidence.length > 0 && evidence.every((m) => RUNNER_TIMEOUT_LINE.test(m))) {
          runnerTimeoutLines = evidence.join("\n").split("\n").slice(-tailLines).join("\n");
          logUnavailable = undefined;
          tailSource = "annotations";
          annotationFallback = { outcome: "runner-timeout-only" };
        } else if (evidence.some((m) => /^Failed to FinalizeArtifact:/.test(m.trim())) &&
            evidence.every((m) => ARTIFACT_FINALIZE_ANNOTATION_LINE.test(m.trim()))) {
          finalizeAnnotation = evidence.join("\n").split("\n").slice(-tailLines).join("\n");
          logUnavailable = undefined;
          tailSource = "annotations";
          annotationFallback = { outcome: "artifact-finalize-only" };
        } else if (evidence.length > 0) {
          logUnavailable = undefined;
          tailSource = "annotations";
          annotationFallback = { outcome: "recovered" };
        } else if (bareExitOnly) {
          annotationFallback = { outcome: "bare-exit-code" };
        } else {
          annotationFallback = { outcome: "empty" };
        }
      } catch (err) {
        let detail = "unknown error";
        try {
          const e = err as { code?: unknown; message?: unknown };
          const code = typeof e?.code === "string" && e.code ? `${e.code}: ` : "";
          detail = `${code}${typeof e?.message === "string" && e.message ? e.message : String(err)}`.slice(
            0,
            MAX_CI_LOG_FAILURE_DETAIL,
          );
        } catch {
          /* keep the placeholder - an outcome is still named, which is the whole point */
        }
        annotationFallback = { outcome: "failed", detail };
      }
    } else if (jobId) {
      annotationFallback = { outcome: "skipped-limit" };
    }
    const backoffKey = `${owner}/${repo}#${jobId}`;
    if (jobId && kept === undefined) {
      try {
        const waiting = logReadBackoff.get(backoffKey);
        if (waiting !== undefined && systemClock.now() < waiting.untilMs) throw Object.assign(new Error(waiting.detail), { logReadWaiting: true });
        const readRegion = fetch.readJobLogRegion;
        if (annotations.length > 0 && runnerTimeoutLines === undefined && finalizeAnnotation === undefined) {
          const reducer = annotationLogReducer(annotations, tailLines);
          if (readRegion) yield* step(() => ghLinesAsync(
            ["api", `repos/${owner}/${repo}/actions/jobs/${jobId}/logs`], (line) => reducer.push(line)));
          else {
            const out = yield* step(() => fetch.fetchJobLog(owner, repo, jobId));
            for (const line of out.split("\n")) reducer.push(line);
          }
          const { region, hasFailure, lastError } = reducer.finish();
          const evidence = annotations.filter((a) => !a.from_passing_test).map((a) => a.message);
          if (!hasFailure && evidence.length) {
            logTail = [...evidence, ...(lastError ? [lastError] : [])].join("\n");
            tailSource = "annotations";
          } else {
            logTail = region;
            tailSource = logTail.trim() ? "log" : undefined;
          }
          logUnavailable = logTail.trim() ? undefined : { kind: "empty-log" };
        } else if (readRegion) logTail = yield* step(() => readRegion(owner, repo, jobId, tailLines));
        else {
          const out = yield* step(() => fetch.fetchJobLog(owner, repo, jobId));
          const extracted = extractCiFailureRegion(out, tailLines);
          // W1-T2733: the region plus any declared generator remedy the slice would discard; identical without a remedy.
          const verdict = gateVerdictRetention();
          for (const line of out.split("\n")) verdict.push(line.replace(ACTIONS_LOG_TIMESTAMP, ""));
          logTail = verdict.wrap(retainGeneratorRemediesForRegion(out, extracted));
        }
        if (runnerTimeoutLines !== undefined) {
          // The runner line stays beside the region so the timeout stays visible; an empty log keeps the annotations.
          logTail = logTail.trim() === "" ? runnerTimeoutLines : `${runnerTimeoutLines}\n${logTail}`;
          logUnavailable = undefined;
          tailSource = logTail === runnerTimeoutLines ? "annotations" : "log";
        } else if (finalizeAnnotation !== undefined) {
          // The region repeats the `##[error]` line after the kept summary (W1-T9932), so it replaces the annotation.
          if (logTail.trim() === "") logTail = finalizeAnnotation;
          logUnavailable = undefined;
          tailSource = logTail === finalizeAnnotation ? "annotations" : "log";
        } else if (annotations.length === 0) {
          logUnavailable = logTail.trim() === "" ? { kind: "empty-log" } : undefined;
          if (logUnavailable === undefined) tailSource = "log";
        }
        logReadBackoff.delete(backoffKey);
        logRead = true;
      } catch (err) {
        let detail = "unknown error";
        try {
          const e = err as { code?: unknown; message?: unknown };
          const code = typeof e?.code === "string" && e.code ? `${e.code}: ` : "";
          const message = typeof e?.message === "string" && e.message ? e.message : String(err);
          detail = `${code}${message}`.slice(0, MAX_CI_LOG_FAILURE_DETAIL);
        } catch {
          /* keep the placeholder — a cause is still named, which is the whole point */
        }
        if (runnerTimeoutLines !== undefined) {
          // The log could not be read, but the runner's own timeout lines were: keep exactly what was read before.
          logTail = runnerTimeoutLines;
          logUnavailable = undefined;
          tailSource = "annotations";
        } else if (finalizeAnnotation !== undefined) {
          logTail = finalizeAnnotation;
          logUnavailable = undefined;
          tailSource = "annotations";
        } else if (annotations.some((a) => !a.from_passing_test)) {
          logTail = annotations.filter((a) => !a.from_passing_test).map((a) => a.message)
            .join("\n").split("\n").slice(-tailLines).join("\n");
          logUnavailable = undefined;
          tailSource = "annotations";
        } else {
          const after = logReadAfterFailure(backoffKey, err, detail, systemClock.now());
          logUnavailable = after.deferred ? { kind: "deferred", ...after.deferred } : { kind: "fetch-failed", detail };
          logTail = after.checkOutput ? yield* checkOutputTail(owner, repo, c, c.checkRunId?.toString() ?? jobId, tailLines,
            fetch, checkOutputBudget) : "";
          if (logTail.trim() !== "") logUnavailable = undefined;
          tailSource = logTail.trim() !== "" ? "check-output" : undefined;
        }
      }
    } else if (!jobId) {
      logTail = yield* checkOutputTail(owner, repo, c, c.checkRunId?.toString(), tailLines, fetch, checkOutputBudget);
      if (logTail.trim() !== "") [logUnavailable, tailSource] = [undefined, "check-output"];
    }
    const evidence = kept ?? { logTail, tailSource, annotationFallback, annotations };
    if (fetch.keptJobEvidence && finishedKey !== undefined && (kept !== undefined || logRead)) {
      keepJobEvidence(fetch.keptJobEvidence, finishedKey, evidence);
    }
    failures.push({
      name,
      ...(c.title ? { title: c.title } : {}),
      ...(c.context && typeof c.description === "string" && c.description.trim() !== "" ? { statusDescription: c.description } : {}),
      logTail,
      conclusion: (c.state ?? c.conclusion ?? c.status ?? "").toUpperCase(),
      ...(c.completedAt ? { completedAt: c.completedAt } : {}),
      ...(jobId ? { jobId } : {}),
      ...(logUnavailable === undefined ? {} : { logUnavailable }),
      ...(tailSource ? { tailSource } : {}),
      ...(annotationFallback ? { annotationFallback } : {}),
      ...(annotations.length ? { annotations } : {}),
    });
  }
  // #2918: drop the downstream `ci-gate` aggregator here at the single producer (see withoutDownstreamGateFailure).
  return withoutDownstreamGateFailure(failures);
}

/**
 * W1-T1223 (design i): OpenPrView.cancelledRequiredChecks via sweep.ts's cancelledRequiredCheckNames. jobId comes
 * from URL or externalId; unresolved is a named requeueCheck no-op, never a guess. Run-scoped posts supply an
 * attempt only as aliases of a verified producer job. W1-T2283 (#2794/#2841): requiredContexts must be readable
 * but must not narrow cancellations: ci-gate reports FAILURE when a non-required sibling is CANCELLED.
 */
export function cancelledRequiredChecks(
  rollup: RollupCheck[] | undefined,
  requiredContexts: string[] | undefined,
  headSha?: string,
): CancelledRequiredCheck[] {
  const names = new Set(cancelledRequiredCheckNames(rollup, requiredContexts));
  if (names.size === 0) return [];
  const deduped = dedupeRollupByLatestAttempt(rollup ?? []);
  return deduped
    .filter(c => names.has(c.name ?? c.context ?? "unknown") &&
      (c.state ?? c.conclusion ?? c.status ?? "").toUpperCase() === "CANCELLED" &&
      !(c.externalId ?? "").startsWith("run:") && c.outputSummary === undefined)
    .map((c) => {
      const check: CancelledRequiredCheck = { name: c.name ?? c.context ?? "unknown", jobId: checkJobId(c) };
      const producer = c.detailsUrl?.match(/\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)(?:[/?#]|$)/);
      if (!headSha || !/^[a-f0-9]{40}$/.test(headSha) || c.headSha !== headSha || (c.status ?? "").toUpperCase() !== "COMPLETED" || !producer || producer[2] !== check.jobId) return check;
      const aliases = deduped.flatMap(posted => {
        const id = posted.externalId?.match(/^run:([1-9]\d*):([1-9]\d*):job:([1-9]\d*)$/);
        const name = posted.name ?? posted.context;
        const conclusion = (posted.conclusion ?? posted.state ?? "").toUpperCase();
        if (!name || name === check.name || posted.headSha !== headSha || !id ||
            id[1] !== producer[1] || id[3] !== check.jobId || checkJobId(posted) !== check.jobId ||
            !Number.isSafeInteger(posted.checkRunId) || (posted.checkRunId ?? 0) <= 0 || !Number.isSafeInteger(Number(id[2])) ||
            (conclusion !== "FAILURE" && conclusion !== "CANCELLED") ||
            (posted.status ?? "").toUpperCase() !== "COMPLETED" ||
            posted.outputSummary !== `W1-T4399: reported by this job's ${name} step(s) (outcome(s): cancelled)`) return [];
        return [{ name, attempt: Number(id[2]), checkRunId: posted.checkRunId! }];
      });
      if (aliases.length > 0 && new Set(aliases.map(a => a.attempt)).size === 1) {
        check.explainedFailures = aliases.map(({ name, checkRunId }) => ({ name, checkRunId }));
        check.runAttempt = aliases[0].attempt;
      }
      return check;
    });
}

/**
 * Plan-only filing per OpenPrView.isPlanFiling's ONE positive signal: the emitter's own
 * `pr.opened{plan_only:true}` line for THIS pr_url, never an absent trailer or a plan/**-only diff.
 */
export { isPlanOnlyFilingPr };

/** The sources that prove a head plan-only. */
type PlanFilingProofSource = "emitter-ledger" | "github-files";
type PlanFilingReadSource = PlanFilingProofSource | "unreadable" | "not-plan-only";

/** What a classification row records. `carried-from-*` is an unreadable read that kept the head's earlier proof. */
export type PlanFilingClassificationSource = PlanFilingReadSource | `carried-from-${PlanFilingProofSource}`;

export interface PlanFilingClassification {
  isPlanFiling: boolean;
  /** What this pass read; a carried classification stays `unreadable`, so no reader takes it for a proof. */
  source: PlanFilingReadSource;
  carriedFrom?: PlanFilingProofSource;
}

export interface PlanFilingClassificationEvent {
  prNumber: number;
  headSha: string;
  source: PlanFilingClassificationSource;
}

export type ClassifiedOpenPrView = OpenPrView & { planFilingSource: PlanFilingReadSource };

/** Titles and branch names may nominate a read, but only the emitter record or material paths grant it.
 *  W1-T10334: `proven` is an earlier proof of this same head. An unreadable read keeps it and never adds one. */
export function classifyPlanFiling(
  emitterLedger: boolean,
  files: PlanFilingFileObservation | undefined,
  proven?: PlanFilingProofSource,
): PlanFilingClassification {
  if (emitterLedger) return { isPlanFiling: true, source: "emitter-ledger" };
  if (!files || files.state === "unreadable") {
    return proven ? { isPlanFiling: true, source: "unreadable", carriedFrom: proven } : { isPlanFiling: false, source: "unreadable" };
  }
  // W1-T14902: the one rule, shared with the task-hold resolver so the hold and the board classify a PR alike.
  return planFilingFromChangedFiles(files.paths)
    ? { isPlanFiling: true, source: "github-files" }
    : { isPlanFiling: false, source: "not-plan-only" };
}

/** W1-T10334: each head's complete reading, by ledger path, PR and head, so the read paths of one process share it. `paths`
 *  is the file list that proved a head plan-only: a carried answer without it would lose the plan repairs that read it. */
const planFilingHeadReadings = new Map<string, { source: PlanFilingProofSource | "not-plan-only"; paths?: readonly string[] }>();

/** Keeps a complete reading of one head. A reading that found code is never replaced, so contradicting proofs carry nothing. */
function rememberPlanFilingReading(key: string, source: PlanFilingReadSource, files: PlanFilingFileObservation | undefined): void {
  if (source === "unreadable") return;
  const kept = planFilingHeadReadings.get(key)?.source === "not-plan-only" ? { source: "not-plan-only" as const }
    : { source, ...(source === "github-files" && files?.state === "complete" ? { paths: files.paths } : {}) };
  planFilingHeadReadings.delete(key);
  planFilingHeadReadings.set(key, kept);
  if (planFilingHeadReadings.size > PLAN_FILING_FILE_CACHE_MAX_ENTRIES) {
    planFilingHeadReadings.delete(planFilingHeadReadings.keys().next().value as string);
  }
}

/**
 * W1-T10334: classifies each open PR, and gives an unreadable read the proof another read path has for the same head:
 * a reading this process kept, else the file lists the read paths keep beside the ledger, which outlive a restart. The
 * lists are read with no miss budget, so nothing here asks GitHub. A carried head's file list is put back into `files`.
 */
function* classifyPlanFilingsSteps(
  owner: string, repo: string, ledgerPath: string, raw: readonly RawOpenPr[],
  emitterPlanFilings: ReadonlyMap<number, boolean>, files: Map<number, PlanFilingFileObservation>, fetch: GhApiFetcher,
): Steps<Map<number, PlanFilingClassification>> {
  const headKey = (pr: RawOpenPr) => `${ledgerPath}#${pr.number}@${pr.headRefOid}`;
  const classify = (pr: RawOpenPr) => {
    const reading = planFilingHeadReadings.get(headKey(pr))?.source;
    return classifyPlanFiling(emitterPlanFilings.get(pr.number) === true, files.get(pr.number), reading === "not-plan-only" ? undefined : reading);
  };
  const unknown = raw.filter((pr) => classify(pr).source === "unreadable" && !planFilingHeadReadings.has(headKey(pr)));
  if (unknown.length > 0) {
    const kept = yield* hydratePlanFilingFilesSteps(owner, repo, unknown.map(({ number, headRefOid }) => ({ number, headRefOid })),
      fetch, loadPlanFilingFileCache(dirname(ledgerPath)), { missCap: 0 });
    for (const pr of unknown) {
      const list = kept.get(pr.number);
      rememberPlanFilingReading(headKey(pr), classifyPlanFiling(false, list).source, list);
    }
  }
  return new Map(raw.map((pr) => {
    const classification = classify(pr);
    const paths = classification.carriedFrom && planFilingHeadReadings.get(headKey(pr))?.paths;
    if (paths) files.set(pr.number, { state: "complete", paths, cache: "hit" });
    rememberPlanFilingReading(headKey(pr), classification.carriedFrom ?? classification.source, files.get(pr.number));
    return [pr.number, classification] as const;
  }));
}

function introducedTaskIdsFromPlanPaths(paths: readonly string[]): string[] {
  const ids = new Set<string>();
  for (const path of paths) {
    const match = /^plan\/tasks\.d\/(W\d+-T\d+)-/.exec(path);
    if (match) ids.add(match[1]);
  }
  return [...ids].sort();
}

/**
 * Task identity shared by direct review and the board: an applicable trailer wins; a positive plan-only filing is
 * unattributed; else the run branch.
 */
export { resolveReviewTaskId };

export { PR_PENDING_PLACEHOLDER, usesUntaskedReviewMetadata };

/**
 * W1-T453: a PR's task id from the `Remudero-Task:` trailer, else the `run-<taskId>-*` head ref. No fallback for
 * a plan-only filing (#1527) per {@link classifyPlanFiling} (W1-T3505).
 * Why: docs/forensics/tick-read-worker.md#resolveopenprtaskid
 */
function resolveOpenPrTaskId(pr: RawOpenPr, planOnlyFiling: boolean): string | undefined {
  return resolveReviewTaskId(pr.body ?? "", pr.headRefName, planOnlyFiling, pr.number);
}

/** W1-T15880: a taskless or `unfiled` PR reads its `PR-<n>` rows, never rows keyed by the shared sentinel. */
export function pendingAnswerForPr(taskId: string | undefined, prNumber: number, ledger: ReadonlyArray<Record<string, unknown>>,
  questionLines: ReadonlyArray<Record<string, unknown>>, headRefName?: string): OpenPrView["pendingAnswer"] {
  return operatorVerdictEvidence(reviewLedgerKeyFor(taskId, prNumber), ledger, questionLines, undefined, headRefName);
}

/**
 * MAY THIS ID ESTABLISH DUPLICATE-WORK OWNERSHIP? (W1-T3535)
 *
 * `unfiled` is a BRANCH-SHAPE SENTINEL (W1-T3388, {@link RUN_BRANCH_UNFILED_FORM}), not a task, yet
 * {@link resolveOpenPrTaskId} recovers it from every ad-hoc branch. Supersession then grouped all ad-hoc PRs and
 * the `stale` row closed them (#5411 by #5412, 2026-09-13; #5630/#5631 by #5632, 2026-09-15). Only ownership is
 * narrowed: `unfiled` stays valid for REVIEW/LEDGER attribution.
 */
function isSupersessionOwnerTaskId(taskId: string | undefined): taskId is string {
  return taskId !== undefined && taskId !== UNFILED_RUN_SENTINEL;
}

/** Recover refusal metadata from a review's structured decision verdict, never from the prose `reason`: the sweep
 * needs a closed class before skipping a strike. */
function refusalByClaimFromDecisionVerdict(value: unknown): Map<string, CriterionRefusal> {
  const refusals = new Map<string, CriterionRefusal>();
  if (value === null || typeof value !== "object") return refusals;
  const criteria = (value as { criteria?: unknown }).criteria;
  if (!Array.isArray(criteria)) return refusals;
  for (const entry of criteria) {
    if (entry === null || typeof entry !== "object") continue;
    const candidate = entry as { claim?: unknown; met?: unknown; refusal?: unknown };
    if (candidate.met === false && typeof candidate.claim === "string" && isCriterionRefusal(candidate.refusal)) {
      refusals.set(candidate.claim, candidate.refusal);
    }
  }
  return refusals;
}

/**
 * The latest failing review's unmet criteria from review.posted rows, to ROUTE the disposition without a checkout
 * (the fix rung re-derives the authoritative verdict). Legacy rows lacking execution outcomes stay unknown.
 */
export function unmetFromLedger(lines: ReadonlyArray<Record<string, unknown>>, taskId: string, prUrl?: string): CriterionVerdict[] {
  let claims: string[] = [];
  let reasons: string[] = [];
  let refusals = new Map<string, CriterionRefusal>();
  let proofContext = new Map<string, Partial<CriterionVerdict>>();
  for (const line of lines) {
    if (line.step !== "review.posted") continue;
    if (prUrl === undefined ? line.task_id !== taskId : !reviewRowNamesPr(line, taskId, prUrl)) continue;
    proofContext = new Map();
    if (line.state === "success") { claims = []; reasons = []; refusals = new Map(); continue; }
    if (Array.isArray(line.unmet_criteria)) claims = line.unmet_criteria.map(String);
    if (Array.isArray(line.reasons)) reasons = line.reasons.map(String);
    refusals = refusalByClaimFromDecisionVerdict(line.decision_verdict);
    const decision = line.decision_verdict as { criteria?: unknown } | null | undefined;
    if (Array.isArray(decision?.criteria)) {
      for (const entry of decision.criteria) {
        if (entry === null || typeof entry !== "object") continue;
        const criterion = entry as Partial<CriterionVerdict>;
        if (criterion.met === false && typeof criterion.claim === "string") proofContext.set(criterion.claim, criterion);
      }
    }
  }
  return claims.map((claim, i) => ({
    claim,
    proof: proofContext.get(claim)?.proof ?? "",
    met: false,
    reason: reasons[i] ?? "",
    // Legacy ledger rows can lack this required live-verdict field (W1-T5020).
    proof_exec: proofContext.get(claim)?.proof_exec as CriterionVerdict["proof_exec"],
    ...(typeof proofContext.get(claim)?.proofFailureOutput === "string"
      ? { proofFailureOutput: proofContext.get(claim)!.proofFailureOutput } : {}),
    refusal: refusals.get(claim),
  }));
}

/**
 * The failing review's summary for the CURRENT head ({@link OpenPrView.reviewSummary}), so
 * `namesRule15Refusal`/`namesUnsatisfiableGate` see the real reason. Same matcher as {@link unmetFromLedger} but
 * HEAD-SCOPED; the latest exact-head row wins (success or no summary yields `undefined`).
 */
export function reviewSummaryFromLedger(
  lines: ReadonlyArray<Record<string, unknown>>,
  key: string | undefined,
  prUrl: string,
  headSha: string,
): string | undefined {
  let summary: string | undefined;
  for (const line of lines) {
    if (line.step !== "review.posted" || line.head_sha !== headSha || !reviewRowNamesPr(line, key, prUrl)) continue;
    const verdict = line.decision_verdict as { summary?: unknown } | null | undefined;
    const text = typeof line.failure_reason === "string" ? line.failure_reason : verdict?.summary;
    summary = line.state === "failure" && typeof text === "string" && text !== "" ? text : undefined;
  }
  return summary;
}

/**
 * W1-T923: a failing review's named remedy from the ledger's structured `reasons` (never `failure_reason` or
 * `failure_class`). Exactly one reason is copied; two or more name a choice, none yields `[]`. See
 * {@link actionableGateFailuresFromReasons}. Why: docs/forensics/tick-read-worker.md#actionablegatefailuresfromledger
 */
function actionableGateFailuresFromLedger(lines: ReadonlyArray<Record<string, unknown>>, key: string, prUrl?: string): ActionableGateFailure[] {
  let unmetCount = 0;
  let reasons: string[] = [];
  for (const line of lines) {
    if (line.step !== "review.posted") continue;
    if (prUrl === undefined ? line.task_id !== key : !reviewRowNamesPr(line, key, prUrl)) continue;
    if (line.state === "success") { unmetCount = 0; reasons = []; continue; }
    unmetCount = Array.isArray(line.unmet_criteria) ? line.unmet_criteria.length : 0;
    reasons = Array.isArray(line.reasons) ? line.reasons.map(String) : [];
  }
  if (unmetCount > 0) return [];
  return actionableGateFailuresFromReasons(reasons);
}

function instrumentEntanglementFromLedger(
  lines: ReadonlyArray<Record<string, unknown>>,
  key: string,
  prUrl: string,
  headSha: string,
  inputDigest: string,
): InstrumentEntanglementPaths | undefined {
  let result: InstrumentEntanglementPaths | undefined;
  for (const line of lines) {
    if (
      line.step !== "review.posted" ||
      !reviewRowNamesPr(line, key, prUrl) ||
      line.head_sha !== headSha ||
      line.review_input_digest !== inputDigest
    ) {
      continue;
    }
    result = undefined;
    if (line.state !== "failure" || line.failure_class !== "instrument_entangled") continue;
    const verdict = line.decision_verdict;
    if (verdict === null || typeof verdict !== "object") continue;
    const structured = verdict as { instrumentEntangled?: unknown; instrumentEntanglementPaths?: unknown };
    if (
      structured.instrumentEntangled !== true ||
      !usableInstrumentEntanglementPaths(structured.instrumentEntanglementPaths)
    ) {
      continue;
    }
    result = {
      instrumentPaths: [...structured.instrumentEntanglementPaths.instrumentPaths],
      srcPaths: [...structured.instrumentEntanglementPaths.srcPaths],
    };
  }
  return result;
}

/** W1-T3309: the last Rule-25 refusal for THIS PR that reached the prerequisite-worker arm. Not `head_sha`-scoped
 * (a new head can keep the same entanglement); keyed on `pr_url`. A malformed newer row clears the value. */
function previousInstrumentEntanglementFromLedger(
  lines: ReadonlyArray<Record<string, unknown>>,
  key: string,
  prUrl: string,
): InstrumentEntanglementPaths | undefined {
  let result: InstrumentEntanglementPaths | undefined;
  for (const line of lines) {
    if (line.step !== "fix.instrument_entangled" || !reviewRowNamesPr(line, key, prUrl)) continue;
    result = undefined;
    const candidate = { instrumentPaths: line.instrument_paths, srcPaths: line.src_paths };
    if (!usableInstrumentEntanglementPaths(candidate)) continue;
    result = {
      instrumentPaths: [...candidate.instrumentPaths],
      srcPaths: [...candidate.srcPaths],
    };
  }
  return result;
}

/**
 * Fix strikes already attempted for a PR. W1-T78 made `fix.dispatch`/`fix.review` lines carry the real task id, so
 * counting the old `sweep.disposed` proxy too would double-count and starve the answered-PR extra strike
 * (`strikeCapForAnswer`). W1-T2788: counted per head generation via {@link fixLedgerRowsForHead}.
 */
/**
 * The regime of the CURRENT verdict (W1-T199), from the latest `review.posted` `proof_exec`: keyword-era strikes
 * are amnestied only when the verdict now acted on is itself evidence.
 */
export function currentStrikeRegimeFor(lines: ReadonlyArray<Record<string, unknown>>, taskId: string | undefined): StrikeRegime {
  if (!taskId) return "keyword_only";
  let latest: Record<string, unknown> | undefined;
  for (const line of lines) {
    if (line.step === "review.posted" && line.task_id === taskId) latest = line;
  }
  const pe = latest?.proof_exec;
  if (!Array.isArray(pe)) return "keyword_only";
  return pe.some((x) => x !== "not_executable") ? "executed" : "keyword_only";
}

/**
 * The verdict regime a strike was spent against (W1-T199): `"executed"` means a proof RAN; `"keyword_only"` means
 * none did, including every untagged historical `fix.dispatch` line.
 */
export type StrikeRegime = "executed" | "keyword_only";

/**
 * Strikes that COUNT toward the cap under `currentRegime` (W1-T199). `fix.dispatch` is append-only, so keyword-only
 * strikes would gate the rung forever even after the executor converged (PR #457 merged; #449/#452 refused).
 * Under `"executed"` keyword-only strikes are not counted; under `"keyword_only"` all count, so the bound never
 * vanishes. Current-regime strikes always count, and the ledger is never mutated.
 */
export function priorStrikesFor(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string | undefined,
  currentRegime: StrikeRegime = "keyword_only",
  currentHeadSha?: string,
): number {
  return fixRoundTally(lines, taskId, currentHeadSha, currentRegime).strikes;
}

/**
 * W1-T78: what each strike TRIED, ledger truth only. `fix.dispatch` opens a strike, `fix.review` (after green CI)
 * records its outcome; unmatched strikes never reached review. W1-T2788: same head generation as the cap.
 */
export function deriveStrikeHistory(
  lines: ReadonlyArray<Record<string, unknown>>,
  taskId: string | undefined,
  currentHeadSha?: string,
): StrikeAttempt[] {
  if (!taskId) return [];
  const byStrike = new Map<number, StrikeAttempt>();
  for (const line of fixLedgerRowsForHead(lines, taskId, currentHeadSha)) {
    const strike = typeof line.strike === "number" ? line.strike : undefined;
    if (strike === undefined) continue;
    if (line.step === "fix.dispatch") {
      const unmetClaims = Array.isArray(line.unmet_claims) && line.unmet_claims.every((claim) => typeof claim === "string")
        ? line.unmet_claims.map((claim) => String(claim))
        : undefined;
      byStrike.set(strike, {
        strike,
        round: line.round === "fresh" ? "fresh" : "resume",
        unmetCount: typeof line.unmet_count === "number" ? line.unmet_count : 0,
        ...(unmetClaims === undefined ? {} : { unmetClaims }),
        ciGreen: false,
      });
    } else if (line.step === "fix.review") {
      const existing = byStrike.get(strike);
      if (existing) {
        existing.ciGreen = true; // fix.review only ever runs once CI is green
        existing.reviewState = line.state === "success" ? "success" : "failure";
      }
    }
  }
  return [...byStrike.values()].sort((a, b) => a.strike - b.strike);
}

/**
 * `plan/questions.ndjson`, read fresh for {@link operatorVerdictEvidence}: a LOCAL file, never GitHub (W1-T435).
 * Best-effort: absent, malformed or torn lines are skipped, never thrown.
 */
export function readQuestionsNdjson(root: string): Array<Record<string, unknown>> {
  const path = join(root, "plan", "questions.ndjson");
  if (!existsSync(path)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // torn/malformed line: skip it, never take out the whole read (as readLedgerLines' `torn` handling).
    }
  }
  return out;
}

const openPrViewPlans = new WeakMap<(root: string) => Plan, { path: string; identity: string; plan: Plan }>();

function openPrPlanIdentity(path: string): { kind: "readable"; identity: string } | { kind: "unreadable"; reason: string } {
  const identity = planFilesIdentity(path);
  if (identity.split("\n").some((line) => line === "-" || line.endsWith("=-"))) {
    return { kind: "unreadable", reason: "plan file metadata is unavailable" };
  }
  try {
    // W1-T6247: distinguish an unreadable listing from planFilesIdentity's empty-directory fallback.
    readdirSync(join(dirname(path), "tasks.d"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "unreadable", reason: String(err) };
  }
  return { kind: "readable", identity };
}

interface OpenPrViewReads {
  read: GhApiFetcher;
  dependencyIdentityRead?: GhApiFetcher;
  openPrRows: () => unknown;
  ciFailures: (owner: string, repo: string, rollup: RollupCheck[] | undefined) => CiFailure[] | Promise<CiFailure[]>;
  requiredContexts: (owner: string, repo: string) => RequiredContextsRead | Promise<RequiredContextsRead>;
  /** W1-T12530: the async driver runs one stage's per-PR reads at once. */
  concurrent?: true;
  baseTip?: () => string | undefined | Promise<string | undefined>;
  /** The ops catalog a review reads an ops-filed task's contract from; absent, only the public plan is read. */
  opsCatalog?: () => OpsCatalogSnapshot | undefined | Promise<OpsCatalogSnapshot | undefined>;
}

/** W1-T12530: per-PR stage answers kept across passes, each under the inputs its read took. */
export interface OpenPrStageReuse {
  readonly entries: Map<string, { key: string; values: unknown }>;
}

export function createOpenPrStageReuse(): OpenPrStageReuse {
  return { entries: new Map() };
}

interface PrStageContext {
  reuse: OpenPrStageReuse | undefined;
  concurrent: boolean;
  read: GhApiFetcher;
  keyFor: (prNumber: number, input: unknown) => string | undefined;
}

/** W1-T12530: one stage's per-PR reads; reused only under the same key after a successful read. `reusable: false`
 *  marks an answer that can change under the key. */
function* perPrStageSteps<C extends { number: number }, V>(
  ctx: PrStageContext,
  stage: string,
  candidates: readonly C[],
  run: (candidate: C, read: GhApiFetcher) => Steps<V>,
  reusable: ((value: V) => boolean) | false = () => true,
): Steps<V[]> {
  const one = function* (candidate: C): Steps<V> {
    const id = `${stage}\0${candidate.number}`;
    const key = reusable === false ? undefined : ctx.keyFor(candidate.number, candidate);
    const held = key === undefined ? undefined : ctx.reuse?.entries.get(id);
    if (held !== undefined && held.key === key) return held.values as V;
    let failed = false;
    const read: GhApiFetcher = (args, onRateLimit) => {
      try {
        const answer = ctx.read(args, onRateLimit);
        return answer instanceof Promise ? answer.catch((error: unknown) => { failed = true; throw error; }) : answer;
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const value = yield* run(candidate, read);
    if (key !== undefined && !failed && reusable !== false && reusable(value)) ctx.reuse?.entries.set(id, { key, values: value });
    else ctx.reuse?.entries.delete(id);
    return value;
  };
  if (ctx.concurrent) return (yield* step(() => Promise.all(candidates.map((c) => runStepsAsync(one(c)))))) as V[];
  const out: V[] = [];
  for (const candidate of candidates) out.push(yield* one(candidate));
  return out;
}

function byCandidate<V>(candidates: readonly { number: number }[], values: readonly (V | undefined)[]): Map<number, V> {
  const out = new Map<number, V>();
  candidates.forEach((c, i) => { const v = values[i]; if (v !== undefined) out.set(c.number, v); });
  return out;
}

function boardCiGateSource(owner: string, repo: string, ledgerPath: string): CiGateRequiredSource {
  let self: ReturnType<typeof resolveOwnerRepo> | undefined;
  try {
    self = resolveOwnerRepo();
  } catch (error) {
    if (!(error instanceof OwnerRepoUnresolvableError)) throw error;
  }
  // Direct view builders receive the canonical <config root>/state ledger path.
  return resolveCiGateRequiredSource({ owner, repo }, {
    self, selfRoot: repoRoot, configRoot: dirname(dirname(ledgerPath)),
  });
}

export function* openPrViewSteps(
  owner: string,
  repo: string,
  ledgerPath: string,
  // APPENDED LAST and defaulted so positional callers don't shift; injectable so tests can reach the merge-state wiring.
  deps: {
    openPrRows?: OpenPrRest[];
    observeOpenPrList?: (list: OpenPrList) => void;
    fetch?: GhApiFetcher;
    requiredContexts?: (owner: string, repo: string) => string[] | undefined;
    /**
     * PACES this enumeration against the daemon's other burst reads (W1-T468). Absent means no gap;
     * `buildSweepHook` threads the instance shared with `buildBatchedGithub`.
     */
    pacer?: GhCallPacer;
    /** Injectable seams for the checked-in ci-gate contract and its already-fetched red evidence. */
    readCiGateRequired?: (root: string) => string[];
    ciGateSource?: CiGateRequiredSource;
    log?: (step: string, fields: Record<string, unknown>) => void;
    fetchCiFailureEvidence?: typeof fetchCiFailures;
    readReviewTaskHold?: typeof readTaskDispatchHold;
    /** Local-only owner probe; never performs a GitHub read. */
    assessPendingOwner?: (record: PendingReviewStatusRecord) => PendingReviewOwnerAssessment;
    /** Process-lifetime complete-read cache; the daemon owns one for all of its poll passes. */
    planFilingFileCache?: PlanFilingFileCache;
    /** Explicit per-pass read bound; absent, learn it from hydration timings and the read plane. */
    planFilingFileMissCap?: number;
    /** Bounded classification telemetry; production de-duplicates unchanged head/source pairs. */
    onPlanFilingClassification?: (event: PlanFilingClassificationEvent) => void;
    /** W1-T3283: main-plan read for branch-derived trailer repair; injectable so the unreadable-plan arm is testable.
     *  Omitted, `loadPlan`. */
    readMainPlan?: (root: string) => Plan;
    /** W1-T18904: the plan the caller already holds for its target. Read once per call and never kept, so no plan file
     *  is read or checked; it comes before `readMainPlan`. Throwing reads as an unreadable plan, never as core's. */
    heldPlan?: () => Plan;
    /** Plan-file location for identity checks and the default loader; omitted uses the checkout. */
    mainPlanPath?: string;
    /** W1-T3585: the daemon's own freshly-derived merged set, so {@link currentPlanIneligibilityReason} resolves unmet
     *  deps as `isDispatchEligible` would. Omitted: `planResequenceIneligible` stays `undefined` (fail closed). */
    isMerged?: MergedResolver;
    readCredited?: (path: string, opts: { candidates: ReadonlySet<string> }) =>
      { credited: ReadonlySet<string> } | Promise<{ credited: ReadonlySet<string> }>;
    stageReuse?: OpenPrStageReuse;
    /** W1-T12530: each stage's wall time is added here, for `sweep_light.pre_review_timing`. */
    stagesMs?: Record<string, number>;
  } = {},
  io: OpenPrViewReads,
): Steps<ClassifiedOpenPrView[]> {
  const fetch = io.read;
  let stageStart = systemClock.now();
  const lap = (stage: string) => {
    const now = systemClock.now();
    const elapsedMs = now - stageStart;
    if (deps.stagesMs) deps.stagesMs[stage] = (deps.stagesMs[stage] ?? 0) + elapsedMs;
    stageStart = now;
    return elapsedMs;
  };
  const assessPendingOwner =
    deps.assessPendingOwner ??
    ((record: PendingReviewStatusRecord) => assessPendingReviewOwner(record, { isPidAlive: defaultIsPidAlive }));
  const list = (deps.openPrRows ?? (yield* step(io.openPrRows))) as OpenPrList;
  deps.observeOpenPrList?.(list);
  const raw: RawOpenPr[] = list;
  lap("open_pr_list");
  let baseTip: string | undefined;
  let baseTipUnreadable: string | undefined;
  if (deps.stageReuse && io.baseTip) {
    try { baseTip = yield* step(io.baseTip); } catch (error) {
      // An unreadable base tip only turns reuse off for this pass: every PR reads again.
      baseTipUnreadable = String(error);
    }
    lap("base_tip");
  }
  const byNumber = new Map(raw.map((pr) => [pr.number, pr]));
  const stageCtx: PrStageContext = {
    reuse: deps.stageReuse, concurrent: io.concurrent === true, read: fetch,
    keyFor: (prNumber, input) => {
      const pr = byNumber.get(prNumber);
      if (!deps.stageReuse || baseTipUnreadable !== undefined || baseTip === undefined || !pr || (pr as { rollupUnreadable?: true }).rollupUnreadable) return undefined;
      const rollup = createHash("sha256").update(JSON.stringify(pr.statusCheckRollup ?? null)).digest("hex");
      return JSON.stringify([pr.headRefOid, baseTip, rollup, pr.updatedAt, input]);
    },
  };
  const ledger = liveLedgerRowsNow(ledgerPath);
  // W1-T435: the same pass also derives `pendingAnswer` from answered clarifications, a local file read.
  const questionLines = readQuestionsNdjson(repoRoot);
  lap("ledger_read");
  // W1-T103: branch protection's required-contexts list, read ONCE per pass (see checksStateFromRollup).
  // W1-T2399: the CLASSIFIED read keeps a failure's reason; `deps.requiredContexts` answers the old shape and is
  // wrapped, so only the real path can produce an `unreadable` cause.
  const requiredRead: RequiredContextsRead = deps.requiredContexts
    ? ((r) => (r && r.length > 0 ? ({ kind: "contexts", contexts: r } as const) : ({ kind: "none" } as const)))(
        deps.requiredContexts(owner, repo),
      )
    : yield* step(() => io.requiredContexts(owner, repo));
  const requiredContexts = requiredRead.kind === "contexts" ? requiredRead.contexts : undefined;
  // W1-T2399: the read failure's cause, hoisted so the view can assign the key unconditionally.
  const requiredContextsReadFailure =
    requiredRead.kind === "unreadable" ? { branch: requiredRead.branch, reason: requiredRead.reason } : undefined;
  // W1-T2599: one checked-out contract read per board build, never one filesystem or API read per PR.
  let ciGateRequired: string[];
  let postedGates: string[] = [];
  if (deps.readCiGateRequired) {
    ciGateRequired = deps.readCiGateRequired(deps.ciGateSource?.checkoutRoot ?? repoRoot);
  } else {
    const source = deps.ciGateSource ?? boardCiGateSource(owner, repo, ledgerPath);
    const contractLog = deps.log ?? ((step: string, fields: Record<string, unknown>) => console.error(`${step} ${JSON.stringify(fields)}`));
    ciGateRequired = readCiGateRequiredNames(source, contractLog);
    // W1-T10818: from the same checkout, and only when it names a required check that could be a posted gate.
    if (ciGateRequired.length > 0) postedGates = readPostedGates(source, contractLog);
  }
  lap("required_contexts");
  let mainPlan: Plan | undefined;
  const mainPlanPath = deps.mainPlanPath ?? join(repoRoot, "plan", "tasks.yaml");
  const planReader = deps.readMainPlan ?? loadPlan;
  try {
    if (deps.heldPlan) {
      mainPlan = deps.heldPlan();
    } else {
      const observation = openPrPlanIdentity(mainPlanPath);
      const identity = observation.kind === "readable" ? observation.identity : undefined;
      const held = openPrViewPlans.get(planReader);
      if (identity !== undefined && held?.path === mainPlanPath && held.identity === identity) {
        mainPlan = held.plan;
      } else {
        openPrViewPlans.delete(planReader);
        mainPlan = deps.readMainPlan ? deps.readMainPlan(repoRoot) : loadPlan(mainPlanPath);
        if (identity !== undefined) openPrViewPlans.set(planReader, { path: mainPlanPath, identity, plan: mainPlan });
      }
    }
  } catch {
    // An unreadable local plan only disables branch-derived trailer repair for this pass.
    mainPlan = undefined;
  }
  lap("plan_read");

  // W1-T2864: the local emitter receipt is the zero-request positive; other PRs use the bounded REST hydrator.
  const emitterPlanFilings = new Map(raw.map((pr) => [pr.number, isPlanOnlyFilingPr(ledger, pr.url)]));
  const planFilingFileCache = deps.planFilingFileCache ?? createPlanFilingFileCache();
  const filingCandidates = raw
    .filter((pr) => emitterPlanFilings.get(pr.number) !== true)
    .map((pr) => ({
      number: pr.number, headRefOid: pr.headRefOid, nominated: resolveOpenPrTaskId(pr, false) === undefined,
    }));
  const uncachedHeads = filingCandidates.filter((pr) =>
    !planFilingFileCache.entries.has(`${owner}/${repo}#${pr.number}@${pr.headRefOid}`)).length;
  const installation = githubInstallationBudget();
  const inputs = {
    uncachedHeads,
    readCostMs: planFilingFileReadCost(ledger, `${owner}/${repo}`),
    cadenceMs: ghReadCadenceWindowS() * 1000,
    readGapMs: installation.readGapMs(),
    quotaReads: installation.admit().ok ? installation.remainingAllowance() : 0,
  };
  const learned = derivePlanFilingFileMissCap(inputs);
  const quotaCap = inputs.quotaReads ?? Infinity;
  const missCap = Math.min(deps.planFilingFileMissCap ?? learned.bound, quotaCap);
  const planFilingFiles = yield* hydratePlanFilingFilesSteps(
    owner, repo, filingCandidates, fetch, planFilingFileCache, { missCap },
  );
  const hydrationElapsedMs = lap("plan_filing_files");
  const attemptedReads = [...planFilingFiles.values()].filter((observation) =>
    observation.state === "complete" ? observation.cache === "miss" : observation.reason !== "per-pass-cap").length;
  // Through the caller's log: a view built without one leaves the ledger as it found it.
  deps.log?.("sweep.plan_filing_file_bound", {
    repository: `${owner}/${repo}`, bound: missCap,
    read_timing: { elapsed_ms: hydrationElapsedMs, reads: attemptedReads },
    inputs: { ...inputs, readCostMs: inputs.readCostMs ?? null, quotaReads: inputs.quotaReads ?? null },
    sources: {
      uncachedHeads: "open PR heads minus emitter receipts and head-keyed planFilingFileCache.entries",
      readCostMs: "sweep.plan_filing_file_bound ledger read_timing: plan_filing_files hydration elapsed_ms / reads",
      cadenceMs: "ghReadCadenceWindowS()",
      readGapMs: "githubInstallationBudget().readGapMs()",
      quotaReads: "githubInstallationBudget().admit() and remainingAllowance()",
    },
    basis: deps.planFilingFileMissCap !== undefined ? "explicit" : learned.fallback.length > 0 ? "fallback" : "learned",
    fallback_inputs: learned.fallback,
    fallback_bound: learned.fallback.length > 0 ? Math.min(learned.bound, quotaCap) : null,
  });
  const dependencyMainIdentities = yield* hydrateDependencyMainIdentitiesSteps(
    owner, repo, raw, planFilingFiles, io.dependencyIdentityRead ?? fetch, planFilingFileCache,
  );
  lap("dependency_identities");
  const planFilingClassifications = yield* classifyPlanFilingsSteps(
    owner, repo, ledgerPath, raw, emitterPlanFilings, planFilingFiles, fetch,
  );
  for (const pr of raw) {
    const { source, carriedFrom } = planFilingClassifications.get(pr.number)!;
    deps.onPlanFilingClassification?.({ prNumber: pr.number, headSha: pr.headRefOid, source: carriedFrom ? `carried-from-${carriedFrom}` : source });
  }

  // MERGE STATE: the LIST endpoint omits `mergeable_state`, so one bounded, hard-capped follow-up fetch per PR (see
  // hydrateMergeStates; median 1, p95 6, max 23 over 5,735 sweeps). An exhausted budget leaves `undefined`.
  const mergeCandidates = raw.slice(0, MERGE_STATE_HYDRATION_CAP).map((p) => ({ number: p.number }));
  const mergeStateObservations = byCandidate(mergeCandidates, yield* perPrStageSteps(stageCtx, "merge_states", mergeCandidates,
    function* (c, read): Steps<MergeStateObservation | undefined> {
      return (yield* hydrateMergeStateObservationsSteps(owner, repo, [c.number], read)).get(c.number);
    },
    // GitHub answers `unknown` while it computes mergeability; only a computed state is reused.
    (observation) => observation?.state !== undefined));
  lap("merge_states");
  const mergeStates = new Map(
    [...mergeStateObservations]
      .filter(([, observation]) => observation.state !== undefined)
      .map(([number, observation]) => [number, observation.state!] as const),
  );

  // CONFLICT EVIDENCE (W1-T984): a second bounded fetch, only for PRs just confirmed `dirty`; "main" is the one
  // merge target, as in `ghPrCreateFillCommand`.
  const dirtyPrs = raw.filter((p) => mergeStates.get(p.number) === "dirty").map((p) => ({ number: p.number, headRefOid: p.headRefOid }));
  const mergeConflictGaps = new Map<number, string>();
  for (const p of dirtyPrs.slice(MERGE_STATE_HYDRATION_CAP)) {
    mergeConflictGaps.set(p.number, `over the ${MERGE_STATE_HYDRATION_CAP}-PR conflict-evidence cap this pass`);
  }
  const conflictCandidates = dirtyPrs.slice(0, MERGE_STATE_HYDRATION_CAP);
  const conflictRuns = yield* perPrStageSteps(stageCtx, "merge_conflicts", conflictCandidates, function* (c, read) {
    const gaps = new Map<number, string>();
    const evidence = (yield* hydrateMergeConflictEvidenceSteps(owner, repo, "main", [c], read, undefined, gaps)).get(c.number);
    return { evidence, gap: gaps.get(c.number) };
  }, (run) => run.gap === undefined);
  const mergeConflicts = byCandidate(conflictCandidates, conflictRuns.map((run) => run.evidence));
  for (const [n, gap] of byCandidate(conflictCandidates, conflictRuns.map((run) => run.gap))) mergeConflictGaps.set(n, gap);
  lap("merge_conflicts");

    // WORKFLOW RUNS (W1-T2340, producer of `OpenPrView.workflowRuns`): only `pending` heads, the population of
    // `stalledRunReason`, and jobs only for concluded runs. W1-T18622: and only those whose jobs the loaded checks
    // still show unfinished. One read per pass, no loop or wait.
    const pendingPrs = raw
      .filter((p) => checksStateFromRollup(p.statusCheckRollup, requiredContexts) === "pending")
      .map((p) => ({ number: p.number, headRefOid: p.headRefOid, unfinishedRuns: runsWithUnfinishedJobs(p.statusCheckRollup) }));
    const runCandidates = pendingPrs.slice(0, WORKFLOW_RUN_HYDRATION_CAP);
    const workflowRuns = byCandidate(runCandidates, yield* perPrStageSteps(stageCtx, "workflow_runs", runCandidates,
      function* (c, read) { return (yield* hydrateWorkflowRunsSteps(owner, repo, [c], read)).get(c.number); }, false));
    lap("workflow_runs");

  // supersededBy: the HIGHEST-numbered other open PR crediting the same task.
  const byTask = new Map<string, number[]>();
  for (const pr of raw) {
    // W1-T3505: the same classification the view stamps as `isPlanFiling`, not the narrower emitter-only
    // `isPlanOnlyFilingPr`, which misses a `github-files` filing.
    const t = resolveOpenPrTaskId(pr, planFilingClassifications.get(pr.number)?.isPlanFiling ?? false);
    // W1-T3535: the sentinel is not an owner (see isSupersessionOwnerTaskId), else every ad-hoc PR groups together.
    if (!isSupersessionOwnerTaskId(t)) continue;
    (byTask.get(t) ?? byTask.set(t, []).get(t)!).push(pr.number);
  }

  // W1-T2384: SCOPED SET of PRs already flagged by the arithmetic (as `dirtyPrs`), measured single-digit, so
  // two calls each and never N+1 over the board.
  const supersededPrs: { number: number; supersededBy: number; taskId: string }[] = [];
  for (const pr of raw) {
    // W1-T3505: see the `byTask` loop above — the classified boolean, not the emitter-only one.
    const t = resolveOpenPrTaskId(pr, planFilingClassifications.get(pr.number)?.isPlanFiling ?? false);
    // W1-T3535: the same exclusion restated: an unfiled PR must never reach `hydrateSupersessionVerdicts`.
    if (!isSupersessionOwnerTaskId(t)) continue;
    const peers = byTask.get(t) ?? [];
    const newest = peers.length ? Math.max(...peers) : pr.number;
    if (newest > pr.number) supersededPrs.push({ number: pr.number, supersededBy: newest, taskId: t });
  }
  const supersededCandidates = supersededPrs.slice(0, MERGE_STATE_HYDRATION_CAP);
  // Not reused: the verdict also reads the newer PR, whose head is not in this PR's key.
  const supersessionVerdicts = byCandidate(supersededCandidates, yield* perPrStageSteps(stageCtx, "supersession",
    supersededCandidates, function* (c, read) {
      return (yield* hydrateSupersessionVerdictsSteps(owner, repo, [c], read, isInPlanScope)).get(c.number);
    }, false));
  lap("supersession");

  // W1-T3704: the CURRENT side of the review-reuse comparison, hydrated only for already-orphaned PRs: a compare per
  // open PR would trip GitHub's secondary (cadence) limit, and only orphans reach the reuse rows. The test is the
  // same `reviewOrphansFor` call over the same ledger as the per-PR walk, so it cannot disagree.
  const reviewOrphanedPrs = raw
    .filter((pr) => {
      const t = resolveOpenPrTaskId(pr, planFilingClassifications.get(pr.number)?.isPlanFiling ?? false);
      return reviewOrphansFor(ledger, reviewLedgerKeyFor(t, pr.number), pr.headRefOid, undefined, pr.url).orphanedByPush;
    })
    .map((pr) => ({ number: pr.number, headRefOid: pr.headRefOid }));
  const reviewReuseCurrent = byCandidate(reviewOrphanedPrs, yield* perPrStageSteps(stageCtx, "review_reuse",
    reviewOrphanedPrs, function* (c, read) {
      return (yield* hydrateReviewReuseFactsSteps(
        owner, repo, "main", [c], read, undefined,
        (prNumber, reason) => {
          const pr = raw.find((candidate) => candidate.number === prNumber)!;
          appendLedger(ledgerPath, {
            run_id: `sweep-review-reuse-${systemClock.now()}`, task_id: "SWEEP", lane: "sweep",
            step: "sweep.review_reuse_unreadable", pr_number: prNumber, pr_url: pr.url,
            head_sha: pr.headRefOid, reason,
          });
        },
      )).get(c.number);
    }));
  lap("review_reuse");
  // An ops-filed task is absent from the public plan, so recompute its contract from the ops catalog record
  // (findTaskInCatalogs), else refreshed heads read reuse_refused "contract" (#22048). Read once, only when needed.
  const needsOpsContract = io.opsCatalog !== undefined && reviewOrphanedPrs.some((c) => {
    const pr = raw.find((candidate) => candidate.number === c.number)!;
    const t = resolveOpenPrTaskId(pr, planFilingClassifications.get(pr.number)?.isPlanFiling ?? false);
    return t !== undefined && !usesUntaskedReviewMetadata(t, pr.headRefName) && mainPlan?.byId.has(t) !== true;
  });
  let opsContractCatalog: OpsCatalogSnapshot | undefined;
  if (needsOpsContract) {
    try {
      opsContractCatalog = yield* step(() => io.opsCatalog!());
    } catch {
      // An unread catalog collapses to the public-plan read: a full review, and the attempt row's reuse_refused
      // "contract" names it.
      opsContractCatalog = undefined;
    }
  }
  const opsContractPlan = opsContractCatalog?.outcome === "ok" ? opsContractCatalog.plan : undefined;
  // An unarmed plan PR is never armed (W1-T5615), so its human hold is read here or never.
  const holdCandidateFacts = (pr: RawOpenPr) => {
    const files = planFilingFiles.get(pr.number);
    return {
      autoMergeArmed: pr.autoMergeRequest != null,
      isDraft: pr.isDraft,
      checksState: checksStateFromRollup(pr.statusCheckRollup, requiredContexts),
      reviewState: reviewStateFromRollup(pr.statusCheckRollup),
      mergeable: mergeStateObservations.get(pr.number)?.mergeable,
      mergeableState: mergeStateObservations.get(pr.number)?.mergeableState,
      isPlanFiling: planFilingClassifications.get(pr.number)?.isPlanFiling ?? false,
      changedFiles: files?.state === "complete" ? files.paths : undefined,
    };
  };
  const scannerAll = raw
    .filter((pr) => isHumanHoldCandidate(holdCandidateFacts(pr)))
    .map((pr) => ({
      number: pr.number, headSha: pr.headRefOid, merge: mergeStateObservations.get(pr.number),
      ...(isScannerBlockerCandidate(holdCandidateFacts(pr)) ? {} : { holdOnly: true as const }),
    }));
  // The hydrator's own order: armed candidates take the cap first.
  const scannerCandidates = [...scannerAll.filter((c) => c.holdOnly !== true), ...scannerAll.filter((c) => c.holdOnly === true)]
    .slice(0, SCANNER_BLOCKER_HYDRATION_CAP);
  // Not reused: a person can dismiss a scanner alert without changing this PR's key.
  const scannerBlockers = byCandidate(scannerCandidates, yield* perPrStageSteps(stageCtx, "scanner_blockers", scannerCandidates,
    function* (c, read) { return (yield* hydrateScannerBlockerObservationsSteps(owner, repo, [c], read)).get(c.number); }, false));
  lap("scanner_blockers");

  // W1-T11153: admission puts a PR a person must clear last, so read the review queue's CHANGES_REQUESTED holds.
  const holdCandidates = raw
    .filter((pr) => isReviewQueueHoldCandidate(holdCandidateFacts(pr)) && !isHumanHoldCandidate(holdCandidateFacts(pr)))
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.number - b.number)
    .map((pr) => ({ number: pr.number, headSha: pr.headRefOid }))
    .slice(0, REVIEW_QUEUE_HOLD_READ_CAP);
  // Keep the classified read until reuse is decided: the map-only hydrator makes unreadable look empty, and caching
  // that would hide recovery.
  const holdReads = yield* perPrStageSteps(stageCtx, "review_queue_holds", holdCandidates,
    function* (c, read) {
      try {
        const reviews = yield* step(() => read(pullReviewsRestArgs(owner, repo, c.number)));
        const observation = classifyChangesRequested(c, reviews);
        return { hold: observation?.kind === "changes-requested" ? observation : undefined,
          readable: observation?.kind !== "ambiguous" };
      } catch {
        // An unreadable reviews page is not "no hold": readable:false keeps the result out of the reuse cache.
        return { hold: undefined, readable: false };
      }
    }, (result) => result.readable);
  const reviewQueueHolds = byCandidate(holdCandidates, holdReads.map((result) => result.hold));
  lap("review_queue_holds");

  // W1-T5633: heads whose latest `CodeQL` check failed have open high alerts read, unless already ruled terminal.
  // W1-T9731: so do heads whose newest arm was refused on a new high alert.
  // #14202: and heads whose security-merge-policy status is blocked, armed or not.
  const codeqlCandidates = raw
    .filter((pr) => pr.isDraft !== true &&
      codeqlAlertsReadDue(ledger, pr.number, pr.headRefOid, codeqlCheckFailed(pr.statusCheckRollup) ||
        securityMergePolicyRefusal(pr.statusCheckRollup)?.state === "blocked") &&
      !codeScanningHeadSettled(ledger, pr.number, pr.headRefOid))
    .map((pr) => ({ number: pr.number, headSha: pr.headRefOid }))
    .slice(0, CODEQL_HEAD_ALERT_HYDRATION_CAP);
  const codeqlHeadAlerts = byCandidate(codeqlCandidates, yield* perPrStageSteps(stageCtx, "codeql_alerts", codeqlCandidates,
    function* (c, read) { return (yield* hydrateCodeqlHeadAlertsSteps(owner, repo, [c], read)).get(c.number); }, false));
  lap("codeql_alerts");

  const redCandidates: { number: number; rollup: RollupCheck[] | undefined }[] = [];
  for (const pr of raw) {
    const redRequiredChecks = redQualityGateNames(pr.statusCheckRollup, ciGateRequired);
    const red = checksStateFromRollup(pr.statusCheckRollup, requiredContexts) === "red";
    if (!red && redRequiredChecks.length === 0) continue;
    redCandidates.push({ number: pr.number, rollup: red ? pr.statusCheckRollup : earlyRedEvidenceRollup(pr.statusCheckRollup, redRequiredChecks) });
  }
  const ciRuns = yield* perPrStageSteps(stageCtx, "ci_failures", redCandidates,
    function* (c) { return yield* step(() => io.ciFailures(owner, repo, c.rollup)); },
    // A log that could not be read is read again next pass.
    (failures) => Array.isArray(failures) && failures.every((f) => f.logUnavailable === undefined || f.logUnavailable.kind === "no-job-id"));
  const ciFailuresByPr = new Map<number, CiFailure[] | undefined>(redCandidates.map((c, i) => [c.number, ciRuns[i]]));
  lap("ci_failures");

  // W1-T14035: a pending status naming no run is an old hold; only GitHub's status order can tie it to a run
  // (reviewPendingStatusRunId). Read for heads with a hold row and (W1-T14177) every pending claim.
  const holdHeads = new Set(ledger.filter((l) => l.step === "review.posted" && l.state === "pending").map((l) => l.head_sha));
  const historyCandidates = raw.filter((pr) => {
    const status = (pr.statusCheckRollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX);
    const description = status === undefined ? undefined : status.description;
    return reviewStateFromRollup(pr.statusCheckRollup) === "pending" && typeof description === "string" && description !== "" &&
      (reviewStatusRunIdFromRollup(pr.statusCheckRollup) !== undefined || holdHeads.has(pr.headRefOid));
  }).map((pr) => ({ number: pr.number, headSha: pr.headRefOid })).slice(0, REVIEW_STATUS_HISTORY_READ_CAP);
  const reviewStatusHistories = byCandidate(historyCandidates, yield* perPrStageSteps(stageCtx, "review_status_history",
    historyCandidates, function* (c, read) {
      try {
        // W1-T14035: a rollup with no status id re-reads the combined status first, so the history's newest is compared
        // with a post GitHub named current.
        const rollup = byNumber.get(c.number)?.statusCheckRollup;
        if (rollup !== undefined && rollup.find((r) => r.context === REVIEW_CTX)?.statusId === undefined) {
          attachReviewStatusId(rollup, yield* step(() => read(combinedStatusRestArgs(owner, repo, c.headSha))));
        }
        return reviewStatusHistoryFromRest(yield* step(() => read(["api", `repos/${owner}/${repo}/commits/${c.headSha}/statuses?per_page=100`])));
      } catch {
        // An unreadable history is not an empty one: it names no owner, so the head waits.
        return undefined;
      }
    }, false));
  lap("review_status_history");

  const reviewerCodeSha = loadedReviewerCodeSha();
  const setupRefusalPrs = new Set(ledger.filter((row) => row.step === "review.semantic_setup_refused").map((row) => row.pr_url));
  const reviewSubjects = raw.map((pr) => {
    const planFiling = planFilingClassifications.get(pr.number) ?? { isPlanFiling: false, source: "unreadable" as const };
    const taskId = resolveOpenPrTaskId(pr, planFiling.isPlanFiling);
    const reviewLedgerKey = reviewLedgerKeyFor(taskId, pr.number);
    const inputDigest = reviewInputDigest(pr.headRefOid, pr.body ?? "");
    const refusal = setupRefusalPrs.has(pr.url)
      ? reviewSetupRefusalState(ledger, reviewLedgerKey, pr.url, pr.headRefOid, inputDigest, reviewerCodeSha)
      : undefined;
    return { number: pr.number, pr, planFiling, taskId, reviewLedgerKey, inputDigest, refusal };
  });
  const recoveredMetadata = new Set<number>();
  if (io.concurrent) {
    const recoveryCandidates = reviewSubjects.flatMap((subject) => {
      const { taskId, pr, refusal } = subject;
      if (taskId === undefined || usesUntaskedReviewMetadata(taskId, pr.headRefName) ||
          refusal === undefined || refusal.recovery === "refused") return [];
      // W1-T17691: the first refusal's own pending status stops a second, so one refusal under that status is enough.
      if (refusal.held === undefined ? !isUnreadRecordHold(pr.statusCheckRollup, refusal.missingMetadataRuns)
        : refusal.held.reason !== MISSING_REVIEW_METADATA) return [];
      return [{ ...subject, taskId, reviewerCodeSha, recorded: refusal.recovery === "recorded" }];
    }).slice(0, REVIEW_STATUS_HISTORY_READ_CAP);
    const results = yield* perPrStageSteps(stageCtx, "review_metadata_recovery", recoveryCandidates,
      function* (subject) {
        return yield* step(() => readReviewMetadataRecovery(
          ledgerPath, subject, { owner, repo }, deps.readReviewTaskHold ?? readTaskDispatchHold, deps.log,
        ));
      }, false);
    recoveryCandidates.forEach((subject, i) => {
      if (results[i]) recoveredMetadata.add(subject.number);
    });
  }
  lap("review_metadata_recovery");
  const { isMerged, readCredited } = deps;
  const candidates = new Set<string>();
  if (mainPlan && isMerged && readCredited) {
    for (const { taskId } of reviewSubjects) {
      const task = taskId ? mainPlan.byId.get(taskId) : undefined;
      if (!task || task.status === "blocked") continue;
      for (const id of unmetDependencies(mainPlan, task, isMerged)) candidates.add(id);
    }
  }
  const credit = readCredited && candidates.size > 0
    ? (yield* step(() => readCredited(ledgerPath, { candidates }))).credited
    : new Set<string>();
  const views: ClassifiedOpenPrView[] = reviewSubjects.map((subject) => {
    const { pr, planFiling, taskId, reviewLedgerKey, inputDigest, refusal } = subject;
    const taskRecord = taskId ? mainPlan?.byId.get(taskId) : undefined;
    // W1-T3585: fail-closed on every input (trailer-owned `taskId`, readable plan task, fresh `deps.isMerged`); any
    // absent leaves `planResequenceIneligible` `undefined` (see `currentPlanIneligibilityReason`).
    // W1-T4633: unmet ids ride along so `projectMergedTaskCandidates` can clear a dependency the ledger lags.
    const resequence =
      mainPlan && taskRecord && deps.isMerged
        ? corroboratedIneligibility(mainPlan, taskRecord, deps.isMerged, (ids) =>
            new Set(ids.filter((id) => credit.has(id))),
          )
        : undefined;
    const planResequenceIneligible = resequence?.reason;
    const planResequenceUnmetDependencies =
      resequence && resequence.unmetDependencies.length > 0 ? resequence.unmetDependencies : undefined;
    const fileObservation = planFilingFiles.get(pr.number);
    const observedFiles = fileObservation?.state === "complete" ? fileObservation.paths : undefined;
    // W1-T5866: the fix lane's rows for a run-unfiled PR are written under `PR-<n>` (fixRungTaskFor), so its strikes are READ there.
    const fixLedgerKey = taskId === undefined ? undefined : reviewLedgerKey;
    const peers = isSupersessionOwnerTaskId(taskId) ? (byTask.get(taskId) ?? []) : [];
    const newest = peers.length ? Math.max(...peers) : pr.number;
    const supersededBy = newest > pr.number ? newest : undefined;
    const reviewState = reviewStateFromRollup(pr.statusCheckRollup);
    // W1-T2299: the same rollup `reviewState` scanned; see `OpenPrView.reviewVerdictPostedAt`.
    const reviewVerdictPostedAt = reviewVerdictPostedAtFromRollup(pr.statusCheckRollup);
    const checksState = checksStateFromRollup(pr.statusCheckRollup, requiredContexts);
    const redRequiredChecks = redQualityGateNames(pr.statusCheckRollup, ciGateRequired);
    const ciFailures = ciFailuresByPr.get(pr.number);
    // Historical heads explain an absent status; retry count/backoff belong to the exact-input scan below.
    const reviewOrphans = reviewOrphansFor(ledger, reviewLedgerKey, pr.headRefOid, undefined, pr.url);
    // W1-T3704: the REVIEWED side of the comparison. The last `review.posted` row for an orphaned PR is at an earlier
    // head, and `reviewedHeadSha` carries that sha so the reason names it.
    const priorReviewForReuse = priorReviewVerdictFromLedger(ledger, reviewLedgerKey, pr.url);
    const currentTaskNarrative = reviewTaskNarrative(taskRecord ?? {});
    const contractRecord = taskRecord ?? (taskId ? opsContractPlan?.byId.get(taskId) : undefined);
    const contractNarrative = contractRecord === taskRecord ? currentTaskNarrative : reviewTaskNarrative(contractRecord ?? {});
    const currentContractDigest = contractRecord?.acceptance?.length && contractNarrative !== undefined
      ? reviewContractDigest({
          taskId: contractRecord.id,
          acceptance: contractRecord.acceptance,
          declaredFiles: contractRecord.files,
          risk: contractRecord.risk,
          budgetUsd: contractRecord.budget_usd,
          ...contractNarrative,
        })
      : contractRecord
        ? undefined
        : bodyReviewContractDigest({
            reviewLedgerKey, body: pr.body ?? "",
            unfiled: usesUntaskedReviewMetadata(taskId, pr.headRefName),
            recordedDigest: priorReviewForReuse?.reviewContractDigest,
            semanticRisk: DEFAULT_RISK, semanticBudgetUsd: UNTASKED_REVIEW_BUDGET_USD,
          });
    const reviewAttempts = reviewAttemptsForInput(ledger, reviewLedgerKey, pr.url, pr.headRefOid, inputDigest);
    // W1-T456/#3559: taskless rows use PR-<n>; read it for every PR or executed-fail unmet_criteria vanish.
    // Absent rows yield []; no plan credit or wider criteriaRecoverable.
    const unmetKey = reviewLedgerKey;
    // W1-T913: the same PR-<n> fallback; pending rows only when the live rollup is pending, dated only for this head.
    const pendingRecord = reviewState === "pending" ? lastPendingReviewStatusFromLedger(ledger, unmetKey, pr.url) : undefined;
    const currentPendingRecord = pendingRecord?.headSha === pr.headRefOid ? pendingRecord : undefined;
    const statusHistory = reviewStatusHistories.get(pr.number);
    const statusRunId = reviewState === "pending" ? reviewPendingStatusRunId(pr.statusCheckRollup,
      statusHistory, ledger, unmetKey, pr.url, pr.headRefOid) : undefined;
    const foreignClaim = statusRunId !== undefined && statusRunId !== currentPendingRecord?.runId;
    // W1-T18701: no row of this ledger names the run, so another machine posted the claim and nothing here shows its life.
    const reviewPendingUnseenHere = foreignClaim && reviewClaimUnseenHere((pr.statusCheckRollup ?? [])
      .find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX)?.description, statusRunId, ledger) ? true : undefined;
    const reviewPendingSince = foreignClaim ? reviewVerdictPostedAt : currentPendingRecord?.postedAt;
    const liveReviewStatusId = (pr.statusCheckRollup ?? []).find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX)?.statusId;
    const statusConflict = liveReviewStatusId === null || (statusHistory !== undefined &&
      statusHistory[0]?.id !== liveReviewStatusId);
    const reviewPendingStatusId = reviewState === "pending" && typeof liveReviewStatusId === "number" &&
      statusHistory?.[0]?.id === liveReviewStatusId ? liveReviewStatusId : undefined;
    const reviewPendingOwnerDead = currentPendingRecord && statusRunId !== undefined && statusRunId === currentPendingRecord.runId &&
      (checksState !== "green" || reviewPendingStatusId !== undefined) &&
      assessPendingOwner(currentPendingRecord) === "dead" ? true : undefined;
    // W1-T18025: the live status says its review ended, even one run on another machine; a conflicting read proves
    // nothing and the writer must be the run it names.
    const reviewEndedRun = reviewState === "pending" && !statusConflict ? reviewStatusEndedRun((pr.statusCheckRollup ?? [])
      .find((c) => c.context === REVIEW_CTX || c.name === REVIEW_CTX)?.description) : undefined;
    const reviewEnded = reviewPendingOwnerDead !== true && reviewEndedRun !== undefined && reviewEndedRun === statusRunId;
    // W1-T15805: the run that posted the live status wrote its own ending row for this head (it threw after claiming), so
    // nothing owns the claim; another head's or another run's row is not read.
    const ownerEnded = reviewPendingOwnerDead !== true && !reviewEnded && !statusConflict && reviewState === "pending" &&
      statusRunId !== undefined && reviewRunThrew(ledger, statusRunId, pr.headRefOid, { prUrl: pr.url });
    // W1-T17691: the run that posted this hold has exited and the record it could not read now reads.
    const recordReadable = reviewPendingOwnerDead !== true && !reviewEnded && !ownerEnded && !statusConflict && recoveredMetadata.has(pr.number) &&
      refusal !== undefined && isUnreadRecordHold(pr.statusCheckRollup, refusal.missingMetadataRuns);
    // W1-T923 (ii): the synthetic `PR-<n>` fallback WITHOUT the plan-only restriction (#1991 is a DECISIONS.md PR).
    // Widens only where a gate failure's remedy is read from, not `unmetKey`/`criteriaRecoverable`.
    const gateFailureKey = reviewLedgerKey;
    const instrumentEntanglement = reviewState === "failure"
      ? instrumentEntanglementFromLedger(ledger, reviewLedgerKey, pr.url, pr.headRefOid, inputDigest)
      : undefined;
    const previousInstrumentEntanglement = reviewState === "failure"
      ? previousInstrumentEntanglementFromLedger(ledger, reviewLedgerKey, pr.url)
      : undefined;
    return {
      prNumber: pr.number,
      prUrl: pr.url,
      taskId,
      reviewState,
      reviewPendingSince,
      reviewPendingOwnerDead: reviewEnded || ownerEnded || recordReadable ? true : reviewPendingOwnerDead,
      reviewPendingOwnerGone: reviewPendingOwnerDead === true ? "owner-pid-dead" : reviewEnded ? "review-ended"
        : ownerEnded ? "owner-ended" : recordReadable ? "task-record-readable" : undefined,
      reviewPendingOwnerGoneReason: reviewEnded ? reviewEndedRun : ownerEnded ? statusRunId : undefined,
      reviewPendingOwnerRunId: currentPendingRecord?.runId ? currentPendingRecord.runId : undefined,
      reviewPendingStatusRunId: statusRunId,
      reviewPendingUnseenHere,
      reviewPendingStatusId,
      reviewPendingStatusConflict: reviewState === "pending" && statusConflict ? true : undefined,
      reviewVerdictPostedAt,
      checksState,
      // W1-T13195: a failed rollup read is carried so the sweep waits instead of reading "none".
      rollupUnreadable: pr.rollupUnreadable === true ? true : undefined,
      // W1-T4054: the pending check's own start, so a push, comment or label never resets the age.
      checksPendingSince: checksPendingSinceFromRollup(pr.statusCheckRollup, requiredContexts,
        { headSha: pr.headRefOid, workflowRuns: workflowRuns.get(pr.number) }),
      checksGreenSince: checksGreenSinceFromRollup(pr.statusCheckRollup, requiredContexts),
      // W1-T16911: when the head's CI started, for the refresh admission's uptake reading.
      ciStartedAt: ciStartedAtFromRollup(pr.statusCheckRollup),
      unmetCriteria: reviewState === "failure" ? unmetFromLedger(ledger, unmetKey, pr.url) : [],
      // W1-T440: whether a `Remudero-Task:` trailer resolved a task id; the synthetic key does not make a PR creditable.
      criteriaRecoverable: taskId !== undefined,
      // W1-T2439 (half one): the producer `isPlanFiling` was waiting for. Predicate is `isPlanOnlyFilingPr`'s positive
      // signal. ASSIGNED UNCONDITIONALLY, condition in the value: `producerAssignedKeys`
      // (lib/producer-completeness.ts) reads top-level keys and flags spreads as unresolvable (#3127).
      isPlanFiling: planFiling.isPlanFiling,
      planFilingSource: planFiling.source,
      taskRetirement: taskRecord?.retirement,
      planResequenceIneligible,
      planResequenceUnmetDependencies,
      planResequenceHeld: undefined,
      // W1-T923: sibling read of the same `review.posted` line; see `actionableGateFailuresFromLedger`.
      actionableGateFailures: reviewState === "failure" ? actionableGateFailuresFromLedger(ledger, gateFailureKey, pr.url) : [],
      instrumentEntangled: instrumentEntanglement === undefined ? undefined : true,
      instrumentEntanglementPaths: instrumentEntanglement,
      previousInstrumentEntanglementPaths: previousInstrumentEntanglement,
      priorStrikes: priorStrikesFor(ledger, fixLedgerKey, currentStrikeRegimeFor(ledger, fixLedgerKey), pr.headRefOid),
      repeatedFixRefusal: fixRoundTally(ledger, fixLedgerKey, pr.headRefOid).repeatedRefusal,
      fixRefusalsAtHead: fixRoundTally(ledger, fixLedgerKey, pr.headRefOid).refusals.length,
      // W1-T7096: initialized here, populated only by runSweep after its progress judge rules on the exhausted head.
      progressEscalation: undefined,
      strikeHistory: deriveStrikeHistory(ledger, fixLedgerKey, pr.headRefOid),
      supersededBy,
      // W1-T2794: declared here, stamped later by `projectMergedTaskCandidates`, which needs the credit set and runs
      // after. ABSENT MEANS UNKNOWN, never "not merged". Assigned (not omitted) so `producerAssignedKeys` sees the key
      // (#3127); guard: test/merged-task-open-pr-supersession.test.ts.
      taskMergedBy: undefined,
      lastActivityAt: pr.updatedAt,
      // W1-T1201: age clamp's other half; `undefined` in the real gateway today, fail-toward-unclamped.
      createdAt: pr.createdAt,
      headSha: pr.headRefOid,
      autoMergeArmed: pr.autoMergeRequest != null,
      authorLogin: pr.authorLogin,
      // W1-T54 routing: Dependabot PRs go to dep-review, never fix/clarification; the branch prefix is its contract.
      isDependabot: (pr.headRefName ?? "").startsWith("dependabot/"),
      // The absent-check-suite remedy pushes an empty commit to THIS branch.
      headRefName: pr.headRefName,
      body: pr.body,
      taskExistsOnMain: taskId === undefined ? undefined : taskRecord !== undefined,
      introducedTaskIds: observedFiles === undefined ? undefined : introducedTaskIdsFromPlanPaths(observedFiles),
      changedFiles: observedFiles,
      dependencyMainIdentity: dependencyMainIdentities.get(pr.number),
      taskDeclaredFiles: taskRecord?.files,
      // W1-T528: the operator's hold off the list row; `test/producer-completeness.test.ts` demands this producer,
      // else `selectUpdateBranchTarget`'s draft exclusion is inert.
      isDraft: pr.isDraft,
      reviewSummary: reviewState === "failure" ? reviewSummaryFromLedger(ledger, reviewLedgerKey, pr.url, pr.headRefOid) : undefined,
      // W1-T100/W1-T2599: ci-log evidence for a red aggregate, or a red REQUIRED child while the aggregate is pending.
      ciFailures,
      redRequiredChecks,
      pendingRequiredChecks: pendingQualityGateNames(pr.statusCheckRollup, ciGateRequired), // W1-T10067
      judgePendingChecks: pendingQualityGateNames(pr.statusCheckRollup, ciGateRequired, postedGates), // W1-T10818
      checkStates: dependabotCheckStates((pr.headRefName ?? "").startsWith("dependabot/"), pr.statusCheckRollup), // W1-T12951
      // W1-T1223: the "absence of a verdict" observable, off the same rollup read.
      //
      // W1-T2283: computed unconditionally, never gated on red: after a cancellation `checksState` reads pending for up
      // to ~10.5 minutes (#2794, #2841). Whether `runSweep` acts on it is `isBlockedCi`'s question.
      cancelledRequiredChecks: cancelledRequiredChecks(pr.statusCheckRollup, requiredContexts, pr.headRefOid),
      // W1-T176: only meaningful in the zero-runs shape; cheap to compute unconditionally.
      reviewPostRefused: reviewPostRefusedFor(ledger, reviewLedgerKey, pr.url, pr.headRefOid, inputDigest),
      // Historical-head reason plus exact-input retry facts. Assigned inside this literal: #1083's
      // producer-completeness test anchors on a literal assigning every required OpenPrView field.
      reviewOrphanedByPush: reviewOrphans.orphanedByPush,
      // W1-T3704: THE FIVE REVIEW-REUSE INPUTS. `reviewReuseVerdict` shipped with no producer, so every orphan re-reviewed
      // (#5941). Assigned directly, not by conditional spread (`producerAssignedKeys` reads keys statically).
      // `reviewed*` come from the ledger, `current*` from the compare; `undefined` means unreadable and forces full
      // re-review. CAPPED-ARM-ESCALATION: can this head's ledgered verdict ever arm? Derived from `decideSweepArm`'s
      // same two reads; TERMINAL means capped, not plan-only, no override.
      armRefusalIsTerminal: terminalArmRefusal(ledger, taskId && reviewLedgerKey, pr.headRefOid, pr.url),
      reviewedOwnDiffDigest: priorReviewForReuse?.ownDiffDigest,
      reviewedMergeBaseSha: priorReviewForReuse?.mergeBaseSha,
      reviewedHeadSha: priorReviewForReuse?.headSha,
      reviewedContractDigest: priorReviewForReuse?.reviewContractDigest,
      currentContractDigest,
      currentOwnDiffDigest: reviewReuseCurrent.get(pr.number)?.ownDiffDigest,
      currentMergeBaseSha: reviewReuseCurrent.get(pr.number)?.mergeBaseSha,
      priorReviewAttemptsForInput: reviewAttempts.attempts,
      reviewInputLoop: reviewInputLoopFacts(ledger, pr.url, pr.headRefOid, inputDigest, reviewLedgerKey),
      // W1-T13193: the sweep runs each review in process, so this process's code sha is the next review's.
      reviewSetupRefused: recoveredMetadata.has(pr.number) ? refusal?.withoutMissingMetadata : refusal?.held,
      // Exact-input elapsed-time-backoff clock; see `reviewInputBackoffElapsed`.
      reviewInputLastAttemptAt: reviewAttempts.lastAttemptAt,
      reviewInputDigest: inputDigest,
      // W1-T176 (ii): an unreadable protection rule gates the zero-runs discriminator OFF, never permissive.
      // W1-T2399: `none` and `unreadable` both read true; the sibling below is only for a genuine read failure.
      requiredContextsUnreadable: !requiredContexts || requiredContexts.length === 0,
      // ASSIGNED DIRECTLY, not by conditional spread: `producerAssignedKeys` (lib/producer-completeness.ts) reads keys
      // statically and a spread reads as NO PRODUCER. The condition is in the value; consumers test truthiness only.
      requiredContextsReadFailure,
      // Absent ⇒ GitHub had not computed it (or no ask) ⇒ undefined. Only a definite "dirty" reaches the conflicted rows.
      mergeState: mergeStates.get(pr.number),
      // W1-T984: populated only for a "dirty" PR; absent ⇒ not attempted or failed. See sweep.ts's DISPOSITION_RULES.
      mergeConflict: mergeConflicts.get(pr.number),
      mergeConflictGap: mergeConflictGaps.get(pr.number),
      // W1-T3920: normalized mergeState maps raw `blocked` to `clean`; keep raw fields for the stale-blocked refresh.
      mergeable: mergeStateObservations.get(pr.number)?.mergeable,
      mergeableState: mergeStateObservations.get(pr.number)?.mergeableState,
      scannerBlocker: scannerBlockers.get(pr.number),
      reviewQueueHold: reviewQueueHolds.get(pr.number),
      codeqlHeadAlerts: codeqlHeadAlerts.get(pr.number),
      securityMergePolicy: securityMergePolicyRefusal(pr.statusCheckRollup),
      workflowRuns: workflowRuns.get(pr.number),
      // W1-T2384: set only for PRs flagged `supersededBy`; absent ⇒ unattempted or failed. Both policy flags
      // (`supersessionDisposalEnabled`, `conceptCoexistenceEnabled`) are OFF by default.
      supersessionVerdict: supersessionVerdicts.get(pr.number),
      // W1-T435: `pendingAnswer`'s producer: a steering note or answered clarification re-arms `blocked-fixable` under
      // the same strikeCapForAnswer ceiling.
      pendingAnswer: pendingAnswerForPr(taskId, pr.number, ledger, questionLines, pr.headRefName),
    };
  });
  lap("views");
  if (deps.stageReuse) {
    for (const id of deps.stageReuse.entries.keys()) {
      if (!byNumber.has(Number(id.slice(id.indexOf("\0") + 1)))) deps.stageReuse.entries.delete(id);
    }
  }
  return views;
}

type OpenPrCiFailureRead = (owner: string, repo: string, rollup: RollupCheck[] | undefined) => Promise<CiFailure[]>;

const TICK_OPEN_PRS_QUERY =
  "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){" +
  "pullRequests(states:OPEN,first:" + OPEN_PRS_PAGE_SIZE + ",after:$after,orderBy:{field:CREATED_AT,direction:DESC}){" +
  "pageInfo{hasNextPage endCursor} nodes{number url headRefName headRefOid createdAt updatedAt body isDraft isCrossRepository autoMergeRequest{enabledAt}}}}}";

async function fetchTickOpenPrs(owner: string, repo: string, read: GhApiFetcher, pacer: GhCallPacer, gate: HeadReadGate, left: LeftToPerson): Promise<OpenPrList> {
  try {
    return await fetchOpenPrsWithPostedIdsAsync(owner, repo, read, pacer, gate, left);
  } catch (restError) {
    if (!(restError instanceof GhPaceFloorStandDownError) || restError.resource !== "core") throw restError;
    const admission = githubInstallationBudget().admit();
    if (admission.ok || admission.reason !== "reserve") throw restError;
    try {
      return await fetchTickOpenPrsGraphql(owner, repo, read, pacer, left);
    } catch (graphqlError) {
      throw new Error(`${restError.message}. GraphQL fallback failed: ${String(graphqlError)}`, { cause: graphqlError });
    }
  }
}

/** The fallback uses GraphQL's budget. REST check evidence stays unknown. */
async function fetchTickOpenPrsGraphql(owner: string, repo: string, read: GhApiFetcher, pacer: GhCallPacer, left: LeftToPerson): Promise<OpenPrList> {
  const args = ["api", "graphql", "-f", `query=${TICK_OPEN_PRS_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${repo}`];
  const cursors = new Set<string>();
  const seen = new Set<number>();
  const list: OpenPrList = [];
  let after: string | undefined;
  for (let page = 1; ; page++) {
    const before = seen.size;
    try {
      const answer = await paceGhEntryAsync(pacer, isGhRateLimitError, async () =>
        read(after === undefined ? args : [...args, "-f", `after=${after}`])) as {
        data?: { repository?: { pullRequests?: {
          nodes?: Array<OpenPrRest | null>; pageInfo?: { hasNextPage: boolean; endCursor: string | null };
        } } };
        errors?: unknown;
      } | null;
      if (answer?.errors !== undefined) throw new Error("GraphQL open PR list returned errors");
      const connection = answer?.data?.repository?.pullRequests;
      const nodes = connection?.nodes;
      if (!Array.isArray(nodes)) throw new Error("GraphQL open PR list carried no nodes");
      const valid = nodes.map((node) => {
        if (!node || !Number.isSafeInteger(node.number) || node.number <= 0 || typeof node.url !== "string" ||
            typeof node.headRefName !== "string" || typeof node.headRefOid !== "string" || !node.headRefOid ||
            typeof node.updatedAt !== "string" || typeof node.createdAt !== "string" || typeof node.body !== "string" ||
            typeof node.isDraft !== "boolean" || node.autoMergeRequest === undefined) {
          throw new Error("GraphQL open PR list returned incomplete PR metadata");
        }
        return node;
      });
      for (const node of valid) {
        const { number, url, headRefName, headRefOid, createdAt, updatedAt, body, isDraft, autoMergeRequest } = node;
        if (seen.has(number)) continue;
        seen.add(number);
        const refusal = headRepositoryRefusal(node, owner, repo);
        if (refusal !== undefined) left({ number, url, headSha: headRefOid }, refusal);
        else list.push({ number, url, headRefName, headRefOid, createdAt, updatedAt, body, isDraft, autoMergeRequest, rollupUnreadable: true });
      }
      const pageInfo = connection?.pageInfo;
      if (seen.size === before && (valid.length > 0 || pageInfo?.hasNextPage === true)) {
        list.cutOff = { read: seen.size, reason: `GraphQL page ${page} added no new pull requests` };
        break;
      }
      if (pageInfo === undefined) {
        if (nodes.length >= OPEN_PRS_PAGE_SIZE) {
          list.cutOff = { read: seen.size, reason: `GraphQL page ${page} was full and did not supply pageInfo` };
        }
        break;
      }
      if (pageInfo?.hasNextPage === false) break;
      const cursor = pageInfo?.endCursor;
      if (pageInfo?.hasNextPage !== true || typeof cursor !== "string" || cursor === "" || cursors.has(cursor)) {
        list.cutOff = { read: seen.size, reason: `GraphQL page ${page} did not supply a new cursor` };
        break;
      }
      cursors.add(cursor);
      after = cursor;
    } catch (error) {
      if (page === 1) throw error;
      list.cutOff = { read: seen.size, reason: openPrPageFailure("GraphQL", page, error) };
      break;
    }
  }
  return list;
}

export function fetchOpenPrsWithPostedIdsAsync(
  owner: string,
  repo: string,
  read: GhApiFetcher,
  pacer: GhCallPacer | undefined,
  gate?: HeadReadGate,
  left?: LeftToPerson,
): Promise<OpenPrList> {
  const gated = gate ? gate.wrap(read) : read;
  return paceGhEntryAsync(pacer, isGhRateLimitError, () => {
    const early = rollupPrefetchRead(owner, repo, gated, pacer, gate);
    return runStepsAsync(openPrsWithPostedIdsSteps(owner, repo, early.read, left, early.start));
  });
}

/** W1-T12530: once the list walk ends, every head's check-run and status reads start through the pacer.
 *  W1-T14809: a head the gate answers from its kept rollup reads nothing and waits on no pacer. */
function rollupPrefetchRead(owner: string, repo: string, read: GhApiFetcher, pacer: GhCallPacer | undefined, gate?: HeadReadGate) {
  type Held = Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }>;
  const early = new Map<string, Held>();
  const start = (args: string[]) => {
    const key = args.join("\0");
    if (early.has(key)) return;
    const kept = gate?.answer(args);
    if (kept) early.set(key, Promise.resolve({ ok: true as const, value: kept.value }));
    else early.set(key, paceGhEntryAsync(pacer, isGhRateLimitError, async () => read(args))
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })));
  };
  return {
    start: (rows: RestPullRow[]) => {
      for (const row of rows) {
        const sha = row.head?.sha;
        if (typeof sha !== "string" || sha === "") continue;
        start(checkRunsRestArgs(owner, repo, sha));
        start(combinedStatusRestArgs(owner, repo, sha));
      }
    },
    read: ((args, onRateLimit) => {
      const key = args.join("\0");
      const held = early.get(key);
      if (held === undefined) return read(args, onRateLimit);
      early.delete(key);
      return held.then((answer) => { if (answer.ok) return answer.value; throw answer.error; });
    }) satisfies GhApiFetcher,
  };
}

/** W1-T14809: head-read gate seams; absent, `git ls-remote`, the system clock and
 *  `githubEventWake.headRecheckMs`. */
export interface HeadReadSweepIo {
  lsRemoteHeads?: (checkoutRoot: string) => Promise<ReadonlySet<string>>;
  clock?: Clock;
  recheckMs?: number;
  /** Whether this process holds the instance's drain lock; absent, {@link holdsDrainLock} reads the lock file. */
  holdsDrainLock?: (root: string) => boolean;
}

/** Every branch and pull-request head sha on `origin`, from ONE `git ls-remote` (git upload-pack, never the REST quota). */
export async function lsRemoteHeadShas(checkoutRoot: string): Promise<ReadonlySet<string>> {
  const out = await planSyncGitRunnerAsync(checkoutRoot, { timeoutMs: 60_000 })(["ls-remote", "origin", "refs/heads/*", "refs/pull/*/head"]);
  return new Set(out.split("\n").map((line) => line.split(/\s+/)[0]).filter((sha) => /^[0-9a-f]{40}$/.test(sha)));
}

/** The committed `githubEventWake.headRecheckMs`; the shipped default when that policy cannot be read. */
export function headRecheckMsFromPolicy(load: () => Pick<Policy, "values"> = loadDefaultPolicy): number {
  try {
    return load().values.githubEventWake.headRecheckMs;
  } catch {
    // An unreadable committed policy keeps the shipped floor rather than stopping the read plane.
    return DEFAULT_GITHUB_EVENT_WAKE_HEAD_RECHECK_MS;
  }
}

/** True when this process holds `<root>/state/drain.lock` (pid match). Standby and non-daemon reads answer false. */
export function holdsDrainLock(root: string): boolean {
  return readDrainLock(join(root, "state", "drain.lock"))?.pid === process.pid;
}

/** One consumer of the changed-heads journal: its gate, the entries it already applied, and whether it held the lock. */
export interface HeadReadSweeper {
  gate: HeadReadGate;
  /** One sweep: applies unapplied changed heads, then ONE ls-remote; on failure every head reads over REST and the
   *  reason rides onto `sweep.summary`. */
  begin(root: string, checkoutRoot: string | undefined, io?: HeadReadSweepIo): Promise<void>;
}

/**
 * W1-T14809 (fleet review of #21033): consumers PEEK the journal and apply each entry once, so none takes another's.
 * A sweeper newly holding the drain lock drops rollups kept before it; only the holder prunes old entries.
 */
export function createHeadReadSweeper(gate: HeadReadGate = createHeadReadGate()): HeadReadSweeper {
  let locked = false;
  const applied = new Map<string, number>();
  return {
    gate,
    async begin(root, checkoutRoot, io = {}) {
      const nowMs = (io.clock ?? systemClock).now();
      const recheckMs = io.recheckMs ?? headRecheckMsFromPolicy();
      const holds = (io.holdsDrainLock ?? holdsDrainLock)(root);
      if (holds && !locked) {
        gate.reset();
        applied.clear();
      }
      locked = holds;
      if (holds) pruneAcknowledgedChangedHeads(root, nowMs - recheckMs);
      for (const [key, receivedMs] of applied) if (!(nowMs - receivedMs < recheckMs)) applied.delete(key);
      const changed = peekChangedHeads(root).filter((entry) => {
        const receivedMs = Date.parse(entry.received_at);
        // An entry as old as the floor is a no-op: a read kept before it has aged out, and one kept after reflects it.
        if (!(nowMs - receivedMs < recheckMs)) return false;
        const key = `${entry.sha}\0${entry.event}\0${entry.received_at}`;
        if (applied.has(key)) return false;
        applied.set(key, receivedMs);
        return true;
      });
      let heads: ReadonlySet<string> | undefined;
      let unguardedReason: string | undefined;
      try {
        if (checkoutRoot === undefined) throw new Error("no target checkout to read origin's heads from");
        heads = await (io.lsRemoteHeads ?? lsRemoteHeadShas)(checkoutRoot);
      } catch (error) {
        // Not "no heads": an unknown head set turns every skip off, so this sweep reads each head over REST.
        unguardedReason = `ls-remote failed: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      }
      gate.beginSweep({ heads, changed, nowMs, recheckMs, ...(unguardedReason === undefined ? {} : { unguardedReason }) });
    },
  };
}

/** The light pass's own sweepers, one per instance and repository in this thread, so its kept reads outlive one pass. */
const lightPassSweepers = new Map<string, HeadReadSweeper>();

/** W1-T6591: {@link buildOpenPrViews} in ONE pass, every remote read awaited at its own step. */
export function buildOpenPrViewsAsync(
  owner: string,
  repo: string,
  ledgerPath: string,
  deps: Omit<NonNullable<Parameters<typeof openPrViewSteps>[3]>, "fetch"> & {
    fetchAsync?: GhApiFetcher;
    fetchCiFailureEvidenceAsync?: OpenPrCiFailureRead;
    readRequiredContextsAsync?: (owner: string, repo: string) => Promise<RequiredContextsRead>;
    /** W1-T14809: the light pass's head-read sweeper and its seams; absent, this thread's own one for the instance. */
    headReads?: { sweeper?: HeadReadSweeper; io?: HeadReadSweepIo };
    /** The ops catalog read for an ops-filed task's review contract; absent, the plan destination's snapshot. */
    readOpsCatalog?: () => OpsCatalogSnapshot | undefined | Promise<OpsCatalogSnapshot | undefined>;
  } = {},
): Promise<ClassifiedOpenPrView[]> {
  const transport: GhApiFetcher = deps.fetchAsync ?? ((args, onRateLimit) => ghJsonAsync(args, undefined, onRateLimit));
  // W1-T12530: every per-PR read goes through the pacer, because a stage's reads now start together.
  const paced: GhApiFetcher = (args, onRateLimit) => paceGhEntryAsync(deps.pacer, isGhRateLimitError, async () => transport(args, onRateLimit));
  const ciFailures = deps.fetchCiFailureEvidence ?? deps.fetchCiFailureEvidenceAsync ?? fetchCiFailuresAsync;
  return runStepsAsync(openPrViewSteps(owner, repo, ledgerPath, { ...deps, readCredited: deps.readCredited ?? readMergeCreditedTaskIdsAsync }, {
    read: paced,
    concurrent: true,
    dependencyIdentityRead: paced,
    openPrRows: async () => {
      // W1-T14809: a light pass's own open-PR read is gated like the tick read's, by this thread's sweeper.
      const stateDir = dirname(ledgerPath);
      const key = `${stateDir}\0${owner}/${repo}`;
      const sweeper = deps.headReads?.sweeper ?? lightPassSweepers.get(key) ?? lightPassSweepers.set(key, createHeadReadSweeper()).get(key)!;
      await sweeper.begin(dirname(stateDir), deps.ciGateSource?.checkoutRoot, deps.headReads?.io);
      let rows: OpenPrRest[] | undefined;
      try {
        return (rows = await fetchOpenPrsWithPostedIdsAsync(owner, repo, transport, deps.pacer, sweeper.gate, leftToPersonRecorder(ledgerPath, "listing")));
      } finally {
        recordHeadReadCounts(stateDir, withHeadsInView(sweeper.gate.takeCounts(), rows));
      }
    },
    ciFailures: (o, r, rollup) => paceGhEntryAsync(deps.pacer, isGhRateLimitError, async () => ciFailures(o, r, rollup)),
    requiredContexts: deps.readRequiredContextsAsync ?? readRequiredStatusCheckContextsAsync,
    baseTip: async () => {
      const ref = (await paced(["api", `repos/${owner}/${repo}/git/ref/heads/main`])) as { object?: { sha?: unknown } } | null;
      return typeof ref?.object?.sha === "string" && ref.object.sha !== "" ? ref.object.sha : undefined;
    },
    opsCatalog: deps.readOpsCatalog ?? (() => readEscalationOpsSnapshot(dirname(ledgerPath))),
  }));
}

/**
 * Credit-backfill input (W1-T150, ratifies P30): one {@link CreditCandidate} per plan task whose `deriveStatus`
 * (sibling credit P29(i)/W1-T149) is MERGED, via the BATCHED gateway (one `gh pr list`). Best-effort: an
 * unavailable plan yields no tasks.
 */
type MergeLogReadOptions = {
  ref?: string;
  cache?: { mergedPathsByPr?: Map<number, string[]>; mergeSubjects?: Map<number, string>; mergeShas?: Map<number, string> };
  /** W1-T15031: read exactly these merge commits by sha instead of the recent window; the cache is bypassed. */
  shas?: readonly string[];
  /** W1-T15031: receives each PR's merge commit sha, read in the same subject pass. */
  shaByPr?: Map<number, string>;
};

/**
 * W1-T3067: one local git read maps origin/main squash (#N) to merge paths for DeriveDeps.mergedPathsByPr's
 * plan-only refusal (#3195 credit cost #4461's build). Failed/truncated reads return an empty map, so a transient
 * failure never uncredits. W1-T3873: undefined root (creditEvidenceRootFor) likewise returns no evidence.
 */
export function readMergedPathsByPr(root: string | undefined, limit = MERGED_PATHS_SCAN_LIMIT, opts: MergeLogReadOptions = {}): Map<number, string[]> {
  const byPr = new Map<number, string[]>();
  if (root === undefined) return byPr;
  const bySha = opts.shas !== undefined;
  if (bySha && opts.shas!.length === 0) return byPr;
  if (!bySha && opts.cache?.mergedPathsByPr) return opts.cache.mergedPathsByPr;
  try {
    // W1-T15031: by sha, `--no-walk --stdin` reads exactly the named merge commits, however old.
    const out = execFileSync(
      "git",
      bySha ? ["log", "--no-walk=unsorted", "--stdin", "--first-parent", "--name-only", "--format=%x00%s"]
        : ["log", opts.ref ?? "origin/main", "--first-parent", "--name-only", "--format=%x00%s", "-n", String(limit)],
      { cwd: root, encoding: "utf8", maxBuffer: 1 << 26, ...(bySha ? { input: opts.shas!.join("\n") + "\n" } : {}) },
    );
    let current: number | undefined;
    for (const raw of out.split("\n")) {
      if (raw.startsWith("\u0000")) {
        const m = raw.slice(1).match(/\(#(\d+)\)\s*$/);
        current = m ? Number(m[1]) : undefined;
        if (current !== undefined && !byPr.has(current)) byPr.set(current, []);
        continue;
      }
      const path = raw.trim();
      if (!path || current === undefined) continue;
      const files = byPr.get(current);
      // FIRST commit wins per PR: newest-first walk; a re-merge's newest paths are the ones credited.
      if (files && files.length < MERGED_PATHS_PER_PR_CAP) files.push(path);
    }
    if (opts.cache && !bySha) {
      opts.cache.mergedPathsByPr = byPr;
      if (mergeLogEvidenceByRoot.get(root) === opts.cache) mergeLogEvidenceByRoot.set(root, mergeLogEvidenceByRoot.get(root)!);
    }
  } catch {
    /* best-effort: an unreadable log yields an empty map, and absent restores today's behaviour */
  }
  return byPr;
}

/**
 * W1-T3063: one local read maps squash (#N) to merge subjects. Failed reads or no root (W1-T3873) leave subjects
 * unknown, so destructive consumers decline rather than close without evidence.
 */
function readMergeSubjectsByPr(root: string | undefined, opts: MergeLogReadOptions = {}): Map<number, string> {
  const byPr = new Map<number, string>();
  if (root === undefined) return byPr;
  if (opts.cache?.mergeSubjects) {
    for (const [pr, sha] of opts.cache.mergeShas ?? []) opts.shaByPr?.set(pr, sha);
    return opts.cache.mergeSubjects;
  }
  const shas = new Map<number, string>();
  try {
    // W1-T15031: the whole history (MEASURED 0.4 s, 1.9 MB over 15223 commits); each sha lets paths be read by sha.
    const out = execFileSync("git", ["log", opts.ref ?? "origin/main", "--format=%H%x00%s"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
    });
    for (const record of out.split("\n")) {
      const [sha, line] = record.split("\u0000");
      if (sha === undefined || line === undefined) continue;
      const m = line.match(/\(#(\d+)\)\s*$/);
      if (m && !byPr.has(Number(m[1]))) {
        byPr.set(Number(m[1]), line);
        shas.set(Number(m[1]), sha);
      }
    }
    for (const [pr, sha] of shas) opts.shaByPr?.set(pr, sha);
    if (opts.cache) {
      opts.cache.mergeSubjects = byPr;
      opts.cache.mergeShas = shas;
      if (mergeLogEvidenceByRoot.get(root) === opts.cache) mergeLogEvidenceByRoot.set(root, mergeLogEvidenceByRoot.get(root)!);
    }
  } catch {
    /* best-effort: an unreadable log yields an empty map, and unknown declines */
  }
  return byPr;
}

/** How far back {@link readMergedPathsByPr} scans: a cost BACKSTOP; older merges take the pre-existing path. */
export const MERGED_PATHS_SCAN_LIMIT = 4000;

/** Per-PR path cap; `isPlanOnlyChangeset` needs only one non-plan path. */
const MERGED_PATHS_PER_PR_CAP = 200;


export const mergeLogEvidenceByRoot = createSizedMemo<string, NonNullable<MergeLogReadOptions["cache"]> & { sha: string }>();

/** W1-T4774: retain one successful snapshot per checkout; failed reads remain retryable. */
function resolveMergeLogReadOptions(root: string | undefined): MergeLogReadOptions {
  if (root === undefined) return {};
  const resolved = spawnSync("git", ["rev-parse", "--verify", "origin/main^{commit}"], { cwd: root, encoding: "utf8" });
  const sha = resolved.status === 0 ? resolved.stdout.trim() : "";
  if (!sha) {
    mergeLogEvidenceByRoot.delete(root);
    return {};
  }
  let cache = mergeLogEvidenceByRoot.get(root);
  if (cache?.sha !== sha) {
    cache = { sha };
    mergeLogEvidenceByRoot.set(root, cache);
  }
  return { ref: sha, cache };
}

/**
 * W1-T3873: root the merge-log readers in the requested owner/repo: self uses repoRoot, others
 * join(configRoot, "repos", repo) (W1-T3779). Verify remote.origin.url matches the slug first. Missing, foreign,
 * unreadable or failed loadConfig yields undefined (no evidence, never an engine fallback or throw).
 * Falsifier: test/cross-target-credit-evidence.test.ts.
 */
export function creditEvidenceRootFor(
  owner: string,
  repo: string,
  opts: {
    /** This checkout's own owner/repo; injectable so a test can name a self target without a repo. */
    selfOwnerRepo?: { owner: string; repo: string };
    /** Where a non-self checkout lives; defaults to `loadConfig().root`. */
    configRoot?: string;
    /** `git -C <cwd> <args>` returning stdout, throwing like `execFileSync`; injectable. */
    exec?: (args: string[], cwd: string) => string;
    /** Resolves this checkout's owner/repo when `selfOwnerRepo` is absent; injectable for the no-origin branch. */
    resolveOwnerRepo?: () => { owner: string; repo: string };
  } = {},
): string | undefined {
  const self =
    opts.selfOwnerRepo ??
    (() => {
      try {
        return (opts.resolveOwnerRepo ?? resolveOwnerRepo)();
      } catch {
        return undefined; // repoRoot has no readable origin — cannot prove a self match either way
      }
    })();
  if (self && owner.toLowerCase() === self.owner.toLowerCase() && repo.toLowerCase() === self.repo.toLowerCase()) {
    return repoRoot;
  }
  let configRoot = opts.configRoot;
  if (configRoot === undefined) {
    try {
      configRoot = loadConfig().root;
    } catch {
      return undefined; // no fleet config to locate the target checkout under — the safe, empty answer
    }
  }
  const candidate = join(configRoot, "repos", repo);
  const exec = opts.exec ?? ((args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }));
  let originUrl: string;
  try {
    originUrl = exec(["config", "--get", "remote.origin.url"], candidate).trim();
  } catch {
    return undefined; // missing checkout, unreadable, or no `origin` remote — a genuine absence
  }
  const slug = originUrl.replace(/\.git$/, "").replace(/^.*[:/]([^/]+\/[^/]+)$/, "$1");
  return slug.toLowerCase() === `${owner}/${repo}`.toLowerCase() ? candidate : undefined;
}

/**
 * W1-T4078: the measured Rule-25 prerequisite shape. `undefined` means the body was unreadable, so preserve the
 * existing answer. Both markers are required before withdrawing a commit-trailer credit.
 */
export function prerequisiteOnlyMergeBody(body: string | undefined, taskId: string): boolean | undefined {
  if (body === undefined) return undefined;
  const escapedTaskId = taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const namesPrerequisite = new RegExp(`^Prerequisite split for\\s+${escapedTaskId}\\b`, "im").test(body);
  const carriesOnlyInstrument = /\bthis\s+PR\s+carries\s+ONLY\s+the\s+instrument\b/i.test(body);
  return namesPrerequisite && carriesOnlyInstrument;
}

export type ReconcileCreditCandidate = CreditCandidate & { creditHasOtherBuildMerge?: boolean };

function creditEvidenceFor(
  task: Pick<Task, "id" | "files">,
  prNumber: number,
  body: string | undefined,
  mergeSubjects: ReadonlyMap<number, string>,
  mergedPaths: ReadonlyMap<number, readonly string[]>,
): Pick<CreditCandidate, "creditIsImplementation" | "creditHasBuildDiff"> {
  const subjectCredit = creditSubjectIsImplementation(mergeSubjects.get(prNumber));
  const prerequisiteOnly = prerequisiteOnlyMergeBody(body, task.id);
  const paths = mergedPaths.get(prNumber);
  let creditHasBuildDiff: boolean | undefined;
  if (prerequisiteOnly === true) creditHasBuildDiff = false;
  else if (paths !== undefined && paths.length > 0) creditHasBuildDiff = !isBookkeepingOnlyChangeset(paths) || isPlanTextDeliverable(task, paths);
  // W1-T4078: an explicitly prerequisite-only body is negative evidence even with the task trailer; unreadable
  // keeps the subject result, so this can only subtract.
  return { creditIsImplementation: prerequisiteOnly === true ? false : subjectCredit, creditHasBuildDiff };
}

/** Map a whole-plan projection to the credit candidate shape; pure so the merged/pr/url filter cannot drift. */
export function creditCandidatesFromProjection(
  projections: Iterable<StatusProjection>,
  mergeSubjects: ReadonlyMap<number, string>,
  mergeBodies: ReadonlyMap<number, string> = new Map(),
  mergedPaths: ReadonlyMap<number, readonly string[]> = new Map(),
  mergedCreditsFor: (taskId: string) => readonly PrRef[] = () => [],
  tasksById: ReadonlyMap<string, Pick<Task, "id" | "files">> = new Map(),
): ReconcileCreditCandidate[] {
  const candidates: ReconcileCreditCandidate[] = [];
  for (const projection of projections) {
    if (!projection.merged || projection.prNumber === undefined || projection.prUrl === undefined) continue;
    const id = projection.taskId;
    const task = tasksById.get(id) ?? { id };
    const evidence = creditEvidenceFor(task, projection.prNumber, mergeBodies.get(projection.prNumber), mergeSubjects, mergedPaths);
    const candidate: ReconcileCreditCandidate = { taskId: id, prNumber: projection.prNumber, prUrl: projection.prUrl, merged: true, ...evidence };
    const buildsOnMain = (pr: PrRef): boolean =>
      pr.state === "MERGED" && pr.number !== projection.prNumber && (creditsByAnchoredTrailer("MERGED", pr.headRefName, pr.body, id) || taskIdFromRunBranch(pr.headRefName) === id) &&
      creditIsReconcilable({ merged: true, ...creditEvidenceFor(task, pr.number, pr.body ?? mergeBodies.get(pr.number), mergeSubjects, mergedPaths) });
    if (!creditIsReconcilable(candidate) && mergedCreditsFor(id).some(buildsOnMain)) candidate.creditHasOtherBuildMerge = true;
    candidates.push(candidate);
  }
  return candidates;
}

// W1-T3873: exported so test/cross-target-credit-evidence.test.ts can drive it directly.
export function buildCreditCandidates(
  owner: string,
  repo: string,
  plan: Plan,
  ledgerPath: string,
  log?: (step: string, extra?: Record<string, unknown>) => void,
  // APPENDED LAST so positional callers don't shift. {@link buildSweepHook} passes its warm gateway; the one-shot
  // `sweepCommand` omits it.
  github?: GitHub,
  // W1-T3873: also appended last: the git-evidence root for `owner/repo` ({@link creditEvidenceRootFor}).
  evidenceRootFor: (owner: string, repo: string) => string | undefined = creditEvidenceRootFor,
  // Injectable only for the one-read regression; production uses projectPlan's normal reader.
  readLedger: DeriveDeps["readLedger"] = readLedgerLines,
  creditIo: Pick<DeriveDeps, "readCreditStore" | "writeCreditStore" | "creditOverridePath"> = {},
  // W1-T14302: the plan reconcile reads the same pass's projections for the shards whose standing credit is gone.
  observeProjection?: (projection: ReadonlyMap<string, StatusProjection>) => void,
): ReconcileCreditCandidate[] {
  // W1-T181: the same fetch observability as the SERVE board gateway.
  // W1-T3067: local evidence for the plan-only diff refusal, built once per pass (not per ~1,400 tasks).
  // W1-T3873: rooted in `owner`/`repo`'s own checkout.
  const evidenceRoot = evidenceRootFor(owner, repo);
  const mergeLog = resolveMergeLogReadOptions(evidenceRoot);
  const baseGithub = github ?? buildBatchedGithub(owner, repo, { log });
  // Whole-plan credit pass: keep the merged batch (fail-closed corroboration), drop open-board and taskless reads.
  const projectionGithub: GitHub = {
    ...baseGithub,
    listOpenHeadBranches: undefined,
  };
  const deps: DeriveDeps = {
    ...creditIo,
    ledgerPath,
    github: projectionGithub,
    mergedPathsByPr: readMergedPathsByPr(evidenceRoot, MERGED_PATHS_SCAN_LIMIT, mergeLog),
    readLedger,
    skipTasklessEscalations: true,
    skipUncreditedBuildWarning: true,
  };
  // W1-T3063: one local `git log` per pass, no GitHub call (W1-T2794's no-new-read promise); `(#N)` maps credit.
  const shaByPr = new Map<number, string>();
  const mergeSubjects = readMergeSubjectsByPr(evidenceRoot, { ...mergeLog, shaByPr });
  const projection = projectPlan(plan, deps);
  observeProjection?.(projection);
  // W1-T15031: a credited merge older than the recent path window is read by its own sha, so no window decides it.
  const mergedPaths = withCreditedMergePaths(evidenceRoot, projection.values(), deps.mergedPathsByPr ?? new Map(), shaByPr);
  // W1-T4078: merged PR bodies come from the batched gateway's cache, adding no request.
  const mergeBodies = new Map<number, string>();
  for (const candidate of projection.values()) {
    if (!candidate.merged || candidate.prNumber === undefined || candidate.prUrl === undefined) continue;
    const pr = baseGithub.prByRef(candidate.prUrl);
    if (pr?.body !== undefined) mergeBodies.set(candidate.prNumber, pr.body);
  }
  let mergedByTask: Map<string, PrRef[]> | undefined;
  const mergedCreditsFor = (taskId: string): readonly PrRef[] => {
    if (!mergedByTask) {
      mergedByTask = new Map();
      for (const pr of [...(baseGithub.listMergedHeadBranches?.() ?? [])].sort((a, b) => b.number - a.number)) {
        const owners = new Set([...(pr.body ?? "").matchAll(/^Remudero-Task:\s*(\S+)\s*$/gm)].map((m) => m[1]!).concat(taskIdFromRunBranch(pr.headRefName) ?? []));
        for (const id of owners) mergedByTask.set(id, [...(mergedByTask.get(id) ?? []), pr]);
      }
    }
    return mergedByTask.get(taskId) ?? [];
  };
  return creditCandidatesFromProjection(projection.values(), mergeSubjects, mergeBodies, mergedPaths, mergedCreditsFor, plan.byId);
}

/** W1-T15031: the recent-window paths plus, read by sha, the paths of every credited merge the window missed. */
export function withCreditedMergePaths(
  root: string | undefined,
  projections: Iterable<Pick<StatusProjection, "merged" | "prNumber">>,
  windowPaths: ReadonlyMap<number, readonly string[]>,
  shaByPr: ReadonlyMap<number, string>,
  readBySha: (root: string | undefined, shas: readonly string[]) => ReadonlyMap<number, readonly string[]> =
    (r, shas) => readMergedPathsByPr(r, MERGED_PATHS_SCAN_LIMIT, { shas }),
): Map<number, readonly string[]> {
  const shas = new Set<string>();
  for (const p of projections) {
    if (!p.merged || p.prNumber === undefined || windowPaths.has(p.prNumber)) continue;
    const sha = shaByPr.get(p.prNumber);
    if (sha !== undefined) shas.add(sha);
  }
  const out = new Map<number, readonly string[]>(windowPaths);
  if (shas.size === 0) return out;
  for (const [pr, paths] of readBySha(root, [...shas])) if (!out.has(pr)) out.set(pr, paths);
  return out;
}

/**
 * fb-1784756088300-6a481e: one {@link EscalationReconcileCandidate} per OPEN needs-human issue, paired with its
 * task's current `deriveStatus` (#737/#741). The task id comes from the body's `**Task:** <id>` line (W1-T186);
 * none, or one outside this plan, yields no candidate (human territory). A failed issue-list read yields [],
 * never a false "zero open".
 */
/**
 * Intake counts distinguish an empty queue from dropped candidates (#1084): the summary's total is after
 * filtering, so `issuesSeen: 3, total: 0` exposes issues read that produced none.
 */
export interface EscalationIntake {
  /** Issues the query returned, taken one statement after the read and before the candidate loop. */
  issuesSeen: number;
  /** Dropped for carrying no `**Task:**` trailer — genuinely human territory. */
  droppedNoTaskTrailer: number;
  /** Dropped for naming neither a plan task nor any resolvable PR referent. */
  droppedNoReferent: number;
}

/** W1-T4043: the escalation closer is a DESTRUCTIVE credit consumer, so head-branch-only projections need the same
 * implementation-subject evidence as credit-backfill; unknown evidence leaves the receipt open. */
function reconcileImplementationEvidence(
  taskId: string,
  projection: StatusProjection,
  github: GitHub,
  mergeSubjects: ReadonlyMap<number, string>,
): boolean | undefined {
  if (!projection.merged || projection.source !== "head-branch" || projection.prNumber === undefined) return true;
  const recorded = mergeSubjects.get(projection.prNumber);
  if (recorded !== undefined) return creditSubjectIsImplementation(recorded);

  // The bounded local subject map can lag a merge; try the batched gateway's live title before a direct lookup.
  // A missing title remains UNKNOWN, never a filing.
  try {
    const branchHit = github.findMergedByHeadBranch?.(taskId)?.find((pr) => pr.number === projection.prNumber);
    if (branchHit?.title !== undefined) return creditSubjectIsImplementation(branchHit.title);
  } catch {
    /* an unreadable live surface is unknown implementation evidence, not a close */
  }
  try {
    const direct = github.prByRef(projection.prNumber);
    if (direct?.title !== undefined) return creditSubjectIsImplementation(direct.title);
  } catch {
    /* same fail-open direction: retain the human receipt until the next readable pass */
  }
  return undefined;
}

/** W1-T18730: a listing GitHub never answered (socket closed, EPIPE) or answered 5xx. */
const TRANSIENT_ESCALATION_LIST = /in-process read failed to reach GitHub|HTTP 5\d\d/;
const ESCALATION_LIST_ATTEMPTS = 3;
const ESCALATION_LIST_RETRY_MS = 500;

/** Retries an idempotent listing; a failure that persists still throws, so the caller still records it. */
async function retryTransientListing<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= ESCALATION_LIST_ATTEMPTS || !TRANSIENT_ESCALATION_LIST.test(String((error as Error)?.message ?? error))) throw error;
      await new Promise((resume) => setTimeout(resume, ESCALATION_LIST_RETRY_MS * attempt));
    }
  }
}

/** Await the daemon's issue listings before the synchronous derivation consumes their snapshot. */
export async function buildEscalationReconcileCandidatesAsync(
  owner: string, repo: string, plan: Plan, ledgerPath: string,
  log?: (step: string, extra?: Record<string, unknown>) => void,
  injected: Omit<NonNullable<Parameters<typeof buildEscalationReconcileCandidates>[5]>, "issues"> & {
    issues?: AsyncIssueGateway;
    opsStateDir?: string;
    openPrRows?: readonly EscalationConditionPr[];
    read?: GhApiFetcher;
    nowMs?: number;
  } = {},
): Promise<EscalationReconcileCandidate[]> {
  let open: OpenIssue[];
  const source = injected.issues ?? ghIssueGatewayAsync(owner, repo);
  try {
    open = await retryTransientListing(() => listRetirableEscalationIssuesAsync(source))
      .catch((error: unknown) => {
        if (injected.issues || !(error instanceof GhPaceFloorStandDownError) || error.resource !== "core") throw error;
        // GraphQL has a separate budget. Re-read both labels so a partial REST list cannot reach the closer.
        return retryTransientListing(() => listRetirableEscalationIssuesAsync(ghIssueGatewayGraphql(owner, repo)));
      });
  } catch (error) {
    log?.("sweep.escalation_reconcile.list_failed", { error: String((error as Error)?.message ?? error) });
    return [];
  }
  const routed = injected.routed ?? escalationListingIsRouted(owner, repo, source);
  const listedFrom = injected.listedFrom ?? issueGatewayRepository(source);
  const { opsStateDir } = injected;
  const codeRepository = `${owner}/${repo}`;
  const opsSnapshot = opsStateDir !== undefined && open.some(issue => {
    if (routed && !pooledIssueIsCodeRepositorys(issue, codeRepository, listedFrom)) return false;
    const taskId = escalationTaskId(issue.body);
    return taskId !== undefined && !plan.byId.has(taskId);
  }) ? await readEscalationOpsSnapshot(opsStateDir) : undefined;
  const candidates = buildEscalationReconcileCandidates(owner, repo, catalogReferentPlan(plan, opsSnapshot), ledgerPath, log, {
    ...injected, issues: { listOpen: () => open }, routed, listedFrom,
  });
  // A supplied listing without a reader is an offline snapshot. Live reconciliation pairs the
  // listing with the thread transport, including for issues whose listing omitted creation time.
  const read: GhApiFetcher | undefined = injected.read ??
    (injected.issues === undefined ? (args, budget) => ghJsonAsync(args, undefined, budget) : undefined);
  if (read === undefined) return candidates;
  const guarded = candidates.map((candidate) => ({ ...candidate, thread: {} }));
  return attachEscalationConditions(owner, repo, guarded, injected.openPrRows, read, injected.nowMs);
}

export function buildEscalationReconcileCandidates(
  owner: string,
  repo: string,
  plan: Plan,
  ledgerPath: string,
  log?: (step: string, extra?: Record<string, unknown>) => void,
  // Injectable seams: real callers omit them and get live `gh` gateways.
  injected: {
    issues?: Pick<IssueGateway, "listOpen"> & Partial<IssueGateway>;
    github?: GitHub;
    onIntake?: (intake: EscalationIntake) => void;
    // W1-T3873: the evidence-root seam; omitted, {@link creditEvidenceRootFor}.
    evidenceRootFor?: (owner: string, repo: string) => string | undefined;
    creditIo?: Pick<DeriveDeps, "readCreditStore" | "writeCreditStore">;
    /** W1-T14998 — the listing is a routed pool other code repositories file in too. Omitted: read off the gateway. */
    routed?: boolean;
    /** W1-T14998 — the repository a routed listing was read from. Omitted: read off the gateway, else each issue URL's. */
    listedFrom?: string;
  } = {},
): EscalationReconcileCandidate[] {
  const issues = injected.issues ?? ghIssueGateway(owner, repo);
  let open: OpenIssue[];
  try {
    // W1-T349: needs-human AND fleet-notice — a demoted item must still self-retire.
    open = listRetirableEscalationIssues(issues);
  } catch (e) {
    log?.("sweep.escalation_reconcile.list_failed", { error: String((e as Error)?.message ?? e) });
    return []; // a failed read is "do nothing this cycle", never a confident "zero open needs-human"
  }
  // Count before filtering: issuesSeen - total measures only those drops. Raw REST rows include pull_request entries
  // parseLabelledIssuesRest removes, which would falsely report lost issues (#1084).
  const intake: EscalationIntake = { issuesSeen: open.length, droppedNoTaskTrailer: 0, droppedNoReferent: 0 };
  // W1-T3067: the second destructive consumer: a plan-only filing's credit would close an escalation for unfinished
  // work (#4461), so it gets the same local evidence, rooted per W1-T3873.
  const evidenceRoot = (injected.evidenceRootFor ?? creditEvidenceRootFor)(owner, repo);
  const mergeLog = resolveMergeLogReadOptions(evidenceRoot);
  const mergeSubjects = readMergeSubjectsByPr(evidenceRoot, mergeLog);
  const deps: DeriveDeps = {
    ...injected.creditIo,
    ledgerPath,
    github: injected.github ?? buildBatchedGithub(owner, repo, { log }),
    mergedPathsByPr: readMergedPathsByPr(evidenceRoot, MERGED_PATHS_SCAN_LIMIT, mergeLog),
  };
  const candidates: EscalationReconcileCandidate[] = [];
  const codeRepository = `${owner}/${repo}`;
  const routed = injected.routed ?? escalationListingIsRouted(owner, repo, issues);
  const listedFrom = injected.listedFrom ?? issueGatewayRepository(issues);
  for (const issue of open) {
    // W1-T14998: in a routed listing (a shared escalation repo), skip issues belonging to another code repository:
    // their task ids and PR numbers would resolve here. An unrouted listing is never filtered by body.
    if (routed && !pooledIssueIsCodeRepositorys(issue, codeRepository, listedFrom)) continue; // another repository's: its own reconciler's
    const taskId = escalationTaskId(issue.body);
    if (!taskId) {
      intake.droppedNoTaskTrailer++;
      continue; // no named task — leave untouched (human territory)
    }
    const task = plan.byId.get(taskId);
    const issueClass = escalationIssueClass(issue.body);
    const fleetDefault = task ? undefined : storedFleetDefault(issue, taskId, issueClass);
    const gateAccessAsk = /^\[BLOCKED\] PR-\d+: the task-files landing .* holds: the plan destination gate failed/.test(issue.title ?? "");
    const requiresOperator = task?.verify === "human" || taskId === "MAIN-HEALTH" || /^dep-review-refused-PR\d+$/.test(taskId) || gateAccessAsk ||
      (issueClass === "MANUAL" && !isPrimaryShadowEpisodeTask(taskId)) || issueClass === "GRILL" ||
      (issueClass === "HARD_STOP" && fleetDefault === undefined);
    const identity = {
      issueUrl: issue.url, issueNumber: issue.number, taskId,
      ...(requiresOperator ? { requiresOperator: true as const } : {}),
    };
    if (fleetDefault) {
      candidates.push({ ...identity, fleetDefault, derived: { merged: false } });
      continue;
    }
    // Synthetic PR-<n> referents have no plan entry (dropping them left 53 issues unretirable); resolve them via the
    // batched gateway's prByRef. Unreadable PRs stay open.
    if (!task) {
      const synthetic = /^PR-(\d+)$/.exec(taskId);
      // impl-DY (#707/#775): other unknown ids resolve through the body's PR URL, else the title URL.
      const bodyReferent = synthetic ? undefined : prReferentFromIssueText(issue.body) ?? prReferentFromIssueText(issue.title);
      if (!synthetic && bodyReferent === undefined) {
        intake.droppedNoReferent++;
        continue; // no task, no PR anywhere — genuinely human territory
      }
      const prNumber = synthetic ? Number(synthetic[1]) : bodyReferent!;
      const ref = deps.github.prByRef(prNumber);
      const state = ref?.state?.toUpperCase();
      candidates.push({
        ...identity,
        ...escalatedCondition(owner, repo, issue.body),
        derived: {
          merged: state === "MERGED",
          closed: state === "CLOSED",
          indeterminate: ref === null || ref === undefined ? true : undefined,
          prUrl: ref?.url,
          prNumber: ref?.number ?? prNumber,
          source: synthetic ? "pr-referent" : "pr-referent-from-issue-text",
        },
      });
      continue;
    }
    const proj = deriveStatus(task, deps);
    const implementationEvidence = reconcileImplementationEvidence(taskId, proj, deps.github, mergeSubjects);
    const implementationGuardedMerged =
      proj.merged && (proj.source !== "head-branch" || implementationEvidence === true);
    // W1-T162: closed without merge is terminal too; fromPrState makes closed and merged exclusive.
    const closedWithoutMerge = !proj.merged && proj.prState?.toUpperCase() === "CLOSED";
    candidates.push({
      ...identity,
      ...escalatedCondition(owner, repo, issue.body),
      ...taskRetirement(task, proj, issue.title),
      derived: {
        merged: implementationGuardedMerged,
        closed: closedWithoutMerge,
        indeterminate:
          proj.indeterminate ||
          (proj.merged && proj.source === "head-branch" && implementationEvidence === undefined)
            ? true
            : undefined,
        prUrl: proj.prUrl,
        prNumber: proj.prNumber,
        source: proj.source,
      },
    });
  }
  // NON-FATAL: a throwing observer must never take out the sweep.
  try {
    injected.onIntake?.(intake);
  } catch {
    /* observability only — never fatal */
  }
  return candidates;
}

// run-task imports this assembler for both one-shot reconciliation and detached tick reads.
installFleetDefaultAnswerSink(recordFleetDefaultAnswer);

/** The catalogue's two observation-only waits and the host memory rung's already-running remedy. */
function storedFleetDefault(issue: OpenIssue, taskId: string, issueClass: string | undefined): EscalationReconcileCandidate["fleetDefault"] {
  const option = escalationRecommendedNoEffect(issue.body);
  const openedAtMs = Date.parse(issue.createdAt ?? "");
  if (option === undefined || !Number.isFinite(openedAtMs)) return undefined;
  const title = issue.title ?? "";
  if (taskId === "daemon" && issueClass === "HARD_STOP" && option === "wait for reset" &&
    /^\[HARD_STOP\] daemon: (?:(?:session|weekly).* headroom reserve reached|gh api rate_limit (?:core|graphql) bucket )/.test(title)) {
    return { option, openedAtMs };
  }
  if (taskId === "MEMORY-BUDGET" && issueClass === "BLOCKED" && option === "let the starvation rung run" &&
    title.startsWith("[BLOCKED] MEMORY-BUDGET: memory budget: ")) return { option, openedAtMs };
  return undefined;
}

/** W1-T18684: the withdrawal or retirement on the task's own record, when the issue asks only about that task. A pull
 *  request of the task that is still open is a live matter whatever the record says. */
function taskRetirement(task: Task, projection: StatusProjection, title: string | undefined): Pick<EscalationReconcileCandidate, "retirement"> {
  if (task.retirement !== "withdrawn" && task.retirement !== "retired") return {};
  if (projection.prState?.toUpperCase() === "OPEN" || !escalationAsksOnlyAboutTask(title, task.id)) return {};
  return { retirement: { reason: task.retirement, ...(task.superseded_by === undefined ? {} : { supersededBy: task.superseded_by }) } };
}

/** W1-T13995: the pull request, Head line and checks an escalation's body names, only when all three read exactly. */
function escalatedCondition(owner: string, repo: string, body: string | undefined): { condition?: EscalationConditionEvidence } {
  // Each https URL token is parsed, and its host compared exactly, rather than matching a host-shaped pattern in free text.
  const named = new Set<string>();
  for (const token of (body ?? "").matchAll(/https:\/\/[^\s<>()[\]"'`]+/g)) {
    let url: URL;
    try {
      url = new URL(token[0]);
    } catch (error) {
      void error; // an unparseable token names no pull request
      continue;
    }
    if (url.protocol !== "https:" || url.hostname !== "github.com") continue;
    const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?!\d)/.exec(url.pathname);
    if (m) named.add(`${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}#${m[3]}`);
  }
  const prNumber = prReferentFromIssueText(body);
  const head = escalationHeadSha(body);
  const checks = escalationNamedChecks(body);
  if (prNumber === undefined || named.size !== 1 || !named.has(`${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`)) return {};
  if (head === undefined || !/^[0-9a-f]{40}$/.test(head) || checks === undefined) return {};
  return { condition: { prNumber, escalatedHead: head, checks } };
}

type EscalationConditionPr = {
  number: number;
  url: string;
  headRefOid: string;
  statusCheckRollup?: ReadonlyArray<{ name?: string; context?: string; status?: string; conclusion?: string; state?: string; headSha?: string }>;
  rollupUnreadable?: true;
};

function checksGreenAtHead(pr: EscalationConditionPr, names: readonly string[]): boolean {
  const rollup = pr.statusCheckRollup;
  if (pr.rollupUnreadable || !rollup) return false;
  return names.every((name) => {
    const entries = rollup.filter((e) => e.name === name || e.context === name);
    return entries.length > 0 && entries.every((e) =>
      (e.headSha === undefined || e.headSha === pr.headRefOid) &&
      (e.conclusion ?? e.state ?? "").toUpperCase() === "SUCCESS" &&
      (e.status === undefined || e.status.toUpperCase() === "COMPLETED"));
  });
}

type ThreadAuthor = { login?: unknown; type?: unknown };

/** An absent author is unreadable, with the same polarity as a person's reply. */
function canBePerson(user: ThreadAuthor | null | undefined): boolean {
  return typeof user?.login !== "string" || !user.login ||
    (String(user.type ?? "").toLowerCase() !== "bot" && !/\[bot\]$/i.test(user.login));
}

async function issueReplyPage<T>(path: string, read: GhApiFetcher): Promise<T[] | undefined> {
  try {
    const rows = await read(["api", `${path}?per_page=100`]);
    return Array.isArray(rows) && rows.length < 100 ? rows as T[] : undefined;
  } catch (error) {
    // Transport failure leaves the reply page unreadable.
    void error;
    return undefined;
  }
}

/** A person's comment always holds the issue open, even after another fleet observation. */
async function personCommented(path: string, read: GhApiFetcher): Promise<boolean> {
  const rows = await issueReplyPage<{ created_at?: unknown; body?: unknown; user?: ThreadAuthor | null } | null>(`${path}/comments`, read);
  if (!rows) return true;
  for (const row of rows) {
    const at = typeof row?.created_at === "string" ? Date.parse(row.created_at) : NaN;
    if (!row || !Number.isFinite(at) || typeof row.body !== "string" || typeof row.user?.login !== "string" || !row.user.login) return true;
    if (canBePerson(row.user) && !isFleetObservationText(row.body)) return true;
  }
  return false;
}

/** The answer reader also accepts +1 and -1 on the issue itself. Hold a default while a vote could be an answer. */
async function personVoted(path: string, read: GhApiFetcher): Promise<boolean> {
  const rows = await issueReplyPage<{ content?: unknown; user?: ThreadAuthor | null } | null>(`${path}/reactions`, read);
  return rows === undefined || rows.some((row) => typeof row?.content !== "string" ||
    ((row.content === "+1" || row.content === "-1") && canBePerson(row.user)));
}

/** Pair escalations with named checks and read the thread only when there would otherwise be a close. */
export async function attachEscalationConditions(
  owner: string, repo: string, candidates: EscalationReconcileCandidate[],
  openPrRows: readonly EscalationConditionPr[] | undefined, read: GhApiFetcher,
  nowMs = systemClock.now(),
): Promise<EscalationReconcileCandidate[]> {
  const rows = new Map((openPrRows ?? []).map((pr) => [pr.number, pr]));
  let reads = 0;
  // W1-T14998: the issue's thread lives where it was filed, named by its own URL (the escalation repository).
  const replied = async (issueUrl: string, issueNumber: number, checkVotes: boolean): Promise<boolean> => {
    reads++;
    const issueRepo = issueUrlRepository(issueUrl) ?? `${owner}/${repo}`;
    const path = `repos/${issueRepo}/issues/${issueNumber}`;
    return await personCommented(path, read) || (checkVotes && await personVoted(path, read));
  };
  const out: EscalationReconcileCandidate[] = [];
  for (const c of candidates) {
    const pr = c.condition && rows.get(c.condition.prNumber);
    const condition: EscalationConditionEvidence | undefined = pr && c.condition ? {
      ...c.condition, prUrl: pr.url, currentHead: pr.headRefOid, checksGreen: checksGreenAtHead(pr, c.condition.checks),
    } : c.condition;
    const candidate = condition === c.condition ? c : { ...c, condition };
    const terminal = c.derived?.merged || c.derived?.closed;
    const retiring = !terminal && c.retirement !== undefined;
    const cleared = !terminal && condition?.checksGreen === true && condition.currentHead !== condition.escalatedHead;
    const fleetDefaultDue = dueFleetDefault(c, nowMs) !== undefined;
    const eligible = (terminal && c.thread !== undefined) || retiring || cleared || fleetDefaultDue;
    // W1-T19627: a merge settles what an operator page asks about its PR, so that page's thread is read like any other's.
    // A withdrawn or retired record is the operator's answer too, so that page's thread is read as well.
    const awaitsOperator = c.requiresOperator && c.derived?.merged !== true && c.retirement === undefined;
    if (!eligible || awaitsOperator || isPrimaryShadowEpisodeTask(c.taskId) || c.derived?.indeterminate || c.issueNumber === undefined || reads >= MAX_ESCALATION_CLOSES_PER_CYCLE) {
      out.push(candidate);
      continue;
    }
    const personReplied = await replied(c.issueUrl, c.issueNumber, fleetDefaultDue);
    out.push({
      ...candidate,
      thread: { personReplied },
      ...(retiring ? { retirement: { ...c.retirement!, personReplied } } : {}),
      ...(cleared && condition ? { condition: { ...condition, personReplied } } : {}),
    });
  }
  return out;
}

// ── W1-T9722: the read-plane worker's entry ─────────────────────────────────────────────────────────────

/** The read-plane worker's entry, this module's own URL: what the daemon hands startReadPlane. */
export function tickReadWorkerUrl(): URL {
  return new URL(import.meta.url);
}

/** The global the worker's boot counts loaded modules on, read once by its start row. */
const LOADED_MODULES = "__rmdTickReadLoadedModules";

/** A string as a literal inside generated code. JSON alone leaves characters that can end the code around it. */
function codeString(value: string): string {
  return JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The worker's eval-stub boot: count modules loaded (registerHooks), register tsx first only for a TypeScript entry
 * (its main-thread loader skips workers, W1-T4075), then import the entry.
 */
export function tickReadWorkerBoot(entry: string): string {
  const selectedEntry = codeString(entry);
  const tsx = /\.[cm]?tsx?$/.test(new URL(entry).pathname)
    ? `const { register } = await import(${codeString(import.meta.resolve("tsx/esm/api"))}); register();`
    : "";
  return [
    "const { registerHooks } = require('node:module');",
    "const { workerData } = require('node:worker_threads');",
    // Only startWorker's selected source or current bundle may be imported by this stub.
    `if (workerData?.entry !== ${selectedEntry}) throw new Error('untrusted read-plane worker entry');`,
    `globalThis.${LOADED_MODULES} = 0;`,
    `registerHooks({ load(url, context, next) { globalThis.${LOADED_MODULES}++; return next(url, context); } });`,
    `(async () => { ${tsx} await import(${selectedEntry}); })();`,
  ].join("\n");
}

/** Start the read-plane worker: a bundle under plain node when startWorker vouches for one, else .ts under tsx.
 * `start` is a test seam. */
export function startTickReadWorker(input: TickReadOptions, opts: { url?: URL; start?: typeof startWorker } = {}): Worker {
  const url = opts.url ?? tickReadWorkerUrl();
  const budget = input.githubInstallationBudget ?? githubInstallationBudget().threadInput();
  const workerData = { kind: READ_PLANE_KIND, input: budget === undefined ? input : { ...input, githubInstallationBudget: budget }, entry: url.href };
  // SHARE_ENV: the daemon's hourly GH_TOKEN refresh must reach the worker; startWorker picks entry and execArgv.
  return (opts.start ?? startWorker)(url, { name: threadName("tickRead"), workerData, env: SHARE_ENV }, {
    construct: (entry, given: WorkerOptions) => new Worker(tickReadWorkerBoot(String(entry)), {
      eval: true, name: given.name, env: SHARE_ENV, execArgv: given.execArgv, workerData: { ...workerData, entry: String(entry) },
    }),
  });
}

/** The tree this module's source sits in (a bundle maps its URL to the source too). */
const TREE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * The start row's fields. `entry` is the module the worker was STARTED from (workerData), tree-relative, so a
 * different entry is visible. Unknown is absent, never 0.
 */
export function tickReadWorkerStartFacts(data: unknown = threadData): Record<string, unknown> {
  const loaded = (globalThis as Record<string, unknown>)[LOADED_MODULES];
  const entry = (data as { entry?: unknown } | null | undefined)?.entry;
  return {
    ...(typeof entry === "string" ? { entry: entry.startsWith("file:") ? relative(TREE_ROOT, fileURLToPath(entry)) : entry } : {}),
    bundled: runsBundled(),
    ...(typeof loaded === "number" ? { loaded_modules: loaded } : {}),
    heap_used_bytes: process.memoryUsage().heapUsed,
  };
}

/** A `git fetch`/`git show` step failed: lets callers fail closed on a broken plan sync (named ledger error,
 * no spawn, W1-T60). */
export class GitFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitFetchError";
  }
}

export function originPlanBlobs(relPath: string, blob: string, shards: Array<{ relPath: string; text: string }>): Array<{ label: string; text: string }> {
  return [
    { label: `origin/main:${relPath}`, text: blob },
    ...shards.map((s) => ({ label: `origin/main:${s.relPath}`, text: s.text })),
  ];
}

/** BACKSTOP per git call of the awaited plan sync. MEASURED 2026-10-06: the sync shard read held the daemon loop
 *  3.4 s; a call still running at five minutes is hung. */
export const PLAN_SYNC_GIT_TIMEOUT_MS = 300_000;

/** An awaited plan-sync git call killed at its bound. Never read as "no shards": the sync refuses, naming it. */
export class PlanSyncGitTimeoutError extends RmdError {
  constructor(args: readonly string[], timeoutMs: number) {
    super("git", GENERIC_EXIT_CODE, `git ${args[0]} timed out after ${timeoutMs}ms and was killed`, { verb: args[0], timeoutMs });
    this.name = "PlanSyncGitTimeoutError";
  }
}

/** {@link GitRunner}, awaited. */
export type GitRunnerAsync = (args: string[], stdin?: string) => Promise<string>;

/** The real {@link GitRunnerAsync}: `git -C <repoDir>` off the loop with `stdin`; past its bound, SIGTERM then
 *  SIGKILL rejects {@link PlanSyncGitTimeoutError}; else git's error. */
export function planSyncGitRunnerAsync(
  repoDir: string,
  opts: { timeoutMs?: number; graceMs?: number; gitBin?: string; maxBuffer?: number } = {},
): GitRunnerAsync {
  const timeoutMs = opts.timeoutMs ?? PLAN_SYNC_GIT_TIMEOUT_MS;
  return (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = execFile(opts.gitBin ?? "git", ["-C", repoDir, ...args], { encoding: "utf8", maxBuffer: opts.maxBuffer ?? 1 << 26 }, (err, stdout) => {
        bound.cancel();
        if (bound.timedOut) return reject(new PlanSyncGitTimeoutError(args, timeoutMs));
        return err ? reject(err) : resolve(stdout);
      });
      // EPIPE when git exits before reading its stdin: the exit itself reports that failure above.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin ?? "");
      const bound = boundChildByLoopTime(child, timeoutMs, { escalateAfterMs: opts.graceMs ?? GIT_FETCH_KILL_GRACE_MS });
    });
}

export async function planBlobsAtRevision(revision: PlanRevision, runGit: GitRunnerAsync): Promise<Array<{ label: string; text: string }>> {
  let blob: string;
  try {
    blob = await runGit(["show", `${revision.commit}:${revision.relPath}`]);
  } catch (err) {
    throw new GitFetchError(`git show ${revision.commit}:${revision.relPath} failed in ${revision.repoDir}: ${String(err)}`);
  }
  const shards = await readOriginShardsAtRefAsync(revision.repoDir, dirname(revision.relPath), runGit, revision.commit);
  return originPlanBlobs(revision.relPath, blob, shards);
}

export async function planAtRevisionAsync(store: PlanRevisionStore, revision: PlanRevision,
  runGit: GitRunnerAsync = planSyncGitRunnerAsync(revision.repoDir)): Promise<RevisionLoad> {
  return store.get(revision.key) ?? store.adopt(revision, await planBlobsAtRevision(revision, runGit));
}

export function shardListingArgs(ref: string, shardRelDir: string): string[] {
  return ["ls-tree", "--name-only", ref, `${shardRelDir}/`];
}

export function shardPathsFromListing(listing: string): string[] {
  return listing
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (line.endsWith(".yaml") || line.endsWith(".yml")));
}

export function shardReadFailure(ref: string, shardRelDir: string, repoDir: string, err: unknown): GitFetchError {
  return new GitFetchError(`git cat-file --batch over ${ref}:${shardRelDir}/ failed in ${repoDir}: ${String(err)}`);
}

/**
 * {@link readOriginShardsAtRef} through an awaited runner (same listing, `cat-file --batch` and framing), except a
 * listing killed at its bound throws {@link GitFetchError} rather than silently dropping every shard task.
 */
export async function readOriginShardsAtRefAsync(
  repoDir: string,
  planRelDir: string,
  runGit: GitRunnerAsync = planSyncGitRunnerAsync(repoDir),
  ref = "origin/main",
): Promise<Array<{ relPath: string; text: string }>> {
  const shardRelDir = join(planRelDir, "tasks.d");
  let shardListing: string;
  try {
    shardListing = await runGit(shardListingArgs(ref, shardRelDir));
  } catch (err) {
    if (err instanceof PlanSyncGitTimeoutError) throw new GitFetchError(`git ls-tree ${ref}:${shardRelDir}/ failed in ${repoDir}: ${err.message}`);
    // No tasks.d/ at the ref (or a ref-dir lookup miss) is the no-shards case, exactly as the sync read reads it.
    shardListing = "";
  }
  const shardRelPaths = shardPathsFromListing(shardListing);
  if (shardRelPaths.length === 0) return [];
  let texts: string[];
  try {
    texts = await readBlobsAtRefAsync(runGit, ref, shardRelPaths);
  } catch (err) {
    throw shardReadFailure(ref, shardRelDir, repoDir, err);
  }
  return shardRelPaths.map((relPath, i) => ({ relPath, text: texts[i] }));
}

/** Stops once the merged list is derived: a speculative plan's read (nothing durable) or a lane refill's
 *  (W1-T17123, writes). Neither carries sweep/review facts. */
export type DispatchReadPurpose = "catalog-reselection" | "lane-refill";
export type TickReadFacts = Awaited<ReturnType<ReturnType<typeof createTickReadProducer>>>;
export type TickReadInput = Parameters<ReturnType<typeof createTickReadProducer>>[0];
export type TickReadRequest = TickReadInput | RevisionedRequest<TickReadInput, PlanRevision>;

/** W1-T9763: a revision resolves through `plans`, this side's own store, and the facts carry no plan back. */
export function tickReadProducer(options: TickReadOptions, io: Parameters<typeof createTickReadProducer>[1],
  plans: PlanRevisionStore): (input: TickReadRequest) => Promise<TickReadFacts> {
  return revisionedProducer(createTickReadProducer(options, io),
    async (revision: PlanRevision) => (await planAtRevisionAsync(plans, revision)).plan);
}

const readWorkerOptions = readPlaneWorkerInput<TickReadOptions>();
if (readWorkerOptions) {
  runReadPlaneWorker(tickReadProducer(readWorkerOptions, { log: readPlaneWorkerLog }, createPlanRevisionStore({ retainLatest: true })));
  readPlaneWorkerLog("read_plane.worker_started", tickReadWorkerStartFacts());
}
